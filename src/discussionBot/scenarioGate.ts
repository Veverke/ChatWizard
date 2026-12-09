// src/discussionBot/scenarioGate.ts
//
// Phase 3 — host adapter #1: the E2E validation gate.
//
// ⚠️ HOST-SPECIFIC. Together with `screenCapture.ts` this is the only file in
// `src/discussionBot/**` allowed to reference `process.platform`, to spawn a
// process or to know a repository path. Everything else is a pure function of
// its arguments — the boundary the roadmap's Stage 2 extraction rests on.
//
// Why there is no Playwright here: `.vscode-test.mjs` defines two suites
// executed by `@vscode/test-electron` inside a *real* VS Code window. There is
// no browser, no DOM harness and no page-screenshot API, so "drive the UI" means
// `vscode.commands.executeCommand(...)` from inside a test, and "capture pixels"
// means an OS grab of that window (see `screenCapture.ts`).
//
// The gate turns the design document's most important rule into code:
//
//     a feature cannot be published unless it can be demonstrated
//
//     spec missing on disk                     → 'missing'  (blocks publishing)
//     generated vscode-test config + spawn     → 'failed'   (blocks publishing)
//     exit 0 + expected PNGs present           → 'passed'
//
// Two things are deliberate:
//
// 1. **A generated config, not a new `.vscode-test.mjs` entry.** Keeps `npm
//    test` fast and hermetic (the scenarios need a display, take tens of seconds
//    and are not hermetic) while giving the gate per-scenario `--grep` control.
// 2. **Sequential runs only** (`verifyAll`). Two VS Code instances fighting over
//    one screen would corrupt every screenshot.

import * as fs from 'fs';
import * as path from 'path';
import { ScreenCaptureError, spawnCommand, XVFB_SCREEN } from './screenCapture';
import type { CommandRunner } from './screenCapture';
import type {
    ScenarioMapping,
    ScenarioResult,
    ScenarioRunOptions,
    ScenarioStatus,
    ScreenCaptureCommand,
} from './types';

// ── Conventions ──────────────────────────────────────────────────────────────

/**
 * Where scenario specs live, relative to the repository root.
 *
 * Scenario specs are deliberately outside `.vscode-test.mjs`'s globs
 * (`out/test/e2e/*.test.js`, `out/test/e2e/mcp/**`) so `npm test` never runs one.
 */
export const SCENARIO_SPEC_DIR = 'test/e2e/discussion';

/** Directory (relative to the repository root) holding the generated config. */
export const GATE_CONFIG_DIR = 'out/test/e2e/discussion';

/** File name of the generated config; deleted after every run. */
export const GATE_CONFIG_FILE = '.cw-gate.mjs';

/** Environment variable a scenario reads to know where to write PNGs. */
export const CW_SCREENSHOT_ENV = 'CW_SCREENSHOT_DIR';

/** Compile prefix: `tsconfig.json` uses the repository root as `rootDir`. */
const COMPILE_OUT_DIR = 'out';

/** One scenario may take ten minutes; VS Code may have to start from cold. */
export const DEFAULT_SCENARIO_TIMEOUT_MS = 10 * 60 * 1000;

/** Per-test mocha timeout inside the generated config. */
export const DEFAULT_MOCHA_TIMEOUT_MS = 120_000;

/** Characters of captured stderr copied into a failure `reason`. */
export const MAX_REASON_TAIL_CHARS = 1200;

/** Default suite name inside a spec, and the gate's `--grep` target. */
export function defaultTestName(scenarioId: string): string {
    return `discussion:${scenarioId}`;
}

/** POSIX separators, so a spec path reads the same on every platform. */
function toPosix(filePath: string): string {
    return filePath.replace(/\\/g, '/');
}

/**
 * The mapping for a catalog `scenario` id.
 *
 * The convention is the whole reason discovery and the gate cannot disagree: one
 * function decides where a scenario lives and what its suite is called, and both
 * `discover.ts` (which only asks whether the spec exists) and this gate use it.
 */
export function scenarioMapping(
    scenarioId: string,
    specDir: string = SCENARIO_SPEC_DIR,
): ScenarioMapping {
    return {
        id: scenarioId,
        spec: `${toPosix(specDir)}/${scenarioId}.test.ts`,
        testName: defaultTestName(scenarioId),
    };
}

/** Absolute path of a scenario spec for a repository root. */
export function scenarioSpecPath(rootDir: string, scenarioId: string): string {
    return path.join(rootDir, ...scenarioMapping(scenarioId).spec.split('/'));
}

/**
 * Which of the named scenarios have no spec on disk.
 *
 * Only `missing` is recorded, and the spec-location convention comes from
 * `scenarioSpecPath` — so discovery (which ranks on it) and generation (which
 * preselects a topic with it) cannot disagree about where a scenario lives, and
 * neither can claim a spec is fine: an existing spec is not evidence that the
 * feature works, so the real verdict is always the gate's.
 */
export function missingScenarioStatuses(
    rootDir: string,
    scenarioIds: readonly string[],
): Record<string, ScenarioStatus> {
    const statuses: Record<string, ScenarioStatus> = {};

    for (const scenarioId of scenarioIds) {
        if (scenarioId === '' || statuses[scenarioId] !== undefined) { continue; }
        if (!fs.existsSync(scenarioSpecPath(rootDir, scenarioId))) {
            statuses[scenarioId] = 'missing';
        }
    }

    return statuses;
}

/**
 * Where a `.ts` spec lands after `npm run build`.
 *
 * `tsc -p ./` compiles `src/**` and `test/**` into `out/**`, so
 * `test/e2e/discussion/x.test.ts` becomes `out/test/e2e/discussion/x.test.js`.
 */
export function compiledScenarioPath(rootDir: string, spec: string): string {
    const compiled = toPosix(spec).replace(/\.tsx?$/, '.js');
    return path.join(rootDir, COMPILE_OUT_DIR, ...compiled.split('/'));
}

/** The three-way resolution: does the spec exist, and where is its build? */
export interface ResolvedScenario {
    status: 'ready' | 'missing';
    mapping: ScenarioMapping;
    /** Absolute path of the TypeScript spec. */
    specPath: string;
    /** Absolute path of the compiled spec the runner needs. */
    compiledPath: string;
}

/**
 * Resolves a mapping against a checkout.
 *
 * Only the *source* spec decides `missing`: a spec that exists but has not been
 * compiled yet is a build problem, not an absent demo, and `runScenario` reports
 * it as `failed` with a "run npm run build" reason instead.
 */
export function resolveScenario(mapping: ScenarioMapping, rootDir: string): ResolvedScenario {
    const specPath = path.join(rootDir, ...toPosix(mapping.spec).split('/'));
    return {
        status: fs.existsSync(specPath) ? 'ready' : 'missing',
        mapping,
        specPath,
        compiledPath: compiledScenarioPath(rootDir, mapping.spec),
    };
}

// ── The activation precondition ──────────────────────────────────────────────

/** The manifest VS Code reads to find an extension's entry point. */
export const EXTENSION_MANIFEST = 'package.json';

/**
 * Why a checkout cannot be activated at all, or `undefined` when it can.
 *
 * `@vscode/test-cli` launches VS Code with `extensionDevelopmentPath`, and VS Code
 * loads the extension through `package.json#main` — for this repository that is
 * `./dist/extension.js`. `npm run build` compiles `src/**` into `out/**` but does
 * **not** bundle, so a fresh CI checkout has no `dist/` and every scenario dies in
 * about seven seconds with
 *
 *     Activating extension 'Veverke.chatwizard' failed:
 *     Cannot find module '…/dist/extension.js'
 *
 * which reads as a broken feature and blocks a topic that is perfectly fine. The
 * real log line is buried under the workbench's own noise, so the failure is easy
 * to misdiagnose — as it was the first time `discussion-generate` ran. Checking
 * here turns that into a one-line reason that names the missing command.
 *
 * A checkout with no `package.json` (a scratch fixture, another repository's
 * scenarios) declares no entry point, so nothing is judged and nothing reported.
 */
export function missingExtensionEntry(rootDir: string): string | undefined {
    let manifest: { main?: unknown };
    try {
        const raw = fs.readFileSync(path.join(rootDir, EXTENSION_MANIFEST), 'utf8');
        manifest = JSON.parse(raw) as { main?: unknown };
    } catch {
        // No manifest, or one we cannot read: not this check's business.
        return undefined;
    }

    if (typeof manifest.main !== 'string' || manifest.main === '') { return undefined; }

    const entry = path.resolve(rootDir, manifest.main);
    if (fs.existsSync(entry)) { return undefined; }

    return `the extension entry point ${toPosix(entry)} does not exist, so VS Code cannot`
        + ' activate the extension and every assertion would fail for the wrong reason:'
        + ` "${EXTENSION_MANIFEST}#main" points at the esbuild bundle, which "npm run build"`
        + ' (tsc → out/) does not produce — run "npm run bundle" before the gate';
}

// ── The generated vscode-test config ─────────────────────────────────────────

/** Inputs for {@link renderGateConfig}. */
export interface GateConfigOptions {
    /** Repository root: loaded as the extension under test, and the base of `files`. */
    rootDir: string;
    /** Compiled spec files the run should load (absolute, or relative to `rootDir`). */
    files: readonly string[];
    /** Mocha `--grep` expression; the scenario's suite name. */
    grep?: string;
    /** Per-test mocha timeout, ms. Default: {@link DEFAULT_MOCHA_TIMEOUT_MS}. */
    timeoutMs?: number;
    /** Environment for the extension host — this is how `CW_SCREENSHOT_DIR` arrives. */
    env?: Record<string, string | undefined>;
}

/** A JS string literal that is safe on every platform. */
function jsLiteral(value: string): string {
    return JSON.stringify(toPosix(value));
}

/**
 * Renders the self-contained `vscode-test` config for one scenario.
 *
 * Pure, so the content is unit-testable and two runs over the same inputs are
 * byte-identical. Three details that matter:
 *
 * - `extensionDevelopmentPath` is written explicitly. `@vscode/test-cli`
 *   defaults it to the *config file's* directory, which is under `out/` and has
 *   no `package.json` — the extension would silently not load.
 * - `files` are written absolute (and POSIX-slash) for the same reason: paths in
 *   a `vscode-test` config are resolved relative to the config file.
 * - `version` mirrors `.vscode-test.mjs`, so the CI matrix's `VSCODE_VERSION`
 *   pick still applies to gate runs.
 */
export function renderGateConfig(options: GateConfigOptions): string {
    const timeoutMs = options.timeoutMs ?? DEFAULT_MOCHA_TIMEOUT_MS;
    const env = options.env ?? {};
    const envEntries = Object.keys(env)
        .filter((key) => env[key] !== undefined)
        .sort()
        .map((key) => `${JSON.stringify(key)}: ${JSON.stringify(env[key])}`);

    const grep = options.grep === undefined ? '' : `, grep: ${JSON.stringify(options.grep)}`;

    return [
        '// Generated by src/discussionBot/scenarioGate.ts — deleted after the run.',
        "import { defineConfig } from '@vscode/test-cli';",
        '',
        'export default defineConfig({',
        '    tests: [',
        '        {',
        "            label: 'discussion',",
        "            version: process.env['VSCODE_VERSION'] ?? 'stable',",
        `            extensionDevelopmentPath: ${jsLiteral(options.rootDir)},`,
        `            files: [${options.files.map(jsLiteral).join(', ')}],`,
        `            env: { ${envEntries.join(', ')} },`,
        `            mocha: { ui: 'tdd', color: false, timeout: ${timeoutMs}${grep} },`,
        '        },',
        '    ],',
        '});',
        '',
    ].join('\n');
}

/**
 * Writes the generated config, returning its path.
 *
 * It lives under `out/` — already git-ignored — and `runScenario` deletes it in a
 * `finally` block, so a rerun can never inherit a previous run's config.
 */
export function writeGateConfig(target: string, options: GateConfigOptions): string {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, renderGateConfig(options), 'utf8');
    return target;
}

// ── The run command ──────────────────────────────────────────────────────────

/** Inputs for {@link buildRunCommand}. */
export interface RunCommandOptions {
    /** Absolute path of the generated config. */
    configPath: string;
    /** Node executable that runs the test CLI; defaults to `process.execPath`. */
    nodePath?: string;
    /** `@vscode/test-cli`'s bin script; defaults to the installed package. */
    cliPath?: string;
    /** Platform override (tests); defaults to `process.platform`. */
    platform?: NodeJS.Platform;
    /**
     * Whether an X display is available. On Linux without one the whole command
     * is wrapped in `xvfb-run`; defaults to whether `DISPLAY` is set.
     */
    displayAvailable?: boolean;
}

/** Entry script of `@vscode/test-cli`, next to its package entry point. */
const CLI_ENTRY = 'bin.mjs';

/**
 * Absolute path of `@vscode/test-cli`'s CLI script, or `undefined` when the
 * package is not installed.
 *
 * Resolved from the package entry rather than hard-coded, so a hoisted
 * `node_modules` layout still works.
 */
export function resolveVscodeTestCli(): string | undefined {
    try {
        return path.join(path.dirname(require.resolve('@vscode/test-cli')), CLI_ENTRY);
    } catch {
        return undefined;
    }
}

/**
 * The command that runs one scenario.
 *
 * Pure given its arguments, so the per-OS logic is unit-tested without a display
 * and without spawning. Three deliberate details:
 *
 * 1. **`node <bin.mjs>`, not `npx vscode-test`.** Node refuses to spawn a `.cmd`
 *    shim without a shell (`spawn EINVAL`, which is exactly how the first Windows
 *    run failed), and `shell: true` would re-parse an argument list that can
 *    contain spaces. Running the CLI's JS entry with the current Node executable
 *    is the same program without either hazard.
 * 2. **`xvfb-run` on Linux without a display**, with an explicit geometry:
 *    `xvfb-run`'s 640×480 default would fail the collector's ≥ 800 px rule. The
 *    wrapper belongs here, not around the outer CLI — only the test host needs a
 *    display.
 * 3. **A missing CLI is an error**, not a silent skip: the caller turns it into a
 *    `failed` verdict that names `npm ci`.
 */
export function buildRunCommand(options: RunCommandOptions): ScreenCaptureCommand {
    const platform = options.platform ?? process.platform;
    const displayAvailable = options.displayAvailable
        ?? (process.env['DISPLAY'] ?? '') !== '';
    const nodePath = options.nodePath ?? process.execPath;
    const cliPath = options.cliPath ?? resolveVscodeTestCli();

    if (cliPath === undefined || cliPath === '') {
        throw new ScreenCaptureError(
            'the @vscode/test-cli package is not installed: run "npm ci" before the gate',
        );
    }

    const args = [cliPath, '--config', options.configPath];

    if (platform === 'linux' && !displayAvailable) {
        return { cmd: 'xvfb-run', args: ['-a', '-s', XVFB_SCREEN, nodePath, ...args] };
    }
    return { cmd: nodePath, args };
}

// ── Running one scenario ─────────────────────────────────────────────────────

/** Extra, injectable options for {@link runScenario}. */
export interface ScenarioGateOptions extends ScenarioRunOptions {
    /** Command runner to use; defaults to {@link spawnCommand}. */
    run?: CommandRunner;
    /** Platform override (tests); defaults to `process.platform`. */
    platform?: NodeJS.Platform;
    /** Directory for the generated config; default `out/test/e2e/discussion`. */
    gateDir?: string;
    /** Per-test mocha timeout; default {@link DEFAULT_MOCHA_TIMEOUT_MS}. */
    mochaTimeoutMs?: number;
    /** Streams every output line, so a CLI can show progress. */
    onLine?: (stream: 'stdout' | 'stderr', line: string) => void;
    /**
     * `@vscode/test-cli`'s entry script; defaults to the installed package (see
     * {@link buildRunCommand}).
     *
     * Present so the pipeline end-to-end suite (`scripts/e2e-discussions.ts`) can
     * exercise this gate — generated config, real child process, real PNG
     * collection, real verdict mapping — without booting VS Code. The production
     * CLIs leave it unset, so nothing about a normal run changes.
     */
    cliPath?: string;
}

/** PNG files in a directory, absolute and sorted by name. */
export function listScreenshots(dir: string): string[] {
    let entries: string[];
    try {
        entries = fs.readdirSync(dir);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return []; }
        throw error;
    }

    return entries
        .filter((name) => name.toLowerCase().endsWith('.png'))
        .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
        .map((name) => path.join(dir, name));
}

/**
 * Which expected screenshots are missing.
 *
 * `expected` wins when given; otherwise at least one PNG must exist — the risk
 * table's mitigation for "Xvfb captured a blank frame".
 */
function screenshotProblem(
    screenshotDir: string,
    expected: readonly string[] | undefined,
): string | undefined {
    const present = new Set(listScreenshots(screenshotDir).map((file) => path.basename(file)));

    if (expected !== undefined && expected.length > 0) {
        const missing = expected
            .map((name) => (name.toLowerCase().endsWith('.png') ? name : `${name}.png`))
            .filter((name) => !present.has(name));
        if (missing.length > 0) {
            return `expected screenshot(s) not captured: ${missing.join(', ')}`;
        }
        return undefined;
    }

    if (present.size === 0) {
        return `no screenshots were captured into ${screenshotDir}`;
    }
    return undefined;
}

/** Last `limit` characters of captured output, flattened onto one line. */
function flatten(text: string, limit: number): string {
    const trimmed = text.trim();
    if (trimmed === '') { return ''; }
    const tail = trimmed.length > limit ? trimmed.slice(trimmed.length - limit) : trimmed;
    return tail
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== '')
        .join(' | ');
}

/** Last `limit` characters of captured output, flattened onto one line. */
function tailOf(text: string, limit = MAX_REASON_TAIL_CHARS): string {
    return flatten(text, limit);
}

/** Characters of the *interesting* part of a failed run kept for the reason. */
export const MAX_FAILURE_EXCERPT_CHARS = 600;

/** Lines that open a failure report rather than describe the workbench. */
const FAILURE_BLOCK = /^\s*\d+\)\s/;

/**
 * Lines that belong to the workbench, not to the failure.
 *
 * The first `discussion-generate` run reported a missing bundle as
 *
 *     …ehub' wants API proposal 'timeline' but that proposal DOES NOT EXIST…
 *
 * The sentence that mattered (`Cannot find module …/dist/extension.js`) was
 * printed hundreds of lines earlier, so the tail of the log — everything except
 * the reason — became the reason. The shouty line is VS Code talking about
 * itself, and it is worth naming its source: `product.json#extensionEnabledApiProposals`
 * still grants the already-finalized `timeline` proposal to `GitHub.remotehub`
 * (hence the truncated `ehub`), which the workbench logs as an *error* on every
 * run of this gate and which means nothing about this repository. The rest of the
 * list is the same species: Electron deprecation warnings, a profile manifest the
 * runner cannot rewrite, and the reporter's own "N tests failed." epilogue.
 *
 * A line matching any of these is ineligible to be the reason, so a useless
 * sentence can never outrank the one that names what broke.
 */
const WORKBENCH_NOISE: readonly RegExp[] = [
    /wants API proposal '[^']*' but that proposal DOES NOT EXIST/,
    /Failed to create default profile extensions manifest/,
    /already exists when overwrite flag is not set/,
    /DeprecationWarning|\[DEP\d{4}\]/,
    /--trace-deprecation/,
    /Extension host test runner error/i,
    /^\s*\d+ tests? failed\.?$/i,
    /^\s*\[main \d{4}-\d{2}-\d{2}T/,
];

/** True when a line describes the workbench rather than the failure. */
export function isWorkbenchNoise(line: string): boolean {
    return WORKBENCH_NOISE.some((pattern) => pattern.test(line));
}

/**
 * The same log without the lines a workbench prints about itself.
 *
 * Used for the last-resort tails (`timedOut` and a run with no reportable
 * failure), which is where the noise otherwise surfaces: dropping it can only
 * move earlier, real lines into view.
 */
export function withoutWorkbenchNoise(text: string): string {
    return text
        .split(/\r?\n/)
        .filter((line) => !isWorkbenchNoise(line))
        .join('\n');
}

/**
 * Lines that name a cause worth reporting verbatim.
 *
 * Ordered the way a human reads a failed activation: a module that is not there,
 * then an extension VS Code refused to activate, then an extension host that went
 * away — and only then a plain assertion or a timeout.
 */
const FAILURE_SIGNALS: readonly RegExp[] = [
    /Cannot find module/,
    /Activating extension .* failed/i,
    /Extension host .*(?:terminated|crash|disconnect)/i,
    /AssertionError/,
    /Timeout of \d+ ms exceeded/,
    /\bError:\s/,
];

/** Trims an excerpt to the reason budget, marking the cut. */
function capped(excerpt: string, limit: number): string | undefined {
    if (excerpt === '') { return undefined; }
    return excerpt.length > limit ? `${excerpt.slice(0, limit - 1)}…` : excerpt;
}

/**
 * The part of a failed run's output that actually says what broke.
 *
 * A failing scenario prints thousands of lines, and only two kinds of line are
 * worth a reviewer's attention:
 *
 * 1. Mocha's numbered failure block — which test, which assertion. When it exists
 *    it wins outright, because it is the most specific thing in the log.
 * 2. When there is no block (the run died before mocha could report: a missing
 *    bundle, an extension host that never came up), the first line that names a
 *    cause. Left to its tail this log said `…ehub' wants API proposal 'timeline'…`
 *    about a *missing* `dist/extension.js` — the reason the noise list exists.
 *
 * Pure and length-capped, so a scenario that prints a 10 MB stack cannot flood the
 * PR body.
 */
export function failureExcerpt(
    text: string,
    limit = MAX_FAILURE_EXCERPT_CHARS,
): string | undefined {
    const lines = text.split(/\r?\n/);

    let start = -1;
    for (let index = 0; index < lines.length; index++) {
        if (FAILURE_BLOCK.test(lines[index])) { start = index; }
    }

    if (start !== -1) {
        // Prefix, not tail: the interesting part is the start of the report (which
        // test, which assertion), and only the stack trace after it is disposable.
        return capped(
            lines
                .slice(start)
                .map((line) => line.trim())
                .filter((line) => line !== '')
                .join(' | '),
            limit,
        );
    }

    // No report to anchor on: take the cause, never the tail. A single line, because
    // the lines around it are the workbench's own logging.
    const cause = lines.find((line) => !isWorkbenchNoise(line)
        && FAILURE_SIGNALS.some((pattern) => pattern.test(line)));
    if (cause === undefined) { return undefined; }

    return capped(cause.trim(), limit);
}

/**
 * The gate as a {@link ScenarioRunner}, for callers that only need the seam.
 *
 * Declared by Phase 0, implemented here: a Playwright runner (Stage 2) can be
 * dropped in without touching a single caller.
 */
export function createScenarioRunner(
    defaults: ScenarioGateOptions,
): { run: (mapping: ScenarioMapping, options: ScenarioGateOptions) => Promise<ScenarioResult> } {
    return {
        run: (mapping, options) => runScenario(mapping, { ...defaults, ...options }),
    };
}

/**
 * Executes one scenario and returns its verdict.
 *
 * Never throws for an expected outcome — a missing spec, a failing test and a
 * timeout are all *results*, because a blocked publication is a normal outcome
 * (exit code 3 in the workflow mapping) and not a broken pipeline.
 */
export async function runScenario(
    mapping: ScenarioMapping,
    options: ScenarioGateOptions,
): Promise<ScenarioResult> {
    const startedAt = Date.now();
    const rootDir = path.resolve(options.rootDir);
    const resolved = resolveScenario(mapping, rootDir);

    const verdict = (
        status: ScenarioResult['status'],
        error?: string,
        screenshots: string[] = [],
    ): ScenarioResult => ({
        id: mapping.id,
        status,
        durationMs: Date.now() - startedAt,
        ...(error === undefined ? {} : { error }),
        screenshots,
    });

    if (resolved.status === 'missing') {
        return verdict(
            'missing',
            `no scenario spec at ${toPosix(resolved.specPath)}: the topic cannot be`
                + ' demonstrated, so it may not be published',
        );
    }
    if (!fs.existsSync(resolved.compiledPath)) {
        return verdict(
            'failed',
            `the scenario spec is not compiled (${toPosix(resolved.compiledPath)} is missing);`
                + ' run "npm run build" before the gate',
        );
    }

    // The spec is on disk and compiled; the extension it drives must also be
    // activatable, or the failure that follows names the wrong thing (see
    // `missingExtensionEntry`).
    const unactivatable = missingExtensionEntry(rootDir);
    if (unactivatable !== undefined) {
        return verdict('failed', unactivatable);
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_SCENARIO_TIMEOUT_MS;
    const screenshotDir = options.screenshotDir === undefined
        ? undefined
        : path.resolve(rootDir, options.screenshotDir);
    const gateDir = options.gateDir === undefined
        ? path.join(rootDir, GATE_CONFIG_DIR)
        : path.resolve(rootDir, options.gateDir);
    const configPath = path.join(gateDir, GATE_CONFIG_FILE);
    const run = options.run ?? spawnCommand;

    if (screenshotDir !== undefined) {
        fs.mkdirSync(screenshotDir, { recursive: true });
    }

    // `CW_SCREENSHOT_DIR` is how the scenario learns where to write PNGs; without
    // it `capture()` is a no-op and the spec stays runnable by hand.
    const env: Record<string, string | undefined> = {
        ...options.env,
        ...(screenshotDir === undefined ? {} : { [CW_SCREENSHOT_ENV]: screenshotDir }),
    };

    try {
        writeGateConfig(configPath, {
            rootDir,
            files: [resolved.compiledPath],
            grep: mapping.testName,
            timeoutMs: options.mochaTimeoutMs ?? DEFAULT_MOCHA_TIMEOUT_MS,
            env,
        });

        const command = buildRunCommand({
            configPath,
            ...(options.platform === undefined ? {} : { platform: options.platform }),
            ...(options.cliPath === undefined ? {} : { cliPath: options.cliPath }),
        });

        const outcome = await run(command, {
            cwd: rootDir,
            env: { ...process.env, ...env },
            timeoutMs,
            ...(options.onLine === undefined ? {} : { onLine: options.onLine }),
        });

        const screenshots = screenshotDir === undefined ? [] : listScreenshots(screenshotDir);

        if (outcome.missingExecutable) {
            return verdict(
                'failed',
                `${command.cmd} could not be started: install the project's dev dependencies`
                    + ' ("npm ci") so that "vscode-test" is available',
                screenshots,
            );
        }
        if (outcome.timedOut) {
            // Filtered like every other reason: the tail of a timed-out run is the
            // workbench's own chatter, not the scenario's.
            const tail = tailOf(withoutWorkbenchNoise(outcome.stderr));
            return verdict(
                'failed',
                `the scenario did not finish within ${timeoutMs} ms and was killed`
                    + `${tail === '' ? '' : `: ${tail}`}`,
                screenshots,
            );
        }
        if (outcome.code !== 0) {
            // The report first, then the cause of a run that died before reporting;
            // the workbench's own noise only as a last resort, and even then without
            // the lines it prints about itself.
            const detail = failureExcerpt(outcome.stdout)
                ?? failureExcerpt(outcome.stderr)
                ?? (tailOf(withoutWorkbenchNoise(outcome.stderr))
                    || tailOf(withoutWorkbenchNoise(outcome.stdout)));
            return verdict(
                'failed',
                `the scenario exited with code ${String(outcome.code)}`
                    + `${detail === '' ? '' : `: ${detail}`}`,
                screenshots,
            );
        }
        if (screenshotDir !== undefined) {
            const problem = screenshotProblem(screenshotDir, options.expectedScreenshots);
            if (problem !== undefined) {
                return verdict(
                    'failed',
                    `${problem} — the scenario passed but produced no usable proof`,
                    screenshots,
                );
            }
        }

        return verdict('passed', undefined, screenshots);
    } catch (error) {
        // An I/O failure (a read-only checkout, a locked config) is a verdict, not
        // a crash: the CLI turns it into exit code 3 with the reason in the PR body.
        return verdict('failed', `${(error as Error).message}`);
    } finally {
        // Never leave a generated config behind: a rerun must not inherit it.
        fs.rmSync(configPath, { force: true });
    }
}

/**
 * Runs several scenarios, **strictly sequentially**.
 *
 * Parallel runs would fight over one display and corrupt every screenshot, so
 * this is a loop rather than `Promise.all`.
 */
export async function verifyAll(
    mappings: readonly ScenarioMapping[],
    options: ScenarioGateOptions,
): Promise<ScenarioResult[]> {
    const results: ScenarioResult[] = [];
    for (const mapping of mappings) {
        results.push(await runScenario(mapping, options));
    }
    return results;
}

/** One line per verdict, for a CLI or a workflow job summary. */
export function describeResult(result: ScenarioResult): string {
    const detail = result.error === undefined ? '' : ` — ${result.error}`;
    return `${result.status.toUpperCase().padEnd(7)} ${result.id} (${result.durationMs} ms,`
        + ` ${result.screenshots.length} screenshot(s))${detail}`;
}
