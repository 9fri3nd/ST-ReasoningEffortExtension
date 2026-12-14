import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { setConfigFilePath } from '../../../src/util.js';

export const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const PLUGIN_ROOT = path.resolve(SERVER_ROOT, 'plugins/cc-reasoning-endpoints');

let configPathSet = false;

/** Must run before importing chat-completions.js or the plugin index. */
export function ensureConfigPath() {
    if (!configPathSet) {
        setConfigFilePath(path.join(SERVER_ROOT, 'config.yaml'));
        configPathSet = true;
    }
}

export const TEST_SECRETS = Object.freeze({
    api_key_openai: 'sk-openai-test-secret-123456',
    api_key_claude: 'sk-ant-test-secret-123456',
    api_key_makersuite: 'AIza-test-gemini-secret-123456',
    api_key_vertexai: 'AIza-test-vertex-express-123456',
    api_key_mistralai: 'mistral-test-secret-123456',
    api_key_deepseek: 'sk-deepseek-test-secret-123456',
    api_key_xai: 'xai-test-secret-123456',
    api_key_zai: 'zai-test-secret-123456',
    api_key_moonshot: 'sk-moonshot-test-secret-123456',
});

/**
 * Create an isolated user directory with a secrets.json in ST's native format.
 * @param {Record<string, string | any[]>} secrets
 */
export function createTempUser(secrets = {}) {
    const base = process.env.TMPDIR || process.env.TEMP || process.env.TMP || os.tmpdir();
    fs.mkdirSync(base, { recursive: true });
    const root = fs.mkdtempSync(path.join(base, 'cc-re-'));
    /** @type {Record<string, any>} */
    const file = {};
    for (const [key, value] of Object.entries(secrets)) {
        file[key] = Array.isArray(value)
            ? value
            : [{ id: `id-${key}`, value, label: 'Test', active: true }];
    }
    fs.writeFileSync(path.join(root, 'secrets.json'), JSON.stringify(file), 'utf8');
    return {
        root,
        directories: { root },
        cleanup() {
            fs.rmSync(root, { recursive: true, force: true });
        },
    };
}

export function startHttpServer(handler) {
    return new Promise((resolve, reject) => {
        const server = http.createServer(handler);
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address();
            resolve({
                server,
                port: address.port,
                baseUrl: `http://127.0.0.1:${address.port}`,
            });
        });
    });
}

export function closeHttpServer(server) {
    return new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') {
            server.closeAllConnections();
        }
    });
}

export function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        /** @type {Buffer[]} */
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            try {
                const text = Buffer.concat(chunks).toString('utf8');
                resolve(text ? JSON.parse(text) : {});
            } catch (error) {
                reject(error);
            }
        });
        req.on('error', reject);
    });
}

export function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

export function sleepUntilAborted(predicate, timeoutMs = 4000, intervalMs = 25) {
    return new Promise((resolve) => {
        const start = Date.now();
        const timer = setInterval(() => {
            if (predicate()) {
                clearInterval(timer);
                resolve(true);
            } else if (Date.now() - start > timeoutMs) {
                clearInterval(timer);
                resolve(false);
            }
        }, intervalMs);
    });
}
