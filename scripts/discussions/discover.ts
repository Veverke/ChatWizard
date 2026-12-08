/**
 * scripts/discussions/discover.ts
 *
 * Phase 2 CLI — ranks the curated topic catalog and merges the result into the
 * registry (`tracking.file`, `discussion-registry.json` by default).
 *
 * This is the only part of discovery that touches the filesystem: the scoring
 * itself lives in `src/discussionBot/topicSelector.ts` and is a pure function of
 * (catalog, inventory, registry). Everything host-specific stays here — the
 * scenario-spec convention, the registry path and the terminal output.
 *
 * Usage:
 *   npx tsx scripts/discussions/discover.ts                # rank + write registry
 *   npx tsx scripts/discussions/discover.ts --dry-run       # rank, write nothing
 *   npx tsx scripts/discussions/discover.ts --why <topicId> # score breakdown
 *   npx tsx scripts/discussions/discover.ts --top 5         # shorter table
 *   npx tsx scripts/discussions/discover.ts --root <dir>    # another checkout
 *
 * Exit codes: `0` success (including "nothing to publish" and "the bot is
 * disabled"), `1` any error. Warnings go to **stderr** so the ranking on stdout
 * stays pipeable.
 */

import * as fs from 'fs';
import * as path from 'path';
import { BotDisabledError, ConfigError, assertEnabled, loadConfig } from '../../src/discussionBot/config';
import { analyzeSources, readSources, toPosixPath } from '../../src/discussionBot/docAnalyzer';
import { loadRegistry, saveRegistry } from '../../src/discussionBot/registry';
import {
    buildCandidates,
    mergeRankedTopics,
    proposeFromInventory,
    scoreCandidates,
    selectNext,
    toCandidate,
} from '../../src/discussionBot/topicSelector';
import type {
    AnalyzerWarning,
    ScenarioStatus,
    ScoredTopic,
    TopicCandidate,
} from '../../src/discussionBot/types';

interface DiscoverOptions {
    rootDir: string;
    dryRun: boolean;
    top: number;
    /** When set, only the score breakdown of this topic is printed. */
    why?: string;
}

/** Longest ranking printed; a longer catalog is truncated, never dumped. */
const DEFAULT_TOP = 10;

/**
 * Where Phase 3's scenario specs live.
 *
 * Discovery never *runs* a scenario — it only asks whether the spec exists, so
 * that a topic whose demonstration is not written yet cannot be picked. The
 * authoritative verdict (`passed` / `failed`) comes from the gate at generate
 * time; "exists" therefore means "no gate penalty yet", not "verified".
 */
const SCENARIO_SPEC_RELATIVE_DIR = path.join('test', 'e2e', 'discussion');

const USAGE = [
    'Usage: tsx scripts/discussions/discover.ts [--root <dir>] [--dry-run] [--top <n>] [--why <topicId>]',
    '',
    '  --root <dir>     repository to rank topics for (default: the current directory)',
    '  --dry-run        print the ranking without writing the registry',
    '  --top <n>        how many rows to print (default: 10)',
    '  --why <topicId>  print every scoring term for one topic and exit',
].join('\n');

function parseArgs(argv: readonly string[]): DiscoverOptions {
    const options: DiscoverOptions = { rootDir: process.cwd(), dryRun: false, top: DEFAULT_TOP };

    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index];
        if (arg === '--dry-run') {
            options.dryRun = true;
        } else if (arg === '--root') {
            const value = argv[index + 1];
            if (value === undefined) { throw new Error(`--root needs a directory\n\n${USAGE}`); }
            options.rootDir = path.resolve(value);
            index++;
        } else if (arg === '--top') {
            const value = argv[index + 1];
            if (value === undefined) { throw new Error(`--top needs a number\n\n${USAGE}`); }
            const top = Number(value);
            if (!Number.isInteger(top) || top < 1) {
                throw new Error(`--top expects a positive whole number, got "${value}"\n\n${USAGE}`);
            }
            options.top = top;
            index++;
        } else if (arg === '--why') {
            const value = argv[index + 1];
            if (value === undefined) { throw new Error(`--why needs a topicId\n\n${USAGE}`); }
            options.why = value;
            index++;
        } else {
            throw new Error(`unknown argument "${arg}"\n\n${USAGE}`);
        }
    }
    return options;
}

/**
 * Which catalog scenarios have no spec on disk.
 *
 * Only `missing` is recorded: an existing spec is not evidence that the feature
 * works, so discovery stays silent about it and the gate decides later.
 */
function missingScenarios(
    rootDir: string,
    candidates: readonly TopicCandidate[],
): Record<string, ScenarioStatus> {
    const statuses: Record<string, ScenarioStatus> = {};

    for (const candidate of candidates) {
        if (candidate.scenario === '' || statuses[candidate.scenario] !== undefined) { continue; }

        const specPath = path.join(rootDir, SCENARIO_SPEC_RELATIVE_DIR, `${candidate.scenario}.test.ts`);
        if (!fs.existsSync(specPath)) {
            statuses[candidate.scenario] = 'missing';
        }
    }

    return statuses;
}

function printRanking(scored: readonly ScoredTopic[], top: number): void {
    const rows = scored.slice(0, top);
    if (rows.length === 0) {
        console.log('(the catalog is empty)');
        return;
    }

    const idWidth = Math.max(7, ...rows.map((row) => row.topicId.length));
    const featureWidth = Math.max(7, ...rows.map((row) => row.feature.length));

    console.log(
        `${'rank'.padEnd(4)}  ${'score'.padEnd(7)}  ${'topicId'.padEnd(idWidth)}  `
            + `${'feature'.padEnd(featureWidth)}  scenario`,
    );
    rows.forEach((topic, index) => {
        console.log(
            `${String(index + 1).padEnd(4)}  ${topic.score.toFixed(3).padEnd(7)}  `
                + `${topic.topicId.padEnd(idWidth)}  ${topic.feature.padEnd(featureWidth)}  `
                + `${topic.scenario === '' ? '(none)' : topic.scenario}`,
        );
    });
}

/** `--why <topicId>`: the full, explainable score of one topic. */
function explain(scored: readonly ScoredTopic[], topicId: string): number {
    const topic = scored.find((entry) => entry.topicId === topicId);
    if (topic === undefined) {
        console.error(
            `[discover] no candidate with topicId "${topicId}". Known ids: `
                + `${scored.map((entry) => entry.topicId).join(', ') || '(none)'}`,
        );
        return 1;
    }

    const termWidth = Math.max(12, ...topic.breakdown.map((entry) => entry.term.length));

    console.log(`topicId:  ${topic.topicId}`);
    console.log(`title:    ${topic.title}`);
    console.log(`feature:  ${topic.feature}${topic.featureDescription === '' ? '' : ` — ${topic.featureDescription}`}`);
    console.log(`scenario: ${topic.scenario === '' ? '(none)' : topic.scenario}`);
    console.log(`score:    ${topic.score.toFixed(3)}`);
    console.log('\nbreakdown:');
    for (const entry of topic.breakdown) {
        const value = entry.value >= 0 ? `+${entry.value.toFixed(3)}` : entry.value.toFixed(3);
        console.log(
            `  ${entry.term.padEnd(termWidth)}  ${value.padStart(8)}  `
                + `${(entry.source ?? 'config').padEnd(8)}  ${entry.note ?? ''}`,
        );
    }

    for (const warning of topic.warnings) {
        console.error(`[discover] warning: ${topic.topicId}: ${warning}`);
    }
    return 0;
}

function reportWarnings(warnings: readonly AnalyzerWarning[]): void {
    for (const warning of warnings) {
        console.error(`[discover] warning: ${warning.source}: ${warning.message}`);
    }
}

function main(): number {
    const options = parseArgs(process.argv.slice(2));
    const config = loadConfig(options.rootDir);
    assertEnabled(config);

    const read = readSources(options.rootDir, config.sources);
    const inventory = analyzeSources(read.files);
    const registryPath = path.join(options.rootDir, config.tracking.file);
    const registry = loadRegistry(registryPath);

    const candidates = buildCandidates(config, inventory);
    const scored = scoreCandidates(candidates, registry, [], config, {
        // Discovery has no token, so no GitHub titles to dedup against; the
        // generate step (Phase 5) passes the real ones.
        scenarioStatuses: missingScenarios(options.rootDir, candidates),
    });

    if (options.why !== undefined) {
        return explain(scored, options.why);
    }

    printRanking(scored, options.top);

    const selection = selectNext(scored, {
        count: 1,
        requireE2E: config.publishing.requireE2ETest,
    });
    if (selection.topics.length > 0) {
        const next = selection.topics[0];
        console.log(`\nnext: ${next.topicId} (score ${next.score.toFixed(3)})`);
    } else {
        console.log(`\nnext: none — ${selection.reason ?? 'nothing to publish'}`);
    }

    const proposed = proposeFromInventory(inventory, registry, config);
    for (const proposal of proposed.proposals) {
        console.log(`proposal: ${proposal.topicId} — ${proposal.title}`);
    }

    const nextRegistry = mergeRankedTopics(proposed.registry, scored.map(toCandidate));
    const registryFile = toPosixPath(config.tracking.file);

    if (JSON.stringify(nextRegistry) === JSON.stringify(registry)) {
        console.log(`\n${registryFile}: unchanged (${nextRegistry.topics.length} topic(s))`);
    } else if (options.dryRun) {
        console.log(
            `\n${registryFile}: would be updated (${nextRegistry.topics.length} topic(s)); `
                + '--dry-run, nothing written',
        );
    } else {
        saveRegistry(registryPath, nextRegistry);
        console.log(`\n${registryFile}: updated (${nextRegistry.topics.length} topic(s))`);
    }

    reportWarnings([
        ...read.warnings,
        ...inventory.warnings,
        ...candidates.flatMap((candidate) =>
            candidate.warnings.map((message) => ({ source: candidate.topicId, message })),
        ),
    ]);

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
        console.error(`[discover] ${error.message}`);
        process.exitCode = 1;
    } else {
        console.error(`[discover] ${(error as Error).message}`);
        process.exitCode = 1;
    }
}
