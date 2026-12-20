/**
 * Target / auth / header resolution for the nine supported chat completion sources.
 *
 * Resolution order for a request:
 *   1. Per-source custom endpoint override (endpoint.enabled && endpoint.baseUrl)
 *   2. SillyTavern's own reverse proxy fields on the request body
 *   3. Official provider endpoint with vault credentials
 *
 * All credentials are resolved here (never in the browser). `redactSecrets`
 * scrubs every known vault secret + any explicit secret values from previews,
 * logs and error payloads.
 */

import { readSecret, SECRET_KEYS } from '../../src/endpoints/secrets.js';
import { getVertexAIAuth, getProjectIdFromServiceAccount } from '../../src/endpoints/google.js';
import { isPlainObject } from './reasoning-transform.js';
import {
    normalizeProtocolConfig,
    resolveWireProtocol,
    resolveInteractionsTarget,
    isValidApiVersionSegment,
    isValidVertexSegment,
} from './protocols/index.js';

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

export const ZAI_COMMON_URL = 'https://api.z.ai/api/paas/v4';
export const ZAI_CODING_URL = 'https://api.z.ai/api/coding/paas/v4';

export const SOURCE_DEFINITIONS = Object.freeze({
    openai: { id: 'openai', label: 'OpenAI', defaultUrl: 'https://api.openai.com/v1', defaultSchema: 'openai_effort', secretKey: SECRET_KEYS.OPENAI, authStyle: 'bearer' },
    claude: { id: 'claude', label: 'Claude (Anthropic)', defaultUrl: 'https://api.anthropic.com/v1', defaultSchema: 'anthropic_budget', secretKey: SECRET_KEYS.CLAUDE, authStyle: 'x-api-key' },
    makersuite: { id: 'makersuite', label: 'Google AI Studio (Gemini)', defaultUrl: 'https://generativelanguage.googleapis.com', defaultSchema: 'gemini_thinking', secretKey: SECRET_KEYS.MAKERSUITE, authStyle: 'query-key' },
    vertexai: { id: 'vertexai', label: 'Google Vertex AI', defaultUrl: 'https://us-central1-aiplatform.googleapis.com', defaultSchema: 'gemini_thinking', secretKey: SECRET_KEYS.VERTEXAI, authStyle: 'vertex' },
    mistralai: { id: 'mistralai', label: 'Mistral AI', defaultUrl: 'https://api.mistral.ai/v1', defaultSchema: 'passthrough', secretKey: SECRET_KEYS.MISTRALAI, authStyle: 'bearer' },
    deepseek: { id: 'deepseek', label: 'DeepSeek', defaultUrl: 'https://api.deepseek.com/beta', defaultSchema: 'toggle_thinking', secretKey: SECRET_KEYS.DEEPSEEK, authStyle: 'bearer' },
    xai: { id: 'xai', label: 'xAI', defaultUrl: 'https://api.x.ai/v1', defaultSchema: 'openai_effort', secretKey: SECRET_KEYS.XAI, authStyle: 'bearer' },
    zai: { id: 'zai', label: 'Z.AI', defaultUrl: ZAI_COMMON_URL, defaultSchema: 'toggle_thinking', secretKey: SECRET_KEYS.ZAI, authStyle: 'bearer' },
    moonshot: { id: 'moonshot', label: 'Moonshot (Kimi)', defaultUrl: 'https://api.moonshot.ai/v1', defaultSchema: 'toggle_thinking', secretKey: SECRET_KEYS.MOONSHOT, authStyle: 'bearer' },
});

export class TargetResolutionError extends Error {
    /**
     * @param {string} code
     * @param {string} message
     */
    constructor(code, message) {
        super(message);
        this.name = 'TargetResolutionError';
        this.code = code;
    }
}

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const SENSITIVE_HEADER_RE = /(authorization|api[-_]?key|cookie|token|secret)/i;
const RESERVED_HEADERS = new Set([
    'host',
    'content-length',
    'connection',
    'transfer-encoding',
    'upgrade',
    'keep-alive',
    'te',
    'trailer',
    'proxy-connection',
    'proxy-authorization',
    'accept-encoding',
]);

export function isSupportedSource(sourceId) {
    return typeof sourceId === 'string' && SUPPORTED_SOURCE_IDS.includes(sourceId);
}

/**
 * @param {string} name
 * @returns {string}
 */
export function validateHeaderName(name) {
    const trimmed = String(name ?? '').trim();
    if (!trimmed || !HEADER_NAME_RE.test(trimmed)) {
        throw new TargetResolutionError('INVALID_HEADER', `Invalid header name: "${String(name ?? '')}".`);
    }
    if (RESERVED_HEADERS.has(trimmed.toLowerCase())) {
        throw new TargetResolutionError('RESERVED_HEADER', `Header "${trimmed}" is managed by the relay and cannot be set.`);
    }
    return trimmed;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function validateHeaderValue(value) {
    const text = String(value ?? '');
    if (/[^\t\x20-\x7e]/.test(text)) {
        throw new TargetResolutionError('HEADER_INJECTION', 'Header value must only contain printable ASCII characters (no CR, LF, NUL, control or non-ASCII).');
    }
    if (text.length > 16384) {
        throw new TargetResolutionError('INVALID_HEADER', 'Header value is too long.');
    }
    return text;
}

/**
 * Parse a base URL and enforce http(s).
 * @param {string} raw
 * @returns {string}
 */
export function validateBaseUrl(raw) {
    const value = String(raw ?? '').trim();
    if (!value) {
        throw new TargetResolutionError('INVALID_URL', 'Endpoint base URL is empty.');
    }
    if (/[\r\n\0]/.test(value)) {
        throw new TargetResolutionError('INVALID_URL', 'Endpoint base URL must not contain CR, LF or NUL characters.');
    }
    let url;
    try {
        url = new URL(value);
    } catch {
        throw new TargetResolutionError('INVALID_URL', `Endpoint base URL is not a valid URL: "${value}".`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new TargetResolutionError('INVALID_URL', 'Endpoint base URL must use http:// or https://.');
    }
    if (url.username || url.password) {
        throw new TargetResolutionError('INVALID_URL', 'Endpoint base URL must not contain embedded credentials; use an auth mode instead.');
    }
    return url.toString().replace(/\/+$/, '');
}

/**
 * Parse `customHeadersText` as either a JSON object or `Name: Value` lines.
 * CR/LF injection and reserved header overrides are rejected.
 * @param {string} text
 * @returns {Record<string, string>}
 */
export function parseCustomHeaders(text) {
    if (typeof text !== 'string' || !text.trim()) return {};
    const trimmed = text.trim();
    /** @type {Record<string, unknown>} */
    const raw = Object.create(null);

    if (trimmed.startsWith('{')) {
        let parsed;
        try {
            parsed = JSON.parse(trimmed);
        } catch (error) {
            throw new TargetResolutionError('INVALID_HEADERS', `Custom headers JSON is invalid: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (!isPlainObject(parsed)) {
            throw new TargetResolutionError('INVALID_HEADERS', 'Custom headers JSON must be an object.');
        }
        Object.assign(raw, parsed);
    } else {
        for (const line of trimmed.split(/\r?\n/)) {
            const entry = line.trim();
            if (!entry || entry.startsWith('#')) continue;
            const index = entry.indexOf(':');
            if (index <= 0) {
                throw new TargetResolutionError('INVALID_HEADERS', `Invalid custom header line: "${entry}".`);
            }
            raw[entry.slice(0, index).trim()] = entry.slice(index + 1).trim();
        }
    }

    /** @type {Record<string, string>} */
    const headers = Object.create(null);
    for (const [name, value] of Object.entries(raw)) {
        const validName = validateHeaderName(name);
        headers[validName] = validateHeaderValue(value);
    }
    return { ...headers };
}

/**
 * @param {Record<string, string>} headers
 * @param {string} name
 */
function hasHeader(headers, name) {
    const lower = name.toLowerCase();
    return Object.keys(headers).some(key => key.toLowerCase() === lower);
}

/**
 * @param {string} sourceId
 * @param {string} [wireProtocol] effective protocol mode; `anthropic_messages`
 *   defaults to `x-api-key` regardless of source.
 * @returns {'bearer' | 'x-api-key' | 'query-key'}
 */
export function defaultPlacementForSource(sourceId, wireProtocol = 'native') {
    // Wire protocols carry their own default auth convention; an explicit
    // endpoint.authPlacement always overrides these (handled by callers).
    switch (wireProtocol) {
        case 'anthropic_messages':
            return 'x-api-key';
        case 'openai_chat':
        case 'openai_responses':
        case 'mistral_conversations':
        case 'google_interactions':
            return 'bearer';
        default:
            break;
    }
    switch (sourceId) {
        case 'claude':
            return 'x-api-key';
        case 'makersuite':
            return 'query-key';
        default:
            return 'bearer';
    }
}

/**
 * Return the lowercase header name that carries the credential for a placement,
 * or null when the credential is sent in the query string / not sent at all.
 * @param {string} placement
 * @param {string} [customHeaderName]
 * @returns {string | null}
 */
export function authHeaderNameForPlacement(placement, customHeaderName = '') {
    switch (placement) {
        case 'bearer':
            return 'authorization';
        case 'x-api-key':
            return 'x-api-key';
        case 'custom-header': {
            const name = String(customHeaderName || '').trim().toLowerCase();
            return name || null;
        }
        default:
            return null;
    }
}

export function getOfficialBaseUrl(sourceId, context = {}) {
    const def = SOURCE_DEFINITIONS[sourceId];
    if (!def) {
        throw new TargetResolutionError('UNSUPPORTED_SOURCE', `Unsupported chat completion source: "${String(sourceId)}".`);
    }
    const requestBody = isPlainObject(context.requestBody) ? context.requestBody : {};

    if (sourceId === 'zai') {
        return requestBody.zai_endpoint === 'coding' ? ZAI_CODING_URL : ZAI_COMMON_URL;
    }
    if (sourceId === 'vertexai') {
        const region = String(requestBody.vertexai_region || 'us-central1').trim();
        const safeRegion = /^[a-z0-9-]+$/i.test(region) ? region : 'us-central1';
        return safeRegion === 'global'
            ? 'https://aiplatform.googleapis.com'
            : `https://${safeRegion}-aiplatform.googleapis.com`;
    }
    return def.defaultUrl;
}

/**
 * Build the provider endpoint path that SillyTavern's native backends append
 * to the base URL. Used for previews and status probes; the relay itself uses
 * the live suffix from the incoming request.
 * @param {{ sourceId: string, model?: string, stream?: boolean, apiVersion?: string }} options
 */
export function getProviderSuffix({ sourceId, model = '', stream = false, apiVersion = 'v1beta' } = {}) {
    const operation = stream ? 'streamGenerateContent' : 'generateContent';
    const safeVersion = isValidApiVersionSegment(apiVersion) ? apiVersion : 'v1beta';
    switch (sourceId) {
        case 'claude':
            return '/messages';
        case 'makersuite':
            return `/${safeVersion}/models/${model}:${operation}`;
        case 'vertexai':
            return `/v1/publishers/google/models/${model}:${operation}`;
        default:
            return '/chat/completions';
    }
}

/**
 * @param {string} basePath
 * @param {string} suffixPath
 */
function joinUrlPaths(basePath, suffixPath) {
    const left = String(basePath || '/').replace(/\/+$/, '') || '/';
    const rawRight = String(suffixPath || '');
    const right = rawRight.replace(/^\/+/, '');
    if (!right) {
        return left.startsWith('/') ? left : `/${left}`;
    }
    const joined = `${left}/${right}`.replace(/\/{2,}/g, '/');
    return joined.startsWith('/') ? joined : `/${joined}`;
}

/**
 * Compose the final upstream URL from a resolved base, path mode and the
 * endpoint suffix (append) or the configured URL itself (exact).
 * @param {object} options
 * @param {string} options.baseUrl
 * @param {'append' | 'exact'} [options.pathMode]
 * @param {string} [options.suffixPath]
 * @param {URLSearchParams | Record<string, string> | null} [options.incomingQuery]
 * @param {Record<string, string> | null} [options.authQuery]
 * @param {string[]} [options.stripAuthQueryKeys]
 * @returns {string}
 */
export function buildTargetUrl({
    baseUrl,
    pathMode = 'append',
    suffixPath = '',
    incomingQuery = null,
    authQuery = null,
    stripAuthQueryKeys = ['key'],
}) {
    let url;
    try {
        url = new URL(baseUrl);
    } catch {
        throw new TargetResolutionError('INVALID_URL', `Endpoint base URL is not a valid URL: "${String(baseUrl)}".`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new TargetResolutionError('INVALID_URL', 'Target URL must use http:// or https://.');
    }

    if (pathMode === 'exact') {
        url.pathname = url.pathname || '/';
    } else {
        url.pathname = joinUrlPaths(url.pathname, suffixPath);
    }

    const strip = new Set((stripAuthQueryKeys || []).map(key => String(key).toLowerCase()));
    if (incomingQuery) {
        const params = incomingQuery instanceof URLSearchParams ? incomingQuery : new URLSearchParams(incomingQuery);
        for (const [key, value] of params.entries()) {
            if (strip.has(key.toLowerCase())) continue;
            url.searchParams.set(key, value);
        }
    }

    if (authQuery && typeof authQuery === 'object') {
        for (const [key, value] of Object.entries(authQuery)) {
            if (value === undefined || value === null || value === '') continue;
            url.searchParams.set(key, String(value));
        }
    }

    return url.toString();
}

/**
 * @param {object} params
 * @param {string} params.placement
 * @param {string} params.key
 * @param {string} params.customHeaderName
 * @param {Record<string, string>} params.headers
 * @param {Record<string, string>} params.query
 */
function applyAuth({ placement, key, customHeaderName, headers, query }) {
    if (/[\r\n\0]/.test(key)) {
        throw new TargetResolutionError('HEADER_INJECTION', 'API key must not contain CR, LF or NUL characters.');
    }
    switch (placement) {
        case 'bearer':
            headers['Authorization'] = `Bearer ${key}`;
            break;
        case 'x-api-key':
            headers['x-api-key'] = key;
            break;
        case 'query-key':
            query.key = key;
            break;
        case 'custom-header': {
            const name = validateHeaderName(customHeaderName);
            headers[name] = validateHeaderValue(key);
            break;
        }
        default:
            throw new TargetResolutionError('INVALID_AUTH_PLACEMENT', `Unsupported auth placement: "${String(placement)}".`);
    }
}

/**
 * Resolve credentials from SillyTavern's vault (including Vertex AI's
 * express/full/service-account flow via ST's getVertexAIAuth).
 * @param {object} params
 * @param {string} params.sourceId
 * @param {Record<string, any>} params.requestBody
 * @param {any} params.user
 * @param {{ readSecret: Function, getVertexAIAuth: Function }} params.deps
 * @param {string | null | undefined} params.secretId
 * @param {Record<string, any>} [params.endpoint] normalized endpoint config
 * @param {string} [params.wireProtocol] effective wire protocol (auth default placement)
 * @param {boolean} [params.dryRun] skip live OAuth token exchange for previews
 */
async function resolveVaultAuth({ sourceId, requestBody, user, deps, secretId, endpoint = {}, wireProtocol = 'native', dryRun = false }) {
    const def = SOURCE_DEFINITIONS[sourceId];
    if (!user?.directories) {
        throw new TargetResolutionError('NO_USER', 'An authenticated SillyTavern user context is required to read vault secrets.');
    }

    if (sourceId === 'vertexai') {
        const authMode = requestBody?.vertexai_auth_mode || 'express';
        /** @type {{ authHeader?: string, authType?: string }} */
        let auth;
        if (dryRun) {
            // Never perform a live OAuth token exchange for a dry-run preview.
            const placeholder = 'preview-placeholder-vertex-token';
            auth = {
                authHeader: `Bearer ${placeholder}`,
                authType: authMode === 'full' ? 'full' : 'express',
            };
        } else {
            const authRequest = {
                body: {
                    vertexai_auth_mode: authMode,
                    vertexai_region: requestBody?.vertexai_region,
                    vertexai_express_project_id: requestBody?.vertexai_express_project_id,
                },
                user,
            };
            try {
                auth = await deps.getVertexAIAuth(authRequest);
            } catch (error) {
                throw new TargetResolutionError('VERTEX_AUTH', error instanceof Error ? error.message : 'Vertex AI authentication failed.');
            }
        }
        const authHeader = String(auth?.authHeader || '');
        if (!authHeader) {
            throw new TargetResolutionError('VERTEX_AUTH', 'Vertex AI authentication returned an empty header.');
        }
        const token = authHeader.replace(/^Bearer\s+/i, '').trim();
        if (!token) {
            throw new TargetResolutionError('VERTEX_AUTH', 'Vertex AI authentication returned an empty credential.');
        }
        /** @type {Record<string, string>} */
        const headers = {};
        /** @type {Record<string, string>} */
        const query = {};
        let placement;
        if (auth.authType === 'express') {
            query.key = token;
            placement = 'query-key';
        } else {
            headers['Authorization'] = `Bearer ${token}`;
            placement = 'bearer';
        }

        const authType = auth.authType || 'vault';
        const region = /^[a-z0-9-]+$/i.test(String(requestBody?.vertexai_region || ''))
            ? String(requestBody.vertexai_region)
            : 'us-central1';
        let projectId = '';
        if (authType === 'full') {
            try {
                const raw = deps.readSecret(user.directories, SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT, secretId ?? null);
                if (!raw) {
                    throw new Error('Service Account JSON is missing.');
                }
                const serviceAccount = JSON.parse(raw);
                projectId = typeof deps.getProjectIdFromServiceAccount === 'function'
                    ? deps.getProjectIdFromServiceAccount(serviceAccount)
                    : String(serviceAccount?.project_id || '');
            } catch (error) {
                throw new TargetResolutionError('VERTEX_PROJECT', `Failed to resolve Vertex AI project ID: ${error instanceof Error ? error.message : String(error)}`);
            }
            if (!projectId) {
                throw new TargetResolutionError('VERTEX_PROJECT', 'Vertex AI Full mode requires a service account JSON with a project_id.');
            }
        } else {
            const rawProject = String(requestBody?.vertexai_express_project_id || '').trim();
            if (rawProject && isValidVertexSegment(rawProject)) {
                projectId = rawProject;
            }
        }

        return {
            headers,
            query,
            placement,
            authHeaderName: authHeaderNameForPlacement(placement, ''),
            keyPresent: true,
            secretValues: [token],
            authType,
            vertex: { authType, projectId, region },
        };
    }

    let key = '';
    try {
        key = deps.readSecret(user.directories, def.secretKey, secretId ?? null);
    } catch (error) {
        throw new TargetResolutionError('VAULT_ERROR', `Failed to read ${def.label} secret: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!key) {
        throw new TargetResolutionError('MISSING_SECRET', `Missing ${def.label} API key in SillyTavern secrets.`);
    }

    /** @type {Record<string, string>} */
    const headers = {};
    /** @type {Record<string, string>} */
    const query = {};
    const customPlacement = endpoint?.enabled && endpoint?.authPlacement && endpoint.authPlacement !== 'auto'
        ? endpoint.authPlacement
        : '';
    const placement = customPlacement || defaultPlacementForSource(sourceId, wireProtocol);
    const customHeaderName = customPlacement ? (endpoint?.customHeaderName || '') : '';
    applyAuth({ placement, key, customHeaderName, headers, query });
    return {
        headers,
        query,
        placement,
        placementExplicit: Boolean(customPlacement),
        authHeaderName: authHeaderNameForPlacement(placement, customHeaderName),
        keyPresent: true,
        secretValues: [key],
        authType: 'vault',
    };
}

/**
 * @param {any} endpoint
 */
function normalizeEndpointConfig(endpoint) {
    const input = isPlainObject(endpoint) ? endpoint : {};
    const authModes = ['vault', 'custom', 'none'];
    const placements = ['auto', 'bearer', 'x-api-key', 'query-key', 'custom-header'];
    return {
        enabled: Boolean(input.enabled),
        baseUrl: typeof input.baseUrl === 'string' ? input.baseUrl.trim() : '',
        pathMode: input.pathMode === 'exact' ? 'exact' : 'append',
        authMode: authModes.includes(input.authMode) ? input.authMode : 'vault',
        customKey: typeof input.customKey === 'string' ? input.customKey : '',
        authPlacement: placements.includes(input.authPlacement) ? input.authPlacement : 'auto',
        customHeaderName: typeof input.customHeaderName === 'string' ? input.customHeaderName.trim() : '',
        customHeadersText: typeof input.customHeadersText === 'string' ? input.customHeadersText : '',
    };
}

/**
 * Resolve base URL, path mode, credentials and headers (no final URL yet).
 * @param {object} options
 * @param {string} options.sourceId
 * @param {string} [options.model]
 * @param {Record<string, any>} [options.endpoint]
 * @param {Record<string, any>} [options.requestBody] ST-shaped request body (may carry reverse_proxy / proxy_password / vertexai_* / zai_endpoint)
 * @param {any} options.user
 * @param {{ readSecret?: Function, getVertexAIAuth?: Function, getProjectIdFromServiceAccount?: Function }} [options.deps]
 * @param {boolean} [options.dryRun] skip live OAuth token exchanges (used by /preview)
 * @param {any} [options.protocol] raw/normalized protocol config (auth default placement)
 */
export async function resolveTargetAuth(options = {}) {
    const {
        sourceId,
        model = '',
        endpoint = {},
        requestBody = {},
        user,
        deps: depsOverride = {},
        dryRun = false,
        protocol = 'native',
    } = options;

    const def = SOURCE_DEFINITIONS[sourceId];
    if (!def) {
        throw new TargetResolutionError('UNSUPPORTED_SOURCE', `Unsupported chat completion source: "${String(sourceId)}".`);
    }
    const wireProtocol = typeof protocol === 'string'
        ? protocol
        : resolveWireProtocol(sourceId, protocol);

    const deps = {
        readSecret,
        getVertexAIAuth,
        getProjectIdFromServiceAccount,
        ...(isPlainObject(depsOverride) ? depsOverride : {}),
    };
    const ep = normalizeEndpointConfig(endpoint);
    const reqBody = isPlainObject(requestBody) ? requestBody : {};
    const warnings = [];
    const customActive = ep.enabled && ep.baseUrl.length > 0;

    /** @type {string} */
    let baseUrl;
    /** @type {'append' | 'exact'} */
    let pathMode;
    /** @type {'custom' | 'st-proxy' | 'official'} */
    let targetMode;
    /** @type {Record<string, string>} */
    let headers;
    /** @type {Record<string, string>} */
    let query;
    /** @type {{ mode: string, placement: string, placementExplicit?: boolean, keyPresent: boolean, authType: string }} */
    let auth;
    /** @type {string | null} */
    let authHeaderName = null;
    /** @type {string[]} */
    let secretValues = [];
    /** @type {string[]} */
    let secretHeaderNames = [];
    let hasCustomHeaders = false;
    /** @type {{ authType: string, projectId: string, region: string } | null} */
    let vertex = null;

    if (customActive) {
        baseUrl = validateBaseUrl(ep.baseUrl);
        pathMode = ep.pathMode;
        targetMode = 'custom';

        /** @type {{ headers: Record<string, string>, query: Record<string, string>, placement: string, placementExplicit?: boolean, keyPresent: boolean, secretValues: string[], authType: string, authHeaderName?: string | null }} */
        let authResult;

        if (ep.authMode === 'none') {
            authResult = { headers: {}, query: {}, placement: 'none', keyPresent: false, secretValues: [], authType: 'none', authHeaderName: null };
        } else if (ep.authMode === 'custom') {
            const key = ep.customKey.trim();
            if (!key) {
                throw new TargetResolutionError('MISSING_KEY', `Custom auth mode requires a custom API key for ${def.label}.`);
            }
            const placement = ep.authPlacement === 'auto' ? defaultPlacementForSource(sourceId, wireProtocol) : ep.authPlacement;
            /** @type {Record<string, string>} */
            const authHeaders = {};
            /** @type {Record<string, string>} */
            const authQuery = {};
            applyAuth({ placement, key, customHeaderName: ep.customHeaderName, headers: authHeaders, query: authQuery });
            authResult = {
                headers: authHeaders,
                query: authQuery,
                placement,
                placementExplicit: ep.authPlacement !== 'auto',
                keyPresent: true,
                secretValues: [key],
                authType: 'custom',
                authHeaderName: authHeaderNameForPlacement(placement, ep.customHeaderName),
            };
        } else {
            try {
                authResult = await resolveVaultAuth({
                    sourceId,
                    requestBody: reqBody,
                    user,
                    deps,
                    secretId: reqBody.secret_id,
                    endpoint: ep,
                    wireProtocol,
                    dryRun,
                });
            } catch (error) {
                const proxyPassword = typeof reqBody.proxy_password === 'string' ? reqBody.proxy_password.trim() : '';
                if (
                    error instanceof TargetResolutionError
                    && error.code === 'MISSING_SECRET'
                    && proxyPassword !== ''
                ) {
                    const placement = ep.authPlacement === 'auto'
                        ? defaultPlacementForSource(sourceId, wireProtocol)
                        : ep.authPlacement;
                    /** @type {Record<string, string>} */
                    const authHeaders = {};
                    /** @type {Record<string, string>} */
                    const authQuery = {};
                    applyAuth({
                        placement,
                        key: proxyPassword,
                        customHeaderName: ep.customHeaderName,
                        headers: authHeaders,
                        query: authQuery,
                    });
                    authResult = {
                        headers: authHeaders,
                        query: authQuery,
                        placement,
                        placementExplicit: ep.authPlacement !== 'auto',
                        keyPresent: true,
                        secretValues: [proxyPassword],
                        authType: 'proxy-fallback',
                        authHeaderName: authHeaderNameForPlacement(placement, ep.customHeaderName),
                    };
                    warnings.push('No vault key saved; fell back to SillyTavern Reverse Proxy password.');
                } else {
                    throw error;
                }
            }
        }

        const customHeaders = parseCustomHeaders(ep.customHeadersText);
        headers = { ...authResult.headers, ...customHeaders };
        query = { ...authResult.query };
        auth = {
            mode: ep.authMode,
            placement: authResult.placement,
            placementExplicit: Boolean(authResult.placementExplicit),
            keyPresent: authResult.keyPresent,
            authType: authResult.authType,
        };
        authHeaderName = authHeaderNameForPlacement(authResult.placement, ep.customHeaderName);
        const sensitiveCustomHeaders = Object.entries(customHeaders)
            .filter(([name]) => SENSITIVE_HEADER_RE.test(name));
        secretHeaderNames = sensitiveCustomHeaders.map(([name]) => name.toLowerCase());
        secretValues = [
            ...(Array.isArray(authResult.secretValues) ? authResult.secretValues : []),
            ...sensitiveCustomHeaders.map(([, value]) => value).filter(value => typeof value === 'string' && value.length > 0),
        ];
        hasCustomHeaders = Object.keys(customHeaders).length > 0;
        vertex = /** @type {any} */ (authResult)?.vertex || null;
    } else if (typeof reqBody.reverse_proxy === 'string' && reqBody.reverse_proxy.trim() !== '') {
        baseUrl = validateBaseUrl(reqBody.reverse_proxy);
        pathMode = 'append';
        targetMode = 'st-proxy';

        const key = typeof reqBody.proxy_password === 'string' ? reqBody.proxy_password : '';
        const placement = defaultPlacementForSource(sourceId, wireProtocol);
        headers = {};
        query = {};
        if (key) {
            applyAuth({ placement, key, customHeaderName: '', headers, query });
            secretValues = [key];
        }
        authHeaderName = authHeaderNameForPlacement(placement, '');
        auth = { mode: 'st-proxy', placement, placementExplicit: false, keyPresent: Boolean(key), authType: 'proxy' };
    } else {
        baseUrl = getOfficialBaseUrl(sourceId, { requestBody: reqBody });
        pathMode = 'append';
        targetMode = 'official';
        const vault = await resolveVaultAuth({
            sourceId,
            requestBody: reqBody,
            user,
            deps,
            secretId: reqBody.secret_id,
            endpoint: ep,
            wireProtocol,
            dryRun,
        });
        headers = { ...vault.headers };
        query = { ...vault.query };
        auth = {
            mode: 'vault',
            placement: vault.placement,
            placementExplicit: Boolean(vault.placementExplicit),
            keyPresent: vault.keyPresent,
            authType: vault.authType,
        };
        authHeaderName = authHeaderNameForPlacement(vault.placement, ep.customHeaderName);
        secretValues = vault.secretValues;
        vertex = /** @type {any} */ (vault)?.vertex || null;
    }

    if (wireProtocol === 'native' && sourceId === 'claude' && !hasHeader(headers, 'anthropic-version')) {
        headers['anthropic-version'] = '2023-06-01';
    }

    return {
        sourceId,
        model,
        targetMode,
        baseUrl,
        pathMode,
        headers,
        query,
        auth,
        authHeaderName,
        vertex,
        secretValues,
        secretHeaderNames,
        hasCustomHeaders,
        warnings,
        wireProtocol,
    };
}

/**
 * Map the simplified Vertex AI proxy-style suffix SillyTavern emits when a
 * reverse proxy is present to the real Vertex project/location path for
 * official Express (with project id) and Full (service account) requests.
 * @param {Record<string, any>} target
 * @param {string} suffixPath
 * @returns {string}
 */
export function rewriteTargetSuffix(target, suffixPath) {
    if (!target || target.sourceId !== 'vertexai' || target.targetMode !== 'official' || !target.vertex) {
        return suffixPath;
    }
    const { projectId, region } = target.vertex;
    if (!projectId) return suffixPath;
    const match = /^\/v1\/publishers\/google\/models\/(.+)$/.exec(String(suffixPath || ''));
    if (!match) return suffixPath;
    const safeProject = String(projectId);
    const safeRegion = String(region || 'us-central1');
    if (!isValidVertexSegment(safeProject) || !isValidVertexSegment(safeRegion)) return suffixPath;
    return `/v1/projects/${safeProject}/locations/${safeRegion}/publishers/google/models/${match[1]}`;
}

/**
 * Full resolution including the final URL (for dry-run previews and tests).
 * @param {object} options same as resolveTargetAuth plus:
 * @param {string} [options.suffixPath]
 * @param {URLSearchParams | Record<string, string> | null} [options.incomingQuery]
 * @param {Record<string, string> | null} [options.authQuery]
 * @param {boolean} [options.stream]
 * @param {string} [options.apiVersion]
 */
export async function resolveTarget(options = {}) {
    const { suffixPath, incomingQuery = null, authQuery = null, stream = false, apiVersion = 'v1beta', ...authOptions } = options;
    const target = await resolveTargetAuth(authOptions);
    const rawSuffix = typeof suffixPath === 'string' && suffixPath.length > 0
        ? suffixPath
        : getProviderSuffix({ sourceId: authOptions.sourceId, model: authOptions.model || '', stream, apiVersion });
    const suffix = rewriteTargetSuffix(target, rawSuffix);
    const url = buildTargetUrl({
        baseUrl: target.baseUrl,
        pathMode: target.pathMode,
        suffixPath: suffix,
        incomingQuery,
        authQuery: authQuery ?? target.query,
    });
    return { ...target, url };
}

/**
 * Resolve the final upstream URL + headers for a non-native wire protocol.
 *
 * Returns `null` when `protocol.mode === 'native'` (caller should keep the
 * existing provider-suffix relay path). For every other protocol the URL is
 * built from the protocol's standard path appended to the resolved base URL
 * (or the exact base URL when `pathMode === 'exact'`).
 *
 * @param {any} options
 * @returns {{ wireProtocol: string, url: string, headers: Record<string, string>, query: Record<string, string>, warnings: string[], baseUrl: string, suffixPath: string, authPlacement: string } | null}
 */
export function resolveWireTarget(options = {}) {
    const { sourceId = '', model = '', stream = false, protocol, target, apiVersion = '' } = options;
    const cfg = normalizeProtocolConfig(protocol);
    /** @type {string[]} */
    const warnings = [];
    if (!target) {
        throw new TargetResolutionError('NO_TARGET', 'A resolved target is required for wire protocol routing.');
    }
    if (cfg.mode === 'native') return null;
    const wireProtocol = cfg.mode;
    const headers = { ...(target.headers || {}) };
    const query = { ...(target.query || {}) };
    let resolvedBase = target.baseUrl;
    /** @type {string} */
    let suffixPath = '';

    switch (wireProtocol) {
        case 'openai_chat': {
            suffixPath = '/chat/completions';
            break;
        }
        case 'openai_responses': {
            suffixPath = '/responses';
            break;
        }
        case 'anthropic_messages': {
            suffixPath = '/messages';
            if (!hasHeader(headers, 'anthropic-version')) {
                headers['anthropic-version'] = cfg.anthropicVersion || '2023-06-01';
            }
            if (cfg.anthropicBeta && !hasHeader(headers, 'anthropic-beta')) {
                headers['anthropic-beta'] = cfg.anthropicBeta;
            }
            break;
        }
        case 'gemini_generate': {
            const rawVersion = cfg.geminiApiVersion || (typeof apiVersion === 'string' ? apiVersion : '') || 'v1beta';
            const version = isValidApiVersionSegment(rawVersion) ? rawVersion : 'v1beta';
            const operation = stream ? 'streamGenerateContent' : 'generateContent';
            suffixPath = `/${version}/models/${encodeURIComponent(String(model))}:${operation}`;
            if (stream) query.alt = 'sse';
            break;
        }
        case 'vertex_generate': {
            const rawRegion = cfg.vertexRegion || target.vertex?.region || 'us-central1';
            const region = isValidVertexSegment(String(rawRegion)) ? String(rawRegion) : 'us-central1';
            if (target.targetMode === 'official' && sourceId === 'vertexai') {
                resolvedBase = getOfficialBaseUrl('vertexai', { requestBody: { vertexai_region: region } });
            }
            const rawProject = cfg.vertexProjectId || target.vertex?.projectId || '';
            const projectId = isValidVertexSegment(String(rawProject)) ? String(rawProject) : '';
            const operation = stream ? 'streamGenerateContent' : 'generateContent';
            const modelPath = encodeURIComponent(String(model));
            suffixPath = projectId
                ? `/v1/projects/${encodeURIComponent(projectId)}/locations/${region}/publishers/google/models/${modelPath}:${operation}`
                : `/v1/publishers/google/models/${modelPath}:${operation}`;
            if (stream) query.alt = 'sse';
            break;
        }
        case 'google_interactions': {
            const resolved = resolveInteractionsTarget(sourceId, protocol);
            warnings.push(...resolved.warnings);
            let useVertex = resolved.target === 'vertex';
            const hasVertexCredentials = Boolean(target.vertex || sourceId === 'vertexai');
            const hasVertexProject = Boolean(cfg.vertexProjectId);
            const customEnabled = target.targetMode === 'custom';
            if (useVertex && !(hasVertexCredentials || hasVertexProject || customEnabled)) {
                warnings.push('Google Interactions target "vertex" requires Vertex AI credentials or an explicit vertexProjectId; falling back to AI Studio.');
                useVertex = false;
            }
            if (useVertex) {
                const rawRegion = cfg.vertexRegion || target.vertex?.region || 'global';
                const region = isValidVertexSegment(String(rawRegion)) ? String(rawRegion) : 'global';
                if (target.targetMode === 'official') {
                    resolvedBase = getOfficialBaseUrl('vertexai', { requestBody: { vertexai_region: region } });
                }
                const rawProject = cfg.vertexProjectId || target.vertex?.projectId || '';
                const projectId = isValidVertexSegment(String(rawProject)) ? String(rawProject) : '';
                if (!projectId) {
                    throw new TargetResolutionError(
                        'VERTEX_PROJECT',
                        'Google Interactions on Vertex AI requires a valid project ID (set protocol.vertexProjectId or vertexai_express_project_id).',
                    );
                }
                // Vertex Interactions defaults to v1beta1; the shared AI Studio
                // default "v1beta" is upgraded for Vertex compatibility.
                const rawVersion = cfg.interactionsApiVersion || '';
                let version = isValidApiVersionSegment(rawVersion) ? rawVersion : 'v1beta1';
                if (!rawVersion || version === 'v1beta') version = 'v1beta1';
                suffixPath = `/${version}/projects/${encodeURIComponent(projectId)}/locations/${region}/interactions`;
                // Contract: Vertex Interactions authenticates with Authorization: Bearer,
                // unless the user explicitly chose another placement.
                if (!target.auth?.placementExplicit && !hasHeader(headers, 'authorization')) {
                    const credential = takeCredential(headers, query);
                    if (credential) headers.Authorization = `Bearer ${credential}`;
                }
            } else {
                const rawVersion = cfg.interactionsApiVersion || 'v1beta';
                const version = isValidApiVersionSegment(rawVersion) ? rawVersion : 'v1beta';
                suffixPath = `/${version}/interactions`;
                if (cfg.interactionsApiRevision) headers['Api-Revision'] = cfg.interactionsApiRevision;
                // Contract: AI Studio Interactions uses x-goog-api-key by default,
                // still overridable through an explicit authPlacement.
                if (!target.auth?.placementExplicit && !hasHeader(headers, 'x-goog-api-key')) {
                    const credential = takeCredential(headers, query);
                    if (credential) headers['x-goog-api-key'] = credential;
                }
            }
            if (stream) query.alt = 'sse';
            break;
        }
        case 'mistral_conversations': {
            suffixPath = '/conversations';
            break;
        }
        default:
            throw new TargetResolutionError('UNSUPPORTED_PROTOCOL', `Unsupported wire protocol: "${String(wireProtocol)}".`);
    }

    const exact = target.pathMode === 'exact';
    const url = buildTargetUrl({
        baseUrl: resolvedBase,
        pathMode: exact ? 'exact' : 'append',
        suffixPath: exact ? '' : suffixPath,
        incomingQuery: null,
        authQuery: query,
    });
    return {
        wireProtocol,
        url,
        headers,
        query,
        warnings,
        baseUrl: resolvedBase,
        suffixPath: exact ? '' : suffixPath,
        authPlacement: detectEffectiveAuthPlacement(headers, query, target.auth?.placement),
    };
}

/**
 * @param {Record<string, string>} headers
 * @param {Record<string, string>} query
 * @param {string} [fallback]
 * @returns {string}
 */
function detectEffectiveAuthPlacement(headers, query, fallback = 'none') {
    if (isPlainObject(query) && typeof query.key === 'string' && query.key) return 'query-key';
    for (const [name, rawValue] of Object.entries(headers || {})) {
        const lower = name.toLowerCase();
        const value = String(rawValue ?? '');
        if (lower === 'authorization' && /^Bearer\s+/i.test(value.trim())) return 'bearer';
        if (lower === 'x-goog-api-key') return 'x-goog-api-key';
        if (lower === 'x-api-key' || lower === 'api-key') return 'x-api-key';
    }
    return typeof fallback === 'string' && fallback ? fallback : 'none';
}

/**
 * Remove the resolved credential from headers/query and return it, so a
 * protocol can re-home it into its own header convention.
 * @param {Record<string, string>} headers
 * @param {Record<string, string>} query
 * @returns {string}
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

const SENSITIVE_KEY_NAMES = new Set([
    'authorization',
    'x-api-key',
    'api-key',
    'x-goog-api-key',
    'cookie',
    'set-cookie',
    'proxy_password',
    'customkey',
    'apikey',
    'api_key',
    'key',
    'token',
    'secret',
    'password',
]);

const SENSITIVE_QUERY_RE = /([?&](?:key|api[-_]?key|access[-_]?token|token|secret|password|auth)=)([^&#\s]*)/gi;

/**
 * Gather every known secret value across the nine sources (plus extras).
 * @param {any} user
 * @param {string[]} [extraSecrets]
 * @returns {string[]}
 */
export function collectKnownSecrets(user, extraSecrets = []) {
    /** @type {Set<string>} */
    const found = new Set();
    const add = (value) => {
        if (typeof value === 'string' && value.length >= 4) {
            found.add(value);
        }
    };

    if (user?.directories) {
        for (const def of Object.values(SOURCE_DEFINITIONS)) {
            try {
                add(readSecret(user.directories, def.secretKey));
            } catch {
                // A malformed or unreadable vault must never break redaction.
            }
        }
        try {
            add(readSecret(user.directories, SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT));
        } catch {
            // ignored
        }
    }
    for (const secret of Array.isArray(extraSecrets) ? extraSecrets : []) {
        add(secret);
    }
    // Redact longer secrets first so overlapping substrings are fully masked.
    return [...found].sort((a, b) => b.length - a.length);
}

/**
 * Recursively scrub secret values and sensitive fields from any JSON-like value.
 * `authHeaderName` / `secretHeaderNames` force field-name redaction for dynamic
 * custom auth headers even when the key itself is shorter than 4 characters.
 * @param {any} value
 * @param {{ user?: any, extraSecrets?: string[], authHeaderName?: string | null, secretHeaderNames?: string[] }} [options]
 * @returns {any}
 */
export function redactSecrets(value, options = {}) {
    const secrets = collectKnownSecrets(options.user, options.extraSecrets);
    /** @type {Set<string>} */
    const sensitiveKeys = new Set(SENSITIVE_KEY_NAMES);
    const extraHeaderNames = [
        ...(Array.isArray(options.secretHeaderNames) ? options.secretHeaderNames : []),
        ...(options.authHeaderName ? [options.authHeaderName] : []),
    ];
    for (const name of extraHeaderNames) {
        if (typeof name === 'string' && name.trim()) {
            sensitiveKeys.add(name.trim().toLowerCase());
        }
    }
    return redactValue(value, secrets, '', sensitiveKeys);
}

/**
 * @param {any} value
 * @param {string[]} secrets
 * @param {string} keyName
 * @param {Set<string>} sensitiveKeys
 * @returns {any}
 */
function redactValue(value, secrets, keyName, sensitiveKeys = SENSITIVE_KEY_NAMES) {
    if (typeof value === 'string') {
        if (keyName && sensitiveKeys.has(keyName.toLowerCase())) {
            return '***';
        }
        let text = value;
        for (const secret of secrets) {
            if (secret && text.includes(secret)) {
                text = text.split(secret).join('***');
            }
        }
        if (text.includes('?') || text.includes('&')) {
            text = text.replace(SENSITIVE_QUERY_RE, '$1***');
        }
        return text;
    }
    if (Array.isArray(value)) {
        return value.map(item => redactValue(item, secrets, '', sensitiveKeys));
    }
    if (value && typeof value === 'object') {
        /** @type {Record<string, any>} */
        const out = Object.create(null);
        for (const [key, item] of Object.entries(value)) {
            if (typeof item === 'string' && sensitiveKeys.has(key.toLowerCase())) {
                out[key] = '***';
            } else {
                out[key] = redactValue(item, secrets, key, sensitiveKeys);
            }
        }
        return out;
    }
    return value;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Fetch wrapper that safely follows same-origin redirects even when
 * credentials or custom headers are present, while blocking any cross-origin
 * (or scheme-changing) redirect to prevent credential exfiltration / SSRF.
 *
 * @param {Function} fetchImpl
 * @param {string} url
 * @param {Record<string, any>} [options]
 * @param {{ allowCrossOriginRedirects?: boolean, maxRedirects?: number }} [redirectOptions]
 * @returns {Promise<any>}
 */
export async function fetchWithSafeRedirects(fetchImpl, url, options = {}, redirectOptions = {}) {
    const allowCrossOriginRedirects = Boolean(redirectOptions.allowCrossOriginRedirects);
    const rawMaxRedirects = redirectOptions.maxRedirects;
    const maxRedirects = typeof rawMaxRedirects === 'number' && Number.isInteger(rawMaxRedirects) && rawMaxRedirects >= 0
        ? rawMaxRedirects
        : 3;

    if (allowCrossOriginRedirects) {
        return fetchImpl(url, { ...options, redirect: 'follow' });
    }

    let currentUrl = String(url);
    /** @type {Record<string, any>} */
    let currentOptions = { ...options, redirect: 'manual' };

    for (let hop = 0; hop <= maxRedirects; hop++) {
        const response = await fetchImpl(currentUrl, currentOptions);
        const status = Number(response?.status);
        const location = typeof response?.headers?.get === 'function'
            ? response.headers.get('location')
            : '';

        if (!REDIRECT_STATUSES.has(status) || !location) {
            return response;
        }

        const currentParsed = new URL(currentUrl);
        let nextParsed;
        try {
            nextParsed = new URL(location, currentUrl);
        } catch {
            throw new Error(`Invalid redirect location: ${location}`);
        }

        if (nextParsed.origin !== currentParsed.origin) {
            throw new Error(`Refusing cross-origin redirect with credentials (${currentParsed.origin} -> ${nextParsed.origin})`);
        }

        if (hop === maxRedirects) {
            throw new Error(`Too many same-origin redirects (exceeded ${maxRedirects})`);
        }

        try {
            if (typeof response.body?.resume === 'function') {
                response.body.resume();
            } else if (typeof response.body?.cancel === 'function') {
                void response.body.cancel();
            }
        } catch {
            // ignored
        }

        currentUrl = nextParsed.toString();
        if (status === 303) {
            const nextHeaders = { ...(currentOptions.headers || {}) };
            for (const key of Object.keys(nextHeaders)) {
                const lower = key.toLowerCase();
                if (lower === 'content-type' || lower === 'content-length') {
                    delete nextHeaders[key];
                }
            }
            currentOptions = {
                ...currentOptions,
                method: 'GET',
                body: undefined,
                headers: nextHeaders,
                redirect: 'manual',
            };
        } else {
            currentOptions = { ...currentOptions, redirect: 'manual' };
        }
    }
}

/**
 * Convenience: redact a single URL string.
 * @param {string} url
 * @param {{ user?: any, extraSecrets?: string[] }} [options]
 * @returns {string}
 */
export function redactUrl(url, options = {}) {
    return redactSecrets(String(url), options);
}
