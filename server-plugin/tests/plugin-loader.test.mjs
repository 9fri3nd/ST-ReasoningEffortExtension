import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { SERVER_ROOT, PLUGIN_ROOT } from './helpers.mjs';

const PLUGIN_FILES = [
    'package.json',
    'index.js',
    'st-core.js',
    'loopback-relay.js',
    'reasoning-transform.js',
    'status-handler.js',
    'target-resolver.js',
    'protocols',
];

function createIsolatedScratchDir(prefix) {
    const base = process.env.TMPDIR || process.env.TEMP || process.env.TMP || os.tmpdir();
    fs.mkdirSync(base, { recursive: true });
    return fs.mkdtempSync(path.join(base, prefix));
}

function writeTestConfig(dir) {
    const configPath = path.join(dir, 'config.yaml');
    fs.writeFileSync(
        configPath,
        [
            'enableServerPlugins: true',
            'enableServerPluginsAutoUpdate: false',
            'gemini:',
            '  apiVersion: v1beta',
            '',
        ].join('\n'),
        'utf8',
    );
    return configPath;
}

function runNodeScript(script, { cwd }) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
            cwd,
            env: { ...process.env },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
        child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
        child.on('error', reject);
        child.on('close', (code) => {
            if (code !== 0) {
                reject(new Error(`Subprocess exited with code ${code}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
                return;
            }
            const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
            const resultLine = [...lines].reverse().find(line => line.startsWith('__RESULT__'));
            if (!resultLine) {
                reject(new Error(`Missing __RESULT__ line\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
                return;
            }
            resolve({ result: JSON.parse(resultLine.slice('__RESULT__'.length)), stdout, stderr });
        });
    });
}

function buildPluginLoaderScript({ serverRoot, pluginsPath, configPath }) {
    const utilUrl = pathToFileURL(path.join(serverRoot, 'src', 'util.js')).href;
    const loaderUrl = pathToFileURL(path.join(serverRoot, 'src', 'plugin-loader.js')).href;
    return `
        import express from ${JSON.stringify(pathToFileURL(path.join(serverRoot, 'node_modules', 'express', 'index.js')).href)};
        import { setConfigFilePath } from ${JSON.stringify(utilUrl)};
        setConfigFilePath(${JSON.stringify(configPath)});

        const { loadPlugins } = await import(${JSON.stringify(loaderUrl)});
        const app = express();
        app.use(express.json());

        const cleanup = await loadPlugins(app, ${JSON.stringify(pluginsPath)});

        const server = await new Promise((resolve, reject) => {
            const s = app.listen(0, '127.0.0.1', () => resolve(s));
            s.on('error', reject);
        });

        try {
            const { port } = server.address();
            const healthRes = await fetch(\`http://127.0.0.1:\${port}/api/plugins/cc-reasoning-endpoints/health\`);
            const healthStatus = healthRes.status;
            const health = await healthRes.json();

            const previewRes = await fetch(\`http://127.0.0.1:\${port}/api/plugins/cc-reasoning-endpoints/preview\`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    source: 'openai',
                    model: 'o3-mini',
                    reasoning: { enabled: true, effort: 'high' },
                    endpoint: { enabled: true, baseUrl: 'https://example.test/v1', authMode: 'none' },
                }),
            });
            const previewStatus = previewRes.status;
            const preview = await previewRes.json();

            await cleanup();

            let relayClosed = false;
            try {
                await fetch(\`http://127.0.0.1:\${health.relay.port}/\`, { signal: AbortSignal.timeout(500) });
            } catch {
                relayClosed = true;
            }

            console.log('__RESULT__' + JSON.stringify({
                healthStatus,
                health,
                previewStatus,
                previewOk: preview?.ok,
                previewSource: preview?.source,
                relayClosed,
            }));
        } finally {
            await new Promise(resolve => server.close(() => resolve()));
            if (typeof server.closeAllConnections === 'function') {
                server.closeAllConnections();
            }
        }
    `;
}

test('plugin-loader loads Layout A (plugins/cc-reasoning-endpoints/) cleanly', async () => {
    const scratch = createIsolatedScratchDir('cc-re-loader-a-');
    try {
        const configPath = writeTestConfig(scratch);
        const script = buildPluginLoaderScript({
            serverRoot: SERVER_ROOT,
            pluginsPath: path.join(SERVER_ROOT, 'plugins'),
            configPath,
        });

        // Run from scratch dir (no src/util.js) so st-core.js upward walk is genuinely tested.
        const { result } = await runNodeScript(script, { cwd: scratch });
        assert.equal(result.healthStatus, 200);
        assert.equal(result.health.ok, true);
        assert.equal(result.health.plugin, 'cc-reasoning-endpoints');
        assert.equal(result.health.relay.running, true);
        assert.ok(result.health.relay.port > 0);
        assert.ok(Array.isArray(result.health.sources) && result.health.sources.includes('openai'));
        assert.equal(result.previewStatus, 200);
        assert.equal(result.previewOk, true);
        assert.equal(result.previewSource, 'openai');
        assert.equal(result.relayClosed, true);
    } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
    }
});

test('plugin-loader loads Layout B (nested plugins/ST-ReasoningEffortExtension/ via root package.json)', async () => {
    const scratch = createIsolatedScratchDir('cc-re-loader-b-');
    // Create temp plugins dir inside SERVER_ROOT/plugins so upward walk resolves real src/util.js.
    const tmpPluginsRoot = fs.mkdtempSync(path.join(SERVER_ROOT, 'plugins', '.tmp-layout-b-'));
    try {
        const configPath = writeTestConfig(scratch);
        const nestedRepoDir = path.join(tmpPluginsRoot, 'ST-ReasoningEffortExtension');
        const nestedPluginDir = path.join(nestedRepoDir, 'server-plugin');
        fs.mkdirSync(nestedPluginDir, { recursive: true });

        // Omit "type": "module" at root intentionally to prove server-plugin/package.json suffices.
        fs.writeFileSync(
            path.join(nestedRepoDir, 'package.json'),
            JSON.stringify({
                name: 'st-reasoning-effort-extension',
                version: '1.0.0',
                private: true,
                main: 'server-plugin/index.js',
            }, null, 2),
            'utf8',
        );

        for (const entry of PLUGIN_FILES) {
            fs.cpSync(path.join(PLUGIN_ROOT, entry), path.join(nestedPluginDir, entry), { recursive: true });
        }

        const script = buildPluginLoaderScript({
            serverRoot: SERVER_ROOT,
            pluginsPath: tmpPluginsRoot,
            configPath,
        });

        // Run from scratch dir (no src/util.js) so st-core.js upward walk is genuinely tested.
        const { result } = await runNodeScript(script, { cwd: scratch });
        assert.equal(result.healthStatus, 200);
        assert.equal(result.health.ok, true);
        assert.equal(result.health.plugin, 'cc-reasoning-endpoints');
        assert.equal(result.health.relay.running, true);
        assert.ok(result.health.relay.port > 0);
        assert.ok(Array.isArray(result.health.sources) && result.health.sources.includes('vertexai'));
        assert.equal(result.previewStatus, 200);
        assert.equal(result.previewOk, true);
        assert.equal(result.previewSource, 'openai');
        assert.equal(result.relayClosed, true);
    } finally {
        fs.rmSync(tmpPluginsRoot, { recursive: true, force: true });
        fs.rmSync(scratch, { recursive: true, force: true });
    }
});

test('st-core.js resolves ST root 6 parents up and falls back when getProjectIdFromServiceAccount is absent', async () => {
    const scratch = createIsolatedScratchDir('cc-re-stcore-');
    const unrelatedCwd = createIsolatedScratchDir('cc-re-cwd-');
    try {
        const fakeStRoot = path.join(scratch, 'st');
        fs.mkdirSync(path.join(fakeStRoot, 'src', 'endpoints'), { recursive: true });
        fs.writeFileSync(path.join(fakeStRoot, 'src', 'util.js'), 'export const getConfigValue = (k, d) => d;\n', 'utf8');
        fs.writeFileSync(
            path.join(fakeStRoot, 'src', 'endpoints', 'secrets.js'),
            'export const SECRET_KEYS = { OPENAI: "api_key_openai" }; export const readSecret = () => "";\n',
            'utf8',
        );
        // Simulate older SillyTavern build without getProjectIdFromServiceAccount.
        fs.writeFileSync(
            path.join(fakeStRoot, 'src', 'endpoints', 'google.js'),
            'export async function getVertexAIAuth() { return {}; }\n',
            'utf8',
        );

        const deepDir = path.join(fakeStRoot, 'a', 'b', 'c', 'd', 'e', 'f');
        fs.mkdirSync(deepDir, { recursive: true });
        fs.writeFileSync(path.join(deepDir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
        fs.copyFileSync(path.join(PLUGIN_ROOT, 'st-core.js'), path.join(deepDir, 'st-core.js'));

        const stCoreUrl = pathToFileURL(path.join(deepDir, 'st-core.js')).href;
        const script = `
            const core = await import(${JSON.stringify(stCoreUrl)});
            let traversalBlocked = false;
            try {
                await core.importStModule('../outside.js');
            } catch {
                traversalBlocked = true;
            }
            console.log('__RESULT__' + JSON.stringify({
                stRootDir: core.stRootDir,
                projectId: core.getProjectIdFromServiceAccount({ project_id: 'demo-proj-123' }),
                emptyProjectId: core.getProjectIdFromServiceAccount(null),
                configDefault: core.getConfigValue('x', 'fallback'),
                secretKey: core.SECRET_KEYS.OPENAI,
                traversalBlocked,
            }));
        `;

        const { result } = await runNodeScript(script, { cwd: unrelatedCwd });
        assert.equal(path.resolve(result.stRootDir), path.resolve(fakeStRoot));
        assert.equal(result.projectId, 'demo-proj-123');
        assert.equal(result.emptyProjectId, '');
        assert.equal(result.configDefault, 'fallback');
        assert.equal(result.secretKey, 'api_key_openai');
        assert.equal(result.traversalBlocked, true);
    } finally {
        fs.rmSync(scratch, { recursive: true, force: true });
        fs.rmSync(unrelatedCwd, { recursive: true, force: true });
    }
});

test('st-core.js falls back to process.cwd() when placed outside the SillyTavern tree', async () => {
    const fakeStRoot = createIsolatedScratchDir('cc-re-stcwd-');
    const outsideDir = createIsolatedScratchDir('cc-re-outside-');
    try {
        fs.mkdirSync(path.join(fakeStRoot, 'src', 'endpoints'), { recursive: true });
        fs.writeFileSync(path.join(fakeStRoot, 'src', 'util.js'), 'export const getConfigValue = (k, d) => d;\n', 'utf8');
        fs.writeFileSync(
            path.join(fakeStRoot, 'src', 'endpoints', 'secrets.js'),
            'export const SECRET_KEYS = { CLAUDE: "api_key_claude" }; export const readSecret = () => "";\n',
            'utf8',
        );
        fs.writeFileSync(
            path.join(fakeStRoot, 'src', 'endpoints', 'google.js'),
            'export async function getVertexAIAuth() { return {}; } export function getProjectIdFromServiceAccount(sa) { return "native-" + sa.project_id; }\n',
            'utf8',
        );

        fs.writeFileSync(path.join(outsideDir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
        fs.copyFileSync(path.join(PLUGIN_ROOT, 'st-core.js'), path.join(outsideDir, 'st-core.js'));

        const stCoreUrl = pathToFileURL(path.join(outsideDir, 'st-core.js')).href;
        const script = `
            const core = await import(${JSON.stringify(stCoreUrl)});
            console.log('__RESULT__' + JSON.stringify({
                stRootDir: core.stRootDir,
                projectId: core.getProjectIdFromServiceAccount({ project_id: 'abc' }),
            }));
        `;

        const { result } = await runNodeScript(script, { cwd: fakeStRoot });
        assert.equal(path.resolve(result.stRootDir), path.resolve(fakeStRoot));
        assert.equal(result.projectId, 'native-abc');
    } finally {
        fs.rmSync(fakeStRoot, { recursive: true, force: true });
        fs.rmSync(outsideDir, { recursive: true, force: true });
    }
});
