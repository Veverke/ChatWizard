#!/usr/bin/env node
/**
 * scripts/run-tests.mjs
 *
 * Runs a test command (`npm test` by default) under a hard wall-clock budget and
 * dumps diagnostics instead of hanging forever.
 *
 * Why this exists: a wedged VS Code test host never exits. `vscode-test` simply
 * waits for a test runner that never reports, and GitHub's default job timeout
 * is 6 hours. The 1.8.3 release did exactly that on macOS: the "Run tests" step
 * sat silent for 25 minutes (cancelled by hand) and again for 15+ minutes on the
 * retry, its last line being a VS Code workbench log entry
 * (`[AccountPolicyGate] apply: state=inactive, …`). The extension host had been
 * spawned but had not started the suites, so no test output ever appeared and
 * nothing told us why.
 *
 * The default budget is deliberately generous — the full e2e + unit run takes
 * ~2 minutes on CI — so it only fires on a real wedge.
 *
 * Usage:
 *   node scripts/run-tests.mjs                                     # npm test, 25 min
 *   node scripts/run-tests.mjs --timeout-minutes 40                # custom budget
 *   node scripts/run-tests.mjs -- npm run test:integration         # other command
 *   node scripts/run-tests.mjs -- npm test -- --label unit         # args passthrough
 *
 * Environment:
 *   CW_TEST_TIMEOUT_MINUTES   default budget when --timeout-minutes is absent
 *
 * Exit code: 0 when the command exits 0, 1 on timeout, otherwise the child's
 * exit code (or 1 when the child died from a signal).
 */

import { spawn, execFileSync } from 'child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { dirname, join, relative, resolve } from 'path';
import { fileURLToPath } from 'url';
import { platform, release } from 'os';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

const DEFAULT_TIMEOUT_MINUTES = 25;
/** Lines of each VS Code log printed when the budget is exhausted. */
const LOG_TAIL_LINES = 40;
/** Lines of the process table printed when the budget is exhausted. */
const PS_MAX_LINES = 40;

// ── Parse args ───────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
let timeoutMinutes = parseFloat(process.env['CW_TEST_TIMEOUT_MINUTES'] ?? '');
if (!Number.isFinite(timeoutMinutes) || timeoutMinutes <= 0) {
    timeoutMinutes = DEFAULT_TIMEOUT_MINUTES;
}

let command = ['npm', 'test'];
const separator = argv.indexOf('--');
const ownArgs = separator === -1 ? argv : argv.slice(0, separator);
if (separator !== -1 && separator + 1 < argv.length) {
    command = argv.slice(separator + 1);
}

for (let i = 0; i < ownArgs.length; i++) {
    const arg = ownArgs[i];
    if (arg === '--timeout-minutes') {
        const value = parseFloat(ownArgs[++i] ?? '');
        if (!Number.isFinite(value) || value <= 0) {
            console.error('[run-tests] --timeout-minutes needs a positive number of minutes');
            process.exit(2);
        }
        timeoutMinutes = value;
    } else if (arg === '--help' || arg === '-h') {
        console.log('Usage: node scripts/run-tests.mjs [--timeout-minutes N] [-- command args...]');
        process.exit(0);
    } else {
        console.error(`[run-tests] Unknown option: ${arg}`);
        process.exit(2);
    }
}

const budgetMs = Math.round(timeoutMinutes * 60_000);
const printable = command.join(' ');

console.log(`[run-tests] ${printable}`);
console.log(`[run-tests] budget: ${timeoutMinutes} min | node ${process.version} | ${platform()} ${release()}`);

// ── Spawn ────────────────────────────────────────────────────────────────────
// `detached` puts the child in its own process group on POSIX so that a timeout
// can take the whole tree down (npm → vscode-test → Code → Code Helper …)
// instead of orphaning the Electron processes. On Windows we use taskkill /T.

// A single command string (instead of command + argv with `shell: true`) so
// Node does not emit its DEP0190 "args are concatenated, not escaped" warning
// into the CI log for every run.
const child = spawn(printable, {
    cwd: ROOT,
    stdio: 'inherit',
    shell: true,
    detached: platform() !== 'win32',
});

let timedOut = false;
let settled = false;

const timer = setTimeout(() => {
    timedOut = true;
    console.error('');
    console.error('='.repeat(78));
    console.error(`[run-tests] TIMEOUT — ${printable} was still running after ${timeoutMinutes} min.`);
    console.error('[run-tests] A VS Code test host that never reports back looks exactly like this:');
    console.error('[run-tests] the window stays open, the runner waits, and no test output appears.');
    console.error('='.repeat(78));
    dumpDiagnostics();
    killTree(child.pid);
    // Give the tree a moment to die so the log tails above are complete.
    setTimeout(() => finish(1), 3000);
}, budgetMs);

function finish(code) {
    if (settled) { return; }
    settled = true;
    clearTimeout(timer);
    process.exit(code);
}

child.on('error', (err) => {
    console.error(`[run-tests] Failed to start "${printable}": ${err.message}`);
    finish(1);
});

child.on('exit', (code, signal) => {
    if (timedOut) {
        // The timeout handler is already finishing the run.
        return;
    }
    if (signal) {
        console.error(`[run-tests] "${printable}" was terminated by signal ${signal}`);
        finish(1);
    }
    finish(code ?? 1);
});

// ── Helpers ──────────────────────────────────────────────────────────────────

function killTree(pid) {
    if (!pid) { return; }
    try {
        if (platform() === 'win32') {
            execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
        } else {
            // Negative pid → the detached child's whole process group.
            process.kill(-pid, 'SIGKILL');
        }
        console.error(`[run-tests] Killed process group ${pid}`);
    } catch (err) {
        console.error(`[run-tests] Could not kill process group ${pid}: ${err.message}`);
    }
}

function dumpDiagnostics() {
    console.error('');
    console.error('[run-tests] --- environment ---');
    console.error(`  VSCODE_VERSION=${process.env['VSCODE_VERSION'] ?? '(unset)'}`);
    console.error(`  cwd=${ROOT}`);

    console.error('');
    console.error('[run-tests] --- processes (Code / Electron / node / xvfb) ---');
    for (const line of processTable()) {
        console.error(`  ${line}`);
    }

    const logs = recentVSCodeLogs();
    console.error('');
    if (logs.length === 0) {
        console.error('[run-tests] --- VS Code logs: none found under .vscode-test (the host died before writing them) ---');
        return;
    }
    for (const logFile of logs) {
        console.error('');
        console.error(`[run-tests] --- ${relative(ROOT, logFile)} (last ${LOG_TAIL_LINES} lines) ---`);
        for (const line of tailFile(logFile, LOG_TAIL_LINES)) {
            console.error(`  ${line}`);
        }
    }
}

function processTable() {
    const interesting = /Code|Electron|node|vscode-test|xvfb/i;
    try {
        if (platform() === 'win32') {
            const out = execFileSync('tasklist', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
            return out.split(/\r?\n/).filter((line) => /Code|Electron|node/i.test(line)).slice(0, PS_MAX_LINES);
        }
        const out = execFileSync('ps', ['-Ao', 'pid,ppid,etime,command'], { encoding: 'utf8' });
        const rows = out.split('\n').filter((line) => interesting.test(line));
        return rows.length > PS_MAX_LINES ? rows.slice(0, PS_MAX_LINES) : rows;
    } catch (err) {
        return [`(process table unavailable: ${err.message})`];
    }
}

/** Most useful first: the wedge is visible in the main/renderer/exthost logs. */
const LOG_PREFERENCE = ['main.log', 'renderer.log', 'exthost.log', 'sharedprocess.log', 'agenthost.log'];

/**
 * The preferred logs of the newest VS Code log session (each test run gets its
 * own `<logs>/<timestamp>/` folder; mixing sessions would print yesterday's
 * clean run next to today's wedge).
 */
function recentVSCodeLogs() {
    const logsDir = join(ROOT, '.vscode-test', 'user-data', 'logs');
    if (!existsSync(logsDir)) { return []; }

    let sessions;
    try {
        sessions = readdirSync(logsDir, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => join(logsDir, entry.name))
            .map((dir) => ({ dir, mtime: dirMtime(dir) }))
            .sort((a, b) => b.mtime - a.mtime);
    } catch {
        return [];
    }

    for (const session of sessions) {
        const picked = pickLogs(walkLogs(session.dir));
        if (picked.length > 0) { return picked; }
    }
    return pickLogs(walkLogs(logsDir));
}

function dirMtime(dir) {
    let newest = 0;
    for (const file of walkLogs(dir)) {
        newest = Math.max(newest, file.mtime);
    }
    return newest;
}

function walkLogs(dir) {
    const found = [];
    const walk = (current) => {
        for (const entry of readdirSync(current, { withFileTypes: true })) {
            const full = join(current, entry.name);
            if (entry.isDirectory()) {
                walk(full);
            } else if (/\.log$/i.test(entry.name)) {
                try {
                    found.push({ full, name: entry.name.toLowerCase(), mtime: statSync(full).mtimeMs });
                } catch { /* log rotated away mid-scan */ }
            }
        }
    };
    try {
        walk(dir);
    } catch {
        return [];
    }
    return found;
}

function pickLogs(files) {
    const rank = (name) => {
        const index = LOG_PREFERENCE.indexOf(name);
        return index === -1 ? LOG_PREFERENCE.length : index;
    };
    return files
        .sort((a, b) => (rank(a.name) - rank(b.name)) || (b.mtime - a.mtime))
        .slice(0, 4)
        .map((entry) => entry.full);
}

function tailFile(file, lines) {
    try {
        const content = readFileSync(file, 'utf8');
        const rows = content.split(/\r?\n/);
        return rows.slice(Math.max(0, rows.length - lines - 1));
    } catch (err) {
        return [`(could not read: ${err.message})`];
    }
}
