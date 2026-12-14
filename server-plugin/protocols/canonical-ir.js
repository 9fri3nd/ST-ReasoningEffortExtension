/**
 * Canonical Hub-and-Spoke IR shared by every wire protocol translator.
 *
 * Every ST-native request body is decoded into this provider-neutral shape,
 * then re-encoded into whichever upstream wire protocol is selected. Upstream
 * responses (JSON or SSE) are translated back into the canonical response IR
 * and finally encoded into the SillyTavern return dialect for the active
 * source.
 *
 * All helpers are pure, allocation-local and prototype-pollution safe: object
 * keys are always written explicitly or via defineProperty, never spread from
 * untrusted input.
 */

export const IR_VERSION = 1;

export const PART_TYPES = Object.freeze(['text', 'image', 'tool_call', 'tool_result', 'thinking']);
export const REASONING_KINDS = Object.freeze(['effort', 'nested', 'budget', 'adaptive', 'level', 'toggle', 'responses', 'interactions']);

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
export function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

/**
 * Deep clone JSON-like values without triggering prototype setters.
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
 * Recursively drop prototype-pollution keys (`__proto__`, `constructor`,
 * `prototype`) from a JSON-like value, returning a fresh structure.
 * @param {any} value
 * @returns {any}
 */
export function stripForbiddenKeys(value) {
    if (Array.isArray(value)) return value.map(stripForbiddenKeys);
    if (isPlainObject(value)) {
        /** @type {Record<string, any>} */
        const out = {};
        for (const [key, item] of Object.entries(value)) {
            if (FORBIDDEN_KEYS.has(key)) continue;
            out[key] = stripForbiddenKeys(item);
        }
        return out;
    }
    return value;
}

/**
 * @param {unknown} value
 * @param {string} [fallback]
 * @returns {string}
 */
export function asString(value, fallback = '') {
    return typeof value === 'string' ? value : fallback;
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
export function asFiniteNumber(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
        const num = Number(value);
        if (Number.isFinite(num)) return num;
    }
    return null;
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
export function asIntOrNull(value) {
    const num = asFiniteNumber(value);
    return num === null ? null : Math.floor(num);
}

/**
 * Parse a JSON string into a plain object. Never throws.
 * @param {unknown} input
 * @returns {Record<string, any> | null}
 */
export function safeParseJsonObject(input) {
    if (isPlainObject(input)) return stripForbiddenKeys(cloneJson(input));
    if (typeof input !== 'string' || !input.trim()) return null;
    try {
        const parsed = JSON.parse(input);
        return isPlainObject(parsed) ? stripForbiddenKeys(cloneJson(parsed)) : null;
    } catch {
        return null;
    }
}

/**
 * Canonicalise tool arguments to a plain object.
 * @param {unknown} args
 * @returns {Record<string, any>}
 */
export function normalizeArguments(args) {
    if (isPlainObject(args)) return stripForbiddenKeys(cloneJson(args));
    if (typeof args === 'string') return safeParseJsonObject(args) ?? {};
    if (args === null || args === undefined) return {};
    return {};
}

/**
 * Serialise canonical tool arguments to a JSON string.
 * @param {unknown} args
 * @returns {string}
 */
export function stringifyArguments(args) {
    if (typeof args === 'string') return args;
    if (args === undefined || args === null) return '{}';
    try {
        const text = JSON.stringify(args);
        return typeof text === 'string' ? text : '{}';
    } catch {
        return '{}';
    }
}

/**
 * @param {unknown} stop
 * @returns {string[]}
 */
export function normalizeStopList(stop) {
    if (typeof stop === 'string') return stop ? [stop] : [];
    if (!Array.isArray(stop)) return [];
    return stop.filter(item => typeof item === 'string' && item.length > 0);
}

/**
 * @param {unknown} parts
 * @returns {string}
 */
export function joinTextParts(parts) {
    if (!Array.isArray(parts)) return '';
    return parts
        .filter(part => part && part.type === 'text' && typeof part.text === 'string')
        .map(part => part.text)
        .join('\n\n');
}

/**
 * @param {unknown} value
 * @returns {boolean | null}
 */
function asBoolOrNull(value) {
    return typeof value === 'boolean' ? value : null;
}

/**
 * Canonical reasoning descriptor extracted from any ST-native body or
 * protocol-specific payload.
 * @param {Record<string, any>} [partial]
 * @returns {Record<string, any>}
 */
export function createReasoningIR(partial = {}) {
    const input = isPlainObject(partial) ? partial : {};
    return {
        kind: REASONING_KINDS.includes(input.kind) ? input.kind : null,
        enabled: asBoolOrNull(input.enabled),
        effort: typeof input.effort === 'string' && input.effort.trim() ? input.effort.trim() : null,
        budgetTokens: asIntOrNull(input.budgetTokens),
        includeThoughts: asBoolOrNull(input.includeThoughts),
        display: typeof input.display === 'string' && input.display ? input.display : null,
        clearThinking: asBoolOrNull(input.clearThinking),
        summary: typeof input.summary === 'string' && input.summary ? input.summary : null,
        thinkingSummaries: typeof input.thinkingSummaries === 'string' && input.thinkingSummaries ? input.thinkingSummaries : null,
        maxTokens: asIntOrNull(input.maxTokens),
        exclude: asBoolOrNull(input.exclude),
        useMaxTokens: asBoolOrNull(input.useMaxTokens),
        level: typeof input.level === 'string' && input.level ? input.level : null,
    };
}

/**
 * @param {unknown} reasoning
 * @returns {boolean}
 */
export function isEmptyReasoning(reasoning) {
    if (!isPlainObject(reasoning)) return true;
    return Object.values(reasoning).every(value => value === null || value === undefined);
}

/**
 * Normalise an effort-ish string to lowercase; returns null for empty input.
 * @param {unknown} value
 * @returns {string | null}
 */
export function normalizeEffortValue(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed ? trimmed.toLowerCase() : null;
}

/**
 * Map a numeric thinking budget onto a coarse effort level.
 * @param {number | null | undefined} budgetTokens
 * @returns {string | null}
 */
export function mapBudgetToEffort(budgetTokens) {
    const budget = asFiniteNumber(budgetTokens);
    if (budget === null) return null;
    if (budget <= 0) return 'none';
    if (budget < 2048) return 'low';
    if (budget < 8192) return 'medium';
    if (budget < 24576) return 'high';
    return 'xhigh';
}

/**
 * Resolve the canonical effort level from a canonical reasoning descriptor.
 * @param {Record<string, any> | null | undefined} reasoning
 * @returns {string | null}
 */
export function canonicalEffort(reasoning) {
    if (!isPlainObject(reasoning)) return null;
    if (typeof reasoning.effort === 'string' && reasoning.effort.trim()) {
        return normalizeEffortValue(reasoning.effort);
    }
    if (typeof reasoning.level === 'string' && reasoning.level.trim()) {
        return normalizeEffortValue(reasoning.level);
    }
    if (reasoning.kind === 'toggle') {
        if (reasoning.enabled === false) return 'none';
        if (asFiniteNumber(reasoning.budgetTokens) !== null) return mapBudgetToEffort(reasoning.budgetTokens);
        return 'medium';
    }
    if (asFiniteNumber(reasoning.budgetTokens) !== null) {
        return mapBudgetToEffort(reasoning.budgetTokens);
    }
    if (reasoning.enabled === false) return 'none';
    return null;
}

/**
 * @param {Record<string, any> | null | undefined} reasoning
 * @returns {boolean}
 */
export function isReasoningDisabled(reasoning) {
    if (!isPlainObject(reasoning)) return false;
    if (reasoning.enabled === false) return true;
    return canonicalEffort(reasoning) === 'none';
}

/**
 * Build a canonical request IR.
 * @param {Record<string, any>} [partial]
 * @returns {Record<string, any>}
 */
export function createRequestIR(partial = {}) {
    const input = isPlainObject(partial) ? partial : {};
    /** @type {{ role: 'user' | 'assistant', content: any[] }[]} */
    const messages = [];
    for (const message of Array.isArray(input.messages) ? input.messages : []) {
        if (!isPlainObject(message)) continue;
        const role = message.role === 'assistant' ? 'assistant' : 'user';
        const content = Array.isArray(message.content) ? message.content.filter(isPlainObject) : [];
        messages.push({ role, content });
    }
    return {
        model: typeof input.model === 'string' ? input.model : '',
        system: Array.isArray(input.system) ? input.system.filter(isPlainObject) : [],
        messages,
        tools: Array.isArray(input.tools) ? input.tools.filter(isPlainObject) : [],
        toolChoice: normalizeToolChoice(input.toolChoice),
        maxTokens: asIntOrNull(input.maxTokens),
        temperature: asFiniteNumber(input.temperature),
        topP: asFiniteNumber(input.topP),
        topK: asFiniteNumber(input.topK),
        stop: normalizeStopList(input.stop),
        stream: Boolean(input.stream),
        webSearch: Boolean(input.webSearch),
        reasoning: isPlainObject(input.reasoning) ? createReasoningIR(input.reasoning) : null,
        images: Array.isArray(input.images) ? input.images.filter(isPlainObject) : [],
        safetySettings: Array.isArray(input.safetySettings)
            ? input.safetySettings.filter(isPlainObject).map(item => stripForbiddenKeys(item))
            : [],
    };
}

/**
 * Canonical tool choice: null | { mode: 'auto'|'none'|'required', name?: string }.
 * @param {unknown} choice
 * @returns {{ mode: string, name?: string } | null}
 */
export function normalizeToolChoice(choice) {
    if (choice === null || choice === undefined) return null;
    if (typeof choice === 'string') {
        const lower = choice.toLowerCase();
        if (lower === 'auto' || lower === 'none' || lower === 'required' || lower === 'any') {
            return { mode: lower === 'any' ? 'required' : lower };
        }
        return null;
    }
    if (!isPlainObject(choice)) return null;
    // OpenAI: { type: 'function', function: { name } }
    if (choice.type === 'function' && isPlainObject(choice.function) && typeof choice.function.name === 'string') {
        return { mode: 'required', name: choice.function.name };
    }
    // Anthropic: { type: 'tool', name } / { type: 'auto'|'any'|'none' }
    if (typeof choice.name === 'string' && choice.name) {
        return { mode: 'required', name: choice.name };
    }
    if (typeof choice.type === 'string') {
        const type = choice.type.toLowerCase();
        if (type === 'auto' || type === 'none' || type === 'required' || type === 'any') {
            return { mode: type === 'any' ? 'required' : type };
        }
    }
    // Gemini functionCallingConfig: { mode: 'AUTO'|'NONE'|'ANY', allowedFunctionNames }
    if (typeof choice.mode === 'string') {
        const mode = choice.mode.toLowerCase();
        const names = Array.isArray(choice.allowedFunctionNames) ? choice.allowedFunctionNames : [];
        if (typeof names[0] === 'string' && names[0]) {
            return { mode: 'required', name: names[0] };
        }
        if (mode === 'auto' || mode === 'none' || mode === 'any' || mode === 'required') {
            return { mode: mode === 'any' ? 'required' : mode };
        }
    }
    return null;
}

/**
 * Build a canonical response IR.
 * @param {Record<string, any>} [partial]
 * @returns {Record<string, any>}
 */
export function createResponseIR(partial = {}) {
    const input = isPlainObject(partial) ? partial : {};
    const usageInput = isPlainObject(input.usage) ? input.usage : {};
    return {
        id: typeof input.id === 'string' ? input.id : '',
        model: typeof input.model === 'string' ? input.model : '',
        blocks: Array.isArray(input.blocks) ? input.blocks.filter(isPlainObject) : [],
        stopReason: normalizeStopReason(input.stopReason),
        usage: createUsageIR(usageInput),
        signature: typeof input.signature === 'string' && input.signature ? input.signature : null,
    };
}

/**
 * @param {unknown} use
 * @returns {string | null}
 */
export function normalizeStopReason(use) {
    if (typeof use !== 'string' || !use) return null;
    /** @type {Record<string, string>} */
    const map = {
        stop: 'stop', end_turn: 'stop', endturn: 'stop', stop_sequence: 'stop', completed: 'stop',
        length: 'length', max_tokens: 'length', max_output_tokens: 'length', max_output_tokens_reached: 'length',
        tool_calls: 'tool_calls', tool_use: 'tool_calls', function_call: 'tool_calls', function_call_requested: 'tool_calls', any: 'tool_calls',
        content_filter: 'content_filter', safety: 'content_filter', recitation: 'content_filter', refusal: 'content_filter', blocked: 'content_filter',
        malformed_function_call: 'tool_calls',
    };
    const key = use.toLowerCase();
    return map[key] ?? 'stop';
}

/**
 * Normalise token usage from any provider shape.
 * @param {Record<string, any>} [raw]
 * @returns {{ inputTokens: number | null, outputTokens: number | null, totalTokens: number | null }}
 */
export function createUsageIR(raw = {}) {
    const input = isPlainObject(raw) ? raw : {};
    const inputTokens = asIntOrNull(
        input.inputTokens ?? input.input_tokens ?? input.promptTokens ?? input.prompt_tokens
        ?? input.promptTokenCount ?? input.prompt_token_count ?? input.input_token_count,
    );
    const outputTokens = asIntOrNull(
        input.outputTokens ?? input.output_tokens ?? input.completionTokens ?? input.completion_tokens
        ?? input.candidatesTokenCount ?? input.candidates_token_count ?? input.output_token_count,
    );
    let totalTokens = asIntOrNull(input.totalTokens ?? input.total_tokens ?? input.totalTokenCount ?? input.total_token_count);
    if (totalTokens === null && inputTokens !== null && outputTokens !== null) {
        totalTokens = inputTokens + outputTokens;
    }
    return { inputTokens, outputTokens, totalTokens };
}
