/**
 * scripts/e2e/support/harness.ts
 *
 * The pieces every pipeline end-to-end scenario needs: a runner for the **real**
 * CLIs (separate processes, exactly as the workflows invoke them), a `git` runner,
 * assertions that report instead of throwing past the test runner, and a
 * dependency-free PNG encoder.
 *
 * Why a hand-written encoder: `screenshotCollector` parses the PNG signature and
 * the IHDR header and refuses anything under 800 px wide, so a fake screenshot has
 * to be a *real* PNG of a *real* size. Four bytes of mime-type guesswork would test
 * nothing and pass.
 *
 * Nothing here is imported by the extension or by `src/discussionBot/**`.
 */

import { spawn, spawnSync } from 'child_process';
import * as path from 'path';
import * as zlib from 'zlib';

/** The extension repository this suite lives in (the CLIs are run from here). */
export const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

/** What a command printed. */
export interface CommandResult {
    code: number;
    stdout: string;
    stderr: string;
}

/** Environment overrides; `undefined` **unsets** the variable for the child. */
export type CliEnv = Record<string, string | undefined>;

/** `tsx`'s CLI entry, so a scenario runs the same TypeScript the workflows do. */
export function tsxEntry(): string {
    const manifest = require.resolve('tsx/package.json');
    return path.join(path.dirname(manifest), 'dist', 'cli.mjs');
}

/** `git` in a directory, with no shell (a path with spaces must survive). */
export function git(directory: string, args: readonly string[]): CommandResult {
    const result = spawnSync('git', [...args], { cwd: directory, encoding: 'utf8' });
    return {
        code: result.status ?? 1,
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? (result.error === undefined ? '' : result.error.message),
    };
}

/** `git`, asserted to succeed: repository setup has no "expected failure". */
export function gitOk(directory: string, args: readonly string[]): string {
    const result = git(directory, args);
    if (result.code !== 0) {
        throw new Error(`git ${args.join(' ')} failed in ${directory}:`
            + ` ${result.stderr.trim() || `exit ${result.code}`}`);
    }
    return result.stdout;
}

/**
 * Runs one of this repository's `scripts/discussions/*.ts` CLIs in its own process.
 *
 * **Asynchronous on purpose.** The fake GitHub of `fakeGitHub.ts` listens *in this
 * process*, so a `spawnSync` here would block the event loop that has to answer the
 * child's HTTP request — a deadlock, found by running the suite rather than by
 * reading it. `spawn` keeps both sides alive.
 *
 * The ambient `DISCUSSION_BOT_LLM_*` variables are stripped, so "zero cost by
 * default" is measured against a machine that has none — the cost guard's own
 * promise. A caller can still set them explicitly (that is a scenario of its own).
 */
export async function runCli(
    script: string,
    args: readonly string[],
    env: CliEnv = {},
): Promise<CommandResult> {
    const childEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (value === undefined) { continue; }
        if (key.startsWith('DISCUSSION_BOT_LLM_')) { continue; }
        childEnv[key] = value;
    }
    for (const [key, value] of Object.entries(env)) {
        if (value === undefined) { delete childEnv[key]; } else { childEnv[key] = value; }
    }

    // The scripts are TypeScript and are never emitted, so they run through the
    // repository's own `tsx` — the same path `npm run discussions:*` takes.
    const child = spawn(
        process.execPath,
        [tsxEntry(), path.join(REPO_ROOT, 'scripts', script), ...args],
        { cwd: REPO_ROOT, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] },
    );

    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });

    const timer = setTimeout(() => { child.kill('SIGKILL'); }, 300_000);
    const code = await new Promise<number>((resolve) => {
        child.on('error', (error: Error) => {
            stderr += error.message;
            resolve(1);
        });
        child.on('close', (exitCode: number | null) => resolve(exitCode ?? 1));
    });
    clearTimeout(timer);

    return { code, stdout, stderr };
}

// ── Assertions ───────────────────────────────────────────────────────────────

/** A failed expectation, with the diagnosis already written. */
export class E2eAssertionError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'E2eAssertionError';
    }
}

/** The condition must hold. */
export function check(condition: unknown, message: string): void {
    if (!condition) { throw new E2eAssertionError(message); }
}

/** `actual` must deep-equal `expected`. */
export function equal(what: string, actual: unknown, expected: unknown): void {
    const left = JSON.stringify(actual);
    const right = JSON.stringify(expected);
    if (left !== right) {
        throw new E2eAssertionError(`${what}: expected ${right}, got ${left}`);
    }
}

/** `haystack` must contain `needle`. */
export function contains(what: string, haystack: string, needle: string): void {
    if (!haystack.includes(needle)) {
        throw new E2eAssertionError(`${what}: expected to find ${JSON.stringify(needle)} in`
            + ` ${JSON.stringify(clip(haystack))}`);
    }
}

/** `haystack` must **not** contain `needle`. */
export function notContains(what: string, haystack: string, needle: string): void {
    if (haystack.includes(needle)) {
        throw new E2eAssertionError(`${what}: expected not to find ${JSON.stringify(needle)} in`
            + ` ${JSON.stringify(clip(haystack))}`);
    }
}

/** A CLI run must have produced `code`. Output is attached when it did not. */
export function exitCode(what: string, result: CommandResult, expected: number): void {
    if (result.code !== expected) {
        throw new E2eAssertionError(`${what}: expected exit ${expected}, got ${result.code}`
            + `\n  stdout: ${clip(result.stdout)}\n  stderr: ${clip(result.stderr)}`);
    }
}

/** Long output is trimmed in a message, so a failure stays readable. */
function clip(text: string, limit = 700): string {
    const flat = text.trim().replace(/\s+/g, ' ');
    return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

// ── The scenario runner ──────────────────────────────────────────────────────

/** One reported step. */
export interface StepResult {
    name: string;
    ok: boolean;
    ms: number;
    error?: string;
}

const RUN: StepResult[] = [];

/** A section header, so the output reads as the phases it guards. */
export function heading(title: string): void {
    console.log(`\n${title}`);
}

/**
 * Runs one scenario. A failure is **reported and recorded**, never rethrown, so a
 * broken phase does not hide the state of the phases after it.
 */
export async function step(name: string, body: () => void | Promise<void>): Promise<boolean> {
    const startedAt = Date.now();
    try {
        await body();
        RUN.push({ name, ok: true, ms: Date.now() - startedAt });
        console.log(`  \u2713 ${name}`);
        return true;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        RUN.push({ name, ok: false, ms: Date.now() - startedAt, error: message });
        console.log(`  \u2717 ${name}`);
        for (const line of message.split('\n')) { console.log(`      ${line}`); }
        return false;
    }
}

/** Prints the summary and returns the process exit code. */
export function report(title: string): number {
    const failed = RUN.filter((entry) => !entry.ok);
    const passed = RUN.length - failed.length;
    const seconds = (RUN.reduce((total, entry) => total + entry.ms, 0) / 1000).toFixed(1);
    console.log(`\n${'-'.repeat(72)}`);
    if (failed.length === 0) {
        console.log(`${title}: ${passed} scenario(s) passed in ${seconds}s`);
        return 0;
    }
    console.log(`${title}: ${passed} passed, ${failed.length} FAILED`);
    for (const entry of failed) {
        console.log(`  \u2717 ${entry.name}`);
        for (const line of (entry.error ?? '').split('\n')) { console.log(`      ${line}`); }
    }
    return 1;
}

// ── A real PNG, without a dependency ─────────────────────────────────────────

const CRC_TABLE = ((): Int32Array => {
    const table = new Int32Array(256);
    for (let index = 0; index < 256; index++) {
        let value = index;
        for (let bit = 0; bit < 8; bit++) {
            value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
        }
        table[index] = value;
    }
    return table;
})();

function crc32(buffer: Buffer): number {
    let crc = 0xffffffff;
    for (const byte of buffer) {
        crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

/** One PNG chunk: length, type, data, CRC. */
function chunk(type: string, data: Buffer): Buffer {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([length, body, crc]);
}

/**
 * A truecolour PNG of the requested size.
 *
 * 1600×1000 is what the gate's Xvfb screen produces; it sits well above the
 * collector's 800 px floor and far below its 2 MB ceiling, because a flat fill
 * compresses to a few hundred bytes.
 */
export function makePng(width = 1600, height = 1000): Buffer {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header[8] = 8; // bit depth
    header[9] = 2; // colour type: truecolour
    header[10] = 0; // deflate
    header[11] = 0; // adaptive filtering
    header[12] = 0; // no interlace

    const row = Buffer.alloc(1 + width * 3);
    for (let column = 0; column < width; column++) {
        row[1 + column * 3] = 24;
        row[2 + column * 3] = 62;
        row[3 + column * 3] = 96;
    }
    const pixels = Buffer.concat(Array.from({ length: height }, () => row));

    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', header),
        chunk('IDAT', zlib.deflateSync(pixels)),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}
