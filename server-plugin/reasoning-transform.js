/**
 * Pure reasoning request-body transformer.
 *
 * Given the provider-native JSON body that SillyTavern's backends build (Claude
 * Messages, Gemini generateContent, OpenAI-compatible chat/completions, ...),
 * applies the user's configured reasoning schema as a deterministic rewrite.
 *
 * Contract:
 *   transformRequestBody(body, config, { source, model }) -> { body, warnings, applied }
 *
 * The input body is never mutated. All validation problems degrade into
 * warnings instead of throwing so a malformed override can never take down a
 * generation. Only a non-object body throws (programming error).
 */

export const REASONING_SCHEMA_IDS = Object.freeze([
    'passthrough',
    'openai_effort',
    'nested_reasoning',
    'anthropic_budget',
    'anthropic_adaptive',
    'gemini_thinking',
    'toggle_thinking',
    'responses_reasoning',
    'interactions_thinking',
]);

export const EFFORT_VALUES = Object.freeze([
    'none',
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
    'custom',
]);

export const GEMINI_LEVELS = Object.freeze(['minimal', 'low', 'medium', 'high']);
export const ANTHROPIC_DISPLAY_VALUES = Object.freeze(['summarized', 'omitted', '']);
export const RESPONSES_SUMMARY_VALUES = Object.freeze(['', 'auto', 'concise', 'detailed']);
export const INTERACTIONS_SUMMARIES_VALUES = Object.freeze(['', 'auto', 'none']);

export const CLAUDE_MIN_THINKING_BUDGET = 1024;
/** Extra tokens reserved for the visible answer when Claude's max_tokens has to be bumped. */
export const CLAUDE_MIN_RESPONSE_MARGIN = 1024;
export const DEFAULT_BUDGET_TOKENS = 8192;
export const DEFAULT_NESTED_MAX_TOKENS = 8192;

export const DEFAULT_REASONING_CONFIG = Object.freeze({
    enabled: false,
    schema: 'passthrough',
    bypassNativeReasoning: true,
    effort: 'medium',
    customEffort: '',
    budgetTokens: DEFAULT_BUDGET_TOKENS,
    geminiMode: 'level',
    includeThoughts: true,
    nestedUseMaxTokens: false,
    nestedMaxTokens: DEFAULT_NESTED_MAX_TOKENS,
    nestedExclude: false,
    anthropicDisplay: 'summarized',
    autoBumpMaxTokens: true,
    autoStripSampling: true,
    toggleState: 'enabled',
    toggleClearThinking: null,
    toggleAlsoSendEffort: false,
    customBodyMergeText: '',
    customBodyExcludeText: '',
    responsesSummary: 'auto',
    interactionsSummaries: 'auto',
});

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_BUDGET_TOKENS = 1_000_000;
const MAX_NESTED_TOKENS = 1_000_000;
const CLAUDE_PREFILL_WARNING = 'Claude thinking does not support trailing assistant prefill; consider disabling Assistant Prefill for this model.';

/**
 * @param {Record<string, any>} body
 * @returns {boolean}
 */
function hasTrailingAssistantMessage(body) {
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const last = messages[messages.length - 1];
    return Boolean(last && typeof last === 'object' && last.role === 'assistant');
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
export function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

/**
 * Deep clone JSON-like values without ever triggering prototype setters.
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function cloneJson(value) {
    if (Array.isArray(value)) {
        return /** @type {any} */ (value.map(cloneJson));
    }
    if (isPlainObject(value)) {
        /** @type {Record<string, any>} */
        const out = {};
        for (const [key, item] of Object.entries(value)) {
            if (FORBIDDEN_KEYS.has(key)) {
                Object.defineProperty(out, key, { value: cloneJson(item), enumerable: true, configurable: true, writable: true });
                continue;
            }
            out[key] = cloneJson(item);
        }
        return /** @type {any} */ (out);
    }
    return value;
}

/**
 * Fill missing reasoning config fields with defaults and sanitize enums.
 * Used by the transformer and by server-side preview endpoints that receive
 * partial configs.
 * @param {Record<string, any> | null | undefined} config
 * @returns {Record<string, any>}
 */
export function normalizeReasoningConfig(config) {
    const input = isPlainObject(config) ? config : {};
    /** @type {Record<string, any>} */
    const defaults = DEFAULT_REASONING_CONFIG;
    /** @param {string} key */
    const pick = (key) => (Object.hasOwn(input, key) ? input[key] : defaults[key]);
    /** @param {string} key */
    const asBool = (key) => pick(key) === undefined ? defaults[key] : Boolean(pick(key));
    const asInt = (key, fallback, min, max) => {
        const num = Number(pick(key));
        if (!Number.isFinite(num)) return fallback;
        return Math.min(max, Math.max(min, Math.floor(num)));
    };
    const schema = REASONING_SCHEMA_IDS.includes(pick('schema')) ? pick('schema') : 'passthrough';
    const effort = EFFORT_VALUES.includes(pick('effort')) ? pick('effort') : 'medium';
    const geminiMode = pick('geminiMode') === 'budget' ? 'budget' : 'level';
    const anthropicDisplay = ANTHROPIC_DISPLAY_VALUES.includes(pick('anthropicDisplay'))
        ? pick('anthropicDisplay')
        : 'summarized';
    const toggleState = pick('toggleState') === 'disabled' ? 'disabled' : 'enabled';
    const toggleClearThinkingRaw = pick('toggleClearThinking');
    const toggleClearThinking = toggleClearThinkingRaw === true || toggleClearThinkingRaw === false ? toggleClearThinkingRaw : null;
    const responsesSummary = RESPONSES_SUMMARY_VALUES.includes(pick('responsesSummary'))
        ? pick('responsesSummary')
        : DEFAULT_REASONING_CONFIG.responsesSummary;
    const interactionsSummaries = INTERACTIONS_SUMMARIES_VALUES.includes(pick('interactionsSummaries'))
        ? pick('interactionsSummaries')
        : DEFAULT_REASONING_CONFIG.interactionsSummaries;

    return {
        enabled: asBool('enabled'),
        schema,
        bypassNativeReasoning: asBool('bypassNativeReasoning'),
        effort,
        customEffort: typeof pick('customEffort') === 'string' ? pick('customEffort') : '',
        budgetTokens: asInt('budgetTokens', DEFAULT_BUDGET_TOKENS, -1, MAX_BUDGET_TOKENS),
        geminiMode,
        includeThoughts: asBool('includeThoughts'),
        nestedUseMaxTokens: asBool('nestedUseMaxTokens'),
        nestedMaxTokens: asInt('nestedMaxTokens', DEFAULT_NESTED_MAX_TOKENS, 1, MAX_NESTED_TOKENS),
        nestedExclude: asBool('nestedExclude'),
        anthropicDisplay,
        autoBumpMaxTokens: asBool('autoBumpMaxTokens'),
        autoStripSampling: asBool('autoStripSampling'),
        toggleState,
        toggleClearThinking,
        toggleAlsoSendEffort: asBool('toggleAlsoSendEffort'),
        customBodyMergeText: typeof pick('customBodyMergeText') === 'string' ? pick('customBodyMergeText') : '',
        customBodyExcludeText: typeof pick('customBodyExcludeText') === 'string' ? pick('customBodyExcludeText') : '',
        responsesSummary,
        interactionsSummaries,
    };
}

/**
 * Remove provider-native reasoning fields from a request body.
 *
 * Strips every reasoning schema this plugin can emit, not just the ones native
 * to `source`, because the transform also runs on re-encoded wire bodies from
 * another protocol/provider. `wireProtocol` is accepted so callers can make
 * the intent explicit; the field list covers all wire shapes either way.
 * @param {Record<string, any>} body
 * @param {string} source
 * @param {string} [wireProtocol]
 * @returns {string[]} removed field paths
 */
export function stripNativeReasoning(body, source, wireProtocol = '') {
    void source;
    void wireProtocol;
    const removed = [];
    const del = (obj, key, label = key) => {
        if (isPlainObject(obj) && Object.hasOwn(obj, key)) {
            delete obj[key];
            removed.push(label);
        }
    };

    del(body, 'thinking');
    del(body, 'reasoning_effort');
    del(body, 'reasoning');
    if (isPlainObject(body.output_config)) {
        del(body.output_config, 'effort', 'output_config.effort');
        if (Object.keys(body.output_config).length === 0) {
            delete body.output_config;
        }
    }
    for (const wrapperKey of ['generationConfig', 'generation_config']) {
        const wrapper = body[wrapperKey];
        if (!isPlainObject(wrapper)) continue;
        del(wrapper, 'thinkingConfig', `${wrapperKey}.thinkingConfig`);
        del(wrapper, 'thinking_config', `${wrapperKey}.thinking_config`);
        del(wrapper, 'thinkingLevel', `${wrapperKey}.thinkingLevel`);
        del(wrapper, 'thinking_level', `${wrapperKey}.thinking_level`);
        del(wrapper, 'thinkingSummaries', `${wrapperKey}.thinkingSummaries`);
        del(wrapper, 'thinking_summaries', `${wrapperKey}.thinking_summaries`);
    }

    return removed;
}

/**
 * Resolve the effective effort string from config, warning on fallbacks.
 * @param {Record<string, any>} cfg normalized config
 * @param {string[]} warnings
 * @returns {string}
 */
export function resolveEffort(cfg, warnings) {
    const effort = EFFORT_VALUES.includes(cfg.effort) ? cfg.effort : 'medium';
    if (effort !== cfg.effort) {
        warnings.push(`Unknown effort "${String(cfg.effort)}"; using "medium".`);
    }
    if (effort === 'custom') {
        const custom = typeof cfg.customEffort === 'string' ? cfg.customEffort.trim() : '';
        if (!custom) {
            warnings.push('Custom effort is empty; using "medium".');
            return 'medium';
        }
        return custom;
    }
    return effort;
}

/**
 * @param {Record<string, any>} body
 * @param {string[]} warnings
 * @param {string[]} applied
 */
function stripClaudeSampling(body, warnings, applied) {
    let stripped = false;
    for (const key of ['temperature', 'top_p', 'top_k']) {
        if (Object.hasOwn(body, key)) {
            delete body[key];
            applied.push(`strip:${key}`);
            stripped = true;
        }
    }
    if (stripped) {
        warnings.push('Removed Claude sampling parameters (temperature/top_p/top_k) because they are incompatible with thinking.');
    }
}

/**
 * Parse a dot-path (supports `a.b`, `a[0].b`, `a.0.b`).
 * Returns null when invalid or when any segment is a prototype-pollution key.
 * @param {string} path
 * @returns {string[] | null}
 */
export function parseDotPath(path) {
    const trimmed = String(path ?? '').trim();
    if (!trimmed) return null;

    /** @type {string[]} */
    const segments = [];
    let token = '';
    const pushToken = () => {
        if (token.length > 0) {
            segments.push(token);
            token = '';
        }
    };

    for (let i = 0; i < trimmed.length; i++) {
        const ch = trimmed[i];
        if (ch === '.') {
            if (i === trimmed.length - 1) return null;
            if (token.length === 0) {
                if (i === 0 || trimmed[i - 1] !== ']') return null;
            } else {
                pushToken();
            }
            continue;
        }
        if (ch === '[') {
            pushToken();
            const end = trimmed.indexOf(']', i);
            if (end === -1) return null;
            const inside = trimmed.slice(i + 1, end);
            if (!/^\d+$/.test(inside)) return null;
            segments.push(inside);
            i = end;
            continue;
        }
        if (ch === ']') return null;
        token += ch;
    }
    pushToken();

    if (segments.length === 0) return null;
    if (segments.some(segment => FORBIDDEN_KEYS.has(segment))) return null;
    return segments;
}

/**
 * Delete a nested value by dot-path. Refuses unsafe paths and missing keys.
 * @param {Record<string, any>} target
 * @param {string} path
 * @returns {{ ok: boolean, reason?: 'invalid' | 'missing' }}
 */
export function excludeDotPath(target, path) {
    const segments = parseDotPath(path);
    if (!segments) return { ok: false, reason: 'invalid' };

    let cursor = target;
    for (let i = 0; i < segments.length - 1; i++) {
        const segment = segments[i];
        if (cursor === null || typeof cursor !== 'object' || !Object.hasOwn(cursor, segment)) {
            return { ok: false, reason: 'missing' };
        }
        cursor = cursor[segment];
    }

    const last = segments[segments.length - 1];
    if (cursor === null || typeof cursor !== 'object' || !Object.hasOwn(cursor, last)) {
        return { ok: false, reason: 'missing' };
    }

    if (Array.isArray(cursor) && /^\d+$/.test(last)) {
        cursor.splice(Number(last), 1);
    } else {
        delete cursor[last];
    }
    return { ok: true };
}

/**
 * Safe deep merge. Objects merge recursively; arrays and scalars replace.
 * Prototype-pollution keys are rejected at any depth and reported as warnings.
 * @param {Record<string, any>} target
 * @param {Record<string, any>} source
 * @param {string} [path]
 * @param {string[]} [warnings]
 * @returns {Record<string, any>}
 */
export function deepMergeSafe(target, source, path = '', warnings = []) {
    if (!isPlainObject(source)) return target;
    for (const [key, value] of Object.entries(source)) {
        const keyPath = path ? `${path}.${key}` : key;
        if (FORBIDDEN_KEYS.has(key)) {
            warnings.push(`Rejected unsafe key "${key}" at ${keyPath} in custom body merge.`);
            continue;
        }
        if (isPlainObject(value)) {
            if (!isPlainObject(target[key])) {
                target[key] = {};
            }
            deepMergeSafe(target[key], value, keyPath, warnings);
        } else {
            target[key] = cloneJson(value);
        }
    }
    return target;
}

/**
 * @param {string} text
 * @returns {string[]}
 */
export function parseExcludePaths(text) {
    if (typeof text !== 'string') return [];
    return text
        .split(/[\n,]+/)
        .map(line => line.trim())
        .filter(line => line.length > 0 && !line.startsWith('#'))
        .map(line => line.replace(/^-\s+/, '').trim())
        .filter(Boolean);
}

/**
 * Apply the configured reasoning schema to a freshly cloned native body.
 * @param {Record<string, any>} body cloned body (mutated)
 * @param {Record<string, any>} cfg normalized config
 * @param {string} source
 * @param {string[]} warnings
 * @param {string[]} applied
 * @param {string} [wireProtocol]
 */
function applySchema(body, cfg, source, warnings, applied, wireProtocol = '') {
    switch (cfg.schema) {
        case 'passthrough': {
            break;
        }
        case 'openai_effort': {
            const effort = resolveEffort(cfg, warnings);
            if (wireProtocol === 'openai_responses') {
                if (Object.hasOwn(body, 'reasoning_effort')) {
                    delete body.reasoning_effort;
                }
                const existing = isPlainObject(body.reasoning) ? body.reasoning : {};
                body.reasoning = { ...existing, effort };
                applied.push('schema:openai_effort', 'adapted:openai_responses', `reasoning.effort=${effort}`);
                warnings.push(`Auto-adapted schema "openai_effort" to Responses API "reasoning.effort=${effort}" (top-level reasoning_effort is invalid on openai_responses).`);
                break;
            }
            body.reasoning_effort = effort;
            applied.push('schema:openai_effort', `reasoning_effort=${effort}`);
            break;
        }
        case 'nested_reasoning': {
            /** @type {Record<string, any>} */
            const reasoning = {};
            if (cfg.nestedUseMaxTokens) {
                const maxTokens = Number(cfg.nestedMaxTokens);
                if (Number.isFinite(maxTokens) && maxTokens > 0) {
                    reasoning.max_tokens = Math.floor(maxTokens);
                    applied.push(`reasoning.max_tokens=${reasoning.max_tokens}`);
                } else {
                    warnings.push(`Invalid nested reasoning max_tokens "${String(cfg.nestedMaxTokens)}"; falling back to effort.`);
                    const effort = resolveEffort(cfg, warnings);
                    reasoning.effort = effort;
                    applied.push(`reasoning.effort=${effort}`);
                }
            } else {
                const effort = resolveEffort(cfg, warnings);
                reasoning.effort = effort;
                applied.push(`reasoning.effort=${effort}`);
            }
            if (cfg.nestedExclude) {
                reasoning.exclude = true;
            }
            body.reasoning = reasoning;
            applied.push('schema:nested_reasoning');
            break;
        }
        case 'anthropic_budget': {
            if (hasTrailingAssistantMessage(body)) {
                warnings.push(CLAUDE_PREFILL_WARNING);
            }
            let budget = Number(cfg.budgetTokens);
            if (!Number.isFinite(budget) || budget <= 0) {
                warnings.push(`Invalid Claude thinking budget "${String(cfg.budgetTokens)}"; using ${DEFAULT_BUDGET_TOKENS}.`);
                budget = DEFAULT_BUDGET_TOKENS;
            }
            budget = Math.floor(budget);
            if (budget < CLAUDE_MIN_THINKING_BUDGET) {
                warnings.push(`Claude thinking budget must be at least ${CLAUDE_MIN_THINKING_BUDGET}; raised from ${budget} to ${CLAUDE_MIN_THINKING_BUDGET}.`);
                budget = CLAUDE_MIN_THINKING_BUDGET;
                applied.push(`budget_tokens_clamped=${budget}`);
            }

            const maxTokens = Number(body.max_tokens);
            if (!Number.isFinite(maxTokens) || maxTokens <= budget) {
                const desired = budget + CLAUDE_MIN_RESPONSE_MARGIN;
                if (cfg.autoBumpMaxTokens) {
                    if (Number.isFinite(maxTokens) && maxTokens > 0) {
                        warnings.push(`Claude max_tokens (${maxTokens}) must exceed thinking.budget_tokens (${budget}); raised to ${desired}.`);
                    } else {
                        warnings.push(`Claude max_tokens is missing; set to ${desired}.`);
                    }
                    body.max_tokens = desired;
                    applied.push(`max_tokens=${desired}`);
                } else {
                    warnings.push(`Claude max_tokens (${maxTokens}) must exceed thinking.budget_tokens (${budget}); auto-bump is disabled so the request may be rejected.`);
                }
            }

            body.thinking = { type: 'enabled', budget_tokens: budget };
            applied.push('schema:anthropic_budget', `thinking.budget_tokens=${budget}`);
            if (cfg.autoStripSampling) {
                stripClaudeSampling(body, warnings, applied);
            }
            break;
        }
        case 'anthropic_adaptive': {
            if (hasTrailingAssistantMessage(body)) {
                warnings.push(CLAUDE_PREFILL_WARNING);
            }
            /** @type {Record<string, any>} */
            const thinking = { type: 'adaptive' };
            if (cfg.anthropicDisplay === 'summarized' || cfg.anthropicDisplay === 'omitted') {
                thinking.display = cfg.anthropicDisplay;
            } else if (cfg.anthropicDisplay !== '') {
                warnings.push(`Invalid Claude adaptive thinking display "${String(cfg.anthropicDisplay)}"; omitted.`);
            }
            body.thinking = thinking;

            const effort = resolveEffort(cfg, warnings);
            if (effort && effort !== 'none') {
                const outputConfig = isPlainObject(body.output_config) ? body.output_config : {};
                outputConfig.effort = effort;
                body.output_config = outputConfig;
                applied.push(`output_config.effort=${effort}`);
            }
            applied.push('schema:anthropic_adaptive');

            if (cfg.autoStripSampling) {
                stripClaudeSampling(body, warnings, applied);
            }
            break;
        }
        case 'gemini_thinking': {
            if (wireProtocol === 'google_interactions') {
                if (isPlainObject(body.generationConfig) && Object.hasOwn(body.generationConfig, 'thinkingConfig')) {
                    delete body.generationConfig.thinkingConfig;
                }
                const generationConfig = isPlainObject(body.generation_config) ? body.generation_config : {};
                body.generation_config = generationConfig;
                const mode = cfg.geminiMode === 'budget' ? 'budget' : 'level';
                let level;
                if (mode === 'budget') {
                    let budget = Number(cfg.budgetTokens);
                    if (!Number.isFinite(budget) || budget < -1) {
                        warnings.push(`Invalid Gemini thinking budget "${String(cfg.budgetTokens)}"; using ${DEFAULT_BUDGET_TOKENS}.`);
                        budget = DEFAULT_BUDGET_TOKENS;
                    }
                    budget = Math.floor(budget);
                    if (budget <= 0) {
                        level = 'none';
                    } else if (budget < 2048) {
                        level = 'low';
                    } else if (budget < 8192) {
                        level = 'medium';
                    } else if (budget < 24576) {
                        level = 'high';
                    } else {
                        level = 'xhigh';
                    }
                } else {
                    level = String(resolveEffort(cfg, warnings)).toLowerCase();
                    if (level === 'minimal') {
                        level = 'low';
                    } else if (level === 'max') {
                        level = 'xhigh';
                    }
                }
                const summaries = cfg.includeThoughts ? 'auto' : 'none';
                generationConfig.thinking_level = level;
                generationConfig.thinking_summaries = summaries;
                applied.push(
                    'schema:gemini_thinking',
                    'adapted:google_interactions',
                    `generation_config.thinking_level=${level}`,
                    `generation_config.thinking_summaries=${summaries}`,
                );
                warnings.push(`Auto-adapted schema "gemini_thinking" to Google Interactions "generation_config.thinking_level=${level}" and "generation_config.thinking_summaries=${summaries}" (camelCase generationConfig.thinkingConfig is invalid on google_interactions).`);
                break;
            }
            const generationConfig = isPlainObject(body.generationConfig) ? body.generationConfig : {};
            body.generationConfig = generationConfig;

            const mode = cfg.geminiMode === 'budget' ? 'budget' : 'level';
            if (cfg.geminiMode !== 'level' && cfg.geminiMode !== 'budget') {
                warnings.push(`Unknown Gemini thinking mode "${String(cfg.geminiMode)}"; using "level".`);
            }
            /** @type {Record<string, any>} */
            const thinkingConfig = {};
            let budgetZero = false;

            if (mode === 'level') {
                const effort = resolveEffort(cfg, warnings);
                if (effort === 'none') {
                    thinkingConfig.thinkingBudget = 0;
                    budgetZero = true;
                    applied.push('thinkingConfig.thinkingBudget=0');
                } else if (GEMINI_LEVELS.includes(effort)) {
                    thinkingConfig.thinkingLevel = effort;
                    applied.push(`thinkingConfig.thinkingLevel=${effort}`);
                } else if (effort === 'xhigh' || effort === 'max') {
                    warnings.push(`Gemini thinking level does not support "${effort}"; using "high".`);
                    thinkingConfig.thinkingLevel = 'high';
                    applied.push('thinkingConfig.thinkingLevel=high');
                } else {
                    warnings.push(`Gemini thinking level "${effort}" is not a standard level; sending as-is.`);
                    thinkingConfig.thinkingLevel = effort;
                    applied.push(`thinkingConfig.thinkingLevel=${effort}`);
                }
            } else {
                let budget = Number(cfg.budgetTokens);
                if (!Number.isFinite(budget) || budget < -1) {
                    warnings.push(`Invalid Gemini thinking budget "${String(cfg.budgetTokens)}"; using ${DEFAULT_BUDGET_TOKENS}.`);
                    budget = DEFAULT_BUDGET_TOKENS;
                }
                budget = Math.floor(budget);
                // 0 = disabled, -1 = dynamic; never infer disable from the hidden effort control.
                thinkingConfig.thinkingBudget = budget;
                budgetZero = budget === 0;
                applied.push(`thinkingConfig.thinkingBudget=${budget}`);
            }

            let includeThoughts = Boolean(cfg.includeThoughts);
            const vertexTarget = source === 'vertexai' || wireProtocol === 'vertex_generate';
            if (vertexTarget && budgetZero && includeThoughts) {
                includeThoughts = false;
                warnings.push('Vertex AI does not allow includeThoughts when thinkingBudget is 0; set includeThoughts=false.');
                applied.push('thinkingConfig.includeThoughts=false');
            }
            thinkingConfig.includeThoughts = includeThoughts;
            generationConfig.thinkingConfig = thinkingConfig;
            applied.push('schema:gemini_thinking', `geminiMode=${mode}`);
            break;
        }
        case 'toggle_thinking': {
            const state = cfg.toggleState === 'disabled' ? 'disabled' : 'enabled';
            if (cfg.toggleState !== 'enabled' && cfg.toggleState !== 'disabled') {
                warnings.push(`Unknown toggle state "${String(cfg.toggleState)}"; using "enabled".`);
            }
            /** @type {Record<string, any>} */
            const thinking = { type: state };
            if (cfg.toggleClearThinking === true || cfg.toggleClearThinking === false) {
                thinking.clear_thinking = cfg.toggleClearThinking;
                applied.push(`thinking.clear_thinking=${cfg.toggleClearThinking}`);
            }
            body.thinking = thinking;
            applied.push('schema:toggle_thinking', `thinking.type=${state}`);

            if (cfg.toggleAlsoSendEffort) {
                const effort = resolveEffort(cfg, warnings);
                if (effort) {
                    body.reasoning_effort = effort;
                    applied.push(`reasoning_effort=${effort}`);
                }
            }
            break;
        }
        case 'responses_reasoning': {
            const effort = resolveEffort(cfg, warnings);
            /** @type {Record<string, any>} */
            const reasoning = { effort };
            const summary = typeof cfg.responsesSummary === 'string' ? cfg.responsesSummary.trim() : '';
            if (summary) {
                if (summary === 'auto' || summary === 'concise' || summary === 'detailed') {
                    reasoning.summary = summary;
                    applied.push(`reasoning.summary=${summary}`);
                } else {
                    warnings.push(`Unknown Responses reasoning summary "${summary}"; omitted.`);
                }
            }
            body.reasoning = reasoning;
            applied.push('schema:responses_reasoning', `reasoning.effort=${effort}`);
            break;
        }
        case 'interactions_thinking': {
            const generationConfig = isPlainObject(body.generation_config) ? body.generation_config : {};
            body.generation_config = generationConfig;
            const effort = resolveEffort(cfg, warnings);
            const level = String(effort).toLowerCase();
            if (level !== 'low' && level !== 'medium' && level !== 'high' && level !== 'xhigh') {
                warnings.push(`Google Interactions thinking level "${level}" is not a standard level (low/medium/high/xhigh); sending as-is.`);
            }
            generationConfig.thinking_level = level;
            applied.push('schema:interactions_thinking', `generation_config.thinking_level=${level}`);
            const summaries = typeof cfg.interactionsSummaries === 'string' ? cfg.interactionsSummaries.trim() : '';
            if (summaries) {
                if (summaries === 'auto' || summaries === 'none') {
                    generationConfig.thinking_summaries = summaries;
                    applied.push(`generation_config.thinking_summaries=${summaries}`);
                } else {
                    warnings.push(`Unknown Interactions thinking summaries "${summaries}"; omitted.`);
                }
            }
            break;
        }
        default: {
            warnings.push(`Unknown reasoning schema "${String(cfg.schema)}"; leaving body unchanged.`);
            break;
        }
    }
}

/**
 * Apply custom body merge/exclude operations to a cloned body.
 * @param {Record<string, any>} body
 * @param {Record<string, any>} cfg normalized config
 * @param {string[]} warnings
 * @param {string[]} applied
 */
function applyCustomBodyOps(body, cfg, warnings, applied) {
    if (cfg.customBodyMergeText.trim()) {
        try {
            const parsed = JSON.parse(cfg.customBodyMergeText);
            if (!isPlainObject(parsed)) {
                throw new Error('must be a JSON object');
            }
            deepMergeSafe(body, parsed, '', warnings);
            applied.push('customMerge');
        } catch (error) {
            warnings.push(`Custom body merge skipped: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    if (cfg.customBodyExcludeText.trim()) {
        for (const path of parseExcludePaths(cfg.customBodyExcludeText)) {
            const segments = parseDotPath(path);
            if (!segments) {
                warnings.push(`Rejected custom body exclude path "${path}" (invalid or unsafe).`);
                continue;
            }
            const result = excludeDotPath(body, path);
            if (result.ok) {
                applied.push(`exclude:${path}`);
            }
        }
    }
}

/**
 * Transform a provider-native JSON request body.
 * @param {Record<string, any>} inputBody
 * @param {Record<string, any> | null | undefined} config reasoning config (partial ok)
 * @param {{ source?: string, model?: string, wireProtocol?: string }} [context]
 * @returns {{ body: Record<string, any>, warnings: string[], applied: string[] }}
 */
export function transformRequestBody(inputBody, config, context = {}) {
    if (!isPlainObject(inputBody)) {
        throw new TypeError('Request body must be a plain JSON object.');
    }
    const source = typeof context.source === 'string' ? context.source : '';
    const wireProtocol = typeof context.wireProtocol === 'string' ? context.wireProtocol : '';
    const body = cloneJson(inputBody);
    /** @type {string[]} */
    const warnings = [];
    /** @type {string[]} */
    const applied = [];
    const cfg = normalizeReasoningConfig(config);

    if (!cfg.enabled) {
        // Disabled configs are identity unless the user explicitly configured
        // custom body merge/exclude operations.
        if (cfg.customBodyMergeText.trim() || cfg.customBodyExcludeText.trim()) {
            applyCustomBodyOps(body, cfg, warnings, applied);
        }
        return { body, warnings, applied };
    }

    if (cfg.bypassNativeReasoning) {
        const removed = stripNativeReasoning(body, source, wireProtocol);
        for (const field of removed) {
            applied.push(`strip:${field}`);
        }
        applied.push('bypassNativeReasoning');
    }

    applySchema(body, cfg, source, warnings, applied, wireProtocol);
    applyCustomBodyOps(body, cfg, warnings, applied);

    return { body, warnings, applied };
}
