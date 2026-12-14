/**
 * Shared frontend metadata, defaults, migrations and model-rule resolution for
 * the CC Reasoning Endpoints extension.
 *
 * This module is UI-free and side-effect free: presets.js can be imported by
 * UI code, by the controller and by tests without touching the DOM.
 */

export const SETTINGS_KEY = 'cc_reasoning_endpoints';
export const SETTINGS_VERSION = 1;

export const SUPPORTED_SOURCE_IDS = Object.freeze([
    'openai',
    'claude',
    'makersuite',
    'vertexai',
    'mistralai',
    'deepseek',
    'xai',
    'zai',
    'moonshot',
]);

/**
 * @typedef {object} SupportedSource
 * @property {string} id
 * @property {string} label
 * @property {string} defaultUrl
 * @property {string} defaultSchema
 * @property {string} notes
 */

/** @type {ReadonlyArray<SupportedSource>} */
export const SUPPORTED_SOURCES = Object.freeze([
    Object.freeze({
        id: 'openai',
        label: 'OpenAI',
        defaultUrl: 'https://api.openai.com/v1',
        defaultSchema: 'openai_effort',
        notes: 'Native `reasoning_effort` control for o-series and GPT-5+ models. Bypass strips ST native reasoning fields first.',
    }),
    Object.freeze({
        id: 'claude',
        label: 'Claude (Anthropic)',
        defaultUrl: 'https://api.anthropic.com/v1',
        defaultSchema: 'anthropic_budget',
        notes: 'Budget thinking (`thinking.budget_tokens`) or adaptive thinking (`thinking.type=adaptive` + `output_config.effort`). Sampling parameters are stripped automatically.',
    }),
    Object.freeze({
        id: 'makersuite',
        label: 'Google AI Studio (Gemini)',
        defaultUrl: 'https://generativelanguage.googleapis.com',
        defaultSchema: 'gemini_thinking',
        notes: 'Writes `generationConfig.thinkingConfig` with thinkingLevel or thinkingBudget and includeThoughts.',
    }),
    Object.freeze({
        id: 'vertexai',
        label: 'Google Vertex AI',
        defaultUrl: 'https://us-central1-aiplatform.googleapis.com',
        defaultSchema: 'gemini_thinking',
        notes: 'Same thinkingConfig as AI Studio. When thinkingBudget is 0, includeThoughts is forced to false (Vertex restriction). Supports Express and Full (service account) auth.',
    }),
    Object.freeze({
        id: 'mistralai',
        label: 'Mistral AI',
        defaultUrl: 'https://api.mistral.ai/v1',
        defaultSchema: 'passthrough',
        notes: 'No native reasoning field in ST; use passthrough or a custom body merge for gateway-specific fields.',
    }),
    Object.freeze({
        id: 'deepseek',
        label: 'DeepSeek',
        defaultUrl: 'https://api.deepseek.com/beta',
        defaultSchema: 'toggle_thinking',
        notes: 'Toggle `thinking.type` (enabled/disabled) or override with openai_effort/nested_reasoning.',
    }),
    Object.freeze({
        id: 'xai',
        label: 'xAI',
        defaultUrl: 'https://api.x.ai/v1',
        defaultSchema: 'openai_effort',
        notes: 'Native `reasoning_effort` support.',
    }),
    Object.freeze({
        id: 'zai',
        label: 'Z.AI',
        defaultUrl: 'https://api.z.ai/api/paas/v4',
        defaultSchema: 'toggle_thinking',
        notes: 'Toggle `thinking.type` (+ optional `clear_thinking`). Coding endpoint is used when ST selects it.',
    }),
    Object.freeze({
        id: 'moonshot',
        label: 'Moonshot (Kimi)',
        defaultUrl: 'https://api.moonshot.ai/v1',
        defaultSchema: 'toggle_thinking',
        notes: 'Toggle `thinking.type` for Kimi thinking models.',
    }),
]);

export const REASONING_SCHEMA_IDS = Object.freeze([
    'passthrough',
    'openai_effort',
    'nested_reasoning',
    'anthropic_budget',
    'anthropic_adaptive',
    'gemini_thinking',
    'toggle_thinking',
    'responses_reasoning',
    'interactions_thinking',
]);

export const REASONING_SCHEMAS = Object.freeze([
    Object.freeze({ id: 'passthrough', label: 'Passthrough', description: 'Leave the native body as-is (optionally stripping SillyTavern native reasoning fields first).' }),
    Object.freeze({ id: 'openai_effort', label: 'OpenAI reasoning_effort', description: 'Sets top-level `reasoning_effort` to the selected effort.' }),
    Object.freeze({ id: 'nested_reasoning', label: 'Nested reasoning object', description: 'Writes `reasoning: { effort, max_tokens?, exclude? }` for OpenAI-compatible gateways.' }),
    Object.freeze({ id: 'anthropic_budget', label: 'Claude thinking budget', description: 'Writes `thinking: { type: "enabled", budget_tokens }`, bumps max_tokens above the budget and strips sampling parameters.' }),
    Object.freeze({ id: 'anthropic_adaptive', label: 'Claude adaptive thinking', description: 'Writes `thinking: { type: "adaptive", display? }` and `output_config.effort`, stripping sampling parameters.' }),
    Object.freeze({ id: 'gemini_thinking', label: 'Gemini thinkingConfig', description: 'Writes `generationConfig.thinkingConfig` using thinkingLevel (level mode) or thinkingBudget (budget mode) with includeThoughts.' }),
    Object.freeze({ id: 'toggle_thinking', label: 'Toggle provider thinking', description: 'Writes `thinking: { type: "enabled"|"disabled", clear_thinking? }` and optionally also sends reasoning_effort.' }),
    Object.freeze({ id: 'responses_reasoning', label: 'OpenAI Responses reasoning', description: 'Writes `reasoning: { effort, summary? }` for OpenAI / xAI `/responses` requests.' }),
    Object.freeze({ id: 'interactions_thinking', label: 'Google Interactions thinking', description: 'Writes `generation_config: { thinking_level, thinking_summaries? }` with a lowercase level (low/medium/high/xhigh or custom).' }),
]);

export const EFFORT_VALUES = Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'custom']);
export const GEMINI_MODES = Object.freeze(['level', 'budget']);
export const ANTHROPIC_DISPLAY_VALUES = Object.freeze(['summarized', 'omitted', '']);
export const TOGGLE_STATES = Object.freeze(['enabled', 'disabled']);
export const PATH_MODES = Object.freeze(['append', 'exact']);
export const AUTH_MODES = Object.freeze(['vault', 'custom', 'none']);
export const AUTH_PLACEMENTS = Object.freeze(['auto', 'bearer', 'x-api-key', 'query-key', 'custom-header']);
export const MODEL_RULE_MODES = Object.freeze(['wildcard', 'exact', 'prefix', 'regex']);
export const RESPONSES_SUMMARY_VALUES = Object.freeze(['', 'auto', 'concise', 'detailed']);
export const INTERACTIONS_SUMMARIES_VALUES = Object.freeze(['', 'auto', 'none']);

/**
 * Shared wire protocol contract. Each entry: `{ id, label, pathHint, description }`.
 * Must stay in lockstep with `plugins/cc-reasoning-endpoints/protocols/index.js`.
 */
export const WIRE_PROTOCOLS = Object.freeze([
    Object.freeze({
        id: 'native',
        label: 'Native (source default)',
        pathHint: 'SillyTavern provider path',
        description: 'No protocol re-encoding: use the provider-native body SillyTavern already built (reasoning schemas still apply).',
    }),
    Object.freeze({
        id: 'openai_chat',
        label: 'OpenAI Chat Completions',
        pathHint: '/chat/completions',
        description: 'POST {base}/chat/completions with messages, tools, reasoning fields and OpenAI-compatible SSE chunks.',
    }),
    Object.freeze({
        id: 'openai_responses',
        label: 'OpenAI Responses',
        pathHint: '/responses',
        description: 'POST {base}/responses with typed input items, reasoning effort/summary, text verbosity and Responses SSE events.',
    }),
    Object.freeze({
        id: 'anthropic_messages',
        label: 'Anthropic Messages',
        pathHint: '/messages',
        description: 'POST {base}/messages with anthropic-version, merged alternating turns, thinking blocks and tool_use/tool_result blocks.',
    }),
    Object.freeze({
        id: 'gemini_generate',
        label: 'Google Gemini generateContent',
        pathHint: '/{version}/models/{model}:generateContent',
        description: 'Google AI Studio generateContent / streamGenerateContent?alt=sse with contents, systemInstruction and generationConfig.',
    }),
    Object.freeze({
        id: 'vertex_generate',
        label: 'Google Vertex AI generateContent',
        pathHint: '/v1/projects/{project}/locations/{region}/publishers/google/models/{model}:generateContent',
        description: 'Vertex AI publisher-model generateContent / streamGenerateContent?alt=sse with project/region path support.',
    }),
    Object.freeze({
        id: 'google_interactions',
        label: 'Google Interactions',
        pathHint: '/{version}/interactions',
        description: 'Google Interactions API with typed input items (user_input/model_output/function_call/function_result), steps and named SSE events.',
    }),
    Object.freeze({
        id: 'mistral_conversations',
        label: 'Mistral Conversations',
        pathHint: '/conversations',
        description: 'Mistral Conversations API with entry inputs, instructions, completion_args and conversation.response SSE events.',
    }),
]);

export const WIRE_PROTOCOL_IDS = Object.freeze(WIRE_PROTOCOLS.map(protocol => protocol.id));
export const REASONING_DELIVERY_VALUES = Object.freeze(['auto', 'think_tags', 'native_field', 'drop']);
export const RESPONSES_VERBOSITY_VALUES = Object.freeze(['', 'low', 'medium', 'high']);
export const INTERACTIONS_TARGETS = Object.freeze(['auto', 'aistudio', 'vertex']);
export const INTERACTIONS_API_VERSIONS = Object.freeze(['v1beta', 'v1', 'v1beta1']);

/** @type {Readonly<Record<string, any>>} */
export const DEFAULT_PROTOCOL = Object.freeze({
    mode: 'native',
    reasoningDelivery: 'auto',
    responsesSummary: 'auto',
    responsesVerbosity: '',
    responsesStore: false,
    responsesWebSearch: false,
    interactionsTarget: 'auto',
    interactionsApiVersion: 'v1beta',
    interactionsApiRevision: '',
    interactionsStore: false,
    interactionsThinkingSummaries: 'auto',
    interactionsGoogleSearch: false,
    anthropicVersion: '2023-06-01',
    anthropicBeta: '',
    geminiApiVersion: '',
    vertexRegion: '',
    vertexProjectId: '',
    mistralStore: false,
    mistralWebSearch: false,
});

export const PROTOCOL_FIELDS = Object.freeze(Object.keys(DEFAULT_PROTOCOL));

export const ENDPOINT_PRESET_FIELDS = Object.freeze([
    'baseUrl',
    'pathMode',
    'authMode',
    'customKey',
    'authPlacement',
    'customHeaderName',
    'customHeadersText',
]);

export const QUICK_PRESETS = Object.freeze([
    Object.freeze({
        id: 'claude-adaptive-high',
        label: 'Claude adaptive · high effort',
        sources: Object.freeze(['claude']),
        reasoning: Object.freeze({ schema: 'anthropic_adaptive', effort: 'high', anthropicDisplay: 'summarized', bypassNativeReasoning: true, autoStripSampling: true }),
    }),
    Object.freeze({
        id: 'claude-budget-8k',
        label: 'Claude budget thinking · 8K',
        sources: Object.freeze(['claude']),
        reasoning: Object.freeze({ schema: 'anthropic_budget', budgetTokens: 8192, autoBumpMaxTokens: true, autoStripSampling: true, bypassNativeReasoning: true }),
    }),
    Object.freeze({
        id: 'openai-effort-high',
        label: 'OpenAI effort · high',
        sources: Object.freeze(['openai', 'xai']),
        reasoning: Object.freeze({ schema: 'openai_effort', effort: 'high', bypassNativeReasoning: true }),
    }),
    Object.freeze({
        id: 'gemini-level-high',
        label: 'Gemini thinking level · high',
        sources: Object.freeze(['makersuite', 'vertexai']),
        reasoning: Object.freeze({ schema: 'gemini_thinking', geminiMode: 'level', effort: 'high', includeThoughts: true, bypassNativeReasoning: true }),
    }),
    Object.freeze({
        id: 'gemini-budget-8k',
        label: 'Gemini thinking budget · 8K',
        sources: Object.freeze(['makersuite', 'vertexai']),
        reasoning: Object.freeze({ schema: 'gemini_thinking', geminiMode: 'budget', budgetTokens: 8192, includeThoughts: true, bypassNativeReasoning: true }),
    }),
    Object.freeze({
        id: 'thinking-enabled',
        label: 'Enable provider thinking',
        sources: Object.freeze(['deepseek', 'zai', 'moonshot']),
        reasoning: Object.freeze({ schema: 'toggle_thinking', toggleState: 'enabled', toggleClearThinking: null, bypassNativeReasoning: true }),
    }),
    Object.freeze({
        id: 'thinking-disabled',
        label: 'Disable provider thinking',
        sources: Object.freeze(['deepseek', 'zai', 'moonshot']),
        reasoning: Object.freeze({ schema: 'toggle_thinking', toggleState: 'disabled', bypassNativeReasoning: true }),
    }),
    Object.freeze({
        id: 'nested-reasoning-medium',
        label: 'Nested reasoning object · medium',
        sources: SUPPORTED_SOURCE_IDS,
        reasoning: Object.freeze({ schema: 'nested_reasoning', effort: 'medium', nestedUseMaxTokens: false, nestedExclude: false, bypassNativeReasoning: true }),
    }),
    Object.freeze({
        id: 'passthrough-strip',
        label: 'Passthrough · strip native reasoning',
        sources: SUPPORTED_SOURCE_IDS,
        reasoning: Object.freeze({ schema: 'passthrough', bypassNativeReasoning: true }),
    }),
]);

/** @type {Readonly<Record<string, any>>} */
export const DEFAULT_REASONING = Object.freeze({
    enabled: false,
    schema: 'passthrough',
    bypassNativeReasoning: true,
    effort: 'medium',
    customEffort: '',
    budgetTokens: 8192,
    geminiMode: 'level',
    includeThoughts: true,
    nestedUseMaxTokens: false,
    nestedMaxTokens: 8192,
    nestedExclude: false,
    anthropicDisplay: 'summarized',
    autoBumpMaxTokens: true,
    autoStripSampling: true,
    toggleState: 'enabled',
    toggleClearThinking: null,
    toggleAlsoSendEffort: false,
    customBodyMergeText: '',
    customBodyExcludeText: '',
    responsesSummary: 'auto',
    interactionsSummaries: 'auto',
});

/** @type {Readonly<Record<string, any>>} */
export const DEFAULT_ENDPOINT = Object.freeze({
    enabled: false,
    baseUrl: '',
    pathMode: 'append',
    authMode: 'vault',
    customKey: '',
    authPlacement: 'auto',
    customHeaderName: '',
    customHeadersText: '',
    selectedPresetId: '',
    presets: Object.freeze([]),
});

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
export function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {string} prefix
 * @returns {string}
 */
export function generateId(prefix = 'id') {
    const random = Math.random().toString(36).slice(2, 8);
    return `${prefix}-${Date.now().toString(36)}-${random}`;
}

/**
 * @param {string} id
 * @returns {SupportedSource | undefined}
 */
export function getSupportedSource(id) {
    return SUPPORTED_SOURCES.find(source => source.id === id);
}

/**
 * @param {unknown} id
 * @returns {boolean}
 */
export function isSupportedSource(id) {
    return typeof id === 'string' && SUPPORTED_SOURCE_IDS.includes(id);
}

function asBool(value, fallback) {
    return typeof value === 'boolean' ? value : fallback;
}

function asInt(value, fallback, min, max) {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, Math.floor(num)));
}

/**
 * Normalize a (possibly partial) reasoning config into the full shared shape.
 * @param {unknown} raw
 * @param {string} [sourceId]
 * @returns {Record<string, any>}
 */
export function normalizeReasoningConfig(raw, sourceId = '') {
    const input = isPlainObject(raw) ? raw : {};
    const meta = getSupportedSource(sourceId);
    const fallbackSchema = meta?.defaultSchema ?? DEFAULT_REASONING.schema;
    const rawEffort = EFFORT_VALUES.includes(input.effort) ? input.effort : DEFAULT_REASONING.effort;
    const customEffort = typeof input.customEffort === 'string' ? input.customEffort : DEFAULT_REASONING.customEffort;

    return {
        enabled: asBool(input.enabled, DEFAULT_REASONING.enabled),
        schema: REASONING_SCHEMA_IDS.includes(input.schema) ? input.schema : fallbackSchema,
        bypassNativeReasoning: asBool(input.bypassNativeReasoning, DEFAULT_REASONING.bypassNativeReasoning),
        // Preserve `custom` even when customEffort is empty so the UI can reveal the
        // custom effort text box without a catch-22; runtime resolveEffort warns and falls back.
        effort: rawEffort,
        customEffort,
        budgetTokens: asInt(input.budgetTokens, DEFAULT_REASONING.budgetTokens, -1, 1_000_000),
        geminiMode: GEMINI_MODES.includes(input.geminiMode) ? input.geminiMode : DEFAULT_REASONING.geminiMode,
        includeThoughts: asBool(input.includeThoughts, DEFAULT_REASONING.includeThoughts),
        nestedUseMaxTokens: asBool(input.nestedUseMaxTokens, DEFAULT_REASONING.nestedUseMaxTokens),
        nestedMaxTokens: asInt(input.nestedMaxTokens, DEFAULT_REASONING.nestedMaxTokens, 1, 1_000_000),
        nestedExclude: asBool(input.nestedExclude, DEFAULT_REASONING.nestedExclude),
        anthropicDisplay: ANTHROPIC_DISPLAY_VALUES.includes(input.anthropicDisplay) ? input.anthropicDisplay : DEFAULT_REASONING.anthropicDisplay,
        autoBumpMaxTokens: asBool(input.autoBumpMaxTokens, DEFAULT_REASONING.autoBumpMaxTokens),
        autoStripSampling: asBool(input.autoStripSampling, DEFAULT_REASONING.autoStripSampling),
        toggleState: TOGGLE_STATES.includes(input.toggleState) ? input.toggleState : DEFAULT_REASONING.toggleState,
        toggleClearThinking: input.toggleClearThinking === true || input.toggleClearThinking === false ? input.toggleClearThinking : null,
        toggleAlsoSendEffort: asBool(input.toggleAlsoSendEffort, DEFAULT_REASONING.toggleAlsoSendEffort),
        customBodyMergeText: typeof input.customBodyMergeText === 'string' ? input.customBodyMergeText : DEFAULT_REASONING.customBodyMergeText,
        customBodyExcludeText: typeof input.customBodyExcludeText === 'string' ? input.customBodyExcludeText : DEFAULT_REASONING.customBodyExcludeText,
        responsesSummary: RESPONSES_SUMMARY_VALUES.includes(input.responsesSummary) ? input.responsesSummary : DEFAULT_REASONING.responsesSummary,
        interactionsSummaries: INTERACTIONS_SUMMARIES_VALUES.includes(input.interactionsSummaries) ? input.interactionsSummaries : DEFAULT_REASONING.interactionsSummaries,
    };
}

/**
 * Normalize a (possibly partial) protocol config into the full shared shape.
 * @param {unknown} raw
 * @returns {Record<string, any>}
 */
export function normalizeProtocolConfig(raw) {
    const input = isPlainObject(raw) ? raw : {};
    /** @param {string} key */
    const pick = (key) => (Object.hasOwn(input, key) ? input[key] : DEFAULT_PROTOCOL[key]);
    /** @param {string} key @param {string} fallback @param {number} [maxLen] */
    const headerString = (key, fallback, maxLen = 512) => {
        const value = pick(key);
        if (typeof value !== 'string') return fallback;
        const trimmed = value.trim();
        if (!trimmed) return fallback;
        if (/[^\t\x20-\x7e]/.test(trimmed) || trimmed.length > maxLen) return fallback;
        return trimmed;
    };
    const rawRegion = headerString('vertexRegion', '', 64);
    const rawProject = headerString('vertexProjectId', '', 256);
    const rawGeminiVersion = headerString('geminiApiVersion', DEFAULT_PROTOCOL.geminiApiVersion, 64);
    return {
        mode: WIRE_PROTOCOL_IDS.includes(pick('mode')) ? pick('mode') : DEFAULT_PROTOCOL.mode,
        reasoningDelivery: REASONING_DELIVERY_VALUES.includes(pick('reasoningDelivery')) ? pick('reasoningDelivery') : DEFAULT_PROTOCOL.reasoningDelivery,
        responsesSummary: RESPONSES_SUMMARY_VALUES.includes(pick('responsesSummary')) ? pick('responsesSummary') : DEFAULT_PROTOCOL.responsesSummary,
        responsesVerbosity: RESPONSES_VERBOSITY_VALUES.includes(pick('responsesVerbosity')) ? pick('responsesVerbosity') : DEFAULT_PROTOCOL.responsesVerbosity,
        responsesStore: asBool(pick('responsesStore'), DEFAULT_PROTOCOL.responsesStore),
        responsesWebSearch: asBool(pick('responsesWebSearch'), DEFAULT_PROTOCOL.responsesWebSearch),
        interactionsTarget: INTERACTIONS_TARGETS.includes(pick('interactionsTarget')) ? pick('interactionsTarget') : DEFAULT_PROTOCOL.interactionsTarget,
        interactionsApiVersion: INTERACTIONS_API_VERSIONS.includes(pick('interactionsApiVersion')) ? pick('interactionsApiVersion') : DEFAULT_PROTOCOL.interactionsApiVersion,
        interactionsApiRevision: headerString('interactionsApiRevision', '', 256),
        interactionsStore: asBool(pick('interactionsStore'), DEFAULT_PROTOCOL.interactionsStore),
        interactionsThinkingSummaries: INTERACTIONS_SUMMARIES_VALUES.includes(pick('interactionsThinkingSummaries')) ? pick('interactionsThinkingSummaries') : DEFAULT_PROTOCOL.interactionsThinkingSummaries,
        interactionsGoogleSearch: asBool(pick('interactionsGoogleSearch'), DEFAULT_PROTOCOL.interactionsGoogleSearch),
        anthropicVersion: headerString('anthropicVersion', DEFAULT_PROTOCOL.anthropicVersion, 128),
        anthropicBeta: headerString('anthropicBeta', DEFAULT_PROTOCOL.anthropicBeta, 1024),
        geminiApiVersion: /^v\d+[a-z0-9]*$/i.test(rawGeminiVersion) ? rawGeminiVersion : '',
        vertexRegion: /^[a-z0-9][a-z0-9._-]*$/i.test(rawRegion) && !rawRegion.includes('..') ? rawRegion : '',
        vertexProjectId: /^[a-z0-9][a-z0-9._-]*$/i.test(rawProject) && !rawProject.includes('..') ? rawProject : '',
        mistralStore: asBool(pick('mistralStore'), DEFAULT_PROTOCOL.mistralStore),
        mistralWebSearch: asBool(pick('mistralWebSearch'), DEFAULT_PROTOCOL.mistralWebSearch),
    };
}

/**
 * @returns {Record<string, any>}
 */
export function createDefaultProtocolConfig() {
    return normalizeProtocolConfig({});
}

/**
 * @param {unknown} raw
 * @returns {Record<string, any>}
 */
export function normalizeEndpointFields(raw) {
    const input = isPlainObject(raw) ? raw : {};
    return {
        enabled: asBool(input.enabled, DEFAULT_ENDPOINT.enabled),
        baseUrl: typeof input.baseUrl === 'string' ? input.baseUrl.trim() : DEFAULT_ENDPOINT.baseUrl,
        pathMode: PATH_MODES.includes(input.pathMode) ? input.pathMode : DEFAULT_ENDPOINT.pathMode,
        authMode: AUTH_MODES.includes(input.authMode) ? input.authMode : DEFAULT_ENDPOINT.authMode,
        customKey: typeof input.customKey === 'string' ? input.customKey : DEFAULT_ENDPOINT.customKey,
        authPlacement: AUTH_PLACEMENTS.includes(input.authPlacement) ? input.authPlacement : DEFAULT_ENDPOINT.authPlacement,
        customHeaderName: typeof input.customHeaderName === 'string' ? input.customHeaderName.trim() : DEFAULT_ENDPOINT.customHeaderName,
        customHeadersText: typeof input.customHeadersText === 'string' ? input.customHeadersText : DEFAULT_ENDPOINT.customHeadersText,
    };
}

/**
 * @param {unknown} raw
 * @returns {Record<string, any>}
 */
export function normalizeEndpointPreset(raw) {
    if (!isPlainObject(raw)) return null;
    // Accept both flat presets { id, name, baseUrl, ... } and nested { id, name, endpoint: {...} }.
    const sources = isPlainObject(raw.endpoint) ? [raw, raw.endpoint] : [raw];
    let fields = null;
    for (const source of sources) {
        const normalized = normalizeEndpointFields(source);
        if (!fields) {
            fields = normalized;
        } else {
            for (const key of ENDPOINT_PRESET_FIELDS) {
                if (Object.hasOwn(source, key)) fields[key] = normalized[key];
            }
        }
    }
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : generateId('preset');
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : 'Preset';
    /** @type {Record<string, any>} */
    const preset = { id, name };
    for (const key of ENDPOINT_PRESET_FIELDS) {
        preset[key] = fields[key];
    }
    return preset;
}

/**
 * @param {unknown} raw
 * @returns {Record<string, any>}
 */
export function normalizeEndpointConfig(raw) {
    const fields = normalizeEndpointFields(raw);
    const input = isPlainObject(raw) ? raw : {};
    /** @type {Record<string, any>[]} */
    const presets = [];
    const seen = new Set();
    if (Array.isArray(input.presets)) {
        for (const item of input.presets) {
            const preset = normalizeEndpointPreset(item);
            if (!preset || seen.has(preset.id)) continue;
            seen.add(preset.id);
            presets.push(preset);
        }
    }
    const selectedPresetId = typeof input.selectedPresetId === 'string' && seen.has(input.selectedPresetId)
        ? input.selectedPresetId
        : '';
    return { ...fields, selectedPresetId, presets };
}

/**
 * @param {Record<string, any>} partial
 * @returns {Record<string, any> | null}
 */
export function sanitizePartialReasoning(partial) {
    if (!isPlainObject(partial)) return null;
    const normalized = normalizeReasoningConfig(partial);
    /** @type {Record<string, any>} */
    const out = {};
    for (const key of Object.keys(DEFAULT_REASONING)) {
        if (Object.hasOwn(partial, key)) {
            out[key] = normalized[key];
        }
    }
    return Object.keys(out).length > 0 ? out : null;
}

/**
 * @param {Record<string, any>} partial
 * @returns {Record<string, any> | null}
 */
export function sanitizePartialEndpoint(partial) {
    if (!isPlainObject(partial)) return null;
    const normalized = normalizeEndpointFields(partial);
    /** @type {Record<string, any>} */
    const out = {};
    for (const key of Object.keys(normalized)) {
        if (Object.hasOwn(partial, key)) {
            out[key] = normalized[key];
        }
    }
    return Object.keys(out).length > 0 ? out : null;
}

/**
 * @param {Record<string, any>} partial
 * @returns {Record<string, any> | null}
 */
export function sanitizePartialProtocol(partial) {
    if (!isPlainObject(partial)) return null;
    const normalized = normalizeProtocolConfig(partial);
    /** @type {Record<string, any>} */
    const out = {};
    for (const key of PROTOCOL_FIELDS) {
        if (Object.hasOwn(partial, key)) {
            out[key] = normalized[key];
        }
    }
    return Object.keys(out).length > 0 ? out : null;
}

/**
 * @param {unknown} raw
 * @returns {Record<string, any> | null}
 */
export function normalizeModelRule(raw) {
    if (!isPlainObject(raw)) return null;
    const pattern = typeof raw.pattern === 'string' ? raw.pattern.trim() : '';
    if (!pattern) return null;
    const reasoning = sanitizePartialReasoning(raw.reasoning);
    const endpoint = sanitizePartialEndpoint(raw.endpoint);
    const protocol = sanitizePartialProtocol(raw.protocol);
    // ui.js calls the match strategy `matchType`; accept both spellings and persist both.
    const rawMode = MODEL_RULE_MODES.includes(raw.mode)
        ? raw.mode
        : (MODEL_RULE_MODES.includes(raw.matchType) ? raw.matchType : 'wildcard');
    /** @type {Record<string, any>} */
    const rule = {
        id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : generateId('rule'),
        name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : pattern,
        pattern,
        mode: rawMode,
        matchType: rawMode,
        enabled: asBool(raw.enabled, true),
        overrideReasoning: asBool(raw.overrideReasoning, Boolean(reasoning)),
        overrideEndpoint: asBool(raw.overrideEndpoint, Boolean(endpoint)),
        overrideProtocol: asBool(raw.overrideProtocol, Boolean(protocol)),
    };
    if (reasoning) rule.reasoning = reasoning;
    if (endpoint) {
        // A disabled endpoint override must never normalize to an enabled endpoint.
        if (rule.overrideEndpoint === false && endpoint.enabled === true) {
            endpoint.enabled = false;
        }
        rule.endpoint = endpoint;
    }
    if (protocol) rule.protocol = protocol;
    return rule;
}

/**
 * @param {string} sourceId
 * @returns {Record<string, any>}
 */
export function createDefaultReasoningConfig(sourceId) {
    const meta = getSupportedSource(sourceId);
    return normalizeReasoningConfig({ schema: meta?.defaultSchema ?? 'passthrough' }, sourceId);
}

/**
 * @returns {Record<string, any>}
 */
export function createDefaultEndpointConfig() {
    return normalizeEndpointConfig({});
}

/**
 * @param {string} sourceId
 * @returns {Record<string, any>}
 */
export function createDefaultSourceConfig(sourceId) {
    return {
        reasoning: createDefaultReasoningConfig(sourceId),
        endpoint: createDefaultEndpointConfig(),
        protocol: createDefaultProtocolConfig(),
        modelRules: [],
    };
}

/**
 * @returns {Record<string, any>}
 */
export function createDefaultSettings() {
    /** @type {Record<string, any>} */
    const sources = {};
    for (const id of SUPPORTED_SOURCE_IDS) {
        sources[id] = createDefaultSourceConfig(id);
    }
    return {
        version: SETTINGS_VERSION,
        followActiveSource: true,
        showInlineStrip: true,
        debugLog: false,
        sources,
    };
}

/**
 * @param {unknown} raw
 * @param {string} sourceId
 * @returns {Record<string, any>}
 */
export function normalizeSourceConfig(raw, sourceId) {
    const input = isPlainObject(raw) ? raw : {};
    /** @type {Record<string, any>[]} */
    const modelRules = [];
    const seenRuleIds = new Set();
    if (Array.isArray(input.modelRules)) {
        for (const item of input.modelRules) {
            const rule = normalizeModelRule(item);
            if (!rule) continue;
            if (seenRuleIds.has(rule.id)) {
                rule.id = generateId('rule');
            }
            seenRuleIds.add(rule.id);
            modelRules.push(rule);
        }
    }
    return {
        reasoning: normalizeReasoningConfig(input.reasoning, sourceId),
        endpoint: normalizeEndpointConfig(input.endpoint),
        protocol: normalizeProtocolConfig(input.protocol),
        modelRules,
    };
}

/**
 * Migrate/normalize any stored settings blob (including older versions and
 * arbitrary JSON imports) into the canonical v1 shape.
 * @param {unknown} raw
 * @returns {Record<string, any>}
 */
export function normalizeSettings(raw) {
    const defaults = createDefaultSettings();
    if (!isPlainObject(raw)) return defaults;
    const inputSources = isPlainObject(raw.sources) ? raw.sources : {};
    /** @type {Record<string, any>} */
    const sources = {};
    for (const id of SUPPORTED_SOURCE_IDS) {
        sources[id] = normalizeSourceConfig(inputSources[id], id);
    }
    return {
        version: SETTINGS_VERSION,
        followActiveSource: asBool(raw.followActiveSource, defaults.followActiveSource),
        showInlineStrip: asBool(raw.showInlineStrip, defaults.showInlineStrip),
        debugLog: asBool(raw.debugLog, defaults.debugLog),
        sources,
    };
}

export const MAX_MODEL_RULE_PATTERN_LENGTH = 256;
export const NESTED_QUANTIFIER_RE = /(\([^)]*[+*][^)]*\))[+*{]/;

/**
 * Match a model name against a model rule.
 * @param {Record<string, any>} rule
 * @param {string} model
 * @returns {boolean}
 */
export function matchesModelRule(rule, model) {
    if (!isPlainObject(rule) || !rule.enabled || typeof rule.pattern !== 'string' || !rule.pattern.trim()) {
        return false;
    }
    const pattern = rule.pattern.trim();
    if (pattern.length > MAX_MODEL_RULE_PATTERN_LENGTH) return false;
    const name = String(model ?? '');
    if (!name) return false;
    switch (rule.mode ?? rule.matchType) {
        case 'exact':
            return name.toLowerCase() === pattern.toLowerCase();
        case 'prefix':
            return name.toLowerCase().startsWith(pattern.toLowerCase());
        case 'regex': {
            if (NESTED_QUANTIFIER_RE.test(pattern)) return false;
            try {
                return new RegExp(pattern, 'i').test(name);
            } catch {
                return false;
            }
        }
        case 'wildcard':
        default: {
            const collapsed = pattern.replace(/\*+/g, '*');
            const escaped = collapsed
                .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
                .replace(/\\\?/g, '.')
                .replace(/\*/g, '.*');
            try {
                return new RegExp(`^${escaped}$`, 'i').test(name);
            } catch {
                return false;
            }
        }
    }
}

/**
 * Resolve the effective per-request reasoning/endpoint config: source defaults
 * merged with every enabled matching model rule, in declaration order.
 * @param {Record<string, any>} settings
 * @param {string} sourceId
 * @param {string} [model]
 * @returns {{ reasoning: Record<string, any>, endpoint: Record<string, any>, protocol: Record<string, any>, matchedRuleIds: string[] } | null}
 */
export function resolveEffectiveConfig(settings, sourceId, model = '') {
    if (!isSupportedSource(sourceId)) return null;
    const normalized = normalizeSettings(settings);
    const source = normalized.sources[sourceId];
    const reasoning = { ...source.reasoning };
    const endpoint = { ...source.endpoint, presets: [...source.endpoint.presets] };
    const protocol = { ...source.protocol };
    /** @type {string[]} */
    const matchedRuleIds = [];

    for (const rule of source.modelRules) {
        if (!matchesModelRule(rule, model)) continue;
        matchedRuleIds.push(rule.id);
        if (rule.overrideReasoning !== false && isPlainObject(rule.reasoning)) {
            Object.assign(reasoning, rule.reasoning);
        }
        if (rule.overrideEndpoint !== false && isPlainObject(rule.endpoint)) {
            const { presets, selectedPresetId, ...fields } = rule.endpoint;
            Object.assign(endpoint, fields);
        }
        if (rule.overrideProtocol !== false && isPlainObject(rule.protocol)) {
            Object.assign(protocol, rule.protocol);
        }
    }

    return { reasoning, endpoint, protocol, matchedRuleIds };
}

export const SENSITIVE_HEADER_NAMES = Object.freeze([
    'authorization',
    'x-api-key',
    'api-key',
    'x-goog-api-key',
    'proxy-authorization',
    'cookie',
    'set-cookie',
    'token',
    'secret',
]);

export const SENSITIVE_QUERY_PARAM_NAMES = Object.freeze([
    'key',
    'api_key',
    'apikey',
    'token',
    'access_token',
]);

/**
 * @param {unknown} name
 * @param {string} [customHeaderName]
 * @returns {boolean}
 */
export function isSensitiveHeaderName(name, customHeaderName = '') {
    const lower = String(name ?? '').trim().toLowerCase();
    if (!lower) return false;
    if (customHeaderName && lower === String(customHeaderName).trim().toLowerCase()) return true;
    if (SENSITIVE_HEADER_NAMES.includes(lower)) return true;
    return /(authorization|api[-_]?key|cookie|token|secret)/i.test(lower);
}

/**
 * Scrub sensitive query parameter values from a URL while leaving the rest intact.
 * @param {string} value
 * @returns {string}
 */
export function scrubUrlSecrets(value) {
    if (typeof value !== 'string' || !value.trim()) return value;
    try {
        const url = new URL(value);
        let changed = false;
        for (const key of [...url.searchParams.keys()]) {
            if (SENSITIVE_QUERY_PARAM_NAMES.includes(key.toLowerCase())) {
                url.searchParams.set(key, '***');
                changed = true;
            }
        }
        return changed ? url.toString() : value;
    } catch {
        return value.replace(/([?&](?:key|api_key|apikey|token|access_token)=)([^&#]*)/gi, '$1***');
    }
}

/**
 * Scrub sensitive header values from customHeadersText (JSON object or Name: Value lines).
 * @param {string} text
 * @param {string} [customHeaderName]
 * @returns {string}
 */
export function scrubCustomHeadersText(text, customHeaderName = '') {
    if (typeof text !== 'string' || !text.trim()) return text;
    const trimmed = text.trim();
    if (trimmed.startsWith('{')) {
        try {
            const parsed = JSON.parse(trimmed);
            if (isPlainObject(parsed)) {
                /** @type {Record<string, any>} */
                const out = {};
                for (const [name, value] of Object.entries(parsed)) {
                    out[name] = isSensitiveHeaderName(name, customHeaderName) ? '***' : value;
                }
                return JSON.stringify(out);
            }
        } catch {
            // fall through to line scrubbing
        }
    }
    return text
        .split(/\r?\n/)
        .map(line => {
            const entry = line.trim();
            if (!entry || entry.startsWith('#')) return line;
            const index = line.indexOf(':');
            if (index <= 0) return line;
            const name = line.slice(0, index).trim();
            if (!isSensitiveHeaderName(name, customHeaderName)) return line;
            return `${line.slice(0, index)}: ***`;
        })
        .join('\n');
}

/**
 * Return a copy of an endpoint config safe for redacted export.
 * @param {Record<string, any>} endpoint
 * @returns {Record<string, any>}
 */
export function scrubEndpointSecrets(endpoint) {
    if (!isPlainObject(endpoint)) return endpoint;
    const out = { ...endpoint };
    if (typeof out.customKey === 'string') out.customKey = '';
    if (typeof out.baseUrl === 'string') out.baseUrl = scrubUrlSecrets(out.baseUrl);
    if (typeof out.customHeadersText === 'string') {
        out.customHeadersText = scrubCustomHeadersText(out.customHeadersText, out.customHeaderName);
    }
    if (isPlainObject(out.endpoint)) {
        out.endpoint = scrubEndpointSecrets(out.endpoint);
    }
    return out;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidHttpUrl(value) {
    if (typeof value !== 'string' || !value.trim()) return false;
    try {
        const url = new URL(value.trim());
        return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
        return false;
    }
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function containsHeaderInjection(value) {
    return /[\r\n\0]/.test(String(value ?? ''));
}

/**
 * Header values must be printable ASCII (HTAB allowed) — reject control and
 * non-ASCII characters as well as CR/LF/NUL.
 * @param {unknown} value
 * @returns {boolean}
 */
export function containsInvalidHeaderChars(value) {
    return /[^\t\x20-\x7e]/.test(String(value ?? ''));
}

/**
 * @param {unknown} name
 * @returns {boolean}
 */
export function isValidHeaderName(name) {
    return /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(String(name ?? ''));
}

/**
 * @param {unknown} reasoning
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateReasoningConfig(reasoning) {
    /** @type {string[]} */
    const errors = [];
    if (!isPlainObject(reasoning)) {
        return { ok: false, errors: ['Reasoning config must be an object.'] };
    }
    if (reasoning.schema !== undefined && !REASONING_SCHEMA_IDS.includes(reasoning.schema)) {
        errors.push(`Unknown reasoning schema: ${String(reasoning.schema)}.`);
    }
    if (reasoning.effort !== undefined && !EFFORT_VALUES.includes(reasoning.effort)) {
        errors.push(`Unknown effort value: ${String(reasoning.effort)}.`);
    }
    if (reasoning.effort === 'custom' && !(typeof reasoning.customEffort === 'string' && reasoning.customEffort.trim())) {
        if (reasoning.enabled === true && reasoning.schema !== 'passthrough') {
            errors.push('Custom effort requires a non-empty customEffort value.');
        }
    }
    if (reasoning.budgetTokens !== undefined && (
        !Number.isFinite(Number(reasoning.budgetTokens))
        || Number(reasoning.budgetTokens) < -1
        || Number(reasoning.budgetTokens) > 1_000_000
    )) {
        errors.push('budgetTokens must be between -1 (dynamic) and 1000000.');
    }
    if (reasoning.nestedMaxTokens !== undefined && (!Number.isFinite(Number(reasoning.nestedMaxTokens)) || Number(reasoning.nestedMaxTokens) < 1)) {
        errors.push('nestedMaxTokens must be a positive number.');
    }
    if (reasoning.geminiMode !== undefined && !GEMINI_MODES.includes(reasoning.geminiMode)) {
        errors.push(`Unknown Gemini mode: ${String(reasoning.geminiMode)}.`);
    }
    if (reasoning.anthropicDisplay !== undefined && !ANTHROPIC_DISPLAY_VALUES.includes(reasoning.anthropicDisplay)) {
        errors.push(`Unknown Claude thinking display: ${String(reasoning.anthropicDisplay)}.`);
    }
    if (reasoning.toggleState !== undefined && !TOGGLE_STATES.includes(reasoning.toggleState)) {
        errors.push(`Unknown toggle state: ${String(reasoning.toggleState)}.`);
    }
    if (typeof reasoning.customBodyMergeText === 'string' && reasoning.customBodyMergeText.trim()) {
        try {
            const parsed = JSON.parse(reasoning.customBodyMergeText);
            if (!isPlainObject(parsed)) {
                errors.push('Custom body merge must be a JSON object.');
            }
        } catch (error) {
            errors.push(`Custom body merge is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    if (typeof reasoning.customBodyExcludeText === 'string' && reasoning.customBodyExcludeText.includes('\0')) {
        errors.push('Custom body exclude text contains a NUL character.');
    }
    return { ok: errors.length === 0, errors };
}

/**
 * @param {unknown} protocol
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateProtocolConfig(protocol) {
    /** @type {string[]} */
    const errors = [];
    if (!isPlainObject(protocol)) {
        return { ok: false, errors: ['Protocol config must be an object.'] };
    }
    if (protocol.mode !== undefined && !WIRE_PROTOCOL_IDS.includes(protocol.mode)) {
        errors.push(`Unknown wire protocol: ${String(protocol.mode)}.`);
    }
    if (protocol.reasoningDelivery !== undefined && !REASONING_DELIVERY_VALUES.includes(protocol.reasoningDelivery)) {
        errors.push(`Unknown reasoning delivery: ${String(protocol.reasoningDelivery)}.`);
    }
    if (protocol.responsesSummary !== undefined && !RESPONSES_SUMMARY_VALUES.includes(protocol.responsesSummary)) {
        errors.push(`Unknown Responses reasoning summary: ${String(protocol.responsesSummary)}.`);
    }
    if (protocol.responsesVerbosity !== undefined && !RESPONSES_VERBOSITY_VALUES.includes(protocol.responsesVerbosity)) {
        errors.push(`Unknown Responses verbosity: ${String(protocol.responsesVerbosity)}.`);
    }
    if (protocol.interactionsTarget !== undefined && !INTERACTIONS_TARGETS.includes(protocol.interactionsTarget)) {
        errors.push(`Unknown Interactions target: ${String(protocol.interactionsTarget)}.`);
    }
    if (protocol.interactionsApiVersion !== undefined && !INTERACTIONS_API_VERSIONS.includes(protocol.interactionsApiVersion)) {
        errors.push(`Unknown Interactions API version: ${String(protocol.interactionsApiVersion)}.`);
    }
    if (protocol.interactionsThinkingSummaries !== undefined && !INTERACTIONS_SUMMARIES_VALUES.includes(protocol.interactionsThinkingSummaries)) {
        errors.push(`Unknown Interactions thinking summaries: ${String(protocol.interactionsThinkingSummaries)}.`);
    }
    for (const key of ['anthropicVersion', 'anthropicBeta', 'interactionsApiRevision', 'geminiApiVersion', 'vertexRegion', 'vertexProjectId']) {
        if (protocol[key] !== undefined) {
            if (typeof protocol[key] !== 'string') {
                errors.push(`${key} must be a string.`);
            } else if (containsHeaderInjection(protocol[key]) || containsInvalidHeaderChars(protocol[key])) {
                errors.push(`${key} must only contain printable ASCII characters (no CR, LF, NUL, control or non-ASCII).`);
            }
        }
    }
    if (typeof protocol.geminiApiVersion === 'string' && protocol.geminiApiVersion !== '' && !/^v\d+[a-z0-9]*$/i.test(protocol.geminiApiVersion)) {
        errors.push(`geminiApiVersion must be a valid API version segment (e.g. v1beta): ${protocol.geminiApiVersion}.`);
    }
    for (const key of ['vertexRegion', 'vertexProjectId']) {
        const value = protocol[key];
        if (typeof value === 'string' && value !== '') {
            if (!/^[a-z0-9][a-z0-9._-]*$/i.test(value) || value.includes('..')) {
                errors.push(`${key} must be a valid Vertex segment (letters, digits, dot, underscore, hyphen; no '..').`);
            }
        }
    }
    return { ok: errors.length === 0, errors };
}

/**
 * @param {unknown} endpoint
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateEndpointConfig(endpoint) {
    /** @type {string[]} */
    const errors = [];
    if (!isPlainObject(endpoint)) {
        return { ok: false, errors: ['Endpoint config must be an object.'] };
    }
    const baseUrl = typeof endpoint.baseUrl === 'string' ? endpoint.baseUrl.trim() : '';
    if (endpoint.enabled && !baseUrl) {
        errors.push('Endpoint override is enabled but baseUrl is empty.');
    }
    if (baseUrl) {
        if (containsHeaderInjection(baseUrl)) {
            errors.push('Base URL must not contain CR, LF or NUL characters.');
        } else if (!isValidHttpUrl(baseUrl)) {
            errors.push('Base URL must be a valid http:// or https:// URL.');
        }
    }
    if (endpoint.authMode !== undefined && !AUTH_MODES.includes(endpoint.authMode)) {
        errors.push(`Unknown auth mode: ${String(endpoint.authMode)}.`);
    }
    if (endpoint.authPlacement !== undefined && !AUTH_PLACEMENTS.includes(endpoint.authPlacement)) {
        errors.push(`Unknown auth placement: ${String(endpoint.authPlacement)}.`);
    }
    if (endpoint.authMode === 'custom' && endpoint.enabled === true && !(typeof endpoint.customKey === 'string' && endpoint.customKey.trim())) {
        errors.push('Custom auth mode requires a custom key.');
    }
    if (typeof endpoint.customKey === 'string' && (containsHeaderInjection(endpoint.customKey) || containsInvalidHeaderChars(endpoint.customKey))) {
        errors.push('Custom key must not contain CR, LF, NUL, control or non-ASCII characters.');
    }
    if (endpoint.authMode === 'custom' && endpoint.authPlacement === 'custom-header' && !isValidHeaderName(endpoint.customHeaderName)) {
        errors.push('Custom header name is missing or invalid.');
    }
    if (typeof endpoint.customHeadersText === 'string' && endpoint.customHeadersText.trim()) {
        const text = endpoint.customHeadersText.trim();
        if (text.includes('\0')) {
            errors.push('Custom headers contain a NUL character.');
        } else if (text.startsWith('{')) {
            try {
                const parsed = JSON.parse(text);
                if (!isPlainObject(parsed)) {
                    errors.push('Custom headers JSON must be an object.');
                } else {
                    for (const [name, value] of Object.entries(parsed)) {
                        if (!isValidHeaderName(name)) errors.push(`Invalid custom header name: ${name}.`);
                        if (containsHeaderInjection(value) || containsInvalidHeaderChars(value)) {
                            errors.push(`Custom header "${name}" must only contain printable ASCII characters.`);
                        }
                    }
                }
            } catch (error) {
                errors.push(`Custom headers JSON is invalid: ${error instanceof Error ? error.message : String(error)}`);
            }
        } else {
            for (const line of text.split(/\r?\n/)) {
                const entry = line.trim();
                if (!entry || entry.startsWith('#')) continue;
                const index = entry.indexOf(':');
                if (index <= 0) {
                    errors.push(`Invalid custom header line: ${entry}.`);
                    continue;
                }
                const name = entry.slice(0, index).trim();
                const value = entry.slice(index + 1).trim();
                if (!isValidHeaderName(name)) errors.push(`Invalid custom header name: ${name}.`);
                if (containsHeaderInjection(value) || containsInvalidHeaderChars(value)) {
                    errors.push(`Custom header "${name}" must only contain printable ASCII characters.`);
                }
            }
        }
    }
    if (endpoint.pathMode !== undefined && !PATH_MODES.includes(endpoint.pathMode)) {
        errors.push(`Unknown path mode: ${String(endpoint.pathMode)}.`);
    }
    return { ok: errors.length === 0, errors };
}

/**
 * @param {unknown} rule
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateModelRule(rule) {
    /** @type {string[]} */
    const errors = [];
    if (!isPlainObject(rule)) return { ok: false, errors: ['Model rule must be an object.'] };
    if (!(typeof rule.pattern === 'string' && rule.pattern.trim())) {
        errors.push('Model rule pattern is required.');
    }
    if (typeof rule.pattern === 'string' && rule.pattern.trim().length > MAX_MODEL_RULE_PATTERN_LENGTH) {
        errors.push(`Model rule pattern must be at most ${MAX_MODEL_RULE_PATTERN_LENGTH} characters.`);
    }
    const matchType = rule.mode ?? rule.matchType;
    if (matchType !== undefined && !MODEL_RULE_MODES.includes(matchType)) {
        errors.push(`Unknown model rule mode: ${String(matchType)}.`);
    }
    if (rule.mode !== undefined && rule.matchType !== undefined && rule.mode !== rule.matchType) {
        errors.push(`Conflicting model rule mode (${String(rule.mode)}) and matchType (${String(rule.matchType)}).`);
    }
    if (matchType === 'regex' && typeof rule.pattern === 'string' && rule.pattern) {
        if (NESTED_QUANTIFIER_RE.test(rule.pattern)) {
            errors.push('Model rule regex contains nested quantifiers (potential ReDoS).');
        } else {
            try {
                new RegExp(rule.pattern, 'i');
            } catch (error) {
                errors.push(`Invalid regex pattern: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
    }
    if (rule.overrideReasoning !== false && rule.reasoning !== undefined && rule.reasoning !== null) {
        const result = validateReasoningConfig(rule.reasoning);
        errors.push(...result.errors.map(message => `reasoning: ${message}`));
    }
    if (rule.overrideEndpoint !== false && rule.endpoint !== undefined && rule.endpoint !== null) {
        const result = validateEndpointConfig(rule.endpoint);
        errors.push(...result.errors.map(message => `endpoint: ${message}`));
    }
    if (rule.overrideProtocol !== false && rule.protocol !== undefined && rule.protocol !== null) {
        const result = validateProtocolConfig(rule.protocol);
        errors.push(...result.errors.map(message => `protocol: ${message}`));
    }
    return { ok: errors.length === 0, errors };
}

/**
 * @param {unknown} settings
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateSettings(settings) {
    /** @type {string[]} */
    const errors = [];
    if (!isPlainObject(settings)) {
        return { ok: false, errors: ['Settings must be an object.'] };
    }
    if (settings.version !== SETTINGS_VERSION) {
        errors.push(`Unsupported settings version: ${String(settings.version)}.`);
    }
    const sources = isPlainObject(settings.sources) ? settings.sources : null;
    if (!sources) {
        errors.push('Settings are missing a sources object.');
    } else {
        for (const id of SUPPORTED_SOURCE_IDS) {
            if (!isPlainObject(sources[id])) {
                errors.push(`Missing source config: ${id}.`);
                continue;
            }
            const src = sources[id];
            const reasoning = validateReasoningConfig(src.reasoning);
            for (const message of reasoning.errors) errors.push(`${id}.reasoning: ${message}`);
            const endpoint = validateEndpointConfig(src.endpoint);
            for (const message of endpoint.errors) errors.push(`${id}.endpoint: ${message}`);
            const protocol = validateProtocolConfig(src.protocol);
            for (const message of protocol.errors) errors.push(`${id}.protocol: ${message}`);
            if (src.modelRules !== undefined && !Array.isArray(src.modelRules)) {
                errors.push(`${id}.modelRules must be an array.`);
            } else if (Array.isArray(src.modelRules)) {
                src.modelRules.forEach((rule, index) => {
                    const result = validateModelRule(rule);
                    for (const message of result.errors) errors.push(`${id}.modelRules[${index}]: ${message}`);
                });
            }
        }
    }
    return { ok: errors.length === 0, errors };
}

/**
 * Find a quick preset applicable to a source.
 * @param {string} presetId
 * @param {string} sourceId
 * @returns {Record<string, any> | null}
 */
export function getQuickPreset(presetId, sourceId) {
    const preset = QUICK_PRESETS.find(item => item.id === presetId);
    if (!preset) return null;
    if (!preset.sources.includes(sourceId)) return null;
    return preset;
}
