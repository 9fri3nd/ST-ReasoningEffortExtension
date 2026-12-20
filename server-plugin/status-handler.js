/**
 * Model discovery for POST /status.
 *
 * SillyTavern's native /status route does not implement Claude, Vertex AI or
 * Z.AI model discovery (and ignores per-source endpoint overrides), so the
 * plugin exposes its own status handler that resolves the target exactly like
 * /generate does and returns `{ data: [{ id, ... }, ...] }` for all nine
 * supported sources.
 */

import fetch from 'node-fetch';
import { isPlainObject } from './reasoning-transform.js';
import {
    resolveTargetAuth,
    buildTargetUrl,
    isSupportedSource,
    redactSecrets,
    getOfficialBaseUrl,
    fetchWithSafeRedirects,
    TargetResolutionError,
} from './target-resolver.js';
import {
    normalizeProtocolConfig,
    effectiveWireProtocol,
    resolveInteractionsTarget,
    isValidApiVersionSegment,
    isValidVertexSegment,
} from './protocols/index.js';
import { getConfigValue } from '../../src/util.js';

export class StatusHandlerError extends Error {
    /**
     * @param {number} status
     * @param {string} message
     */
    constructor(status, message) {
        super(message);
        this.name = 'StatusHandlerError';
        this.status = status;
    }
}

const REQUEST_TIMEOUT_MS = 20_000;
const MAX_GOOGLE_PAGES = 20;
const EXACT_MODELS_ERROR = 'Model discovery (/status) is not supported for arbitrary exact URLs; switch Endpoint Path Mode to "Append standard path" or enter model IDs manually.';

/**
 * @returns {string}
 */
function defaultGeminiApiVersion() {
    try {
        const value = getConfigValue('gemini.apiVersion', 'v1beta');
        if (typeof value === 'string' && value.trim()) return value.trim();
    } catch {
        // Config may be unavailable in isolated test harnesses.
    }
    return 'v1beta';
}

/**
 * @param {any} value
 * @returns {boolean}
 */
function isPlainRecord(value) {
    return isPlainObject(value);
}

/**
 * @param {string} url
 * @param {Record<string, string>} headers
 * @param {typeof fetch} fetchImpl
 * @param {{ allowCrossOriginRedirects?: boolean, redact?: (text: string) => string }} [options]
 * @returns {Promise<any>}
 */
async function fetchJson(url, headers, fetchImpl, options = {}) {
    const allowCrossOriginRedirects = Boolean(options.allowCrossOriginRedirects);
    const redact = typeof options.redact === 'function' ? options.redact : (/** @type {string} */ text) => text;
    /** @type {AbortSignal | undefined} */
    let signal;
    try {
        signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    } catch {
        signal = undefined;
    }
    let response;
    try {
        response = await fetchWithSafeRedirects(fetchImpl, url, {
            method: 'GET',
            headers: { 'Accept': 'application/json', ...headers },
            signal,
        }, { allowCrossOriginRedirects });
    } catch (error) {
        const raw = error instanceof Error ? error.message : String(error);
        throw new StatusHandlerError(502, `Failed to reach models endpoint: ${redact(raw)}`);
    }
    if (!response.ok) {
        let detail = '';
        try {
            const rawText = await response.text();
            detail = redact(rawText.replace(/\s+/g, ' ').trim().slice(0, 4000)).slice(0, 200);
        } catch {
            // body may be empty or already consumed
        }
        const suffix = detail ? ` - ${detail}` : '';
        throw new StatusHandlerError(
            response.status,
            redact(`Models endpoint returned ${response.status} ${response.statusText || ''}${suffix}`.trim()),
        );
    }
    try {
        return await response.json();
    } catch {
        throw new StatusHandlerError(502, 'Models endpoint returned invalid JSON.');
    }
}

/**
 * Derive a sibling `/models` URL from an exact-mode endpoint URL, or throw a
 * clear error for arbitrary exact URLs.
 * @param {string} baseUrl
 * @returns {string}
 */
function deriveExactModelsBaseUrl(baseUrl) {
    let url;
    try {
        url = new URL(baseUrl);
    } catch {
        throw new StatusHandlerError(400, EXACT_MODELS_ERROR);
    }
    const matcher = /\/(?:chat\/completions|completions|responses|messages|conversations|interactions)\/?$/i;
    if (!matcher.test(url.pathname)) {
        throw new StatusHandlerError(400, EXACT_MODELS_ERROR);
    }
    url.pathname = url.pathname.replace(matcher, '/models');
    return url.toString().replace(/\/+$/, '');
}

/**
 * @param {Record<string, any>} target
 * @param {string} suffixPath ignored for exact-mode URLs
 * @param {Record<string, string> | null} [incomingQuery]
 * @returns {string}
 */
function buildModelsUrl(target, suffixPath, incomingQuery = null) {
    if (target.pathMode === 'exact') {
        return buildTargetUrl({
            baseUrl: deriveExactModelsBaseUrl(target.baseUrl),
            pathMode: 'append',
            suffixPath: '',
            incomingQuery,
            authQuery: target.query,
        });
    }
    return buildTargetUrl({
        baseUrl: target.baseUrl,
        pathMode: target.pathMode,
        suffixPath,
        incomingQuery,
        authQuery: target.query,
    });
}

/**
 * @param {any[]} items
 * @returns {object[]}
 */
function normalizeModelList(items) {
    const seen = new Set();
    const models = [];
    for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const rawId = typeof item.id === 'string' && item.id ? item.id : (typeof item.name === 'string' ? item.name : '');
        let id = rawId.replace(/^models\//, '').trim();
        // Vertex publisher models are named "publishers/google/models/<id>".
        const publisherMarker = '/models/';
        const markerIndex = id.lastIndexOf(publisherMarker);
        if (markerIndex >= 0) {
            id = id.slice(markerIndex + publisherMarker.length).trim();
        }
        if (!id || seen.has(id)) continue;
        seen.add(id);
        models.push({ ...item, id });
    }
    return models;
}

/**
 * @param {object} params
 * @param {string} params.source
 * @param {Record<string, any>} params.target
 * @param {Record<string, any>} params.requestBody
 * @param {typeof fetch} params.fetchImpl
 * @param {string | undefined} params.apiVersion
 * @param {Record<string, any>} [params.protocol]
 * @param {(text: string) => string} [params.redact]
 */
async function fetchModelsForSource({ source, target, requestBody, fetchImpl, apiVersion, protocol = {}, redact = text => text }) {
    const cfg = normalizeProtocolConfig(protocol);
    const wireProtocol = effectiveWireProtocol(source, cfg);
    const allowCrossOriginRedirects = !(target.auth?.keyPresent || target.hasCustomHeaders);
    /** @type {{ allowCrossOriginRedirects: boolean, redact: (text: string) => string }} */
    const fetchOptions = { allowCrossOriginRedirects, redact };

    /**
     * @param {Record<string, string>} headers
     * @param {Record<string, string>} query
     * @returns {Record<string, any>}
     */
    function targetWith(headers, query) {
        return { ...target, headers, query };
    }

    /**
     * @param {Record<string, string>} headers
     * @param {Record<string, string>} query
     * @returns {string} credential re-homed out of headers/query
     */
    function takeCredential(headers, query) {
        if (typeof query.key === 'string' && query.key) {
            const value = query.key;
            delete query.key;
            return value;
        }
        for (const name of Object.keys(headers)) {
            const lower = name.toLowerCase();
            const value = String(headers[name] ?? '');
            if (lower === 'authorization') {
                const match = /^Bearer\s+(.+)$/i.exec(value.trim());
                if (match) {
                    delete headers[name];
                    return match[1];
                }
            } else if (lower === 'x-goog-api-key' || lower === 'x-api-key' || lower === 'api-key') {
                delete headers[name];
                return value;
            }
        }
        return '';
    }

    /** @param {Record<string, string>} headers @param {string} name */
    function hasHeader(headers, name) {
        const lower = name.toLowerCase();
        return Object.keys(headers).some(key => key.toLowerCase() === lower);
    }

    /**
     * Collect paginated Google model lists (AI Studio or Vertex).
     * @param {Record<string, any>} resolvedTarget
     * @param {string} suffix
     * @param {Record<string, string>} headers
     * @param {'aistudio' | 'vertex'} mode
     */
    async function collectGoogleModels(resolvedTarget, suffix, headers, mode) {
        const collected = [];
        const seenTokens = new Set();
        let pageToken = '';
        for (let page = 0; page < MAX_GOOGLE_PAGES; page++) {
            /** @type {Record<string, string>} */
            const query = { pageSize: '1000' };
            if (pageToken) query.pageToken = pageToken;
            const url = buildModelsUrl(resolvedTarget, suffix, query);
            let json;
            try {
                json = await fetchJson(url, headers, fetchImpl, fetchOptions);
            } catch (error) {
                if (page > 0 && collected.length > 0) {
                    break;
                }
                throw error;
            }
            if (mode === 'aistudio') {
                const items = Array.isArray(json?.models)
                    ? json.models
                    : (Array.isArray(json?.data) ? json.data : null);
                if (!items) {
                    if (page > 0 && collected.length > 0) break;
                    throw new StatusHandlerError(502, 'Google AI Studio models response is missing a "models" array.');
                }
                for (const model of items) {
                    if (!model || typeof model !== 'object') continue;
                    if (Array.isArray(model.supportedGenerationMethods)
                        && !model.supportedGenerationMethods.includes('generateContent')) {
                        continue;
                    }
                    collected.push(model);
                }
            } else {
                const items = Array.isArray(json?.publisherModels)
                    ? json.publisherModels
                    : (Array.isArray(json?.models) ? json.models : null);
                if (!items) {
                    if (page > 0 && collected.length > 0) break;
                    throw new StatusHandlerError(502, 'Vertex AI models response is missing a "publisherModels" array.');
                }
                for (const model of items) {
                    if (!model || typeof model !== 'object') continue;
                    if (Array.isArray(model.supportedActions)
                        && !model.supportedActions.includes('generateContent')) {
                        continue;
                    }
                    collected.push(model);
                }
            }
            const next = json.nextPageToken;
            if (!next || typeof next !== 'string') break;
            if (seenTokens.has(next) || next === pageToken) {
                break;
            }
            seenTokens.add(next);
            pageToken = next;
        }
        return normalizeModelList(collected);
    }

    if (wireProtocol === 'anthropic_messages') {
        const headers = { ...(target.headers || {}) };
        const query = { ...(target.query || {}) };
        if (!target.auth?.placementExplicit && !hasHeader(headers, 'x-api-key')) {
            const credential = takeCredential(headers, query);
            if (credential) headers['x-api-key'] = credential;
        }
        if (!hasHeader(headers, 'anthropic-version')) {
            headers['anthropic-version'] = cfg.anthropicVersion || '2023-06-01';
        }
        if (cfg.anthropicBeta && !hasHeader(headers, 'anthropic-beta')) {
            headers['anthropic-beta'] = cfg.anthropicBeta;
        }
        const url = buildModelsUrl(targetWith(headers, query), '/models');
        const json = await fetchJson(url, headers, fetchImpl, fetchOptions);
        const items = Array.isArray(json?.data) ? json.data : [];
        return normalizeModelList(items);
    }

    if (wireProtocol === 'google_interactions') {
        const resolved = resolveInteractionsTarget(source, cfg);
        const hasVertexCredentials = Boolean(target.vertex || source === 'vertexai');
        const useVertex = resolved.target === 'vertex'
            && (hasVertexCredentials || Boolean(cfg.vertexProjectId) || target.targetMode === 'custom');
        if (useVertex) {
            const rawRegion = cfg.vertexRegion || target.vertex?.region || 'global';
            const region = isValidVertexSegment(String(rawRegion)) ? String(rawRegion) : 'global';
            const rawProject = cfg.vertexProjectId || target.vertex?.projectId || '';
            if (!isValidVertexSegment(String(rawProject))) {
                throw new TargetResolutionError(
                    'VERTEX_PROJECT',
                    'Google Interactions on Vertex AI requires a valid project ID (set protocol.vertexProjectId or vertexai_express_project_id).',
                );
            }
            const headers = { ...(target.headers || {}) };
            const query = { ...(target.query || {}) };
            if (!target.auth?.placementExplicit && !hasHeader(headers, 'authorization')) {
                const credential = takeCredential(headers, query);
                if (credential) headers.Authorization = `Bearer ${credential}`;
            }
            let baseUrl = target.baseUrl;
            if (target.targetMode === 'official') {
                baseUrl = getOfficialBaseUrl('vertexai', { requestBody: { vertexai_region: region } });
            }
            const resolvedTarget = { ...targetWith(headers, query), baseUrl };
            return collectGoogleModels(resolvedTarget, '/v1beta1/publishers/google/models', headers, 'vertex');
        }
        const rawVersion = cfg.interactionsApiVersion || 'v1beta';
        const version = isValidApiVersionSegment(rawVersion) ? rawVersion : 'v1beta';
        const headers = { ...(target.headers || {}) };
        const query = { ...(target.query || {}) };
        if (!target.auth?.placementExplicit && !hasHeader(headers, 'x-goog-api-key')) {
            const credential = takeCredential(headers, query);
            if (credential) headers['x-goog-api-key'] = credential;
        }
        if (cfg.interactionsApiRevision) headers['Api-Revision'] = cfg.interactionsApiRevision;
        return collectGoogleModels(targetWith(headers, query), `/${version}/models`, headers, 'aistudio');
    }

    if (wireProtocol === 'gemini_generate') {
        const rawVersion = cfg.geminiApiVersion
            || (typeof apiVersion === 'string' ? apiVersion : '')
            || (typeof requestBody.gemini_api_version === 'string' ? requestBody.gemini_api_version : '')
            || defaultGeminiApiVersion();
        const version = isValidApiVersionSegment(rawVersion) ? rawVersion : 'v1beta';
        const headers = { ...(target.headers || {}) };
        const query = { ...(target.query || {}) };
        if (!target.auth?.placementExplicit && !query.key) {
            const credential = takeCredential(headers, query);
            if (credential) query.key = credential;
        }
        return collectGoogleModels(targetWith(headers, query), `/${version}/models`, headers, 'aistudio');
    }

    if (wireProtocol === 'vertex_generate') {
        const rawRegion = cfg.vertexRegion || target.vertex?.region || 'us-central1';
        const region = isValidVertexSegment(String(rawRegion)) ? String(rawRegion) : 'us-central1';
        const headers = { ...(target.headers || {}) };
        const query = { ...(target.query || {}) };
        if (!target.auth?.placementExplicit && !query.key && !hasHeader(headers, 'authorization')) {
            const credential = takeCredential(headers, query);
            if (credential) headers.Authorization = `Bearer ${credential}`;
        }
        let baseUrl = target.baseUrl;
        if (target.targetMode === 'official') {
            baseUrl = getOfficialBaseUrl('vertexai', { requestBody: { vertexai_region: region } });
        }
        const resolvedTarget = { ...targetWith(headers, query), baseUrl };
        return collectGoogleModels(resolvedTarget, '/v1beta1/publishers/google/models', headers, 'vertex');
    }

    // OpenAI-compatible model listing: openai_chat / openai_responses / mistral_conversations
    const headers = { ...(target.headers || {}) };
    const query = { ...(target.query || {}) };
    if (!target.auth?.placementExplicit && !hasHeader(headers, 'authorization')) {
        const credential = takeCredential(headers, query);
        if (credential) headers.Authorization = `Bearer ${credential}`;
    }
    let baseUrl = target.baseUrl;
    if (source === 'deepseek' && target.targetMode === 'official') {
        // DeepSeek serves /models from the non-beta root while chat lives under /beta.
        baseUrl = baseUrl.replace(/\/beta\/?$/, '');
    }
    const url = buildModelsUrl({ ...targetWith(headers, query), baseUrl }, '/models');
    const json = await fetchJson(url, headers, fetchImpl, fetchOptions);
    const items = Array.isArray(json?.data)
        ? json.data
        : Array.isArray(json)
            ? json
            : Array.isArray(json?.models)
                ? json.models
                : [];
    /** @type {Record<string, any>[]} */
    let models = normalizeModelList(items);
    if (source === 'mistralai' && (cfg.mode !== 'native' || target.targetMode === 'custom')) {
        // Mistral's own /models includes capabilities; custom OpenAI-compat
        // gateways usually omit them, which would empty ST's model select.
        models = models.map(model => (
            model.capabilities && typeof model.capabilities === 'object'
                ? model
                : { ...model, capabilities: { completion_chat: true } }
        ));
    }
    return models;
}

/**
 * Resolve models for a source. Throws StatusHandlerError on upstream failures
 * and TargetResolutionError on invalid configuration / missing credentials.
 * @param {object} options
 * @param {string} options.source
 * @param {string} [options.model]
 * @param {Record<string, any>} [options.endpoint]
 * @param {Record<string, any>} [options.request]
 * @param {Record<string, any>} [options.protocol]
 * @param {any} options.user
 * @param {typeof fetch} [options.fetchImpl]
 * @param {string} [options.apiVersion]
 * @returns {Promise<{ data: object[] }>}
 */
export async function handleStatus(options = /** @type {any} */ ({})) {
    const {
        source,
        model = '',
        endpoint = {},
        request = {},
        protocol = {},
        user,
        fetchImpl = fetch,
        apiVersion,
    } = options;

    if (!isSupportedSource(source)) {
        throw new StatusHandlerError(400, `Unsupported chat completion source: "${String(source)}".`);
    }

    const requestBody = isPlainRecord(request) ? request : {};
    const target = await resolveTargetAuth({
        sourceId: source,
        model,
        endpoint,
        protocol,
        requestBody,
        user,
    });
    /** @param {string} text */
    const redact = (text) => redactSecrets(String(text), {
        user,
        extraSecrets: target.secretValues,
        authHeaderName: target.authHeaderName,
        secretHeaderNames: target.secretHeaderNames,
    });

    const models = await fetchModelsForSource({
        source,
        target,
        requestBody,
        fetchImpl,
        apiVersion,
        protocol,
        redact,
    });
    return { data: models };
}
