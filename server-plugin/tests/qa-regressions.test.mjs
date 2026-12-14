/**
 * Regression + property tests for the adversarial QA audit fixes
 * (CRITICAL #1-#4, HIGH #5-#13, MEDIUM #14-#21, LOW #22-#23).
 *
 * These tests exercise the protocol engine directly. End-to-end HTTP / /status /
 * abort / mid-stream tests live in protocol-integration.test.mjs and
 * loopback-integration.test.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    createRequestIR,
    createResponseIR,
    isPlainObject,
} from '../protocols/canonical-ir.js';
import {
    WIRE_PROTOCOL_IDS,
    normalizeProtocolConfig as backendNormalizeProtocolConfig,
    getWireProtocol,
} from '../protocols/index.js';
import { decodeNativeRequest } from '../protocols/request-decoders.js';
import {
    encodeWireRequest,
    encodeOpenAIResponsesRequest,
    encodeAnthropicMessagesRequest,
    encodeGeminiRequest,
    encodeGoogleInteractionsRequest,
    encodeMistralConversationsRequest,
} from '../protocols/request-encoders.js';
import {
    SseFrameBuffer,
    SseTranslator,
    translateSseStream,
    parseSseBlock,
} from '../protocols/sse-translator.js';
import { transformRequestBody, stripNativeReasoning } from '../reasoning-transform.js';
import { createTempUser, TEST_SECRETS, ensureConfigPath } from './helpers.mjs';

ensureConfigPath();
const {
    getProviderSuffix,
    validateHeaderValue,
    parseCustomHeaders,
    resolveTargetAuth,
    resolveWireTarget,
    redactSecrets,
    TargetResolutionError,
} = await import('../target-resolver.js');

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const EXT_DIR = path.join(SERVER_ROOT, 'public/scripts/extensions/third-party/cc-reasoning-endpoints');
const frontendPresets = await import(`file://${path.join(EXT_DIR, 'presets.js').replace(/\\/g, '/')}`);

function frame(obj, event = null) {
    return `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(obj)}\n\n`;
}

function parseSseFrames(text) {
    /** @type {{ event: string | null, data: string, parsed: any }[]} */
    const frames = [];
    for (const raw of String(text).split(/\n\n/)) {
        const parsedBlock = parseSseBlock(raw);
        if (!parsedBlock) continue;
        let parsed = null;
        if (parsedBlock.data && parsedBlock.data !== '[DONE]') {
            try { parsed = JSON.parse(parsedBlock.data); } catch { parsed = null; }
        }
        frames.push({ event: parsedBlock.event, data: parsedBlock.data, parsed });
    }
    return frames;
}

function parseStStream(dialect, text) {
    let textOut = '';
    let reasoning = '';
    let finishReason = null;
    let usage = null;
    let error = null;
    let sawDone = false;
    const toolChunks = [];
    const toolArgs = new Map();
    const toolIds = new Map();
    let blockIndexToTool = new Map();
    for (const f of parseSseFrames(text)) {
        if (f.data === '[DONE]') { sawDone = true; continue; }
        const data = f.parsed;
        if (!isPlainObject(data)) continue;
        if (data.error) { error = data.error; continue; }
        if (dialect === 'st_openai') {
            const choice = Array.isArray(data.choices) ? data.choices[0] : null;
            if (!choice) continue;
            const delta = isPlainObject(choice.delta) ? choice.delta : {};
            if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
            if (typeof delta.content === 'string') textOut += delta.content;
            for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
                toolChunks.push(call);
                const idx = Number.isInteger(call.index) ? call.index : 0;
                if (call.id) toolIds.set(idx, call.id);
                if (call.function?.arguments) toolArgs.set(idx, (toolArgs.get(idx) || '') + call.function.arguments);
            }
            if (choice.finish_reason) finishReason = choice.finish_reason;
            if (isPlainObject(data.usage)) usage = data.usage;
        } else if (dialect === 'st_anthropic') {
            const type = data.type || f.event;
            if (type === 'content_block_start') {
                const block = data.content_block || {};
                if (block.type === 'text' && typeof block.text === 'string') textOut += block.text;
                if (block.type === 'thinking' && typeof block.thinking === 'string') reasoning += block.thinking;
                if (block.type === 'tool_use') {
                    blockIndexToTool.set(data.index, toolIds.size);
                    toolIds.set(data.index, block.id);
                    toolIds.set(`block:${data.index}`, block.id);
                }
            } else if (type === 'content_block_delta') {
                const delta = data.delta || {};
                if (delta.type === 'text_delta') textOut += delta.text || '';
                else if (delta.type === 'thinking_delta') reasoning += delta.thinking || '';
                else if (delta.type === 'signature_delta') reasoning += `[sig:${delta.signature}]`;
                else if (delta.type === 'input_json_delta') {
                    toolArgs.set(data.index, (toolArgs.get(data.index) || '') + (delta.partial_json || ''));
                }
            } else if (type === 'message_delta') {
                if (data.delta?.stop_reason) finishReason = data.delta.stop_reason;
                if (isPlainObject(data.usage)) usage = data.usage;
            } else if (type === 'error') {
                error = data.error;
            }
        } else {
            const candidate = Array.isArray(data.candidates) ? data.candidates[0] : null;
            if (candidate) {
                for (const part of candidate.content?.parts || []) {
                    if (part.thought === true) reasoning += part.text || '';
                    else if (typeof part.text === 'string') textOut += part.text;
                    if (part.thoughtSignature) reasoning += `[sig:${part.thoughtSignature}]`;
                    if (part.functionCall) toolChunks.push(part.functionCall);
                }
                if (candidate.finishReason) finishReason = candidate.finishReason;
            }
            if (isPlainObject(data.usageMetadata)) usage = data.usageMetadata;
        }
    }
    return { text: textOut, reasoning, finishReason, usage, error, sawDone, toolChunks, toolArgs, toolIds };
}

const openaiNativeBody = (extra = {}) => ({
    model: 'gpt-5',
    messages: [
        { role: 'system', content: 'SYS' },
        { role: 'user', content: 'Hello' },
    ],
    max_tokens: 1024,
    temperature: 0.5,
    stream: true,
    ...extra,
});

// ---------------------------------------------------------------------------
// CRITICAL #1 — OpenAI Responses SSE reasoning summary doubling
// ---------------------------------------------------------------------------

test('CRITICAL #1: reasoning_summary_part.done is not emitted again after streamed deltas', () => {
    const stream = [
        frame({ type: 'response.created', response: { id: 'r1', model: 'm' } }),
        frame({ type: 'response.reasoning_summary_part.added', item_id: 'rs1', output_index: 0, summary_index: 0, part: { type: 'summary_text', text: '' } }),
        frame({ type: 'response.reasoning_summary_text.delta', item_id: 'rs1', output_index: 0, summary_index: 0, delta: 'Deep ' }),
        frame({ type: 'response.reasoning_summary_text.delta', item_id: 'rs1', output_index: 0, summary_index: 0, delta: 'thought' }),
        frame({ type: 'response.reasoning_summary_part.done', item_id: 'rs1', output_index: 0, summary_index: 0, part: { type: 'summary_text', text: 'Deep thought' } }),
        frame({ type: 'response.output_text.delta', delta: 'Answer' }),
        frame({ type: 'response.completed', response: { id: 'r1', status: 'completed', usage: { input_tokens: 1, output_tokens: 2 } } }),
    ].join('');
    const out = translateSseStream(stream, { sourceId: 'openai', dialect: 'st_openai', wireProtocol: 'openai_responses', model: 'm' });
    const parsed = parseStStream('st_openai', out);
    assert.equal(parsed.text, '<think>Deep thought</think>\nAnswer');
    assert.equal(parsed.text.split('Deep thought').length - 1, 1, 'reasoning text must appear exactly once');
    assert.equal(out.includes('Deep thoughtDeep thought'), false);

    // No-delta fallback: part.done must still emit the full text exactly once.
    const doneOnly = [
        frame({ type: 'response.reasoning_summary_part.added', item_id: 'rs2', output_index: 0, summary_index: 0, part: { type: 'summary_text', text: '' } }),
        frame({ type: 'response.reasoning_summary_part.done', item_id: 'rs2', output_index: 0, summary_index: 0, part: { type: 'summary_text', text: 'Solo thought' } }),
        frame({ type: 'response.completed', response: { id: 'r2', status: 'completed' } }),
    ].join('');
    const doneOut = translateSseStream(doneOnly, { sourceId: 'openai', dialect: 'st_openai', wireProtocol: 'openai_responses', model: 'm' });
    assert.equal(doneOut.split('Solo thought').length - 1, 1);
});

// ---------------------------------------------------------------------------
// CRITICAL #2 — multi-byte UTF-8 split across Buffer chunks
// ---------------------------------------------------------------------------

test('CRITICAL #2 property: multi-byte UTF-8 survives a split at every byte boundary', () => {
    const upstream = [
        frame({ choices: [{ delta: { reasoning_content: '思考🌍思想' } }] }),
        frame({ choices: [{ delta: { content: '你好🚀é' } }] }),
        frame({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 2 } }),
        'data: [DONE]\n\n',
    ].join('');
    const buffer = Buffer.from(upstream, 'utf8');
    const options = { sourceId: 'claude', dialect: 'st_anthropic', wireProtocol: 'openai_chat', model: 'm' };
    const whole = parseStStream('st_anthropic', translateSseStream(upstream, options));
    assert.equal(whole.reasoning, '思考🌍思想');
    assert.equal(whole.text, '你好🚀é');

    // Split at every possible byte boundary (2 chunks).
    for (let i = 1; i < buffer.length; i++) {
        const translator = new SseTranslator(options);
        let out = '';
        out += translator.push(buffer.subarray(0, i));
        out += translator.push(buffer.subarray(i));
        out += translator.finish();
        const parsed = parseStStream('st_anthropic', out);
        assert.equal(parsed.reasoning, '思考🌍思想', `boundary ${i}: reasoning`);
        assert.equal(parsed.text, '你好🚀é', `boundary ${i}: text`);
        assert.equal(out.includes('\uFFFD'), false, `boundary ${i}: no replacement chars`);
    }

    // Extreme: byte-by-byte streaming.
    const byteTranslator = new SseTranslator(options);
    let byteOut = '';
    for (let i = 0; i < buffer.length; i++) {
        byteOut += byteTranslator.push(buffer.subarray(i, i + 1));
    }
    byteOut += byteTranslator.finish();
    const parsedBytes = parseStStream('st_anthropic', byteOut);
    assert.equal(parsedBytes.reasoning, '思考🌍思想');
    assert.equal(parsedBytes.text, '你好🚀é');
    assert.equal(byteOut.includes('\uFFFD'), false);
});

// ---------------------------------------------------------------------------
// CRITICAL #3 / MEDIUM #21 — unified reasoning decoding + transform ordering
// ---------------------------------------------------------------------------

test('CRITICAL #3: unified extractAnyReasoning decodes cross-provider reasoning schemas', () => {
    const openaiWithGeminiConfig = decodeNativeRequest({
        model: 'gpt-5',
        messages: [],
        generationConfig: { thinkingConfig: { thinkingLevel: 'high', includeThoughts: true } },
    }, { sourceId: 'openai', model: 'gpt-5' });
    assert.equal(openaiWithGeminiConfig.reasoning.kind, 'level');
    assert.equal(openaiWithGeminiConfig.reasoning.effort, 'high');
    assert.equal(openaiWithGeminiConfig.reasoning.includeThoughts, true);

    const claudeWithResponsesReasoning = decodeNativeRequest({
        model: 'claude-sonnet-4-6',
        messages: [],
        reasoning: { effort: 'low', summary: 'auto' },
    }, { sourceId: 'claude', model: 'claude-sonnet-4-6' });
    assert.equal(claudeWithResponsesReasoning.reasoning.kind, 'nested');
    assert.equal(claudeWithResponsesReasoning.reasoning.effort, 'low');
    assert.equal(claudeWithResponsesReasoning.reasoning.summary, 'auto');

    const geminiWithInteractions = decodeNativeRequest({
        model: 'gemini-2.5-pro',
        contents: [],
        generation_config: { thinking_level: 'medium', thinking_summaries: 'none' },
    }, { sourceId: 'makersuite', model: 'gemini-2.5-pro' });
    assert.equal(geminiWithInteractions.reasoning.kind, 'interactions');
    assert.equal(geminiWithInteractions.reasoning.effort, 'medium');
    assert.equal(geminiWithInteractions.reasoning.thinkingSummaries, 'none');

    const geminiWithThinking = decodeNativeRequest({
        model: 'gemini-2.5-pro',
        contents: [],
        thinking: { type: 'enabled', budget_tokens: 2048 },
    }, { sourceId: 'makersuite', model: 'gemini-2.5-pro' });
    assert.equal(geminiWithThinking.reasoning.kind, 'toggle');
    assert.equal(geminiWithThinking.reasoning.enabled, true);
    assert.equal(geminiWithThinking.reasoning.budgetTokens, 2048);

    const anthropicWithOutputConfig = decodeNativeRequest({
        model: 'claude-sonnet-4-6',
        messages: [],
        output_config: { effort: 'high' },
    }, { sourceId: 'claude', model: 'claude-sonnet-4-6' });
    assert.equal(anthropicWithOutputConfig.reasoning.kind, 'adaptive');
    assert.equal(anthropicWithOutputConfig.reasoning.effort, 'high');

    // Cross-provider native reasoning survives protocol encoding when transform
    // is disabled (no silent drop).
    const makersuiteSample = decodeNativeRequest({
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        generationConfig: { thinkingConfig: { thinkingBudget: 2048, includeThoughts: true } },
    }, { sourceId: 'makersuite', model: 'gemini-2.5-pro' });
    const responsesBody = encodeWireRequest('openai_responses', makersuiteSample, { sourceId: 'makersuite', model: 'gemini-2.5-pro' }).body;
    assert.equal(responsesBody.reasoning.effort, 'medium');
    const anthropicBody = encodeWireRequest('anthropic_messages', makersuiteSample, { sourceId: 'makersuite', model: 'gemini-2.5-pro' }).body;
    assert.equal(anthropicBody.thinking.type, 'enabled');
    assert.equal(anthropicBody.thinking.budget_tokens, 2048);
    assert.ok(anthropicBody.max_tokens > anthropicBody.thinking.budget_tokens);
});

test('CRITICAL #3 / MEDIUM #21: transform runs on final wire body and keeps custom merge/exclude', () => {
    const wire = {
        model: 'm',
        generation_config: { thinking_level: 'high', temperature: 0.2 },
        store: false,
    };
    const result = transformRequestBody(wire, {
        enabled: true,
        schema: 'interactions_thinking',
        effort: 'low',
        interactionsSummaries: 'none',
        bypassNativeReasoning: true,
        customBodyMergeText: '{"extra":{"ok":true}}',
        customBodyExcludeText: 'store',
    }, { source: 'makersuite', wireProtocol: 'google_interactions' });
    assert.equal(result.body.generation_config.thinking_level, 'low');
    assert.equal(result.body.generation_config.thinking_summaries, 'none');
    assert.equal(result.body.generation_config.temperature, 0.2);
    assert.deepEqual(result.body.extra, { ok: true });
    assert.equal(Object.hasOwn(result.body, 'store'), false);
    assert.ok(result.applied.includes('schema:interactions_thinking'));
    assert.ok(result.applied.includes('customMerge'));
    assert.ok(result.applied.includes('exclude:store'));

    // Strips every wire-protocol reasoning field regardless of origin source.
    const stripped = {
        model: 'm',
        generation_config: { thinking_level: 'high', thinking_summaries: 'auto', temperature: 0.1 },
        generationConfig: { thinkingConfig: { thinkingLevel: 'high' }, temperature: 0.2 },
        reasoning: { effort: 'high' },
        reasoning_effort: 'high',
        thinking: { type: 'enabled' },
        output_config: { effort: 'high' },
    };
    const removed = stripNativeReasoning(stripped, 'openai', 'google_interactions');
    assert.ok(removed.includes('thinking'));
    assert.ok(removed.includes('reasoning_effort'));
    assert.ok(removed.includes('reasoning'));
    assert.ok(removed.includes('output_config.effort'));
    assert.ok(removed.includes('generation_config.thinking_level'));
    assert.ok(removed.includes('generation_config.thinking_summaries'));
    assert.ok(removed.includes('generationConfig.thinkingConfig'));
    assert.equal(stripped.generation_config.temperature, 0.1);
    assert.equal(stripped.generationConfig.temperature, 0.2);

    // Disabled config still applies non-empty custom merge/exclude.
    const disabledCustom = transformRequestBody({ a: 1, b: 2 }, {
        enabled: false,
        schema: 'openai_effort',
        effort: 'high',
        customBodyMergeText: '{"merged":true}',
        customBodyExcludeText: 'a',
    }, { source: 'openai' });
    assert.deepEqual(disabledCustom.body, { b: 2, merged: true });
    assert.equal('reasoning_effort' in disabledCustom.body, false);
    assert.deepEqual(disabledCustom.applied, ['customMerge', 'exclude:a']);

    // Vertex guard also triggers from wireProtocol for out-of-provider bodies.
    const vertexGuard = transformRequestBody({ generationConfig: {} }, {
        enabled: true,
        schema: 'gemini_thinking',
        geminiMode: 'budget',
        budgetTokens: 0,
        includeThoughts: true,
        bypassNativeReasoning: true,
    }, { source: 'openai', wireProtocol: 'vertex_generate' });
    assert.equal(vertexGuard.body.generationConfig.thinkingConfig.includeThoughts, false);
    assert.ok(vertexGuard.warnings.some(line => line.includes('Vertex AI')));
});

// ---------------------------------------------------------------------------
// HIGH #5 — Anthropic max_tokens > thinking.budget_tokens invariant
// ---------------------------------------------------------------------------

test('HIGH #5: anthropic encoder bumps max_tokens above thinking.budget_tokens', () => {
    const equal = decodeNativeRequest({
        model: 'claude-sonnet-4-6',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 2048,
        thinking: { type: 'enabled', budget_tokens: 2048 },
    }, { sourceId: 'claude', model: 'claude-sonnet-4-6' });
    const encoded = encodeAnthropicMessagesRequest(equal, { sourceId: 'claude' });
    assert.equal(encoded.body.thinking.type, 'enabled');
    assert.equal(encoded.body.max_tokens, 3072);
    assert.ok(encoded.body.max_tokens > encoded.body.thinking.budget_tokens);
    assert.ok(encoded.warnings.some(line => line.includes('must exceed')));

    const missing = decodeNativeRequest({
        model: 'claude-sonnet-4-6',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 1000,
        thinking: { type: 'enabled', budget_tokens: 8192 },
    }, { sourceId: 'claude', model: 'claude-sonnet-4-6' });
    const bumped = encodeAnthropicMessagesRequest(missing, { sourceId: 'claude' }).body;
    assert.equal(bumped.max_tokens, 8192 + 1024);
    assert.ok(bumped.max_tokens > bumped.thinking.budget_tokens);
});

// ---------------------------------------------------------------------------
// HIGH #6 — OpenAI Responses input ordering
// ---------------------------------------------------------------------------

test('HIGH #6: openai_responses places function_call_output before trailing user text', () => {
    const ir = decodeNativeRequest({
        model: 'gpt-5',
        messages: [
            { role: 'user', content: 'call it' },
            { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }] },
            { role: 'tool', tool_call_id: 'call_1', content: 'result' },
            { role: 'user', content: 'now summarize' },
        ],
        tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }],
    }, { sourceId: 'openai', model: 'gpt-5' });
    const body = encodeOpenAIResponsesRequest(ir, { sourceId: 'openai' }).body;
    const types = body.input.map(item => item.type || (item.role === 'user' ? 'user' : item.role));
    const outputIndex = body.input.findIndex(item => item.type === 'function_call_output');
    const userIndex = body.input.findIndex(item => item.role === 'user' && Array.isArray(item.content)
        && item.content.some(part => part.text === 'now summarize'));
    assert.ok(outputIndex >= 0);
    assert.ok(userIndex >= 0);
    assert.ok(outputIndex < userIndex, `expected function_call_output (${outputIndex}) before user text (${userIndex}); types=${types.join(',')}`);
    assert.equal(body.input[outputIndex].call_id, 'call_1');
});

// ---------------------------------------------------------------------------
// HIGH #8 — <think> tag closure via tool calls, interleaved thinking, errors
// ---------------------------------------------------------------------------

test('HIGH #8: think tags close before tool calls/errors and reopen for interleaved thinking', () => {
    const interleaved = [
        frame({ choices: [{ delta: { reasoning_content: 'Think1' } }] }),
        frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":' } }] } }] }),
        frame({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] } }] }),
        frame({ choices: [{ delta: { reasoning_content: 'Think2' } }] }),
        frame({ choices: [{ delta: { content: 'Final' } }] }),
        frame({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
        'data: [DONE]\n\n',
    ].join('');
    const configs = [
        { dialect: 'st_openai', sourceId: 'openai' },
        { dialect: 'st_anthropic', sourceId: 'claude' },
        { dialect: 'st_gemini', sourceId: 'makersuite' },
    ];
    for (const cfg of configs) {
        const out = translateSseStream(interleaved, {
            ...cfg,
            wireProtocol: 'openai_chat',
            delivery: 'think_tags',
            model: 'm',
        });
        const parsed = parseStStream(cfg.dialect, out);
        assert.equal(parsed.text, '<think>Think1</think>\n<think>Think2</think>\nFinal', `${cfg.dialect}: interleaved text`);
        assert.equal((parsed.text.match(/<think>/g) || []).length, 2, `${cfg.dialect}: two opens`);
        assert.equal((parsed.text.match(/<\/think>/g) || []).length, 2, `${cfg.dialect}: two closes`);
    }

    // Mid-thought SSE error must still close the open think block first.
    const errored = [
        frame({ choices: [{ delta: { reasoning_content: 'Partial' } }] }),
        frame({ error: { message: 'boom sk-secret-value-123456' } }),
    ].join('');
    for (const cfg of configs) {
        const out = translateSseStream(errored, {
            ...cfg,
            wireProtocol: 'openai_chat',
            delivery: 'think_tags',
            model: 'm',
            redact: (text) => text.split('sk-secret-value-123456').join('***'),
        });
        assert.ok(out.includes('</think>'), `${cfg.dialect}: </think> emitted before error`);
        const closeIndex = out.indexOf('</think>');
        const errorIndex = out.lastIndexOf('error');
        assert.ok(closeIndex < errorIndex, `${cfg.dialect}: think closed before error frame`);
        assert.equal(out.includes('sk-secret-value-123456'), false, `${cfg.dialect}: error message redacted`);
        assert.ok(out.includes('***'), `${cfg.dialect}: redaction marker present`);
    }
});

// ---------------------------------------------------------------------------
// HIGH #11 — Mistral Conversations wire spec
// ---------------------------------------------------------------------------

test('HIGH #11: mistral_conversations emits function.call/function.result entries and completion_args.tool_choice', () => {
    const ir = decodeNativeRequest({
        model: 'mistral-large-latest',
        messages: [
            { role: 'user', content: 'call it' },
            { role: 'assistant', content: 'Calling', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }] },
            { role: 'tool', tool_call_id: 'call_1', content: 'result ok' },
            { role: 'user', content: 'thanks' },
        ],
        tools: [{ type: 'function', function: { name: 'lookup', description: 'Lookup', parameters: { type: 'object', properties: {} } } }],
        tool_choice: { type: 'function', function: { name: 'lookup' } },
        reasoning_effort: 'high',
    }, { sourceId: 'mistralai', model: 'mistral-large-latest' });
    ir.webSearch = true;
    const { body, warnings } = encodeMistralConversationsRequest(ir, {
        sourceId: 'mistralai',
        protocol: { mode: 'mistral_conversations', mistralWebSearch: false },
    });
    const callEntry = body.inputs.find(entry => entry.type === 'function.call');
    assert.deepEqual(callEntry, {
        object: 'entry',
        type: 'function.call',
        tool_call_id: 'call_1',
        name: 'lookup',
        arguments: '{"q":"x"}',
    });
    const resultEntry = body.inputs.find(entry => entry.type === 'function.result');
    assert.deepEqual(resultEntry, {
        object: 'entry',
        type: 'function.result',
        tool_call_id: 'call_1',
        result: 'result ok',
    });
    assert.equal(Object.hasOwn(body, 'tool_choice'), false, 'tool_choice must not be top-level');
    assert.deepEqual(body.completion_args.tool_choice, { type: 'function', function: { name: 'lookup' } });
    assert.ok(body.tools.some(tool => tool.type === 'web_search'), 'ir.webSearch must forward');
    assert.ok(warnings.some(line => line.includes('no standard reasoning-effort field')));
});

// ---------------------------------------------------------------------------
// HIGH #12 — Anthropic SSE contiguous tool index
// ---------------------------------------------------------------------------

test('HIGH #12: Anthropic SSE tool_use block indices map to contiguous 0-based tool_calls[].index', () => {
    const stream = [
        frame({ type: 'message_start', message: { id: 'm1', model: 'm' } }, 'message_start'),
        frame({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_a', name: 'first', input: {} } }, 'content_block_start'),
        frame({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"a":1}' } }, 'content_block_delta'),
        frame({ type: 'content_block_stop', index: 1 }, 'content_block_stop'),
        frame({ type: 'content_block_start', index: 4, content_block: { type: 'tool_use', id: 'toolu_b', name: 'second', input: {} } }, 'content_block_start'),
        frame({ type: 'content_block_delta', index: 4, delta: { type: 'input_json_delta', partial_json: '{"b":2}' } }, 'content_block_delta'),
        frame({ type: 'content_block_stop', index: 4 }, 'content_block_stop'),
        frame({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 2 } }, 'message_delta'),
        frame({ type: 'message_stop' }, 'message_stop'),
    ].join('');
    const out = translateSseStream(stream, { sourceId: 'openai', dialect: 'st_openai', wireProtocol: 'anthropic_messages', model: 'm' });
    const frames = parseSseFrames(out);
    /** @type {Set<number>} */
    const toolIndexes = new Set();
    for (const f of frames) {
        if (!isPlainObject(f.parsed)) continue;
        const delta = f.parsed.choices?.[0]?.delta;
        for (const call of Array.isArray(delta?.tool_calls) ? delta.tool_calls : []) {
            toolIndexes.add(call.index);
        }
    }
    assert.deepEqual([...toolIndexes].sort((a, b) => a - b), [0, 1], 'tool_calls[].index must be contiguous 0,1');
    const parsed = parseStStream('st_openai', out);
    assert.equal(parsed.toolArgs.get(0), '{"a":1}');
    assert.equal(parsed.toolArgs.get(1), '{"b":2}');
    assert.equal(parsed.finishReason, 'tool_calls');
});

// ---------------------------------------------------------------------------
// HIGH #13 — Google Interactions SSE step.stop / arguments_delta / signatures
// ---------------------------------------------------------------------------

test('HIGH #13: Google Interactions SSE handles step.stop, untracked arguments_delta and signatures', () => {
    const stream = [
        frame({ event_type: 'interaction.created', interaction: { id: 'i1', model: 'm' } }, 'interaction.created'),
        frame({ event_type: 'step.start', index: 0, step: { type: 'thought', text: 'Deep', signature: 'sig-step' } }, 'step.start'),
        frame({ event_type: 'step.stop', index: 0 }, 'step.stop'),
        frame({ event_type: 'step.start', index: 1, step: { type: 'model_output' } }, 'step.start'),
        frame({ event_type: 'step.delta', index: 1, delta: { type: 'text', text: 'Visible', signature: 'sig-delta' } }, 'step.delta'),
        frame({ event_type: 'step.stop', index: 1 }, 'step.stop'),
        // Untracked arguments_delta (no function_call step.start) must allocate a tool + start event.
        frame({ event_type: 'step.delta', index: 5, delta: { type: 'arguments_delta', arguments: '{"x":1}' } }, 'step.delta'),
        frame({ event_type: 'step.stop', index: 5 }, 'step.stop'),
        frame({ event_type: 'interaction.completed', interaction: { id: 'i1', status: 'completed' } }, 'interaction.completed'),
    ].join('');
    const claudeOut = translateSseStream(stream, {
        sourceId: 'claude',
        dialect: 'st_anthropic',
        wireProtocol: 'google_interactions',
        model: 'm',
    });
    const claudeParsed = parseStStream('st_anthropic', claudeOut);
    assert.ok(claudeParsed.reasoning.includes('Deep'));
    assert.ok(claudeParsed.reasoning.includes('[sig:sig-step]'));
    assert.equal(claudeParsed.text, 'Visible');
    assert.ok(claudeOut.includes('"partial_json":"{\\"x\\":1}"'));
    assert.ok(claudeParsed.finishReason === 'tool_use');
    // step.stop for tool step must emit content_block_stop for the tool block.
    const stopFrames = parseSseFrames(claudeOut).filter(f => f.event === 'content_block_stop' || f.parsed?.type === 'content_block_stop');
    assert.ok(stopFrames.length >= 2, 'tool block must be closed by step.stop');

    const geminiOut = translateSseStream(stream, {
        sourceId: 'makersuite',
        dialect: 'st_gemini',
        wireProtocol: 'google_interactions',
        model: 'm',
    });
    assert.ok(geminiOut.includes('sig-delta'), 'delta.signature must be propagated');
    const geminiParsed = parseStStream('st_gemini', geminiOut);
    assert.ok(geminiParsed.toolChunks.some(call => call.name === '' && call.args && call.args.x === 1));
});

// ---------------------------------------------------------------------------
// MEDIUM #17 — streaming usage normalization in all three ST encoders
// ---------------------------------------------------------------------------

test('MEDIUM #17: streaming usage is normalized through createUsageIR for every ST dialect', () => {
    const openaiUsageStream = [
        frame({ choices: [{ delta: { content: 'hi' } }] }),
        frame({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } }),
        'data: [DONE]\n\n',
    ].join('');
    const openaiOut = parseStStream('st_openai', translateSseStream(openaiUsageStream, { sourceId: 'openai', dialect: 'st_openai', wireProtocol: 'openai_chat', model: 'm' }));
    assert.deepEqual(openaiOut.usage, { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 });
    const anthropicOut = parseStStream('st_anthropic', translateSseStream(openaiUsageStream, { sourceId: 'claude', dialect: 'st_anthropic', wireProtocol: 'openai_chat', model: 'm' }));
    assert.deepEqual(anthropicOut.usage, { output_tokens: 7 });
    const geminiOut = parseStStream('st_gemini', translateSseStream(openaiUsageStream, { sourceId: 'makersuite', dialect: 'st_gemini', wireProtocol: 'openai_chat', model: 'm' }));
    assert.deepEqual(geminiOut.usage, { promptTokenCount: 11, candidatesTokenCount: 7, totalTokenCount: 18 });

    // Cross-provider normalization: Anthropic usage into the OpenAI ST dialect.
    const anthropicStream = [
        frame({ type: 'message_start', message: { id: 'm1', model: 'm', usage: { input_tokens: 11 } } }, 'message_start'),
        frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, 'content_block_start'),
        frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } }, 'content_block_delta'),
        frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } }, 'message_delta'),
        frame({ type: 'message_stop' }, 'message_stop'),
    ].join('');
    const cross = parseStStream('st_openai', translateSseStream(anthropicStream, { sourceId: 'openai', dialect: 'st_openai', wireProtocol: 'anthropic_messages', model: 'm' }));
    assert.deepEqual(cross.usage, { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 });
});

// ---------------------------------------------------------------------------
// MEDIUM #18 — Gemini FIFO function call/result matching
// ---------------------------------------------------------------------------

test('MEDIUM #18: parallel same-name Gemini functionCall/functionResponse IDs are matched FIFO', () => {
    const ir = decodeNativeRequest({
        contents: [
            { role: 'user', parts: [{ text: 'go' }] },
            {
                role: 'model',
                parts: [
                    { functionCall: { name: 'lookup', args: { n: 1 } } },
                    { functionCall: { name: 'lookup', args: { n: 2 } } },
                ],
            },
            {
                role: 'user',
                parts: [
                    { functionResponse: { name: 'lookup', response: { content: 'r1' } } },
                    { functionResponse: { name: 'lookup', response: { content: 'r2' } } },
                ],
            },
        ],
    }, { sourceId: 'makersuite', model: 'gemini-2.5-pro' });
    const callIds = ir.messages[1].content
        .filter(part => part.type === 'tool_call')
        .map(part => part.id);
    assert.equal(callIds.length, 2);
    assert.notEqual(callIds[0], callIds[1]);
    const results = ir.messages[2].content.filter(part => part.type === 'tool_result');
    assert.equal(results[0].toolCallId, callIds[0]);
    assert.equal(results[1].toolCallId, callIds[1]);
    assert.equal(results[0].content, 'r1');
    assert.equal(results[1].content, 'r2');
});

// ---------------------------------------------------------------------------
// MEDIUM #19 — Gemini Vertex includeThoughts guard via wireProtocol
// ---------------------------------------------------------------------------

test('MEDIUM #19: buildGeminiThinkingConfig Vertex guard triggers for wireProtocol/protocol/source', () => {
    const ir = createRequestIR({
        model: 'gemini-2.5-pro',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        reasoning: { kind: 'budget', budgetTokens: 0, includeThoughts: true },
    });
    for (const context of [
        { sourceId: 'openai', wireProtocol: 'vertex_generate', warnings: [] },
        { sourceId: 'openai', protocol: { mode: 'vertex_generate' }, warnings: [] },
        { sourceId: 'vertexai', warnings: [] },
    ]) {
        const { body, warnings } = encodeGeminiRequest(ir, context);
        assert.equal(body.generationConfig.thinkingConfig.thinkingBudget, 0);
        assert.equal(body.generationConfig.thinkingConfig.includeThoughts, false, JSON.stringify(context));
        assert.ok(warnings.some(line => line.includes('includeThoughts')));
    }
    const nonVertex = encodeGeminiRequest(ir, { sourceId: 'openai', wireProtocol: 'gemini_generate', warnings: [] });
    assert.equal(nonVertex.body.generationConfig.thinkingConfig.includeThoughts, true);
});

// ---------------------------------------------------------------------------
// MEDIUM #20 — OpenAI Responses SSE refusal.delta + encrypted_content
// ---------------------------------------------------------------------------

test('MEDIUM #20: OpenAI Responses SSE emits refusal.delta text and encrypted reasoning signatures once', () => {
    const stream = [
        frame({ type: 'response.reasoning_summary_text.delta', item_id: 'rs1', output_index: 0, summary_index: 0, delta: 'Thinking' }),
        frame({ type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs1', encrypted_content: 'enc-sig-1' } }),
        frame({ type: 'response.output_text.delta', delta: 'Normal' }),
        frame({ type: 'response.refusal.delta', delta: 'Cannot help' }),
        frame({ type: 'response.completed', response: {
            id: 'r1', status: 'completed',
            output: [{ type: 'reasoning', id: 'rs1', encrypted_content: 'enc-sig-1' }],
            usage: { input_tokens: 1, output_tokens: 2 },
        } }),
    ].join('');
    const out = translateSseStream(stream, {
        sourceId: 'claude',
        dialect: 'st_anthropic',
        wireProtocol: 'openai_responses',
        model: 'm',
    });
    const parsed = parseStStream('st_anthropic', out);
    assert.equal(parsed.text, 'NormalCannot help');
    assert.equal(parsed.reasoning, 'Thinking[sig:enc-sig-1]');
    assert.equal(out.split('enc-sig-1').length - 1, 1, 'signature emitted exactly once');
    assert.ok(out.includes('"type":"signature_delta"'));
});

// ---------------------------------------------------------------------------
// MEDIUM #15 — Google Interactions spec decisions
// ---------------------------------------------------------------------------

test('MEDIUM #15: google_interactions encodes string system_instruction and conditional thinking_summaries', () => {
    const plain = createRequestIR({
        model: 'm',
        system: [{ type: 'text', text: 'System A' }, { type: 'text', text: 'System B' }],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    });
    const plainBody = encodeGoogleInteractionsRequest(plain, {
        sourceId: 'openai',
        protocol: { mode: 'google_interactions', interactionsThinkingSummaries: 'auto' },
    }).body;
    assert.equal(plainBody.system_instruction, 'System A\n\nSystem B');
    assert.equal(Object.hasOwn(plainBody, 'generation_config'), false, 'no thinking_summaries when reasoning is absent');

    const disabled = createRequestIR({
        model: 'm',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        reasoning: { kind: 'effort', effort: 'none' },
    });
    const disabledBody = encodeGoogleInteractionsRequest(disabled, {
        sourceId: 'openai',
        protocol: { mode: 'google_interactions', interactionsThinkingSummaries: 'auto' },
    }).body;
    assert.equal(disabledBody.generation_config?.thinking_summaries, undefined);
    assert.equal(disabledBody.generation_config?.thinking_level, undefined);

    const active = createRequestIR({
        model: 'm',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        reasoning: { kind: 'effort', effort: 'high' },
    });
    const activeBody = encodeGoogleInteractionsRequest(active, {
        sourceId: 'openai',
        protocol: { mode: 'google_interactions', interactionsThinkingSummaries: 'auto' },
    }).body;
    assert.equal(activeBody.generation_config.thinking_level, 'high');
    assert.equal(activeBody.generation_config.thinking_summaries, 'auto');
});

// ---------------------------------------------------------------------------
// HIGH #9 — URL path traversal + header character validation
// ---------------------------------------------------------------------------

test('HIGH #9 / LOW #23: apiVersion and Vertex segment validation blocks path traversal and header injection', () => {
    const backendNorm = backendNormalizeProtocolConfig({
        mode: 'gemini_generate',
        geminiApiVersion: '..',
        vertexProjectId: '../project',
        vertexRegion: 'us-east 1',
        anthropicVersion: '2023-06-01\u00e9',
    });
    assert.equal(backendNorm.geminiApiVersion, '');
    assert.equal(backendNorm.vertexProjectId, '');
    assert.equal(backendNorm.vertexRegion, '');
    assert.equal(backendNorm.anthropicVersion, '2023-06-01');

    const frontendNorm = frontendPresets.normalizeProtocolConfig({
        mode: 'gemini_generate',
        geminiApiVersion: 'v1/../../x',
        vertexProjectId: '../project',
        vertexRegion: 'us-east 1',
        anthropicVersion: 'x\u0007y',
    });
    assert.equal(frontendNorm.geminiApiVersion, '');
    assert.equal(frontendNorm.vertexProjectId, '');
    assert.equal(frontendNorm.vertexRegion, '');
    assert.equal(frontendNorm.anthropicVersion, '2023-06-01');

    assert.equal(frontendPresets.validateProtocolConfig({ geminiApiVersion: '..' }).ok, false);
    assert.equal(frontendPresets.validateProtocolConfig({ geminiApiVersion: 'v1beta1' }).ok, true);
    assert.equal(frontendPresets.validateProtocolConfig({ vertexProjectId: '../x' }).ok, false);
    assert.equal(frontendPresets.validateProtocolConfig({ vertexRegion: 'a..b' }).ok, false);
    assert.equal(frontendPresets.validateProtocolConfig({ anthropicBeta: 'bad\u00e9' }).ok, false);
    assert.equal(frontendPresets.validateProtocolConfig({ anthropicBeta: 'tools-2024-05-16' }).ok, true);

    assert.equal(getProviderSuffix({ sourceId: 'makersuite', model: 'gemini-2.5-pro', apiVersion: '..' }), '/v1beta/models/gemini-2.5-pro:generateContent');
    assert.equal(getProviderSuffix({ sourceId: 'makersuite', model: 'm', apiVersion: 'v1beta1' }), '/v1beta1/models/m:generateContent');

    assert.throws(() => validateHeaderValue('bad\u00e9value'), (error) => error instanceof TargetResolutionError && error.code === 'HEADER_INJECTION');
    assert.throws(() => validateHeaderValue('bad\u0007value'), (error) => error instanceof TargetResolutionError && error.code === 'HEADER_INJECTION');
    assert.throws(() => parseCustomHeaders('X-Test: bad\u00e9value'), (error) => error instanceof TargetResolutionError && error.code === 'HEADER_INJECTION');

    const simpleTarget = {
        baseUrl: 'https://gw.example.com/api',
        pathMode: 'append',
        targetMode: 'custom',
        headers: {},
        query: {},
        auth: { placement: 'bearer', placementExplicit: false },
    };
    const gem = resolveWireTarget({
        sourceId: 'openai',
        model: 'gpt-5',
        stream: false,
        protocol: { mode: 'gemini_generate', geminiApiVersion: '..' },
        target: simpleTarget,
    });
    assert.equal(new URL(gem.url).pathname, '/api/v1beta/models/gpt-5:generateContent');
    const vertex = resolveWireTarget({
        sourceId: 'openai',
        model: 'gpt-5',
        stream: false,
        protocol: { mode: 'vertex_generate', vertexProjectId: '../x', vertexRegion: '../y' },
        target: simpleTarget,
    });
    assert.equal(vertex.url.includes('..'), false);
    assert.equal(new URL(vertex.url).pathname, '/api/v1/publishers/google/models/gpt-5:generateContent');

    // Vertex Interactions with an invalid/empty project id must throw, never emit /projects/locations/.
    assert.throws(() => resolveWireTarget({
        sourceId: 'openai',
        model: 'gpt-5',
        stream: false,
        protocol: { mode: 'google_interactions', interactionsTarget: 'vertex', vertexProjectId: '../x' },
        target: simpleTarget,
    }), (error) => error instanceof TargetResolutionError && error.code === 'VERTEX_PROJECT' && !error.message.includes('/projects/locations/'));
});

// ---------------------------------------------------------------------------
// MEDIUM #15 — Vertex Interactions target resolution
// ---------------------------------------------------------------------------

test('MEDIUM #15: Vertex Interactions allows explicit project on non-vertex sources, versions and placement', () => {
    const target = {
        baseUrl: 'https://gw.example.com/api',
        pathMode: 'append',
        targetMode: 'custom',
        headers: { 'x-goog-api-key': 'gw-key' },
        query: {},
        auth: { placement: 'x-goog-api-key', placementExplicit: false },
    };
    const resolved = resolveWireTarget({
        sourceId: 'openai',
        model: 'gpt-5',
        stream: false,
        protocol: { mode: 'google_interactions', interactionsTarget: 'vertex', vertexProjectId: 'proj-1', vertexRegion: 'us-central1' },
        target,
    });
    assert.equal(new URL(resolved.url).pathname, '/api/v1beta1/projects/proj-1/locations/us-central1/interactions');
    assert.equal(resolved.headers.Authorization, 'Bearer gw-key');
    assert.equal(resolved.headers['x-goog-api-key'], undefined);
    assert.equal(resolved.authPlacement, 'bearer');

    const v1 = resolveWireTarget({
        sourceId: 'openai',
        model: 'gpt-5',
        stream: false,
        protocol: { mode: 'google_interactions', interactionsTarget: 'vertex', interactionsApiVersion: 'v1', vertexProjectId: 'proj-1' },
        target,
    });
    assert.equal(new URL(v1.url).pathname, '/api/v1/projects/proj-1/locations/global/interactions');

    const v1beta = resolveWireTarget({
        sourceId: 'openai',
        model: 'gpt-5',
        stream: false,
        protocol: { mode: 'google_interactions', interactionsTarget: 'vertex', interactionsApiVersion: 'v1beta', vertexProjectId: 'proj-1' },
        target,
    });
    assert.equal(new URL(v1beta.url).pathname, '/api/v1beta1/projects/proj-1/locations/global/interactions');

    const explicitPlacement = resolveWireTarget({
        sourceId: 'openai',
        model: 'gpt-5',
        stream: false,
        protocol: { mode: 'google_interactions', interactionsTarget: 'vertex', vertexProjectId: 'proj-1' },
        target: {
            ...target,
            auth: { placement: 'x-goog-api-key', placementExplicit: true },
        },
    });
    assert.equal(explicitPlacement.headers['x-goog-api-key'], 'gw-key');
    assert.equal(explicitPlacement.headers.Authorization, undefined);
    assert.equal(explicitPlacement.authPlacement, 'x-goog-api-key');

    assert.throws(() => resolveWireTarget({
        sourceId: 'openai',
        model: 'gpt-5',
        stream: false,
        protocol: { mode: 'google_interactions', interactionsTarget: 'vertex' },
        target,
    }), (error) => error instanceof TargetResolutionError && error.code === 'VERTEX_PROJECT');
});

// ---------------------------------------------------------------------------
// MEDIUM #14 — custom header redaction + Object.create(null) hardening
// ---------------------------------------------------------------------------

test('MEDIUM #14 / LOW #23: sensitive custom headers are tracked for redaction and prototype safe', async () => {
    const user = createTempUser(TEST_SECRETS);
    try {
        const target = await resolveTargetAuth({
            sourceId: 'openai',
            model: 'gpt-5',
            endpoint: {
                enabled: true,
                baseUrl: 'https://gw.example.com/v1',
                pathMode: 'append',
                authMode: 'none',
                customHeadersText: 'X-Custom-Token: tok-12345\nX-API-Key: api-key-two\nX-Public: visible',
            },
            requestBody: {},
            user,
        });
        assert.equal(target.hasCustomHeaders, true);
        assert.ok(target.secretValues.includes('tok-12345'));
        assert.ok(target.secretValues.includes('api-key-two'));
        assert.ok(target.secretHeaderNames.includes('x-custom-token'));
        assert.ok(target.secretHeaderNames.includes('x-api-key'));
        const redacted = redactSecrets({
            headers: target.headers,
            message: 'leaked tok-12345 and api-key-two',
        }, {
            extraSecrets: target.secretValues,
            secretHeaderNames: target.secretHeaderNames,
            authHeaderName: target.authHeaderName,
        });
        assert.equal(redacted.headers['X-Custom-Token'], '***');
        assert.equal(redacted.headers['X-API-Key'], '***');
        assert.equal(redacted.headers['X-Public'], 'visible');
        assert.equal(redacted.message, 'leaked *** and ***');

        const parsed = parseCustomHeaders('{"__proto__":"x","constructor":"y","X-Ok":"1"}');
        assert.equal({}.polluted, undefined);
        assert.equal(Object.getPrototypeOf(parsed), Object.prototype);
        assert.equal(parsed['X-Ok'], '1');
    } finally {
        user.cleanup();
    }
});

// ---------------------------------------------------------------------------
// LOW #22 / #23 — wildcard ?, SSE buffer cap & CR, responses webSearch
// ---------------------------------------------------------------------------

test('LOW #22: wildcard rules convert ? to a single-character wildcard', () => {
    assert.equal(frontendPresets.matchesModelRule({ enabled: true, mode: 'wildcard', pattern: 'gpt-?' }, 'gpt-5'), true);
    assert.equal(frontendPresets.matchesModelRule({ enabled: true, mode: 'wildcard', pattern: 'gpt-?' }, 'gpt-55'), false);
    assert.equal(frontendPresets.matchesModelRule({ enabled: true, mode: 'wildcard', pattern: 'gpt-?' }, 'gpt-'), false);
    assert.equal(frontendPresets.matchesModelRule({ enabled: true, mode: 'wildcard', pattern: 'gpt-5.4' }, 'gptX54'), false, 'dots remain escaped');
});

test('LOW #23: SSE frame buffer caps runaway buffers and understands CR/CRLF boundaries', () => {
    const capped = new SseFrameBuffer({ maxBufferChars: 16 });
    assert.deepEqual(capped.push('data: ' + 'x'.repeat(100)), []);
    assert.ok(capped.buffer.length <= 16);

    const cr = new SseFrameBuffer();
    const crFrames = cr.push('data: {"a":1}\r\rdata: {"b":2}\r\r');
    const frames = [...crFrames, ...cr.flush()];
    assert.equal(frames.length, 2);
    assert.equal(JSON.parse(frames[0].data).a, 1);
    assert.equal(JSON.parse(frames[1].data).b, 2);

    const splitCrlf = new SseFrameBuffer();
    assert.deepEqual(splitCrlf.push('data: {"split":true}\r'), []);
    const splitFrames = splitCrlf.push('\n\r\n');
    assert.equal(splitFrames.length, 1);
    assert.deepEqual(JSON.parse(splitFrames[0].data), { split: true });
});

test('LOW #23: openai_responses forwards ir.webSearch', () => {
    const ir = createRequestIR({
        model: 'gpt-5',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'search' }] }],
        webSearch: true,
    });
    const body = encodeOpenAIResponsesRequest(ir, {
        sourceId: 'openai',
        protocol: { mode: 'openai_responses', responsesWebSearch: false },
    }).body;
    assert.ok(body.tools.some(tool => tool.type === 'web_search_preview'));
});
