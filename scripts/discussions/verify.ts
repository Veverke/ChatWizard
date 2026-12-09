/**
 * scripts/discussions/verify.ts
 *
 * Phase 3 CLI — runs the E2E gate for one or more scenarios and reports the three
 * verdicts (`passed` / `missing` / `failed`).
 *
 * This is the manual entrypoint for the gate: generating an article (Phase 5)
 * calls `verifyAll` in-process, but a reviewer who wants to know *why* a topic is
 * blocked needs a command that runs the scenario and prints the reason.
 *
 * Usage:
 *   npx tsx scripts/discussions/verify.ts                       # every catalog scenario
 *   npx tsx scripts/discussions/verify.ts --scenario search-semantic-topic
 *   npx tsx scripts/discussions/verify.ts --scenario a --scenario b
 *   npx tsx scripts/discussions/verify.ts --shots out/cw-shots   # keep the PNGs
 *   npx tsx scripts/discussions/verify.ts --root ../other-repo
 *
 * Exit codes: `0` every scenario passed (or the bot is disabled), `1` unexpected
 * error, `3` the gate blocked at least one scenario. A blocked scenario is a
 * *neutral* outcome in CI — an unready feature is normal, not a failure.
 *
 * Screenshots land in `out/cw-shots` by default: `out/` is git-ignored, so a run
 * never leaves anything to commit by accident.
 */

import * as path from 'path';
import { BotDisabledError, ConfigError, assertEnabled, loadConfig } from '../../src/discussionBot/config';
import {
    describeResult,
    scenarioMapping,
    verifyAll,
} from '../../src/discussionBot/scenarioGate';
import type { ScenarioMapping } from '../../src/discussionBot/types';
import { gateCliPath } from './host';

interface VerifyOptions {
    rootDir: string;
    /** Catalog scenario ids to run; empty means "every scenario in the catalog". */
    scenarios: string[];
    /** Directory the PNGs are written into, relative to the root unless absolute. */
    screenshotDir: string;
    /** Stream every output line of the underlying `vscode-test` run. */
    verbose: boolean;
}

/** Default screenshot directory: inside `out/`, which is already git-ignored. */
const DEFAULT_SCREENSHOT_DIR = 'out/cw-shots';

const USAGE = [
    'Usage: tsx scripts/discussions/verify.ts [--root <dir>] [--scenario <id>]…'
        + ' [--shots <dir>] [--verbose]',
    '',
    '  --root <dir>       repository to verify scenarios in (default: the current directory)',
    '  --scenario <id>    catalog scenario id; repeatable, default: every catalog scenario',
    '  --shots <dir>      where the PNGs go (default: out/cw-shots)',
    '  --verbose          stream the vscode-test output',
].join('\n');

function parseArgs(argv: readonly string[]): VerifyOptions {
    const options: VerifyOptions = {
        rootDir: process.cwd(),
        scenarios: [],
        screenshotDir: DEFAULT_SCREENSHOT_DIR,
        verbose: false,
    };

    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index];
        if (arg === '--verbose') {
            options.verbose = true;
        } else if (arg === '--root') {
            const value = argv[index + 1];
            if (value === undefined) { throw new Error(`--root needs a directory\n\n${USAGE}`); }
            options.rootDir = path.resolve(value);
            index++;
        } else if (arg === '--scenario') {
            const value = argv[index + 1];
            if (value === undefined) { throw new Error(`--scenario needs an id\n\n${USAGE}`); }
            options.scenarios.push(value);
            index++;
        } else if (arg === '--shots') {
            const value = argv[index + 1];
            if (value === undefined) { throw new Error(`--shots needs a directory\n\n${USAGE}`); }
            options.screenshotDir = value;
            index++;
        } else {
            throw new Error(`unknown argument "${arg}"\n\n${USAGE}`);
        }
    }

    return options;
}

/** Catalog scenario ids, de-duplicated and in catalog order. */
function catalogScenarios(scenarios: readonly string[]): string[] {
    return [...new Set(scenarios.filter((id) => id !== ''))];
}

async function main(): Promise<number> {
    const options = parseArgs(process.argv.slice(2));
    const config = loadConfig(options.rootDir);
    assertEnabled(config);

    const ids = options.scenarios.length > 0
        ? options.scenarios
        : catalogScenarios(config.topics.catalog.map((entry) => entry.scenario));

    if (ids.length === 0) {
        console.log('[verify] the catalog names no scenario; nothing to verify');
        return 0;
    }

    const mappings: ScenarioMapping[] = ids.map((id) => scenarioMapping(id));
    console.log(
        `[verify] ${mappings.length} scenario(s); screenshots → ${options.screenshotDir}`,
    );

    const cliPath = gateCliPath();
    const results = await verifyAll(mappings, {
        rootDir: options.rootDir,
        screenshotDir: options.screenshotDir,
        ...(cliPath === undefined ? {} : { cliPath }),
        ...(options.verbose
            ? { onLine: (stream: 'stdout' | 'stderr', line: string) => console.log(`  ${stream}: ${line}`) }
            : {}),
    });

    for (const result of results) {
        console.log(`[verify] ${describeResult(result)}`);
    }

    const blocked = results.filter((result) => result.status !== 'passed');
    if (blocked.length > 0) {
        // Exit code 3: the gate blocked publication. Neutral, not a failure.
        console.log(`\n[verify] ${blocked.length} of ${results.length} scenario(s) blocked publication`);
        return 3;
    }

    console.log(`\n[verify] all ${results.length} scenario(s) passed`);
    return 0;
}

main()
    .then((code) => {
        process.exitCode = code;
    })
    .catch((error: unknown) => {
        if (error instanceof BotDisabledError) {
            // An opted-out repository is a normal outcome, not a failure.
            console.log(error.message);
            process.exitCode = 0;
            return;
        }
        if (error instanceof ConfigError) {
            console.error(`[verify] ${error.message}`);
            process.exitCode = 1;
            return;
        }
        console.error(`[verify] ${(error as Error).message}`);
        process.exitCode = 1;
    });
