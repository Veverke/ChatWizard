/**
 * scripts/lib/vscodeExecutable.mjs
 *
 * Locates the VS Code build that `vscode-test` already downloaded into
 * `.vscode-test/`, because that binary is also the best Node runtime for this
 * repository: `better-sqlite3` is compiled for Electron's ABI, and
 * `ELECTRON_RUN_AS_NODE=1` turns the same executable into a plain Node process
 * with a matching ABI — no second toolchain, no second copy of the native module
 * and no rebuild when switching between the fast and the host tier.
 *
 * When nothing has been downloaded yet, `@vscode/test-electron` fetches it into
 * the same cache directory (honouring `VSCODE_VERSION`, default `stable`).
 */

import * as fs from 'fs';
import * as path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);

/** Platform token used by `@vscode/test-electron` for the download folder name. */
export function vscodePlatform() {
    if (process.platform === 'win32') {
        return process.arch === 'arm64' ? 'win32-arm64-archive' : 'win32-x64-archive';
    }
    if (process.platform === 'darwin') {
        return process.arch === 'arm64' ? 'darwin-arm64' : 'darwin';
    }
    if (process.arch === 'arm64') { return 'linux-arm64'; }
    if (process.arch === 'arm') { return 'linux-armhf'; }
    return 'linux-x64';
}

/** File name of the Electron executable inside a downloaded build. */
const EXECUTABLE_NAMES = process.platform === 'win32'
    ? ['Code.exe', 'Code - Insiders.exe']
    : process.platform === 'darwin'
        ? []
        : ['code', 'code-insiders'];

/**
 * Absolute path to a VS Code executable usable as an Electron-as-Node runtime.
 *
 * When `.vscode-test` is empty the build is downloaded into the same folder
 * `vscode-test` uses, so the host tier never downloads a second copy.
 *
 * @param {string} root Repository root (holds `.vscode-test`).
 * @returns {Promise<string>}
 */
export async function findVSCodeExecutable(root) {
    const cacheDir = path.join(root, '.vscode-test');
    const wanted = process.env['VSCODE_VERSION'] ?? 'stable';
    const found = findInCache(cacheDir, wanted);
    if (found) { return found; }

    const { downloadAndUnzipVSCode } = require('@vscode/test-electron');
    const downloaded = await downloadAndUnzipVSCode({
        version: wanted,
        platform: vscodePlatform(),
        cachePath: cacheDir,
    });

    if (!downloaded || !fs.existsSync(downloaded)) {
        throw new Error(`could not find a VS Code executable under ${cacheDir}`);
    }
    return downloaded;
}

/**
 * Newest (or requested) download under `.vscode-test`, searched for its executable.
 * @returns {string | undefined}
 */
function findInCache(cacheDir, wanted) {
    const prefix = `vscode-${vscodePlatform()}-`;
    const candidates = readDirs(cacheDir)
        .filter((name) => name.startsWith(prefix))
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));

    // An explicit version/insiders request wins; "stable" just takes the newest.
    const ordered = wanted === 'stable'
        ? candidates
        : [
            ...candidates.filter((name) => name === `${prefix}${wanted}`),
            ...candidates.filter((name) => name !== `${prefix}${wanted}`),
        ];

    for (const name of ordered) {
        const executable = findExecutable(path.join(cacheDir, name));
        if (executable) { return executable; }
    }
    return undefined;
}

function findExecutable(dir, depth = 0) {
    for (const entry of readEntries(dir)) {
        const full = path.join(dir, entry.name);

        if (entry.isFile() && EXECUTABLE_NAMES.includes(entry.name)) { return full; }
        if (entry.isDirectory() && depth < 2) {
            const nested = findExecutable(full, depth + 1);
            if (nested) { return nested; }
        }
        // macOS: `Visual Studio Code.app/Contents/MacOS/Electron`
        if (entry.isDirectory() && entry.name.endsWith('.app') && depth < 2) {
            const binary = path.join(full, 'Contents', 'MacOS', 'Electron');
            if (fs.existsSync(binary)) { return binary; }
        }
    }
    return undefined;
}

function readDir(dir) {
    try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

function readEntries(dir) {
    return readDir(dir).filter((entry) => entry.name !== 'node_modules');
}

function readDirs(dir) {
    return readDir(dir).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}
