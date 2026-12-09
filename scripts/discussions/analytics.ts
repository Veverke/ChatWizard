/**
 * scripts/discussions/analytics.ts
 *
 * Phase 7 CLI — the weekly collection that closes the loop.
 *
 * Reads the published discussion numbers out of the registry, asks GitHub what each
 * one actually did (comments, reactions, upvotes, answered), appends a sample to
 * `registry.performance` (rolling window of 8 per discussion), and lets
 * `applyLearning` nudge the novelty of the unpublished topics that share the
 * engaging feature.
 *
 * This is where the engine stops being pure again: the token and
 * `GITHUB_REPOSITORY` from the environment, the runtime's `fetch`, the checkout
 * root, the registry file, the clock (`--collected-at`).
 * `src/discussionBot/analytics.ts` receives all of it as parameters (the folder
 * rule in `types.ts`).
 *
 * There is no view count anywhere in this file, and there cannot be one: no GitHub
 * API exposes Discussion views, so the registry has no `views` field at all.
 *
 * Usage:
 *   npx tsx scripts/discussions/analytics.ts                   # collect + learn
 *   npx tsx scripts/discussions/analytics.ts --dry-run          # print, write nothing
 *   npx tsx scripts/discussions/analytics.ts --repo o/r         # another repository
 *   npx tsx scripts/discussions/analytics.ts --collected-at 2026-12-08T10:00:00Z
 *
 * Environment:
 *   DISCUSSION_BOT_TOKEN   a PAT with Discussions: read/write. **`GITHUB_TOKEN`
 *                          cannot read Discussions for this pipeline.**
 *   GITHUB_REPOSITORY      `owner/repo`; Actions sets it for every job. Locally the
 *                          value is read from `git config remote.origin.url`.
 *
 * Exit codes: `0` collected (or nothing to collect), `1` any error. Unlike the
 * publish job there is no "neutral" code: a failed collection leaves the registry a
 * week stale, and a red run is the honest signal for that.
 */

import * as path from 'path';
import {
    MAX_NOVELTY_ADJUSTMENT,
    MIN_FAMILY_ENTRIES,
    applyLearning,
    engagementScore,
    fetchDiscussionMetrics,
    latestPerformance,
    mergePerformance,
    toPerformanceEntries,
} from '../../src/discussionBot/analytics';
import type { LearningResult, MetricsPayload } from '../../src/discussionBot/analytics';
import { BotDisabledError, ConfigError, assertEnabled, loadConfig } from '../../src/discussionBot/config';
import { toPosixPath } from '../../src/discussionBot/docAnalyzer';
import { GitHubError, createClient } from '../../src/discussionBot/githubClient';
import { REPOSITORY_ENV, TOKEN_ENV } from '../../src/discussionBot/prPublisher';
import { loadRegistry, saveRegistry } from '../../src/discussionBot/registry';
import type { PerformanceEntry, Registry } from '../../src/discussionBot/types';
import { globalFetch, resolveEndpoints, resolveRepository } from './host';

interface AnalyticsOptions {
    rootDir: string;
    /** Print every delta, write nothing. */
    dryRun: boolean;
    /** ISO timestamp recorded as `collectedAt`; defaults to now. */
    collectedAt: string;
    /** `owner/repo` override for a local run against another repository. */
    repository?: { owner: string; repo: string };
}

const EXIT = { ok: 0, error: 1 } as const;

const USAGE = [
    'Usage: tsx scripts/discussions/analytics.ts [--root <dir>] [--dry-run]',
    '         [--repo <owner/repo>] [--collected-at <iso timestamp>]',
    '',
    '  --root <dir>            repository to collect for (default: the current directory)',
    '  --dry-run               print the deltas without writing the registry',
    '  --repo <o/r>            owner/repo (default: GITHUB_REPOSITORY, then the origin remote)',
    '  --collected-at <iso>    collectedAt recorded in the registry (default: now, UTC)',
].join('\n');

function parseArgs(argv: readonly string[]): AnalyticsOptions {
    const options: AnalyticsOptions = {
        rootDir: process.cwd(),
        dryRun: false,
        collectedAt: new Date().toISOString(),
    };

    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index];
        const next = (what: string): string => {
            const value = argv[index + 1];
            if (value === undefined) { throw new Error(`${arg} needs ${what}\n\n${USAGE}`); }
            index++;
            return value;
        };

        if (arg === '--dry-run') {
            options.dryRun = true;
        } else if (arg === '--root') {
            options.rootDir = path.resolve(next('a directory'));
        } else if (arg === '--repo') {
            const value = next('an owner/repo pair');
            const [owner, repo] = value.split('/');
            if (owner === undefined || repo === undefined || owner === '' || repo === '') {
                throw new Error(`--repo expects owner/repo, got "${value}"\n\n${USAGE}`);
            }
            options.repository = { owner, repo };
        } else if (arg === '--collected-at') {
            const value = next('an ISO timestamp');
            if (Number.isNaN(Date.parse(value))) {
                throw new Error(`--collected-at expects an ISO timestamp, got "${value}"\n\n${USAGE}`);
            }
            options.collectedAt = value;
        } else {
            throw new Error(`unknown argument "${arg}"\n\n${USAGE}`);
        }
    }

    return options;
}

/** `12 (+3)`, or `12 (first sample)` when there is nothing to compare with. */
function delta(before: number | undefined, after: number): string {
    if (before === undefined) { return `${after} (first sample)`; }
    const change = after - before;
    return change === 0 ? `${after} (no change)` : `${after} (${change > 0 ? '+' : ''}${change})`;
}

/** `+1` / `0` / `-1`, so a positive number always carries its sign. */
function signed(value: number): string {
    return value > 0 ? `+${value}` : String(value);
}

/**
 * One line per published discussion: what GitHub says now, next to what the last
 * collection said. This is the output a human can hold against the browser.
 */
function reportCollection(
    registry: Registry,
    payload: MetricsPayload,
    entries: Record<string, PerformanceEntry>,
): void {
    for (const number of payload.requested) {
        const entry = entries[String(number)];
        if (entry === undefined) { continue; }

        if (entry.missing === true) {
            console.log(`  #${number}: missing — GitHub no longer returns it, recorded so the loss`
                + ' stays visible');
            continue;
        }

        const before = latestPerformance(registry, number);
        const answered = before === undefined
            ? String(entry.isAnswered)
            : `${before.isAnswered} -> ${entry.isAnswered}`;
        console.log(
            `  #${number}  comments ${delta(before?.comments, entry.comments)}`
                + `  reactions ${delta(before?.reactions, entry.reactions)}`
                + `  upvotes ${delta(before?.upvotes, entry.upvotes)}`
                + `  answered ${answered}`
                + `  engagement ${engagementScore(entry).toFixed(1)}`,
        );
    }
}

/** The learning step's story: the split, each family, and every topic that moved. */
function reportLearning(result: LearningResult): void {
    if (result.median === undefined) {
        console.log('[analytics] no performance sample yet: the scoring policy is unchanged');
        return;
    }

    console.log(`[analytics] repository median engagement: ${result.median.toFixed(1)}`);
    for (const family of result.families) {
        const direction = family.meanEngagement > result.median
            ? '+1'
            : family.meanEngagement < result.median ? '-1' : '0';
        const note = family.published >= MIN_FAMILY_ENTRIES
            ? ''
            : ` (needs ${MIN_FAMILY_ENTRIES} published to steer)`;
        console.log(
            `  family ${family.family}: ${family.meanEngagement.toFixed(1)} over`
                + ` ${family.published} published -> ${direction} novelty${note}`,
        );
    }

    for (const adjustment of result.adjustments) {
        console.log(`[analytics] novelty ${adjustment.topicId}:`
            + ` ${signed(adjustment.previous)} -> ${signed(adjustment.next)}`
            + ` (family ${adjustment.family}, cap ±${MAX_NOVELTY_ADJUSTMENT})`);
    }
    if (result.adjustments.length === 0) {
        console.log('[analytics] no novelty adjustment changed');
    }
}

async function main(): Promise<number> {
    const options = parseArgs(process.argv.slice(2));
    const config = loadConfig(options.rootDir);
    assertEnabled(config);

    const registryPath = path.join(options.rootDir, config.tracking.file);
    const registry = loadRegistry(registryPath);

    const numbers = [...new Set(registry.published.map((entry) => entry.discussionNumber))]
        .sort((left, right) => left - right);
    if (numbers.length === 0) {
        console.log('[analytics] the registry has no published discussion: nothing to collect');
        return EXIT.ok;
    }

    const resolved = resolveRepository(options.rootDir);
    const repository = options.repository ?? resolved.target;
    if (repository === undefined) {
        console.error(`[analytics] cannot tell which repository to collect from: ${REPOSITORY_ENV} is`
            + ' not set and the origin remote is not a GitHub URL. Pass --repo <owner/repo>');
        return EXIT.error;
    }
    for (const note of resolved.notes) { console.log(`[analytics] ${note}`); }

    const token = (process.env[TOKEN_ENV] ?? '').trim();
    if (token === '') {
        console.error(`[analytics] cannot collect metrics: ${TOKEN_ENV} is not set. It has to be a`
            + ' personal access token with Discussions: read/write — GITHUB_TOKEN cannot read'
            + ' Discussions for this pipeline.');
        return EXIT.error;
    }

    console.log(`[analytics] collecting ${numbers.length} discussion(s) from`
        + ` ${repository.owner}/${repository.repo}`);

    const client = createClient({
        token,
        owner: repository.owner,
        repo: repository.repo,
        endpoint: resolveEndpoints().graphqlUrl,
        fetchImpl: globalFetch(),
    });

    const payload = await fetchDiscussionMetrics(client, numbers);
    console.log(`[analytics] ${payload.found.length} found,`
        + ` ${payload.requested.length - payload.found.length} missing`);

    const entries = toPerformanceEntries(payload, options.collectedAt);
    reportCollection(registry, payload, entries);

    const collected = mergePerformance(registry, entries);
    const learned = applyLearning(collected, config);
    reportLearning(learned);

    const registryFile = toPosixPath(config.tracking.file);
    if (JSON.stringify(learned.registry) === JSON.stringify(registry)) {
        console.log(`[analytics] ${registryFile}: unchanged`);
    } else if (options.dryRun) {
        console.log(`[analytics] ${registryFile}: would be updated, but --dry-run writes nothing`);
    } else {
        saveRegistry(registryPath, learned.registry);
        console.log(`[analytics] ${registryFile}: updated`
            + ` (${registry.published.length} published,`
            + ` ${Object.keys(learned.registry.performance).length} tracked)`);
    }

    return EXIT.ok;
}

main()
    .then((code) => {
        process.exitCode = code;
    })
    .catch((error: unknown) => {
        if (error instanceof BotDisabledError) {
            // An opted-out repository is a normal outcome, not a failure.
            console.log(error.message);
            process.exitCode = EXIT.ok;
            return;
        }
        if (error instanceof ConfigError || error instanceof GitHubError) {
            console.error(`[analytics] ${error.message}`);
            process.exitCode = EXIT.error;
            return;
        }
        console.error(`[analytics] ${(error as Error).message}`);
        process.exitCode = EXIT.error;
    });
