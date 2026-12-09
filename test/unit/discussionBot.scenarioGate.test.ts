/**
 * test/unit/discussionBot.scenarioGate.test.ts
 *
 * Phase 3 — the E2E validation gate.
 *
 * The gate is the mechanism behind the design document's hardest rule: a feature
 * cannot be published unless it can be demonstrated. So the properties pinned here
 * are the ones that decide whether that rule is actually enforced:
 *
 *   1. `missing` is a *verdict*, not an accident — a topic without a spec (or with
 *      an uncompiled one) can never come back `passed`;
 *   2. a passing test that produced no PNG is still a failure, because an article
 *      with no proof is exactly what this gate exists to stop;
 *   3. the generated `vscode-test` config never survives a run, even when the
 *      runner throws — a rerun must not inherit it;
 *   4. nothing here spawns a process: the runner is injected everywhere.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    CW_SCREENSHOT_ENV,
    DEFAULT_MOCHA_TIMEOUT_MS,
    DEFAULT_SCENARIO_TIMEOUT_MS,
    GATE_CONFIG_FILE,
    MAX_REASON_TAIL_CHARS,
    MAX_FAILURE_EXCERPT_CHARS,
    SCENARIO_SPEC_DIR,
    EXTENSION_MANIFEST,
    buildRunCommand,
    compiledScenarioPath,
    createScenarioRunner,
    defaultTestName,
    describeResult,
    failureExcerpt,
    listScreenshots,
    missingExtensionEntry,
    missingScenarioStatuses,
    renderGateConfig,
    resolveScenario,
    resolveVscodeTestCli,
    runScenario,
    scenarioMapping,
    scenarioSpecPath,
    verifyAll,
    withoutWorkbenchNoise,
    writeGateConfig,
} from '../../src/discussionBot/scenarioGate';
import { ScreenCaptureError, XVFB_SCREEN, spawnCommand } from '../../src/discussionBot/screenCapture';
import type { CommandOptions, CommandResult, CommandRunner } from '../../src/discussionBot/screenCapture';
import type { ScenarioMapping, ScreenCaptureCommand } from '../../src/discussionBot/types';
import { removeTempDir } from '../helpers/fsCleanup';

// out/test/unit → repository root
const REPO_ROOT = path.resolve(__dirname, '../../..');

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const tempDirs: string[] = [];

function tempDir(label: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cw-gate-${label}-`));
    tempDirs.push(dir);
    return dir;
}

suiteTeardown(() => {
    for (const dir of tempDirs) { removeTempDir(dir); }
});

/** A 24-byte PNG header — enough for `readPngSize`, and nothing else is needed. */
function pngHeader(width: number, height: number): Buffer {
    const buffer = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
    buffer.writeUInt32BE(13, 8);
    buffer.write('IHDR', 12, 'ascii');
    buffer.writeUInt32BE(width, 16);
    buffer.writeUInt32BE(height, 20);
    return buffer;
}

function writeFile(filePath: string, body: string | Buffer): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, body);
}

/**
 * Seeds a checkout with both halves of a scenario: the spec and its build.
 *
 * The gate refuses an uncompiled spec, so every "it can run" fixture needs both.
 */
function seedScenario(root: string, scenarioId: string): ScenarioMapping {
    const mapping = scenarioMapping(scenarioId);
    writeFile(path.join(root, ...mapping.spec.split('/')), '// spec\n');
    writeFile(compiledScenarioPath(root, mapping.spec), '// compiled\n');
    return mapping;
}

interface RunCall {
    command: ScreenCaptureCommand;
    options?: CommandOptions;
}

/**
 * A runner that never spawns anything.
 *
 * `during` runs while the "test" is in flight, which is where a fake scenario
 * writes its PNGs — `runScenario` lists the directory only after the runner
 * resolves.
 */
function fakeRunner(
    outcome: Partial<CommandResult> = {},
    calls: RunCall[] = [],
    during?: () => void,
): CommandRunner {
    return async (command, options) => {
        calls.push({ command, options });
        during?.();
        return {
            code: 0,
            signal: null,
            timedOut: false,
            missingExecutable: false,
            stdout: '',
            stderr: '',
            ...outcome,
        };
    };
}

// ---------------------------------------------------------------------------
// The scenario convention
// ---------------------------------------------------------------------------

suite('discussionBot/scenarioGate — scenario convention', () => {
    test('scenarioMapping points at the documented spec and suite', () => {
        const mapping = scenarioMapping('search-semantic-topic');

        assert.strictEqual(mapping.id, 'search-semantic-topic');
        assert.strictEqual(mapping.spec, `${SCENARIO_SPEC_DIR}/search-semantic-topic.test.ts`);
        assert.strictEqual(mapping.testName, 'discussion:search-semantic-topic');
        assert.strictEqual(mapping.testName, defaultTestName('search-semantic-topic'));
    });

    test('scenarioMapping accepts another directory, for another repository', () => {
        const mapping = scenarioMapping('demo', 'e2e/demos');

        assert.strictEqual(mapping.spec, 'e2e/demos/demo.test.ts');
    });

    test('scenarioSpecPath joins the convention onto a root', () => {
        assert.strictEqual(
            scenarioSpecPath('C:/repo', 'demo'),
            path.join('C:/repo', 'test', 'e2e', 'discussion', 'demo.test.ts'),
        );
    });

    test('compiledScenarioPath mirrors the TypeScript layout under out/', () => {
        assert.strictEqual(
            compiledScenarioPath('/repo', 'test/e2e/discussion/demo.test.ts'),
            path.join('/repo', 'out', 'test', 'e2e', 'discussion', 'demo.test.js'),
        );
    });

    test('resolveScenario finds the real search-semantic-topic spec', () => {
        const resolved = resolveScenario(scenarioMapping('search-semantic-topic'), REPO_ROOT);

        assert.strictEqual(resolved.status, 'ready');
        assert.ok(fs.existsSync(resolved.specPath), `${resolved.specPath} must exist`);
        assert.strictEqual(
            resolved.compiledPath,
            path.join(REPO_ROOT, 'out', 'test', 'e2e', 'discussion', 'search-semantic-topic.test.js'),
        );
    });

    test('resolveScenario reports missing instead of throwing', () => {
        const resolved = resolveScenario(scenarioMapping('no-such-scenario'), REPO_ROOT);

        assert.strictEqual(resolved.status, 'missing');
        assert.ok(resolved.specPath.includes('no-such-scenario.test.ts'));
    });

    test('missingScenarioStatuses records only the scenarios with no spec', () => {
        const statuses = missingScenarioStatuses(REPO_ROOT, [
            'search-semantic-topic',
            'no-such-scenario',
            '',
            'no-such-scenario',
        ]);

        assert.deepStrictEqual(statuses, { 'no-such-scenario': 'missing' });
    });

    test('missingScenarioStatuses is empty when every spec exists', () => {
        assert.deepStrictEqual(missingScenarioStatuses(REPO_ROOT, ['search-semantic-topic']), {});
        assert.deepStrictEqual(missingScenarioStatuses(REPO_ROOT, []), {});
    });
});

// ---------------------------------------------------------------------------
// The generated vscode-test config
// ---------------------------------------------------------------------------

suite('discussionBot/scenarioGate — renderGateConfig', () => {
    const base = {
        rootDir: '/repo',
        files: ['/repo/out/test/e2e/discussion/demo.test.js'],
        grep: 'discussion:demo',
    };

    test('pins the extension path, the files, the grep and the timeout', () => {
        const text = renderGateConfig(base);

        assert.ok(text.includes("import { defineConfig } from '@vscode/test-cli';"));
        assert.ok(
            text.includes("version: process.env['VSCODE_VERSION'] ?? 'stable'"),
            'the CI matrix version pick must survive',
        );
        assert.ok(
            text.includes('extensionDevelopmentPath: "/repo"'),
            'the extension path must be explicit: vscode-test defaults it to the config directory',
        );
        assert.ok(text.includes('files: ["/repo/out/test/e2e/discussion/demo.test.js"]'));
        assert.ok(text.includes(`timeout: ${DEFAULT_MOCHA_TIMEOUT_MS}`));
        assert.ok(text.includes('grep: "discussion:demo"'));
    });

    test('converts Windows paths to POSIX separators', () => {
        const text = renderGateConfig({
            rootDir: 'C:\\repo',
            files: ['C:\\repo\\out\\demo.test.js'],
        });

        assert.ok(text.includes('extensionDevelopmentPath: "C:/repo"'));
        assert.ok(text.includes('files: ["C:/repo/out/demo.test.js"]'));
    });

    test('omits grep when no test name is given', () => {
        const text = renderGateConfig({ rootDir: '/repo', files: ['/a.test.js'] });

        assert.ok(!text.includes('grep:'));
    });

    test('drops undefined env values and sorts the keys', () => {
        const text = renderGateConfig({
            ...base,
            env: { [CW_SCREENSHOT_ENV]: '/shots', MISSING: undefined, ALPHA: 'a' },
        });

        assert.ok(text.includes(`env: { "ALPHA": "a", "${CW_SCREENSHOT_ENV}": "/shots" }`));
        assert.ok(!text.includes('MISSING'));
    });

    test('is byte-identical for identical inputs', () => {
        assert.strictEqual(renderGateConfig(base), renderGateConfig(base));
    });

    test('writeGateConfig writes exactly the rendered text', () => {
        const dir = tempDir('render');
        const target = path.join(dir, 'nested', GATE_CONFIG_FILE);

        writeGateConfig(target, base);

        assert.strictEqual(fs.readFileSync(target, 'utf8'), renderGateConfig(base));
    });
});

// ---------------------------------------------------------------------------
// The run command
// ---------------------------------------------------------------------------

suite('discussionBot/scenarioGate — buildRunCommand', () => {
    const configPath = '/repo/out/test/e2e/discussion/.cw-gate.mjs';
    const nodePath = '/usr/bin/node';
    const cliPath = '/repo/node_modules/@vscode/test-cli/out/bin.mjs';

    test('runs the CLI script with the current Node, never a shell shim', () => {
        const command = buildRunCommand({ configPath, nodePath, cliPath, platform: 'win32' });

        assert.strictEqual(command.cmd, nodePath);
        assert.deepStrictEqual(command.args, [cliPath, '--config', configPath]);
    });

    test('is identical on macOS and on Linux with a display', () => {
        for (const platform of ['darwin', 'linux'] as const) {
            const command = buildRunCommand({ configPath, nodePath, cliPath, platform, displayAvailable: true });

            assert.strictEqual(command.cmd, nodePath, platform);
            assert.deepStrictEqual(command.args, [cliPath, '--config', configPath]);
        }
    });

    test('wraps the run in xvfb-run on Linux without a display', () => {
        const command = buildRunCommand({ configPath, nodePath, cliPath, platform: 'linux', displayAvailable: false });

        assert.strictEqual(command.cmd, 'xvfb-run');
        assert.deepStrictEqual(
            command.args,
            ['-a', '-s', XVFB_SCREEN, nodePath, cliPath, '--config', configPath],
        );
        // 640×480 (xvfb-run's default) would fail the collector's ≥ 800 px rule.
        assert.strictEqual(XVFB_SCREEN, '-screen 0 1600x1000x24');
    });

    test('never wraps macOS', () => {
        const command = buildRunCommand({ configPath, nodePath, cliPath, platform: 'darwin', displayAvailable: false });

        assert.strictEqual(command.cmd, nodePath);
    });

    test('a missing test CLI is an error that names npm ci', () => {
        assert.throws(
            () => buildRunCommand({ configPath, nodePath, cliPath: '', platform: 'linux' }),
            ScreenCaptureError,
        );
    });

    test('the installed CLI really resolves from the repository', () => {
        const resolved = resolveVscodeTestCli();

        assert.ok(resolved !== undefined, 'the dev dependency must be installed');
        assert.ok(fs.existsSync(resolved), `${resolved} must exist`);
    });
});

// ---------------------------------------------------------------------------
// The activation precondition
// ---------------------------------------------------------------------------

suite('discussionBot/scenarioGate — the extension entry point', () => {
    /**
     * A checkout that declares `package.json#main` and, optionally, ships the file
     * it names.
     *
     * The distinction is the whole point: `npm run build` compiles to `out/` but the
     * entry point is the esbuild bundle in `dist/`, so a fresh CI checkout declares
     * a `main` that does not exist.
     */
    function checkoutWith(main: string | undefined, shipEntry: boolean): string {
        const root = tempDir('entry');
        const manifest: Record<string, unknown> = { name: 'demo', publisher: 'demo' };
        if (main !== undefined) { manifest['main'] = main; }
        writeFile(path.join(root, EXTENSION_MANIFEST), JSON.stringify(manifest));
        if (shipEntry) { writeFile(path.join(root, 'dist', 'extension.js'), '// bundled\n'); }
        return root;
    }

    test('a bundle that was never built is reported, naming npm run bundle', () => {
        const reason = missingExtensionEntry(checkoutWith('./dist/extension.js', false));

        assert.ok(reason !== undefined, 'a missing entry point must be reported');
        assert.ok(reason.includes('dist/extension.js'), reason);
        assert.ok(reason.includes('npm run bundle'), reason);
        assert.ok(reason.includes('#main'), 'the reason must point at the manifest field');
    });

    test('a bundle that exists is not reported', () => {
        assert.strictEqual(missingExtensionEntry(checkoutWith('./dist/extension.js', true)), undefined);
    });

    test('a checkout with no manifest declares nothing, so nothing is judged', () => {
        assert.strictEqual(missingExtensionEntry(tempDir('no-manifest')), undefined);
    });

    test('a manifest without main declares no entry point', () => {
        assert.strictEqual(missingExtensionEntry(checkoutWith(undefined, false)), undefined);
    });

    test('an unparsable manifest is not judged', () => {
        const root = tempDir('broken-manifest');
        writeFile(path.join(root, EXTENSION_MANIFEST), '{ not json');

        assert.strictEqual(missingExtensionEntry(root), undefined);
    });

    test('runScenario fails before spawning when the entry point is missing', async () => {
        const root = checkoutWith('./dist/extension.js', false);
        const mapping = seedScenario(root, 'demo');
        const calls: RunCall[] = [];

        const result = await runScenario(mapping, {
            rootDir: root,
            screenshotDir: 'out/shots',
            run: fakeRunner({}, calls),
        });

        assert.strictEqual(result.status, 'failed');
        assert.ok(result.error?.includes('npm run bundle'), result.error);
        assert.strictEqual(
            calls.length,
            0,
            'spawning VS Code to watch it fail to activate is seven wasted seconds and a misleading log',
        );
    });

    test('a checkout whose entry point exists is unaffected', async () => {
        const root = checkoutWith('./dist/extension.js', true);
        const mapping = seedScenario(root, 'demo');

        const result = await runScenario(mapping, { rootDir: root, run: fakeRunner() });

        assert.strictEqual(result.status, 'passed', result.error);
    });
});

// ---------------------------------------------------------------------------
// runScenario — the three verdicts
// ---------------------------------------------------------------------------

suite('discussionBot/scenarioGate — runScenario', () => {
    test('a missing spec is a verdict, and nothing is spawned', async () => {
        const root = tempDir('missing');
        const calls: RunCall[] = [];

        const result = await runScenario(scenarioMapping('absent'), {
            rootDir: root,
            screenshotDir: 'out/shots',
            run: fakeRunner({}, calls),
        });

        assert.strictEqual(result.status, 'missing');
        assert.strictEqual(result.id, 'absent');
        assert.ok(result.error?.includes('absent.test.ts'), 'the reason must name the missing path');
        assert.deepStrictEqual(result.screenshots, []);
        assert.strictEqual(calls.length, 0, 'a missing spec must not spawn vscode-test');
    });

    test('an uncompiled spec fails with a build hint instead of "missing"', async () => {
        const root = tempDir('uncompiled');
        const mapping = scenarioMapping('demo');
        writeFile(path.join(root, ...mapping.spec.split('/')), '// spec\n');

        const result = await runScenario(mapping, {
            rootDir: root,
            screenshotDir: 'out/shots',
            run: fakeRunner(),
        });

        assert.strictEqual(result.status, 'failed');
        assert.ok(result.error?.includes('npm run build'), result.error);
    });

    test('exit 0 with the expected PNG passes and lists the asset', async () => {
        const root = tempDir('passed');
        const mapping = seedScenario(root, 'demo');
        const shots = path.join(root, 'out', 'shots');

        const result = await runScenario(mapping, {
            rootDir: root,
            screenshotDir: 'out/shots',
            expectedScreenshots: ['01-query'],
            run: fakeRunner({}, [], () => writeFile(path.join(shots, '01-query.png'), pngHeader(1600, 1000))),
        });

        assert.strictEqual(result.status, 'passed', result.error);
        assert.strictEqual(result.error, undefined);
        assert.deepStrictEqual(result.screenshots, [path.join(shots, '01-query.png')]);
        assert.ok(result.durationMs >= 0);
    });

    test('a passing test with no screenshot is still a failure', async () => {
        const root = tempDir('noproof');
        const mapping = seedScenario(root, 'demo');

        const result = await runScenario(mapping, {
            rootDir: root,
            screenshotDir: 'out/shots',
            run: fakeRunner(),
        });

        assert.strictEqual(result.status, 'failed');
        assert.ok(result.error?.includes('no screenshots were captured'), result.error);
    });

    test('an expected screenshot that was not captured fails, naming it', async () => {
        const root = tempDir('partial');
        const mapping = seedScenario(root, 'demo');
        const shots = path.join(root, 'out', 'shots');

        const result = await runScenario(mapping, {
            rootDir: root,
            screenshotDir: 'out/shots',
            expectedScreenshots: ['01-query', '02-results'],
            run: fakeRunner({}, [], () => writeFile(path.join(shots, '01-query.png'), pngHeader(1600, 1000))),
        });

        assert.strictEqual(result.status, 'failed');
        assert.ok(result.error?.includes('02-results.png'), result.error);
    });

    test('a non-zero exit fails and carries the stderr tail', async () => {
        const root = tempDir('failed');
        const mapping = seedScenario(root, 'demo');
        const noisy = `${'line of output\n'.repeat(500)}AssertionError: 1 test failed\n`;

        const result = await runScenario(mapping, {
            rootDir: root,
            screenshotDir: 'out/shots',
            run: fakeRunner({ code: 1, stderr: noisy }),
        });

        assert.strictEqual(result.status, 'failed');
        assert.ok(result.error?.includes('exited with code 1'), result.error);
        assert.ok(result.error?.includes('AssertionError'), result.error);
        assert.ok(
            (result.error ?? '').length < MAX_REASON_TAIL_CHARS + 200,
            'the reason must be a tail, not the whole log',
        );
    });

    test('the failure block is preferred over the workbench noise that follows it', async () => {
        const root = tempDir('excerpt');
        const mapping = seedScenario(root, 'demo');
        // The shape of a real run: mocha's report on stdout, and then the workbench
        // burying it under warnings on stderr.
        const stdout = [
            '  discussion:demo',
            '    1) starts the thing',
            '',
            '  0 passing (7s)',
            '  1 failing',
            '',
            '  1) discussion:demo',
            '       starts the thing:',
            "     Error: Cannot find module 'dist/extension.js'",
            '',
        ].join('\n');
        const stderr = [
            "Extension 'GitHub.remotehub' wants API proposal 'timeline' but that proposal DOES NOT EXIST.",
            'Failed to create default profile extensions manifest in extensions installation folder.',
            '1 test failed.',
        ].join('\n');

        const result = await runScenario(mapping, {
            rootDir: root,
            screenshotDir: 'out/shots',
            run: fakeRunner({ code: 1, stdout, stderr }),
        });

        assert.strictEqual(result.status, 'failed');
        assert.ok(result.error?.includes('Cannot find module'), result.error);
        assert.ok(result.error?.includes('starts the thing'), result.error);
        assert.ok(
            !(result.error ?? '').includes('wants API proposal'),
            `the reason must not be the noise after the report: ${result.error}`,
        );
    });

    test('a timeout fails and names the limit', async () => {
        const root = tempDir('timeout');
        const mapping = seedScenario(root, 'demo');

        const result = await runScenario(mapping, {
            rootDir: root,
            screenshotDir: 'out/shots',
            timeoutMs: 1234,
            run: fakeRunner({ code: null, timedOut: true }),
        });

        assert.strictEqual(result.status, 'failed');
        assert.ok(result.error?.includes('1234 ms'), result.error);
    });

    test('a missing executable fails with an install hint', async () => {
        const root = tempDir('enoent');
        const mapping = seedScenario(root, 'demo');

        const result = await runScenario(mapping, {
            rootDir: root,
            screenshotDir: 'out/shots',
            run: fakeRunner({ code: null, missingExecutable: true }),
        });

        assert.strictEqual(result.status, 'failed');
        assert.ok(result.error?.includes('npm ci'), result.error);
    });

    test('a failed run whose log is all noise reports the exit code alone', async () => {
        const root = tempDir('noise-only');
        const mapping = seedScenario(root, 'demo');

        const result = await runScenario(mapping, {
            rootDir: root,
            run: fakeRunner({
                code: 1,
                stderr: [
                    "Extension 'GitHub.remotehub' wants API proposal 'timeline' but that proposal DOES NOT EXIST.",
                    '(node:3659) [DEP0169] DeprecationWarning: `url.parse()` behavior is not standardized',
                    '1 test failed.',
                ].join('\n'),
            }),
        });

        assert.strictEqual(result.status, 'failed');
        // No cause to report and nothing worth quoting: an honest short reason beats
        // a confident wrong one (the bug this rule exists for).
        assert.strictEqual(result.error, 'the scenario exited with code 1', result.error);
    });

    test('a timed-out run loses the workbench noise from its tail', async () => {
        const root = tempDir('noise-timeout');
        const mapping = seedScenario(root, 'demo');

        const result = await runScenario(mapping, {
            rootDir: root,
            run: fakeRunner({
                code: null,
                timedOut: true,
                stderr: ['Extension host test runner error 1 test failed.', 'xvfb-run: not found'].join('\n'),
            }),
        });

        assert.strictEqual(result.status, 'failed');
        assert.ok(result.error?.includes('xvfb-run: not found'), result.error);
        assert.ok(!result.error?.includes('Extension host test runner error'), result.error);
    });

    test('a runner that throws is a verdict, not a crash', async () => {
        const root = tempDir('throws');
        const mapping = seedScenario(root, 'demo');

        const result = await runScenario(mapping, {
            rootDir: root,
            screenshotDir: 'out/shots',
            run: async () => {
                throw new Error('spawn EPERM');
            },
        });

        assert.strictEqual(result.status, 'failed');
        assert.ok(result.error?.includes('spawn EPERM'), result.error);
    });
});

// ---------------------------------------------------------------------------
// runScenario — plumbing that is easy to get wrong
// ---------------------------------------------------------------------------

suite('discussionBot/scenarioGate — generated config lifecycle', () => {
    /** Reads the generated config while the fake run is "in flight". */
    function captureConfigSeen(root: string): { text: () => string; path: string } {
        const configPath = path.join(root, 'out', 'test', 'e2e', 'discussion', GATE_CONFIG_FILE);
        return {
            path: configPath,
            text: () => fs.readFileSync(configPath, 'utf8'),
        };
    }

    test('the generated config is deleted after the run', async () => {
        const root = tempDir('cleanup');
        const mapping = seedScenario(root, 'demo');
        const seen = captureConfigSeen(root);
        let duringRun = '';

        const result = await runScenario(mapping, {
            rootDir: root,
            screenshotDir: 'out/shots',
            run: fakeRunner({}, [], () => {
                duringRun = seen.text();
                writeFile(path.join(root, 'out', 'shots', '01.png'), pngHeader(1600, 1000));
            }),
        });

        assert.strictEqual(result.status, 'passed', result.error);
        assert.ok(duringRun !== '', 'the config must exist while the scenario runs');
        assert.strictEqual(fs.existsSync(seen.path), false, 'the config must not survive the run');
    });

    test('the generated config is deleted even when the runner throws', async () => {
        const root = tempDir('cleanup-throw');
        const mapping = seedScenario(root, 'demo');
        const seen = captureConfigSeen(root);

        await runScenario(mapping, {
            rootDir: root,
            screenshotDir: 'out/shots',
            run: async () => {
                seen.text();
                throw new Error('boom');
            },
        });

        assert.strictEqual(fs.existsSync(seen.path), false);
    });

    test('the config carries CW_SCREENSHOT_DIR, the suite name and the compiled spec', async () => {
        const root = tempDir('config');
        const mapping = seedScenario(root, 'demo');
        const seen = captureConfigSeen(root);
        let captured = '';

        await runScenario(mapping, {
            rootDir: root,
            screenshotDir: 'out/shots',
            mochaTimeoutMs: 4321,
            run: fakeRunner({}, [], () => {
                captured = seen.text();
            }),
        });

        // Env values are opaque strings, so they are JSON-escaped rather than
        // POSIX-normalised: a Windows path must stay a Windows path.
        const shots = path.join(path.resolve(root), 'out', 'shots');
        assert.ok(captured.includes(`${JSON.stringify(CW_SCREENSHOT_ENV)}: ${JSON.stringify(shots)}`), captured);
        assert.ok(captured.includes('grep: "discussion:demo"'), captured);
        assert.ok(captured.includes('timeout: 4321'), captured);
        assert.ok(captured.includes('demo.test.js'), captured);
    });

    test('CW_SCREENSHOT_DIR reaches the spawned process environment', async () => {
        const root = tempDir('env');
        const mapping = seedScenario(root, 'demo');
        const calls: RunCall[] = [];

        await runScenario(mapping, {
            rootDir: root,
            screenshotDir: 'out/shots',
            env: { CW_EXTRA: 'yes' },
            run: fakeRunner({}, calls, () => {
                writeFile(path.join(root, 'out', 'shots', '01.png'), pngHeader(1600, 1000));
            }),
        });

        const env = calls[0]?.options?.env ?? {};
        assert.strictEqual(env['CW_EXTRA'], 'yes', 'caller env must be merged through');
        assert.strictEqual(
            env[CW_SCREENSHOT_ENV],
            path.join(path.resolve(root), 'out', 'shots'),
        );
    });

    test('the run happens in the repository root, with the default timeout', async () => {
        const root = tempDir('cwd');
        const mapping = seedScenario(root, 'demo');
        const calls: RunCall[] = [];

        await runScenario(mapping, {
            rootDir: root,
            screenshotDir: 'out/shots',
            run: fakeRunner({}, calls, () => {
                writeFile(path.join(root, 'out', 'shots', '01.png'), pngHeader(1600, 1000));
            }),
        });

        assert.strictEqual(calls[0]?.options?.cwd, path.resolve(root));
        assert.strictEqual(calls[0]?.options?.timeoutMs, DEFAULT_SCENARIO_TIMEOUT_MS);
        assert.strictEqual(calls[0]?.command.args[calls[0].command.args.length - 1],
            path.join(path.resolve(root), 'out', 'test', 'e2e', 'discussion', GATE_CONFIG_FILE));
    });

    test('without a screenshot directory no capture is required', async () => {
        const root = tempDir('noshots');
        const mapping = seedScenario(root, 'demo');

        const result = await runScenario(mapping, { rootDir: root, run: fakeRunner() });

        assert.strictEqual(result.status, 'passed', result.error);
        assert.deepStrictEqual(result.screenshots, []);
    });
});

// ---------------------------------------------------------------------------
// failureExcerpt — what the reason says when a run fails
// ---------------------------------------------------------------------------

suite('discussionBot/scenarioGate — failureExcerpt', () => {
    test('takes mocha\'s numbered failure block and flattens it to one line', () => {
        const text = [
            '  discussion:demo',
            '  0 passing (7s)',
            '  1 failing',
            '',
            '  1) discussion:demo',
            '       starts the thing:',
            '     AssertionError: the command must be registered',
        ].join('\n');

        const excerpt = failureExcerpt(text);

        assert.ok(excerpt !== undefined);
        assert.ok(excerpt.startsWith('1) discussion:demo'), excerpt);
        assert.ok(excerpt.includes('AssertionError: the command must be registered'), excerpt);
        assert.ok(!excerpt.includes('\n'), 'the reason is a single line');
    });

    test('falls back to the first error line when there is no numbered block', () => {
        const excerpt = failureExcerpt('booting\nError: spawn ENOENT\nmore noise');

        assert.ok(excerpt !== undefined);
        assert.ok(excerpt.includes('spawn ENOENT'), excerpt);
    });

    test('a log with no failure text has no excerpt, so the caller keeps the tail', () => {
        assert.strictEqual(failureExcerpt('all quiet\nnothing to see'), undefined);
        assert.strictEqual(failureExcerpt(''), undefined);
    });

    test('a run that died at startup reports its cause, never the workbench noise', () => {
        // The soup the first `discussion-generate` gate printed *after* the sentence
        // that mattered: VS Code is upset about a proposal it finalized, about a
        // profile manifest it cannot rewrite, and about Electron's `url.parse()`.
        const text = [
            "Error: Activating extension 'Veverke.chatwizard' failed: Cannot find module",
            "    '/home/runner/work/ChatWizard/ChatWizard/dist/extension.js'",
            "Extension 'GitHub.remotehub' wants API proposal 'timeline' but that proposal DOES NOT EXIST. Likely, the proposal has been finalized (check 'vscode.d.ts') or was abandoned.",
            'Failed to create default profile extensions manifest in extensions installation folder.',
            "Unable to create file 'vscode-userdata:…/extensions.json' that already exists when overwrite flag is not set",
            '(node:3659) [DEP0169] DeprecationWarning: `url.parse()` behavior is not standardized',
            '1 test failed.',
            'Extension host test runner error 1 test failed.',
        ].join('\n');

        const excerpt = failureExcerpt(text);

        assert.ok(excerpt !== undefined, 'the missing module must be reported');
        assert.ok(excerpt.includes('Cannot find module'), excerpt);
        assert.ok(!excerpt.includes('API proposal'), excerpt);
        assert.ok(!excerpt.includes('DEP0169'), excerpt);
    });

    test('a run whose whole log is workbench noise has no excerpt at all', () => {
        const text = [
            "Extension 'GitHub.remotehub' wants API proposal 'timeline' but that proposal DOES NOT EXIST.",
            '(node:3659) [DEP0169] DeprecationWarning: `url.parse()` behavior is not standardized',
            '1 test failed.',
            'Extension host test runner error 1 test failed.',
        ].join('\n');

        assert.strictEqual(failureExcerpt(text), undefined);
    });

    test('the noise filter keeps every line that is not about the workbench', () => {
        const text = [
            'all quiet',
            '1 test failed.',
            'Extension host test runner error 1 test failed.',
            'DeprecationWarning: something old',
            'spawn ENOENT',
        ].join('\n');

        assert.strictEqual(withoutWorkbenchNoise(text), ['all quiet', 'spawn ENOENT'].join('\n'));
    });

    test('a huge stack trace cannot flood the reason', () => {
        const text = `1) discussion:demo\n${'at somewhere deep\n'.repeat(2000)}Error: boom\n`;

        const excerpt = failureExcerpt(text);

        assert.ok(excerpt !== undefined);
        assert.ok(excerpt.length <= MAX_FAILURE_EXCERPT_CHARS, String(excerpt.length));
    });
});

// ---------------------------------------------------------------------------
// verifyAll, the runner seam and the reporting helpers
// ---------------------------------------------------------------------------

suite('discussionBot/scenarioGate — verifyAll', () => {
    test('runs every mapping sequentially and returns one verdict each', async () => {
        const root = tempDir('verify-all');
        const first = seedScenario(root, 'first');
        seedScenario(root, 'second');
        const order: string[] = [];

        const results = await verifyAll([first, scenarioMapping('second'), scenarioMapping('third')], {
            rootDir: root,
            run: async (command) => {
                // `third` never reaches here: its spec does not exist.
                order.push(path.basename(command.args[command.args.length - 1]));
                return {
                    code: 1,
                    signal: null,
                    timedOut: false,
                    missingExecutable: false,
                    stdout: '',
                    stderr: 'failed on purpose',
                };
            },
        });

        assert.deepStrictEqual(results.map((result) => result.id), ['first', 'second', 'third']);
        assert.deepStrictEqual(results.map((result) => result.status), ['failed', 'failed', 'missing']);
        assert.deepStrictEqual(order, [GATE_CONFIG_FILE, GATE_CONFIG_FILE]);
    });

    test('an empty list is a no-op', async () => {
        assert.deepStrictEqual(await verifyAll([], { rootDir: REPO_ROOT }), []);
    });

    test('describeResult states the verdict, the duration and the reason', () => {
        const line = describeResult({
            id: 'demo',
            status: 'missing',
            durationMs: 12,
            error: 'no spec',
            screenshots: [],
        });

        assert.strictEqual(line, 'MISSING demo (12 ms, 0 screenshot(s)) — no spec');
    });

    test('describeResult omits the dash when there is no reason', () => {
        const line = describeResult({ id: 'demo', status: 'passed', durationMs: 5, screenshots: ['a.png'] });

        assert.strictEqual(line, 'PASSED  demo (5 ms, 1 screenshot(s))');
    });

    test('createScenarioRunner merges defaults with per-call options', async () => {
        const root = tempDir('runner-seam');
        const mapping = seedScenario(root, 'demo');
        const runner = createScenarioRunner({ rootDir: root, run: fakeRunner() });

        const result = await runner.run(mapping, { rootDir: root });

        assert.strictEqual(result.id, 'demo');
        assert.strictEqual(result.status, 'passed', result.error);
    });
});

suite('discussionBot/scenarioGate — listScreenshots', () => {
    test('returns only PNGs, sorted by name', () => {
        const dir = tempDir('list');
        for (const name of ['10-c.png', '02-a.png', '01-b.png', 'notes.txt']) {
            writeFile(path.join(dir, name), pngHeader(1600, 1000));
        }

        assert.deepStrictEqual(
            listScreenshots(dir).map((file) => path.basename(file)),
            ['01-b.png', '02-a.png', '10-c.png'],
        );
    });

    test('a missing directory is an empty list', () => {
        assert.deepStrictEqual(listScreenshots(path.join(os.tmpdir(), 'cw-gate-does-not-exist')), []);
    });
});

// ---------------------------------------------------------------------------
// spawnCommand — the one place that spawns, exercised with a tiny real process
// ---------------------------------------------------------------------------

suite('discussionBot/scenarioGate — spawnCommand', () => {
    test('captures the exit code and streams complete lines', async () => {
        const lines: string[] = [];

        const result = await spawnCommand(
            { cmd: process.execPath, args: ['-e', "console.log('one'); console.error('two')"] },
            { onLine: (stream: 'stdout' | 'stderr', line: string) => lines.push(`${stream}:${line}`) },
        );

        assert.strictEqual(result.code, 0);
        assert.strictEqual(result.timedOut, false);
        assert.ok(result.stdout.includes('one'));
        assert.ok(lines.includes('stdout:one'), lines.join(','));
        assert.ok(lines.includes('stderr:two'), lines.join(','));
    });

    test('an unknown executable reports missingExecutable instead of throwing', async () => {
        const result = await spawnCommand({ cmd: 'cw-definitely-not-a-binary', args: [] });

        assert.strictEqual(result.missingExecutable, true);
        assert.strictEqual(result.code, null);
    });

    test('a hung process is killed at the timeout', async () => {
        const result = await spawnCommand(
            { cmd: process.execPath, args: ['-e', 'setTimeout(() => {}, 30000)'] },
            { timeoutMs: 200 },
        );

        assert.strictEqual(result.timedOut, true);
    });

    test('a non-zero exit code is reported as-is', async () => {
        const result = await spawnCommand({ cmd: process.execPath, args: ['-e', 'process.exit(3)'] });

        assert.strictEqual(result.code, 3);
    });
});
