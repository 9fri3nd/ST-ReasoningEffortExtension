import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoDir = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const pluginOnlyFlag = args.includes('--plugin-only');
const targetRoot = args.find((arg) => !arg.startsWith('--'));

if (!targetRoot) {
    console.error('Usage: node install.mjs <path-to-SillyTavern> [--plugin-only]');
    process.exit(1);
}

const stRoot = path.resolve(targetRoot);
const configPath = path.join(stRoot, 'config.yaml');
const pluginsRoot = path.join(stRoot, 'plugins');
const extensionsRoot = path.join(stRoot, 'public', 'scripts', 'extensions', 'third-party');

if (!fs.existsSync(path.join(stRoot, 'server.js')) || !fs.existsSync(pluginsRoot)) {
    console.error(`Target does not look like a SillyTavern installation: ${stRoot}`);
    process.exit(1);
}

const extDest = path.join(extensionsRoot, 'cc-reasoning-endpoints');
const pluginDest = path.join(pluginsRoot, 'cc-reasoning-endpoints');
const uiAlreadyInstalledViaGit = fs.existsSync(path.join(extensionsRoot, 'ST-ReasoningEffortExtension', 'manifest.json'))
    || fs.existsSync(path.join(stRoot, 'data', 'default-user', 'extensions', 'ST-ReasoningEffortExtension', 'manifest.json'));
const skipUiInstall = pluginOnlyFlag || uiAlreadyInstalledViaGit;

if (!skipUiInstall) {
    fs.mkdirSync(extDest, { recursive: true });
    for (const file of ['manifest.json', 'index.js', 'presets.js', 'ui.js', 'style.css']) {
        fs.copyFileSync(path.join(repoDir, file), path.join(extDest, file));
    }
    console.log(`Installed UI extension to: ${extDest}`);
} else {
    console.log('Skipped UI extension copy (already installed via SillyTavern Extensions UI or --plugin-only).');
}

fs.rmSync(pluginDest, { recursive: true, force: true });
fs.cpSync(path.join(repoDir, 'server-plugin'), pluginDest, { recursive: true });

if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, 'utf8');
    if (/^enableServerPlugins:\s*false\b/m.test(raw)) {
        const updated = raw.replace(/^enableServerPlugins:\s*false\b/m, 'enableServerPlugins: true');
        fs.writeFileSync(configPath, updated, 'utf8');
        console.log('Updated config.yaml: enableServerPlugins: true');
    } else if (!/^enableServerPlugins:/m.test(raw)) {
        fs.writeFileSync(configPath, `${raw.trimEnd()}\nenableServerPlugins: true\n`, 'utf8');
        console.log('Added enableServerPlugins: true to config.yaml');
    } else {
        console.log('config.yaml already has enableServerPlugins enabled.');
    }
} else {
    console.log('Note: config.yaml not found yet. Set enableServerPlugins: true after first SillyTavern launch.');
}

console.log(`Installed server plugin to: ${pluginDest}`);
console.log('Restart SillyTavern to load the plugin.');
