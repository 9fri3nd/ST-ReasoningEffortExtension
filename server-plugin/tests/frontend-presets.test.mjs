import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const EXT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../public/scripts/extensions/third-party/cc-reasoning-endpoints');

const presets = await import(`file://${path.join(EXT_DIR, 'presets.js').replace(/\\/g, '/')}`);
const {
    SUPPORTED_SOURCE_IDS,
    SUPPORTED_SOURCES,
    REASONING_SCHEMAS,
    REASONING_SCHEMA_IDS,
    WIRE_PROTOCOLS,
    WIRE_PROTOCOL_IDS,
    DEFAULT_PROTOCOL,
    PROTOCOL_FIELDS,
    QUICK_PRESETS,
    EFFORT_VALUES,
    DEFAULT_REASONING,
    DEFAULT_ENDPOINT,
    createDefaultSettings,
    createDefaultSourceConfig,
    createDefaultReasoningConfig,
    createDefaultProtocolConfig,
    normalizeSettings,
    normalizeSourceConfig,
    normalizeReasoningConfig,
    normalizeEndpointConfig,
    normalizeEndpointPreset,
    normalizeProtocolConfig,
    normalizeModelRule,
    resolveEffectiveConfig,
    matchesModelRule,
    getQuickPreset,
    validateReasoningConfig,
    validateEndpointConfig,
    validateProtocolConfig,
    validateModelRule,
    validateSettings,
    isValidHttpUrl,
    containsHeaderInjection,
    isValidHeaderName,
    sanitizePartialReasoning,
    sanitizePartialEndpoint,
    sanitizePartialProtocol,
    isSupportedSource,
    getSupportedSource,
    isPlainObject,
    MAX_MODEL_RULE_PATTERN_LENGTH,
    NESTED_QUANTIFIER_RE,
    scrubEndpointSecrets,
    scrubUrlSecrets,
    scrubCustomHeadersText,
    isSensitiveHeaderName,
} = presets;

const REASONING_KEYS = [
    'enabled', 'schema', 'bypassNativeReasoning', 'effort', 'customEffort', 'budgetTokens', 'geminiMode',
    'includeThoughts', 'nestedUseMaxTokens', 'nestedMaxTokens', 'nestedExclude', 'anthropicDisplay',
    'autoBumpMaxTokens', 'autoStripSampling', 'toggleState', 'toggleClearThinking', 'toggleAlsoSendEffort',
    'customBodyMergeText', 'customBodyExcludeText', 'responsesSummary', 'interactionsSummaries',
];
const ENDPOINT_KEYS = [
    'enabled', 'baseUrl', 'pathMode', 'authMode', 'customKey', 'authPlacement', 'customHeaderName',
    'customHeadersText', 'selectedPresetId', 'presets',
];
const PROTOCOL_KEYS = [...PROTOCOL_FIELDS];

test('SUPPORTED_SOURCES matches the exact 9-source contract', () => {
    assert.deepEqual([...SUPPORTED_SOURCE_IDS], ['openai', 'claude', 'makersuite', 'vertexai', 'mistralai', 'deepseek', 'xai', 'zai', 'moonshot']);
    assert.equal(SUPPORTED_SOURCES.length, 9);
    for (const source of SUPPORTED_SOURCES) {
        assert.equal(typeof source.id, 'string');
        assert.equal(isSupportedSource(source.id), true);
        assert.equal(getSupportedSource(source.id).label, source.label);
        assert.ok(source.label.length > 0);
        assert.ok(source.defaultUrl.startsWith('https://'));
        assert.ok(REASONING_SCHEMA_IDS.includes(source.defaultSchema), `${source.id} defaultSchema valid`);
        assert.ok(typeof source.notes === 'string' && source.notes.length > 0);
    }
    assert.equal(isSupportedSource('openrouter'), false);
    assert.equal(getSupportedSource('openrouter'), undefined);
});

test('REASONING_SCHEMAS exposes all nine schemas with labels and descriptions', () => {
    assert.deepEqual(REASONING_SCHEMA_IDS, [
        'passthrough', 'openai_effort', 'nested_reasoning', 'anthropic_budget', 'anthropic_adaptive',
        'gemini_thinking', 'toggle_thinking', 'responses_reasoning', 'interactions_thinking',
    ]);
    assert.equal(REASONING_SCHEMAS.length, 9);
    assert.deepEqual(REASONING_SCHEMAS.map(schema => schema.id), REASONING_SCHEMA_IDS);
    for (const schema of REASONING_SCHEMAS) {
        assert.ok(schema.label.length > 0);
        assert.ok(schema.description.length > 0);
    }
});

test('WIRE_PROTOCOLS exposes the exact eight protocol contract entries', () => {
    assert.deepEqual([...WIRE_PROTOCOL_IDS], [
        'native', 'openai_chat', 'openai_responses', 'anthropic_messages',
        'gemini_generate', 'vertex_generate', 'google_interactions', 'mistral_conversations',
    ]);
    assert.equal(WIRE_PROTOCOLS.length, 8);
    for (const protocol of WIRE_PROTOCOLS) {
        assert.equal(typeof protocol.id, 'string');
        assert.ok(protocol.label.length > 0);
        assert.ok(protocol.pathHint.length > 0);
        assert.ok(protocol.description.length > 0);
        assert.deepEqual(Object.keys(protocol).sort(), ['description', 'id', 'label', 'pathHint']);
    }
    assert.deepEqual(PROTOCOL_KEYS, [
        'mode', 'reasoningDelivery', 'responsesSummary', 'responsesVerbosity', 'responsesStore',
        'responsesWebSearch', 'interactionsTarget', 'interactionsApiVersion', 'interactionsApiRevision',
        'interactionsStore', 'interactionsThinkingSummaries', 'interactionsGoogleSearch',
        'anthropicVersion', 'anthropicBeta', 'geminiApiVersion', 'vertexRegion', 'vertexProjectId',
        'mistralStore', 'mistralWebSearch',
    ]);
    assert.deepEqual({ ...DEFAULT_PROTOCOL }, normalizeProtocolConfig(DEFAULT_PROTOCOL));
    assert.deepEqual(createDefaultProtocolConfig(), { ...DEFAULT_PROTOCOL });
    assert.equal(DEFAULT_PROTOCOL.mode, 'native');
    assert.equal(DEFAULT_PROTOCOL.anthropicVersion, '2023-06-01');
    assert.equal(DEFAULT_PROTOCOL.interactionsApiVersion, 'v1beta');
    assert.equal(validateProtocolConfig(DEFAULT_PROTOCOL).ok, true);
    assert.equal(validateProtocolConfig({ mode: 'bogus' }).ok, false);
    assert.equal(validateProtocolConfig({ reasoningDelivery: 'bogus' }).ok, false);
    assert.equal(validateProtocolConfig({ anthropicVersion: 'v1\r\nX: 1' }).ok, false);
    assert.deepEqual(sanitizePartialProtocol({ mode: 'openai_responses', responsesStore: true }), { mode: 'openai_responses', responsesStore: true });
    assert.equal(sanitizePartialProtocol({ bogus: 1 }), null);
    // Header-injection / path traversal attempts fall back to safe defaults.
    const sanitized = normalizeProtocolConfig({ mode: 'openai_responses', anthropicVersion: 'bad\r\nvalue', vertexProjectId: '../../etc', vertexRegion: 'us east' });
    assert.equal(sanitized.mode, 'openai_responses');
    assert.equal(sanitized.anthropicVersion, '2023-06-01');
    assert.equal(sanitized.vertexProjectId, '');
    assert.equal(sanitized.vertexRegion, '');
});

test('QUICK_PRESETS only target supported sources and merge into valid reasoning configs', () => {
    assert.ok(QUICK_PRESETS.length >= 6);
    const seen = new Set();
    for (const preset of QUICK_PRESETS) {
        assert.equal(seen.has(preset.id), false, `duplicate preset id ${preset.id}`);
        seen.add(preset.id);
        assert.ok(preset.label.length > 0);
        assert.ok(Array.isArray(preset.sources) && preset.sources.length > 0);
        for (const sourceId of preset.sources) {
            assert.equal(isSupportedSource(sourceId), true, `${preset.id} has unsupported source ${sourceId}`);
            assert.ok(getQuickPreset(preset.id, sourceId), `${preset.id} resolves for ${sourceId}`);
            const merged = normalizeReasoningConfig({ ...preset.reasoning, enabled: true }, sourceId);
            const validation = validateReasoningConfig(merged);
            assert.equal(validation.ok, true, `${preset.id}/${sourceId}: ${validation.errors.join('; ')}`);
            assert.equal(merged.enabled, true);
        }
        const nonApplicable = SUPPORTED_SOURCE_IDS.find(sourceId => !preset.sources.includes(sourceId));
        if (nonApplicable) {
            assert.equal(getQuickPreset(preset.id, nonApplicable), null);
        }
    }
    assert.equal(getQuickPreset('does-not-exist', 'openai'), null);
    assert.equal(getQuickPreset('claude-adaptive-high', 'openai'), null);
    assert.ok(getQuickPreset('claude-adaptive-high', 'claude'));
});

test('default settings match the shared settings shape exactly', () => {
    const settings = createDefaultSettings();
    assert.deepEqual(Object.keys(settings).sort(), ['debugLog', 'followActiveSource', 'showInlineStrip', 'sources', 'version']);
    assert.equal(settings.version, 1);
    assert.equal(settings.followActiveSource, true);
    assert.equal(settings.showInlineStrip, true);
    assert.equal(settings.debugLog, false);
    assert.deepEqual(Object.keys(settings.sources).sort(), [...SUPPORTED_SOURCE_IDS].sort());

    for (const sourceId of SUPPORTED_SOURCE_IDS) {
        const source = settings.sources[sourceId];
        assert.deepEqual(Object.keys(source).sort(), ['endpoint', 'modelRules', 'protocol', 'reasoning']);
        assert.deepEqual(Object.keys(source.reasoning), REASONING_KEYS);
        assert.deepEqual(Object.keys(source.endpoint), ENDPOINT_KEYS);
        assert.deepEqual(Object.keys(source.protocol), PROTOCOL_KEYS);
        assert.deepEqual({ ...source.protocol }, { ...DEFAULT_PROTOCOL });
        assert.deepEqual(source.modelRules, []);
        assert.equal(source.reasoning.enabled, false);
        assert.equal(source.reasoning.schema, getSupportedSource(sourceId).defaultSchema);
        assert.equal(source.reasoning.bypassNativeReasoning, true);
        assert.equal(source.reasoning.effort, 'medium');
        assert.equal(source.reasoning.budgetTokens, 8192);
        assert.equal(source.reasoning.geminiMode, 'level');
        assert.equal(source.reasoning.includeThoughts, true);
        assert.equal(source.reasoning.nestedUseMaxTokens, false);
        assert.equal(source.reasoning.nestedMaxTokens, 8192);
        assert.equal(source.reasoning.nestedExclude, false);
        assert.equal(source.reasoning.anthropicDisplay, 'summarized');
        assert.equal(source.reasoning.autoBumpMaxTokens, true);
        assert.equal(source.reasoning.autoStripSampling, true);
        assert.equal(source.reasoning.toggleState, 'enabled');
        assert.equal(source.reasoning.toggleClearThinking, null);
        assert.equal(source.reasoning.toggleAlsoSendEffort, false);
        assert.equal(source.reasoning.customBodyMergeText, '');
        assert.equal(source.reasoning.customBodyExcludeText, '');
        assert.equal(source.endpoint.enabled, false);
        assert.equal(source.endpoint.baseUrl, '');
        assert.equal(source.endpoint.pathMode, 'append');
        assert.equal(source.endpoint.authMode, 'vault');
        assert.equal(source.endpoint.customKey, '');
        assert.equal(source.endpoint.authPlacement, 'auto');
        assert.equal(source.endpoint.customHeaderName, '');
        assert.equal(source.endpoint.customHeadersText, '');
        assert.equal(source.endpoint.selectedPresetId, '');
        assert.deepEqual(source.endpoint.presets, []);
    }
    assert.deepEqual(normalizeReasoningConfig(DEFAULT_REASONING), { ...DEFAULT_REASONING });
    assert.deepEqual(normalizeEndpointConfig(DEFAULT_ENDPOINT), { ...DEFAULT_ENDPOINT });
    assert.deepEqual(normalizeProtocolConfig(DEFAULT_PROTOCOL), { ...DEFAULT_PROTOCOL });
});

test('normalizeSettings migrates legacy/partial/corrupt input safely and is idempotent', () => {
    assert.deepEqual(normalizeSettings(null), createDefaultSettings());
    assert.deepEqual(normalizeSettings(undefined), createDefaultSettings());
    assert.deepEqual(normalizeSettings('garbage'), createDefaultSettings());

    const legacy = {
        version: 0,
        followActiveSource: false,
        showInlineStrip: 1,
        sources: {
            openai: {
                reasoning: { enabled: true, schema: 'bogus', effort: 'bogus', budgetTokens: -100, toggleClearThinking: 'nope' },
                endpoint: { enabled: true, baseUrl: '  https://custom.example.com/v1  ', pathMode: 'nope', authMode: 'nope', presets: [{ id: 'p1', name: ' P1 ', baseUrl: 'https://gw.example.com', authMode: 'custom', customKey: 'k' }, 'junk'] },
                modelRules: [{ pattern: 'gpt-*', mode: 'wildcard', reasoning: { effort: 'high' } }, { pattern: '' }, 'junk'],
            },
            unknown_source: { reasoning: { enabled: true } },
        },
    };
    const normalized = normalizeSettings(legacy);
    assert.equal(normalized.version, 1);
    assert.equal(normalized.followActiveSource, false);
    assert.equal(normalized.showInlineStrip, true);
    assert.equal(Object.hasOwn(normalized.sources, 'unknown_source'), false);
    assert.equal(normalized.sources.openai.reasoning.enabled, true);
    assert.equal(normalized.sources.openai.reasoning.schema, 'openai_effort'); // invalid -> source default
    assert.equal(normalized.sources.openai.reasoning.effort, 'medium');
    assert.equal(normalized.sources.openai.reasoning.budgetTokens, -1);
    assert.equal(normalized.sources.openai.reasoning.toggleClearThinking, null);
    assert.equal(normalized.sources.openai.endpoint.baseUrl, 'https://custom.example.com/v1');
    assert.equal(normalized.sources.openai.endpoint.pathMode, 'append');
    assert.equal(normalized.sources.openai.endpoint.authMode, 'vault');
    assert.equal(normalized.sources.openai.endpoint.presets.length, 1);
    assert.equal(normalized.sources.openai.endpoint.presets[0].name, 'P1');
    assert.equal(normalized.sources.openai.endpoint.presets[0].baseUrl, 'https://gw.example.com');
    assert.equal(normalized.sources.openai.endpoint.presets[0].customKey, 'k');
    assert.equal(normalized.sources.openai.modelRules.length, 1);
    assert.equal(normalized.sources.openai.modelRules[0].pattern, 'gpt-*');
    assert.equal(normalized.sources.openai.modelRules[0].reasoning.effort, 'high');
    assert.equal(normalized.sources.claude.reasoning.schema, 'anthropic_budget');
    // selectedPresetId that references a missing preset is cleared.
    assert.equal(normalized.sources.openai.endpoint.selectedPresetId, '');
    // Idempotent.
    assert.deepEqual(normalizeSettings(normalized), normalized);
});

test('resolveEffectiveConfig merges matching model rules in order across all 9 sources', () => {
    const settings = createDefaultSettings();
    settings.sources.openai.reasoning.enabled = true;
    settings.sources.openai.reasoning.effort = 'low';
    settings.sources.openai.endpoint.enabled = true;
    settings.sources.openai.endpoint.baseUrl = 'https://api.example.com/v1';
    settings.sources.openai.modelRules = [
        { id: 'r1', pattern: 'gpt-5*', mode: 'wildcard', enabled: true, reasoning: { effort: 'high' }, endpoint: { customHeadersText: 'X-A: 1' } },
        { id: 'r2', pattern: 'gpt-5.4', mode: 'prefix', enabled: true, reasoning: { budgetTokens: 4096, schema: 'nested_reasoning' }, endpoint: { customKey: 'rule-key' } },
        { id: 'r3', pattern: '^o[34]', mode: 'regex', enabled: true, reasoning: { effort: 'max' } },
        { id: 'r4', pattern: 'gpt-5.4-mini', mode: 'exact', enabled: true, reasoning: { effort: 'none' } },
        { id: 'r5', pattern: '*', mode: 'wildcard', enabled: false, reasoning: { effort: 'none' } },
        { id: 'r6', pattern: 'claude-*', mode: 'wildcard', enabled: true, reasoning: { effort: 'max' } },
    ];

    const gpt54pro = resolveEffectiveConfig(settings, 'openai', 'gpt-5.4-pro');
    assert.equal(gpt54pro.reasoning.enabled, true);
    assert.equal(gpt54pro.reasoning.effort, 'high');
    assert.equal(gpt54pro.reasoning.schema, 'nested_reasoning');
    assert.equal(gpt54pro.reasoning.budgetTokens, 4096);
    assert.equal(gpt54pro.endpoint.baseUrl, 'https://api.example.com/v1');
    assert.equal(gpt54pro.endpoint.customHeadersText, 'X-A: 1');
    assert.equal(gpt54pro.endpoint.customKey, 'rule-key');
    assert.deepEqual(gpt54pro.matchedRuleIds, ['r1', 'r2']);

    const gpt54mini = resolveEffectiveConfig(settings, 'openai', 'GPT-5.4-MINI');
    assert.equal(gpt54mini.reasoning.effort, 'none'); // exact rule wins last
    assert.deepEqual(gpt54mini.matchedRuleIds, ['r1', 'r2', 'r4']);

    const o3 = resolveEffectiveConfig(settings, 'openai', 'o3-mini');
    assert.equal(o3.reasoning.effort, 'max');
    assert.deepEqual(o3.matchedRuleIds, ['r3']);

    const other = resolveEffectiveConfig(settings, 'openai', 'some-other-model');
    assert.equal(other.reasoning.effort, 'low');
    assert.deepEqual(other.matchedRuleIds, []);

    // Rules on another source do not leak across sources.
    const claude = resolveEffectiveConfig(settings, 'claude', 'claude-sonnet-4-6');
    assert.deepEqual(claude.matchedRuleIds, []);
    assert.equal(claude.reasoning.enabled, false);
    assert.equal(claude.reasoning.schema, 'anthropic_budget');

    assert.equal(resolveEffectiveConfig(settings, 'openrouter', 'x'), null);
    assert.equal(resolveEffectiveConfig(settings, 'nope', 'x'), null);
});

test('matchesModelRule handles wildcard/exact/prefix/regex/invalid/disabled', () => {
    assert.equal(matchesModelRule({ enabled: true, mode: 'wildcard', pattern: 'gpt-*' }, 'gpt-5'), true);
    assert.equal(matchesModelRule({ enabled: true, mode: 'wildcard', pattern: 'gpt-*' }, 'o3'), false);
    assert.equal(matchesModelRule({ enabled: true, mode: 'wildcard', pattern: 'gpt-5.4' }, 'gptX5.4'), false, 'dots are escaped');
    assert.equal(matchesModelRule({ enabled: true, mode: 'exact', pattern: 'GPT-5' }, 'gpt-5'), true);
    assert.equal(matchesModelRule({ enabled: true, mode: 'exact', pattern: 'gpt-5' }, 'gpt-5.1'), false);
    assert.equal(matchesModelRule({ enabled: true, mode: 'prefix', pattern: 'claude-' }, 'claude-opus-4-6'), true);
    assert.equal(matchesModelRule({ enabled: true, mode: 'regex', pattern: '^gemini-2\\.5-(pro|flash)$' }, 'gemini-2.5-pro'), true);
    assert.equal(matchesModelRule({ enabled: true, mode: 'regex', pattern: '[' }, 'anything'), false, 'invalid regex never throws');
    assert.equal(matchesModelRule({ enabled: false, mode: 'wildcard', pattern: '*' }, 'anything'), false);
    assert.equal(matchesModelRule({ enabled: true, mode: 'wildcard', pattern: '' }, 'anything'), false);
    assert.equal(matchesModelRule({ enabled: true, mode: 'wildcard', pattern: '*' }, ''), false);
});

test('validation helpers catch invalid configs', () => {
    assert.equal(isValidHttpUrl('https://example.com/v1'), true);
    assert.equal(isValidHttpUrl('http://127.0.0.1:8080'), true);
    assert.equal(isValidHttpUrl('ftp://example.com'), false);
    assert.equal(isValidHttpUrl('not a url'), false);
    assert.equal(containsHeaderInjection('a\r\nb'), true);
    assert.equal(containsHeaderInjection('safe'), false);
    assert.equal(isValidHeaderName('X-Test_1'), true);
    assert.equal(isValidHeaderName('Bad Header'), false);
    assert.equal(isValidHeaderName(''), false);
    assert.equal(isPlainObject({}), true);
    assert.equal(isPlainObject([]), false);
    assert.equal(isPlainObject(null), false);

    assert.equal(validateReasoningConfig({ schema: 'openai_effort', effort: 'high' }).ok, true);
    assert.equal(validateReasoningConfig({ schema: 'bad' }).ok, false);
    assert.equal(validateReasoningConfig({ effort: 'bad' }).ok, false);
    assert.equal(validateReasoningConfig({ effort: 'custom', customEffort: '' }).ok, true, 'custom effort without value is allowed while disabled/unconfigured');
    assert.equal(validateReasoningConfig({ enabled: true, schema: 'openai_effort', effort: 'custom', customEffort: '' }).ok, false);
    assert.equal(validateReasoningConfig({ enabled: true, schema: 'passthrough', effort: 'custom', customEffort: '' }).ok, true);
    assert.equal(validateReasoningConfig({ budgetTokens: -1 }).ok, true, 'Gemini dynamic budget -1 is valid');
    assert.equal(validateReasoningConfig({ budgetTokens: -2 }).ok, false);
    assert.equal(validateReasoningConfig({ budgetTokens: 1000001 }).ok, false);
    assert.equal(validateReasoningConfig({ nestedMaxTokens: 0 }).ok, false);
    assert.equal(validateReasoningConfig({ customBodyMergeText: '{bad' }).ok, false);
    assert.equal(validateReasoningConfig({ customBodyMergeText: '[]' }).ok, false);
    assert.equal(validateReasoningConfig({ customBodyMergeText: '{"a":1}' }).ok, true);
    assert.equal(validateReasoningConfig(null).ok, false);

    assert.equal(validateEndpointConfig({ enabled: false }).ok, true);
    assert.equal(validateEndpointConfig({ enabled: true, baseUrl: '' }).ok, false);
    assert.equal(validateEndpointConfig({ enabled: true, baseUrl: 'ftp://x' }).ok, false);
    assert.equal(validateEndpointConfig({ enabled: true, baseUrl: 'https://x.test/v1\r\nX: 1' }).ok, false);
    assert.equal(validateEndpointConfig({ enabled: true, baseUrl: 'https://x.test/v1', authMode: 'custom', customKey: 'k' }).ok, true);
    assert.equal(validateEndpointConfig({ enabled: true, baseUrl: 'https://x.test/v1', authMode: 'custom', customKey: '' }).ok, false);
    assert.equal(validateEndpointConfig({ enabled: true, baseUrl: 'https://x.test/v1', authMode: 'custom', customKey: 'k', authPlacement: 'custom-header', customHeaderName: 'Bad Header' }).ok, false);
    assert.equal(validateEndpointConfig({ enabled: true, baseUrl: 'https://x.test/v1', authMode: 'custom', customKey: 'k', authPlacement: 'custom-header', customHeaderName: 'X-Key' }).ok, true);
    assert.equal(validateEndpointConfig({ enabled: true, baseUrl: 'https://x.test/v1', authMode: 'none', customHeadersText: '{"X-Bad":"a\\r\\nInjected: 1"}' }).ok, false);
    assert.equal(validateEndpointConfig({ enabled: true, baseUrl: 'https://x.test/v1', authMode: 'none', customHeadersText: 'X-Good: fine' }).ok, true);
    assert.equal(validateEndpointConfig({ enabled: true, baseUrl: 'https://x.test/v1', authMode: 'none', customHeadersText: 'not-a-header' }).ok, false);
    assert.equal(validateEndpointConfig({ enabled: true, baseUrl: 'https://x.test/v1', authMode: 'bogus' }).ok, false);

    assert.equal(validateModelRule({ pattern: 'gpt-*', mode: 'wildcard' }).ok, true);
    assert.equal(validateModelRule({ pattern: '' }).ok, false);
    assert.equal(validateModelRule({ pattern: 'x', mode: 'bogus' }).ok, false);
    assert.equal(validateModelRule({ pattern: '[', mode: 'regex' }).ok, false);
    assert.equal(validateModelRule({ pattern: 'x', reasoning: { schema: 'bogus' } }).ok, false);

    const settings = createDefaultSettings();
    assert.equal(validateSettings(settings).ok, true);
    const broken = createDefaultSettings();
    broken.sources.openai.endpoint = { ...broken.sources.openai.endpoint, enabled: true, baseUrl: '' };
    assert.equal(validateSettings(broken).ok, false);
    assert.equal(validateSettings(null).ok, false);
    assert.equal(validateSettings({ version: 99, sources: {} }).ok, false);
});

test('normalizeModelRule / presets / partial sanitizers preserve configured data', () => {
    const rule = normalizeModelRule({ pattern: '  gpt-*  ', mode: 'wildcard', reasoning: { effort: 'high', bogusField: 1 }, endpoint: { baseUrl: 'https://x.test/v1' } });
    assert.ok(rule.id.startsWith('rule-'));
    assert.equal(rule.name, 'gpt-*');
    assert.equal(rule.pattern, 'gpt-*');
    assert.equal(rule.mode, 'wildcard');
    assert.equal(rule.matchType, 'wildcard');
    assert.equal(rule.enabled, true);
    assert.equal(rule.overrideReasoning, true);
    assert.equal(rule.overrideEndpoint, true);
    assert.deepEqual(rule.reasoning, { effort: 'high' });
    assert.deepEqual(rule.endpoint, { baseUrl: 'https://x.test/v1' });
    assert.equal(normalizeModelRule({ pattern: '' }), null);
    assert.equal(normalizeModelRule(null), null);

    // ui.js-shaped rules use matchType instead of mode.
    const uiRule = normalizeModelRule({ pattern: 'claude-sonnet-4-6', matchType: 'exact', name: 'Claude' });
    assert.equal(uiRule.mode, 'exact');
    assert.equal(uiRule.matchType, 'exact');
    assert.equal(matchesModelRule(uiRule, 'claude-sonnet-4-6'), true);
    assert.equal(matchesModelRule(uiRule, 'claude-sonnet-4-6-extra'), false);
    const uiRegex = normalizeModelRule({ pattern: '^claude-.*-4-6$', matchType: 'regex' });
    assert.equal(uiRegex.mode, 'regex');
    assert.equal(matchesModelRule(uiRegex, 'claude-sonnet-4-6'), true);
    assert.equal(validateModelRule({ pattern: 'x', matchType: 'regex' }).ok, true);
    assert.equal(validateModelRule({ pattern: '[', matchType: 'regex' }).ok, false);

    // UI-style rule metadata (name + override flags) survives normalization.
    const namedRule = normalizeModelRule({ id: 'r1', name: ' Fast GPT ', pattern: 'gpt-5*', mode: 'wildcard', overrideReasoning: true, overrideEndpoint: false, reasoning: { enabled: true, effort: 'high' }, endpoint: { baseUrl: 'https://ignored.test/v1' } });
    assert.equal(namedRule.name, 'Fast GPT');
    assert.equal(namedRule.overrideReasoning, true);
    assert.equal(namedRule.overrideEndpoint, false);
    assert.deepEqual(namedRule.reasoning, { enabled: true, effort: 'high' });

    // overrideEndpoint: false prevents endpoint fields from applying even if stored.
    const settings = createDefaultSettings();
    settings.sources.openai.modelRules = [namedRule];
    const effective = resolveEffectiveConfig(settings, 'openai', 'gpt-5');
    assert.equal(effective.reasoning.enabled, true);
    assert.equal(effective.reasoning.effort, 'high');
    assert.equal(effective.endpoint.baseUrl, '');
    assert.equal(effective.endpoint.enabled, false);

    const preset = normalizeEndpointPreset({ id: 'p1', name: 'My GW', baseUrl: 'https://gw.test/v1', authMode: 'custom', customKey: 'k', enabled: true });
    assert.equal(preset.id, 'p1');
    assert.equal(preset.name, 'My GW');
    assert.equal(preset.baseUrl, 'https://gw.test/v1');
    assert.equal(preset.authMode, 'custom');
    assert.equal(preset.customKey, 'k');
    assert.equal('enabled' in preset, false);
    assert.equal('endpoint' in preset, false);

    // Nested legacy shape also normalizes to flat fields.
    const flatFromNested = normalizeEndpointPreset({ id: 'p2', name: 'Nested', endpoint: { baseUrl: 'https://nested.test/v1', pathMode: 'exact', authMode: 'none' } });
    assert.equal(flatFromNested.baseUrl, 'https://nested.test/v1');
    assert.equal(flatFromNested.pathMode, 'exact');
    assert.equal(flatFromNested.authMode, 'none');
    assert.equal(flatFromNested.endpoint, undefined);

    const endpoint = normalizeEndpointConfig({
        enabled: true,
        baseUrl: 'https://gw.test/v1',
        selectedPresetId: 'p1',
        presets: [preset, preset, null],
    });
    assert.equal(endpoint.presets.length, 1);
    assert.equal(endpoint.selectedPresetId, 'p1');

    assert.deepEqual(sanitizePartialReasoning({ effort: 'high', schema: 'openai_effort' }), { schema: 'openai_effort', effort: 'high' });
    assert.equal(sanitizePartialReasoning({}), null);
    assert.equal(sanitizePartialReasoning(null), null);
    assert.deepEqual(sanitizePartialEndpoint({ baseUrl: 'https://x.test/v1' }), { baseUrl: 'https://x.test/v1' });
    assert.equal(sanitizePartialEndpoint({}), null);

    const source = normalizeSourceConfig(null, 'claude');
    assert.equal(source.reasoning.schema, 'anthropic_budget');
    assert.equal(source.endpoint.authMode, 'vault');
    assert.equal(createDefaultReasoningConfig('mistralai').schema, 'passthrough');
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

function deepFreeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const key of Object.keys(value)) deepFreeze(value[key]);
    }
    return value;
}

test('property: normalizeSettings is idempotent, never mutates and drops unknown sources', () => {
    const rng = mulberry32(0x5EED);
    for (let i = 0; i < 80; i++) {
        const raw = {
            version: Math.floor(rng() * 5),
            followActiveSource: rng() < 0.5,
            showInlineStrip: pick(rng, [undefined, true, false, 'x']),
            debugLog: rng() < 0.5,
            sources: {},
        };
        for (const sourceId of SUPPORTED_SOURCE_IDS) {
            if (rng() < 0.2) continue; // missing source
            raw.sources[sourceId] = {
                reasoning: rng() < 0.5 ? null : {
                    enabled: rng() < 0.5,
                    schema: pick(rng, [...REASONING_SCHEMA_IDS, 'bogus', undefined]),
                    effort: pick(rng, [...EFFORT_VALUES, 'bogus', undefined]),
                    budgetTokens: pick(rng, [-1, 0, 1024, 8192, 99999999, undefined]),
                    geminiMode: pick(rng, ['level', 'budget', 'bogus', undefined]),
                    toggleClearThinking: pick(rng, [null, true, false, 'x', undefined]),
                    customBodyMergeText: pick(rng, ['', '{"a":1}', undefined]),
                },
                endpoint: rng() < 0.5 ? null : {
                    enabled: rng() < 0.5,
                    baseUrl: pick(rng, ['', 'https://gw.test/v1', 'ftp://bad', undefined]),
                    pathMode: pick(rng, ['append', 'exact', 'bogus', undefined]),
                    authMode: pick(rng, ['vault', 'custom', 'none', 'bogus', undefined]),
                    selectedPresetId: pick(rng, ['', 'missing', 'p1', undefined]),
                    presets: rng() < 0.4 ? [{ id: 'p1', name: 'P1', baseUrl: 'https://gw.test/v1' }, { id: 'p1', name: 'dup' }, null] : [],
                },
                modelRules: rng() < 0.5 ? [] : [{ pattern: 'gpt-*', mode: 'wildcard', reasoning: { effort: 'high' } }, { pattern: '' }, null],
            };
        }
        raw.sources.unknown = { reasoning: { enabled: true } };

        const frozen = deepFreeze(structuredClone(raw));
        const once = normalizeSettings(frozen);
        const twice = normalizeSettings(once);
        assert.deepEqual(twice, once, 'normalizeSettings must be idempotent');
        assert.equal(once.version, 1);
        assert.equal(Object.keys(once.sources).length, 9);
        assert.equal(Object.hasOwn(once.sources, 'unknown'), false);
        for (const sourceId of SUPPORTED_SOURCE_IDS) {
            assert.deepEqual(Object.keys(once.sources[sourceId].reasoning), REASONING_KEYS);
            assert.deepEqual(Object.keys(once.sources[sourceId].endpoint), ENDPOINT_KEYS);
            assert.deepEqual(Object.keys(once.sources[sourceId].protocol), PROTOCOL_KEYS);
            assert.equal(validateProtocolConfig(once.sources[sourceId].protocol).ok, true);
            const normalizedReasoning = once.sources[sourceId].reasoning;
            const transitionalCustom = normalizedReasoning.effort === 'custom'
                && !normalizedReasoning.customEffort.trim()
                && normalizedReasoning.enabled
                && normalizedReasoning.schema !== 'passthrough';
            if (!transitionalCustom) {
                assert.equal(validateReasoningConfig(normalizedReasoning).ok, true);
            }
            assert.ok(once.sources[sourceId].endpoint.customKey === '');
        }
    }
});

test('property: effective config always has complete, valid reasoning/endpoint shapes', () => {
    const rng = mulberry32(0xC0DE);
    const modelPool = ['gpt-5', 'gpt-5.4-mini', 'claude-sonnet-4-6', 'claude-opus-4-6', 'gemini-2.5-pro', 'glm-5.2', 'kimi-k2.5', 'deepseek-chat', 'grok-4', 'mistral-large'];
    for (let i = 0; i < 120; i++) {
        const settings = createDefaultSettings();
        settings.sources.openai.reasoning.enabled = rng() < 0.5;
        const baseEffort = pick(rng, EFFORT_VALUES);
        settings.sources.openai.reasoning.effort = baseEffort;
        settings.sources.openai.reasoning.customEffort = baseEffort === 'custom' ? 'xhigh' : '';
        settings.sources.openai.modelRules = [];
        const ruleCount = Math.floor(rng() * 4);
        for (let r = 0; r < ruleCount; r++) {
            const mode = pick(rng, ['wildcard', 'exact', 'prefix', 'regex']);
            const pattern = mode === 'regex' ? '^gpt-[0-9]' : pick(rng, ['gpt-*', 'gpt-5', 'claude-*', '*']);
            const ruleEffort = pick(rng, EFFORT_VALUES);
            settings.sources.openai.modelRules.push({
                id: `r${r}`,
                pattern,
                mode,
                enabled: rng() < 0.8,
                reasoning: { effort: ruleEffort, customEffort: ruleEffort === 'custom' ? 'xhigh' : '' },
                endpoint: { baseUrl: rng() < 0.5 ? 'https://gw.test/v1' : '' },
            });
        }
        const model = pick(rng, modelPool);
        const effective = resolveEffectiveConfig(settings, 'openai', model);
        assert.ok(effective);
        assert.deepEqual(Object.keys(effective.reasoning), REASONING_KEYS);
        assert.deepEqual(Object.keys(effective.endpoint), ENDPOINT_KEYS);
        assert.deepEqual(Object.keys(effective.protocol), PROTOCOL_KEYS);
        assert.equal(validateReasoningConfig(effective.reasoning).ok, true);
        assert.equal(validateEndpointConfig({ ...effective.endpoint, enabled: false }).ok, true);
        assert.equal(validateProtocolConfig(effective.protocol).ok, true);
        assert.ok(Array.isArray(effective.matchedRuleIds));
        assert.equal(new Set(effective.matchedRuleIds).size, effective.matchedRuleIds.length, 'matched rule ids are unique');
        // Every matched rule is enabled and actually matches.
        for (const id of effective.matchedRuleIds) {
            const rule = settings.sources.openai.modelRules.find(item => item.id === id);
            assert.equal(rule.enabled, true);
            assert.equal(matchesModelRule(rule, model), true);
        }
        // Deterministic.
        assert.deepEqual(resolveEffectiveConfig(settings, 'openai', model), effective);
    }
});

test('CRITICAL #2: model rule validation skips disabled overrides and normalization never forces enabled', () => {
    const invalidReasoning = { schema: 'bogus', effort: 'nope' };
    const invalidEndpoint = { enabled: true, baseUrl: '', authMode: 'custom', customKey: '' };
    assert.equal(validateModelRule({ pattern: 'gpt-*', reasoning: invalidReasoning, overrideReasoning: false }).ok, true);
    assert.equal(validateModelRule({ pattern: 'gpt-*', reasoning: invalidReasoning, overrideReasoning: true }).ok, false);
    assert.equal(validateModelRule({ pattern: 'gpt-*', endpoint: invalidEndpoint, overrideEndpoint: false }).ok, true);
    assert.equal(validateModelRule({ pattern: 'gpt-*', endpoint: invalidEndpoint, overrideEndpoint: true }).ok, false);
    assert.equal(validateModelRule({ pattern: 'gpt-*', reasoning: { effort: 'high' } }).ok, true, 'reasoning-only rules are valid');

    const normalized = normalizeModelRule({
        id: 'rule-flags',
        pattern: 'gpt-*',
        overrideReasoning: false,
        reasoning: { effort: 'custom', customEffort: '' },
        overrideEndpoint: false,
        endpoint: { enabled: true, baseUrl: 'https://gw.test/v1', authMode: 'custom', customKey: '' },
    });
    assert.equal(normalized.overrideReasoning, false);
    assert.equal(normalized.overrideEndpoint, false);
    assert.equal(normalized.reasoning.effort, 'custom', 'disabled reasoning override still preserves its config');
    assert.equal(normalized.endpoint.enabled, false, 'overrideEndpoint:false must not normalize to endpoint.enabled:true');
    assert.equal(validateModelRule(normalized).ok, true);
});

test('CRITICAL #3: custom effort is preserved so the UI can reach it, and validation is conditional', () => {
    const normalized = normalizeReasoningConfig({ effort: 'custom', customEffort: '' });
    assert.equal(normalized.effort, 'custom');
    assert.equal(normalized.customEffort, '');
    assert.equal(validateReasoningConfig({ ...normalized, enabled: false, schema: 'openai_effort' }).ok, true);
    assert.equal(validateReasoningConfig({ ...normalized, enabled: true, schema: 'openai_effort' }).ok, false);
    assert.equal(validateReasoningConfig({ ...normalized, enabled: true, schema: 'passthrough' }).ok, true);

    const settings = createDefaultSettings();
    settings.sources.openai.reasoning = { ...settings.sources.openai.reasoning, effort: 'custom', customEffort: '', enabled: false };
    const roundTripped = normalizeSettings(settings);
    assert.equal(roundTripped.sources.openai.reasoning.effort, 'custom');
    assert.equal(validateSettings(roundTripped).ok, true);

    // Filling in the value finally satisfies validation while enabled.
    assert.equal(validateReasoningConfig({ effort: 'custom', customEffort: 'ultra', enabled: true, schema: 'openai_effort' }).ok, true);
});

test('HIGH #6: Gemini dynamic budget -1 is preserved by normalization and validation', () => {
    assert.equal(normalizeReasoningConfig({ budgetTokens: -1 }).budgetTokens, -1);
    assert.equal(normalizeReasoningConfig({ budgetTokens: -5 }).budgetTokens, -1);
    assert.equal(normalizeReasoningConfig({ budgetTokens: 2_000_000 }).budgetTokens, 1_000_000);
    assert.equal(validateReasoningConfig({ enabled: true, schema: 'gemini_thinking', geminiMode: 'budget', budgetTokens: -1 }).ok, true);
    assert.equal(validateReasoningConfig({ budgetTokens: -2 }).ok, false);
    assert.equal(validateReasoningConfig({ budgetTokens: 1_000_001 }).ok, false);
    const settings = createDefaultSettings();
    settings.sources.makersuite.reasoning.budgetTokens = -1;
    assert.equal(normalizeSettings(settings).sources.makersuite.reasoning.budgetTokens, -1);
});

test('LOW #21: model rule ReDoS guards enforce length, nested quantifiers and wildcard collapsing', () => {
    assert.equal(MAX_MODEL_RULE_PATTERN_LENGTH, 256);
    assert.equal(validateModelRule({ pattern: 'a'.repeat(257), mode: 'wildcard' }).ok, false);
    assert.equal(validateModelRule({ pattern: 'a'.repeat(256), mode: 'wildcard' }).ok, true);
    assert.equal(validateModelRule({ pattern: '^(a+)+$', mode: 'regex' }).ok, false);
    assert.equal(validateModelRule({ pattern: '^(a*)*$', mode: 'regex' }).ok, false);
    assert.equal(validateModelRule({ pattern: '(a+){2,}', mode: 'regex' }).ok, false);
    assert.ok(NESTED_QUANTIFIER_RE.test('(a+)+'));
    assert.equal(matchesModelRule({ enabled: true, mode: 'regex', pattern: '^(a+)+$' }, 'a'.repeat(5000)), false);
    assert.equal(matchesModelRule({ enabled: true, mode: 'regex', pattern: `^${'a'.repeat(257)}$` }, 'aaa'), false);

    assert.equal(matchesModelRule({ enabled: true, mode: 'wildcard', pattern: 'gpt-****-mini' }, 'gpt-5.4-mini'), true);
    assert.equal(matchesModelRule({ enabled: true, mode: 'wildcard', pattern: 'gpt-****' }, 'gpt-5'), true);
    assert.equal(matchesModelRule({ enabled: true, mode: 'wildcard', pattern: 'gpt-****' }, 'o3'), false);
});

test('HIGH #10: export scrub helpers redact URLs and customHeadersText without touching safe fields', () => {
    const url = scrubUrlSecrets('https://gw.test/v1?key=kv111&api_key=akv222&apikey=akv333&token=tv444&access_token=atv555&safe=keep');
    assert.equal(url.includes('kv111'), false);
    assert.equal(url.includes('akv222'), false);
    assert.equal(url.includes('akv333'), false);
    assert.equal(url.includes('tv444'), false);
    assert.equal(url.includes('atv555'), false);
    assert.ok(url.includes('key=***'));
    assert.ok(url.includes('api_key=***'));
    assert.ok(url.includes('apikey=***'));
    assert.ok(url.includes('token=***'));
    assert.ok(url.includes('access_token=***'));
    assert.ok(url.includes('safe=keep'));
    assert.equal(scrubUrlSecrets('https://gw.test/v1/safe'), 'https://gw.test/v1/safe');

    const lines = scrubCustomHeadersText(
        '# comment\nAuthorization: Bearer head-secret\nx-api-key: k-secret\nX-Brand-Key: brand-secret\nCookie: sid=cookie-secret\nX-Title: Keep Me',
        'X-Brand-Key',
    );
    assert.ok(lines.includes('Authorization: ***'));
    assert.ok(lines.includes('x-api-key: ***'));
    assert.ok(lines.includes('X-Brand-Key: ***'));
    assert.ok(lines.includes('Cookie: ***'));
    assert.ok(lines.includes('X-Title: Keep Me'));
    assert.ok(lines.includes('# comment'));
    for (const secret of ['head-secret', 'k-secret', 'brand-secret', 'cookie-secret']) {
        assert.equal(lines.includes(secret), false);
    }

    const json = scrubCustomHeadersText(JSON.stringify({ Authorization: 'Bearer a', 'X-Custom-Token': 'b', 'X-Ok': 'fine' }));
    const parsedJson = JSON.parse(json);
    assert.equal(parsedJson.Authorization, '***');
    assert.equal(parsedJson['X-Custom-Token'], '***');
    assert.equal(parsedJson['X-Ok'], 'fine');
    assert.equal(isSensitiveHeaderName('X-Brand-Key', 'x-brand-key'), true);
    assert.equal(isSensitiveHeaderName('X-Title'), false);

    const scrubbed = scrubEndpointSecrets({
        customKey: 'secret',
        baseUrl: 'https://gw.test/v1?token=t&x=1',
        customHeaderName: 'X-Brand-Key',
        customHeadersText: 'X-Brand-Key: tiny\nX-Title: Visible',
        safeField: 1,
    });
    assert.equal(scrubbed.customKey, '');
    assert.equal(scrubbed.baseUrl, 'https://gw.test/v1?token=***&x=1');
    assert.equal(scrubbed.customHeadersText.includes('tiny'), false);
    assert.ok(scrubbed.customHeadersText.includes('X-Title: Visible'));
    assert.equal(scrubbed.safeField, 1);
});

test('property: rule normalization/validation invariants for override flags, ReDoS and budget ranges', () => {
    const rng = mulberry32(0x1234ABCD);
    const patterns = ['gpt-*', 'gpt-****', 'claude-*', '*', 'a'.repeat(300), '^(a+)+$', '^gemini-2\\\\.5-(pro|flash)$', '['];
    for (let i = 0; i < 100; i++) {
        const mode = pick(rng, ['wildcard', 'exact', 'prefix', 'regex']);
        const pattern = pick(rng, patterns);
        const overrideReasoning = rng() < 0.5;
        const overrideEndpoint = rng() < 0.5;
        const raw = {
            pattern,
            mode,
            overrideReasoning,
            overrideEndpoint,
            reasoning: { effort: pick(rng, EFFORT_VALUES), customEffort: rng() < 0.5 ? 'high' : '' },
            endpoint: { enabled: rng() < 0.5, baseUrl: pick(rng, ['', 'https://gw.test/v1']), authMode: pick(rng, ['custom', 'none']), customKey: '' },
        };
        const normalized = normalizeModelRule(raw);
        if (!normalized) continue;
        assert.equal(normalized.overrideReasoning, overrideReasoning);
        assert.equal(normalized.overrideEndpoint, overrideEndpoint);
        if (overrideEndpoint === false) {
            assert.notEqual(normalized.endpoint?.enabled, true);
        }
        const validation = validateModelRule(normalized);
        // Never throw and never accept oversized patterns.
        if (pattern.trim().length > MAX_MODEL_RULE_PATTERN_LENGTH) {
            assert.equal(validation.ok, false);
        }
        if (mode === 'regex' && NESTED_QUANTIFIER_RE.test(pattern)) {
            assert.equal(validation.ok, false);
        }
        const triggered = matchesModelRule(normalized, pick(rng, ['gpt-5', 'claude-sonnet-4-6', 'gemini-2.5-pro', 'x']));
        assert.equal(typeof triggered, 'boolean');
    }
    for (let i = 0; i < 80; i++) {
        const budget = pick(rng, [-100, -2, -1, 0, 1, 1024, 1000000, 2000000]);
        const normalized = normalizeReasoningConfig({ schema: 'gemini_thinking', geminiMode: 'budget', budgetTokens: budget, effort: 'custom', customEffort: '' });
        assert.ok(normalized.budgetTokens >= -1 && normalized.budgetTokens <= 1_000_000);
        assert.equal(normalized.effort, 'custom');
        assert.equal(validateReasoningConfig({ ...normalized, enabled: false }).ok, normalized.budgetTokens >= -1 && normalized.budgetTokens <= 1_000_000);
    }
});

test('property: default config round-trips through JSON export/import shape', () => {
    const settings = createDefaultSettings();
    const clone = JSON.parse(JSON.stringify(settings));
    assert.deepEqual(clone, settings);
    assert.equal(validateSettings(clone).ok, true);
    assert.deepEqual(normalizeSettings(clone), settings);
});
