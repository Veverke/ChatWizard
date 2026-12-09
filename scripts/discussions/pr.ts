/**
 * scripts/discussions/pr.ts
 *
 * Phase 5 CLI — the whole cycle: pick a topic, prove it with the E2E gate,
 * generate the article, validate it, push one branch and open (or update) one pull
 * request.
 *
 * This is the file where the engine stops being pure. Everything host-specific
 * lives here on purpose: `git` through `spawnSync`, the token and
 * `GITHUB_REPOSITORY` from the environment, the runtime's `fetch`, the capture
 * directory. `src/discussionBot/prPublisher.ts` receives all of it as seams, so it
 * stays a pure function of its arguments (the folder rule in `types.ts`).
 *
 * The order is the safety property:
 *
 *   selection → gate → generate → polish → validate → write files
 *             → (--dry-run stops here)
 *             → credentials → commit + push → PR
 *
 * Nothing is pushed when the gate blocks, when validation fails or when the
 * credentials are missing: in each of those cases the run stops before the first
 * git command.
 *
 * Usage:
 *   npx tsx scripts/discussions/pr.ts --topic recover-design-decisions --dry-run
 *   npx tsx scripts/discussions/pr.ts --topic recover-design-decisions
 *   npx tsx scripts/discussions/pr.ts --date 2026-12-14 --no-llm
 *   npx tsx scripts/discussions/pr.ts --no-screenshots --root ../other-repo
 *
 * Environment:
 *   DISCUSSION_BOT_TOKEN   a PAT with Contents / Pull requests / Discussions
 *                          read-write. **`GITHUB_TOKEN` cannot create Discussions.**
 *   GITHUB_REPOSITORY      `owner/repo`; Actions sets it for every job.
 *
 * Exit codes (shared with `generate.ts`): `0` success, `1` unexpected error,
 * `2` validation errors, `3` the E2E gate blocked publication, `4` nothing to
 * publish. `3` and `4` are **neutral** in CI — an unready feature is a normal
 * outcome, not a failure.
 */

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { articleStem, formatArticleDate, generateArticle } from '../../src/discussionBot/articleGenerator';
import { formatIssues, hasErrors, validate } from '../../src/discussionBot/articleValidator';
import { BotDisabledError, ConfigError, assertEnabled, loadConfig } from '../../src/discussionBot/config';
import { analyzeSources, readSources, toPosixPath } from '../../src/discussionBot/docAnalyzer';
import { describeResolution, polish, resolveProvider, costGuardReport } from '../../src/discussionBot/llmProviders';
import {
    PR_EXIT_CODES as EXIT,
    REPOSITORY_ENV,
    TOKEN_ENV,
    buildPrBody,
    commitAndPush,
    createOrUpdatePr,
    findOpenPr,
    prBranchName,
    prCommitMessage,
    prTitle,
} from '../../src/discussionBot/prPublisher';
import { isPublished, loadRegistry } from '../../src/discussionBot/registry';
import {
    describeResult,
    missingScenarioStatuses,
    scenarioMapping,
    verifyAll,
} from '../../src/discussionBot/scenarioGate';
import { collect, copyToArticleDir } from '../../src/discussionBot/screenshotCollector';
import { buildCandidates, scoreCandidates, selectNext } from '../../src/discussionBot/topicSelector';
import { articleDirFor, writeArticle } from './articleFiles';
import { gateCliPath, meteredRuntimeFetch, resolveEndpoints } from './host';
import type { GitRunner, RestFetch } from '../../src/discussionBot/prPublisher';

interface PrOptions {
    rootDir: string;
    /** Catalog topic to draft; `undefined` means "let the selector decide". */
    topic?: string;
    /** `yyyy-mm-dd`; injected so two runs can be compared byte-for-byte. */
    date: string;
    /** Where the gate writes its PNGs, relative to the root unless absolute. */
    shotsDir: string;
    /** Stop after the article and its assets are written. */
    dryRun: boolean;
    /** Never call an LLM, whatever the environment says. */
    noLlm: boolean;
    /** Treat `screenshots.enabled` as false for this run. */
    noScreenshots: boolean;
    /** Stream every line of the underlying `vscode-test` run. */
    verbose: boolean;
}

/** Same default as `verify.ts` and `generate.ts`: inside `out/`, already git-ignored. */
const DEFAULT_SCREENSHOT_DIR = 'out/cw-shots';

/** `yyyy-mm-dd`, the only date format the frontmatter and file name accept. */
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const USAGE = [
    'Usage: tsx scripts/discussions/pr.ts [--topic <id>] [--date <yyyy-mm-dd>] [--shots <dir>]'
        + ' [--dry-run] [--no-llm] [--no-screenshots] [--verbose] [--root <dir>]',
    '',
    '  --topic <id>       draft this catalog topic instead of the top-ranked one',
    '  --date <date>      generatedAt stamp, file-name prefix and branch date (default: today, UTC)',
    '  --shots <dir>      where the gate writes its PNGs (default: out/cw-shots)',
    '  --dry-run          write the article and print the PR body, then stop before git',
    '  --no-llm           never call an LLM, even if DISCUSSION_BOT_LLM_* is set',
    '  --no-screenshots   generate a structural draft without captured frames',
    '  --verbose          stream the vscode-test output of the gate',
    '  --root <dir>       repository to work on (default: the current directory)',
].join('\n');

function parseArgs(argv: readonly string[]): PrOptions {
    const options: PrOptions = {
        rootDir: process.cwd(),
        date: formatArticleDate(new Date()),
        shotsDir: DEFAULT_SCREENSHOT_DIR,
        dryRun: false,
        noLlm: false,
        noScreenshots: false,
        verbose: false,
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
        } else if (arg === '--no-llm') {
            options.noLlm = true;
        } else if (arg === '--no-screenshots') {
            options.noScreenshots = true;
        } else if (arg === '--verbose') {
            options.verbose = true;
        } else if (arg === '--root') {
            options.rootDir = path.resolve(next('a directory'));
        } else if (arg === '--topic') {
            options.topic = next('a topicId');
        } else if (arg === '--shots') {
            options.shotsDir = next('a directory');
        } else if (arg === '--date') {
            const value = next('a yyyy-mm-dd date');
            if (!DATE_PATTERN.test(value)) {
                throw new Error(`--date expects yyyy-mm-dd, got "${value}"\n\n${USAGE}`);
            }
            options.date = value;
        } else {
            throw new Error(`unknown argument "${arg}"\n\n${USAGE}`);
        }
    }

    return options;
}

// ── The host seams ───────────────────────────────────────────────────────────

/**
 * The real git runner: `spawnSync('git', ...)` with **no shell**, so a path
 * containing spaces survives and a `.cmd` shim is never involved (the same reason
 * the Phase 3 gate runs the CLI's JS entry instead of `npx`).
 */
const runGit: GitRunner = (args, options) => {
    const result = spawnSync('git', [...args], { cwd: options.cwd, encoding: 'utf8' });
    return {
        code: result.status ?? 1,
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? (result.error === undefined ? '' : result.error.message),
    };
};

/** The runtime's `fetch`. Node 20 has one; anything older fails loudly here. */
function globalRestFetch(): RestFetch {
    const candidate = (globalThis as { fetch?: unknown }).fetch;
    if (typeof candidate !== 'function') {
        throw new Error('this runtime has no "fetch"; the pull-request step needs Node 18 or newer');
    }
    return candidate as unknown as RestFetch;
}

/** `owner` and `repo` from `GITHUB_REPOSITORY`, when both halves are present. */
function repositoryFromEnv(): { owner: string; repo: string } | undefined {
    const [owner, repo] = (process.env[REPOSITORY_ENV] ?? '').trim().split('/');
    if (owner === undefined || repo === undefined || owner === '' || repo === '') {
        return undefined;
    }
    return { owner, repo };
}

/** One line per issue, so a terminal shows the same list the PR body carries. */
function reportIssues(issues: ReturnType<typeof validate>): void {
    for (const issue of issues) {
        const severity = issue.severity === 'error' ? 'error  ' : 'warning';
        console.error(`[pr] ${severity} ${issue.rule}: ${issue.message}`);
    }
}


// ── The cycle ────────────────────────────────────────────────────────────────

async function main(): Promise<number> {
    const options = parseArgs(process.argv.slice(2));
    const config = loadConfig(options.rootDir);
    assertEnabled(config);

    // ── Selection ────────────────────────────────────────────────────────────
    const read = readSources(options.rootDir, config.sources);
    const inventory = analyzeSources(read.files);
    for (const warning of [...read.warnings, ...inventory.warnings]) {
        console.error(`[pr] warning: ${warning.source}: ${warning.message}`);
    }

    const registryPath = path.join(options.rootDir, config.tracking.file);
    const registry = loadRegistry(registryPath);

    const candidates = buildCandidates(config, inventory, registry);
    const scored = scoreCandidates(candidates, registry, [], config, {
        // No token is used for scoring: `githubClient` (Phase 6) supplies the real
        // discussion titles, and a title duplicate is only a soft penalty anyway.
        scenarioStatuses: missingScenarioStatuses(
            options.rootDir,
            candidates.map((entry) => entry.scenario),
        ),
    });

    const selection = options.topic === undefined
        ? selectNext(scored, { count: 1, requireE2E: config.publishing.requireE2ETest })
        : undefined;
    const topic = options.topic === undefined
        ? selection?.topics[0]
        : scored.find((entry) => entry.topicId === options.topic);

    if (topic === undefined) {
        const reason = options.topic === undefined
            ? selection?.reason ?? 'nothing to publish'
            : `no catalog entry with topicId "${options.topic}"; known ids: `
                + `${scored.map((entry) => entry.topicId).join(', ') || '(none)'}`;
        console.log(`[pr] nothing to draft — ${reason}`);
        return EXIT.nothingToPublish;
    }

    // The registry is the dedup memory, so it outranks `--topic`: a published
    // topic is never drafted again, whatever the flag says.
    const published = isPublished(topic.topicId, registry);
    if (published !== undefined) {
        console.log(`[pr] nothing to draft — "${topic.topicId}" is already published as`
            + ` discussion #${published.discussionNumber}`);
        return EXIT.nothingToPublish;
    }

    // ── The E2E gate ─────────────────────────────────────────────────────────
    const stem = articleStem(topic, options.date);
    const shotsDir = path.resolve(options.rootDir, options.shotsDir);
    const scenarioId = topic.scenario.trim();
    let scenario: ScenarioResult | undefined;

    if (scenarioId === '' && config.publishing.requireE2ETest) {
        console.error('[pr] blocked: the catalog entry names no scenario, and'
            + ' publishing.requireE2ETest is true — a feature that cannot be demonstrated is'
            + ' not announced');
        console.log('[pr] nothing was committed and nothing was pushed');
        return EXIT.gateBlocked;
    }

    // The gate's launcher: the installed `@vscode/test-cli` unless the host names
    // another entry (the pipeline end-to-end suite does, to run without VS Code).
    const cliPath = gateCliPath();

    if (scenarioId !== '') {
        // A capture directory that is emptied first: a rerun must never inherit
        // the frames of a different topic that happened to write into the same
        // folder, and a half-written frame from a failed run must not survive.
        fs.rmSync(shotsDir, { recursive: true, force: true });

        const [result] = await verifyAll([scenarioMapping(scenarioId)], {
            rootDir: options.rootDir,
            screenshotDir: options.shotsDir,
            ...(cliPath === undefined ? {} : { cliPath }),
            ...(options.verbose
                ? {
                    onLine: (stream: 'stdout' | 'stderr', line: string) =>
                        console.log(`  ${stream}: ${line}`),
                }
                : {}),
        });
        scenario = result;
        console.log(`[pr] gate: ${describeResult(result)}`);

        if (result.status !== 'passed' && config.publishing.requireE2ETest) {
            console.log('[pr] nothing was committed and nothing was pushed');
            return EXIT.gateBlocked;
        }
    }

    // ── The article ──────────────────────────────────────────────────────────
    const assetDir = articleDirFor(options.rootDir, stem);
    const assets = options.noScreenshots
        ? []
        : collect(shotsDir, {
            onReject: (rejection) => {
                console.error(`[pr] refused ${rejection.name}: ${rejection.reason}`);
            },
        });

    if (assets.length === 0 && !options.noScreenshots) {
        const relative = toPosixPath(path.relative(options.rootDir, shotsDir)) || shotsDir;
        console.log(`[pr] no usable screenshots in ${relative}`);
    }
    const screenshots = assets.length === 0
        ? []
        : copyToArticleDir(assets, assetDir, options.rootDir);

    const article = generateArticle({
        topic,
        inventory,
        breakdown: topic.breakdown,
        screenshots,
        category: config.publishing.category,
        generatedAt: options.date,
    });

    const validationOptions = {
        inventory,
        screenshots: { enabled: options.noScreenshots ? false : config.screenshots.enabled },
        assetRoot: options.rootDir,
    };

    // Validated *before* an LLM is asked to touch it: spending a request on a
    // draft that already fails the contract buys nothing.
    const skeletonIssues = validate(article, validationOptions);
    if (hasErrors(skeletonIssues)) {
        const file = writeArticle(options.rootDir, stem, article);
        console.log(`[pr] ${file} written (invalid — nothing will be pushed)`);
        reportIssues(skeletonIssues);
        console.log(`\n${formatIssues(skeletonIssues)}`);
        return EXIT.invalid;
    }


    // ── Polish (optional) ────────────────────────────────────────────────────
    // The LLM is this run's only network path before the pull-request step, and it
    // is metered so the free path can be *checked* rather than assumed.
    const meter = meteredRuntimeFetch();
    const resolution = resolveProvider({ disabled: options.noLlm, fetchImpl: meter.fetch });
    console.log(`[pr] ${describeResolution(resolution)}`);

    let final = article;
    let llmReason: string | undefined;
    if (resolution.usedLlm) {
        const polished = await polish(resolution.provider, article, inventory);
        final = polished.article;
        if (polished.warning !== undefined) {
            llmReason = polished.warning;
            console.error(`[pr] warning: ${polished.warning}`);
            final = {
                frontmatter: { ...final.frontmatter, llm: { unavailableReason: polished.warning } },
                body: final.body,
            };
        }
        console.log(`[pr] polish ${polished.applied ? 'applied' : 'skipped'}`);
    } else if (resolution.unavailableReason !== undefined) {
        llmReason = resolution.unavailableReason;
        final = {
            frontmatter: {
                ...article.frontmatter,
                llm: { unavailableReason: resolution.unavailableReason },
            },
            body: article.body,
        };
    }

    // ── The cost guard ───────────────────────────────────────────────────────
    const guard = costGuardReport({ usedLlm: resolution.usedLlm, calls: meter.calls() });
    console.log(`[pr] cost guard: ${guard.message}`);
    if (!guard.ok) {
        // A free run that reached the network is a bug, not a warning: the run stops
        // here, before the first git command, so nothing is committed or pushed.
        console.error(`[pr] ${guard.message}`);
        console.log('[pr] nothing was committed and nothing was pushed');
        return EXIT.error;
    }

    // ── Final validation and write ───────────────────────────────────────────
    const issues = validate(final, validationOptions);
    const articleFile = writeArticle(options.rootDir, stem, final);
    console.log(`[pr] topic:     ${final.frontmatter.topicId} (score ${topic.score.toFixed(3)})`);
    console.log(`[pr] generator: ${final.frontmatter.generator}`);
    console.log(`[pr] scenario:  ${final.frontmatter.scenario}`);
    console.log(`[pr] article:   ${articleFile}`);
    reportIssues(issues);
    console.log(`\n${formatIssues(issues)}`);

    if (hasErrors(issues)) {
        console.log('[pr] the draft is invalid — nothing will be pushed');
        return EXIT.invalid;
    }

    // ── The pull request ─────────────────────────────────────────────────────
    const branch = prBranchName(topic, options.date);
    const title = prTitle(topic);
    const body = buildPrBody({
        topic,
        articleFile,
        screenshots: final.frontmatter.screenshots,
        generatedAt: options.date,
        generator: final.frontmatter.generator,
        ...(llmReason === undefined ? {} : { llmReason }),
        ...(scenario === undefined ? {} : { scenario }),
        issues,
        registry,
        config,
    });

    if (options.dryRun) {
        console.log(`\n[pr] branch:  ${branch}`);
        console.log(`[pr] title:   ${title}`);
        console.log(`[pr] commit:  ${prCommitMessage(topic)}`);
        console.log(`\n${body}`);
        console.log('\n[pr] --dry-run: nothing was staged, committed or pushed');
        return EXIT.ok;
    }

    // Credentials are checked *before* the first git command, so a missing token
    // cannot leave a pushed branch with no pull request behind it.
    const target = repositoryFromEnv();
    const token = (process.env[TOKEN_ENV] ?? '').trim();
    const needsPr = config.approval.mode === 'pull-request';
    if (needsPr) {
        const missing = [
            token === '' ? TOKEN_ENV : undefined,
            target === undefined ? REPOSITORY_ENV : undefined,
        ].filter((name): name is string => name !== undefined);

        if (missing.length > 0) {
            console.error(`[pr] cannot open a pull request: ${missing.join(' and ')}`
                + ` ${missing.length === 1 ? 'is' : 'are'} not set`
                + ` (${TOKEN_ENV} needs Contents / Pull requests / Discussions read-write)`);
            console.log('[pr] nothing was committed and nothing was pushed');
            return EXIT.error;
        }
    }


    const outcome = commitAndPush({
        run: runGit,
        cwd: options.rootDir,
        branch,
        files: [articleFile, ...final.frontmatter.screenshots],
        message: prCommitMessage(topic),
        // The registry is the bot's own memory and a discovery run may have
        // rewritten it; it is tolerated but never staged, because this run did not
        // generate it.
        tolerated: [toPosixPath(config.tracking.file)],
    });

    for (const command of outcome.commands) {
        console.log(`[pr] $ ${command}`);
    }
    if (!outcome.ok) {
        console.error(`[pr] ${outcome.reason ?? 'the branch could not be prepared'}`);
        return EXIT.error;
    }
    console.log(`[pr] ${outcome.note ?? `pushed ${outcome.branch}`}`);

    if (!needsPr || target === undefined) {
        // `approval.mode: none` is the documented escape hatch: the draft lands on
        // a branch and no pull request is opened.
        console.log('[pr] approval.mode is "none": the draft was pushed without a pull request');
        return EXIT.ok;
    }

    const rest = globalRestFetch();
    const endpoints = resolveEndpoints();
    const existing = await findOpenPr({
        fetch: rest,
        token,
        owner: target.owner,
        repo: target.repo,
        apiBase: endpoints.apiBase,
        branch,
    });
    if (existing !== undefined) {
        console.log(`[pr] found open PR #${existing.number} for ${branch}: updating it`);
    }

    const pr = await createOrUpdatePr({
        fetch: rest,
        token,
        owner: target.owner,
        repo: target.repo,
        apiBase: endpoints.apiBase,
        branch,
        base: config.publishing.defaultBranch,
        title,
        body,
        approvalMode: config.approval.mode,
        ...(existing === undefined ? {} : { existing }),
    });
    for (const warning of pr.warnings) {
        console.error(`[pr] warning: ${warning}`);
    }

    console.log(`[pr] pull request ${pr.status}: #${pr.number}`
        + `${pr.url === undefined ? '' : ` — ${pr.url}`}`);
    console.log('[pr] review it; merging publishes the Discussion (Phase 6)');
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
        if (error instanceof ConfigError) {
            console.error(`[pr] ${error.message}`);
            process.exitCode = EXIT.error;
            return;
        }
        console.error(`[pr] ${(error as Error).message}`);
        process.exitCode = EXIT.error;
    });

import type { GeneratedArticle, ScenarioResult } from '../../src/discussionBot/types';
