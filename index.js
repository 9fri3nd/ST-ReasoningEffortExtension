/**
 * CC Reasoning Endpoints - SillyTavern frontend extension.
 *
 * Responsibilities:
 *   - own extension_settings.cc_reasoning_endpoints (init + migration)
 *   - install an idempotent window.fetch interceptor that reroutes
 *     /api/backends/chat-completions/{generate,status} to the server plugin
 *     ONLY for the nine supported sources when a reasoning or endpoint
 *     override is active, and restore window.fetch cleanly on deactivate
 *   - expose the shared controller contract to ui.js via mountUI(controller)
 */

import { getContext, extension_settings } from '../../../extensions.js';
import * as stScript from '../../../../script.js';
import {
    SETTINGS_KEY,
    SETTINGS_VERSION,
    SUPPORTED_SOURCE_IDS,
    SUPPORTED_SOURCES,
    REASONING_SCHEMAS,
    WIRE_PROTOCOLS,
    QUICK_PRESETS,
    ENDPOINT_PRESET_FIELDS,
    createDefaultSourceConfig,
    normalizeSettings,
    normalizeSourceConfig,
    normalizeModelRule,
    normalizeEndpointPreset,
    resolveEffectiveConfig,
    isSupportedSource,
    validateSettings,
    validateModelRule,
    validateEndpointConfig,
    scrubEndpointSecrets,
    generateId,
    isPlainObject,
} from './presets.js';

const { eventSource, event_types, saveSettingsDebounced, getRequestHeaders } = stScript;

const MODULE_NAME = 'cc-reasoning-endpoints';
const PLUGIN_BASE = '/api/plugins/cc-reasoning-endpoints';
const GENERATE_PATH = '/api/backends/chat-completions/generate';
const STATUS_PATH = '/api/backends/chat-completions/status';
const INTERCEPTOR_MARK = Symbol.for('cc-reasoning-endpoints.fetch-interceptor');
const ORIGINAL_FETCH_MARK = Symbol.for('cc-reasoning-endpoints.original-fetch');

const MODEL_SETTING_KEYS = Object.freeze({
    openai: 'openai_model',
    claude: 'claude_model',
    makersuite: 'google_model',
    vertexai: 'vertexai_model',
    mistralai: 'mistralai_model',
    deepseek: 'deepseek_model',
    xai: 'xai_model',
    zai: 'zai_model',
    moonshot: 'moonshot_model',
});

const MODEL_SELECT_IDS = Object.freeze({
    openai: 'model_openai_select',
    claude: 'model_claude_select',
    makersuite: 'model_google_select',
    vertexai: 'model_vertexai_select',
    mistralai: 'model_mistralai_select',
    deepseek: 'model_deepseek_select',
    xai: 'model_xai_select',
    zai: 'model_zai_select',
    moonshot: 'model_moonshot_select',
});

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

let active = false;
/** @type {FetchFunction | null} */
let originalFetch = null;
/** @type {FetchFunction | null} */
let interceptor = null;
/** @type {any} */
let uiHandle = null;
let uiMounted = false;
let healthState = { checked: false, ok: false, version: '', error: '', warnings: [] };
/** @type {Set<Function>} */
const stateListeners = new Set();
/** @type {Array<[string, Function]>} */
const eventSubscriptions = [];

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

function getSettings() {
    if (!isPlainObject(extension_settings[SETTINGS_KEY])) {
        extension_settings[SETTINGS_KEY] = normalizeSettings(extension_settings[SETTINGS_KEY]);
    }
    return extension_settings[SETTINGS_KEY];
}

function ensureSettings({ persistIfChanged = false } = {}) {
    const before = JSON.stringify(extension_settings[SETTINGS_KEY] ?? null);
    const normalized = normalizeSettings(extension_settings[SETTINGS_KEY]);
    extension_settings[SETTINGS_KEY] = normalized;
    if (persistIfChanged && JSON.stringify(normalized) !== before) {
        persistSettings();
    }
    return normalized;
}

function persistSettings() {
    try {
        saveSettingsDebounced();
    } catch (error) {
        console.warn(`[${MODULE_NAME}] failed to schedule settings save:`, error);
    }
}

function emitState(payload = {}) {
    let snapshot;
    try {
        snapshot = {
            settings: getSettings(),
            context: getActiveContext(),
            health: {
                ...healthState,
                warnings: Array.isArray(healthState.warnings) ? [...healthState.warnings] : [],
            },
            reason: payload.reason || 'change',
        };
    } catch (error) {
        console.warn(`[${MODULE_NAME}] failed to build state snapshot:`, error);
        return;
    }
    for (const listener of [...stateListeners]) {
        try {
            listener(snapshot);
        } catch (error) {
            console.error(`[${MODULE_NAME}] state listener failed:`, error);
        }
    }
}

// ---------------------------------------------------------------------------
// Active context
// ---------------------------------------------------------------------------

function getActiveContext() {
    let chatSettings = {};
    try {
        chatSettings = getContext().chatCompletionSettings || {};
    } catch {
        chatSettings = {};
    }
    const source = typeof chatSettings.chat_completion_source === 'string' ? chatSettings.chat_completion_source : '';

    let model = '';
    try {
        const context = getContext();
        if (typeof context.getChatCompletionModel === 'function') {
            model = context.getChatCompletionModel(chatSettings) || '';
        }
    } catch {
        model = '';
    }
    if (!model) {
        const key = MODEL_SETTING_KEYS[source];
        if (key && typeof chatSettings[key] === 'string') {
            model = chatSettings[key];
        }
    }

    const supported = isSupportedSource(source);
    const effectiveConfig = supported ? resolveEffectiveConfig(getSettings(), source, model || '') : null;
    return {
        source,
        model: model || '',
        isSupportedSource: supported,
        effectiveConfig,
    };
}

// ---------------------------------------------------------------------------
// Controller implementation
// ---------------------------------------------------------------------------

function updateGlobal(patch) {
    const settings = ensureSettings();
    const next = { ...settings };
    if (isPlainObject(patch)) {
        for (const key of ['followActiveSource', 'showInlineStrip', 'debugLog']) {
            if (Object.hasOwn(patch, key)) {
                next[key] = Boolean(patch[key]);
            }
        }
    }
    extension_settings[SETTINGS_KEY] = normalizeSettings(next);
    persistSettings();
    emitState({ reason: 'global' });
    return getSettings();
}

function updateSourceConfig(sourceId, patch) {
    if (!isSupportedSource(sourceId)) {
        throw new Error(`Unsupported chat completion source: ${sourceId}`);
    }
    const settings = ensureSettings();
    const current = settings.sources[sourceId];
    const next = { ...current };
    if (isPlainObject(patch)) {
        if (isPlainObject(patch.reasoning)) {
            next.reasoning = { ...current.reasoning, ...patch.reasoning };
        }
        if (isPlainObject(patch.endpoint)) {
            const { presets, ...rest } = patch.endpoint;
            next.endpoint = { ...current.endpoint, ...rest };
            if (Array.isArray(presets)) {
                next.endpoint.presets = presets;
            }
        }
        if (isPlainObject(patch.protocol)) {
            next.protocol = { ...current.protocol, ...patch.protocol };
        }
        if (Array.isArray(patch.modelRules)) {
            next.modelRules = patch.modelRules;
        }
    }
    settings.sources[sourceId] = normalizeSourceConfig(next, sourceId);
    persistSettings();
    emitState({ reason: 'source', sourceId });
    return settings.sources[sourceId];
}

function resetSourceConfig(sourceId) {
    if (!isSupportedSource(sourceId)) {
        throw new Error(`Unsupported chat completion source: ${sourceId}`);
    }
    const settings = ensureSettings();
    settings.sources[sourceId] = createDefaultSourceConfig(sourceId);
    persistSettings();
    emitState({ reason: 'reset', sourceId });
    return settings.sources[sourceId];
}

function applyQuickPreset(sourceId, presetId) {
    if (!isSupportedSource(sourceId)) return false;
    // Cross-source quick presets are intentional (e.g. OpenAI-compatible
    // gateways on another source), so validate the preset id, not the source.
    const preset = QUICK_PRESETS.find(item => item.id === presetId);
    if (!preset) return false;
    const settings = ensureSettings();
    const current = settings.sources[sourceId];
    updateSourceConfig(sourceId, {
        reasoning: { ...current.reasoning, ...preset.reasoning, enabled: true },
    });
    return true;
}

function upsertModelRule(sourceId, rule) {
    if (!isSupportedSource(sourceId)) {
        throw new Error(`Unsupported chat completion source: ${sourceId}`);
    }
    const normalized = normalizeModelRule(rule);
    if (!normalized) {
        throw new Error('Model rule requires a non-empty pattern.');
    }
    const validation = validateModelRule(normalized);
    if (!validation.ok) {
        throw new Error(validation.errors.join(' '));
    }
    const settings = ensureSettings();
    const source = settings.sources[sourceId];
    const index = source.modelRules.findIndex(item => item.id === normalized.id);
    if (index >= 0) {
        source.modelRules[index] = normalized;
    } else {
        source.modelRules.push(normalized);
    }
    persistSettings();
    emitState({ reason: 'rule', sourceId });
    return normalized;
}

function deleteModelRule(sourceId, ruleId) {
    if (!isSupportedSource(sourceId)) {
        throw new Error(`Unsupported chat completion source: ${sourceId}`);
    }
    const settings = ensureSettings();
    const source = settings.sources[sourceId];
    const before = source.modelRules.length;
    source.modelRules = source.modelRules.filter(rule => rule.id !== ruleId);
    const removed = source.modelRules.length !== before;
    if (removed) {
        persistSettings();
        emitState({ reason: 'rule', sourceId });
    }
    return removed;
}

function saveEndpointPreset(sourceId, preset) {
    if (!isSupportedSource(sourceId)) {
        throw new Error(`Unsupported chat completion source: ${sourceId}`);
    }
    const settings = ensureSettings();
    const source = settings.sources[sourceId];
    const raw = isPlainObject(preset) ? preset : {};
    const fields = {};
    for (const key of ENDPOINT_PRESET_FIELDS) {
        if (isPlainObject(raw.endpoint) && Object.hasOwn(raw.endpoint, key)) {
            fields[key] = raw.endpoint[key];
        } else if (Object.hasOwn(raw, key)) {
            fields[key] = raw[key];
        } else {
            fields[key] = source.endpoint[key];
        }
    }
    const name = typeof raw.name === 'string' && raw.name.trim()
        ? raw.name.trim()
        : `Preset ${source.endpoint.presets.length + 1}`;
    const normalized = normalizeEndpointPreset({
        id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : generateId('preset'),
        name,
        ...fields,
    });
    const validation = validateEndpointConfig({ ...normalized, enabled: false });
    if (!validation.ok) {
        throw new Error(validation.errors.join(' '));
    }
    const index = source.endpoint.presets.findIndex(item => item.id === normalized.id);
    if (index >= 0) {
        source.endpoint.presets[index] = normalized;
    } else {
        source.endpoint.presets.push(normalized);
    }
    source.endpoint.selectedPresetId = normalized.id;
    persistSettings();
    emitState({ reason: 'endpoint-preset', sourceId });
    return normalized;
}

function deleteEndpointPreset(sourceId, presetId) {
    if (!isSupportedSource(sourceId)) {
        throw new Error(`Unsupported chat completion source: ${sourceId}`);
    }
    const settings = ensureSettings();
    const source = settings.sources[sourceId];
    const before = source.endpoint.presets.length;
    source.endpoint.presets = source.endpoint.presets.filter(preset => preset.id !== presetId);
    const removed = source.endpoint.presets.length !== before;
    if (source.endpoint.selectedPresetId === presetId) {
        source.endpoint.selectedPresetId = '';
    }
    if (removed) {
        persistSettings();
        emitState({ reason: 'endpoint-preset', sourceId });
    }
    return removed;
}

function getHealthState() {
    return {
        ...healthState,
        warnings: Array.isArray(healthState.warnings) ? [...healthState.warnings] : [],
    };
}

function getFetchImpl() {
    return originalFetch || (typeof window !== 'undefined' ? window.fetch : null);
}

async function fetchWithHeaders(url, options = {}) {
    const fetchImpl = getFetchImpl();
    if (typeof fetchImpl !== 'function') {
        throw new Error('fetch is not available');
    }
    return fetchImpl.call(window, url, {
        ...options,
        headers: {
            ...getRequestHeaders(),
            ...(options.headers || {}),
        },
    });
}

function buildRequestContext(sourceId, chatSettings) {
    const settings = isPlainObject(chatSettings) ? chatSettings : {};
    /** @type {Record<string, any>} */
    const context = {
        stream: true,
        reverse_proxy: settings.reverse_proxy,
        proxy_password: settings.proxy_password,
        vertexai_auth_mode: settings.vertexai_auth_mode,
        vertexai_region: settings.vertexai_region,
        vertexai_express_project_id: settings.vertexai_express_project_id,
        zai_endpoint: settings.zai_endpoint,
        secret_id: settings.secret_id,
        gemini_api_version: settings.gemini_api_version,
    };
    if (sourceId === 'zai' && !context.zai_endpoint) {
        context.zai_endpoint = 'common';
    }
    return context;
}

async function checkHealth() {
    let data = null;
    try {
        const fetchImpl = getFetchImpl();
        if (typeof fetchImpl !== 'function') throw new Error('fetch is not available');
        const response = await fetchImpl.call(window, `${PLUGIN_BASE}/health`, {
            method: 'GET',
            headers: getRequestHeaders({ omitContentType: true }),
            cache: 'no-cache',
        });
        try {
            data = await response.json();
        } catch {
            data = null;
        }
        if (!response.ok) {
            throw new Error(data?.message || `Health check failed with HTTP ${response.status}`);
        }
        healthState = {
            checked: true,
            ok: data?.ok !== false,
            version: typeof data?.version === 'string' ? data.version : '',
            error: data?.ok === false ? 'Plugin reported unhealthy' : '',
            warnings: Array.isArray(data?.warnings) ? data.warnings : [],
        };
    } catch (error) {
        healthState = {
            checked: true,
            ok: false,
            version: '',
            error: error instanceof Error ? error.message : String(error),
            warnings: Array.isArray(data?.warnings) ? data.warnings : [],
        };
    }
    emitState({ reason: 'health' });
    return getHealthState();
}

async function requestPreview(sourceId, modelOverride) {
    if (!isSupportedSource(sourceId)) {
        throw new Error(`Unsupported chat completion source: ${sourceId}`);
    }
    const settings = getSettings();
    const context = getActiveContext();
    const model = typeof modelOverride === 'string' && modelOverride
        ? modelOverride
        : (context.source === sourceId ? context.model : '');
    const effective = resolveEffectiveConfig(settings, sourceId, model);
    if (!effective) {
        throw new Error(`Unsupported chat completion source: ${sourceId}`);
    }
    let chatSettings = {};
    try {
        chatSettings = getContext().chatCompletionSettings || {};
    } catch {
        chatSettings = {};
    }
    const payload = {
        source: sourceId,
        model,
        reasoning: effective.reasoning,
        endpoint: effective.endpoint,
        protocol: effective.protocol,
        request: buildRequestContext(sourceId, chatSettings),
        debugLog: settings.debugLog,
    };
    try {
        const response = await fetchWithHeaders(`${PLUGIN_BASE}/preview`, {
            method: 'POST',
            body: JSON.stringify(payload),
        });
        let data = null;
        try {
            data = await response.json();
        } catch {
            data = null;
        }
        if (!response.ok || !data) {
            return {
                ok: false,
                error: data?.message || `Preview failed with HTTP ${response.status}`,
                source: sourceId,
                model,
                url: '',
                targetUrl: '',
                headers: {},
                headersRedacted: {},
                body: null,
                warnings: [],
                applied: [],
                appliedRules: [],
            };
        }
        return data;
    } catch (error) {
        return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
            source: sourceId,
            model,
            url: '',
            targetUrl: '',
            headers: {},
            headersRedacted: {},
            body: null,
            warnings: [],
            applied: [],
            appliedRules: [],
        };
    }
}

function toStModelOptions(models) {
    /** @type {Set<string>} */
    const seen = new Set();
    /** @type {{ id: string, name?: string }[]} */
    const list = [];
    for (const model of Array.isArray(models) ? models : []) {
        if (!model || typeof model !== 'object') continue;
        const id = typeof model.id === 'string' ? model.id.trim() : (typeof model.name === 'string' ? model.name.trim() : '');
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const labelSource = [model.name, model.displayName, model.label]
            .find(value => typeof value === 'string' && value.trim() && !value.trim().startsWith('models/'));
        const label = labelSource ? labelSource.trim() : id;
        /** @type {{ id: string, name?: string }} */
        const option = { id };
        if (label && label !== id) option.name = label;
        list.push(option);
    }
    return list;
}

/**
 * Inject discovered models into SillyTavern's model select for the active
 * source and mark the connection online so sending works without an ST vault key.
 * @param {string} sourceId
 * @param {any[]} models
 * @returns {boolean}
 */
function syncModelsToST(sourceId, models = []) {
    if (!isSupportedSource(sourceId)) return false;
    let chatSettings = {};
    try {
        chatSettings = getContext().chatCompletionSettings || {};
    } catch {
        chatSettings = {};
    }
    if (!isPlainObject(chatSettings) || chatSettings.chat_completion_source !== sourceId) {
        return false;
    }
    const discovered = toStModelOptions(models);
    if (discovered.length === 0) return false;
    const modelKey = MODEL_SETTING_KEYS[sourceId];
    const currentModel = modelKey && typeof chatSettings[modelKey] === 'string' ? chatSettings[modelKey].trim() : '';
    const options = [...discovered];
    if (currentModel && !options.some(item => item.id === currentModel)) {
        options.unshift({ id: currentModel });
    }
    const selected = currentModel || options[0].id;

    const doc = typeof document !== 'undefined' ? document : null;
    const selectId = MODEL_SELECT_IDS[sourceId];
    const select = doc && typeof doc.getElementById === 'function' && selectId ? doc.getElementById(selectId) : null;
    if (select) {
        if (typeof select.replaceChildren === 'function') {
            select.replaceChildren();
        } else if (Array.isArray(select.options)) {
            select.options.length = 0;
        } else if (typeof select.removeChild === 'function') {
            while (select.firstChild) select.removeChild(select.firstChild);
        }
        for (const option of options) {
            /** @type {any} */
            let element;
            if (typeof doc.createElement === 'function') {
                element = doc.createElement('option');
                element.value = option.id;
                element.textContent = option.name || option.id;
            } else {
                element = { value: option.id, textContent: option.name || option.id };
            }
            if (typeof select.appendChild === 'function') {
                select.appendChild(element);
            } else if (Array.isArray(select.options)) {
                select.options.push(element);
            }
        }
        select.value = selected;
    }
    if (modelKey) chatSettings[modelKey] = selected;
    if (typeof stScript.setOnlineStatus === 'function') {
        try {
            stScript.setOnlineStatus(selected);
        } catch (error) {
            console.warn(`[${MODULE_NAME}] setOnlineStatus failed:`, error);
        }
    }
    emitState({ reason: 'model-sync', sourceId });
    return true;
}

async function testEndpointStatus(sourceId, options = {}) {
    const syncToST = Boolean(options && options.syncToST);
    if (!isSupportedSource(sourceId)) {
        return { ok: false, count: 0, models: [], error: `Unsupported chat completion source: ${sourceId}`, synced: false };
    }
    const settings = getSettings();
    const context = getActiveContext();
    const model = context.source === sourceId ? context.model : '';
    const effective = resolveEffectiveConfig(settings, sourceId, model);
    if (!effective) {
        return { ok: false, count: 0, models: [], error: `Unsupported chat completion source: ${sourceId}`, synced: false };
    }
    let chatSettings = {};
    try {
        chatSettings = getContext().chatCompletionSettings || {};
    } catch {
        chatSettings = {};
    }
    const payload = {
        source: sourceId,
        model,
        endpoint: effective.endpoint,
        reasoning: effective.reasoning,
        protocol: effective.protocol,
        request: buildRequestContext(sourceId, chatSettings),
        debugLog: settings.debugLog,
    };
    try {
        const response = await fetchWithHeaders(`${PLUGIN_BASE}/status`, {
            method: 'POST',
            body: JSON.stringify(payload),
        });
        let data = null;
        try {
            data = await response.json();
        } catch {
            data = null;
        }
        if (!response.ok) {
            return {
                ok: false,
                count: 0,
                models: [],
                status: response.status,
                error: data?.message || `Status check failed with HTTP ${response.status}`,
                synced: false,
            };
        }
        if (data?.error) {
            return {
                ok: false,
                count: 0,
                models: [],
                status: response.status,
                bypass: Boolean(data?.bypass),
                error: data?.message || 'Status check failed',
                synced: false,
            };
        }
        const models = Array.isArray(data?.data) ? data.data : [];
        const synced = syncToST ? syncModelsToST(sourceId, models) : false;
        return { ok: true, count: models.length, models, error: undefined, synced };
    } catch (error) {
        return { ok: false, count: 0, models: [], error: error instanceof Error ? error.message : String(error), synced: false };
    }
}

function exportSettingsJson(includeKeys = false) {
    const snapshot = normalizeSettings(getSettings());
    const clone = JSON.parse(JSON.stringify(snapshot));
    if (!includeKeys) {
        for (const sourceId of SUPPORTED_SOURCE_IDS) {
            const source = clone.sources?.[sourceId];
            if (!source) continue;
            if (source.endpoint) {
                source.endpoint = scrubEndpointSecrets(source.endpoint);
                if (Array.isArray(source.endpoint.presets)) {
                    source.endpoint.presets = source.endpoint.presets.map(preset => (
                        isPlainObject(preset) ? scrubEndpointSecrets(preset) : preset
                    ));
                }
            }
            if (Array.isArray(source.modelRules)) {
                for (const rule of source.modelRules) {
                    if (rule && isPlainObject(rule.endpoint)) {
                        rule.endpoint = scrubEndpointSecrets(rule.endpoint);
                    }
                }
            }
        }
    }
    return JSON.stringify({
        format: 'cc-reasoning-endpoints-settings',
        version: SETTINGS_VERSION,
        exportedAt: new Date().toISOString(),
        includesKeys: Boolean(includeKeys),
        settings: clone,
    }, null, 2);
}

function importSettingsJson(jsonText) {
    try {
        if (typeof jsonText !== 'string' || !jsonText.trim()) {
            return { ok: false, error: 'Imported JSON is empty.' };
        }
        const parsed = JSON.parse(jsonText);
        const raw = isPlainObject(parsed) && Object.hasOwn(parsed, 'settings') ? parsed.settings : parsed;
        if (!isPlainObject(raw)) {
            return { ok: false, error: 'Imported JSON must be a settings object.' };
        }
        const normalized = normalizeSettings(raw);
        /** @type {string[]} */
        const warnings = [];
        const isMissingCustomKey = (endpoint) => (
            isPlainObject(endpoint)
            && endpoint.authMode === 'custom'
            && !(typeof endpoint.customKey === 'string' && endpoint.customKey.trim())
        );
        for (const sourceId of SUPPORTED_SOURCE_IDS) {
            const source = normalized.sources[sourceId];
            if (isMissingCustomKey(source.endpoint)) {
                if (source.endpoint.enabled) source.endpoint.enabled = false;
                warnings.push(`${sourceId}.endpoint uses custom auth with no saved key (e.g. from a redacted export); endpoint override disabled. Re-enter the custom key before enabling it.`);
            }
            if (Array.isArray(source.endpoint.presets)) {
                for (const preset of source.endpoint.presets) {
                    if (isMissingCustomKey(preset)) {
                        warnings.push(`${sourceId} endpoint preset "${preset.name}" uses custom auth with no saved key; re-enter the custom key before using it.`);
                    }
                }
            }
            if (Array.isArray(source.modelRules)) {
                for (const rule of source.modelRules) {
                    if (isMissingCustomKey(rule.endpoint)) {
                        rule.overrideEndpoint = false;
                        if (rule.endpoint && rule.endpoint.enabled === true) {
                            rule.endpoint.enabled = false;
                        }
                        warnings.push(`${sourceId} model rule "${rule.name}" uses custom auth with no saved key; endpoint override disabled until the custom key is re-entered.`);
                    }
                }
            }
        }
        const validation = validateSettings(normalized);
        if (!validation.ok) {
            return { ok: false, error: validation.errors.join('\n') };
        }
        extension_settings[SETTINGS_KEY] = normalized;
        persistSettings();
        emitState({ reason: 'import' });
        return warnings.length > 0 ? { ok: true, warnings } : { ok: true };
    } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
}

function onStateChange(listener) {
    if (typeof listener !== 'function') return () => {};
    stateListeners.add(listener);
    return () => {
        stateListeners.delete(listener);
    };
}

const controller = Object.freeze({
    SUPPORTED_SOURCES,
    REASONING_SCHEMAS,
    WIRE_PROTOCOLS,
    QUICK_PRESETS,
    getSettings,
    getActiveContext,
    getHealthState,
    updateGlobal,
    updateSourceConfig,
    resetSourceConfig,
    applyQuickPreset,
    upsertModelRule,
    deleteModelRule,
    saveEndpointPreset,
    deleteEndpointPreset,
    checkHealth,
    requestPreview,
    testEndpointStatus,
    syncModelsToST,
    exportSettingsJson,
    importSettingsJson,
    onStateChange,
});

// ---------------------------------------------------------------------------
// Fetch interceptor
// ---------------------------------------------------------------------------

function resolveRequestUrl(input) {
    if (typeof input === 'string') return input;
    if (typeof URL !== 'undefined' && input instanceof URL) return input.toString();
    if (typeof Request !== 'undefined' && input instanceof Request) return input.url;
    return String(input ?? '');
}

function headersToPlainObject(headers) {
    /** @type {Record<string, string>} */
    const out = {};
    if (!headers) return out;
    if (typeof headers.forEach === 'function') {
        headers.forEach((/** @type {string} */ value, /** @type {string} */ key) => {
            out[key] = value;
        });
        return out;
    }
    if (typeof headers === 'object') {
        for (const [key, value] of Object.entries(headers)) {
            if (value !== undefined && value !== null) out[key] = String(value);
        }
    }
    return out;
}

function mergeHeaderSources(requestHeaders, initHeaders) {
    const merged = headersToPlainObject(requestHeaders);
    const extra = headersToPlainObject(initHeaders);
    for (const [name, value] of Object.entries(extra)) {
        const lower = name.toLowerCase();
        for (const existing of Object.keys(merged)) {
            if (existing.toLowerCase() === lower && existing !== name) {
                delete merged[existing];
            }
        }
        merged[name] = value;
    }
    return merged;
}

async function parseFetchJsonBody(input, init) {
    let raw = null;
    if (init && typeof init.body === 'string') {
        raw = init.body;
    } else if ((!init || init.body === undefined) && typeof Request !== 'undefined' && input instanceof Request) {
        try {
            raw = await input.clone().text();
        } catch {
            raw = null;
        }
    }
    if (typeof raw !== 'string' || !raw.trim()) return null;
    try {
        const parsed = JSON.parse(raw);
        return isPlainObject(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

function buildRewriteInit(input, init, payloadBody) {
    /** @type {Record<string, any>} */
    const nextInit = { ...(init || {}), body: payloadBody };
    if (typeof Request !== 'undefined' && input instanceof Request) {
        if (nextInit.method === undefined) nextInit.method = input.method;
        const headers = mergeHeaderSources(input.headers, init?.headers);
        if (Object.keys(headers).length > 0) nextInit.headers = headers;
        for (const key of ['signal', 'credentials', 'cache', 'mode', 'redirect', 'referrer', 'referrerPolicy', 'integrity', 'keepalive']) {
            if (nextInit[key] === undefined) {
                try {
                    const value = input[key];
                    if (value !== undefined) nextInit[key] = value;
                } catch {
                    // Some Request implementations throw on uncommon properties.
                }
            }
        }
    }
    return nextInit;
}

function shouldIntercept(pathname, method, source) {
    if (pathname !== GENERATE_PATH && pathname !== STATUS_PATH) return false;
    if (method !== 'POST') return false;
    return isSupportedSource(source);
}

async function interceptedFetch(input, init) {
    const original = originalFetch;
    if (typeof original !== 'function') {
        throw new Error('Original fetch is unavailable');
    }
    if (!active) {
        return original.call(window, input, init);
    }
    let targetUrl = null;
    let payload = null;
    try {
        const rawUrl = resolveRequestUrl(input);
        const origin = window.location?.origin || '';
        targetUrl = new URL(rawUrl, origin || 'http://localhost');
        if (origin && targetUrl.origin !== origin) {
            return original.call(window, input, init);
        }
        if (targetUrl.pathname !== GENERATE_PATH && targetUrl.pathname !== STATUS_PATH) {
            return original.call(window, input, init);
        }
        const method = String(
            init?.method
            || (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET'),
        ).toUpperCase();
        if (method !== 'POST') {
            return original.call(window, input, init);
        }
        const body = await parseFetchJsonBody(input, init);
        if (!body) {
            return original.call(window, input, init);
        }
        const source = body.chat_completion_source;
        if (!shouldIntercept(targetUrl.pathname, method, source)) {
            return original.call(window, input, init);
        }

        const settings = getSettings();
        let model = typeof body.model === 'string' ? body.model : '';
        if (!model && targetUrl.pathname === STATUS_PATH) {
            const context = getActiveContext();
            model = context.source === source ? context.model : '';
        }
        const effective = resolveEffectiveConfig(settings, source, model);
        if (!effective) {
            return original.call(window, input, init);
        }
        const protocolMode = typeof effective.protocol?.mode === 'string' ? effective.protocol.mode : 'native';
        const overrideActive = Boolean(
            effective.reasoning.enabled
            || effective.endpoint.enabled
            || (protocolMode && protocolMode !== 'native'),
        );
        if (!overrideActive) {
            return original.call(window, input, init);
        }

        if (targetUrl.pathname === GENERATE_PATH) {
            payload = {
                ...body,
                cc_reasoning: {
                    reasoning: effective.reasoning,
                    endpoint: effective.endpoint,
                    protocol: effective.protocol,
                    debugLog: settings.debugLog,
                },
            };
            return original.call(window, `${PLUGIN_BASE}/generate`, buildRewriteInit(input, init, JSON.stringify(payload)));
        }

        // STATUS_PATH: rebuild a plugin-shaped status request from ST's payload.
        /** @type {Record<string, any>} */
        let chatSettings = {};
        try {
            chatSettings = getContext().chatCompletionSettings || {};
        } catch {
            chatSettings = {};
        }
        const requestContext = {
            ...body,
            vertexai_auth_mode: body.vertexai_auth_mode ?? chatSettings.vertexai_auth_mode,
            vertexai_region: body.vertexai_region ?? chatSettings.vertexai_region,
            vertexai_express_project_id: body.vertexai_express_project_id ?? chatSettings.vertexai_express_project_id,
            zai_endpoint: body.zai_endpoint ?? chatSettings.zai_endpoint ?? 'common',
            secret_id: body.secret_id ?? chatSettings.secret_id,
            gemini_api_version: body.gemini_api_version ?? chatSettings.gemini_api_version,
        };
        payload = {
            source,
            model,
            endpoint: effective.endpoint,
            reasoning: effective.reasoning,
            protocol: effective.protocol,
            request: requestContext,
            fromStConnect: true,
            debugLog: settings.debugLog,
        };
        return original.call(window, `${PLUGIN_BASE}/status`, buildRewriteInit(input, init, JSON.stringify(payload)));
    } catch (error) {
        console.warn(`[${MODULE_NAME}] interceptor fell back to native fetch:`, error);
        return original.call(window, input, init);
    }
}

function installFetchInterceptor() {
    if (typeof window === 'undefined' || typeof window.fetch !== 'function') return;
    if (window.fetch[INTERCEPTOR_MARK]) {
        if (!originalFetch) {
            originalFetch = window.fetch[ORIGINAL_FETCH_MARK] || null;
        }
        return;
    }
    if (!originalFetch) {
        originalFetch = window.fetch;
    }
    const wrapper = function ccReasoningEndpointsFetch(input, init) {
        return interceptedFetch(input, init);
    };
    wrapper[INTERCEPTOR_MARK] = true;
    wrapper[ORIGINAL_FETCH_MARK] = originalFetch;
    interceptor = wrapper;
    window.fetch = wrapper;
}

function removeFetchInterceptor() {
    if (typeof window === 'undefined') return;
    if (interceptor && window.fetch === interceptor) {
        window.fetch = originalFetch || interceptor[ORIGINAL_FETCH_MARK] || window.fetch;
    }
    interceptor = null;
}

let connectButtonListenerInstalled = false;

function getToastr() {
    const candidate = /** @type {any} */ (globalThis).toastr;
    return candidate && typeof candidate === 'object' ? candidate : null;
}

/** @param {any} value */
function setStOnlineStatusSafe(value) {
    if (typeof stScript.setOnlineStatus === 'function') {
        try {
            stScript.setOnlineStatus(value);
        } catch (error) {
            console.warn(`[${MODULE_NAME}] setOnlineStatus failed:`, error);
        }
    }
}

/** @param {string} sourceId */
async function runConnectButtonBridge(sourceId) {
    const toastr = getToastr();
    try {
        const result = await testEndpointStatus(sourceId, { syncToST: true });
        if (result.ok) {
            if (result.count === 0) {
                setStOnlineStatusSafe('Valid');
            }
            if (typeof toastr?.success === 'function') {
                const label = result.count > 0
                    ? `Connected via CC Reasoning Endpoints (${result.count} models).`
                    : 'Connected via CC Reasoning Endpoints.';
                toastr.success(label);
            }
            return;
        }
        const noModelsRoute = result.status === 404 || result.status === 405 || result.status === 501 || result.bypass === true;
        if (noModelsRoute) {
            setStOnlineStatusSafe('Status check bypassed');
            if (typeof toastr?.info === 'function') {
                toastr.info('Status check bypassed (proxy does not implement /models). You can chat immediately.');
            } else if (typeof toastr?.warning === 'function') {
                toastr.warning('Status check bypassed (proxy does not implement /models).');
            }
            return;
        }
        setStOnlineStatusSafe('no_connection');
        if (typeof toastr?.error === 'function') {
            toastr.error(result.error || 'Connection failed.');
        }
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setStOnlineStatusSafe('no_connection');
        if (typeof toastr?.error === 'function') {
            toastr.error(message);
        }
    }
}

/** @param {any} event */
function handleConnectButtonClick(event) {
    if (!active || !event) return;
    const target = event.target;
    if (!target || typeof target !== 'object') return;
    const matched = target.id === 'api_button_openai'
        || (typeof target.closest === 'function' && Boolean(target.closest('#api_button_openai')));
    if (!matched) return;

    const context = getActiveContext();
    if (!context.isSupportedSource || !context.effectiveConfig) return;
    const endpoint = context.effectiveConfig.endpoint;
    if (!endpoint?.enabled || typeof endpoint.baseUrl !== 'string' || !endpoint.baseUrl.trim()) return;
    if (endpoint.authMode !== 'custom' && endpoint.authMode !== 'none') return;

    if (typeof event.preventDefault === 'function') event.preventDefault();
    if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
    void runConnectButtonBridge(context.source);
}

function installConnectButtonBridge() {
    if (connectButtonListenerInstalled) return;
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    document.addEventListener('click', handleConnectButtonClick, true);
    connectButtonListenerInstalled = true;
}

function removeConnectButtonBridge() {
    if (!connectButtonListenerInstalled) return;
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('click', handleConnectButtonClick, true);
    }
    connectButtonListenerInstalled = false;
}

// ---------------------------------------------------------------------------
// Events + UI mounting + lifecycle hooks
// ---------------------------------------------------------------------------

function handleActiveContextChange() {
    if (!active) return;
    emitState({ reason: 'active-context' });
}

function listenSettingsEvents() {
    if (eventSubscriptions.length > 0) return;
    const eventKeys = ['CHATCOMPLETION_SOURCE_CHANGED', 'CHATCOMPLETION_MODEL_CHANGED', 'SETTINGS_LOADED_AFTER', 'OAI_PRESET_CHANGED_AFTER'];
    for (const key of eventKeys) {
        const eventName = event_types[key];
        if (!eventName) continue;
        eventSource.on(eventName, handleActiveContextChange);
        eventSubscriptions.push([eventName, handleActiveContextChange]);
    }
}

function unlistenSettingsEvents() {
    for (const [eventName, handler] of eventSubscriptions.splice(0)) {
        try {
            eventSource.removeListener(eventName, handler);
        } catch {
            // ignored
        }
    }
}

function cleanupUiHandle(handle) {
    if (!handle) return;
    try {
        if (typeof handle === 'function') {
            handle();
        } else if (typeof handle.unmount === 'function') {
            handle.unmount();
        } else if (typeof handle.destroy === 'function') {
            handle.destroy();
        } else if (typeof handle.cleanup === 'function') {
            handle.cleanup();
        }
    } catch (error) {
        console.warn(`[${MODULE_NAME}] UI cleanup failed:`, error);
    }
}

async function mountUserInterface() {
    try {
        const ui = await import('./ui.js');
        if (ui && typeof ui.mountUI === 'function') {
            const handle = await ui.mountUI(controller);
            if (!active) {
                // Deactivated while the UI module was loading; clean up immediately.
                cleanupUiHandle(handle);
                return;
            }
            uiHandle = handle;
            uiMounted = true;
        } else {
            console.warn(`[${MODULE_NAME}] ui.js does not export mountUI(); running headless.`);
        }
    } catch (error) {
        // ui.js is owned by a parallel task and may not exist yet; stay headless.
        console.warn(`[${MODULE_NAME}] UI unavailable; running headless.`, error instanceof Error ? error.message : error);
    }
}

export async function activate() {
    if (active) {
        ensureSettings();
        return;
    }
    active = true;
    ensureSettings({ persistIfChanged: true });
    installFetchInterceptor();
    installConnectButtonBridge();
    listenSettingsEvents();
    emitState({ reason: 'activate' });
    // Do not await: SillyTavern's extension hook timeout is 5s and UI code loads separately.
    void mountUserInterface();
    void checkHealth();
}

export function deactivate() {
    if (!active) return;
    active = false;
    removeFetchInterceptor();
    removeConnectButtonBridge();
    unlistenSettingsEvents();
    cleanupUiHandle(uiHandle);
    uiHandle = null;
    uiMounted = false;
    emitState({ reason: 'deactivate' });
}

// Expose for debugging and for tests that import the module in a browser harness.
if (typeof window !== 'undefined') {
    window.ccReasoningEndpoints = {
        controller,
        get isActive() {
            return active;
        },
        get isUiMounted() {
            return uiMounted;
        },
    };
}
