#!/usr/bin/env node
/**
 * scripts/fast-tests.mjs
 *
 * Runs every test that does **not** need the VS Code extension host — the
 * "what did I just break?" loop — in one Node process per worker instead of one
 * Electron window per suite.
 *
 * How it works
 * ------------
 *  1. `scripts/lib/testTiers.mjs` walks the compiled require graph and keeps the
 *     files that never reach `require('vscode')`.
 *  2. Those files are handed to Mocha, which shards them across `--parallel`
 *     workers.
 *  3. Mocha runs on the **VS Code executable** with `ELECTRON_RUN_AS_NODE=1`.
 *     That matters: `better-sqlite3` in `node_modules` is built for Electron's
 *     ABI (see `scripts/rebuild-native.js`), so plain `node` cannot load it, but
 *     the already-downloaded VS Code binary can — and it starts a plain Node
 *     process, with no window, no extension activation and no profile scan.
 *
 * Usage
 * -----
 *   node scripts/fast-tests.mjs                  # everything that can run here
 *   node scripts/fast-tests.mjs --list           # print the split, run nothing
 *   node scripts/fast-tests.mjs --changed        # only what `HEAD` can affect
 *   node scripts/fast-tests.mjs --changed main   # …or another ref
 *   node scripts/fast-tests.mjs --group unit --serial
 *   node scripts/fast-tests.mjs -- --grep "cache"
 *
 * Anything after `--` is forwarded to Mocha verbatim.
 */

import { spawn, execFileSync } from 'child_process';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { classifyTests, filterToChanged, explainHostDependency } from './lib/testTiers.mjs';
import { findVSCodeExecutable } from './lib/vscodeExecutable.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ── Arguments ────────────────────────────────────────────────────────────────

function parseArgs(argv) {
    const options = {
        listOnly: false,
        group: 'all',
        jobs: Math.max(1, Math.min(os.cpus().length - 1, 8)),
        serial: false,
        changed: null,
        reporter: 'spec',
        timeout: 20000,
        mochaArgs: [],
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        switch (arg) {
            case '--list': options.listOnly = true; break;
            case '--serial': options.serial = true; break;
            case '--jobs': options.jobs = Number(argv[++i]); break;
            case '--group': options.group = argv[++i]; break;
            case '--reporter': options.reporter = argv[++i]; break;
            case '--timeout': options.timeout = Number(argv[++i]); break;
            case '--changed':
                // Optional ref: `--changed` alone means "the working tree vs HEAD".
                options.changed = argv[i + 1] && !argv[i + 1].startsWith('-') ? argv[++i] : 'HEAD';
                break;
            case '--':
                options.mochaArgs = argv.slice(i + 1);
                i = argv.length;
                break;
            default:
                options.mochaArgs.push(arg);
                break;
        }
    }

    if (!Number.isFinite(options.jobs) || options.jobs < 1) {
        throw new Error('--jobs must be a positive number');
    }
    if (!['all', 'unit', 'e2e', 'integration'].includes(options.group)) {
        throw new Error(`--group must be all, unit, e2e or integration (got "${options.group}")`);
    }
    return options;
}

function gitChangedFiles(ref) {
    const run = (args) => execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' });
    const tracked = run(['diff', '--name-only', ref]).split(/\r?\n/);
    const untracked = run(['ls-files', '--others', '--exclude-standard']).split(/\r?\n/);
    return [...tracked, ...untracked].filter(Boolean);
}


// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
    const options = parseArgs(process.argv.slice(2));
    const groups = options.group === 'all'
        ? ['unit', 'e2e', 'integration']
        : [options.group];

    const classified = classifyTests({ root: REPO_ROOT, groups });
    let runnable = classified.filter((test) => test.tier === 'node');

    if (options.changed) {
        const changed = gitChangedFiles(options.changed);
        runnable = filterToChanged(runnable, changed, REPO_ROOT);
        console.log(`[fast-tests] ${changed.length} changed file(s) vs ${options.changed} ` +
            `→ ${runnable.length} affected node-tier test file(s)`);
    }

    if (options.listOnly) {
        printSplit(classified, runnable);
        return 0;
    }

    if (runnable.length === 0) {
        console.log('[fast-tests] nothing to run.');
        return 0;
    }

    const executable = await findVSCodeExecutable(REPO_ROOT);
    const mocha = path.join(REPO_ROOT, 'node_modules', 'mocha', 'bin', 'mocha.js');
    const parallel = !options.serial && runnable.length > 1 && options.jobs > 1;

    console.log(`[fast-tests] ${runnable.length} file(s) on ${path.basename(executable)}` +
        (parallel ? `, ${options.jobs} worker(s)` : ', serial'));

    const args = [
        mocha,
        '--ui', 'tdd',
        '--reporter', options.reporter,
        '--timeout', String(options.timeout),
        ...(parallel ? ['--parallel', '--jobs', String(options.jobs)] : []),
        ...options.mochaArgs,
        ...runnable.map((test) => test.file),
    ];

    const child = spawn(executable, args, {
        cwd: REPO_ROOT,
        stdio: 'inherit',
        env: {
            ...process.env,
            // Run the VS Code binary as plain Node: same ABI as the tests expect, no window.
            ELECTRON_RUN_AS_NODE: '1',
            VSCODE_TEST_OPTIONS: undefined,
        },
    });

    child.on('exit', (code, signal) => {
        process.exit(signal ? 1 : (code ?? 1));
    });
    return undefined;
}

function printSplit(classified, runnable) {
    const node = classified.filter((test) => test.tier === 'node');
    const host = classified.filter((test) => test.tier === 'host');
    console.log(`[fast-tests] ${classified.length} test file(s): ` +
        `${node.length} node-tier, ${host.length} host-tier`);
    if (runnable.length !== node.length) {
        console.log(`[fast-tests] ${runnable.length} of them selected`);
    }
    for (const test of host) {
        const culprit = explainHostDependency(test.file);
        const relative = (file) => path.relative(REPO_ROOT, file).replace(/\\/g, '/');
        console.log(`  host  ${relative(test.file)}` +
            (culprit ? `\n          ← ${relative(culprit.module)} requires 'vscode'` : ''));
    }
}

main()
    .then((code) => { if (code !== undefined) { process.exit(code); } })
    .catch((error) => {
        console.error(`[fast-tests] ${error instanceof Error ? error.message : error}`);
        process.exit(1);
    });
