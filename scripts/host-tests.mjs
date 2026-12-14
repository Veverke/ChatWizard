#!/usr/bin/env node
/**
 * scripts/host-tests.mjs
 *
 * Runs the tests that genuinely need the VS Code extension host â€” the ones whose
 * require graph reaches `vscode` (see `scripts/lib/testTiers.mjs`).
 *
 * Why this exists:
 *   â€¢ `npm test` boots VS Code once per label (unit, e2e). Booting the host is
 *     ~9s before a single test runs, and the host also activates the extension,
 *     which scans chat history and starts watchers.
 *   â€¢ The host-bound files are scattered across `test/unit` and `test/e2e`, so
 *     they cannot be selected with a glob. `--run` (which the CLI does support)
 *     takes the exact list this script computes.
 *   â€¢ The tier is CPU-bound (>15 min on the reference machine), not boot-bound,
 *     so the one lever is **parallelism**: `--shards N` runs N extension hosts
 *     concurrently, each with its own `--user-data-dir` (the runner refuses to
 *     share a profile). See `docs/testing.md` Â§6, follow-up 1.
 *
 * Usage:
 *   node scripts/host-tests.mjs                    # every host-tier file, one boot
 *   node scripts/host-tests.mjs --shards 3         # 3 concurrent boots (~15 min â†’ ~5â€“6 min)
 *   node scripts/host-tests.mjs --shard 2/3        # one shard (CI legs, debugging)
 *   node scripts/host-tests.mjs --file tree        # only files matching "tree" (fast inner loop)
 *   node scripts/host-tests.mjs --changed          # only what HEAD can affect
 *   node scripts/host-tests.mjs --list
 *   node scripts/host-tests.mjs -- --grep "tree view"
 */

import { spawn, execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { classifyTests, filterToChanged, SEPARATE_SUITES } from './lib/testTiers.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
    const options = { listOnly: false, changed: null, shard: null, shards: null, files: [], extra: [] };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--list') { options.listOnly = true; }
        else if (arg === '--changed') {
            options.changed = argv[i + 1] && !argv[i + 1].startsWith('-') ? argv[++i] : 'HEAD';
        }
        else if (arg === '--shard') { options.shard = argv[++i]; }
        else if (arg === '--shards') { options.shards = Number(argv[++i]); }
        else if (arg === '--file') { options.files.push(argv[++i]); }
        else if (arg === '--') { options.extra = argv.slice(i + 1); i = argv.length; }
        else { options.extra.push(arg); }
    }
    // `CW_HOST_SHARD=i/N` is the CI-friendly form of `--shard`.
    if (!options.shard && process.env.CW_HOST_SHARD) { options.shard = process.env.CW_HOST_SHARD; }
    return options;
}

/** Parse `i/N` (1-based) into `{ index, total }`. */
function parseShard(value) {
    const match = /^(\d+)\/(\d+)$/.exec(String(value ?? '').trim());
    if (!match) {
        throw new Error(`--shard expects i/N (1-based), got "${value}"`);
    }
    const index = Number(match[1]);
    const total = Number(match[2]);
    if (index < 1 || total < 1 || index > total) {
        throw new Error(`--shard expects 1 <= i <= N, got "${value}"`);
    }
    return { index, total };
}

function gitChangedFiles(ref) {
    const run = (args) => execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' });
    return [
        ...run(['diff', '--name-only', ref]).split(/\r?\n/),
        ...run(['ls-files', '--others', '--exclude-standard']).split(/\r?\n/),
    ].filter(Boolean);
}

/** Round-robin, so heavy suites are spread rather than clustered. */
function shardFiles(files, { index, total }) {
    return files.filter((_, position) => position % total === index - 1);
}

/** A fresh profile per concurrent run: the runner refuses to share one. */
function uniqueUserDataDir(label) {
    return path.join(os.tmpdir(), `cw-vscode-test-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
}

/** The host-tier files after every selector (changed / --file). */
function selectHostFiles(options) {
    const classified = classifyTests({ root: REPO_ROOT });
    let host = classified
        .filter((test) => test.tier === 'host')
        .filter((test) => !SEPARATE_SUITES.has(path.basename(test.file)));

    if (options.changed) {
        host = filterToChanged(host, gitChangedFiles(options.changed), REPO_ROOT);
        console.log(`[host-tests] ${host.length} host-tier file(s) affected by the change`);
    }

    if (options.files.length > 0) {
        const wanted = options.files.map((value) => value.replace(/\\/g, '/').toLowerCase());
        host = host.filter((test) => {
            const relative = path.relative(REPO_ROOT, test.file).replace(/\\/g, '/').toLowerCase();
            return wanted.some((value) => relative.includes(value));
        });
        if (host.length === 0) {
            throw new Error(`--file matched no host-tier test (looked for: ${options.files.join(', ')})`);
        }
        console.log(`[host-tests] ${host.length} host-tier file(s) match --file`);
    }

    return { host, classified };
}

/** Run one extension host with the given classified test files. */
function runHost(files, extraArgs, env = {}, stdio = 'inherit') {
    const bin = path.join(REPO_ROOT, 'node_modules', '@vscode', 'test-cli', 'out', 'bin.mjs');
    const args = [
        bin,
        '--label', 'host',
        '--run', ...files.map((entry) => path.relative(REPO_ROOT, entry.file)),
        ...extraArgs,
    ];
    return spawn(process.execPath, args, {
        cwd: REPO_ROOT,
        stdio,
        env: { ...process.env, ...env },
    });
}

/** Prefix a child's output so interleaved shard logs stay attributable. */
function prefixLines(stream, prefix, target) {
    let buffer = '';
    stream.on('data', (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) { target.write(`${prefix}${line}\n`); }
    });
    stream.on('end', () => {
        if (buffer.length > 0) { target.write(`${prefix}${buffer}\n`); }
    });
}

/** `--shards N`: N concurrent host runs, each isolated and prefixed. */
async function runShards(options) {
    const total = Number(options.shards);
    if (!Number.isInteger(total) || total < 2) {
        throw new Error('--shards expects an integer >= 2 (use plain `test:host` for one boot)');
    }

    const { host, classified } = selectHostFiles(options);
    if (host.length === 0) {
        console.log('[host-tests] nothing to run.');
        return 0;
    }

    const separate = classified.filter((test) => SEPARATE_SUITES.has(path.basename(test.file)));
    if (separate.length > 0) {
        console.log(`[host-tests] skipped ${separate.length} separate suite(s): ` +
            `${separate.map((test) => path.basename(test.file)).join(', ')} ` +
            `(own command: npm run test:perf)`);
    }

    console.log(`[host-tests] ${host.length} file(s) over ${total} concurrent extension hosts`);
    const startedAt = Date.now();
    const children = [];
    const profiles = [];

    for (let index = 1; index <= total; index++) {
        const slice = shardFiles(host, { index, total });
        if (slice.length === 0) { continue; }
        const profile = uniqueUserDataDir(`shard-${index}`);
        profiles.push(profile);
        console.log(`[host-tests] shard ${index}/${total}: ${slice.length} file(s)`);
        const child = runHost(slice, options.extra, {
            CW_TEST_USER_DATA_DIR: profile,
            CW_HOST_SHARD: `${index}/${total}`,
        }, ['ignore', 'pipe', 'pipe']);
        prefixLines(child.stdout, `[${index}/${total}] `, process.stdout);
        prefixLines(child.stderr, `[${index}/${total}] `, process.stderr);
        children.push(child);
    }

    const codes = await Promise.all(children.map((child) => new Promise((resolve) => {
        child.on('exit', (code, signal) => resolve(signal ? 1 : (code ?? 1)));
    })));

    for (const profile of profiles) {
        try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* Windows may hold handles */ }
    }

    const failed = codes.filter((code) => code !== 0).length;
    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
    console.log(`[host-tests] ${total - failed}/${total} shard(s) passed in ${seconds}s` +
        (failed > 0 ? ` â€” ${failed} failed` : ''));
    return failed === 0 ? 0 : 1;
}


/** Without `--shards`: one host boot (optionally one slice via `--shard`). */
function runSingle(options) {
    const { host, classified } = selectHostFiles(options);
    const slice = options.shard ? shardFiles(host, parseShard(options.shard)) : host;

    if (options.listOnly) {
        for (const test of slice) {
            console.log(path.relative(REPO_ROOT, test.file).replace(/\\/g, '/'));
        }
        return 0;
    }

    if (slice.length === 0) {
        console.log('[host-tests] nothing to run.');
        return 0;
    }

    console.log(`[host-tests] ${slice.length} file(s) in one extension host` +
        (options.shard ? ` (shard ${options.shard})` : ''));
    const separate = classified.filter((test) => SEPARATE_SUITES.has(path.basename(test.file)));
    if (separate.length > 0) {
        console.log(`[host-tests] skipped ${separate.length} separate suite(s): ` +
            `${separate.map((test) => path.basename(test.file)).join(', ')} ` +
            `(own command: npm run test:perf)`);
    }

    // A shard always gets its own profile, so `--shards` children and manual
    // `--shard` runs can overlap with each other and with the developer's Code.
    const profile = options.shard ? uniqueUserDataDir(`shard-${options.shard.replace('/', '-')}`) : undefined;
    const child = runHost(slice, options.extra, profile ? { CW_TEST_USER_DATA_DIR: profile } : {});
    child.on('exit', (code, signal) => {
        if (profile) {
            try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* best effort */ }
        }
        process.exit(signal ? 1 : (code ?? 1));
    });
    return undefined;
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    if (options.shards) {
        return runShards(options);
    }
    return runSingle(options);
}

main().then((code) => {
    // `exitCode` (not `exit`) so piped stdout is flushed before the process ends.
    if (code !== undefined) { process.exitCode = code; }
});

