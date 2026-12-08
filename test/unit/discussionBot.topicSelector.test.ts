/**
 * test/unit/discussionBot.topicSelector.test.ts
 *
 * Phase 2 — the Topic Selection Engine.
 *
 * The properties that matter more than any single ranking:
 *
 *   1. a score is the *sum of its recorded terms* — an article's frontmatter is
 *      the only place the reasoning survives, so the two may never disagree;
 *   2. a penalty keeps a topic out of first place, but only `selectNext`'s
 *      filters keep it out of publication (published topics and analyzer
 *      proposals must never be selected, whatever their score);
 *   3. reruns are byte-identical: same inputs, same order, stable tie-break.
 *
 * The last suite ranks the *real* catalog against the real documentation, which
 * is what keeps a stale catalog visible as soon as the docs rename a section.
 */

import * as assert from 'assert';
import * as path from 'path';
import {
    ConfigError,
    DEFAULT_TOPIC_WEIGHTS,
    buildDefaultConfig,
    loadConfig,
} from '../../src/discussionBot/config';
import { analyzeSources, readSources } from '../../src/discussionBot/docAnalyzer';
import { emptyRegistry } from '../../src/discussionBot/registry';
import {
    ANALYTICS_NOVELTY_TERM,
    ANALYZER_PROPOSAL_NOVELTY,
    GITHUB_DUPLICATE_PENALTY,
    GITHUB_DUPLICATE_TERM,
    METRIC_ORDER,
    MISSING_SCENARIO_PENALTY,
    MISSING_SCENARIO_TERM,
    PUBLISHED_PENALTY,
    PUBLISHED_TERM,
    buildCandidates,
    mergeRankedTopics,
    orderByStrategy,
    proposeFromInventory,
    scoreCandidates,
    selectNext,
    toCandidate,
    topicQuestion,
} from '../../src/discussionBot/topicSelector';
import type {
    DiscussionBotConfig,
    Feature,
    FeatureInventory,
    PublishedEntry,
    Registry,
    ScenarioStatus,
    ScoredTopic,
    TopicCatalogEntry,
    TopicScores,
    TopicWeights,
} from '../../src/discussionBot/types';

// out/test/unit → repository root
const REPO_ROOT = path.resolve(__dirname, '../../..');

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function entry(topicId: string, overrides: Partial<TopicCatalogEntry> = {}): TopicCatalogEntry {
    return {
        topicId,
        title: `How do you ${topicId.replace(/-/g, ' ')}?`,
        feature: 'search',
        useCase: 'reverse-engineering',
        problem: '',
        alternative: '',
        painPoints: [],
        capabilities: [],
        outcomes: [],
        scores: { seo: 5, userValue: 5, marketing: 5, novelty: 5 },
        scenario: `${topicId}-scenario`,
        ...overrides,
    };
}

function config(options: {
    catalog?: TopicCatalogEntry[];
    weights?: Partial<TopicWeights>;
    requireE2ETest?: boolean;
    strategy?: string;
} = {}): DiscussionBotConfig {
    const base = buildDefaultConfig(true);
    return {
        ...base,
        topics: {
            // `strategy` is validated by the loader; the test casts a bogus value
            // through it on purpose to prove the selector refuses it too.
            strategy: (options.strategy ?? 'prioritize-unpublished') as 'prioritize-unpublished',
            weights: { ...base.topics.weights, ...options.weights },
            catalog: options.catalog ?? [],
        },
        publishing: {
            ...base.publishing,
            requireE2ETest: options.requireE2ETest ?? true,
        },
    };
}

function feature(id: string, overrides: Partial<Feature> = {}): Feature {
    return {
        id,
        name: id,
        description: `${id} description.`,
        sectionRefs: [`docs/user-guide.md#L1-L2`],
        useCases: [],
        ...overrides,
    };
}

function inventory(...features: Feature[]): FeatureInventory {
    return { features, warnings: [] };
}

function publishedEntry(topicId: string, discussionNumber = 123): PublishedEntry {
    return {
        topicId,
        discussionNumber,
        discussionId: `D_${discussionNumber}`,
        url: `https://github.com/veverke/chatwizard/discussions/${discussionNumber}`,
        title: `How do you ${topicId}?`,
        feature: 'search',
        useCase: 'reverse-engineering',
        publishedAt: '2026-12-14',
        sourceSha: 'abc1234',
    };
}

function registryWith(...published: PublishedEntry[]): Registry {
    return { ...emptyRegistry(), published };
}

/** A candidate as `buildCandidates` would produce it. */
function candidate(topicId: string, overrides: Partial<TopicCatalogEntry> = {}) {
    return buildCandidates(config({ catalog: [entry(topicId, overrides)] }), inventory())[0];
}

/** A scored topic built by hand, for the `selectNext` filters. */
function scoredTopic(
    topicId: string,
    score: number,
    extra: { source?: 'catalog' | 'analyzer'; breakdown?: ScoredTopic['breakdown'] } = {},
): ScoredTopic {
    return {
        ...candidate(topicId),
        source: extra.source ?? 'catalog',
        score,
        breakdown: extra.breakdown ?? [],
    };
}

const MAX_VALUE_SCORE = 10;

function scoreOf(scores: Partial<TopicScores>, weights?: Partial<TopicWeights>): number {
    const [scored] = scoreCandidates(
        [candidate('solo', { scores: { seo: 5, userValue: 5, marketing: 5, novelty: 5, ...scores } })],
        emptyRegistry(),
        [],
        config({ weights }),
    );
    return scored.score;
}

// ---------------------------------------------------------------------------
// buildCandidates
// ---------------------------------------------------------------------------

suite('discussionBot topicSelector — buildCandidates', () => {
    test('annotates every catalog entry with the documented feature description', () => {
        const candidates = buildCandidates(
            config({ catalog: [entry('first'), entry('second', { feature: 'knowledge-base' })] }),
            inventory(
                feature('search', { description: 'Search everything.' }),
                feature('knowledge-base', { description: 'Browse topics.' }),
            ),
        );

        assert.deepStrictEqual(candidates.map((item) => item.topicId), ['first', 'second']);
        assert.strictEqual(candidates[0].featureDescription, 'Search everything.');
        assert.strictEqual(candidates[1].featureDescription, 'Browse topics.');
        assert.deepStrictEqual(candidates.map((item) => item.source), ['catalog', 'catalog']);
        assert.deepStrictEqual(candidates.map((item) => item.warnings), [[], []]);
    });

    test('a feature the inventory does not know is a warning, not a crash', () => {
        const [orphan] = buildCandidates(
            config({ catalog: [entry('orphan', { feature: 'does-not-exist' })] }),
            inventory(feature('search')),
        );

        assert.strictEqual(orphan.featureDescription, '');
        assert.strictEqual(orphan.warnings.length, 1);
        assert.ok(
            orphan.warnings[0].includes('does-not-exist'),
            `warning should name the unknown feature: ${orphan.warnings[0]}`,
        );
    });

    test('an empty catalog produces no candidates', () => {
        assert.deepStrictEqual(buildCandidates(config(), inventory(feature('search'))), []);
    });
});

// ---------------------------------------------------------------------------
// scoreCandidates — weights
// ---------------------------------------------------------------------------

suite('discussionBot topicSelector — scoreCandidates weights', () => {
    test('applies the default weights: 0.35 seo + 0.30 userValue + 0.20 marketing + 0.15 novelty', () => {
        assert.deepStrictEqual(DEFAULT_TOPIC_WEIGHTS, {
            seo: 0.35,
            userValue: 0.3,
            marketing: 0.2,
            novelty: 0.15,
        });
        // 9*0.35 + 10*0.30 + 10*0.20 + 8*0.15 = 3.15 + 3 + 2 + 1.2
        assert.strictEqual(scoreOf({ seo: 9, userValue: 10, marketing: 10, novelty: 8 }), 9.35);
    });

    test('each metric contributes on its own (weight 1 isolates it)', () => {
        const isolate = (metric: keyof TopicWeights): number => {
            const weights: TopicWeights = { seo: 0, userValue: 0, marketing: 0, novelty: 0 };
            weights[metric] = 1;
            const scores: TopicScores = { seo: 0, userValue: 0, marketing: 0, novelty: 0 };
            scores[metric] = 7;
            return scoreOf(scores, weights);
        };

        for (const metric of METRIC_ORDER) {
            assert.strictEqual(isolate(metric), 7, `${metric} should score 7 on its own`);
        }
    });

    test('weights come from the config, so a policy change is a diff', () => {
        assert.strictEqual(
            scoreOf({ seo: 0, userValue: 10, marketing: 0, novelty: 0 }, { userValue: 0.5 }),
            5,
        );
    });

    test('the score is exactly the sum of its breakdown terms', () => {
        const [scored] = scoreCandidates(
            [candidate('sum', { scores: { seo: 7, userValue: 3, marketing: 9, novelty: 1 } })],
            registryWith(publishedEntry('sum')),
            [],
            config(),
        );

        const sum = scored.breakdown.reduce((total, term) => total + term.value, 0);
        assert.strictEqual(scored.score, Math.round(sum * 1000) / 1000);
    });

    test('records one weighted term per metric, in a fixed order, tagged config', () => {
        const [scored] = scoreCandidates([candidate('order')], emptyRegistry(), [], config());

        assert.deepStrictEqual(
            scored.breakdown.map((term) => term.term),
            [...METRIC_ORDER],
        );
        for (const term of scored.breakdown) {
            assert.strictEqual(term.source, 'config');
            assert.ok(
                (term.note ?? '').includes('weight'),
                `term ${term.term} should record its weight: ${term.note}`,
            );
        }
    });

    test('rounds away binary-float noise so two runs serialise identically', () => {
        // 7 * 0.1 === 0.7000000000000001 in IEEE 754.
        assert.strictEqual(scoreOf({ seo: 7, userValue: 0, marketing: 0, novelty: 0 }, { seo: 0.1 }), 0.7);
    });
});

// ---------------------------------------------------------------------------
// scoreCandidates — penalties
// ---------------------------------------------------------------------------

suite('discussionBot topicSelector — scoreCandidates penalties', () => {
    test('a published topicId loses 1000 and records the discussion number', () => {
        const scored = scoreCandidates(
            [candidate('recover-design-decisions'), candidate('fresh')],
            registryWith(publishedEntry('recover-design-decisions', 42)),
            [],
            config(),
        );

        const published = scored.find((item) => item.topicId === 'recover-design-decisions');
        assert.ok(published, 'the published topic must still be ranked, just last');
        assert.strictEqual(published.score, 5 + PUBLISHED_PENALTY);


        const term = published.breakdown.find((item) => item.term === PUBLISHED_TERM);
        assert.ok(term, 'the penalty must be recorded in the breakdown');
        assert.strictEqual(term.value, PUBLISHED_PENALTY);
        assert.strictEqual(term.source, 'registry');
        assert.ok((term.note ?? '').includes('#42'), `note should name the discussion: ${term.note}`);
    });

    test('the published penalty dominates any possible value score', () => {
        const [scored] = scoreCandidates(
            [candidate('best-possible', { scores: { seo: 10, userValue: 10, marketing: 10, novelty: 10 } })],
            registryWith(publishedEntry('best-possible')),
            [],
            config(),
        );

        assert.ok(scored.score < 0, `a published topic must never look attractive: ${scored.score}`);
        assert.strictEqual(scored.score, MAX_VALUE_SCORE + PUBLISHED_PENALTY);
    });

    test('a title already on GitHub loses 500, matched through normalizeTitle', () => {
        const [scored] = scoreCandidates(
            [candidate('dupe', { title: 'How do you recover a design decision?' })],
            emptyRegistry(),
            // Same title, different casing, punctuation and interrogative.
            ['recover a design decision'],
            config(),
        );

        const term = scored.breakdown.find((item) => item.term === GITHUB_DUPLICATE_TERM);
        assert.ok(term, 'the GitHub duplicate penalty must be recorded');
        assert.strictEqual(term.value, GITHUB_DUPLICATE_PENALTY);
        assert.strictEqual(term.source, 'github');
        assert.strictEqual(scored.score, 5 + GITHUB_DUPLICATE_PENALTY);
    });

    test('blank existing titles never match', () => {
        const [scored] = scoreCandidates([candidate('clean')], emptyRegistry(), ['', '   '], config());

        assert.deepStrictEqual(
            scored.breakdown.filter((item) => item.term === GITHUB_DUPLICATE_TERM),
            [],
        );
        assert.strictEqual(scored.score, 5);
    });

    test('a missing scenario loses 250 only while requireE2ETest is true', () => {
        const scenarioStatuses: Record<string, ScenarioStatus> = { 'gate-scenario': 'missing' };

        const [required] = scoreCandidates(
            [candidate('gate')],
            emptyRegistry(),
            [],
            config({ requireE2ETest: true }),
            { scenarioStatuses },
        );
        assert.strictEqual(required.score, 5 + MISSING_SCENARIO_PENALTY);

        const term = required.breakdown.find((item) => item.term === MISSING_SCENARIO_TERM);
        assert.ok(term);
        assert.strictEqual(term.source, 'gate');
        assert.ok((term.note ?? '').includes('gate-scenario'), `note should name the scenario: ${term.note}`);

        const [optional] = scoreCandidates(
            [candidate('gate')],
            emptyRegistry(),
            [],
            config({ requireE2ETest: false }),
            { scenarioStatuses },
        );
        assert.strictEqual(optional.score, 5);
        assert.deepStrictEqual(optional.breakdown.filter((item) => item.source === 'gate'), []);
    });

    test('a passing or failing scenario is not a scoring term — only "missing" is', () => {
        for (const status of ['passed', 'failed'] as ScenarioStatus[]) {
            const [scored] = scoreCandidates(
                [candidate('gate')],
                emptyRegistry(),
                [],
                config({ requireE2ETest: true }),
                { scenarioStatuses: { 'gate-scenario': status } },
            );
            assert.strictEqual(scored.score, 5, `status "${status}" must not change the score`);
        }
    });
});

// ---------------------------------------------------------------------------
// Ordering
// ---------------------------------------------------------------------------

suite('discussionBot topicSelector — ordering', () => {
    test('ranks by score, highest first', () => {
        const scored = scoreCandidates(
            buildCandidates(
                config({
                    catalog: [
                        entry('low', { scores: { seo: 1, userValue: 1, marketing: 1, novelty: 1 } }),
                        entry('high', { scores: { seo: 10, userValue: 10, marketing: 10, novelty: 10 } }),
                        entry('mid', { scores: { seo: 5, userValue: 5, marketing: 5, novelty: 5 } }),
                    ],
                }),
                inventory(),
            ),
            emptyRegistry(),
            [],
            config(),
        );

        assert.deepStrictEqual(scored.map((item) => item.topicId), ['high', 'mid', 'low']);
    });

    test('a published topic drops to the bottom of the ranking', () => {
        const scored = scoreCandidates(
            buildCandidates(
                config({
                    catalog: [
                        entry('best', { scores: { seo: 10, userValue: 10, marketing: 10, novelty: 10 } }),
                        entry('worst', { scores: { seo: 1, userValue: 1, marketing: 1, novelty: 1 } }),
                    ],
                }),
                inventory(),
            ),
            registryWith(publishedEntry('best')),
            [],
            config(),
        );

        assert.deepStrictEqual(scored.map((item) => item.topicId), ['worst', 'best']);
    });

    test('ties break on topicId, so the order never depends on input order', () => {
        const rank = (order: readonly string[]): string[] => scoreCandidates(
            buildCandidates(config({ catalog: order.map((id) => entry(id)) }), inventory()),
            emptyRegistry(),
            [],
            config(),
        ).map((item) => item.topicId);

        assert.deepStrictEqual(rank(['charlie', 'alpha', 'bravo']), ['alpha', 'bravo', 'charlie']);
        assert.deepStrictEqual(rank(['bravo', 'charlie', 'alpha']), ['alpha', 'bravo', 'charlie']);
        assert.deepStrictEqual(rank(['alpha', 'bravo', 'charlie']), ['alpha', 'bravo', 'charlie']);
    });

    test('orderByStrategy refuses a strategy it does not implement', () => {
        assert.throws(
            () => orderByStrategy('by-vibes', [scoredTopic('a', 1)]),
            (error: unknown) => {
                assert.ok(error instanceof ConfigError, 'expected a ConfigError');
                assert.strictEqual(error.configPath, 'topics.strategy');
                assert.ok(error.message.includes('by-vibes'), error.message);
                return true;
            },
        );
    });

    test('scoreCandidates dispatches through topics.strategy', () => {
        assert.throws(
            () => scoreCandidates([candidate('a')], emptyRegistry(), [], config({ strategy: 'by-vibes' })),
            (error: unknown) => error instanceof ConfigError,
        );
    });
});

// ---------------------------------------------------------------------------
// selectNext
// ---------------------------------------------------------------------------

suite('discussionBot topicSelector — selectNext', () => {
    test('returns the top topic, and only the top topic, by default', () => {
        const selection = selectNext([scoredTopic('first', 9), scoredTopic('second', 8)]);

        assert.deepStrictEqual(selection.topics.map((item) => item.topicId), ['first']);
        assert.strictEqual(selection.reason, null);
        // Below-the-cut topics are not refusals, so they are not reported.
        assert.deepStrictEqual(selection.skipped, []);
    });

    test('honours count and clamps a nonsensical one', () => {
        const ranking = [
            scoredTopic('a', 9),
            scoredTopic('b', 8),
            scoredTopic('c', 7),
        ];

        assert.deepStrictEqual(
            selectNext(ranking, { count: 2 }).topics.map((item) => item.topicId),
            ['a', 'b'],
        );
        assert.deepStrictEqual(
            selectNext(ranking, { count: 0 }).topics.map((item) => item.topicId),
            ['a'],
        );
    });

    test('never selects a published topic, whatever its score', () => {
        const published = scoredTopic('done', 9, {
            breakdown: [{ term: PUBLISHED_TERM, value: PUBLISHED_PENALTY, source: 'registry', note: 'already published as discussion #7' }],
        });
        const selection = selectNext([published, scoredTopic('fresh', 1)]);

        assert.deepStrictEqual(selection.topics.map((item) => item.topicId), ['fresh']);
        assert.deepStrictEqual(selection.skipped, [
            { topicId: 'done', reason: 'already published as discussion #7' },
        ]);
    });

    test('never selects an analyzer proposal', () => {
        const proposal = scoredTopic('proposed', 10, { source: 'analyzer' });
        const selection = selectNext([proposal]);

        assert.deepStrictEqual(selection.topics, []);
        assert.ok(selection.reason?.includes('proposed'), selection.reason ?? '');
        assert.ok(selection.reason?.includes('analyzer'), selection.reason ?? '');
    });

    test('a missing scenario blocks only while requireE2E is on', () => {
        const gated = scoredTopic('gated', 9, {
            breakdown: [{ term: MISSING_SCENARIO_TERM, value: MISSING_SCENARIO_PENALTY, source: 'gate', note: 'scenario "x" is missing' }],
        });

        assert.deepStrictEqual(selectNext([gated]).topics, []);
        assert.deepStrictEqual(
            selectNext([gated], { requireE2E: false }).topics.map((item) => item.topicId),
            ['gated'],
        );
    });

    test('a GitHub duplicate is deprioritised but still selectable', () => {
        const duplicate = scoredTopic('dupe', 1, {
            breakdown: [{ term: GITHUB_DUPLICATE_TERM, value: GITHUB_DUPLICATE_PENALTY, source: 'github' }],
        });

        assert.deepStrictEqual(
            selectNext([duplicate]).topics.map((item) => item.topicId),
            ['dupe'],
        );
    });

    test('an empty calendar is a result, not an error', () => {
        const selection = selectNext([]);

        assert.deepStrictEqual(selection.topics, []);
        assert.ok(selection.reason?.includes('no candidates'), selection.reason ?? '');
    });

    test('reports every refusal when nothing qualifies', () => {
        const selection = selectNext([
            scoredTopic('gated', 9, {
                breakdown: [{ term: MISSING_SCENARIO_TERM, value: MISSING_SCENARIO_PENALTY, source: 'gate', note: 'scenario "x" is missing' }],
            }),
            scoredTopic('proposed', 8, { source: 'analyzer' }),
        ]);

        assert.deepStrictEqual(selection.topics, []);
        assert.strictEqual(selection.skipped.length, 2);
        assert.ok(selection.reason?.includes('gated'), selection.reason ?? '');
        assert.ok(selection.reason?.includes('proposed'), selection.reason ?? '');
    });

    test('a blocker recorded without a note still reports a reason', () => {
        const selection = selectNext([
            scoredTopic('done', 9, {
                breakdown: [{ term: PUBLISHED_TERM, value: PUBLISHED_PENALTY, source: 'registry' }],
            }),
            scoredTopic('gated', 8, {
                breakdown: [{ term: MISSING_SCENARIO_TERM, value: MISSING_SCENARIO_PENALTY, source: 'gate' }],
            }),
        ]);

        assert.deepStrictEqual(selection.skipped, [
            { topicId: 'done', reason: 'already published' },
            { topicId: 'gated', reason: 'the E2E scenario is missing' },
        ]);
    });

    test('a fractional count is floored rather than selecting one extra topic', () => {
        const ranking = [scoredTopic('a', 9), scoredTopic('b', 8)];

        assert.deepStrictEqual(
            selectNext(ranking, { count: 1.9 }).topics.map((item) => item.topicId),
            ['a'],
        );
    });

    test('a long list of refusals is summarised, not spelled out in full', () => {
        const ranking = ['a', 'b', 'c', 'd', 'e'].map((id) => scoredTopic(id, 1, { source: 'analyzer' }));
        const selection = selectNext(ranking);

        assert.deepStrictEqual(selection.topics, []);
        assert.strictEqual(selection.skipped.length, 5, 'every refusal is still reported in full');
        assert.ok(selection.reason?.includes('and 2 more'), selection.reason ?? '');
        assert.ok(!selection.reason?.includes('d ('), selection.reason ?? '');
        assert.ok(!selection.reason?.includes('e ('), selection.reason ?? '');
    });
});


// ---------------------------------------------------------------------------
// Analyzer proposals
// ---------------------------------------------------------------------------

suite('discussionBot topicSelector — analyzer proposals', () => {
    const useCaseFeature = feature('sessions-panel', {
        description: 'One panel for every session.',
        useCases: ['Find a session by name', 'Export a session as Markdown'],
    });

    test('one proposal per use case, titled as a question', () => {
        const { proposals } = proposeFromInventory(inventory(useCaseFeature), emptyRegistry(), config());

        assert.strictEqual(proposals.length, 2);
        assert.strictEqual(proposals[0].title, 'How do you find a session by name?');
        assert.strictEqual(proposals[1].title, 'How do you export a session as Markdown?');
        assert.deepStrictEqual(proposals.map((item) => item.source), ['analyzer', 'analyzer']);
        assert.ok(
            proposals.every((item) => item.topicId.startsWith('sessions-panel-')),
            proposals.map((item) => item.topicId).join(', '),
        );
    });

    test('proposals carry no human judgement and cannot outrank a curated entry', () => {
        const { proposals } = proposeFromInventory(inventory(useCaseFeature), emptyRegistry(), config());
        const [scored] = scoreCandidates(proposals, emptyRegistry(), [], config());

        assert.strictEqual(proposals[0].scores.novelty, ANALYZER_PROPOSAL_NOVELTY);
        assert.deepStrictEqual(proposals[0].painPoints, []);
        assert.strictEqual(proposals[0].alternative, '');
        assert.strictEqual(proposals[0].scenario, '');
        assert.ok(scored.score <= 5, `a proposal must not score above the neutral default: ${scored.score}`);
    });

    test('a proposal explains what a human still has to fill in', () => {
        const { proposals } = proposeFromInventory(inventory(useCaseFeature), emptyRegistry(), config());

        assert.strictEqual(proposals[0].warnings.length, 1);
        assert.ok(proposals[0].warnings[0].includes('topics.catalog'), proposals[0].warnings[0]);
    });

    test('features without use cases produce nothing', () => {
        const { proposals, registry } = proposeFromInventory(
            inventory(feature('search')),
            emptyRegistry(),
            config(),
        );

        assert.deepStrictEqual(proposals, []);
        assert.deepStrictEqual(registry.topics, []);
    });

    test('a blank use case is skipped instead of becoming a nonsense title', () => {
        const { proposals } = proposeFromInventory(
            inventory(feature('search', { useCases: ['   ', 'Search by meaning'] })),
            emptyRegistry(),
            config(),
        );

        assert.strictEqual(proposals.length, 1);
        assert.strictEqual(proposals[0].title, 'How do you search by meaning?');
    });

    test('ids already known to the catalog, the registry or the history are skipped', () => {
        const useCases = ['Search by meaning'];
        const proposalId = 'search-search-by-meaning';
        const analyzed = inventory(feature('search', { useCases }));

        // Already curated: nothing to propose.
        assert.deepStrictEqual(
            proposeFromInventory(
                analyzed,
                emptyRegistry(),
                config({ catalog: [entry(proposalId)] }),
            ).proposals,
            [],
        );

        // Already proposed on an earlier run: not proposed again.
        const first = proposeFromInventory(analyzed, emptyRegistry(), config());
        assert.strictEqual(first.proposals.length, 1);
        assert.deepStrictEqual(
            proposeFromInventory(analyzed, first.registry, config()).proposals,
            [],
        );

        // Already published: the history wins over the analyzer.
        assert.deepStrictEqual(
            proposeFromInventory(
                analyzed,
                registryWith(publishedEntry(proposalId)),
                config(),
            ).proposals,
            [],
        );
    });

    test('proposals land in registry.topics and nowhere else', () => {
        const before: Registry = {
            ...registryWith(publishedEntry('already-live', 5)),
            performance: { '5': [{ collectedAt: '2026-12-14T00:00:00Z', comments: 1, reactions: 2, upvotes: 3, isAnswered: false, category: 'General' }] },
        };

        const { registry, proposals } = proposeFromInventory(inventory(useCaseFeature), before, config());

        assert.strictEqual(proposals.length, 2);
        assert.deepStrictEqual(registry.topics, proposals);
        assert.deepStrictEqual(registry.published, before.published);
        assert.deepStrictEqual(registry.performance, before.performance);
        // The input registry is never mutated.
        assert.deepStrictEqual(before.topics, []);
    });

    test('proposals are never auto-selectable, even at the top of the ranking', () => {
        const analyzed = inventory(
            feature('search', { useCases: ['Search by meaning', 'Search by regex'] }),
        );
        const { proposals, registry } = proposeFromInventory(analyzed, emptyRegistry(), config());

        const scored = scoreCandidates(proposals, registry, [], config());
        const selection = selectNext(scored, { requireE2E: false });

        assert.deepStrictEqual(selection.topics, []);
        assert.ok(selection.reason?.includes(proposals[0].topicId), selection.reason ?? '');
    });
});

// ---------------------------------------------------------------------------
// Registry bookkeeping
// ---------------------------------------------------------------------------

suite('discussionBot topicSelector — registry bookkeeping', () => {
    test('toCandidate drops the score and its breakdown, keeping everything else', () => {
        const [scored] = scoreCandidates([candidate('stored')], emptyRegistry(), [], config());
        const stored = toCandidate(scored);

        assert.deepStrictEqual(Object.keys(stored).sort(), [
            'alternative',
            'capabilities',
            'feature',
            'featureDescription',
            'outcomes',
            'painPoints',
            'problem',
            'scenario',
            'scores',
            'source',
            'title',
            'topicId',
            'useCase',
            'warnings',
        ]);
        assert.ok(!('score' in stored), 'the score must not be persisted');
        assert.ok(!('breakdown' in stored), 'the breakdown must not be persisted');
        assert.deepStrictEqual(stored.scores, scored.scores);
        assert.strictEqual(stored.topicId, scored.topicId);
    });

    test('mergeRankedTopics keeps the ranking order and the proposals behind it', () => {
        const registry: Registry = {
            ...emptyRegistry(),
            topics: [
                { ...candidate('proposed'), source: 'analyzer', topicId: 'proposed' },
                candidate('stale-catalog-entry'),
            ],
        };
        const ranked = [
            candidate('second'),
            candidate('first'),
        ];

        const merged = mergeRankedTopics(registry, ranked);

        assert.deepStrictEqual(merged.topics.map((item) => item.topicId), ['second', 'first', 'proposed']);
    });

    test('mergeRankedTopics drops a catalog entry that left the config', () => {
        const registry: Registry = { ...emptyRegistry(), topics: [candidate('gone')] };
        const merged = mergeRankedTopics(registry, [candidate('kept')]);

        assert.deepStrictEqual(merged.topics.map((item) => item.topicId), ['kept']);
    });

    test('mergeRankedTopics never touches the published history or the metrics', () => {
        const registry = registryWith(publishedEntry('live', 5));
        const merged = mergeRankedTopics(registry, [candidate('next')]);

        assert.deepStrictEqual(merged.published, registry.published);
        assert.deepStrictEqual(merged.performance, registry.performance);
        assert.strictEqual(merged.version, 1);
    });

    test('a full ranking is stable: same inputs, byte-identical registry', () => {
        const build = (): Registry => {
            const ranked = scoreCandidates(
                buildCandidates(
                    config({
                        catalog: [
                            entry('alpha'),
                            entry('bravo', { scores: { seo: 9, userValue: 9, marketing: 9, novelty: 9 } }),
                        ],
                    }),
                    inventory(),
                ),
                emptyRegistry(),
                [],
                config(),
            );
            return mergeRankedTopics(emptyRegistry(), ranked.map(toCandidate));
        };

        assert.strictEqual(JSON.stringify(build()), JSON.stringify(build()));
    });
});

// ---------------------------------------------------------------------------
// topicQuestion
// ---------------------------------------------------------------------------

suite('discussionBot topicSelector — topicQuestion', () => {
    test('templates a use case into a problem-driven question', () => {
        assert.strictEqual(topicQuestion('Find every session touching a file'), 'How do you find every session touching a file?');
    });

    test('strips trailing punctuation so a question does not gain a second question mark', () => {
        assert.strictEqual(topicQuestion('Search by meaning?'), 'How do you search by meaning?');
        assert.strictEqual(topicQuestion('Search by meaning.  '), 'How do you search by meaning?');
    });

    test('trims a documentation bullet to the phrase that names the action', () => {
        // The four shapes the real user guide actually uses.
        assert.strictEqual(
            topicQuestion('Search Agent Logs… (chatwizard.logs.search) — case-insensitive free text; all words'),
            'How do you search Agent Logs?',
        );
        assert.strictEqual(
            topicQuestion('Tag — one group per tag (untagged sessions fall into their own bucket)'),
            'How do you tag?',
        );
        assert.strictEqual(
            topicQuestion('Export a folder: right-click a folder → 📁 Export Folder to Markdown…'),
            'How do you export a folder?',
        );
    });

    test('caps a clause that has no boundary at all, so a title stays a title', () => {
        const bullet = 'Search every single session across every workspace that was ever recorded '
            + 'on this machine by any tool since the beginning of time';
        const question = topicQuestion(bullet);

        // "How do you" + at most 16 words of clause
        assert.ok(question.split(' ').length <= 19, question);
        assert.ok(question.endsWith('?'), question);
    });

    test('a single character survives lowercasing', () => {
        assert.strictEqual(topicQuestion('A'), 'How do you a?');
    });
});

// ---------------------------------------------------------------------------
// The real catalog against the real documentation
// ---------------------------------------------------------------------------

suite('discussionBot topicSelector — the committed catalog', () => {
    const botConfig = loadConfig(REPO_ROOT);
    const sources = readSources(REPO_ROOT, botConfig.sources);
    const documentInventory = analyzeSources(sources.files);
    const candidates = buildCandidates(botConfig, documentInventory);

    test('every catalog entry names a feature the documentation actually documents', () => {
        assert.ok(candidates.length > 0, 'the committed catalog must not be empty');

        for (const candidate of candidates) {
            assert.deepStrictEqual(
                candidate.warnings,
                [],
                `topics.catalog "${candidate.topicId}" is stale: ${candidate.warnings.join('; ')}`,
            );
            assert.notStrictEqual(candidate.featureDescription, '', candidate.topicId);
        }
    });

    test('every catalog entry names an E2E scenario', () => {
        for (const candidate of candidates) {
            assert.notStrictEqual(candidate.scenario, '', `${candidate.topicId} has no scenario`);
        }
    });

    test('ranks the catalog by value, deterministically', () => {
        const rank = (): string[] => scoreCandidates(candidates, emptyRegistry(), [], botConfig)
            .map((candidate) => candidate.topicId);

        const first = rank();
        assert.strictEqual(first.length, botConfig.topics.catalog.length);
        assert.deepStrictEqual(rank(), first, 'two runs over unchanged inputs must agree');

        // Scores never increase down the ranking.
        const scores = scoreCandidates(candidates, emptyRegistry(), [], botConfig).map((item) => item.score);
        for (let index = 1; index < scores.length; index++) {
            assert.ok(scores[index] <= scores[index - 1], `ranking is not monotonic at ${index}`);
        }

        // The best-scoring catalog entry is the one the weights say it is.
        const weights = botConfig.topics.weights;
        const value = (scores: TopicScores): number => Math.round(
            (scores.seo * weights.seo
                + scores.userValue * weights.userValue
                + scores.marketing * weights.marketing
                + scores.novelty * weights.novelty) * 1000,
        ) / 1000;
        const best = [...botConfig.topics.catalog].sort(
            (left, right) => value(right.scores) - value(left.scores) || (left.topicId < right.topicId ? -1 : 1),
        )[0];

        assert.strictEqual(first[0], best.topicId);
    });

    test('a published entry drops out of selection even at the top of the ranking', () => {
        const ranking = scoreCandidates(candidates, emptyRegistry(), [], botConfig);
        const top = ranking[0];
        const registry: Registry = {
            ...emptyRegistry(),
            published: [{ ...publishedEntry(top.topicId), title: top.title, feature: top.feature, useCase: top.useCase }],
        };

        const selection = selectNext(scoreCandidates(candidates, registry, [], botConfig), { requireE2E: false });

        assert.strictEqual(selection.topics.length, 1);
        assert.notStrictEqual(selection.topics[0].topicId, top.topicId);
    });

    test('the documentation-derived proposals never become candidates', () => {
        const { proposals, registry } = proposeFromInventory(documentInventory, emptyRegistry(), botConfig);
        const selection = selectNext(scoreCandidates(proposals, registry, [], botConfig), { requireE2E: false });

        assert.ok(proposals.length > 0, 'the user guide documents verb-first use cases');
        assert.ok(proposals.every((proposal) => proposal.source === 'analyzer'));
        assert.deepStrictEqual(selection.topics, []);
    });
});

// ---------------------------------------------------------------------------
// The Phase 7 bridge: analytics → ranking
// ---------------------------------------------------------------------------

suite('discussionBot/topicSelector — analytics adjustments', () => {
    /** A registry whose topic entry carries the ledger `analytics.applyLearning` writes. */
    function registryWithAnalytics(topicId: string, noveltyAdjustment: number): Registry {
        return {
            ...emptyRegistry(),
            topics: [{
                ...candidate(topicId),
                analytics: {
                    noveltyAdjustment,
                    breakdown: [{
                        term: ANALYTICS_NOVELTY_TERM,
                        value: noveltyAdjustment,
                        source: 'analytics',
                        note: 'family "search" is above the repository median',
                    }],
                },
            }],
        };
    }

    test('a candidate built without a registry carries no adjustment', () => {
        const built = buildCandidates(config({ catalog: [entry('recover-design-decisions')] }), inventory());

        assert.strictEqual(built[0].analytics, undefined);
    });

    test('buildCandidates carries the ledger back out of the registry', () => {
        const built = buildCandidates(
            config({ catalog: [entry('recover-design-decisions')] }),
            inventory(),
            registryWithAnalytics('recover-design-decisions', 2),
        );

        assert.strictEqual(built[0].analytics?.noveltyAdjustment, 2);
    });

    test('the adjustment is scored at the novelty weight, with an analytics source', () => {
        const botConfig = config({ catalog: [entry('recover-design-decisions')] });
        const [scored] = scoreCandidates(
            buildCandidates(botConfig, inventory(), registryWithAnalytics('recover-design-decisions', 2)),
            emptyRegistry(),
            [],
            botConfig,
        );

        const term = scored.breakdown.find((item) => item.term === ANALYTICS_NOVELTY_TERM);
        assert.ok(term, 'the analytics term must be recorded in the breakdown');
        assert.strictEqual(term.source, 'analytics');
        assert.strictEqual(term.note, 'family "search" is above the repository median');
        assert.ok(
            Math.abs(term.value - 2 * DEFAULT_TOPIC_WEIGHTS.novelty) < 1e-9,
            `+2 novelty is worth ${2 * DEFAULT_TOPIC_WEIGHTS.novelty}, got ${term.value}`,
        );

        const configTerms = scored.breakdown
            .filter((item) => item.source === 'config')
            .reduce((total, item) => total + item.value, 0);
        assert.ok(
            Math.abs(scored.score - (configTerms + term.value)) < 1e-9,
            'the score is the sum of its terms',
        );
    });

    test('a zero adjustment adds no term, so the score matches Phase 2 exactly', () => {
        const botConfig = config({ catalog: [entry('recover-design-decisions')] });
        const plain = scoreCandidates(buildCandidates(botConfig, inventory()), emptyRegistry(), [], botConfig);
        const neutral = scoreCandidates(
            buildCandidates(botConfig, inventory(), registryWithAnalytics('recover-design-decisions', 0)),
            emptyRegistry(),
            [],
            botConfig,
        );

        assert.deepStrictEqual(
            neutral[0].breakdown.filter((item) => item.source === 'analytics'),
            [],
        );
        assert.strictEqual(neutral[0].score, plain[0].score);
    });

    test('a negative adjustment lowers the score instead of raising it', () => {
        const botConfig = config({ catalog: [entry('recover-design-decisions')] });
        const plain = scoreCandidates(buildCandidates(botConfig, inventory()), emptyRegistry(), [], botConfig);
        const penalised = scoreCandidates(
            buildCandidates(botConfig, inventory(), registryWithAnalytics('recover-design-decisions', -2)),
            emptyRegistry(),
            [],
            botConfig,
        );

        assert.ok(penalised[0].score < plain[0].score);
    });
});
