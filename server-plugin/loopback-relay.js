/**
 * Loopback relay for the final hop of native SillyTavern requests.
 *
 * SillyTavern's own /generate backend handlers build the provider-native JSON
 * body (Claude Messages, Gemini generateContent, OpenAI chat/completions, ...)
 * and then call node-fetch on `request.body.reverse_proxy`. We point that at a
 * one-time URL on this ephemeral 127.0.0.1 server. The relay:
 *
 *   - verifies a 192-bit single-use token in BOTH the URL path and the auth
 *     credential SillyTavern sends (Authorization / x-api-key / ?key=)
 *   - consumes the token atomically (replay => 403)
 *   - applies reasoning-transform.js to the native body
 *   - rewrites the final URL + credentials/custom headers via target-resolver
 *   - streams SSE or JSON back with synchronized AbortController cancellation
 *
 * Tokens have a 60s TTL and a periodic sweep (unref'd) clears abandoned ones.
 */

import http from 'node:http';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import fetch from 'node-fetch';

import { transformRequestBody, normalizeReasoningConfig, isPlainObject } from './reasoning-transform.js';
import {
    resolveTargetAuth,
    buildTargetUrl,
    rewriteTargetSuffix,
    resolveWireTarget,
    fetchWithSafeRedirects,
    redactSecrets,
} from './target-resolver.js';
import { normalizeProtocolConfig, stDialectForSource, effectiveWireProtocol } from './protocols/index.js';
import { decodeNativeRequest } from './protocols/request-decoders.js';
import { encodeWireRequest } from './protocols/request-encoders.js';
import { translateWireResponse, encodeStResponse, encodeErrorResponse } from './protocols/response-translator.js';
import { SseTranslator, encodeSseFromResponse } from './protocols/sse-translator.js';

export const MAX_PENDING_TOKENS = 1024;

const HOP_BY_HOP_OR_AUTH = new Set([
    'host',
    'connection',
    'content-length',
    'transfer-encoding',
    'keep-alive',
    'upgrade',
    'te',
    'trailer',
    'proxy-authorization',
    'proxy-connection',
    'accept-encoding',
    'authorization',
    'x-api-key',
    'api-key',
    'x-goog-api-key',
    'cookie',
    'origin',
    'referer',
    'x-csrf-token',
]);

/**
 * @param {string | undefined} a
 * @param {string | undefined} b
 */
function safeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    if (left.length !== right.length) return false;
    try {
        return crypto.timingSafeEqual(left, right);
    } catch {
        return false;
    }
}

/**
 * Verify that the auth credential SillyTavern attached matches the token.
 * @param {string} source
 * @param {string} token
 * @param {http.IncomingMessage} req
 * @param {URL} url
 */
function credentialMatches(source, token, req, url) {
    if (source === 'claude') {
        const header = req.headers['x-api-key'];
        return typeof header === 'string' && safeEqual(header.trim(), token);
    }
    if (source === 'makersuite') {
        return safeEqual(url.searchParams.get('key') || '', token);
    }
    const authorization = req.headers['authorization'];
    if (typeof authorization !== 'string') return false;
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    return match ? safeEqual(match[1], token) : false;
}

/**
 * @param {http.IncomingHttpHeaders} incoming
 * @param {Record<string, string>} resolved
 * @returns {Record<string, string>}
 */
function buildForwardHeaders(incoming, resolved) {
    /** @type {Record<string, string>} */
    const out = {};
    for (const [name, value] of Object.entries(incoming)) {
        const lower = name.toLowerCase();
        if (HOP_BY_HOP_OR_AUTH.has(lower)) continue;
        if (typeof value !== 'string') continue;
        out[name] = value;
    }
    out['content-type'] = 'application/json';
    for (const [name, value] of Object.entries(resolved || {})) {
        // Remove case-insensitive duplicates before overlaying resolved headers.
        for (const existing of Object.keys(out)) {
            if (existing.toLowerCase() === name.toLowerCase() && existing !== name) {
                delete out[existing];
            }
        }
        out[name] = value;
    }
    return out;
}

/**
 * @param {http.IncomingMessage} req
 * @param {number} limit
 * @returns {Promise<string>}
 */
function readRequestBody(req, limit) {
    return new Promise((resolve, reject) => {
        /** @type {Buffer[]} */
        const chunks = [];
        let size = 0;
        let settled = false;
        const fail = (error) => {
            if (settled) return;
            settled = true;
            reject(error);
        };
        req.on('data', (chunk) => {
            if (settled) return;
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            size += buffer.length;
            if (size > limit) {
                const error = new Error('Request body too large');
                // @ts-ignore
                error.statusCode = 413;
                fail(error);
                req.resume();
                return;
            }
            chunks.push(buffer);
        });
        req.on('end', () => {
            if (settled) return;
            settled = true;
            resolve(Buffer.concat(chunks).toString('utf8'));
        });
        req.on('error', fail);
        req.on('aborted', () => {
            const error = new Error('Client aborted');
            // @ts-ignore
            error.aborted = true;
            fail(error);
        });
    });
}

/**
 * Extract a human-readable error message from an upstream error payload.
 * @param {any} value
 * @returns {string}
 */
function extractUpstreamErrorMessage(value) {
    if (!isPlainObject(value)) return '';
    if (typeof value.error === 'string') return value.error;
    if (isPlainObject(value.error)) {
        return String(value.error.message || value.error.type || value.error.code || '');
    }
    if (typeof value.message === 'string') return value.message;
    if (isPlainObject(value.response) && isPlainObject(value.response.error)) {
        return String(value.response.error.message || value.response.error.type || '');
    }
    return '';
}

export class LoopbackRelay {
    /**
     * @param {object} [options]
     * @param {number} [options.ttlMs]
     * @param {number} [options.sweepIntervalMs]
     * @param {typeof fetch} [options.fetchImpl]
     * @param {typeof transformRequestBody} [options.transform]
     * @param {typeof resolveTargetAuth} [options.resolveTargetAuth]
     * @param {{ debug?: Function, warn?: Function, error?: Function, info?: Function }} [options.logger]
     * @param {number} [options.maxBodyBytes]
     */
    constructor(options = {}) {
        this.ttlMs = Number.isFinite(options.ttlMs) ? Number(options.ttlMs) : 60_000;
        this.sweepIntervalMs = Number.isFinite(options.sweepIntervalMs) ? Number(options.sweepIntervalMs) : 10_000;
        this.fetchImpl = options.fetchImpl ?? fetch;
        this.transform = options.transform ?? transformRequestBody;
        this.resolveTargetAuth = options.resolveTargetAuth ?? resolveTargetAuth;
        this.logger = options.logger ?? console;
        this.maxBodyBytes = Number.isFinite(options.maxBodyBytes) ? Number(options.maxBodyBytes) : 200 * 1024 * 1024;

        /** @type {http.Server | null} */
        this._server = null;
        /** @type {Map<string, any>} */
        this._tokens = new Map();
        /** @type {NodeJS.Timeout | null} */
        this._sweepTimer = null;
        /** @type {string} */
        this._baseUrl = '';
        /** @type {Promise<string> | null} */
        this._starting = null;
        /** @type {Set<AbortController>} */
        this._activeControllers = new Set();
    }

    get baseUrl() {
        if (!this._baseUrl) throw new Error('Loopback relay has not been started.');
        return this._baseUrl;
    }

    get port() {
        if (!this._server) return 0;
        const address = this._server.address();
        return typeof address === 'object' && address ? address.port : 0;
    }

    get pendingTokenCount() {
        return this._tokens.size;
    }

    /**
     * Start listening on an ephemeral 127.0.0.1 port. Idempotent.
     * @returns {Promise<string>} base URL
     */
    async start() {
        if (this._server) return this._baseUrl;
        if (this._starting) return this._starting;

        this._starting = new Promise((resolve, reject) => {
            const server = http.createServer((req, res) => {
                this._handle(req, res).catch((error) => {
                    const message = error instanceof Error ? error.message : String(error);
                    this.logger?.error?.('[cc-reasoning-endpoints] relay handler failed:', redactSecrets(message, {}));
                    if (!res.headersSent) {
                        res.writeHead(500, { 'content-type': 'application/json' });
                        res.end(JSON.stringify({ error: { message: 'Relay internal error', type: 'relay_error' } }));
                    } else if (!res.writableEnded) {
                        res.end();
                    }
                });
            });

            const onError = (error) => {
                reject(error);
            };
            server.once('error', onError);
            server.listen(0, '127.0.0.1', () => {
                server.removeListener('error', onError);
                const address = server.address();
                const port = typeof address === 'object' && address ? address.port : 0;
                this._server = server;
                this._baseUrl = `http://127.0.0.1:${port}`;
                this._sweepTimer = setInterval(() => this.sweep(), this.sweepIntervalMs);
                this._sweepTimer.unref?.();
                resolve(this._baseUrl);
            });
        }).finally(() => {
            this._starting = null;
        });

        return this._starting;
    }

    /**
     * Register an ephemeral target and mint a single-use 192-bit token.
     * @param {object} params
     * @param {string} params.source
     * @param {string} params.model
     * @param {Record<string, any>} params.reasoning
     * @param {Record<string, any>} params.endpoint
     * @param {Record<string, any>} [params.protocol]
     * @param {Record<string, any>} params.requestBody
     * @param {any} params.user
     * @param {boolean} [params.debug]
     * @returns {Promise<{ token: string, url: string, expiresAt: number }>}
     */
    async register({ source, model = '', reasoning = {}, endpoint = {}, protocol = {}, requestBody = {}, user, debug = false }) {
        await this.start();
        this.sweep();
        if (this._tokens.size >= MAX_PENDING_TOKENS) {
            const error = new Error('Too many pending relay tokens');
            // @ts-ignore
            error.statusCode = 503;
            throw error;
        }
        const target = await this.resolveTargetAuth({
            sourceId: source,
            model,
            endpoint,
            requestBody,
            user,
            protocol,
        });
        this.sweep();
        if (this._tokens.size >= MAX_PENDING_TOKENS) {
            const error = new Error('Too many pending relay tokens');
            // @ts-ignore
            error.statusCode = 503;
            throw error;
        }

        const token = crypto.randomBytes(24).toString('base64url');
        const now = Date.now();
        const record = {
            token,
            source,
            model,
            reasoning: isPlainObject(reasoning) ? reasoning : {},
            protocol: normalizeProtocolConfig(protocol),
            target,
            user,
            debug: Boolean(debug),
            apiVersion: isPlainObject(requestBody) && typeof requestBody.gemini_api_version === 'string'
                ? requestBody.gemini_api_version
                : '',
            createdAt: now,
            expiresAt: now + this.ttlMs,
        };
        this._tokens.set(token, record);
        return { token, url: `${this._baseUrl}/${token}`, expiresAt: record.expiresAt };
    }

    /**
     * Immediately drop an unconsumed token (e.g. when /generate fails before
     * the native router reaches the relay).
     * @param {string} token
     * @returns {boolean} whether a token was removed
     */
    revoke(token) {
        if (typeof token !== 'string' || !token) return false;
        return this._tokens.delete(token);
    }

    /**
     * @param {Record<string, any> | null | undefined} record
     * @param {string} text
     */
    _redact(record, text) {
        return redactSecrets(String(text), {
            user: record?.user,
            extraSecrets: Array.isArray(record?.target?.secretValues) ? record.target.secretValues : [],
            authHeaderName: record?.target?.authHeaderName || null,
            secretHeaderNames: Array.isArray(record?.target?.secretHeaderNames) ? record.target.secretHeaderNames : [],
        });
    }

    /**
     * Remove expired tokens.
     * @param {number} [now]
     * @returns {number} removed count
     */
    sweep(now = Date.now()) {
        let removed = 0;
        for (const [token, record] of this._tokens) {
            if (record.expiresAt <= now) {
                this._tokens.delete(token);
                removed++;
            }
        }
        return removed;
    }

    /**
     * Atomically verify path token + auth credential and consume the token.
     * @param {string} token
     * @param {http.IncomingMessage} req
     * @param {URL} url
     */
    _claim(token, req, url) {
        const record = this._tokens.get(token);
        if (!record) return null;
        if (record.expiresAt <= Date.now()) {
            this._tokens.delete(token);
            return null;
        }
        if (!credentialMatches(record.source, token, req, url)) {
            return null;
        }
        // Single-threaded check-and-delete: first valid request wins, replays get 403.
        if (!this._tokens.delete(token)) return null;
        return record;
    }

    /**
     * @param {http.ServerResponse} res
     * @param {number} status
     * @param {string} message
     * @param {string} type
     */
    _sendJsonError(res, status, message, type = 'relay_error') {
        if (res.headersSent) {
            if (!res.writableEnded) res.end();
            return;
        }
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message, type } }));
    }

    /**
     * @param {http.ServerResponse} res
     * @param {number} status
     * @param {Record<string, any>} body
     */
    _sendProtocolError(res, status, body) {
        if (res.headersSent) {
            if (!res.writableEnded) res.end();
            return;
        }
        const safeStatus = Number.isInteger(status) && status >= 400 && status < 600 ? status : 502;
        res.writeHead(safeStatus, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
    }

    /**
     * Hub-and-Spoke hop: decode the ST-native body into the canonical IR,
     * encode it for the selected upstream wire protocol, translate the
     * upstream JSON/SSE response back into the SillyTavern return dialect.
     *
     * @param {any} params
     */
    async _handleProtocolHop({ req, res, url, suffixPath, parsedBody, record, model, protocolConfig }) {
        const sourceId = record.source;
        const dialect = stDialectForSource(sourceId);
        /** @type {string[]} */
        const warnings = [];
        const incomingStream = Boolean(parsedBody.stream)
            || /:streamGenerateContent/.test(suffixPath)
            || url.searchParams.get('alt') === 'sse';

        let wireBody;
        let effectiveProtocol;
        try {
            const effectiveProtocolMode = effectiveWireProtocol(sourceId, protocolConfig);
            effectiveProtocol = effectiveProtocolMode;
            const reasoningConfig = normalizeReasoningConfig(record.reasoning);
            // 1. Decode the raw ST-native body into the canonical IR.
            const ir = decodeNativeRequest(parsedBody, { sourceId, model, stream: incomingStream, warnings });
            // 2. Drop ST-native reasoning before encoding when bypass is enabled.
            if (reasoningConfig.enabled && reasoningConfig.bypassNativeReasoning) {
                ir.reasoning = null;
            }
            // 3. Encode the final wire body.
            const encoded = encodeWireRequest(effectiveProtocol, ir, {
                sourceId,
                model,
                stream: incomingStream,
                protocol: protocolConfig,
                reasoningConfig: record.reasoning,
            });
            warnings.push(...encoded.warnings);
            // 4. Apply reasoning schemas + custom merge/exclude directly to the
            //    final wire JSON so they are never silently discarded.
            const transformedWire = this.transform(encoded.body, record.reasoning, {
                source: sourceId,
                model,
                wireProtocol: effectiveProtocol,
            });
            warnings.push(...(Array.isArray(transformedWire.warnings) ? transformedWire.warnings : []));
            wireBody = transformedWire.body;
        } catch (error) {
            this._sendJsonError(res, 400, this._redact(record, `Wire protocol encoding failed: ${error instanceof Error ? error.message : String(error)}`), 'relay_protocol');
            return;
        }

        let wireTarget;
        try {
            wireTarget = resolveWireTarget({
                sourceId,
                model,
                stream: incomingStream,
                protocol: protocolConfig,
                target: record.target,
                apiVersion: record.apiVersion || '',
            });
        } catch (error) {
            this._sendJsonError(res, 502, this._redact(record, error instanceof Error ? error.message : 'Failed to resolve wire target'), 'relay_target');
            return;
        }
        if (!wireTarget) {
            this._sendJsonError(res, 502, 'Failed to resolve wire target', 'relay_target');
            return;
        }
        warnings.push(...wireTarget.warnings);
        if (record.debug && warnings.length > 0) {
            this.logger?.warn?.(`[cc-reasoning-endpoints] ${sourceId}/${model} [${protocolConfig.mode}]: ${this._redact(record, warnings.join(' | '))}`);
        }

        // Build outbound headers cleanly for the protocol hop: never forward
        // provider-specific incoming headers (anthropic-version, anthropic-beta,
        // x-stainless-*, etc.) from SillyTavern's native request.
        const headers = {
            'content-type': 'application/json',
            accept: incomingStream ? 'text/event-stream' : 'application/json',
            ...wireTarget.headers,
        };
        const controller = new AbortController();
        this._activeControllers.add(controller);
        let clientGone = false;
        const abortUpstream = () => {
            if (clientGone) return;
            clientGone = true;
            controller.abort();
        };
        const onResClose = () => {
            if (!res.writableEnded) abortUpstream();
        };
        req.on('aborted', abortUpstream);
        res.on('close', onResClose);

        const translateContext = {
            sourceId,
            dialect,
            wireProtocol: protocolConfig.mode,
            protocol: protocolConfig,
            model,
            warnings,
            redact: (/** @type {string} */ text) => this._redact(record, text),
        };

        try {
            const allowCrossOriginRedirects = !(record.target.auth?.keyPresent || record.target.hasCustomHeaders);
            const upstream = await fetchWithSafeRedirects(this.fetchImpl, wireTarget.url, {
                method: 'POST',
                headers,
                body: JSON.stringify(wireBody),
                signal: controller.signal,
            }, { allowCrossOriginRedirects });

            const contentType = String(upstream.headers.get('content-type') || '');

            if (!upstream.ok) {
                let detail = '';
                try {
                    const rawText = await upstream.text();
                    try {
                        const parsed = JSON.parse(rawText);
                        detail = extractUpstreamErrorMessage(parsed) || rawText;
                    } catch {
                        detail = rawText;
                    }
                } catch {
                    // body text unavailable
                }
                const message = this._redact(
                    record,
                    String(detail || `Upstream returned ${upstream.status}`).replace(/\s+/g, ' ').trim().slice(0, 2000),
                );
                this._sendProtocolError(res, upstream.status, encodeErrorResponse(dialect, message, upstream.status));
                return;
            }

            const isSse = contentType.includes('text/event-stream');

            if (incomingStream) {
                if (isSse && upstream.body) {
                    res.statusCode = upstream.status || 200;
                    res.setHeader('content-type', 'text/event-stream; charset=utf-8');
                    res.setHeader('cache-control', 'no-store');
                    res.setHeader('connection', 'keep-alive');
                    if (typeof res.flushHeaders === 'function') res.flushHeaders();
                    const translator = new SseTranslator(translateContext);
                    try {
                        for await (const chunk of upstream.body) {
                            if (clientGone) break;
                            // Pass raw Buffer/Uint8Array chunks straight through;
                            // SseTranslator decodes incrementally with StringDecoder.
                            const output = translator.push(chunk);
                            if (output) res.write(output);
                        }
                        if (!clientGone) {
                            const tail = translator.finish();
                            if (tail) res.write(tail);
                            res.end();
                        } else if (!res.writableEnded) {
                            res.end();
                        }
                    } catch (error) {
                        if (!clientGone && !res.writableEnded) {
                            try {
                                const message = this._redact(
                                    record,
                                    error instanceof Error && error.message ? error.message : 'Upstream stream error',
                                );
                                const errorFrame = translator.pushError(message);
                                if (errorFrame) res.write(errorFrame);
                            } catch {
                                // ignored
                            }
                            res.end();
                        }
                        if (record.debug && !clientGone) {
                            this.logger?.warn?.('[cc-reasoning-endpoints] protocol stream ended with error:', this._redact(record, error instanceof Error ? error.message : String(error)));
                        }
                    }
                    return;
                }
                // Upstream ignored stream:true and replied with plain JSON:
                // synthesize a valid ST-dialect SSE stream from it.
                let json;
                try {
                    json = await upstream.json();
                } catch {
                    this._sendProtocolError(res, 502, encodeErrorResponse(dialect, 'Upstream returned an invalid JSON response', 502));
                    return;
                }
                const responseIR = translateWireResponse(protocolConfig.mode, json, { sourceId, model, warnings });
                const sseText = encodeSseFromResponse(responseIR, translateContext);
                res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' });
                res.end(sseText);
                return;
            }

            if (isSse) {
                this._sendProtocolError(
                    res,
                    502,
                    encodeErrorResponse(dialect, 'Upstream returned a streaming response for a non-streaming request.', 502),
                );
                return;
            }

            let json;
            try {
                json = await upstream.json();
            } catch {
                this._sendProtocolError(res, 502, encodeErrorResponse(dialect, 'Upstream returned an invalid JSON response', 502));
                return;
            }
            const responseIR = translateWireResponse(protocolConfig.mode, json, { sourceId, model, warnings });
            const stResponse = encodeStResponse(dialect, responseIR, translateContext);
            res.writeHead(upstream.status || 200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
            res.end(JSON.stringify(stResponse));
        } catch (error) {
            if (clientGone || /** @type {any} */ (error)?.name === 'AbortError') {
                if (!res.writableEnded) res.end();
                return;
            }
            this.logger?.warn?.('[cc-reasoning-endpoints] relay protocol request failed:', this._redact(record, error instanceof Error ? error.message : String(error)));
            this._sendProtocolError(res, 502, encodeErrorResponse(dialect, 'Relay upstream request failed', 'relay_upstream'));
        } finally {
            this._activeControllers.delete(controller);
            req.removeListener('aborted', abortUpstream);
            res.removeListener('close', onResClose);
        }
    }

    /**
     * @param {http.IncomingMessage} req
     * @param {http.ServerResponse} res
     */
    async _handle(req, res) {
        if (req.method !== 'POST') {
            this._sendJsonError(res, 405, 'Method Not Allowed', 'relay_method');
            return;
        }

        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const match = /^\/([^/]+)(\/.*)?$/.exec(url.pathname || '/');
        let token = '';
        try {
            token = match?.[1] ? decodeURIComponent(match[1]) : '';
        } catch {
            // Malformed percent-encoding: uniform 403, never a 500.
            this._sendJsonError(res, 403, 'Forbidden', 'relay_forbidden');
            return;
        }
        const suffixPath = match?.[2] || '/';

        const record = token ? this._claim(token, req, url) : null;
        if (!record) {
            // Unknown, expired, replayed or wrong credential: uniform 403.
            this._sendJsonError(res, 403, 'Forbidden', 'relay_forbidden');
            return;
        }

        /** @type {string} */
        let rawBody;
        try {
            rawBody = await readRequestBody(req, this.maxBodyBytes);
        } catch (error) {
            const status = /** @type {any} */ (error)?.statusCode === 413 ? 413 : 400;
            this._sendJsonError(res, status, error instanceof Error ? error.message : 'Invalid request body', 'relay_body');
            return;
        }

        let parsedBody;
        try {
            parsedBody = rawBody.trim() ? JSON.parse(rawBody) : {};
        } catch {
            this._sendJsonError(res, 400, 'Request body is not valid JSON', 'relay_body');
            return;
        }
        if (!isPlainObject(parsedBody)) {
            this._sendJsonError(res, 400, 'Request body must be a JSON object', 'relay_body');
            return;
        }

        const model = typeof parsedBody.model === 'string' && parsedBody.model ? parsedBody.model : record.model;

        const protocolConfig = normalizeProtocolConfig(record.protocol);
        if (protocolConfig.mode !== 'native') {
            await this._handleProtocolHop({
                req,
                res,
                url,
                suffixPath,
                parsedBody,
                record,
                model,
                protocolConfig,
            });
            return;
        }

        let transformed;
        try {
            transformed = this.transform(parsedBody, record.reasoning, { source: record.source, model });
        } catch (error) {
            this._sendJsonError(res, 400, this._redact(record, error instanceof Error ? error.message : 'Request transform failed'), 'relay_transform');
            return;
        }

        if (record.debug && transformed.warnings.length > 0) {
            this.logger?.warn?.(`[cc-reasoning-endpoints] ${record.source}/${model}: ${this._redact(record, transformed.warnings.join(' | '))}`);
        }

        let finalUrl;
        try {
            const incomingQuery = new URLSearchParams(url.search);
            // SillyTavern repeats the relay token as ?key=<token> for Gemini sources.
            incomingQuery.delete('key');
            finalUrl = buildTargetUrl({
                baseUrl: record.target.baseUrl,
                pathMode: record.target.pathMode,
                suffixPath: rewriteTargetSuffix(record.target, suffixPath),
                incomingQuery,
                authQuery: record.target.query,
            });
        } catch (error) {
            this._sendJsonError(res, 502, this._redact(record, error instanceof Error ? error.message : 'Failed to build target URL'), 'relay_target');
            return;
        }

        const headers = buildForwardHeaders(req.headers, record.target.headers);
        const controller = new AbortController();
        this._activeControllers.add(controller);
        let clientGone = false;
        const abortUpstream = () => {
            if (clientGone) return;
            clientGone = true;
            controller.abort();
        };
        const onResClose = () => {
            if (!res.writableEnded) abortUpstream();
        };
        req.on('aborted', abortUpstream);
        res.on('close', onResClose);

        try {
            const allowCrossOriginRedirects = !(record.target.auth?.keyPresent || record.target.hasCustomHeaders);
            const upstream = await fetchWithSafeRedirects(this.fetchImpl, finalUrl, {
                method: 'POST',
                headers,
                body: JSON.stringify(transformed.body),
                signal: controller.signal,
            }, { allowCrossOriginRedirects });

            res.statusCode = upstream.status;
            const contentType = upstream.headers.get('content-type');
            if (contentType) res.setHeader('content-type', contentType);
            res.setHeader('cache-control', 'no-store');

            if (upstream.body) {
                try {
                    await pipeline(upstream.body, res);
                } catch (error) {
                    if (!clientGone && !res.writableEnded) {
                        res.end();
                    }
                    if (record.debug && !clientGone) {
                        this.logger?.warn?.('[cc-reasoning-endpoints] relay stream ended with error:', this._redact(record, error instanceof Error ? error.message : String(error)));
                    }
                }
            } else if (!res.writableEnded) {
                res.end();
            }
        } catch (error) {
            if (clientGone || /** @type {any} */ (error)?.name === 'AbortError') {
                if (!res.writableEnded) res.end();
                return;
            }
            this.logger?.warn?.('[cc-reasoning-endpoints] relay upstream request failed:', this._redact(record, error instanceof Error ? error.message : String(error)));
            this._sendJsonError(res, 502, 'Relay upstream request failed', 'relay_upstream');
        } finally {
            this._activeControllers.delete(controller);
            req.removeListener('aborted', abortUpstream);
            res.removeListener('close', onResClose);
        }
    }

    /**
     * Close the server, timer and any in-flight upstream requests. Idempotent.
     */
    async close() {
        if (this._sweepTimer) {
            clearInterval(this._sweepTimer);
            this._sweepTimer = null;
        }
        for (const controller of this._activeControllers) {
            try {
                controller.abort();
            } catch {
                // ignored
            }
        }
        this._activeControllers.clear();
        this._tokens.clear();

        const server = this._server;
        this._server = null;
        this._baseUrl = '';
        if (!server) return;

        await new Promise((resolve) => {
            server.close(() => resolve(undefined));
            // Node >= 18.2: drop keep-alive sockets so close() resolves promptly.
            if (typeof server.closeAllConnections === 'function') {
                server.closeAllConnections();
            }
        });
    }
}
