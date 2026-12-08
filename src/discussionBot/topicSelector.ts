// src/discussionBot/topicSelector.ts
//
// Phase 2 — the Topic Selection Engine.
//
// The design document's one hard rule for this stage is "avoid random
// selection". So every decision here is a pure function of the catalog, the
// Phase 1 inventory and the registry, and every number that produced a ranking
// is recorded next to it — the chosen topic's `breakdown` is written into the
// article frontmatter, which is what makes "why does this article exist?"
// answerable a year later.
//
// Pure: no filesystem, no platform checks, no repository paths — see the folder
// rule in `types.ts`. Reading the registry and writing it back is the CLI's job.
//
// The scoring policy (weights from `topics.weights`, penalties fixed here):
//
//     score = w.seo*seo + w.userValue*userValue + w.marketing*marketing + w.novelty*novelty
//             + w.novelty*analyticsAdjustment              (Phase 7: capped ±2)
//             - 1000  already in registry.published        (hard block on selection)
//             -  500  title already present on GitHub       (soft: deprioritised)
//             -  250  scenario missing, requireE2ETest      (hard block on selection)
//
// The two hard blocks are re-checked by `selectNext` instead of being trusted to
// the arithmetic: a penalty keeps a topic out of first place, but only a filter
// keeps it out of publication.
//
// The analytics term is the only one that does not come from the config: it is
// what `analytics.applyLearning` wrote into the registry after collecting the
// engagement of the published discussions of the same feature family. It is
// applied at the *novelty weight* deliberately — "+1 point of novelty", not a
// flat score bonus — so a family that engages better nudges the calendar instead
// of rewriting it.

import { ConfigError, DEFAULT_TOPIC_SCORE } from './config';
import { normalizeTitle, slugify } from './markdown';
import { isPublished } from './registry';
import type {
    DiscussionBotConfig,
    Feature,
    FeatureInventory,
    Registry,
    ScenarioStatus,
    ScoreBreakdownEntry,
    ScoredTopic,
    TopicAnalytics,
    TopicCandidate,
    TopicMetric,
    TopicScores,
} from './types';

// ── Scoring policy ───────────────────────────────────────────────────────────

/** A published topic must never be published twice. Penalty *and* hard filter. */
export const PUBLISHED_PENALTY = -1000;

/**
 * A title that already exists on GitHub is a strong dedup signal, but not proof
 * of a duplicate Discussion — it may be an issue, a release note, or a
 * discussion in another category. Deprioritised, never hard-filtered.
 */
export const GITHUB_DUPLICATE_PENALTY = -500;

/** A topic whose scenario does not exist cannot be demonstrated, so it waits. */
export const MISSING_SCENARIO_PENALTY = -250;

/** Breakdown term names; stable because they end up in article frontmatter. */
export const PUBLISHED_TERM = 'already-published';
export const GITHUB_DUPLICATE_TERM = 'github-duplicate';
export const MISSING_SCENARIO_TERM = 'scenario-missing';

/**
 * The term the Phase 7 analytics loop contributes — and the term
 * `analytics.applyLearning` writes into a topic's ledger, so the ranking and the
 * registry use one name for one idea.
 */
export const ANALYTICS_NOVELTY_TERM = 'novelty-analytics';

/** Metrics are folded in this fixed order so the breakdown never reorders. */
export const METRIC_ORDER: readonly TopicMetric[] = ['seo', 'userValue', 'marketing', 'novelty'];

/** Decimal places kept for a score, so two runs serialise byte-identically. */
const SCORE_PRECISION = 3;

/**
 * Novelty assumed for an analyzer proposal. Deliberately the mid-point of the
 * 0–10 scale: nothing about a doc-derived suggestion has been judged by a human,
 * so it may not outrank a curated entry on the strength of the model's opinion.
 */
export const ANALYZER_PROPOSAL_NOVELTY = 5;

/** How many topics `selectNext` returns when the caller does not say. */
export const DEFAULT_SELECTION_COUNT = 1;

/** Prefix every analyzer proposal's warning starts with; the CLI greps for it. */
export const PROPOSAL_WARNING_PREFIX = 'analyzer proposal';

// ── Options and results ──────────────────────────────────────────────────────

/** Extra inputs to scoring that are not part of the config. */
export interface ScoringOptions {
    /**
     * Scenario verdicts known to the caller, keyed by scenario id. Only
     * `missing` penalises: discovery checks whether a spec exists at all,
     * while generate (Phase 5) passes the gate's real verdicts.
     */
    scenarioStatuses?: Readonly<Record<string, ScenarioStatus>>;
}

/** Options for {@link selectNext}. */
export interface SelectionOptions {
    /** How many topics to return; default {@link DEFAULT_SELECTION_COUNT}. */
    count?: number;
    /** Mirrors `publishing.requireE2ETest`; a missing scenario blocks when true. */
    requireE2E?: boolean;
}

/** A candidate that `selectNext` refused, and why. Printed by the CLI. */
export interface SkippedTopic {
    topicId: string;
    reason: string;
}

/** What {@link selectNext} decided. */
export interface NextSelection {
    /** Chosen topics, best first. Empty when nothing qualifies. */
    topics: ScoredTopic[];
    /** Why nothing qualified; `null` as soon as one topic was selected. */
    reason: string | null;
    /** Every candidate that was passed over, with its reason. */
    skipped: SkippedTopic[];
}

/** What {@link proposeFromInventory} produced. */
export interface ProposalResult {
    /** The registry with the new proposals appended to `topics` only. */
    registry: Registry;
    /** Only the proposals this call added; empty when nothing was new. */
    proposals: TopicCandidate[];
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Keeps scores free of binary-float noise (`8.849999999999999`). */
function roundScore(value: number): number {
    const factor = 10 ** SCORE_PRECISION;
    return Math.round(value * factor) / factor;
}

/** Ascending `topicId` — the tie-break that makes reruns reorder-proof. */
function compareTopics(left: ScoredTopic, right: ScoredTopic): number {
    if (left.score !== right.score) { return right.score - left.score; }
    // Duplicate ids cannot reach here: `config.ts` rejects a repeated
    // `topicId` and the registry dedupes on it, so `<` vs `>` is exhaustive.
    return left.topicId < right.topicId ? -1 : 1;
}

/** Lowercases the first word of a sentence, leaving a short acronym alone. */
function lowerFirstSentence(text: string): string {
    if (text.length < 2) { return text.toLowerCase(); }
    return text[0].toLowerCase() + text.slice(1);
}

// ── Candidates ───────────────────────────────────────────────────────────────

/**
 * Turns the curated catalog into candidates, annotated with what the
 * documentation actually says about each one.
 *
 * A catalog entry naming a feature the inventory does not know still becomes a
 * candidate — it just carries an empty `featureDescription` and a warning, so a
 * stale catalog is visible in the CLI output instead of silently producing an
 * article with no documentary evidence behind it.
 *
 * `registry` is optional and carries the analytics ledger back into the ranking:
 * discovery rebuilds `registry.topics` from the catalog on every run, so without
 * this the adjustment the Phase 7 loop wrote on Tuesday would be forgotten by the
 * following Monday. Passing nothing means "score the catalog as written", which
 * is what the unit tests of the rest of this module do.
 */
export function buildCandidates(
    config: DiscussionBotConfig,
    inventory: FeatureInventory,
    registry?: Registry,
): TopicCandidate[] {
    const featuresById = new Map<string, Feature>(
        inventory.features.map((feature) => [feature.id, feature]),
    );

    const analyticsById = new Map<string, TopicAnalytics>();
    for (const topic of registry?.topics ?? []) {
        if (topic.analytics !== undefined) { analyticsById.set(topic.topicId, topic.analytics); }
    }

    return config.topics.catalog.map((entry) => {
        const feature = featuresById.get(entry.feature);
        const warnings: string[] = [];
        if (feature === undefined) {
            warnings.push(
                `feature "${entry.feature}" is not in the documentation inventory: `
                    + 'the article will have no documented evidence for it',
            );
        }
        const analytics = analyticsById.get(entry.topicId);
        return {
            ...entry,
            ...(analytics === undefined ? {} : { analytics }),
            source: 'catalog',
            featureDescription: feature?.description ?? '',
            warnings,
        };
    });
}

// ── Scoring ──────────────────────────────────────────────────────────────────

/** Everything {@link scoreCandidate} needs, threaded through one object. */
interface ScoringContext {
    registry: Registry;
    config: DiscussionBotConfig;
    scenarioStatuses: Readonly<Record<string, ScenarioStatus>>;
    /** Normalised titles already present on GitHub. */
    existingTitles: ReadonlySet<string>;
}

/** Scores one candidate and records every term that contributed. */
function scoreCandidate(candidate: TopicCandidate, context: ScoringContext): ScoredTopic {
    const breakdown: ScoreBreakdownEntry[] = [];

    for (const metric of METRIC_ORDER) {
        const raw = candidate.scores[metric];
        const weight = context.config.topics.weights[metric];
        breakdown.push({
            term: metric,
            value: roundScore(raw * weight),
            source: 'config',
            note: `score ${raw} x weight ${weight}`,
        });
    }

    // Phase 7: the engagement loop's nudge, weighted exactly like the novelty
    // score it modifies. Only a non-zero adjustment produces a term, so a
    // repository that has published nothing yet scores exactly as it did in
    // Phase 2 — no term, no note, no diff.
    const analytics = candidate.analytics?.noveltyAdjustment ?? 0;
    if (analytics !== 0) {
        const weight = context.config.topics.weights.novelty;
        const ledger = candidate.analytics?.breakdown ?? [];
        breakdown.push({
            term: ANALYTICS_NOVELTY_TERM,
            value: roundScore(analytics * weight),
            source: 'analytics',
            note: ledger.length > 0 && ledger[0].note !== undefined
                ? ledger[0].note
                : `novelty ${analytics > 0 ? '+' : ''}${analytics} from the analytics loop`,
        });
    }

    const published = isPublished(candidate.topicId, context.registry);
    if (published !== undefined) {
        breakdown.push({
            term: PUBLISHED_TERM,
            value: PUBLISHED_PENALTY,
            source: 'registry',
            note: `already published as discussion #${published.discussionNumber}`,
        });
    }

    if (context.existingTitles.has(normalizeTitle(candidate.title))) {
        breakdown.push({
            term: GITHUB_DUPLICATE_TERM,
            value: GITHUB_DUPLICATE_PENALTY,
            source: 'github',
            note: `a discussion titled "${candidate.title}" already exists on GitHub`,
        });
    }

    const scenarioStatus = context.scenarioStatuses[candidate.scenario];
    if (context.config.publishing.requireE2ETest && scenarioStatus === 'missing') {
        breakdown.push({
            term: MISSING_SCENARIO_TERM,
            value: MISSING_SCENARIO_PENALTY,
            source: 'gate',
            note: `scenario "${candidate.scenario}" is missing, so the topic cannot be demonstrated`,
        });
    }

    const score = roundScore(breakdown.reduce((total, entry) => total + entry.value, 0));
    return { ...candidate, score, breakdown };
}

/**
 * Ranks candidates: every catalogue value term, minus the three penalties,
 * ordered by `topics.strategy`.
 *
 * `existingTitles` is the titles currently on GitHub — `githubClient`
 * (Phase 6) supplies them; discovery has no token and passes `[]`.
 */
export function scoreCandidates(
    candidates: readonly TopicCandidate[],
    registry: Registry,
    existingTitles: readonly string[],
    config: DiscussionBotConfig,
    options: ScoringOptions = {},
): ScoredTopic[] {
    const context: ScoringContext = {
        registry,
        config,
        scenarioStatuses: options.scenarioStatuses ?? {},
        existingTitles: new Set(
            existingTitles
                .filter((title) => title.trim() !== '')
                .map((title) => normalizeTitle(title)),
        ),
    };

    const scored = candidates.map((candidate) => scoreCandidate(candidate, context));
    return orderByStrategy(config.topics.strategy, scored);
}

/**
 * Applies `topics.strategy`.
 *
 * Only `prioritize-unpublished` exists in v1. The default branch throws a
 * `ConfigError` rather than falling back, so a strategy name invented in a
 * config file can never be silently ignored.
 */
export function orderByStrategy(
    strategy: string,
    scored: readonly ScoredTopic[],
): ScoredTopic[] {
    switch (strategy) {
        case 'prioritize-unpublished':
            return [...scored].sort(compareTopics);
        default:
            throw new ConfigError(
                `topics.strategy: unknown selection strategy ${JSON.stringify(strategy)}`
                    + ' (supported: prioritize-unpublished)',
                'topics.strategy',
                strategy,
            );
    }
}

// ── Selection ────────────────────────────────────────────────────────────────

/**
 * How many refusal reasons a "nothing to publish" message spells out. A catalog
 * of 14 unready topics must not produce a 14-line sentence in a job summary.
 */
const MAX_REASON_DETAILS = 3;

/** Why a topic may not be published, or `undefined` when it may. */
function blockReason(topic: ScoredTopic, requireE2E: boolean): string | undefined {
    if (topic.source === 'analyzer') {
        return 'analyzer proposal: a human must add it to topics.catalog first';
    }

    const published = topic.breakdown.find((entry) => entry.source === 'registry');
    if (published !== undefined) {
        return published.note ?? 'already published';
    }

    if (requireE2E) {
        const gate = topic.breakdown.find((entry) => entry.source === 'gate');
        if (gate !== undefined) {
            return gate.note ?? 'the E2E scenario is missing';
        }
    }

    return undefined;
}

/**
 * Picks the next `count` publishable topics off a ranking.
 *
 * An empty result is legitimate — an exhausted calendar, a catalog waiting for
 * its first E2E scenario, or nothing but proposals — so instead of throwing it
 * returns `reason` for the caller to print. Topics below the cut are not
 * reported as skipped: they were not refused, they were simply not needed.
 */
export function selectNext(
    scored: readonly ScoredTopic[],
    options: SelectionOptions = {},
): NextSelection {
    const count = Math.max(1, Math.floor(options.count ?? DEFAULT_SELECTION_COUNT));
    const requireE2E = options.requireE2E ?? true;

    const topics: ScoredTopic[] = [];
    const skipped: SkippedTopic[] = [];

    for (const topic of scored) {
        if (topics.length >= count) { break; }

        const reason = blockReason(topic, requireE2E);
        if (reason === undefined) {
            topics.push(topic);
        } else {
            skipped.push({ topicId: topic.topicId, reason });
        }
    }

    if (topics.length > 0) {
        return { topics, reason: null, skipped };
    }
    if (skipped.length === 0) {
        return { topics, reason: 'nothing to publish: the catalog has no candidates', skipped };
    }

    const details = skipped
        .slice(0, MAX_REASON_DETAILS)
        .map((entry) => `${entry.topicId} (${entry.reason})`)
        .join('; ');
    const remaining = skipped.length - MAX_REASON_DETAILS;
    return {
        topics,
        reason: `nothing to publish: ${details}${remaining > 0 ? ` and ${remaining} more` : ''}`,
        skipped,
    };
}

// ── Analyzer proposals ───────────────────────────────────────────────────────

/**
 * Where a documentation bullet stops naming the action and starts explaining it:
 * a spaced dash, an arrow, a colon, a semicolon, an opening parenthesis or the
 * end of a sentence.
 *
 * Real bullets read `Export a folder: right-click a folder → 📁 Export Folder to
 * Markdown…`, so the clause before the first boundary is the closest thing to an
 * imperative phrase the documentation offers.
 */
const USE_CASE_CLAUSE_END = /\s+[—–]\s+|→|:\s|;\s|\(\s*|\.\s|\.$|[!?]/;

/** A title stays a title: anything longer is cut on a word boundary. */
const MAX_USE_CASE_WORDS = 16;

/** Reduces a use-case bullet to the phrase that names the action. */
function summarizeUseCase(useCase: string): string {
    const clause = useCase
        .trim()
        .split(USE_CASE_CLAUSE_END)[0]
        .replace(/[….\s]+$/, '')
        .trim();
    const words = clause.split(/\s+/).filter((word) => word !== '');
    const kept = words.length > MAX_USE_CASE_WORDS ? words.slice(0, MAX_USE_CASE_WORDS) : words;
    return kept.join(' ');
}

/**
 * Templates a use case into a problem-driven title: `"How do you <use case>?"`.
 *
 * The use case is first trimmed to its action clause, so a bullet's trailing
 * explanation never ends up in a Discussion title.
 */
export function topicQuestion(useCase: string): string {
    return `How do you ${lowerFirstSentence(summarizeUseCase(useCase))}?`;
}

/** Stable, readable id for a proposal: `slugify("<feature> <use case>")`. */
function proposalTopicId(feature: Feature, useCase: string): string {
    return slugify(`${feature.id} ${useCase}`);
}

/**
 * Builds one proposal stub, or `undefined` when the bullet has no usable action
 * phrase.
 *
 * The free-text fields stay empty on purpose: a proposal is a question for a
 * human, and inventing pain points or outcomes would put words in the
 * documentation's mouth.
 */
function createProposal(feature: Feature, useCase: string): TopicCandidate | undefined {
    const action = summarizeUseCase(useCase);
    if (action === '') { return undefined; }

    const scores: TopicScores = {
        seo: DEFAULT_TOPIC_SCORE,
        userValue: DEFAULT_TOPIC_SCORE,
        marketing: DEFAULT_TOPIC_SCORE,
        novelty: ANALYZER_PROPOSAL_NOVELTY,
    };

    return {
        topicId: proposalTopicId(feature, action),
        title: topicQuestion(useCase),
        feature: feature.id,
        useCase: slugify(action),
        problem: feature.description,
        alternative: '',
        painPoints: [],
        capabilities: [useCase],
        outcomes: [],
        scores,
        scenario: '',
        source: 'analyzer',
        featureDescription: feature.description,
        warnings: [
            `${PROPOSAL_WARNING_PREFIX}: fill in problem, alternative, pain points, `
                + 'outcomes and a scenario before moving this entry to topics.catalog',
        ],
    };
}

/**
 * Writes documentation-derived candidate suggestions (verb-first use-case
 * bullets from the Phase 1 inventory) into `registry.topics` — and nowhere else.
 *
 * Proposals never reach publication on their own: they are marked
 * `source: 'analyzer'`, which `selectNext` refuses. The catalog stays the
 * human's steering wheel; this only makes sure a documented use case that nobody
 * wrote a topic for shows up in the diff instead of being forgotten.
 *
 * Ids already known to the catalog, the registry, or the published history are
 * skipped, so running it weekly adds nothing after the first pass.
 */
export function proposeFromInventory(
    inventory: FeatureInventory,
    registry: Registry,
    config: DiscussionBotConfig,
): ProposalResult {
    const known = new Set<string>([
        ...config.topics.catalog.map((entry) => entry.topicId),
        ...registry.topics.map((topic) => topic.topicId),
        ...registry.published.map((entry) => entry.topicId),
    ]);

    const proposals: TopicCandidate[] = [];
    for (const feature of inventory.features) {
        for (const useCase of feature.useCases) {
            const proposal = createProposal(feature, useCase);
            // A bullet with no usable action phrase (blank, or purely a
            // parenthetical) proposes nothing rather than a nonsense title.
            if (proposal === undefined || known.has(proposal.topicId)) { continue; }

            known.add(proposal.topicId);
            proposals.push(proposal);
        }
    }

    return {
        registry: { ...registry, topics: [...registry.topics, ...proposals] },
        proposals,
    };
}

// ── Registry bookkeeping ─────────────────────────────────────────────────────

/**
 * Drops the score and its breakdown, leaving the plain `TopicCandidate` the
 * registry stores.
 *
 * The registry keeps the *order* (the ranking) and not the numbers: a stored
 * score would go stale the moment a weight changed, and a stale number is worse
 * than none.
 */
export function toCandidate(topic: ScoredTopic): TopicCandidate {
    const { score: _score, breakdown: _breakdown, ...candidate } = topic;
    return candidate;
}

/**
 * Writes a fresh ranking into `registry.topics`.
 *
 * Catalog candidates take their score order. Analyzer proposals are kept behind
 * them, because they are not part of the ranking and dropping them would lose a
 * suggestion a human still has to triage. A catalog entry that has disappeared
 * from `topics.catalog` is dropped: the config is the truth.
 */
export function mergeRankedTopics(
    registry: Registry,
    ranked: readonly TopicCandidate[],
): Registry {
    const rankedIds = new Set(ranked.map((topic) => topic.topicId));
    const proposals = registry.topics.filter(
        (topic) => topic.source === 'analyzer' && !rankedIds.has(topic.topicId),
    );

    return { ...registry, topics: [...ranked, ...proposals] };
}
