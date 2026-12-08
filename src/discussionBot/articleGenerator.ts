// src/discussionBot/articleGenerator.ts
//
// Phase 4 — turns (`topic`, `inventory`, `screenshots`) into a complete article:
// problem first, feature last.
//
// The article contract (work plan, Phase 4) is a fixed skeleton, and this module
// is its only author:
//
//     # <the question, never the feature name>
//     ## The situation                 ← 1. problem / use case
//     ## What people do today          ← 2. the alternative without the product
//     ## Where it breaks down          ← 3. pain points
//     ## How <product> changes that    ← 4. capabilities (the only product mention)
//     ## What it saves you             ← 5. outcome
//     ## Seeing it work                ← 6. screenshots from the scenario
//     ## Try it                        ← 7. call to action
//
// Three rules make the output reviewable rather than merely generated:
//
// 1. **Every section is non-empty by construction.** A catalog field a human has
//    not filled in yet becomes a deterministic `TODO:` sentence instead of a
//    silently missing section, and `articleValidator`'s `E_PLACEHOLDER` refuses to
//    let that draft through. A half-written catalog entry cannot ship.
// 2. **The product is named in section 4 and nowhere else**, and no section
//    heading ever contains a feature name. The problem is the subject of the
//    article; the feature is the answer, arriving late.
// 3. **Images carry a literal `{{RAW_BASE}}` token.** The generator never guesses
//    the repository URL — the publisher (Phase 6) substitutes it — which keeps the
//    unit tests hermetic and the same article usable from a fork.
//
// Determinism: the same input object always produces a byte-identical article,
// because `generatedAt` is injected rather than read from a clock and every list
// keeps its input order.

import { toPosixPath } from './docAnalyzer';
import { DEFAULT_CATEGORY } from './config';
import { serializeFrontmatter, slugify } from './markdown';
import type {
    ArticleFrontmatter,
    ArticleGeneratorKind,
    Feature,
    FeatureInventory,
    GeneratedArticle,
    ScoreBreakdownEntry,
    TopicCandidate,
    TopicScores,
} from './types';

// ── The contract ─────────────────────────────────────────────────────────────

/**
 * Product name used in section 4. The one place the article names the product,
 * and a parameter everywhere so the engine stays extractable (Stage 2 ships it in
 * another repository's config, not in its source).
 */
export const DEFAULT_PRODUCT_NAME = 'Chat Wizard';

/** Placeholder for an image URL the publisher substitutes. */
export const RAW_BASE_TOKEN = '{{RAW_BASE}}';

/** Repository-relative directory articles and their assets live in. */
export const ARTICLE_CONTENT_DIR = 'content/discussions';

/** Marker every placeholder sentence starts with; `E_PLACEHOLDER` greps for it. */
export const PLACEHOLDER_MARKER = 'TODO';

/** The seven sections, in the order the contract fixes. */
export const ARTICLE_SECTION_KEYS = [
    'situation',
    'alternative',
    'painPoints',
    'capabilities',
    'outcomes',
    'screenshots',
    'callToAction',
] as const;

/** Identifies one of the seven sections. */
export type ArticleSectionKey = (typeof ARTICLE_SECTION_KEYS)[number];

/** Heading text of each section. Only `capabilities` carries the product name. */
const SECTION_TITLES: Record<ArticleSectionKey, string> = {
    situation: 'The situation',
    alternative: 'What people do today',
    painPoints: 'Where it breaks down',
    capabilities: 'How {product} changes that',
    outcomes: 'What it saves you',
    screenshots: 'Seeing it work',
    callToAction: 'Try it',
};

/** The `##` heading of one section. */
export function sectionTitle(
    key: ArticleSectionKey,
    productName: string = DEFAULT_PRODUCT_NAME,
): string {
    return SECTION_TITLES[key].replace('{product}', productName);
}

/**
 * The seven `##` headings, in order.
 *
 * `articleValidator`'s `E_HEADING_SET` compares an article against exactly this
 * list, so the contract is defined once and cannot drift between the writer and
 * the checker.
 */
export function sectionHeadings(productName: string = DEFAULT_PRODUCT_NAME): string[] {
    return ARTICLE_SECTION_KEYS.map((key) => sectionTitle(key, productName));
}

// ── Input and output shapes ──────────────────────────────────────────────────

/** Everything {@link generateArticle} needs; all of it is already computed. */
export interface ArticleInput {
    /** Catalog entry enriched by the analyzer (`featureDescription`, `warnings`). */
    topic: TopicCandidate;
    /** What the documentation says; supplies the feature description and anchors. */
    inventory: FeatureInventory;
    /** Score terms from the selector, copied into the frontmatter verbatim. */
    breakdown?: readonly ScoreBreakdownEntry[];
    /** Repository-relative PNG paths, in article order (`screenshotCollector`). */
    screenshots?: readonly string[];
    /** `publishing.category`; the Discussion category the draft is aimed at. */
    category?: string;
    /** `yyyy-mm-dd`, injected so two runs over the same inputs are identical. */
    generatedAt: string;
    /** Which provider wrote the body; `template` when nobody rephrased it. */
    generator?: ArticleGeneratorKind;
    /** Why a configured LLM was not used, so a reviewer knows. */
    llm?: { unavailableReason?: string };
    /** Overrides {@link DEFAULT_PRODUCT_NAME} (extraction readiness). */
    productName?: string;
}

/** Inputs of {@link buildFrontmatter}. */
export interface FrontmatterInput {
    topic: TopicCandidate;
    screenshots: readonly string[];
    /** Defaults to `topic.scores`. */
    scores?: TopicScores;
    breakdown?: readonly ScoreBreakdownEntry[];
    category?: string;
    generatedAt: string;
    generator?: ArticleGeneratorKind;
    llm?: { unavailableReason?: string };
}

// ── Small helpers ────────────────────────────────────────────────────────────

/** POSIX, no leading `./` or `/`: the shape a raw URL is built from. */
function posixAssetPath(repoRelativePath: string): string {
    return toPosixPath(repoRelativePath).trim().replace(/^\.?\/+/, '');
}

/** The sentence a missing catalog field becomes. Deliberately fails validation. */
export function placeholderText(field: string): string {
    return `${PLACEHOLDER_MARKER}: the catalog entry has no ${field} yet, so this section`
        + ' cannot be written. Fill it in under topics.catalog and regenerate.';
}

/** A non-empty string, or its placeholder. */
function fieldOrPlaceholder(value: string, field: string): string {
    const trimmed = value.trim();
    return trimmed === '' ? placeholderText(field) : trimmed;
}

/** A non-empty bullet list, or a single placeholder bullet. */
function listOrPlaceholder(items: readonly string[], field: string): string[] {
    const kept = items.map((item) => item.trim()).filter((item) => item !== '');
    return kept.length === 0 ? [placeholderText(field)] : kept;
}

/** Markdown bullet list. */
function bullets(items: readonly string[]): string {
    return items.map((item) => `- ${item}`).join('\n');
}

/** Joins non-empty blocks with one blank line between them. */
function blocks(...parts: (string | undefined)[]): string {
    return parts
        .filter((part): part is string => part !== undefined && part.trim() !== '')
        .join('\n\n');
}

/** One `##` section: heading, then body. `renderBody` supplies the spacing. */
function section(key: ArticleSectionKey, body: string, productName: string): string {
    return `## ${sectionTitle(key, productName)}\n\n${body}`;
}

/** Alt text for an article image: `01-semantic-query.png` → `semantic query`. */
export function imageAltText(fileName: string): string {
    const base = fileName.split(/[\\/]/).pop() ?? fileName;
    const withoutExtension = base.replace(/\.[a-z0-9]+$/i, '');
    const withoutOrder = withoutExtension.replace(/^\d+[-_]/, '');
    const words = withoutOrder.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
    return words === '' ? 'Screenshot' : words;
}

/**
 * The Markdown for one captured frame.
 *
 * The URL is relative to a `{{RAW_BASE}}` token on purpose: a Discussion cannot
 * reference a repository-local file, and the generator may not know the final
 * repository URL (that is the publisher's job).
 */
export function articleImageMarkdown(repoRelativePath: string, alt?: string): string {
    const assetPath = posixAssetPath(repoRelativePath);
    return `![${alt ?? imageAltText(assetPath)}](${RAW_BASE_TOKEN}/${assetPath})`;
}

/** Every image target in a Markdown body, in document order. */
export function extractImageTargets(markdown: string): string[] {
    const targets: string[] = [];
    const pattern = /!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
    for (let match = pattern.exec(markdown); match !== null; match = pattern.exec(markdown)) {
        targets.push(match[1]);
    }
    return targets;
}

/** The inventory's view of a feature, or `undefined` for a stale catalog id. */
export function findFeature(inventory: FeatureInventory, featureId: string): Feature | undefined {
    return inventory.features.find((feature) => feature.id === featureId);
}

/** `yyyy-mm-dd` in UTC: the one date format the frontmatter and file name use. */
export function formatArticleDate(date: Date): string {
    return date.toISOString().slice(0, 10);
}

/** Article file stem and asset folder name: `<yyyy-mm-dd>-<topicId>`. */
export function articleStem(topic: TopicCandidate, generatedAt: string): string {
    return `${generatedAt}-${slugify(topic.topicId)}`;
}

// ── Sections ─────────────────────────────────────────────────────────────────

/**
 * Section 1 — the problem in the reader's words.
 *
 * The catalog's `problem` is the whole section; the closing sentence only says
 * *when* the problem shows up, which is the thing a reader recognises.
 */
function situationSection(topic: TopicCandidate, productName: string): string {
    const problem = fieldOrPlaceholder(topic.problem, 'problem');

    return section('situation', blocks(
        problem,
        'It does not arrive as a ticket. It arrives in review, in onboarding, and in the middle of a'
            + ' change that suddenly needs a justification nobody wrote down.',
    ), productName);
}

/** Section 2 — the workarounds that exist today, before any product mention. */
function alternativeSection(topic: TopicCandidate, productName: string): string {
    const alternative = fieldOrPlaceholder(topic.alternative, 'alternative');

    return section('alternative', blocks(
        alternative,
        'Each of those options is reasonable — it is the best available answer when nothing indexes'
            + ' the conversations where the work actually happened.',
    ), productName);
}

/** Section 3 — what specifically fails in those workarounds. */
function painPointsSection(topic: TopicCandidate, productName: string): string {
    const painPoints = listOrPlaceholder(topic.painPoints, 'pain points');

    return section('painPoints', blocks(
        bullets(painPoints),
        'The common thread is that every option depends on remembering something: where the'
            + ' conversation lives, which words it used, or that it happened at all.',
    ), productName);
}

/**
 * Section 4 — the capabilities, and the only place the product is named.
 *
 * The documentation's own description is quoted rather than paraphrased, and the
 * anchor it came from is printed, so a reviewer can check the claim in one click.
 * When the catalog names a feature the analyzer does not know, the section says so
 * instead of inventing evidence.
 */
function capabilitiesSection(
    topic: TopicCandidate,
    inventory: FeatureInventory,
    productName: string,
): string {
    const feature = findFeature(inventory, topic.feature);
    const catalogCapabilities = topic.capabilities.filter((item) => item.trim() !== '');
    // A catalog entry may leave capabilities to the documentation: verb-first
    // use-case bullets are exactly the kind of thing to fall back on.
    const capabilities = catalogCapabilities.length > 0
        ? listOrPlaceholder(catalogCapabilities, 'capabilities')
        : feature !== undefined && feature.useCases.length > 0
            ? feature.useCases
            : listOrPlaceholder(topic.capabilities, 'capabilities');

    const intro = feature === undefined
        ? `${productName} has no documented section for \`${topic.feature}\` yet, so the`
            + ' capabilities below come from the catalog alone.'
        : blocks(
            `${productName} addresses this through **${feature.name}**.`,
            feature.description === '' ? undefined : feature.description,
        );

    const evidence = feature === undefined || feature.sectionRefs.length === 0
        ? undefined
        : `Documented in \`${feature.sectionRefs[0]}\`; the frames further down come from the`
            + ' scenario that exercises it.';

    return section('capabilities', blocks(intro, bullets(capabilities), evidence), productName);
}

/** Section 5 — what the reader gets, in outcomes rather than features. */
function outcomesSection(topic: TopicCandidate, productName: string): string {
    const outcomes = listOrPlaceholder(topic.outcomes, 'outcomes');

    return section('outcomes', blocks(
        bullets(outcomes),
        'Measured against the workaround, the saving is not the lookup itself — it is the'
            + ' reconstruction work that no longer happens.',
    ), productName);
}

/**
 * Section 6 — the proof.
 *
 * Every frame comes from an executed scenario; a draft without frames says so in
 * plain prose. It does **not** emit a `TODO`, because "no screenshot yet" is not a
 * half-written catalog field — `E_NO_SCREENSHOT` is the rule that blocks it, and
 * only when `screenshots.enabled` is true.
 */
function screenshotsSection(
    topic: TopicCandidate,
    screenshots: readonly string[],
    productName: string,
): string {
    if (screenshots.length === 0) {
        return section('screenshots', blocks(
            'There are no captured frames in this draft yet. They are produced by running the'
                + ` scenario \`${topic.scenario}\` before the article is opened for review, so this`
                + ' section is not ready to publish.',
        ), productName);
    }

    const frames = screenshots.map((path) => articleImageMarkdown(path)).join('\n\n');

    return section('screenshots', blocks(
        `Every frame below was captured from the end-to-end scenario \`${topic.scenario}\` in a real`
            + ' editor window, in the order the steps happen. Nothing here is a mock-up.',
        frames,
    ), productName);
}

/** Section 7 — the call to action. No product name: section 4 already made the case. */
function callToActionSection(topic: TopicCandidate, productName: string): string {
    return section('callToAction', blocks(
        'If the frames above look like something you would use:',
        bullets([
            'Install the extension and open the panel described above.',
            `Re-run \`${topic.scenario}\` yourself and compare the result with the frames here.`,
            'If it behaves differently on your machine, reply in this Discussion — the scenario and'
                + ' the frames are what make the difference diagnosable.',
        ]),
    ), productName);
}

/** Assembles the seven sections, in contract order, into one Markdown body. */
export function renderBody(input: ArticleInput): string {
    const productName = input.productName ?? DEFAULT_PRODUCT_NAME;
    const screenshots = input.screenshots ?? [];

    const body = blocks(
        `# ${fieldOrPlaceholder(input.topic.title, 'title')}`,
        situationSection(input.topic, productName),
        alternativeSection(input.topic, productName),
        painPointsSection(input.topic, productName),
        capabilitiesSection(input.topic, input.inventory, productName),
        outcomesSection(input.topic, productName),
        screenshotsSection(input.topic, screenshots, productName),
        callToActionSection(input.topic, productName),
    );
    // Exactly one trailing newline, so the file ends like a text file should and
    // two runs stay byte-identical.
    return `${body.replace(/\n+$/, '')}\n`;
}

// ── Frontmatter ──────────────────────────────────────────────────────────────

/**
 * The review record: what was generated, from which catalog entry, with which
 * score, against which scenario.
 *
 * `breakdown` is copied verbatim from the selector, so a year later the reasoning
 * behind the article is still in the file itself (`--why` reconstructs the same
 * numbers). Every value is a plain string, number or array — the codec in
 * `markdown.ts` only has to serialise a mapping.
 */
export function buildFrontmatter(input: FrontmatterInput): ArticleFrontmatter {
    return {
        title: input.topic.title,
        topicId: input.topic.topicId,
        feature: input.topic.feature,
        useCase: input.topic.useCase,
        category: input.category ?? DEFAULT_CATEGORY,
        scenario: input.topic.scenario,
        generatedAt: input.generatedAt,
        generator: input.generator ?? 'template',
        scores: { ...(input.scores ?? input.topic.scores) },
        breakdown: [...(input.breakdown ?? [])],
        screenshots: [...input.screenshots],
        ...(input.llm === undefined ? {} : { llm: { ...input.llm } }),
    };
}

// ── The article ──────────────────────────────────────────────────────────────

/**
 * Builds a complete, publishable-shaped article from catalog fields, the
 * documentation inventory and the frames a scenario captured.
 *
 * Pure: no filesystem, no clock, no network. Writing the file is the CLI's job
 * (`scripts/discussions/generate.ts`), and rephrasing the prose is
 * `llmProviders.polish` — this function is the deterministic baseline everything
 * else falls back to.
 */
export function generateArticle(input: ArticleInput): GeneratedArticle {
    return {
        frontmatter: buildFrontmatter({
            topic: input.topic,
            screenshots: input.screenshots ?? [],
            ...(input.breakdown === undefined ? {} : { breakdown: input.breakdown }),
            ...(input.category === undefined ? {} : { category: input.category }),
            generatedAt: input.generatedAt,
            ...(input.generator === undefined ? {} : { generator: input.generator }),
            ...(input.llm === undefined ? {} : { llm: input.llm }),
        }),
        body: renderBody(input),
    };
}

/**
 * The exact bytes of the article file: frontmatter block, then the body.
 *
 * Serialising through `markdown.ts` fixes the key order, which is what makes two
 * runs over the same inputs a no-op diff instead of a reshuffled file.
 */
export function renderArticle(article: GeneratedArticle): string {
    return `${serializeFrontmatter(article.frontmatter)}${article.body}`;
}
