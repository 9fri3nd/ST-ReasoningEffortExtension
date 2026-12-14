/**
 * Upstream response translation:
 *   1. wire-protocol JSON response -> canonical response IR
 *   2. canonical response IR -> SillyTavern return dialect JSON
 *
 * The reasoning delivery adapter (`auto` / `think_tags` / `native_field` /
 * `drop`) is applied at step 2 so reasoning text lands in the exact field the
 * active ST source reads back.
 */

import {
    createResponseIR,
    isPlainObject,
    asString,
    normalizeArguments,
    stringifyArguments,
    normalizeStopReason,
} from './canonical-ir.js';
import { stDialectForSource, resolveReasoningDelivery } from './index.js';

/**
 * Translate a non-streaming upstream JSON response into the canonical
 * response IR.
 * @param {string} wireProtocol
 * @param {any} json
 * @param {{ sourceId?: string, model?: string, warnings?: string[] }} [context]
 * @returns {Record<string, any>}
 */
export function translateWireResponse(wireProtocol, json, context = {}) {
    const warnings = Array.isArray(context.warnings) ? context.warnings : [];
    const input = isPlainObject(json) ? json : {};
    /** @type {Record<string, any>} */
    let partial;
    switch (wireProtocol) {
        case 'openai_chat':
            partial = translateOpenAIChatResponse(input);
            break;
        case 'openai_responses':
            partial = translateOpenAIResponsesResponse(input);
            break;
        case 'anthropic_messages':
            partial = translateAnthropicResponse(input);
            break;
        case 'gemini_generate':
        case 'vertex_generate':
            partial = translateGeminiResponse(input, warnings);
            break;
        case 'google_interactions':
            partial = translateInteractionsResponse(input, warnings);
            break;
        case 'mistral_conversations':
            partial = translateMistralConversationsResponse(input, warnings);
            break;
        default:
            partial = translateOpenAIChatResponse(input);
            break;
    }
    if (!partial.model && typeof context.model === 'string') partial.model = context.model;
    return createResponseIR(partial);
}

// ---------------------------------------------------------------------------
// Wire protocol -> canonical response IR
// ---------------------------------------------------------------------------

/**
 * @param {any} item
 * @returns {string}
 */
function extractNestedThinking(item) {
    if (!isPlainObject(item)) return '';
    if (typeof item.thinking === 'string') return item.thinking;
    if (typeof item.text === 'string') return item.text;
    const nested = item.thinking ?? item.reasoning;
    if (typeof nested === 'string') return nested;
    if (Array.isArray(nested)) {
        return nested
            .map(part => {
                if (typeof part === 'string') return part;
                if (isPlainObject(part) && typeof part.text === 'string') return part.text;
                return '';
            })
            .filter(Boolean)
            .join('\n\n');
    }
    if (isPlainObject(nested) && typeof nested.text === 'string') return nested.text;
    return '';
}

/**
 * @param {any[]} blocks
 * @param {any} content
 */
function collectMistralContent(blocks, content) {
    if (typeof content === 'string') {
        if (content) blocks.push({ type: 'text', text: content });
        return;
    }
    if (Array.isArray(content)) {
        for (const item of content) {
            if (typeof item === 'string') {
                if (item) blocks.push({ type: 'text', text: item });
                continue;
            }
            if (!isPlainObject(item)) continue;
            const type = typeof item.type === 'string' ? item.type : '';
            if (type === 'thinking' || type === 'reasoning') {
                const thinking = extractNestedThinking(item);
                if (thinking) blocks.push({ type: 'thinking', text: thinking });
                continue;
            }
            if (typeof item.text === 'string' && item.text) {
                blocks.push({ type: 'text', text: item.text });
                continue;
            }
            if (typeof item.content === 'string' && item.content) {
                blocks.push({ type: 'text', text: item.content });
            }
        }
        return;
    }
    if (isPlainObject(content)) {
        const thinkingType = typeof content.type === 'string' && (content.type === 'thinking' || content.type === 'reasoning');
        if (thinkingType) {
            const thinking = extractNestedThinking(content);
            if (thinking) blocks.push({ type: 'thinking', text: thinking });
            return;
        }
        if (typeof content.text === 'string' && content.text) blocks.push({ type: 'text', text: content.text });
    }
}

/**
 * @param {Record<string, any>} json
 * @returns {Record<string, any>}
 */
function translateOpenAIChatResponse(json) {
    const choice = Array.isArray(json.choices) ? json.choices[0] : null;
    const message = isPlainObject(choice?.message) ? choice.message : {};
    /** @type {any[]} */
    const blocks = [];

    const reasoning = typeof message.reasoning_content === 'string' && message.reasoning_content
        ? message.reasoning_content
        : (typeof message.reasoning === 'string' && message.reasoning ? message.reasoning : '');
    if (reasoning) {
        blocks.push({
            type: 'thinking',
            text: reasoning,
            ...(typeof message.reasoning_signature === 'string' && message.reasoning_signature
                ? { signature: message.reasoning_signature }
                : {}),
        });
    }

    if (typeof message.content === 'string') {
        if (message.content) blocks.push({ type: 'text', text: message.content });
    } else if (Array.isArray(message.content)) {
        for (const item of message.content) {
            if (typeof item === 'string') {
                if (item) blocks.push({ type: 'text', text: item });
                continue;
            }
            if (!isPlainObject(item)) continue;
            const type = typeof item.type === 'string' ? item.type : '';
            if (type === 'thinking' || type === 'reasoning') {
                const thinking = extractNestedThinking(item);
                if (thinking) blocks.push({ type: 'thinking', text: thinking });
            } else if (typeof item.text === 'string' && item.text) {
                blocks.push({ type: 'text', text: item.text });
            }
        }
    }

    for (const toolCall of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
        if (!isPlainObject(toolCall)) continue;
        const fn = isPlainObject(toolCall.function) ? toolCall.function : {};
        const name = asString(fn.name, '');
        if (!name) continue;
        blocks.push({
            type: 'tool_call',
            id: asString(toolCall.id, `call_${blocks.length}`),
            name,
            arguments: normalizeArguments(fn.arguments),
        });
    }
    if (!blocks.length && typeof choice?.text === 'string' && choice.text) {
        blocks.push({ type: 'text', text: choice.text });
    }

    const hasToolCalls = blocks.some(block => block.type === 'tool_call');
    let stopReason = normalizeStopReason(choice?.finish_reason);
    if (hasToolCalls) stopReason = 'tool_calls';
    if (!choice?.finish_reason) stopReason = hasToolCalls ? 'tool_calls' : 'stop';

    return {
        id: asString(json.id),
        model: asString(json.model),
        blocks,
        stopReason,
        usage: json.usage,
    };
}

/**
 * @param {Record<string, any>} json
 * @returns {Record<string, any>}
 */
function translateOpenAIResponsesResponse(json) {
    /** @type {any[]} */
    const blocks = [];
    /** @type {string | null} */
    let signature = null;

    for (const item of Array.isArray(json.output) ? json.output : []) {
        if (!isPlainObject(item)) continue;
        const type = typeof item.type === 'string' ? item.type : '';
        if (type === 'reasoning') {
            const summary = Array.isArray(item.summary) ? item.summary : [];
            const text = summary
                .map(part => (isPlainObject(part) && typeof part.text === 'string' ? part.text : (typeof part === 'string' ? part : '')))
                .filter(Boolean)
                .join('\n\n');
            const encrypted = typeof item.encrypted_content === 'string' && item.encrypted_content
                ? item.encrypted_content
                : null;
            if (text || encrypted) {
                blocks.push({
                    type: 'thinking',
                    text,
                    ...(encrypted ? { signature: encrypted } : {}),
                });
            }
            if (encrypted) signature = encrypted;
            continue;
        }
        if (type === 'message' || type === 'output_message') {
            if (typeof item.content === 'string') {
                if (item.content) blocks.push({ type: 'text', text: item.content });
                continue;
            }
            for (const part of Array.isArray(item.content) ? item.content : []) {
                if (typeof part === 'string') {
                    if (part) blocks.push({ type: 'text', text: part });
                    continue;
                }
                if (!isPlainObject(part)) continue;
                if (typeof part.text === 'string' && (part.type === 'output_text' || part.type === 'text' || part.type === 'summary_text' || !part.type)) {
                    if (part.text) blocks.push({ type: 'text', text: part.text });
                } else if (part.type === 'refusal' && typeof part.refusal === 'string' && part.refusal) {
                    blocks.push({ type: 'text', text: part.refusal });
                }
            }
            continue;
        }
        if (type === 'function_call') {
            const name = asString(item.name, '');
            if (!name) continue;
            blocks.push({
                type: 'tool_call',
                id: asString(item.call_id || item.id, `call_${blocks.length}`),
                name,
                arguments: normalizeArguments(item.arguments),
            });
            continue;
        }
        if (type === 'output_text' && typeof item.text === 'string' && item.text) {
            blocks.push({ type: 'text', text: item.text });
        }
        // web_search_call, file_search_call, computer_call, ... are ignored.
    }

    const hasToolCalls = blocks.some(block => block.type === 'tool_call');
    let stopReason = hasToolCalls ? 'tool_calls' : 'stop';
    const status = typeof json.status === 'string' ? json.status.toLowerCase() : '';
    if (status === 'incomplete') {
        const reason = typeof json?.incomplete_details?.reason === 'string' ? json.incomplete_details.reason.toLowerCase() : '';
        stopReason = hasToolCalls ? 'tool_calls' : (reason === 'content_filter' ? 'content_filter' : 'length');
    } else if (status === 'failed') {
        stopReason = 'content_filter';
    }

    return {
        id: asString(json.id),
        model: asString(json.model),
        blocks,
        stopReason,
        usage: json.usage,
        signature,
    };
}

/**
 * @param {Record<string, any>} json
 * @returns {Record<string, any>}
 */
function translateAnthropicResponse(json) {
    /** @type {any[]} */
    const blocks = [];
    /** @type {string | null} */
    let signature = null;
    if (typeof json.content === 'string') {
        if (json.content) blocks.push({ type: 'text', text: json.content });
    }
    for (const item of Array.isArray(json.content) ? json.content : []) {
        if (!isPlainObject(item)) continue;
        const type = typeof item.type === 'string' ? item.type : '';
        if (type === 'thinking') {
            const sig = typeof item.signature === 'string' && item.signature ? item.signature : null;
            blocks.push({
                type: 'thinking',
                text: asString(item.thinking, ''),
                ...(sig ? { signature: sig } : {}),
            });
            if (sig) signature = sig;
        } else if (type === 'text') {
            if (typeof item.text === 'string' && item.text) blocks.push({ type: 'text', text: item.text });
        } else if (type === 'tool_use') {
            const name = asString(item.name, '');
            if (!name) continue;
            blocks.push({
                type: 'tool_call',
                id: asString(item.id, `call_${blocks.length}`),
                name,
                arguments: normalizeArguments(item.input),
            });
        }
    }

    const hasToolCalls = blocks.some(block => block.type === 'tool_call');
    let stopReason = normalizeStopReason(json.stop_reason);
    if (hasToolCalls) stopReason = 'tool_calls';
    if (!json.stop_reason) stopReason = hasToolCalls ? 'tool_calls' : 'stop';

    return {
        id: asString(json.id),
        model: asString(json.model),
        blocks,
        stopReason,
        usage: json.usage,
        signature,
    };
}

/**
 * @param {Record<string, any>} json
 * @param {string[]} _warnings
 * @returns {Record<string, any>}
 */
function translateGeminiResponse(json, _warnings) {
    /** @type {any[]} */
    const blocks = [];
    /** @type {string | null} */
    let signature = null;
    const candidate = Array.isArray(json.candidates) ? json.candidates[0] : null;
    const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
    let toolCounter = 0;

    for (const part of parts) {
        if (!isPlainObject(part)) continue;
        const partSignature = typeof part.thoughtSignature === 'string' && part.thoughtSignature
            ? part.thoughtSignature
            : null;
        if (part.functionCall && isPlainObject(part.functionCall)) {
            const name = asString(part.functionCall.name, '');
            if (!name) continue;
            blocks.push({
                type: 'tool_call',
                id: `call_${toolCounter++}_${name.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
                name,
                arguments: normalizeArguments(part.functionCall.args ?? part.functionCall.arguments),
                ...(partSignature ? { signature: partSignature } : {}),
            });
            if (partSignature) signature = partSignature;
            continue;
        }
        if (part.thought === true) {
            if (typeof part.text === 'string' && part.text) {
                blocks.push({
                    type: 'thinking',
                    text: part.text,
                    ...(partSignature ? { signature: partSignature } : {}),
                });
                if (partSignature) signature = partSignature;
            }
            continue;
        }
        if (typeof part.text === 'string' && part.text) {
            blocks.push({
                type: 'text',
                text: part.text,
                ...(partSignature ? { signature: partSignature } : {}),
            });
            if (partSignature) signature = partSignature;
            continue;
        }
        if (part.inlineData && typeof part.inlineData.data === 'string') {
            blocks.push({
                type: 'image',
                mediaType: asString(part.inlineData.mimeType || part.inlineData.mime_type, 'image/png'),
                data: part.inlineData.data,
            });
        }
    }

    const hasToolCalls = blocks.some(block => block.type === 'tool_call');
    let stopReason = normalizeStopReason(candidate?.finishReason);
    if (hasToolCalls) stopReason = 'tool_calls';
    if (!candidate?.finishReason) stopReason = hasToolCalls ? 'tool_calls' : 'stop';

    return {
        id: asString(json.responseId || json.id),
        model: asString(json.modelVersion || json.model),
        blocks,
        stopReason,
        usage: json.usageMetadata || json.usage,
        signature,
    };
}

/**
 * @param {Record<string, any>} json
 * @param {string[]} _warnings
 * @returns {Record<string, any>}
 */
function translateInteractionsResponse(json, _warnings) {
    /** @type {any[]} */
    const blocks = [];
    /** @type {string | null} */
    let signature = null;
    const steps = Array.isArray(json.steps) ? json.steps : (Array.isArray(json.outputs) ? json.outputs : []);

    for (const step of steps) {
        if (!isPlainObject(step)) continue;
        const type = typeof step.type === 'string' ? step.type : '';
        if (type === 'thought') {
            const summary = Array.isArray(step.summary) ? step.summary : [];
            let text = summary
                .map(part => (isPlainObject(part) && typeof part.text === 'string' ? part.text : (typeof part === 'string' ? part : '')))
                .filter(Boolean)
                .join('\n\n');
            if (!text && typeof step.text === 'string') text = step.text;
            const sig = typeof step.signature === 'string' && step.signature ? step.signature : null;
            if (text || sig) {
                blocks.push({ type: 'thinking', text, ...(sig ? { signature: sig } : {}) });
            }
            if (sig) signature = sig;
            continue;
        }
        if (type === 'model_output' || type === 'message') {
            if (typeof step.content === 'string') {
                if (step.content) blocks.push({ type: 'text', text: step.content });
                continue;
            }
            for (const item of Array.isArray(step.content) ? step.content : []) {
                if (typeof item === 'string') {
                    if (item) blocks.push({ type: 'text', text: item });
                    continue;
                }
                if (!isPlainObject(item)) continue;
                if (item.type === 'image' && typeof item.data === 'string') {
                    blocks.push({
                        type: 'image',
                        mediaType: asString(item.mime_type || item.mediaType || item.mimeType, 'image/png'),
                        data: item.data,
                    });
                } else if (typeof item.text === 'string' && item.text) {
                    blocks.push({ type: 'text', text: item.text });
                }
            }
            continue;
        }
        if (type === 'function_call') {
            const name = asString(step.name, '');
            if (!name) continue;
            blocks.push({
                type: 'tool_call',
                id: asString(step.id || step.call_id, `call_${blocks.length}`),
                name,
                arguments: normalizeArguments(step.arguments),
            });
            continue;
        }
        if (type === 'text' && typeof step.text === 'string' && step.text) {
            blocks.push({ type: 'text', text: step.text });
        }
        // status_update, function_result, image, ... ignored.
    }

    const hasToolCalls = blocks.some(block => block.type === 'tool_call');
    let stopReason = hasToolCalls ? 'tool_calls' : 'stop';
    const status = typeof json.status === 'string' ? json.status.toLowerCase() : '';
    if (status === 'incomplete' || status === 'length' || status === 'max_tokens') {
        stopReason = hasToolCalls ? 'tool_calls' : 'length';
    } else if (status === 'content_filter' || status === 'blocked' || status === 'failed') {
        stopReason = 'content_filter';
    }

    return {
        id: asString(json.id || json?.interaction?.id),
        model: asString(json.model || json?.interaction?.model),
        blocks,
        stopReason,
        usage: json.usage,
        signature,
    };
}

/**
 * @param {Record<string, any>} json
 * @param {string[]} _warnings
 * @returns {Record<string, any>}
 */
function translateMistralConversationsResponse(json, _warnings) {
    /** @type {any[]} */
    const blocks = [];
    for (const output of Array.isArray(json.outputs) ? json.outputs : []) {
        if (!isPlainObject(output)) continue;
        const type = typeof output.type === 'string' ? output.type : '';
        if (type === 'function.call' || type === 'tool.call' || type === 'function_call') {
            const fn = isPlainObject(output.function) ? output.function : {};
            const name = asString(output.name || fn.name, '');
            if (!name) continue;
            blocks.push({
                type: 'tool_call',
                id: asString(output.call_id || output.tool_call_id || output.id, `call_${blocks.length}`),
                name,
                arguments: normalizeArguments(output.arguments ?? fn.arguments),
            });
            continue;
        }
        if (type === 'thinking' || type === 'reasoning') {
            const text = extractNestedThinking(output);
            if (text) blocks.push({ type: 'thinking', text });
            continue;
        }
        if (type === 'message.output' || type === 'message' || type === '' || output.content !== undefined) {
            collectMistralContent(blocks, output.content);
        }
    }
    if (!blocks.length && typeof json.output_text === 'string' && json.output_text) {
        blocks.push({ type: 'text', text: json.output_text });
    }
    const hasToolCalls = blocks.some(block => block.type === 'tool_call');
    return {
        id: asString(json.conversation_id || json.id),
        model: asString(json.model),
        blocks,
        stopReason: hasToolCalls ? 'tool_calls' : 'stop',
        usage: json.usage,
    };
}

// ---------------------------------------------------------------------------
// Canonical response IR -> ST return dialect
// ---------------------------------------------------------------------------

/**
 * @param {Record<string, any>} responseIR
 * @returns {{ thinkingText: string, thinkingBlocks: any[], textBlocks: any[], toolBlocks: any[], imageBlocks: any[], signature: string | null }}
 */
export function splitResponseBlocks(responseIR) {
    const blocks = Array.isArray(responseIR?.blocks) ? responseIR.blocks : [];
    const thinkingBlocks = blocks.filter(block => block.type === 'thinking');
    const textBlocks = blocks.filter(block => block.type === 'text');
    const toolBlocks = blocks.filter(block => block.type === 'tool_call');
    const imageBlocks = blocks.filter(block => block.type === 'image');
    const signature = typeof responseIR?.signature === 'string' && responseIR.signature
        ? responseIR.signature
        : (thinkingBlocks.find(block => typeof block.signature === 'string' && block.signature)?.signature || null);
    return {
        thinkingText: thinkingBlocks.map(block => (typeof block.text === 'string' ? block.text : '')).join(''),
        thinkingBlocks,
        textBlocks,
        toolBlocks,
        imageBlocks,
        signature,
    };
}

/**
 * @param {any[]} textBlocks
 * @returns {string}
 */
export function joinResponseText(textBlocks) {
    return textBlocks
        .map(block => (typeof block.text === 'string' ? block.text : ''))
        .filter(text => text.length > 0)
        .join('\n\n');
}

/**
 * @param {string} content
 * @param {string} reasoningText
 * @returns {string}
 */
export function applyThinkTags(content, reasoningText) {
    if (!reasoningText) return content;
    return `<think>${reasoningText}</think>\n${content}`;
}

/**
 * Encode a canonical response IR into the ST return dialect JSON object for
 * the active source.
 * @param {string} dialect
 * @param {Record<string, any>} responseIR
 * @param {{ sourceId?: string, delivery?: string, protocol?: any, model?: string }} [context]
 * @returns {Record<string, any>}
 */
export function encodeStResponse(dialect, responseIR, context = {}) {
    const sourceId = typeof context.sourceId === 'string' ? context.sourceId : '';
    const requestedDelivery = typeof context.delivery === 'string' ? context.delivery : '';
    const delivery = !requestedDelivery || requestedDelivery === 'auto'
        ? resolveReasoningDelivery(sourceId, context.protocol)
        : requestedDelivery;
    const model = typeof context.model === 'string' ? context.model : (responseIR?.model || '');
    switch (dialect) {
        case 'st_anthropic':
            return encodeStAnthropicResponse(responseIR, { sourceId, delivery, model });
        case 'st_gemini':
            return encodeStGeminiResponse(responseIR, { sourceId, delivery, model });
        default:
            return encodeStOpenAIResponse(responseIR, { sourceId, delivery, model });
    }
}

/**
 * @param {string | null} stopReason
 * @param {any[]} toolBlocks
 * @returns {string}
 */
function finishReasonFor(stopReason, toolBlocks) {
    if (toolBlocks.length || stopReason === 'tool_calls') return 'tool_calls';
    if (stopReason === 'length') return 'length';
    if (stopReason === 'content_filter') return 'content_filter';
    return 'stop';
}

/**
 * @param {Record<string, any>} usage
 * @returns {{ prompt_tokens: number, completion_tokens: number, total_tokens: number }}
 */
export function encodeOpenAIUsage(usage) {
    const input = Number.isFinite(usage?.inputTokens) ? usage.inputTokens : 0;
    const output = Number.isFinite(usage?.outputTokens) ? usage.outputTokens : 0;
    const total = Number.isFinite(usage?.totalTokens) ? usage.totalTokens : input + output;
    return { prompt_tokens: input, completion_tokens: output, total_tokens: total };
}

/**
 * @param {Record<string, any>} responseIR
 * @param {{ sourceId: string, delivery: string, model: string }} context
 * @returns {Record<string, any>}
 */
function encodeStOpenAIResponse(responseIR, context) {
    const { thinkingText, textBlocks, toolBlocks, signature } = splitResponseBlocks(responseIR);
    const rawText = joinResponseText(textBlocks);
    const contentText = context.delivery === 'think_tags' ? applyThinkTags(rawText, thinkingText) : rawText;

    /** @type {Record<string, any>} */
    const message = { role: 'assistant', content: contentText };
    if (toolBlocks.length) {
        message.tool_calls = toolBlocks.map((block, index) => ({
            id: block.id || `call_${index}`,
            type: 'function',
            function: {
                name: block.name,
                arguments: stringifyArguments(block.arguments),
            },
        }));
        if (!contentText) message.content = null;
    }
    if (context.delivery === 'native_field' && thinkingText) {
        if (context.sourceId === 'mistralai') {
            /** @type {any[]} */
            const parts = [{ type: 'thinking', thinking: [{ type: 'text', text: thinkingText }] }];
            if (rawText) parts.push({ type: 'text', text: rawText });
            message.content = parts;
        } else {
            message.reasoning_content = thinkingText;
        }
    }
    if (signature && context.delivery === 'native_field') {
        message.reasoning_signature = signature;
    }

    return {
        id: responseIR.id || 'chatcmpl-ccre',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: responseIR.model || context.model,
        choices: [{
            index: 0,
            message,
            finish_reason: finishReasonFor(responseIR.stopReason, toolBlocks),
        }],
        usage: encodeOpenAIUsage(responseIR.usage),
    };
}

/**
 * @param {string | null} stopReason
 * @param {any[]} toolBlocks
 * @returns {string}
 */
function stopReasonToAnthropic(stopReason, toolBlocks) {
    if (toolBlocks.length || stopReason === 'tool_calls') return 'tool_use';
    if (stopReason === 'length') return 'max_tokens';
    if (stopReason === 'content_filter') return 'refusal';
    return 'end_turn';
}

/**
 * @param {Record<string, any>} responseIR
 * @param {{ sourceId: string, delivery: string, model: string }} context
 * @returns {Record<string, any>}
 */
function encodeStAnthropicResponse(responseIR, context) {
    const { thinkingBlocks, thinkingText, textBlocks, toolBlocks, signature } = splitResponseBlocks(responseIR);
    /** @type {any[]} */
    const content = [];
    if (context.delivery === 'native_field') {
        for (const block of thinkingBlocks) {
            content.push({
                type: 'thinking',
                thinking: typeof block.text === 'string' ? block.text : '',
                ...(block.signature || signature ? { signature: block.signature || signature } : {}),
            });
        }
    }
    const rawText = joinResponseText(textBlocks);
    const text = context.delivery === 'think_tags' ? applyThinkTags(rawText, thinkingText) : rawText;
    if (text) content.push({ type: 'text', text });
    for (const block of toolBlocks) {
        content.push({
            type: 'tool_use',
            id: block.id || 'toolu_ccre',
            name: block.name,
            input: isPlainObject(block.arguments) ? block.arguments : {},
        });
    }
    if (!content.length) content.push({ type: 'text', text: '' });
    return {
        id: responseIR.id || 'msg_ccre',
        type: 'message',
        role: 'assistant',
        model: responseIR.model || context.model,
        content,
        stop_reason: stopReasonToAnthropic(responseIR.stopReason, toolBlocks),
        stop_sequence: null,
        usage: {
            input_tokens: Number.isFinite(responseIR?.usage?.inputTokens) ? responseIR.usage.inputTokens : 0,
            output_tokens: Number.isFinite(responseIR?.usage?.outputTokens) ? responseIR.usage.outputTokens : 0,
        },
    };
}

/**
 * Native Gemini `generateContent` response shape. ST's own makersuite/vertex
 * backend wraps `candidates[0].content` into `{ choices, responseContent }`,
 * so returning the native shape here is what the ST return dialect needs for
 * non-streaming Gemini sources.
 * @param {Record<string, any>} responseIR
 * @param {{ sourceId: string, delivery: string, model: string }} context
 * @returns {Record<string, any>}
 */
function encodeStGeminiResponse(responseIR, context) {
    const { thinkingBlocks, thinkingText, textBlocks, toolBlocks, imageBlocks, signature } = splitResponseBlocks(responseIR);
    /** @type {any[]} */
    const parts = [];
    if (context.delivery === 'native_field') {
        for (const block of thinkingBlocks) {
            parts.push({
                text: typeof block.text === 'string' ? block.text : '',
                thought: true,
                ...(block.signature ? { thoughtSignature: block.signature } : {}),
            });
        }
    }
    const rawText = joinResponseText(textBlocks);
    const text = context.delivery === 'think_tags' ? applyThinkTags(rawText, thinkingText) : rawText;
    if (text) {
        parts.push({
            text,
            ...(signature ? { thoughtSignature: signature } : {}),
        });
    }
    for (const block of toolBlocks) {
        parts.push({
            functionCall: {
                name: block.name,
                args: isPlainObject(block.arguments) ? block.arguments : {},
            },
            ...(block.signature ? { thoughtSignature: block.signature } : {}),
        });
    }
    for (const block of imageBlocks) {
        if (typeof block.data === 'string') {
            parts.push({
                inlineData: {
                    mimeType: block.mediaType || 'image/png',
                    data: block.data,
                },
            });
        }
    }
    if (!parts.length) parts.push({ text: '' });
    const usage = responseIR.usage || {};
    const inputTokens = Number.isFinite(usage.inputTokens) ? usage.inputTokens : 0;
    const outputTokens = Number.isFinite(usage.outputTokens) ? usage.outputTokens : 0;
    const totalTokens = Number.isFinite(usage.totalTokens) ? usage.totalTokens : inputTokens + outputTokens;
    const finishReason = toolBlocks.length || responseIR.stopReason === 'tool_calls'
        ? 'STOP'
        : responseIR.stopReason === 'length'
            ? 'MAX_TOKENS'
            : responseIR.stopReason === 'content_filter'
                ? 'SAFETY'
                : 'STOP';
    return {
        candidates: [{
            content: { role: 'model', parts },
            finishReason,
        }],
        usageMetadata: {
            promptTokenCount: inputTokens,
            candidatesTokenCount: outputTokens,
            totalTokenCount: totalTokens,
        },
    };
}

/**
 * Build a dialect-appropriate error envelope that ST's error parsers accept.
 * @param {string} dialect
 * @param {string} message
 * @param {number | string} [code]
 * @returns {Record<string, any>}
 */
export function encodeErrorResponse(dialect, message, code) {
    const text = String(message ?? 'Upstream request failed');
    /** @type {Record<string, any>} */
    const error = { message: text, type: 'upstream_error' };
    if (code !== undefined && code !== null) error.code = code;
    /** @type {Record<string, any>} */
    const out = { error };
    if (dialect === 'st_anthropic') {
        out.type = 'error';
        out.error.type = 'api_error';
    } else if (dialect === 'st_gemini') {
        error.status = 'ERROR';
    }
    return out;
}

/**
 * @param {unknown} sourceId
 * @returns {string}
 */
export function dialectForSource(sourceId) {
    return stDialectForSource(sourceId);
}
