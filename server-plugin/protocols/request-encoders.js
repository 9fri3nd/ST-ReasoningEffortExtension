/**
 * Canonical IR -> upstream wire protocol request encoders.
 *
 * Every encoder returns `{ body, warnings }` and never mutates the IR. Bodies
 * are assembled field-by-field from the IR, so provider-rejected fields (e.g.
 * presence_penalty / frequency_penalty / n / logit_bias for OpenAI Responses)
 * can never leak through from the source-native body.
 */

import {
    isPlainObject,
    joinTextParts,
    stringifyArguments,
    canonicalEffort,
    normalizeEffortValue,
    stripForbiddenKeys,
} from './canonical-ir.js';
import { normalizeProtocolConfig } from './index.js';

/**
 * @param {string} wireProtocol
 * @param {any} ir
 * @param {any} [context]
 * @returns {{ body: Record<string, any>, warnings: string[] }}
 */
export function encodeWireRequest(wireProtocol, ir, context = {}) {
    const enrichedContext = context && typeof context === 'object' ? { ...context, wireProtocol } : { wireProtocol };
    switch (wireProtocol) {
        case 'openai_chat':
            return encodeOpenAIChatRequest(ir, enrichedContext);
        case 'openai_responses':
            return encodeOpenAIResponsesRequest(ir, enrichedContext);
        case 'anthropic_messages':
            return encodeAnthropicMessagesRequest(ir, enrichedContext);
        case 'gemini_generate':
        case 'vertex_generate':
            return encodeGeminiRequest(ir, enrichedContext);
        case 'google_interactions':
            return encodeGoogleInteractionsRequest(ir, enrichedContext);
        case 'mistral_conversations':
            return encodeMistralConversationsRequest(ir, enrichedContext);
        default:
            throw new Error(`Unsupported wire protocol: "${String(wireProtocol)}".`);
    }
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/**
 * @param {unknown} value
 * @returns {Record<string, any>}
 */
function defaultParameters(value) {
    return isPlainObject(value) ? stripForbiddenKeys(value) : { type: 'object', properties: {} };
}

/**
 * @param {Record<string, any>} part
 * @returns {string}
 */
function imageDataUrl(part) {
    if (part.data) return `data:${part.mediaType || 'image/png'};base64,${part.data}`;
    return typeof part.url === 'string' ? part.url : '';
}

/**
 * Build ordered canonical text chunks from translated content parts.
 * @param {any[]} parts
 * @returns {{ texts: string[], images: any[], toolCalls: any[], toolResults: any[], thinking: any[] }}
 */
function splitParts(parts) {
    const texts = [];
    const images = [];
    const toolCalls = [];
    const toolResults = [];
    const thinking = [];
    for (const part of Array.isArray(parts) ? parts : []) {
        if (!isPlainObject(part)) continue;
        if (part.type === 'text') {
            if (typeof part.text === 'string' && part.text.length > 0) texts.push(part.text);
        } else if (part.type === 'image') {
            images.push(part);
        } else if (part.type === 'tool_call') {
            toolCalls.push(part);
        } else if (part.type === 'tool_result') {
            toolResults.push(part);
        } else if (part.type === 'thinking') {
            thinking.push(part);
        }
    }
    return { texts, images, toolCalls, toolResults, thinking };
}

// ---------------------------------------------------------------------------
// OpenAI Chat Completions
// ---------------------------------------------------------------------------

/**
 * @param {any} ir
 * @param {any} [context]
 * @returns {{ body: Record<string, any>, warnings: string[] }}
 */
export function encodeOpenAIChatRequest(ir, context = {}) {
    /** @type {string[]} */
    const warnings = [];
    const sourceId = typeof context.sourceId === 'string' ? context.sourceId : '';
    const model = ir.model || (typeof context.model === 'string' ? context.model : '');
    /** @type {any[]} */
    const messages = [];

    const systemText = joinTextParts(ir.system);
    if (systemText) messages.push({ role: 'system', content: systemText });

    for (const message of ir.messages) {
        const { texts, images, toolCalls, toolResults } = splitParts(message.content);
        if (message.role === 'assistant') {
            if (!texts.length && !toolCalls.length) continue;
            /** @type {Record<string, any>} */
            const assistant = {
                role: 'assistant',
                content: texts.length ? texts.join('\n') : null,
            };
            if (toolCalls.length) {
                assistant.tool_calls = toolCalls.map((part, index) => ({
                    id: part.id || `call_${index}`,
                    type: 'function',
                    function: {
                        name: part.name,
                        arguments: stringifyArguments(part.arguments),
                    },
                }));
            }
            messages.push(assistant);
            continue;
        }

        for (const result of toolResults) {
            messages.push({
                role: 'tool',
                tool_call_id: result.toolCallId || '',
                content: typeof result.content === 'string' ? result.content : stringifyArguments(result.content),
            });
        }
        if (!texts.length && !images.length) continue;
        if (!images.length) {
            messages.push({ role: 'user', content: texts.join('\n') });
            continue;
        }
        /** @type {any[]} */
        const content = [];
        for (const part of message.content) {
            if (!isPlainObject(part)) continue;
            if (part.type === 'text' && part.text) content.push({ type: 'text', text: part.text });
            else if (part.type === 'image') {
                const url = imageDataUrl(part);
                if (url) content.push({ type: 'image_url', image_url: { url } });
                else warnings.push('Dropped an image without data or URL while encoding OpenAI chat content.');
            }
        }
        messages.push({ role: 'user', content });
    }

    if (messages.length === 0) messages.push({ role: 'user', content: '' });

    /** @type {Record<string, any>} */
    const body = {
        model,
        messages,
        stream: Boolean(ir.stream),
    };
    if (ir.maxTokens !== null) body.max_tokens = ir.maxTokens;
    if (ir.temperature !== null) body.temperature = ir.temperature;
    if (ir.topP !== null) body.top_p = ir.topP;
    if (Array.isArray(ir.stop) && ir.stop.length) body.stop = [...ir.stop];
    if (ir.tools.length) {
        body.tools = ir.tools.map(tool => ({
            type: 'function',
            function: {
                name: tool.name,
                description: tool.description || '',
                parameters: defaultParameters(tool.parameters),
            },
        }));
        const choice = encodeOpenAIToolChoice(ir.toolChoice);
        if (choice !== null) body.tool_choice = choice;
    }
    const reasoningFields = buildOpenAIChatReasoning(ir.reasoning, sourceId, warnings);
    for (const [key, value] of Object.entries(reasoningFields)) {
        body[key] = value;
    }
    return { body, warnings };
}

/**
 * @param {unknown} choice
 */
function encodeOpenAIToolChoice(choice) {
    if (!isPlainObject(choice) || typeof choice.mode !== 'string') return null;
    if (choice.mode === 'none') return 'none';
    if (choice.mode === 'required') {
        if (typeof choice.name === 'string' && choice.name) {
            return { type: 'function', function: { name: choice.name } };
        }
        return 'required';
    }
    return 'auto';
}

/**
 * @param {Record<string, any> | null} reasoning
 * @param {string} sourceId
 * @param {string[]} warnings
 * @returns {Record<string, any>}
 */
function buildOpenAIChatReasoning(reasoning, sourceId, warnings) {
    if (!isPlainObject(reasoning)) return {};
    /** @type {Record<string, any>} */
    const out = {};
    const effort = canonicalEffort(reasoning);
    const explicitEffort = typeof reasoning.effort === 'string' && reasoning.effort ? reasoning.effort : null;

    if (reasoning.kind === 'nested') {
        /** @type {Record<string, any>} */
        const nested = {};
        if (reasoning.useMaxTokens && reasoning.maxTokens !== null) nested.max_tokens = reasoning.maxTokens;
        else if (explicitEffort) nested.effort = normalizeEffortValue(explicitEffort);
        if (reasoning.exclude === true) nested.exclude = true;
        if (Object.keys(nested).length > 0) out.reasoning = nested;
        return out;
    }

    const toggleSources = sourceId === 'deepseek' || sourceId === 'zai' || sourceId === 'moonshot';
    const wantsToggle = reasoning.kind === 'toggle'
        || (toggleSources && (reasoning.enabled !== null || reasoning.clearThinking !== null));
    let disabled = false;
    if (wantsToggle) {
        const enabled = reasoning.enabled !== false && effort !== 'none';
        disabled = !enabled;
        /** @type {Record<string, any>} */
        const thinking = { type: enabled ? 'enabled' : 'disabled' };
        if (reasoning.clearThinking === true || reasoning.clearThinking === false) {
            thinking.clear_thinking = reasoning.clearThinking;
        }
        out.thinking = thinking;
    }

    /** @type {string | null} */
    let reasoningEffort = null;
    if (explicitEffort) reasoningEffort = normalizeEffortValue(explicitEffort);
    else if (['budget', 'level', 'adaptive', 'responses', 'interactions'].includes(reasoning.kind)) {
        reasoningEffort = effort;
    }
    if (reasoningEffort && !disabled) {
        out.reasoning_effort = reasoningEffort;
    } else if (reasoningEffort === 'none' && !wantsToggle) {
        out.reasoning_effort = 'none';
    }
    if (warnings.length === 0 && reasoning.effort && !reasoningEffort) {
        warnings.push(`Reasoning effort "${String(reasoning.effort)}" could not be mapped for OpenAI chat.`);
    }
    return out;
}

// ---------------------------------------------------------------------------
// OpenAI Responses
// ---------------------------------------------------------------------------

/**
 * @param {any} ir
 * @param {any} [context]
 * @returns {{ body: Record<string, any>, warnings: string[] }}
 */
export function encodeOpenAIResponsesRequest(ir, context = {}) {
    /** @type {string[]} */
    const warnings = [];
    const protocol = normalizeProtocolConfig(context.protocol);
    const model = ir.model || (typeof context.model === 'string' ? context.model : '');
    /** @type {any[]} */
    const input = [];

    for (const message of ir.messages) {
        const { texts, images, toolCalls, toolResults } = splitParts(message.content);
        if (message.role === 'assistant') {
            if (texts.length) {
                input.push({
                    role: 'assistant',
                    content: texts.map(text => ({ type: 'output_text', text })),
                });
            }
            for (const part of toolCalls) {
                input.push({
                    type: 'function_call',
                    call_id: part.id || `call_${input.length}`,
                    name: part.name,
                    arguments: stringifyArguments(part.arguments),
                });
            }
            continue;
        }
        // OpenAI Responses requires function_call_output items to immediately
        // follow the matching function_call, so emit tool results BEFORE any
        // trailing user text from the same IR turn.
        for (const result of toolResults) {
            input.push({
                type: 'function_call_output',
                call_id: result.toolCallId || '',
                output: typeof result.content === 'string' ? result.content : stringifyArguments(result.content),
            });
        }
        const userContent = [];
        for (const text of texts) userContent.push({ type: 'input_text', text });
        for (const part of images) {
            const imageUrl = imageDataUrl(part);
            if (imageUrl) userContent.push({ type: 'input_image', image_url: imageUrl });
            else warnings.push('Dropped an image without data or URL while encoding OpenAI Responses input.');
        }
        if (userContent.length) input.push({ role: 'user', content: userContent });
    }

    if (input.length === 0) {
        input.push({ role: 'user', content: [{ type: 'input_text', text: '' }] });
    }

    /** @type {Record<string, any>} */
    const body = {
        model,
        input,
        store: Boolean(protocol.responsesStore),
        stream: Boolean(ir.stream),
    };
    const instructions = joinTextParts(ir.system);
    if (instructions) body.instructions = instructions;
    if (ir.maxTokens !== null) body.max_output_tokens = ir.maxTokens;
    if (ir.temperature !== null) body.temperature = ir.temperature;
    if (ir.topP !== null) body.top_p = ir.topP;

    /** @type {any[]} */
    const tools = ir.tools.map(tool => ({
        type: 'function',
        name: tool.name,
        description: tool.description || '',
        parameters: defaultParameters(tool.parameters),
    }));
    if (protocol.responsesWebSearch || ir.webSearch) tools.push({ type: 'web_search_preview' });
    if (tools.length) body.tools = tools;
    if (ir.tools.length && ir.toolChoice) {
        const choice = encodeResponsesToolChoice(ir.toolChoice);
        if (choice !== null) body.tool_choice = choice;
    }
    if (protocol.responsesVerbosity) {
        body.text = { verbosity: protocol.responsesVerbosity };
    }
    const reasoning = buildResponsesReasoning(ir.reasoning, protocol);
    if (reasoning) body.reasoning = reasoning;
    return { body, warnings };
}

/**
 * @param {unknown} choice
 */
function encodeResponsesToolChoice(choice) {
    if (!isPlainObject(choice) || typeof choice.mode !== 'string') return null;
    if (choice.mode === 'none') return 'none';
    if (choice.mode === 'required') {
        if (typeof choice.name === 'string' && choice.name) {
            return { type: 'function', name: choice.name };
        }
        return 'required';
    }
    return 'auto';
}

/**
 * @param {Record<string, any> | null} reasoning
 * @param {Record<string, any>} protocol normalized protocol config
 * @returns {{ effort?: string, summary?: string } | null}
 */
export function buildResponsesReasoning(reasoning, protocol) {
    if (!isPlainObject(reasoning)) return null;
    /** @type {{ effort?: string, summary?: string }} */
    const out = {};
    const effort = canonicalEffort(reasoning);
    if (effort) out.effort = effort;
    const schemaSummary = typeof reasoning.summary === 'string' ? reasoning.summary : '';
    const protocolSummary = protocol.responsesSummary || '';
    const summary = schemaSummary && schemaSummary !== 'auto'
        ? schemaSummary
        : (protocolSummary || schemaSummary);
    if (summary) out.summary = summary;
    return Object.keys(out).length > 0 ? out : null;
}

// ---------------------------------------------------------------------------
// Anthropic Messages
// ---------------------------------------------------------------------------

/**
 * @param {any} ir
 * @param {any} [context]
 * @returns {{ body: Record<string, any>, warnings: string[] }}
 */
export function encodeAnthropicMessagesRequest(ir, context = {}) {
    /** @type {string[]} */
    const warnings = [];
    const model = ir.model || (typeof context.model === 'string' ? context.model : '');

    const systemBlocks = ir.system
        .filter(part => part.type === 'text' && part.text)
        .map(part => ({ type: 'text', text: part.text }));

    /** @type {{ role: 'user' | 'assistant', content: any[] }[]} */
    const merged = [];
    for (const message of ir.messages) {
        const role = message.role === 'assistant' ? 'assistant' : 'user';
        /** @type {any[]} */
        const blocks = [];
        for (const part of message.content) {
            if (!isPlainObject(part)) continue;
            if (part.type === 'text') {
                if (part.text) blocks.push({ type: 'text', text: part.text });
            } else if (part.type === 'image') {
                if (part.data) {
                    blocks.push({
                        type: 'image',
                        source: { type: 'base64', media_type: part.mediaType || 'image/png', data: part.data },
                    });
                } else if (part.url) {
                    blocks.push({ type: 'image', source: { type: 'url', url: part.url } });
                }
            } else if (part.type === 'tool_call') {
                blocks.push({
                    type: 'tool_use',
                    id: part.id || `toolu_${blocks.length}`,
                    name: part.name,
                    input: isPlainObject(part.arguments) ? part.arguments : {},
                });
            } else if (part.type === 'tool_result') {
                blocks.push({
                    type: 'tool_result',
                    tool_use_id: part.toolCallId || '',
                    content: typeof part.content === 'string' ? part.content : stringifyArguments(part.content),
                    ...(part.isError ? { is_error: true } : {}),
                });
            } else if (part.type === 'thinking') {
                // Anthropic only accepts signed thinking blocks back in history.
                if (typeof part.signature === 'string' && part.signature) {
                    blocks.push({ type: 'thinking', thinking: part.text || '', signature: part.signature });
                }
            }
        }
        if (!blocks.length) continue;
        const last = merged[merged.length - 1];
        if (last && last.role === role) {
            last.content.push(...blocks);
        } else {
            merged.push({ role, content: blocks });
        }
    }
    if (merged.length === 0) {
        merged.push({ role: 'user', content: [{ type: 'text', text: '.' }] });
    }
    if (merged[0].role !== 'user') {
        merged.unshift({ role: 'user', content: [{ type: 'text', text: '.' }] });
    }

    /** @type {Record<string, any>} */
    const body = {
        model,
        messages: merged,
        max_tokens: ir.maxTokens !== null && ir.maxTokens > 0 ? ir.maxTokens : 4096,
        stream: Boolean(ir.stream),
    };
    if (systemBlocks.length) body.system = systemBlocks;
    if (Array.isArray(ir.stop) && ir.stop.length) body.stop_sequences = [...ir.stop];
    if (ir.temperature !== null) body.temperature = ir.temperature;
    if (ir.topP !== null) body.top_p = ir.topP;
    if (ir.topK !== null && ir.topK > 0) body.top_k = ir.topK;

    if (ir.tools.length) {
        body.tools = ir.tools.map(tool => ({
            name: tool.name,
            description: tool.description || '',
            input_schema: defaultParameters(tool.parameters),
        }));
        const choice = encodeAnthropicToolChoice(ir.toolChoice);
        if (choice !== null) body.tool_choice = choice;
    }

    const reasoning = buildAnthropicReasoning(ir.reasoning, warnings);
    if (reasoning.thinking) {
        body.thinking = reasoning.thinking;
        if (reasoning.output_config) body.output_config = reasoning.output_config;
        // Anthropic invariant: max_tokens must be strictly greater than
        // thinking.budget_tokens when budget thinking is enabled.
        if (body.thinking.type === 'enabled') {
            const budget = Number(body.thinking.budget_tokens);
            if (Number.isFinite(budget) && budget > 0 && !(Number(body.max_tokens) > budget)) {
                const bumped = Math.floor(budget) + 1024;
                warnings.push(`Claude max_tokens (${String(body.max_tokens)}) must exceed thinking.budget_tokens (${Math.floor(budget)}); raised to ${bumped}.`);
                body.max_tokens = bumped;
            }
        }
        // Anthropic rejects custom sampling parameters when thinking is enabled.
        let stripped = false;
        for (const key of ['temperature', 'top_p', 'top_k']) {
            if (Object.hasOwn(body, key)) {
                delete body[key];
                stripped = true;
            }
        }
        if (stripped) {
            warnings.push('Removed Anthropic sampling parameters (temperature/top_p/top_k) because thinking is enabled.');
        }
    }
    return { body, warnings };
}

/**
 * @param {unknown} choice
 */
function encodeAnthropicToolChoice(choice) {
    if (!isPlainObject(choice) || typeof choice.mode !== 'string') return null;
    if (choice.mode === 'none') return { type: 'none' };
    if (choice.mode === 'required') {
        if (typeof choice.name === 'string' && choice.name) {
            return { type: 'tool', name: choice.name };
        }
        return { type: 'any' };
    }
    return { type: 'auto' };
}

/**
 * @param {string} effort
 * @returns {string}
 */
function mapAnthropicEffort(effort) {
    const lower = normalizeEffortValue(effort) || 'medium';
    if (lower === 'minimal') return 'low';
    if (lower === 'xhigh' || lower === 'max') return 'max';
    return lower;
}

/**
 * @param {Record<string, any> | null} reasoning
 * @param {string[]} warnings
 * @returns {{ thinking?: Record<string, any>, output_config?: Record<string, any> }}
 */
export function buildAnthropicReasoning(reasoning, warnings = []) {
    if (!isPlainObject(reasoning)) return {};
    const effort = canonicalEffort(reasoning);
    const disabled = reasoning.enabled === false || effort === 'none';

    if (reasoning.kind === 'budget' || (reasoning.kind === 'toggle' && !disabled)) {
        if (disabled) return {};
        let budget = reasoning.budgetTokens !== null ? Number(reasoning.budgetTokens) : 8192;
        if (!Number.isFinite(budget) || budget <= 0) budget = 8192;
        budget = Math.floor(budget);
        if (budget < 1024) {
            warnings.push('Claude thinking budget must be at least 1024; raised to 1024.');
            budget = 1024;
        }
        return { thinking: { type: 'enabled', budget_tokens: budget } };
    }

    if (disabled) return {};

    const hasAdaptiveSignals = reasoning.kind === 'adaptive'
        || reasoning.kind === 'effort'
        || reasoning.kind === 'level'
        || reasoning.kind === 'nested'
        || reasoning.kind === 'responses'
        || reasoning.kind === 'interactions'
        || reasoning.enabled === true
        || Boolean(effort);
    if (!hasAdaptiveSignals) {
        if (reasoning.display === 'summarized' || reasoning.display === 'omitted') {
            return { thinking: { type: 'adaptive', display: reasoning.display } };
        }
        return {};
    }

    /** @type {Record<string, any>} */
    const thinking = { type: 'adaptive' };
    if (reasoning.display === 'summarized' || reasoning.display === 'omitted') {
        thinking.display = reasoning.display;
    }
    /** @type {{ thinking: Record<string, any>, output_config?: Record<string, any> }} */
    const out = { thinking };
    if (effort && effort !== 'none') {
        out.output_config = { effort: mapAnthropicEffort(effort) };
    }
    return out;
}

// ---------------------------------------------------------------------------
// Google Gemini generateContent / Vertex generateContent
// ---------------------------------------------------------------------------

/**
 * @param {any} ir
 * @param {any} [context]
 * @returns {{ body: Record<string, any>, warnings: string[] }}
 */
export function encodeGeminiRequest(ir, context = {}) {
    /** @type {string[]} */
    const warnings = [];
    const sourceId = typeof context.sourceId === 'string' ? context.sourceId : '';
    const model = ir.model || (typeof context.model === 'string' ? context.model : '');

    /** @type {Map<string, string>} */
    const toolNameById = new Map();
    for (const message of ir.messages) {
        for (const part of message.content) {
            if (isPlainObject(part) && part.type === 'tool_call' && part.id && part.name) {
                toolNameById.set(String(part.id), String(part.name));
            }
        }
    }

    /** @type {{ role: 'user' | 'model', parts: any[] }[]} */
    const contents = [];
    for (const message of ir.messages) {
        const role = message.role === 'assistant' ? 'model' : 'user';
        /** @type {any[]} */
        const parts = [];
        for (const part of message.content) {
            if (!isPlainObject(part)) continue;
            if (part.type === 'text') {
                if (part.text) {
                    parts.push({
                        text: part.text,
                        ...(typeof part.signature === 'string' && part.signature ? { thoughtSignature: part.signature } : {}),
                    });
                }
            } else if (part.type === 'image') {
                if (part.data) {
                    parts.push({
                        inlineData: {
                            mimeType: part.mediaType || 'image/png',
                            data: part.data,
                        },
                    });
                } else {
                    warnings.push('Gemini inlineData requires base64 image data; dropped an image URL.');
                }
            } else if (part.type === 'tool_call') {
                const signature = typeof part.signature === 'string' && part.signature
                    ? part.signature
                    : (/gemini-3/i.test(model) ? 'skip_thought_signature_validator' : null);
                parts.push({
                    functionCall: {
                        name: part.name,
                        args: isPlainObject(part.arguments) ? part.arguments : {},
                    },
                    ...(signature ? { thoughtSignature: signature } : {}),
                });
            } else if (part.type === 'tool_result') {
                const name = part.name || toolNameById.get(String(part.toolCallId || '')) || 'unknown';
                parts.push({
                    functionResponse: {
                        name,
                        response: {
                            name,
                            content: typeof part.content === 'string' ? part.content : stringifyArguments(part.content),
                        },
                    },
                });
            } else if (part.type === 'thinking') {
                if (typeof part.signature === 'string' && part.signature) {
                    parts.push({ text: part.text || '', thought: true, thoughtSignature: part.signature });
                }
            }
        }
        if (!parts.length) continue;
        const last = contents[contents.length - 1];
        if (last && last.role === role) last.parts.push(...parts);
        else contents.push({ role, parts });
    }
    if (contents.length === 0) contents.push({ role: 'user', parts: [{ text: '.' }] });

    /** @type {Record<string, any>} */
    const body = { contents };
    const systemParts = ir.system
        .filter(part => part.type === 'text' && part.text)
        .map(part => ({ text: part.text }));
    if (systemParts.length) body.systemInstruction = { parts: systemParts };
    if (Array.isArray(ir.safetySettings) && ir.safetySettings.length > 0) {
        body.safetySettings = ir.safetySettings.map(item => stripForbiddenKeys(item));
    }

    /** @type {Record<string, any>} */
    const generationConfig = {};
    if (ir.maxTokens !== null) generationConfig.maxOutputTokens = ir.maxTokens;
    if (ir.temperature !== null) generationConfig.temperature = ir.temperature;
    if (ir.topP !== null) generationConfig.topP = ir.topP;
    if (ir.topK !== null && ir.topK > 0) generationConfig.topK = ir.topK;
    if (Array.isArray(ir.stop) && ir.stop.length) generationConfig.stopSequences = [...ir.stop];
    const thinkingConfig = buildGeminiThinkingConfig(ir.reasoning, {
        sourceId,
        warnings,
        wireProtocol: context.wireProtocol,
        protocol: context.protocol,
    });
    if (thinkingConfig) generationConfig.thinkingConfig = thinkingConfig;
    if (Object.keys(generationConfig).length > 0) body.generationConfig = generationConfig;

    /** @type {any[]} */
    const tools = [];
    if (ir.tools.length) {
        tools.push({
            function_declarations: ir.tools.map(tool => ({
                name: tool.name,
                description: tool.description || '',
                parameters: defaultParameters(tool.parameters),
            })),
        });
    }
    if (ir.webSearch) tools.push({ google_search: {} });
    if (tools.length) body.tools = tools;
    if (ir.tools.length && ir.toolChoice) {
        const config = encodeGeminiToolChoice(ir.toolChoice);
        if (config) body.toolConfig = { functionCallingConfig: config };
    }
    return { body, warnings };
}

/**
 * @param {unknown} choice
 */
function encodeGeminiToolChoice(choice) {
    if (!isPlainObject(choice) || typeof choice.mode !== 'string') return null;
    if (choice.mode === 'none') return { mode: 'NONE' };
    if (choice.mode === 'required') {
        if (typeof choice.name === 'string' && choice.name) {
            return { mode: 'ANY', allowedFunctionNames: [choice.name] };
        }
        return { mode: 'ANY' };
    }
    return { mode: 'AUTO' };
}

/**
 * @param {Record<string, any> | null} reasoning
 * @param {{ sourceId?: string, warnings?: string[], wireProtocol?: string, protocol?: any }} context
 * @returns {Record<string, any> | null}
 */
export function buildGeminiThinkingConfig(reasoning, context = {}) {
    if (!isPlainObject(reasoning)) return null;
    const warnings = context.warnings || [];
    const effort = canonicalEffort(reasoning);
    /** @type {Record<string, any>} */
    const thinkingConfig = {};

    const levelKinds = ['level', 'effort', 'adaptive', 'nested', 'responses', 'interactions'];
    if (levelKinds.includes(reasoning.kind)) {
        if (effort === 'none') {
            thinkingConfig.thinkingBudget = 0;
        } else if (effort) {
            if (effort === 'minimal' || effort === 'low' || effort === 'medium' || effort === 'high') {
                thinkingConfig.thinkingLevel = effort;
            } else if (effort === 'xhigh' || effort === 'max') {
                warnings.push(`Gemini thinking level does not support "${effort}"; using "high".`);
                thinkingConfig.thinkingLevel = 'high';
            } else {
                thinkingConfig.thinkingLevel = effort;
            }
        }
    } else if (reasoning.kind === 'budget' || reasoning.kind === 'toggle') {
        const enabled = reasoning.enabled !== false && effort !== 'none';
        if (!enabled) {
            thinkingConfig.thinkingBudget = 0;
        } else {
            const budget = reasoning.budgetTokens !== null ? Math.floor(Number(reasoning.budgetTokens)) : 8192;
            thinkingConfig.thinkingBudget = Number.isFinite(budget) ? budget : 8192;
        }
    } else if (effort) {
        if (effort === 'none') thinkingConfig.thinkingBudget = 0;
        else if (effort === 'minimal' || effort === 'low' || effort === 'medium' || effort === 'high') thinkingConfig.thinkingLevel = effort;
        else if (effort === 'xhigh' || effort === 'max') thinkingConfig.thinkingLevel = 'high';
        else thinkingConfig.thinkingLevel = effort;
    } else if (reasoning.includeThoughts === null) {
        return null;
    }

    let includeThoughts = reasoning.includeThoughts;
    if (includeThoughts === null) includeThoughts = reasoning.enabled !== false;
    const vertexTarget = context.sourceId === 'vertexai'
        || context.wireProtocol === 'vertex_generate'
        || context.protocol?.mode === 'vertex_generate';
    if (vertexTarget && thinkingConfig.thinkingBudget === 0 && includeThoughts) {
        warnings.push('Vertex AI does not allow includeThoughts when thinkingBudget is 0; set includeThoughts=false.');
        includeThoughts = false;
    }
    thinkingConfig.includeThoughts = Boolean(includeThoughts);
    return thinkingConfig;
}

// ---------------------------------------------------------------------------
// Google Interactions
// ---------------------------------------------------------------------------

/**
 * @param {any} ir
 * @param {any} [context]
 * @returns {{ body: Record<string, any>, warnings: string[] }}
 */
export function encodeGoogleInteractionsRequest(ir, context = {}) {
    /** @type {string[]} */
    const warnings = [];
    const protocol = normalizeProtocolConfig(context.protocol);
    const model = ir.model || (typeof context.model === 'string' ? context.model : '');

    /** @type {Map<string, string>} */
    const toolNameById = new Map();
    for (const message of ir.messages) {
        for (const part of message.content) {
            if (isPlainObject(part) && part.type === 'tool_call' && part.id && part.name) {
                toolNameById.set(String(part.id), String(part.name));
            }
        }
    }

    // CRITICAL INVARIANT: input items NEVER carry `role: 'user'`; they always
    // use the typed `user_input` / `model_output` / `function_*` item types.
    /** @type {any[]} */
    const input = [];
    for (const message of ir.messages) {
        if (message.role === 'assistant') {
            /** @type {any[]} */
            const content = [];
            for (const part of message.content) {
                if (!isPlainObject(part)) continue;
                if (part.type === 'text' && part.text) content.push({ type: 'text', text: part.text });
                else if (part.type === 'image' && part.data) {
                    content.push({ type: 'image', data: part.data, mime_type: part.mediaType || 'image/png' });
                }
            }
            if (content.length) input.push({ type: 'model_output', content });
            for (const part of message.content) {
                if (isPlainObject(part) && part.type === 'tool_call') {
                    input.push({
                        type: 'function_call',
                        id: part.id || `call_${input.length}`,
                        name: part.name,
                        arguments: isPlainObject(part.arguments) ? part.arguments : {},
                    });
                }
            }
            continue;
        }

        /** @type {any[]} */
        const content = [];
        for (const part of message.content) {
            if (!isPlainObject(part)) continue;
            if (part.type === 'text' && part.text) {
                content.push({ type: 'text', text: part.text });
            } else if (part.type === 'image') {
                if (part.data) content.push({ type: 'image', data: part.data, mime_type: part.mediaType || 'image/png' });
                else warnings.push('Google Interactions requires base64 image data; dropped an image URL.');
            } else if (part.type === 'tool_result') {
                const name = part.name || toolNameById.get(String(part.toolCallId || '')) || '';
                input.push({
                    type: 'function_result',
                    name,
                    call_id: part.toolCallId || '',
                    result: {
                        content: [{ type: 'text', text: typeof part.content === 'string' ? part.content : stringifyArguments(part.content) }],
                    },
                });
            }
        }
        if (content.length) input.push({ type: 'user_input', content });
    }
    if (input.length === 0) input.push({ type: 'user_input', content: [{ type: 'text', text: '' }] });

    /** @type {Record<string, any>} */
    const body = { model };

    const systemText = joinTextParts(ir.system);
    if (systemText) body.system_instruction = systemText;

    body.input = input;

    /** @type {Record<string, any>} */
    const generationConfig = {};
    if (ir.temperature !== null) generationConfig.temperature = ir.temperature;
    if (ir.topP !== null) generationConfig.top_p = ir.topP;
    if (ir.maxTokens !== null) generationConfig.max_output_tokens = ir.maxTokens;
    const thinkingLevel = interactionsThinkingLevel(ir.reasoning);
    if (thinkingLevel) generationConfig.thinking_level = thinkingLevel;
    const schemaSummaries = isPlainObject(ir.reasoning) && typeof ir.reasoning.thinkingSummaries === 'string'
        ? ir.reasoning.thinkingSummaries
        : '';
    const protocolSummaries = protocol.interactionsThinkingSummaries || '';
    const thinkingSummaries = schemaSummaries && schemaSummaries !== 'auto'
        ? schemaSummaries
        : (protocolSummaries || schemaSummaries);
    // Only request summaries when thinking is actually active or the user
    // explicitly configured a non-default summary mode; never force `auto`
    // onto requests with no reasoning.
    if (thinkingSummaries && (Boolean(thinkingLevel) || thinkingSummaries !== 'auto')) {
        generationConfig.thinking_summaries = thinkingSummaries;
    }
    if (Object.keys(generationConfig).length > 0) body.generation_config = generationConfig;

    /** @type {any[]} */
    const tools = ir.tools.map(tool => ({
        type: 'function',
        name: tool.name,
        description: tool.description || '',
        parameters: defaultParameters(tool.parameters),
    }));
    if (protocol.interactionsGoogleSearch || ir.webSearch) tools.push({ type: 'google_search' });
    if (tools.length) body.tools = tools;

    body.store = Boolean(protocol.interactionsStore);
    body.stream = Boolean(ir.stream);
    return { body, warnings };
}

/**
 * Lowercase Interactions `thinking_level` value (`low` | `medium` | `high` |
 * `xhigh` or a custom lowercase string).
 * @param {Record<string, any> | null} reasoning
 * @returns {string | null}
 */
export function interactionsThinkingLevel(reasoning) {
    if (!isPlainObject(reasoning)) return null;
    const effort = canonicalEffort(reasoning);
    if (!effort || effort === 'none') return null;
    let level = effort.toLowerCase();
    if (level === 'minimal') level = 'low';
    if (level === 'max') level = 'high';
    return level;
}

// ---------------------------------------------------------------------------
// Mistral Conversations
// ---------------------------------------------------------------------------

/**
 * @param {any} ir
 * @param {any} [context]
 * @returns {{ body: Record<string, any>, warnings: string[] }}
 */
export function encodeMistralConversationsRequest(ir, context = {}) {
    /** @type {string[]} */
    const warnings = [];
    const protocol = normalizeProtocolConfig(context.protocol);
    const model = ir.model || (typeof context.model === 'string' ? context.model : '');
    if (isPlainObject(ir.reasoning) && Object.values(ir.reasoning).some(value => value !== null && value !== undefined)) {
        warnings.push('Mistral Conversations has no standard reasoning-effort field; source reasoning settings were not encoded.');
    }

    /** @type {any[]} */
    const inputs = [];
    for (const message of ir.messages) {
        const { texts, images, toolCalls, toolResults } = splitParts(message.content);
        if (message.role === 'assistant') {
            if (!texts.length && !images.length && !toolCalls.length) continue;
            if (texts.length || images.length) {
                inputs.push({
                    role: 'assistant',
                    content: buildMistralContent(texts, images),
                    object: 'entry',
                    type: 'message.input',
                });
            }
            toolCalls.forEach((part, index) => {
                inputs.push({
                    object: 'entry',
                    type: 'function.call',
                    tool_call_id: part.id || `call_${index}`,
                    name: part.name,
                    arguments: stringifyArguments(part.arguments),
                });
            });
            continue;
        }
        for (const result of toolResults) {
            inputs.push({
                object: 'entry',
                type: 'function.result',
                tool_call_id: result.toolCallId || '',
                result: typeof result.content === 'string' ? result.content : stringifyArguments(result.content),
            });
        }
        if (!texts.length && !images.length) continue;
        inputs.push({
            role: 'user',
            content: buildMistralContent(texts, images),
            object: 'entry',
            type: 'message.input',
        });
    }
    if (inputs.length === 0) {
        inputs.push({ role: 'user', content: '', object: 'entry', type: 'message.input' });
    }

    /** @type {Record<string, any>} */
    const body = {
        model,
        inputs,
        store: Boolean(protocol.mistralStore),
        stream: Boolean(ir.stream),
    };
    const instructions = joinTextParts(ir.system);
    if (instructions) body.instructions = instructions;

    /** @type {Record<string, any>} */
    const completionArgs = {};
    if (ir.temperature !== null) completionArgs.temperature = ir.temperature;
    if (ir.topP !== null) completionArgs.top_p = ir.topP;
    if (ir.maxTokens !== null) completionArgs.max_tokens = ir.maxTokens;
    if (Array.isArray(ir.stop) && ir.stop.length) completionArgs.stop = [...ir.stop];

    /** @type {any[]} */
    const tools = ir.tools.map(tool => ({
        type: 'function',
        function: {
            name: tool.name,
            description: tool.description || '',
            parameters: defaultParameters(tool.parameters),
        },
    }));
    if (protocol.mistralWebSearch || ir.webSearch) tools.push({ type: 'web_search' });
    if (tools.length) {
        body.tools = tools;
        if (ir.toolChoice && ir.tools.length) {
            const choice = encodeOpenAIToolChoice(ir.toolChoice);
            if (choice !== null) completionArgs.tool_choice = choice;
        }
    }
    if (Object.keys(completionArgs).length > 0) body.completion_args = completionArgs;
    return { body, warnings };
}

/**
 * @param {string[]} texts
 * @param {any[]} images
 * @returns {string | any[]}
 */
function buildMistralContent(texts, images) {
    if (!images.length) return texts.join('\n');
    /** @type {any[]} */
    const content = [];
    for (const text of texts) if (text) content.push({ type: 'text', text });
    for (const image of images) {
        const url = imageDataUrl(image);
        if (url) content.push({ type: 'image_url', image_url: url });
    }
    return content;
}
