/**
 * Streaming wire translation.
 *
 *   upstream SSE bytes -> SseFrameBuffer -> per-wire-protocol canonical events
 *     -> ST SSE dialect encoder (with reasoning delivery adapter)
 *
 * Unknown SSE event types and unknown delta types are ignored gracefully and
 * can never throw or stall the stream.
 */

import { StringDecoder } from 'node:string_decoder';
import {
    isPlainObject,
    asString,
    normalizeStopReason,
    safeParseJsonObject,
    stringifyArguments,
    createUsageIR,
} from './canonical-ir.js';
import { resolveReasoningDelivery } from './index.js';

// ---------------------------------------------------------------------------
// SSE frame buffer
// ---------------------------------------------------------------------------

export const MAX_SSE_BUFFER_CHARS = 16 * 1024 * 1024;

/**
 * Incremental SSE frame parser. Handles `\n\n` / `\r\n\r\n` / `\r\r` boundaries,
 * named `event:` lines, multi-line `data:` payloads and `[DONE]` sentinels.
 * The internal buffer is capped so a malformed upstream can never grow memory
 * without bound.
 */
export class SseFrameBuffer {
    /** @param {{ maxBufferChars?: number }} [options] */
    constructor(options = {}) {
        this.buffer = '';
        this.maxBufferChars = Number.isFinite(options?.maxBufferChars) && Number(options.maxBufferChars) > 0
            ? Number(options.maxBufferChars)
            : MAX_SSE_BUFFER_CHARS;
    }

    /**
     * @param {string} chunk
     * @returns {{ event: string | null, data: string }[]}
     */
    push(chunk) {
        this.buffer += String(chunk ?? '');
        // Normalise CRLF first so a CRLF split across chunks is still one line
        // break, then convert lone CR line endings (SSE allows CR, LF or CRLF).
        this.buffer = this.buffer.replace(/\r\n/g, '\n');
        const trailingCr = this.buffer.endsWith('\r');
        const scan = trailingCr ? this.buffer.slice(0, -1) : this.buffer;
        this.buffer = scan.replace(/\r/g, '\n') + (trailingCr ? '\r' : '');
        const frames = [];
        let index = this.buffer.indexOf('\n\n');
        while (index !== -1) {
            const raw = this.buffer.slice(0, index);
            this.buffer = this.buffer.slice(index + 2);
            const frame = parseSseBlock(raw);
            if (frame) frames.push(frame);
            index = this.buffer.indexOf('\n\n');
        }
        if (this.buffer.length > this.maxBufferChars) {
            this.buffer = this.buffer.slice(-this.maxBufferChars);
        }
        return frames;
    }

    /**
     * @returns {{ event: string | null, data: string }[]}
     */
    flush() {
        const remaining = this.buffer.trim();
        this.buffer = '';
        const frame = remaining ? parseSseBlock(remaining) : null;
        return frame ? [frame] : [];
    }
}

/**
 * @param {string} block
 * @returns {{ event: string | null, data: string } | null}
 */
export function parseSseBlock(block) {
    if (typeof block !== 'string' || !block.trim()) return null;
    /** @type {string | null} */
    let event = null;
    /** @type {string[]} */
    const dataLines = [];
    for (const line of block.split('\n')) {
        if (!line || line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'event') event = value.trim() || null;
        else if (field === 'data') dataLines.push(value);
    }
    if (dataLines.length === 0 && !event) return null;
    return { event, data: dataLines.join('\n') };
}

/**
 * @param {string} data
 * @returns {any}
 */
function tryParseJson(data) {
    if (typeof data !== 'string' || !data.trim()) return null;
    try {
        return JSON.parse(data);
    } catch {
        return null;
    }
}

/**
 * @param {any} parsed
 * @returns {string}
 */
function extractErrorMessage(parsed) {
    if (!isPlainObject(parsed)) return 'Upstream error';
    if (typeof parsed.error === 'string') return parsed.error;
    if (isPlainObject(parsed.error)) {
        if (typeof parsed.error.message === 'string' && parsed.error.message) return parsed.error.message;
        if (typeof parsed.error.type === 'string' && parsed.error.type) return parsed.error.type;
        if (typeof parsed.error.code === 'string' && parsed.error.code) return parsed.error.code;
    }
    if (typeof parsed.message === 'string' && parsed.message) return parsed.message;
    if (isPlainObject(parsed.response) && typeof parsed.response.error === 'string') return parsed.response.error;
    if (isPlainObject(parsed.response) && isPlainObject(parsed.response.error) && typeof parsed.response.error.message === 'string') {
        return parsed.response.error.message;
    }
    return 'Upstream error';
}

// ---------------------------------------------------------------------------
// Shared content helpers
// ---------------------------------------------------------------------------

/**
 * @param {any} item
 * @returns {string}
 */
function nestedThinkingText(item) {
    if (!isPlainObject(item)) return '';
    if (typeof item.thinking === 'string') return item.thinking;
    if (typeof item.text === 'string') return item.text;
    const nested = item.thinking ?? item.reasoning;
    if (typeof nested === 'string') return nested;
    if (Array.isArray(nested)) {
        return nested
            .map(part => (typeof part === 'string' ? part : (isPlainObject(part) && typeof part.text === 'string' ? part.text : '')))
            .filter(Boolean)
            .join('');
    }
    if (isPlainObject(nested) && typeof nested.text === 'string') return nested.text;
    return '';
}

/**
 * @param {any} content
 * @param {any[]} events
 */
function pushMistralContentEvents(content, events) {
    if (typeof content === 'string') {
        if (content) events.push({ type: 'text', text: content });
        return;
    }
    if (Array.isArray(content)) {
        for (const item of content) {
            if (typeof item === 'string') {
                if (item) events.push({ type: 'text', text: item });
                continue;
            }
            if (!isPlainObject(item)) continue;
            const type = typeof item.type === 'string' ? item.type : '';
            if (type === 'thinking' || type === 'reasoning') {
                const text = nestedThinkingText(item);
                if (text) events.push({ type: 'thinking', text });
            } else if (typeof item.text === 'string' && item.text) {
                events.push({ type: 'text', text: item.text });
            } else if (typeof item.content === 'string' && item.content) {
                events.push({ type: 'text', text: item.content });
            }
        }
        return;
    }
    if (isPlainObject(content)) {
        if (content.type === 'thinking' || content.type === 'reasoning') {
            const text = nestedThinkingText(content);
            if (text) events.push({ type: 'thinking', text });
            return;
        }
        if (typeof content.text === 'string' && content.text) events.push({ type: 'text', text: content.text });
        else if (typeof content.content === 'string' && content.content) events.push({ type: 'text', text: content.content });
    }
}

/**
 * @param {any} content
 * @param {any[]} events
 */
function pushOpenAIContentEvents(content, events) {
    if (typeof content === 'string') {
        if (content) events.push({ type: 'text', text: content });
        return;
    }
    if (!Array.isArray(content)) return;
    for (const item of content) {
        if (typeof item === 'string') {
            if (item) events.push({ type: 'text', text: item });
            continue;
        }
        if (!isPlainObject(item)) continue;
        const type = typeof item.type === 'string' ? item.type : '';
        if (type === 'thinking' || type === 'reasoning') {
            const text = nestedThinkingText(item);
            if (text) events.push({ type: 'thinking', text });
        } else if (typeof item.text === 'string' && item.text) {
            events.push({ type: 'text', text: item.text });
        }
    }
}

// ---------------------------------------------------------------------------
// Upstream wire protocol -> canonical events
// ---------------------------------------------------------------------------

/**
 * @param {{ wireProtocol: string, context?: any }} options
 * @returns {{ translateFrame: (frame: { event: string | null, data: string }) => any[], flush: () => any[] }}
 */
export function createUpstreamEventTranslator({ wireProtocol, context = {} }) {
    switch (wireProtocol) {
        case 'openai_chat':
            return createOpenAIChatUpstream();
        case 'openai_responses':
            return createOpenAIResponsesUpstream(context);
        case 'anthropic_messages':
            return createAnthropicUpstream(context);
        case 'gemini_generate':
        case 'vertex_generate':
            return createGeminiUpstream(context);
        case 'google_interactions':
            return createInteractionsUpstream(context);
        case 'mistral_conversations':
            return createMistralUpstream(context);
        default:
            return createOpenAIChatUpstream();
    }
}

function createOpenAIChatUpstream() {
    let finished = false;
    /** @type {string | null} */
    let stopReason = null;
    /** @type {any} */
    let usage = null;
    let sawTool = false;
    /** @type {Set<number>} */
    const startedTools = new Set();

    function finish() {
        if (finished) return [];
        finished = true;
        return [{ type: 'finish', stopReason: stopReason || (sawTool ? 'tool_calls' : 'stop'), usage }];
    }

    return {
        translateFrame(frame) {
            /** @type {any[]} */
            const events = [];
            if (frame.data === '[DONE]') {
                events.push(...finish());
                return events;
            }
            const parsed = tryParseJson(frame.data);
            if (!isPlainObject(parsed)) return events;
            if (parsed.error) {
                events.push({ type: 'error', message: extractErrorMessage(parsed) });
                finished = true;
                return events;
            }
            if (isPlainObject(parsed.usage)) {
                usage = parsed.usage;
                events.push({ type: 'usage', usage });
            }
            const choice = Array.isArray(parsed.choices) ? parsed.choices[0] : null;
            if (!isPlainObject(choice)) return events;
            const delta = isPlainObject(choice.delta)
                ? choice.delta
                : (isPlainObject(choice.message) ? choice.message : {});

            const reasoning = typeof delta.reasoning_content === 'string' && delta.reasoning_content
                ? delta.reasoning_content
                : (typeof delta.reasoning === 'string' && delta.reasoning ? delta.reasoning : '');
            if (reasoning) events.push({ type: 'thinking', text: reasoning });
            pushOpenAIContentEvents(delta.content, events);

            for (const toolCall of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
                if (!isPlainObject(toolCall)) continue;
                const index = Number.isInteger(toolCall.index) ? toolCall.index : 0;
                const fn = isPlainObject(toolCall.function) ? toolCall.function : {};
                const hasIdentity = (typeof toolCall.id === 'string' && toolCall.id.length > 0)
                    || (typeof fn.name === 'string' && fn.name.length > 0);
                if (!startedTools.has(index) && (hasIdentity || typeof fn.arguments === 'string')) {
                    startedTools.add(index);
                    sawTool = true;
                    events.push({
                        type: 'tool_call_start',
                        index,
                        id: asString(toolCall.id, `call_${index}`),
                        name: asString(fn.name, ''),
                    });
                }
                if (typeof fn.arguments === 'string' && fn.arguments.length > 0) {
                    events.push({ type: 'tool_call_args', index, argumentsDelta: fn.arguments });
                }
            }
            if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
                stopReason = normalizeStopReason(choice.finish_reason);
                if (sawTool) stopReason = 'tool_calls';
            }
            return events;
        },
        flush() {
            return finish();
        },
    };
}

function createAnthropicUpstream() {
    let finished = false;
    /** @type {string | null} */
    let stopReason = null;
    /** @type {any} */
    let usage = null;
    let sawTool = false;
    let toolCounter = 0;
    /** @type {Set<number>} */
    const toolBlocks = new Set();
    /** @type {Map<number, number>} Anthropic content_block index -> contiguous 0-based tool index */
    const blockToToolIndex = new Map();

    /**
     * @param {number} blockIndex
     * @returns {number}
     */
    function toolIndexForBlock(blockIndex) {
        const existing = blockToToolIndex.get(blockIndex);
        if (existing !== undefined) return existing;
        const next = toolCounter++;
        blockToToolIndex.set(blockIndex, next);
        return next;
    }

    function finish() {
        if (finished) return [];
        finished = true;
        return [{ type: 'finish', stopReason: stopReason || (sawTool ? 'tool_calls' : 'stop'), usage }];
    }

    return {
        translateFrame(frame) {
            /** @type {any[]} */
            const events = [];
            const parsed = tryParseJson(frame.data);
            if (!isPlainObject(parsed)) return events;
            const type = frame.event || asString(parsed.type, '');
            switch (type) {
                case 'message_start': {
                    const message = isPlainObject(parsed.message) ? parsed.message : {};
                    if (isPlainObject(message.usage)) {
                        usage = { ...(usage || {}), ...message.usage };
                        events.push({ type: 'usage', usage });
                    }
                    if (message.id || message.model) {
                        events.push({ type: 'start', id: asString(message.id), model: asString(message.model) });
                    }
                    break;
                }
                case 'content_block_start': {
                    const index = Number.isInteger(parsed.index) ? parsed.index : 0;
                    const block = isPlainObject(parsed.content_block) ? parsed.content_block : {};
                    if (block.type === 'thinking') {
                        if (typeof block.thinking === 'string' && block.thinking) events.push({ type: 'thinking', text: block.thinking });
                        if (typeof block.signature === 'string' && block.signature) events.push({ type: 'thinking_signature', signature: block.signature });
                    } else if (block.type === 'text') {
                        if (typeof block.text === 'string' && block.text) events.push({ type: 'text', text: block.text });
                    } else if (block.type === 'tool_use') {
                        sawTool = true;
                        toolBlocks.add(index);
                        const toolIndex = toolIndexForBlock(index);
                        events.push({
                            type: 'tool_call_start',
                            index: toolIndex,
                            id: asString(block.id, `toolu_${toolIndex}`),
                            name: asString(block.name, ''),
                        });
                        if (isPlainObject(block.input) && Object.keys(block.input).length > 0) {
                            events.push({ type: 'tool_call_args', index: toolIndex, argumentsDelta: JSON.stringify(block.input) });
                        }
                    }
                    break;
                }
                case 'content_block_delta': {
                    const index = Number.isInteger(parsed.index) ? parsed.index : 0;
                    const delta = isPlainObject(parsed.delta) ? parsed.delta : {};
                    const deltaType = asString(delta.type, '');
                    if (deltaType === 'thinking_delta') {
                        if (typeof delta.thinking === 'string' && delta.thinking) events.push({ type: 'thinking', text: delta.thinking });
                    } else if (deltaType === 'signature_delta') {
                        if (typeof delta.signature === 'string' && delta.signature) events.push({ type: 'thinking_signature', signature: delta.signature });
                    } else if (deltaType === 'text_delta') {
                        if (typeof delta.text === 'string' && delta.text) events.push({ type: 'text', text: delta.text });
                    } else if (deltaType === 'input_json_delta') {
                        if (typeof delta.partial_json === 'string' && delta.partial_json.length > 0) {
                            sawTool = true;
                            const toolIndex = toolIndexForBlock(index);
                            events.push({ type: 'tool_call_args', index: toolIndex, argumentsDelta: delta.partial_json });
                        }
                    } else if (typeof delta.text === 'string' && delta.text) {
                        events.push({ type: 'text', text: delta.text });
                    } else if (typeof delta.thinking === 'string' && delta.thinking) {
                        events.push({ type: 'thinking', text: delta.thinking });
                    }
                    break;
                }
                case 'content_block_stop': {
                    const index = Number.isInteger(parsed.index) ? parsed.index : 0;
                    if (toolBlocks.has(index)) {
                        toolBlocks.delete(index);
                        events.push({ type: 'tool_call_end', index: toolIndexForBlock(index) });
                    }
                    break;
                }
                case 'message_delta': {
                    const delta = isPlainObject(parsed.delta) ? parsed.delta : {};
                    if (typeof delta.stop_reason === 'string' && delta.stop_reason) {
                        stopReason = normalizeStopReason(delta.stop_reason);
                    }
                    if (isPlainObject(parsed.usage)) {
                        usage = { ...(usage || {}), ...parsed.usage };
                        events.push({ type: 'usage', usage });
                    }
                    break;
                }
                case 'message_stop': {
                    events.push(...finish());
                    break;
                }
                case 'error': {
                    events.push({ type: 'error', message: extractErrorMessage(parsed) });
                    finished = true;
                    break;
                }
                default:
                    // ping, unknown event types: ignored.
                    break;
            }
            return events;
        },
        flush() {
            return finish();
        },
    };
}

function createGeminiUpstream() {
    let finished = false;
    /** @type {string | null} */
    let stopReason = null;
    /** @type {any} */
    let usage = null;
    let sawTool = false;
    let toolCounter = 0;

    function finish() {
        if (finished) return [];
        finished = true;
        return [{ type: 'finish', stopReason: stopReason || (sawTool ? 'tool_calls' : 'stop'), usage }];
    }

    return {
        translateFrame(frame) {
            /** @type {any[]} */
            const events = [];
            const parsed = tryParseJson(frame.data);
            if (!isPlainObject(parsed)) return events;
            if (parsed.error) {
                events.push({ type: 'error', message: extractErrorMessage(parsed) });
                finished = true;
                return events;
            }
            if (isPlainObject(parsed.usageMetadata)) {
                usage = parsed.usageMetadata;
                events.push({ type: 'usage', usage });
            }
            const candidate = Array.isArray(parsed.candidates) ? parsed.candidates[0] : null;
            if (!isPlainObject(candidate)) return events;
            const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
            for (const part of parts) {
                if (!isPlainObject(part)) continue;
                const signature = typeof part.thoughtSignature === 'string' && part.thoughtSignature
                    ? part.thoughtSignature
                    : undefined;
                if (part.functionCall && isPlainObject(part.functionCall)) {
                    const name = asString(part.functionCall.name, '');
                    if (!name) continue;
                    sawTool = true;
                    const index = toolCounter++;
                    events.push({
                        type: 'tool_call',
                        index,
                        id: `call_${index}_${name.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
                        name,
                        arguments: part.functionCall.args ?? part.functionCall.arguments ?? {},
                        ...(signature ? { signature } : {}),
                    });
                    continue;
                }
                if (part.thought === true) {
                    if (typeof part.text === 'string' && part.text) {
                        events.push({ type: 'thinking', text: part.text, ...(signature ? { signature } : {}) });
                    }
                    if (signature) events.push({ type: 'thinking_signature', signature });
                    continue;
                }
                if (typeof part.text === 'string' && part.text) {
                    events.push({ type: 'text', text: part.text, ...(signature ? { signature } : {}) });
                    continue;
                }
                if (signature) events.push({ type: 'thinking_signature', signature });
                if (part.inlineData && typeof part.inlineData.data === 'string') {
                    events.push({
                        type: 'image',
                        mediaType: asString(part.inlineData.mimeType || part.inlineData.mime_type, 'image/png'),
                        data: part.inlineData.data,
                    });
                }
            }
            if (typeof candidate.finishReason === 'string' && candidate.finishReason) {
                stopReason = normalizeStopReason(candidate.finishReason);
                if (sawTool) stopReason = 'tool_calls';
            }
            return events;
        },
        flush() {
            return finish();
        },
    };
}

function createInteractionsUpstream() {
    let finished = false;
    /** @type {string | null} */
    let stopReason = null;
    /** @type {any} */
    let usage = null;
    let sawTool = false;
    let toolCounter = 0;
    /** @type {Map<number | string, number>} */
    const stepTools = new Map();

    /**
     * @param {any} parsed
     * @param {Record<string, any>} [step]
     * @returns {number}
     */
    function resolveStepKey(parsed, step = {}) {
        if (Number.isInteger(parsed.index)) return parsed.index;
        if (Number.isInteger(parsed.step_index)) return parsed.step_index;
        if (Number.isInteger(step.index)) return step.index;
        return 0;
    }

    function finish() {
        if (finished) return [];
        finished = true;
        return [{ type: 'finish', stopReason: stopReason || (sawTool ? 'tool_calls' : 'stop'), usage }];
    }

    return {
        translateFrame(frame) {
            /** @type {any[]} */
            const events = [];
            const parsed = tryParseJson(frame.data);
            if (!isPlainObject(parsed)) return events;
            const type = frame.event || asString(parsed.event_type, '') || asString(parsed.type, '');
            switch (type) {
                case 'interaction.created': {
                    const interaction = isPlainObject(parsed.interaction) ? parsed.interaction : parsed;
                    events.push({ type: 'start', id: asString(interaction.id), model: asString(interaction.model) });
                    break;
                }
                case 'interaction.status_update': {
                    break;
                }
                case 'step.start': {
                    const nested = isPlainObject(parsed.data) && isPlainObject(parsed.data.step) ? parsed.data.step : null;
                    const step = isPlainObject(parsed.step) ? parsed.step : (nested || {});
                    const stepKey = resolveStepKey(parsed, step);

                    // step.start.step.summary can already contain initial thought chunks.
                    if (Array.isArray(step.summary)) {
                        const summaryText = step.summary
                            .map(part => (isPlainObject(part) && typeof part.text === 'string' ? part.text : (typeof part === 'string' ? part : '')))
                            .join('');
                        if (summaryText) events.push({ type: 'thinking', text: summaryText });
                    } else if (typeof step.summary === 'string' && step.summary) {
                        events.push({ type: 'thinking', text: step.summary });
                    }
                    if (step.type === 'thought') {
                        if (typeof step.text === 'string' && step.text) events.push({ type: 'thinking', text: step.text });
                        if (typeof step.signature === 'string' && step.signature) {
                            events.push({ type: 'thinking_signature', signature: step.signature });
                        }
                    }

                    // step.start.step.content can already contain initial text/image chunks.
                    if (typeof step.content === 'string') {
                        if (step.content) events.push({ type: 'text', text: step.content });
                    } else if (Array.isArray(step.content)) {
                        for (const item of step.content) {
                            if (!isPlainObject(item)) continue;
                            if (item.type === 'text' && typeof item.text === 'string' && item.text) {
                                events.push({ type: 'text', text: item.text });
                            } else if (item.type === 'image' && typeof item.data === 'string') {
                                events.push({
                                    type: 'image',
                                    mediaType: asString(item.mime_type || item.mediaType || item.mimeType, 'image/png'),
                                    data: item.data,
                                });
                            } else if (typeof item.text === 'string' && item.text) {
                                events.push({ type: 'text', text: item.text });
                            }
                        }
                    }

                    if (step.type === 'function_call' && typeof step.name === 'string' && step.name) {
                        sawTool = true;
                        const index = toolCounter++;
                        stepTools.set(stepKey, index);
                        events.push({
                            type: 'tool_call_start',
                            index,
                            id: asString(step.id || step.call_id, `call_${index}`),
                            name: step.name,
                        });
                        if (step.arguments !== undefined) {
                            const argsText = typeof step.arguments === 'string'
                                ? step.arguments
                                : JSON.stringify(step.arguments ?? {});
                            if (argsText && argsText !== '{}') events.push({ type: 'tool_call_args', index, argumentsDelta: argsText });
                        }
                    }
                    break;
                }
                case 'step.delta': {
                    const delta = isPlainObject(parsed.delta)
                        ? parsed.delta
                        : (isPlainObject(parsed.data) && isPlainObject(parsed.data.delta) ? parsed.data.delta : {});
                    const deltaType = asString(delta.type, '');
                    const stepKey = resolveStepKey(parsed);
                    const deltaSignature = typeof delta.signature === 'string' && delta.signature
                        ? delta.signature
                        : (isPlainObject(delta.content) && typeof delta.content.signature === 'string' ? delta.content.signature : '');
                    if (deltaType === 'thought_summary') {
                        const text = isPlainObject(delta.content) && typeof delta.content.text === 'string'
                            ? delta.content.text
                            : (typeof delta.text === 'string' ? delta.text : (typeof delta.content === 'string' ? delta.content : ''));
                        if (text) events.push({ type: 'thinking', text });
                        if (deltaSignature) events.push({ type: 'thinking_signature', signature: deltaSignature });
                    } else if (deltaType === 'thought_signature') {
                        const signature = typeof delta.signature === 'string'
                            ? delta.signature
                            : (isPlainObject(delta.content) && typeof delta.content.signature === 'string' ? delta.content.signature : '');
                        if (signature) events.push({ type: 'thinking_signature', signature });
                    } else if (deltaType === 'text') {
                        const text = typeof delta.text === 'string'
                            ? delta.text
                            : (isPlainObject(delta.content) && typeof delta.content.text === 'string' ? delta.content.text : '');
                        const signature = deltaSignature || (typeof parsed.signature === 'string' ? parsed.signature : '');
                        if (text) {
                            events.push({
                                type: 'text',
                                text,
                                ...(signature ? { signature } : {}),
                            });
                        }
                    } else if (deltaType === 'image') {
                        const data = typeof delta.data === 'string'
                            ? delta.data
                            : (isPlainObject(delta.content) && typeof delta.content.data === 'string' ? delta.content.data : '');
                        if (data) {
                            events.push({
                                type: 'image',
                                mediaType: asString(
                                    delta.mime_type || delta.media_type || (isPlainObject(delta.content) ? delta.content.mime_type : ''),
                                    'image/png',
                                ),
                                data,
                            });
                        }
                    } else if (deltaType === 'arguments_delta') {
                        const args = typeof delta.arguments === 'string'
                            ? delta.arguments
                            : (delta.arguments !== undefined && delta.arguments !== null ? JSON.stringify(delta.arguments) : '');
                        let toolIndex = stepTools.get(stepKey);
                        if (toolIndex === undefined) {
                            toolIndex = toolCounter++;
                            sawTool = true;
                            stepTools.set(stepKey, toolIndex);
                            events.push({
                                type: 'tool_call_start',
                                index: toolIndex,
                                id: `call_${toolIndex}`,
                                name: '',
                            });
                        }
                        if (args) events.push({ type: 'tool_call_args', index: toolIndex, argumentsDelta: args });
                    }
                    // Unknown delta types are ignored gracefully.
                    break;
                }
                case 'step.stop': {
                    const stepKey = resolveStepKey(parsed);
                    if (stepTools.has(stepKey)) {
                        const toolIndex = stepTools.get(stepKey);
                        stepTools.delete(stepKey);
                        events.push({ type: 'tool_call_end', index: toolIndex });
                    }
                    break;
                }
                case 'interaction.completed': {
                    const interaction = isPlainObject(parsed.interaction) ? parsed.interaction : parsed;
                    const finalUsage = isPlainObject(interaction.usage)
                        ? interaction.usage
                        : (isPlainObject(parsed.usage) ? parsed.usage : null);
                    if (finalUsage) {
                        usage = finalUsage;
                        events.push({ type: 'usage', usage: finalUsage });
                    }
                    const status = asString(interaction.status, '').toLowerCase();
                    if (sawTool) stopReason = 'tool_calls';
                    else if (status === 'incomplete' || status === 'length' || status === 'max_tokens') stopReason = 'length';
                    else if (status === 'failed' || status === 'blocked') stopReason = 'content_filter';
                    events.push(...finish());
                    break;
                }
                case 'interaction.failed':
                case 'interaction.error':
                case 'error': {
                    events.push({ type: 'error', message: extractErrorMessage(parsed) });
                    finished = true;
                    break;
                }
                default:
                    // Unknown event types are ignored gracefully.
                    break;
            }
            return events;
        },
        flush() {
            return finish();
        },
    };
}

function createMistralUpstream() {
    let finished = false;
    /** @type {string | null} */
    let stopReason = null;
    /** @type {any} */
    let usage = null;
    let sawTool = false;
    let toolCounter = 0;
    /** @type {{ index: number, id: string, name: string, argsBuffer: string } | null} */
    let currentTool = null;

    function finish() {
        if (finished) return [];
        finished = true;
        return [{ type: 'finish', stopReason: stopReason || (sawTool ? 'tool_calls' : 'stop'), usage }];
    }

    return {
        translateFrame(frame) {
            /** @type {any[]} */
            const events = [];
            const parsed = tryParseJson(frame.data);
            if (!isPlainObject(parsed)) return events;
            const type = frame.event || asString(parsed.type, '');
            switch (type) {
                case 'conversation.response.started': {
                    events.push({ type: 'start', id: asString(parsed.conversation_id || parsed.id), model: asString(parsed.model) });
                    break;
                }
                case 'message.output.delta': {
                    const content = parsed.content !== undefined
                        ? parsed.content
                        : (isPlainObject(parsed.delta) ? (parsed.delta.content ?? parsed.delta) : undefined);
                    if (content !== undefined) pushMistralContentEvents(content, events);
                    break;
                }
                case 'function.call.delta': {
                    const payload = isPlainObject(parsed.delta)
                        ? { ...parsed, ...parsed.delta }
                        : parsed;
                    const fn = isPlainObject(payload.function) ? payload.function : {};
                    const name = asString(payload.name || fn.name, '');
                    const id = asString(payload.call_id || payload.tool_call_id || payload.id, '');
                    const args = payload.arguments !== undefined
                        ? payload.arguments
                        : (fn.arguments !== undefined ? fn.arguments : payload.arguments_delta);
                    let index = Number.isInteger(payload.index) ? payload.index : null;
                    const newTool = currentTool === null
                        || (index !== null && index !== currentTool.index)
                        || (id && currentTool.id && id !== currentTool.id && index === null);
                    if (newTool) {
                        const toolIndex = index !== null ? index : toolCounter;
                        toolCounter = Math.max(toolCounter, toolIndex + 1);
                        currentTool = {
                            index: toolIndex,
                            id: id || `call_${toolIndex}`,
                            name,
                            argsBuffer: '',
                        };
                        sawTool = true;
                        events.push({ type: 'tool_call_start', index: toolIndex, id: currentTool.id, name });
                    } else if (currentTool) {
                        if (name && !currentTool.name) currentTool.name = name;
                    }
                    if (currentTool) {
                        if (typeof args === 'string' && args.length > 0) {
                            currentTool.argsBuffer += args;
                            events.push({ type: 'tool_call_args', index: currentTool.index, argumentsDelta: args });
                        } else if (args !== undefined && args !== null && typeof args === 'object') {
                            const text = JSON.stringify(args);
                            currentTool.argsBuffer += text;
                            events.push({ type: 'tool_call_args', index: currentTool.index, argumentsDelta: text });
                        }
                    }
                    break;
                }
                case 'conversation.response.done': {
                    if (isPlainObject(parsed.usage)) {
                        usage = parsed.usage;
                        events.push({ type: 'usage', usage });
                    }
                    if (sawTool) stopReason = 'tool_calls';
                    else if (typeof parsed.stop_reason === 'string' && parsed.stop_reason) stopReason = normalizeStopReason(parsed.stop_reason);
                    else if (typeof parsed.finish_reason === 'string' && parsed.finish_reason) stopReason = normalizeStopReason(parsed.finish_reason);
                    events.push(...finish());
                    break;
                }
                case 'conversation.response.error':
                case 'error': {
                    events.push({ type: 'error', message: extractErrorMessage(parsed) });
                    finished = true;
                    break;
                }
                default:
                    // Unknown event types are ignored gracefully.
                    break;
            }
            return events;
        },
        flush() {
            return finish();
        },
    };
}

function createOpenAIResponsesUpstream(context = {}) {
    let finished = false;
    /** @type {string | null} */
    let stopReason = null;
    /** @type {any} */
    let usage = null;
    let sawTool = false;
    let sawText = false;
    let sawThinking = false;
    let toolCounter = 0;
    /** @type {Map<string, number>} */
    const itemToTool = new Map();
    /** @type {Set<number>} */
    const openToolArgs = new Set();
    /** @type {Map<string, boolean>} per reasoning summary part/index streamed delta state */
    const reasoningDeltaByKey = new Map();
    /** @type {Set<string>} parts whose full text was already emitted */
    const reasoningEmittedByKey = new Set();
    /** @type {Set<string>} encrypted reasoning signatures already emitted */
    const emittedSignatures = new Set();

    function finish() {
        if (finished) return [];
        finished = true;
        return [{ type: 'finish', stopReason: stopReason || (sawTool ? 'tool_calls' : 'stop'), usage }];
    }

    /**
     * Stable key for a reasoning summary part across Added/Delta/Done events.
     * @param {any} parsed
     * @returns {string}
     */
    function reasoningPartKey(parsed) {
        const item = typeof parsed.item_id === 'string' ? parsed.item_id : '';
        const outputIndex = Number.isInteger(parsed.output_index)
            ? parsed.output_index
            : (Number.isInteger(parsed.index) ? parsed.index : '');
        const summaryIndex = Number.isInteger(parsed.summary_index)
            ? parsed.summary_index
            : (Number.isInteger(parsed.index_in_summary) ? parsed.index_in_summary : '');
        return `${item}:${outputIndex}:${summaryIndex}`;
    }

    /**
     * @param {any} value
     * @param {any[]} events
     */
    function emitThinkingSignature(value, events) {
        if (typeof value !== 'string' || !value || emittedSignatures.has(value)) return;
        emittedSignatures.add(value);
        events.push({ type: 'thinking_signature', signature: value });
    }

    /**
     * @param {any} parsed
     * @returns {number | null}
     */
    function resolveToolIndex(parsed) {
        if (typeof parsed.item_id === 'string' && itemToTool.has(parsed.item_id)) return itemToTool.get(parsed.item_id) ?? null;
        if (Number.isInteger(parsed.output_index) && itemToTool.has(`out:${parsed.output_index}`)) {
            return itemToTool.get(`out:${parsed.output_index}`) ?? null;
        }
        if (typeof parsed.item_id === 'string' && itemToTool.has(`out:${parsed.item_id}`)) {
            return itemToTool.get(`out:${String(parsed.item_id)}`) ?? null;
        }
        return null;
    }

    /**
     * @param {any[]} output
     * @param {any[]} events
     */
    function emitOutputEvents(output, events) {
        for (const item of output) {
            if (!isPlainObject(item)) continue;
            const type = asString(item.type, '');
            if (type === 'reasoning') {
                const summary = Array.isArray(item.summary) ? item.summary : [];
                const text = summary
                    .map(part => (isPlainObject(part) && typeof part.text === 'string' ? part.text : (typeof part === 'string' ? part : '')))
                    .filter(Boolean)
                    .join('\n\n');
                if (text) {
                    sawThinking = true;
                    events.push({ type: 'thinking', text });
                }
                emitThinkingSignature(item.encrypted_content, events);
            } else if (type === 'message') {
                for (const part of Array.isArray(item.content) ? item.content : []) {
                    if (isPlainObject(part) && typeof part.text === 'string' && part.text) {
                        sawText = true;
                        events.push({ type: 'text', text: part.text });
                    } else if (typeof part === 'string' && part) {
                        sawText = true;
                        events.push({ type: 'text', text: part });
                    }
                }
            } else if (type === 'function_call') {
                const name = asString(item.name, '');
                if (!name) continue;
                const index = toolCounter++;
                sawTool = true;
                openToolArgs.add(index);
                events.push({ type: 'tool_call_start', index, id: asString(item.call_id || item.id, `call_${index}`), name });
                if (typeof item.arguments === 'string' && item.arguments) {
                    events.push({ type: 'tool_call_args', index, argumentsDelta: item.arguments });
                }
                events.push({ type: 'tool_call_end', index });
                openToolArgs.delete(index);
            }
        }
    }

    return {
        translateFrame(frame) {
            /** @type {any[]} */
            const events = [];
            const parsed = tryParseJson(frame.data);
            if (!isPlainObject(parsed)) return events;
            const type = frame.event || asString(parsed.type, '');
            switch (type) {
                case 'response.created':
                case 'response.in_progress': {
                    if (type === 'response.created') {
                        const response = isPlainObject(parsed.response) ? parsed.response : {};
                        events.push({ type: 'start', id: asString(response.id), model: asString(response.model) });
                    }
                    break;
                }
                case 'response.reasoning_summary_text.delta': {
                    const text = typeof parsed.delta === 'string' ? parsed.delta : '';
                    if (text) {
                        const key = reasoningPartKey(parsed);
                        reasoningDeltaByKey.set(key, true);
                        reasoningEmittedByKey.add(key);
                        sawThinking = true;
                        events.push({ type: 'thinking', text });
                    }
                    break;
                }
                case 'response.reasoning_summary_part.added': {
                    const part = isPlainObject(parsed.part) ? parsed.part : {};
                    const key = reasoningPartKey(parsed);
                    if (typeof part.text === 'string' && part.text
                        && !reasoningDeltaByKey.has(key) && !reasoningEmittedByKey.has(key)) {
                        reasoningEmittedByKey.add(key);
                        sawThinking = true;
                        events.push({ type: 'thinking', text: part.text });
                    }
                    break;
                }
                case 'response.reasoning_summary_part.done': {
                    // Emit the full part text ONLY when no incremental delta was
                    // streamed for this part/index; otherwise the summary doubles.
                    const part = isPlainObject(parsed.part) ? parsed.part : {};
                    const key = reasoningPartKey(parsed);
                    if (typeof part.text === 'string' && part.text
                        && !reasoningDeltaByKey.has(key) && !reasoningEmittedByKey.has(key)) {
                        reasoningEmittedByKey.add(key);
                        sawThinking = true;
                        events.push({ type: 'thinking', text: part.text });
                    }
                    break;
                }
                case 'response.refusal.delta': {
                    const text = typeof parsed.delta === 'string' ? parsed.delta : '';
                    if (text) {
                        sawText = true;
                        events.push({ type: 'text', text });
                    }
                    break;
                }
                case 'response.reasoning_text.delta': {
                    const text = typeof parsed.delta === 'string' ? parsed.delta : '';
                    if (text) {
                        sawThinking = true;
                        events.push({ type: 'thinking', text });
                    }
                    break;
                }
                case 'response.output_text.delta': {
                    const text = typeof parsed.delta === 'string' ? parsed.delta : '';
                    if (text) {
                        sawText = true;
                        events.push({ type: 'text', text });
                    }
                    break;
                }
                case 'response.output_item.added': {
                    const item = isPlainObject(parsed.item) ? parsed.item : {};
                    if (item.type === 'function_call') {
                        const index = toolCounter++;
                        sawTool = true;
                        openToolArgs.add(index);
                        if (typeof parsed.item_id === 'string' && parsed.item_id) itemToTool.set(parsed.item_id, index);
                        if (typeof item.id === 'string' && item.id) itemToTool.set(item.id, index);
                        if (Number.isInteger(parsed.output_index)) itemToTool.set(`out:${parsed.output_index}`, index);
                        events.push({
                            type: 'tool_call_start',
                            index,
                            id: asString(item.call_id || item.id, `call_${index}`),
                            name: asString(item.name, ''),
                        });
                        if (typeof item.arguments === 'string' && item.arguments) {
                            events.push({ type: 'tool_call_args', index, argumentsDelta: item.arguments });
                        }
                    }
                    break;
                }
                case 'response.output_item.done': {
                    const item = isPlainObject(parsed.item) ? parsed.item : {};
                    if (item.type === 'reasoning') emitThinkingSignature(item.encrypted_content, events);
                    break;
                }
                case 'response.function_call_arguments.delta': {
                    const delta = typeof parsed.delta === 'string' ? parsed.delta : '';
                    let index = resolveToolIndex(parsed);
                    if (index === null) {
                        index = toolCounter++;
                        sawTool = true;
                        openToolArgs.add(index);
                        if (typeof parsed.item_id === 'string' && parsed.item_id) itemToTool.set(parsed.item_id, index);
                        if (Number.isInteger(parsed.output_index)) itemToTool.set(`out:${parsed.output_index}`, index);
                        events.push({ type: 'tool_call_start', index, id: `call_${index}`, name: '' });
                    }
                    if (delta) events.push({ type: 'tool_call_args', index, argumentsDelta: delta });
                    break;
                }
                case 'response.function_call_arguments.done': {
                    const index = resolveToolIndex(parsed);
                    if (index !== null && openToolArgs.has(index)) {
                        openToolArgs.delete(index);
                        events.push({ type: 'tool_call_end', index });
                    }
                    break;
                }
                case 'response.completed':
                case 'response.incomplete': {
                    const response = isPlainObject(parsed.response) ? parsed.response : parsed;
                    if (isPlainObject(response.usage)) {
                        usage = response.usage;
                        events.push({ type: 'usage', usage });
                    }
                    const output = Array.isArray(response.output) ? response.output : [];
                    const hasToolItem = output.some(item => isPlainObject(item) && item.type === 'function_call');
                    if (!sawText && !sawThinking && !sawTool && output.length) {
                        emitOutputEvents(output, events);
                    }
                    // Encrypted reasoning signatures must surface even when text
                    // deltas were already streamed for the reasoning item.
                    for (const item of output) {
                        if (isPlainObject(item) && item.type === 'reasoning') {
                            emitThinkingSignature(item.encrypted_content, events);
                        }
                    }
                    for (const index of [...openToolArgs]) {
                        openToolArgs.delete(index);
                        events.push({ type: 'tool_call_end', index });
                    }
                    if (sawTool || hasToolItem) stopReason = 'tool_calls';
                    else if (type === 'response.incomplete' || asString(response.status, '').toLowerCase() === 'incomplete') {
                        const reason = isPlainObject(response.incomplete_details)
                            ? asString(response.incomplete_details.reason, '')
                            : '';
                        stopReason = reason === 'content_filter' ? 'content_filter' : 'length';
                    } else {
                        stopReason = 'stop';
                    }
                    events.push(...finish());
                    break;
                }
                case 'response.failed':
                case 'error': {
                    events.push({ type: 'error', message: extractErrorMessage(parsed) });
                    finished = true;
                    break;
                }
                default:
                    // response.output_text.done, response.content_part.*, keepalives: ignored.
                    break;
            }
            return events;
        },
        flush() {
            return finish();
        },
    };
}

// ---------------------------------------------------------------------------
// Canonical events -> ST return dialect SSE frames
// ---------------------------------------------------------------------------

/**
 * @param {any} obj
 * @returns {string}
 */
function dataFrame(obj) {
    return `data: ${JSON.stringify(obj)}\n\n`;
}

/**
 * @param {string} event
 * @param {any} obj
 * @returns {string}
 */
function namedFrame(event, obj) {
    return `event: ${event}\ndata: ${JSON.stringify(obj)}\n\n`;
}

/**
 * OpenAI-compatible ST SSE encoder.
 * @param {{ sourceId: string, delivery: string, model: string }} options
 */
function createOpenAIStEncoder({ sourceId, delivery, model }) {
    let id = 'chatcmpl-ccre';
    let modelName = model || '';
    const created = Math.floor(Date.now() / 1000);
    let started = false;
    let finished = false;
    /** @type {'none' | 'open' | 'closed'} */
    let thinkState = 'none';
    /** @type {Set<number>} */
    const toolStarted = new Set();
    /** @type {Map<number, string>} */
    const toolStreamed = new Map();
    /** @type {any} */
    let usage = null;

    const ensureStart = () => {
        if (started) return '';
        started = true;
        return dataFrame({
            id,
            object: 'chat.completion.chunk',
            created,
            model: modelName,
            choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
        });
    };
    /** @param {Record<string, any>} delta */
    const emitDelta = (delta) => dataFrame({
        id,
        object: 'chat.completion.chunk',
        created,
        model: modelName,
        choices: [{ index: 0, delta, finish_reason: null }],
    });
    const closeThink = () => {
        if (thinkState !== 'open') return '';
        thinkState = 'closed';
        return emitDelta({ content: '</think>\n' });
    };
    const ensureToolStart = (index, toolId, name) => {
        if (toolStarted.has(index)) return '';
        toolStarted.add(index);
        toolStreamed.set(index, '');
        return emitDelta({
            tool_calls: [{
                index,
                id: toolId || `call_${index}`,
                type: 'function',
                function: { name: name || '', arguments: '' },
            }],
        });
    };

    return {
        start(nextId, nextModel) {
            if (typeof nextId === 'string' && nextId) id = nextId;
            if (typeof nextModel === 'string' && nextModel) modelName = nextModel;
            return ensureStart();
        },
        push(events) {
            let out = '';
            for (const ev of Array.isArray(events) ? events : []) {
                if (!isPlainObject(ev)) continue;
                switch (ev.type) {
                    case 'start':
                        if (typeof ev.id === 'string' && ev.id) id = ev.id;
                        if (typeof ev.model === 'string' && ev.model) modelName = ev.model;
                        out += ensureStart();
                        break;
                    case 'thinking': {
                        const text = typeof ev.text === 'string' ? ev.text : '';
                        if (!text || delivery === 'drop') break;
                        out += ensureStart();
                        if (delivery === 'think_tags') {
                            if (thinkState !== 'open') {
                                thinkState = 'open';
                                out += emitDelta({ content: '<think>' });
                            }
                            out += emitDelta({ content: text });
                        } else if (sourceId === 'mistralai') {
                            out += emitDelta({ content: [{ type: 'thinking', thinking: [{ type: 'text', text }] }] });
                        } else {
                            out += emitDelta({ reasoning_content: text });
                        }
                        break;
                    }
                    case 'thinking_signature':
                        break;
                    case 'text': {
                        const text = typeof ev.text === 'string' ? ev.text : '';
                        if (!text) break;
                        out += ensureStart();
                        if (delivery === 'think_tags') {
                            out += closeThink();
                        }
                        if (delivery === 'native_field' && sourceId === 'mistralai') {
                            out += emitDelta({ content: [{ type: 'text', text }] });
                        } else {
                            out += emitDelta({ content: text });
                        }
                        break;
                    }
                    case 'image':
                        break;
                    case 'tool_call_start': {
                        const index = Number.isInteger(ev.index) ? ev.index : 0;
                        out += ensureStart();
                        out += closeThink();
                        out += ensureToolStart(index, ev.id, ev.name);
                        break;
                    }
                    case 'tool_call_args': {
                        const index = Number.isInteger(ev.index) ? ev.index : 0;
                        const delta = typeof ev.argumentsDelta === 'string' ? ev.argumentsDelta : '';
                        out += ensureStart();
                        out += closeThink();
                        out += ensureToolStart(index, `call_${index}`, '');
                        if (delta) {
                            toolStreamed.set(index, (toolStreamed.get(index) || '') + delta);
                            out += emitDelta({ tool_calls: [{ index, function: { arguments: delta } }] });
                        }
                        break;
                    }
                    case 'tool_call_end':
                        break;
                    case 'tool_call': {
                        const index = Number.isInteger(ev.index) ? ev.index : 0;
                        out += ensureStart();
                        out += closeThink();
                        out += ensureToolStart(index, ev.id, ev.name);
                        const full = stringifyArguments(ev.arguments);
                        const streamed = toolStreamed.get(index) || '';
                        if (full && full !== streamed) {
                            const remaining = full.startsWith(streamed) ? full.slice(streamed.length) : full;
                            if (remaining) {
                                toolStreamed.set(index, full.startsWith(streamed) ? full : streamed + remaining);
                                out += emitDelta({ tool_calls: [{ index, function: { arguments: remaining } }] });
                            }
                        }
                        break;
                    }
                    case 'usage':
                        if (isPlainObject(ev.usage)) usage = ev.usage;
                        break;
                    case 'error': {
                        out += ensureStart();
                        out += closeThink();
                        out += dataFrame({ error: { message: asString(ev.message, 'Upstream error'), type: 'upstream_error' } });
                        finished = true;
                        break;
                    }
                    case 'finish': {
                        out += ensureStart();
                        out += closeThink();
                        const finishReason = ev.stopReason === 'length'
                            ? 'length'
                            : ev.stopReason === 'content_filter'
                                ? 'content_filter'
                                : (toolStarted.size > 0 || ev.stopReason === 'tool_calls' ? 'tool_calls' : 'stop');
                        const finalUsageRaw = isPlainObject(ev.usage) ? ev.usage : usage;
                        const finalUsage = isPlainObject(finalUsageRaw) ? createUsageIR(finalUsageRaw) : null;
                        const usagePayload = finalUsage
                            ? {
                                prompt_tokens: finalUsage.inputTokens ?? 0,
                                completion_tokens: finalUsage.outputTokens ?? 0,
                                total_tokens: finalUsage.totalTokens
                                    ?? ((finalUsage.inputTokens ?? 0) + (finalUsage.outputTokens ?? 0)),
                            }
                            : null;
                        out += dataFrame({
                            id,
                            object: 'chat.completion.chunk',
                            created,
                            model: modelName,
                            choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
                            ...(usagePayload ? { usage: usagePayload } : {}),
                        });
                        out += 'data: [DONE]\n\n';
                        finished = true;
                        break;
                    }
                    default:
                        break;
                }
            }
            return out;
        },
        finish() {
            if (finished) return '';
            return this.push([{ type: 'finish', stopReason: 'stop' }]);
        },
    };
}

/**
 * Anthropic Messages ST SSE encoder.
 * @param {{ delivery: string, model: string }} options
 */
function createAnthropicStEncoder({ delivery, model }) {
    let id = 'msg_ccre';
    let modelName = model || '';
    let started = false;
    let finished = false;
    let blockCounter = -1;
    /** @type {{ type: 'thinking' | 'text' | 'tool_use', index: number, toolIndex?: number } | null} */
    let currentBlock = null;
    /** @type {Map<number, { blockIndex: number, id: string, name: string, streamed: string, closed: boolean }>} */
    const toolBlocks = new Map();
    /** @type {'none' | 'open' | 'closed'} */
    let thinkState = 'none';
    /** @type {any} */
    let usage = null;

    const ensureStart = () => {
        if (started) return '';
        started = true;
        return namedFrame('message_start', {
            type: 'message_start',
            message: {
                id,
                type: 'message',
                role: 'assistant',
                model: modelName,
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 0, output_tokens: 0 },
            },
        });
    };
    const closeBlock = () => {
        if (!currentBlock) return '';
        const out = namedFrame('content_block_stop', { type: 'content_block_stop', index: currentBlock.index });
        currentBlock = null;
        return out;
    };
    /**
     * @param {'thinking' | 'text' | 'tool_use'} type
     * @param {{ id?: string, name?: string, toolIndex?: number }} [extra]
     */
    const openBlock = (type, extra = {}) => {
        let out = closeBlock();
        blockCounter += 1;
        const index = blockCounter;
        if (type === 'thinking') {
            currentBlock = { type, index };
            out += namedFrame('content_block_start', { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '' } });
        } else if (type === 'text') {
            currentBlock = { type, index };
            out += namedFrame('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
        } else {
            currentBlock = { type, index, toolIndex: extra.toolIndex };
            out += namedFrame('content_block_start', {
                type: 'content_block_start',
                index,
                content_block: { type: 'tool_use', id: extra.id || `toolu_${index}`, name: extra.name || '', input: {} },
            });
        }
        return out;
    };
    const ensureBlock = (type) => {
        if (currentBlock && currentBlock.type === type) return '';
        return openBlock(type);
    };
    const ensureToolBlock = (toolIndex, toolId, name) => {
        let out = '';
        let entry = toolBlocks.get(toolIndex);
        if (!entry) {
            out += openBlock('tool_use', { id: toolId, name, toolIndex });
            entry = {
                blockIndex: currentBlock ? currentBlock.index : blockCounter,
                id: toolId || `toolu_${toolIndex}`,
                name: name || '',
                streamed: '',
                closed: false,
            };
            toolBlocks.set(toolIndex, entry);
        }
        return out;
    };
    const closeThinkTag = () => {
        if (thinkState !== 'open') return '';
        thinkState = 'closed';
        let out = ensureBlock('text');
        out += namedFrame('content_block_delta', {
            type: 'content_block_delta',
            index: currentBlock.index,
            delta: { type: 'text_delta', text: '</think>\n' },
        });
        return out;
    };

    return {
        start(nextId, nextModel) {
            if (typeof nextId === 'string' && nextId) id = nextId;
            if (typeof nextModel === 'string' && nextModel) modelName = nextModel;
            return ensureStart();
        },
        push(events) {
            let out = '';
            for (const ev of Array.isArray(events) ? events : []) {
                if (!isPlainObject(ev)) continue;
                switch (ev.type) {
                    case 'start':
                        if (typeof ev.id === 'string' && ev.id) id = ev.id;
                        if (typeof ev.model === 'string' && ev.model) modelName = ev.model;
                        out += ensureStart();
                        break;
                    case 'thinking': {
                        const text = typeof ev.text === 'string' ? ev.text : '';
                        if (!text || delivery === 'drop') break;
                        out += ensureStart();
                        if (delivery === 'think_tags') {
                            out += ensureBlock('text');
                            if (thinkState !== 'open') {
                                thinkState = 'open';
                                out += namedFrame('content_block_delta', {
                                    type: 'content_block_delta',
                                    index: currentBlock.index,
                                    delta: { type: 'text_delta', text: '<think>' },
                                });
                            }
                            out += namedFrame('content_block_delta', {
                                type: 'content_block_delta',
                                index: currentBlock.index,
                                delta: { type: 'text_delta', text },
                            });
                        } else {
                            out += ensureBlock('thinking');
                            out += namedFrame('content_block_delta', {
                                type: 'content_block_delta',
                                index: currentBlock.index,
                                delta: { type: 'thinking_delta', thinking: text },
                            });
                        }
                        break;
                    }
                    case 'thinking_signature': {
                        const signature = typeof ev.signature === 'string' ? ev.signature : '';
                        if (!signature || delivery !== 'native_field') break;
                        out += ensureStart();
                        out += ensureBlock('thinking');
                        const signatureBlock = /** @type {any} */ (currentBlock);
                        if (signatureBlock) {
                            out += namedFrame('content_block_delta', {
                                type: 'content_block_delta',
                                index: signatureBlock.index,
                                delta: { type: 'signature_delta', signature },
                            });
                        }
                        break;
                    }
                    case 'text': {
                        const text = typeof ev.text === 'string' ? ev.text : '';
                        if (!text) break;
                        out += ensureStart();
                        if (delivery === 'think_tags') out += closeThinkTag();
                        out += ensureBlock('text');
                        out += namedFrame('content_block_delta', {
                            type: 'content_block_delta',
                            index: currentBlock.index,
                            delta: { type: 'text_delta', text },
                        });
                        break;
                    }
                    case 'image':
                        break;
                    case 'tool_call_start': {
                        const index = Number.isInteger(ev.index) ? ev.index : 0;
                        out += ensureStart();
                        out += closeThinkTag();
                        out += ensureToolBlock(index, ev.id, ev.name);
                        break;
                    }
                    case 'tool_call_args': {
                        const index = Number.isInteger(ev.index) ? ev.index : 0;
                        const delta = typeof ev.argumentsDelta === 'string' ? ev.argumentsDelta : '';
                        out += ensureStart();
                        out += closeThinkTag();
                        out += ensureToolBlock(index, `toolu_${index}`, '');
                        const entry = toolBlocks.get(index);
                        if (entry && delta && !entry.closed) {
                            entry.streamed += delta;
                            out += namedFrame('content_block_delta', {
                                type: 'content_block_delta',
                                index: entry.blockIndex,
                                delta: { type: 'input_json_delta', partial_json: delta },
                            });
                        }
                        break;
                    }
                    case 'tool_call_end': {
                        const index = Number.isInteger(ev.index) ? ev.index : 0;
                        const entry = toolBlocks.get(index);
                        if (!entry || entry.closed) break;
                        entry.closed = true;
                        out += namedFrame('content_block_stop', { type: 'content_block_stop', index: entry.blockIndex });
                        if (currentBlock && currentBlock.index === entry.blockIndex) currentBlock = null;
                        break;
                    }
                    case 'tool_call': {
                        const index = Number.isInteger(ev.index) ? ev.index : 0;
                        out += ensureStart();
                        out += closeThinkTag();
                        out += ensureToolBlock(index, ev.id, ev.name);
                        const entry = toolBlocks.get(index);
                        const full = stringifyArguments(ev.arguments);
                        if (entry && !entry.closed) {
                            if (full && full !== entry.streamed) {
                                const remaining = full.startsWith(entry.streamed) ? full.slice(entry.streamed.length) : full;
                                if (remaining) {
                                    entry.streamed = full.startsWith(entry.streamed) ? full : entry.streamed + remaining;
                                    out += namedFrame('content_block_delta', {
                                        type: 'content_block_delta',
                                        index: entry.blockIndex,
                                        delta: { type: 'input_json_delta', partial_json: remaining },
                                    });
                                }
                            }
                            entry.closed = true;
                            out += namedFrame('content_block_stop', { type: 'content_block_stop', index: entry.blockIndex });
                            if (currentBlock && currentBlock.index === entry.blockIndex) currentBlock = null;
                        }
                        break;
                    }
                    case 'usage':
                        if (isPlainObject(ev.usage)) usage = { ...(usage || {}), ...ev.usage };
                        break;
                    case 'error': {
                        out += ensureStart();
                        out += closeThinkTag();
                        out += closeBlock();
                        out += namedFrame('error', {
                            type: 'error',
                            error: { type: 'api_error', message: asString(ev.message, 'Upstream error') },
                        });
                        finished = true;
                        break;
                    }
                    case 'finish': {
                        out += ensureStart();
                        out += closeThinkTag();
                        out += closeBlock();
                        const finalUsageRaw = isPlainObject(ev.usage) ? ev.usage : usage;
                        const finalUsage = isPlainObject(finalUsageRaw) ? createUsageIR(finalUsageRaw) : createUsageIR({});
                        const outputTokens = finalUsage.outputTokens ?? 0;
                        const stopReason = ev.stopReason === 'length'
                            ? 'max_tokens'
                            : ev.stopReason === 'content_filter'
                                ? 'refusal'
                                : (toolBlocks.size > 0 || ev.stopReason === 'tool_calls' ? 'tool_use' : 'end_turn');
                        out += namedFrame('message_delta', {
                            type: 'message_delta',
                            delta: { stop_reason: stopReason, stop_sequence: null },
                            usage: { output_tokens: outputTokens },
                        });
                        out += namedFrame('message_stop', { type: 'message_stop' });
                        finished = true;
                        break;
                    }
                    default:
                        break;
                }
            }
            return out;
        },
        finish() {
            if (finished) return '';
            return this.push([{ type: 'finish', stopReason: 'stop' }]);
        },
    };
}

/**
 * Gemini (makersuite / vertexai) ST SSE encoder.
 * @param {{ delivery: string, model: string }} options
 */
function createGeminiStEncoder({ delivery, model }) {
    let modelName = model || '';
    let finished = false;
    /** @type {'none' | 'open' | 'closed'} */
    let thinkState = 'none';
    /** @type {Map<number, { name: string, argsBuffer: string }>} */
    const pendingTools = new Map();
    /** @type {string | null} */
    let pendingSignature = null;
    /** @type {any} */
    let usage = null;

    /**
     * @param {any[]} parts
     * @param {{ finishReason?: string, usageMetadata?: any }} [extra]
     */
    const chunk = (parts, extra = {}) => dataFrame({
        candidates: [{
            content: { role: 'model', parts },
            ...(extra.finishReason ? { finishReason: extra.finishReason } : {}),
        }],
        ...(extra.usageMetadata ? { usageMetadata: extra.usageMetadata } : {}),
    });

    const flushPendingTool = (index, signature) => {
        const entry = pendingTools.get(index);
        if (!entry) return '';
        pendingTools.delete(index);
        const args = safeParseJsonObject(entry.argsBuffer) ?? {};
        return chunk([{
            functionCall: { name: entry.name, args },
            ...(signature ? { thoughtSignature: signature } : {}),
        }]);
    };
    const closeThink = () => {
        if (delivery !== 'think_tags' || thinkState !== 'open') return '';
        thinkState = 'closed';
        return chunk([{ text: '</think>\n' }]);
    };

    return {
        start(_id, nextModel) {
            if (typeof nextModel === 'string' && nextModel) modelName = nextModel;
            return '';
        },
        push(events) {
            let out = '';
            for (const ev of Array.isArray(events) ? events : []) {
                if (!isPlainObject(ev)) continue;
                switch (ev.type) {
                    case 'start':
                        if (typeof ev.model === 'string' && ev.model) modelName = ev.model;
                        break;
                    case 'thinking': {
                        const text = typeof ev.text === 'string' ? ev.text : '';
                        if (!text || delivery === 'drop') break;
                        const signature = typeof ev.signature === 'string' && ev.signature ? ev.signature : null;
                        if (delivery === 'think_tags') {
                            if (thinkState !== 'open') {
                                thinkState = 'open';
                                out += chunk([{ text: `<think>${text}` }]);
                            } else {
                                out += chunk([{ text }]);
                            }
                        } else {
                            out += chunk([{
                                text,
                                thought: true,
                                ...(signature ? { thoughtSignature: signature } : {}),
                            }]);
                        }
                        break;
                    }
                    case 'thinking_signature': {
                        const signature = typeof ev.signature === 'string' ? ev.signature : '';
                        if (!signature) break;
                        if (delivery === 'native_field') {
                            out += chunk([{ text: '', thought: true, thoughtSignature: signature }]);
                        } else {
                            pendingSignature = signature;
                        }
                        break;
                    }
                    case 'text': {
                        let text = typeof ev.text === 'string' ? ev.text : '';
                        if (!text) break;
                        if (delivery === 'think_tags' && thinkState === 'open') {
                            thinkState = 'closed';
                            text = `</think>\n${text}`;
                        }
                        const signature = (typeof ev.signature === 'string' && ev.signature)
                            || pendingSignature
                            || null;
                        pendingSignature = null;
                        out += chunk([{ text, ...(signature ? { thoughtSignature: signature } : {}) }]);
                        break;
                    }
                    case 'image': {
                        if (typeof ev.data === 'string' && ev.data) {
                            out += chunk([{ inlineData: { mimeType: ev.mediaType || 'image/png', data: ev.data } }]);
                        }
                        break;
                    }
                    case 'tool_call_start': {
                        const index = Number.isInteger(ev.index) ? ev.index : 0;
                        out += closeThink();
                        pendingTools.set(index, { name: asString(ev.name), argsBuffer: '' });
                        break;
                    }
                    case 'tool_call_args': {
                        const index = Number.isInteger(ev.index) ? ev.index : 0;
                        const delta = typeof ev.argumentsDelta === 'string' ? ev.argumentsDelta : '';
                        out += closeThink();
                        if (!pendingTools.has(index)) pendingTools.set(index, { name: '', argsBuffer: '' });
                        const entry = pendingTools.get(index);
                        if (entry) entry.argsBuffer += delta;
                        break;
                    }
                    case 'tool_call_end': {
                        const index = Number.isInteger(ev.index) ? ev.index : 0;
                        out += flushPendingTool(index);
                        break;
                    }
                    case 'tool_call': {
                        const index = Number.isInteger(ev.index) ? ev.index : 0;
                        out += closeThink();
                        pendingTools.delete(index);
                        out += chunk([{
                            functionCall: {
                                name: asString(ev.name),
                                args: isPlainObject(ev.arguments) ? ev.arguments : (safeParseJsonObject(stringifyArguments(ev.arguments)) ?? {}),
                            },
                            ...(typeof ev.signature === 'string' && ev.signature ? { thoughtSignature: ev.signature } : {}),
                        }]);
                        break;
                    }
                    case 'usage':
                        if (isPlainObject(ev.usage)) usage = ev.usage;
                        break;
                    case 'error': {
                        out += closeThink();
                        out += dataFrame({
                            error: {
                                message: asString(ev.message, 'Upstream error'),
                                status: 'ERROR',
                            },
                        });
                        finished = true;
                        break;
                    }
                    case 'finish': {
                        out += closeThink();
                        for (const index of [...pendingTools.keys()]) {
                            out += flushPendingTool(index);
                        }
                        const finalUsageRaw = isPlainObject(ev.usage) ? ev.usage : usage;
                        const finishReason = ev.stopReason === 'length'
                            ? 'MAX_TOKENS'
                            : ev.stopReason === 'content_filter'
                                ? 'SAFETY'
                                : 'STOP';
                        /** @type {Record<string, any>} */
                        const usageMetadata = {};
                        if (finalUsageRaw) {
                            const usageIR = createUsageIR(finalUsageRaw);
                            const inputTokens = usageIR.inputTokens ?? 0;
                            const outputTokens = usageIR.outputTokens ?? 0;
                            usageMetadata.promptTokenCount = inputTokens;
                            usageMetadata.candidatesTokenCount = outputTokens;
                            usageMetadata.totalTokenCount = usageIR.totalTokens ?? (inputTokens + outputTokens);
                        }
                        out += chunk([], {
                            finishReason,
                            ...(Object.keys(usageMetadata).length ? { usageMetadata } : {}),
                        });
                        finished = true;
                        break;
                    }
                    default:
                        break;
                }
            }
            return out;
        },
        finish() {
            if (finished) return '';
            return this.push([{ type: 'finish', stopReason: 'stop' }]);
        },
    };
}

/**
 * @param {{ dialect: string, sourceId?: string, delivery?: string, protocol?: any, model?: string }} options
 */
export function createStSseEncoder(options = {}) {
    const sourceId = typeof options.sourceId === 'string' ? options.sourceId : '';
    const requestedDelivery = typeof options.delivery === 'string' ? options.delivery : '';
    const delivery = !requestedDelivery || requestedDelivery === 'auto'
        ? resolveReasoningDelivery(sourceId, options.protocol)
        : requestedDelivery;
    const model = typeof options.model === 'string' ? options.model : '';
    switch (options.dialect) {
        case 'st_anthropic':
            return createAnthropicStEncoder({ delivery, model });
        case 'st_gemini':
            return createGeminiStEncoder({ delivery, model });
        default:
            return createOpenAIStEncoder({ sourceId, delivery, model });
    }
}

// ---------------------------------------------------------------------------
// High-level translator
// ---------------------------------------------------------------------------

/**
 * Streaming translator: upstream SSE text in, ST-dialect SSE text out.
 */
export class SseTranslator {
    /**
     * @param {any} [options]
     *   sourceId, dialect, wireProtocol, protocol, delivery, model, warnings,
     *   redact (redacts SSE error messages).
     */
    constructor(options = {}) {
        this.sourceId = options.sourceId || '';
        this.dialect = options.dialect || 'st_openai';
        this.wireProtocol = options.wireProtocol || 'openai_chat';
        this.buffer = new SseFrameBuffer();
        this.decoder = new StringDecoder('utf8');
        this.redact = typeof options.redact === 'function' ? options.redact : null;
        this.encoder = createStSseEncoder({
            dialect: this.dialect,
            sourceId: this.sourceId,
            delivery: options.delivery,
            protocol: options.protocol,
            model: options.model,
        });
        this.upstream = createUpstreamEventTranslator({
            wireProtocol: this.wireProtocol,
            context: { sourceId: this.sourceId, model: options.model, warnings: options.warnings },
        });
        this.finished = false;
    }

    /**
     * @param {string} message
     * @returns {string}
     */
    _redactMessage(message) {
        const text = asString(message, 'Upstream error') || 'Upstream error';
        if (!this.redact) return text;
        try {
            return String(this.redact(text));
        } catch {
            return text;
        }
    }

    /**
     * @param {any[]} events
     * @returns {any[]}
     */
    _redactEvents(events) {
        if (!Array.isArray(events)) return [];
        for (const ev of events) {
            if (isPlainObject(ev) && ev.type === 'error') {
                ev.message = this._redactMessage(ev.message);
            }
        }
        return events;
    }

    /**
     * @param {{ event: string | null, data: string }} frame
     * @returns {string}
     */
    _consumeFrame(frame) {
        const events = this._redactEvents(this.upstream.translateFrame(frame));
        return this.encoder.push(events);
    }

    /**
     * @param {string | Buffer | Uint8Array} chunk
     * @returns {string}
     */
    push(chunk) {
        let text;
        if (typeof chunk === 'string') {
            text = chunk;
        } else if (Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) {
            // Decode incrementally so multi-byte UTF-8 characters split across
            // transport chunks are never corrupted.
            text = this.decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        } else {
            text = String(chunk ?? '');
        }
        const frames = this.buffer.push(text);
        let out = '';
        for (const frame of frames) {
            out += this._consumeFrame(frame);
        }
        return out;
    }

    /**
     * Push a canonical error event through the ST encoder (used for upstream
     * mid-stream transport failures) and permanently finish the translator.
     * @param {string} message
     * @returns {string}
     */
    pushError(message) {
        if (this.finished) return '';
        this.finished = true;
        const safe = this._redactMessage(message);
        return this.encoder.push([{ type: 'error', message: safe }]);
    }

    /**
     * @returns {string}
     */
    finish() {
        if (this.finished) return '';
        this.finished = true;
        let out = '';
        const decoderTail = this.decoder.end();
        if (decoderTail) {
            for (const frame of this.buffer.push(decoderTail)) {
                out += this._consumeFrame(frame);
            }
        }
        for (const frame of this.buffer.flush()) {
            out += this._consumeFrame(frame);
        }
        out += this.encoder.push(this._redactEvents(this.upstream.flush()));
        out += this.encoder.finish();
        return out;
    }
}

/**
 * Convenience helper for whole-stream translation (tests, buffered replays).
 * @param {string} text
 * @param {any} options same as SseTranslator
 * @returns {string}
 */
export function translateSseStream(text, options) {
    const translator = new SseTranslator(options);
    return translator.push(String(text ?? '')) + translator.finish();
}

/**
 * Synthesize a complete ST-dialect SSE stream from a canonical response IR
 * (used when a streaming request receives a plain JSON upstream response).
 * @param {Record<string, any>} responseIR
 * @param {{ dialect: string, sourceId?: string, delivery?: string, protocol?: any, model?: string }} options
 * @returns {string}
 */
export function encodeSseFromResponse(responseIR, options = {}) {
    const encoder = createStSseEncoder(options);
    let out = encoder.start(responseIR.id, responseIR.model);
    /** @type {any[]} */
    const events = [];
    let toolIndex = 0;
    for (const block of Array.isArray(responseIR.blocks) ? responseIR.blocks : []) {
        if (!isPlainObject(block)) continue;
        if (block.type === 'thinking') {
            events.push({ type: 'thinking', text: asString(block.text, '') });
            if (typeof block.signature === 'string' && block.signature) {
                events.push({ type: 'thinking_signature', signature: block.signature });
            }
        } else if (block.type === 'text') {
            events.push({
                type: 'text',
                text: asString(block.text, ''),
                ...(typeof block.signature === 'string' && block.signature ? { signature: block.signature } : {}),
            });
        } else if (block.type === 'image') {
            events.push({ type: 'image', mediaType: block.mediaType, data: block.data });
        } else if (block.type === 'tool_call') {
            events.push({
                type: 'tool_call',
                index: toolIndex++,
                id: block.id,
                name: block.name,
                arguments: block.arguments,
                ...(typeof block.signature === 'string' && block.signature ? { signature: block.signature } : {}),
            });
        }
    }
    out += encoder.push(events);
    out += encoder.push([{ type: 'finish', stopReason: responseIR.stopReason || 'stop', usage: responseIR.usage }]);
    out += encoder.finish();
    return out;
}

export { dataFrame, namedFrame };
