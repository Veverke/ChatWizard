/**
 * scripts/discussions/generate.ts
 *
 * Phase 4 CLI — drafts one article, its frontmatter and its screenshot folder.
 *
 * This is the phase's whole surface: pick a topic, collect the frames a scenario
 * captured, generate the seven-section article, optionally polish it with an LLM,
 * validate it, and write both files to `content/discussions/`. Nothing is
 * committed and nothing is pushed — the branch and the PR are Phase 5's job — so
 * the flag that described that boundary (`--dry-run`) is accepted and is in fact
 * the only mode this build has.
 *
 * Usage:
 *   npx tsx scripts/discussions/generate.ts --topic recover-design-decisions --dry-run
 *   npx tsx scripts/discussions/generate.ts --shots out/cw-shots
 *   npx tsx scripts/discussions/generate.ts --no-llm --no-screenshots
 *   npx tsx scripts/discussions/generate.ts --date 2026-12-08 --root ../other-repo
 *
 * Exit codes (shared with Phase 5): `0` success (including "the bot is disabled"),
 * `1` unexpected error, `2` validation errors, `3` E2E gate blocked (reserved for
 * Phase 5, which runs the gate), `4` nothing to publish. Codes `3` and `4` are
 * **neutral** in CI: an unready feature is a normal outcome, not a failure.
 */

import * as fs from 'fs';
import * as path from 'path';
import { ARTICLE_CONTENT_DIR, articleStem, formatArticleDate, generateArticle, renderArticle } from '../../src/discussionBot/articleGenerator';
import {
    formatIssues,
    hasErrors,
    validate,
} from '../../src/discussionBot/articleValidator';
import { BotDisabledError, ConfigError, assertEnabled, loadConfig } from '../../src/discussionBot/config';
import { analyzeSources, readSources, toPosixPath } from '../../src/discussionBot/docAnalyzer';
import { describeResolution, polish, resolveProvider } from '../../src/discussionBot/llmProviders';
import { loadRegistry } from '../../src/discussionBot/registry';
import { missingScenarioStatuses } from '../../src/discussionBot/scenarioGate';
import { collect, copyToArticleDir } from '../../src/discussionBot/screenshotCollector';
import {
    buildCandidates,
    scoreCandidates,
    selectNext,
} from '../../src/discussionBot/topicSelector';
import type { GeneratedArticle } from '../../src/discussionBot/types';

/** Exit codes shared by `generate` and `pr` (work plan, Phase 5). */
const EXIT = {
    ok: 0,
    error: 1,
    invalid: 2,
    gateBlocked: 3,
    nothingToPublish: 4,
} as const;

interface GenerateOptions {
    rootDir: string;
    /** Catalog topic to draft; `undefined` means "let the selector decide". */
    topic?: string;
    /** `yyyy-mm-dd`; injected so two runs can be compared byte-for-byte. */
    date: string;
    /** Where the scenario wrote its PNGs, relative to the root unless absolute. */
    shotsDir: string;
    /** Accepted, and the only behaviour this build has (Phase 5 adds the PR). */
    dryRun: boolean;
    /** Never call an LLM, whatever the environment says. */
    noLlm: boolean;
    /** Treat `screenshots.enabled` as false for this run. */
    noScreenshots: boolean;
}

/** Same default as `verify.ts`: inside `out/`, which is already git-ignored. */
const DEFAULT_SCREENSHOT_DIR = 'out/cw-shots';

/** `yyyy-mm-dd`, the only date format the frontmatter and file name accept. */
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const USAGE = [
    'Usage: tsx scripts/discussions/generate.ts [--topic <id>] [--date <yyyy-mm-dd>]'
        + ' [--shots <dir>] [--dry-run] [--no-llm] [--no-screenshots] [--root <dir>]',
    '',
    '  --topic <id>       draft this catalog topic instead of the top-ranked one',
    '  --date <date>      generatedAt stamp and file-name prefix (default: today, UTC)',
    '  --shots <dir>      where the scenario wrote its PNGs (default: out/cw-shots)',
    '  --dry-run          write the article and stop before any git operation (default)',
    '  --no-llm           never call an LLM, even if DISCUSSION_BOT_LLM_* is set',
    '  --no-screenshots   generate a structural draft without captured frames',
    '  --root <dir>       repository to generate for (default: the current directory)',
].join('\n');

function parseArgs(argv: readonly string[]): GenerateOptions {
    const options: GenerateOptions = {
        rootDir: process.cwd(),
        date: formatArticleDate(new Date()),
        shotsDir: DEFAULT_SCREENSHOT_DIR,
        dryRun: true,
        noLlm: false,
        noScreenshots: false,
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

/** Absolute directory the article's assets are written into. */
function assetDirFor(rootDir: string, stem: string): string {
    return path.join(rootDir, ...ARTICLE_CONTENT_DIR.split('/'), stem);
}

/** Absolute path of the article file: `content/discussions/<stem>.md`. */
function articleFileFor(rootDir: string, stem: string): string {
    return path.join(rootDir, ...ARTICLE_CONTENT_DIR.split('/'), `${stem}.md`);
}

/**
 * Writes the article file, creating `content/discussions/` on the first run.
 *
 * The `.md` sits next to — not inside — its asset folder, so
 * `content/discussions/*.md` stays the only glob the publish workflow watches and
 * the two share a stem that makes the pairing obvious.
 */
function writeArticle(rootDir: string, stem: string, article: GeneratedArticle): string {
    const file = articleFileFor(rootDir, stem);
    // `renderArticle` is the single place the frontmatter key order is fixed.
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, renderArticle(article), 'utf8');
    return toPosixPath(path.relative(rootDir, file));
}

/** One line per issue, so a terminal shows the same list the PR body will. */
function reportIssues(issues: ReturnType<typeof validate>): void {
    for (const issue of issues) {
        const severity = issue.severity === 'error' ? 'error  ' : 'warning';
        console.error(`[generate] ${severity} ${issue.rule}: ${issue.message}`);
    }
}

async function main(): Promise<number> {
    const options = parseArgs(process.argv.slice(2));
    const config = loadConfig(options.rootDir);
    assertEnabled(config);

    const read = readSources(options.rootDir, config.sources);
    const inventory = analyzeSources(read.files);
    const registry = loadRegistry(path.join(options.rootDir, config.tracking.file));

    const candidates = buildCandidates(config, inventory);
    const scored = scoreCandidates(candidates, registry, [], config, {
        scenarioStatuses: missingScenarioStatuses(
            options.rootDir,
            candidates.map((candidate) => candidate.scenario),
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
        console.log(`[generate] nothing to draft — ${reason}`);
        return EXIT.nothingToPublish;
    }

    // ── Screenshots ──────────────────────────────────────────────────────────
    const stem = articleStem(topic, options.date);
    const assetDir = assetDirFor(options.rootDir, stem);
    const shotsDir = path.resolve(options.rootDir, options.shotsDir);

    const assets = options.noScreenshots
        ? []
        : collect(shotsDir, {
            onReject: (rejection) => {
                console.error(`[generate] refused ${rejection.name}: ${rejection.reason}`);
            },
        });

    if (assets.length === 0) {
        const relative = toPosixPath(path.relative(options.rootDir, shotsDir)) || shotsDir;
        console.log(
            `[generate] no screenshots in ${relative}`
                + (options.noScreenshots
                    ? ' (--no-screenshots)'
                    : ' — run the scenario gate (discussions:verify) to capture them'),
        );
    }
    const screenshots = assets.length === 0
        ? []
        : copyToArticleDir(assets, assetDir, options.rootDir);

    // ── The article ──────────────────────────────────────────────────────────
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

    // The skeleton is validated *before* an LLM is asked to touch it: spending a
    // request on a draft that already fails the contract buys nothing.
    const skeletonIssues = validate(article, validationOptions);
    if (hasErrors(skeletonIssues)) {
        const file = writeArticle(options.rootDir, stem, article);
        console.log(`[generate] ${file} written (invalid — not publishable)`);
        reportIssues(skeletonIssues);
        console.log(`\n${formatIssues(skeletonIssues)}`);
        return EXIT.invalid;
    }

    // ── Polish (optional) ────────────────────────────────────────────────────
    const resolution = resolveProvider({ disabled: options.noLlm });
    console.log(`[generate] ${describeResolution(resolution)}`);

    let final = article;
    if (resolution.usedLlm) {
        const polished = await polish(resolution.provider, article, inventory);
        final = polished.article;
        if (polished.warning !== undefined) {
            console.error(`[generate] warning: ${polished.warning}`);
            // Recorded in the frontmatter, so a reviewer of the PR sees why a
            // configured LLM still produced a template article.
            final = {
                frontmatter: { ...final.frontmatter, llm: { unavailableReason: polished.warning } },
                body: final.body,
            };
        }
        console.log(`[generate] polish ${polished.applied ? 'applied' : 'skipped'}`);
    } else if (resolution.unavailableReason !== undefined) {
        // Recorded in the frontmatter, so a reviewer sees why a "configured" LLM
        // produced a template article.
        final = {
            frontmatter: {
                ...article.frontmatter,
                llm: { unavailableReason: resolution.unavailableReason },
            },
            body: article.body,
        };
    }

    // ── Final validation and write ───────────────────────────────────────────
    const issues = validate(final, validationOptions);
    const file = writeArticle(options.rootDir, stem, final);

    console.log(`[generate] topic:     ${final.frontmatter.topicId} (score ${topic.score.toFixed(3)})`);
    console.log(`[generate] generator: ${final.frontmatter.generator}`);
    console.log(`[generate] scenario:  ${final.frontmatter.scenario}`);
    console.log(`[generate] article:   ${file}`);
    if (final.frontmatter.screenshots.length > 0) {
        console.log(`[generate] assets:    ${final.frontmatter.screenshots.length} PNG(s) next to it`);
    }
    reportIssues(issues);
    console.log(`\n${formatIssues(issues)}`);

    if (hasErrors(issues)) {
        return EXIT.invalid;
    }

    if (options.dryRun) {
        console.log('\n[generate] --dry-run: nothing was staged, committed or pushed'
            + ' (the branch and the PR arrive in Phase 5)');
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
        if (error instanceof ConfigError) {
            console.error(`[generate] ${error.message}`);
            process.exitCode = EXIT.error;
            return;
        }
        console.error(`[generate] ${(error as Error).message}`);
        process.exitCode = EXIT.error;
    });
