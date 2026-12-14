/**
 * Hub-and-Spoke protocol registry for the CC Reasoning Endpoints plugin.
 *
 * Backend-side metadata + normalization mirroring the shared frontend contract
 * in `public/scripts/extensions/third-party/cc-reasoning-endpoints/presets.js`.
 * The two lists are intentionally duplicated (the browser extension cannot
 * import server-side modules) and are kept in lockstep by tests.
 */

import { isPlainObject } from './canonical-ir.js';

/**
 * @typedef {object} WireProtocolEntry
 * @property {string} id
 * @property {string} label
 * @property {string} pathHint
 * @property {string} description
 */

/** @type {ReadonlyArray<WireProtocolEntry>} */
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

/**
 * SillyTavern return dialects: how the relay must shape tokens back to the
 * frontend for the active source.
 */
export const ST_DIALECTS = Object.freeze({
    st_openai: Object.freeze({
        id: 'st_openai',
        label: 'OpenAI chat.completion(.chunk)',
        sources: Object.freeze(['openai', 'mistralai', 'deepseek', 'xai', 'zai', 'moonshot']),
        description: 'Streaming SSE data chunks (`choices[0].delta`) terminated by `[DONE]`; non-streaming chat.completion JSON.',
    }),
    st_anthropic: Object.freeze({
        id: 'st_anthropic',
        label: 'Anthropic Messages',
        sources: Object.freeze(['claude']),
        description: 'Anthropic SSE events (`content_block_delta` delta.thinking / delta.text) and Anthropic message JSON.',
    }),
    st_gemini: Object.freeze({
        id: 'st_gemini',
        label: 'Google Gemini generateContent',
        sources: Object.freeze(['makersuite', 'vertexai']),
        description: 'Gemini SSE candidate chunks with `content.parts` (thought/text/functionCall) and ST responseContent JSON.',
    }),
});

export const ST_DIALECT_IDS = Object.freeze(Object.keys(ST_DIALECTS));

export const SOURCE_TO_ST_DIALECT = Object.freeze({
    openai: 'st_openai',
    claude: 'st_anthropic',
    makersuite: 'st_gemini',
    vertexai: 'st_gemini',
    mistralai: 'st_openai',
    deepseek: 'st_openai',
    xai: 'st_openai',
    zai: 'st_openai',
    moonshot: 'st_openai',
});

/**
 * The provider-native wire protocol each ST source uses when `protocol.mode`
 * is `native` (i.e. when the relay does no protocol re-encoding).
 */
export const NATIVE_WIRE_BY_SOURCE = Object.freeze({
    openai: 'openai_chat',
    claude: 'anthropic_messages',
    makersuite: 'gemini_generate',
    vertexai: 'vertex_generate',
    mistralai: 'openai_chat',
    deepseek: 'openai_chat',
    xai: 'openai_chat',
    zai: 'openai_chat',
    moonshot: 'openai_chat',
});

export const REASONING_DELIVERY_VALUES = Object.freeze(['auto', 'think_tags', 'native_field', 'drop']);
export const RESPONSES_SUMMARY_VALUES = Object.freeze(['', 'auto', 'concise', 'detailed']);
export const RESPONSES_VERBOSITY_VALUES = Object.freeze(['', 'low', 'medium', 'high']);
export const INTERACTIONS_TARGETS = Object.freeze(['auto', 'aistudio', 'vertex']);
export const INTERACTIONS_API_VERSIONS = Object.freeze(['v1beta', 'v1', 'v1beta1']);
export const INTERACTIONS_SUMMARY_VALUES = Object.freeze(['', 'auto', 'none']);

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

/** Strict API version path segment (`v1`, `v1beta`, `v1beta1`, ...). */
export const API_VERSION_SEGMENT_RE = /^v\d+[a-z0-9]*$/i;
/** Strict Vertex region/project segment (letters, digits, `.`, `_`, `-`; never `..`). */
export const VERTEX_SEGMENT_RE = /^[a-z0-9][a-z0-9._-]*$/i;

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidApiVersionSegment(value) {
    return typeof value === 'string' && API_VERSION_SEGMENT_RE.test(value);
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidVertexSegment(value) {
    return typeof value === 'string'
        && VERTEX_SEGMENT_RE.test(value)
        && !value.includes('..');
}

/**
 * @param {unknown} id
 * @returns {boolean}
 */
export function isWireProtocolId(id) {
    return typeof id === 'string' && WIRE_PROTOCOL_IDS.includes(id);
}

/**
 * @param {unknown} id
 * @returns {WireProtocolEntry | undefined}
 */
export function getWireProtocol(id) {
    return WIRE_PROTOCOLS.find(protocol => protocol.id === id);
}

/**
 * @param {unknown} sourceId
 * @returns {string}
 */
export function stDialectForSource(sourceId) {
    /** @type {Record<string, string>} */
    const map = SOURCE_TO_ST_DIALECT;
    return map[String(sourceId || '')] || 'st_openai';
}

/**
 * @param {unknown} sourceId
 * @returns {string}
 */
export function nativeWireForSource(sourceId) {
    /** @type {Record<string, string>} */
    const map = NATIVE_WIRE_BY_SOURCE;
    return map[String(sourceId || '')] || 'openai_chat';
}

/**
 * Normalize a protocol config blob (partial/imported JSON) into the shared
 * shape. Header-bound strings are trimmed and rejected if they contain CR, LF
 * or NUL; vertex region/project ids are restricted to URL-path-safe chars.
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
        if (!trimmed) return fallback === undefined ? '' : fallback;
        // Header values must be printable ASCII (HTAB allowed); reject control,
        // CR/LF/NUL and non-ASCII characters.
        if (/[^\t\x20-\x7e]/.test(trimmed) || trimmed.length > maxLen) return fallback;
        return trimmed;
    };

    const mode = isWireProtocolId(pick('mode')) ? pick('mode') : DEFAULT_PROTOCOL.mode;
    const reasoningDelivery = REASONING_DELIVERY_VALUES.includes(pick('reasoningDelivery'))
        ? pick('reasoningDelivery')
        : DEFAULT_PROTOCOL.reasoningDelivery;
    const responsesSummary = RESPONSES_SUMMARY_VALUES.includes(pick('responsesSummary'))
        ? pick('responsesSummary')
        : DEFAULT_PROTOCOL.responsesSummary;
    const responsesVerbosity = RESPONSES_VERBOSITY_VALUES.includes(pick('responsesVerbosity'))
        ? pick('responsesVerbosity')
        : DEFAULT_PROTOCOL.responsesVerbosity;
    const interactionsTarget = INTERACTIONS_TARGETS.includes(pick('interactionsTarget'))
        ? pick('interactionsTarget')
        : DEFAULT_PROTOCOL.interactionsTarget;
    const interactionsApiVersion = INTERACTIONS_API_VERSIONS.includes(pick('interactionsApiVersion'))
        ? pick('interactionsApiVersion')
        : DEFAULT_PROTOCOL.interactionsApiVersion;
    const interactionsThinkingSummaries = INTERACTIONS_SUMMARY_VALUES.includes(pick('interactionsThinkingSummaries'))
        ? pick('interactionsThinkingSummaries')
        : DEFAULT_PROTOCOL.interactionsThinkingSummaries;

    const anthropicVersion = headerString('anthropicVersion', '2023-06-01', 128) || '2023-06-01';
    const anthropicBeta = headerString('anthropicBeta', '', 1024);
    const interactionsApiRevision = headerString('interactionsApiRevision', '', 256);
    const rawGeminiApiVersion = headerString('geminiApiVersion', '', 64);
    const geminiApiVersion = isValidApiVersionSegment(rawGeminiApiVersion) ? rawGeminiApiVersion : '';

    const rawRegion = headerString('vertexRegion', '', 64);
    const vertexRegion = isValidVertexSegment(rawRegion) ? rawRegion : '';

    const rawProject = headerString('vertexProjectId', '', 256);
    const vertexProjectId = isValidVertexSegment(rawProject) ? rawProject : '';

    return {
        mode,
        reasoningDelivery,
        responsesSummary,
        responsesVerbosity,
        responsesStore: Boolean(pick('responsesStore')),
        responsesWebSearch: Boolean(pick('responsesWebSearch')),
        interactionsTarget,
        interactionsApiVersion,
        interactionsApiRevision,
        interactionsStore: Boolean(pick('interactionsStore')),
        interactionsThinkingSummaries,
        interactionsGoogleSearch: Boolean(pick('interactionsGoogleSearch')),
        anthropicVersion,
        anthropicBeta,
        geminiApiVersion,
        vertexRegion,
        vertexProjectId,
        mistralStore: Boolean(pick('mistralStore')),
        mistralWebSearch: Boolean(pick('mistralWebSearch')),
    };
}

/**
 * True when the protocol block alone should activate plugin routing.
 * @param {unknown} protocol
 * @returns {boolean}
 */
export function isProtocolOverrideActive(protocol) {
    const cfg = normalizeProtocolConfig(protocol);
    return Boolean(cfg.mode && cfg.mode !== 'native');
}

/**
 * Effective protocol mode: one of WIRE_PROTOCOL_IDS (`native` means no
 * protocol re-encoding, use the ST-native body as-is).
 * @param {unknown} _sourceId
 * @param {unknown} protocol
 * @returns {string}
 */
export function resolveWireProtocol(_sourceId, protocol) {
    return normalizeProtocolConfig(protocol).mode;
}

/**
 * Concrete upstream wire protocol used for encoding. For `native` this is the
 * source's own provider protocol.
 * @param {unknown} sourceId
 * @param {unknown} protocol
 * @returns {string}
 */
export function effectiveWireProtocol(sourceId, protocol) {
    const mode = resolveWireProtocol(sourceId, protocol);
    return mode === 'native' ? nativeWireForSource(sourceId) : mode;
}

/**
 * Reasoning delivery adapter resolution.
 *  - explicit `think_tags` / `native_field` / `drop` always wins
 *  - `auto` picks `think_tags` for the OpenAI source (ST ignores
 *    delta.reasoning_content on `openai`) and `native_field` everywhere else.
 * @param {unknown} sourceId
 * @param {unknown} protocol
 * @returns {'think_tags' | 'native_field' | 'drop'}
 */
export function resolveReasoningDelivery(sourceId, protocol) {
    const cfg = normalizeProtocolConfig(protocol);
    if (cfg.reasoningDelivery && cfg.reasoningDelivery !== 'auto') {
        return cfg.reasoningDelivery;
    }
    return String(sourceId || '') === 'openai' ? 'think_tags' : 'native_field';
}

/**
 * Decide which Google target the Interactions protocol should hit.
 * @param {unknown} sourceId
 * @param {unknown} protocol
 * @returns {{ target: 'aistudio' | 'vertex', warnings: string[] }}
 */
export function resolveInteractionsTarget(sourceId, protocol) {
    const cfg = normalizeProtocolConfig(protocol);
    /** @type {string[]} */
    const warnings = [];
    if (cfg.interactionsTarget === 'vertex') {
        return { target: 'vertex', warnings };
    }
    if (cfg.interactionsTarget === 'aistudio') {
        return { target: 'aistudio', warnings };
    }
    if (String(sourceId || '') === 'vertexai') {
        return { target: 'vertex', warnings };
    }
    return { target: 'aistudio', warnings };
}

/**
 * All protocol metadata as a plain JSON-serialisable list for GET /health.
 * @returns {WireProtocolEntry[]}
 */
export function listWireProtocols() {
    return WIRE_PROTOCOLS.map(protocol => ({ ...protocol }));
}
