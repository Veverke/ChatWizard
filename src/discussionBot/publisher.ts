// src/discussionBot/publisher.ts
//
// Phase 6 — the second half of the approval gate.
//
// Merging the pull request *is* the approval; this module is what runs afterwards,
// on the default branch, with the merged file as its only input. It does three
// things, in this order:
//
// 1. **Makes the images absolute.** Drafts carry a literal `{{RAW_BASE}}` token,
//    because a generator may not know which repository it is writing for. Here the
//    token becomes `https://raw.githubusercontent.com/<owner>/<repo>/<branch>`,
//    where the PNGs live because the PR was merged.
// 2. **Validates again, at publish time.** A human edited the file between
//    generation and merge, so the structural contract is re-checked — and this time
//    with `atPublish: true`, which additionally refuses a surviving `{{RAW_BASE}}`
//    token. A merged article that no longer holds up is not published.
// 3. **Creates the Discussion exactly once**, then records it in the registry so
//    the next run — or the next cycle, months later — knows.
//
// "Exactly once" is the whole difficulty, and it rests on three independent checks
// in `isAlreadyPublished`: the registry's own memory, a normalised title match
// against the discussions GitHub already has, and the discussion number an
// interrupted run may have written into the article's frontmatter. Any one of them
// short-circuits creation; the title and number checks additionally *record* what
// they found, which is how a run that created the Discussion but failed before
// committing the registry recovers on the next attempt instead of publishing twice.
//
// ── Folder rule ──────────────────────────────────────────────────────────────
// Pure apart from the file it is asked to read: `client` (GraphQL), `readFile`
// and `assetExists` all arrive as parameters, so the whole publish path is tested
// with no network and no checkout (see the header of `types.ts`).

import * as fs from 'fs';
import { RAW_BASE_TOKEN } from './articleGenerator';
import { articleTitle, errorsOf, hasErrors, validate } from './articleValidator';
import type { ValidationIssue } from './articleValidator';
import type { DiscussionSummary, GitHubClient } from './githubClient';
import { normalizeTitle, parseFrontmatter } from './markdown';
import { isPublished } from './registry';
import type {
    ArticleFrontmatter,
    ArticleGeneratorKind,
    DiscussionBotConfig,
    FeatureInventory,
    Frontmatter,
    GeneratedArticle,
    PublishedEntry,
    Registry,
    ScoreBreakdownEntry,
    ScoreTermSource,
    TopicScores,
} from './types';

// ── Conventions ──────────────────────────────────────────────────────────────

/**
 * Where a merged image is served from.
 *
 * The images are read from the *default branch*, because that is where the merge
 * put them; a `raw.githubusercontent.com` URL is the only form a Discussion can
 * embed without depending on a GitHub rendering quirk.
 */
export const RAW_CONTENT_HOST = 'https://raw.githubusercontent.com';

/** Frontmatter key an interrupted run writes its discussion number into. */
export const DISCUSSION_NUMBER_KEY = 'discussionNumber';

/**
 * Exit codes for `scripts/discussions/publish.ts`.
 *
 * `already-published` is a **success**: a rerun of the workflow must be green, not
 * red, or the one job that needs to be trusted becomes the one people mute.
 */
export const PUBLISH_EXIT_CODES = {
    ok: 0,
    error: 1,
    invalid: 2,
} as const;

/** How far one run may go. */
export type PublishMode =
    /** Check GitHub, then create the Discussion. */
    | 'publish'
    /** Check GitHub, create nothing (`--dry-run`). */
    | 'dry-run'
    /** No network at all: substitute and validate only (`--offline`). */
    | 'offline';

/** The four ways one article can end. */
export type PublishStatus = 'published' | 'already-published' | 'invalid' | 'validated';

/** The exit code a status maps to. Exhaustive, so a new status cannot be forgotten. */
export function exitCodeForStatus(status: PublishStatus): number {
    switch (status) {
        case 'published':
        case 'already-published':
        case 'validated':
            return PUBLISH_EXIT_CODES.ok;
        case 'invalid':
            return PUBLISH_EXIT_CODES.invalid;
    }
}

// ── Image URLs ───────────────────────────────────────────────────────────────

/**
 * `https://raw.githubusercontent.com/<owner>/<repo>/<branch>`.
 *
 * Slashes *inside* a segment are kept — `release/2.x` is a real branch name — and
 * only the edges are trimmed. An empty segment throws rather than producing
 * `…//main/content/…`, because a silently malformed base is the kind of bug a
 * reader finds instead of a test.
 */
export function rawBaseUrl(owner: string, repo: string, branch: string): string {
    const names = ['owner', 'repo', 'branch'];
    const segments = [owner, repo, branch].map((segment) => segment.trim().replace(/^\/+|\/+$/g, ''));
    const empty = names.filter((_, index) => segments[index] === '');
    if (empty.length > 0) {
        throw new Error(`cannot build the raw image URL: ${empty.join(', ')}`
            + ` ${empty.length === 1 ? 'is' : 'are'} empty`);
    }
    return `${RAW_CONTENT_HOST}/${segments.join('/')}`;
}

/** How many `{{RAW_BASE}}` tokens a body still carries. */
export function countRawBaseTokens(text: string): number {
    return text.split(RAW_BASE_TOKEN).length - 1;
}

/**
 * Replaces every `{{RAW_BASE}}` token and nothing else.
 *
 * `split`/`join` rather than a `RegExp`: the token contains characters a pattern
 * would have to escape, and a literal replacement is exactly what "replaces the
 * token and nothing else" means.
 */
export function substituteRawBase(text: string, rawBase: string): string {
    return text.split(RAW_BASE_TOKEN).join(rawBase);
}


// ── Reading a merged article ─────────────────────────────────────────────────

function isMapping(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textOf(value: unknown, fallback = ''): string {
    return typeof value === 'string' && value.trim() !== '' ? value : fallback;
}

function stringListOf(value: unknown): string[] {
    if (!Array.isArray(value)) { return []; }
    return value.filter((entry): entry is string => typeof entry === 'string');
}

function scoresOf(value: unknown): TopicScores {
    const scores = isMapping(value) ? value : {};
    const metric = (key: string): number =>
        (typeof scores[key] === 'number' ? scores[key] as number : 0);
    return {
        seo: metric('seo'),
        userValue: metric('userValue'),
        marketing: metric('marketing'),
        novelty: metric('novelty'),
    };
}

function breakdownOf(value: unknown): ScoreBreakdownEntry[] {
    if (!Array.isArray(value)) { return []; }
    return value
        .filter((entry): entry is Record<string, unknown> => isMapping(entry))
        .filter((entry) => typeof entry.term === 'string' && typeof entry.value === 'number')
        .map((entry) => ({
            term: entry.term as string,
            value: entry.value as number,
            ...(typeof entry.source === 'string' ? { source: entry.source as ScoreTermSource } : {}),
            ...(typeof entry.note === 'string' ? { note: entry.note } : {}),
        }));
}

function llmOf(value: unknown): { unavailableReason?: string } | undefined {
    if (!isMapping(value)) { return undefined; }
    return typeof value.unavailableReason === 'string'
        ? { unavailableReason: value.unavailableReason }
        : {};
}

/**
 * A parsed article as the validator expects it.
 *
 * The merged file is the source of truth, so every key is read back from it; the
 * defaults below only apply to a key a human deleted, and they exist so that a
 * mangled file produces **validator issues** instead of a crash. Keys this build
 * does not know — the `discussionNumber` an interrupted run may have written — stay
 * in the raw frontmatter that {@link isAlreadyPublished} reads.
 */
export function articleFromFrontmatter(frontmatter: Frontmatter, body: string): GeneratedArticle {
    const generator: ArticleGeneratorKind = frontmatter.generator === 'llm' ? 'llm' : 'template';

    const parsed: ArticleFrontmatter = {
        title: textOf(frontmatter.title, articleTitle(body) ?? ''),
        topicId: textOf(frontmatter.topicId),
        feature: textOf(frontmatter.feature),
        useCase: textOf(frontmatter.useCase),
        category: textOf(frontmatter.category),
        scenario: textOf(frontmatter.scenario),
        generatedAt: textOf(frontmatter.generatedAt),
        generator,
        scores: scoresOf(frontmatter.scores),
        breakdown: breakdownOf(frontmatter.breakdown),
        screenshots: stringListOf(frontmatter.screenshots),
    };

    const llm = llmOf(frontmatter.llm);
    return {
        frontmatter: llm === undefined ? parsed : { ...parsed, llm },
        body,
    };
}


// ── Dedup: three independent checks ──────────────────────────────────────────

/** Which of the three checks found the article already published. */
export type DedupCheck = 'registry' | 'title' | 'recorded';

/** The verdict of {@link isAlreadyPublished}. */
export interface AlreadyPublished {
    published: boolean;
    /** Which check fired; absent when the topic is new. */
    check?: DedupCheck;
    /** The registry's own record, for the `registry` check. */
    entry?: PublishedEntry;
    /** The Discussion GitHub already carries, for the `title` and `recorded` checks. */
    existing?: DiscussionSummary;
    /** One line for the log and the job summary. */
    reason?: string;
}

/**
 * Whether this article must **not** be published again.
 *
 * The three checks are deliberately independent, because each covers a different
 * failure and any one of them alone is not enough:
 *
 * - **`registry`** — the pipeline's own memory. Catches every rerun that ever
 *   completed, with no network call at all, which is why it is checked first.
 * - **`title`** — GitHub's actual state. Catches the run that created the
 *   Discussion and then died before committing the registry, and the human who
 *   posted the same question by hand. Titles are compared with `normalizeTitle`,
 *   so "How do you recover a decision?" and "Recover a decision" agree.
 * - **`recorded`** — the discussion number an interrupted run wrote into the
 *   article's frontmatter (`discussionNumber`). Catches the case where the title
 *   was reworded after publication.
 *
 * A hit on `title` or `recorded` is *recoverable*: the discussion already exists,
 * so the caller only has to record it. A hit on `registry` has nothing left to do.
 */
export function isAlreadyPublished(
    frontmatter: Frontmatter,
    registry: Registry,
    existingTitles: readonly DiscussionSummary[] = [],
): AlreadyPublished {
    // ── 1. the registry: the cheapest check, and the pipeline's own truth ────
    const topicId = textOf(frontmatter.topicId).trim();
    if (topicId !== '') {
        const entry = isPublished(topicId, registry);
        if (entry !== undefined) {
            return {
                published: true,
                check: 'registry',
                entry,
                reason: `"${topicId}" is already published as discussion`
                    + ` #${entry.discussionNumber}`,
            };
        }
    }

    // ── 2. a title GitHub already carries, whoever wrote it ──────────────────
    const title = textOf(frontmatter.title).trim();
    const wanted = title === '' ? '' : normalizeTitle(title);
    if (wanted !== '') {
        const match = existingTitles.find((entry) => normalizeTitle(entry.title) === wanted);
        if (match !== undefined) {
            return {
                published: true,
                check: 'title',
                existing: { ...match },
                reason: `a discussion with the same title already exists:`
                    + ` #${match.number} "${match.title}"`,
            };
        }
    }

    // ── 3. the number an interrupted run left behind ─────────────────────────
    const recorded = frontmatter[DISCUSSION_NUMBER_KEY];
    if (typeof recorded === 'number') {
        const match = existingTitles.find((entry) => entry.number === recorded);
        return {
            published: true,
            check: 'recorded',
            // The summary is an optimisation: a title that no longer matches still
            // leaves the number as the last evidence that the post exists.
            existing: match ?? { number: recorded, title, url: '' },
            reason: `an earlier run recorded discussion #${recorded} in this article's`
                + ' frontmatter',
        };
    }

    return { published: false };
}


// ── Recording ────────────────────────────────────────────────────────────────

/** What {@link recordPublication} writes: the facts of one publication. */
export interface PublicationRecord {
    topicId: string;
    /** Discussion number, the key `registry.performance` uses. */
    number: number;
    /** GraphQL node id; empty when it could not be recovered. */
    id: string;
    url: string;
    title: string;
    /** Commit the article was merged at, so the published text is recoverable. */
    sourceSha: string;
    /**
     * `yyyy-mm-dd`. Injected rather than read from a clock, for the same reason
     * `generatedAt` is: two runs over the same inputs must produce the same file.
     */
    publishedAt: string;
    /** Catalog facts, when the registry no longer carries the topic. */
    feature?: string;
    useCase?: string;
}

/**
 * The registry after a publication.
 *
 * Two invariants, both of which exist to protect the dedup memory:
 *
 * - **the topic leaves `topics`** — a published topic must not linger as a
 *   candidate, or discovery would keep ranking something that already shipped;
 * - **one entry per topic** — recording the same topic twice replaces its entry
 *   instead of appending a second one, because `isPublished` returns the *first*
 *   match and two entries for one discussion would make that arbitrary.
 *
 * Pure: the input registry is not mutated, so a caller can compare before and
 * after to decide whether anything has to be committed.
 */
export function recordPublication(registry: Registry, record: PublicationRecord): Registry {
    const known = registry.topics.find((topic) => topic.topicId === record.topicId);

    const entry: PublishedEntry = {
        topicId: record.topicId,
        discussionNumber: record.number,
        discussionId: record.id,
        url: record.url,
        title: record.title,
        feature: record.feature ?? known?.feature ?? '',
        useCase: record.useCase ?? known?.useCase ?? '',
        publishedAt: record.publishedAt,
        sourceSha: record.sourceSha,
    };

    return {
        ...registry,
        topics: registry.topics.filter((topic) => topic.topicId !== record.topicId),
        published: [
            ...registry.published.filter((existing) => existing.topicId !== record.topicId),
            entry,
        ],
        performance: { ...registry.performance },
    };
}


// ── Publishing ───────────────────────────────────────────────────────────────

/** Everything {@link publishArticle} needs. All of it is already known. */
export interface PublishArticleOptions {
    /** Absolute path of the merged article (`content/discussions/<stem>.md`). */
    articlePath: string;
    /** `.github/discussion-bot.yml`: the category and the default branch. */
    config: DiscussionBotConfig;
    /** The GraphQL seam (`createClient` in the CLI). */
    client: GitHubClient;
    /** The pipeline's memory; the caller saves the returned registry. */
    registry: Registry;
    /** `owner`/`repo` the Discussion is created in. */
    repository: { owner: string; repo: string };
    /** `yyyy-mm-dd`; injected so two runs over the same inputs are identical. */
    publishedAt: string;
    /** Commit that merged the article, recorded so the published text is recoverable. */
    sourceSha: string;
    /** Feature names and ids, for the publish-time `E_FEATURE_FIRST` check. */
    inventory: FeatureInventory;
    /** Mirrors `screenshots.enabled`; defaults to the config's value. */
    screenshots?: { enabled: boolean };
    /** Repository root the frontmatter's image paths resolve against. */
    assetRoot?: string;
    /** How far to go; defaults to `publish`. */
    mode?: PublishMode;
    /** Replaces the on-disk read, so a test needs no fixture file. */
    readFile?: (filePath: string) => string;
    /** Replaces the on-disk image check, so a test needs no checkout. */
    assetExists?: (repoRelativePath: string) => boolean;
}

/** What {@link publishArticle} did, and what the caller still has to do with it. */
export interface PublishOutcome {
    status: PublishStatus;
    /** The registry to save; identical to the input when nothing was recorded. */
    registry: Registry;
    /** One line for the log and the job summary. */
    reason: string;
    /** The publish-time validator output. */
    issues: ValidationIssue[];
    /**
     * The body that was (or would be) posted: image URLs absolute, every
     * `{{RAW_BASE}}` gone. Printed by `--dry-run`, so a reviewer can diff it
     * against the file.
     */
    body: string;
    /** The entry written to `registry.published`, when there is one. */
    entry?: PublishedEntry;
    /** The Discussion, when this run created it. */
    discussion?: { number: number; url: string };
    /** True when the run found an existing Discussion and only recorded it. */
    recorded?: boolean;
}

/** The registry record a recovered publication produces. */
function recordFor(
    existing: DiscussionSummary,
    article: GeneratedArticle,
    options: PublishArticleOptions,
): PublicationRecord {
    return {
        topicId: article.frontmatter.topicId,
        number: existing.number,
        // The titles query selects `number title url` only, so a recovered entry
        // carries no node id. Nothing needs one: analytics keys on the number.
        id: '',
        url: existing.url,
        title: existing.title === '' ? article.frontmatter.title : existing.title,
        sourceSha: options.sourceSha,
        publishedAt: options.publishedAt,
        feature: article.frontmatter.feature,
        useCase: article.frontmatter.useCase,
    };
}


/**
 * Publishes one merged article: substitute, validate, create once, record.
 *
 * The order is the safety property, and every step can stop the run:
 *
 * 1. **Substitute** — `{{RAW_BASE}}` becomes the real raw URL. Nothing is sent.
 * 2. **Validate at publish time** — a human may have edited the file, so the whole
 *    contract runs again *plus* `E_UNSUBSTITUTED`. Errors end the run with
 *    `invalid`, and no network call is made at all — not even a read.
 * 3. **Dedup, cheapest first** — the registry answers without a request; only then
 *    are the discussion titles fetched.
 * 4. **Create** — only in `publish` mode, and only after every check said the
 *    article is new. The category is resolved immediately before, so a typo fails
 *    before anything exists rather than after.
 *
 * Never throws for an expected outcome: a duplicate, an invalid article and a dry
 * run are all *results*, because the CLI maps them to exit codes and a job summary.
 * A transport failure does propagate as `GitHubError`, because there is nothing
 * useful to add to it here.
 */
export async function publishArticle(options: PublishArticleOptions): Promise<PublishOutcome> {
    const mode: PublishMode = options.mode ?? 'publish';
    const readFile = options.readFile ?? ((filePath: string) => fs.readFileSync(filePath, 'utf8'));

    const parsed = parseFrontmatter(readFile(options.articlePath));
    const rawBase = rawBaseUrl(
        options.repository.owner,
        options.repository.repo,
        options.config.publishing.defaultBranch,
    );
    const body = substituteRawBase(parsed.body, rawBase);
    const article = articleFromFrontmatter(parsed.frontmatter, body);

    const issues = validate(article, {
        inventory: options.inventory,
        screenshots: options.screenshots ?? { enabled: options.config.screenshots.enabled },
        ...(options.assetRoot === undefined ? {} : { assetRoot: options.assetRoot }),
        ...(options.assetExists === undefined ? {} : { assetExists: options.assetExists }),
        atPublish: true,
    });

    const checked = { registry: options.registry, issues, body };

    if (hasErrors(issues)) {
        return {
            ...checked,
            status: 'invalid',
            reason: 'the merged article no longer satisfies the contract'
                + ` (${errorsOf(issues).length} error(s)); nothing was created`,
        };
    }

    // ── 1. the registry: no request needed ──────────────────────────────────
    // Only the `registry` check short-circuits here. A hit on `title` or on a
    // recorded number means a Discussion exists that the registry does not know
    // about, and that has to be *recorded* — which is the second pass's job.
    const known = isAlreadyPublished(parsed.frontmatter, options.registry);
    if (known.published && known.check === 'registry') {
        return {
            ...checked,
            status: 'already-published',
            reason: known.reason ?? 'this article is already published',
            ...(known.entry === undefined ? {} : { entry: known.entry }),
        };
    }

    if (mode === 'offline') {
        return {
            ...checked,
            status: 'validated',
            reason: 'validated offline:'
                + ` ${countRawBaseTokens(parsed.body)} image URL(s) substituted, no network call was`
                + ' made',
        };
    }

    // ── 2. GitHub's own state ───────────────────────────────────────────────
    const titles = await options.client.listDiscussionTitles();
    const duplicate = isAlreadyPublished(parsed.frontmatter, options.registry, titles);
    if (duplicate.published && duplicate.existing !== undefined) {
        // The Discussion exists but the registry does not know it: an earlier run
        // created it and died before recording. Record it — a second Discussion is
        // the only outcome worse than a late registry.
        const record = recordFor(duplicate.existing, article, options);
        const registry = recordPublication(options.registry, record);
        const entry = registry.published.find((candidate) => candidate.topicId === record.topicId);
        return {
            status: 'already-published',
            registry,
            issues,
            body,
            recorded: true,
            ...(entry === undefined ? {} : { entry }),
            reason: `${duplicate.reason ?? 'the discussion already exists'}; recorded it instead of`
                + ' publishing a second one',
        };
    }

    if (mode === 'dry-run') {
        return {
            ...checked,
            status: 'validated',
            reason: 'dry run: the article is publishable and nothing was created',
        };
    }

    // ── 3. create ───────────────────────────────────────────────────────────
    const target = await options.client.getRepoAndCategory(options.config.publishing.category);
    const discussion = await options.client.createDiscussion({
        repoId: target.repositoryId,
        categoryId: target.categoryId,
        title: article.frontmatter.title,
        body,
    });

    const record: PublicationRecord = {
        topicId: article.frontmatter.topicId,
        number: discussion.number,
        id: discussion.id,
        url: discussion.url,
        title: article.frontmatter.title,
        sourceSha: options.sourceSha,
        publishedAt: options.publishedAt,
        feature: article.frontmatter.feature,
        useCase: article.frontmatter.useCase,
    };
    const registry = recordPublication(options.registry, record);
    const entry = registry.published.find((candidate) => candidate.topicId === record.topicId);

    return {
        status: 'published',
        registry,
        issues,
        body,
        discussion: { number: discussion.number, url: discussion.url },
        ...(entry === undefined ? {} : { entry }),
        reason: `in "${target.categoryName}" as discussion #${discussion.number}`,
    };
}

/** One line describing an outcome; the CLI's summary and the tests share it. */
export function describePublishOutcome(outcome: PublishOutcome): string {
    switch (outcome.status) {
        case 'published':
            return `published ${outcome.reason}`;
        case 'already-published':
            return `${outcome.recorded === true ? 'recorded' : 'skipped'}: ${outcome.reason}`;
        case 'invalid':
        case 'validated':
            return outcome.reason;
    }
}

