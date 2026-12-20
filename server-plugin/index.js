/**
 * CC Reasoning Endpoints - SillyTavern 1.19.1 server plugin.
 *
 * Routes (mounted by SillyTavern at /api/plugins/cc-reasoning-endpoints):
 *   GET  /health   - plugin + relay health
 *   POST /generate - native /generate dispatcher with loopback reasoning relay
 *   POST /status   - model discovery for all nine supported sources
 *   POST /preview  - dry-run transform + target resolution, fully redacted
 *
 * /generate imports SillyTavern's REAL chat-completions router and lets it do
 * all provider conversions, caching and signature handling. The only change is
 * that `reverse_proxy` points at our loopback relay for the single native hop,
 * so reasoning transforms and custom endpoints are applied to the exact body
 * SillyTavern produced.
 */

import express from 'express';

import { LoopbackRelay } from './loopback-relay.js';
import { handleStatus, StatusHandlerError } from './status-handler.js';
import { transformRequestBody, normalizeReasoningConfig, isPlainObject } from './reasoning-transform.js';
import { getConfigValue, importStModule } from './st-core.js';
import {
    SUPPORTED_SOURCE_IDS,
    isSupportedSource,
    resolveTarget,
    resolveWireTarget,
    redactSecrets,
    TargetResolutionError,
} from './target-resolver.js';
import {
    listWireProtocols,
    normalizeProtocolConfig,
    stDialectForSource,
    effectiveWireProtocol,
} from './protocols/index.js';
import { decodeNativeRequest } from './protocols/request-decoders.js';
import { encodeWireRequest } from './protocols/request-encoders.js';

export const info = {
    id: 'cc-reasoning-endpoints',
    name: 'CC Reasoning Endpoints',
    description: 'Per-source reasoning body transforms, custom endpoint/auth routing, model discovery and a loopback relay for OpenAI, Claude, Gemini, Vertex AI, Mistral, DeepSeek, xAI, Z.AI and Moonshot.',
};

export const VERSION = '1.0.0';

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
 * Non-fatal configuration checks for loopback relay reachability.
 * @returns {string[]}
 */
export function collectStartupWarnings() {
    /** @type {string[]} */
    const warnings = [];
    try {
        const proxyEnabled = Boolean(getConfigValue('requestProxy.enabled', false, 'boolean'));
        const rawBypass = getConfigValue('requestProxy.bypass', []);
        const bypass = Array.isArray(rawBypass) ? rawBypass.map(item => String(item).trim().toLowerCase()) : [];
        const loopbackBypassed = bypass.some(item => (
            item === '127.0.0.1' || item === '127.0.0.0/8' || item === '127.*' || item === '::1' || item === '::1/128'
        ));
        if (proxyEnabled && !loopbackBypassed) {
            warnings.push('requestProxy is enabled without bypassing 127.0.0.1; the loopback relay may be routed through the proxy. Add 127.0.0.1 to requestProxy.bypass in config.yaml.');
        }
    } catch {
        // ignored
    }
    try {
        const whitelistEnabled = Boolean(getConfigValue('privateAddressWhitelist.enabled', false, 'boolean'));
        const rawRanges = getConfigValue('privateAddressWhitelist.allowedRanges', []);
        const ranges = Array.isArray(rawRanges) ? rawRanges.map(item => String(item).trim().toLowerCase()) : [];
        const allowsLoopback = ranges.some(item => (
            item === '127.0.0.1' || item === 'localhost' || item === '127.0.0.0/8' || item.startsWith('127.') || item === '::1' || item === '::1/128'
        ));
        if (whitelistEnabled && !allowsLoopback) {
            warnings.push('privateAddressWhitelist is enabled without a loopback range in privateAddressWhitelist.allowedRanges; requests to the loopback relay may be blocked. Add 127.0.0.0/8 and ::1/128.');
        }
    } catch {
        // ignored
    }
    return warnings;
}

/** @type {string[]} */
let startupWarnings = [];

/** @type {LoopbackRelay | null} */
let relay = null;
/** @type {import('express').Express | null} */
let nativeApp = null;
/** @type {Promise<import('express').Express> | null} */
let nativeAppPromise = null;

/**
 * @param {any} override
 * @returns {boolean}
 */
function isOverrideActive(override) {
    if (!isPlainObject(override)) return false;
    const reasoning = isPlainObject(override.reasoning) ? override.reasoning : {};
    const endpoint = isPlainObject(override.endpoint) ? override.endpoint : {};
    const protocol = isPlainObject(override.protocol) ? override.protocol : {};
    const mode = typeof protocol.mode === 'string' ? protocol.mode : 'native';
    return Boolean(reasoning.enabled || endpoint.enabled || (mode && mode !== 'native'));
}

/**
 * Build a representative provider-native body for dry-run previews. The shape
 * mirrors what SillyTavern's native backend sends before our transform runs.
 * @param {string} source
 * @param {string} model
 * @param {boolean} [stream]
 * @returns {Record<string, any>}
 */
export function buildSampleNativeBody(source, model, stream = true) {
    const messages = [{ role: 'user', content: 'Hello' }];
    switch (source) {
        case 'claude':
            return {
                model,
                messages: [{ role: 'user', content: 'Hello' }],
                max_tokens: 8192,
                temperature: 0.7,
                top_p: 1,
                top_k: 0,
                stream,
                thinking: { type: 'enabled', budget_tokens: 2048 },
            };
        case 'makersuite':
        case 'vertexai':
            return {
                contents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
                generationConfig: {
                    maxOutputTokens: 8192,
                    temperature: 0.7,
                    topP: 0.95,
                    thinkingConfig: { includeThoughts: true, thinkingBudget: 2048 },
                },
                safetySettings: [],
            };
        case 'deepseek':
        case 'zai':
        case 'moonshot':
            return { model, messages, temperature: 0.7, max_tokens: 8192, stream, thinking: { type: 'enabled' } };
        case 'openai':
        case 'xai':
            return { model, messages, temperature: 0.7, max_tokens: 8192, stream, reasoning_effort: 'medium' };
        default:
            return { model, messages, temperature: 0.7, max_tokens: 8192, stream };
    }
}

/**
 * Build the redacted dry-run preview returned by POST /preview.
 * @param {object} options
 * @param {string} options.source
 * @param {string} [options.model]
 * @param {Record<string, any>} [options.reasoning]
 * @param {Record<string, any>} [options.endpoint]
 * @param {Record<string, any>} [options.protocol]
 * @param {Record<string, any>} [options.request]
 * @param {any} options.user
 * @param {object} [options.deps]
 * @returns {Promise<Record<string, any>>}
 */
export async function buildPreview({ source, model = '', reasoning = {}, endpoint = {}, protocol = {}, request = {}, user, deps }) {
    if (!isSupportedSource(source)) {
        throw new TargetResolutionError('UNSUPPORTED_SOURCE', `Unsupported chat completion source: "${String(source)}".`);
    }
    const requestBody = isPlainObject(request) ? request : {};
    const stream = requestBody.stream === undefined ? true : Boolean(requestBody.stream);
    const apiVersion = typeof requestBody.gemini_api_version === 'string' && requestBody.gemini_api_version
        ? requestBody.gemini_api_version
        : defaultGeminiApiVersion();
    const protocolConfig = normalizeProtocolConfig(protocol);
    const wireProtocol = protocolConfig.mode;
    const stReturnDialect = stDialectForSource(source);

    const nativeBody = buildSampleNativeBody(source, model, stream);
    /** @type {string[]} */
    const warnings = [];
    /** @type {string[]} */
    const applied = [];

    /** @type {Record<string, string> | null} */
    const incomingQuery = (source === 'makersuite' || source === 'vertexai') && stream ? { alt: 'sse' } : null;

    const target = await resolveTarget({
        sourceId: source,
        model,
        endpoint,
        protocol,
        requestBody,
        user,
        stream,
        apiVersion,
        incomingQuery,
        deps,
        dryRun: true,
    });

    let finalUrl = target.url;
    let headers = { ...target.headers };
    let body;
    let finalQuery = target.query;
    let previewBaseUrl = target.baseUrl;
    let previewAuthPlacement = target.auth.placement;
    warnings.push(...(Array.isArray(target.warnings) ? target.warnings : []));

    if (wireProtocol !== 'native') {
        const effectiveProtocol = effectiveWireProtocol(source, protocol);
        const reasoningConfig = normalizeReasoningConfig(reasoning);
        // 1. Decode the raw ST-native body into the canonical IR.
        const ir = decodeNativeRequest(nativeBody, { sourceId: source, model, stream, warnings });
        // 2. Drop ST-native reasoning before encoding when bypass is enabled.
        if (reasoningConfig.enabled && reasoningConfig.bypassNativeReasoning) {
            ir.reasoning = null;
        }
        // 3. Encode the final wire body.
        const encoded = encodeWireRequest(effectiveProtocol, ir, {
            sourceId: source,
            model,
            stream,
            protocol: protocolConfig,
            reasoningConfig: reasoning,
        });
        warnings.push(...encoded.warnings);
        // 4. Apply reasoning schemas + custom merge/exclude directly to the
        //    final wire JSON so they are never silently discarded.
        const transformedWire = transformRequestBody(encoded.body, reasoning, {
            source,
            model,
            wireProtocol: effectiveProtocol,
        });
        warnings.push(...transformedWire.warnings);
        applied.push(...transformedWire.applied);
        body = transformedWire.body;
        const wireTarget = resolveWireTarget({
            sourceId: source,
            model,
            stream,
            protocol: protocolConfig,
            target,
            apiVersion,
        });
        if (wireTarget) {
            finalUrl = wireTarget.url;
            headers = { ...wireTarget.headers };
            finalQuery = wireTarget.query;
            warnings.push(...wireTarget.warnings);
            previewBaseUrl = wireTarget.baseUrl;
            previewAuthPlacement = wireTarget.authPlacement || previewAuthPlacement;
        }
        applied.push(`protocol:${wireProtocol}`);
    } else {
        const transformed = transformRequestBody(nativeBody, reasoning, { source, model });
        warnings.push(...transformed.warnings);
        applied.push(...transformed.applied);
        body = transformed.body;
        if (source === 'claude' && !Object.keys(headers).some(key => key.toLowerCase() === 'anthropic-version')) {
            headers['anthropic-version'] = '2023-06-01';
        }
    }

    const preview = {
        ok: true,
        plugin: info.id,
        version: VERSION,
        source,
        model,
        method: 'POST',
        url: finalUrl,
        // Alias used by ui.js preview renderer.
        targetUrl: finalUrl,
        targetMode: target.targetMode,
        pathMode: target.pathMode,
        baseUrl: previewBaseUrl,
        authMode: target.auth.mode,
        authPlacement: previewAuthPlacement,
        headers,
        // Alias used by ui.js preview renderer (redacted below with headers).
        headersRedacted: headers,
        query: finalQuery,
        nativeBody,
        body,
        warnings,
        applied,
        appliedRules: applied,
        wireProtocol,
        effectiveWireProtocol: effectiveWireProtocol(source, protocol),
        stReturnDialect,
    };

    return redactSecrets(preview, {
        user,
        extraSecrets: target.secretValues,
        authHeaderName: target.authHeaderName || null,
        secretHeaderNames: target.secretHeaderNames,
    });
}

/**
 * Lazily create an Express app that mounts SillyTavern's native chat
 * completions router at the root, so a POST /generate can be dispatched
 * in-process against the real backend implementation.
 * @returns {Promise<import('express').Express>}
 */
async function getNativeApp() {
    if (nativeApp) return nativeApp;
    if (!nativeAppPromise) {
        nativeAppPromise = importStModule('src/endpoints/backends/chat-completions.js')
            .then(({ router }) => {
                const app = express();
                app.use(router);
                nativeApp = app;
                return app;
            })
            .catch((error) => {
                nativeAppPromise = null;
                throw error;
            });
    }
    return nativeAppPromise;
}

/**
 * Dispatch the current request into SillyTavern's native /generate handler.
 * Inside the plugin router `req.url` is already `/generate`, which is exactly
 * the route the native router declares.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {Record<string, any>} body
 */
async function dispatchNativeGenerate(req, res, body) {
    const app = await getNativeApp();
    req.body = body;
    // Keep only the route path; query strings are not used by /generate.
    req.url = '/generate';
    app(req, res);
}

/**
 * @param {import('express').Response} res
 * @param {any} error
 * @param {{ user?: any }} [options]
 */
function sendRouteError(res, error, options = {}) {
    const user = options.user;
    if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
    }
    if (error instanceof TargetResolutionError) {
        res.status(400).send({
            ok: false,
            error: true,
            code: error.code,
            message: redactSecrets(error.message, { user }),
            data: [],
        });
        return;
    }
    if (error instanceof StatusHandlerError) {
        const upstreamStatus = Number.isInteger(error.status) ? error.status : 502;
        let status = upstreamStatus >= 400 && upstreamStatus < 600 ? upstreamStatus : 502;
        if (status === 401) status = 400;
        /** @type {Record<string, any>} */
        const payload = {
            ok: false,
            error: true,
            message: redactSecrets(error.message, { user }),
            data: [],
        };
        if (upstreamStatus === 401) payload.upstreamStatus = 401;
        res.status(status).send(payload);
        return;
    }
    const statusCode = Number(/** @type {any} */ (error)?.statusCode);
    if (Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 600) {
        const status = statusCode === 401 ? 400 : statusCode;
        res.status(status).send({
            ok: false,
            error: true,
            message: redactSecrets(error instanceof Error ? error.message : String(error), { user }),
            data: [],
        });
        return;
    }
    const message = error instanceof Error ? error.message : String(error);
    console.error('[cc-reasoning-endpoints] unexpected error:', redactSecrets(message, { user }));
    res.status(500).send({ ok: false, error: true, message: 'Internal plugin error', data: [] });
}

/**
 * Plugin entry point. SillyTavern awaits this before mounting the router.
 * @param {import('express').Router} router
 */
export async function init(router) {
    if (relay) {
        await relay.close();
    }
    relay = new LoopbackRelay({ logger: console });
    await relay.start();

    startupWarnings = collectStartupWarnings();
    for (const warning of startupWarnings) {
        console.warn(`[cc-reasoning-endpoints] startup warning: ${warning}`);
    }

    router.get('/health', (_request, response) => {
        response.send({
            ok: true,
            plugin: info.id,
            version: VERSION,
            sources: [...SUPPORTED_SOURCE_IDS],
            relay: {
                running: Boolean(relay && relay.port > 0),
                port: relay?.port || 0,
                pendingTokens: relay?.pendingTokenCount || 0,
            },
            warnings: [...startupWarnings],
            capabilities: ['generate', 'status', 'preview'],
            protocols: listWireProtocols(),
        });
    });

    router.post('/preview', async (request, response) => {
        try {
            const body = isPlainObject(request.body) ? request.body : {};
            const source = body.source ?? body.chat_completion_source;
            if (!isSupportedSource(source)) {
                response.status(400).send({ ok: false, error: true, code: 'UNSUPPORTED_SOURCE', message: `Unsupported chat completion source: "${String(source)}".` });
                return;
            }
            const preview = await buildPreview({
                source,
                model: typeof body.model === 'string' ? body.model : '',
                reasoning: isPlainObject(body.reasoning) ? body.reasoning : {},
                endpoint: isPlainObject(body.endpoint) ? body.endpoint : {},
                protocol: isPlainObject(body.protocol) ? body.protocol : {},
                request: isPlainObject(body.request) ? body.request : {},
                user: request.user,
            });
            response.send(preview);
        } catch (error) {
            sendRouteError(response, error, { user: request.user });
        }
    });

    router.post('/status', async (request, response) => {
        try {
            const body = isPlainObject(request.body) ? request.body : {};
            const source = body.source ?? body.chat_completion_source;
            if (!isSupportedSource(source)) {
                response.status(400).send({ ok: false, error: true, message: `Unsupported chat completion source: "${String(source)}".`, data: [] });
                return;
            }
            const result = await handleStatus({
                source,
                model: typeof body.model === 'string' ? body.model : '',
                endpoint: isPlainObject(body.endpoint) ? body.endpoint : {},
                request: isPlainObject(body.request) ? body.request : {},
                protocol: isPlainObject(body.protocol) ? body.protocol : {},
                user: request.user,
                apiVersion: typeof body.apiVersion === 'string' ? body.apiVersion : undefined,
            });
            response.send({ data: result.data });
        } catch (error) {
            const body = isPlainObject(request.body) ? request.body : {};
            const source = body.source ?? body.chat_completion_source;
            const fromStConnect = body.fromStConnect === true;
            if (fromStConnect && error instanceof StatusHandlerError) {
                const status = error.status;
                const isAuthError = status === 401 || status === 403;
                const isNoModelsRoute = status === 404 || status === 405 || status === 501;
                const isMakersuiteFallback = source === 'makersuite' && !isAuthError;
                if (isNoModelsRoute || isMakersuiteFallback) {
                    response.status(200).send({
                        error: true,
                        bypass: true,
                        data: [],
                        message: redactSecrets(error.message, { user: request.user }),
                    });
                    return;
                }
            }
            sendRouteError(response, error, { user: request.user });
        }
    });

    router.post('/generate', async (request, response) => {
        try {
            const originalBody = request.body;
            if (!isPlainObject(originalBody)) {
                response.status(400).send({ error: true, message: 'Invalid request body' });
                return;
            }

            const source = originalBody.chat_completion_source;
            const override = originalBody.cc_reasoning;

            if (!isSupportedSource(source) || !isOverrideActive(override)) {
                const passthrough = { ...originalBody };
                delete passthrough.cc_reasoning;
                await dispatchNativeGenerate(request, response, passthrough);
                return;
            }

            const model = String(originalBody.model || '');
            const reasoning = isPlainObject(override.reasoning) ? override.reasoning : { enabled: false };
            const endpoint = isPlainObject(override.endpoint) ? override.endpoint : { enabled: false };
            const protocol = isPlainObject(override.protocol) ? override.protocol : {};

            if (!relay) {
                relay = new LoopbackRelay({ logger: console });
                await relay.start();
            }

            const registration = await relay.register({
                source,
                model,
                reasoning,
                endpoint,
                protocol,
                requestBody: originalBody,
                user: request.user,
                debug: Boolean(override.debugLog),
            });
            let revoked = false;
            const revokeRegistration = () => {
                if (revoked) return;
                revoked = true;
                relay?.revoke(registration.token);
            };
            // Unconsumed tokens must never linger until TTL if the response
            // finishes early or the client disconnects before the relay hop.
            response.once('close', revokeRegistration);
            response.once('finish', revokeRegistration);

            const nativeBody = { ...originalBody };
            delete nativeBody.cc_reasoning;
            nativeBody.reverse_proxy = registration.url;
            nativeBody.proxy_password = registration.token;

            try {
                await dispatchNativeGenerate(request, response, nativeBody);
            } catch (error) {
                revokeRegistration();
                throw error;
            }
        } catch (error) {
            sendRouteError(response, error, { user: request.user });
        }
    });

    console.log('[cc-reasoning-endpoints] plugin initialized (relay on ' + relay.baseUrl + ')');
}

/**
 * Plugin exit hook called by SillyTavern on shutdown.
 */
export async function exit() {
    if (relay) {
        await relay.close();
        relay = null;
    }
    nativeApp = null;
    nativeAppPromise = null;
}
