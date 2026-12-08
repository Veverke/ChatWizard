// src/discussionBot/screenCapture.ts
//
// Phase 3 — host adapter #2: the OS-level screen grab.
//
// ⚠️ HOST-SPECIFIC. This is one of only two files in `src/discussionBot/**`
// allowed to reference `process.platform` or to spawn a process (the other is
// `scenarioGate.ts`). That two-file boundary is exactly what the roadmap's
// Stage 2 extraction rests on: a `packages/discussion-engine` keeps the pure
// modules and takes a per-repository adapter for this one.
//
// Why an OS grab at all: ChatWizard has no browser, no DOM harness and no
// page-screenshot API — "E2E" here means `@vscode/test-electron` driving a real
// VS Code window. The only way to obtain a *real* screenshot of that window is
// to grab the screen while the scenario holds the UI in the wanted state. Crude,
// but real — which is the entire point of the mandatory-demo rule.
//
// `buildCommand` is pure (the platform is an argument), so the per-OS logic is
// unit-testable with no display and no spawn. `capture` is the thin part that
// runs it.
//
// This module also owns the single spawn implementation (`spawnCommand`) used by
// both host adapters: one place for streaming output, the timeout and the
// "the tool is not installed" diagnosis, instead of two copies that drift.

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type { ScreenCapture, ScreenCaptureCommand } from './types';

// ── Errors ───────────────────────────────────────────────────────────────────

/**
 * Raised when a screen grab cannot be taken.
 *
 * Every message names the tool and what to install, because a silent empty
 * screenshot directory would let an article publish with no proof behind it.
 */
export class ScreenCaptureError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ScreenCaptureError';
    }
}

// ── Tail buffer ──────────────────────────────────────────────────────────────

/**
 * How many characters of a child process' output are kept for diagnostics.
 * A full E2E run prints thousands of lines; a failure report needs the end.
 */
export const MAX_TAIL_CHARS = 8000;

/**
 * Keeps only the last `limit` characters of a stream.
 *
 * A unit test can assert the truncation directly, which is why it is exported
 * rather than hidden inside `spawnCommand`.
 */
export class TailBuffer {
    private text = '';

    constructor(private readonly limit: number = MAX_TAIL_CHARS) { }

    push(chunk: string): void {
        if (chunk === '') { return; }
        const combined = this.text + chunk;
        this.text = combined.length > this.limit ? combined.slice(combined.length - this.limit) : combined;
    }

    toString(): string {
        return this.text;
    }
}

// ── Command runner ───────────────────────────────────────────────────────────

/** What running one external command produced. */
export interface CommandResult {
    /** Exit code, or `null` when the process never started or was signalled. */
    code: number | null;
    signal: NodeJS.Signals | null;
    /** True when the runner killed the process at `timeoutMs`. */
    timedOut: boolean;
    /** True when the executable itself does not exist (`ENOENT`). */
    missingExecutable: boolean;
    /** Tail of stdout, for diagnostics. */
    stdout: string;
    /** Tail of stderr, for diagnostics. */
    stderr: string;
}

/** Options for a {@link CommandRunner}. */
export interface CommandOptions {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    /** Wall-clock limit; the process is killed when it is exceeded. */
    timeoutMs?: number;
    /** Called for every complete output line, so a CLI can stream progress. */
    onLine?: (stream: 'stdout' | 'stderr', line: string) => void;
}

/**
 * Runs an external command.
 *
 * The seam that keeps `capture` and the E2E gate unit-testable: no test ever
 * spawns anything, a test passes its own runner instead.
 */
export type CommandRunner = (
    command: ScreenCaptureCommand,
    options?: CommandOptions,
) => Promise<CommandResult>;

/** Default process timeout: generous, because `vscode-test` may download VS Code. */
export const DEFAULT_COMMAND_TIMEOUT_MS = 10 * 60 * 1000;

/** Grace period between `SIGTERM` and `SIGKILL` when a process will not stop. */
const KILL_GRACE_MS = 5000;

/** One complete-line splitter, so `onLine` never sees half a line. */
function createLineFeeder(
    onLine: CommandOptions['onLine'],
    stream: 'stdout' | 'stderr',
): (chunk: string) => void {
    let carry = '';
    return (chunk: string) => {
        if (onLine === undefined) { return; }
        const lines = (carry + chunk).split(/\r?\n/);
        carry = lines.pop() ?? '';
        for (const line of lines) { onLine(stream, line); }
    };
}

/**
 * The only place in the engine that spawns a process.
 *
 * `spawn` (never `execSync`): the output of a scenario is long and must not be
 * buffered into a string that can exhaust memory, and the caller needs the
 * process handle to enforce the timeout.
 */
export const spawnCommand: CommandRunner = (command, options = {}) => new Promise<CommandResult>((resolve) => {
    const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    const stdout = new TailBuffer();
    const stderr = new TailBuffer();

    let timedOut = false;
    let missingExecutable = false;
    let settled = false;
    let timeout: NodeJS.Timeout | undefined;
    let killTimeout: NodeJS.Timeout | undefined;

    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (settled) { return; }
        settled = true;
        if (timeout !== undefined) { clearTimeout(timeout); }
        if (killTimeout !== undefined) { clearTimeout(killTimeout); }
        resolve({
            code,
            signal,
            timedOut,
            missingExecutable,
            stdout: stdout.toString(),
            stderr: stderr.toString(),
        });
    };

    let child;
    try {
        child = spawn(command.cmd, command.args, {
            cwd: options.cwd,
            env: options.env ?? process.env,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
        });
    } catch (error) {
        // Some spawn failures are thrown synchronously (bad cwd, invalid args).
        missingExecutable = (error as NodeJS.ErrnoException).code === 'ENOENT';
        stderr.push(`\n${(error as Error).message}\n`);
        finish(null, null);
        return;
    }

    const feedStdout = createLineFeeder(options.onLine, 'stdout');
    const feedStderr = createLineFeeder(options.onLine, 'stderr');

    child.stdout?.on('data', (chunk: Buffer | string) => {
        const text = chunk.toString();
        stdout.push(text);
        feedStdout(text);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
        const text = chunk.toString();
        stderr.push(text);
        feedStderr(text);
    });

    child.on('error', (error: Error) => {
        missingExecutable = missingExecutable || (error as NodeJS.ErrnoException).code === 'ENOENT';
        stderr.push(`\n${error.message}\n`);
        finish(null, null);
    });
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => finish(code, signal));

    timeout = setTimeout(() => {
        timedOut = true;
        try {
            child.kill();
        } catch { /* already gone: `close` still resolves the promise */ }
        killTimeout = setTimeout(() => {
            try {
                child.kill('SIGKILL');
            } catch { /* best effort */ }
        }, KILL_GRACE_MS);
    }, timeoutMs);
});

// ── Per-platform commands ────────────────────────────────────────────────────

/**
 * The Xvfb geometry the gate asks for, and the minimum the asset collector will
 * accept. `xvfb-run`'s 640×480 default would silently produce unusable images,
 * which is why the geometry is passed explicitly wherever a display is created.
 */
export const XVFB_SCREEN = '-screen 0 1600x1000x24';

/** How long a single screen grab may take. */
export const CAPTURE_TIMEOUT_MS = 30_000;

/** Escapes a path for a PowerShell single-quoted string literal. */
function powershellLiteral(value: string): string {
    return `'${value.replace(/'/g, "''")}'`;
}

/**
 * The PowerShell script that grabs the primary screen on Windows.
 *
 * `System.Windows.Forms.Screen` + `System.Drawing.Bitmap.CopyFromScreen` need no
 * extra tooling, which is the whole reason Windows has no dependency here.
 * Multi-monitor support and window-only crops are open design questions (work
 * plan, Open Design Questions #5); the primary screen is the v1 answer.
 */
function windowsCaptureScript(outPath: string): string {
    return [
        'Add-Type -AssemblyName System.Windows.Forms',
        'Add-Type -AssemblyName System.Drawing',
        '$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds',
        '$bitmap = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)',
        '$graphics = [System.Drawing.Graphics]::FromImage($bitmap)',
        '$graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)',
        `$bitmap.Save(${powershellLiteral(outPath)}, [System.Drawing.Imaging.ImageFormat]::Png)`,
        '$graphics.Dispose()',
        '$bitmap.Dispose()',
    ].join('; ');
}

/**
 * The command that grabs the whole screen into `outPath`, for one platform.
 *
 * Pure: the platform is an argument, so every branch is unit-tested without a
 * display. Two deliberate details:
 *
 * 1. **No `xvfb-run` on Linux here.** The gate already runs `vscode-test` inside
 *    Xvfb, so the scenario inherits `DISPLAY`; wrapping the grab in a second
 *    Xvfb would create an empty display and capture a blank image.
 * 2. **`-window root` on Linux**, because that is the surface Xvfb renders the
 *    VS Code window into. A window-id grab (`-window <id>`) is a future
 *    refinement, listed but not implemented here.
 *
 * @throws {ScreenCaptureError} for an unsupported platform.
 */
export function buildCommand(platform: NodeJS.Platform, outPath: string): ScreenCaptureCommand {
    switch (platform) {
        case 'linux':
            // ImageMagick; the generate workflow installs `imagemagick`.
            return { cmd: 'import', args: ['-window', 'root', outPath] };
        case 'darwin':
            // `-x` silences the shutter sound, `-o` drops the window shadow.
            return { cmd: 'screencapture', args: ['-x', '-o', outPath] };
        case 'win32':
            return {
                cmd: 'powershell',
                args: ['-NoProfile', '-NonInteractive', '-Command', windowsCaptureScript(outPath)],
            };
        default:
            throw new ScreenCaptureError(
                `screen capture is not implemented for platform "${platform}"`
                    + ' (supported: linux, darwin, win32)',
            );
    }
}

/** What to tell a reader whose platform tool is missing. */
export function missingToolMessage(platform: NodeJS.Platform): string {
    switch (platform) {
        case 'linux':
            return 'screen capture needs ImageMagick: install it with'
                + ' "sudo apt-get install -y imagemagick" (the generate workflow already does)';
        case 'darwin':
            return 'screen capture needs the macOS "screencapture" tool, which ships with macOS;'
                + ' check that /usr/sbin is on PATH';
        case 'win32':
            return 'screen capture needs PowerShell on PATH (it ships with Windows);'
                + ' check that powershell.exe is reachable';
        default:
            return `screen capture is not implemented for platform "${platform}"`;
    }
}

// ── The adapter ──────────────────────────────────────────────────────────────

/** Options for {@link createScreenCapture}. */
export interface ScreenCaptureOptions {
    /** Platform to capture on; defaults to `process.platform`. */
    platform?: NodeJS.Platform;
    /** Command runner to use; defaults to {@link spawnCommand}. */
    run?: CommandRunner;
    /** Wall-clock limit for one grab; defaults to {@link CAPTURE_TIMEOUT_MS}. */
    timeoutMs?: number;
}

/**
 * Builds the {@link ScreenCapture} adapter the scenario helper calls.
 *
 * A stale file from a previous run is removed first, so "the file exists" can
 * only mean "this grab wrote it" — otherwise a failed capture would be reported
 * as a success and the article would ship an image from an older build.
 */
export function createScreenCapture(options: ScreenCaptureOptions = {}): ScreenCapture {
    const platform = options.platform ?? process.platform;
    const run = options.run ?? spawnCommand;
    const timeoutMs = options.timeoutMs ?? CAPTURE_TIMEOUT_MS;

    return {
        buildCommand,

        async capture(outPath: string): Promise<void> {
            fs.mkdirSync(path.dirname(outPath), { recursive: true });
            fs.rmSync(outPath, { force: true });

            const command = buildCommand(platform, outPath);
            const result = await run(command, { timeoutMs });

            if (result.missingExecutable) {
                throw new ScreenCaptureError(
                    `screen capture failed: ${command.cmd} could not be started — ${missingToolMessage(platform)}`,
                );
            }
            if (result.timedOut) {
                throw new ScreenCaptureError(
                    `screen capture failed: ${command.cmd} did not finish within ${timeoutMs} ms`,
                );
            }
            if (result.code !== 0) {
                const tail = result.stderr.trim().split('\n').slice(-5).join(' ');
                throw new ScreenCaptureError(
                    `screen capture failed: ${command.cmd} exited with code ${String(result.code)}`
                        + `${tail === '' ? '' : `: ${tail}`}`,
                );
            }
            if (!fs.existsSync(outPath)) {
                throw new ScreenCaptureError(
                    `screen capture failed: ${command.cmd} wrote no file to ${outPath}`,
                );
            }
            if (fs.statSync(outPath).size === 0) {
                throw new ScreenCaptureError(`screen capture failed: ${outPath} is empty`);
            }
        },
    };
}
