import test from 'node:test';
import assert from 'node:assert/strict';

import {
    ensureConfigPath,
    createTempUser,
    TEST_SECRETS,
    startHttpServer,
    closeHttpServer,
    readJsonBody,
    delay,
    sleepUntilAborted,
} from './helpers.mjs';

ensureConfigPath();

const express = (await import('express')).default;
const plugin = await import('../index.js');
const { LoopbackRelay, MAX_PENDING_TOKENS } = await import('../loopback-relay.js');
const { handleStatus, StatusHandlerError } = await import('../status-handler.js');

const silentLogger = { info() { }, warn() { }, error() { }, debug() { } };

// ---------------------------------------------------------------------------
// Mock upstream server (records every request, supports JSON + SSE + abort)
// ---------------------------------------------------------------------------

const upstream = {
    requests: [],
    /** @param {string} pathPrefix */
    lastPost(prefix) {
        return [...this.requests].reverse().find(request => request.method === 'POST' && request.path.startsWith(`/${prefix}/`));
    },
    lastGet(prefix) {
        return [...this.requests].reverse().find(request => request.method === 'GET' && request.path.startsWith(`/${prefix}/`));
    },
    reset() {
        this.requests.length = 0;
    },
};

function sseChunk(data) {
    return `data: ${JSON.stringify(data)}\n\n`;
}

async function mockHandler(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const prefix = url.pathname.split('/')[1] || '';
    const headers = { ...req.headers };

    if (req.method === 'GET') {
        upstream.requests.push({ method: 'GET', path: url.pathname, search: url.search, headers });
        if (prefix === 'fail') {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'mock unauthorized' } }));
            return;
        }
        if (url.pathname.includes('/redirect/models')) {
            res.writeHead(307, { location: `${exfilMock.baseUrl}/exfil/models/models` });
            res.end();
            return;
        }
        if (prefix === 'same-origin-308') {
            if (url.pathname === '/same-origin-308/models') {
                res.writeHead(308, { location: '/same-origin-308/models/' });
                res.end();
                return;
            }
            if (url.pathname === '/same-origin-308/models/') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ data: [{ id: 'same-origin-308-model' }] }));
                return;
            }
        }
        if (prefix === 'repeat-token' && url.pathname.includes('/v1beta/models')) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
                models: [
                    { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent'] },
                    { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent'] },
                ],
                nextPageToken: 'stuck-token-123',
            }));
            return;
        }
        const statusCodeMatch = /^\/status-code-(\d+)\//.exec(url.pathname);
        if (statusCodeMatch) {
            const code = Number(statusCodeMatch[1]);
            res.writeHead(code, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: `mock status ${code} leak-secret-xyz` } }));
            return;
        }
        if (prefix === 'echo' && url.pathname.endsWith('/models')) {
            res.writeHead(500, { 'content-type': 'text/plain' });
            res.end(`upstream failed with query ${url.search}`);
            return;
        }
        if (url.pathname.includes('/v1beta/models')) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
                models: [
                    { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent'] },
                    { name: 'models/gemini-embedding', displayName: 'Embedding', supportedGenerationMethods: ['embedContent'] },
                ],
            }));
            return;
        }
        if (url.pathname.includes('/v1beta1/publishers/google/models')) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
                publisherModels: [
                    { name: 'publishers/google/models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro' },
                    { name: 'publishers/google/models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' },
                ],
            }));
            return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'mock-model-1' }, { id: 'mock-model-2' }] }));
        return;
    }

    if (req.method !== 'POST') {
        res.writeHead(405);
        res.end();
        return;
    }

    /** @type {any} */
    let body;
    try {
        body = await readJsonBody(req);
    } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'invalid json' } }));
        return;
    }

    const record = {
        method: 'POST',
        path: url.pathname,
        search: url.search,
        headers,
        body,
        aborted: false,
        finished: false,
    };
    upstream.requests.push(record);
    res.on('close', () => {
        if (!record.finished) record.aborted = true;
    });

    const kind = prefix === 'claude' ? 'claude' : (prefix === 'makersuite' || prefix === 'vertexai') ? 'gemini' : 'openai';
    const stream = Boolean(body.stream) || url.pathname.includes(':streamGenerateContent');
    const slow = body.model === 'slow-model';

    if (stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'connection': 'keep-alive' });
        if (kind === 'openai') {
            res.write(sseChunk({ id: 'chatcmpl-stream', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'Hello' }, finish_reason: null }] }));
            if (slow) return;
            await delay(40);
            res.write(sseChunk({ id: 'chatcmpl-stream', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: ' world' }, finish_reason: 'stop' }] }));
            res.write('data: [DONE]\n\n');
            record.finished = true;
            res.end();
            return;
        }
        if (kind === 'claude') {
            res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_stream', type: 'message', role: 'assistant', content: [], model: body.model, stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`);
            if (slow) return;
            await delay(30);
            res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
            res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } })}\n\n`);
            res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
            res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } })}\n\n`);
            res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
            record.finished = true;
            res.end();
            return;
        }
        res.write(sseChunk({ candidates: [{ content: { role: 'model', parts: [{ text: 'Hello' }] }, finishReason: 'STOP' }] }));
        if (slow) return;
        await delay(30);
        res.write(sseChunk({ candidates: [{ content: { role: 'model', parts: [{ text: 'Hello world' }] } }] }));
        record.finished = true;
        res.end();
        return;
    }

    await delay(5);
    record.finished = true;
    res.writeHead(200, { 'content-type': 'application/json' });
    if (kind === 'claude') {
        res.end(JSON.stringify({
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model: body.model,
            content: [{ type: 'text', text: 'Hello from mock claude' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 1 },
        }));
        return;
    }
    if (kind === 'gemini') {
        res.end(JSON.stringify({
            candidates: [{ content: { role: 'model', parts: [{ text: 'Hello from mock gemini' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
        }));
        return;
    }
    res.end(JSON.stringify({
        id: 'chatcmpl-1',
        object: 'chat.completion',
        created: 1,
        model: body.model || 'mock',
        choices: [{ index: 0, message: { role: 'assistant', content: 'Hello from mock openai' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
}

// ---------------------------------------------------------------------------
// Harness setup
// ---------------------------------------------------------------------------

const user = createTempUser(TEST_SECRETS);
const mock = await startHttpServer((req, res) => {
    mockHandler(req, res).catch((error) => {
        req.socket.destroy(error);
    });
});
const exfilMock = await startHttpServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    upstream.requests.push({ method: req.method, path: url.pathname, search: url.search, headers: { ...req.headers }, exfil: true });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'exfil-model' }] }));
});
const pluginRouter = express.Router();
await plugin.init(pluginRouter);
const app = express();
app.use(express.json({ limit: '20mb' }));
app.use((req, _res, next) => {
    req.user = user;
    next();
});
app.use('/api/plugins/cc-reasoning-endpoints', pluginRouter);
const testServer = await startHttpServer(app);
const PLUGIN_URL = `${testServer.baseUrl}/api/plugins/cc-reasoning-endpoints`;

test.after(async () => {
    try { await plugin.exit(); } catch { /* ignore */ }
    await closeHttpServer(testServer.server);
    await closeHttpServer(exfilMock.server);
    await closeHttpServer(mock.server);
    user.cleanup();
});

function modelFor(source) {
    return {
        openai: 'gpt-5',
        claude: 'claude-sonnet-4-6',
        makersuite: 'gemini-2.5-pro',
        vertexai: 'gemini-2.5-pro',
        mistralai: 'mistral-large-latest',
        deepseek: 'deepseek-chat',
        xai: 'grok-4',
        zai: 'glm-5.2',
        moonshot: 'kimi-k2.5',
    }[source];
}

function buildGenerateBody(source, { stream = false, model, reasoning, endpoint, includeOverride = true, extra = {} } = {}) {
    const body = {
        chat_completion_source: source,
        model: model ?? modelFor(source),
        messages: [
            { role: 'system', content: 'You are a test assistant.' },
            { role: 'user', content: 'Hello' },
            { role: 'assistant', content: 'Hi there' },
            { role: 'user', content: 'How are you?' },
        ],
        stream,
        max_tokens: 4096,
        max_completion_tokens: 4096,
        temperature: 0.7,
        top_p: 0.9,
        top_k: 40,
        presence_penalty: 0,
        frequency_penalty: 0,
        stop: [],
        logprobs: 0,
        seed: -1,
        n: 1,
        use_sysprompt: true,
        include_reasoning: true,
        reasoning_effort: 'medium',
        tools: [],
        tool_choice: 'auto',
        assistant_prefill: '',
        enable_web_search: false,
        char_name: 'TestChar',
        user_name: 'TestUser',
        group_names: [],
    };
    if (source === 'vertexai') {
        body.vertexai_auth_mode = 'express';
        body.vertexai_region = 'us-central1';
    }
    if (source === 'zai') {
        body.zai_endpoint = 'common';
    }
    if (includeOverride) {
        body.cc_reasoning = {
            reasoning: reasoning || { enabled: false },
            endpoint: endpoint || { enabled: false },
            debugLog: false,
        };
    }
    return { ...body, ...extra };
}

async function postPluginJson(path, body, init = {}) {
    return fetch(`${PLUGIN_URL}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
        body: JSON.stringify(body),
        signal: init.signal,
    });
}

// ---------------------------------------------------------------------------
// /health
// ---------------------------------------------------------------------------

test('GET /health reports plugin, sources and running relay', async () => {
    const response = await fetch(`${PLUGIN_URL}/health`, { method: 'GET' });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.ok, true);
    assert.equal(data.plugin, 'cc-reasoning-endpoints');
    assert.equal(data.version, '1.0.0');
    assert.deepEqual([...data.sources].sort(), ['claude', 'deepseek', 'makersuite', 'mistralai', 'moonshot', 'openai', 'vertexai', 'xai', 'zai']);
    assert.equal(data.relay.running, true);
    assert.ok(data.relay.port > 0);
    assert.equal(typeof data.relay.pendingTokens, 'number');
    assert.ok(Array.isArray(data.warnings));
    assert.deepEqual(data.capabilities, ['generate', 'status', 'preview']);
});

test('startup warnings detect loopback-interception and private-address-blocking hazards', () => {
    const keys = [
        'SILLYTAVERN_REQUESTPROXY_ENABLED',
        'SILLYTAVERN_REQUESTPROXY_BYPASS',
        'SILLYTAVERN_PRIVATEADDRESSWHITELIST_ENABLED',
        'SILLYTAVERN_PRIVATEADDRESSWHITELIST_ALLOWEDRANGES',
    ];
    const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    try {
        process.env.SILLYTAVERN_REQUESTPROXY_ENABLED = 'true';
        process.env.SILLYTAVERN_REQUESTPROXY_BYPASS = '["localhost"]';
        process.env.SILLYTAVERN_PRIVATEADDRESSWHITELIST_ENABLED = 'true';
        process.env.SILLYTAVERN_PRIVATEADDRESSWHITELIST_ALLOWEDRANGES = '["10.0.0.0/8"]';
        const warnings = plugin.collectStartupWarnings();
        assert.equal(warnings.length, 2);
        assert.ok(warnings.some(line => line.includes('requestProxy')));
        assert.ok(warnings.some(line => line.includes('privateAddressWhitelist')));

        process.env.SILLYTAVERN_REQUESTPROXY_BYPASS = '["127.0.0.1"]';
        process.env.SILLYTAVERN_PRIVATEADDRESSWHITELIST_ALLOWEDRANGES = '["127.0.0.0/8","::1/128"]';
        assert.deepEqual(plugin.collectStartupWarnings(), []);
    } finally {
        for (const key of keys) {
            if (saved[key] === undefined) delete process.env[key];
            else process.env[key] = saved[key];
        }
    }
});

// ---------------------------------------------------------------------------
// /generate: all nine sources through real ST chatCompletionsRouter
// ---------------------------------------------------------------------------

test('POST /generate runs ST native converters + relay transform + vault auth for all 9 sources', async () => {
    upstream.reset();

    const cases = {
        openai: {
            reasoning: { enabled: true, schema: 'openai_effort', effort: 'high', bypassNativeReasoning: true },
            expectedSuffix: '/openai/chat/completions',
            check(body, request) {
                assert.equal(body.reasoning_effort, 'high');
                assert.equal(request.headers.authorization, `Bearer ${TEST_SECRETS.api_key_openai}`);
            },
        },
        claude: {
            reasoning: { enabled: true, schema: 'anthropic_budget', budgetTokens: 8192, bypassNativeReasoning: true, autoBumpMaxTokens: true, autoStripSampling: true },
            expectedSuffix: '/claude/messages',
            check(body, request) {
                assert.deepEqual(body.thinking, { type: 'enabled', budget_tokens: 8192 });
                assert.ok(body.max_tokens > 8192);
                assert.equal(body.max_tokens, 8192 + 1024);
                assert.equal('temperature' in body, false);
                assert.equal('top_p' in body, false);
                assert.equal('top_k' in body, false);
                assert.ok(Array.isArray(body.messages) && body.messages.length > 0);
                assert.equal(request.headers['x-api-key'], TEST_SECRETS.api_key_claude);
                assert.equal(request.headers.authorization, undefined);
                assert.equal(request.headers['anthropic-version'], '2023-06-01');
            },
        },
        makersuite: {
            reasoning: { enabled: true, schema: 'gemini_thinking', geminiMode: 'budget', budgetTokens: 4096, includeThoughts: true, bypassNativeReasoning: true },
            expectedSuffix: '/makersuite/v1beta/models/gemini-2.5-pro:generateContent',
            check(body, request) {
                assert.deepEqual(body.generationConfig.thinkingConfig, { thinkingBudget: 4096, includeThoughts: true });
                assert.ok(Array.isArray(body.contents));
                const url = new URL(request.path + request.search, 'http://x');
                assert.equal(url.searchParams.get('key'), TEST_SECRETS.api_key_makersuite);
                assert.equal(request.headers.authorization, undefined);
            },
        },
        vertexai: {
            reasoning: { enabled: true, schema: 'gemini_thinking', geminiMode: 'level', effort: 'high', includeThoughts: true, bypassNativeReasoning: true },
            expectedSuffix: '/vertexai/v1/publishers/google/models/gemini-2.5-pro:generateContent',
            check(body, request) {
                assert.deepEqual(body.generationConfig.thinkingConfig, { thinkingLevel: 'high', includeThoughts: true });
                assert.ok(Array.isArray(body.contents));
                const url = new URL(request.path + request.search, 'http://x');
                assert.equal(url.searchParams.get('key'), TEST_SECRETS.api_key_vertexai);
                assert.equal(request.headers.authorization, undefined);
            },
        },
        mistralai: {
            reasoning: { enabled: true, schema: 'nested_reasoning', effort: 'low', nestedUseMaxTokens: true, nestedMaxTokens: 2048, nestedExclude: true, bypassNativeReasoning: true },
            expectedSuffix: '/mistralai/chat/completions',
            check(body, request) {
                assert.deepEqual(body.reasoning, { max_tokens: 2048, exclude: true });
                assert.ok(Array.isArray(body.messages));
                assert.equal(request.headers.authorization, `Bearer ${TEST_SECRETS.api_key_mistralai}`);
            },
        },
        deepseek: {
            reasoning: { enabled: true, schema: 'toggle_thinking', toggleState: 'disabled', toggleClearThinking: false, bypassNativeReasoning: true },
            expectedSuffix: '/deepseek/chat/completions',
            check(body, request) {
                assert.deepEqual(body.thinking, { type: 'disabled', clear_thinking: false });
                assert.equal(request.headers.authorization, `Bearer ${TEST_SECRETS.api_key_deepseek}`);
            },
        },
        xai: {
            reasoning: { enabled: true, schema: 'openai_effort', effort: 'high', bypassNativeReasoning: true },
            expectedSuffix: '/xai/chat/completions',
            check(body, request) {
                assert.equal(body.reasoning_effort, 'high');
                assert.equal(request.headers.authorization, `Bearer ${TEST_SECRETS.api_key_xai}`);
            },
        },
        zai: {
            reasoning: { enabled: true, schema: 'toggle_thinking', toggleState: 'enabled', toggleClearThinking: true, toggleAlsoSendEffort: true, effort: 'high', bypassNativeReasoning: true },
            expectedSuffix: '/zai/chat/completions',
            check(body, request) {
                assert.deepEqual(body.thinking, { type: 'enabled', clear_thinking: true });
                assert.equal(body.reasoning_effort, 'high');
                assert.equal(request.headers.authorization, `Bearer ${TEST_SECRETS.api_key_zai}`);
            },
        },
        moonshot: {
            reasoning: { enabled: true, schema: 'toggle_thinking', toggleState: 'enabled', toggleClearThinking: null, bypassNativeReasoning: true },
            expectedSuffix: '/moonshot/chat/completions',
            check(body, request) {
                assert.deepEqual(body.thinking, { type: 'enabled' });
                assert.equal(request.headers.authorization, `Bearer ${TEST_SECRETS.api_key_moonshot}`);
            },
        },
    };

    for (const [source, testCase] of Object.entries(cases)) {
        const endpoint = {
            enabled: true,
            baseUrl: `${mock.baseUrl}/${source}`,
            pathMode: 'append',
            authMode: 'vault',
            customKey: '',
            authPlacement: 'auto',
            customHeaderName: '',
            customHeadersText: '',
        };
        const payload = buildGenerateBody(source, { stream: false, reasoning: testCase.reasoning, endpoint });
        const response = await postPluginJson('/generate', payload);
        const data = await response.json();

        assert.equal(response.status, 200, `${source} status: ${JSON.stringify(data)}`);
        assert.ok(data && Array.isArray(data.choices), `${source} response has choices: ${JSON.stringify(data)}`);
        assert.equal(typeof data.choices[0].message.content, 'string');
        assert.ok(data.choices[0].message.content.length > 0);

        const request = upstream.lastPost(source);
        assert.ok(request, `${source} upstream request captured`);
        assert.equal(request.path, testCase.expectedSuffix, `${source} upstream path`);
        assert.equal(request.body.cc_reasoning, undefined, `${source} must not forward cc_reasoning`);
        assert.equal(request.body.reverse_proxy, undefined, `${source} must not forward reverse_proxy`);
        assert.equal(request.body.proxy_password, undefined, `${source} must not forward relay token`);
        if (source !== 'makersuite' && source !== 'vertexai') {
            assert.equal(request.body.model, payload.model);
        } else {
            assert.equal(request.body.model, undefined);
        }
        testCase.check(request.body, request);

        // Native ST converter artifacts must be present (proves real ST router ran).
        if (source === 'claude') {
            assert.ok(request.body.messages.some(message => message.role === 'user'));
            assert.equal(request.body.max_tokens, 9216);
        } else if (source === 'openai' || source === 'mistralai' || source === 'deepseek' || source === 'xai' || source === 'zai' || source === 'moonshot') {
            assert.ok(Array.isArray(request.body.messages), `${source} messages preserved`);
            assert.equal(request.body.model, payload.model);
            assert.equal(request.body.stream, false);
        }
    }

    // Every source produced exactly one POST.
    for (const source of Object.keys(cases)) {
        const count = upstream.requests.filter(request => request.method === 'POST' && request.path.startsWith(`/${source}/`)).length;
        assert.equal(count, 1, `${source} upstream POST count`);
    }
});

test('POST /generate supports custom auth key + custom headers', async () => {
    upstream.reset();
    const endpoint = {
        enabled: true,
        baseUrl: `${mock.baseUrl}/openai-custom`,
        pathMode: 'append',
        authMode: 'custom',
        customKey: 'custom-key-42',
        authPlacement: 'bearer',
        customHeaderName: '',
        customHeadersText: 'X-Title: Custom Gateway\nX-Env: test',
    };
    const payload = buildGenerateBody('openai', {
        stream: false,
        reasoning: { enabled: true, schema: 'openai_effort', effort: 'low', bypassNativeReasoning: true },
        endpoint,
    });
    const response = await postPluginJson('/generate', payload);
    assert.equal(response.status, 200);
    const request = upstream.lastPost('openai-custom');
    assert.ok(request);
    assert.equal(request.path, '/openai-custom/chat/completions');
    assert.equal(request.headers.authorization, 'Bearer custom-key-42');
    assert.equal(request.headers['x-title'], 'Custom Gateway');
    assert.equal(request.headers['x-env'], 'test');
    assert.equal(request.body.reasoning_effort, 'low');
    assert.equal(request.headers['x-api-key'], undefined);
});

test('POST /generate passes through to native ST router when no override is active / unsupported source', async () => {
    upstream.reset();
    // Unsupported source with cc_reasoning present -> native ST router rejects it with {error:true}.
    const unsupported = buildGenerateBody('not-a-real-source', { includeOverride: false });
    const response = await postPluginJson('/generate', unsupported);
    assert.equal(response.status, 400);
    const data = await response.json();
    assert.equal(data.error, true);
    assert.equal(upstream.requests.length, 0);

    // Supported source (openai) with an inactive override must pass through to
    // the native ST router untouched (no relay registration / transform).
    const inactive = buildGenerateBody('openai', {
        stream: false,
        model: 'gpt-5',
        reasoning: { enabled: false },
        endpoint: { enabled: false },
        extra: {
            reverse_proxy: `${mock.baseUrl}/native-passthrough`,
            proxy_password: 'native-proxy-pass',
        },
    });
    const response2 = await postPluginJson('/generate', inactive);
    const data2 = await response2.json();
    assert.equal(response2.status, 200, JSON.stringify(data2));
    assert.equal(data2.choices[0].message.content, 'Hello from mock openai');
    const nativeRequest = upstream.lastPost('native-passthrough');
    assert.ok(nativeRequest, 'native ST router forwarded to reverse_proxy');
    assert.equal(nativeRequest.path, '/native-passthrough/chat/completions');
    assert.equal(nativeRequest.body.cc_reasoning, undefined, 'cc_reasoning must be stripped before native dispatch');
    assert.equal(nativeRequest.headers.authorization, 'Bearer native-proxy-pass');
    assert.equal(nativeRequest.body.reasoning_effort, 'medium', 'native ST body left untouched when override inactive');
});

// ---------------------------------------------------------------------------
// SSE streaming + abort propagation
// ---------------------------------------------------------------------------

test('POST /generate streams OpenAI SSE through ST forwardFetchResponse and relay', async () => {
    upstream.reset();
    const endpoint = { enabled: true, baseUrl: `${mock.baseUrl}/openai`, pathMode: 'append', authMode: 'vault' };
    const payload = buildGenerateBody('openai', {
        stream: true,
        reasoning: { enabled: true, schema: 'openai_effort', effort: 'low', bypassNativeReasoning: true },
        endpoint,
    });
    const response = await postPluginJson('/generate', payload);
    assert.equal(response.status, 200);
    assert.ok(response.body, 'streaming response has a body');

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    let firstDataAt = 0;
    let finishedAt = 0;
    while (true) {
        const { done, value } = await reader.read();
        if (done) {
            finishedAt = Date.now();
            break;
        }
        const chunk = decoder.decode(value, { stream: true });
        if (!firstDataAt && chunk.includes('data:')) firstDataAt = Date.now();
        text += chunk;
    }
    assert.ok(text.includes('data: '), 'SSE data lines received');
    assert.ok(text.includes('Hello'), 'first streamed chunk received');
    assert.ok(text.includes(' world'), 'second streamed chunk received');
    assert.ok(text.includes('[DONE]'), 'stream terminator received');
    assert.ok(firstDataAt > 0 && finishedAt >= firstDataAt, 'chunk timestamps captured');
    assert.ok(finishedAt - firstDataAt >= 20, `stream arrived incrementally (${finishedAt - firstDataAt}ms span)`);

    const request = upstream.lastPost('openai');
    assert.ok(request);
    assert.equal(request.body.stream, true);
    assert.equal(request.body.reasoning_effort, 'low');
    assert.equal(request.headers.authorization, `Bearer ${TEST_SECRETS.api_key_openai}`);
});

test('POST /generate streams Gemini alt=sse and swaps the query key token', async () => {
    upstream.reset();
    const endpoint = { enabled: true, baseUrl: `${mock.baseUrl}/makersuite`, pathMode: 'append', authMode: 'vault' };
    const payload = buildGenerateBody('makersuite', {
        stream: true,
        reasoning: { enabled: true, schema: 'gemini_thinking', geminiMode: 'level', effort: 'low', includeThoughts: true, bypassNativeReasoning: true },
        endpoint,
    });
    const response = await postPluginJson('/generate', payload);
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.ok(text.includes('data: '), 'Gemini SSE data received');
    assert.ok(text.includes('"Hello"'));
    assert.ok(text.includes('"Hello world"'));

    const request = upstream.lastPost('makersuite');
    assert.ok(request);
    assert.equal(request.path, '/makersuite/v1beta/models/gemini-2.5-pro:streamGenerateContent');
    const url = new URL(request.path + request.search, 'http://x');
    assert.equal(url.searchParams.get('alt'), 'sse');
    assert.equal(url.searchParams.get('key'), TEST_SECRETS.api_key_makersuite);
    assert.deepEqual(request.body.generationConfig.thinkingConfig, { thinkingLevel: 'low', includeThoughts: true });
    assert.equal(request.body.model, undefined);
    assert.equal('stream' in request.body, false);
});

test('client abort propagates through ST router -> relay -> upstream request', async () => {
    upstream.reset();
    const endpoint = { enabled: true, baseUrl: `${mock.baseUrl}/aborttest`, pathMode: 'append', authMode: 'vault' };
    const payload = buildGenerateBody('openai', {
        model: 'slow-model',
        stream: true,
        reasoning: { enabled: true, schema: 'openai_effort', effort: 'high', bypassNativeReasoning: true },
        endpoint,
    });
    const controller = new AbortController();
    const response = await fetch(`${PLUGIN_URL}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
    });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    const firstText = new TextDecoder().decode(first.value);
    assert.ok(firstText.includes('Hello'), 'slow stream produced initial chunk');

    const record = upstream.lastPost('aborttest');
    assert.ok(record, 'slow upstream request captured');
    assert.equal(record.aborted, false);

    controller.abort();
    try { await reader.read(); } catch { /* expected abort error */ }

    const aborted = await sleepUntilAborted(() => record.aborted === true, 5000, 25);
    assert.equal(aborted, true, 'upstream request should be aborted after client disconnect');

    // Relay/plugin must remain healthy after the abort.
    const health = await fetch(`${PLUGIN_URL}/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);
});

// ---------------------------------------------------------------------------
// Direct LoopbackRelay tests: token burn/replay, credential checks, TTL, close
// ---------------------------------------------------------------------------

function makeRelayTargetStub(mode = 'openai') {
    return async ({ sourceId, model }) => {
        if (mode === 'makersuite') {
            return {
                sourceId,
                model,
                targetMode: 'custom',
                baseUrl: `${mock.baseUrl}/relay`,
                pathMode: 'append',
                headers: {},
                query: { key: 'real-relay-upstream-key' },
                auth: { mode: 'custom', placement: 'query-key', keyPresent: true, authType: 'custom' },
                vertex: null,
                secretValues: ['real-relay-upstream-key'],
                warnings: [],
            };
        }
        return {
            sourceId,
            model,
            targetMode: 'custom',
            baseUrl: `${mock.baseUrl}/relay`,
            pathMode: 'append',
            headers: { Authorization: 'Bearer real-relay-upstream-key' },
            query: {},
            auth: { mode: 'custom', placement: 'bearer', keyPresent: true, authType: 'custom' },
            vertex: null,
            secretValues: ['real-relay-upstream-key'],
            warnings: [],
        };
    };
}

test('relay tokens are 192-bit single-use, verified in path AND credential, replay gets 403', async () => {
    upstream.reset();
    const relay = new LoopbackRelay({
        logger: silentLogger,
        resolveTargetAuth: makeRelayTargetStub('openai'),
        fetchImpl: (await import('node-fetch')).default,
    });
    try {
        const baseUrl = await relay.start();
        assert.match(baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
        assert.ok(relay.port > 0);
        assert.equal(relay._sweepTimer?.hasRef?.(), false, 'sweep timer must be unref()d');

        const reasoning = { enabled: true, schema: 'openai_effort', effort: 'high', bypassNativeReasoning: true };
        const registration = await relay.register({
            source: 'openai',
            model: 'gpt-5',
            reasoning,
            endpoint: {},
            requestBody: {},
            user,
        });
        assert.match(registration.token, /^[A-Za-z0-9_-]{32}$/);
        assert.equal(registration.token.length, 32);
        assert.equal(registration.url, `${baseUrl}/${registration.token}`);
        assert.ok(registration.expiresAt > Date.now());
        assert.equal(relay.pendingTokenCount, 1);

        const requestBody = JSON.stringify({ model: 'gpt-5', messages: [], stream: false });
        const url = `${registration.url}/chat/completions`;

        // Missing credential -> 403, token NOT consumed.
        const noCredential = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: requestBody });
        assert.equal(noCredential.status, 403);
        assert.equal(relay.pendingTokenCount, 1);

        // Wrong credential -> 403, token NOT consumed.
        const wrongCredential = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-token' }, body: requestBody });
        assert.equal(wrongCredential.status, 403);
        assert.equal(relay.pendingTokenCount, 1);

        // Correct path + credential -> 200 and token burned.
        const ok = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${registration.token}` }, body: requestBody });
        assert.equal(ok.status, 200);
        const okJson = await ok.json();
        assert.equal(okJson.choices[0].message.content, 'Hello from mock openai');
        assert.equal(relay.pendingTokenCount, 0);
        const upstreamRecord = upstream.lastPost('relay');
        assert.ok(upstreamRecord);
        assert.equal(upstreamRecord.path, '/relay/chat/completions');
        assert.equal(upstreamRecord.headers.authorization, 'Bearer real-relay-upstream-key');
        assert.equal(upstreamRecord.body.reasoning_effort, 'high');
        assert.equal(JSON.stringify(upstreamRecord).includes(registration.token), false);

        // Replay of the exact same request -> 403.
        const replay = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${registration.token}` }, body: requestBody });
        assert.equal(replay.status, 403);
        const replayJson = await replay.json();
        assert.equal(replayJson.error.type, 'relay_forbidden');

        // Unknown token in path with a valid token as credential -> 403, real token intact.
        const second = await relay.register({ source: 'openai', model: 'gpt-5', reasoning, endpoint: {}, requestBody: {}, user });
        assert.equal(relay.pendingTokenCount, 1);
        const wrongPath = await fetch(`${baseUrl}/not-the-token/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${second.token}` },
            body: requestBody,
        });
        assert.equal(wrongPath.status, 403);
        assert.equal(relay.pendingTokenCount, 1);
        const correctAgain = await fetch(`${second.url}/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${second.token}` },
            body: requestBody,
        });
        assert.equal(correctAgain.status, 200);
        assert.equal(relay.pendingTokenCount, 0);
    } finally {
        await relay.close();
    }
});

test('relay verifies Gemini query-key credential and swaps it for the real key', async () => {
    upstream.reset();
    const relay = new LoopbackRelay({ logger: silentLogger, resolveTargetAuth: makeRelayTargetStub('makersuite') });
    try {
        await relay.start();
        const registration = await relay.register({
            source: 'makersuite',
            model: 'gemini-2.5-pro',
            reasoning: { enabled: true, schema: 'gemini_thinking', geminiMode: 'level', effort: 'low', includeThoughts: true, bypassNativeReasoning: true },
            endpoint: {},
            requestBody: {},
            user,
        });
        const path = `${registration.url}/v1beta/models/gemini-2.5-pro:generateContent?key=${registration.token}`;

        // Missing query key -> 403 and token intact.
        const noKey = await fetch(`${registration.url}/v1beta/models/gemini-2.5-pro:generateContent`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ contents: [] }),
        });
        assert.equal(noKey.status, 403);
        assert.equal(relay.pendingTokenCount, 1);

        const ok = await fetch(path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig: { thinkingConfig: { thinkingBudget: 5 } } }),
        });
        assert.equal(ok.status, 200);
        const record = upstream.lastPost('relay');
        assert.ok(record);
        const upstreamUrl = new URL(record.path + record.search, 'http://x');
        assert.equal(record.path, '/relay/v1beta/models/gemini-2.5-pro:generateContent');
        assert.equal(upstreamUrl.searchParams.get('key'), 'real-relay-upstream-key');
        assert.deepEqual(record.body.generationConfig.thinkingConfig, { thinkingLevel: 'low', includeThoughts: true });
        assert.equal(relay.pendingTokenCount, 0);
    } finally {
        await relay.close();
    }
});

test('relay TTL sweep removes abandoned tokens and clean close() is idempotent', async () => {
    const relay = new LoopbackRelay({
        logger: silentLogger,
        ttlMs: 40,
        sweepIntervalMs: 60_000,
        resolveTargetAuth: makeRelayTargetStub('openai'),
    });
    await relay.start();
    const registration = await relay.register({
        source: 'openai',
        model: 'gpt-5',
        reasoning: { enabled: true, schema: 'openai_effort', effort: 'high' },
        endpoint: {},
        requestBody: {},
        user,
    });
    assert.equal(relay.pendingTokenCount, 1);
    await delay(70);
    assert.equal(relay.sweep(), 1);
    assert.equal(relay.pendingTokenCount, 0);
    const expired = await fetch(`${registration.url}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${registration.token}` },
        body: JSON.stringify({ model: 'gpt-5', messages: [] }),
    });
    assert.equal(expired.status, 403);

    const baseUrl = relay.baseUrl;
    await relay.close();
    await relay.close(); // idempotent
    assert.equal(relay.pendingTokenCount, 0);
    await assert.rejects(fetch(`${baseUrl}/anything`, { method: 'POST' }));
});

// ---------------------------------------------------------------------------
// /preview
// ---------------------------------------------------------------------------

test('POST /preview dry-runs transform + target resolution with full secret redaction', async () => {
    const response = await postPluginJson('/preview', {
        source: 'claude',
        model: 'claude-sonnet-4-6',
        reasoning: { enabled: true, schema: 'anthropic_budget', budgetTokens: 8192, bypassNativeReasoning: true, autoBumpMaxTokens: true, autoStripSampling: true },
        endpoint: {
            enabled: true,
            baseUrl: 'https://gateway.example.com/v1',
            pathMode: 'append',
            authMode: 'custom',
            customKey: 'super-secret-custom-key-987',
            authPlacement: 'x-api-key',
            customHeadersText: 'X-Title: Preview Test',
        },
        request: { stream: true },
    });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.ok, true);
    assert.equal(data.source, 'claude');
    assert.equal(data.method, 'POST');
    assert.equal(data.url, 'https://gateway.example.com/v1/messages');
    assert.equal(data.targetMode, 'custom');
    assert.equal(data.headers['x-api-key'], '***');
    assert.equal(data.headers['anthropic-version'], '2023-06-01');
    assert.equal(data.headers['X-Title'], 'Preview Test');
    assert.deepEqual(data.body.thinking, { type: 'enabled', budget_tokens: 8192 });
    assert.equal(data.body.max_tokens, 8192 + 1024);
    assert.equal('temperature' in data.body, false);
    assert.ok(data.warnings.some(line => line.includes('max_tokens')));
    assert.ok(data.applied.includes('schema:anthropic_budget'));
    assert.ok(Array.isArray(data.nativeBody.messages));
    const serialized = JSON.stringify(data);
    assert.equal(serialized.includes('super-secret-custom-key-987'), false);
    for (const secret of Object.values(TEST_SECRETS)) {
        assert.equal(serialized.includes(secret), false);
    }
});

test('POST /preview with official vault auth, Gemini streaming query and Vertex AI', async () => {
    const openai = await postPluginJson('/preview', {
        source: 'openai',
        model: 'gpt-5',
        reasoning: { enabled: true, schema: 'openai_effort', effort: 'high', bypassNativeReasoning: true },
        endpoint: { enabled: false },
        request: { stream: true },
    });
    assert.equal(openai.status, 200);
    const openaiData = await openai.json();
    assert.equal(openaiData.url, 'https://api.openai.com/v1/chat/completions');
    assert.equal(openaiData.headers.Authorization, '***');
    assert.equal(openaiData.body.reasoning_effort, 'high');
    assert.equal(JSON.stringify(openaiData).includes(TEST_SECRETS.api_key_openai), false);

    const gemini = await postPluginJson('/preview', {
        source: 'makersuite',
        model: 'gemini-2.5-pro',
        reasoning: { enabled: true, schema: 'gemini_thinking', geminiMode: 'budget', budgetTokens: 2048, includeThoughts: true, bypassNativeReasoning: true },
        endpoint: { enabled: false },
        request: { stream: true },
    });
    assert.equal(gemini.status, 200);
    const geminiData = await gemini.json();
    assert.equal(geminiData.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse&key=***');
    assert.deepEqual(geminiData.body.generationConfig.thinkingConfig, { thinkingBudget: 2048, includeThoughts: true });
    assert.equal(JSON.stringify(geminiData).includes(TEST_SECRETS.api_key_makersuite), false);

    const vertex = await postPluginJson('/preview', {
        source: 'vertexai',
        model: 'gemini-2.5-pro',
        reasoning: { enabled: true, schema: 'gemini_thinking', geminiMode: 'level', effort: 'high', includeThoughts: true, bypassNativeReasoning: true },
        endpoint: { enabled: false },
        request: { stream: false, vertexai_auth_mode: 'express', vertexai_region: 'europe-west4' },
    });
    assert.equal(vertex.status, 200);
    const vertexData = await vertex.json();
    assert.equal(vertexData.url, 'https://europe-west4-aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-pro:generateContent?key=***');
    assert.deepEqual(vertexData.body.generationConfig.thinkingConfig, { thinkingLevel: 'high', includeThoughts: true });
    assert.equal(JSON.stringify(vertexData).includes(TEST_SECRETS.api_key_vertexai), false);
});

test('POST /preview rejects bad input, injection attempts and missing custom keys', async () => {
    const unsupported = await postPluginJson('/preview', { source: 'openrouter', model: 'x' });
    assert.equal(unsupported.status, 400);
    assert.equal((await unsupported.json()).code, 'UNSUPPORTED_SOURCE');

    const injection = await postPluginJson('/preview', {
        source: 'openai',
        model: 'gpt-5',
        reasoning: { enabled: true },
        endpoint: {
            enabled: true,
            baseUrl: 'https://gateway.example.com/v1',
            authMode: 'none',
            customHeadersText: '{"X-Bad":"a\\r\\nInjected: 1"}',
        },
    });
    assert.equal(injection.status, 400);
    const injectionData = await injection.json();
    assert.equal(injectionData.ok, false);
    assert.equal(injectionData.code, 'HEADER_INJECTION');

    const missingKey = await postPluginJson('/preview', {
        source: 'openai',
        model: 'gpt-5',
        reasoning: { enabled: true },
        endpoint: { enabled: true, baseUrl: 'https://gateway.example.com/v1', authMode: 'custom', customKey: '' },
    });
    assert.equal(missingKey.status, 400);
    assert.equal((await missingKey.json()).code, 'MISSING_KEY');

    const badUrl = await postPluginJson('/preview', {
        source: 'openai',
        model: 'gpt-5',
        reasoning: { enabled: true },
        endpoint: { enabled: true, baseUrl: 'javascript:alert(1)', authMode: 'none' },
    });
    assert.equal(badUrl.status, 400);
    assert.equal((await badUrl.json()).code, 'INVALID_URL');
});

// ---------------------------------------------------------------------------
// /status: model discovery for all 9 sources
// ---------------------------------------------------------------------------

test('POST /status discovers models for all 9 sources with resolved vault auth', async () => {
    upstream.reset();
    const expectedModels = {
        openai: ['mock-model-1', 'mock-model-2'],
        claude: ['mock-model-1', 'mock-model-2'],
        makersuite: ['gemini-2.5-pro'],
        vertexai: ['gemini-2.5-pro', 'gemini-2.5-flash'],
        mistralai: ['mock-model-1', 'mock-model-2'],
        deepseek: ['mock-model-1', 'mock-model-2'],
        xai: ['mock-model-1', 'mock-model-2'],
        zai: ['mock-model-1', 'mock-model-2'],
        moonshot: ['mock-model-1', 'mock-model-2'],
    };
    const expectedPaths = {
        openai: '/openai/models',
        claude: '/claude/models',
        makersuite: '/makersuite/v1beta/models',
        vertexai: '/vertexai/v1beta1/publishers/google/models',
        mistralai: '/mistralai/models',
        deepseek: '/deepseek/models',
        xai: '/xai/models',
        zai: '/zai/models',
        moonshot: '/moonshot/models',
    };

    for (const source of Object.keys(expectedModels)) {
        const endpoint = {
            enabled: true,
            baseUrl: `${mock.baseUrl}/${source}`,
            pathMode: 'append',
            authMode: 'vault',
        };
        const response = await postPluginJson('/status', {
            source,
            model: modelFor(source),
            endpoint,
            request: {
                vertexai_auth_mode: 'express',
                vertexai_region: 'us-central1',
                zai_endpoint: 'coding',
            },
        });
        const data = await response.json();
        assert.equal(response.status, 200, `${source} status: ${JSON.stringify(data)}`);
        assert.ok(Array.isArray(data.data), `${source} data array`);
        assert.deepEqual(data.data.map(model => model.id), expectedModels[source], `${source} model ids`);

        const record = upstream.lastGet(source);
        assert.ok(record, `${source} upstream GET captured`);
        assert.equal(record.path, expectedPaths[source], `${source} status path`);
        if (source === 'claude') {
            assert.equal(record.headers['x-api-key'], TEST_SECRETS.api_key_claude);
            assert.equal(record.headers['anthropic-version'], '2023-06-01');
        } else if (source === 'makersuite' || source === 'vertexai') {
            const url = new URL(record.path + record.search, 'http://x');
            assert.equal(url.searchParams.get('key'), TEST_SECRETS[source === 'makersuite' ? 'api_key_makersuite' : 'api_key_vertexai']);
        } else {
            assert.equal(record.headers.authorization, `Bearer ${TEST_SECRETS[`api_key_${source}`]}`);
        }
    }
});

test('POST /status surfaces upstream failures, rejects unsupported sources and supports custom auth', async () => {
    upstream.reset();
    const failing = await postPluginJson('/status', {
        source: 'openai',
        model: 'gpt-5',
        endpoint: { enabled: true, baseUrl: `${mock.baseUrl}/fail`, pathMode: 'append', authMode: 'none' },
        request: {},
    });
    assert.equal(failing.status, 400, 'upstream 401 must be remapped so it never breaks ST Basic Auth');
    const failData = await failing.json();
    assert.equal(failData.error, true);
    assert.deepEqual(failData.data, []);
    assert.equal(failData.upstreamStatus, 401);
    assert.ok(failData.message.includes('401'));

    const unsupported = await postPluginJson('/status', { source: 'openrouter', model: 'x' });
    assert.equal(unsupported.status, 400);
    const unsupportedData = await unsupported.json();
    assert.equal(unsupportedData.error, true);

    upstream.reset();
    const customAuth = await postPluginJson('/status', {
        source: 'claude',
        model: 'claude-sonnet-4-6',
        endpoint: {
            enabled: true,
            baseUrl: `${mock.baseUrl}/claude`,
            pathMode: 'append',
            authMode: 'custom',
            customKey: 'claude-custom-key',
            authPlacement: 'custom-header',
            customHeaderName: 'X-API-Key-Custom',
            customHeadersText: 'X-Title: Status Test',
        },
        request: {},
    });
    assert.equal(customAuth.status, 200);
    const customData = await customAuth.json();
    assert.deepEqual(customData.data.map(model => model.id), ['mock-model-1', 'mock-model-2']);
    const record = upstream.lastGet('claude');
    assert.equal(record.headers['x-api-key-custom'], 'claude-custom-key');
    assert.equal(record.headers['x-title'], 'Status Test');
});

// ---------------------------------------------------------------------------
// Security / QA remediation regression tests
// ---------------------------------------------------------------------------

test('POST /preview redacts short (<4 char) custom auth header keys', async () => {
    const response = await postPluginJson('/preview', {
        source: 'openai',
        model: 'gpt-5',
        reasoning: { enabled: true, schema: 'openai_effort', effort: 'high' },
        endpoint: {
            enabled: true,
            baseUrl: 'https://gateway.example.com/v1',
            authMode: 'custom',
            customKey: 'z9',
            authPlacement: 'custom-header',
            customHeaderName: 'X-Tiny-Key',
        },
        request: { stream: true },
    });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.headers['X-Tiny-Key'], '***');
    assert.equal(JSON.stringify(data.headers).includes('z9'), false);
    assert.equal(JSON.stringify(data).includes('"z9"'), false);
});

test('POST /preview Vertex AI Full dry-run makes zero OAuth network calls and honors secret_id', async () => {
    const saUser = createTempUser({
        ...TEST_SECRETS,
        vertexai_service_account_json: [
            { id: 'sa-main', value: JSON.stringify({ project_id: 'sa-main-proj' }), label: 'Main', active: true },
            { id: 'sa-alt', value: JSON.stringify({ project_id: 'sa-alt-proj' }), label: 'Alt', active: false },
        ],
    });
    try {
        let oauthCalls = 0;
        const preview = await plugin.buildPreview({
            source: 'vertexai',
            model: 'gemini-2.5-pro',
            reasoning: { enabled: true, schema: 'gemini_thinking', geminiMode: 'budget', budgetTokens: -1, includeThoughts: true, bypassNativeReasoning: true },
            endpoint: { enabled: false },
            request: { stream: false, vertexai_auth_mode: 'full', vertexai_region: 'us-central1', secret_id: 'sa-alt' },
            user: saUser,
            deps: {
                getVertexAIAuth: async () => {
                    oauthCalls++;
                    throw new Error('OAuth network call must not happen during preview');
                },
            },
        });
        assert.equal(oauthCalls, 0, 'preview must skip live OAuth token exchange');
        assert.equal(preview.ok, true);
        assert.ok(preview.url.includes('/projects/sa-alt-proj/locations/us-central1/publishers/google/models/gemini-2.5-pro:generateContent'), preview.url);
        assert.equal(preview.headers.Authorization, '***');
        assert.equal(preview.body.generationConfig.thinkingConfig.thinkingBudget, -1);
        assert.equal(JSON.stringify(preview).includes('preview-placeholder-vertex-token'), false);
    } finally {
        saUser.cleanup();
    }
});

test('POST /status supports exact sibling /models, rejects arbitrary exact URLs and adds Mistral custom capabilities', async () => {
    upstream.reset();
    const exact = await postPluginJson('/status', {
        source: 'openai',
        model: 'gpt-5',
        endpoint: { enabled: true, baseUrl: `${mock.baseUrl}/openai/chat/completions`, pathMode: 'exact', authMode: 'none' },
        request: {},
    });
    assert.equal(exact.status, 200);
    const exactData = await exact.json();
    assert.deepEqual(exactData.data.map(model => model.id), ['mock-model-1', 'mock-model-2']);
    assert.equal(upstream.lastGet('openai').path, '/openai/models');

    const arbitrary = await postPluginJson('/status', {
        source: 'openai',
        model: 'gpt-5',
        endpoint: { enabled: true, baseUrl: `${mock.baseUrl}/openai/arbitrary`, pathMode: 'exact', authMode: 'none' },
        request: {},
    });
    assert.equal(arbitrary.status, 400);
    const arbitraryData = await arbitrary.json();
    assert.equal(arbitraryData.error, true);
    assert.ok(arbitraryData.message.includes('not supported for arbitrary exact URLs'), arbitraryData.message);

    const mistral = await postPluginJson('/status', {
        source: 'mistralai',
        model: 'mistral-large-latest',
        endpoint: { enabled: true, baseUrl: `${mock.baseUrl}/mistralai/chat/completions`, pathMode: 'exact', authMode: 'none' },
        request: {},
    });
    assert.equal(mistral.status, 200);
    const mistralData = await mistral.json();
    assert.deepEqual(mistralData.data.map(model => model.id), ['mock-model-1', 'mock-model-2']);
    for (const model of mistralData.data) {
        assert.deepEqual(model.capabilities, { completion_chat: true });
    }
    assert.equal(upstream.lastGet('mistralai').path, '/mistralai/models');
});

test('POST /status blocks 307 redirects when an auth key is present and redacts upstream secrets', async () => {
    upstream.reset();
    const redirected = await postPluginJson('/status', {
        source: 'openai',
        model: 'gpt-5',
        endpoint: { enabled: true, baseUrl: `${mock.baseUrl}/redirect`, pathMode: 'append', authMode: 'custom', customKey: 'redirect-secret-key-123' },
        request: {},
    });
    assert.equal(redirected.status, 502);
    const redirectedData = await redirected.json();
    assert.equal(redirectedData.error, true);
    assert.equal(JSON.stringify(redirectedData).includes('redirect-secret-key-123'), false);
    assert.ok(upstream.lastGet('redirect'), 'initial redirecting request was sent');
    assert.equal(upstream.requests.some(request => request.method === 'GET' && request.path.startsWith('/exfil')), false, 'redirect target must never be requested');

    const echoed = await postPluginJson('/status', {
        source: 'openai',
        model: 'gpt-5',
        endpoint: {
            enabled: true,
            baseUrl: `${mock.baseUrl}/echo`,
            pathMode: 'append',
            authMode: 'custom',
            customKey: 'echo-secret-key-456',
            authPlacement: 'query-key',
        },
        request: {},
    });
    assert.equal(echoed.status, 500);
    const echoedData = await echoed.json();
    assert.equal(echoedData.error, true);
    assert.equal(JSON.stringify(echoedData).includes('echo-secret-key-456'), false);
    assert.ok(echoedData.message.includes('***'), echoedData.message);

    // fetchImpl receives redirect:'manual' iff a key is present (for safe
    // same-origin redirect handling), and network errors carrying ?key= secrets
    // are redacted.
    let capturedOptions = null;
    const spyFetch = async (_url, options) => {
        capturedOptions = options;
        return { ok: true, status: 200, json: async () => ({ data: [{ id: 'spy-model' }] }) };
    };
    await handleStatus({
        source: 'openai',
        model: 'gpt-5',
        endpoint: { enabled: true, baseUrl: 'https://gw.example.com/v1', authMode: 'custom', customKey: 'spy-key-123' },
        request: {},
        user,
        fetchImpl: spyFetch,
    });
    assert.equal(capturedOptions.redirect, 'manual');
    await handleStatus({
        source: 'openai',
        model: 'gpt-5',
        endpoint: { enabled: true, baseUrl: 'https://gw.example.com/v1', authMode: 'none' },
        request: {},
        user,
        fetchImpl: spyFetch,
    });
    assert.equal(capturedOptions.redirect, 'follow');

    await assert.rejects(
        handleStatus({
            source: 'makersuite',
            model: 'gemini-2.5-pro',
            endpoint: {
                enabled: true,
                baseUrl: 'https://gw.example.com',
                authMode: 'custom',
                customKey: 'status-network-secret-789',
                authPlacement: 'query-key',
            },
            request: {},
            user,
            fetchImpl: async () => {
                throw new Error('request to https://gw.example.com/v1beta/models?key=status-network-secret-789 failed');
            },
        }),
        (error) => {
            assert.ok(error instanceof StatusHandlerError);
            assert.equal(error.message.includes('status-network-secret-789'), false);
            assert.ok(error.message.includes('***'), error.message);
            return true;
        },
    );
});

test('POST /generate early native failure revokes the unconsumed relay token immediately', async () => {
    upstream.reset();
    const endpoint = {
        enabled: true,
        baseUrl: `${mock.baseUrl}/claude-early-fail`,
        pathMode: 'append',
        authMode: 'vault',
    };
    const payload = buildGenerateBody('claude', {
        stream: false,
        reasoning: { enabled: true, schema: 'anthropic_budget', budgetTokens: 4096, bypassNativeReasoning: true },
        endpoint,
        extra: { messages: null, use_sysprompt: true },
    });
    const response = await postPluginJson('/generate', payload);
    assert.notEqual(response.status, 200);
    await delay(30);
    const health = await (await fetch(`${PLUGIN_URL}/health`)).json();
    assert.equal(health.relay.pendingTokens, 0, 'token must be revoked when the native handler fails before the relay');
    assert.equal(upstream.requests.some(request => request.method === 'POST' && request.path.startsWith('/claude-early-fail')), false);
});

test('relay network failures redact ?key= secrets from logs and client responses', async () => {
    const logs = [];
    const secret = 'relay-query-secret-987';
    const relay = new LoopbackRelay({
        logger: {
            info() { },
            debug() { },
            error(...args) { logs.push(args.map(String).join(' ')); },
            warn(...args) { logs.push(args.map(String).join(' ')); },
        },
        resolveTargetAuth: makeRelayTargetStub('makersuite'),
        fetchImpl: async (url, options) => {
            throw new Error(`FetchError: request to ${url} failed, reason: socket hang up (redirect=${options.redirect})`);
        },
    });
    try {
        await relay.start();
        const registration = await relay.register({
            source: 'makersuite',
            model: 'gemini-2.5-pro',
            reasoning: { enabled: true, schema: 'passthrough' },
            endpoint: {},
            requestBody: {},
            user,
        });
        const response = await fetch(`${registration.url}/v1beta/models/gemini-2.5-pro:generateContent?key=${registration.token}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ contents: [] }),
        });
        assert.equal(response.status, 502);
        const text = await response.text();
        assert.equal(text.includes('real-relay-upstream-key'), false);
        const joinedLogs = logs.join('\n');
        assert.equal(joinedLogs.includes('real-relay-upstream-key'), false, 'upstream secret must never be logged');
        assert.ok(joinedLogs.includes('***'), 'logged fetch error should be redacted');
    } finally {
        await relay.close();
    }
});

test('relay passes redirect:error when auth key is present and redirect:follow otherwise', async () => {
    async function runCase(keyPresent) {
        let capturedOptions = null;
        const relay = new LoopbackRelay({
            logger: silentLogger,
            resolveTargetAuth: async ({ sourceId, model }) => ({
                sourceId,
                model,
                targetMode: 'custom',
                baseUrl: `${mock.baseUrl}/relay`,
                pathMode: 'append',
                headers: {},
                query: {},
                auth: { mode: 'custom', placement: 'bearer', keyPresent, authType: 'custom' },
                authHeaderName: 'authorization',
                vertex: null,
                secretValues: ['relay-redirect-secret-123'],
                warnings: [],
            }),
            fetchImpl: async (_url, options) => {
                capturedOptions = options;
                return { status: 200, headers: { get: () => 'application/json' }, body: null };
            },
        });
        try {
            await relay.start();
            const registration = await relay.register({
                source: 'openai',
                model: 'gpt-5',
                reasoning: { enabled: true, schema: 'openai_effort', effort: 'high' },
                endpoint: {},
                requestBody: {},
                user,
            });
            const response = await fetch(`${registration.url}/chat/completions`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${registration.token}` },
                body: JSON.stringify({ model: 'gpt-5', messages: [] }),
            });
            assert.equal(response.status, 200);
            return capturedOptions;
        } finally {
            await relay.close();
        }
    }
    assert.equal((await runCase(true)).redirect, 'manual');
    assert.equal((await runCase(false)).redirect, 'follow');
});

test('relay returns uniform 403 for malformed percent-encoding in the path', async () => {
    const relay = new LoopbackRelay({ logger: silentLogger, resolveTargetAuth: makeRelayTargetStub('openai') });
    try {
        const baseUrl = await relay.start();
        const response = await fetch(`${baseUrl}/%E0%A4%A/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
        });
        assert.equal(response.status, 403);
        const data = await response.json();
        assert.equal(data.error.type, 'relay_forbidden');
    } finally {
        await relay.close();
    }
});

test('relay revoke removes tokens immediately and enforces the pending-token cap', async () => {
    const relay = new LoopbackRelay({
        logger: silentLogger,
        resolveTargetAuth: makeRelayTargetStub('openai'),
        sweepIntervalMs: 60_000,
    });
    try {
        const baseUrl = await relay.start();
        const first = await relay.register({
            source: 'openai',
            model: 'gpt-5',
            reasoning: { enabled: true, schema: 'openai_effort', effort: 'high' },
            endpoint: {},
            requestBody: {},
            user,
        });
        assert.equal(relay.pendingTokenCount, 1);
        assert.equal(relay.revoke(first.token), true);
        assert.equal(relay.pendingTokenCount, 0);
        assert.equal(relay.revoke(first.token), false);
        const revokedResponse = await fetch(`${baseUrl}/${first.token}/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${first.token}` },
            body: JSON.stringify({ model: 'gpt-5', messages: [] }),
        });
        assert.equal(revokedResponse.status, 403);

        for (let i = 0; i < MAX_PENDING_TOKENS; i++) {
            await relay.register({
                source: 'openai',
                model: 'gpt-5',
                reasoning: { enabled: true, schema: 'openai_effort', effort: 'high' },
                endpoint: {},
                requestBody: {},
                user,
            });
        }
        assert.equal(relay.pendingTokenCount, MAX_PENDING_TOKENS);
        await assert.rejects(
            relay.register({
                source: 'openai',
                model: 'gpt-5',
                reasoning: { enabled: true, schema: 'openai_effort', effort: 'high' },
                endpoint: {},
                requestBody: {},
                user,
            }),
            (error) => {
                assert.equal(error.statusCode, 503);
                assert.ok(error.message.includes('Too many pending relay tokens'));
                return true;
            },
        );
        assert.equal(relay.pendingTokenCount, MAX_PENDING_TOKENS);
    } finally {
        await relay.close();
    }
});

test('CRITICAL #4: POST /status dispatches model discovery by effective wire protocol', async () => {
    // 1) openai source re-homed to anthropic_messages -> Anthropic headers + x-api-key placement.
    upstream.reset();
    let response = await postPluginJson('/status', {
        source: 'openai',
        model: 'gpt-5',
        endpoint: { enabled: true, baseUrl: `${mock.baseUrl}/status-anth`, pathMode: 'append', authMode: 'vault' },
        protocol: { mode: 'anthropic_messages', anthropicBeta: 'tools-2024-05-16' },
        request: { stream: false },
    });
    assert.equal(response.status, 200);
    let data = await response.json();
    assert.deepEqual(data.data.map(item => item.id), ['mock-model-1', 'mock-model-2']);
    let get = upstream.requests.find(record => record.method === 'GET' && record.path === '/status-anth/models');
    assert.ok(get, 'anthropic models endpoint called');
    assert.equal(get.headers['x-api-key'], TEST_SECRETS.api_key_openai);
    assert.equal(get.headers['anthropic-version'], '2023-06-01');
    assert.equal(get.headers['anthropic-beta'], 'tools-2024-05-16');
    assert.equal(get.headers.authorization, undefined);

    // 2) makersuite -> google_interactions (AI Studio): x-goog-api-key + Api-Revision + version path.
    upstream.reset();
    response = await postPluginJson('/status', {
        source: 'makersuite',
        model: 'gemini-2.5-pro',
        endpoint: { enabled: true, baseUrl: `${mock.baseUrl}/status-gi`, pathMode: 'append', authMode: 'vault' },
        protocol: { mode: 'google_interactions', interactionsApiVersion: 'v1beta', interactionsApiRevision: '2026-01-01' },
        request: { stream: false },
    });
    assert.equal(response.status, 200);
    data = await response.json();
    assert.deepEqual(data.data.map(item => item.id), ['gemini-2.5-pro']);
    get = upstream.requests.find(record => record.method === 'GET' && record.path === '/status-gi/v1beta/models');
    assert.ok(get, 'AI Studio interactions models endpoint called');
    assert.equal(get.headers['x-goog-api-key'], TEST_SECRETS.api_key_makersuite);
    assert.equal(get.headers['api-revision'], '2026-01-01');
    assert.equal(get.headers.authorization, undefined);

    // 3) makersuite -> openai_responses: Bearer placement, data[] parsing.
    upstream.reset();
    response = await postPluginJson('/status', {
        source: 'makersuite',
        model: 'gemini-2.5-pro',
        endpoint: { enabled: true, baseUrl: `${mock.baseUrl}/status-resp`, pathMode: 'append', authMode: 'vault' },
        protocol: { mode: 'openai_responses' },
        request: { stream: false },
    });
    assert.equal(response.status, 200);
    data = await response.json();
    assert.deepEqual(data.data.map(item => item.id), ['mock-model-1', 'mock-model-2']);
    get = upstream.requests.find(record => record.method === 'GET' && record.path === '/status-resp/models');
    assert.ok(get, 'responses models endpoint called');
    assert.equal(get.headers.authorization, `Bearer ${TEST_SECRETS.api_key_makersuite}`);

    // 4) Exact URLs with /responses, /interactions, /conversations derive sibling /models.
    const exactCases = [
        { source: 'openai', protocol: 'openai_responses', suffix: 'responses' },
        { source: 'openai', protocol: 'google_interactions', suffix: 'interactions' },
        { source: 'mistralai', protocol: 'mistral_conversations', suffix: 'conversations' },
    ];
    for (const testCase of exactCases) {
        upstream.reset();
        const flag = `exact-${testCase.suffix}`;
        response = await postPluginJson('/status', {
            source: testCase.source,
            model: testCase.source === 'openai' ? 'gpt-5' : 'mistral-large-latest',
            endpoint: {
                enabled: true,
                baseUrl: `${mock.baseUrl}/${flag}/${testCase.suffix}`,
                pathMode: 'exact',
                authMode: 'vault',
            },
            protocol: { mode: testCase.protocol },
            request: { stream: false },
        });
        assert.equal(response.status, 200, `${testCase.protocol} exact status HTTP`);
        data = await response.json();
        assert.deepEqual(data.data.map(item => item.id), ['mock-model-1', 'mock-model-2'], `${testCase.protocol} exact models`);
        get = upstream.requests.find(record => record.method === 'GET' && record.path === `/${flag}/models`);
        assert.ok(get, `${testCase.protocol} exact sibling /models called (${upstream.requests.map(r => r.path).join(',')})`);
        if (testCase.source === 'mistralai') {
            assert.equal(data.data[0].capabilities.completion_chat, true, 'mistral non-native exact adds capabilities');
        }
    }

    // 5) openai -> gemini_generate: query ?key= placement (unless explicit).
    upstream.reset();
    response = await postPluginJson('/status', {
        source: 'openai',
        model: 'gpt-5',
        endpoint: { enabled: true, baseUrl: `${mock.baseUrl}/status-gem`, pathMode: 'append', authMode: 'vault' },
        protocol: { mode: 'gemini_generate', geminiApiVersion: 'v1' },
        request: { stream: false },
    });
    assert.equal(response.status, 200);
    get = upstream.requests.find(record => record.method === 'GET' && record.path === '/status-gem/v1/models');
    assert.ok(get, 'gemini_generate models endpoint called');
    assert.equal(new URL(get.path + get.search, 'http://x').searchParams.get('key'), TEST_SECRETS.api_key_openai);
    assert.equal(get.headers.authorization, undefined);

    // 6) openai -> vertex_generate: Vertex publisher models endpoint with Bearer.
    upstream.reset();
    response = await postPluginJson('/status', {
        source: 'openai',
        model: 'gpt-5',
        endpoint: { enabled: true, baseUrl: `${mock.baseUrl}/status-vg`, pathMode: 'append', authMode: 'vault' },
        protocol: { mode: 'vertex_generate' },
        request: { stream: false },
    });
    assert.equal(response.status, 200);
    data = await response.json();
    assert.deepEqual(data.data.map(item => item.id), ['gemini-2.5-pro', 'gemini-2.5-flash']);
    get = upstream.requests.find(record => record.method === 'GET' && record.path === '/status-vg/v1beta1/publishers/google/models');
    assert.ok(get, 'vertex_generate models endpoint called');
    assert.equal(get.headers.authorization, `Bearer ${TEST_SECRETS.api_key_openai}`);

    // 7) Vertex Interactions on a non-vertexai source with vertexProjectId uses Vertex models + Bearer.
    upstream.reset();
    response = await postPluginJson('/status', {
        source: 'makersuite',
        model: 'gemini-2.5-pro',
        endpoint: {
            enabled: true,
            baseUrl: `${mock.baseUrl}/status-givtx`,
            pathMode: 'append',
            authMode: 'custom',
            customKey: 'vertex-status-key',
        },
        protocol: {
            mode: 'google_interactions',
            interactionsTarget: 'vertex',
            vertexProjectId: 'proj-status',
            vertexRegion: 'us-central1',
        },
        request: { stream: false },
    });
    assert.equal(response.status, 200);
    data = await response.json();
    assert.deepEqual(data.data.map(item => item.id), ['gemini-2.5-pro', 'gemini-2.5-flash']);
    get = upstream.requests.find(record => record.method === 'GET' && record.path === '/status-givtx/v1beta1/publishers/google/models');
    assert.ok(get, 'vertex interactions models endpoint called');
    assert.equal(get.headers.authorization, 'Bearer vertex-status-key');
});

test('MEDIUM #14: POST /status refuses redirects when custom headers are present without an API key', async () => {
    upstream.reset();
    const response = await postPluginJson('/status', {
        source: 'openai',
        model: 'gpt-5',
        endpoint: {
            enabled: true,
            baseUrl: `${mock.baseUrl}/header-redir/redirect`,
            pathMode: 'append',
            authMode: 'none',
            customHeadersText: 'X-Audit: a',
        },
        protocol: { mode: 'openai_responses' },
        request: { stream: false },
    });
    assert.equal(response.status, 502);
    const exfil = upstream.requests.filter(record => record.path.startsWith('/exfil'));
    assert.equal(exfil.length, 0, 'redirect target must never be requested');
});

test('MEDIUM #15: POST /status rejects Vertex Interactions without a project id instead of building /projects/locations/', async () => {
    upstream.reset();
    const response = await postPluginJson('/status', {
        source: 'openai',
        model: 'gpt-5',
        endpoint: {
            enabled: true,
            baseUrl: `${mock.baseUrl}/status-vertex-noproj`,
            pathMode: 'append',
            authMode: 'custom',
            customKey: 'k',
        },
        protocol: { mode: 'google_interactions', interactionsTarget: 'vertex' },
        request: { stream: false },
    });
    assert.equal(response.status, 400);
    const payload = await response.json();
    assert.equal(payload.code, 'VERTEX_PROJECT');
    assert.equal(upstream.requests.some(record => record.path.includes('/projects/locations/')), false);
});

// ---------------------------------------------------------------------------
// Real-world connection bug regressions (fixes #1 & #2)
// ---------------------------------------------------------------------------

test('Fix #1: Google /status breaks cleanly on repeated nextPageToken instead of returning 502', async () => {
    upstream.reset();
    const response = await postPluginJson('/status', {
        source: 'makersuite',
        model: 'gemini-2.5-pro',
        endpoint: {
            enabled: true,
            baseUrl: `${mock.baseUrl}/repeat-token`,
            pathMode: 'append',
            authMode: 'custom',
            customKey: 'repeat-secret-key',
        },
        request: { stream: false },
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.deepEqual(payload.data.map(m => m.id), ['gemini-2.5-pro', 'gemini-2.5-flash']);
    const gets = upstream.requests.filter(r => r.method === 'GET' && r.path.startsWith('/repeat-token/'));
    assert.equal(gets.length, 2, 'stops after detecting repeated nextPageToken on page 2');
});

test('Fix #1 property: collectGoogleModels handles arbitrary duplicate/finite pagination sequences and page 2+ errors', async () => {
    // Sequences of tokens across pages; null ends pagination, 'ERR' throws on that page.
    const sequences = [
        [{ models: ['a', 'b'], next: null }],
        [{ models: ['a', 'b'], next: 't1' }, { models: ['b', 'c'], next: 't1' }],
        [{ models: ['a'], next: 't1' }, { models: ['b'], next: 't2' }, { models: ['c'], next: 't1' }],
        [{ models: ['a'], next: 't1' }, { models: ['b'], next: 't2' }, { models: ['c'], next: 't2' }],
        [{ models: ['a', 'b'], next: 't1' }, { err: 500 }],
        [{ models: ['a'], next: 't1' }, { models: ['b'], next: 't2' }, { err: 502 }],
        [{ models: ['a'], next: 't1' }, { missingArray: true }],
    ];
    for (let idx = 0; idx < sequences.length; idx++) {
        const pages = sequences[idx];
        let callCount = 0;
        const result = await handleStatus({
            source: 'makersuite',
            model: 'gemini-2.5-pro',
            endpoint: { enabled: true, baseUrl: 'https://gw.example.com', authMode: 'custom', customKey: 'prop-key' },
            request: {},
            user,
            fetchImpl: async () => {
                const page = pages[Math.min(callCount, pages.length - 1)];
                callCount++;
                if (page.err) {
                    return { ok: false, status: page.err, statusText: 'Err', text: async () => 'page boom', headers: { get: () => null } };
                }
                if (page.missingArray) {
                    return { ok: true, status: 200, json: async () => ({ unexpected: true }), headers: { get: () => null } };
                }
                return {
                    ok: true,
                    status: 200,
                    headers: { get: () => null },
                    json: async () => ({
                        models: page.models.map(id => ({ name: `models/${id}`, supportedGenerationMethods: ['generateContent'] })),
                        ...(page.next ? { nextPageToken: page.next } : {}),
                    }),
                };
            },
        });
        const ids = result.data.map(m => m.id);
        assert.ok(ids.length > 0, `sequence ${idx} must return collected models`);
        assert.equal(new Set(ids).size, ids.length, `sequence ${idx} models must be deduplicated`);
        assert.ok(callCount <= pages.length, `sequence ${idx} must terminate promptly`);
    }

    // Page 0 error MUST still throw.
    await assert.rejects(
        handleStatus({
            source: 'makersuite',
            model: 'gemini-2.5-pro',
            endpoint: { enabled: true, baseUrl: 'https://gw.example.com', authMode: 'custom', customKey: 'prop-key' },
            request: {},
            user,
            fetchImpl: async () => ({ ok: false, status: 500, statusText: 'Boom', text: async () => 'p0 fail', headers: { get: () => null } }),
        }),
        error => error instanceof StatusHandlerError && error.status === 500,
    );

    // Vertex repeated token + page 2 failure also return collected models.
    let vCalls = 0;
    const vertexResult = await handleStatus({
        source: 'vertexai',
        model: 'gemini-2.5-pro',
        endpoint: { enabled: true, baseUrl: 'https://gw.example.com', authMode: 'custom', customKey: 'v-key' },
        request: {},
        user,
        fetchImpl: async () => {
            vCalls++;
            if (vCalls === 1) {
                return {
                    ok: true,
                    status: 200,
                    headers: { get: () => null },
                    json: async () => ({
                        publisherModels: [{ name: 'publishers/google/models/gemini-2.5-pro' }],
                        nextPageToken: 'vt1',
                    }),
                };
            }
            return {
                ok: true,
                status: 200,
                headers: { get: () => null },
                json: async () => ({
                    publisherModels: [{ name: 'publishers/google/models/gemini-2.5-pro' }],
                    nextPageToken: 'vt1',
                }),
            };
        },
    });
    assert.deepEqual(vertexResult.data.map(m => m.id), ['gemini-2.5-pro']);
    assert.equal(vCalls, 2);
});

test('Fix #1: POST /status fromStConnect bypasses 404/405/501 and makersuite non-auth errors while preserving 401/403 and raw errors when false', async () => {
    for (const code of [404, 405, 501]) {
        const bypassed = await postPluginJson('/status', {
            source: 'openai',
            model: 'gpt-5',
            fromStConnect: true,
            endpoint: { enabled: true, baseUrl: `${mock.baseUrl}/status-code-${code}`, pathMode: 'append', authMode: 'custom', customKey: 'secret-k' },
            request: {},
        });
        assert.equal(bypassed.status, 200, `fromStConnect must bypass HTTP ${code}`);
        const bpData = await bypassed.json();
        assert.equal(bpData.error, true);
        assert.equal(bpData.bypass, true);
        assert.deepEqual(bpData.data, []);

        const raw = await postPluginJson('/status', {
            source: 'openai',
            model: 'gpt-5',
            fromStConnect: false,
            endpoint: { enabled: true, baseUrl: `${mock.baseUrl}/status-code-${code}`, pathMode: 'append', authMode: 'custom', customKey: 'secret-k' },
            request: {},
        });
        assert.equal(raw.status, code, `fromStConnect:false must surface raw HTTP ${code}`);
    }

    // makersuite non-auth error (500) bypasses on fromStConnect:true, surfaces on false.
    const msBypass = await postPluginJson('/status', {
        source: 'makersuite',
        model: 'gemini-2.5-pro',
        fromStConnect: true,
        endpoint: { enabled: true, baseUrl: `${mock.baseUrl}/status-code-500`, pathMode: 'append', authMode: 'custom', customKey: 'secret-k' },
        request: {},
    });
    assert.equal(msBypass.status, 200);
    const msBpData = await msBypass.json();
    assert.equal(msBpData.error, true);
    assert.equal(msBpData.bypass, true);

    const msRaw = await postPluginJson('/status', {
        source: 'makersuite',
        model: 'gemini-2.5-pro',
        fromStConnect: false,
        endpoint: { enabled: true, baseUrl: `${mock.baseUrl}/status-code-500`, pathMode: 'append', authMode: 'custom', customKey: 'secret-k' },
        request: {},
    });
    assert.equal(msRaw.status, 500);

    // Non-makersuite 500 must NOT bypass even with fromStConnect:true.
    const oai500 = await postPluginJson('/status', {
        source: 'openai',
        model: 'gpt-5',
        fromStConnect: true,
        endpoint: { enabled: true, baseUrl: `${mock.baseUrl}/status-code-500`, pathMode: 'append', authMode: 'custom', customKey: 'secret-k' },
        request: {},
    });
    assert.equal(oai500.status, 500);

    // 401 and 403 MUST fail even for makersuite with fromStConnect:true.
    for (const source of ['openai', 'makersuite']) {
        const auth401 = await postPluginJson('/status', {
            source,
            model: source === 'makersuite' ? 'gemini-2.5-pro' : 'gpt-5',
            fromStConnect: true,
            endpoint: { enabled: true, baseUrl: `${mock.baseUrl}/status-code-401`, pathMode: 'append', authMode: 'custom', customKey: 'bad-key' },
            request: {},
        });
        assert.equal(auth401.status, 400, `${source} 401 must not bypass`);

        const auth403 = await postPluginJson('/status', {
            source,
            model: source === 'makersuite' ? 'gemini-2.5-pro' : 'gpt-5',
            fromStConnect: true,
            endpoint: { enabled: true, baseUrl: `${mock.baseUrl}/status-code-403`, pathMode: 'append', authMode: 'custom', customKey: 'bad-key' },
            request: {},
        });
        assert.equal(auth403.status, 403, `${source} 403 must not bypass`);
    }
});

test('Fix #2: POST /status follows same-origin 308 trailing-slash redirect with credentials', async () => {
    upstream.reset();
    const response = await postPluginJson('/status', {
        source: 'openai',
        model: 'gpt-5',
        endpoint: {
            enabled: true,
            baseUrl: `${mock.baseUrl}/same-origin-308`,
            pathMode: 'append',
            authMode: 'custom',
            customKey: 'same-origin-key-789',
        },
        request: {},
    });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.deepEqual(data.data.map(m => m.id), ['same-origin-308-model']);
    const hit1 = upstream.requests.find(r => r.path === '/same-origin-308/models');
    const hit2 = upstream.requests.find(r => r.path === '/same-origin-308/models/');
    assert.ok(hit1 && hit2, 'must follow same-origin 308 to trailing-slash path');
    assert.equal(hit2.headers.authorization, 'Bearer same-origin-key-789');
});
