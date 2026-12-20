import test from 'node:test';
import assert from 'node:assert/strict';

import {
    transformRequestBody,
    normalizeReasoningConfig,
    stripNativeReasoning,
    deepMergeSafe,
    excludeDotPath,
    parseDotPath,
    parseExcludePaths,
    resolveEffort,
    cloneJson,
    REASONING_SCHEMA_IDS,
    EFFORT_VALUES,
    DEFAULT_REASONING_CONFIG,
    CLAUDE_MIN_THINKING_BUDGET,
    CLAUDE_MIN_RESPONSE_MARGIN,
} from '../reasoning-transform.js';

/** @param {any} value */
function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const key of Object.keys(value)) deepFreeze(value[key]);
    }
    return value;
}

function baseConfig(overrides = {}) {
    return { ...DEFAULT_REASONING_CONFIG, enabled: true, ...overrides };
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

test('disabled config returns an untouched deep clone with no warnings', () => {
    const input = deepFreeze({ model: 'gpt-5', reasoning_effort: 'low', nested: { a: [1, 2] } });
    const result = transformRequestBody(input, { enabled: false, schema: 'openai_effort', effort: 'high' }, { source: 'openai' });
    assert.deepEqual(result.body, input);
    assert.notEqual(result.body, input);
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(result.applied, []);
});

test('never mutates the input body for any schema', () => {
    const samples = {
        openai: { model: 'gpt-5', reasoning_effort: 'low', temperature: 0.5, messages: [] },
        claude: { model: 'claude-sonnet-4-6', max_tokens: 4096, temperature: 0.7, top_p: 0.9, top_k: 40, thinking: { type: 'enabled', budget_tokens: 2048 }, output_config: { effort: 'low', format: { type: 'json_schema' } }, messages: [] },
        makersuite: { contents: [], generationConfig: { temperature: 0.9, thinkingConfig: { thinkingBudget: 128, includeThoughts: false } } },
        vertexai: { contents: [], generationConfig: { thinkingConfig: { thinkingBudget: 128, includeThoughts: true } } },
        deepseek: { model: 'deepseek-chat', thinking: { type: 'enabled' }, reasoning_effort: 'low', messages: [] },
        zai: { model: 'glm-5.2', thinking: { type: 'enabled' }, messages: [] },
        moonshot: { model: 'kimi-k2.5', thinking: { type: 'enabled' }, messages: [] },
        mistralai: { model: 'mistral-large', temperature: 0.3, messages: [] },
        xai: { model: 'grok-4', reasoning_effort: 'low', messages: [] },
    };
    for (const source of Object.keys(samples)) {
        for (const schema of REASONING_SCHEMA_IDS) {
            const input = deepFreeze(cloneJson(samples[source]));
            const snapshot = JSON.stringify(input);
            const cfg = baseConfig({
                schema,
                effort: 'high',
                budgetTokens: 4096,
                nestedUseMaxTokens: true,
                nestedMaxTokens: 2048,
                nestedExclude: true,
                toggleClearThinking: true,
                toggleAlsoSendEffort: true,
                customBodyMergeText: '{"extra":{"deep":true}}',
                customBodyExcludeText: 'model',
            });
            const result = transformRequestBody(input, deepFreeze(cloneJson(cfg)), { source, model: String(samples[source].model || '') });
            assert.equal(JSON.stringify(input), snapshot, `input mutated for ${source}/${schema}`);
            assert.equal(typeof result.body, 'object');
            assert.ok(Array.isArray(result.warnings));
            assert.ok(Array.isArray(result.applied));
        }
    }
});

test('normalizeReasoningConfig fills defaults and coerces invalid values', () => {
    const cfg = normalizeReasoningConfig({ schema: 'bogus', effort: 'bogus', budgetTokens: -5, geminiMode: 'nope', toggleState: 'nope', toggleClearThinking: 'yes' });
    assert.equal(cfg.schema, 'passthrough');
    assert.equal(cfg.effort, 'medium');
    assert.equal(cfg.budgetTokens, -1, 'budgetTokens clamps to the -1 dynamic floor, not 0');
    assert.equal(cfg.geminiMode, 'level');
    assert.equal(cfg.toggleState, 'enabled');
    assert.equal(cfg.toggleClearThinking, null);
    assert.equal(cfg.autoBumpMaxTokens, true);
    assert.equal(cfg.autoStripSampling, true);
    assert.equal(normalizeReasoningConfig({ budgetTokens: -1 }).budgetTokens, -1, 'dynamic Gemini budget -1 is preserved');
    assert.equal(normalizeReasoningConfig({ budgetTokens: 2000000 }).budgetTokens, 1000000);
});

test('resolveEffort handles none/standard/custom with fallbacks', () => {
    const warnings = [];
    assert.equal(resolveEffort({ effort: 'high' }, warnings), 'high');
    assert.equal(resolveEffort({ effort: 'none' }, warnings), 'none');
    assert.equal(resolveEffort({ effort: 'custom', customEffort: '  max ' }, warnings), 'max');
    assert.equal(resolveEffort({ effort: 'custom', customEffort: '   ' }, warnings), 'medium');
    assert.ok(warnings.some(line => line.includes('Custom effort is empty')));
    const bad = [];
    assert.equal(resolveEffort({ effort: 'not-a-level' }, bad), 'medium');
    assert.ok(bad.some(line => line.includes('Unknown effort')));
});

test('passthrough + bypass strips native reasoning per source without touching unrelated fields', () => {
    const claude = transformRequestBody({
        model: 'claude-sonnet-4-6',
        thinking: { type: 'enabled', budget_tokens: 2048 },
        output_config: { effort: 'high', format: { type: 'json_schema' } },
        temperature: 0.7,
    }, baseConfig({ schema: 'passthrough', bypassNativeReasoning: true }), { source: 'claude' });
    assert.equal('thinking' in claude.body, false);
    assert.deepEqual(claude.body.output_config, { format: { type: 'json_schema' } });
    assert.equal(claude.body.temperature, 0.7);
    assert.ok(claude.applied.includes('strip:thinking'));
    assert.ok(claude.applied.includes('strip:output_config.effort'));

    const gemini = transformRequestBody({
        contents: [],
        generationConfig: { temperature: 0.4, thinkingConfig: { thinkingBudget: 100 } },
    }, baseConfig({ schema: 'passthrough', bypassNativeReasoning: true }), { source: 'makersuite' });
    assert.equal('thinkingConfig' in gemini.body.generationConfig, false);
    assert.equal(gemini.body.generationConfig.temperature, 0.4);

    const deepseek = transformRequestBody({
        model: 'deepseek-chat',
        thinking: { type: 'enabled' },
        reasoning_effort: 'high',
        reasoning: { effort: 'high' },
    }, baseConfig({ schema: 'passthrough', bypassNativeReasoning: true }), { source: 'deepseek' });
    assert.equal('thinking' in deepseek.body, false);
    assert.equal('reasoning_effort' in deepseek.body, false);
    assert.equal('reasoning' in deepseek.body, false);
});

test('bypassNativeReasoning=false keeps native fields until schema overwrites', () => {
    const result = transformRequestBody({
        model: 'claude-sonnet-4-6',
        thinking: { type: 'enabled', budget_tokens: 1024 },
        max_tokens: 2048,
    }, baseConfig({ schema: 'anthropic_budget', bypassNativeReasoning: false, budgetTokens: 4096 }), { source: 'claude' });
    assert.deepEqual(result.body.thinking, { type: 'enabled', budget_tokens: 4096 });
    assert.equal(result.body.max_tokens, 4096 + CLAUDE_MIN_RESPONSE_MARGIN);
});

test('openai_effort writes reasoning_effort', () => {
    const result = transformRequestBody({ model: 'gpt-5', reasoning_effort: 'low', temperature: 0.5 }, baseConfig({ schema: 'openai_effort', effort: 'xhigh' }), { source: 'openai', model: 'gpt-5' });
    assert.equal(result.body.reasoning_effort, 'xhigh');
    assert.equal(result.body.temperature, 0.5);
    assert.ok(result.applied.includes('schema:openai_effort'));

    const custom = transformRequestBody({ model: 'gpt-5' }, baseConfig({ schema: 'openai_effort', effort: 'custom', customEffort: ' ultra ' }), { source: 'openai' });
    assert.equal(custom.body.reasoning_effort, 'ultra');
});

test('nested_reasoning builds reasoning object with max_tokens and exclude', () => {
    const result = transformRequestBody({ model: 'x', reasoning_effort: 'low' }, baseConfig({
        schema: 'nested_reasoning',
        effort: 'medium',
        nestedUseMaxTokens: true,
        nestedMaxTokens: 4096,
        nestedExclude: true,
    }), { source: 'openai' });
    assert.deepEqual(result.body.reasoning, { max_tokens: 4096, exclude: true });
    assert.equal('effort' in result.body.reasoning, false, 'max_tokens and effort are never emitted together');
    assert.equal('reasoning_effort' in result.body, false);

    const effortOnly = transformRequestBody({ model: 'x' }, baseConfig({
        schema: 'nested_reasoning',
        effort: 'high',
        nestedUseMaxTokens: false,
        nestedExclude: false,
    }), { source: 'openai' });
    assert.deepEqual(effortOnly.body.reasoning, { effort: 'high' });

    // Invalid raw max_tokens values normalize to the minimum positive value and still never emit effort.
    const invalidRaw = transformRequestBody({ model: 'x' }, baseConfig({
        schema: 'nested_reasoning',
        nestedUseMaxTokens: true,
        nestedMaxTokens: -5,
    }), { source: 'openai' });
    assert.deepEqual(Object.keys(invalidRaw.body.reasoning), ['max_tokens']);
    assert.equal(invalidRaw.body.reasoning.max_tokens, 1);
});

test('anthropic_budget guards: min budget, max_tokens bump, sampling strip, opt-outs', () => {
    const input = deepFreeze({ model: 'claude-sonnet-4-6', max_tokens: 4096, temperature: 0.8, top_p: 0.9, top_k: 40, messages: [] });
    const result = transformRequestBody(input, baseConfig({ schema: 'anthropic_budget', budgetTokens: 8192 }), { source: 'claude' });
    assert.deepEqual(result.body.thinking, { type: 'enabled', budget_tokens: 8192 });
    assert.equal(result.body.max_tokens, 8192 + CLAUDE_MIN_RESPONSE_MARGIN);
    assert.equal('temperature' in result.body, false);
    assert.equal('top_p' in result.body, false);
    assert.equal('top_k' in result.body, false);
    assert.ok(result.applied.includes('max_tokens=9216'));
    assert.ok(result.warnings.some(line => line.includes('must exceed thinking.budget_tokens')));

    assert.ok(CLAUDE_MIN_RESPONSE_MARGIN > 0);
    assert.ok(8192 + CLAUDE_MIN_RESPONSE_MARGIN > 8192);

    const lowBudget = transformRequestBody({ model: 'claude-sonnet-4-6', max_tokens: 4096 }, baseConfig({ schema: 'anthropic_budget', budgetTokens: 256 }), { source: 'claude' });
    assert.equal(lowBudget.body.thinking.budget_tokens, CLAUDE_MIN_THINKING_BUDGET);
    assert.ok(lowBudget.warnings.some(line => line.includes('at least 1024')));

    const noBump = transformRequestBody({ model: 'claude-sonnet-4-6', max_tokens: 4096 }, baseConfig({ schema: 'anthropic_budget', budgetTokens: 8192, autoBumpMaxTokens: false }), { source: 'claude' });
    assert.equal(noBump.body.max_tokens, 4096);
    assert.ok(noBump.warnings.some(line => line.includes('auto-bump is disabled')));

    const keepSampling = transformRequestBody({ model: 'claude-sonnet-4-6', max_tokens: 8192, temperature: 0.5, top_p: 0.8, top_k: 10 }, baseConfig({ schema: 'anthropic_budget', budgetTokens: 4096, autoStripSampling: false }), { source: 'claude' });
    assert.equal(keepSampling.body.temperature, 0.5);
    assert.equal(keepSampling.body.top_p, 0.8);
    assert.equal(keepSampling.body.top_k, 10);
    assert.equal(keepSampling.body.max_tokens, 8192);
});

test('anthropic_adaptive writes adaptive thinking + output_config.effort and preserves format', () => {
    const result = transformRequestBody({
        model: 'claude-opus-4-6',
        max_tokens: 8192,
        temperature: 0.7,
        top_p: 0.9,
        top_k: 20,
        output_config: { format: { type: 'json_schema', schema: {} } },
    }, baseConfig({ schema: 'anthropic_adaptive', effort: 'high', anthropicDisplay: 'omitted' }), { source: 'claude' });
    assert.deepEqual(result.body.thinking, { type: 'adaptive', display: 'omitted' });
    assert.equal(result.body.output_config.effort, 'high');
    assert.deepEqual(result.body.output_config.format, { type: 'json_schema', schema: {} });
    assert.equal('temperature' in result.body, false);
    assert.equal('top_p' in result.body, false);
    assert.equal('top_k' in result.body, false);

    const noDisplay = transformRequestBody({ model: 'claude-opus-4-6', max_tokens: 100 }, baseConfig({ schema: 'anthropic_adaptive', effort: 'none', anthropicDisplay: '' }), { source: 'claude' });
    assert.deepEqual(noDisplay.body.thinking, { type: 'adaptive' });
    assert.equal(noDisplay.body.output_config, undefined);
});

test('gemini_thinking: level, budget, none and Vertex includeThoughts guard', () => {
    const level = transformRequestBody({
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        generationConfig: { maxOutputTokens: 4096, temperature: 0.7 },
    }, baseConfig({ schema: 'gemini_thinking', geminiMode: 'level', effort: 'high', includeThoughts: true }), { source: 'makersuite' });
    assert.deepEqual(level.body.generationConfig.thinkingConfig, { thinkingLevel: 'high', includeThoughts: true });
    assert.equal(level.body.generationConfig.temperature, 0.7);
    assert.equal(level.body.generationConfig.maxOutputTokens, 4096);

    const budget = transformRequestBody({ contents: [], generationConfig: {} }, baseConfig({ schema: 'gemini_thinking', geminiMode: 'budget', effort: 'medium', budgetTokens: 2048, includeThoughts: true }), { source: 'vertexai' });
    assert.deepEqual(budget.body.generationConfig.thinkingConfig, { thinkingBudget: 2048, includeThoughts: true });

    const none = transformRequestBody({ contents: [] }, baseConfig({ schema: 'gemini_thinking', geminiMode: 'level', effort: 'none', includeThoughts: true }), { source: 'makersuite' });
    assert.deepEqual(none.body.generationConfig.thinkingConfig, { thinkingBudget: 0, includeThoughts: true });

    const vertexZero = transformRequestBody({
        contents: [],
        generationConfig: { thinkingConfig: { includeThoughts: true, thinkingBudget: 999 } },
    }, baseConfig({ schema: 'gemini_thinking', geminiMode: 'budget', effort: 'none', budgetTokens: 0, includeThoughts: true }), { source: 'vertexai' });
    assert.deepEqual(vertexZero.body.generationConfig.thinkingConfig, { thinkingBudget: 0, includeThoughts: false });
    assert.ok(vertexZero.warnings.some(line => line.includes('includeThoughts')));
    assert.ok(vertexZero.applied.includes('thinkingConfig.includeThoughts=false'));

    // Budget mode ignores the hidden effort control: budgetTokens wins over effort='none'.
    const budgetIgnoresNone = transformRequestBody({ contents: [] }, baseConfig({
        schema: 'gemini_thinking', geminiMode: 'budget', effort: 'none', budgetTokens: 4096, includeThoughts: true,
    }), { source: 'makersuite' });
    assert.deepEqual(budgetIgnoresNone.body.generationConfig.thinkingConfig, { thinkingBudget: 4096, includeThoughts: true });

    // Dynamic budget -1 is preserved through normalization and transformation.
    const dynamic = transformRequestBody({ contents: [] }, baseConfig({
        schema: 'gemini_thinking', geminiMode: 'budget', budgetTokens: -1, includeThoughts: true,
    }), { source: 'makersuite' });
    assert.equal(dynamic.body.generationConfig.thinkingConfig.thinkingBudget, -1);
    assert.equal(dynamic.warnings.some(line => line.includes('Invalid Gemini thinking budget')), false);

    // Anthropic still clamps budgets below 1024.
    const anthropicClamp = transformRequestBody({ model: 'claude-sonnet-4-6', max_tokens: 2048 }, baseConfig({
        schema: 'anthropic_budget', budgetTokens: -1,
    }), { source: 'claude' });
    assert.ok(anthropicClamp.body.thinking.budget_tokens >= CLAUDE_MIN_THINKING_BUDGET);

    const xhigh = transformRequestBody({ contents: [] }, baseConfig({ schema: 'gemini_thinking', geminiMode: 'level', effort: 'xhigh', includeThoughts: false }), { source: 'vertexai' });
    assert.equal(xhigh.body.generationConfig.thinkingConfig.thinkingLevel, 'high');
    assert.ok(xhigh.warnings.some(line => line.includes('does not support "xhigh"')));

    const custom = transformRequestBody({ contents: [] }, baseConfig({ schema: 'gemini_thinking', geminiMode: 'level', effort: 'custom', customEffort: 'medium', includeThoughts: true }), { source: 'makersuite' });
    assert.equal(custom.body.generationConfig.thinkingConfig.thinkingLevel, 'medium');
});

test('toggle_thinking writes thinking clear_thinking and optional reasoning_effort', () => {
    const enabled = transformRequestBody({ model: 'glm-5.2', thinking: { type: 'disabled' } }, baseConfig({ schema: 'toggle_thinking', toggleState: 'enabled', toggleClearThinking: false, toggleAlsoSendEffort: true, effort: 'high' }), { source: 'zai' });
    assert.deepEqual(enabled.body.thinking, { type: 'enabled', clear_thinking: false });
    assert.equal(enabled.body.reasoning_effort, 'high');

    const disabled = transformRequestBody({ model: 'kimi-k2.5', thinking: { type: 'enabled' } }, baseConfig({ schema: 'toggle_thinking', toggleState: 'disabled', toggleClearThinking: null }), { source: 'moonshot' });
    assert.deepEqual(disabled.body.thinking, { type: 'disabled' });
    assert.equal('reasoning_effort' in disabled.body, false);

    const clearTrue = transformRequestBody({ model: 'kimi-k2.5' }, baseConfig({ schema: 'toggle_thinking', toggleState: 'enabled', toggleClearThinking: true }), { source: 'moonshot' });
    assert.deepEqual(clearTrue.body.thinking, { type: 'enabled', clear_thinking: true });
});

test('custom body merge deep-merges JSON and rejects prototype pollution', () => {
    const merged = transformRequestBody({
        model: 'gpt-5',
        generationConfig: { temperature: 0.9, nested: { a: 1 } },
        list: [1, 2],
    }, baseConfig({
        schema: 'passthrough',
        bypassNativeReasoning: false,
        customBodyMergeText: JSON.stringify({
            generationConfig: { temperature: 0.2, nested: { b: 2 } },
            list: [9],
            newField: 'ok',
        }),
    }), { source: 'openai' });
    assert.equal(merged.body.generationConfig.temperature, 0.2);
    assert.deepEqual(merged.body.generationConfig.nested, { a: 1, b: 2 });
    assert.deepEqual(merged.body.list, [9]);
    assert.equal(merged.body.newField, 'ok');
    assert.ok(merged.applied.includes('customMerge'));

    const before = ({}).polluted;
    const polluted = transformRequestBody({ model: 'x' }, baseConfig({
        schema: 'passthrough',
        bypassNativeReasoning: false,
        customBodyMergeText: '{"__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted":"yes"}},"safe":1}',
    }), { source: 'openai' });
    assert.equal(({}).polluted, before);
    assert.equal(Object.prototype.polluted, undefined);
    assert.equal(polluted.body.safe, 1);
    assert.equal(Object.hasOwn(polluted.body, '__proto__'), false);
    assert.ok(polluted.warnings.some(line => line.includes('Rejected unsafe key')));
    assert.ok(!JSON.stringify(polluted.body).includes('polluted'));

    const nestedPollution = transformRequestBody({ model: 'x' }, baseConfig({
        schema: 'passthrough',
        bypassNativeReasoning: false,
        customBodyMergeText: '{"a":{"b":{"__proto__":{"polluted":"yes"},"ok":true}}}',
    }), { source: 'openai' });
    assert.equal(Object.prototype.polluted, undefined);
    assert.deepEqual(nestedPollution.body.a, { b: { ok: true } });
    assert.ok(nestedPollution.warnings.some(line => line.includes('Rejected unsafe key')));

    const invalid = transformRequestBody({ model: 'x' }, baseConfig({ schema: 'passthrough', bypassNativeReasoning: false, customBodyMergeText: '{not json' }), { source: 'openai' });
    assert.ok(invalid.warnings.some(line => line.includes('Custom body merge skipped')));
    assert.equal(invalid.body.model, 'x');
});

test('custom body exclude removes dot paths, array indices and rejects unsafe paths', () => {
    const result = transformRequestBody({
        temperature: 0.5,
        generationConfig: { topP: 1, topK: 40, nested: { keep: 1, drop: 2 } },
        choices: [{ a: 1 }, { b: 2 }],
    }, baseConfig({
        schema: 'passthrough',
        bypassNativeReasoning: false,
        customBodyExcludeText: 'temperature\ngenerationConfig.topP, generationConfig.nested.drop\nchoices[1]\n__proto__.polluted\nconstructor.prototype.x\n# comment\n- model',
    }), { source: 'openai' });
    assert.equal('temperature' in result.body, false);
    assert.equal('topP' in result.body.generationConfig, false);
    assert.equal(result.body.generationConfig.topK, 40);
    assert.deepEqual(result.body.generationConfig.nested, { keep: 1 });
    assert.deepEqual(result.body.choices, [{ a: 1 }]);
    assert.ok(result.applied.includes('exclude:temperature'));
    assert.ok(result.applied.includes('exclude:generationConfig.nested.drop'));
    assert.ok(result.applied.includes('exclude:choices[1]'));
    assert.ok(result.warnings.some(line => line.includes('Rejected custom body exclude path "__proto__.polluted"')));
    assert.ok(result.warnings.some(line => line.includes('Rejected custom body exclude path "constructor.prototype.x"')));
    assert.equal(Object.prototype.polluted, undefined);
});

test('parseDotPath / excludeDotPath / deepMergeSafe helpers', () => {
    assert.deepEqual(parseDotPath('a.b[0].c'), ['a', 'b', '0', 'c']);
    assert.deepEqual(parseDotPath('a.0.b'), ['a', '0', 'b']);
    assert.equal(parseDotPath('a..b'), null);
    assert.equal(parseDotPath('__proto__.x'), null);
    assert.equal(parseDotPath('a[abc]'), null);
    assert.deepEqual(parseExcludePaths('a\n\n#x\nb, c\n- d'), ['a', 'b', 'c', 'd']);

    const target = { a: { b: [1, 2, 3] } };
    assert.deepEqual(excludeDotPath(target, 'a.b[1]'), { ok: true });
    assert.deepEqual(target, { a: { b: [1, 3] } });
    assert.equal(excludeDotPath(target, 'a.missing').ok, false);
    assert.equal(excludeDotPath(target, '__proto__.x').reason, 'invalid');

    const mergeWarnings = [];
    const dest = { a: 1 };
    deepMergeSafe(dest, JSON.parse('{"__proto__":{"x":1},"b":{"c":2}}'), '', mergeWarnings);
    assert.deepEqual(dest, { a: 1, b: { c: 2 } });
    assert.equal(mergeWarnings.length, 1);
});

test('stripNativeReasoning reports removed fields and ignores absent ones', () => {
    assert.deepEqual(stripNativeReasoning({ reasoning_effort: 'high' }, 'openai'), ['reasoning_effort']);
    const body = { output_config: { effort: 'high' } };
    assert.deepEqual(stripNativeReasoning(body, 'claude'), ['output_config.effort']);
    // output_config is removed when empty
    assert.equal(body.output_config, undefined);
});

// ---------------------------------------------------------------------------
// Randomized property / invariant tests
// ---------------------------------------------------------------------------

function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
        a |= 0;
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function pick(rng, list) {
    return list[Math.floor(rng() * list.length)];
}

function randomConfig(rng) {
    const schema = pick(rng, REASONING_SCHEMA_IDS);
    const effort = pick(rng, EFFORT_VALUES);
    const customEffort = pick(rng, ['', '  high ', 'medium', 'ultra', 'xhigh']);
    const mergeMode = pick(rng, ['none', 'safe', 'pollute', 'invalid']);
    let customBodyMergeText = '';
    if (mergeMode === 'safe') {
        customBodyMergeText = JSON.stringify({ injected: { value: Math.floor(rng() * 100), flag: rng() < 0.5 }, tags: ['a', 'b'] });
    } else if (mergeMode === 'pollute') {
        customBodyMergeText = '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"safeMerge":1}';
    } else if (mergeMode === 'invalid') {
        customBodyMergeText = '{"broken": ';
    }
    const excludeMode = pick(rng, ['none', 'safe', 'unsafe']);
    let customBodyExcludeText = '';
    if (excludeMode === 'safe') customBodyExcludeText = 'model\ntemperature, generationConfig.topP';
    else if (excludeMode === 'unsafe') customBodyExcludeText = '__proto__.polluted\nconstructor.prototype.x\nmessages[0]';

    return {
        enabled: true,
        schema,
        bypassNativeReasoning: rng() < 0.6,
        effort,
        customEffort,
        budgetTokens: pick(rng, [0, 512, 1024, 2048, 4096, 8192, 16384, -10]),
        geminiMode: pick(rng, ['level', 'budget']),
        includeThoughts: rng() < 0.5,
        nestedUseMaxTokens: rng() < 0.5,
        nestedMaxTokens: pick(rng, [256, 2048, 8192]),
        nestedExclude: rng() < 0.5,
        anthropicDisplay: pick(rng, ['summarized', 'omitted', '']),
        autoBumpMaxTokens: rng() < 0.7,
        autoStripSampling: rng() < 0.7,
        toggleState: pick(rng, ['enabled', 'disabled']),
        toggleClearThinking: pick(rng, [null, true, false]),
        toggleAlsoSendEffort: rng() < 0.5,
        customBodyMergeText,
        customBodyExcludeText,
    };
}

function randomBody(rng, source) {
    const model = pick(rng, ['gpt-5', 'claude-sonnet-4-6', 'gemini-2.5-pro', 'deepseek-chat', 'glm-5.2', 'kimi-k2.5', 'mistral-large', 'grok-4']);
    const base = {
        model,
        temperature: pick(rng, [0.1, 0.7, 1]),
        top_p: pick(rng, [0.8, 0.95, 1]),
        messages: [{ role: 'user', content: 'hi' }],
    };
    if (source === 'claude') {
        base.max_tokens = pick(rng, [512, 1024, 4096, 8192, 16384]);
        base.top_k = pick(rng, [0, 40]);
        base.thinking = { type: 'enabled', budget_tokens: 1024 };
        if (rng() < 0.5) base.output_config = { effort: 'low' };
        if (rng() < 0.3) base.output_config = { format: { type: 'json_schema' } };
    } else if (source === 'makersuite' || source === 'vertexai') {
        delete base.model;
        delete base.messages;
        base.contents = [{ role: 'user', parts: [{ text: 'hi' }] }];
        base.generationConfig = { maxOutputTokens: pick(rng, [1024, 8192]), temperature: 0.7 };
        if (rng() < 0.6) base.generationConfig.thinkingConfig = { thinkingBudget: 1024, includeThoughts: true };
    } else if (source === 'deepseek' || source === 'zai' || source === 'moonshot') {
        base.thinking = { type: pick(rng, ['enabled', 'disabled']) };
        if (rng() < 0.5) base.reasoning_effort = 'low';
    } else if (source === 'openai' || source === 'xai') {
        base.reasoning_effort = pick(rng, ['low', 'medium', 'high']);
        base.max_tokens = pick(rng, [1024, 8192]);
    }
    return base;
}

test('property: random configs/bodies keep invariants and determinism', () => {
    const rng = mulberry32(0xC0FFEE);
    const sources = ['openai', 'claude', 'makersuite', 'vertexai', 'mistralai', 'deepseek', 'xai', 'zai', 'moonshot'];
    const iterations = 240;
    for (let i = 0; i < iterations; i++) {
        const source = sources[i % sources.length];
        const body = deepFreeze(randomBody(rng, source));
        const config = deepFreeze(randomConfig(rng));
        const snapshot = JSON.stringify(body);
        const resultA = transformRequestBody(body, config, { source, model: String(body.model || 'gemini-2.5-pro') });
        const resultB = transformRequestBody(body, config, { source, model: String(body.model || 'gemini-2.5-pro') });

        // 1. never mutates input
        assert.equal(JSON.stringify(body), snapshot, `input mutated at iteration ${i}`);
        // 2. deterministic
        assert.equal(JSON.stringify(resultA.body), JSON.stringify(resultB.body));
        assert.deepEqual(resultA.warnings, resultB.warnings);
        assert.deepEqual(resultA.applied, resultB.applied);
        // 3. return contract
        assert.ok(resultA.body && typeof resultA.body === 'object' && !Array.isArray(resultA.body));
        assert.ok(resultA.warnings.every(line => typeof line === 'string'));
        assert.ok(resultA.applied.every(line => typeof line === 'string'));
        // 4. no prototype pollution ever
        assert.equal(Object.prototype.polluted, undefined);
        assert.equal(Object.hasOwn(resultA.body, '__proto__'), false);

        // 5. schema-specific invariants (only when the schema survived normalization)
        const cfg = normalizeReasoningConfig(config);
        if (cfg.schema === 'anthropic_budget') {
            const thinking = resultA.body.thinking;
            assert.equal(thinking.type, 'enabled');
            assert.ok(Number.isInteger(thinking.budget_tokens) && thinking.budget_tokens >= 1024);
            if (cfg.autoBumpMaxTokens) {
                assert.ok(resultA.body.max_tokens > thinking.budget_tokens, `max_tokens must exceed budget at iteration ${i}`);
            }
            if (cfg.autoStripSampling) {
                assert.equal('temperature' in resultA.body, false);
                assert.equal('top_p' in resultA.body, false);
                assert.equal('top_k' in resultA.body, false);
            }
        }
        if (cfg.schema === 'anthropic_adaptive') {
            assert.equal(resultA.body.thinking.type, 'adaptive');
            if (cfg.autoStripSampling) {
                assert.equal('temperature' in resultA.body, false);
                assert.equal('top_p' in resultA.body, false);
                assert.equal('top_k' in resultA.body, false);
            }
        }
        if (cfg.schema === 'gemini_thinking') {
            const tc = resultA.body.generationConfig?.thinkingConfig;
            assert.ok(tc && typeof tc === 'object');
            assert.equal(typeof tc.includeThoughts, 'boolean');
            if (source === 'vertexai' && tc.thinkingBudget === 0) {
                assert.equal(tc.includeThoughts, false, `vertex budget 0 must force includeThoughts false at iteration ${i}`);
            }
        }
        if (cfg.schema === 'toggle_thinking') {
            assert.equal(resultA.body.thinking.type, cfg.toggleState);
            if (cfg.toggleClearThinking !== null) {
                assert.equal(resultA.body.thinking.clear_thinking, cfg.toggleClearThinking);
            }
        }
        if (cfg.schema === 'openai_effort') {
            assert.equal(typeof resultA.body.reasoning_effort, 'string');
            assert.ok(resultA.body.reasoning_effort.length > 0);
        }
        if (cfg.schema === 'nested_reasoning') {
            assert.ok(resultA.body.reasoning && typeof resultA.body.reasoning === 'object');
            const nested = resultA.body.reasoning;
            if (cfg.nestedUseMaxTokens && Number.isFinite(Number(cfg.nestedMaxTokens)) && Number(cfg.nestedMaxTokens) > 0) {
                assert.equal(typeof nested.max_tokens, 'number');
                assert.equal('effort' in nested, false, `nested max_tokens must not also emit effort at iteration ${i}`);
            } else {
                assert.equal(typeof nested.effort, 'string');
                assert.equal('max_tokens' in nested, false);
            }
        }
        // 6. exclude/merge step never leaves forbidden own keys
        const serialized = JSON.stringify(resultA.body);
        assert.equal(serialized.includes('"__proto__"'), false);
        assert.equal(serialized.includes('"constructor"'), false);
    }
});

test('Claude thinking warns when the payload ends with a trailing assistant prefill', () => {
    const trailing = [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Sure, here is' }];
    for (const schema of ['anthropic_budget', 'anthropic_adaptive']) {
        const result = transformRequestBody({
            model: 'claude-sonnet-4-6',
            max_tokens: 8192,
            messages: trailing,
        }, baseConfig({ schema, budgetTokens: 4096, effort: 'high' }), { source: 'claude' });
        assert.ok(
            result.warnings.some(line => line.includes('Claude thinking does not support trailing assistant prefill; consider disabling Assistant Prefill for this model.')),
            `${schema} must warn on trailing assistant prefill`,
        );
    }

    const normal = transformRequestBody({
        model: 'claude-sonnet-4-6',
        max_tokens: 8192,
        messages: [{ role: 'user', content: 'Hi' }],
    }, baseConfig({ schema: 'anthropic_budget', budgetTokens: 4096 }), { source: 'claude' });
    assert.equal(normal.warnings.some(line => line.includes('trailing assistant prefill')), false);

    const disabled = transformRequestBody({
        model: 'claude-sonnet-4-6',
        max_tokens: 8192,
        messages: trailing,
    }, baseConfig({ enabled: false, schema: 'anthropic_budget', budgetTokens: 4096 }), { source: 'claude' });
    assert.deepEqual(disabled.warnings, []);
});

test('property: Claude trailing prefill warning appears iff messages end with assistant', () => {
    const rng = mulberry32(0xCAFEBABE);
    for (let i = 0; i < 60; i++) {
        const endsAssistant = rng() < 0.5;
        const messages = [{ role: 'user', content: 'hello' }];
        if (endsAssistant) messages.push({ role: 'assistant', content: 'prefill' });
        const schema = pick(rng, ['anthropic_budget', 'anthropic_adaptive']);
        const result = transformRequestBody({ model: 'claude-sonnet-4-6', max_tokens: 8192, messages }, baseConfig({
            schema,
            budgetTokens: 1024,
            effort: pick(rng, ['low', 'medium', 'high']),
        }), { source: 'claude' });
        const warned = result.warnings.some(line => line.includes('Claude thinking does not support trailing assistant prefill'));
        assert.equal(warned, endsAssistant, `warning mismatch at iteration ${i}`);
    }
});

test('property: Gemini budget -1 and effort isolation invariants', () => {
    const rng = mulberry32(0x61E11);
    for (let i = 0; i < 80; i++) {
        const budget = pick(rng, [-1, 0, 1, 1024, 8192, 1000000]);
        const effort = pick(rng, EFFORT_VALUES);
        const cfg = baseConfig({ schema: 'gemini_thinking', geminiMode: 'budget', budgetTokens: budget, effort, customEffort: 'high', includeThoughts: true });
        const result = transformRequestBody({ contents: [] }, cfg, { source: pick(rng, ['makersuite', 'vertexai']) });
        assert.equal(result.body.generationConfig.thinkingConfig.thinkingBudget, budget, 'budget mode must emit budgetTokens verbatim');
    }
});

test('property: disabled configs are identity for random bodies', () => {
    const rng = mulberry32(0xBADF00D);
    const sources = ['openai', 'claude', 'makersuite', 'vertexai', 'mistralai', 'deepseek', 'xai', 'zai', 'moonshot'];
    for (let i = 0; i < 60; i++) {
        const source = sources[i % sources.length];
        const body = deepFreeze(randomBody(rng, source));
        const config = { ...randomConfig(rng), enabled: false };
        const hasCustom = Boolean(config.customBodyMergeText.trim() || config.customBodyExcludeText.trim());
        const result = transformRequestBody(body, config, { source });
        if (!hasCustom) {
            assert.deepEqual(result.body, body);
            assert.deepEqual(result.applied, []);
            assert.deepEqual(result.warnings, []);
        } else {
            // Disabled config still applies explicit custom body merge/exclude
            // operations, but never reasoning schemas or native stripping.
            assert.ok(result.applied.every(entry => entry === 'customMerge' || entry.startsWith('exclude:')));
            assert.equal(result.applied.some(entry => entry.startsWith('schema:') || entry.startsWith('strip:')), false);
        }
    }
});

test('Fix #5: auto-adapts gemini_thinking on google_interactions and openai_effort on openai_responses', () => {
    // gemini_thinking (level mode) -> generation_config.thinking_level + thinking_summaries, no camelCase generationConfig
    const levelCases = [
        { effort: 'none', includeThoughts: false, expectedLevel: 'none', expectedSummaries: 'none' },
        { effort: 'minimal', includeThoughts: true, expectedLevel: 'low', expectedSummaries: 'auto' },
        { effort: 'low', includeThoughts: true, expectedLevel: 'low', expectedSummaries: 'auto' },
        { effort: 'medium', includeThoughts: false, expectedLevel: 'medium', expectedSummaries: 'none' },
        { effort: 'high', includeThoughts: true, expectedLevel: 'high', expectedSummaries: 'auto' },
        { effort: 'xhigh', includeThoughts: true, expectedLevel: 'xhigh', expectedSummaries: 'auto' },
        { effort: 'max', includeThoughts: true, expectedLevel: 'xhigh', expectedSummaries: 'auto' },
    ];
    for (const tc of levelCases) {
        const res = transformRequestBody(
            { input: 'hi', generation_config: { temperature: 0.3 } },
            baseConfig({
                schema: 'gemini_thinking',
                geminiMode: 'level',
                effort: tc.effort,
                includeThoughts: tc.includeThoughts,
                customBodyMergeText: '{"store":false}',
                customBodyExcludeText: 'generation_config.temperature',
            }),
            { source: 'makersuite', wireProtocol: 'google_interactions' },
        );
        assert.equal(Object.hasOwn(res.body, 'generationConfig'), false, `must never emit camelCase generationConfig for ${tc.effort}`);
        assert.equal(res.body.generation_config.thinking_level, tc.expectedLevel);
        assert.equal(res.body.generation_config.thinking_summaries, tc.expectedSummaries);
        assert.equal(res.body.store, false, 'customBodyMergeText must still run');
        assert.equal(Object.hasOwn(res.body.generation_config, 'temperature'), false, 'customBodyExcludeText must still run');
        assert.ok(res.warnings.some(w => w.includes('Auto-adapted') && w.includes('google_interactions')));
    }

    // gemini_thinking (budget mode) -> bucketed thinking_level + thinking_summaries
    const budgetCases = [
        [-1, 'none'],
        [0, 'none'],
        [512, 'low'],
        [2048, 'medium'],
        [8192, 'high'],
        [32768, 'xhigh'],
    ];
    for (const [budget, expectedLevel] of budgetCases) {
        const res = transformRequestBody(
            { input: 'hi' },
            baseConfig({ schema: 'gemini_thinking', geminiMode: 'budget', budgetTokens: budget, includeThoughts: true }),
            { source: 'makersuite', wireProtocol: 'google_interactions' },
        );
        assert.equal(Object.hasOwn(res.body, 'generationConfig'), false);
        assert.equal(res.body.generation_config.thinking_level, expectedLevel);
        assert.equal(res.body.generation_config.thinking_summaries, 'auto');
        assert.ok(res.warnings.some(w => w.includes('Auto-adapted')));
    }

    // openai_effort on openai_responses -> reasoning: { ...existing, effort }, never top-level reasoning_effort
    const resp = transformRequestBody(
        { input: 'hi', reasoning: { summary: 'concise' }, reasoning_effort: 'low', temperature: 0.4 },
        baseConfig({
            schema: 'openai_effort',
            effort: 'high',
            bypassNativeReasoning: false,
            customBodyMergeText: '{"reasoning":{"summary":"detailed"}}',
            customBodyExcludeText: 'temperature',
        }),
        { source: 'openai', wireProtocol: 'openai_responses' },
    );
    assert.equal(Object.hasOwn(resp.body, 'reasoning_effort'), false, 'must never emit top-level reasoning_effort on openai_responses');
    assert.deepEqual(resp.body.reasoning, { effort: 'high', summary: 'detailed' });
    assert.equal(Object.hasOwn(resp.body, 'temperature'), false);
    assert.ok(resp.warnings.some(w => w.includes('Auto-adapted') && w.includes('openai_responses')));

    // Preserve existing reasoning.summary when customBodyMergeText doesn't override it.
    const respPreserve = transformRequestBody(
        { input: 'hi', reasoning: { summary: 'auto' } },
        baseConfig({ schema: 'openai_effort', effort: 'xhigh', bypassNativeReasoning: false }),
        { source: 'openai', wireProtocol: 'openai_responses' },
    );
    assert.deepEqual(respPreserve.body.reasoning, { summary: 'auto', effort: 'xhigh' });
});
