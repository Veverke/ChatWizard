/**
 * scripts/e2e/support/fakeGate.ts
 *
 * A stand-in for `@vscode/test-cli`, pointed at by `CW_VSCODE_TEST_CLI`.
 *
 * The gate itself is exercised for real: this suite does not touch it — it writes
 * the temporary config, builds the command, spawns a **child process**, reads
 * `CW_SCREENSHOT_DIR`, maps the exit code and collects the PNGs. The only thing
 * replaced is VS Code, because a sandbox has no display and a CI job that booted one
 * per scenario would take longer than the rest of the pipeline.
 *
 * The stub is deliberately dumb and honest: it records the config it was handed (so
 * the scenario can assert `files`/`grep`/timeout), and it writes real PNGs or fails
 * with a real stderr message, depending on `FAKE_GATE_MODE`.
 */

import * as fs from 'fs';
import * as path from 'path';
import { makePng } from './harness';

/** How the stub should behave for one gate run. */
export type GateMode = 'pass' | 'fail' | 'nopng';

/** The handle a scenario keeps. */
export interface FakeGate {
    /** Absolute path of the stub's entry; export as `CW_VSCODE_TEST_CLI`. */
    cliPath: string;
    /** The environment the CLI needs so the stub behaves as asked. */
    env(mode: GateMode): Record<string, string>;
    /** Whether the stub ran at all. */
    ran(): boolean;
    /** The generated config the stub was handed, verbatim. */
    capturedConfig(): string | undefined;
    /** Forgets the previous run, so "did it run again?" is answerable. */
    reset(): void;
}

/** The stub, as a standalone ESM script (nothing about it is TypeScript). */
const STUB = `import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const index = argv.indexOf('--config');
const config = index >= 0 ? argv[index + 1] : '';
const mode = process.env.FAKE_GATE_MODE || 'pass';

fs.writeFileSync(path.join(here, 'ran.txt'), mode + '\\n');
if (!config) {
    process.stderr.write('the gate did not pass --config\\n');
    process.exit(2);
}
fs.copyFileSync(config, path.join(here, 'captured-config.mjs'));

if (mode === 'fail') {
    process.stderr.write('AssertionError: the panel never appeared in time\\n');
    process.exit(1);
}
if (mode === 'nopng') {
    process.exit(0);
}

const target = process.env.CW_SCREENSHOT_DIR;
if (!target) {
    process.stderr.write('CW_SCREENSHOT_DIR is not set, so nothing can be captured\\n');
    process.exit(2);
}
fs.mkdirSync(target, { recursive: true });
for (const name of ['01-query.png', '02-results.png', '03-session.png']) {
    fs.copyFileSync(process.env.FAKE_GATE_PNG, path.join(target, name));
}
process.exit(0);
`;

/**
 * Writes the stub into `directory` and returns the handle.
 *
 * A real PNG is written next to it once: the stub copies it, so what the collector
 * validates is an actual screenshot-shaped file, not a placeholder.
 */
export function createFakeGate(directory: string): FakeGate {
    const gateDir = path.join(directory, 'gate');
    fs.mkdirSync(gateDir, { recursive: true });

    const cliPath = path.join(gateDir, 'bin.mjs');
    const pngPath = path.join(gateDir, 'frame.png');
    const ranFile = path.join(gateDir, 'ran.txt');
    const capturedFile = path.join(gateDir, 'captured-config.mjs');

    fs.writeFileSync(cliPath, STUB, 'utf8');
    fs.writeFileSync(pngPath, makePng());

    return {
        cliPath,
        env: (mode) => ({
            CW_VSCODE_TEST_CLI: cliPath,
            FAKE_GATE_MODE: mode,
            FAKE_GATE_PNG: pngPath,
        }),
        ran: () => fs.existsSync(ranFile),
        capturedConfig: () => (fs.existsSync(capturedFile)
            ? fs.readFileSync(capturedFile, 'utf8')
            : undefined),
        reset: () => {
            fs.rmSync(ranFile, { force: true });
            fs.rmSync(capturedFile, { force: true });
        },
    };
}
