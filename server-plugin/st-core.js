/**
 * Dynamic SillyTavern core module resolver for cc-reasoning-endpoints.
 *
 * Allows the server plugin to load cleanly regardless of install nesting depth:
 *   - Layout A: plugins/cc-reasoning-endpoints/index.js
 *   - Layout B: plugins/ST-ReasoningEffortExtension/server-plugin/index.js
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MAX_PARENT_LEVELS = 6;
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * Walk upward from this file (up to MAX_PARENT_LEVELS parents) to locate the
 * directory containing `src/util.js`, falling back to `process.cwd()`.
 * @returns {string}
 */
function findSillyTavernRoot() {
    let dir = MODULE_DIR;
    for (let level = 0; level <= MAX_PARENT_LEVELS; level++) {
        if (fs.existsSync(path.join(dir, 'src', 'util.js'))) {
            return dir;
        }
        const parent = path.dirname(dir);
        if (parent === dir) {
            break;
        }
        dir = parent;
    }

    const cwd = process.cwd();
    if (fs.existsSync(path.join(cwd, 'src', 'util.js'))) {
        return cwd;
    }

    throw new Error(
        `[cc-reasoning-endpoints] Could not locate SillyTavern root (src/util.js) within ${MAX_PARENT_LEVELS} parent directories of ${MODULE_DIR} or process.cwd() (${cwd}).`,
    );
}

export const stRootDir = findSillyTavernRoot();

/**
 * Dynamically import a module inside the discovered SillyTavern root.
 * @param {string} relativeSrcPath e.g. 'src/endpoints/backends/chat-completions.js'
 * @returns {Promise<any>}
 */
export function importStModule(relativeSrcPath) {
    const resolved = path.resolve(stRootDir, relativeSrcPath);
    const relative = path.relative(stRootDir, resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new Error(`[cc-reasoning-endpoints] Refusing to import outside SillyTavern root: ${relativeSrcPath}`);
    }
    return import(pathToFileURL(resolved).href);
}

const utilModule = await importStModule('src/util.js');
const secretsModule = await importStModule('src/endpoints/secrets.js');
const googleModule = await importStModule('src/endpoints/google.js');

export const { getConfigValue } = utilModule;
export const { readSecret, SECRET_KEYS } = secretsModule;
export const { getVertexAIAuth } = googleModule;

/**
 * Older SillyTavern builds (e.g. Android/Termux forks) may not export
 * `getProjectIdFromServiceAccount` from `src/endpoints/google.js`.
 * @param {Record<string, any> | null | undefined} serviceAccount
 * @returns {string}
 */
export const getProjectIdFromServiceAccount = typeof googleModule.getProjectIdFromServiceAccount === 'function'
    ? googleModule.getProjectIdFromServiceAccount
    : (serviceAccount) => String(serviceAccount?.project_id || '');
