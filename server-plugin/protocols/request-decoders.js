/**
 * ST-native request body decoders.
 *
 * SillyTavern's chat-completions router always produces one of three body
 * dialects (st_openai, st_anthropic, st_gemini) depending on the active
 * source. These decoders lift that provider-native body into the canonical
 * request IR so it can be re-encoded into any upstream wire protocol.
 */

import {
    createRequestIR,
    createReasoningIR,
    isPlainObject,
    normalizeArguments,
    asString,
    asIntOrNull,
    asFiniteNumber,
} from './canonical-ir.js';
import { stDialectForSource } from './index.js';

/**
 * @param {Record<string, any>} body
 * @param {object} [context]
 * @param {string} [context.sourceId]
 * @param {string} [context.model]
 * @param {boolean} [context.stream]
 * @param {string[]} [context.warnings]
 * @returns {Record<string, any>} canonical request IR
 */
export function decodeNativeRequest(body, context = {}) {
    if (!isPlainObject(body)) {
        throw new TypeError('Native request body must be a plain JSON object.');
    }
    const sourceId = typeof context.sourceId === 'string' ? context.sourceId : '';
    const warnings = Array.isArray(context.warnings) ? context.warnings : [];
    const dialect = stDialectForSource(sourceId);

    /** @type {Record<string, any>} */
    let partial;
    switch (dialect) {
        case 'st_anthropic':
            partial = decodeAnthropicBody(body, { sourceId, warnings });
            break;
        case 'st_gemini':
            partial = decodeGeminiBody(body, { sourceId, warnings });
            break;
        default:
            partial = decodeOpenAIBody(body, { sourceId, warnings });
            break;
    }

    partial.model = typeof body.model === 'string' && body.model
        ? body.model
        : (typeof context.model === 'string' ? context.model : '');
    const streamFromBody = Boolean(body.stream);
    partial.stream = typeof context.stream === 'boolean' ? context.stream : streamFromBody;
    return createRequestIR(partial);
}

// ---------------------------------------------------------------------------
// Shared part helpers
// ---------------------------------------------------------------------------

/**
 * @param {Array<{ role: 'user' | 'assistant', content: any[] }>} messages
 * @param {'user' | 'assistant'} role
 * @param {any[]} parts
 */
function pushMessage(messages, role, parts) {
    if (!Array.isArray(parts) || parts.length === 0) return;
    const last = messages[messages.length - 1];
    if (last && last.role === role) {
        last.content.push(...parts);
        return;
    }
    messages.push({ role, content: [...parts] });
}

/**
 * @param {string} url
 * @returns {{ type: 'image', mediaType: string, data?: string, url?: string } | null}
 */
export function imageFromUrl(url) {
    if (typeof url !== 'string' || !url) return null;
    if (!url.startsWith('data:')) {
        return { type: 'image', mediaType: '', url };
    }
    const comma = url.indexOf(',');
    if (comma < 0) return null;
    const header = url.slice(0, comma);
    const data = url.slice(comma + 1);
    const match = /^data:([^;,]+)?/i.exec(header);
    const mediaType = match && match[1] ? match[1] : 'image/png';
    return { type: 'image', mediaType, data };
}

/**
 * @param {unknown} content
 * @returns {string}
 */
function contentToText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        /** @type {string[]} */
        const chunks = [];
        for (const item of content) {
            if (typeof item === 'string') {
                chunks.push(item);
                continue;
            }
            if (!isPlainObject(item)) continue;
            if (typeof item.text === 'string') chunks.push(item.text);
            else if (typeof item.content === 'string') chunks.push(item.content);
        }
        return chunks.join('\n');
    }
    if (isPlainObject(content)) {
        if (typeof content.text === 'string') return content.text;
        if (typeof content.content === 'string') return content.content;
    }
    return '';
}

/**
 * Decode an OpenAI-style content value (string or content-part array).
 * @param {unknown} content
 * @returns {any[]}
 */
function contentToParts(content) {
    /** @type {any[]} */
    const parts = [];
    if (typeof content === 'string') {
        if (content.length > 0) parts.push({ type: 'text', text: content });
        return parts;
    }
    if (!Array.isArray(content)) {
        if (isPlainObject(content) && typeof content.text === 'string' && content.text) {
            parts.push({ type: 'text', text: content.text });
        }
        return parts;
    }
    for (const item of content) {
        if (typeof item === 'string') {
            if (item.length > 0) parts.push({ type: 'text', text: item });
            continue;
        }
        if (!isPlainObject(item)) continue;
        const type = typeof item.type === 'string' ? item.type : '';
        switch (type) {
            case 'text':
            case 'input_text':
            case 'output_text': {
                if (typeof item.text === 'string') parts.push({ type: 'text', text: item.text });
                break;
            }
            case 'image_url':
            case 'input_image': {
                const rawUrl = typeof item.image_url === 'string'
                    ? item.image_url
                    : (isPlainObject(item.image_url) ? item.image_url.url : undefined);
                const image = imageFromUrl(rawUrl ?? item.url ?? '');
                if (image) {
                    parts.push(image);
                } else if (typeof item.data === 'string') {
                    parts.push({
                        type: 'image',
                        mediaType: asString(item.mime_type || item.media_type || item.mimeType, 'image/png'),
                        data: item.data,
                    });
                }
                break;
            }
            case 'image': {
                if (typeof item.data === 'string') {
                    parts.push({
                        type: 'image',
                        mediaType: asString(item.mime_type || item.media_type || item.mimeType, 'image/png'),
                        data: item.data,
                    });
                } else {
                    const image = imageFromUrl(typeof item.url === 'string' ? item.url : '');
                    if (image) parts.push(image);
                }
                break;
            }
            case 'thinking':
            case 'reasoning': {
                const text = typeof item.thinking === 'string'
                    ? item.thinking
                    : (typeof item.text === 'string' ? item.text : '');
                if (text) {
                    parts.push({
                        type: 'thinking',
                        text,
                        ...(typeof item.signature === 'string' && item.signature ? { signature: item.signature } : {}),
                    });
                }
                break;
            }
            case 'tool_use':
            case 'function_call': {
                const name = asString(item.name, '');
                if (!name) break;
                parts.push({
                    type: 'tool_call',
                    id: asString(item.id || item.call_id || item.callId, `call_${parts.length}`),
                    name,
                    arguments: normalizeArguments(item.input ?? item.arguments ?? item.args),
                    ...(typeof item.signature === 'string' && item.signature ? { signature: item.signature } : {}),
                });
                break;
            }
            case 'tool_result':
            case 'function_result': {
                parts.push({
                    type: 'tool_result',
                    toolCallId: asString(item.tool_use_id || item.call_id || item.tool_call_id, ''),
                    content: contentToText(item.content ?? item.result ?? item.output),
                    ...(item.is_error || item.isError ? { isError: true } : {}),
                });
                break;
            }
            default: {
                if (typeof item.text === 'string' && item.text) parts.push({ type: 'text', text: item.text });
                break;
            }
        }
    }
    return parts;
}

// ---------------------------------------------------------------------------
// st_openai (openai, mistralai, deepseek, xai, zai, moonshot)
// ---------------------------------------------------------------------------

/**
 * @param {Record<string, any>} body
 * @param {{ sourceId: string, warnings: string[] }} _context
 * @returns {Record<string, any>}
 */
function decodeOpenAIBody(body, _context) {
    /** @type {any[]} */
    const systemParts = [];
    /** @type {{ role: 'user' | 'assistant', content: any[] }[]} */
    const messages = [];

    for (const raw of Array.isArray(body.messages) ? body.messages : []) {
        if (!isPlainObject(raw)) continue;
        const role = typeof raw.role === 'string' ? raw.role : 'user';
        if (role === 'system' || role === 'developer') {
            const text = contentToText(raw.content);
            if (text) systemParts.push({ type: 'text', text });
            continue;
        }
        if (role === 'tool' || role === 'function') {
            const toolCallId = typeof raw.tool_call_id === 'string'
                ? raw.tool_call_id
                : (typeof raw.name === 'string' ? raw.name : '');
            pushMessage(messages, 'user', [{
                type: 'tool_result',
                toolCallId,
                ...(typeof raw.name === 'string' && raw.name ? { name: raw.name } : {}),
                content: contentToText(raw.content),
            }]);
            continue;
        }
        if (role === 'assistant') {
            /** @type {any[]} */
            const parts = [];
            const thinking = typeof raw.reasoning_content === 'string' && raw.reasoning_content
                ? raw.reasoning_content
                : (typeof raw.reasoning === 'string' && raw.reasoning ? raw.reasoning : '');
            if (thinking) {
                parts.push({
                    type: 'thinking',
                    text: thinking,
                    ...(typeof raw.reasoning_signature === 'string' && raw.reasoning_signature ? { signature: raw.reasoning_signature } : {}),
                });
            }
            parts.push(...contentToParts(raw.content));
            for (const toolCall of Array.isArray(raw.tool_calls) ? raw.tool_calls : []) {
                if (!isPlainObject(toolCall)) continue;
                const fn = isPlainObject(toolCall.function) ? toolCall.function : {};
                const name = asString(fn.name, '');
                if (!name) continue;
                parts.push({
                    type: 'tool_call',
                    id: asString(toolCall.id, `call_${parts.length}`),
                    name,
                    arguments: normalizeArguments(fn.arguments),
                });
            }
            pushMessage(messages, 'assistant', parts);
            continue;
        }
        pushMessage(messages, 'user', contentToParts(raw.content));
    }

    /** @type {any[]} */
    const tools = [];
    for (const tool of Array.isArray(body.tools) ? body.tools : []) {
        if (!isPlainObject(tool)) continue;
        if (tool.type === 'function' && isPlainObject(tool.function)) {
            const fn = tool.function;
            if (typeof fn.name !== 'string' || !fn.name) continue;
            tools.push({
                name: fn.name,
                description: asString(fn.description, ''),
                parameters: isPlainObject(fn.parameters) ? fn.parameters : { type: 'object', properties: {} },
            });
            continue;
        }
        // Open-webui / some gateways accept flat function tools.
        if (typeof tool.name === 'string' && tool.name && !tool.type) {
            tools.push({
                name: tool.name,
                description: asString(tool.description, ''),
                parameters: isPlainObject(tool.parameters) ? tool.parameters : { type: 'object', properties: {} },
            });
        }
    }

    return {
        system: systemParts,
        messages,
        tools,
        toolChoice: normalizeOpenAIToolChoice(body.tool_choice),
        maxTokens: asIntOrNull(body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens),
        temperature: asFiniteNumber(body.temperature),
        topP: asFiniteNumber(body.top_p),
        topK: asFiniteNumber(body.top_k),
        stop: body.stop,
        reasoning: extractAnyReasoning(body, { dialect: 'st_openai' }),
        webSearch: false,
    };
}

/**
 * @param {unknown} choice
 */
function normalizeOpenAIToolChoice(choice) {
    if (choice === null || choice === undefined) return null;
    if (typeof choice === 'string') {
        const lower = choice.toLowerCase();
        if (lower === 'auto' || lower === 'none' || lower === 'required') return { mode: lower };
        return null;
    }
    return choice;
}

/**
 * Read the `interactions_thinking` schema output (`generation_config` with
 * `thinking_level` / `thinking_summaries`) from any ST-native body shape.
 * @param {Record<string, any>} body
 * @returns {Record<string, any> | null}
 */
function extractInteractionsThinkingFromBody(body) {
    /** @type {Record<string, any>[]} */
    const gens = [body.generation_config, body.generationConfig].filter(isPlainObject);
    if (gens.length === 0) return null;
    let level;
    let summaries;
    for (const gen of gens) {
        if (level === undefined) level = gen.thinking_level ?? gen.thinkingLevel;
        if (summaries === undefined) summaries = gen.thinking_summaries ?? gen.thinkingSummaries;
    }
    if (level === undefined && summaries === undefined) return null;
    /** @type {Record<string, any>} */
    const partial = { kind: 'interactions' };
    if (typeof level === 'string' && level) {
        partial.effort = level;
        partial.level = level;
    }
    if (typeof summaries === 'string' && summaries) partial.thinkingSummaries = summaries;
    return partial;
}

/**
 * Unified reasoning extractor shared by every ST request dialect. It checks
 * every cross-provider schema this plugin can emit on any native body:
 *   - Google Interactions `generation_config.thinking_level/thinking_summaries`
 *   - Responses `reasoning` object
 *   - Anthropic/toggle `thinking` object
 *   - Gemini `generationConfig.thinkingConfig` / `generation_config.thinkingConfig`
 *   - Anthropic `output_config.effort`
 *   - OpenAI `reasoning_effort`
 * so native reasoning from another provider is never silently dropped during
 * protocol translation.
 * @param {Record<string, any>} body
 * @param {{ dialect?: string }} [options]
 * @returns {Record<string, any> | null}
 */
function extractAnyReasoning(body, options = {}) {
    const dialect = typeof options.dialect === 'string' ? options.dialect : '';
    /** @type {Record<string, any>} */
    const partial = {};
    let kindSet = false;
    /** @param {string} kind */
    const setKind = (kind) => {
        partial.kind = kind;
        kindSet = true;
    };

    const interactionsThinking = extractInteractionsThinkingFromBody(body);
    if (interactionsThinking) {
        Object.assign(partial, interactionsThinking);
        kindSet = Boolean(partial.kind);
    }

    if (isPlainObject(body.reasoning)) {
        const reasoning = body.reasoning;
        setKind('nested');
        if (typeof reasoning.effort === 'string' && reasoning.effort) partial.effort = reasoning.effort;
        if (reasoning.max_tokens !== undefined || reasoning.maxTokens !== undefined) {
            partial.maxTokens = reasoning.max_tokens ?? reasoning.maxTokens;
            partial.useMaxTokens = true;
        }
        if (reasoning.exclude === true) partial.exclude = true;
        if (typeof reasoning.summary === 'string' && reasoning.summary) partial.summary = reasoning.summary;
    }

    if (isPlainObject(body.thinking)) {
        const thinking = body.thinking;
        const type = typeof thinking.type === 'string' ? thinking.type.toLowerCase() : '';
        const hasBudget = thinking.budget_tokens !== undefined || thinking.budgetTokens !== undefined;
        if (type === 'enabled') {
            setKind(hasBudget && dialect === 'st_anthropic' ? 'budget' : 'toggle');
            partial.enabled = true;
        } else if (type === 'disabled') {
            setKind('toggle');
            partial.enabled = false;
        } else if (type === 'adaptive') {
            setKind('adaptive');
            partial.enabled = true;
        }
        if (thinking.budget_tokens !== undefined) partial.budgetTokens = thinking.budget_tokens;
        if (thinking.budgetTokens !== undefined) partial.budgetTokens = thinking.budgetTokens;
        if (typeof thinking.clear_thinking === 'boolean') partial.clearThinking = thinking.clear_thinking;
        if (typeof thinking.display === 'string' && thinking.display) partial.display = thinking.display;
    }

    const genWrappers = [body.generationConfig, body.generation_config].filter(isPlainObject);
    const thinkingConfig = genWrappers
        .map(gen => (isPlainObject(gen.thinkingConfig)
            ? gen.thinkingConfig
            : (isPlainObject(gen.thinking_config) ? gen.thinking_config : null)))
        .find(Boolean) || null;
    if (thinkingConfig) {
        if (thinkingConfig.thinkingLevel !== undefined || thinkingConfig.thinking_level !== undefined) {
            const level = thinkingConfig.thinkingLevel ?? thinkingConfig.thinking_level;
            setKind('level');
            partial.level = typeof level === 'string' ? level : String(level);
            partial.effort = partial.level;
        } else if (thinkingConfig.thinkingBudget !== undefined || thinkingConfig.thinking_budget !== undefined) {
            setKind('budget');
        }
        if (thinkingConfig.thinkingBudget !== undefined || thinkingConfig.thinking_budget !== undefined) {
            partial.budgetTokens = thinkingConfig.thinkingBudget ?? thinkingConfig.thinking_budget;
        }
        if (thinkingConfig.includeThoughts !== undefined || thinkingConfig.include_thoughts !== undefined) {
            partial.includeThoughts = Boolean(thinkingConfig.includeThoughts ?? thinkingConfig.include_thoughts);
        }
        if ((partial.kind === 'budget' || partial.kind === 'level') && partial.budgetTokens !== undefined) {
            const budget = Number(partial.budgetTokens);
            if (Number.isFinite(budget)) partial.enabled = budget !== 0;
        }
    }

    if (isPlainObject(body.output_config) && typeof body.output_config.effort === 'string' && body.output_config.effort) {
        partial.effort = body.output_config.effort;
        if (!kindSet) setKind(dialect === 'st_anthropic' ? 'adaptive' : 'effort');
    }

    if (typeof body.reasoning_effort === 'string' && body.reasoning_effort) {
        partial.effort = body.reasoning_effort;
        if (!kindSet) setKind('effort');
    }

    if (Object.keys(partial).length === 0) return null;
    return createReasoningIR(partial);
}

// ---------------------------------------------------------------------------
// st_anthropic (claude)
// ---------------------------------------------------------------------------

/**
 * @param {Record<string, any>} body
 * @param {{ sourceId: string, warnings: string[] }} _context
 * @returns {Record<string, any>}
 */
function decodeAnthropicBody(body, _context) {
    /** @type {any[]} */
    const systemParts = [];
    if (typeof body.system === 'string' && body.system) {
        systemParts.push({ type: 'text', text: body.system });
    } else if (Array.isArray(body.system)) {
        for (const block of body.system) {
            if (!isPlainObject(block)) continue;
            if (typeof block.text === 'string' && block.text) systemParts.push({ type: 'text', text: block.text });
        }
    }

    /** @type {{ role: 'user' | 'assistant', content: any[] }[]} */
    const messages = [];
    for (const raw of Array.isArray(body.messages) ? body.messages : []) {
        if (!isPlainObject(raw)) continue;
        const role = raw.role === 'assistant' ? 'assistant' : 'user';
        /** @type {any[]} */
        const parts = [];
        if (typeof raw.content === 'string') {
            if (raw.content) parts.push({ type: 'text', text: raw.content });
        } else if (Array.isArray(raw.content)) {
            for (const block of raw.content) {
                if (typeof block === 'string') {
                    if (block) parts.push({ type: 'text', text: block });
                    continue;
                }
                if (!isPlainObject(block)) continue;
                switch (block.type) {
                    case 'text': {
                        if (typeof block.text === 'string') parts.push({ type: 'text', text: block.text });
                        break;
                    }
                    case 'thinking': {
                        parts.push({
                            type: 'thinking',
                            text: asString(block.thinking, ''),
                            ...(typeof block.signature === 'string' && block.signature ? { signature: block.signature } : {}),
                        });
                        break;
                    }
                    case 'image': {
                        const source = isPlainObject(block.source) ? block.source : {};
                        if (source.type === 'base64' && typeof source.data === 'string') {
                            parts.push({
                                type: 'image',
                                mediaType: asString(source.media_type || source.mediaType, 'image/png'),
                                data: source.data,
                            });
                        } else if (source.type === 'url' && typeof source.url === 'string') {
                            parts.push({ type: 'image', mediaType: '', url: source.url });
                        }
                        break;
                    }
                    case 'tool_use': {
                        const name = asString(block.name, '');
                        if (!name) break;
                        parts.push({
                            type: 'tool_call',
                            id: asString(block.id, `call_${parts.length}`),
                            name,
                            arguments: normalizeArguments(block.input),
                        });
                        break;
                    }
                    case 'tool_result': {
                        parts.push({
                            type: 'tool_result',
                            toolCallId: asString(block.tool_use_id, ''),
                            content: contentToText(block.content),
                            ...(block.is_error ? { isError: true } : {}),
                        });
                        break;
                    }
                    default: {
                        if (typeof block.text === 'string' && block.text) parts.push({ type: 'text', text: block.text });
                        break;
                    }
                }
            }
        }
        pushMessage(messages, role, parts);
    }

    /** @type {any[]} */
    const tools = [];
    let webSearch = false;
    for (const raw of Array.isArray(body.tools) ? body.tools : []) {
        if (!isPlainObject(raw)) continue;
        if (typeof raw.type === 'string' && raw.type !== 'custom') {
            if (raw.type.includes('web_search')) webSearch = true;
            continue;
        }
        if (typeof raw.name !== 'string' || !raw.name) continue;
        tools.push({
            name: raw.name,
            description: asString(raw.description, ''),
            parameters: isPlainObject(raw.input_schema)
                ? raw.input_schema
                : (isPlainObject(raw.parameters) ? raw.parameters : { type: 'object', properties: {} }),
        });
    }

    return {
        system: systemParts,
        messages,
        tools,
        toolChoice: rawAnthropicToolChoice(body.tool_choice),
        maxTokens: asIntOrNull(body.max_tokens),
        temperature: asFiniteNumber(body.temperature),
        topP: asFiniteNumber(body.top_p),
        topK: asFiniteNumber(body.top_k),
        stop: body.stop_sequences,
        reasoning: extractAnyReasoning(body, { dialect: 'st_anthropic' }),
        webSearch,
    };
}

/**
 * @param {unknown} choice
 */
function rawAnthropicToolChoice(choice) {
    if (isPlainObject(choice)) {
        if (choice.type === 'auto' || choice.type === 'any' || choice.type === 'none') return choice;
        if (choice.type === 'tool' && typeof choice.name === 'string') return { mode: 'required', name: choice.name };
    }
    return choice ?? null;
}

// ---------------------------------------------------------------------------
// st_gemini (makersuite, vertexai)
// ---------------------------------------------------------------------------

/**
 * @param {Record<string, any>} body
 * @param {{ sourceId: string, warnings: string[] }} _context
 * @returns {Record<string, any>}
 */
function decodeGeminiBody(body, _context) {
    /** @type {any[]} */
    const systemParts = [];
    const systemInstruction = isPlainObject(body.systemInstruction)
        ? body.systemInstruction
        : (isPlainObject(body.system_instruction) ? body.system_instruction : null);
    if (systemInstruction) {
        if (typeof systemInstruction === 'string' && systemInstruction) {
            systemParts.push({ type: 'text', text: systemInstruction });
        } else if (Array.isArray(systemInstruction.parts)) {
            for (const part of systemInstruction.parts) {
                if (isPlainObject(part) && typeof part.text === 'string' && part.text) {
                    systemParts.push({ type: 'text', text: part.text });
                }
            }
        }
    }

    /** @type {{ role: 'user' | 'assistant', content: any[] }[]} */
    const messages = [];
    /** @type {Map<string, string[]>} FIFO queues for parallel same-name calls */
    const toolNameToIds = new Map();
    let toolCounter = 0;

    for (const content of Array.isArray(body.contents) ? body.contents : []) {
        if (!isPlainObject(content)) continue;
        const role = content.role === 'model' ? 'assistant' : 'user';
        /** @type {any[]} */
        const parts = [];
        for (const part of Array.isArray(content.parts) ? content.parts : []) {
            if (!isPlainObject(part)) continue;
            if (part.functionCall && isPlainObject(part.functionCall)) {
                const name = asString(part.functionCall.name, '');
                if (!name) continue;
                const id = `call_${++toolCounter}_${name.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
                const queue = toolNameToIds.get(name) || [];
                queue.push(id);
                toolNameToIds.set(name, queue);
                parts.push({
                    type: 'tool_call',
                    id,
                    name,
                    arguments: normalizeArguments(part.functionCall.args ?? part.functionCall.arguments),
                    ...(typeof part.thoughtSignature === 'string' && part.thoughtSignature ? { signature: part.thoughtSignature } : {}),
                });
                continue;
            }
            if (part.functionResponse && isPlainObject(part.functionResponse)) {
                const name = asString(part.functionResponse.name, '');
                const response = part.functionResponse.response;
                const queue = name ? toolNameToIds.get(name) : undefined;
                const queuedId = queue && queue.length > 0 ? queue.shift() : undefined;
                const toolCallId = queuedId || name || `call_${++toolCounter}`;
                /** @type {string} */
                let resultText;
                if (isPlainObject(response) && typeof response.content === 'string') {
                    resultText = response.content;
                } else if (typeof response === 'string') {
                    resultText = response;
                } else {
                    try {
                        resultText = JSON.stringify(response ?? {});
                    } catch {
                        resultText = '';
                    }
                }
                parts.push({
                    type: 'tool_result',
                    toolCallId,
                    ...(name ? { name } : {}),
                    content: resultText,
                });
                continue;
            }
            if (part.inlineData && isPlainObject(part.inlineData)) {
                if (typeof part.inlineData.data === 'string') {
                    parts.push({
                        type: 'image',
                        mediaType: asString(part.inlineData.mimeType || part.inlineData.mime_type, 'image/png'),
                        data: part.inlineData.data,
                    });
                }
                continue;
            }
            if (part.thought === true) {
                if (typeof part.text === 'string' && part.text) {
                    parts.push({
                        type: 'thinking',
                        text: part.text,
                        ...(typeof part.thoughtSignature === 'string' && part.thoughtSignature ? { signature: part.thoughtSignature } : {}),
                    });
                }
                continue;
            }
            if (typeof part.text === 'string') {
                parts.push({
                    type: 'text',
                    text: part.text,
                    ...(typeof part.thoughtSignature === 'string' && part.thoughtSignature ? { signature: part.thoughtSignature } : {}),
                });
            }
        }
        pushMessage(messages, role, parts);
    }

    /** @type {any[]} */
    const tools = [];
    let webSearch = false;
    for (const tool of Array.isArray(body.tools) ? body.tools : []) {
        if (!isPlainObject(tool)) continue;
        const declarations = Array.isArray(tool.function_declarations)
            ? tool.function_declarations
            : (Array.isArray(tool.functionDeclarations) ? tool.functionDeclarations : null);
        if (declarations) {
            for (const fn of declarations) {
                if (!isPlainObject(fn)) continue;
                if (typeof fn.name !== 'string' || !fn.name) continue;
                tools.push({
                    name: fn.name,
                    description: asString(fn.description, ''),
                    parameters: isPlainObject(fn.parameters) ? fn.parameters : { type: 'object', properties: {} },
                });
            }
        }
        if (tool.google_search || tool.googleSearch || tool.google_search_retrieval || tool.googleSearchRetrieval) {
            webSearch = true;
        }
    }

    const toolConfig = isPlainObject(body.toolConfig)
        ? body.toolConfig
        : (isPlainObject(body.tool_config) ? body.tool_config : null);
    const functionCalling = toolConfig && isPlainObject(toolConfig.functionCallingConfig)
        ? toolConfig.functionCallingConfig
        : (toolConfig && isPlainObject(toolConfig.function_calling_config) ? toolConfig.function_calling_config : null);

    const gen = isPlainObject(body.generationConfig)
        ? body.generationConfig
        : (isPlainObject(body.generation_config) ? body.generation_config : {});

    return {
        system: systemParts,
        messages,
        tools,
        toolChoice: functionCalling ? { mode: functionCalling.mode, allowedFunctionNames: functionCalling.allowedFunctionNames } : null,
        maxTokens: asIntOrNull(gen.maxOutputTokens ?? gen.max_output_tokens),
        temperature: asFiniteNumber(gen.temperature),
        topP: asFiniteNumber(gen.topP ?? gen.top_p),
        topK: asFiniteNumber(gen.topK ?? gen.top_k),
        stop: gen.stopSequences ?? gen.stop_sequences,
        reasoning: extractAnyReasoning(body, { dialect: 'st_gemini' }),
        webSearch,
        safetySettings: Array.isArray(body.safetySettings) ? body.safetySettings : [],
    };
}
