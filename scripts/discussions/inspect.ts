/**
 * scripts/discussions/inspect.ts
 *
 * Phase 1 CLI — prints the feature inventory the Documentation Analyzer
 * extracted from `.github/discussion-bot.yml`'s `sources`.
 *
 * This is the debugging entrypoint for every later phase: when a generated
 * article says something the documentation does not, the first question is
 * always "what did the analyzer actually see?".
 *
 * Usage:
 *   npx tsx scripts/discussions/inspect.ts                 # JSON inventory
 *   npx tsx scripts/discussions/inspect.ts --summary       # one line per feature
 *   npx tsx scripts/discussions/inspect.ts --root <dir>    # another checkout
 *
 * Exit codes: `0` success (including "the bot is disabled"), `1` any error.
 * Warnings (a source that does not exist, say) go to **stderr** so the JSON on
 * stdout stays pipeable.
 */

import * as path from 'path';
import { BotDisabledError, ConfigError, assertEnabled, loadConfig } from '../../src/discussionBot/config';
import { analyzeSources, readSources } from '../../src/discussionBot/docAnalyzer';
import type { AnalyzerWarning, FeatureInventory } from '../../src/discussionBot/types';

interface InspectOptions {
    rootDir: string;
    summary: boolean;
}

const USAGE = [
    'Usage: tsx scripts/discussions/inspect.ts [--root <dir>] [--summary]',
    '',
    '  --root <dir>   repository to inspect (default: the current directory)',
    '  --summary      print one line per feature instead of the JSON inventory',
].join('\n');

function parseArgs(argv: readonly string[]): InspectOptions {
    const options: InspectOptions = { rootDir: process.cwd(), summary: false };

    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index];
        if (arg === '--summary') {
            options.summary = true;
        } else if (arg === '--root') {
            const value = argv[index + 1];
            if (value === undefined) { throw new Error(`--root needs a directory\n\n${USAGE}`); }
            options.rootDir = path.resolve(value);
            index++;
        } else {
            throw new Error(`unknown argument "${arg}"\n\n${USAGE}`);
        }
    }
    return options;
}

function printSummary(inventory: FeatureInventory): void {
    const idWidth = Math.max(4, ...inventory.features.map((feature) => feature.id.length));
    const useCaseWidth = 8;

    console.log(
        `${'id'.padEnd(idWidth)}  ${'useCases'.padEnd(useCaseWidth)}  ${'refs'.padEnd(4)}  name`,
    );
    for (const feature of inventory.features) {
        console.log(
            `${feature.id.padEnd(idWidth)}  ${String(feature.useCases.length).padEnd(useCaseWidth)}`
                + `  ${String(feature.sectionRefs.length).padEnd(4)}  ${feature.name}`,
        );
    }
    console.log(`\n${inventory.features.length} feature(s)`);
}

function reportWarnings(warnings: readonly AnalyzerWarning[]): void {
    for (const warning of warnings) {
        console.error(`[inspect] warning: ${warning.source}: ${warning.message}`);
    }
}

function main(): number {
    const options = parseArgs(process.argv.slice(2));
    const config = loadConfig(options.rootDir);
    assertEnabled(config);

    const read = readSources(options.rootDir, config.sources);
    const inventory = analyzeSources(read.files);
    const warnings = [...read.warnings, ...inventory.warnings];

    if (options.summary) {
        printSummary(inventory);
    } else {
        console.log(JSON.stringify(inventory, null, 2));
    }
    reportWarnings(warnings);

    return 0;
}

try {
    process.exitCode = main();
} catch (error) {
    if (error instanceof BotDisabledError) {
        // An opted-out repository is a normal outcome, not a failure.
        console.log(error.message);
        process.exitCode = 0;
    } else if (error instanceof ConfigError) {
        console.error(`[inspect] ${error.message}`);
        process.exitCode = 1;
    } else {
        console.error(`[inspect] ${(error as Error).message}`);
        process.exitCode = 1;
    }
}
