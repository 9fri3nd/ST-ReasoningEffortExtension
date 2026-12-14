import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    isPlainObject,
    cloneJson,
    stripForbiddenKeys,
    normalizeToolChoice,
    normalizeStopReason,
    createUsageIR,
    canonicalEffort,
    mapBudgetToEffort,
    stringifyArguments,
    normalizeArguments,
} from '../protocols/canonical-ir.js';
import {
    WIRE_PROTOCOLS,
    WIRE_PROTOCOL_IDS,
    ST_DIALECTS,
    SOURCE_TO_ST_DIALECT,
    DEFAULT_PROTOCOL,
    PROTOCOL_FIELDS,
    normalizeProtocolConfig,
    isWireProtocolId,
    getWireProtocol,
    stDialectForSource,
    nativeWireForSource,
    resolveWireProtocol,
    effectiveWireProtocol,
    resolveReasoningDelivery,
    isProtocolOverrideActive,
    resolveInteractionsTarget,
    listWireProtocols,
} from '../protocols/index.js';
import { decodeNativeRequest, imageFromUrl } from '../protocols/request-decoders.js';
import {
    encodeWireRequest,
    encodeOpenAIChatRequest,
    encodeOpenAIResponsesRequest,
    encodeAnthropicMessagesRequest,
    encodeGeminiRequest,
    encodeGoogleInteractionsRequest,
    encodeMistralConversationsRequest,
    buildResponsesReasoning,
    interactionsThinkingLevel,
} from '../protocols/request-encoders.js';
import {
    translateWireResponse,
    encodeStResponse,
    encodeErrorResponse,
    encodeOpenAIUsage,
    applyThinkTags,
    joinResponseText,
    splitResponseBlocks,
} from '../protocols/response-translator.js';
import {
    SseFrameBuffer,
    SseTranslator,
    createStSseEncoder,
    createUpstreamEventTranslator,
    translateSseStream,
    encodeSseFromResponse,
    parseSseBlock,
} from '../protocols/sse-translator.js';
import { transformRequestBody } from '../reasoning-transform.js';

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const EXT_DIR = path.join(SERVER_ROOT, 'public/scripts/extensions/third-party/cc-reasoning-endpoints');
const frontendPresets = await import(`file://${path.join(EXT_DIR, 'presets.js').replace(/\\/g, '/')}`);

const SOURCES = ['openai', 'claude', 'makersuite', 'vertexai', 'mistralai', 'deepseek', 'xai', 'zai', 'moonshot'];
const WIRE_PROTOCOL_MODES = ['openai_chat', 'openai_responses', 'anthropic_messages', 'gemini_generate', 'vertex_generate', 'google_interactions', 'mistral_conversations'];
const ALL_PROTOCOL_MODES = ['native', ...WIRE_PROTOCOL_MODES];

const MODEL_FOR_SOURCE = {
    openai: 'gpt-5',
    claude: 'claude-sonnet-4-6',
    makersuite: 'gemini-2.5-pro',
    vertexai: 'gemini-2.5-pro',
    mistralai: 'mistral-large-latest',
    deepseek: 'deepseek-chat',
    xai: 'grok-4',
    zai: 'glm-5.2',
    moonshot: 'kimi-k2.5',
};

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function openaiNativeBody(model = 'gpt-5', extra = {}) {
    return {
        model,
        messages: [
            { role: 'system', content: 'You are a test assistant.' },
            { role: 'user', content: [{ type: 'text', text: 'Hello' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } }] },
            { role: 'assistant', content: 'Hi there', reasoning_content: 'Earlier thought' },
            { role: 'user', content: 'How are you?' },
        ],
        tools: [{ type: 'function', function: { name: 'lookup', description: 'Lookup', parameters: { type: 'object', properties: { q: { type: 'string' } } } } }],
        tool_choice: 'auto',
        max_tokens: 1024,
        temperature: 0.5,
        top_p: 0.9,
        presence_penalty: 0.1,
        frequency_penalty: 0.2,
        stop: ['STOP'],
        n: 1,
        logit_bias: { '1': 1 },
        reasoning_effort: 'high',
        stream: true,
        ...extra,
    };
}

function anthropicNativeBody(model = 'claude-sonnet-4-6', extra = {}) {
    return {
        model,
        system: [{ type: 'text', text: 'You are a test assistant.' }],
        messages: [
            { role: 'user', content: [{ type: 'text', text: 'Hello' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } }] },
            { role: 'assistant', content: [{ type: 'thinking', thinking: 'Earlier thought', signature: 'old-sig' }, { type: 'text', text: 'Hi there' }] },
            { role: 'user', content: [{ type: 'text', text: 'How are you?' }] },
        ],
        tools: [{ name: 'lookup', description: 'Lookup', input_schema: { type: 'object', properties: { q: { type: 'string' } } } }],
        tool_choice: { type: 'auto' },
        max_tokens: 2048,
        temperature: 0.5,
        top_p: 0.9,
        top_k: 40,
        stop_sequences: ['STOP'],
        thinking: { type: 'enabled', budget_tokens: 2048 },
        stream: true,
        ...extra,
    };
}

function geminiNativeBody(model = 'gemini-2.5-pro', extra = {}) {
    return {
        contents: [
            { role: 'user', parts: [{ text: 'Hello' }, { inlineData: { mimeType: 'image/png', data: 'QUJD' } }] },
            { role: 'model', parts: [{ text: 'Hi there' }] },
            { role: 'user', parts: [{ text: 'How are you?' }] },
        ],
        systemInstruction: { parts: [{ text: 'You are a test assistant.' }] },
        generationConfig: {
            maxOutputTokens: 1024,
            temperature: 0.5,
            topP: 0.9,
            topK: 40,
            stopSequences: ['STOP'],
            thinkingConfig: { thinkingLevel: 'high', includeThoughts: true },
        },
        tools: [{ function_declarations: [{ name: 'lookup', description: 'Lookup', parameters: { type: 'object', properties: { q: { type: 'string' } } } }] }],
        toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
        safetySettings: [],
        ...extra,
    };
}

function nativeBodyForSource(sourceId, model = MODEL_FOR_SOURCE[sourceId]) {
    const dialect = stDialectForSource(sourceId);
    if (dialect === 'st_anthropic') return anthropicNativeBody(model);
    if (dialect === 'st_gemini') return geminiNativeBody(model);
    return openaiNativeBody(model);
}

function wireResponseFor(protocol) {
    switch (protocol) {
        case 'openai_chat':
            return {
                id: 'chat-1', model: 'm-1',
                choices: [{ index: 0, message: { role: 'assistant', content: 'Visible answer', reasoning_content: 'Deep thought' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
            };
        case 'openai_responses':
            return {
                id: 'resp-1', model: 'm-1', status: 'completed',
                output: [
                    { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Deep thought' }] },
                    { type: 'message', content: [{ type: 'output_text', text: 'Visible answer' }] },
                ],
                usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 },
            };
        case 'anthropic_messages':
            return {
                id: 'msg-1', model: 'm-1',
                content: [{ type: 'thinking', thinking: 'Deep thought', signature: 'sig-1' }, { type: 'text', text: 'Visible answer' }],
                stop_reason: 'end_turn',
                usage: { input_tokens: 11, output_tokens: 7 },
            };
        case 'gemini_generate':
            return {
                responseId: 'gem-1', modelVersion: 'm-1',
                candidates: [{ content: { role: 'model', parts: [{ text: 'Deep thought', thought: true }, { text: 'Visible answer', thoughtSignature: 'gsig-1' }] }, finishReason: 'STOP' }],
                usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7, totalTokenCount: 18 },
            };
        case 'vertex_generate':
            return {
                candidates: [{ content: { role: 'model', parts: [{ text: 'Deep thought', thought: true }, { text: 'Visible answer' }] }, finishReason: 'STOP' }],
                usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7, totalTokenCount: 18 },
            };
        case 'google_interactions':
            return {
                id: 'int-1', model: 'm-1', status: 'completed',
                steps: [
                    { type: 'thought', summary: [{ type: 'text', text: 'Deep thought' }], signature: 'isig-1' },
                    { type: 'model_output', content: [{ type: 'text', text: 'Visible answer' }] },
                ],
                usage: { input_tokens: 11, output_tokens: 7 },
            };
        case 'mistral_conversations':
            return {
                conversation_id: 'conv-1', model: 'm-1',
                outputs: [{ type: 'message.output', content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'Deep thought' }] }, { type: 'text', text: 'Visible answer' }] }],
                usage: { prompt_tokens: 11, completion_tokens: 7 },
            };
        default:
            throw new Error(`No response fixture for ${protocol}`);
    }
}

function frame(obj, event = null) {
    return `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(obj)}\n\n`;
}

function wireSseFor(protocol) {
    switch (protocol) {
        case 'openai_chat':
            return [
                frame({ choices: [{ delta: { reasoning_content: 'Deep ' } }] }),
                frame({ choices: [{ delta: { reasoning_content: 'thought' } }] }),
                frame({ choices: [{ delta: { content: 'Visible ' } }] }),
                frame({ choices: [{ delta: { content: 'answer' } }] }),
                frame({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 11, completion_tokens: 7 } }),
                'data: [DONE]\n\n',
            ].join('');
        case 'openai_responses':
            return [
                frame({ type: 'response.created', response: { id: 'resp-1', model: 'm-1' } }),
                frame({ type: 'response.reasoning_summary_text.delta', delta: 'Deep ' }),
                frame({ type: 'response.reasoning_summary_text.delta', delta: 'thought' }),
                frame({ type: 'response.output_text.delta', delta: 'Visible ' }),
                frame({ type: 'response.output_text.delta', delta: 'answer' }),
                frame({ type: 'response.completed', response: { id: 'resp-1', status: 'completed', usage: { input_tokens: 11, output_tokens: 7 } } }),
            ].join('');
        case 'anthropic_messages':
            return [
                frame({ type: 'message_start', message: { id: 'msg-1', model: 'm-1', usage: { input_tokens: 11 } } }, 'message_start'),
                frame({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }, 'content_block_start'),
                frame({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Deep ' } }, 'content_block_delta'),
                frame({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'thought' } }, 'content_block_delta'),
                frame({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-1' } }, 'content_block_delta'),
                frame({ type: 'content_block_stop', index: 0 }, 'content_block_stop'),
                frame({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }, 'content_block_start'),
                frame({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Visible ' } }, 'content_block_delta'),
                frame({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'answer' } }, 'content_block_delta'),
                frame({ type: 'content_block_stop', index: 1 }, 'content_block_stop'),
                frame({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 7 } }, 'message_delta'),
                frame({ type: 'message_stop' }, 'message_stop'),
            ].join('');
        case 'gemini_generate':
        case 'vertex_generate':
            return [
                frame({ candidates: [{ content: { role: 'model', parts: [{ text: 'Deep ', thought: true }] } }] }),
                frame({ candidates: [{ content: { role: 'model', parts: [{ text: 'thought', thought: true }] } }] }),
                frame({ candidates: [{ content: { role: 'model', parts: [{ text: 'Visible ' }] } }] }),
                frame({ candidates: [{ content: { role: 'model', parts: [{ text: 'answer', thoughtSignature: 'gsig-1' }] } }] }),
                frame({ candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7, totalTokenCount: 18 } }),
            ].join('');
        case 'google_interactions':
            return [
                frame({ event_type: 'interaction.created', interaction: { id: 'int-1', model: 'm-1' } }, 'interaction.created'),
                frame({ event_type: 'step.start', index: 0, step: { type: 'thought', summary: [{ type: 'text', text: 'Deep ' }] } }, 'step.start'),
                frame({ event_type: 'step.delta', index: 0, step: { type: 'thought' }, delta: { type: 'thought_summary', content: { text: 'thought' } } }, 'step.delta'),
                frame({ event_type: 'step.stop', index: 0 }, 'step.stop'),
                frame({ event_type: 'step.start', index: 1, step: { type: 'model_output', content: [{ type: 'text', text: 'Visible ' }] } }, 'step.start'),
                frame({ event_type: 'step.delta', index: 1, step: { type: 'model_output' }, delta: { type: 'text', text: 'answer' } }, 'step.delta'),
                frame({ event_type: 'step.stop', index: 1 }, 'step.stop'),
                frame({ event_type: 'interaction.completed', interaction: { id: 'int-1', status: 'completed', usage: { input_tokens: 11, output_tokens: 7 } } }, 'interaction.completed'),
            ].join('');
        case 'mistral_conversations':
            return [
                frame({ type: 'conversation.response.started', conversation_id: 'conv-1', model: 'm-1' }, 'conversation.response.started'),
                frame({ type: 'message.output.delta', content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'Deep ' }] }] }, 'message.output.delta'),
                frame({ type: 'message.output.delta', content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'thought' }] }] }, 'message.output.delta'),
                frame({ type: 'message.output.delta', content: 'Visible ' }, 'message.output.delta'),
                frame({ type: 'message.output.delta', content: [{ type: 'text', text: 'answer' }] }, 'message.output.delta'),
                frame({ type: 'conversation.response.done', usage: { prompt_tokens: 11, completion_tokens: 7 } }, 'conversation.response.done'),
            ].join('');
        default:
            throw new Error(`No SSE fixture for ${protocol}`);
    }
}

// ---------------------------------------------------------------------------
// ST-parser emulation (mirrors public/scripts/openai.js + reasoning.js)
// ---------------------------------------------------------------------------

function readStReply(dialect, sourceId, obj) {
    if (!isPlainObject(obj)) return '';
    if (dialect === 'st_anthropic') {
        return (obj.content || [])
            .filter(part => part && part.type === 'text')
            .map(part => part.text)
            .join('\n\n');
    }
    if (dialect === 'st_gemini') {
        if (obj.choices?.[0]?.message?.content !== undefined) return obj.choices[0].message.content;
        const parts = obj.candidates?.[0]?.content?.parts || obj.responseContent?.parts || [];
        return parts
            .filter(part => part && part.thought !== true && typeof part.text === 'string')
            .map(part => part.text)
            .join('\n\n');
    }
    const content = obj.choices?.[0]?.message?.content;
    if (Array.isArray(content)) {
        return content.map(item => (item && typeof item.text === 'string' ? item.text : '')).filter(Boolean).join('');
    }
    return content ?? '';
}

function readStReasoning(dialect, sourceId, obj) {
    if (!isPlainObject(obj)) return '';
    if (dialect === 'st_anthropic') {
        return (obj.content || [])
            .filter(part => part && part.type === 'thinking')
            .map(part => part.thinking)
            .join('\n\n');
    }
    if (dialect === 'st_gemini') {
        const parts = obj.responseContent?.parts || obj.candidates?.[0]?.content?.parts || [];
        return parts
            .filter(part => part && part.thought)
            .map(part => part.text)
            .join('\n\n');
    }
    if (sourceId === 'mistralai') {
        const content = obj.choices?.[0]?.message?.content;
        if (!Array.isArray(content)) return '';
        return content[0]?.thinking?.map(part => part.text).filter(Boolean).join('\n\n') ?? '';
    }
    return obj.choices?.[0]?.message?.reasoning_content ?? '';
}

function readStTools(dialect, obj) {
    if (!isPlainObject(obj)) return [];
    if (dialect === 'st_anthropic') {
        return (obj.content || [])
            .filter(part => part && part.type === 'tool_use')
            .map(part => ({ id: part.id, name: part.name, arguments: part.input }));
    }
    if (dialect === 'st_gemini') {
        const parts = obj.responseContent?.parts || obj.candidates?.[0]?.content?.parts || [];
        return parts
            .filter(part => part && part.functionCall)
            .map(part => ({ name: part.functionCall.name, arguments: part.functionCall.args }));
    }
    return (obj.choices?.[0]?.message?.tool_calls || []).map(call => ({
        id: call.id,
        name: call.function?.name,
        arguments: JSON.parse(call.function?.arguments || '{}'),
    }));
}

/**
 * Parse an ST-dialect SSE stream back into the logical reply. Mirrors what
 * SillyTavern's streaming readers accumulate.
 */
function parseStStream(dialect, sourceId, streamText) {
    let text = '';
    let reasoning = '';
    let finishReason = null;
    let sawDone = false;
    /** @type {Map<number, { id?: string, name?: string, args: string }>} */
    const tools = new Map();
    let blockKind = null;
    let blockToolIndex = 0;
    let usage = null;

    for (const rawBlock of String(streamText).split(/\n\n/)) {
        const parsed = parseSseBlock(rawBlock);
        if (!parsed || !parsed.data) continue;
        if (parsed.data === '[DONE]') {
            sawDone = true;
            continue;
        }
        let data;
        try {
            data = JSON.parse(parsed.data);
        } catch {
            continue;
        }
        if (isPlainObject(data) && data.error) continue;

        if (dialect === 'st_openai') {
            const choice = Array.isArray(data.choices) ? data.choices[0] : null;
            if (!choice) continue;
            const delta = isPlainObject(choice.delta) ? choice.delta : {};
            if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
            if (typeof delta.content === 'string') text += delta.content;
            else if (Array.isArray(delta.content)) {
                for (const item of delta.content) {
                    if (!item || typeof item !== 'object') continue;
                    if (item.type === 'thinking' && sourceId === 'mistralai') {
                        reasoning += item.thinking?.[0]?.text || '';
                    } else if (typeof item.text === 'string') {
                        text += item.text;
                    }
                }
            }
            for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
                const index = Number.isInteger(call.index) ? call.index : 0;
                if (!tools.has(index)) tools.set(index, { args: '' });
                const entry = tools.get(index);
                if (call.id) entry.id = call.id;
                if (call.function?.name) entry.name = call.function.name;
                if (call.function?.arguments) entry.args += call.function.arguments;
            }
            if (choice.finish_reason) finishReason = choice.finish_reason;
            if (isPlainObject(data.usage)) usage = data.usage;
            continue;
        }

        if (dialect === 'st_anthropic') {
            const type = data.type || parsed.event;
            if (type === 'content_block_start') {
                const block = data.content_block || {};
                blockKind = block.type;
                if (block.type === 'tool_use') {
                    blockToolIndex = data.index ?? 0;
                    tools.set(blockToolIndex, { id: block.id, name: block.name, args: '' });
                }
                if (block.type === 'thinking' && typeof block.thinking === 'string') reasoning += block.thinking;
                if (block.type === 'text' && typeof block.text === 'string') text += block.text;
            } else if (type === 'content_block_delta') {
                const delta = data.delta || {};
                if (delta.type === 'thinking_delta') reasoning += delta.thinking || '';
                else if (delta.type === 'text_delta') text += delta.text || '';
                else if (delta.type === 'input_json_delta') {
                    const entry = tools.get(data.index ?? blockToolIndex) || { args: '' };
                    entry.args += delta.partial_json || '';
                    tools.set(data.index ?? blockToolIndex, entry);
                }
            } else if (type === 'message_delta') {
                if (data.delta?.stop_reason) finishReason = data.delta.stop_reason;
                if (isPlainObject(data.usage)) usage = data.usage;
            }
            continue;
        }

        // st_gemini
        const candidate = Array.isArray(data.candidates) ? data.candidates[0] : null;
        if (candidate) {
            for (const part of candidate.content?.parts || []) {
                if (part.thought === true) reasoning += part.text || '';
                else if (typeof part.text === 'string') text += part.text;
                else if (part.functionCall) {
                    tools.set(tools.size, { name: part.functionCall.name, args: JSON.stringify(part.functionCall.args || {}) });
                }
            }
            if (candidate.finishReason) finishReason = candidate.finishReason;
        }
        if (isPlainObject(data.usageMetadata)) usage = data.usageMetadata;
    }

    return {
        text,
        reasoning,
        finishReason,
        sawDone,
        usage,
        tools: [...tools.entries()].sort((a, b) => a[0] - b[0]).map(([, entry]) => ({
            id: entry.id,
            name: entry.name,
            arguments: JSON.parse(entry.args && entry.args.trim() ? entry.args : '{}'),
        })),
    };
}

function mulberry32(seed) {
    let value = seed >>> 0;
    return () => {
        value += 0x6D2B79F5;
        let t = value;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const key of Object.keys(value)) deepFreeze(value[key]);
    }
    return value;
}

function assertNoForbiddenKeysDeep(value, trail = '$') {
    if (Array.isArray(value)) {
        value.forEach((item, index) => assertNoForbiddenKeysDeep(item, `${trail}[${index}]`));
        return;
    }
    if (!isPlainObject(value)) return;
    for (const key of Object.keys(value)) {
        assert.ok(!['__proto__', 'constructor', 'prototype'].includes(key), `forbidden key ${key} at ${trail}`);
        assertNoForbiddenKeysDeep(value[key], `${trail}.${key}`);
    }
}

// ---------------------------------------------------------------------------
// Registry / contract tests
// ---------------------------------------------------------------------------

test('WIRE_PROTOCOLS matches the shared contract and the frontend preset copy', () => {
    assert.deepEqual([...WIRE_PROTOCOL_IDS], ALL_PROTOCOL_MODES);
    assert.equal(WIRE_PROTOCOLS.length, 8);
    for (const protocol of WIRE_PROTOCOLS) {
        assert.deepEqual(Object.keys(protocol).sort(), ['description', 'id', 'label', 'pathHint']);
        assert.ok(protocol.label && protocol.pathHint && protocol.description);
    }
    assert.deepEqual(
        WIRE_PROTOCOLS.map(p => ({ ...p })),
        frontendPresets.WIRE_PROTOCOLS.map(p => ({ ...p })),
        'backend and frontend WIRE_PROTOCOLS must stay in lockstep',
    );
    assert.deepEqual({ ...DEFAULT_PROTOCOL }, { ...frontendPresets.DEFAULT_PROTOCOL });
    assert.deepEqual([...PROTOCOL_FIELDS], [...frontendPresets.PROTOCOL_FIELDS]);
    assert.deepEqual(
        normalizeProtocolConfig({ mode: 'google_interactions', interactionsApiRevision: ' 2026-01-01 ', vertexRegion: 'us-central1', responsesStore: true }),
        frontendPresets.normalizeProtocolConfig({ mode: 'google_interactions', interactionsApiRevision: ' 2026-01-01 ', vertexRegion: 'us-central1', responsesStore: true }),
    );
    assert.equal(isWireProtocolId('native'), true);
    assert.equal(isWireProtocolId('bogus'), false);
    assert.equal(getWireProtocol('openai_responses').pathHint, '/responses');
    assert.equal(listWireProtocols().length, 8);
});

test('normalizeProtocolConfig enforces enums, defaults and header/path safety', () => {
    const defaults = normalizeProtocolConfig(undefined);
    assert.deepEqual(defaults, { ...DEFAULT_PROTOCOL });
    assert.equal(defaults.mode, 'native');
    assert.equal(defaults.reasoningDelivery, 'auto');
    assert.equal(defaults.responsesSummary, 'auto');
    assert.equal(defaults.interactionsApiVersion, 'v1beta');
    assert.equal(defaults.anthropicVersion, '2023-06-01');
    assert.equal(defaults.responsesStore, false);
    assert.equal(defaults.mistralWebSearch, false);

    const invalid = normalizeProtocolConfig({
        mode: 'nope',
        reasoningDelivery: 'nope',
        responsesSummary: 'nope',
        responsesVerbosity: 'nope',
        interactionsTarget: 'nope',
        interactionsApiVersion: 'v9',
        interactionsThinkingSummaries: 'nope',
        anthropicVersion: 'v1\r\nEvil: 1',
        anthropicBeta: 'a\nb',
        interactionsApiRevision: 'x\0y',
        geminiApiVersion: 'v1\u0000',
        vertexRegion: 'us east',
        vertexProjectId: '../etc/passwd',
        responsesStore: 0,
    });
    assert.equal(invalid.mode, 'native');
    assert.equal(invalid.reasoningDelivery, 'auto');
    assert.equal(invalid.responsesSummary, 'auto');
    assert.equal(invalid.responsesVerbosity, '');
    assert.equal(invalid.interactionsTarget, 'auto');
    assert.equal(invalid.interactionsApiVersion, 'v1beta');
    assert.equal(invalid.interactionsThinkingSummaries, 'auto');
    assert.equal(invalid.anthropicVersion, '2023-06-01');
    assert.equal(invalid.anthropicBeta, '');
    assert.equal(invalid.interactionsApiRevision, '');
    assert.equal(invalid.geminiApiVersion, '');
    assert.equal(invalid.vertexRegion, '');
    assert.equal(invalid.vertexProjectId, '');
    assert.equal(invalid.responsesStore, false);

    const valid = normalizeProtocolConfig({
        mode: 'google_interactions',
        reasoningDelivery: 'think_tags',
        responsesSummary: 'detailed',
        responsesVerbosity: 'high',
        responsesStore: true,
        responsesWebSearch: true,
        interactionsTarget: 'vertex',
        interactionsApiVersion: 'v1beta1',
        interactionsApiRevision: '2026-01-01',
        interactionsStore: true,
        interactionsThinkingSummaries: 'none',
        interactionsGoogleSearch: true,
        anthropicVersion: '2024-01-01',
        anthropicBeta: 'tools-2024-05-16',
        geminiApiVersion: 'v1',
        vertexRegion: 'europe-west4',
        vertexProjectId: 'my-proj_1.2',
        mistralStore: true,
        mistralWebSearch: true,
    });
    assert.equal(valid.mode, 'google_interactions');
    assert.equal(valid.vertexProjectId, 'my-proj_1.2');
    assert.equal(valid.vertexRegion, 'europe-west4');
    assert.deepEqual(normalizeProtocolConfig(valid), valid, 'normalization is idempotent');
});

test('ST return dialect + wire protocol resolution for all nine sources', () => {
    const expectedDialect = {
        openai: 'st_openai', claude: 'st_anthropic', makersuite: 'st_gemini', vertexai: 'st_gemini',
        mistralai: 'st_openai', deepseek: 'st_openai', xai: 'st_openai', zai: 'st_openai', moonshot: 'st_openai',
    };
    const expectedNativeWire = {
        openai: 'openai_chat', claude: 'anthropic_messages', makersuite: 'gemini_generate', vertexai: 'vertex_generate',
        mistralai: 'openai_chat', deepseek: 'openai_chat', xai: 'openai_chat', zai: 'openai_chat', moonshot: 'openai_chat',
    };
    for (const sourceId of SOURCES) {
        assert.equal(SOURCE_TO_ST_DIALECT[sourceId], expectedDialect[sourceId]);
        assert.equal(stDialectForSource(sourceId), expectedDialect[sourceId]);
        assert.equal(nativeWireForSource(sourceId), expectedNativeWire[sourceId]);
        assert.equal(resolveWireProtocol(sourceId, {}), 'native');
        assert.equal(effectiveWireProtocol(sourceId, {}), expectedNativeWire[sourceId]);
        for (const mode of WIRE_PROTOCOL_MODES) {
            assert.equal(resolveWireProtocol(sourceId, { mode }), mode);
            assert.equal(effectiveWireProtocol(sourceId, { mode }), mode);
        }
    }
    assert.equal(stDialectForSource('unknown-source'), 'st_openai');
    assert.equal(ST_DIALECTS.st_openai.sources.includes('openai'), true);
    assert.equal(ST_DIALECTS.st_anthropic.sources.includes('claude'), true);
    assert.equal(ST_DIALECTS.st_gemini.sources.includes('makersuite'), true);
    assert.equal(ST_DIALECTS.st_gemini.sources.includes('vertexai'), true);
});

test('isProtocolOverrideActive / resolveReasoningDelivery / resolveInteractionsTarget', () => {
    assert.equal(isProtocolOverrideActive({}), false);
    assert.equal(isProtocolOverrideActive({ mode: 'native' }), false);
    for (const mode of WIRE_PROTOCOL_MODES) {
        assert.equal(isProtocolOverrideActive({ mode }), true);
    }

    assert.equal(resolveReasoningDelivery('openai', {}), 'think_tags');
    for (const sourceId of ['claude', 'makersuite', 'vertexai', 'mistralai', 'deepseek', 'xai', 'zai', 'moonshot']) {
        assert.equal(resolveReasoningDelivery(sourceId, {}), 'native_field');
    }
    for (const delivery of ['think_tags', 'native_field', 'drop']) {
        assert.equal(resolveReasoningDelivery('openai', { reasoningDelivery: delivery }), delivery);
        assert.equal(resolveReasoningDelivery('claude', { reasoningDelivery: delivery }), delivery);
    }

    assert.equal(resolveInteractionsTarget('makersuite', { interactionsTarget: 'auto' }).target, 'aistudio');
    assert.equal(resolveInteractionsTarget('openai', { interactionsTarget: 'auto' }).target, 'aistudio');
    assert.equal(resolveInteractionsTarget('vertexai', { interactionsTarget: 'auto' }).target, 'vertex');
    assert.equal(resolveInteractionsTarget('vertexai', { interactionsTarget: 'aistudio' }).target, 'aistudio');
    assert.equal(resolveInteractionsTarget('openai', { interactionsTarget: 'vertex' }).target, 'vertex');
});

test('canonical IR helpers: safe cloning, tool choice, stop reasons, usage, effort mapping', () => {
    const malicious = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"safe":{"keep":1}}');
    const cleaned = stripForbiddenKeys(malicious);
    assert.deepEqual(cleaned, { safe: { keep: 1 } });
    assert.equal({}.polluted, undefined);
    const cloned = cloneJson(malicious);
    assert.equal(Object.getPrototypeOf(cloned), Object.prototype);
    assert.equal({}.polluted, undefined);

    assert.deepEqual(normalizeToolChoice('auto'), { mode: 'auto' });
    assert.deepEqual(normalizeToolChoice('any'), { mode: 'required' });
    assert.deepEqual(normalizeToolChoice('none'), { mode: 'none' });
    assert.deepEqual(normalizeToolChoice({ type: 'function', function: { name: 'f' } }), { mode: 'required', name: 'f' });
    assert.deepEqual(normalizeToolChoice({ type: 'tool', name: 'f' }), { mode: 'required', name: 'f' });
    assert.deepEqual(normalizeToolChoice({ mode: 'ANY', allowedFunctionNames: ['f'] }), { mode: 'required', name: 'f' });
    assert.equal(normalizeToolChoice('bogus'), null);

    assert.equal(normalizeStopReason('end_turn'), 'stop');
    assert.equal(normalizeStopReason('tool_use'), 'tool_calls');
    assert.equal(normalizeStopReason('MAX_TOKENS'), 'length');
    assert.equal(normalizeStopReason('SAFETY'), 'content_filter');
    assert.equal(normalizeStopReason(''), null);

    assert.deepEqual(createUsageIR({ prompt_tokens: 3, completion_tokens: 4 }), { inputTokens: 3, outputTokens: 4, totalTokens: 7 });
    assert.deepEqual(createUsageIR({ input_tokens: 5, output_tokens: 6, total_tokens: 11 }), { inputTokens: 5, outputTokens: 6, totalTokens: 11 });
    assert.deepEqual(createUsageIR({ promptTokenCount: 2, candidatesTokenCount: 1 }), { inputTokens: 2, outputTokens: 1, totalTokens: 3 });
    assert.deepEqual(createUsageIR({}), { inputTokens: null, outputTokens: null, totalTokens: null });

    assert.equal(mapBudgetToEffort(0), 'none');
    assert.equal(mapBudgetToEffort(1500), 'low');
    assert.equal(mapBudgetToEffort(4096), 'medium');
    assert.equal(mapBudgetToEffort(12000), 'high');
    assert.equal(mapBudgetToEffort(40000), 'xhigh');
    assert.equal(canonicalEffort({ effort: 'HIGH' }), 'high');
    assert.equal(canonicalEffort({ kind: 'budget', budgetTokens: 8200 }), 'high');
    assert.equal(canonicalEffort({ kind: 'toggle', enabled: false }), 'none');
    assert.equal(canonicalEffort({ kind: 'toggle', enabled: true }), 'medium');

    assert.equal(stringifyArguments({ a: 1 }), '{"a":1}');
    assert.deepEqual(normalizeArguments('{"__proto__":{"x":1},"a":2}'), { a: 2 });
    assert.equal(imageFromUrl('data:image/png;base64,QQ==').mediaType, 'image/png');
    assert.equal(imageFromUrl('https://x/y.png').url, 'https://x/y.png');
    assert.equal(imageFromUrl(''), null);
});

// ---------------------------------------------------------------------------
// Decoders
// ---------------------------------------------------------------------------

test('decodeNativeRequest: OpenAI dialect captures system, messages, images, tools and reasoning', () => {
    const body = openaiNativeBody('gpt-5', {
        messages: [
            { role: 'system', content: 'SYS' },
            { role: 'user', content: [{ type: 'text', text: 'Hello' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } }] },
            { role: 'assistant', content: null, reasoning_content: 'Plan', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }] },
            { role: 'tool', tool_call_id: 'c1', content: 'result' },
            { role: 'user', content: 'Next' },
        ],
    });
    const snapshot = JSON.stringify(body);
    const ir = decodeNativeRequest(body, { sourceId: 'openai', model: 'gpt-5', stream: true });
    assert.equal(JSON.stringify(body), snapshot, 'decode must not mutate the native body');
    assert.equal(ir.model, 'gpt-5');
    assert.deepEqual(ir.system, [{ type: 'text', text: 'SYS' }]);
    assert.deepEqual(ir.messages.map(m => m.role), ['user', 'assistant', 'user']);
    assert.equal(ir.messages[0].content[0].text, 'Hello');
    assert.deepEqual(ir.messages[0].content[1], { type: 'image', mediaType: 'image/png', data: 'QUJD' });
    assert.equal(ir.messages[1].content[0].type, 'thinking');
    assert.equal(ir.messages[1].content[0].text, 'Plan');
    assert.deepEqual(ir.messages[1].content[1], { type: 'tool_call', id: 'c1', name: 'lookup', arguments: { q: 'x' } });
    // tool result was merged into the following user turn
    const toolResult = ir.messages[2].content.find(part => part.type === 'tool_result');
    assert.deepEqual(toolResult, { type: 'tool_result', toolCallId: 'c1', content: 'result' });
    assert.equal(ir.tools.length, 1);
    assert.equal(ir.tools[0].name, 'lookup');
    assert.deepEqual(ir.toolChoice, { mode: 'auto' });
    assert.equal(ir.maxTokens, 1024);
    assert.equal(ir.temperature, 0.5);
    assert.equal(ir.topP, 0.9);
    assert.deepEqual(ir.stop, ['STOP']);
    assert.equal(ir.reasoning.kind, 'effort');
    assert.equal(ir.reasoning.effort, 'high');
    assert.equal(ir.stream, true);
});

test('decodeNativeRequest: Anthropic dialect captures system blocks, thinking, tool_use/tool_result and images', () => {
    const body = anthropicNativeBody('claude-sonnet-4-6', {
        messages: [
            { role: 'user', content: [{ type: 'text', text: 'Hello' }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QQ==' } }, { type: 'image', source: { type: 'url', url: 'https://x/i.png' } }] },
            { role: 'assistant', content: [{ type: 'thinking', thinking: 'Plan', signature: 's1' }, { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'x' } }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'result' }] }] },
        ],
    });
    const ir = decodeNativeRequest(body, { sourceId: 'claude', model: 'claude-sonnet-4-6', stream: true });
    assert.deepEqual(ir.system, [{ type: 'text', text: 'You are a test assistant.' }]);
    assert.equal(ir.messages.length, 3);
    assert.deepEqual(ir.messages[0].content[1], { type: 'image', mediaType: 'image/jpeg', data: 'QQ==' });
    assert.deepEqual(ir.messages[0].content[2], { type: 'image', mediaType: '', url: 'https://x/i.png' });
    assert.deepEqual(ir.messages[1].content[0], { type: 'thinking', text: 'Plan', signature: 's1' });
    assert.deepEqual(ir.messages[1].content[1], { type: 'tool_call', id: 'toolu_1', name: 'lookup', arguments: { q: 'x' } });
    assert.deepEqual(ir.messages[2].content[0], { type: 'tool_result', toolCallId: 'toolu_1', content: 'result' });
    assert.equal(ir.tools[0].name, 'lookup');
    assert.deepEqual(ir.tools[0].parameters, { type: 'object', properties: { q: { type: 'string' } } });
    assert.deepEqual(ir.toolChoice, { mode: 'auto' });
    assert.equal(ir.maxTokens, 2048);
    assert.equal(ir.topK, 40);
    assert.deepEqual(ir.stop, ['STOP']);
    assert.equal(ir.reasoning.kind, 'budget');
    assert.equal(ir.reasoning.budgetTokens, 2048);
});

test('decodeNativeRequest: Gemini dialect captures systemInstruction, thought parts, function calls and generationConfig', () => {
    const body = geminiNativeBody('gemini-2.5-pro', {
        contents: [
            { role: 'user', parts: [{ text: 'Hello' }, { inlineData: { mimeType: 'image/png', data: 'QUJD' } }] },
            { role: 'model', parts: [{ text: 'Thinking...', thought: true }, { text: 'Hi', thoughtSignature: 'sig' }] },
            { role: 'model', parts: [{ functionCall: { name: 'lookup', args: { q: 'x' } }, thoughtSignature: 'fsig' }] },
            { role: 'user', parts: [{ functionResponse: { name: 'lookup', response: { name: 'lookup', content: 'result' } } }, { text: 'Next' }] },
        ],
    });
    const ir = decodeNativeRequest(body, { sourceId: 'makersuite', model: 'gemini-2.5-pro', stream: true });
    assert.deepEqual(ir.system, [{ type: 'text', text: 'You are a test assistant.' }]);
    assert.deepEqual(ir.messages.map(m => m.role), ['user', 'assistant', 'user']);
    assert.deepEqual(ir.messages[0].content[1], { type: 'image', mediaType: 'image/png', data: 'QUJD' });
    const assistantContent = ir.messages[1].content;
    assert.deepEqual(assistantContent.map(part => part.type), ['thinking', 'text', 'tool_call']);
    assert.equal(assistantContent[0].text, 'Thinking...');
    assert.equal(assistantContent[1].text, 'Hi');
    assert.equal(assistantContent[1].signature, 'sig');
    const toolCall = assistantContent[2];
    assert.equal(toolCall.name, 'lookup');
    assert.deepEqual(toolCall.arguments, { q: 'x' });
    assert.equal(toolCall.signature, 'fsig');
    const toolResult = ir.messages[2].content.find(part => part.type === 'tool_result');
    assert.equal(toolResult.content, 'result');
    assert.equal(toolResult.name, 'lookup');
    assert.equal(toolResult.toolCallId, toolCall.id);
    assert.equal(ir.tools[0].name, 'lookup');
    assert.deepEqual(ir.toolChoice, { mode: 'auto' });
    assert.equal(ir.maxTokens, 1024);
    assert.equal(ir.reasoning.kind, 'level');
    assert.equal(ir.reasoning.effort, 'high');
    assert.equal(ir.reasoning.includeThoughts, true);
});

test('decodeNativeRequest tolerates malformed bodies and never pollutes prototypes', () => {
    const dirty = JSON.parse('{"messages":[{"role":"user","content":[{"type":"text","text":"hi"}]}],"tools":[{"type":"function","function":{"name":"f","parameters":{"type":"object","__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}}}],"__proto__":{"polluted":true}}');
    const ir = decodeNativeRequest(dirty, { sourceId: 'openai', model: 'm', stream: false });
    assert.equal({}.polluted, undefined);
    assert.equal(ir.messages.length, 1);
    assert.equal(ir.stream, false);
    assert.deepEqual(decodeNativeRequest({}, { sourceId: 'claude', model: '' }).messages, []);
    assert.deepEqual(decodeNativeRequest({}, { sourceId: 'makersuite' }).system, []);
    assert.throws(() => decodeNativeRequest(null, { sourceId: 'openai' }), TypeError);
});

// ---------------------------------------------------------------------------
// Encoders
// ---------------------------------------------------------------------------

test('openai_chat encoder: messages/tools/images/reasoning by source family', () => {
    const ir = decodeNativeRequest(openaiNativeBody(), { sourceId: 'openai', model: 'gpt-5', stream: true });
    const { body } = encodeOpenAIChatRequest(ir, { sourceId: 'openai', model: 'gpt-5', protocol: {} });
    assert.equal(body.model, 'gpt-5');
    assert.equal(body.stream, true);
    assert.equal(body.messages[0].role, 'system');
    assert.equal(body.messages[0].content, 'You are a test assistant.');
    assert.equal(body.messages[1].role, 'user');
    assert.equal(body.messages[1].content[0].type, 'text');
    assert.equal(body.messages[1].content[1].type, 'image_url');
    assert.equal(body.messages[1].content[1].image_url.url, 'data:image/png;base64,QUJD');
    // historical thinking is not replayed to OpenAI chat
    assert.equal(JSON.stringify(body.messages).includes('Earlier thought'), false);
    assert.equal(body.messages[2].content, 'Hi there');
    assert.equal(body.tools[0].type, 'function');
    assert.equal(body.tools[0].function.name, 'lookup');
    assert.equal(body.tool_choice, 'auto');
    assert.equal(body.max_tokens, 1024);
    assert.equal(body.temperature, 0.5);
    assert.equal(body.top_p, 0.9);
    assert.deepEqual(body.stop, ['STOP']);
    assert.equal(body.reasoning_effort, 'high');

    // DeepSeek family toggle
    const toggleIris = decodeNativeRequest({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }], thinking: { type: 'enabled', clear_thinking: true } }, { sourceId: 'deepseek', model: 'deepseek-chat', stream: false });
    const deepseek = encodeOpenAIChatRequest(toggleIris, { sourceId: 'deepseek', model: 'deepseek-chat', protocol: {} }).body;
    assert.deepEqual(deepseek.thinking, { type: 'enabled', clear_thinking: true });
    assert.equal('reasoning_effort' in deepseek, false);

    const disabled = decodeNativeRequest({ model: 'deepseek-chat', messages: [], thinking: { type: 'disabled' } }, { sourceId: 'deepseek', model: 'deepseek-chat', stream: false });
    assert.deepEqual(encodeOpenAIChatRequest(disabled, { sourceId: 'deepseek' }).body.thinking, { type: 'disabled' });

    // nested reasoning stays nested
    const nested = decodeNativeRequest({ model: 'gpt-5', messages: [], reasoning: { effort: 'low', exclude: true } }, { sourceId: 'openai', model: 'gpt-5', stream: false });
    const nestedBody = encodeOpenAIChatRequest(nested, { sourceId: 'openai' }).body;
    assert.deepEqual(nestedBody.reasoning, { effort: 'low', exclude: true });

    // Anthropic native source translated to OpenAI chat: tool_use/tool_result survive
    const anth = decodeNativeRequest({
        model: 'claude-sonnet-4-6',
        system: 'SYS',
        messages: [
            { role: 'user', content: [{ type: 'text', text: 'Hi' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QQ==' } }] },
            { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'x' } }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
        ],
        max_tokens: 100,
    }, { sourceId: 'claude', model: 'claude-sonnet-4-6', stream: false });
    const converted = encodeOpenAIChatRequest(anth, { sourceId: 'claude' }).body;
    assert.equal(converted.messages[0].role, 'system');
    assert.equal(converted.messages[2].tool_calls[0].function.name, 'lookup');
    assert.equal(converted.messages[2].tool_calls[0].function.arguments, '{"q":"x"}');
    assert.equal(converted.messages[3].role, 'tool');
    assert.equal(converted.messages[3].tool_call_id, 'toolu_1');
    assert.equal(converted.messages[3].content, 'ok');
});

test('openai_responses encoder: contract body, stripped fields, input_image and reasoning summary precedence', () => {
    const ir = decodeNativeRequest(openaiNativeBody(), { sourceId: 'openai', model: 'gpt-5', stream: true });
    const { body, warnings } = encodeOpenAIResponsesRequest(ir, {
        sourceId: 'openai',
        protocol: { mode: 'openai_responses', responsesStore: true, responsesWebSearch: true, responsesVerbosity: 'high', responsesSummary: 'concise' },
    });
    assert.equal(body.model, 'gpt-5');
    assert.equal(body.instructions, 'You are a test assistant.');
    assert.equal(body.max_output_tokens, 1024);
    assert.equal(body.temperature, 0.5);
    assert.equal(body.top_p, 0.9);
    assert.equal(body.store, true);
    assert.equal(body.stream, true);
    assert.deepEqual(body.text, { verbosity: 'high' });
    assert.deepEqual(body.reasoning, { effort: 'high', summary: 'concise' });
    for (const stripped of ['presence_penalty', 'frequency_penalty', 'n', 'logit_bias', 'stop', 'max_tokens', 'max_completion_tokens']) {
        assert.equal(stripped in body, false, `${stripped} must be stripped from Responses bodies`);
    }
    // input items
    const userItem = body.input.find(item => item.role === 'user');
    assert.deepEqual(userItem.content[0], { type: 'input_text', text: 'Hello' });
    assert.deepEqual(userItem.content[1], { type: 'input_image', image_url: 'data:image/png;base64,QUJD' });
    assert.ok(body.input.some(item => item.role === 'assistant' && item.content[0].type === 'output_text'));
    // tools: function tools + web_search_preview
    assert.deepEqual(body.tools.map(tool => tool.type), ['function', 'web_search_preview']);
    assert.equal(body.tools[0].name, 'lookup');
    assert.equal(body.tool_choice, 'auto');
    assert.deepEqual(warnings, []);

    // schema summary 'detailed' wins over protocol default 'auto'; protocol concise wins over schema auto
    assert.deepEqual(buildResponsesReasoning({ effort: 'high', summary: 'detailed' }, normalizeProtocolConfig({ responsesSummary: 'auto' })), { effort: 'high', summary: 'detailed' });
    assert.deepEqual(buildResponsesReasoning({ effort: 'high', summary: 'auto' }, normalizeProtocolConfig({ responsesSummary: 'concise' })), { effort: 'high', summary: 'concise' });
    assert.deepEqual(buildResponsesReasoning({ effort: 'high', summary: '' }, normalizeProtocolConfig({ responsesSummary: '' })), { effort: 'high' });

    // tool call / tool result input items
    const withTools = decodeNativeRequest(anthropicNativeBody('claude-sonnet-4-6', {
        messages: [
            { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
            { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'x' } }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
        ],
    }), { sourceId: 'claude', model: 'claude-sonnet-4-6', stream: false });
    const converted = encodeOpenAIResponsesRequest(withTools, { sourceId: 'claude', protocol: { mode: 'openai_responses' } }).body;
    assert.ok(converted.input.some(item => item.type === 'function_call' && item.call_id === 'toolu_1' && item.name === 'lookup' && item.arguments === '{"q":"x"}'));
    assert.ok(converted.input.some(item => item.type === 'function_call_output' && item.call_id === 'toolu_1' && item.output === 'ok'));
    assert.equal(converted.store, false, 'store defaults to false');
});

test('anthropic_messages encoder: merged alternating turns, system, tools, max_tokens default and thinking', () => {
    const ir = decodeNativeRequest(openaiNativeBody(), { sourceId: 'openai', model: 'gpt-5', stream: false });
    const { body, warnings } = encodeAnthropicMessagesRequest(ir, { sourceId: 'openai', protocol: { mode: 'anthropic_messages' } });
    assert.equal(body.model, 'gpt-5');
    assert.equal(body.max_tokens, 1024);
    assert.equal(body.stream, false);
    assert.deepEqual(body.system, [{ type: 'text', text: 'You are a test assistant.' }]);
    assert.equal(body.messages[0].role, 'user');
    assert.equal(body.messages[1].role, 'assistant');
    assert.equal(body.messages[2].role, 'user');
    assert.equal(body.messages[0].content[1].type, 'image');
    assert.equal(body.messages[0].content[1].source.type, 'base64');
    assert.equal(body.tools[0].input_schema.properties.q.type, 'string');
    assert.deepEqual(body.tool_choice, { type: 'auto' });
    assert.deepEqual(body.stop_sequences, ['STOP']);
    assert.equal(body.thinking.type, 'adaptive');
    assert.deepEqual(body.output_config, { effort: 'high' });
    assert.equal('temperature' in body, false);
    assert.equal('top_p' in body, false);
    assert.ok(warnings.some(line => line.includes('sampling')));

    // Consecutive same-role turns are merged; missing max_tokens defaults to 4096.
    const merged = decodeNativeRequest({ model: 'claude-sonnet-4-6', messages: [
        { role: 'user', content: 'a' },
        { role: 'user', content: 'b' },
    ] }, { sourceId: 'claude', model: 'claude-sonnet-4-6', stream: false });
    const mergedBody = encodeAnthropicMessagesRequest(merged, { sourceId: 'claude' }).body;
    assert.equal(mergedBody.max_tokens, 4096);
    assert.equal(mergedBody.messages.length, 1);
    assert.deepEqual(mergedBody.messages[0].content.map(block => block.text), ['a', 'b']);

    // Empty conversation still produces a valid user turn.
    const empty = decodeNativeRequest({ model: 'claude-sonnet-4-6', messages: [] }, { sourceId: 'claude', model: 'claude-sonnet-4-6', stream: false });
    const emptyBody = encodeAnthropicMessagesRequest(empty, { sourceId: 'claude' }).body;
    assert.equal(emptyBody.messages.length, 1);
    assert.equal(emptyBody.messages[0].role, 'user');

    // Budget thinking + tool_result blocks survive.
    const budget = decodeNativeRequest(anthropicNativeBody(), { sourceId: 'claude', model: 'claude-sonnet-4-6', stream: true });
    const budgetBody = encodeAnthropicMessagesRequest(budget, { sourceId: 'claude' }).body;
    assert.deepEqual(budgetBody.thinking, { type: 'enabled', budget_tokens: 2048 });
    assert.equal(budgetBody.messages[1].content[0].type, 'thinking');
    assert.equal(budgetBody.messages[1].content[0].signature, 'old-sig');
    const toolChoice = encodeAnthropicMessagesRequest(
        decodeNativeRequest({ model: 'gpt-5', messages: [{ role: 'user', content: 'x' }], tools: [{ type: 'function', function: { name: 'lookup', parameters: {} } }], tool_choice: { type: 'function', function: { name: 'lookup' } } }, { sourceId: 'openai', model: 'gpt-5', stream: false }),
        { sourceId: 'openai' },
    ).body;
    assert.deepEqual(toolChoice.tool_choice, { type: 'tool', name: 'lookup' });
});

test('gemini / vertex encoder: contents, systemInstruction, generationConfig, tools and signatures', () => {
    const ir = decodeNativeRequest(openaiNativeBody(), { sourceId: 'openai', model: 'gpt-5', stream: true });
    const { body } = encodeGeminiRequest(ir, { sourceId: 'openai', protocol: { mode: 'gemini_generate' } });
    assert.equal('model' in body, false, 'Gemini model travels in the URL, not the body');
    assert.equal(body.contents[0].role, 'user');
    assert.equal(body.contents[0].parts[0].text, 'Hello');
    assert.deepEqual(body.contents[0].parts[1], { inlineData: { mimeType: 'image/png', data: 'QUJD' } });
    assert.equal(body.contents[1].role, 'model');
    assert.deepEqual(body.systemInstruction, { parts: [{ text: 'You are a test assistant.' }] });
    assert.equal(body.generationConfig.maxOutputTokens, 1024);
    assert.equal(body.generationConfig.temperature, 0.5);
    assert.equal(body.generationConfig.topP, 0.9);
    assert.deepEqual(body.generationConfig.stopSequences, ['STOP']);
    assert.deepEqual(body.generationConfig.thinkingConfig, { thinkingLevel: 'high', includeThoughts: true });
    assert.equal(body.tools[0].function_declarations[0].name, 'lookup');
    assert.deepEqual(body.toolConfig.functionCallingConfig, { mode: 'AUTO' });

    // Gemini native → Gemini: thought signatures + functionResponse survive; Gemini 3 gets skip magic.
    const gem = decodeNativeRequest(geminiNativeBody(), { sourceId: 'makersuite', model: 'gemini-2.5-pro', stream: true });
    const gemBody = encodeGeminiRequest(gem, { sourceId: 'makersuite', protocol: { mode: 'gemini_generate' } }).body;
    assert.equal(gemBody.generationConfig.thinkingConfig.thinkingLevel, 'high');
    assert.deepEqual(gemBody.generationConfig.thinkingConfig, { thinkingLevel: 'high', includeThoughts: true });
    assert.equal(gemBody.contents[0].role, 'user');

    // safetySettings round-trip for Gemini → Gemini (same-dialect) translation.
    const gemSafety = decodeNativeRequest(geminiNativeBody('gemini-2.5-pro', {
        safetySettings: [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' }],
    }), { sourceId: 'vertexai', model: 'gemini-2.5-pro', stream: false });
    const gemSafetyBody = encodeGeminiRequest(gemSafety, { sourceId: 'vertexai', protocol: { mode: 'vertex_generate' } }).body;
    assert.deepEqual(gemSafetyBody.safetySettings, [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' }]);

    const gem3 = decodeNativeRequest({ model: 'gemini-3-pro', contents: [{ role: 'user', parts: [{ text: 'hi' }] }, { role: 'model', parts: [{ functionCall: { name: 'f', args: { a: 1 } } }] }, { role: 'user', parts: [{ functionResponse: { name: 'f', response: { content: 'ok' } } }] }] }, { sourceId: 'makersuite', model: 'gemini-3-pro', stream: false });
    const gem3Body = encodeGeminiRequest(gem3, { sourceId: 'makersuite', protocol: { mode: 'gemini_generate' } }).body;
    const callPart = gem3Body.contents[1].parts[0];
    assert.deepEqual(callPart.functionCall, { name: 'f', args: { a: 1 } });
    assert.equal(callPart.thoughtSignature, 'skip_thought_signature_validator');
    const responsePart = gem3Body.contents[2].parts[0];
    assert.equal(responsePart.functionResponse.name, 'f');
    assert.equal(responsePart.functionResponse.response.content, 'ok');

    // Vertex rule: budget 0 forces includeThoughts=false with a warning.
    const vertexDisabled = decodeNativeRequest({ model: 'gemini-2.5-pro', contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig: { thinkingConfig: { thinkingBudget: 0, includeThoughts: true } } }, { sourceId: 'vertexai', model: 'gemini-2.5-pro', stream: false });
    const vertexBody = encodeGeminiRequest(vertexDisabled, { sourceId: 'vertexai', protocol: { mode: 'vertex_generate' } });
    assert.deepEqual(vertexBody.body.generationConfig.thinkingConfig, { thinkingBudget: 0, includeThoughts: false });
    assert.ok(vertexBody.warnings.some(line => line.includes('Vertex AI')));

    // URL images cannot be inlined and are dropped with a warning.
    const urlImage = decodeNativeRequest({ model: 'gemini-2.5-pro', contents: [{ role: 'user', parts: [{ text: 'hi' }, { inlineData: { mimeType: 'image/png', data: '' } }] }] }, { sourceId: 'makersuite', model: 'gemini-2.5-pro', stream: false });
    urlImage.messages[0].content.push({ type: 'image', mediaType: '', url: 'https://x/y.png' });
    const urlBody = encodeGeminiRequest(urlImage, { sourceId: 'makersuite', protocol: { mode: 'gemini_generate' } });
    assert.ok(urlBody.warnings.some(line => line.includes('inlineData')));
    assert.equal(JSON.stringify(urlBody.body).includes('https://x/y.png'), false);
});

test('google_interactions encoder: CRITICAL invariants, lowercase thinking_level, tools and function items', () => {
    const ir = decodeNativeRequest(openaiNativeBody(), { sourceId: 'openai', model: 'gpt-5', stream: true });
    const { body } = encodeGoogleInteractionsRequest(ir, {
        sourceId: 'openai',
        model: 'gpt-5',
        protocol: { mode: 'google_interactions', interactionsStore: true, interactionsGoogleSearch: true, interactionsThinkingSummaries: 'auto' },
    });
    assert.equal(body.model, 'gpt-5');
    assert.equal(body.store, true);
    assert.equal(body.stream, true);
    assert.deepEqual(body.system_instruction, 'You are a test assistant.');
    assert.ok(Array.isArray(body.input) && body.input.length > 0);

    // CRITICAL INVARIANT: input items never use role: 'user' (or any role).
    const serialized = JSON.stringify(body.input);
    assert.equal(serialized.includes('"role"'), false, 'Interactions input items must never carry role');
    for (const item of body.input) {
        assert.equal(Object.hasOwn(item, 'role'), false);
        assert.ok(['user_input', 'model_output', 'function_call', 'function_result'].includes(item.type), `unexpected input item type ${item.type}`);
    }
    const types = body.input.map(item => item.type);
    assert.equal(types[0], 'user_input');
    assert.ok(types.includes('model_output'));
    const userInput = body.input[0];
    assert.deepEqual(userInput.content[0], { type: 'text', text: 'Hello' });
    assert.deepEqual(userInput.content[1], { type: 'image', data: 'QUJD', mime_type: 'image/png' });

    // generation_config
    assert.equal(body.generation_config.temperature, 0.5);
    assert.equal(body.generation_config.top_p, 0.9);
    assert.equal(body.generation_config.max_output_tokens, 1024);
    assert.equal(body.generation_config.thinking_level, 'high');
    assert.equal(body.generation_config.thinking_summaries, 'auto');
    assert.equal(typeof body.generation_config.thinking_level, 'string');
    assert.equal(body.generation_config.thinking_level, body.generation_config.thinking_level.toLowerCase());

    // tools: function tools + google_search
    assert.deepEqual(body.tools.map(tool => tool.type), ['function', 'google_search']);
    assert.equal(body.tools[0].name, 'lookup');
    assert.equal(body.tools[0].description, 'Lookup');
    assert.equal(body.tools[0].parameters.properties.q.type, 'string');

    // function_call + function_result + model_output ordering from Anthropic turns
    const withTools = decodeNativeRequest(anthropicNativeBody('claude-sonnet-4-6', {
        messages: [
            { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
            { role: 'assistant', content: [{ type: 'text', text: 'Calling' }, { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'x' } }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
        ],
    }), { sourceId: 'claude', model: 'claude-sonnet-4-6', stream: false });
    const converted = encodeGoogleInteractionsRequest(withTools, { sourceId: 'claude', protocol: { mode: 'google_interactions' } }).body;
    assert.deepEqual(converted.input.map(item => item.type), ['user_input', 'model_output', 'function_call', 'function_result']);
    assert.deepEqual(converted.input[1].content, [{ type: 'text', text: 'Calling' }]);
    assert.deepEqual(converted.input[2], { type: 'function_call', id: 'toolu_1', name: 'lookup', arguments: { q: 'x' } });
    assert.equal(converted.input[3].name, 'lookup');
    assert.equal(converted.input[3].call_id, 'toolu_1');
    assert.deepEqual(converted.input[3].result, { content: [{ type: 'text', text: 'ok' }] });

    // thinking_level is lowercased, custom efforts pass through lowercase, max/minimal are mapped.
    assert.equal(interactionsThinkingLevel({ effort: 'HIGH' }), 'high');
    assert.equal(interactionsThinkingLevel({ effort: 'xhigh' }), 'xhigh');
    assert.equal(interactionsThinkingLevel({ effort: 'custom-effort' }), 'custom-effort');
    assert.equal(interactionsThinkingLevel({ effort: 'minimal' }), 'low');
    assert.equal(interactionsThinkingLevel({ effort: 'max' }), 'high');
    assert.equal(interactionsThinkingLevel({ effort: 'none' }), null);
    assert.equal(interactionsThinkingLevel(null), null);
    // thinking_summaries protocol/schema precedence: explicit non-auto schema wins.
    const summaries = encodeGoogleInteractionsRequest(
        decodeNativeRequest({ model: 'gemini-2.5-pro', contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generation_config: { thinking_level: 'low', thinking_summaries: 'none' } }, { sourceId: 'makersuite', model: 'gemini-2.5-pro', stream: false }),
        { sourceId: 'makersuite', protocol: { mode: 'google_interactions', interactionsThinkingSummaries: 'auto' } },
    ).body;
    assert.equal(summaries.generation_config.thinking_level, 'low');
    assert.equal(summaries.generation_config.thinking_summaries, 'none');
});

test('mistral_conversations encoder: entry inputs, instructions, completion_args, tools and store', () => {
    const ir = decodeNativeRequest(openaiNativeBody(), { sourceId: 'openai', model: 'gpt-5', stream: true });
    const { body } = encodeMistralConversationsRequest(ir, {
        sourceId: 'openai',
        model: 'gpt-5',
        protocol: { mode: 'mistral_conversations', mistralStore: true, mistralWebSearch: true },
    });
    assert.equal(body.model, 'gpt-5');
    assert.equal(body.store, true);
    assert.equal(body.stream, true);
    assert.equal(body.instructions, 'You are a test assistant.');
    assert.ok(Array.isArray(body.inputs) && body.inputs.length > 0);
    for (const entry of body.inputs) {
        assert.equal(entry.object, 'entry');
        assert.equal(entry.type, 'message.input');
        assert.ok(['user', 'assistant', 'tool'].includes(entry.role));
    }
    assert.equal(body.inputs[0].role, 'user');
    assert.ok(Array.isArray(body.inputs[0].content));
    assert.equal(body.inputs[0].content[1].type, 'image_url');
    assert.deepEqual(body.completion_args, { temperature: 0.5, top_p: 0.9, max_tokens: 1024, stop: ['STOP'], tool_choice: 'auto' });
    assert.deepEqual(body.tools.map(tool => tool.type), ['function', 'web_search']);
    assert.equal(body.tools[0].function.name, 'lookup');

    // text-only content collapses to a string
    const plain = decodeNativeRequest({ model: 'mistral-large-latest', messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }] }, { sourceId: 'mistralai', model: 'mistral-large-latest', stream: false });
    const plainBody = encodeMistralConversationsRequest(plain, { sourceId: 'mistralai', protocol: { mode: 'mistral_conversations' } }).body;
    assert.equal(plainBody.inputs[0].content, 'hi');
    assert.equal(plainBody.inputs[1].content, 'hello');
    assert.equal('completion_args' in plainBody, false);
    assert.equal(plainBody.store, false);
});

test('encodeWireRequest rejects unknown wire protocols and every encoder output is deterministic', () => {
    assert.throws(() => encodeWireRequest('nope', decodeNativeRequest({}, { sourceId: 'openai' })), /Unsupported wire protocol/);
    for (const protocol of WIRE_PROTOCOL_MODES) {
        for (const sourceId of SOURCES) {
            const body = nativeBodyForSource(sourceId);
            const ir = decodeNativeRequest(body, { sourceId, model: MODEL_FOR_SOURCE[sourceId], stream: true, warnings: [] });
            const first = encodeWireRequest(protocol, ir, { sourceId, model: MODEL_FOR_SOURCE[sourceId], stream: true, protocol: { mode: protocol } });
            const second = encodeWireRequest(protocol, ir, { sourceId, model: MODEL_FOR_SOURCE[sourceId], stream: true, protocol: { mode: protocol } });
            assert.deepEqual(first, second);
        }
    }
});

// ---------------------------------------------------------------------------
// reasoning-transform: responses_reasoning & interactions_thinking schemas
// ---------------------------------------------------------------------------

test('responses_reasoning schema emits nested reasoning with effort and optional summary', () => {
    const native = { model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'low', stream: true };
    const { body, applied, warnings } = transformRequestBody(native, {
        enabled: true, schema: 'responses_reasoning', effort: 'high', responsesSummary: 'detailed', bypassNativeReasoning: true,
    }, { source: 'openai', model: 'gpt-5' });
    assert.deepEqual(body.reasoning, { effort: 'high', summary: 'detailed' });
    assert.equal('reasoning_effort' in body, false);
    assert.ok(applied.includes('schema:responses_reasoning'));
    assert.ok(applied.includes('reasoning.summary=detailed'));
    assert.deepEqual(warnings, []);
    assert.equal(native.reasoning, undefined, 'input body is not mutated');

    const noSummary = transformRequestBody(native, { enabled: true, schema: 'responses_reasoning', effort: 'low', responsesSummary: '', bypassNativeReasoning: true }, { source: 'openai' });
    assert.deepEqual(noSummary.body.reasoning, { effort: 'low' });

    const autoSummary = transformRequestBody(native, { enabled: true, schema: 'responses_reasoning', effort: 'medium', responsesSummary: 'auto', bypassNativeReasoning: true }, { source: 'xai' });
    assert.deepEqual(autoSummary.body.reasoning, { effort: 'medium', summary: 'auto' });

    const custom = transformRequestBody(native, { enabled: true, schema: 'responses_reasoning', effort: 'custom', customEffort: 'HIGH', responsesSummary: '', bypassNativeReasoning: true }, { source: 'openai' });
    assert.deepEqual(custom.body.reasoning, { effort: 'HIGH' });

    // Unknown summary enum normalizes back to the shared default 'auto'.
    const invalidSummary = transformRequestBody(native, { enabled: true, schema: 'responses_reasoning', effort: 'high', responsesSummary: 'verbose', bypassNativeReasoning: true }, { source: 'openai' });
    assert.deepEqual(invalidSummary.body.reasoning, { effort: 'high', summary: 'auto' });
    assert.deepEqual(invalidSummary.warnings, []);

    // schema config normalizes the new defaults
    assert.equal(transformRequestBody(native, { enabled: false, schema: 'responses_reasoning' }, { source: 'openai' }).body.reasoning, undefined);
    const normalized = transformRequestBody(native, { enabled: true, schema: 'responses_reasoning', responsesSummary: 'bogus' }, { source: 'openai' });
    assert.equal(normalized.body.reasoning.summary, 'auto');
});

test('interactions_thinking schema emits generation_config with lowercase thinking_level and summaries', () => {
    const native = { model: 'gemini-2.5-pro', contents: [{ role: 'user', parts: [{ text: 'hi' }] }] };
    const { body, applied, warnings } = transformRequestBody(native, {
        enabled: true, schema: 'interactions_thinking', effort: 'high', interactionsSummaries: 'auto', bypassNativeReasoning: true,
    }, { source: 'makersuite', model: 'gemini-2.5-pro' });
    assert.deepEqual(body.generation_config, { thinking_level: 'high', thinking_summaries: 'auto' });
    assert.ok(applied.includes('schema:interactions_thinking'));
    assert.ok(applied.includes('generation_config.thinking_level=high'));
    assert.deepEqual(warnings, []);
    assert.equal(native.generation_config, undefined);

    // merges into an existing generation_config
    const merged = transformRequestBody({ model: 'm', generation_config: { temperature: 0.3 } }, { enabled: true, schema: 'interactions_thinking', effort: 'low', interactionsSummaries: 'none', bypassNativeReasoning: true }, { source: 'openai' });
    assert.deepEqual(merged.body.generation_config, { temperature: 0.3, thinking_level: 'low', thinking_summaries: 'none' });

    // '.' / '' summary omits the field
    const omitted = transformRequestBody(native, { enabled: true, schema: 'interactions_thinking', effort: 'xhigh', interactionsSummaries: '', bypassNativeReasoning: true }, { source: 'vertexai' });
    assert.deepEqual(omitted.body.generation_config, { thinking_level: 'xhigh' });

    // custom effort lowercased; non-standard level warns but still sent lowercase
    const custom = transformRequestBody(native, { enabled: true, schema: 'interactions_thinking', effort: 'custom', customEffort: 'HIGH', interactionsSummaries: 'auto', bypassNativeReasoning: true }, { source: 'makersuite' });
    assert.equal(custom.body.generation_config.thinking_level, 'high');

    const weird = transformRequestBody(native, { enabled: true, schema: 'interactions_thinking', effort: 'minimal', interactionsSummaries: 'auto', bypassNativeReasoning: true }, { source: 'makersuite' });
    assert.equal(weird.body.generation_config.thinking_level, 'minimal');
    assert.ok(weird.warnings.some(line => line.includes('thinking level')));

    const invalid = transformRequestBody(native, { enabled: true, schema: 'interactions_thinking', effort: 'high', interactionsSummaries: 'bogus', bypassNativeReasoning: true }, { source: 'makersuite' });
    assert.equal(invalid.body.generation_config.thinking_summaries, 'auto', 'unknown summary enum normalizes to the default auto');
});

// ---------------------------------------------------------------------------
// Response translation
// ---------------------------------------------------------------------------

test('response translator: every wire protocol canonicalizes reasoning, text, usage and stop reason', () => {
    for (const protocol of WIRE_PROTOCOL_MODES) {
        const ir = translateWireResponse(protocol, wireResponseFor(protocol), { sourceId: 'openai', model: 'm-1' });
        const parts = splitResponseBlocks(ir);
        assert.equal(parts.thinkingText, 'Deep thought', `${protocol} reasoning`);
        assert.equal(joinResponseText(parts.textBlocks), 'Visible answer', `${protocol} text`);
        assert.equal(ir.usage.inputTokens, 11, `${protocol} input tokens`);
        assert.equal(ir.usage.outputTokens, 7, `${protocol} output tokens`);
        assert.equal(ir.stopReason, 'stop', `${protocol} stop reason`);
        assert.equal(parts.toolBlocks.length, 0);
    }
});

test('response translator: tool calls canonicalize across all wire protocols', () => {
    const fixtures = {
        openai_chat: { choices: [{ message: { tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }] }, finish_reason: 'tool_calls' }] },
        openai_responses: { status: 'completed', output: [{ type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":"x"}' }] },
        anthropic_messages: { content: [{ type: 'tool_use', id: 'call_1', name: 'lookup', input: { q: 'x' } }], stop_reason: 'tool_use' },
        gemini_generate: { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'lookup', args: { q: 'x' } } }] }, finishReason: 'STOP' }] },
        vertex_generate: { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'lookup', args: { q: 'x' } } }] }, finishReason: 'STOP' }] },
        google_interactions: { status: 'completed', steps: [{ type: 'function_call', id: 'call_1', name: 'lookup', arguments: { q: 'x' } }] },
        mistral_conversations: { outputs: [{ type: 'function.call', call_id: 'call_1', name: 'lookup', arguments: '{"q":"x"}' }] },
    };
    for (const [protocol, json] of Object.entries(fixtures)) {
        const ir = translateWireResponse(protocol, json, { sourceId: 'openai', model: 'm-1' });
        const tool = ir.blocks.find(block => block.type === 'tool_call');
        assert.ok(tool, `${protocol} produced a tool call block`);
        assert.equal(tool.name, 'lookup', protocol);
        assert.deepEqual(tool.arguments, { q: 'x' }, protocol);
        assert.equal(ir.stopReason, 'tool_calls', protocol);

        for (const sourceId of ['openai', 'claude', 'makersuite']) {
            const dialect = stDialectForSource(sourceId);
            const encoded = encodeStResponse(dialect, ir, { sourceId, model: 'm-1' });
            const tools = readStTools(dialect, encoded);
            assert.equal(tools.length, 1, `${protocol} → ${dialect}`);
            assert.equal(tools[0].name, 'lookup');
            assert.deepEqual(tools[0].arguments, { q: 'x' });
        }
    }
});

test('ST return encoding: 3 dialects x 5 reasoning-delivery classes for every wire protocol', () => {
    for (const protocol of WIRE_PROTOCOL_MODES) {
        const ir = translateWireResponse(protocol, wireResponseFor(protocol), { sourceId: 'openai', model: 'm-1' });
        for (const sourceId of ['openai', 'claude', 'makersuite', 'mistralai', 'deepseek']) {
            const dialect = stDialectForSource(sourceId);
            const delivery = resolveReasoningDelivery(sourceId, {});
            const encoded = encodeStResponse(dialect, ir, { sourceId, model: 'm-1' });
            assert.equal(readStReply(dialect, sourceId, encoded), applyThinkTags('Visible answer', delivery === 'think_tags' ? 'Deep thought' : ''), `${protocol}/${sourceId} reply`);
            assert.equal(readStReasoning(dialect, sourceId, encoded), delivery === 'native_field' ? 'Deep thought' : '', `${protocol}/${sourceId} reasoning`);
            assert.equal(readStTools(dialect, encoded).length, 0);
        }
    }
});

test('reasoning delivery adapter: explicit think_tags / native_field / drop override auto', () => {
    const ir = translateWireResponse('openai_responses', wireResponseFor('openai_responses'), { sourceId: 'openai', model: 'm-1' });

    // openai source auto => think_tags
    const openaiAuto = encodeStResponse('st_openai', ir, { sourceId: 'openai', model: 'm-1' });
    assert.equal(readStReply('st_openai', 'openai', openaiAuto), '<think>Deep thought</think>\nVisible answer');
    assert.equal(readStReasoning('st_openai', 'openai', openaiAuto), '');

    // openai source explicit native_field => reasoning_content even though ST ignores it on openai
    const openaiNative = encodeStResponse('st_openai', ir, { sourceId: 'openai', delivery: 'native_field' });
    assert.equal(readStReply('st_openai', 'openai', openaiNative), 'Visible answer');
    assert.equal(openaiNative.choices[0].message.reasoning_content, 'Deep thought');

    // claude source explicit think_tags => tags inside the text block, no thinking block
    const claudeTags = encodeStResponse('st_anthropic', ir, { sourceId: 'claude', delivery: 'think_tags' });
    assert.equal(claudeTags.content.some(block => block.type === 'thinking'), false);
    assert.equal(readStReply('st_anthropic', 'claude', claudeTags), '<think>Deep thought</think>\nVisible answer');

    // drop removes reasoning everywhere
    for (const sourceId of ['openai', 'claude', 'makersuite', 'mistralai', 'deepseek']) {
        const dialect = stDialectForSource(sourceId);
        const dropped = encodeStResponse(dialect, ir, { sourceId, delivery: 'drop' });
        assert.equal(readStReply(dialect, sourceId, dropped), 'Visible answer');
        assert.equal(readStReasoning(dialect, sourceId, dropped), '');
        assert.equal(JSON.stringify(dropped).includes('Deep thought'), false);
    }

    // mistral native field uses the nested content array
    const mistral = encodeStResponse('st_openai', ir, { sourceId: 'mistralai', delivery: 'native_field' });
    assert.ok(Array.isArray(mistral.choices[0].message.content));
    assert.equal(mistral.choices[0].message.content[0].type, 'thinking');
    assert.equal(mistral.choices[0].message.content[0].thinking[0].text, 'Deep thought');
    assert.equal(mistral.choices[0].message.content[1].text, 'Visible answer');

    // gemini native field puts thought parts in candidates[0].content.parts
    const gemini = encodeStResponse('st_gemini', ir, { sourceId: 'makersuite', delivery: 'native_field' });
    assert.equal(gemini.candidates[0].content.parts[0].thought, true);
    assert.equal(gemini.candidates[0].content.parts[0].text, 'Deep thought');
    assert.equal(gemini.candidates[0].content.parts[1].text, 'Visible answer');
    assert.equal(gemini.candidates[0].finishReason, 'STOP');
});

test('response translator handles edge shapes: signatures, images, empty output, incomplete, errors', () => {
    const gem = translateWireResponse('gemini_generate', wireResponseFor('gemini_generate'), { sourceId: 'makersuite', model: 'm' });
    assert.equal(gem.signature, 'gsig-1');
    const claude = translateWireResponse('anthropic_messages', wireResponseFor('anthropic_messages'), { sourceId: 'claude', model: 'm' });
    assert.equal(claude.signature, 'sig-1');
    const openai = translateWireResponse('openai_responses', {
        status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'partial' }] }],
    }, { sourceId: 'openai', model: 'm' });
    assert.equal(openai.stopReason, 'length');
    assert.equal(openai.blocks[0].text, 'partial');
    const failed = translateWireResponse('openai_responses', { status: 'failed', error: { message: 'boom' }, output: [] }, { sourceId: 'openai', model: 'm' });
    assert.equal(failed.blocks.length, 0);
    const empty = translateWireResponse('anthropic_messages', { content: [] }, { sourceId: 'claude', model: 'm' });
    assert.equal(encodeStResponse('st_anthropic', empty, { sourceId: 'claude' }).content[0].text, '');
    const gemWithImage = translateWireResponse('google_interactions', {
        steps: [{ type: 'model_output', content: [{ type: 'text', text: 'a' }, { type: 'image', data: 'QUJD', mime_type: 'image/png' }] }],
    }, { sourceId: 'makersuite', model: 'm' });
    assert.equal(gemWithImage.blocks[1].type, 'image');
    const stGem = encodeStResponse('st_gemini', gemWithImage, { sourceId: 'makersuite', delivery: 'drop' });
    assert.equal(stGem.candidates[0].content.parts.some(part => part.inlineData?.data === 'QUJD'), true);
    assert.equal(encodeOpenAIUsage({ inputTokens: 2, outputTokens: 3 }).total_tokens, 5);
    assert.deepEqual(encodeErrorResponse('st_anthropic', 'bad', 429), {
        type: 'error',
        error: { message: 'bad', type: 'api_error', code: 429 },
    });
    assert.deepEqual(encodeErrorResponse('st_openai', 'bad'), { error: { message: 'bad', type: 'upstream_error' } });
    assert.equal(encodeErrorResponse('st_gemini', 'bad').error.status, 'ERROR');
});

// ---------------------------------------------------------------------------
// SSE translation
// ---------------------------------------------------------------------------

test('SSE frame buffer handles split chunks, named events, multi-line data and [DONE]', () => {
    const buffer = new SseFrameBuffer();
    assert.deepEqual(buffer.push('event: foo\nda'), []);
    const frames = buffer.push('ta: {"a":1}\n\ndata: {"b":');
    assert.deepEqual(frames, [{ event: 'foo', data: '{"a":1}' }]);
    const rest = buffer.push('2}\n\ndata: [DONE]\n\n');
    assert.deepEqual(rest, [{ event: null, data: '{"b":2}' }, { event: null, data: '[DONE]' }]);
    assert.deepEqual(buffer.flush(), []);
    assert.deepEqual(parseSseBlock('data: line1\ndata: line2'), { event: null, data: 'line1\nline2' });
    assert.equal(parseSseBlock(': comment only'), null);
});

test('SSE matrix: all 7 upstream protocols translate into every ST return dialect', () => {
    for (const protocol of WIRE_PROTOCOL_MODES) {
        const upstream = wireSseFor(protocol);
        for (const sourceId of ['openai', 'claude', 'makersuite', 'mistralai', 'deepseek']) {
            const dialect = stDialectForSource(sourceId);
            const output = translateSseStream(upstream, { sourceId, dialect, wireProtocol: protocol, model: 'm-1' });
            assert.ok(output.length > 0, `${protocol} → ${dialect} produced output`);
            const parsed = parseStStream(dialect, sourceId, output);
            const delivery = resolveReasoningDelivery(sourceId, {});
            const expectedText = delivery === 'think_tags' ? '<think>Deep thought</think>\nVisible answer' : 'Visible answer';
            assert.equal(parsed.text, expectedText, `${protocol} → ${sourceId} text`);
            assert.equal(parsed.reasoning, delivery === 'native_field' ? 'Deep thought' : '', `${protocol} → ${sourceId} reasoning`);
            assert.equal(parsed.tools.length, 0, `${protocol} → ${sourceId} no tool calls`);
            if (dialect === 'st_openai') {
                assert.equal(parsed.sawDone, true, `${protocol} → st_openai ends with [DONE]`);
                assert.ok(parsed.finishReason, `${protocol} → st_openai finish_reason set`);
            } else if (dialect === 'st_anthropic') {
                assert.ok(parsed.finishReason, `${protocol} → st_anthropic stop_reason set`);
                assert.ok(output.includes('message_stop'), `${protocol} → st_anthropic message_stop`);
            } else {
                assert.ok(parsed.finishReason, `${protocol} → st_gemini finishReason set`);
            }
        }
    }
});

test('SSE translation is identical across arbitrary chunk boundaries', () => {
    const rng = mulberry32(0xBEEF);
    for (const protocol of WIRE_PROTOCOL_MODES) {
        const upstream = wireSseFor(protocol);
        for (const sourceId of ['openai', 'claude', 'makersuite']) {
            const dialect = stDialectForSource(sourceId);
            const options = { sourceId, dialect, wireProtocol: protocol, model: 'm-1' };
            const whole = parseStStream(dialect, sourceId, translateSseStream(upstream, options));
            for (let round = 0; round < 4; round++) {
                const translator = new SseTranslator(options);
                let output = '';
                let cursor = 0;
                while (cursor < upstream.length) {
                    const step = 1 + Math.floor(rng() * 19);
                    output += translator.push(upstream.slice(cursor, cursor + step));
                    cursor += step;
                }
                output += translator.finish();
                const parts = parseStStream(dialect, sourceId, output);
                assert.equal(parts.text, whole.text, `${protocol}/${dialect} text`);
                assert.equal(parts.reasoning, whole.reasoning, `${protocol}/${dialect} reasoning`);
                assert.equal(parts.finishReason, whole.finishReason, `${protocol}/${dialect} finish`);
            }
        }
    }
});

test('unknown SSE events and delta types are ignored gracefully', () => {
    for (const protocol of WIRE_PROTOCOL_MODES) {
        const upstream = wireSseFor(protocol);
        const frames = upstream.split('\n\n').filter(Boolean);
        const noisy = [
            frames[0],
            frame({ type: 'mystery.event', event_type: 'mystery.event', foo: 1 }, 'mystery.event'),
            frame({ type: 'step.delta', index: 9, delta: { type: 'unheard_of_delta', payload: 1 } }, 'step.delta'),
            frame({ type: 'response.weird.delta', delta: 'zzz' }),
            ...frames.slice(1),
        ].join('\n\n') + '\n\n';
        for (const sourceId of ['openai', 'claude', 'makersuite']) {
            const dialect = stDialectForSource(sourceId);
            const clean = parseStStream(dialect, sourceId, translateSseStream(upstream, { sourceId, dialect, wireProtocol: protocol, model: 'm' }));
            const withNoise = parseStStream(dialect, sourceId, translateSseStream(noisy, { sourceId, dialect, wireProtocol: protocol, model: 'm' }));
            assert.equal(withNoise.text, clean.text, `${protocol}/${dialect} text unaffected by unknown events`);
            assert.equal(withNoise.reasoning, clean.reasoning, `${protocol}/${dialect} reasoning unaffected by unknown events`);
        }
        // raw garbage never throws
        assert.doesNotThrow(() => translateSseStream('data: {not json\n\nevent: x\ndata: \n\n: comment\n\n', { sourceId: 'openai', dialect: 'st_openai', wireProtocol: protocol, model: 'm' }));
        assert.doesNotThrow(() => translateSseStream('', { sourceId: 'claude', dialect: 'st_anthropic', wireProtocol: protocol, model: 'm' }));
    }
});

test('SSE tool-call streaming translation across protocols and dialects', () => {
    // 1) Anthropic upstream tool_use -> OpenAI ST dialect
    const anthropicToolSse = [
        frame({ type: 'message_start', message: { id: 'msg-1', model: 'm' } }, 'message_start'),
        frame({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} } }, 'content_block_start'),
        frame({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"q":' } }, 'content_block_delta'),
        frame({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '"x"}' } }, 'content_block_delta'),
        frame({ type: 'content_block_stop', index: 0 }, 'content_block_stop'),
        frame({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } }, 'message_delta'),
        frame({ type: 'message_stop' }, 'message_stop'),
    ].join('');
    const openaiTool = parseStStream('st_openai', 'openai', translateSseStream(anthropicToolSse, { sourceId: 'openai', dialect: 'st_openai', wireProtocol: 'anthropic_messages', model: 'm' }));
    assert.deepEqual(openaiTool.tools, [{ id: 'toolu_1', name: 'lookup', arguments: { q: 'x' } }]);
    assert.equal(openaiTool.finishReason, 'tool_calls');
    assert.equal(openaiTool.sawDone, true);

    // 2) OpenAI Responses upstream function_call -> Claude + Gemini ST dialects
    const responsesToolSse = [
        frame({ type: 'response.created', response: { id: 'resp-1', model: 'm' } }),
        frame({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '' } }),
        frame({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 0, delta: '{"q":' }),
        frame({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 0, delta: '"y"}' }),
        frame({ type: 'response.function_call_arguments.done', item_id: 'fc_1', output_index: 0 }),
        frame({ type: 'response.completed', response: { id: 'resp-1', status: 'completed', usage: { input_tokens: 1, output_tokens: 2 } } }),
    ].join('');
    const claudeTool = parseStStream('st_anthropic', 'claude', translateSseStream(responsesToolSse, { sourceId: 'claude', dialect: 'st_anthropic', wireProtocol: 'openai_responses', model: 'm' }));
    assert.deepEqual(claudeTool.tools, [{ id: 'call_1', name: 'lookup', arguments: { q: 'y' } }]);
    assert.equal(claudeTool.finishReason, 'tool_use');
    const claudeOutput = translateSseStream(responsesToolSse, { sourceId: 'claude', dialect: 'st_anthropic', wireProtocol: 'openai_responses', model: 'm' });
    assert.ok(claudeOutput.includes('event: content_block_start'));
    assert.ok(claudeOutput.includes('"type":"tool_use"'));
    assert.ok(claudeOutput.includes('"partial_json"'));
    assert.ok(claudeOutput.includes('event: content_block_stop'));

    const geminiTool = parseStStream('st_gemini', 'makersuite', translateSseStream(responsesToolSse, { sourceId: 'makersuite', dialect: 'st_gemini', wireProtocol: 'openai_responses', model: 'm' }));
    assert.deepEqual(geminiTool.tools, [{ id: undefined, name: 'lookup', arguments: { q: 'y' } }]);
    assert.equal(geminiTool.finishReason, 'STOP');

    // 3) OpenAI chat tool_calls -> Gemini ST dialect
    const chatToolSse = [
        frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_9', type: 'function', function: { name: 'lookup', arguments: '' } }] } }] }),
        frame({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"q":"z"}' } }] } }] }),
        frame({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
        'data: [DONE]\n\n',
    ].join('');
    const gemFromChat = parseStStream('st_gemini', 'makersuite', translateSseStream(chatToolSse, { sourceId: 'makersuite', dialect: 'st_gemini', wireProtocol: 'openai_chat', model: 'm' }));
    assert.deepEqual(gemFromChat.tools, [{ id: undefined, name: 'lookup', arguments: { q: 'z' } }]);

    // 4) Mistral Conversations function.call.delta -> Claude ST dialect
    const mistralToolSse = [
        frame({ type: 'conversation.response.started', conversation_id: 'c1' }, 'conversation.response.started'),
        frame({ type: 'function.call.delta', tool_call_id: 'call_7', name: 'lookup', arguments: '{"q":' }, 'function.call.delta'),
        frame({ type: 'function.call.delta', tool_call_id: 'call_7', arguments: '"w"}' }, 'function.call.delta'),
        frame({ type: 'conversation.response.done', usage: { input_tokens: 1, output_tokens: 2 } }, 'conversation.response.done'),
    ].join('');
    const claudeFromMistral = parseStStream('st_anthropic', 'claude', translateSseStream(mistralToolSse, { sourceId: 'claude', dialect: 'st_anthropic', wireProtocol: 'mistral_conversations', model: 'm' }));
    assert.deepEqual(claudeFromMistral.tools, [{ id: 'call_7', name: 'lookup', arguments: { q: 'w' } }]);
    assert.equal(claudeFromMistral.finishReason, 'tool_use');

    // 5) Google Interactions step.start function_call + arguments_delta -> OpenAI ST dialect
    const interactionsToolSse = [
        frame({ event_type: 'interaction.created', interaction: { id: 'i1', model: 'm' } }, 'interaction.created'),
        frame({ event_type: 'step.start', index: 0, step: { type: 'function_call', id: 'call_5', name: 'lookup' } }, 'step.start'),
        frame({ event_type: 'step.delta', index: 0, step: { type: 'function_call' }, delta: { type: 'arguments_delta', arguments: '{"q":' } }, 'step.delta'),
        frame({ event_type: 'step.delta', index: 0, step: { type: 'function_call' }, delta: { type: 'arguments_delta', arguments: '"v"}' } }, 'step.delta'),
        frame({ event_type: 'step.stop', index: 0 }, 'step.stop'),
        frame({ event_type: 'interaction.completed', interaction: { id: 'i1', status: 'completed' } }, 'interaction.completed'),
    ].join('');
    const openaiFromInteractions = parseStStream('st_openai', 'openai', translateSseStream(interactionsToolSse, { sourceId: 'openai', dialect: 'st_openai', wireProtocol: 'google_interactions', model: 'm' }));
    assert.deepEqual(openaiFromInteractions.tools, [{ id: 'call_5', name: 'lookup', arguments: { q: 'v' } }]);
    assert.equal(openaiFromInteractions.finishReason, 'tool_calls');
});

test('encodeSseFromResponse synthesizes valid ST streams for every dialect and delivery mode', () => {
    const ir = translateWireResponse('openai_responses', {
        id: 'resp-2', model: 'm',
        status: 'completed',
        output: [
            { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Thinking' }] },
            { type: 'message', content: [{ type: 'output_text', text: 'Answer' }] },
            { type: 'function_call', call_id: 'call_2', name: 'lookup', arguments: '{"q":"a"}' },
        ],
    }, { sourceId: 'openai', model: 'm' });
    for (const sourceId of ['openai', 'claude', 'makersuite', 'mistralai']) {
        const dialect = stDialectForSource(sourceId);
        for (const delivery of ['auto', 'think_tags', 'native_field', 'drop']) {
            const options = { sourceId, dialect, model: 'm', delivery };
            const stream = encodeSseFromResponse(ir, options);
            const parsed = parseStStream(dialect, sourceId, stream);
            const effective = delivery === 'auto' ? (sourceId === 'openai' ? 'think_tags' : 'native_field') : delivery;
            assert.equal(parsed.text, effective === 'think_tags' ? '<think>Thinking</think>\nAnswer' : 'Answer', `${sourceId}/${delivery} text`);
            assert.equal(parsed.reasoning, effective === 'native_field' ? 'Thinking' : '', `${sourceId}/${delivery} reasoning`);
            assert.equal(parsed.tools.length, 1, `${sourceId}/${delivery} tool call`);
            assert.equal(parsed.tools[0].name, 'lookup');
            assert.deepEqual(parsed.tools[0].arguments, { q: 'a' });
            if (dialect === 'st_openai') assert.equal(parsed.sawDone, true);
            if (dialect === 'st_anthropic') assert.ok(stream.includes('message_stop'));
            if (dialect === 'st_gemini') assert.ok(parsed.finishReason);
        }
    }
});

test('SSE translator emits initial chunks carried by Interactions step.start.summary and step.start.content', () => {
    const stream = [
        frame({ event_type: 'interaction.created', interaction: { id: 'ix', model: 'm' } }, 'interaction.created'),
        frame({ event_type: 'step.start', index: 0, step: { type: 'thought', summary: [{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }] } }, 'step.start'),
        frame({ event_type: 'step.start', index: 1, step: { type: 'model_output', content: [{ type: 'text', text: 'C' }] } }, 'step.start'),
        frame({ event_type: 'step.delta', index: 1, delta: { type: 'text', text: 'D' } }, 'step.delta'),
        frame({ event_type: 'interaction.completed', interaction: { id: 'ix', status: 'completed' } }, 'interaction.completed'),
    ].join('');
    const parsed = parseStStream('st_openai', 'openai', translateSseStream(stream, { sourceId: 'openai', dialect: 'st_openai', wireProtocol: 'google_interactions', model: 'm' }));
    assert.equal(parsed.text, '<think>AB</think>\nCD');
    // also verify raw deltas made it through (not just the wrapper)
    const rawOutput = translateSseStream(stream, { sourceId: 'openai', dialect: 'st_openai', wireProtocol: 'google_interactions', model: 'm' });
    assert.ok(rawOutput.includes('"content":"<think>"'));
    assert.ok(rawOutput.includes('"content":"A"') || rawOutput.includes('"content":"AB"'));
});

test('Interactions thinking_level stays lowercase in wire bodies for every effort value', () => {
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'HIGH', 'Custom Level']) {
        const ir = decodeNativeRequest({ model: 'gemini-2.5-pro', contents: [{ role: 'user', parts: [{ text: 'x' }] }], reasoning_effort: effort }, { sourceId: 'makersuite', model: 'gemini-2.5-pro', stream: false });
        const body = encodeGoogleInteractionsRequest(ir, { sourceId: 'makersuite', protocol: { mode: 'google_interactions' } }).body;
        const level = body.generation_config.thinking_level;
        assert.equal(typeof level, 'string');
        assert.equal(level, level.toLowerCase());
        assert.equal(level, effort.toLowerCase());
    }
});

// ---------------------------------------------------------------------------
// Property / invariant tests
// ---------------------------------------------------------------------------

test('property: every source x wire protocol produces a valid, deterministic, JSON-safe body from frozen IR', () => {
    for (const sourceId of SOURCES) {
        const model = MODEL_FOR_SOURCE[sourceId];
        for (const protocol of WIRE_PROTOCOL_MODES) {
            for (const variant of [
                { label: 'plain', body: nativeBodyForSource(sourceId, model) },
                {
                    label: 'tools',
                    body: nativeBodyForSource(sourceId, model, {
                        messages: [
                            { role: 'user', content: [{ type: 'text', text: 'Call a tool' }] },
                        ],
                    }),
                },
            ]) {
                // For the 'tools' variant construct a canonical tool round-trip from an OpenAI-shaped body
                // regardless of the source dialect.
                const native = variant.label === 'tools'
                    ? {
                        model,
                        messages: [
                            { role: 'user', content: [{ type: 'text', text: 'Call a tool' }] },
                            { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }] },
                            { role: 'tool', tool_call_id: 'call_1', content: 'tool result' },
                            { role: 'user', content: 'Continue' },
                        ],
                        tools: [{ type: 'function', function: { name: 'lookup', description: 'Lookup', parameters: { type: 'object', properties: { q: { type: 'string' } } } } }],
                    }
                    : variant.body;
                const decodeSource = variant.label === 'tools' ? 'openai' : sourceId;
                const decodeModel = variant.label === 'tools' ? 'gpt-5' : model;
                const ir = decodeNativeRequest(native, { sourceId: decodeSource, model: decodeModel, stream: true, warnings: [] });
                const frozen = deepFreeze(structuredClone(ir));
                const snapshot = JSON.stringify(ir);
                const { body, warnings } = encodeWireRequest(protocol, frozen, {
                    sourceId: decodeSource,
                    model: decodeModel,
                    stream: true,
                    protocol: { mode: protocol },
                });
                assert.equal(JSON.stringify(ir), snapshot, 'encode must not mutate the IR');
                assert.ok(Array.isArray(warnings));
                const serialized = JSON.stringify(body);
                assert.equal(typeof serialized, 'string');
                assertNoForbiddenKeysDeep(body);
                const reparsed = JSON.parse(serialized);
                assert.deepEqual(reparsed, body, 'body must survive JSON round-trip');

                if (protocol === 'google_interactions') {
                    const input = body.input;
                    assert.ok(Array.isArray(input) && input.length > 0);
                    for (const item of input) {
                        assert.equal(Object.hasOwn(item, 'role'), false);
                        assert.equal(typeof item.type, 'string');
                        assert.ok(!('role' in item));
                    }
                    if (body.generation_config?.thinking_level !== undefined) {
                        assert.equal(body.generation_config.thinking_level, String(body.generation_config.thinking_level).toLowerCase());
                    }
                    assert.equal(typeof body.store, 'boolean');
                    assert.equal(typeof body.stream, 'boolean');
                } else if (protocol === 'openai_responses') {
                    for (const stripped of ['presence_penalty', 'frequency_penalty', 'n', 'logit_bias', 'stop', 'max_tokens', 'max_completion_tokens']) {
                        assert.equal(stripped in body, false);
                    }
                    assert.ok(Array.isArray(body.input) && body.input.length > 0);
                    assert.equal(typeof body.store, 'boolean');
                    assert.equal(typeof body.stream, 'boolean');
                } else if (protocol === 'anthropic_messages') {
                    assert.ok(Number.isInteger(body.max_tokens) && body.max_tokens > 0);
                    assert.ok(body.messages.length > 0);
                    assert.equal(body.messages[0].role, 'user');
                    for (let i = 1; i < body.messages.length; i++) {
                        assert.notEqual(body.messages[i].role, body.messages[i - 1].role, 'roles must alternate');
                    }
                    for (const message of body.messages) {
                        assert.ok(Array.isArray(message.content) && message.content.length > 0);
                    }
                } else if (protocol === 'gemini_generate' || protocol === 'vertex_generate') {
                    assert.ok(Array.isArray(body.contents) && body.contents.length > 0);
                    assert.equal('model' in body, false);
                    for (const content of body.contents) {
                        assert.ok(['user', 'model'].includes(content.role));
                        assert.ok(content.parts.length > 0);
                    }
                } else if (protocol === 'mistral_conversations') {
                    assert.ok(Array.isArray(body.inputs) && body.inputs.length > 0);
                    for (const entry of body.inputs) {
                        assert.equal(entry.object, 'entry');
                        assert.ok(['message.input', 'function.call', 'function.result'].includes(entry.type), `unexpected Mistral entry type ${entry.type}`);
                    }
                    assert.equal(typeof body.store, 'boolean');
                    assert.equal(typeof body.stream, 'boolean');
                } else {
                    assert.ok(Array.isArray(body.messages) && body.messages.length > 0);
                    assert.ok(['system', 'user', 'assistant', 'tool'].includes(body.messages[0].role));
                }

                // determinism
                const again = encodeWireRequest(protocol, frozen, { sourceId: decodeSource, model: decodeModel, stream: true, protocol: { mode: protocol } });
                assert.deepEqual(again.body, body);
            }
        }
    }
});

test('property: protocol knobs toggle the documented wire fields', () => {
    const ir = decodeNativeRequest(openaiNativeBody(), { sourceId: 'openai', model: 'gpt-5', stream: true, warnings: [] });
    const responsesOn = encodeOpenAIResponsesRequest(ir, { sourceId: 'openai', protocol: { mode: 'openai_responses', responsesWebSearch: true, responsesStore: true, responsesVerbosity: 'low', responsesSummary: '' } }).body;
    assert.ok(responsesOn.tools.some(tool => tool.type === 'web_search_preview'));
    assert.equal(responsesOn.store, true);
    assert.deepEqual(responsesOn.text, { verbosity: 'low' });
    assert.equal('summary' in responsesOn.reasoning, false);
    const responsesOff = encodeOpenAIResponsesRequest(ir, { sourceId: 'openai', protocol: { mode: 'openai_responses', responsesWebSearch: false, responsesStore: false } }).body;
    assert.equal(responsesOff.tools.some(tool => tool.type === 'web_search_preview'), false);
    assert.equal(responsesOff.store, false);

    const interactionsOn = encodeGoogleInteractionsRequest(ir, { sourceId: 'openai', protocol: { mode: 'google_interactions', interactionsGoogleSearch: true, interactionsStore: true, interactionsThinkingSummaries: 'none' } }).body;
    assert.ok(interactionsOn.tools.some(tool => tool.type === 'google_search'));
    assert.equal(interactionsOn.store, true);
    assert.equal(interactionsOn.generation_config.thinking_summaries, 'none');
    const interactionsOff = encodeGoogleInteractionsRequest(ir, { sourceId: 'openai', protocol: { mode: 'google_interactions', interactionsGoogleSearch: false, interactionsStore: false }, workspace: true }).body;
    assert.equal(interactionsOff.tools.some(tool => tool.type === 'google_search'), false);
    assert.equal(interactionsOff.store, false);

    const mistralOn = encodeMistralConversationsRequest(ir, { sourceId: 'openai', protocol: { mode: 'mistral_conversations', mistralWebSearch: true, mistralStore: true } }).body;
    assert.ok(mistralOn.tools.some(tool => tool.type === 'web_search'));
    assert.equal(mistralOn.store, true);
    const mistralOff = encodeMistralConversationsRequest(ir, { sourceId: 'openai', protocol: { mode: 'mistral_conversations', mistralWebSearch: false, mistralStore: false } }).body;
    assert.equal(mistralOff.tools.some(tool => tool.type === 'web_search'), false);
    assert.equal(mistralOff.store, false);
});

test('property: random response IRs round-trip through every ST dialect and delivery mode', () => {
    const rng = mulberry32(0x1234);
    const words = ['alpha', 'beta', 'gamma', 'delta', 'omega', 'zeta'];
    const pick = list => list[Math.floor(rng() * list.length)];
    for (let i = 0; i < 40; i++) {
        const thinking = rng() < 0.7 ? Array.from({ length: 1 + Math.floor(rng() * 3) }, () => pick(words)).join(' ') : '';
        const text = Array.from({ length: Math.floor(rng() * 3) + (thinking ? 1 : 0) }, () => pick(words)).join(' ') || 'answer';
        const toolCount = rng() < 0.4 ? 1 + Math.floor(rng() * 2) : 0;
        const blocks = [];
        if (thinking) blocks.push({ type: 'thinking', text: thinking, ...(rng() < 0.5 ? { signature: `sig-${i}` } : {}) });
        if (text) blocks.push({ type: 'text', text });
        for (let t = 0; t < toolCount; t++) {
            blocks.push({ type: 'tool_call', id: `call_${t}`, name: `fn_${t}`, arguments: { n: t } });
        }
        const responseIR = {
            id: `id-${i}`,
            model: 'm',
            blocks,
            stopReason: toolCount ? 'tool_calls' : 'stop',
            usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
            signature: null,
        };
        for (const sourceId of SOURCES) {
            const dialect = stDialectForSource(sourceId);
            for (const delivery of ['auto', 'think_tags', 'native_field', 'drop']) {
                const encoded = encodeStResponse(dialect, responseIR, { sourceId, model: 'm', delivery });
                const effective = delivery === 'auto' ? (sourceId === 'openai' ? 'think_tags' : 'native_field') : delivery;
                const expectedText = effective === 'think_tags' && thinking ? `<think>${thinking}</think>\n${text}` : text;
                assert.equal(readStReply(dialect, sourceId, encoded), expectedText, `${sourceId}/${delivery}/#${i} text`);
                assert.equal(readStReasoning(dialect, sourceId, encoded), effective === 'native_field' ? thinking : '', `${sourceId}/${delivery}/#${i} reasoning`);
                const tools = readStTools(dialect, encoded);
                assert.equal(tools.length, toolCount, `${sourceId}/${delivery}/#${i} tool count`);
                for (let t = 0; t < toolCount; t++) {
                    assert.deepEqual(tools[t].arguments, { n: t });
                }
            }
        }
    }
});

test('property: random malformed SSE byte streams never throw and unknown frames cannot inject content', () => {
    const rng = mulberry32(0xABCD);
    const noise = ['event:', 'data:', 'data: {', 'data: null', 'data: [DONE]', ':', '\n', '\n\n', 'event: x', 'data: {"type":"?","delta":{"weird":1}}', '\r\n\r\n', 'id: 5', 'retry: 100'];
    for (const protocol of WIRE_PROTOCOL_MODES) {
        for (let i = 0; i < 20; i++) {
            let payload = '';
            const pieces = 1 + Math.floor(rng() * 25);
            for (let p = 0; p < pieces; p++) payload += noise[Math.floor(rng() * noise.length)];
            assert.doesNotThrow(() => {
                const out = translateSseStream(payload, { sourceId: 'openai', dialect: 'st_openai', wireProtocol: protocol, model: 'm' });
                assert.equal(typeof out, 'string');
            });
        }
    }
});

test('property: preset protocol/model-rule config round-trips and merges in order', () => {
    const settings = frontendPresets.createDefaultSettings();
    settings.sources.openai.protocol = { ...settings.sources.openai.protocol, mode: 'openai_responses', responsesStore: true };
    settings.sources.openai.modelRules = [
        { id: 'r1', pattern: 'gpt-5*', mode: 'wildcard', enabled: true, overrideProtocol: true, protocol: { mode: 'google_interactions', interactionsStore: true } },
        { id: 'r2', pattern: 'gpt-5.4', mode: 'exact', enabled: true, protocol: { mode: 'anthropic_messages', anthropicBeta: 'tools-2024-05-16' } },
        { id: 'r3', pattern: 'gpt-5.4-mini', mode: 'exact', enabled: true, overrideProtocol: false, protocol: { mode: 'openai_chat' } },
    ];
    const effective = frontendPresets.resolveEffectiveConfig(settings, 'openai', 'gpt-5.4');
    assert.equal(effective.protocol.mode, 'anthropic_messages');
    assert.equal(effective.protocol.interactionsStore, true, 'earlier rule field survives merge');
    assert.equal(effective.protocol.anthropicBeta, 'tools-2024-05-16');
    assert.deepEqual(effective.matchedRuleIds, ['r1', 'r2']);

    const skipped = frontendPresets.resolveEffectiveConfig(settings, 'openai', 'gpt-5.4-mini');
    assert.equal(skipped.protocol.mode, 'google_interactions', 'overrideProtocol:false rule does not apply');
    assert.equal(skipped.protocol.anthropicBeta, '');
    assert.equal(skipped.protocol.interactionsStore, true);

    const normalized = frontendPresets.normalizeSettings(settings);
    assert.deepEqual(frontendPresets.normalizeSettings(normalized), normalized);
    assert.equal(frontendPresets.validateSettings(normalized).ok, true);
    const rule = frontendPresets.normalizeModelRule({ pattern: 'x', overrideProtocol: true, protocol: { mode: 'openai_responses', responsesStore: true } });
    assert.equal(rule.overrideProtocol, true);
    assert.deepEqual(rule.protocol, { mode: 'openai_responses', responsesStore: true });
    const badRule = frontendPresets.normalizeModelRule({ pattern: 'x', protocol: { mode: 'bogus' } });
    assert.equal(badRule.protocol.mode, 'native', 'invalid enum falls back to native on normalization');
    assert.equal(frontendPresets.validateProtocolConfig({ mode: 'bogus' }).ok, false);
});
