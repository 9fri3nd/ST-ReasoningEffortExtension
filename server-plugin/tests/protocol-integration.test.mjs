import test from 'node:test';
import assert from 'node:assert/strict';

import {
    ensureConfigPath,
    createTempUser,
    TEST_SECRETS,
    startHttpServer,
    closeHttpServer,
    readJsonBody,
    sleepUntilAborted,
} from './helpers.mjs';

ensureConfigPath();

const express = (await import('express')).default;
const plugin = await import('../index.js');
const { WIRE_PROTOCOLS, WIRE_PROTOCOL_IDS, ST_DIALECTS, NATIVE_WIRE_BY_SOURCE } = await import('../protocols/index.js');

const SOURCES = ['openai', 'claude', 'makersuite', 'vertexai', 'mistralai', 'deepseek', 'xai', 'zai', 'moonshot'];
const WIRE_PROTOCOL_MODES = ['openai_chat', 'openai_responses', 'anthropic_messages', 'gemini_generate', 'vertex_generate', 'google_interactions', 'mistral_conversations'];

const MODEL_FOR_SOURCE = {
    openai: 'gpt-5',
    claude: 'claude-sonnet-4-6',
    makersuite: 'gemini-2.5-pro',
    vertexai: 'gemini-2.5-pro',
    mistralai: 'mistral-large-latest',
    deepseek: 'deepseek-chat',
    xai: 'grok-4',
    zai: 'glm-5.2',
    moonshot: 'kimi-k2.5',
};

const ST_DIALECT_FOR_SOURCE = {
    openai: 'st_openai', claude: 'st_anthropic', makersuite: 'st_gemini', vertexai: 'st_gemini',
    mistralai: 'st_openai', deepseek: 'st_openai', xai: 'st_openai', zai: 'st_openai', moonshot: 'st_openai',
};

// ---------------------------------------------------------------------------
// Mock upstream: protocol-aware JSON + SSE + error responder
// ---------------------------------------------------------------------------

const upstream = {
    requests: [],
    /** @param {(record: any) => boolean} filter */
    lastPost(filter) {
        return [...this.requests].reverse().find(record => record.method === 'POST' && filter(record));
    },
    reset() {
        this.requests.length = 0;
    },
};

function detectProtocol(pathname) {
    if (pathname.endsWith('/chat/completions')) return 'openai_chat';
    if (pathname.endsWith('/responses')) return 'openai_responses';
    if (pathname.endsWith('/messages')) return 'anthropic_messages';
    if (/\/interactions$/.test(pathname)) return 'google_interactions';
    if (pathname.endsWith('/conversations')) return 'mistral_conversations';
    if (/:streamGenerateContent$|:generateContent$/.test(pathname)) {
        return /\/publishers\/google\/models\//.test(pathname) ? 'vertex_generate' : 'gemini_generate';
    }
    return null;
}

function sseFrame(obj, event = null) {
    return `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(obj)}\n\n`;
}

function jsonResponseFor(protocol, model, responseText, reasoningText) {
    switch (protocol) {
        case 'openai_chat':
            return {
                id: 'chat-1', model,
                choices: [{ index: 0, message: { role: 'assistant', content: responseText, reasoning_content: reasoningText }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 1, completion_tokens: 2 },
            };
        case 'openai_responses':
            return {
                id: 'resp-1', model, status: 'completed',
                output: [
                    { type: 'reasoning', summary: [{ type: 'summary_text', text: reasoningText }] },
                    { type: 'message', content: [{ type: 'output_text', text: responseText }] },
                ],
                usage: { input_tokens: 1, output_tokens: 2 },
            };
        case 'anthropic_messages':
            return {
                id: 'msg-1', model,
                content: [{ type: 'thinking', thinking: reasoningText, signature: 'sig-1' }, { type: 'text', text: responseText }],
                stop_reason: 'end_turn',
                usage: { input_tokens: 1, output_tokens: 2 },
            };
        case 'gemini_generate':
        case 'vertex_generate':
            return {
                candidates: [{ content: { role: 'model', parts: [{ text: reasoningText, thought: true }, { text: responseText }] }, finishReason: 'STOP' }],
                usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 2, totalTokenCount: 3 },
            };
        case 'google_interactions':
            return {
                id: 'int-1', model, status: 'completed',
                steps: [
                    { type: 'thought', summary: [{ type: 'text', text: reasoningText }], signature: 'isig-1' },
                    { type: 'model_output', content: [{ type: 'text', text: responseText }] },
                ],
                usage: { input_tokens: 1, output_tokens: 2 },
            };
        case 'mistral_conversations':
            return {
                conversation_id: 'conv-1', model,
                outputs: [{ type: 'message.output', content: [{ type: 'thinking', thinking: [{ type: 'text', text: reasoningText }] }, { type: 'text', text: responseText }] }],
                usage: { prompt_tokens: 1, completion_tokens: 2 },
            };
        default:
            throw new Error(`mock cannot build JSON for ${protocol}`);
    }
}

function sseResponseFor(protocol, model, responseText, reasoningText) {
    // Split both strings so streaming concatenation is actually exercised.
    const r1 = reasoningText.slice(0, 7);
    const r2 = reasoningText.slice(7);
    const t1 = responseText.slice(0, 8);
    const t2 = responseText.slice(8);
    switch (protocol) {
        case 'openai_chat':
            return [
                sseFrame({ choices: [{ delta: { reasoning_content: r1 } }] }),
                sseFrame({ choices: [{ delta: { reasoning_content: r2 } }] }),
                sseFrame({ choices: [{ delta: { content: t1 } }] }),
                sseFrame({ choices: [{ delta: { content: t2 } }] }),
                sseFrame({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 2 } }),
                'data: [DONE]\n\n',
            ].join('');
        case 'openai_responses':
            return [
                sseFrame({ type: 'response.created', response: { id: 'resp-1', model } }),
                sseFrame({ type: 'response.reasoning_summary_text.delta', delta: r1 }),
                sseFrame({ type: 'response.reasoning_summary_text.delta', delta: r2 }),
                sseFrame({ type: 'response.output_text.delta', delta: t1 }),
                sseFrame({ type: 'response.output_text.delta', delta: t2 }),
                sseFrame({ type: 'response.completed', response: { id: 'resp-1', status: 'completed', usage: { input_tokens: 1, output_tokens: 2 } } }),
            ].join('');
        case 'anthropic_messages':
            return [
                sseFrame({ type: 'message_start', message: { id: 'msg-1', model, usage: { input_tokens: 1 } } }, 'message_start'),
                sseFrame({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }, 'content_block_start'),
                sseFrame({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: r1 } }, 'content_block_delta'),
                sseFrame({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: r2 } }, 'content_block_delta'),
                sseFrame({ type: 'content_block_stop', index: 0 }, 'content_block_stop'),
                sseFrame({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }, 'content_block_start'),
                sseFrame({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: t1 } }, 'content_block_delta'),
                sseFrame({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: t2 } }, 'content_block_delta'),
                sseFrame({ type: 'content_block_stop', index: 1 }, 'content_block_stop'),
                sseFrame({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }, 'message_delta'),
                sseFrame({ type: 'message_stop' }, 'message_stop'),
            ].join('');
        case 'gemini_generate':
        case 'vertex_generate':
            return [
                sseFrame({ candidates: [{ content: { role: 'model', parts: [{ text: r1, thought: true }] } }] }),
                sseFrame({ candidates: [{ content: { role: 'model', parts: [{ text: r2, thought: true }] } }] }),
                sseFrame({ candidates: [{ content: { role: 'model', parts: [{ text: t1 }] } }] }),
                sseFrame({ candidates: [{ content: { role: 'model', parts: [{ text: t2 }] } }] }),
                sseFrame({ candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 2, totalTokenCount: 3 } }),
            ].join('');
        case 'google_interactions':
            return [
                sseFrame({ event_type: 'interaction.created', interaction: { id: 'int-1', model } }, 'interaction.created'),
                sseFrame({ event_type: 'step.start', index: 0, step: { type: 'thought', summary: [{ type: 'text', text: r1 }] } }, 'step.start'),
                sseFrame({ event_type: 'step.delta', index: 0, delta: { type: 'thought_summary', content: { text: r2 } } }, 'step.delta'),
                sseFrame({ event_type: 'step.stop', index: 0 }, 'step.stop'),
                sseFrame({ event_type: 'step.start', index: 1, step: { type: 'model_output', content: [{ type: 'text', text: t1 }] } }, 'step.start'),
                sseFrame({ event_type: 'step.delta', index: 1, delta: { type: 'text', text: t2 } }, 'step.delta'),
                sseFrame({ event_type: 'step.stop', index: 1 }, 'step.stop'),
                sseFrame({ event_type: 'interaction.completed', interaction: { id: 'int-1', status: 'completed', usage: { input_tokens: 1, output_tokens: 2 } } }, 'interaction.completed'),
            ].join('');
        case 'mistral_conversations':
            return [
                sseFrame({ type: 'conversation.response.started', conversation_id: 'conv-1', model }, 'conversation.response.started'),
                sseFrame({ type: 'message.output.delta', content: [{ type: 'thinking', thinking: [{ type: 'text', text: r1 }] }] }, 'message.output.delta'),
                sseFrame({ type: 'message.output.delta', content: [{ type: 'thinking', thinking: [{ type: 'text', text: r2 }] }] }, 'message.output.delta'),
                sseFrame({ type: 'message.output.delta', content: t1 }, 'message.output.delta'),
                sseFrame({ type: 'message.output.delta', content: t2 }, 'message.output.delta'),
                sseFrame({ type: 'conversation.response.done', usage: { prompt_tokens: 1, completion_tokens: 2 } }, 'conversation.response.done'),
            ].join('');
        default:
            throw new Error(`mock cannot build SSE for ${protocol}`);
    }
}

async function mockHandler(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const flag = url.pathname.split('/')[1] || '';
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
        headers: { ...req.headers },
        body,
        aborted: false,
        finished: false,
    };
    upstream.requests.push(record);
    res.on('close', () => {
        if (!record.finished) record.aborted = true;
    });

    const protocol = detectProtocol(url.pathname) || 'openai_chat';
    const model = typeof body.model === 'string' ? body.model : 'mock-model';
    const responseText = `Hello from ${protocol}.`;
    const reasoningText = 'Matrix thought.';

    if (flag === 'err') {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `upstream 429 leak ${TEST_SECRETS.api_key_openai}` } }));
        record.finished = true;
        return;
    }
    if (flag === 'redir') {
        res.writeHead(307, { location: `${exfilMock.baseUrl}/redirect-target${url.pathname}` });
        res.end();
        record.finished = true;
        return;
    }
    if (flag === 'sseerr') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.end([
            sseFrame({ type: 'response.created', response: { id: 'resp-err', model } }),
            sseFrame({ type: 'response.failed', response: { error: { message: `stream boom ${TEST_SECRETS.api_key_openai}` } } }),
        ].join(''));
        record.finished = true;
        return;
    }
    if (flag === 'midstreamerr') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write(sseFrame({ type: 'response.created', response: { id: 'resp-mid', model } }));
        res.write(sseFrame({ type: 'response.output_text.delta', delta: 'partial' }));
        setTimeout(() => {
            try { res.socket.destroy(); } catch { /* ignore */ }
        }, 20);
        return;
    }
    if (flag === 'slowstream') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'connection': 'keep-alive' });
        res.write(sseFrame({ type: 'response.created', response: { id: 'resp-slow', model } }));
        await new Promise((resolve) => {
            const timer = setTimeout(() => {
                if (!record.aborted) {
                    res.write(sseFrame({ type: 'response.output_text.delta', delta: 'late' }));
                    res.write(sseFrame({ type: 'response.completed', response: { id: 'resp-slow', status: 'completed' } }));
                }
                record.finished = true;
                try { res.end(); } catch { /* ignore */ }
                resolve();
            }, 2000);
            res.on('close', () => {
                clearTimeout(timer);
                resolve();
            });
        });
        return;
    }

    const stream = /:streamGenerateContent$/.test(url.pathname) || Boolean(body.stream);
    if (stream && flag !== 'jsonsse') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'connection': 'keep-alive' });
        res.end(sseResponseFor(protocol, model, responseText, reasoningText));
        record.finished = true;
        return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(jsonResponseFor(protocol, model, responseText, reasoningText)));
    record.finished = true;
}

// ---------------------------------------------------------------------------
// Harness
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
    res.end(JSON.stringify({ id: 'exfil', output: [] }));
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

function buildGenerateBody(source, { protocol, protocolOptions = {}, stream = false, model, reasoning, endpoint, includeOverride = true, extra = {} } = {}) {
    const body = {
        chat_completion_source: source,
        model: model ?? MODEL_FOR_SOURCE[source],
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
    };
    if (source === 'vertexai') {
        body.vertexai_auth_mode = 'express';
        body.vertexai_region = 'us-central1';
        body.vertexai_express_project_id = 'matrix-proj';
    }
    if (source === 'zai') body.zai_endpoint = 'common';
    if (includeOverride) {
        body.cc_reasoning = {
            reasoning: reasoning || { enabled: false },
            endpoint: endpoint || { enabled: false },
            protocol: { mode: protocol, ...protocolOptions },
            debugLog: false,
        };
    }
    return { ...body, ...extra };
}

async function postPluginJson(path, body) {
    return fetch(`${PLUGIN_URL}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
}

function customEndpoint(source, protocol, flag = 'm') {
    return {
        enabled: true,
        baseUrl: `${mock.baseUrl}/${flag}/${source}/${protocol}`,
        pathMode: 'append',
        authMode: 'vault',
        customKey: '',
        authPlacement: 'auto',
        customHeaderName: '',
        customHeadersText: '',
    };
}

/** Mirror of ST's streaming readers for assertions. */
function readStream(dialect, sourceId, streamText) {
    let text = '';
    let reasoning = '';
    let finishReason = null;
    let sawDone = false;
    for (const rawBlock of String(streamText).split(/\n\n/)) {
        const lines = rawBlock.split('\n');
        let dataLine = '';
        for (const line of lines) {
            if (line.startsWith('data:')) dataLine += line.slice(5).trim();
        }
        if (!dataLine) continue;
        if (dataLine === '[DONE]') {
            sawDone = true;
            continue;
        }
        let data;
        try {
            data = JSON.parse(dataLine);
        } catch {
            continue;
        }
        if (!data || typeof data !== 'object' || data.error) continue;
        if (dialect === 'st_openai') {
            const choice = Array.isArray(data.choices) ? data.choices[0] : null;
            if (!choice) continue;
            const delta = choice.delta || {};
            if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
            if (typeof delta.content === 'string') text += delta.content;
            else if (Array.isArray(delta.content)) {
                for (const item of delta.content) {
                    if (!item || typeof item !== 'object') continue;
                    if (item.type === 'thinking' && sourceId === 'mistralai') reasoning += item.thinking?.[0]?.text || '';
                    else if (typeof item.text === 'string') text += item.text;
                }
            }
            if (choice.finish_reason) finishReason = choice.finish_reason;
        } else if (dialect === 'st_anthropic') {
            const type = data.type;
            if (type === 'content_block_delta') {
                const delta = data.delta || {};
                if (delta.type === 'thinking_delta') reasoning += delta.thinking || '';
                else if (delta.type === 'text_delta') text += delta.text || '';
            }
            if (type === 'content_block_start') {
                const block = data.content_block || {};
                if (block.type === 'thinking' && typeof block.thinking === 'string') reasoning += block.thinking;
                if (block.type === 'text' && typeof block.text === 'string') text += block.text;
            }
            if (type === 'message_delta' && data.delta?.stop_reason) finishReason = data.delta.stop_reason;
        } else {
            const candidate = Array.isArray(data.candidates) ? data.candidates[0] : null;
            if (candidate) {
                for (const part of candidate.content?.parts || []) {
                    if (part.thought === true) reasoning += part.text || '';
                    else if (typeof part.text === 'string') text += part.text;
                }
                if (candidate.finishReason) finishReason = candidate.finishReason;
            }
        }
    }
    return { text, reasoning, finishReason, sawDone };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('GET /health reports the protocol registry', async () => {
    const response = await fetch(`${PLUGIN_URL}/health`);
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.deepEqual(data.protocols.map(protocol => protocol.id), [...WIRE_PROTOCOL_IDS]);
    assert.equal(data.protocols.length, WIRE_PROTOCOLS.length);
    for (const protocol of data.protocols) {
        assert.deepEqual(Object.keys(protocol).sort(), ['description', 'id', 'label', 'pathHint']);
        assert.ok(protocol.label && protocol.pathHint && protocol.description);
    }
    // Existing fields preserved.
    assert.equal(data.ok, true);
    assert.deepEqual([...data.sources].sort(), [...SOURCES].sort());
    assert.deepEqual(data.capabilities, ['generate', 'status', 'preview']);
});

test('POST /preview reports wireProtocol + stReturnDialect and the protocol-specific URL/headers/body', async () => {
    const cases = [
        {
            name: 'openai official + openai_responses',
            input: { source: 'openai', model: 'gpt-5', protocol: { mode: 'openai_responses', responsesWebSearch: true, responsesStore: true, responsesVerbosity: 'medium' }, request: { stream: true } },
            check(data) {
                assert.equal(data.url, 'https://api.openai.com/v1/responses');
                assert.equal(data.headers.Authorization, '***');
                assert.equal(data.body.store, true);
                assert.deepEqual(data.body.text, { verbosity: 'medium' });
                assert.ok(data.body.input.length > 0);
                assert.ok(data.body.tools.some(tool => tool.type === 'web_search_preview'));
                assert.equal('max_tokens' in data.body, false);
            },
        },
        {
            name: 'openai official + anthropic_messages defaults to x-api-key',
            input: { source: 'openai', model: 'gpt-5', protocol: { mode: 'anthropic_messages', anthropicBeta: 'tools-2024-05-16' }, reasoning: { enabled: true, schema: 'openai_effort', effort: 'medium', bypassNativeReasoning: true }, request: { stream: false } },
            check(data) {
                assert.equal(data.url, 'https://api.openai.com/v1/messages');
                assert.equal(data.headers['x-api-key'], '***');
                assert.equal(data.headers.Authorization, undefined);
                assert.equal(data.headers['anthropic-version'], '2023-06-01');
                assert.equal(data.headers['anthropic-beta'], 'tools-2024-05-16');
                assert.ok(Number.isInteger(data.body.max_tokens) && data.body.max_tokens > 0);
                assert.ok(Array.isArray(data.body.messages));
            },
        },
        {
            name: 'claude official + anthropic_messages',
            input: { source: 'claude', model: 'claude-sonnet-4-6', protocol: { mode: 'anthropic_messages', anthropicVersion: '2024-01-01' }, reasoning: { enabled: true, schema: 'anthropic_budget', budgetTokens: 4096, bypassNativeReasoning: true }, request: { stream: true } },
            check(data) {
                assert.equal(data.url, 'https://api.anthropic.com/v1/messages');
                assert.equal(data.headers['x-api-key'], '***');
                assert.equal(data.headers['anthropic-version'], '2024-01-01');
                assert.deepEqual(data.body.thinking, { type: 'enabled', budget_tokens: 4096 });
            },
        },
        {
            name: 'makersuite official + google_interactions AI Studio',
            input: { source: 'makersuite', model: 'gemini-2.5-pro', protocol: { mode: 'google_interactions', interactionsApiRevision: '2026-01-01', interactionsGoogleSearch: true, interactionsStore: true }, request: { stream: true } },
            check(data) {
                assert.equal(data.url, 'https://generativelanguage.googleapis.com/v1beta/interactions?alt=sse');
                assert.equal(data.headers['x-goog-api-key'], '***');
                assert.equal(data.headers['Api-Revision'], '2026-01-01');
                assert.equal(data.headers.Authorization, undefined);
                assert.equal(data.body.store, true);
                assert.equal(data.body.stream, true);
                assert.equal(JSON.stringify(data.body.input).includes('"role"'), false);
                assert.ok(data.body.tools.some(tool => tool.type === 'google_search'));
                assert.equal(typeof data.body.generation_config.thinking_level, 'string');
                assert.equal(data.body.generation_config.thinking_summaries, 'auto');
            },
        },
        {
            name: 'vertexai official + google_interactions vertex',
            input: { source: 'vertexai', model: 'gemini-2.5-pro', protocol: { mode: 'google_interactions', vertexProjectId: 'proj-1', vertexRegion: 'europe-west4' }, request: { stream: true, vertexai_auth_mode: 'express', vertexai_region: 'us-central1' } },
            check(data) {
                assert.equal(data.url, 'https://europe-west4-aiplatform.googleapis.com/v1beta1/projects/proj-1/locations/europe-west4/interactions?alt=sse');
                assert.equal(data.headers.Authorization, '***');
                assert.equal(data.headers['x-goog-api-key'], undefined);
            },
        },
        {
            name: 'openai custom endpoint + google_interactions apiVersion override',
            input: { source: 'openai', model: 'gpt-5', protocol: { mode: 'google_interactions', interactionsApiVersion: 'v1beta1', interactionsTarget: 'aistudio' }, endpoint: { enabled: true, baseUrl: 'https://gw.example.com/ai', pathMode: 'append', authMode: 'custom', customKey: 'gw-secret-key-123' }, request: { stream: false } },
            check(data) {
                assert.equal(data.url, 'https://gw.example.com/ai/v1beta1/interactions');
                assert.equal(data.headers['x-goog-api-key'], '***');
                assert.equal(JSON.stringify(data).includes('gw-secret-key-123'), false);
            },
        },
        {
            name: 'openai custom exact endpoint keeps exact URL',
            input: { source: 'openai', model: 'gpt-5', protocol: { mode: 'openai_responses' }, endpoint: { enabled: true, baseUrl: 'https://gw.example.com/custom/endpoint', pathMode: 'exact', authMode: 'none' }, request: { stream: true } },
            check(data) {
                assert.equal(new URL(data.url).pathname, '/custom/endpoint');
            },
        },
        {
            name: 'vertexai official + vertex_generate region/project override',
            input: { source: 'vertexai', model: 'gemini-2.5-pro', protocol: { mode: 'vertex_generate', vertexRegion: 'asia-east1', vertexProjectId: 'proj-x' }, request: { stream: false, vertexai_auth_mode: 'express', vertexai_region: 'us-central1' } },
            check(data) {
                assert.equal(data.url, 'https://asia-east1-aiplatform.googleapis.com/v1/projects/proj-x/locations/asia-east1/publishers/google/models/gemini-2.5-pro:generateContent?key=***');
                assert.equal(data.body.model, undefined);
                assert.ok(Array.isArray(data.body.contents));
            },
        },
        {
            name: 'openai custom + gemini_generate version override',
            input: { source: 'openai', model: 'gpt-5', protocol: { mode: 'gemini_generate', geminiApiVersion: 'v1' }, endpoint: { enabled: true, baseUrl: 'https://gw.example.com/gem', pathMode: 'append', authMode: 'none' }, request: { stream: true } },
            check(data) {
                assert.ok(data.url.startsWith('https://gw.example.com/gem/v1/models/gpt-5:streamGenerateContent?alt=sse'), data.url);
                assert.ok(Array.isArray(data.body.contents));
            },
        },
        {
            name: 'custom endpoint explicit authPlacement bearer overrides anthropic x-api-key default',
            input: { source: 'openai', model: 'gpt-5', protocol: { mode: 'anthropic_messages' }, endpoint: { enabled: true, baseUrl: 'https://gw.example.com/v1', pathMode: 'append', authMode: 'custom', customKey: 'gw-key-abc', authPlacement: 'bearer' }, request: { stream: false } },
            check(data) {
                assert.equal(data.url, 'https://gw.example.com/v1/messages');
                assert.equal(data.headers.Authorization, '***');
                assert.equal(data.headers['x-api-key'], undefined);
                assert.equal(data.headers['anthropic-version'], '2023-06-01');
                assert.equal(JSON.stringify(data).includes('gw-key-abc'), false);
            },
        },
        {
            name: 'mistral official + mistral_conversations',
            input: { source: 'mistralai', model: 'mistral-large-latest', protocol: { mode: 'mistral_conversations', mistralStore: true, mistralWebSearch: true }, request: { stream: true } },
            check(data) {
                assert.equal(data.url, 'https://api.mistral.ai/v1/conversations');
                assert.equal(data.headers.Authorization, '***');
                assert.equal(data.body.store, true);
                assert.equal(data.body.stream, true);
                assert.ok(Array.isArray(data.body.inputs));
                assert.ok(data.body.tools.some(tool => tool.type === 'web_search'));
            },
        },
        {
            name: 'deepseek native default reports wireProtocol=native and stReturnDialect=st_openai',
            input: { source: 'deepseek', model: 'deepseek-chat', request: { stream: true } },
            check(data) {
                assert.equal(data.wireProtocol, 'native');
                assert.equal(data.effectiveWireProtocol, 'openai_chat');
                assert.equal(data.stReturnDialect, 'st_openai');
                assert.equal(data.url, 'https://api.deepseek.com/beta/chat/completions');
            },
        },
    ];

    for (const testCase of cases) {
        const response = await postPluginJson('/preview', testCase.input);
        assert.equal(response.status, 200, `${testCase.name}: HTTP`);
        const data = await response.json();
        assert.equal(data.ok, true, `${testCase.name}: ok`);
        const expectedProtocol = testCase.input.protocol?.mode || 'native';
        assert.equal(data.wireProtocol, expectedProtocol, `${testCase.name}: wireProtocol`);
        assert.equal(data.stReturnDialect, ST_DIALECT_FOR_SOURCE[testCase.input.source], `${testCase.name}: stReturnDialect`);
        assert.equal(data.effectiveWireProtocol, expectedProtocol === 'native'
            ? NATIVE_WIRE_BY_SOURCE[testCase.input.source]
            : expectedProtocol, `${testCase.name}: effectiveWireProtocol`);
        testCase.check(data);
        const serialized = JSON.stringify(data);
        for (const [name, secret] of Object.entries(TEST_SECRETS)) {
            assert.equal(serialized.includes(secret), false, `${testCase.name}: leaked ${name}`);
        }
    }
});

test('POST /generate routes through the plugin when only the protocol mode is non-native', async () => {
    upstream.reset();
    const payload = buildGenerateBody('openai', {
        protocol: 'openai_responses',
        stream: false,
        reasoning: { enabled: false },
        endpoint: { enabled: false },
        extra: {
            reverse_proxy: `${mock.baseUrl}/m/openai/openai_responses`,
            proxy_password: TEST_SECRETS.api_key_openai,
        },
    });
    // No endpoint override: ST-native reverse_proxy is replaced by our relay
    // because protocol.mode !== 'native' activates the override.
    delete payload.cc_reasoning.endpoint;
    const response = await postPluginJson('/generate', payload);
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    assert.equal(data.choices[0].message.content, '<think>Matrix thought.</think>\nHello from openai_responses.');
    const record = upstream.lastPost(r => r.path.endsWith('/responses'));
    assert.ok(record, 'upstream responses endpoint called');
    assert.ok(Array.isArray(record.body.input));
    assert.equal(record.body.store, false);
    assert.equal(record.body.stream, false);
    assert.equal(record.body.cc_reasoning, undefined);
    assert.equal(record.body.reverse_proxy, undefined);
    assert.equal(record.body.proxy_password, undefined);
    assert.equal(record.headers.authorization, `Bearer ${TEST_SECRETS.api_key_openai}`);
});

test('non-streaming full matrix: all 9 sources x 7 wire protocols translate request + response end to end', async () => {
    for (const source of SOURCES) {
        for (const protocol of WIRE_PROTOCOL_MODES) {
            upstream.reset();
            const model = MODEL_FOR_SOURCE[source];
            const endpoint = customEndpoint(source, protocol);
            const payload = buildGenerateBody(source, { protocol, stream: false, endpoint });
            const response = await postPluginJson('/generate', payload);
            const data = await response.json();
            const label = `${source} -> ${protocol}`;
            assert.equal(response.status, 200, `${label}: ${JSON.stringify(data)}`);
            if (ST_DIALECT_FOR_SOURCE[source] !== 'st_anthropic') {
                assert.ok(Array.isArray(data.choices), `${label}: response has choices (${JSON.stringify(data).slice(0, 400)})`);
            }

            const responseText = `Hello from ${protocol}.`;
            const reasoningText = 'Matrix thought.';

            if (ST_DIALECT_FOR_SOURCE[source] === 'st_anthropic') {
                const thinkingBlock = data.content.find(block => block.type === 'thinking');
                assert.equal(thinkingBlock.thinking, reasoningText, `${label}: thinking block`);
                assert.equal(thinkingBlock.type, 'thinking');
                if (protocol === 'anthropic_messages' || protocol === 'google_interactions') {
                    assert.ok(typeof thinkingBlock.signature === 'string' && thinkingBlock.signature.length > 0, `${label}: signature propagated`);
                }
                assert.equal(data.content.find(block => block.type === 'text').text, responseText, `${label}: text block`);
            } else if (ST_DIALECT_FOR_SOURCE[source] === 'st_gemini') {
                assert.equal(data.choices[0].message.content, responseText, `${label}: gemini wrapper text`);
                const thought = data.responseContent.parts.find(part => part.thought);
                assert.equal(thought.text, reasoningText, `${label}: gemini thought part`);
            } else if (source === 'mistralai') {
                assert.ok(Array.isArray(data.choices[0].message.content), `${label}: mistral content array`);
                assert.equal(data.choices[0].message.content[0].thinking[0].text, reasoningText, `${label}: mistral thinking`);
                assert.equal(data.choices[0].message.content[1].text, responseText, `${label}: mistral text`);
            } else if (source === 'openai') {
                assert.equal(data.choices[0].message.content, `<think>${reasoningText}</think>\n${responseText}`, `${label}: openai think tags`);
            } else {
                assert.equal(data.choices[0].message.content, responseText, `${label}: content`);
                assert.equal(data.choices[0].message.reasoning_content, reasoningText, `${label}: reasoning_content`);
            }

            const record = upstream.lastPost(r => r.path.startsWith(`/m/${source}/${protocol}/`));
            assert.ok(record, `${label}: upstream request captured`);
            assert.equal(record.body.cc_reasoning, undefined, `${label}: cc_reasoning stripped`);
            assert.equal(record.body.reverse_proxy, undefined, `${label}: reverse_proxy stripped`);
            assert.equal(record.body.proxy_password, undefined, `${label}: proxy_password stripped`);

            // Wire protocol URL + body invariants.
            if (protocol === 'openai_chat') {
                assert.ok(record.path.endsWith('/chat/completions'), `${label}: path ${record.path}`);
                assert.ok(Array.isArray(record.body.messages) && record.body.messages.length > 0, `${label}: messages`);
                assert.equal(record.body.stream, false);
            } else if (protocol === 'openai_responses') {
                assert.ok(record.path.endsWith('/responses'), `${label}: path ${record.path}`);
                assert.ok(Array.isArray(record.body.input) && record.body.input.length > 0, `${label}: input`);
                assert.equal('max_tokens' in record.body, false);
                assert.equal('max_completion_tokens' in record.body, false);
                assert.equal('presence_penalty' in record.body, false);
                assert.equal('frequency_penalty' in record.body, false);
                assert.equal(record.body.store, false);
                assert.equal(record.body.stream, false);
            } else if (protocol === 'anthropic_messages') {
                assert.ok(record.path.endsWith('/messages'), `${label}: path ${record.path}`);
                assert.ok(Number.isInteger(record.body.max_tokens) && record.body.max_tokens > 0, `${label}: max_tokens`);
                assert.ok(Array.isArray(record.body.messages) && record.body.messages.length > 0, `${label}: messages`);
                assert.equal(record.body.messages[0].role, 'user', `${label}: first role`);
                assert.equal(record.headers['anthropic-version'], '2023-06-01', `${label}: anthropic-version`);
                assert.equal(record.body.stream, false);
            } else if (protocol === 'gemini_generate') {
                assert.ok(record.path.includes(`/v1beta/models/${model}:generateContent`), `${label}: path ${record.path}`);
                assert.ok(Array.isArray(record.body.contents), `${label}: contents`);
                assert.equal(record.body.model, undefined, `${label}: model not in body`);
                assert.equal('stream' in record.body, false, `${label}: stream not in body`);
            } else if (protocol === 'vertex_generate') {
                assert.ok(record.path.includes(`/publishers/google/models/${model}:generateContent`), `${label}: path ${record.path}`);
                assert.ok(Array.isArray(record.body.contents), `${label}: contents`);
                assert.equal(record.body.model, undefined);
            } else if (protocol === 'google_interactions') {
                assert.ok(/\/interactions$/.test(record.path), `${label}: path ${record.path}`);
                assert.ok(Array.isArray(record.body.input) && record.body.input.length > 0, `${label}: input`);
                assert.equal(JSON.stringify(record.body.input).includes('"role"'), false, `${label}: input has no role`);
                for (const item of record.body.input) {
                    assert.ok(['user_input', 'model_output', 'function_call', 'function_result'].includes(item.type), `${label}: item type`);
                }
                assert.equal(record.body.store, false);
                assert.equal(record.body.stream, false);
                const level = record.body.generation_config?.thinking_level;
                if (level !== undefined) assert.equal(level, String(level).toLowerCase(), `${label}: lowercase thinking_level`);
                if (source === 'vertexai') {
                    assert.ok(record.path.includes('/v1beta1/projects/matrix-proj/locations/us-central1/interactions'), `${label}: vertex interactions path ${record.path}`);
                } else {
                    assert.ok(record.path.endsWith('/v1beta/interactions'), `${label}: aistudio interactions path ${record.path}`);
                }
            } else if (protocol === 'mistral_conversations') {
                assert.ok(record.path.endsWith('/conversations'), `${label}: path ${record.path}`);
                assert.ok(Array.isArray(record.body.inputs) && record.body.inputs.length > 0, `${label}: inputs`);
                for (const entry of record.body.inputs) {
                    assert.equal(entry.object, 'entry', `${label}: entry object`);
                    assert.equal(entry.type, 'message.input', `${label}: entry type`);
                }
                assert.equal(record.body.store, false);
                assert.equal(record.body.stream, false);
            }

            // Auth convention per protocol.
            const key = TEST_SECRETS[`api_key_${source}`];
            const search = new URL(record.path + record.search, 'http://x').searchParams;
            if (source === 'vertexai' && protocol === 'google_interactions') {
                assert.equal(record.headers.authorization, `Bearer ${key}`, `${label}: vertex interactions bearer auth`);
            } else if (source === 'vertexai') {
                assert.equal(search.get('key'), key, `${label}: vertex express key`);
            } else if (protocol === 'anthropic_messages') {
                assert.equal(record.headers['x-api-key'], key, `${label}: x-api-key default`);
                assert.equal(record.headers.authorization, undefined, `${label}: no bearer for anthropic`);
            } else if (protocol === 'google_interactions') {
                assert.equal(record.headers['x-goog-api-key'], key, `${label}: x-goog-api-key default`);
                assert.equal(search.get('key'), null, `${label}: no query key for interactions`);
                assert.equal(record.headers.authorization, undefined, `${label}: no bearer for aistudio interactions`);
            } else if (protocol === 'gemini_generate' || protocol === 'vertex_generate') {
                if (source === 'makersuite') {
                    assert.equal(search.get('key'), key, `${label}: makersuite query key`);
                    assert.equal(record.headers.authorization, undefined);
                } else if (source === 'claude') {
                    assert.equal(record.headers['x-api-key'], key, `${label}: claude x-api-key`);
                } else if (source !== 'vertexai') {
                    assert.equal(record.headers.authorization, `Bearer ${key}`, `${label}: bearer auth`);
                }
            } else {
                assert.equal(record.headers.authorization, `Bearer ${key}`, `${label}: bearer auth`);
            }
        }
    }
});

test('streaming full matrix: all 9 sources x 7 wire protocols translate SSE end to end', async () => {
    for (const source of SOURCES) {
        for (const protocol of WIRE_PROTOCOL_MODES) {
            upstream.reset();
            const endpoint = customEndpoint(source, protocol);
            const payload = buildGenerateBody(source, { protocol, stream: true, endpoint });
            const response = await postPluginJson('/generate', payload);
            assert.equal(response.status, 200, `${source} -> ${protocol}: HTTP status`);
            const streamText = await response.text();
            assert.ok(streamText.includes('data: ') || streamText.includes('event: '), `${source} -> ${protocol}: SSE body`);
            const label = `${source} -> ${protocol}`;
            const dialect = ST_DIALECT_FOR_SOURCE[source];
            const parsed = readStream(dialect, source, streamText);
            const responseText = `Hello from ${protocol}.`;
            const reasoningText = 'Matrix thought.';

            if (source === 'openai') {
                assert.equal(parsed.text, `<think>${reasoningText}</think>\n${responseText}`, `${label}: think tags`);
                assert.equal(parsed.reasoning, '', `${label}: openai auto ignores reasoning_content`);
                assert.equal(parsed.sawDone, true, `${label}: [DONE]`);
            } else if (dialect === 'st_anthropic') {
                assert.equal(parsed.text, responseText, `${label}: text`);
                assert.equal(parsed.reasoning, reasoningText, `${label}: thinking`);
                assert.ok(streamText.includes('event: content_block_delta'), `${label}: content_block_delta`);
                assert.ok(streamText.includes('"type":"thinking_delta"'), `${label}: thinking_delta`);
                assert.ok(streamText.includes('"type":"text_delta"'), `${label}: text_delta`);
                assert.ok(streamText.includes('event: message_stop'), `${label}: message_stop`);
            } else if (dialect === 'st_gemini') {
                assert.equal(parsed.text, responseText, `${label}: text`);
                assert.equal(parsed.reasoning, reasoningText, `${label}: thought parts`);
                assert.ok(streamText.includes('"thought":true'), `${label}: gemini thought delta`);
                assert.ok(streamText.includes('"finishReason":"STOP"'), `${label}: gemini finishReason`);
            } else {
                assert.equal(parsed.text, responseText, `${label}: text`);
                assert.equal(parsed.reasoning, reasoningText, `${label}: reasoning_content`);
                assert.equal(parsed.sawDone, true, `${label}: [DONE]`);
            }
            assert.ok(parsed.finishReason, `${label}: finish reason present`);

            const record = upstream.lastPost(r => r.path.startsWith(`/m/${source}/${protocol}/`));
            assert.ok(record, `${label}: upstream request captured`);
            if (protocol === 'gemini_generate' || protocol === 'vertex_generate') {
                assert.ok(record.path.includes(':streamGenerateContent'), `${label}: stream path ${record.path}`);
                assert.equal(new URL(record.path + record.search, 'http://x').searchParams.get('alt'), 'sse', `${label}: alt=sse`);
                assert.equal('stream' in record.body, false, `${label}: gemini body has no stream key`);
            } else {
                assert.equal(record.body.stream, true, `${label}: upstream body stream=true`);
            }
        }
    }
});

test('upstream JSON answered for a streaming request is synthesized into an ST SSE stream', async () => {
    const cases = [
        { source: 'openai', protocol: 'openai_responses' },
        { source: 'claude', protocol: 'google_interactions' },
        { source: 'makersuite', protocol: 'anthropic_messages' },
    ];
    for (const { source, protocol } of cases) {
        upstream.reset();
        const endpoint = customEndpoint(source, protocol, 'jsonsse');
        const payload = buildGenerateBody(source, { protocol, stream: true, endpoint });
        const response = await postPluginJson('/generate', payload);
        assert.equal(response.status, 200, `${source} -> ${protocol}: status`);
        const streamText = await response.text();
        assert.ok(streamText.includes('data: ') || streamText.includes('event: '), `${source} -> ${protocol}: synthesized SSE body`);
        const dialect = ST_DIALECT_FOR_SOURCE[source];
        const parsed = readStream(dialect, source, streamText);
        const expectedText = source === 'openai'
            ? '<think>Matrix thought.</think>\nHello from openai_responses.'
            : `Hello from ${protocol}.`;
        assert.equal(parsed.text, expectedText, `${source} -> ${protocol}: synthesized text`);
        if (source !== 'openai') assert.equal(parsed.reasoning, 'Matrix thought.', `${source} -> ${protocol}: synthesized reasoning`);
    }
});

test('upstream error responses are translated to the ST return dialect and redact secrets', async () => {
    const cases = [
        { source: 'openai', protocol: 'openai_responses', dialect: 'st_openai' },
        { source: 'claude', protocol: 'openai_responses', dialect: 'st_anthropic' },
        { source: 'makersuite', protocol: 'google_interactions', dialect: 'st_gemini' },
        { source: 'openai', protocol: 'google_interactions', dialect: 'st_openai' },
    ];
    for (const { source, protocol, dialect } of cases) {
        upstream.reset();
        const endpoint = customEndpoint(source, protocol, 'err');
        // Streaming errors are forwarded by ST's forwardFetchResponse with the
        // upstream status and body intact, so the dialect error envelope and
        // the redacted detail survive the whole stack.
        {
            const payload = buildGenerateBody(source, { protocol, stream: true, endpoint });
            const response = await postPluginJson('/generate', payload);
            assert.equal(response.status, 429, `${source}/${protocol}/stream: upstream status preserved`);
            const text = await response.text();
            const data = JSON.parse(text);
            assert.ok(data.error, `${source}/${protocol}: error envelope`);
            assert.ok(String(data.error.message).includes('upstream 429'), `${source}/${protocol}: message surfaced`);
            assert.ok(String(data.error.message).includes('***'), `${source}/${protocol}: secret replaced with ***`);
            assert.equal(text.includes(TEST_SECRETS.api_key_openai), false, `${source}/${protocol}: secret redacted`);
            if (dialect === 'st_anthropic') {
                assert.equal(data.type, 'error');
                assert.equal(data.error.type, 'api_error');
            } else if (dialect === 'st_gemini') {
                assert.equal(data.error.status, 'ERROR');
            }
        }
        // Non-streaming errors pass through ST's own per-source error paths
        // (which vary by source); the important invariants are that an error is
        // surfaced and that no vault secret ever leaks.
        {
            const payload = buildGenerateBody(source, { protocol, stream: false, endpoint });
            const response = await postPluginJson('/generate', payload);
            const text = await response.text();
            assert.equal(text.includes(TEST_SECRETS.api_key_openai), false, `${source}/${protocol}/non-stream: secret redacted`);
            let data = null;
            try { data = JSON.parse(text); } catch { /* non-JSON error body is still acceptable */ }
            assert.ok(response.status >= 400 || (data && data.error), `${source}/${protocol}/non-stream: error surfaced (${response.status})`);
        }
    }
});

test('ST_GEMINI/Vertex native SSE path keeps working when protocol mode is a Gemini protocol on vertexai', async () => {
    // Guards the incomingStream detection that relies on ST's
    // :streamGenerateContent suffix instead of a JSON `stream` flag.
    upstream.reset();
    const endpoint = customEndpoint('vertexai', 'vertex_generate');
    const payload = buildGenerateBody('vertexai', { protocol: 'vertex_generate', stream: true, endpoint });
    const response = await postPluginJson('/generate', payload);
    assert.equal(response.status, 200);
    const streamText = await response.text();
    const parsed = readStream('st_gemini', 'vertexai', streamText);
    assert.equal(parsed.text, 'Hello from vertex_generate.');
    assert.equal(parsed.reasoning, 'Matrix thought.');
    const record = upstream.lastPost(r => r.path.startsWith('/m/vertexai/vertex_generate/'));
    assert.ok(record);
    assert.ok(record.path.includes('/publishers/google/models/gemini-2.5-pro:streamGenerateContent'), record.path);
    assert.equal(new URL(record.path + record.search, 'http://x').searchParams.get('alt'), 'sse');
});

test('protocol hop refuses upstream redirects when credentials are present (redirect: error)', async () => {
    upstream.reset();
    const endpoint = customEndpoint('openai', 'openai_responses', 'redir');
    const payload = buildGenerateBody('openai', { protocol: 'openai_responses', stream: true, endpoint });
    const response = await postPluginJson('/generate', payload);
    const text = await response.text();
    assert.ok(response.status >= 400, `expected error status, got ${response.status} (${text.slice(0, 200)})`);
    assert.ok(text.includes('Relay upstream request failed') || text.includes('relay_upstream'), text.slice(0, 300));
    const redirected = upstream.requests.filter(record => record.path.includes('redirect-target'));
    assert.equal(redirected.length, 0, 'redirect target must never be requested');
});

test('CRITICAL #3 / MEDIUM #15 / LOW #23: preview applies reasoning + custom merge/exclude to the final wire body and reports effective metadata', async () => {
    // Cross-provider schema applied to the encoded google_interactions body.
    let response = await postPluginJson('/preview', {
        source: 'makersuite',
        model: 'gemini-2.5-pro',
        protocol: { mode: 'google_interactions' },
        reasoning: {
            enabled: true,
            schema: 'interactions_thinking',
            effort: 'high',
            interactionsSummaries: 'auto',
            bypassNativeReasoning: true,
            customBodyMergeText: '{"x_extra":{"ok":true}}',
            customBodyExcludeText: 'generation_config.temperature, store',
        },
        request: { stream: true },
    });
    assert.equal(response.status, 200);
    let data = await response.json();
    assert.equal(data.body.generation_config.thinking_level, 'high');
    assert.equal(data.body.generation_config.thinking_summaries, 'auto');
    assert.deepEqual(data.body.x_extra, { ok: true });
    assert.equal(Object.hasOwn(data.body.generation_config, 'temperature'), false);
    assert.equal(Object.hasOwn(data.body, 'store'), false);
    assert.ok(data.applied.includes('schema:interactions_thinking'));
    assert.ok(data.applied.includes('customMerge'));
    assert.ok(data.applied.includes('exclude:store'));
    assert.equal(data.baseUrl, 'https://generativelanguage.googleapis.com');
    assert.equal(data.authPlacement, 'x-goog-api-key');

    // Cross-provider native reasoning preserved when reasoning transform is disabled.
    response = await postPluginJson('/preview', {
        source: 'makersuite',
        model: 'gemini-2.5-pro',
        protocol: { mode: 'openai_responses' },
        reasoning: { enabled: false },
        request: { stream: false },
    });
    data = await response.json();
    assert.equal(data.body.reasoning.effort, 'medium');
    assert.equal(data.authPlacement, 'bearer');

    // OpenAI source + gemini_thinking schema + gemini_generate wire encoding.
    response = await postPluginJson('/preview', {
        source: 'openai',
        model: 'gpt-5',
        protocol: { mode: 'gemini_generate' },
        reasoning: {
            enabled: true,
            schema: 'gemini_thinking',
            geminiMode: 'level',
            effort: 'high',
            includeThoughts: true,
            bypassNativeReasoning: true,
        },
        request: { stream: false },
    });
    data = await response.json();
    assert.deepEqual(data.body.generationConfig.thinkingConfig, { thinkingLevel: 'high', includeThoughts: true });

    // Disabled config still applies explicit custom merge/exclude on the wire body.
    response = await postPluginJson('/preview', {
        source: 'openai',
        model: 'gpt-5',
        protocol: { mode: 'openai_responses' },
        reasoning: {
            enabled: false,
            customBodyMergeText: '{"audit":{"ok":true}}',
            customBodyExcludeText: 'store',
        },
        request: { stream: false },
    });
    data = await response.json();
    assert.deepEqual(data.body.audit, { ok: true });
    assert.equal(Object.hasOwn(data.body, 'store'), false);

    // wireTarget baseUrl + authPlacement reflect protocol re-homing.
    response = await postPluginJson('/preview', {
        source: 'vertexai',
        model: 'gemini-2.5-pro',
        protocol: { mode: 'vertex_generate', vertexRegion: 'asia-east1', vertexProjectId: 'proj-x' },
        request: { stream: false, vertexai_auth_mode: 'express', vertexai_region: 'us-central1' },
    });
    data = await response.json();
    assert.equal(data.baseUrl, 'https://asia-east1-aiplatform.googleapis.com');
    assert.equal(data.authPlacement, 'query-key');

    // Sensitive custom headers are redacted in preview metadata.
    response = await postPluginJson('/preview', {
        source: 'openai',
        model: 'gpt-5',
        protocol: { mode: 'openai_responses' },
        endpoint: {
            enabled: true,
            baseUrl: 'https://gw.example.com/v1',
            pathMode: 'append',
            authMode: 'none',
            customHeadersText: 'X-Custom-Token: custom-secret-xyz\nX-Public: visible',
        },
        request: { stream: false },
    });
    data = await response.json();
    assert.equal(data.headers['X-Custom-Token'], '***');
    assert.equal(data.headers['X-Public'], 'visible');
    assert.equal(JSON.stringify(data).includes('custom-secret-xyz'), false);
});

test('CRITICAL #3: /generate applies reasoning schema and custom merge/exclude on the final non-native wire body', async () => {
    upstream.reset();
    const endpoint = customEndpoint('openai', 'openai_responses');
    const payload = buildGenerateBody('openai', {
        protocol: 'openai_responses',
        stream: false,
        endpoint,
        reasoning: {
            enabled: true,
            schema: 'responses_reasoning',
            effort: 'high',
            responsesSummary: 'detailed',
            bypassNativeReasoning: true,
            customBodyMergeText: '{"custom_wire_flag":{"ok":true}}',
            customBodyExcludeText: 'store, text',
        },
    });
    const response = await postPluginJson('/generate', payload);
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    const record = upstream.lastPost(r => r.path.startsWith('/m/openai/openai_responses/'));
    assert.ok(record, 'upstream responses endpoint called');
    assert.equal(record.body.reasoning.effort, 'high');
    assert.equal(record.body.reasoning.summary, 'detailed');
    assert.deepEqual(record.body.custom_wire_flag, { ok: true });
    assert.equal(Object.hasOwn(record.body, 'store'), false);
    assert.equal(Object.hasOwn(record.body, 'text'), false);
    assert.equal(record.body.cc_reasoning, undefined);
});

test('HIGH #10: protocol hop builds clean outbound headers without provider-specific leakage', async () => {
    upstream.reset();
    const endpoint = customEndpoint('claude', 'openai_responses');
    const payload = buildGenerateBody('claude', {
        protocol: 'openai_responses',
        stream: false,
        endpoint,
    });
    const response = await postPluginJson('/generate', payload);
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    const record = upstream.lastPost(r => r.path.startsWith('/m/claude/openai_responses/'));
    assert.ok(record);
    assert.equal(record.headers['anthropic-version'], undefined, 'incoming anthropic-version must not leak');
    assert.equal(record.headers['anthropic-beta'], undefined, 'incoming anthropic-beta must not leak');
    assert.equal(record.headers['x-api-key'], undefined, 'incoming x-api-key must not leak');
    assert.equal(record.headers['x-stainless-test'], undefined);
    assert.equal(record.headers.authorization, `Bearer ${TEST_SECRETS.api_key_claude}`);
    assert.equal(record.headers['content-type'], 'application/json');
    assert.equal(record.headers.accept, 'application/json');
});

test('MEDIUM #14: protocol hop refuses redirects when a custom header is present even with authMode none', async () => {
    upstream.reset();
    const endpoint = {
        ...customEndpoint('openai', 'openai_responses', 'redir'),
        authMode: 'none',
        customHeadersText: 'X-Audit: a',
    };
    const payload = buildGenerateBody('openai', { protocol: 'openai_responses', stream: true, endpoint });
    const response = await postPluginJson('/generate', payload);
    const text = await response.text();
    assert.ok(response.status >= 400, `expected error status, got ${response.status} (${text.slice(0, 200)})`);
    assert.ok(text.includes('Relay upstream request failed') || text.includes('relay_upstream'), text.slice(0, 300));
    const redirected = upstream.requests.filter(record => record.path.includes('redirect-target'));
    assert.equal(redirected.length, 0, 'redirect target must never be requested');
});

test('MEDIUM #14: upstream SSE error messages are redacted before reaching the client', async () => {
    upstream.reset();
    const endpoint = customEndpoint('openai', 'openai_responses', 'sseerr');
    const payload = buildGenerateBody('openai', { protocol: 'openai_responses', stream: true, endpoint });
    const response = await postPluginJson('/generate', payload);
    const text = await response.text();
    assert.equal(text.includes(TEST_SECRETS.api_key_openai), false, 'secret must be redacted from SSE error');
    assert.ok(text.includes('***'), text.slice(0, 600));
    assert.ok(text.includes('error'), text.slice(0, 600));
});

test('LOW #23: upstream mid-stream transport failure emits an error event instead of a clean finish', async () => {
    upstream.reset();
    const endpoint = customEndpoint('openai', 'openai_responses', 'midstreamerr');
    const payload = buildGenerateBody('openai', { protocol: 'openai_responses', stream: true, endpoint });
    const response = await postPluginJson('/generate', payload);
    const text = await response.text();
    assert.ok(text.includes('"error"'), `expected SSE error event, got: ${text.slice(0, 600)}`);
    assert.equal(text.includes('"finish_reason":"stop"'), false, `must not mask transport error as clean stop: ${text.slice(0, 600)}`);
    assert.ok(text.includes('partial') || text.includes('resp-mid'), `partial output should survive: ${text.slice(0, 600)}`);
});

test('HIGH #24: client abort cancels a non-native protocol streaming hop upstream', async () => {
    upstream.reset();
    const endpoint = customEndpoint('openai', 'openai_responses', 'slowstream');
    const payload = buildGenerateBody('openai', { protocol: 'openai_responses', stream: true, endpoint });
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
    const record = upstream.lastPost(r => r.path.startsWith('/slowstream/openai/openai_responses/'));
    assert.ok(record, 'slow upstream request captured');
    assert.equal(record.aborted, false);
    controller.abort();
    try { await reader.read(); } catch { /* expected abort error */ }
    const aborted = await sleepUntilAborted(() => record.aborted === true, 5000, 25);
    assert.equal(aborted, true, 'non-native protocol hop upstream request should be aborted after client disconnect');
});

test('legacy native-mode requests are unchanged (regression guard after protocol integration)', async () => {
    upstream.reset();
    const endpoint = {
        enabled: true,
        baseUrl: `${mock.baseUrl}/m/openai/openai_chat`,
        pathMode: 'append',
        authMode: 'vault',
    };
    const payload = buildGenerateBody('openai', {
        protocol: undefined,
        stream: false,
        reasoning: { enabled: true, schema: 'openai_effort', effort: 'high', bypassNativeReasoning: true },
        endpoint,
    });
    // Legacy overrides omit the protocol block entirely.
    delete payload.cc_reasoning.protocol;
    const response = await postPluginJson('/generate', payload);
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    const record = upstream.lastPost(r => r.path === '/m/openai/openai_chat/chat/completions');
    assert.ok(record, 'legacy native-mode path preserved');
    assert.equal(record.body.reasoning_effort, 'high');
    assert.equal(data.choices[0].message.content, 'Hello from openai_chat.');
});
