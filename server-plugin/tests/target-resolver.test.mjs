import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureConfigPath, createTempUser, TEST_SECRETS } from './helpers.mjs';

ensureConfigPath();

const {
    SUPPORTED_SOURCE_IDS,
    SOURCE_DEFINITIONS,
    TargetResolutionError,
    isSupportedSource,
    validateHeaderName,
    validateHeaderValue,
    validateBaseUrl,
    parseCustomHeaders,
    defaultPlacementForSource,
    getOfficialBaseUrl,
    getProviderSuffix,
    authHeaderNameForPlacement,
    buildTargetUrl,
    resolveTargetAuth,
    resolveTarget,
    rewriteTargetSuffix,
    collectKnownSecrets,
    redactSecrets,
    fetchWithSafeRedirects,
    redactUrl,
    ZAI_COMMON_URL,
    ZAI_CODING_URL,
} = await import('../target-resolver.js');

function expectCode(code) {
    return (error) => {
        assert.ok(error instanceof TargetResolutionError, `expected TargetResolutionError, got ${error}`);
        assert.equal(error.code, code);
        return true;
    };
}

const SOURCE_MODELS = {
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

test('exactly the nine supported sources are declared', () => {
    assert.deepEqual([...SUPPORTED_SOURCE_IDS], ['openai', 'claude', 'makersuite', 'vertexai', 'mistralai', 'deepseek', 'xai', 'zai', 'moonshot']);
    assert.equal(Object.keys(SOURCE_DEFINITIONS).length, 9);
    for (const id of SUPPORTED_SOURCE_IDS) {
        assert.equal(SOURCE_DEFINITIONS[id].id, id);
        assert.equal(isSupportedSource(id), true);
        assert.ok(SOURCE_DEFINITIONS[id].defaultUrl.startsWith('https://'));
    }
    assert.equal(isSupportedSource('openrouter'), false);
    assert.equal(isSupportedSource('custom'), false);
    assert.equal(isSupportedSource(null), false);
});

test('official base URLs and provider suffixes are correct', () => {
    assert.equal(getOfficialBaseUrl('openai'), 'https://api.openai.com/v1');
    assert.equal(getOfficialBaseUrl('claude'), 'https://api.anthropic.com/v1');
    assert.equal(getOfficialBaseUrl('makersuite'), 'https://generativelanguage.googleapis.com');
    assert.equal(getOfficialBaseUrl('vertexai'), 'https://us-central1-aiplatform.googleapis.com');
    assert.equal(getOfficialBaseUrl('vertexai', { requestBody: { vertexai_region: 'europe-west4' } }), 'https://europe-west4-aiplatform.googleapis.com');
    assert.equal(getOfficialBaseUrl('vertexai', { requestBody: { vertexai_region: 'global' } }), 'https://aiplatform.googleapis.com');
    assert.equal(getOfficialBaseUrl('vertexai', { requestBody: { vertexai_region: 'evil.example.com/#' } }), 'https://us-central1-aiplatform.googleapis.com');
    assert.equal(getOfficialBaseUrl('zai'), ZAI_COMMON_URL);
    assert.equal(getOfficialBaseUrl('zai', { requestBody: { zai_endpoint: 'coding' } }), ZAI_CODING_URL);
    assert.equal(getOfficialBaseUrl('deepseek'), 'https://api.deepseek.com/beta');
    assert.equal(getOfficialBaseUrl('moonshot'), 'https://api.moonshot.ai/v1');

    assert.equal(getProviderSuffix({ sourceId: 'openai' }), '/chat/completions');
    assert.equal(getProviderSuffix({ sourceId: 'claude' }), '/messages');
    assert.equal(getProviderSuffix({ sourceId: 'makersuite', model: 'gemini-2.5-pro', stream: false }), '/v1beta/models/gemini-2.5-pro:generateContent');
    assert.equal(getProviderSuffix({ sourceId: 'makersuite', model: 'gemini-2.5-pro', stream: true }), '/v1beta/models/gemini-2.5-pro:streamGenerateContent');
    assert.equal(getProviderSuffix({ sourceId: 'vertexai', model: 'gemini-2.5-pro', stream: true }), '/v1/publishers/google/models/gemini-2.5-pro:streamGenerateContent');
});

test('official endpoint resolution with vault auth works for all nine sources', async () => {
    const user = createTempUser(TEST_SECRETS);
    try {
        const checks = {
            openai: { url: 'https://api.openai.com/v1/chat/completions', placement: 'bearer', header: 'Authorization', value: `Bearer ${TEST_SECRETS.api_key_openai}` },
            claude: { url: 'https://api.anthropic.com/v1/messages', placement: 'x-api-key', header: 'x-api-key', value: TEST_SECRETS.api_key_claude },
            makersuite: { url: `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent?key=${TEST_SECRETS.api_key_makersuite}`, placement: 'query-key' },
            vertexai: { url: `https://us-central1-aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-pro:generateContent?key=${TEST_SECRETS.api_key_vertexai}`, placement: 'query-key' },
            mistralai: { url: 'https://api.mistral.ai/v1/chat/completions', placement: 'bearer', header: 'Authorization', value: `Bearer ${TEST_SECRETS.api_key_mistralai}` },
            deepseek: { url: 'https://api.deepseek.com/beta/chat/completions', placement: 'bearer', header: 'Authorization', value: `Bearer ${TEST_SECRETS.api_key_deepseek}` },
            xai: { url: 'https://api.x.ai/v1/chat/completions', placement: 'bearer', header: 'Authorization', value: `Bearer ${TEST_SECRETS.api_key_xai}` },
            zai: { url: 'https://api.z.ai/api/paas/v4/chat/completions', placement: 'bearer', header: 'Authorization', value: `Bearer ${TEST_SECRETS.api_key_zai}` },
            moonshot: { url: 'https://api.moonshot.ai/v1/chat/completions', placement: 'bearer', header: 'Authorization', value: `Bearer ${TEST_SECRETS.api_key_moonshot}` },
        };

        for (const sourceId of SUPPORTED_SOURCE_IDS) {
            const expected = checks[sourceId];
            const target = await resolveTarget({
                sourceId,
                model: SOURCE_MODELS[sourceId],
                endpoint: { enabled: false },
                requestBody: {},
                user,
            });
            assert.equal(target.targetMode, 'official', `${sourceId} targetMode`);
            assert.equal(target.url, expected.url, `${sourceId} url`);
            assert.equal(target.auth.mode, 'vault');
            assert.equal(target.auth.placement, expected.placement, `${sourceId} placement`);
            if (expected.header) {
                assert.equal(target.headers[expected.header], expected.value, `${sourceId} header`);
            }
            const secretKey = SOURCE_DEFINITIONS[sourceId].secretKey;
            assert.deepEqual(target.secretValues, [TEST_SECRETS[secretKey]], `${sourceId} secretValues`);
            if (sourceId === 'claude') {
                assert.equal(target.headers['anthropic-version'], '2023-06-01');
            }
        }
    } finally {
        user.cleanup();
    }
});

test('Z.AI common vs coding endpoint selection', async () => {
    const user = createTempUser(TEST_SECRETS);
    try {
        const common = await resolveTarget({ sourceId: 'zai', model: 'glm-5.2', endpoint: {}, requestBody: {}, user });
        assert.equal(common.url, 'https://api.z.ai/api/paas/v4/chat/completions');
        const coding = await resolveTarget({ sourceId: 'zai', model: 'glm-5.2', endpoint: {}, requestBody: { zai_endpoint: 'coding' }, user });
        assert.equal(coding.url, 'https://api.z.ai/api/coding/paas/v4/chat/completions');
        // Custom endpoint must NOT be affected by the zai_endpoint default switch.
        const custom = await resolveTarget({ sourceId: 'zai', model: 'glm-5.2', endpoint: { enabled: true, baseUrl: 'https://gw.example.com/v1', authMode: 'none' }, requestBody: { zai_endpoint: 'coding' }, user });
        assert.equal(custom.url, 'https://gw.example.com/v1/chat/completions');
        assert.equal(custom.targetMode, 'custom');
    } finally {
        user.cleanup();
    }
});

test('Vertex AI Express mode: region, project id and streaming query', async () => {
    const user = createTempUser(TEST_SECRETS);
    try {
        const regional = await resolveTarget({
            sourceId: 'vertexai',
            model: 'gemini-2.5-pro',
            endpoint: {},
            requestBody: { vertexai_auth_mode: 'express', vertexai_region: 'europe-west4', vertexai_express_project_id: 'my-proj-1' },
            user,
            stream: true,
            incomingQuery: { alt: 'sse' },
        });
        assert.equal(
            regional.url,
            `https://europe-west4-aiplatform.googleapis.com/v1/projects/my-proj-1/locations/europe-west4/publishers/google/models/gemini-2.5-pro:streamGenerateContent?alt=sse&key=${TEST_SECRETS.api_key_vertexai}`,
        );

        const global = await resolveTarget({
            sourceId: 'vertexai',
            model: 'gemini-2.5-pro',
            endpoint: {},
            requestBody: { vertexai_region: 'global' },
            user,
        });
        assert.equal(global.url, `https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-pro:generateContent?key=${TEST_SECRETS.api_key_vertexai}`);
        assert.equal(global.baseUrl, 'https://aiplatform.googleapis.com');

        const noProject = await resolveTarget({
            sourceId: 'vertexai',
            model: 'gemini-2.5-pro',
            endpoint: {},
            requestBody: { vertexai_region: 'us-central1', vertexai_express_project_id: 'bad project!' },
            user,
        });
        assert.equal(noProject.url, `https://us-central1-aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-pro:generateContent?key=${TEST_SECRETS.api_key_vertexai}`);
    } finally {
        user.cleanup();
    }
});

test('Vertex AI Full mode uses service account project/region and Bearer token', async () => {
    const serviceAccount = { project_id: 'vertex-proj-9', client_email: 'svc@example.iam.gserviceaccount.com' };
    const user = createTempUser({
        ...TEST_SECRETS,
        vertexai_service_account_json: JSON.stringify(serviceAccount),
    });
    try {
        let capturedRequest = null;
        const deps = {
            getVertexAIAuth: async (request) => {
                capturedRequest = request;
                return { authHeader: 'Bearer ya29.full-access-token-xyz', authType: 'full' };
            },
        };
        const target = await resolveTarget({
            sourceId: 'vertexai',
            model: 'gemini-2.5-pro',
            endpoint: {},
            requestBody: { vertexai_auth_mode: 'full', vertexai_region: 'us-east1' },
            user,
            stream: true,
            incomingQuery: { alt: 'sse' },
            deps,
        });
        assert.equal(capturedRequest.body.vertexai_auth_mode, 'full');
        assert.equal(capturedRequest.body.vertexai_region, 'us-east1');
        assert.equal(target.auth.placement, 'bearer');
        assert.equal(target.auth.authType, 'full');
        assert.equal(target.headers.Authorization, 'Bearer ya29.full-access-token-xyz');
        assert.equal(target.query.key, undefined);
        assert.equal(
            target.url,
            'https://us-east1-aiplatform.googleapis.com/v1/projects/vertex-proj-9/locations/us-east1/publishers/google/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
        );
        assert.ok(!target.url.includes('ya29'));
        assert.deepEqual(target.secretValues, ['ya29.full-access-token-xyz']);

        // Vertex Full without project_id must fail with VERTEX_PROJECT.
        const badUser = createTempUser({ ...TEST_SECRETS, vertexai_service_account_json: JSON.stringify({ client_email: 'x@y' }) });
        try {
            await assert.rejects(
                resolveTarget({ sourceId: 'vertexai', model: 'gemini-2.5-pro', endpoint: {}, requestBody: { vertexai_auth_mode: 'full' }, user: badUser, deps }),
                expectCode('VERTEX_PROJECT'),
            );
        } finally {
            badUser.cleanup();
        }
    } finally {
        user.cleanup();
    }
});

test('rewriteTargetSuffix maps simplified Vertex proxy paths only for official targets', () => {
    const officialFull = {
        sourceId: 'vertexai',
        targetMode: 'official',
        vertex: { authType: 'full', projectId: 'proj-abc', region: 'us-central1' },
    };
    assert.equal(
        rewriteTargetSuffix(officialFull, '/v1/publishers/google/models/gemini-2.5-pro:generateContent'),
        '/v1/projects/proj-abc/locations/us-central1/publishers/google/models/gemini-2.5-pro:generateContent',
    );
    assert.equal(rewriteTargetSuffix({ ...officialFull, targetMode: 'custom' }, '/v1/publishers/google/models/x:generateContent'), '/v1/publishers/google/models/x:generateContent');
    assert.equal(rewriteTargetSuffix({ ...officialFull, vertex: { authType: 'express', projectId: '', region: 'us-central1' } }, '/v1/publishers/google/models/x:generateContent'), '/v1/publishers/google/models/x:generateContent');
    assert.equal(rewriteTargetSuffix(officialFull, '/v1beta1/publishers/google/models'), '/v1beta1/publishers/google/models');
});

test('custom endpoint: append mode joins paths, preserves base query and strips token key param', () => {
    const url1 = buildTargetUrl({
        baseUrl: 'https://gateway.example.com/v1/',
        pathMode: 'append',
        suffixPath: '/chat/completions',
        incomingQuery: new URLSearchParams('alt=sse&key=relay-token-should-vanish'),
        authQuery: { key: 'REAL_KEY' },
    });
    assert.equal(url1, 'https://gateway.example.com/v1/chat/completions?alt=sse&key=REAL_KEY');

    const url2 = buildTargetUrl({
        baseUrl: 'https://gateway.example.com',
        pathMode: 'append',
        suffixPath: 'v1beta/models/gemini-2.5-pro:streamGenerateContent',
        incomingQuery: { alt: 'sse', key: 'token' },
        authQuery: {},
    });
    assert.equal(url2, 'https://gateway.example.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse');

    const url3 = buildTargetUrl({
        baseUrl: 'https://gateway.example.com/v1?api-version=2024-01-01',
        pathMode: 'append',
        suffixPath: '/chat/completions',
    });
    assert.equal(url3, 'https://gateway.example.com/v1/chat/completions?api-version=2024-01-01');
});

test('custom endpoint: exact mode keeps configured path, merges safe incoming query', () => {
    const url = buildTargetUrl({
        baseUrl: 'https://gateway.example.com/custom/endpoint?fixed=1',
        pathMode: 'exact',
        suffixPath: '/chat/completions',
        incomingQuery: { alt: 'sse', key: 'relay-token' },
        authQuery: {},
    });
    assert.equal(url, 'https://gateway.example.com/custom/endpoint?fixed=1&alt=sse');
});

test('custom endpoint auth placements and custom headers', async () => {
    const user = createTempUser(TEST_SECRETS);
    try {
        const base = { enabled: true, baseUrl: 'https://gateway.example.com/v1', customKey: 'custom-key-abc123' };

        const bearer = await resolveTarget({ sourceId: 'openai', model: 'gpt-5', endpoint: { ...base, authMode: 'custom' }, requestBody: {}, user });
        assert.equal(bearer.targetMode, 'custom');
        assert.equal(bearer.headers.Authorization, 'Bearer custom-key-abc123');
        assert.equal(bearer.auth.mode, 'custom');
        assert.equal(bearer.auth.placement, 'bearer');

        const claudeAuto = await resolveTarget({ sourceId: 'claude', model: 'claude-sonnet-4-6', endpoint: { ...base, authMode: 'custom' }, requestBody: {}, user });
        assert.equal(claudeAuto.headers['x-api-key'], 'custom-key-abc123');
        assert.equal(claudeAuto.headers.Authorization, undefined);

        const geminiAuto = await resolveTarget({ sourceId: 'makersuite', model: 'gemini-2.5-pro', endpoint: { ...base, authMode: 'custom' }, requestBody: {}, user });
        assert.equal(geminiAuto.query.key, 'custom-key-abc123');
        assert.ok(geminiAuto.url.includes('key=custom-key-abc123'));
        assert.equal(geminiAuto.headers.Authorization, undefined);

        const explicitBearer = await resolveTarget({ sourceId: 'claude', model: 'claude-sonnet-4-6', endpoint: { ...base, authMode: 'custom', authPlacement: 'bearer' }, requestBody: {}, user });
        assert.equal(explicitBearer.headers.Authorization, 'Bearer custom-key-abc123');
        assert.equal(explicitBearer.headers['x-api-key'], undefined);

        const explicitXApiKey = await resolveTarget({ sourceId: 'openai', model: 'gpt-5', endpoint: { ...base, authMode: 'custom', authPlacement: 'x-api-key' }, requestBody: {}, user });
        assert.equal(explicitXApiKey.headers['x-api-key'], 'custom-key-abc123');

        const queryKey = await resolveTarget({ sourceId: 'openai', model: 'gpt-5', endpoint: { ...base, authMode: 'custom', authPlacement: 'query-key' }, requestBody: {}, user });
        assert.equal(queryKey.query.key, 'custom-key-abc123');

        const customHeader = await resolveTarget({ sourceId: 'openai', model: 'gpt-5', endpoint: { ...base, authMode: 'custom', authPlacement: 'custom-header', customHeaderName: 'X-API-Token' }, requestBody: {}, user });
        assert.equal(customHeader.headers['X-API-Token'], 'custom-key-abc123');
        assert.equal(customHeader.headers.Authorization, undefined);

        const none = await resolveTarget({ sourceId: 'openai', model: 'gpt-5', endpoint: { ...base, authMode: 'none', customKey: '' }, requestBody: {}, user });
        assert.equal(none.headers.Authorization, undefined);
        assert.equal(none.auth.mode, 'none');
        assert.equal(none.auth.keyPresent, false);
        assert.deepEqual(none.secretValues, []);

        const vault = await resolveTarget({ sourceId: 'openai', model: 'gpt-5', endpoint: { enabled: true, baseUrl: 'https://gateway.example.com/v1', authMode: 'vault' }, requestBody: {}, user });
        assert.equal(vault.headers.Authorization, `Bearer ${TEST_SECRETS.api_key_openai}`);
        assert.equal(vault.auth.mode, 'vault');

        const withHeaders = await resolveTarget({
            sourceId: 'openai',
            model: 'gpt-5',
            endpoint: {
                ...base,
                authMode: 'custom',
                customHeadersText: '# comment\nX-Title: My App\nX-Time: 12:30:00\nX-Empty:',
            },
            requestBody: {},
            user,
        });
        assert.equal(withHeaders.headers['X-Title'], 'My App');
        assert.equal(withHeaders.headers['X-Time'], '12:30:00');
        assert.equal(withHeaders.headers['X-Empty'], '');
        assert.equal(withHeaders.headers.Authorization, 'Bearer custom-key-abc123');

        const jsonHeaders = await resolveTarget({
            sourceId: 'openai',
            model: 'gpt-5',
            endpoint: { ...base, authMode: 'none', customKey: '', customHeadersText: '{"X-Json":"yes","X-Num":"2"}' },
            requestBody: {},
            user,
        });
        assert.equal(jsonHeaders.headers['X-Json'], 'yes');
        assert.equal(jsonHeaders.headers['X-Num'], '2');
    } finally {
        user.cleanup();
    }
});

test('SillyTavern reverse_proxy fields are honored when no custom endpoint is enabled', async () => {
    const user = createTempUser(TEST_SECRETS);
    try {
        const openai = await resolveTarget({
            sourceId: 'openai',
            model: 'gpt-5',
            endpoint: {},
            requestBody: { reverse_proxy: 'https://st-proxy.example.com/v1', proxy_password: 'st-proxy-pass-123' },
            user,
        });
        assert.equal(openai.targetMode, 'st-proxy');
        assert.equal(openai.url, 'https://st-proxy.example.com/v1/chat/completions');
        assert.equal(openai.headers.Authorization, 'Bearer st-proxy-pass-123');

        const claude = await resolveTarget({
            sourceId: 'claude',
            model: 'claude-sonnet-4-6',
            endpoint: {},
            requestBody: { reverse_proxy: 'https://st-proxy.example.com/v1', proxy_password: 'st-proxy-pass-123' },
            user,
        });
        assert.equal(claude.headers['x-api-key'], 'st-proxy-pass-123');
        assert.equal(claude.headers.Authorization, undefined);

        const makersuite = await resolveTarget({
            sourceId: 'makersuite',
            model: 'gemini-2.5-pro',
            endpoint: {},
            requestBody: { reverse_proxy: 'https://st-proxy.example.com', proxy_password: 'st-proxy-pass-123' },
            user,
        });
        assert.equal(makersuite.query.key, 'st-proxy-pass-123');
        assert.ok(makersuite.url.startsWith('https://st-proxy.example.com/v1beta/models/gemini-2.5-pro:generateContent?key=st-proxy-pass-123'));

        const vertexai = await resolveTarget({
            sourceId: 'vertexai',
            model: 'gemini-2.5-pro',
            endpoint: {},
            requestBody: { reverse_proxy: 'https://st-proxy.example.com', proxy_password: 'st-proxy-pass-123' },
            user,
        });
        assert.equal(vertexai.headers.Authorization, 'Bearer st-proxy-pass-123');
        assert.equal(vertexai.url, 'https://st-proxy.example.com/v1/publishers/google/models/gemini-2.5-pro:generateContent');

        // Custom endpoint wins over ST reverse proxy.
        const customWins = await resolveTarget({
            sourceId: 'openai',
            model: 'gpt-5',
            endpoint: { enabled: true, baseUrl: 'https://custom.example.com/v1', authMode: 'custom', customKey: 'custom-key-abc123' },
            requestBody: { reverse_proxy: 'https://st-proxy.example.com/v1', proxy_password: 'st-proxy-pass-123' },
            user,
        });
        assert.equal(customWins.targetMode, 'custom');
        assert.equal(customWins.url, 'https://custom.example.com/v1/chat/completions');
        assert.equal(customWins.headers.Authorization, 'Bearer custom-key-abc123');
    } finally {
        user.cleanup();
    }
});

test('validation errors: unsupported source, missing secret, bad URLs, missing keys', async () => {
    const user = createTempUser(TEST_SECRETS);
    const emptyUser = createTempUser({});
    try {
        await assert.rejects(resolveTarget({ sourceId: 'openrouter', endpoint: {}, requestBody: {}, user }), expectCode('UNSUPPORTED_SOURCE'));
        await assert.rejects(resolveTarget({ sourceId: 'openai', endpoint: {}, requestBody: {}, user: emptyUser }), expectCode('MISSING_SECRET'));
        await assert.rejects(resolveTarget({ sourceId: 'claude', endpoint: {}, requestBody: {}, user: emptyUser }), expectCode('MISSING_SECRET'));
        await assert.rejects(resolveTarget({ sourceId: 'openai', endpoint: {}, requestBody: {}, user: undefined }), expectCode('NO_USER'));

        await assert.rejects(resolveTarget({ sourceId: 'openai', endpoint: { enabled: true, baseUrl: 'file:///etc/passwd', authMode: 'none' }, requestBody: {}, user }), expectCode('INVALID_URL'));
        await assert.rejects(resolveTarget({ sourceId: 'openai', endpoint: { enabled: true, baseUrl: 'ftp://example.com', authMode: 'none' }, requestBody: {}, user }), expectCode('INVALID_URL'));
        await assert.rejects(resolveTarget({ sourceId: 'openai', endpoint: { enabled: true, baseUrl: 'not a url', authMode: 'none' }, requestBody: {}, user }), expectCode('INVALID_URL'));
        await assert.rejects(resolveTarget({ sourceId: 'openai', endpoint: { enabled: true, baseUrl: 'https://user:pass@example.com/v1', authMode: 'none' }, requestBody: {}, user }), expectCode('INVALID_URL'));
        await assert.rejects(resolveTarget({ sourceId: 'openai', endpoint: { enabled: true, baseUrl: 'https://example.com/v1\r\nX: y', authMode: 'none' }, requestBody: {}, user }), expectCode('INVALID_URL'));

        await assert.rejects(resolveTarget({ sourceId: 'openai', endpoint: { enabled: true, baseUrl: 'https://example.com/v1', authMode: 'custom', customKey: '' }, requestBody: {}, user }), expectCode('MISSING_KEY'));
        await assert.rejects(resolveTarget({ sourceId: 'openai', endpoint: { enabled: true, baseUrl: 'https://example.com/v1', authMode: 'custom', customKey: 'key\r\nInjected: 1' }, requestBody: {}, user }), expectCode('HEADER_INJECTION'));
        await assert.rejects(resolveTarget({ sourceId: 'openai', endpoint: { enabled: true, baseUrl: 'https://example.com/v1', authMode: 'custom', customKey: 'k', authPlacement: 'custom-header', customHeaderName: '' }, requestBody: {}, user }), expectCode('INVALID_HEADER'));
        await assert.rejects(resolveTarget({ sourceId: 'openai', endpoint: { enabled: true, baseUrl: 'https://example.com/v1', authMode: 'custom', customKey: 'k', authPlacement: 'custom-header', customHeaderName: 'Bad Header' }, requestBody: {}, user }), expectCode('INVALID_HEADER'));

        // Missing Vertex secret surfaces as VERTEX_AUTH from ST's getVertexAIAuth.
        await assert.rejects(resolveTarget({ sourceId: 'vertexai', endpoint: {}, requestBody: {}, user: emptyUser }), expectCode('VERTEX_AUTH'));
    } finally {
        user.cleanup();
        emptyUser.cleanup();
    }
});

test('custom header parsing rejects CR/LF injection, invalid names and reserved headers', () => {
    assert.deepEqual(parseCustomHeaders(''), {});
    assert.deepEqual(parseCustomHeaders('  \n # only comment\n'), {});
    assert.deepEqual(parseCustomHeaders('X-A: 1\nX-B: two:three'), { 'X-A': '1', 'X-B': 'two:three' });
    assert.deepEqual(parseCustomHeaders('{"X-A":"1","X-B":"2"}'), { 'X-A': '1', 'X-B': '2' });

    assert.throws(() => parseCustomHeaders('{"X-Bad":"a\\r\\nInjected: 1"}'), expectCode('HEADER_INJECTION'));
    assert.throws(() => parseCustomHeaders('{"X-Bad":"a\\nInjected: 1"}'), expectCode('HEADER_INJECTION'));
    assert.throws(() => parseCustomHeaders('{"X-Bad":"a\\u0000b"}'), expectCode('HEADER_INJECTION'));
    assert.throws(() => parseCustomHeaders('X-Bad: a\rb'), expectCode('HEADER_INJECTION'));
    assert.throws(() => parseCustomHeaders('Bad Header Name: value'), expectCode('INVALID_HEADER'));
    assert.throws(() => parseCustomHeaders('NoColonHere'), expectCode('INVALID_HEADERS'));
    assert.throws(() => parseCustomHeaders('{"Host":"evil.example.com"}'), expectCode('RESERVED_HEADER'));
    assert.throws(() => parseCustomHeaders('Content-Length: 5'), expectCode('RESERVED_HEADER'));
    assert.throws(() => parseCustomHeaders('{bad json'), expectCode('INVALID_HEADERS'));
    assert.throws(() => parseCustomHeaders('["array"]'), expectCode('INVALID_HEADERS'));

    assert.equal(validateHeaderName(' X-Test '), 'X-Test');
    assert.throws(() => validateHeaderName(''), expectCode('INVALID_HEADER'));
    assert.equal(validateHeaderValue('safe value: 1'), 'safe value: 1');
    assert.throws(() => validateHeaderValue('bad\r\nvalue'), expectCode('HEADER_INJECTION'));
    assert.equal(validateBaseUrl('https://example.com/v1/'), 'https://example.com/v1');
    assert.throws(() => validateBaseUrl(''), expectCode('INVALID_URL'));
});

test('redactSecrets scrubs every vault secret, URL query keys and sensitive fields', () => {
    const user = createTempUser(TEST_SECRETS);
    try {
        const known = collectKnownSecrets(user);
        for (const secret of Object.values(TEST_SECRETS)) {
            assert.ok(known.includes(secret), 'all nine vault secrets should be collected');
        }

        const payload = {
            url: `https://x.test/v1/models?key=${TEST_SECRETS.api_key_makersuite}&alt=sse`,
            headers: {
                Authorization: `Bearer ${TEST_SECRETS.api_key_openai}`,
                'x-api-key': TEST_SECRETS.api_key_claude,
                'X-Custom': `prefix ${TEST_SECRETS.api_key_zai} suffix`,
                'X-Public': 'visible',
            },
            nested: {
                text: `leaked ${TEST_SECRETS.api_key_deepseek} and ${TEST_SECRETS.api_key_xai}`,
                other: 'plain value',
            },
            query: { key: TEST_SECRETS.api_key_vertexai, alt: 'sse' },
        };
        const redacted = redactSecrets(payload, { user, extraSecrets: ['extra-secret-value-999'] });
        const serialized = JSON.stringify(redacted);
        for (const secret of Object.values(TEST_SECRETS)) {
            assert.equal(serialized.includes(secret), false, 'secret leaked into redacted output');
        }
        assert.equal(redacted.url.includes('key=***'), true);
        assert.equal(redacted.url.includes('alt=sse'), true);
        assert.equal(redacted.headers.Authorization, '***');
        assert.equal(redacted.headers['x-api-key'], '***');
        assert.equal(redacted.headers['X-Custom'], 'prefix *** suffix');
        assert.equal(redacted.headers['X-Public'], 'visible');
        assert.equal(redacted.nested.text, 'leaked *** and ***');
        assert.equal(redacted.nested.other, 'plain value');
        assert.equal(redacted.query.key, '***');
        assert.equal(redacted.query.alt, 'sse');

        // extraSecrets also scrubs arbitrary strings and URLs.
        const extra = redactSecrets({ value: 'token extra-secret-value-999', url: 'https://x.test/?api_key=abc&x=1' }, { user, extraSecrets: ['extra-secret-value-999'] });
        assert.equal(extra.value, 'token ***');
        assert.equal(extra.url, 'https://x.test/?api_key=***&x=1');

        // redactUrl convenience
        assert.equal(redactUrl(`https://x.test/v1?key=${TEST_SECRETS.api_key_moonshot}`, { user }), 'https://x.test/v1?key=***');

        // No vault user still redacts sensitive named fields and URL query params.
        const noVault = redactSecrets({ authorization: 'Bearer abc', keyFlag: 'x', url: 'https://x.test/?key=abc' }, {});
        assert.equal(noVault.authorization, '***');
        assert.equal(noVault.url, 'https://x.test/?key=***');
        assert.equal(noVault.keyFlag, 'x');
    } finally {
        user.cleanup();
    }
});

test('default placements match provider conventions', () => {
    assert.equal(defaultPlacementForSource('claude'), 'x-api-key');
    assert.equal(defaultPlacementForSource('makersuite'), 'query-key');
    for (const source of ['openai', 'vertexai', 'mistralai', 'deepseek', 'xai', 'zai', 'moonshot']) {
        assert.equal(defaultPlacementForSource(source), 'bearer');
    }
});

test('resolveTargetAuth returns base/auth without constructing a URL', async () => {
    const user = createTempUser(TEST_SECRETS);
    try {
        const auth = await resolveTargetAuth({ sourceId: 'claude', endpoint: {}, requestBody: {}, user });
        assert.equal(auth.targetMode, 'official');
        assert.equal(auth.baseUrl, 'https://api.anthropic.com/v1');
        assert.equal(auth.pathMode, 'append');
        assert.equal(auth.headers['x-api-key'], TEST_SECRETS.api_key_claude);
        assert.equal(auth.url, undefined);
    } finally {
        user.cleanup();
    }
});

test('vault auth honors custom endpoint authPlacement and customHeaderName (MEDIUM #16)', async () => {
    const user = createTempUser(TEST_SECRETS);
    try {
        const customHeader = await resolveTarget({
            sourceId: 'openai',
            model: 'gpt-5',
            endpoint: {
                enabled: true,
                baseUrl: 'https://gateway.example.com/v1',
                authMode: 'vault',
                authPlacement: 'custom-header',
                customHeaderName: 'X-Gateway-Key',
            },
            requestBody: {},
            user,
        });
        assert.equal(customHeader.targetMode, 'custom');
        assert.equal(customHeader.headers['X-Gateway-Key'], TEST_SECRETS.api_key_openai);
        assert.equal(customHeader.headers.Authorization, undefined);
        assert.equal(customHeader.auth.placement, 'custom-header');
        assert.equal(customHeader.authHeaderName, 'x-gateway-key');
        assert.deepEqual(customHeader.secretValues, [TEST_SECRETS.api_key_openai]);

        const xApiKey = await resolveTarget({
            sourceId: 'openai',
            model: 'gpt-5',
            endpoint: { enabled: true, baseUrl: 'https://gateway.example.com/v1', authMode: 'vault', authPlacement: 'x-api-key' },
            requestBody: {},
            user,
        });
        assert.equal(xApiKey.headers['x-api-key'], TEST_SECRETS.api_key_openai);
        assert.equal(xApiKey.headers.Authorization, undefined);
        assert.equal(xApiKey.authHeaderName, 'x-api-key');

        const queryKey = await resolveTarget({
            sourceId: 'openai',
            model: 'gpt-5',
            endpoint: { enabled: true, baseUrl: 'https://gateway.example.com/v1', authMode: 'vault', authPlacement: 'query-key' },
            requestBody: {},
            user,
        });
        assert.equal(queryKey.query.key, TEST_SECRETS.api_key_openai);
        assert.equal(queryKey.headers.Authorization, undefined);
        assert.equal(queryKey.authHeaderName, null);
        assert.ok(queryKey.url.includes(`key=${TEST_SECRETS.api_key_openai}`));

        // authPlacement is ignored for official endpoints (endpoint disabled).
        const official = await resolveTarget({ sourceId: 'openai', model: 'gpt-5', endpoint: {}, requestBody: {}, user });
        assert.equal(official.headers.Authorization, `Bearer ${TEST_SECRETS.api_key_openai}`);
        assert.equal(official.authHeaderName, 'authorization');

        assert.equal(authHeaderNameForPlacement('bearer'), 'authorization');
        assert.equal(authHeaderNameForPlacement('x-api-key'), 'x-api-key');
        assert.equal(authHeaderNameForPlacement('custom-header', 'X-My-Key'), 'x-my-key');
        assert.equal(authHeaderNameForPlacement('query-key'), null);
    } finally {
        user.cleanup();
    }
});

test('Vertex AI dryRun skips live OAuth and forwards secretId to the service account lookup (MEDIUM #17)', async () => {
    const user = createTempUser({
        ...TEST_SECRETS,
        vertexai_service_account_json: [
            { id: 'sa-main', value: JSON.stringify({ project_id: 'proj-main' }), label: 'Main', active: true },
            { id: 'sa-alt', value: JSON.stringify({ project_id: 'proj-alt' }), label: 'Alt', active: false },
        ],
    });
    try {
        let oauthCalls = 0;
        const deps = {
            getVertexAIAuth: async () => {
                oauthCalls++;
                throw new Error('network OAuth must not run in dryRun');
            },
        };
        const full = await resolveTarget({
            sourceId: 'vertexai',
            model: 'gemini-2.5-pro',
            endpoint: {},
            requestBody: { vertexai_auth_mode: 'full', vertexai_region: 'us-central1', secret_id: 'sa-alt' },
            user,
            dryRun: true,
            deps,
        });
        assert.equal(oauthCalls, 0);
        assert.equal(full.auth.authType, 'full');
        assert.equal(full.auth.placement, 'bearer');
        assert.equal(full.authHeaderName, 'authorization');
        assert.ok(full.headers.Authorization.startsWith('Bearer '));
        assert.ok(full.headers.Authorization.includes('preview-placeholder-vertex-token'));
        assert.ok(full.url.includes('/projects/proj-alt/locations/us-central1/publishers/google/models/gemini-2.5-pro:generateContent'));
        assert.deepEqual(full.secretValues, ['preview-placeholder-vertex-token']);

        const express = await resolveTarget({
            sourceId: 'vertexai',
            model: 'gemini-2.5-pro',
            endpoint: {},
            requestBody: { vertexai_auth_mode: 'express', vertexai_region: 'europe-west4' },
            user,
            dryRun: true,
            deps,
        });
        assert.equal(oauthCalls, 0);
        assert.equal(express.auth.placement, 'query-key');
        assert.equal(express.authHeaderName, null);
        assert.ok(express.url.includes('key=preview-placeholder-vertex-token'));
        assert.ok(express.url.includes('europe-west4-aiplatform.googleapis.com'));

        // Non-dry-run still invokes the live auth dependency.
        let liveCalls = 0;
        const live = await resolveTarget({
            sourceId: 'vertexai',
            model: 'gemini-2.5-pro',
            endpoint: {},
            requestBody: { vertexai_auth_mode: 'full', vertexai_region: 'us-central1', secret_id: 'sa-alt' },
            user,
            deps: {
                getVertexAIAuth: async () => {
                    liveCalls++;
                    return { authHeader: 'Bearer live-token-999', authType: 'full' };
                },
            },
        });
        assert.equal(liveCalls, 1);
        assert.equal(live.headers.Authorization, 'Bearer live-token-999');
        assert.ok(live.url.includes('/projects/proj-alt/'));
    } finally {
        user.cleanup();
    }
});

test('short custom keys in custom auth headers are redacted via authHeaderName (MEDIUM #20)', async () => {
    const user = createTempUser(TEST_SECRETS);
    try {
        const target = await resolveTarget({
            sourceId: 'openai',
            model: 'gpt-5',
            endpoint: {
                enabled: true,
                baseUrl: 'https://gateway.example.com/v1',
                authMode: 'custom',
                customKey: 'z9',
                authPlacement: 'custom-header',
                customHeaderName: 'X-Tiny-Key',
            },
            requestBody: {},
            user,
        });
        assert.equal(target.headers['X-Tiny-Key'], 'z9');
        assert.equal(target.authHeaderName, 'x-tiny-key');
        assert.deepEqual(target.secretValues, ['z9']);

        const redacted = redactSecrets({
            headers: target.headers,
            nested: { 'x-tiny-key': 'z9' },
            url: target.url,
        }, { authHeaderName: target.authHeaderName });
        assert.equal(redacted.headers['X-Tiny-Key'], '***');
        assert.equal(redacted.nested['x-tiny-key'], '***');
        assert.equal(JSON.stringify(redacted).includes('z9'), false);

        const viaList = redactSecrets({ headers: { 'X-Other-Tiny': 'q1' } }, { secretHeaderNames: ['X-Other-Tiny'] });
        assert.equal(viaList.headers['X-Other-Tiny'], '***');
    } finally {
        user.cleanup();
    }
});

test('property: redaction never leaks known secrets or sensitive query params', async () => {
    const user = createTempUser(TEST_SECRETS);
    try {
        const secretPool = Object.values(TEST_SECRETS);
        for (let i = 0; i < 40; i++) {
            const payload = {
                url: `https://x.test/v1/models?key=${secretPool[i % secretPool.length]}&api_key=plain-secret-${i}&alt=sse`,
                headers: {
                    Authorization: `Bearer ${secretPool[(i + 1) % secretPool.length]}`,
                    'x-api-key': secretPool[(i + 2) % secretPool.length],
                    'X-Public': `ok-${i}`,
                    [i % 2 === 0 ? 'X-Dynamic-Auth' : 'x-dynamic-auth']: `tok-${i}`,
                },
                body: { text: `prefix ${secretPool[(i + 3) % secretPool.length]} suffix`, safe: i },
                query: { key: secretPool[(i + 4) % secretPool.length], keep: 'yes' },
            };
            const redacted = redactSecrets(payload, {
                user,
                extraSecrets: [`extra-${i}-secret-value`],
                authHeaderName: 'x-dynamic-auth',
            });
            const serialized = JSON.stringify(redacted);
            for (const secret of secretPool) {
                assert.equal(serialized.includes(secret), false, `leaked vault secret at iteration ${i}`);
            }
            assert.equal(serialized.includes(`extra-${i}-secret-value`), false);
            assert.equal(serialized.includes(`plain-secret-${i}`), false);
            assert.equal(serialized.includes(`tok-${i}`), false);
            assert.equal(redacted.headers['X-Public'], `ok-${i}`);
            assert.equal(redacted.query.keep, 'yes');
            assert.ok(redacted.url.includes('key=***'));
            assert.ok(redacted.url.includes('api_key=***'));
        }
    } finally {
        user.cleanup();
    }
});

test('Fix #3: custom endpoint with authMode vault falls back to proxy_password when vault secret is missing', async () => {
    const emptyUser = createTempUser({});
    try {
        // Default auto placement (openai -> bearer)
        const fallback = await resolveTarget({
            sourceId: 'openai',
            model: 'gpt-5',
            endpoint: { enabled: true, baseUrl: 'https://proxy.example.com/v1', authMode: 'vault', authPlacement: 'auto' },
            requestBody: { proxy_password: '  proxy-pw-secret-99  ' },
            user: emptyUser,
        });
        assert.equal(fallback.auth.mode, 'vault');
        assert.equal(fallback.auth.authType, 'proxy-fallback');
        assert.equal(fallback.auth.placement, 'bearer');
        assert.equal(fallback.auth.keyPresent, true);
        assert.equal(fallback.headers.Authorization, 'Bearer proxy-pw-secret-99');
        assert.ok(fallback.secretValues.includes('proxy-pw-secret-99'));
        assert.ok(fallback.warnings.some(w => w.includes('Reverse Proxy password')));

        // Explicit placement honored on fallback
        const explicit = await resolveTarget({
            sourceId: 'makersuite',
            model: 'gemini-2.5-pro',
            endpoint: { enabled: true, baseUrl: 'https://proxy.example.com', authMode: 'vault', authPlacement: 'custom-header', customHeaderName: 'X-Proxy-Key' },
            requestBody: { proxy_password: 'pw-custom-hdr' },
            user: emptyUser,
        });
        assert.equal(explicit.auth.placement, 'custom-header');
        assert.equal(explicit.headers['X-Proxy-Key'], 'pw-custom-hdr');

        // Still fails with MISSING_SECRET when proxy_password is empty/whitespace
        await assert.rejects(
            resolveTarget({
                sourceId: 'openai',
                model: 'gpt-5',
                endpoint: { enabled: true, baseUrl: 'https://proxy.example.com/v1', authMode: 'vault' },
                requestBody: { proxy_password: '   ' },
                user: emptyUser,
            }),
            error => error instanceof TargetResolutionError && error.code === 'MISSING_SECRET',
        );
    } finally {
        emptyUser.cleanup();
    }

    // Existing vault key takes precedence over proxy_password.
    const populatedUser = createTempUser({ api_key_openai: 'real-vault-key' });
    try {
        const res = await resolveTarget({
            sourceId: 'openai',
            model: 'gpt-5',
            endpoint: { enabled: true, baseUrl: 'https://proxy.example.com/v1', authMode: 'vault' },
            requestBody: { proxy_password: 'proxy-pw-ignored' },
            user: populatedUser,
        });
        assert.equal(res.auth.authType, 'vault');
        assert.equal(res.headers.Authorization, 'Bearer real-vault-key');
        assert.equal(res.warnings.length, 0);
    } finally {
        populatedUser.cleanup();
    }
});

test('Fix #2: fetchWithSafeRedirects allows same-origin 308/303 and blocks cross-origin/scheme changes', async () => {
    // Same-origin 308 preserves method, body, headers and redirect:'manual'.
    const seen = [];
    const resp308 = await fetchWithSafeRedirects(
        async (url, opts) => {
            seen.push({ url, opts });
            if (seen.length === 1) {
                return { status: 308, headers: { get: (k) => (k.toLowerCase() === 'location' ? '/v1/chat/' : null) } };
            }
            return { status: 200, headers: { get: () => null } };
        },
        'https://api.example.com/v1/chat',
        { method: 'POST', headers: { Authorization: 'Bearer k' }, body: '{"a":1}' },
        { allowCrossOriginRedirects: false },
    );
    assert.equal(resp308.status, 200);
    assert.equal(seen.length, 2);
    assert.equal(seen[0].opts.redirect, 'manual');
    assert.equal(seen[1].url, 'https://api.example.com/v1/chat/');
    assert.equal(seen[1].opts.method, 'POST');
    assert.equal(seen[1].opts.body, '{"a":1}');
    assert.equal(seen[1].opts.headers.Authorization, 'Bearer k');

    // Same-origin 303 switches to GET without body or Content-Type/Content-Length.
    const seen303 = [];
    await fetchWithSafeRedirects(
        async (url, opts) => {
            seen303.push({ url, opts });
            if (seen303.length === 1) {
                return { status: 303, headers: { get: (k) => (k.toLowerCase() === 'location' ? '/done' : null) } };
            }
            return { status: 200, headers: { get: () => null } };
        },
        'https://api.example.com/submit',
        { method: 'POST', headers: { Authorization: 'Bearer k', 'Content-Type': 'application/json', 'Content-Length': '7' }, body: '{"a":1}' },
        { allowCrossOriginRedirects: false },
    );
    assert.equal(seen303[1].opts.method, 'GET');
    assert.equal(seen303[1].opts.body, undefined);
    assert.equal(seen303[1].opts.headers['Content-Type'], undefined);
    assert.equal(seen303[1].opts.headers['Content-Length'], undefined);
    assert.equal(seen303[1].opts.headers.Authorization, 'Bearer k');

    // Cross-origin host and http<->https scheme changes MUST be refused.
    for (const loc of ['https://evil.example.com/steal', 'http://api.example.com/downgrade', '//evil.example.com/x', 'https://api.example.com:8443/port']) {
        await assert.rejects(
            fetchWithSafeRedirects(
                async () => ({ status: 307, headers: { get: (k) => (k.toLowerCase() === 'location' ? loc : null) } }),
                'https://api.example.com/v1/chat',
                { method: 'POST', headers: { Authorization: 'Bearer k' } },
                { allowCrossOriginRedirects: false },
            ),
            /Refusing cross-origin redirect with credentials/,
        );
    }

    // maxRedirects enforced.
    await assert.rejects(
        fetchWithSafeRedirects(
            async (url) => ({ status: 308, headers: { get: (k) => (k.toLowerCase() === 'location' ? `${url}/x` : null) } }),
            'https://api.example.com/loop',
            { method: 'GET' },
            { allowCrossOriginRedirects: false, maxRedirects: 2 },
        ),
        /Too many same-origin redirects/,
    );

    // allowCrossOriginRedirects passes redirect:'follow'.
    let followOpts = null;
    await fetchWithSafeRedirects(
        async (_url, opts) => {
            followOpts = opts;
            return { status: 200 };
        },
        'https://api.example.com/open',
        { method: 'GET' },
        { allowCrossOriginRedirects: true },
    );
    assert.equal(followOpts.redirect, 'follow');
});
