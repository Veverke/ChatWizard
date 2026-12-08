// src/discussionBot/types.ts
//
// Phase 0 contracts for the GitHub Discussions automation. Every later phase
// codes against the types in this file and nothing else, so this is the file
// that has to be right before any behaviour is written.
//
// ── Folder rule (review-enforced) ────────────────────────────────────────────
// Only `scenarioGate.ts` and `screenCapture.ts` may reference `process.platform`,
// `spawn`, or any repository-specific path. Everything else in
// `src/discussionBot/**` must be a pure function of its arguments: that is what
// makes `git mv src/discussionBot packages/discussion-engine/src` the bulk of
// the roadmap's Stage 2 extraction, and it is also why the two host adapters
// below are declared here rather than discovered later.
//
// This module is types only — it emits no JavaScript, so it can never leak into
// `dist/extension.js`.

// ── Configuration (`.github/discussion-bot.yml`) ─────────────────────────────

/** Version stamp of the configuration schema. A change here is a migration. */
export type ConfigVersion = 1;

/**
 * The four judgements a catalog entry carries, each scored 0–10.
 *
 * Shared key set between scores (how good a topic is) and weights (how much
 * that goodness is worth), so the Topic Selection Engine can iterate instead of
 * repeating the formula.
 */
export type TopicMetric = 'seo' | 'userValue' | 'marketing' | 'novelty';

/** Per-topic value judgements, each 0–10, written by a human in the catalog. */
export type TopicScores = Record<TopicMetric, number>;

/**
 * Relative weight of each metric. The defaults sum to 1 so a total score can be
 * read as "out of 10"; they live in `config.ts` as `DEFAULT_TOPIC_WEIGHTS`.
 */
export type TopicWeights = Record<TopicMetric, number>;

/**
 * One curated, problem-driven discussion topic.
 *
 * Every field maps onto a section of the generated article (problem →
 * "The situation", alternative → "What people do today", …), which is why the
 * deterministic `templateProvider` can produce a publishable draft with no LLM.
 */
export interface TopicCatalogEntry {
    /** Stable kebab-case id; the registry's dedup key. */
    topicId: string;
    /** The article H1 — a question about a problem, never a feature name. */
    title: string;
    /** Feature id from the inventory (`search`, `knowledge-base`, …). */
    feature: string;
    /** Use case within that feature; the unit of coverage, not the feature. */
    useCase: string;
    problem: string;
    /** How people solve it today, without the product. */
    alternative: string;
    painPoints: string[];
    capabilities: string[];
    outcomes: string[];
    scores: TopicScores;
    /** Scenario id that must exist in the E2E gate before publication. */
    scenario: string;
}

/** Where a candidate came from: the human catalog, or the Phase 1 analyzer. */
export type TopicSource = 'catalog' | 'analyzer';

/**
 * The analytics loop's memory for one topic: how much the published discussions
 * in its family moved its *novelty* score, and why.
 *
 * It is a nested object rather than a bare `breakdown` on `TopicCandidate` for
 * two reasons: `breakdown` already means "the score terms of *this* ranking"
 * (`ScoredTopic`), and `toCandidate` strips that on the way into the registry —
 * a stored score goes stale the moment a weight changes. An adjustment is not a
 * score, it is a durable, capped nudge, so it needs its own field that survives
 * the round trip.
 */
export interface TopicAnalytics {
    /**
     * Novelty points to add to the catalog's own score. Accumulates by one step
     * per collection and is capped to ±2, so one lucky post cannot pin the
     * calendar.
     */
    noveltyAdjustment: number;
    /** The ledger behind the number: one entry, `source: 'analytics'`. */
    breakdown: ScoreBreakdownEntry[];
}

/**
 * A catalog entry enriched with what the documentation analyzer found.
 *
 * `featureDescription` is empty (and `warnings` non-empty) when the catalog
 * names a feature the inventory does not know — a stale catalog must be
 * visible, never silent.
 */
export interface TopicCandidate extends TopicCatalogEntry {
    source: TopicSource;
    featureDescription: string;
    warnings: string[];
    /**
     * Set by `analytics.applyLearning` (Phase 7) and carried back into the
     * ranking by `buildCandidates`, so a weekly discovery run does not forget
     * what last week's engagement taught the pipeline.
     */
    analytics?: TopicAnalytics;
}

/** Which rule produced a scoring term; makes analytics-driven edits traceable. */
export type ScoreTermSource = 'config' | 'registry' | 'github' | 'gate' | 'analytics';

/** One term of a topic's score, recorded so the ranking stays explainable. */
export interface ScoreBreakdownEntry {
    term: string;
    value: number;
    source?: ScoreTermSource;
    note?: string;
}

/** A candidate plus its score and the exact terms that produced it. */
export interface ScoredTopic extends TopicCandidate {
    score: number;
    breakdown: ScoreBreakdownEntry[];
}

/** `schedule` section. */
export interface DiscussionBotSchedule {
    /** Cron expression for the discovery workflow; default `0 10 * * 1`. */
    cron: string;
}

/** `topics` section — the human's steering wheel. */
export interface DiscussionBotTopics {
    /** v1 implements `prioritize-unpublished` only; anything else is an error. */
    strategy: 'prioritize-unpublished';
    weights: TopicWeights;
    catalog: TopicCatalogEntry[];
}

/** `approval` section. The PR is the approval gate; `none` is an escape hatch. */
export interface DiscussionBotApproval {
    mode: 'pull-request' | 'none';
}

/** `publishing` section. */
export interface DiscussionBotPublishing {
    /** Discussion category name; must exist in the repository. */
    category: string;
    /** When true a topic cannot be published without a green E2E scenario. */
    requireE2ETest: boolean;
    /** Branch the published images are read from. */
    defaultBranch: string;
}

/** `screenshots` section. */
export interface DiscussionBotScreenshots {
    enabled: boolean;
    /** Capture geometry; ≥ 800 px wide is enforced by the asset collector. */
    viewport: { width: number; height: number };
}

/** `tracking` section — where the durable registry lives. */
export interface DiscussionBotTracking {
    /** Repository-relative path; default `discussion-registry.json`. */
    file: string;
}

/**
 * The complete `.github/discussion-bot.yml` schema — the only per-repository
 * file in the pipeline. It is deliberately generic and version-stamped so that
 * Stage 2 can move the engine to another repository without touching it.
 */
export interface DiscussionBotConfig {
    version: ConfigVersion;
    enabled: boolean;
    /** Repository-relative Markdown sources for the Documentation Analyzer. */
    sources: string[];
    schedule: DiscussionBotSchedule;
    topics: DiscussionBotTopics;
    approval: DiscussionBotApproval;
    publishing: DiscussionBotPublishing;
    screenshots: DiscussionBotScreenshots;
    tracking: DiscussionBotTracking;
}

// ── Documentation inventory (Phase 1) ────────────────────────────────────────

/** One feature extracted from the documentation. */
export interface Feature {
    /** Slug of the source heading (`mcp-server-ai-integrations`). */
    id: string;
    /** Heading text as the product writes it. */
    name: string;
    /** First sentence of the section body. */
    description: string;
    /** `path#Lx-Ly` anchors so an article can cite its evidence. */
    sectionRefs: string[];
    /** Bullet items that start with a verb — candidate use cases. */
    useCases: string[];
}

/** A non-fatal problem found while reading sources (a missing file, say). */
export interface AnalyzerWarning {
    /** Repository-relative source the warning is about. */
    source: string;
    message: string;
}

/**
 * The factual substrate every article is generated from: what the product does,
 * in the product's own words, with anchors back to the documentation.
 */
export interface FeatureInventory {
    features: Feature[];
    warnings: AnalyzerWarning[];
}

// ── E2E validation (Phase 3) ─────────────────────────────────────────────────

/** The three verdicts of the gate; `missing` and `failed` both block publishing. */
export type ScenarioStatus = 'passed' | 'missing' | 'failed';

/** Where a scenario lives and which test inside it demonstrates the topic. */
export interface ScenarioMapping {
    /** Scenario id referenced by `TopicCatalogEntry.scenario`. */
    id: string;
    /** Repository-relative TypeScript spec (`test/e2e/discussion/x.test.ts`). */
    spec: string;
    /** Mocha test name (`--grep` target) inside that spec. */
    testName: string;
}

/** What running one scenario produced. */
export interface ScenarioResult {
    id: string;
    status: ScenarioStatus;
    durationMs: number;
    /** Human-readable reason, copied into the PR body by Phase 5. */
    error?: string;
    /** Absolute paths of the PNGs the scenario captured, in filename order. */
    screenshots: string[];
}

/** Options accepted by a {@link ScenarioRunner}. */
export interface ScenarioRunOptions {
    /** Repository root; spec paths and the generated config resolve here. */
    rootDir: string;
    /** Wall-clock limit for one scenario. Default: 10 minutes. */
    timeoutMs?: number;
    /** Directory the scenario writes PNGs into (`CW_SCREENSHOT_DIR`). */
    screenshotDir?: string;
    /** Extra environment, merged over the runner's own environment. */
    env?: Record<string, string | undefined>;
    /** Screenshot file names the run must produce for a `passed` verdict. */
    expectedScreenshots?: string[];
}

/**
 * Host adapter #1 — executes one E2E scenario.
 *
 * The only implementation today is `scenarioGate.ts` (`@vscode/test-electron`);
 * a Playwright or Go runner can be added at Stage 2 without touching a caller.
 */
export interface ScenarioRunner {
    run(mapping: ScenarioMapping, opts: ScenarioRunOptions): Promise<ScenarioResult>;
}

/** A fully-resolved command line for an OS-level screen grab. */
export interface ScreenCaptureCommand {
    cmd: string;
    args: string[];
}

/**
 * Host adapter #2 — captures the screen into a file.
 *
 * `buildCommand` takes the platform as an argument (and is therefore pure),
 * which is what makes the per-OS logic unit-testable with no display and no
 * spawn. Only `screenCapture.ts` may read `process.platform` itself.
 */
export interface ScreenCapture {
    buildCommand(platform: NodeJS.Platform, outPath: string): ScreenCaptureCommand;
    capture(outPath: string): Promise<void>;
}

// ── Registry (the pipeline's only durable memory) ────────────────────────────

/** A discussion that has been published; the dedup memory. */
export interface PublishedEntry {
    topicId: string;
    discussionNumber: number;
    discussionId: string;
    url: string;
    title: string;
    feature: string;
    useCase: string;
    /** `yyyy-mm-dd`. */
    publishedAt: string;
    /** Commit the article was merged at, so the published text is recoverable. */
    sourceSha: string;
}

/**
 * One analytics sample for a published discussion.
 *
 * There is deliberately **no `views` field**: no GitHub API — GraphQL, REST or
 * the repository traffic API — exposes Discussion view counts. Recording a
 * fabricated number would corrupt the very scoring signal this data feeds, so
 * the field does not exist at all.
 */
export interface PerformanceEntry {
    /** ISO timestamp of the collection. */
    collectedAt: string;
    comments: number;
    reactions: number;
    upvotes: number;
    isAnswered: boolean;
    category: string;
    /** True when the discussion no longer exists; keeps a deletion visible. */
    missing?: boolean;
}

/**
 * Rolling sample history for one discussion, newest last, capped at 8 samples
 * by `analytics.mergePerformance` so the file grows slowly but a trend remains
 * readable. A list (rather than a single sample) is what "the last 8
 * collections per discussion" requires.
 */
export type PerformanceHistory = PerformanceEntry[];

/** `discussion-registry.json`, at the path named by `tracking.file`. */
export interface Registry {
    version: 1;
    /** Ranked candidates, including analyzer proposals awaiting a human. */
    topics: TopicCandidate[];
    published: PublishedEntry[];
    /** Keyed by `PublishedEntry.discussionNumber` (as a string). */
    performance: Record<string, PerformanceHistory>;
}

// ── Generated articles (Phase 4) ─────────────────────────────────────────────

/** Which provider wrote the body; `template` is the CI default. */
export type ArticleGeneratorKind = 'template' | 'llm';

/** Frontmatter of one generated article. Doubles as the review record. */
export type ArticleFrontmatter = {
    title: string;
    topicId: string;
    feature: string;
    useCase: string;
    category: string;
    /** Scenario that proved the topic, so a reader can re-run it. */
    scenario: string;
    /** `yyyy-mm-dd`; injected so two runs with the same inputs are identical. */
    generatedAt: string;
    generator: ArticleGeneratorKind;
    scores: TopicScores;
    breakdown: ScoreBreakdownEntry[];
    /** Repository-relative image paths, in article order. */
    screenshots: string[];
    /** Set when an LLM was configured but unusable, so reviewers know why. */
    llm?: { unavailableReason?: string };
};

/** A complete article: parsed frontmatter plus the Markdown body. */
export interface GeneratedArticle {
    frontmatter: ArticleFrontmatter;
    body: string;
}

/**
 * A YAML frontmatter block, generically typed. The codec in `markdown.ts` is
 * deliberately shape-agnostic — it round-trips whatever mapping it is given —
 * and `ArticleFrontmatter` is the shape the generator happens to write.
 */
export type Frontmatter = Record<string, unknown>;

