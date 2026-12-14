#!/usr/bin/env node
/**
 * scripts/host-tests.mjs
 *
 * Runs the tests that genuinely need the VS Code extension host — the ones whose
 * require graph reaches `vscode` (see `scripts/lib/testTiers.mjs`) — in **one**
 * `vscode-test` launch.
 *
 * Why this exists:
 *   • `npm test` boots VS Code once per label (unit, e2e). Booting the host is
 *     ~9s before a single test runs, and the host also activates the extension,
 *     which scans chat history and starts watchers.
 *   • The host-bound files are scattered across `test/unit` and `test/e2e`, so
 *     they cannot be selected with a glob. `--run` (which the CLI does support)
 *     takes the exact list this script computes.
 *
 * Usage:
 *   node scripts/host-tests.mjs                 # every host-tier file
 *   node scripts/host-tests.mjs --list
 *   node scripts/host-tests.mjs --changed
 *   node scripts/host-tests.mjs -- --grep "tree view"
 */

import { spawn, execFileSync } from 'child_process';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { classifyTests, filterToChanged, SEPARATE_SUITES } from './lib/testTiers.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
    const options = { listOnly: false, changed: null, extra: [] };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--list') { options.listOnly = true; }
        else if (arg === '--changed') {
            options.changed = argv[i + 1] && !argv[i + 1].startsWith('-') ? argv[++i] : 'HEAD';
        }
        else if (arg === '--') { options.extra = argv.slice(i + 1); i = argv.length; }
        else { options.extra.push(arg); }
    }
    return options;
}

function gitChangedFiles(ref) {
    const run = (args) => execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' });
    return [
        ...run(['diff', '--name-only', ref]).split(/\r?\n/),
        ...run(['ls-files', '--others', '--exclude-standard']).split(/\r?\n/),
    ].filter(Boolean);
}

function main() {
    const options = parseArgs(process.argv.slice(2));
    const classified = classifyTests({ root: REPO_ROOT });
    let host = classified
        .filter((test) => test.tier === 'host')
        .filter((test) => !SEPARATE_SUITES.has(path.basename(test.file)));

    if (options.changed) {
        host = filterToChanged(host, gitChangedFiles(options.changed), REPO_ROOT);
        console.log(`[host-tests] ${host.length} host-tier file(s) affected by the change`);
    }

    if (options.listOnly) {
        for (const test of host) {
            console.log(path.relative(REPO_ROOT, test.file).replace(/\\/g, '/'));
        }
        return 0;
    }

    if (host.length === 0) {
        console.log('[host-tests] nothing to run.');
        return 0;
    }

    const bin = path.join(REPO_ROOT, 'node_modules', '@vscode', 'test-cli', 'out', 'bin.mjs');
    const args = [
        bin,
        '--label', 'host',
        '--run', ...host.map((test) => path.relative(REPO_ROOT, test.file)),
        ...options.extra,
    ];

    console.log(`[host-tests] ${host.length} file(s) in one extension host`);
    const separate = classified.filter((test) => SEPARATE_SUITES.has(path.basename(test.file)));
    if (separate.length > 0) {
        console.log(`[host-tests] skipped ${separate.length} separate suite(s): ` +
            `${separate.map((test) => path.basename(test.file)).join(', ')} ` +
            `(own command: npm run test:perf)`);
    }
    const child = spawn(process.execPath, args, { cwd: REPO_ROOT, stdio: 'inherit' });
    child.on('exit', (code, signal) => process.exit(signal ? 1 : (code ?? 1)));
    return undefined;
}

const code = main();
if (code !== undefined) { process.exit(code); }
