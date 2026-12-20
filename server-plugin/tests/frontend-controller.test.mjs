import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';

const EXT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../public/scripts/extensions/third-party/cc-reasoning-endpoints');
const INDEX_URL = pathToFileURL(path.join(EXT_DIR, 'index.js')).toString();

// ---------------------------------------------------------------------------
// Browser/ST module stubs via synchronous module hooks
// ---------------------------------------------------------------------------

const state = {
    extensionSettings: {},
    context: {
        chatCompletionSettings: {},
        getChatCompletionModel(settings) {
            const map = {
                openai: 'openai_model',
                claude: 'claude_model',
                makersuite: 'google_model',
                vertexai: 'vertexai_model',
                mistralai: 'mistralai_model',
                deepseek: 'deepseek_model',
                xai: 'xai_model',
                zai: 'zai_model',
                moonshot: 'moonshot_model',
            };
            const key = map[settings?.chat_completion_source];
            return key ? (settings[key] || '') : '';
        },
    },
    eventTypes: {
        CHATCOMPLETION_SOURCE_CHANGED: 'chatcompletion_source_changed',
        CHATCOMPLETION_MODEL_CHANGED: 'chatcompletion_model_changed',
        SETTINGS_LOADED_AFTER: 'settings_loaded_after',
        OAI_PRESET_CHANGED_AFTER: 'oai_preset_changed_after',
    },
    eventListeners: new Map(),
    eventSource: {
        on(event, listener) {
            if (!state.eventListeners.has(event)) state.eventListeners.set(event, []);
            state.eventListeners.get(event).push(listener);
        },
        removeListener(event, listener) {
            const list = state.eventListeners.get(event) || [];
            state.eventListeners.set(event, list.filter(fn => fn !== listener));
        },
        emit(event, ...args) {
            for (const fn of [...(state.eventListeners.get(event) || [])]) fn(...args);
        },
        count() {
            let total = 0;
            for (const list of state.eventListeners.values()) total += list.length;
            return total;
        },
    },
    saves: 0,
    saveSettingsDebounced() {
        state.saves++;
    },
    getRequestHeaders({ omitContentType = false } = {}) {
        const headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': 'csrf-token' };
        if (omitContentType) delete headers['Content-Type'];
        return headers;
    },
    uiMounts: [],
    uiDestroys: 0,
    onlineStatusCalls: [],
};
globalThis.__ccreTestState = state;

const STUB_SOURCES = {
    'ccre-stub:extensions': `
        const state = globalThis.__ccreTestState;
        export const extension_settings = state.extensionSettings;
        export function getContext() { return state.context; }
    `,
    'ccre-stub:script': `
        const state = globalThis.__ccreTestState;
        export const event_types = state.eventTypes;
        export const eventSource = state.eventSource;
        export function saveSettingsDebounced() { return state.saveSettingsDebounced(); }
        export function getRequestHeaders(options) { return state.getRequestHeaders(options); }
        export function setOnlineStatus(value) { state.onlineStatusCalls.push(value); }
    `,
    'ccre-stub:ui': `
        const state = globalThis.__ccreTestState;
        export function mountUI(controller) {
            state.uiMounts.push(controller);
            return { destroy() { state.uiDestroys++; } };
        }
    `,
};

registerHooks({
    resolve(specifier, context, nextResolve) {
        const resolved = nextResolve(specifier, context);
        if (resolved.url.endsWith('/public/scripts/extensions.js')) {
            return { url: 'ccre-stub:extensions', shortCircuit: true };
        }
        if (resolved.url.endsWith('/public/script.js')) {
            return { url: 'ccre-stub:script', shortCircuit: true };
        }
        if (resolved.url.endsWith('/cc-reasoning-endpoints/ui.js')) {
            return { url: 'ccre-stub:ui', shortCircuit: true };
        }
        return resolved;
    },
    load(url, context, nextLoad) {
        if (Object.hasOwn(STUB_SOURCES, url)) {
            return { format: 'module', source: STUB_SOURCES[url], shortCircuit: true };
        }
        return nextLoad(url, context);
    },
});

// ---------------------------------------------------------------------------
// Fake window.fetch
// ---------------------------------------------------------------------------

let fetchCalls = [];
let fetchResponder = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
});
let originalWindowFetch;
originalWindowFetch = async function (input, init) {
    fetchCalls.push({ url: typeof input === 'string' ? input : String(input?.url ?? input), init });
    return fetchResponder(input, init);
};
globalThis.window = { location: { origin: 'http://st.test' }, fetch: originalWindowFetch };

const ext = await import(INDEX_URL);
const { activate, deactivate } = ext;

test.after(() => {
    try { deactivate(); } catch { /* ignore */ }
});

function callFetch(url, body, init = {}) {
    return window.fetch(url, {
        method: 'POST',
        headers: state.getRequestHeaders(),
        body: JSON.stringify(body),
        ...init,
    });
}

async function waitFor(predicate, timeoutMs = 1500, intervalMs = 10) {
    const start = Date.now();
    while (!predicate()) {
        if (Date.now() - start > timeoutMs) return false;
        await new Promise(resolve => setTimeout(resolve, intervalMs));
    }
    return true;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('activate installs settings, fetch interceptor, event listeners and mounts UI', async () => {
    await activate();
    assert.equal(window.ccReasoningEndpoints.isActive, true);
    assert.notEqual(window.fetch, originalWindowFetch, 'fetch must be wrapped');
    assert.equal(typeof window.ccReasoningEndpoints.controller.getSettings, 'function');

    const settings = window.ccReasoningEndpoints.controller.getSettings();
    assert.equal(settings.version, 1);
    assert.equal(Object.keys(settings.sources).length, 9);
    assert.equal(state.extensionSettings.cc_reasoning_endpoints, settings);
    assert.ok(state.saves >= 1, 'initial normalized settings should be persisted');
    assert.equal(state.eventSource.count(), 4);
    assert.equal(await waitFor(() => state.uiMounts.length === 1), true, 'UI mount should complete asynchronously');
    assert.equal(state.uiMounts[0], window.ccReasoningEndpoints.controller);
    assert.equal(window.ccReasoningEndpoints.isUiMounted, true);

    // Idempotent activation must not double-wrap or double-mount.
    const wrapped = window.fetch;
    await activate();
    assert.equal(window.fetch, wrapped);
    assert.equal(state.uiMounts.length, 1);

    // Activation must kick off a health check so the UI does not stay stuck on "Checking...".
    assert.equal(
        await waitFor(() => fetchCalls.some(call => call.url === '/api/plugins/cc-reasoning-endpoints/health')),
        true,
        'activate() must trigger checkHealth()',
    );
});

test('fetch interceptor reroutes generate/status only for supported sources with active overrides', async () => {
    const controller = window.ccReasoningEndpoints.controller;
    state.context.chatCompletionSettings = {
        chat_completion_source: 'openai',
        openai_model: 'gpt-5',
        vertexai_auth_mode: 'express',
        vertexai_region: 'us-central1',
        zai_endpoint: 'common',
    };

    const generatePayload = {
        chat_completion_source: 'openai',
        model: 'gpt-5',
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
    };

    // 1. Override inactive -> native fetch, untouched URL/body.
    fetchCalls = [];
    await callFetch('/api/backends/chat-completions/generate', generatePayload);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, '/api/backends/chat-completions/generate');
    assert.equal(JSON.parse(fetchCalls[0].init.body).cc_reasoning, undefined);

    // 2. Activate reasoning override -> rerouted to plugin with cc_reasoning.
    controller.updateSourceConfig('openai', { reasoning: { enabled: true, schema: 'openai_effort', effort: 'high' } });
    fetchCalls = [];
    await callFetch('/api/backends/chat-completions/generate', generatePayload);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, '/api/plugins/cc-reasoning-endpoints/generate');
    const rerouted = JSON.parse(fetchCalls[0].init.body);
    assert.equal(rerouted.chat_completion_source, 'openai');
    assert.equal(rerouted.model, 'gpt-5');
    assert.equal(rerouted.cc_reasoning.reasoning.enabled, true);
    assert.equal(rerouted.cc_reasoning.reasoning.schema, 'openai_effort');
    assert.equal(rerouted.cc_reasoning.reasoning.effort, 'high');
    assert.equal(rerouted.cc_reasoning.endpoint.enabled, false);
    assert.equal(fetchCalls[0].init.method, 'POST');
    assert.equal(fetchCalls[0].init.headers['X-CSRF-Token'], 'csrf-token');

    // 3. Unsupported source stays native even if other sources have overrides.
    fetchCalls = [];
    await callFetch('/api/backends/chat-completions/generate', { chat_completion_source: 'groq', model: 'llama', messages: [] });
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, '/api/backends/chat-completions/generate');

    // 4. Model rule applies to the resolved effective config.
    controller.upsertModelRule('openai', { id: 'r-high', pattern: 'gpt-5.4*', matchType: 'regex', overrideReasoning: true, reasoning: { effort: 'max' } });
    fetchCalls = [];
    await callFetch('/api/backends/chat-completions/generate', { ...generatePayload, model: 'gpt-5.4-pro' });
    assert.equal(fetchCalls[0].url, '/api/plugins/cc-reasoning-endpoints/generate');
    assert.equal(JSON.parse(fetchCalls[0].init.body).cc_reasoning.reasoning.effort, 'max');
    controller.deleteModelRule('openai', 'r-high');

    // 5. Non-chat URLs, GETs and non-JSON bodies pass through untouched.
    fetchCalls = [];
    await callFetch('/api/backends/chat-completions/generate?x=1', generatePayload);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, '/api/plugins/cc-reasoning-endpoints/generate', 'query string is stripped on reroute');

    fetchCalls = [];
    await window.fetch('/api/backends/chat-completions/generate', { method: 'POST', headers: state.getRequestHeaders(), body: JSON.stringify(generatePayload) });
    assert.equal(fetchCalls[0].url, '/api/plugins/cc-reasoning-endpoints/generate');

    fetchCalls = [];
    await window.fetch('/api/backends/chat-completions/generate', { method: 'POST', headers: state.getRequestHeaders(), body: 'not json' });
    assert.equal(fetchCalls[0].url, '/api/backends/chat-completions/generate');

    fetchCalls = [];
    await window.fetch('/api/characters/all', { method: 'GET' });
    assert.equal(fetchCalls[0].url, '/api/characters/all');

    // 6. STATUS reroute: active endpoint override on claude (ST status body has no model).
    state.context.chatCompletionSettings = { chat_completion_source: 'claude', claude_model: 'claude-sonnet-4-6', gemini_api_version: 'v1beta1' };
    controller.updateSourceConfig('claude', { endpoint: { enabled: true, baseUrl: 'https://gw.example.com/v1', authMode: 'custom', customKey: 'k' } });
    fetchCalls = [];
    await callFetch('/api/backends/chat-completions/status', { chat_completion_source: 'claude', reverse_proxy: '', proxy_password: '' });
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, '/api/plugins/cc-reasoning-endpoints/status');
    const statusBody = JSON.parse(fetchCalls[0].init.body);
    assert.equal(statusBody.source, 'claude');
    assert.equal(statusBody.model, 'claude-sonnet-4-6');
    assert.equal(statusBody.endpoint.enabled, true);
    assert.equal(statusBody.endpoint.baseUrl, 'https://gw.example.com/v1');
    assert.equal(statusBody.request.proxy_password, '');
    assert.equal(statusBody.request.vertexai_auth_mode, undefined);
    assert.equal(statusBody.request.gemini_api_version, 'v1beta1');

    // 7. Active context reflects source, model and effective config.
    const activeCtx = controller.getActiveContext();
    assert.equal(activeCtx.source, 'claude');
    assert.equal(activeCtx.model, 'claude-sonnet-4-6');
    assert.equal(activeCtx.isSupportedSource, true);
    assert.equal(activeCtx.effectiveConfig.endpoint.enabled, true);
    assert.equal(activeCtx.effectiveConfig.reasoning.enabled, false);

    state.context.chatCompletionSettings = { chat_completion_source: 'groq', groq_model: 'llama' };
    const unsupportedCtx = controller.getActiveContext();
    assert.equal(unsupportedCtx.isSupportedSource, false);
    assert.equal(unsupportedCtx.effectiveConfig, null);

    state.context.chatCompletionSettings = { chat_completion_source: 'openai', openai_model: 'gpt-5' };

    // Reset openai reasoning override for later tests.
    controller.updateSourceConfig('openai', { reasoning: { enabled: false } });
});

test('controller exposes WIRE_PROTOCOLS and protocol-only overrides drive interception + model rules', async () => {
    const controller = window.ccReasoningEndpoints.controller;
    assert.ok(Array.isArray(controller.WIRE_PROTOCOLS));
    assert.deepEqual(controller.WIRE_PROTOCOLS.map(protocol => protocol.id), [
        'native', 'openai_chat', 'openai_responses', 'anthropic_messages',
        'gemini_generate', 'vertex_generate', 'google_interactions', 'mistral_conversations',
    ]);
    for (const protocol of controller.WIRE_PROTOCOLS) {
        assert.ok(protocol.label && protocol.pathHint && protocol.description);
    }

    // Source configs always carry the protocol block with shared defaults.
    const settings = controller.getSettings();
    for (const sourceId of Object.keys(settings.sources)) {
        assert.equal(settings.sources[sourceId].protocol.mode, 'native');
        assert.equal(settings.sources[sourceId].protocol.reasoningDelivery, 'auto');
        assert.equal(settings.sources[sourceId].protocol.responsesSummary, 'auto');
        assert.equal(settings.sources[sourceId].protocol.interactionsApiVersion, 'v1beta');
        assert.equal(settings.sources[sourceId].protocol.anthropicVersion, '2023-06-01');
    }

    // Partial protocol updates merge over the existing block.
    controller.updateSourceConfig('openai', { protocol: { mode: 'openai_responses', responsesStore: true, responsesVerbosity: 'medium' } });
    let source = controller.getSettings().sources.openai;
    assert.equal(source.protocol.mode, 'openai_responses');
    assert.equal(source.protocol.responsesStore, true);
    assert.equal(source.protocol.responsesVerbosity, 'medium');
    assert.equal(source.protocol.reasoningDelivery, 'auto', 'unrelated protocol fields are preserved');

    // protocol.mode !== 'native' alone activates interception, even with reasoning/endpoint disabled.
    state.context.chatCompletionSettings = {
        chat_completion_source: 'openai',
        openai_model: 'gpt-5',
    };
    const generatePayload = {
        chat_completion_source: 'openai',
        model: 'gpt-5',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
    };
    fetchCalls = [];
    await callFetch('/api/backends/chat-completions/generate', generatePayload);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, '/api/plugins/cc-reasoning-endpoints/generate');
    const rerouted = JSON.parse(fetchCalls[0].init.body);
    assert.equal(rerouted.cc_reasoning.protocol.mode, 'openai_responses');
    assert.equal(rerouted.cc_reasoning.protocol.responsesStore, true);
    assert.equal(rerouted.cc_reasoning.reasoning.enabled, false);
    assert.equal(rerouted.cc_reasoning.endpoint.enabled, false);

    // Model rule protocol overrides resolve through the effective config.
    controller.upsertModelRule('openai', {
        id: 'proto-rule',
        pattern: 'gpt-5.4*',
        mode: 'wildcard',
        overrideProtocol: true,
        protocol: { mode: 'google_interactions', interactionsThinkingSummaries: 'none' },
    });
    state.context.chatCompletionSettings = { chat_completion_source: 'openai', openai_model: 'gpt-5.4-pro' };
    fetchCalls = [];
    await callFetch('/api/backends/chat-completions/generate', { ...generatePayload, model: 'gpt-5.4-pro' });
    const ruleBody = JSON.parse(fetchCalls[0].init.body);
    assert.equal(ruleBody.cc_reasoning.protocol.mode, 'google_interactions');
    assert.equal(ruleBody.cc_reasoning.protocol.interactionsThinkingSummaries, 'none');
    assert.equal(ruleBody.cc_reasoning.protocol.responsesStore, true, 'base protocol fields survive rule merge');

    // STATUS reroute payload also carries the effective protocol block.
    fetchCalls = [];
    await callFetch('/api/backends/chat-completions/status', { chat_completion_source: 'openai' });
    assert.equal(fetchCalls[0].url, '/api/plugins/cc-reasoning-endpoints/status');
    const statusBody = JSON.parse(fetchCalls[0].init.body);
    assert.equal(statusBody.protocol.mode, 'google_interactions');

    controller.deleteModelRule('openai', 'proto-rule');
    controller.resetSourceConfig('openai');
    state.context.chatCompletionSettings = { chat_completion_source: 'openai', openai_model: 'gpt-5' };
    assert.equal(controller.getSettings().sources.openai.protocol.mode, 'native');
});

test('controller mutators, presets, rules and validation round-trip through settings', () => {
    const controller = window.ccReasoningEndpoints.controller;

    // updateGlobal
    let states = [];
    const unsubscribe = controller.onStateChange(snapshot => states.push(snapshot));
    controller.updateGlobal({ followActiveSource: false, showInlineStrip: false, debugLog: true, bogus: 1 });
    assert.equal(controller.getSettings().followActiveSource, false);
    assert.equal(controller.getSettings().showInlineStrip, false);
    assert.equal(controller.getSettings().debugLog, true);
    assert.equal(states.length, 1);
    assert.equal(states[0].reason, 'global');
    unsubscribe();
    controller.updateGlobal({ followActiveSource: true, showInlineStrip: true, debugLog: false });
    assert.equal(states.length, 1, 'unsubscribed listener must not be called again');

    // updateSourceConfig partial merge
    controller.updateSourceConfig('openai', { reasoning: { effort: 'high' }, endpoint: { baseUrl: 'https://gw.example.com/v1' } });
    let src = controller.getSettings().sources.openai;
    assert.equal(src.reasoning.effort, 'high');
    assert.equal(src.reasoning.schema, 'openai_effort', 'unspecified fields are preserved');
    assert.equal(src.endpoint.baseUrl, 'https://gw.example.com/v1');
    assert.equal(src.endpoint.enabled, false);

    // applyQuickPreset accepts any valid preset id (cross-source presets are intentional).
    assert.equal(controller.applyQuickPreset('openai', 'claude-adaptive-high'), true);
    const openaiAfterCrossPreset = controller.getSettings().sources.openai;
    assert.equal(openaiAfterCrossPreset.reasoning.enabled, true);
    assert.equal(openaiAfterCrossPreset.reasoning.schema, 'anthropic_adaptive');
    controller.resetSourceConfig('openai');
    assert.equal(controller.applyQuickPreset('claude', 'claude-adaptive-high'), true);
    src = controller.getSettings().sources.claude;
    assert.equal(src.reasoning.enabled, true);
    assert.equal(src.reasoning.schema, 'anthropic_adaptive');
    assert.equal(src.reasoning.effort, 'high');
    assert.equal(controller.applyQuickPreset('claude', 'does-not-exist'), false);

    // model rules
    const rule = controller.upsertModelRule('zai', { name: 'GLM fast', pattern: 'glm-5*', matchType: 'regex', overrideReasoning: true, reasoning: { enabled: true, effort: 'low' } });
    assert.equal(rule.name, 'GLM fast');
    assert.equal(rule.mode, 'regex');
    assert.equal(rule.matchType, 'regex');
    assert.equal(rule.reasoning.effort, 'low');
    assert.equal(controller.getSettings().sources.zai.modelRules.length, 1);
    const updated = controller.upsertModelRule('zai', { ...rule, reasoning: { enabled: true, effort: 'max' } });
    assert.equal(updated.id, rule.id);
    assert.equal(controller.getSettings().sources.zai.modelRules.length, 1);
    assert.equal(controller.getSettings().sources.zai.modelRules[0].reasoning.effort, 'max');
    assert.equal(controller.deleteModelRule('zai', rule.id), true);
    assert.equal(controller.deleteModelRule('zai', rule.id), false);
    assert.throws(() => controller.upsertModelRule('zai', { pattern: '' }), /pattern/i);
    assert.throws(() => controller.upsertModelRule('groq', { pattern: 'x' }), /Unsupported/);

    // endpoint presets
    const preset = controller.saveEndpointPreset('openai', {
        id: 'ep-1',
        name: 'Gateway',
        baseUrl: 'https://gw.example.com/v1',
        pathMode: 'exact',
        authMode: 'custom',
        customKey: 'secret-key',
        authPlacement: 'bearer',
        customHeaderName: '',
        customHeadersText: 'X-Title: GW',
    });
    assert.equal(preset.id, 'ep-1');
    assert.equal(preset.baseUrl, 'https://gw.example.com/v1');
    assert.equal(preset.endpoint, undefined, 'presets are stored flat for ui.js');
    src = controller.getSettings().sources.openai;
    assert.equal(src.endpoint.presets.length, 1);
    assert.equal(src.endpoint.selectedPresetId, 'ep-1');
    assert.equal(src.endpoint.presets[0].customKey, 'secret-key');
    assert.throws(() => controller.saveEndpointPreset('openai', { id: 'bad', name: 'Bad', baseUrl: 'ftp://bad', authMode: 'none' }), /URL/);
    assert.equal(controller.deleteEndpointPreset('openai', 'ep-1'), true);
    assert.equal(controller.deleteEndpointPreset('openai', 'ep-1'), false);
    assert.equal(controller.getSettings().sources.openai.endpoint.selectedPresetId, '');
    assert.equal(controller.getSettings().sources.openai.endpoint.presets.length, 0);

    // resetSourceConfig
    controller.resetSourceConfig('openai');
    src = controller.getSettings().sources.openai;
    assert.equal(src.reasoning.enabled, false);
    assert.equal(src.reasoning.effort, 'medium');
    assert.equal(src.endpoint.baseUrl, '');
    assert.deepEqual(src.modelRules, []);
    controller.resetSourceConfig('claude');
    assert.throws(() => controller.resetSourceConfig('groq'), /Unsupported/);
});

test('exportSettingsJson / importSettingsJson round-trip with key redaction', () => {
    const controller = window.ccReasoningEndpoints.controller;
    controller.updateSourceConfig('openai', {
        endpoint: { enabled: true, baseUrl: 'https://gw.example.com/v1', authMode: 'custom', customKey: 'super-secret-key' },
        reasoning: { enabled: true, effort: 'high' },
    });
    controller.saveEndpointPreset('openai', { id: 'ep-x', name: 'X', baseUrl: 'https://gw.example.com/v1', authMode: 'custom', customKey: 'preset-secret-key' });

    const redacted = controller.exportSettingsJson();
    const parsedRedacted = JSON.parse(redacted);
    assert.equal(parsedRedacted.format, 'cc-reasoning-endpoints-settings');
    assert.equal(parsedRedacted.includesKeys, false);
    assert.equal(redacted.includes('super-secret-key'), false);
    assert.equal(redacted.includes('preset-secret-key'), false);
    assert.equal(parsedRedacted.settings.sources.openai.endpoint.customKey, '');
    assert.equal(parsedRedacted.settings.sources.openai.endpoint.presets[0].customKey, '');

    const withKeys = controller.exportSettingsJson(true);
    const parsedWithKeys = JSON.parse(withKeys);
    assert.equal(parsedWithKeys.includesKeys, true);
    assert.equal(parsedWithKeys.settings.sources.openai.endpoint.customKey, 'super-secret-key');

    // Import the keyed export restores everything.
    controller.resetSourceConfig('openai');
    const result = controller.importSettingsJson(withKeys);
    assert.deepEqual(result, { ok: true });
    assert.equal(controller.getSettings().sources.openai.endpoint.customKey, 'super-secret-key');
    assert.equal(controller.getSettings().sources.openai.reasoning.effort, 'high');
    assert.equal(controller.getSettings().sources.openai.endpoint.presets.length, 1);

    // Raw settings JSON (without wrapper) is accepted too.
    const rawSettings = JSON.parse(JSON.stringify(parsedWithKeys.settings));
    const rawImport = controller.importSettingsJson(JSON.stringify(rawSettings));
    assert.deepEqual(rawImport, { ok: true });

    // Invalid inputs fail cleanly.
    assert.equal(controller.importSettingsJson('').ok, false);
    assert.equal(controller.importSettingsJson('{bad').ok, false);
    assert.equal(controller.importSettingsJson('[]').ok, false);

    const badSettings = JSON.parse(JSON.stringify(parsedWithKeys.settings));
    badSettings.sources.openai.endpoint = { ...badSettings.sources.openai.endpoint, enabled: true, baseUrl: '' };
    const badImport = controller.importSettingsJson(JSON.stringify({ settings: badSettings }));
    assert.equal(badImport.ok, false);
    assert.ok(badImport.error.includes('openai.endpoint'));

    // Remove endpoint preset so later tests start clean.
    controller.deleteEndpointPreset('openai', 'ep-x');
    controller.resetSourceConfig('openai');
});

test('checkHealth / requestPreview / testEndpointStatus call the plugin with the right payloads', async () => {
    const controller = window.ccReasoningEndpoints.controller;
    state.context.chatCompletionSettings = {
        chat_completion_source: 'openai',
        openai_model: 'gpt-5',
        reverse_proxy: '',
        proxy_password: '',
        vertexai_auth_mode: 'express',
        vertexai_region: 'us-central1',
    };
    controller.updateSourceConfig('openai', { reasoning: { enabled: true, schema: 'openai_effort', effort: 'high' }, endpoint: { enabled: true, baseUrl: 'https://gw.example.com/v1', authMode: 'none' } });

    // health ok (startup warnings preserved)
    fetchCalls = [];
    fetchResponder = async () => new Response(JSON.stringify({ ok: true, plugin: 'cc-reasoning-endpoints', version: '1.0.0', warnings: ['startup warning one'] }), { status: 200, headers: { 'content-type': 'application/json' } });
    const health = await controller.checkHealth();
    assert.equal(fetchCalls[0].url, '/api/plugins/cc-reasoning-endpoints/health');
    assert.equal(fetchCalls[0].init.method, 'GET');
    assert.equal(fetchCalls[0].init.headers['X-CSRF-Token'], 'csrf-token');
    assert.deepEqual(health, { checked: true, ok: true, version: '1.0.0', error: '', warnings: ['startup warning one'] });
    assert.deepEqual(controller.getHealthState(), health);

    // health failure
    fetchResponder = async () => new Response(JSON.stringify({ message: 'down' }), { status: 503, headers: { 'content-type': 'application/json' } });
    const failed = await controller.checkHealth();
    assert.equal(failed.checked, true);
    assert.equal(failed.ok, false);
    assert.equal(failed.error, 'down');
    assert.deepEqual(failed.warnings, []);

    // preview
    fetchCalls = [];
    fetchResponder = async () => new Response(JSON.stringify({
        ok: true,
        source: 'openai',
        model: 'gpt-5',
        url: 'https://gw.example.com/v1/chat/completions',
        targetUrl: 'https://gw.example.com/v1/chat/completions',
        headers: { Authorization: '***' },
        headersRedacted: { Authorization: '***' },
        body: { reasoning_effort: 'high' },
        warnings: [],
        applied: ['schema:openai_effort'],
        appliedRules: ['schema:openai_effort'],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    const preview = await controller.requestPreview('openai');
    assert.equal(fetchCalls[0].url, '/api/plugins/cc-reasoning-endpoints/preview');
    const previewPayload = JSON.parse(fetchCalls[0].init.body);
    assert.equal(previewPayload.source, 'openai');
    assert.equal(previewPayload.model, 'gpt-5');
    assert.equal(previewPayload.reasoning.enabled, true);
    assert.equal(previewPayload.reasoning.effort, 'high');
    assert.equal(previewPayload.endpoint.baseUrl, 'https://gw.example.com/v1');
    assert.equal(previewPayload.request.vertexai_auth_mode, 'express');
    assert.equal(preview.ok, true);
    assert.equal(preview.targetUrl, 'https://gw.example.com/v1/chat/completions');

    // preview with model override and server error
    fetchCalls = [];
    fetchResponder = async () => new Response(JSON.stringify({ ok: false, message: 'boom' }), { status: 400, headers: { 'content-type': 'application/json' } });
    const previewErr = await controller.requestPreview('openai', 'gpt-5.4');
    assert.equal(JSON.parse(fetchCalls[0].init.body).model, 'gpt-5.4');
    assert.equal(previewErr.ok, false);
    assert.ok(previewErr.error.includes('boom'));
    await assert.rejects(() => controller.requestPreview('groq'), /Unsupported/);

    // testEndpointStatus success
    fetchCalls = [];
    fetchResponder = async () => new Response(JSON.stringify({ data: [{ id: 'm1' }, { id: 'm2' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    const status = await controller.testEndpointStatus('openai');
    assert.equal(fetchCalls[0].url, '/api/plugins/cc-reasoning-endpoints/status');
    const statusPayload = JSON.parse(fetchCalls[0].init.body);
    assert.equal(statusPayload.source, 'openai');
    assert.equal(statusPayload.endpoint.enabled, true);
    assert.equal(status.ok, true);
    assert.equal(status.count, 2);
    assert.deepEqual(status.models.map(model => model.id), ['m1', 'm2']);
    assert.equal(status.error, undefined);

    // testEndpointStatus error
    fetchResponder = async () => new Response(JSON.stringify({ error: true, message: 'bad auth', data: [] }), { status: 401, headers: { 'content-type': 'application/json' } });
    const statusErr = await controller.testEndpointStatus('openai');
    assert.equal(statusErr.ok, false);
    assert.equal(statusErr.count, 0);
    assert.deepEqual(statusErr.models, []);
    assert.ok(statusErr.error.includes('bad auth'));

    fetchResponder = async () => { throw new Error('network down'); };
    const statusThrow = await controller.testEndpointStatus('openai');
    assert.equal(statusThrow.ok, false);
    assert.ok(statusThrow.error.includes('network down'));

    const unsupported = await controller.testEndpointStatus('groq');
    assert.equal(unsupported.ok, false);
    assert.ok(unsupported.error.includes('Unsupported'));

    controller.resetSourceConfig('openai');
    fetchResponder = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
});

test('syncModelsToST injects discovered models into ST select, preserves current value and sets online status', async () => {
    const controller = window.ccReasoningEndpoints.controller;
    const selects = new Map();
    class FakeSelect {
        constructor() {
            this.options = [];
            this.value = '';
        }
        replaceChildren() {
            this.options = [];
        }
        appendChild(element) {
            this.options.push(element);
        }
    }
    const openaiSelect = new FakeSelect();
    selects.set('model_openai_select', openaiSelect);
    globalThis.document = {
        getElementById(id) {
            return selects.get(id) || null;
        },
        createElement(tag) {
            return { tagName: tag.toUpperCase(), value: '', textContent: '' };
        },
    };
    try {
        state.context.chatCompletionSettings = { chat_completion_source: 'openai', openai_model: 'gpt-5' };
        state.onlineStatusCalls = [];
        controller.resetSourceConfig('openai');

        // Current model not in discovered list is preserved and appended alongside discovered options.
        const synced = controller.syncModelsToST('openai', [
            { id: 'm1', name: 'Model One' },
            { id: 'm2', displayName: 'Model Two' },
            { id: 'm1', name: 'Duplicate ignored' },
        ]);
        assert.equal(synced, true);
        assert.deepEqual(openaiSelect.options.map(option => option.value), ['gpt-5', 'm1', 'm2']);
        assert.equal(openaiSelect.options[1].textContent, 'Model One');
        assert.equal(openaiSelect.options[2].textContent, 'Model Two');
        assert.equal(openaiSelect.value, 'gpt-5');
        assert.equal(state.context.chatCompletionSettings.openai_model, 'gpt-5');
        assert.equal(state.onlineStatusCalls.at(-1), 'gpt-5');

        // Empty current model selects the first discovered model.
        state.context.chatCompletionSettings.openai_model = '';
        const synced2 = controller.syncModelsToST('openai', [
            { id: 'm1', name: 'Model One' },
            { id: 'm2', displayName: 'Model Two' },
        ]);
        assert.equal(synced2, true);
        assert.deepEqual(openaiSelect.options.map(option => option.value), ['m1', 'm2']);
        assert.equal(openaiSelect.value, 'm1');
        assert.equal(state.context.chatCompletionSettings.openai_model, 'm1');
        assert.equal(state.onlineStatusCalls.at(-1), 'm1');

        // Non-active source or empty models do nothing.
        const callsBefore = state.onlineStatusCalls.length;
        assert.equal(controller.syncModelsToST('claude', [{ id: 'c1' }]), false);
        assert.equal(controller.syncModelsToST('openai', []), false);
        assert.equal(controller.syncModelsToST('groq', [{ id: 'x' }]), false);
        assert.equal(state.onlineStatusCalls.length, callsBefore);

        // testEndpointStatus with syncToST:true syncs and returns synced:true.
        state.context.chatCompletionSettings = { chat_completion_source: 'openai', openai_model: '' };
        fetchResponder = async () => new Response(JSON.stringify({ data: [{ id: 'm9', name: 'Nine' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
        const result = await controller.testEndpointStatus('openai', { syncToST: true });
        assert.equal(result.ok, true);
        assert.equal(result.synced, true);
        assert.equal(result.count, 1);
        assert.equal(result.models[0].id, 'm9');
        assert.equal(openaiSelect.value, 'm9');
        assert.equal(state.context.chatCompletionSettings.openai_model, 'm9');
        assert.equal(state.onlineStatusCalls.at(-1), 'm9');

        // Failure still returns synced:false and does not touch online status.
        const statusCallsBefore = state.onlineStatusCalls.length;
        fetchResponder = async () => new Response(JSON.stringify({ error: true, message: 'bad auth', data: [] }), { status: 400, headers: { 'content-type': 'application/json' } });
        const failed = await controller.testEndpointStatus('openai', { syncToST: true });
        assert.equal(failed.ok, false);
        assert.equal(failed.synced, false);
        assert.equal(state.onlineStatusCalls.length, statusCallsBefore);
    } finally {
        delete globalThis.document;
        state.context.chatCompletionSettings = {};
        state.onlineStatusCalls = [];
        controller.resetSourceConfig('openai');
        fetchResponder = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
});

test('redacted export scrubs customHeadersText and baseUrl query secrets and re-imports cleanly', () => {
    const controller = window.ccReasoningEndpoints.controller;
    controller.resetSourceConfig('openai');
    controller.updateSourceConfig('openai', {
        reasoning: { enabled: true, schema: 'openai_effort', effort: 'high' },
        endpoint: {
            enabled: true,
            baseUrl: 'https://gw.example.com/v1?key=url-secret-111&token=tok-secret-222&safe=1',
            pathMode: 'append',
            authMode: 'custom',
            customKey: 'super-secret-key',
            authPlacement: 'custom-header',
            customHeaderName: 'X-Brand-Key',
            customHeadersText: 'Authorization: Bearer hdr-secret-333\nx-goog-api-key: goog-secret-444\nX-Brand-Key: brand-secret-555\nX-Title: Keep Me',
        },
    });
    controller.saveEndpointPreset('openai', {
        id: 'ep-scrub',
        name: 'Scrub',
        baseUrl: 'https://preset.example.com/v1?api_key=preset-url-secret&keep=1',
        pathMode: 'append',
        authMode: 'custom',
        customKey: 'preset-secret-key',
        authPlacement: 'custom-header',
        customHeaderName: 'X-Preset-Key',
        customHeadersText: 'Authorization: preset-hdr-secret\nX-Preset-Key: preset-brand-secret\nX-Title: Preset Keep',
    });
    controller.upsertModelRule('openai', {
        pattern: 'gpt-5*',
        mode: 'wildcard',
        overrideReasoning: true,
        reasoning: { enabled: true, effort: 'high' },
        overrideEndpoint: true,
        endpoint: {
            enabled: true,
            baseUrl: 'https://rule.example.com/v1?key=rule-url-secret&keep=1',
            authMode: 'custom',
            customKey: 'rule-key-secret',
            customHeadersText: 'x-api-key: rule-hdr-secret\nX-Keep: yes',
        },
    });

    const redacted = controller.exportSettingsJson(false);
    const parsed = JSON.parse(redacted);
    const secrets = [
        'url-secret-111', 'tok-secret-222', 'super-secret-key', 'hdr-secret-333', 'goog-secret-444', 'brand-secret-555',
        'preset-url-secret', 'preset-secret-key', 'preset-hdr-secret', 'preset-brand-secret',
        'rule-url-secret', 'rule-key-secret', 'rule-hdr-secret',
    ];
    for (const secret of secrets) {
        assert.equal(redacted.includes(secret), false, `redacted export leaked ${secret}`);
    }
    const srcOut = parsed.settings.sources.openai;
    assert.equal(srcOut.endpoint.customKey, '');
    assert.equal(srcOut.endpoint.baseUrl, 'https://gw.example.com/v1?key=***&token=***&safe=1');
    assert.ok(srcOut.endpoint.customHeadersText.includes('Authorization: ***'));
    assert.ok(srcOut.endpoint.customHeadersText.includes('x-goog-api-key: ***'));
    assert.ok(srcOut.endpoint.customHeadersText.includes('X-Brand-Key: ***'));
    assert.ok(srcOut.endpoint.customHeadersText.includes('X-Title: Keep Me'));
    assert.equal(srcOut.endpoint.presets[0].customKey, '');
    assert.equal(srcOut.endpoint.presets[0].baseUrl, 'https://preset.example.com/v1?api_key=***&keep=1');
    assert.ok(srcOut.endpoint.presets[0].customHeadersText.includes('Authorization: ***'));
    assert.ok(srcOut.endpoint.presets[0].customHeadersText.includes('X-Preset-Key: ***'));
    assert.ok(srcOut.endpoint.presets[0].customHeadersText.includes('X-Title: Preset Keep'));
    assert.equal(srcOut.modelRules[0].endpoint.customKey, '');
    assert.equal(srcOut.modelRules[0].endpoint.baseUrl, 'https://rule.example.com/v1?key=***&keep=1');
    assert.ok(srcOut.modelRules[0].endpoint.customHeadersText.includes('x-api-key: ***'));
    assert.ok(srcOut.modelRules[0].endpoint.customHeadersText.includes('X-Keep: yes'));

    // Redacted export re-imports without failing: endpoints are disabled and warnings explain why.
    controller.resetSourceConfig('openai');
    const imported = controller.importSettingsJson(redacted);
    assert.equal(imported.ok, true, imported.error);
    assert.ok(Array.isArray(imported.warnings));
    assert.ok(imported.warnings.length >= 3);
    assert.ok(imported.warnings.every(warning => warning.includes('custom')));
    const importedSrc = controller.getSettings().sources.openai;
    assert.equal(importedSrc.endpoint.enabled, false);
    assert.equal(importedSrc.endpoint.customKey, '');
    assert.equal(importedSrc.endpoint.presets.length, 1);
    assert.equal(importedSrc.modelRules.length, 1);
    assert.equal(importedSrc.modelRules[0].overrideEndpoint, false);
    assert.equal(importedSrc.reasoning.enabled, true);

    controller.resetSourceConfig('openai');
});

test('fetch(new Request(...)) interception reads the Request body and preserves headers, signal and metadata', async () => {
    assert.equal(typeof Request, 'function', 'test runtime provides WHATWG Request');
    const controller = window.ccReasoningEndpoints.controller;
    state.context.chatCompletionSettings = { chat_completion_source: 'openai', openai_model: 'gpt-5' };
    controller.updateSourceConfig('openai', { reasoning: { enabled: true, schema: 'openai_effort', effort: 'high' } });

    const abort = new AbortController();
    const payload = {
        chat_completion_source: 'openai',
        model: 'gpt-5',
        messages: [{ role: 'user', content: 'hello from Request' }],
        stream: false,
    };
    const request = new Request('http://st.test/api/backends/chat-completions/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Test-Header': 'keep-me' },
        body: JSON.stringify(payload),
        signal: abort.signal,
        credentials: 'include',
        cache: 'no-store',
        redirect: 'manual',
    });
    fetchCalls = [];
    await window.fetch(request);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, '/api/plugins/cc-reasoning-endpoints/generate');
    const init = fetchCalls[0].init;
    assert.equal(init.method, 'POST');
    const rewritten = JSON.parse(init.body);
    assert.equal(rewritten.chat_completion_source, 'openai');
    assert.equal(rewritten.messages[0].content, 'hello from Request');
    assert.equal(rewritten.cc_reasoning.reasoning.enabled, true);
    assert.equal(rewritten.cc_reasoning.reasoning.effort, 'high');
    const lowerHeaders = Object.fromEntries(Object.entries(init.headers).map(([key, value]) => [key.toLowerCase(), value]));
    assert.equal(lowerHeaders['x-test-header'], 'keep-me');
    assert.equal(lowerHeaders['content-type'], 'application/json');
    assert.equal(init.credentials, 'include');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.redirect, 'manual');
    assert.ok(init.signal, 'signal must be preserved');
    let aborted = false;
    init.signal.addEventListener('abort', () => { aborted = true; });
    abort.abort();
    assert.equal(aborted, true, 'preserved signal must follow the original abort controller');

    // init.headers are merged over Request headers when rewriting a Request.
    const request2 = new Request('http://st.test/api/backends/chat-completions/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-From-Request': 'r' },
        body: JSON.stringify(payload),
    });
    fetchCalls = [];
    await window.fetch(request2, { headers: { 'X-Extra': 'e' } });
    assert.equal(fetchCalls.length, 1);
    const mergedHeaders = Object.fromEntries(Object.entries(fetchCalls[0].init.headers).map(([key, value]) => [key.toLowerCase(), value]));
    assert.equal(mergedHeaders['x-from-request'], 'r');
    assert.equal(mergedHeaders['x-extra'], 'e');
    assert.equal(fetchCalls[0].init.method, 'POST');

    controller.resetSourceConfig('openai');
    state.context.chatCompletionSettings = {};
});

test('deactivate restores window.fetch, unsubscribes events and cleans up UI; reactivation re-wraps once', async () => {
    deactivate();
    assert.equal(window.ccReasoningEndpoints.isActive, false);
    assert.equal(window.fetch, originalWindowFetch, 'window.fetch must be restored');
    assert.equal(state.eventSource.count(), 0);
    assert.equal(state.uiDestroys, 1);
    assert.equal(window.ccReasoningEndpoints.isUiMounted, false);

    // While inactive nothing is intercepted even with an active override.
    const controller = window.ccReasoningEndpoints.controller;
    controller.updateSourceConfig('openai', { reasoning: { enabled: true, effort: 'high' } });
    fetchCalls = [];
    await callFetch('/api/backends/chat-completions/generate', { chat_completion_source: 'openai', model: 'gpt-5', messages: [] });
    assert.equal(fetchCalls[0].url, '/api/backends/chat-completions/generate');

    // Reactivation works and does not double-wrap (one fetch call, one URL rewrite).
    await activate();
    assert.notEqual(window.fetch, originalWindowFetch);
    assert.equal(await waitFor(() => state.uiMounts.length === 2), true, 'UI remount should complete');
    fetchCalls = [];
    await callFetch('/api/backends/chat-completions/generate', { chat_completion_source: 'openai', model: 'gpt-5', messages: [] });
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, '/api/plugins/cc-reasoning-endpoints/generate');
    assert.equal(state.uiMounts.length, 2);
    assert.equal(state.eventSource.count(), 4);

    // Deactivate is idempotent.
    deactivate();
    deactivate();
    assert.equal(window.fetch, originalWindowFetch);
    assert.equal(state.uiDestroys, 2);
});

test('Fix #1 & #4: fromStConnect flag scoping and #api_button_openai capture-phase Connect bridge', async () => {
    // Prepare minimal DOM event bus + toastr mock.
    const captureListeners = new Set();
    const origDocument = globalThis.document;
    const origToastr = globalThis.toastr;
    const toastrCalls = [];
    globalThis.document = {
        addEventListener(type, fn, capture) {
            if (type === 'click' && capture === true) captureListeners.add(fn);
        },
        removeEventListener(type, fn, capture) {
            if (type === 'click' && capture === true) captureListeners.delete(fn);
        },
        getElementById() { return null; },
    };
    globalThis.toastr = {
        success(msg) { toastrCalls.push(['success', msg]); },
        info(msg) { toastrCalls.push(['info', msg]); },
        warning(msg) { toastrCalls.push(['warning', msg]); },
        error(msg) { toastrCalls.push(['error', msg]); },
    };

    try {
        await activate();
        assert.equal(captureListeners.size, 1, 'activate registers capture-phase click listener');

        const controller = window.ccReasoningEndpoints.controller;
        state.context.chatCompletionSettings = {
            chat_completion_source: 'openai',
            openai_model: 'gpt-5',
        };
        controller.updateSourceConfig('openai', {
            endpoint: { enabled: true, baseUrl: 'https://proxy.example.com/v1', authMode: 'custom', customKey: 'k-123' },
        });

        // ST's STATUS_PATH fetch interceptor sets fromStConnect: true
        fetchCalls = [];
        fetchResponder = async () => new Response(JSON.stringify({ data: [{ id: 'm1' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
        await callFetch('/api/backends/chat-completions/status', { chat_completion_source: 'openai', model: 'gpt-5' });
        assert.equal(fetchCalls[0].url, '/api/plugins/cc-reasoning-endpoints/status');
        assert.equal(JSON.parse(fetchCalls[0].init.body).fromStConnect, true);

        // Explicit testEndpointStatus (drawer Test Endpoint button) MUST NOT set fromStConnect
        fetchCalls = [];
        await controller.testEndpointStatus('openai');
        assert.equal(JSON.parse(fetchCalls[0].init.body).fromStConnect, undefined);

        const fireClick = (id) => {
            let prevented = false;
            let stopped = false;
            const evt = {
                target: { id, closest: (sel) => (sel === '#api_button_openai' && id === 'api_button_openai' ? evt.target : null) },
                preventDefault() { prevented = true; },
                stopImmediatePropagation() { stopped = true; },
            };
            for (const fn of [...captureListeners]) fn(evt);
            return { prevented, stopped };
        };

        // 1. Custom auth success -> intercepts, fetches models, marks online, toastr.success
        fetchCalls = [];
        state.onlineStatusCalls = [];
        toastrCalls.length = 0;
        fetchResponder = async () => new Response(JSON.stringify({ data: [{ id: 'model-alpha' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
        const clickOk = fireClick('api_button_openai');
        assert.equal(clickOk.prevented, true);
        assert.equal(clickOk.stopped, true);
        assert.equal(await waitFor(() => toastrCalls.length > 0), true);
        assert.equal(toastrCalls[0][0], 'success');
        assert.equal(state.onlineStatusCalls.includes('gpt-5'), true);

        // 2. Upstream 404 (no /models route) -> sets "Status check bypassed"
        state.onlineStatusCalls = [];
        toastrCalls.length = 0;
        fetchResponder = async () => new Response(JSON.stringify({ error: true, message: 'Not Found' }), { status: 404, headers: { 'content-type': 'application/json' } });
        const click404 = fireClick('api_button_openai');
        assert.equal(click404.prevented, true);
        assert.equal(await waitFor(() => toastrCalls.length > 0), true);
        assert.equal(state.onlineStatusCalls.includes('Status check bypassed'), true);
        assert.equal(toastrCalls[0][0], 'info');

        // 3. authMode: 'none' also intercepts; 401 -> no_connection + toastr.error
        controller.updateSourceConfig('openai', {
            endpoint: { enabled: true, baseUrl: 'https://proxy.example.com/v1', authMode: 'none' },
        });
        state.onlineStatusCalls = [];
        toastrCalls.length = 0;
        fetchResponder = async () => new Response(JSON.stringify({ error: true, message: 'Unauthorized' }), { status: 401, headers: { 'content-type': 'application/json' } });
        const click401 = fireClick('api_button_openai');
        assert.equal(click401.prevented, true);
        assert.equal(await waitFor(() => toastrCalls.length > 0), true);
        assert.equal(state.onlineStatusCalls.includes('no_connection'), true);
        assert.equal(toastrCalls[0][0], 'error');

        // 4. Does NOT intercept vault auth mode or unrelated buttons
        controller.updateSourceConfig('openai', {
            endpoint: { enabled: true, baseUrl: 'https://proxy.example.com/v1', authMode: 'vault' },
        });
        assert.equal(fireClick('api_button_openai').prevented, false);
        assert.equal(fireClick('some_other_button').prevented, false);

        // 5. Clean removal on deactivate
        deactivate();
        assert.equal(captureListeners.size, 0, 'deactivate must remove capture-phase click listener');
        controller.resetSourceConfig('openai');
        state.context.chatCompletionSettings = {};
    } finally {
        deactivate();
        globalThis.document = origDocument;
        globalThis.toastr = origToastr;
    }
});
