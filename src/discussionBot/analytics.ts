// src/discussionBot/analytics.ts
//
// Phase 7 — the feedback loop.
//
// Everything before this phase moves content *out*: documentation in, article
// out, Discussion out. This module is the first thing that moves information
// *back*, from the published Discussion into the next topic ranking — which is
// the whole point of the design document's "compounding content engine".
//
// What GitHub does and does not expose is the constraint the design has to live
// with, so it is written down once, here, instead of being rediscovered:
//
//     comments   ✅  discussion.comments { totalCount }
//     reactions  ✅  discussion.reactions { totalCount }
//     upvotes    ✅  discussion.upvoteCount
//     answered   ✅  discussion.isAnswered
//     category   ✅  discussion.category { name }
//     views      ❌  no GitHub API exposes Discussion view counts — not
//                    GraphQL, not REST, not the repository traffic API
//
// `PerformanceEntry` therefore has **no `views` field at all**, and a unit test
// asserts that the serialised registry never gains one. Recording a fabricated
// number would corrupt the very signal this phase exists to create, which is
// worse than recording nothing.
//
// Three properties shape the code:
//
// 1. **Collection is one paginated query.** `fetchDiscussionMetrics` asks for the
//    metrics of every discussion and filters client-side to the ones the registry
//    knows. One query string, one place to fix when GitHub renames a field.
// 2. **A deleted Discussion stays visible.** `toPerformanceEntries` writes
//    `missing: true` for a number GitHub no longer returns, so a deletion shows up
//    in the diff instead of quietly shrinking the registry.
// 3. **Learning is slow, capped and reversible.** `applyLearning` moves a topic's
//    novelty by one point per collection towards ±2, and writes the reason into
//    the topic's ledger. Engagement data is noisy; a policy that can swing the
//    calendar on one lucky post is worse than no policy at all.
//
// ── Folder rule ──────────────────────────────────────────────────────────────
// Pure apart from the `client` it is handed: no filesystem, no clock (the
// collection timestamp arrives as an argument), no `process.platform` — see the
// header of `types.ts`.

import { DISCUSSION_PAGE_SIZE, GitHubError, MAX_DISCUSSION_PAGES } from './githubClient';
import type { GitHubClient } from './githubClient';
import { isPublished } from './registry';
import { ANALYTICS_NOVELTY_TERM } from './topicSelector';
import type {
    DiscussionBotConfig,
    PerformanceEntry,
    PublishedEntry,
    Registry,
    TopicAnalytics,
    TopicCandidate,
} from './types';

// ── Policy constants ─────────────────────────────────────────────────────────

/**
 * How many collections are kept per discussion. A rolling window, because the
 * registry is committed weekly and an unbounded history would grow the file (and
 * every diff) forever while telling nobody more than a trend does.
 */
export const PERFORMANCE_WINDOW = 8;

/**
 * How many published discussions a family needs before its engagement steers the
 * ranking. Two, not one: a single post's engagement is mostly luck, and the
 * design document's own warning is that a noisy signal must not decide the
 * calendar.
 */
export const MIN_FAMILY_ENTRIES = 2;

/** How far the analytics loop may move one topic's novelty, in either direction. */
export const MAX_NOVELTY_ADJUSTMENT = 2;

/** How far one collection moves it. Small on purpose — see the header. */
export const NOVELTY_STEP = 1;

/** The four terms of `engagementScore`: `2*comments + 1.5*upvotes + 1*reactions + 5*answered`. */
export const COMMENT_WEIGHT = 2;
export const UPVOTE_WEIGHT = 1.5;
export const REACTION_WEIGHT = 1;
export const ANSWERED_BONUS = 5;

/** Keeps means and medians free of binary-float noise (`5.333333333333333`). */
const SCORE_PRECISION = 3;

/**
 * The one GraphQL document this phase sends.
 *
 * `number title url createdAt isAnswered` and the three connections are exactly
 * what the design document's "What is obtainable" table lists. There is no
 * `viewCount` field to ask for.
 */
export const DISCUSSION_METRICS_QUERY = `query ($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    discussions(first: ${DISCUSSION_PAGE_SIZE}, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        title
        url
        createdAt
        isAnswered
        upvoteCount
        category { name }
        comments { totalCount }
        reactions { totalCount }
      }
    }
  }
}`;

// ── Payload types ────────────────────────────────────────────────────────────

/** One discussion's metrics, as GitHub reports them today. */
export interface DiscussionMetrics {
    number: number;
    title: string;
    url: string;
    /** ISO timestamp of the Discussion's creation. */
    createdAt: string;
    isAnswered: boolean;
    category: string;
    comments: number;
    reactions: number;
    upvotes: number;
}

/**
 * What one collection produced: what was asked for, and what came back.
 *
 * Both halves are needed, because "the registry knows #42 and GitHub does not" is
 * a fact worth recording — and it can only be known against the request.
 */
export interface MetricsPayload {
    /** The discussion numbers this collection asked about, in the caller's order. */
    requested: number[];
    /** The discussions GitHub actually returned. */
    found: DiscussionMetrics[];
}

/** One feature family's engagement, as the learning step sees it. */
export interface FamilySignal {
    /** The feature id (`search`, `analytics-monitoring`, …). */
    family: string;
    /** How many published discussions of it carry a sample. */
    published: number;
    /** Mean `engagementScore` over those discussions. */
    meanEngagement: number;
}

/** One novelty change this collection made, for the CLI's log. */
export interface NoveltyAdjustment {
    topicId: string;
    family: string;
    /** The adjustment before and after this collection. */
    previous: number;
    next: number;
    /** The family's mean engagement that caused it, and the split it was compared to. */
    meanEngagement: number;
    median: number;
}

/** What {@link applyLearning} did. */
export interface LearningResult {
    /** The registry to save; identical to the input when nothing was adjusted. */
    registry: Registry;
    /** Every family with at least one scored published discussion. */
    families: FamilySignal[];
    /** The repository median the split used; `undefined` when nothing is scored yet. */
    median: number | undefined;
    /** The topics whose novelty actually moved. */
    adjustments: NoveltyAdjustment[];
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function isMapping(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function roundValue(value: number): number {
    const factor = 10 ** SCORE_PRECISION;
    return Math.round(value * factor) / factor;
}

function textOf(value: unknown, fallback = ''): string {
    return typeof value === 'string' && value.trim() !== '' ? value : fallback;
}

/** A counter or `0`: a missing number must never become `NaN` in the JSON. */
function countOf(value: unknown, key: string): number {
    if (!isMapping(value)) { return 0; }
    const raw = value[key];
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0;
}

/** `owner`/`name` out of the client's `owner/repo`, with a message that names it. */
function repositoryOf(client: GitHubClient): { owner: string; name: string } {
    const [owner, name] = client.repository.split('/');
    if (owner === undefined || name === undefined || owner.trim() === '' || name.trim() === '') {
        throw new GitHubError(
            `the client's repository "${client.repository}" is not an owner/repo pair, so the`
                + ' metrics query has nothing to ask for',
        );
    }
    return { owner: owner.trim(), name: name.trim() };
}

/** One `nodes[]` entry, read defensively so one odd node never aborts a collection. */
function decodeNode(node: Record<string, unknown>): DiscussionMetrics {
    return {
        number: node.number as number,
        title: textOf(node.title),
        url: textOf(node.url),
        createdAt: textOf(node.createdAt),
        isAnswered: node.isAnswered === true,
        category: isMapping(node.category) ? textOf(node.category.name) : '',
        comments: countOf(node.comments, 'totalCount'),
        reactions: countOf(node.reactions, 'totalCount'),
        upvotes: countOf(node, 'upvoteCount'),
    };
}

// ── Collection (one paginated query) ─────────────────────────────────────────

/**
 * Reads the metrics of the requested discussions.
 *
 * One query over `repository.discussions(first: 100)`, filtered client-side —
 * GitHub's GraphQL has no "give me discussions #3, #7 and #42" connection, and one
 * query per discussion would spend the rate limit this job is the most likely to
 * run into.
 *
 * The walk stops as soon as every requested number has been seen, so a repository
 * with 500 discussions and three recent publications costs one request instead of
 * five. A Discussion that no longer exists keeps the walk going to the end — that
 * is the price of making a deletion visible instead of invisible.
 *
 * @throws {GitHubError} when the answer carries no repository, no discussions, a
 *         `hasNextPage` without an `endCursor`, or more pages than
 *         {@link MAX_DISCUSSION_PAGES}.
 */
export async function fetchDiscussionMetrics(
    client: GitHubClient,
    numbers: readonly number[],
): Promise<MetricsPayload> {
    const requested: number[] = [];
    for (const value of numbers) {
        if (Number.isFinite(value) && !requested.includes(value)) { requested.push(value); }
    }
    if (requested.length === 0) { return { requested, found: [] }; }

    const { owner, name } = repositoryOf(client);
    const wanted = new Set(requested);
    const found: DiscussionMetrics[] = [];

    let cursor: string | undefined;
    for (let page = 1; ; page++) {
        if (page > MAX_DISCUSSION_PAGES) {
            throw new GitHubError(
                `the discussion list did not finish within ${MAX_DISCUSSION_PAGES} pages`,
            );
        }

        const data = await client.graphql(DISCUSSION_METRICS_QUERY, {
            owner,
            name,
            ...(cursor === undefined ? {} : { cursor }),
        });

        const repositoryNode = data.repository;
        if (!isMapping(repositoryNode)) {
            throw new GitHubError(`the repository ${client.repository} could not be read while`
                + ' collecting engagement; check that the token has "Discussions: read"');
        }
        const connection = repositoryNode.discussions;
        if (!isMapping(connection)) {
            throw new GitHubError(`the discussions of ${client.repository} could not be read while`
                + ' collecting engagement');
        }

        const nodes = Array.isArray(connection.nodes) ? connection.nodes : [];
        for (const node of nodes) {
            if (!isMapping(node) || typeof node.number !== 'number') { continue; }
            if (!wanted.has(node.number)) { continue; }
            // A number cannot appear twice on one connection, but a paging glitch
            // must never double-record a sample.
            if (found.some((entry) => entry.number === node.number)) { continue; }
            found.push(decodeNode(node));
        }

        if (found.length >= requested.length) { return { requested, found }; }

        const pageInfo = isMapping(connection.pageInfo) ? connection.pageInfo : {};
        if (pageInfo.hasNextPage !== true) { return { requested, found }; }

        if (typeof pageInfo.endCursor !== 'string' || pageInfo.endCursor === '') {
            throw new GitHubError('the discussion list reported another page but returned no'
                + ' endCursor; refusing to loop and hoping');
        }
        cursor = pageInfo.endCursor;
    }
}

// ── Mapping ──────────────────────────────────────────────────────────────────

/**
 * One `PerformanceEntry` per requested number, keyed the way
 * `registry.performance` is.
 *
 * A number GitHub did not return becomes `{ collectedAt, missing: true }` with
 * zeroed counters: the Discussion is gone, and the registry has to say so instead
 * of dropping the key (which would look like the topic had never been published).
 *
 * There is no `views` key in the result, and there cannot be one.
 */
export function toPerformanceEntries(
    payload: MetricsPayload,
    collectedAt: string,
): Record<string, PerformanceEntry> {
    const byNumber = new Map(payload.found.map((metrics) => [metrics.number, metrics]));
    const entries: Record<string, PerformanceEntry> = {};

    for (const number of payload.requested) {
        const metrics = byNumber.get(number);
        entries[String(number)] = metrics === undefined
            ? {
                collectedAt,
                comments: 0,
                reactions: 0,
                upvotes: 0,
                isAnswered: false,
                category: '',
                missing: true,
            }
            : {
                collectedAt,
                comments: metrics.comments,
                reactions: metrics.reactions,
                upvotes: metrics.upvotes,
                isAnswered: metrics.isAnswered,
                category: metrics.category,
            };
    }

    return entries;
}

/**
 * The one number the learning step ranks by.
 *
 * `2*comments + 1.5*upvotes + 1*reactions + 5*(isAnswered)`: a comment costs a
 * reader effort and an upvote costs a click, so a comment says more; and an
 * answered Discussion is the outcome the whole pipeline exists for. It is
 * deliberately simple and monotonic — it feeds the next cycle, it is not a vanity
 * metric, and a weight nobody can explain is a weight nobody will trust.
 */
export function engagementScore(entry: PerformanceEntry): number {
    const raw = COMMENT_WEIGHT * entry.comments
        + UPVOTE_WEIGHT * entry.upvotes
        + REACTION_WEIGHT * entry.reactions
        + (entry.isAnswered ? ANSWERED_BONUS : 0);
    return roundValue(raw);
}

/** The newest sample for one discussion, or `undefined` before the first collection. */
export function latestPerformance(
    registry: Registry,
    discussionNumber: number,
): PerformanceEntry | undefined {
    const history = registry.performance[String(discussionNumber)];
    if (!Array.isArray(history) || history.length === 0) { return undefined; }
    return history[history.length - 1];
}

// ── Rolling window ───────────────────────────────────────────────────────────

/**
 * Appends this collection's samples, keeping the newest
 * {@link PERFORMANCE_WINDOW} per discussion.
 *
 * Pure: the input registry is not mutated, so the CLI can compare before and after
 * to decide whether anything has to be committed. Existing keys keep their
 * position, so a run that changes nothing produces a byte-identical file.
 */
export function mergePerformance(
    registry: Registry,
    entries: Record<string, PerformanceEntry>,
): Registry {
    const keys = Object.keys(entries);
    if (keys.length === 0) { return registry; }

    const performance: Record<string, PerformanceEntry[]> = { ...registry.performance };
    for (const key of keys) {
        const history = performance[key] ?? [];
        performance[key] = [...history, entries[key]].slice(-PERFORMANCE_WINDOW);
    }

    return { ...registry, performance };
}

// ── Learning ─────────────────────────────────────────────────────────────────

/**
 * The family a published discussion belongs to: its feature.
 *
 * The design document names the *use case* the unit of coverage, and that stays
 * true for topics — but a family has to be something two discussions can share,
 * and a `(feature, useCase)` pair is unique per topic (publishing the same topic
 * twice is forbidden), so grouping by the pair could never reach the two-entry
 * threshold. `useCase` is the fallback for an entry whose `feature` is empty, which
 * keeps a hand-written registry useful.
 */
function familyOf(entry: Pick<PublishedEntry, 'feature' | 'useCase'>): string {
    const feature = entry.feature.trim();
    return feature !== '' ? feature : entry.useCase.trim();
}

/** Every scored engagement, one per published discussion that has a sample. */
function allEngagements(registry: Registry): number[] {
    const scores: number[] = [];
    for (const entry of registry.published) {
        const sample = latestPerformance(registry, entry.discussionNumber);
        if (sample !== undefined) { scores.push(engagementScore(sample)); }
    }
    return scores;
}

/**
 * Mean engagement per feature family, from the newest sample of each published
 * discussion.
 *
 * A discussion without a sample (published after the last collection) contributes
 * nothing — inventing a zero for it would drag every family's mean down on the day
 * an article ships.
 */
export function familyEngagements(registry: Registry): FamilySignal[] {
    const families = new Map<string, number[]>();

    for (const entry of registry.published) {
        const sample = latestPerformance(registry, entry.discussionNumber);
        if (sample === undefined) { continue; }

        const family = familyOf(entry);
        if (family === '') { continue; }

        const scores = families.get(family) ?? [];
        scores.push(engagementScore(sample));
        families.set(family, scores);
    }

    return [...families.entries()]
        .map(([family, scores]) => ({
            family,
            published: scores.length,
            meanEngagement: roundValue(
                scores.reduce((total, value) => total + value, 0) / scores.length,
            ),
        }))
        .sort((left, right) => (left.family < right.family ? -1 : 1));
}

/**
 * The median of a list of numbers, or `undefined` when there is nothing to take a
 * median of.
 *
 * An even-length list averages its two middle values, which is what everybody
 * means by "the median" and the version that makes a two-discussion repository
 * still produce a usable split line.
 */
export function medianOf(values: readonly number[]): number | undefined {
    if (values.length === 0) { return undefined; }
    const sorted = [...values].sort((left, right) => left - right);
    const middle = Math.floor(sorted.length / 2);
    return roundValue(sorted.length % 2 === 1
        ? sorted[middle]
        : (sorted[middle - 1] + sorted[middle]) / 2);
}

/** The topic as it should be stored: with the ledger, or without it when back to zero. */
function adjustedTopic(
    topic: TopicCandidate,
    next: number,
    signal: { family: string; meanEngagement: number; published: number; delta: number },
    median: number,
): TopicCandidate {
    if (next === 0) {
        // Back to neutral: drop the key instead of writing `noveltyAdjustment: 0`,
        // so the registry diff shows the learning being undone.
        const { analytics: _cleared, ...rest } = topic;
        return rest;
    }

    const analytics: TopicAnalytics = {
        noveltyAdjustment: next,
        breakdown: [{
            term: ANALYTICS_NOVELTY_TERM,
            value: next,
            source: 'analytics',
            note: `family "${signal.family}" is ${signal.delta > 0 ? 'above' : 'below'} the`
                + ` repository median: it averages ${signal.meanEngagement} over`
                + ` ${signal.published} published discussion(s), the median is ${median}`,
        }],
    };
    return { ...topic, analytics };
}

/**
 * The learning step: published engagement nudges the novelty of the unpublished
 * topics that share its feature.
 *
 * The rule, as the plan states it and as the code applies it:
 *
 * ```text
 * for each family with >= 2 published entries
 *     mean > repository median  → +1 novelty for its unpublished topics
 *     mean < repository median  → -1
 *     cumulative, capped at ±2
 * ```
 *
 * Three deliberate properties:
 *
 * - **It only touches `registry.topics`.** The config catalog is a human's file and
 *   the pipeline is read-only towards it, so the learned nudge lives in the
 *   registry, reaches the ranking through
 *   `buildCandidates(config, inventory, registry)`, and is visible in the diff of
 *   the analytics commit.
 * - **It only touches `source: 'catalog'` entries that are not published.** An
 *   analyzer proposal has no human scores to nudge, and a published topic is never
 *   ranked again.
 * - **It is reversible.** A family that drops below the median walks back one step
 *   per collection, and a topic that returns to zero loses its `analytics` key.
 *
 * Pure: the input registry is not mutated.
 */
export function applyLearning(
    registry: Registry,
    config: DiscussionBotConfig,
): LearningResult {
    const families = familyEngagements(registry);
    const median = medianOf(allEngagements(registry));

    // feature family → the nudge and the numbers behind it.
    const signals = new Map<string, {
        family: string;
        meanEngagement: number;
        published: number;
        delta: number;
        median: number;
    }>();

    if (median !== undefined) {
        for (const family of families) {
            if (family.published < MIN_FAMILY_ENTRIES) { continue; }
            const delta = family.meanEngagement > median
                ? NOVELTY_STEP
                : family.meanEngagement < median
                    ? -NOVELTY_STEP
                    : 0;
            if (delta === 0) { continue; }
            signals.set(family.family, { ...family, delta, median });
        }
    }

    const adjustments: NoveltyAdjustment[] = [];
    const topics = registry.topics.map((topic) => {
        if (topic.source !== 'catalog') { return topic; }
        if (isPublished(topic.topicId, registry) !== undefined) { return topic; }

        const signal = signals.get(topic.feature);
        if (signal === undefined) { return topic; }

        const previous = topic.analytics?.noveltyAdjustment ?? 0;
        const next = Math.max(
            -MAX_NOVELTY_ADJUSTMENT,
            Math.min(MAX_NOVELTY_ADJUSTMENT, previous + signal.delta),
        );
        if (next === previous) { return topic; }

        adjustments.push({
            topicId: topic.topicId,
            family: signal.family,
            previous,
            next,
            meanEngagement: signal.meanEngagement,
            median: signal.median,
        });
        return adjustedTopic(topic, next, signal, signal.median);
    });

    return {
        // Identity when nothing moved: the caller compares before and after to
        // decide whether anything has to be committed.
        registry: adjustments.length === 0 ? registry : { ...registry, topics },
        families,
        median,
        adjustments,
    };
}

