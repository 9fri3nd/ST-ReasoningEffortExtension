/**
 * CC Reasoning & Endpoints — SillyTavern UI Extension Frontend
 *
 * Exports:
 *   mountUI(controller) -> { refresh(), destroy() }
 *
 * Pure DOM APIs (no unsafe innerHTML on dynamic data).
 * All CSS classes prefixed `.ccre-`, all element IDs prefixed `ccre_`.
 */

const EFFORT_OPTIONS = [
    { value: 'none', label: 'None' },
    { value: 'minimal', label: 'Minimal' },
    { value: 'low', label: 'Low' },
    { value: 'medium', label: 'Medium' },
    { value: 'high', label: 'High' },
    { value: 'xhigh', label: 'Extra High (xhigh)' },
    { value: 'max', label: 'Max' },
    { value: 'custom', label: 'Custom…' },
];

const INTERACTIONS_EFFORT_OPTIONS = [
    { value: 'low', label: 'Low' },
    { value: 'medium', label: 'Medium' },
    { value: 'high', label: 'High' },
    { value: 'xhigh', label: 'Extra High (xhigh)' },
    { value: 'custom', label: 'Custom…' },
];

const DEFAULT_WIRE_PROTOCOLS = [
    {
        id: 'native',
        label: 'Native (ST Default)',
        shortLabel: 'Native',
        path: 'SillyTavern default',
        description: 'Use SillyTavern’s native wire format for this source.',
    },
    {
        id: 'openai_chat',
        label: 'OpenAI Chat Completions (/chat/completions)',
        shortLabel: 'OAI Chat',
        path: 'POST /chat/completions',
        description: 'OpenAI-compatible Chat Completions wire protocol.',
    },
    {
        id: 'openai_responses',
        label: 'OpenAI Responses API (/responses)',
        shortLabel: 'Responses',
        path: 'POST /responses',
        description: 'OpenAI Responses API with structured reasoning summaries, verbosity, and web search.',
    },
    {
        id: 'anthropic_messages',
        label: 'Anthropic Messages (/messages)',
        shortLabel: 'Anthropic',
        path: 'POST /messages',
        description: 'Anthropic Messages API with anthropic-version and optional beta flags.',
    },
    {
        id: 'gemini_generate',
        label: 'Google Gemini (generateContent)',
        shortLabel: 'Gemini',
        path: 'POST /v1beta/models/{model}:generateContent',
        description: 'Google AI Studio Gemini generateContent / streamGenerateContent API.',
    },
    {
        id: 'vertex_generate',
        label: 'Google Vertex AI (generateContent)',
        shortLabel: 'Vertex',
        path: 'POST .../publishers/google/models/{model}:generateContent',
        description: 'Google Cloud Vertex AI generateContent / streamGenerateContent API.',
    },
    {
        id: 'google_interactions',
        label: 'Google Interactions API (/interactions)',
        shortLabel: 'Interactions',
        path: 'POST /{version}/interactions',
        description: 'Google Interactions API (AI Studio or Vertex AI) with thinking levels and Google Search.',
    },
    {
        id: 'mistral_conversations',
        label: 'Mistral Conversations (/conversations)',
        shortLabel: 'Mistral Conv',
        path: 'POST /v1/conversations',
        description: 'Mistral Conversations API with optional server storage and web search.',
    },
];

const REASONING_DELIVERY_OPTIONS = [
    { value: 'auto', label: 'Auto (best for active ST source)' },
    { value: 'think_tags', label: 'Wrap in <think>...</think> tags' },
    { value: 'native_field', label: 'Native reasoning field' },
    { value: 'drop', label: 'Hide / Drop' },
];

const RESPONSES_SUMMARY_OPTIONS = [
    { value: '', label: 'Off (omit)' },
    { value: 'auto', label: 'Auto' },
    { value: 'concise', label: 'Concise' },
    { value: 'detailed', label: 'Detailed' },
];

const RESPONSES_VERBOSITY_OPTIONS = [
    { value: '', label: 'Default (omit)' },
    { value: 'low', label: 'Low' },
    { value: 'medium', label: 'Medium' },
    { value: 'high', label: 'High' },
];

const INTERACTIONS_TARGET_OPTIONS = [
    { value: 'auto', label: 'Auto (match source)' },
    { value: 'aistudio', label: 'AI Studio' },
    { value: 'vertex', label: 'Vertex AI' },
];

const INTERACTIONS_API_VERSION_OPTIONS = [
    { value: 'v1beta', label: 'v1beta' },
    { value: 'v1', label: 'v1' },
    { value: 'v1beta1', label: 'v1beta1' },
];

const INTERACTIONS_THINKING_SUMMARIES_OPTIONS = [
    { value: '', label: 'Default (omit)' },
    { value: 'auto', label: 'Auto' },
    { value: 'none', label: 'None' },
];

const GEMINI_API_VERSION_OPTIONS = [
    { value: '', label: 'Default (ST config)' },
    { value: 'v1beta', label: 'v1beta' },
    { value: 'v1', label: 'v1' },
];

const ANTHROPIC_DISPLAY_OPTIONS = [
    { value: '', label: 'Default (omit)' },
    { value: 'summarized', label: 'Summarized' },
    { value: 'omitted', label: 'Omitted' },
];

const PATH_MODE_OPTIONS = [
    { value: 'append', label: 'Append standard path' },
    { value: 'exact', label: 'Exact full URL' },
];

const AUTH_MODE_OPTIONS = [
    { value: 'vault', label: 'ST Vault Key' },
    { value: 'custom', label: 'Custom Key' },
    { value: 'none', label: 'No Auth' },
];

const AUTH_PLACEMENT_OPTIONS = [
    { value: 'auto', label: 'Auto (provider default)' },
    { value: 'bearer', label: 'Authorization: Bearer' },
    { value: 'x-api-key', label: 'x-api-key header' },
    { value: 'query-key', label: '?key= query param' },
    { value: 'custom-header', label: 'Custom header…' },
];

const RULE_MATCH_MODE_OPTIONS = [
    { value: 'exact', label: 'Exact model ID' },
    { value: 'prefix', label: 'Prefix match' },
    { value: 'wildcard', label: 'Wildcard (* / ?)' },
    { value: 'regex', label: 'Regex pattern' },
];

const RULE_MATCH_BADGE_LABELS = {
    exact: 'EXACT',
    prefix: 'PREFIX',
    wildcard: 'WILDCARD',
    regex: 'REGEX',
};

/**
 * Safe DOM element builder. Never uses innerHTML.
 * @param {string} tag
 * @param {Record<string, any>} [attrs]
 * @param {...(Node|string|number|null|undefined|false)} children
 * @returns {HTMLElement}
 */
function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
        for (const [key, val] of Object.entries(attrs)) {
            if (val === undefined || val === null || val === false) continue;
            if (key === 'className') {
                node.className = String(val);
            } else if (key === 'text') {
                node.textContent = String(val);
            } else if (key === 'dataset' && typeof val === 'object') {
                for (const [dk, dv] of Object.entries(val)) {
                    if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
                }
            } else if (key.startsWith('on') && typeof val === 'function') {
                node.addEventListener(key.slice(2).toLowerCase(), val);
            } else if (key === 'checked' || key === 'disabled' || key === 'selected' || key === 'multiple' || key === 'open') {
                node[key] = Boolean(val);
            } else if (key === 'value') {
                node.value = String(val);
            } else if (key === 'htmlFor') {
                node.htmlFor = String(val);
            } else {
                node.setAttribute(key, String(val));
            }
        }
    }
    for (const child of children.flat()) {
        if (child === undefined || child === null || child === false) continue;
        if (child instanceof Node) {
            node.appendChild(child);
        } else {
            node.appendChild(document.createTextNode(String(child)));
        }
    }
    return node;
}

/**
 * Populate a <select> with { value, label } options.
 */
function populateSelect(selectEl, options, selectedValue) {
    selectEl.textContent = '';
    for (const opt of options) {
        const o = document.createElement('option');
        o.value = String(opt.value);
        o.textContent = String(opt.label);
        if (opt.disabled) o.disabled = true;
        selectEl.appendChild(o);
    }
    if (selectedValue !== undefined && selectedValue !== null) {
        selectEl.value = String(selectedValue);
    }
}

/**
 * Update an input/textarea/select value only if it's not actively focused by the user.
 */
function syncInputValue(inputEl, value) {
    const str = value === undefined || value === null ? '' : String(value);
    if (document.activeElement === inputEl) return;
    if (inputEl.value !== str) {
        inputEl.value = str;
    }
}

/**
 * Validate custom body JSON text (empty is valid; non-empty must parse to plain object).
 */
function validateJsonObjectText(text) {
    const trimmed = String(text || '').trim();
    if (!trimmed) return { state: 'empty', message: 'Empty (no extra keys merged)' };
    try {
        const parsed = JSON.parse(trimmed);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return { state: 'error', message: 'Must be a JSON object, e.g. {"key": "value"}' };
        }
        const count = Object.keys(parsed).length;
        return { state: 'ok', message: `Valid JSON object (${count} key${count === 1 ? '' : 's'})` };
    } catch (err) {
        return { state: 'error', message: `Invalid JSON: ${err.message}` };
    }
}

/**
 * Extract host from URL safely for compact display.
 */
function extractHost(urlStr) {
    const trimmed = String(urlStr || '').trim();
    if (!trimmed) return '';
    try {
        const u = new URL(trimmed);
        return u.host || trimmed;
    } catch {
        return trimmed.replace(/^https?:\/\//i, '').split('/')[0] || trimmed;
    }
}

/**
 * Generate a simple unique ID for rules or presets.
 */
function makeId(prefix) {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * Deep clone plain JSON-safe object.
 */
function cloneObj(obj) {
    try {
        return JSON.parse(JSON.stringify(obj));
    } catch {
        return {};
    }
}

/**
 * Format a compact summary label for a reasoning config.
 */
function formatReasoningSummary(reasoning, schemas) {
    if (!reasoning || !reasoning.enabled) return 'Off';
    const schema = reasoning.schema || 'passthrough';
    if (schema === 'passthrough') return 'Pass-through';
    if (schema === 'anthropic_budget') return `budget:${reasoning.budgetTokens ?? 0}`;
    if (schema === 'gemini_thinking') {
        if (reasoning.geminiMode === 'budget') return `budget:${reasoning.budgetTokens ?? 0}`;
        const eff = reasoning.effort === 'custom' ? (reasoning.customEffort || 'custom') : (reasoning.effort || 'medium');
        return `level:${eff}`;
    }
    if (schema === 'toggle_thinking') {
        const st = reasoning.toggleState || 'enabled';
        if (reasoning.toggleAlsoSendEffort) {
            const eff = reasoning.effort === 'custom' ? (reasoning.customEffort || 'custom') : (reasoning.effort || 'medium');
            return `${st} (${eff})`;
        }
        return st;
    }
    if (schema === 'nested_reasoning') {
        if (reasoning.nestedUseMaxTokens) return `nested:${reasoning.nestedMaxTokens ?? 0}t`;
        const eff = reasoning.effort === 'custom' ? (reasoning.customEffort || 'custom') : (reasoning.effort || 'medium');
        return `nested:${eff}`;
    }
    if (schema === 'responses_reasoning') {
        const eff = reasoning.effort === 'custom' ? (reasoning.customEffort || 'custom') : (reasoning.effort || 'medium');
        return `responses:${eff}`;
    }
    if (schema === 'interactions_thinking') {
        const eff = reasoning.effort === 'custom' ? (reasoning.customEffort || 'custom') : (reasoning.effort || 'medium');
        return `interactions:${eff}`;
    }
    const eff = reasoning.effort === 'custom' ? (reasoning.customEffort || 'custom') : (reasoning.effort || 'medium');
    const schemaObj = schemas.find(s => s.id === schema);
    const shortSchema = schema === 'openai_effort' ? 'effort' : schema === 'anthropic_adaptive' ? 'adaptive' : (schemaObj?.id || schema);
    return `${shortSchema}:${eff}`;
}

/**
 * Determine whether a schema currently uses the effort dropdown.
 */
function schemaUsesEffort(reasoning) {
    if (!reasoning) return false;
    const s = reasoning.schema;
    if (s === 'openai_effort' || s === 'anthropic_adaptive' || s === 'responses_reasoning' || s === 'interactions_thinking') return true;
    if (s === 'nested_reasoning') return !reasoning.nestedUseMaxTokens;
    if (s === 'gemini_thinking') return (reasoning.geminiMode || 'level') === 'level';
    if (s === 'toggle_thinking') return Boolean(reasoning.toggleAlsoSendEffort);
    return false;
}

/**
 * Create a default reasoning object for a source/rule (aligned with presets.js).
 */
function createDefaultReasoning(defaultSchema = 'openai_effort') {
    return {
        enabled: true,
        schema: defaultSchema || 'openai_effort',
        bypassNativeReasoning: true,
        effort: 'medium',
        customEffort: '',
        budgetTokens: 8192,
        geminiMode: 'level',
        includeThoughts: true,
        nestedUseMaxTokens: false,
        nestedMaxTokens: 8192,
        nestedExclude: false,
        anthropicDisplay: 'summarized',
        autoBumpMaxTokens: true,
        autoStripSampling: true,
        toggleState: 'enabled',
        toggleClearThinking: null,
        toggleAlsoSendEffort: false,
        responsesSummary: 'auto',
        interactionsSummaries: 'auto',
        customBodyMergeText: '',
        customBodyExcludeText: '',
    };
}

/**
 * Create a minimal partial reasoning object for the Model Rule editor so
 * unedited source-level reasoning fields are never clobbered on save.
 */
function createDefaultRuleReasoning(defaultSchema = 'openai_effort') {
    const schema = defaultSchema || 'openai_effort';
    const base = { enabled: true, schema };
    if (schema === 'anthropic_budget') {
        base.budgetTokens = 8192;
    } else if (schema === 'gemini_thinking') {
        base.geminiMode = 'level';
        base.effort = 'medium';
    } else if (schema === 'toggle_thinking') {
        base.toggleState = 'enabled';
    } else if (schema === 'responses_reasoning') {
        base.effort = 'medium';
        base.responsesSummary = 'auto';
    } else if (schema === 'interactions_thinking') {
        base.effort = 'medium';
        base.interactionsSummaries = 'auto';
    } else if (schema !== 'passthrough') {
        base.effort = 'medium';
    }
    return base;
}

/**
 * Create a minimal partial protocol object for the Model Rule editor.
 * Only includes the fields actually edited by the rule editor so source-level
 * protocol options (web search, store, beta headers, vertex project, etc.)
 * are preserved when resolveEffectiveConfig merges the rule.
 */
function createDefaultRuleProtocol() {
    return {
        mode: 'native',
        reasoningDelivery: 'auto',
    };
}

/**
 * Create a minimal partial endpoint object for the Model Rule editor so
 * unedited source-level endpoint fields (authPlacement, customHeaderName,
 * customHeadersText) are preserved when resolveEffectiveConfig merges the rule.
 */
function createDefaultRuleEndpoint() {
    return {
        enabled: true,
        baseUrl: '',
        pathMode: 'append',
        authMode: 'vault',
    };
}

/**
 * Create a default protocol object for a source/rule.
 */
function createDefaultProtocol() {
    return {
        mode: 'native',
        reasoningDelivery: 'auto',
        responsesSummary: 'auto',
        responsesVerbosity: '',
        responsesStore: false,
        responsesWebSearch: false,
        interactionsTarget: 'auto',
        interactionsApiVersion: 'v1beta',
        interactionsApiRevision: '',
        interactionsStore: false,
        interactionsThinkingSummaries: 'auto',
        interactionsGoogleSearch: false,
        anthropicVersion: '2023-06-01',
        anthropicBeta: '',
        geminiApiVersion: '',
        vertexRegion: '',
        vertexProjectId: '',
        mistralStore: false,
        mistralWebSearch: false,
    };
}

/**
 * Create a default endpoint object for a rule.
 */
function createDefaultEndpoint() {
    return {
        enabled: false,
        baseUrl: '',
        pathMode: 'append',
        authMode: 'vault',
        customKey: '',
        authPlacement: 'auto',
        customHeaderName: '',
        customHeadersText: '',
    };
}

/**
 * Mount the CC Reasoning & Endpoints UI into SillyTavern.
 * @param {object} controller
 * @returns {{ refresh: () => void, destroy: () => void }}
 */
export function mountUI(controller) {
    const SUPPORTED_SOURCES = Array.isArray(controller.SUPPORTED_SOURCES) ? controller.SUPPORTED_SOURCES : [];
    const REASONING_SCHEMAS = Array.isArray(controller.REASONING_SCHEMAS) ? controller.REASONING_SCHEMAS : [];
    const QUICK_PRESETS = Array.isArray(controller.QUICK_PRESETS) ? controller.QUICK_PRESETS : [];

    const defaultProtoMap = new Map(DEFAULT_WIRE_PROTOCOLS.map(p => [p.id, p]));
    const rawWireProtocols = (Array.isArray(controller.WIRE_PROTOCOLS) && controller.WIRE_PROTOCOLS.length > 0)
        ? controller.WIRE_PROTOCOLS
        : DEFAULT_WIRE_PROTOCOLS;
    const WIRE_PROTOCOLS = rawWireProtocols.map(p => {
        const base = defaultProtoMap.get(p.id) || {};
        return {
            id: p.id,
            label: p.label || base.label || p.id,
            shortLabel: p.shortLabel || base.shortLabel || p.label || p.id,
            path: p.pathHint || p.path || base.path || '',
            description: p.description || base.description || '',
        };
    });

    const sourceMap = new Map(SUPPORTED_SOURCES.map(s => [s.id, s]));
    const schemaMap = new Map(REASONING_SCHEMAS.map(s => [s.id, s]));
    const protocolMap = new Map(WIRE_PROTOCOLS.map(p => [p.id, p]));

    function getProtocolShortLabel(mode) {
        const id = mode || 'native';
        return protocolMap.get(id)?.shortLabel || defaultProtoMap.get(id)?.shortLabel || id;
    }

    function getProtocolLabel(mode) {
        const id = mode || 'native';
        return protocolMap.get(id)?.label || defaultProtoMap.get(id)?.label || id;
    }

    // Local UI state
    const initialCtx = controller.getActiveContext?.() || {};
    let selectedSourceId = (initialCtx.isSupportedSource && sourceMap.has(initialCtx.source))
        ? initialCtx.source
        : (SUPPORTED_SOURCES[0]?.id || 'openai');
    let lastSeenActiveSource = initialCtx.source || null;
    let lastEffortOptionsMode = 'standard';
    let editingRuleId = null; // null = closed, '__new__' = adding, or rule.id
    let draftRule = null;
    let resetConfirmPending = false;
    let resetConfirmTimer = null;
    let destroyed = false;
    const cleanups = [];

    function getSourceConfig(settings, sourceId) {
        const src = settings?.sources?.[sourceId] || {};
        return {
            reasoning: src.reasoning || {},
            protocol: src.protocol || {},
            endpoint: src.endpoint || {},
            modelRules: Array.isArray(src.modelRules) ? src.modelRules : [],
        };
    }

    function patchReasoning(patch) {
        const settings = controller.getSettings();
        const current = getSourceConfig(settings, selectedSourceId).reasoning;
        controller.updateSourceConfig(selectedSourceId, {
            reasoning: { ...current, ...patch },
        });
    }

    function patchProtocol(patch) {
        const settings = controller.getSettings();
        const current = getSourceConfig(settings, selectedSourceId).protocol;
        controller.updateSourceConfig(selectedSourceId, {
            protocol: { ...createDefaultProtocol(), ...current, ...patch },
        });
    }

    function patchEndpoint(patch) {
        const settings = controller.getSettings();
        const current = getSourceConfig(settings, selectedSourceId).endpoint;
        controller.updateSourceConfig(selectedSourceId, {
            endpoint: { ...current, ...patch },
        });
    }

    // =========================================================================
    // 1. BUILD MAIN SETTINGS DRAWER (#extensions_settings2)
    // =========================================================================

    const drawerTitleBadges = el('span', { className: 'ccre-drawer-title-badges' });
    const drawerContent = el('div', { className: 'inline-drawer-content ccre-body', id: 'ccre_drawer_content' });
    const drawerChevron = el('div', { className: 'inline-drawer-icon fa-solid fa-circle-chevron-down down' });

    const drawerHeader = el(
        'div',
        { className: 'inline-drawer-toggle inline-drawer-header', id: 'ccre_drawer_header' },
        el(
            'b',
            { className: 'ccre-drawer-title' },
            el('i', { className: 'fa-solid fa-sliders', 'aria-hidden': 'true' }),
            'CC Reasoning & Endpoints',
            drawerTitleBadges,
        ),
        drawerChevron,
    );

    // Fallback toggle if jQuery / ST global drawer handler is not loaded
    if (typeof window.jQuery === 'undefined') {
        drawerHeader.addEventListener('click', () => {
            const isOpen = drawerContent.style.display === 'flex';
            drawerContent.style.display = isOpen ? 'none' : 'flex';
            drawerChevron.classList.toggle('down', isOpen);
            drawerChevron.classList.toggle('up', !isOpen);
        });
    }

    const rootContainer = el(
        'div',
        { id: 'ccre_settings_root', className: 'ccre-root extension_container' },
        el('div', { className: 'inline-drawer', id: 'ccre_inline_drawer' }, drawerHeader, drawerContent),
    );

    // --- 1A. Health Bar ---
    const healthPillDot = el('span', { className: 'ccre-pill-dot' });
    const healthPillText = el('span', { text: 'Checking plugin…' });
    const healthPill = el('span', { className: 'ccre-pill', id: 'ccre_health_pill' }, healthPillDot, healthPillText);

    const healthRefreshBtn = el(
        'button',
        {
            type: 'button',
            id: 'ccre_health_refresh',
            className: 'menu_button ccre-btn',
            title: 'Check server plugin health',
            onClick: async () => {
                healthRefreshBtn.disabled = true;
                healthPillText.textContent = 'Checking…';
                try {
                    await controller.checkHealth();
                } finally {
                    healthRefreshBtn.disabled = false;
                    refresh();
                }
            },
        },
        el('i', { className: 'fa-solid fa-rotate', 'aria-hidden': 'true' }),
        'Refresh',
    );

    const healthHint = el(
        'div',
        { className: 'ccre-health-hint ccre-hidden', id: 'ccre_health_hint' },
        'Server plugin offline. Enable ',
        el('code', { text: 'enableServerPlugins: true' }),
        ' in SillyTavern ',
        el('code', { text: 'config.yaml' }),
        ', confirm ',
        el('code', { text: 'plugins/cc-reasoning-endpoints/' }),
        ' is installed, and restart SillyTavern. ',
        el('span', { id: 'ccre_health_error_detail' }),
    );
    const healthErrorDetail = healthHint.querySelector('#ccre_health_error_detail');

    const healthWarningsEl = el('div', { className: 'ccre-health-warnings ccre-hidden', id: 'ccre_health_warnings' });

    const healthBar = el(
        'div',
        { className: 'ccre-health-bar' },
        el('div', { className: 'ccre-health-left' }, healthPill),
        healthRefreshBtn,
        healthHint,
        healthWarningsEl,
    );

    // --- 1B. Global Toggles + 9-Source Bar + Quick Preset ---
    const followActiveCb = el('input', {
        type: 'checkbox',
        id: 'ccre_follow_active',
        onChange: () => {
            controller.updateGlobal({ followActiveSource: followActiveCb.checked });
            if (followActiveCb.checked) {
                const ctx = controller.getActiveContext?.() || {};
                if (ctx.isSupportedSource && sourceMap.has(ctx.source)) {
                    selectedSourceId = ctx.source;
                    editingRuleId = null;
                    draftRule = null;
                }
            }
            refresh();
        },
    });

    const showInlineCb = el('input', {
        type: 'checkbox',
        id: 'ccre_show_inline',
        onChange: () => controller.updateGlobal({ showInlineStrip: showInlineCb.checked }),
    });

    const debugLogCb = el('input', {
        type: 'checkbox',
        id: 'ccre_debug_log',
        onChange: () => controller.updateGlobal({ debugLog: debugLogCb.checked }),
    });

    const sourcesBar = el('div', { className: 'ccre-sources-bar', id: 'ccre_sources_bar', role: 'tablist' });
    const sourceNotesEl = el('div', { className: 'ccre-source-notes', id: 'ccre_source_notes' });

    const quickPresetSelect = el('select', { className: 'text_pole ccre-select', id: 'ccre_quick_preset_select' });
    const quickPresetApplyBtn = el(
        'button',
        {
            type: 'button',
            id: 'ccre_quick_preset_apply',
            className: 'menu_button ccre-btn ccre-btn-primary',
            onClick: () => {
                const presetId = quickPresetSelect.value;
                if (!presetId) return;
                const sourceLabel = sourceMap.get(selectedSourceId)?.label || selectedSourceId;
                try {
                    const applied = controller.applyQuickPreset(selectedSourceId, presetId);
                    if (applied) {
                        showUtilStatus(`Applied quick preset to ${sourceLabel}.`, 'ok');
                    } else {
                        showUtilStatus(`Quick preset could not be applied to ${sourceLabel}.`, 'err');
                    }
                } catch (err) {
                    showUtilStatus(err?.message || String(err), 'err');
                }
            },
        },
        el('i', { className: 'fa-solid fa-bolt', 'aria-hidden': 'true' }),
        'Apply Preset',
    );

    const sourceCard = el(
        'div',
        { className: 'ccre-card' },
        el(
            'div',
            { className: 'ccre-row-between' },
            el('label', { className: 'ccre-checkbox' }, followActiveCb, 'Follow Active Source'),
            el('label', { className: 'ccre-checkbox' }, showInlineCb, 'Show Inline Quick-Bar'),
            el('label', { className: 'ccre-checkbox' }, debugLogCb, 'Debug Log'),
        ),
        sourcesBar,
        sourceNotesEl,
        el(
            'div',
            { className: 'ccre-input-group' },
            quickPresetSelect,
            quickPresetApplyBtn,
        ),
    );

    // --- 1C. Reasoning Effort / Level Card ---
    const rEnabledCb = el('input', {
        type: 'checkbox',
        id: 'ccre_r_enabled',
        onChange: () => patchReasoning({ enabled: rEnabledCb.checked }),
    });

    const rSchemaSelect = el('select', {
        className: 'text_pole ccre-select',
        id: 'ccre_r_schema',
        onChange: () => patchReasoning({ schema: rSchemaSelect.value }),
    });
    populateSelect(
        rSchemaSelect,
        REASONING_SCHEMAS.map(s => ({ value: s.id, label: s.label })),
    );

    const rSchemaDesc = el('div', { className: 'ccre-hint', id: 'ccre_r_schema_desc' });

    const rBypassNativeCb = el('input', {
        type: 'checkbox',
        id: 'ccre_r_bypass_native',
        onChange: () => patchReasoning({ bypassNativeReasoning: rBypassNativeCb.checked }),
    });

    // Effort + Custom Effort
    const rEffortSelect = el('select', {
        className: 'text_pole ccre-select',
        id: 'ccre_r_effort',
        onChange: () => {
            const val = rEffortSelect.value;
            patchReasoning({ effort: val });
            if (val === 'custom') {
                rCustomEffortWrap.classList.remove('ccre-hidden');
                rCustomEffortInput.focus();
            }
        },
    });
    populateSelect(rEffortSelect, EFFORT_OPTIONS);

    const rCustomEffortInput = el('input', {
        type: 'text',
        className: 'text_pole ccre-input',
        id: 'ccre_r_custom_effort',
        placeholder: 'Custom effort value (e.g. ultra)',
        onInput: () => patchReasoning({ customEffort: rCustomEffortInput.value }),
    });
    const rEffortWrap = el(
        'div',
        { className: 'ccre-field', id: 'ccre_r_effort_wrap' },
        el('label', { className: 'ccre-field-label', htmlFor: 'ccre_r_effort', text: 'Reasoning Effort / Level' }),
        rEffortSelect,
    );
    const rCustomEffortWrap = el(
        'div',
        { className: 'ccre-field', id: 'ccre_r_custom_effort_wrap' },
        el('label', { className: 'ccre-field-label', htmlFor: 'ccre_r_custom_effort', text: 'Custom Effort Value' }),
        rCustomEffortInput,
    );

    // Budget Tokens
    const rBudgetInput = el('input', {
        type: 'number',
        className: 'text_pole ccre-input',
        id: 'ccre_r_budget_tokens',
        min: '-1',
        step: '1',
        placeholder: '4096',
        onInput: () => {
            const raw = rBudgetInput.value.trim();
            if (raw === '' || raw === '-') return;
            const num = Number(raw);
            if (!Number.isNaN(num)) patchReasoning({ budgetTokens: num });
        },
    });
    const rBudgetHint = el('div', { className: 'ccre-hint', id: 'ccre_r_budget_hint' });
    const rBudgetWrap = el(
        'div',
        { className: 'ccre-field', id: 'ccre_r_budget_wrap' },
        el('label', { className: 'ccre-field-label', htmlFor: 'ccre_r_budget_tokens', text: 'Thinking Budget Tokens' }),
        rBudgetInput,
        rBudgetHint,
    );

    // Gemini Mode + Include Thoughts
    const rGeminiModeSelect = el('select', {
        className: 'text_pole ccre-select',
        id: 'ccre_r_gemini_mode',
        onChange: () => patchReasoning({ geminiMode: rGeminiModeSelect.value }),
    });
    populateSelect(rGeminiModeSelect, [
        { value: 'level', label: 'Thinking Level (Gemini 3)' },
        { value: 'budget', label: 'Token Budget (Gemini 2.5)' },
    ]);
    const rGeminiModeWrap = el(
        'div',
        { className: 'ccre-field', id: 'ccre_r_gemini_mode_wrap' },
        el('label', { className: 'ccre-field-label', htmlFor: 'ccre_r_gemini_mode', text: 'Gemini Thinking Mode' }),
        rGeminiModeSelect,
    );

    const rIncludeThoughtsCb = el('input', {
        type: 'checkbox',
        id: 'ccre_r_include_thoughts',
        onChange: () => patchReasoning({ includeThoughts: rIncludeThoughtsCb.checked }),
    });
    const rIncludeThoughtsWrap = el(
        'label',
        { className: 'ccre-checkbox', id: 'ccre_r_include_thoughts_wrap' },
        rIncludeThoughtsCb,
        'Include thoughts in response (includeThoughts)',
    );

    // Nested Reasoning controls
    const rNestedUseMaxCb = el('input', {
        type: 'checkbox',
        id: 'ccre_r_nested_use_max',
        onChange: () => patchReasoning({ nestedUseMaxTokens: rNestedUseMaxCb.checked }),
    });
    const rNestedMaxInput = el('input', {
        type: 'number',
        className: 'text_pole ccre-input',
        id: 'ccre_r_nested_max_tokens',
        min: '0',
        step: '256',
        placeholder: '4096',
        onInput: () => {
            const num = Number(rNestedMaxInput.value);
            if (!Number.isNaN(num)) patchReasoning({ nestedMaxTokens: num });
        },
    });
    const rNestedExcludeCb = el('input', {
        type: 'checkbox',
        id: 'ccre_r_nested_exclude',
        onChange: () => patchReasoning({ nestedExclude: rNestedExcludeCb.checked }),
    });
    const rNestedMaxWrap = el(
        'div',
        { className: 'ccre-field', id: 'ccre_r_nested_max_wrap' },
        el('label', { className: 'ccre-field-label', htmlFor: 'ccre_r_nested_max_tokens', text: 'Nested max_tokens' }),
        rNestedMaxInput,
    );
    const rNestedFlagsWrap = el(
        'div',
        { className: 'ccre-row', id: 'ccre_r_nested_flags_wrap' },
        el('label', { className: 'ccre-checkbox' }, rNestedUseMaxCb, 'Use max_tokens instead of effort'),
        el('label', { className: 'ccre-checkbox' }, rNestedExcludeCb, 'Exclude reasoning from output'),
    );

    // Anthropic Display + Safety toggles
    const rAnthropicDisplaySelect = el('select', {
        className: 'text_pole ccre-select',
        id: 'ccre_r_anthropic_display',
        onChange: () => patchReasoning({ anthropicDisplay: rAnthropicDisplaySelect.value }),
    });
    populateSelect(rAnthropicDisplaySelect, ANTHROPIC_DISPLAY_OPTIONS);
    const rAnthropicDisplayWrap = el(
        'div',
        { className: 'ccre-field', id: 'ccre_r_anthropic_display_wrap' },
        el('label', { className: 'ccre-field-label', htmlFor: 'ccre_r_anthropic_display', text: 'Anthropic Thinking Display' }),
        rAnthropicDisplaySelect,
    );

    // OpenAI Responses Summary (for responses_reasoning schema)
    const rResponsesSummarySelect = el('select', {
        className: 'text_pole ccre-select',
        id: 'ccre_r_responses_summary',
        onChange: () => patchReasoning({ responsesSummary: rResponsesSummarySelect.value }),
    });
    populateSelect(rResponsesSummarySelect, RESPONSES_SUMMARY_OPTIONS);
    const rResponsesSummaryWrap = el(
        'div',
        { className: 'ccre-field', id: 'ccre_r_responses_summary_wrap' },
        el('label', { className: 'ccre-field-label', htmlFor: 'ccre_r_responses_summary', text: 'Responses Reasoning Summary' }),
        rResponsesSummarySelect,
    );

    // Google Interactions Thinking Summaries (for interactions_thinking schema)
    const rInteractionsSummariesSelect = el('select', {
        className: 'text_pole ccre-select',
        id: 'ccre_r_interactions_summaries',
        onChange: () => patchReasoning({ interactionsSummaries: rInteractionsSummariesSelect.value }),
    });
    populateSelect(rInteractionsSummariesSelect, INTERACTIONS_THINKING_SUMMARIES_OPTIONS);
    const rInteractionsSummariesWrap = el(
        'div',
        { className: 'ccre-field', id: 'ccre_r_interactions_summaries_wrap' },
        el('label', { className: 'ccre-field-label', htmlFor: 'ccre_r_interactions_summaries', text: 'Interactions Thinking Summaries' }),
        rInteractionsSummariesSelect,
    );

    const rAutoBumpCb = el('input', {
        type: 'checkbox',
        id: 'ccre_r_auto_bump',
        onChange: () => patchReasoning({ autoBumpMaxTokens: rAutoBumpCb.checked }),
    });
    const rAutoStripCb = el('input', {
        type: 'checkbox',
        id: 'ccre_r_auto_strip',
        onChange: () => patchReasoning({ autoStripSampling: rAutoStripCb.checked }),
    });
    const rAutoBumpWrap = el(
        'label',
        { className: 'ccre-checkbox', id: 'ccre_r_auto_bump_wrap' },
        rAutoBumpCb,
        'Auto-bump max_tokens > budget_tokens',
    );
    const rAutoStripWrap = el(
        'label',
        { className: 'ccre-checkbox', id: 'ccre_r_auto_strip_wrap' },
        rAutoStripCb,
        'Auto-strip incompatible sampling params',
    );

    // Toggle Thinking controls (GLM / DeepSeek / Moonshot)
    const rToggleStateSelect = el('select', {
        className: 'text_pole ccre-select',
        id: 'ccre_r_toggle_state',
        onChange: () => patchReasoning({ toggleState: rToggleStateSelect.value }),
    });
    populateSelect(rToggleStateSelect, [
        { value: 'enabled', label: 'Enabled' },
        { value: 'disabled', label: 'Disabled' },
    ]);
    const rToggleClearSelect = el('select', {
        className: 'text_pole ccre-select',
        id: 'ccre_r_toggle_clear',
        onChange: () => {
            const v = rToggleClearSelect.value;
            patchReasoning({ toggleClearThinking: v === '' ? null : v === 'true' });
        },
    });
    populateSelect(rToggleClearSelect, [
        { value: '', label: 'Default (omit)' },
        { value: 'true', label: 'true (clear thinking)' },
        { value: 'false', label: 'false (preserve thinking)' },
    ]);
    const rToggleAlsoEffortCb = el('input', {
        type: 'checkbox',
        id: 'ccre_r_toggle_also_effort',
        onChange: () => patchReasoning({ toggleAlsoSendEffort: rToggleAlsoEffortCb.checked }),
    });
    const rToggleWrap = el(
        'div',
        { className: 'ccre-grid-2', id: 'ccre_r_toggle_wrap' },
        el(
            'div',
            { className: 'ccre-field' },
            el('label', { className: 'ccre-field-label', htmlFor: 'ccre_r_toggle_state', text: 'Thinking Toggle State' }),
            rToggleStateSelect,
        ),
        el(
            'div',
            { className: 'ccre-field' },
            el('label', { className: 'ccre-field-label', htmlFor: 'ccre_r_toggle_clear', text: 'clear_thinking' }),
            rToggleClearSelect,
        ),
    );
    const rToggleAlsoEffortWrap = el(
        'label',
        { className: 'ccre-checkbox', id: 'ccre_r_toggle_also_effort_wrap' },
        rToggleAlsoEffortCb,
        'Also send reasoning_effort alongside thinking toggle',
    );

    // Custom Body JSON Merge & Exclude Keys
    const rCustomMergeTextarea = el('textarea', {
        className: 'text_pole ccre-textarea',
        id: 'ccre_r_custom_merge',
        rows: '3',
        placeholder: '{"reasoning_effort": "high"}',
        onInput: () => {
            updateJsonValidationBadge(rCustomMergeTextarea.value, rCustomMergeValidation);
            patchReasoning({ customBodyMergeText: rCustomMergeTextarea.value });
        },
    });
    const rCustomMergeValidation = el('div', { className: 'ccre-validation', id: 'ccre_r_custom_merge_val' });

    const rCustomExcludeTextarea = el('textarea', {
        className: 'text_pole ccre-textarea',
        id: 'ccre_r_custom_exclude',
        rows: '2',
        placeholder: 'temperature, top_p (comma or newline separated)',
        onInput: () => patchReasoning({ customBodyExcludeText: rCustomExcludeTextarea.value }),
    });

    const rCustomBodyDetails = el(
        'details',
        { className: 'ccre-details', id: 'ccre_r_custom_body_details' },
        el(
            'summary',
            {},
            el('span', {}, el('i', { className: 'fa-solid fa-code', 'aria-hidden': 'true' }), ' Custom Body JSON Merge & Exclude Keys'),
            el('i', { className: 'fa-solid fa-chevron-down', 'aria-hidden': 'true' }),
        ),
        el(
            'div',
            { className: 'ccre-details-body' },
            el(
                'div',
                { className: 'ccre-field' },
                el('label', { className: 'ccre-field-label', htmlFor: 'ccre_r_custom_merge', text: 'JSON Merge Patch (deep-merged into outbound body)' }),
                rCustomMergeTextarea,
                rCustomMergeValidation,
            ),
            el(
                'div',
                { className: 'ccre-field' },
                el('label', { className: 'ccre-field-label', htmlFor: 'ccre_r_custom_exclude', text: 'Exclude Body Keys (comma or newline separated)' }),
                rCustomExcludeTextarea,
            ),
        ),
    );

    const reasoningControlsBody = el(
        'div',
        { className: 'ccre-body', style: 'padding:0;gap:8px;' },
        el(
            'div',
            { className: 'ccre-field' },
            el('label', { className: 'ccre-field-label', htmlFor: 'ccre_r_schema', text: 'Reasoning Schema' }),
            rSchemaSelect,
            rSchemaDesc,
        ),
        el('div', { className: 'ccre-grid-2' }, rGeminiModeWrap, rEffortWrap, rCustomEffortWrap, rBudgetWrap, rNestedMaxWrap, rAnthropicDisplayWrap, rResponsesSummaryWrap, rInteractionsSummariesWrap),
        rToggleWrap,
        rToggleAlsoEffortWrap,
        rNestedFlagsWrap,
        rIncludeThoughtsWrap,
        el('div', { className: 'ccre-row' }, rAutoBumpWrap, rAutoStripWrap),
        el('label', { className: 'ccre-checkbox' }, rBypassNativeCb, 'Bypass SillyTavern native reasoning fields'),
        rCustomBodyDetails,
    );

    const reasoningCard = el(
        'div',
        { className: 'ccre-card', id: 'ccre_reasoning_card' },
        el(
            'div',
            { className: 'ccre-card-header' },
            el('span', { className: 'ccre-card-title' }, el('i', { className: 'fa-solid fa-brain', 'aria-hidden': 'true' }), 'Reasoning Effort / Level'),
            el('label', { className: 'ccre-checkbox' }, rEnabledCb, 'Enable'),
        ),
        reasoningControlsBody,
    );

    // --- 1C-2. API Wire Protocol Card ---
    const pHeaderBadge = el('span', { className: 'ccre-pill', id: 'ccre_p_header_badge', text: 'Native' });

    const pModeSelect = el('select', {
        className: 'text_pole ccre-select',
        id: 'ccre_p_mode',
        onChange: () => patchProtocol({ mode: pModeSelect.value }),
    });
    populateSelect(
        pModeSelect,
        WIRE_PROTOCOLS.map(p => ({ value: p.id, label: p.label })),
    );

    const pModeDesc = el('div', { className: 'ccre-hint', id: 'ccre_p_mode_desc' });

    const pReasoningDeliverySelect = el('select', {
        className: 'text_pole ccre-select',
        id: 'ccre_p_reasoning_delivery',
        onChange: () => patchProtocol({ reasoningDelivery: pReasoningDeliverySelect.value }),
    });
    populateSelect(pReasoningDeliverySelect, REASONING_DELIVERY_OPTIONS);
    const pReasoningDeliveryWrap = el(
        'div',
        { className: 'ccre-field', id: 'ccre_p_reasoning_delivery_wrap' },
        el('label', { className: 'ccre-field-label', htmlFor: 'ccre_p_reasoning_delivery', text: 'Reasoning Delivery' }),
        pReasoningDeliverySelect,
    );

    // Sub-controls: OpenAI Responses
    const pResponsesSummarySelect = el('select', {
        className: 'text_pole ccre-select',
        id: 'ccre_p_responses_summary',
        onChange: () => patchProtocol({ responsesSummary: pResponsesSummarySelect.value }),
    });
    populateSelect(pResponsesSummarySelect, RESPONSES_SUMMARY_OPTIONS);

    const pResponsesVerbositySelect = el('select', {
        className: 'text_pole ccre-select',
        id: 'ccre_p_responses_verbosity',
        onChange: () => patchProtocol({ responsesVerbosity: pResponsesVerbositySelect.value }),
    });
    populateSelect(pResponsesVerbositySelect, RESPONSES_VERBOSITY_OPTIONS);

    const pResponsesStoreCb = el('input', {
        type: 'checkbox',
        id: 'ccre_p_responses_store',
        onChange: () => patchProtocol({ responsesStore: pResponsesStoreCb.checked }),
    });
    const pResponsesWebSearchCb = el('input', {
        type: 'checkbox',
        id: 'ccre_p_responses_web_search',
        onChange: () => patchProtocol({ responsesWebSearch: pResponsesWebSearchCb.checked }),
    });

    const pSubOpenAIResponses = el(
        'div',
        { className: 'ccre-proto-subbox ccre-hidden', id: 'ccre_p_sub_openai_responses' },
        el(
            'div',
            { className: 'ccre-grid-2' },
            el(
                'div',
                { className: 'ccre-field' },
                el('label', { className: 'ccre-field-label', htmlFor: 'ccre_p_responses_summary', text: 'Reasoning Summary' }),
                pResponsesSummarySelect,
            ),
            el(
                'div',
                { className: 'ccre-field' },
                el('label', { className: 'ccre-field-label', htmlFor: 'ccre_p_responses_verbosity', text: 'Text Verbosity' }),
                pResponsesVerbositySelect,
            ),
        ),
        el(
            'div',
            { className: 'ccre-row' },
            el('label', { className: 'ccre-checkbox' }, pResponsesStoreCb, 'Store on Server'),
            el('label', { className: 'ccre-checkbox' }, pResponsesWebSearchCb, 'Enable Web Search (web_search_preview)'),
        ),
    );

    // Sub-controls: Google Interactions
    const pInteractionsTargetSelect = el('select', {
        className: 'text_pole ccre-select',
        id: 'ccre_p_interactions_target',
        onChange: () => patchProtocol({ interactionsTarget: pInteractionsTargetSelect.value }),
    });
    populateSelect(pInteractionsTargetSelect, INTERACTIONS_TARGET_OPTIONS);

    const pInteractionsApiVersionSelect = el('select', {
        className: 'text_pole ccre-select',
        id: 'ccre_p_interactions_api_version',
        onChange: () => patchProtocol({ interactionsApiVersion: pInteractionsApiVersionSelect.value }),
    });
    populateSelect(pInteractionsApiVersionSelect, INTERACTIONS_API_VERSION_OPTIONS);

    const pInteractionsApiRevisionInput = el('input', {
        type: 'text',
        className: 'text_pole ccre-input',
        id: 'ccre_p_interactions_api_revision',
        placeholder: '2026-05-20',
        onInput: () => patchProtocol({ interactionsApiRevision: pInteractionsApiRevisionInput.value }),
    });

    const pInteractionsThinkingSummariesSelect = el('select', {
        className: 'text_pole ccre-select',
        id: 'ccre_p_interactions_thinking_summaries',
        onChange: () => patchProtocol({ interactionsThinkingSummaries: pInteractionsThinkingSummariesSelect.value }),
    });
    populateSelect(pInteractionsThinkingSummariesSelect, INTERACTIONS_THINKING_SUMMARIES_OPTIONS);

    const pInteractionsStoreCb = el('input', {
        type: 'checkbox',
        id: 'ccre_p_interactions_store',
        onChange: () => patchProtocol({ interactionsStore: pInteractionsStoreCb.checked }),
    });
    const pInteractionsGoogleSearchCb = el('input', {
        type: 'checkbox',
        id: 'ccre_p_interactions_google_search',
        onChange: () => patchProtocol({ interactionsGoogleSearch: pInteractionsGoogleSearchCb.checked }),
    });

    const pInteractionsVertexRegionInput = el('input', {
        type: 'text',
        className: 'text_pole ccre-input',
        id: 'ccre_p_interactions_vertex_region',
        placeholder: 'us-central1',
        onInput: () => patchProtocol({ vertexRegion: pInteractionsVertexRegionInput.value }),
    });
    const pInteractionsVertexProjectInput = el('input', {
        type: 'text',
        className: 'text_pole ccre-input',
        id: 'ccre_p_interactions_vertex_project',
        placeholder: 'my-gcp-project',
        onInput: () => patchProtocol({ vertexProjectId: pInteractionsVertexProjectInput.value }),
    });
    const pInteractionsVertexWrap = el(
        'div',
        { className: 'ccre-grid-2 ccre-hidden', id: 'ccre_p_interactions_vertex_wrap' },
        el(
            'div',
            { className: 'ccre-field' },
            el('label', { className: 'ccre-field-label', htmlFor: 'ccre_p_interactions_vertex_region', text: 'Vertex Region' }),
            pInteractionsVertexRegionInput,
        ),
        el(
            'div',
            { className: 'ccre-field' },
            el('label', { className: 'ccre-field-label', htmlFor: 'ccre_p_interactions_vertex_project', text: 'Vertex Project ID' }),
            pInteractionsVertexProjectInput,
        ),
    );

    const pSubGoogleInteractions = el(
        'div',
        { className: 'ccre-proto-subbox ccre-hidden', id: 'ccre_p_sub_google_interactions' },
        el(
            'div',
            { className: 'ccre-grid-2' },
            el(
                'div',
                { className: 'ccre-field' },
                el('label', { className: 'ccre-field-label', htmlFor: 'ccre_p_interactions_target', text: 'Target Platform' }),
                pInteractionsTargetSelect,
            ),
            el(
                'div',
                { className: 'ccre-field' },
                el('label', { className: 'ccre-field-label', htmlFor: 'ccre_p_interactions_api_version', text: 'API Version' }),
                pInteractionsApiVersionSelect,
            ),
            el(
                'div',
                { className: 'ccre-field' },
                el('label', { className: 'ccre-field-label', htmlFor: 'ccre_p_interactions_api_revision', text: 'Api-Revision Header (optional)' }),
                pInteractionsApiRevisionInput,
            ),
            el(
                'div',
                { className: 'ccre-field' },
                el('label', { className: 'ccre-field-label', htmlFor: 'ccre_p_interactions_thinking_summaries', text: 'Thinking Summaries' }),
                pInteractionsThinkingSummariesSelect,
            ),
        ),
        pInteractionsVertexWrap,
        el(
            'div',
            { className: 'ccre-row' },
            el('label', { className: 'ccre-checkbox' }, pInteractionsStoreCb, 'Store on Server'),
            el('label', { className: 'ccre-checkbox' }, pInteractionsGoogleSearchCb, 'Enable Google Search'),
        ),
    );

    // Sub-controls: Anthropic Messages
    const pAnthropicVersionInput = el('input', {
        type: 'text',
        className: 'text_pole ccre-input',
        id: 'ccre_p_anthropic_version',
        placeholder: '2023-06-01',
        onInput: () => patchProtocol({ anthropicVersion: pAnthropicVersionInput.value }),
    });
    const pAnthropicBetaInput = el('input', {
        type: 'text',
        className: 'text_pole ccre-input',
        id: 'ccre_p_anthropic_beta',
        placeholder: 'interleaved-thinking-2025-05-14, ...',
        onInput: () => patchProtocol({ anthropicBeta: pAnthropicBetaInput.value }),
    });
    const pSubAnthropicMessages = el(
        'div',
        { className: 'ccre-proto-subbox ccre-hidden', id: 'ccre_p_sub_anthropic_messages' },
        el(
            'div',
            { className: 'ccre-grid-2' },
            el(
                'div',
                { className: 'ccre-field' },
                el('label', { className: 'ccre-field-label', htmlFor: 'ccre_p_anthropic_version', text: 'anthropic-version' }),
                pAnthropicVersionInput,
            ),
            el(
                'div',
                { className: 'ccre-field' },
                el('label', { className: 'ccre-field-label', htmlFor: 'ccre_p_anthropic_beta', text: 'anthropic-beta (comma-separated)' }),
                pAnthropicBetaInput,
            ),
        ),
    );

    // Sub-controls: Google Gemini (generateContent)
    const pGeminiApiVersionSelect = el('select', {
        className: 'text_pole ccre-select',
        id: 'ccre_p_gemini_api_version',
        onChange: () => patchProtocol({ geminiApiVersion: pGeminiApiVersionSelect.value }),
    });
    populateSelect(pGeminiApiVersionSelect, GEMINI_API_VERSION_OPTIONS);
    const pSubGeminiGenerate = el(
        'div',
        { className: 'ccre-proto-subbox ccre-hidden', id: 'ccre_p_sub_gemini_generate' },
        el(
            'div',
            { className: 'ccre-field' },
            el('label', { className: 'ccre-field-label', htmlFor: 'ccre_p_gemini_api_version', text: 'API Version Override (optional)' }),
            pGeminiApiVersionSelect,
        ),
    );

    // Sub-controls: Google Vertex AI (generateContent)
    const pVertexRegionInput = el('input', {
        type: 'text',
        className: 'text_pole ccre-input',
        id: 'ccre_p_vertex_region',
        placeholder: 'us-central1',
        onInput: () => patchProtocol({ vertexRegion: pVertexRegionInput.value }),
    });
    const pVertexProjectIdInput = el('input', {
        type: 'text',
        className: 'text_pole ccre-input',
        id: 'ccre_p_vertex_project_id',
        placeholder: 'my-gcp-project',
        onInput: () => patchProtocol({ vertexProjectId: pVertexProjectIdInput.value }),
    });
    const pSubVertexGenerate = el(
        'div',
        { className: 'ccre-proto-subbox ccre-hidden', id: 'ccre_p_sub_vertex_generate' },
        el(
            'div',
            { className: 'ccre-grid-2' },
            el(
                'div',
                { className: 'ccre-field' },
                el('label', { className: 'ccre-field-label', htmlFor: 'ccre_p_vertex_region', text: 'Vertex Region Override (optional)' }),
                pVertexRegionInput,
            ),
            el(
                'div',
                { className: 'ccre-field' },
                el('label', { className: 'ccre-field-label', htmlFor: 'ccre_p_vertex_project_id', text: 'Vertex Project ID Override (optional)' }),
                pVertexProjectIdInput,
            ),
        ),
    );

    // Sub-controls: Mistral Conversations
    const pMistralStoreCb = el('input', {
        type: 'checkbox',
        id: 'ccre_p_mistral_store',
        onChange: () => patchProtocol({ mistralStore: pMistralStoreCb.checked }),
    });
    const pMistralWebSearchCb = el('input', {
        type: 'checkbox',
        id: 'ccre_p_mistral_web_search',
        onChange: () => patchProtocol({ mistralWebSearch: pMistralWebSearchCb.checked }),
    });
    const pSubMistralConversations = el(
        'div',
        { className: 'ccre-proto-subbox ccre-hidden', id: 'ccre_p_sub_mistral_conversations' },
        el(
            'div',
            { className: 'ccre-row' },
            el('label', { className: 'ccre-checkbox' }, pMistralStoreCb, 'Store on Server'),
            el('label', { className: 'ccre-checkbox' }, pMistralWebSearchCb, 'Enable Web Search'),
        ),
    );

    const protocolCard = el(
        'div',
        { className: 'ccre-card', id: 'ccre_protocol_card' },
        el(
            'div',
            { className: 'ccre-card-header' },
            el('span', { className: 'ccre-card-title' }, el('i', { className: 'fa-solid fa-shuffle', 'aria-hidden': 'true' }), 'API Wire Protocol'),
            pHeaderBadge,
        ),
        el(
            'div',
            { className: 'ccre-field' },
            el('label', { className: 'ccre-field-label', htmlFor: 'ccre_p_mode', text: 'Protocol Mode' }),
            pModeSelect,
            pModeDesc,
        ),
        pReasoningDeliveryWrap,
        pSubOpenAIResponses,
        pSubGoogleInteractions,
        pSubAnthropicMessages,
        pSubGeminiGenerate,
        pSubVertexGenerate,
        pSubMistralConversations,
    );

    // --- 1D. API Endpoint Override Card ---
    const eEnabledCb = el('input', {
        type: 'checkbox',
        id: 'ccre_e_enabled',
        onChange: () => patchEndpoint({ enabled: eEnabledCb.checked }),
    });

    const ePresetSelect = el('select', {
        className: 'text_pole ccre-select',
        id: 'ccre_e_preset_select',
        onChange: () => {
            const presetId = ePresetSelect.value;
            const settings = controller.getSettings();
            const ep = getSourceConfig(settings, selectedSourceId).endpoint;
            const presets = Array.isArray(ep.presets) ? ep.presets : [];
            const found = presets.find(p => p.id === presetId);
            if (found) {
                patchEndpoint({
                    selectedPresetId: found.id,
                    baseUrl: found.baseUrl ?? '',
                    pathMode: found.pathMode || 'append',
                    authMode: found.authMode || 'vault',
                    customKey: found.customKey ?? '',
                    authPlacement: found.authPlacement || 'auto',
                    customHeaderName: found.customHeaderName ?? '',
                    customHeadersText: found.customHeadersText ?? '',
                });
                ePresetNameInput.value = found.name || '';
            } else {
                patchEndpoint({ selectedPresetId: '' });
            }
        },
    });

    const ePresetNameInput = el('input', {
        type: 'text',
        className: 'text_pole ccre-input',
        id: 'ccre_e_preset_name',
        placeholder: 'Preset name…',
    });

    const ePresetSaveBtn = el(
        'button',
        {
            type: 'button',
            id: 'ccre_e_preset_save',
            className: 'menu_button ccre-btn',
            title: 'Save current endpoint settings as a preset',
            onClick: () => {
                const name = ePresetNameInput.value.trim();
                if (!name) {
                    showUtilStatus('Enter a preset name before saving.', 'err');
                    ePresetNameInput.focus();
                    return;
                }
                const settings = controller.getSettings();
                const ep = getSourceConfig(settings, selectedSourceId).endpoint;
                const presets = Array.isArray(ep.presets) ? ep.presets : [];
                const existing = presets.find(p => p.id === ep.selectedPresetId && p.name === name)
                    || presets.find(p => p.name === name);
                try {
                    controller.saveEndpointPreset(selectedSourceId, {
                        id: existing ? existing.id : makeId('ep'),
                        name,
                        baseUrl: ep.baseUrl || '',
                        pathMode: ep.pathMode || 'append',
                        authMode: ep.authMode || 'vault',
                        customKey: ep.customKey || '',
                        authPlacement: ep.authPlacement || 'auto',
                        customHeaderName: ep.customHeaderName || '',
                        customHeadersText: ep.customHeadersText || '',
                    });
                    showUtilStatus(`Saved endpoint preset "${name}".`, 'ok');
                } catch (err) {
                    showUtilStatus(err?.message || String(err), 'err');
                }
            },
        },
        el('i', { className: 'fa-solid fa-floppy-disk', 'aria-hidden': 'true' }),
        'Save',
    );

    const ePresetDeleteBtn = el(
        'button',
        {
            type: 'button',
            id: 'ccre_e_preset_delete',
            className: 'menu_button ccre-btn ccre-btn-danger',
            title: 'Delete selected endpoint preset',
            onClick: () => {
                const presetId = ePresetSelect.value;
                if (!presetId) return;
                try {
                    controller.deleteEndpointPreset(selectedSourceId, presetId);
                    ePresetNameInput.value = '';
                    showUtilStatus('Deleted endpoint preset.', 'ok');
                } catch (err) {
                    showUtilStatus(err?.message || String(err), 'err');
                }
            },
        },
        el('i', { className: 'fa-solid fa-trash', 'aria-hidden': 'true' }),
    );

    const eBaseUrlInput = el('input', {
        type: 'url',
        className: 'text_pole ccre-input',
        id: 'ccre_e_base_url',
        placeholder: 'https://api.example.com/v1',
        onInput: () => patchEndpoint({ baseUrl: eBaseUrlInput.value }),
    });
    const eBaseUrlDefaultHint = el('div', { className: 'ccre-hint', id: 'ccre_e_base_url_hint' });

    const ePathModeSelect = el('select', {
        className: 'text_pole ccre-select',
        id: 'ccre_e_path_mode',
        onChange: () => patchEndpoint({ pathMode: ePathModeSelect.value }),
    });
    populateSelect(ePathModeSelect, PATH_MODE_OPTIONS);

    const eAuthModeSelect = el('select', {
        className: 'text_pole ccre-select',
        id: 'ccre_e_auth_mode',
        onChange: () => patchEndpoint({ authMode: eAuthModeSelect.value }),
    });
    populateSelect(eAuthModeSelect, AUTH_MODE_OPTIONS);

    const eCustomKeyInput = el('input', {
        type: 'password',
        className: 'text_pole ccre-input',
        id: 'ccre_e_custom_key',
        autocomplete: 'off',
        placeholder: 'sk-…',
        onInput: () => patchEndpoint({ customKey: eCustomKeyInput.value }),
    });

    const eKeyPeekIcon = el('i', { className: 'fa-solid fa-eye', 'aria-hidden': 'true' });
    const eKeyPeekBtn = el(
        'button',
        {
            type: 'button',
            id: 'ccre_e_key_peek',
            className: 'menu_button ccre-btn ccre-btn-icon',
            title: 'Show / hide API key',
            onClick: () => {
                const revealing = eCustomKeyInput.type === 'password';
                eCustomKeyInput.type = revealing ? 'text' : 'password';
                eKeyPeekIcon.className = revealing ? 'fa-solid fa-eye-slash' : 'fa-solid fa-eye';
            },
        },
        eKeyPeekIcon,
    );
    const eCustomKeyWrap = el(
        'div',
        { className: 'ccre-field', id: 'ccre_e_custom_key_wrap' },
        el('label', { className: 'ccre-field-label', htmlFor: 'ccre_e_custom_key', text: 'Custom API Key' }),
        el('div', { className: 'ccre-input-group' }, eCustomKeyInput, eKeyPeekBtn),
    );

    const eAuthPlacementSelect = el('select', {
        className: 'text_pole ccre-select',
        id: 'ccre_e_auth_placement',
        onChange: () => patchEndpoint({ authPlacement: eAuthPlacementSelect.value }),
    });
    populateSelect(eAuthPlacementSelect, AUTH_PLACEMENT_OPTIONS);
    const eAuthPlacementHint = el('div', {
        className: 'ccre-hint',
        id: 'ccre_e_auth_placement_hint',
        text: 'Applies to Custom Key and ST Vault Key on overridden endpoints.',
    });
    const eAuthPlacementWrap = el(
        'div',
        { className: 'ccre-field', id: 'ccre_e_auth_placement_wrap' },
        el('label', { className: 'ccre-field-label', htmlFor: 'ccre_e_auth_placement', text: 'Auth Placement' }),
        eAuthPlacementSelect,
        eAuthPlacementHint,
    );

    const eCustomHeaderNameInput = el('input', {
        type: 'text',
        className: 'text_pole ccre-input',
        id: 'ccre_e_custom_header_name',
        placeholder: 'X-Api-Key',
        onInput: () => patchEndpoint({ customHeaderName: eCustomHeaderNameInput.value }),
    });
    const eCustomHeaderNameWrap = el(
        'div',
        { className: 'ccre-field', id: 'ccre_e_custom_header_name_wrap' },
        el('label', { className: 'ccre-field-label', htmlFor: 'ccre_e_custom_header_name', text: 'Custom Auth Header Name' }),
        eCustomHeaderNameInput,
    );

    const eCustomHeadersTextarea = el('textarea', {
        className: 'text_pole ccre-textarea',
        id: 'ccre_e_custom_headers',
        rows: '2',
        placeholder: 'HTTP-Referer: https://example.com\nX-Title: SillyTavern',
        onInput: () => patchEndpoint({ customHeadersText: eCustomHeadersTextarea.value }),
    });

    const endpointControlsBody = el(
        'div',
        { className: 'ccre-body', style: 'padding:0;gap:8px;' },
        el(
            'div',
            { className: 'ccre-field' },
            el('label', { className: 'ccre-field-label', htmlFor: 'ccre_e_preset_select', text: 'Endpoint Presets' }),
            el('div', { className: 'ccre-input-group' }, ePresetSelect, ePresetDeleteBtn),
            el('div', { className: 'ccre-input-group' }, ePresetNameInput, ePresetSaveBtn),
        ),
        el(
            'div',
            { className: 'ccre-field' },
            el('label', { className: 'ccre-field-label', htmlFor: 'ccre_e_base_url', text: 'Base URL' }),
            eBaseUrlInput,
            eBaseUrlDefaultHint,
        ),
        el(
            'div',
            { className: 'ccre-grid-2' },
            el(
                'div',
                { className: 'ccre-field' },
                el('label', { className: 'ccre-field-label', htmlFor: 'ccre_e_path_mode', text: 'Path Mode' }),
                ePathModeSelect,
            ),
            el(
                'div',
                { className: 'ccre-field' },
                el('label', { className: 'ccre-field-label', htmlFor: 'ccre_e_auth_mode', text: 'Auth Mode' }),
                eAuthModeSelect,
            ),
        ),
        eCustomKeyWrap,
        el('div', { className: 'ccre-grid-2' }, eAuthPlacementWrap, eCustomHeaderNameWrap),
        el(
            'div',
            { className: 'ccre-field' },
            el('label', { className: 'ccre-field-label', htmlFor: 'ccre_e_custom_headers', text: 'Custom Headers (Header: Value per line)' }),
            eCustomHeadersTextarea,
        ),
    );

    const endpointCard = el(
        'div',
        { className: 'ccre-card', id: 'ccre_endpoint_card' },
        el(
            'div',
            { className: 'ccre-card-header' },
            el('span', { className: 'ccre-card-title' }, el('i', { className: 'fa-solid fa-network-wired', 'aria-hidden': 'true' }), 'API Endpoint Override'),
            el('label', { className: 'ccre-checkbox' }, eEnabledCb, 'Enable'),
        ),
        endpointControlsBody,
    );

    // --- 1E. Per-Model Override Rules Card ---
    const rulesListEl = el('div', { className: 'ccre-rules-list', id: 'ccre_rules_list' });
    const ruleEditorMount = el('div', { id: 'ccre_rule_editor_mount' });

    const addRuleBtn = el(
        'button',
        {
            type: 'button',
            id: 'ccre_add_rule_btn',
            className: 'menu_button ccre-btn',
            onClick: () => {
                const srcInfo = sourceMap.get(selectedSourceId);
                const activeCtx = controller.getActiveContext?.() || {};
                const activeModel = activeCtx.source === selectedSourceId ? (activeCtx.model || '') : '';
                editingRuleId = '__new__';
                draftRule = {
                    id: makeId('rule'),
                    name: '',
                    enabled: true,
                    mode: 'exact',
                    matchType: 'exact',
                    pattern: activeModel,
                    overrideReasoning: true,
                    reasoning: createDefaultRuleReasoning(srcInfo?.defaultSchema || 'openai_effort'),
                    overrideProtocol: false,
                    protocol: createDefaultRuleProtocol(),
                    overrideEndpoint: false,
                    endpoint: createDefaultRuleEndpoint(),
                };
                renderRuleEditor();
            },
        },
        el('i', { className: 'fa-solid fa-plus', 'aria-hidden': 'true' }),
        'Add Rule',
    );

    const rulesCard = el(
        'div',
        { className: 'ccre-card', id: 'ccre_rules_card' },
        el(
            'div',
            { className: 'ccre-card-header' },
            el('span', { className: 'ccre-card-title' }, el('i', { className: 'fa-solid fa-filter', 'aria-hidden': 'true' }), 'Per-Model Override Rules'),
            addRuleBtn,
        ),
        rulesListEl,
        ruleEditorMount,
    );

    // --- 1F. Utilities Footer Card ---
    const utilStatusEl = el('div', { className: 'ccre-status-msg ccre-hidden', id: 'ccre_util_status' });
    const outputPanelMount = el('div', { id: 'ccre_output_panel_mount' });

    function showUtilStatus(message, kind = 'ok') {
        utilStatusEl.textContent = String(message);
        utilStatusEl.className = `ccre-status-msg ccre-status-msg--${kind}`;
    }

    const previewModelInput = el('input', {
        type: 'text',
        className: 'text_pole ccre-input',
        id: 'ccre_preview_model_override',
        placeholder: 'Model override for preview (optional, defaults to active)',
    });

    const previewBtn = el(
        'button',
        {
            type: 'button',
            id: 'ccre_btn_preview',
            className: 'menu_button ccre-btn ccre-btn-primary',
            onClick: async () => {
                previewBtn.disabled = true;
                showUtilStatus('Generating payload preview…', 'ok');
                try {
                    const overrideModel = previewModelInput.value.trim() || undefined;
                    const res = await controller.requestPreview(selectedSourceId, overrideModel);
                    renderPreviewPanel(res);
                    if (res?.ok) {
                        showUtilStatus('Preview ready.', 'ok');
                    } else {
                        showUtilStatus(res?.error || 'Preview failed.', 'err');
                    }
                } catch (err) {
                    showUtilStatus(`Preview error: ${err.message}`, 'err');
                } finally {
                    previewBtn.disabled = false;
                }
            },
        },
        el('i', { className: 'fa-solid fa-eye', 'aria-hidden': 'true' }),
        'Preview Effective Payload',
    );

    const testEndpointBtn = el(
        'button',
        {
            type: 'button',
            id: 'ccre_btn_test_endpoint',
            className: 'menu_button ccre-btn',
            onClick: async () => {
                testEndpointBtn.disabled = true;
                syncToStBtn.disabled = true;
                showUtilStatus('Testing endpoint / fetching models…', 'ok');
                try {
                    const res = await controller.testEndpointStatus(selectedSourceId);
                    renderTestStatusPanel(res);
                    if (res?.ok) {
                        showUtilStatus(`Endpoint reachable — ${res.count ?? (res.models?.length || 0)} models found.`, 'ok');
                    } else {
                        showUtilStatus(res?.error || 'Endpoint test failed.', 'err');
                    }
                } catch (err) {
                    showUtilStatus(`Endpoint test error: ${err?.message || String(err)}`, 'err');
                } finally {
                    testEndpointBtn.disabled = false;
                    syncToStBtn.disabled = false;
                }
            },
        },
        el('i', { className: 'fa-solid fa-plug-circle-check', 'aria-hidden': 'true' }),
        'Test Endpoint / Fetch Models',
    );

    const syncToStBtn = el(
        'button',
        {
            type: 'button',
            id: 'ccre_btn_sync_st',
            className: 'menu_button ccre-btn ccre-btn-primary',
            title: 'Fetch models from the endpoint and sync them into SillyTavern',
            onClick: async () => {
                testEndpointBtn.disabled = true;
                syncToStBtn.disabled = true;
                showUtilStatus('Fetching models & syncing to SillyTavern…', 'ok');
                try {
                    const res = await controller.testEndpointStatus(selectedSourceId, { syncToST: true });
                    renderTestStatusPanel(res);
                    if (res?.ok) {
                        const models = Array.isArray(res.models) ? res.models : [];
                        let syncedCount = res.syncedCount ?? res.syncResult?.count;
                        if (syncedCount === undefined && !res.syncedToST && !res.synced && typeof controller.syncModelsToST === 'function') {
                            const syncRes = await Promise.resolve(controller.syncModelsToST(selectedSourceId, models));
                            syncedCount = syncRes?.count ?? syncRes?.syncedCount ?? (typeof syncRes === 'number' ? syncRes : models.length);
                        }
                        if (syncedCount === undefined) {
                            syncedCount = res.count ?? models.length;
                        }
                        const sourceLabel = sourceMap.get(selectedSourceId)?.label || selectedSourceId;
                        showUtilStatus(`Synced ${syncedCount} model${syncedCount === 1 ? '' : 's'} to SillyTavern for ${sourceLabel}.`, 'ok');
                    } else {
                        showUtilStatus(res?.error || 'Sync to SillyTavern failed.', 'err');
                    }
                } catch (err) {
                    showUtilStatus(`Sync error: ${err?.message || String(err)}`, 'err');
                } finally {
                    testEndpointBtn.disabled = false;
                    syncToStBtn.disabled = false;
                }
            },
        },
        el('i', { className: 'fa-solid fa-arrows-rotate', 'aria-hidden': 'true' }),
        'Sync to ST & Connect',
    );

    const includeKeysCb = el('input', { type: 'checkbox', id: 'ccre_export_include_keys', checked: false });

    const exportBtn = el(
        'button',
        {
            type: 'button',
            id: 'ccre_btn_export',
            className: 'menu_button ccre-btn',
            onClick: () => {
                try {
                    const jsonText = controller.exportSettingsJson(includeKeysCb.checked);
                    const blob = new Blob([jsonText], { type: 'application/json' });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = `cc-reasoning-endpoints-${new Date().toISOString().slice(0, 10)}.json`;
                    document.body.appendChild(a);
                    a.click();
                    a.remove();
                    setTimeout(() => URL.revokeObjectURL(url), 1000);
                    showUtilStatus(
                        includeKeysCb.checked
                            ? 'Exported settings JSON (including custom API keys).'
                            : 'Exported settings JSON (custom API keys redacted).',
                        'ok',
                    );
                } catch (err) {
                    showUtilStatus(`Export failed: ${err.message}`, 'err');
                }
            },
        },
        el('i', { className: 'fa-solid fa-file-export', 'aria-hidden': 'true' }),
        'Export JSON',
    );

    const importFileInput = el('input', {
        type: 'file',
        id: 'ccre_import_file',
        accept: '.json,application/json',
        className: 'ccre-hidden',
        onChange: async () => {
            const file = importFileInput.files?.[0];
            importFileInput.value = '';
            if (!file) return;
            try {
                const text = await file.text();
                const res = controller.importSettingsJson(text);
                if (res?.ok) {
                    showUtilStatus('Imported settings JSON successfully.', 'ok');
                    refresh();
                } else {
                    showUtilStatus(res?.error || 'Import failed: invalid settings JSON.', 'err');
                }
            } catch (err) {
                showUtilStatus(`Import error: ${err.message}`, 'err');
            }
        },
    });

    const importBtn = el(
        'button',
        {
            type: 'button',
            id: 'ccre_btn_import',
            className: 'menu_button ccre-btn',
            onClick: () => importFileInput.click(),
        },
        el('i', { className: 'fa-solid fa-file-import', 'aria-hidden': 'true' }),
        'Import JSON',
    );

    const resetSourceBtn = el(
        'button',
        {
            type: 'button',
            id: 'ccre_btn_reset_source',
            className: 'menu_button ccre-btn ccre-btn-danger',
            onClick: () => {
                if (!resetConfirmPending) {
                    resetConfirmPending = true;
                    resetSourceBtn.textContent = 'Confirm Reset?';
                    clearTimeout(resetConfirmTimer);
                    resetConfirmTimer = setTimeout(() => {
                        resetConfirmPending = false;
                        updateResetBtnLabel();
                    }, 3500);
                    return;
                }
                clearTimeout(resetConfirmTimer);
                resetConfirmPending = false;
                updateResetBtnLabel();
                editingRuleId = null;
                draftRule = null;
                controller.resetSourceConfig(selectedSourceId);
                showUtilStatus(`Reset ${sourceMap.get(selectedSourceId)?.label || selectedSourceId} to defaults.`, 'ok');
            },
        },
        el('i', { className: 'fa-solid fa-rotate-left', 'aria-hidden': 'true' }),
        'Reset Source',
    );

    function updateResetBtnLabel() {
        resetSourceBtn.textContent = '';
        resetSourceBtn.appendChild(el('i', { className: 'fa-solid fa-rotate-left', 'aria-hidden': 'true' }));
        resetSourceBtn.appendChild(document.createTextNode(' Reset Source'));
    }

    const utilitiesCard = el(
        'div',
        { className: 'ccre-card', id: 'ccre_utilities_card' },
        el(
            'div',
            { className: 'ccre-card-header' },
            el('span', { className: 'ccre-card-title' }, el('i', { className: 'fa-solid fa-wrench', 'aria-hidden': 'true' }), 'Utilities & Diagnostics'),
        ),
        previewModelInput,
        el('div', { className: 'ccre-row' }, previewBtn, testEndpointBtn, syncToStBtn),
        el(
            'div',
            { className: 'ccre-row-between' },
            el(
                'div',
                { className: 'ccre-row' },
                exportBtn,
                importBtn,
                importFileInput,
                el('label', { className: 'ccre-checkbox' }, includeKeysCb, 'Include custom keys'),
            ),
            resetSourceBtn,
        ),
        utilStatusEl,
        outputPanelMount,
    );

    drawerContent.append(
        healthBar,
        sourceCard,
        reasoningCard,
        protocolCard,
        endpointCard,
        rulesCard,
        utilitiesCard,
    );

    // =========================================================================
    // 2. HELPER RENDERERS (Validation, Rules, Preview, Test Status)
    // =========================================================================

    function updateJsonValidationBadge(text, badgeEl) {
        const res = validateJsonObjectText(text);
        badgeEl.textContent = '';
        if (res.state === 'empty') {
            badgeEl.className = 'ccre-validation ccre-hint';
            badgeEl.textContent = res.message;
        } else if (res.state === 'ok') {
            badgeEl.className = 'ccre-validation ccre-validation--ok';
            badgeEl.append(el('i', { className: 'fa-solid fa-circle-check', 'aria-hidden': 'true' }), ' ', res.message);
        } else {
            badgeEl.className = 'ccre-validation ccre-validation--err';
            badgeEl.append(el('i', { className: 'fa-solid fa-triangle-exclamation', 'aria-hidden': 'true' }), ' ', res.message);
        }
    }

    function renderRulesList(rules) {
        rulesListEl.textContent = '';
        if (!rules.length) {
            rulesListEl.appendChild(
                el('div', {
                    className: 'ccre-hint',
                    text: 'No per-model rules for this source. Add a rule to override reasoning, protocol, or endpoint for specific models.',
                }),
            );
            return;
        }

        for (const rule of rules) {
            const toggleCb = el('input', {
                type: 'checkbox',
                checked: Boolean(rule.enabled),
                title: 'Enable or disable rule',
                onChange: () => {
                    try {
                        controller.upsertModelRule(selectedSourceId, { ...rule, enabled: toggleCb.checked });
                    } catch (err) {
                        toggleCb.checked = Boolean(rule.enabled);
                        showUtilStatus(err?.message || String(err), 'err');
                    }
                },
            });

            const ruleMode = rule.mode || rule.matchType || 'exact';
            const badges = [];
            badges.push(el('span', { className: 'ccre-badge ccre-badge--m', text: RULE_MATCH_BADGE_LABELS[ruleMode] || String(ruleMode).toUpperCase() }));
            if (rule.overrideReasoning) badges.push(el('span', { className: 'ccre-badge ccre-badge--r', text: 'R', title: 'Overrides reasoning' }));
            if (rule.overrideProtocol) {
                const protoMode = rule.protocol?.mode || 'native';
                badges.push(el('span', {
                    className: 'ccre-badge ccre-badge--p',
                    text: 'P',
                    title: `Overrides protocol: ${getProtocolLabel(protoMode)}`,
                }));
            }
            if (rule.overrideEndpoint) badges.push(el('span', { className: 'ccre-badge ccre-badge--e', text: 'E', title: 'Overrides endpoint' }));

            const editBtn = el(
                'button',
                {
                    type: 'button',
                    className: 'menu_button ccre-btn ccre-btn-icon',
                    title: 'Edit rule',
                    onClick: () => {
                        editingRuleId = rule.id;
                        draftRule = cloneObj(rule);
                        const normalizedMode = draftRule.mode || draftRule.matchType || 'exact';
                        draftRule.mode = normalizedMode;
                        draftRule.matchType = normalizedMode;
                        if (!draftRule.reasoning) draftRule.reasoning = createDefaultRuleReasoning(sourceMap.get(selectedSourceId)?.defaultSchema);
                        if (!draftRule.protocol) draftRule.protocol = createDefaultRuleProtocol();
                        if (!draftRule.endpoint) draftRule.endpoint = createDefaultRuleEndpoint();
                        renderRuleEditor();
                    },
                },
                el('i', { className: 'fa-solid fa-pen', 'aria-hidden': 'true' }),
            );

            const delBtn = el(
                'button',
                {
                    type: 'button',
                    className: 'menu_button ccre-btn ccre-btn-icon ccre-btn-danger',
                    title: 'Delete rule',
                    onClick: () => {
                        try {
                            if (editingRuleId === rule.id) {
                                editingRuleId = null;
                                draftRule = null;
                                ruleEditorMount.textContent = '';
                            }
                            controller.deleteModelRule(selectedSourceId, rule.id);
                        } catch (err) {
                            showUtilStatus(err?.message || String(err), 'err');
                        }
                    },
                },
                el('i', { className: 'fa-solid fa-trash', 'aria-hidden': 'true' }),
            );

            const item = el(
                'div',
                { className: `ccre-rule-item${rule.enabled ? '' : ' ccre-rule-item--disabled'}` },
                el(
                    'div',
                    { className: 'ccre-rule-main' },
                    toggleCb,
                    el('span', { className: 'ccre-rule-name', text: rule.name || rule.pattern || '(unnamed)' }),
                    ...badges,
                    el('code', { className: 'ccre-rule-pattern', text: rule.pattern || '*', title: rule.pattern || '' }),
                ),
                el('div', { className: 'ccre-rule-actions' }, editBtn, delBtn),
            );
            rulesListEl.appendChild(item);
        }
    }

    function renderRuleEditor() {
        ruleEditorMount.textContent = '';
        if (!editingRuleId || !draftRule) return;

        const r = draftRule;
        const nameInput = el('input', {
            type: 'text',
            className: 'text_pole ccre-input',
            placeholder: 'Rule name (e.g. Claude Sonnet Thinking)',
            value: r.name || '',
            onInput: () => { r.name = nameInput.value; },
        });

        const enabledCb = el('input', {
            type: 'checkbox',
            checked: r.enabled !== false,
            onChange: () => { r.enabled = enabledCb.checked; },
        });

        const initialMode = r.mode || r.matchType || 'exact';
        r.mode = initialMode;
        r.matchType = initialMode;

        const matchTypeSelect = el('select', {
            className: 'text_pole ccre-select',
            onChange: () => {
                const val = matchTypeSelect.value;
                r.mode = val;
                r.matchType = val;
                updatePatternValidation();
            },
        });
        populateSelect(matchTypeSelect, RULE_MATCH_MODE_OPTIONS, initialMode);

        const patternInput = el('input', {
            type: 'text',
            className: 'text_pole ccre-input',
            placeholder: 'Model ID, prefix, wildcard (claude-*), or regex',
            value: r.pattern || '',
            onInput: () => {
                r.pattern = patternInput.value;
                updatePatternValidation();
            },
        });

        const patternValEl = el('div', { className: 'ccre-validation' });
        function updatePatternValidation() {
            const pat = (patternInput.value || '').trim();
            if (!pat) {
                patternValEl.className = 'ccre-validation ccre-validation--err';
                patternValEl.textContent = 'Pattern is required.';
                return false;
            }
            const mode = matchTypeSelect.value;
            if (mode === 'regex') {
                try {
                    new RegExp(pat);
                    patternValEl.className = 'ccre-validation ccre-validation--ok';
                    patternValEl.textContent = 'Valid regex pattern';
                    return true;
                } catch (err) {
                    patternValEl.className = 'ccre-validation ccre-validation--err';
                    patternValEl.textContent = `Invalid regex: ${err.message}`;
                    return false;
                }
            }
            patternValEl.className = 'ccre-validation ccre-hint';
            if (mode === 'prefix') {
                patternValEl.textContent = 'Matches models starting with this prefix';
            } else if (mode === 'wildcard') {
                patternValEl.textContent = 'Matches using * (any chars) and ? (single char)';
            } else {
                patternValEl.textContent = 'Matches exact model ID';
            }
            return true;
        }
        updatePatternValidation();

        const useActiveModelBtn = el(
            'button',
            {
                type: 'button',
                className: 'menu_button ccre-btn',
                title: 'Fill with currently active SillyTavern model',
                onClick: () => {
                    const ctx = controller.getActiveContext?.() || {};
                    if (ctx.model) {
                        patternInput.value = ctx.model;
                        r.pattern = ctx.model;
                        updatePatternValidation();
                    }
                },
            },
            'Use Active',
        );

        // Reasoning override sub-box
        const defaultRuleSchema = sourceMap.get(selectedSourceId)?.defaultSchema || 'openai_effort';
        const ovReasoningCb = el('input', {
            type: 'checkbox',
            checked: Boolean(r.overrideReasoning),
            onChange: () => {
                r.overrideReasoning = ovReasoningCb.checked;
                if (r.overrideReasoning && !r.reasoning) {
                    r.reasoning = createDefaultRuleReasoning(defaultRuleSchema);
                }
                reasoningSubBox.classList.toggle('ccre-hidden', !r.overrideReasoning);
            },
        });

        const rr = (r.reasoning && typeof r.reasoning === 'object') ? r.reasoning : createDefaultRuleReasoning(defaultRuleSchema);
        r.reasoning = rr;

        const rrSchemaSelect = el('select', {
            className: 'text_pole ccre-select',
            onChange: () => {
                rr.schema = rrSchemaSelect.value;
                syncRuleReasoningVisibility();
            },
        });
        populateSelect(rrSchemaSelect, REASONING_SCHEMAS.map(s => ({ value: s.id, label: s.label })), rr.schema || defaultRuleSchema);

        const rrEffortSelect = el('select', {
            className: 'text_pole ccre-select',
            onChange: () => {
                rr.effort = rrEffortSelect.value;
                rrCustomEffortWrap.classList.toggle('ccre-hidden', rr.effort !== 'custom');
                if (rr.effort === 'custom') {
                    rrCustomEffortInput.focus();
                }
            },
        });
        populateSelect(rrEffortSelect, EFFORT_OPTIONS, rr.effort || 'medium');

        const rrCustomEffortInput = el('input', {
            type: 'text',
            className: 'text_pole ccre-input',
            placeholder: 'Custom effort',
            value: rr.customEffort || '',
            onInput: () => { rr.customEffort = rrCustomEffortInput.value; },
        });
        const rrEffortWrap = el('div', { className: 'ccre-field' }, el('label', { className: 'ccre-field-label', text: 'Effort' }), rrEffortSelect);
        const rrCustomEffortWrap = el('div', { className: 'ccre-field' }, el('label', { className: 'ccre-field-label', text: 'Custom Effort' }), rrCustomEffortInput);

        const rrBudgetInput = el('input', {
            type: 'number',
            className: 'text_pole ccre-input',
            min: '-1',
            step: '1',
            value: rr.budgetTokens ?? 8192,
            onInput: () => {
                const raw = rrBudgetInput.value.trim();
                if (raw === '' || raw === '-') return;
                const n = Number(raw);
                if (!Number.isNaN(n)) rr.budgetTokens = n;
            },
        });
        const rrBudgetWrap = el('div', { className: 'ccre-field' }, el('label', { className: 'ccre-field-label', text: 'Budget Tokens' }), rrBudgetInput);

        const rrGeminiModeSelect = el('select', {
            className: 'text_pole ccre-select',
            onChange: () => {
                rr.geminiMode = rrGeminiModeSelect.value;
                syncRuleReasoningVisibility();
            },
        });
        populateSelect(rrGeminiModeSelect, [
            { value: 'level', label: 'Level' },
            { value: 'budget', label: 'Budget' },
        ], rr.geminiMode || 'level');
        const rrGeminiModeWrap = el('div', { className: 'ccre-field' }, el('label', { className: 'ccre-field-label', text: 'Gemini Mode' }), rrGeminiModeSelect);

        const rrToggleStateSelect = el('select', {
            className: 'text_pole ccre-select',
            onChange: () => { rr.toggleState = rrToggleStateSelect.value; },
        });
        populateSelect(rrToggleStateSelect, [
            { value: 'enabled', label: 'Enabled' },
            { value: 'disabled', label: 'Disabled' },
        ], rr.toggleState || 'enabled');
        const rrToggleWrap = el('div', { className: 'ccre-field' }, el('label', { className: 'ccre-field-label', text: 'Thinking State' }), rrToggleStateSelect);

        const rrResponsesSummarySelect = el('select', {
            className: 'text_pole ccre-select',
            onChange: () => { rr.responsesSummary = rrResponsesSummarySelect.value; },
        });
        populateSelect(rrResponsesSummarySelect, RESPONSES_SUMMARY_OPTIONS, rr.responsesSummary ?? 'auto');
        const rrResponsesSummaryWrap = el('div', { className: 'ccre-field' }, el('label', { className: 'ccre-field-label', text: 'Responses Summary' }), rrResponsesSummarySelect);

        const rrInteractionsSummariesSelect = el('select', {
            className: 'text_pole ccre-select',
            onChange: () => { rr.interactionsSummaries = rrInteractionsSummariesSelect.value; },
        });
        populateSelect(rrInteractionsSummariesSelect, INTERACTIONS_THINKING_SUMMARIES_OPTIONS, rr.interactionsSummaries ?? 'auto');
        const rrInteractionsSummariesWrap = el('div', { className: 'ccre-field' }, el('label', { className: 'ccre-field-label', text: 'Thinking Summaries' }), rrInteractionsSummariesSelect);

        const rrCustomMerge = el('textarea', {
            className: 'text_pole ccre-textarea',
            rows: '2',
            placeholder: 'Optional JSON merge patch',
            value: rr.customBodyMergeText || '',
            onInput: () => { rr.customBodyMergeText = rrCustomMerge.value; },
        });

        let rrEffortMode = null;
        function syncRuleReasoningVisibility() {
            const s = rr.schema || defaultRuleSchema;
            const showEff = schemaUsesEffort({ ...rr, schema: s });
            const nextMode = s === 'interactions_thinking' ? 'interactions' : 'standard';
            if (nextMode !== rrEffortMode) {
                rrEffortMode = nextMode;
                const opts = nextMode === 'interactions' ? INTERACTIONS_EFFORT_OPTIONS : EFFORT_OPTIONS;
                const desired = opts.some(o => o.value === rr.effort) ? rr.effort : 'medium';
                if (showEff && rr.effort !== undefined && rr.effort !== desired) {
                    rr.effort = desired;
                }
                populateSelect(rrEffortSelect, opts, desired);
            }
            rrEffortWrap.classList.toggle('ccre-hidden', !showEff);
            rrCustomEffortWrap.classList.toggle('ccre-hidden', !showEff || (rr.effort || 'medium') !== 'custom');
            rrBudgetWrap.classList.toggle('ccre-hidden', !(s === 'anthropic_budget' || (s === 'gemini_thinking' && (rr.geminiMode || 'level') === 'budget')));
            rrBudgetInput.min = s === 'anthropic_budget' ? '1024' : '-1';
            rrBudgetInput.step = s === 'gemini_thinking' ? '1' : '256';
            rrGeminiModeWrap.classList.toggle('ccre-hidden', s !== 'gemini_thinking');
            rrToggleWrap.classList.toggle('ccre-hidden', s !== 'toggle_thinking');
            rrResponsesSummaryWrap.classList.toggle('ccre-hidden', s !== 'responses_reasoning');
            rrInteractionsSummariesWrap.classList.toggle('ccre-hidden', s !== 'interactions_thinking');
        }
        syncRuleReasoningVisibility();

        const reasoningSubBox = el(
            'div',
            { className: `ccre-rule-subbox${r.overrideReasoning ? '' : ' ccre-hidden'}` },
            el('div', { className: 'ccre-field' }, el('label', { className: 'ccre-field-label', text: 'Schema' }), rrSchemaSelect),
            el('div', { className: 'ccre-grid-2' }, rrGeminiModeWrap, rrEffortWrap, rrCustomEffortWrap, rrBudgetWrap, rrToggleWrap, rrResponsesSummaryWrap, rrInteractionsSummariesWrap),
            el('div', { className: 'ccre-field' }, el('label', { className: 'ccre-field-label', text: 'Custom Body JSON Merge' }), rrCustomMerge),
        );

        // Protocol override sub-box (persists ONLY { mode, reasoningDelivery } plus any pre-existing imported keys)
        const ovProtocolCb = el('input', {
            type: 'checkbox',
            id: 'ccre_rule_override_protocol',
            checked: Boolean(r.overrideProtocol),
            onChange: () => {
                r.overrideProtocol = ovProtocolCb.checked;
                if (r.overrideProtocol && !r.protocol) {
                    r.protocol = createDefaultRuleProtocol();
                }
                protocolSubBox.classList.toggle('ccre-hidden', !r.overrideProtocol);
            },
        });

        const rp = (r.protocol && typeof r.protocol === 'object') ? r.protocol : createDefaultRuleProtocol();
        r.protocol = rp;

        const rpModeSelect = el('select', {
            className: 'text_pole ccre-select',
            id: 'ccre_rule_protocol_mode',
            onChange: () => {
                rp.mode = rpModeSelect.value;
                rpDeliveryWrap.classList.toggle('ccre-hidden', rp.mode === 'native');
            },
        });
        populateSelect(rpModeSelect, WIRE_PROTOCOLS.map(p => ({ value: p.id, label: p.label })), rp.mode || 'native');

        const rpDeliverySelect = el('select', {
            className: 'text_pole ccre-select',
            id: 'ccre_rule_protocol_delivery',
            onChange: () => { rp.reasoningDelivery = rpDeliverySelect.value; },
        });
        populateSelect(rpDeliverySelect, REASONING_DELIVERY_OPTIONS, rp.reasoningDelivery || 'auto');

        const rpDeliveryWrap = el(
            'div',
            { className: `ccre-field${(rp.mode || 'native') === 'native' ? ' ccre-hidden' : ''}` },
            el('label', { className: 'ccre-field-label', htmlFor: 'ccre_rule_protocol_delivery', text: 'Reasoning Delivery' }),
            rpDeliverySelect,
        );

        const protocolSubBox = el(
            'div',
            { className: `ccre-rule-subbox${r.overrideProtocol ? '' : ' ccre-hidden'}`, id: 'ccre_rule_protocol_subbox' },
            el(
                'div',
                { className: 'ccre-grid-2' },
                el('div', { className: 'ccre-field' }, el('label', { className: 'ccre-field-label', htmlFor: 'ccre_rule_protocol_mode', text: 'Protocol Mode' }), rpModeSelect),
                rpDeliveryWrap,
            ),
        );

        // Endpoint override sub-box (persists ONLY rule-editor fields plus any pre-existing imported keys)
        const ovEndpointCb = el('input', {
            type: 'checkbox',
            checked: Boolean(r.overrideEndpoint),
            onChange: () => {
                r.overrideEndpoint = ovEndpointCb.checked;
                if (r.overrideEndpoint && !r.endpoint) {
                    r.endpoint = createDefaultRuleEndpoint();
                }
                endpointSubBox.classList.toggle('ccre-hidden', !r.overrideEndpoint);
            },
        });

        const re = (r.endpoint && typeof r.endpoint === 'object') ? r.endpoint : createDefaultRuleEndpoint();
        r.endpoint = re;

        const reBaseUrl = el('input', {
            type: 'url',
            className: 'text_pole ccre-input',
            placeholder: sourceMap.get(selectedSourceId)?.defaultUrl || 'https://api.example.com/v1',
            value: re.baseUrl || '',
            onInput: () => { re.baseUrl = reBaseUrl.value; },
        });
        const rePathMode = el('select', {
            className: 'text_pole ccre-select',
            onChange: () => { re.pathMode = rePathMode.value; },
        });
        populateSelect(rePathMode, PATH_MODE_OPTIONS, re.pathMode || 'append');

        const reAuthMode = el('select', {
            className: 'text_pole ccre-select',
            onChange: () => {
                re.authMode = reAuthMode.value;
                reKeyWrap.classList.toggle('ccre-hidden', re.authMode !== 'custom');
            },
        });
        populateSelect(reAuthMode, AUTH_MODE_OPTIONS, re.authMode || 'vault');

        const reCustomKey = el('input', {
            type: 'password',
            className: 'text_pole ccre-input',
            autocomplete: 'off',
            placeholder: 'Custom API key',
            value: re.customKey || '',
            onInput: () => { re.customKey = reCustomKey.value; },
        });
        const reKeyPeekIcon = el('i', { className: 'fa-solid fa-eye', 'aria-hidden': 'true' });
        const reKeyPeekBtn = el(
            'button',
            {
                type: 'button',
                className: 'menu_button ccre-btn ccre-btn-icon',
                title: 'Show / hide API key',
                onClick: () => {
                    const show = reCustomKey.type === 'password';
                    reCustomKey.type = show ? 'text' : 'password';
                    reKeyPeekIcon.className = show ? 'fa-solid fa-eye-slash' : 'fa-solid fa-eye';
                },
            },
            reKeyPeekIcon,
        );
        const reKeyWrap = el(
            'div',
            { className: `ccre-field${re.authMode === 'custom' ? '' : ' ccre-hidden'}` },
            el('label', { className: 'ccre-field-label', text: 'Custom API Key' }),
            el('div', { className: 'ccre-input-group' }, reCustomKey, reKeyPeekBtn),
        );

        const endpointSubBox = el(
            'div',
            { className: `ccre-rule-subbox${r.overrideEndpoint ? '' : ' ccre-hidden'}` },
            el('div', { className: 'ccre-field' }, el('label', { className: 'ccre-field-label', text: 'Base URL' }), reBaseUrl),
            el(
                'div',
                { className: 'ccre-grid-2' },
                el('div', { className: 'ccre-field' }, el('label', { className: 'ccre-field-label', text: 'Path Mode' }), rePathMode),
                el('div', { className: 'ccre-field' }, el('label', { className: 'ccre-field-label', text: 'Auth Mode' }), reAuthMode),
            ),
            reKeyWrap,
        );

        const saveBtn = el(
            'button',
            {
                type: 'button',
                className: 'menu_button ccre-btn ccre-btn-primary',
                onClick: () => {
                    if (!updatePatternValidation()) return;
                    const finalRule = cloneObj(r);
                    finalRule.pattern = (finalRule.pattern || '').trim();
                    finalRule.name = (finalRule.name || '').trim() || finalRule.pattern;
                    const resolvedMode = finalRule.mode || finalRule.matchType || 'exact';
                    finalRule.mode = resolvedMode;
                    finalRule.matchType = resolvedMode;
                    if (finalRule.overrideReasoning && finalRule.reasoning) {
                        finalRule.reasoning.enabled = true;
                        if (!finalRule.reasoning.schema) {
                            finalRule.reasoning.schema = rrSchemaSelect.value || defaultRuleSchema;
                        }
                    } else {
                        delete finalRule.reasoning;
                    }
                    if (finalRule.overrideProtocol) {
                        const savedProto = (finalRule.protocol && typeof finalRule.protocol === 'object') ? { ...finalRule.protocol } : {};
                        savedProto.mode = savedProto.mode || rpModeSelect.value || 'native';
                        savedProto.reasoningDelivery = savedProto.reasoningDelivery || rpDeliverySelect.value || 'auto';
                        finalRule.protocol = savedProto;
                    } else {
                        delete finalRule.protocol;
                    }
                    if (finalRule.overrideEndpoint && finalRule.endpoint) {
                        finalRule.endpoint.enabled = true;
                    } else {
                        delete finalRule.endpoint;
                    }
                    try {
                        controller.upsertModelRule(selectedSourceId, finalRule);
                        editingRuleId = null;
                        draftRule = null;
                        ruleEditorMount.textContent = '';
                        showUtilStatus(`Saved model rule "${finalRule.name}".`, 'ok');
                    } catch (err) {
                        showUtilStatus(err?.message || String(err), 'err');
                    }
                },
            },
            el('i', { className: 'fa-solid fa-check', 'aria-hidden': 'true' }),
            'Save Rule',
        );

        const cancelBtn = el(
            'button',
            {
                type: 'button',
                className: 'menu_button ccre-btn',
                onClick: () => {
                    editingRuleId = null;
                    draftRule = null;
                    ruleEditorMount.textContent = '';
                },
            },
            'Cancel',
        );

        const editorBox = el(
            'div',
            { className: 'ccre-rule-editor' },
            el(
                'div',
                { className: 'ccre-row-between' },
                el('strong', { text: editingRuleId === '__new__' ? 'New Model Rule' : 'Edit Model Rule' }),
                el('label', { className: 'ccre-checkbox' }, enabledCb, 'Enabled'),
            ),
            el(
                'div',
                { className: 'ccre-grid-2' },
                el('div', { className: 'ccre-field' }, el('label', { className: 'ccre-field-label', text: 'Rule Name' }), nameInput),
                el('div', { className: 'ccre-field' }, el('label', { className: 'ccre-field-label', text: 'Match Type' }), matchTypeSelect),
            ),
            el(
                'div',
                { className: 'ccre-field' },
                el('label', { className: 'ccre-field-label', text: 'Model Pattern' }),
                el('div', { className: 'ccre-input-group' }, patternInput, useActiveModelBtn),
                patternValEl,
            ),
            el('label', { className: 'ccre-checkbox' }, ovReasoningCb, 'Override Reasoning for matching models'),
            reasoningSubBox,
            el('label', { className: 'ccre-checkbox' }, ovProtocolCb, 'Override Protocol for matching models'),
            protocolSubBox,
            el('label', { className: 'ccre-checkbox' }, ovEndpointCb, 'Override Endpoint for matching models'),
            endpointSubBox,
            el('div', { className: 'ccre-row' }, saveBtn, cancelBtn),
        );

        ruleEditorMount.appendChild(editorBox);
    }

    function renderPreviewPanel(res) {
        outputPanelMount.textContent = '';
        if (!res) return;

        const closeBtn = el(
            'button',
            {
                type: 'button',
                className: 'menu_button ccre-btn ccre-btn-icon',
                title: 'Close preview',
                onClick: () => { outputPanelMount.textContent = ''; },
            },
            el('i', { className: 'fa-solid fa-xmark', 'aria-hidden': 'true' }),
        );

        if (!res.ok) {
            outputPanelMount.appendChild(
                el(
                    'div',
                    { className: 'ccre-output-panel' },
                    el('div', { className: 'ccre-row-between' }, el('strong', { text: 'Payload Preview Error' }), closeBtn),
                    el('div', { className: 'ccre-validation ccre-validation--err', text: res.error || 'Unknown error' }),
                ),
            );
            return;
        }

        const bodyJson = JSON.stringify(res.body ?? {}, null, 2);
        const headersJson = JSON.stringify(res.headersRedacted ?? {}, null, 2);
        const copyBtn = el(
            'button',
            {
                type: 'button',
                className: 'menu_button ccre-btn',
                onClick: async () => {
                    try {
                        await navigator.clipboard.writeText(bodyJson);
                        copyBtn.textContent = 'Copied!';
                        setTimeout(() => {
                            copyBtn.textContent = '';
                            copyBtn.append(el('i', { className: 'fa-solid fa-copy', 'aria-hidden': 'true' }), ' Copy Body JSON');
                        }, 1500);
                    } catch {
                        showUtilStatus('Clipboard copy unavailable in this browser context.', 'err');
                    }
                },
            },
            el('i', { className: 'fa-solid fa-copy', 'aria-hidden': 'true' }),
            ' Copy Body JSON',
        );

        const panel = el(
            'div',
            { className: 'ccre-output-panel', id: 'ccre_preview_panel' },
            el(
                'div',
                { className: 'ccre-row-between' },
                el('strong', { text: 'Effective Payload Preview' }),
                el('div', { className: 'ccre-row' }, copyBtn, closeBtn),
            ),
            el('div', { className: 'ccre-hint' }, el('strong', { text: `${res.method || 'POST'} ` }), el('code', { text: res.targetUrl || '(native URL)' })),
        );

        if (res.wireProtocol || res.effectiveWireProtocol || res.stReturnDialect) {
            const metaRow = el('div', { className: 'ccre-preview-meta', id: 'ccre_preview_protocol_meta' });
            if (res.wireProtocol) {
                metaRow.appendChild(
                    el('span', {
                        className: `ccre-pill${res.wireProtocol !== 'native' ? ' ccre-pill--proto' : ''}`,
                        text: `Wire Protocol: ${getProtocolShortLabel(res.wireProtocol)} (${res.wireProtocol})`,
                        title: getProtocolLabel(res.wireProtocol),
                    }),
                );
            }
            if (res.effectiveWireProtocol && res.effectiveWireProtocol !== res.wireProtocol) {
                metaRow.appendChild(
                    el('span', {
                        className: `ccre-pill${res.effectiveWireProtocol !== 'native' ? ' ccre-pill--proto' : ''}`,
                        text: `Effective Protocol: ${getProtocolShortLabel(res.effectiveWireProtocol)} (${res.effectiveWireProtocol})`,
                        title: getProtocolLabel(res.effectiveWireProtocol),
                    }),
                );
            }
            if (res.stReturnDialect) {
                metaRow.appendChild(
                    el('span', {
                        className: 'ccre-pill',
                        text: `ST Return Dialect: ${res.stReturnDialect}`,
                    }),
                );
            }
            panel.appendChild(metaRow);
        }

        if (Array.isArray(res.appliedRules) && res.appliedRules.length > 0) {
            panel.appendChild(
                el('div', { className: 'ccre-hint' }, 'Applied rules: ', res.appliedRules.map(r => (typeof r === 'string' ? r : (r.name || r.pattern || r.id))).join(', ')),
            );
        }

        if (Array.isArray(res.warnings) && res.warnings.length > 0) {
            const ul = el('ul', { className: 'ccre-warning-list' });
            for (const w of res.warnings) {
                ul.appendChild(el('li', { text: String(w) }));
            }
            panel.appendChild(ul);
        }

        panel.appendChild(el('div', { className: 'ccre-field-label', text: 'Headers (Redacted)' }));
        panel.appendChild(el('pre', { className: 'ccre-output-pre', text: headersJson }));
        panel.appendChild(el('div', { className: 'ccre-field-label', text: 'Transformed Body JSON' }));
        panel.appendChild(el('pre', { className: 'ccre-output-pre', text: bodyJson }));

        outputPanelMount.appendChild(panel);
    }

    function renderTestStatusPanel(res) {
        outputPanelMount.textContent = '';
        if (!res) return;

        const closeBtn = el(
            'button',
            {
                type: 'button',
                className: 'menu_button ccre-btn ccre-btn-icon',
                title: 'Close',
                onClick: () => { outputPanelMount.textContent = ''; },
            },
            el('i', { className: 'fa-solid fa-xmark', 'aria-hidden': 'true' }),
        );

        const panel = el(
            'div',
            { className: 'ccre-output-panel', id: 'ccre_test_panel' },
            el('div', { className: 'ccre-row-between' }, el('strong', { text: 'Endpoint Status & Models' }), closeBtn),
        );

        if (!res.ok) {
            panel.appendChild(el('div', { className: 'ccre-validation ccre-validation--err', text: res.error || 'Endpoint test failed.' }));
        } else {
            const models = Array.isArray(res.models) ? res.models : [];
            const count = res.count ?? models.length;
            const statusRow = el(
                'div',
                { className: 'ccre-row-between' },
                el('div', { className: 'ccre-validation ccre-validation--ok', text: `Connected — ${count} model${count === 1 ? '' : 's'} returned.` }),
            );
            if (models.length > 0 && typeof controller.syncModelsToST === 'function') {
                const panelSyncBtn = el(
                    'button',
                    {
                        type: 'button',
                        className: 'menu_button ccre-btn ccre-btn-primary',
                        onClick: async () => {
                            panelSyncBtn.disabled = true;
                            try {
                                const syncRes = await Promise.resolve(controller.syncModelsToST(selectedSourceId, models));
                                const syncedCount = syncRes?.count ?? syncRes?.syncedCount ?? (typeof syncRes === 'number' ? syncRes : models.length);
                                const sourceLabel = sourceMap.get(selectedSourceId)?.label || selectedSourceId;
                                showUtilStatus(`Synced ${syncedCount} model${syncedCount === 1 ? '' : 's'} to SillyTavern for ${sourceLabel}.`, 'ok');
                            } catch (err) {
                                showUtilStatus(`Sync error: ${err?.message || String(err)}`, 'err');
                            } finally {
                                panelSyncBtn.disabled = false;
                            }
                        },
                    },
                    el('i', { className: 'fa-solid fa-arrows-rotate', 'aria-hidden': 'true' }),
                    'Sync to ST & Connect',
                );
                statusRow.appendChild(panelSyncBtn);
            }
            panel.appendChild(statusRow);
            if (models.length > 0) {
                const sample = models.slice(0, 40).map(m => (typeof m === 'string' ? m : (m.id || m.name || JSON.stringify(m))));
                const extra = models.length > 40 ? `\n… and ${models.length - 40} more` : '';
                panel.appendChild(el('pre', { className: 'ccre-output-pre', text: sample.join('\n') + extra }));
            }
        }
        outputPanelMount.appendChild(panel);
    }

    // =========================================================================
    // 3. JUMP TO FULL SETTINGS DRAWER HELPER
    // =========================================================================

    function openFullSettingsDrawer(targetSourceId) {
        if (targetSourceId && sourceMap.has(targetSourceId)) {
            selectedSourceId = targetSourceId;
            refresh();
        }
        // Open SillyTavern's Extensions top drawer if closed
        const extBlock = document.getElementById('rm_extensions_block');
        if (extBlock && extBlock.classList.contains('closedDrawer')) {
            const extToggle = document.querySelector('#extensions-settings-button .drawer-toggle');
            if (extToggle) extToggle.click();
        }
        // Open our inline-drawer if collapsed
        const computedDisplay = window.getComputedStyle(drawerContent).display;
        if (computedDisplay === 'none' || drawerChevron.classList.contains('down')) {
            drawerHeader.click();
        }
        setTimeout(() => {
            rootContainer.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }, 60);
    }

    // =========================================================================
    // 4. COMPACT INLINE QUICK-STRIPS (#openai_api & #openai_reasoning_effort)
    // =========================================================================

    function buildInlineStrip(idPrefix, includeEndpointToggle) {
        const titleSourceSpan = el('span', { className: 'ccre-inline-title' });
        const pillsWrap = el('div', { className: 'ccre-inline-pills' });
        const hostSpan = el('span', { className: 'ccre-inline-host' });

        const quickRCb = el('input', {
            type: 'checkbox',
            id: `${idPrefix}_r_toggle`,
            onChange: () => {
                const ctx = controller.getActiveContext?.() || {};
                if (!ctx.isSupportedSource) return;
                const current = getSourceConfig(controller.getSettings(), ctx.source).reasoning;
                controller.updateSourceConfig(ctx.source, {
                    reasoning: { ...current, enabled: quickRCb.checked },
                });
            },
        });

        const quickECb = includeEndpointToggle
            ? el('input', {
                type: 'checkbox',
                id: `${idPrefix}_e_toggle`,
                onChange: () => {
                    const ctx = controller.getActiveContext?.() || {};
                    if (!ctx.isSupportedSource) return;
                    const current = getSourceConfig(controller.getSettings(), ctx.source).endpoint;
                    controller.updateSourceConfig(ctx.source, {
                        endpoint: { ...current, enabled: quickECb.checked },
                    });
                },
            })
            : null;

        const quickEffortSelect = el('select', {
            className: 'text_pole ccre-inline-select',
            id: `${idPrefix}_effort`,
            title: 'Quick Reasoning Effort',
            onChange: () => {
                const ctx = controller.getActiveContext?.() || {};
                if (!ctx.isSupportedSource) return;
                const current = getSourceConfig(controller.getSettings(), ctx.source).reasoning;
                controller.updateSourceConfig(ctx.source, {
                    reasoning: { ...current, effort: quickEffortSelect.value },
                });
            },
        });
        populateSelect(quickEffortSelect, EFFORT_OPTIONS.filter(o => o.value !== 'custom'));

        const openBtn = el(
            'button',
            {
                type: 'button',
                className: 'menu_button ccre-btn',
                title: 'Open CC Reasoning & Endpoints settings',
                onClick: () => {
                    const ctx = controller.getActiveContext?.() || {};
                    openFullSettingsDrawer(ctx.isSupportedSource ? ctx.source : selectedSourceId);
                },
            },
            el('i', { className: 'fa-solid fa-sliders', 'aria-hidden': 'true' }),
            'Configure',
        );

        const controls = el(
            'div',
            { className: 'ccre-inline-controls' },
            el('label', { className: 'ccre-checkbox' }, quickRCb, 'Reasoning'),
            quickECb ? el('label', { className: 'ccre-checkbox' }, quickECb, 'Endpoint') : null,
            quickEffortSelect,
            hostSpan,
        );

        const stripEl = el(
            'div',
            { id: idPrefix, className: 'ccre-inline-strip ccre-hidden' },
            el(
                'div',
                { className: 'ccre-inline-top' },
                titleSourceSpan,
                pillsWrap,
                openBtn,
            ),
            controls,
        );

        return {
            stripEl,
            update(settings, activeCtx) {
                const visible = Boolean(settings?.showInlineStrip) && Boolean(activeCtx?.isSupportedSource);
                stripEl.classList.toggle('ccre-hidden', !visible);
                if (!visible) return;

                const srcId = activeCtx.source;
                const srcInfo = sourceMap.get(srcId);
                const cfg = getSourceConfig(settings, srcId);
                const effCfg = activeCtx.effectiveConfig || cfg;
                const r = effCfg.reasoning || cfg.reasoning || {};
                const p = effCfg.protocol || cfg.protocol || {};
                const ep = effCfg.endpoint || cfg.endpoint || {};

                const pMode = p.mode || 'native';
                const pOn = pMode !== 'native';
                const anyActive = Boolean(r.enabled) || pOn || Boolean(ep.enabled);
                stripEl.classList.toggle('ccre-inline-strip--active', anyActive);

                titleSourceSpan.textContent = '';
                titleSourceSpan.append(
                    el('i', { className: 'fa-solid fa-sliders', 'aria-hidden': 'true' }),
                    `CC Overrides (${srcInfo?.label || srcId})`,
                );

                pillsWrap.textContent = '';
                if (r.enabled) {
                    pillsWrap.appendChild(
                        el('span', { className: 'ccre-pill ccre-pill--warn', text: `R: ${formatReasoningSummary(r, REASONING_SCHEMAS)}` }),
                    );
                }
                if (pOn) {
                    pillsWrap.appendChild(
                        el('span', {
                            className: 'ccre-pill ccre-pill--proto',
                            text: `P: ${getProtocolShortLabel(pMode)}`,
                            title: `Wire protocol: ${getProtocolLabel(pMode)}`,
                        }),
                    );
                }
                if (ep.enabled) {
                    const host = extractHost(ep.baseUrl) || 'custom';
                    pillsWrap.appendChild(
                        el('span', { className: 'ccre-pill ccre-pill--ok', text: `E: ${host}` }),
                    );
                }
                if (!r.enabled && !pOn && !ep.enabled) {
                    pillsWrap.appendChild(el('span', { className: 'ccre-pill', text: 'Pass-through' }));
                }

                quickRCb.checked = Boolean(cfg.reasoning?.enabled);
                if (quickECb) quickECb.checked = Boolean(cfg.endpoint?.enabled);

                const showQuickEffort = schemaUsesEffort(cfg.reasoning) && cfg.reasoning?.effort !== 'custom';
                quickEffortSelect.classList.toggle('ccre-hidden', !showQuickEffort);
                if (showQuickEffort) {
                    syncInputValue(quickEffortSelect, cfg.reasoning?.effort || 'medium');
                }

                hostSpan.textContent = ep.enabled && ep.baseUrl ? extractHost(ep.baseUrl) : '';
            },
        };
    }

    const inlineApiStrip = buildInlineStrip('ccre_inline_api_strip', true);
    const inlineReasoningStrip = buildInlineStrip('ccre_inline_reasoning_strip', false);

    // =========================================================================
    // 5. MOUNT DOM NODES INTO SILLYTAVERN
    // =========================================================================

    const extSettingsTarget = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (extSettingsTarget) {
        extSettingsTarget.appendChild(rootContainer);
    }

    const ccSourceSelect = document.getElementById('chat_completion_source');
    if (ccSourceSelect && ccSourceSelect.parentNode) {
        ccSourceSelect.insertAdjacentElement('afterend', inlineApiStrip.stripEl);
    } else {
        const openaiApiEl = document.getElementById('openai_api');
        if (openaiApiEl) openaiApiEl.prepend(inlineApiStrip.stripEl);
    }

    const stReasoningEffortEl = document.getElementById('openai_reasoning_effort');
    if (stReasoningEffortEl) {
        const anchor = stReasoningEffortEl.closest('.flex-container.flexFlowColumn') || stReasoningEffortEl.parentElement;
        if (anchor && anchor.parentNode) {
            anchor.insertAdjacentElement('afterend', inlineReasoningStrip.stripEl);
        }
    }

    // =========================================================================
    // 6. REFRESH FUNCTION (SYNC ALL STATE TO DOM IN PLACE)
    // =========================================================================

    function refresh() {
        if (destroyed) return;

        const settings = controller.getSettings?.() || {};
        const activeCtx = controller.getActiveContext?.() || {};
        const health = controller.getHealthState?.() || {};

        // Follow active source when ST's active source changes
        if (settings.followActiveSource && activeCtx.isSupportedSource && sourceMap.has(activeCtx.source)) {
            if (activeCtx.source !== lastSeenActiveSource) {
                selectedSourceId = activeCtx.source;
                editingRuleId = null;
                draftRule = null;
                ruleEditorMount.textContent = '';
            }
        }
        lastSeenActiveSource = activeCtx.source || null;

        if (!sourceMap.has(selectedSourceId) && SUPPORTED_SOURCES.length > 0) {
            selectedSourceId = SUPPORTED_SOURCES[0].id;
        }

        // --- Health UI ---
        const healthWarnings = Array.isArray(health.warnings) ? health.warnings.filter(Boolean) : [];
        if (!health.checked) {
            healthPill.className = 'ccre-pill';
            healthPillText.textContent = 'Plugin: Checking…';
            healthHint.classList.add('ccre-hidden');
        } else if (health.ok) {
            healthPill.className = 'ccre-pill ccre-pill--ok';
            healthPillText.textContent = `Plugin Online${health.version ? ` v${health.version}` : ''}`;
            healthHint.classList.add('ccre-hidden');
        } else {
            healthPill.className = 'ccre-pill ccre-pill--err';
            healthPillText.textContent = 'Plugin Offline';
            healthHint.classList.remove('ccre-hidden');
            healthErrorDetail.textContent = health.error ? `(${health.error})` : '';
        }

        healthWarningsEl.textContent = '';
        if (healthWarnings.length > 0) {
            healthWarningsEl.classList.remove('ccre-hidden');
            for (const warn of healthWarnings) {
                healthWarningsEl.appendChild(
                    el(
                        'div',
                        { className: 'ccre-health-warning-item' },
                        el('i', { className: 'fa-solid fa-triangle-exclamation', 'aria-hidden': 'true' }),
                        ' ',
                        String(warn),
                    ),
                );
            }
        } else {
            healthWarningsEl.classList.add('ccre-hidden');
        }

        // --- Global toggles ---
        followActiveCb.checked = Boolean(settings.followActiveSource);
        showInlineCb.checked = Boolean(settings.showInlineStrip);
        debugLogCb.checked = Boolean(settings.debugLog);

        // --- Drawer header badges + 9-Source Pills ---
        let activeRCount = 0;
        let activePCount = 0;
        let activeECount = 0;
        sourcesBar.textContent = '';
        for (const src of SUPPORTED_SOURCES) {
            const cfg = getSourceConfig(settings, src.id);
            const rOn = Boolean(cfg.reasoning?.enabled);
            const pMode = cfg.protocol?.mode || 'native';
            const pOn = pMode !== 'native';
            const eOn = Boolean(cfg.endpoint?.enabled);
            const mCount = cfg.modelRules.filter(rule => rule.enabled).length;
            if (rOn) activeRCount++;
            if (pOn) activePCount++;
            if (eOn) activeECount++;

            const isSelected = src.id === selectedSourceId;
            const isActiveSt = activeCtx.source === src.id;

            const pillChildren = [el('span', { text: src.label })];
            if (rOn) pillChildren.push(el('span', { className: 'ccre-badge ccre-badge--r', text: 'R', title: 'Reasoning override active' }));
            if (pOn) pillChildren.push(el('span', { className: 'ccre-badge ccre-badge--p', text: 'P', title: `Wire protocol: ${getProtocolShortLabel(pMode)}` }));
            if (eOn) pillChildren.push(el('span', { className: 'ccre-badge ccre-badge--e', text: 'E', title: 'Endpoint override active' }));
            if (mCount > 0) pillChildren.push(el('span', { className: 'ccre-badge ccre-badge--m', text: String(mCount), title: `${mCount} active model rule(s)` }));

            const btn = el(
                'button',
                {
                    type: 'button',
                    role: 'tab',
                    'aria-selected': String(isSelected),
                    className: `ccre-source-pill${isSelected ? ' ccre-source-pill--selected' : ''}${isActiveSt ? ' ccre-source-pill--active-st' : ''}`,
                    title: `${src.label}${isActiveSt ? ' (Active in SillyTavern)' : ''}`,
                    onClick: () => {
                        if (selectedSourceId !== src.id) {
                            selectedSourceId = src.id;
                            editingRuleId = null;
                            draftRule = null;
                            ruleEditorMount.textContent = '';
                            outputPanelMount.textContent = '';
                            refresh();
                        }
                    },
                },
                ...pillChildren,
            );
            sourcesBar.appendChild(btn);
        }

        drawerTitleBadges.textContent = '';
        if (health.checked) {
            drawerTitleBadges.appendChild(
                el('span', {
                    className: `ccre-pill ${health.ok ? 'ccre-pill--ok' : 'ccre-pill--err'}`,
                    text: health.ok ? 'Online' : 'Offline',
                }),
            );
        }
        if (healthWarnings.length > 0) {
            drawerTitleBadges.appendChild(
                el('span', {
                    className: 'ccre-pill ccre-pill--warn',
                    text: `⚠ ${healthWarnings.length}`,
                    title: healthWarnings.join('\n'),
                }),
            );
        }
        if (activeRCount > 0) {
            drawerTitleBadges.appendChild(el('span', { className: 'ccre-badge ccre-badge--r', text: `R:${activeRCount}` }));
        }
        if (activePCount > 0) {
            drawerTitleBadges.appendChild(el('span', { className: 'ccre-badge ccre-badge--p', text: `P:${activePCount}` }));
        }
        if (activeECount > 0) {
            drawerTitleBadges.appendChild(el('span', { className: 'ccre-badge ccre-badge--e', text: `E:${activeECount}` }));
        }

        // --- Source info & Quick Presets ---
        const srcInfo = sourceMap.get(selectedSourceId) || { id: selectedSourceId, label: selectedSourceId, defaultUrl: '', notes: '' };
        const notesParts = [];
        if (srcInfo.notes) notesParts.push(srcInfo.notes);
        if (activeCtx.source === selectedSourceId && activeCtx.model) {
            notesParts.push(`Active model: ${activeCtx.model}`);
        }
        sourceNotesEl.textContent = notesParts.join(' · ');

        const matchingPresets = QUICK_PRESETS.filter(p => !Array.isArray(p.sources) || p.sources.length === 0 || p.sources.includes(selectedSourceId));
        const otherPresets = QUICK_PRESETS.filter(p => Array.isArray(p.sources) && p.sources.length > 0 && !p.sources.includes(selectedSourceId));
        const prevPresetVal = quickPresetSelect.value;
        const presetOptions = [{ value: '', label: '— Quick Reasoning Preset —' }];
        for (const p of matchingPresets) presetOptions.push({ value: p.id, label: p.label });
        if (otherPresets.length > 0) {
            presetOptions.push({ value: '__sep__', label: '── Other Presets ──', disabled: true });
            for (const p of otherPresets) presetOptions.push({ value: p.id, label: p.label });
        }
        populateSelect(quickPresetSelect, presetOptions, presetOptions.some(o => o.value === prevPresetVal) ? prevPresetVal : '');

        // --- Reasoning Section ---
        const srcCfg = getSourceConfig(settings, selectedSourceId);
        const r = srcCfg.reasoning;
        const schemaId = r.schema || srcInfo.defaultSchema || 'passthrough';

        rEnabledCb.checked = Boolean(r.enabled);
        reasoningControlsBody.classList.toggle('ccre-section-disabled', !r.enabled);
        syncInputValue(rSchemaSelect, schemaId);
        rSchemaDesc.textContent = schemaMap.get(schemaId)?.description || '';
        rBypassNativeCb.checked = Boolean(r.bypassNativeReasoning);

        const showEffort = schemaUsesEffort({ ...r, schema: schemaId });
        const nextEffortMode = schemaId === 'interactions_thinking' ? 'interactions' : 'standard';
        if (nextEffortMode !== lastEffortOptionsMode) {
            lastEffortOptionsMode = nextEffortMode;
            populateSelect(rEffortSelect, nextEffortMode === 'interactions' ? INTERACTIONS_EFFORT_OPTIONS : EFFORT_OPTIONS);
        }
        const activeEffortOpts = nextEffortMode === 'interactions' ? INTERACTIONS_EFFORT_OPTIONS : EFFORT_OPTIONS;
        const rawEffortVal = r.effort || 'medium';
        const effortVal = activeEffortOpts.some(o => o.value === rawEffortVal) ? rawEffortVal : 'medium';
        rEffortWrap.classList.toggle('ccre-hidden', !showEffort);
        syncInputValue(rEffortSelect, effortVal);
        rCustomEffortWrap.classList.toggle('ccre-hidden', !showEffort || effortVal !== 'custom');
        syncInputValue(rCustomEffortInput, r.customEffort || '');

        const showBudget = schemaId === 'anthropic_budget' || (schemaId === 'gemini_thinking' && r.geminiMode === 'budget');
        rBudgetWrap.classList.toggle('ccre-hidden', !showBudget);
        rBudgetInput.min = schemaId === 'anthropic_budget' ? '1024' : '-1';
        rBudgetInput.step = schemaId === 'gemini_thinking' ? '1' : '256';
        syncInputValue(rBudgetInput, r.budgetTokens ?? 8192);
        rBudgetHint.textContent = schemaId === 'gemini_thinking'
            ? '0 disables thinking; -1 enables dynamic budget.'
            : 'Minimum 1024 tokens for Anthropic extended thinking.';

        rGeminiModeWrap.classList.toggle('ccre-hidden', schemaId !== 'gemini_thinking');
        syncInputValue(rGeminiModeSelect, r.geminiMode || 'level');
        rIncludeThoughtsWrap.classList.toggle('ccre-hidden', schemaId !== 'gemini_thinking');
        rIncludeThoughtsCb.checked = r.includeThoughts !== false;

        const isNested = schemaId === 'nested_reasoning';
        rNestedFlagsWrap.classList.toggle('ccre-hidden', !isNested);
        rNestedUseMaxCb.checked = Boolean(r.nestedUseMaxTokens);
        rNestedExcludeCb.checked = Boolean(r.nestedExclude);
        rNestedMaxWrap.classList.toggle('ccre-hidden', !(isNested && r.nestedUseMaxTokens));
        syncInputValue(rNestedMaxInput, r.nestedMaxTokens ?? 8192);

        const isAnthropic = schemaId === 'anthropic_budget' || schemaId === 'anthropic_adaptive';
        rAnthropicDisplayWrap.classList.toggle('ccre-hidden', schemaId !== 'anthropic_adaptive');
        syncInputValue(rAnthropicDisplaySelect, r.anthropicDisplay || '');
        rAutoBumpWrap.classList.toggle('ccre-hidden', schemaId !== 'anthropic_budget');
        rAutoBumpCb.checked = r.autoBumpMaxTokens !== false;
        rAutoStripWrap.classList.toggle('ccre-hidden', !isAnthropic);
        rAutoStripCb.checked = r.autoStripSampling !== false;

        rResponsesSummaryWrap.classList.toggle('ccre-hidden', schemaId !== 'responses_reasoning');
        syncInputValue(rResponsesSummarySelect, r.responsesSummary || '');
        rInteractionsSummariesWrap.classList.toggle('ccre-hidden', schemaId !== 'interactions_thinking');
        syncInputValue(rInteractionsSummariesSelect, r.interactionsSummaries || '');

        const isToggle = schemaId === 'toggle_thinking';
        rToggleWrap.classList.toggle('ccre-hidden', !isToggle);
        rToggleAlsoEffortWrap.classList.toggle('ccre-hidden', !isToggle);
        syncInputValue(rToggleStateSelect, r.toggleState || 'enabled');
        syncInputValue(rToggleClearSelect, r.toggleClearThinking === null || r.toggleClearThinking === undefined ? '' : String(r.toggleClearThinking));
        rToggleAlsoEffortCb.checked = Boolean(r.toggleAlsoSendEffort);

        syncInputValue(rCustomMergeTextarea, r.customBodyMergeText || '');
        updateJsonValidationBadge(r.customBodyMergeText || '', rCustomMergeValidation);
        syncInputValue(rCustomExcludeTextarea, r.customBodyExcludeText || '');

        // --- API Wire Protocol Section ---
        const proto = { ...createDefaultProtocol(), ...(srcCfg.protocol || {}) };
        const protoMode = proto.mode || 'native';
        const protoInfo = protocolMap.get(protoMode) || defaultProtoMap.get(protoMode) || { id: protoMode, shortLabel: protoMode, path: '', description: '' };
        const protoActive = protoMode !== 'native';

        pHeaderBadge.className = protoActive ? 'ccre-pill ccre-pill--proto' : 'ccre-pill';
        pHeaderBadge.textContent = protoActive ? `P: ${protoInfo.shortLabel || protoMode}` : 'Native';
        syncInputValue(pModeSelect, protoMode);

        const descParts = [];
        if (protoInfo.path) descParts.push(protoInfo.path);
        if (protoInfo.description) descParts.push(protoInfo.description);
        pModeDesc.textContent = descParts.join(' — ');

        pReasoningDeliveryWrap.classList.toggle('ccre-hidden', !protoActive);
        syncInputValue(pReasoningDeliverySelect, proto.reasoningDelivery || 'auto');

        // Dynamic protocol-specific sub-controls
        pSubOpenAIResponses.classList.toggle('ccre-hidden', protoMode !== 'openai_responses');
        syncInputValue(pResponsesSummarySelect, proto.responsesSummary ?? 'auto');
        syncInputValue(pResponsesVerbositySelect, proto.responsesVerbosity || '');
        pResponsesStoreCb.checked = Boolean(proto.responsesStore);
        pResponsesWebSearchCb.checked = Boolean(proto.responsesWebSearch);

        pSubGoogleInteractions.classList.toggle('ccre-hidden', protoMode !== 'google_interactions');
        const interactionsTarget = proto.interactionsTarget || 'auto';
        syncInputValue(pInteractionsTargetSelect, interactionsTarget);
        syncInputValue(pInteractionsApiVersionSelect, proto.interactionsApiVersion || 'v1beta');
        syncInputValue(pInteractionsApiRevisionInput, proto.interactionsApiRevision || '');
        syncInputValue(pInteractionsThinkingSummariesSelect, proto.interactionsThinkingSummaries ?? 'auto');
        pInteractionsStoreCb.checked = Boolean(proto.interactionsStore);
        pInteractionsGoogleSearchCb.checked = Boolean(proto.interactionsGoogleSearch);
        const showInteractionsVertex = interactionsTarget === 'vertex' || (interactionsTarget === 'auto' && selectedSourceId === 'vertexai');
        pInteractionsVertexWrap.classList.toggle('ccre-hidden', !showInteractionsVertex);
        syncInputValue(pInteractionsVertexRegionInput, proto.vertexRegion || '');
        syncInputValue(pInteractionsVertexProjectInput, proto.vertexProjectId || '');

        pSubAnthropicMessages.classList.toggle('ccre-hidden', protoMode !== 'anthropic_messages');
        syncInputValue(pAnthropicVersionInput, proto.anthropicVersion ?? '2023-06-01');
        syncInputValue(pAnthropicBetaInput, proto.anthropicBeta || '');

        pSubGeminiGenerate.classList.toggle('ccre-hidden', protoMode !== 'gemini_generate');
        syncInputValue(pGeminiApiVersionSelect, proto.geminiApiVersion || '');

        pSubVertexGenerate.classList.toggle('ccre-hidden', protoMode !== 'vertex_generate');
        syncInputValue(pVertexRegionInput, proto.vertexRegion || '');
        syncInputValue(pVertexProjectIdInput, proto.vertexProjectId || '');

        pSubMistralConversations.classList.toggle('ccre-hidden', protoMode !== 'mistral_conversations');
        pMistralStoreCb.checked = Boolean(proto.mistralStore);
        pMistralWebSearchCb.checked = Boolean(proto.mistralWebSearch);

        // --- Endpoint Section ---
        const ep = srcCfg.endpoint;
        eEnabledCb.checked = Boolean(ep.enabled);
        endpointControlsBody.classList.toggle('ccre-section-disabled', !ep.enabled);

        const presets = Array.isArray(ep.presets) ? ep.presets : [];
        const epPresetOpts = [{ value: '', label: '— Custom / Unsaved —' }, ...presets.map(p => ({ value: p.id, label: p.name || p.id }))];
        populateSelect(ePresetSelect, epPresetOpts, ep.selectedPresetId || '');
        ePresetDeleteBtn.disabled = !ep.selectedPresetId;

        eBaseUrlInput.placeholder = srcInfo.defaultUrl || 'https://api.example.com/v1';
        syncInputValue(eBaseUrlInput, ep.baseUrl || '');
        eBaseUrlDefaultHint.textContent = srcInfo.defaultUrl ? `Official default: ${srcInfo.defaultUrl}` : '';

        syncInputValue(ePathModeSelect, ep.pathMode || 'append');
        const authMode = ep.authMode || 'vault';
        syncInputValue(eAuthModeSelect, authMode);
        eCustomKeyWrap.classList.toggle('ccre-hidden', authMode !== 'custom');
        syncInputValue(eCustomKeyInput, ep.customKey || '');

        const authPlacement = ep.authPlacement || 'auto';
        const showAuthPlacement = authMode === 'custom'
            || (authMode === 'vault' && Boolean(ep.enabled) && selectedSourceId !== 'vertexai');
        eAuthPlacementWrap.classList.toggle('ccre-hidden', !showAuthPlacement);
        syncInputValue(eAuthPlacementSelect, authPlacement);
        eCustomHeaderNameWrap.classList.toggle('ccre-hidden', !showAuthPlacement || authPlacement !== 'custom-header');
        syncInputValue(eCustomHeaderNameInput, ep.customHeaderName || '');

        syncInputValue(eCustomHeadersTextarea, ep.customHeadersText || '');

        // --- Model Rules List ---
        renderRulesList(srcCfg.modelRules);

        // --- Inline Quick-Strips ---
        inlineApiStrip.update(settings, activeCtx);
        inlineReasoningStrip.update(settings, activeCtx);
    }

    // Subscribe to controller state updates
    if (typeof controller.onStateChange === 'function') {
        const unsub = controller.onStateChange(() => refresh());
        if (typeof unsub === 'function') cleanups.push(unsub);
    }

    // Initial render
    refresh();

    function destroy() {
        if (destroyed) return;
        destroyed = true;
        clearTimeout(resetConfirmTimer);
        for (const fn of cleanups) {
            try { fn(); } catch { /* ignore */ }
        }
        cleanups.length = 0;
        rootContainer.remove();
        inlineApiStrip.stripEl.remove();
        inlineReasoningStrip.stripEl.remove();
    }

    return { refresh, destroy };
}
