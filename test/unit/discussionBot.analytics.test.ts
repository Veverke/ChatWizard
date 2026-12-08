/**
 * test/unit/discussionBot.analytics.test.ts
 *
 * Phase 7 — the analytics collector.
 *
 * These tests pin the four things the phase exists for, plus the two promises it
 * makes: engagement maps to exactly the fields GitHub exposes, a deleted Discussion
 * stays visible, the learning step is capped and symmetric, and **no `views` key is
 * ever written** — the metric no GitHub API can provide.
 *
 * No network, no clock, no filesystem: `fetchDiscussionMetrics` takes the client,
 * `toPerformanceEntries` takes the timestamp, and `applyLearning` takes the config.
 */

import * as assert from 'assert';
import {
    ANSWERED_BONUS,
    COMMENT_WEIGHT,
    DISCUSSION_METRICS_QUERY,
    MAX_NOVELTY_ADJUSTMENT,
    MIN_FAMILY_ENTRIES,
    NOVELTY_STEP,
    PERFORMANCE_WINDOW,
    REACTION_WEIGHT,
    UPVOTE_WEIGHT,
    applyLearning,
    engagementScore,
    familyEngagements,
    fetchDiscussionMetrics,
    latestPerformance,
    medianOf,
    mergePerformance,
    toPerformanceEntries,
} from '../../src/discussionBot/analytics';
import type { DiscussionMetrics, MetricsPayload } from '../../src/discussionBot/analytics';
import { buildDefaultConfig } from '../../src/discussionBot/config';
import { GitHubError } from '../../src/discussionBot/githubClient';
import type { GitHubClient } from '../../src/discussionBot/githubClient';
import { ANALYTICS_NOVELTY_TERM } from '../../src/discussionBot/topicSelector';
import type {
    DiscussionBotConfig,
    PerformanceEntry,
    PublishedEntry,
    Registry,
    TopicCandidate,
    TopicCatalogEntry,
} from '../../src/discussionBot/types';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** One `nodes[]` entry with every field the query selects. */
function node(number: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        number,
        title: `Discussion ${number}`,
        url: `https://github.com/veverke/chatwizard/discussions/${number}`,
        createdAt: '2026-12-01T10:00:00Z',
        isAnswered: false,
        upvoteCount: 0,
        category: { name: 'General' },
        comments: { totalCount: 0 },
        reactions: { totalCount: 0 },
        ...overrides,
    };
}

/** One GraphQL page, in the shape `githubClient.graphql` returns. */
function page(
    nodes: readonly unknown[],
    hasNextPage = false,
    endCursor: string | null = null,
): Record<string, unknown> {
    return { repository: { discussions: { pageInfo: { hasNextPage, endCursor }, nodes } } };
}

interface FakeClient {
    client: GitHubClient;
    /** Every query the collector sent, in order. */
    calls: { query: string; variables?: Record<string, unknown> }[];
}

/**
 * A client that answers with the given pages in order (the last one repeats) and
 * whose other methods refuse — analytics may only ever read discussions.
 */
function fakeClient(pages: readonly Record<string, unknown>[]): FakeClient {
    const calls: { query: string; variables?: Record<string, unknown> }[] = [];
    let index = 0;

    const unused = (): never => {
        throw new Error('analytics must not call this');
    };

    const client: GitHubClient = {
        repository: 'veverke/chatwizard',
        graphql: async (query, variables) => {
            calls.push({ query, ...(variables === undefined ? {} : { variables }) });
            const answer = pages[Math.min(index, pages.length - 1)];
            index++;
            return answer;
        },
        getRepoAndCategory: unused,
        listDiscussionTitles: unused,
        createDiscussion: unused,
    };

    return { client, calls };
}

function performance(partial: Partial<PerformanceEntry> = {}): PerformanceEntry {
    return {
        collectedAt: '2026-12-08T10:00:00.000Z',
        comments: 0,
        reactions: 0,
        upvotes: 0,
        isAnswered: false,
        category: 'General',
        ...partial,
    };
}

function publishedEntry(
    topicId: string,
    discussionNumber: number,
    feature: string,
    useCase = 'sample-use-case',
): PublishedEntry {
    return {
        topicId,
        discussionNumber,
        discussionId: `D_${discussionNumber}`,
        url: `https://github.com/veverke/chatwizard/discussions/${discussionNumber}`,
        title: `How do you ${topicId}?`,
        feature,
        useCase,
        publishedAt: '2026-12-01',
        sourceSha: 'abcdef0',
    };
}

function catalogEntry(topicId: string, feature: string): TopicCatalogEntry {
    return {
        topicId,
        title: `How do you ${topicId}?`,
        feature,
        useCase: 'sample-use-case',
        problem: 'A problem.',
        alternative: 'What people do today.',
        painPoints: ['A pain point.'],
        capabilities: ['A capability.'],
        outcomes: ['An outcome.'],
        scores: { seo: 5, userValue: 5, marketing: 5, novelty: 5 },
        scenario: `scenario-${topicId}`,
    };
}

function candidate(
    topicId: string,
    feature: string,
    overrides: Partial<TopicCandidate> = {},
): TopicCandidate {
    return {
        ...catalogEntry(topicId, feature),
        source: 'catalog',
        featureDescription: '',
        warnings: [],
        ...overrides,
    };
}

function registryWith(input: {
    topics?: TopicCandidate[];
    published?: PublishedEntry[];
    performance?: Record<string, PerformanceEntry[]>;
}): Registry {
    return {
        version: 1,
        topics: input.topics ?? [],
        published: input.published ?? [],
        performance: input.performance ?? {},
    };
}

function configWith(catalog: readonly TopicCatalogEntry[]): DiscussionBotConfig {
    const base = buildDefaultConfig(true);
    return { ...base, topics: { ...base.topics, catalog: [...catalog] } };
}

// ---------------------------------------------------------------------------
// The query
// ---------------------------------------------------------------------------

suite('discussionBot/analytics — the query', () => {
    test('selects exactly the metrics GitHub exposes, and no view count', () => {
        for (const field of [
            'number',
            'title',
            'url',
            'createdAt',
            'isAnswered',
            'upvoteCount',
            'category { name }',
            'comments { totalCount }',
            'reactions { totalCount }',
            'pageInfo { hasNextPage endCursor }',
        ]) {
            assert.ok(DISCUSSION_METRICS_QUERY.includes(field), `the query must select ${field}`);
        }
        assert.ok(!/view/i.test(DISCUSSION_METRICS_QUERY), 'there is no view count to select');
    });

    test('asks for one page of 100, after an optional cursor', () => {
        assert.ok(DISCUSSION_METRICS_QUERY.includes('discussions(first: 100, after: $cursor)'));
        assert.ok(DISCUSSION_METRICS_QUERY.includes('$owner: String!'));
        assert.ok(DISCUSSION_METRICS_QUERY.includes('$name: String!'));
    });
});

// ---------------------------------------------------------------------------
// Collection
// ---------------------------------------------------------------------------

suite('discussionBot/analytics — fetchDiscussionMetrics', () => {
    test('maps every metric field of a found discussion', async () => {
        const { client } = fakeClient([
            page([node(7, {
                title: 'How do you recover a decision?',
                createdAt: '2026-11-30T08:15:00Z',
                isAnswered: true,
                upvoteCount: 4,
                category: { name: 'Ideas' },
                comments: { totalCount: 3 },
                reactions: { totalCount: 9 },
            })]),
        ]);

        const payload = await fetchDiscussionMetrics(client, [7]);

        assert.deepStrictEqual(payload.requested, [7]);
        assert.deepStrictEqual(payload.found, [{
            number: 7,
            title: 'How do you recover a decision?',
            url: 'https://github.com/veverke/chatwizard/discussions/7',
            createdAt: '2026-11-30T08:15:00Z',
            isAnswered: true,
            category: 'Ideas',
            comments: 3,
            reactions: 9,
            upvotes: 4,
        }]);
    });

    test('filters client-side: a discussion nobody asked about is ignored', async () => {
        const { client } = fakeClient([page([node(1), node(2), node(3)])]);

        const payload = await fetchDiscussionMetrics(client, [2]);

        assert.deepStrictEqual(payload.found.map((entry) => entry.number), [2]);
        assert.deepStrictEqual(payload.requested, [2]);
    });

    test('an empty request list sends nothing at all', async () => {
        const fake = fakeClient([page([node(1)])]);

        const payload = await fetchDiscussionMetrics(fake.client, []);

        assert.deepStrictEqual(payload, { requested: [], found: [] });
        assert.strictEqual(fake.calls.length, 0, 'no number means no request');
    });

    test('repeated numbers are asked for once', async () => {
        const fake = fakeClient([page([node(5)])]);

        const payload = await fetchDiscussionMetrics(fake.client, [5, 5, 5]);

        assert.deepStrictEqual(payload.requested, [5]);
        assert.strictEqual(payload.found.length, 1);
    });

    test('paginates across two pages and returns everything it found', async () => {
        const fake = fakeClient([
            page([node(9)], true, 'cursor-1'),
            page([node(4)], false, null),
        ]);

        const payload = await fetchDiscussionMetrics(fake.client, [9, 4]);

        assert.deepStrictEqual(payload.found.map((entry) => entry.number), [9, 4]);
        assert.strictEqual(fake.calls.length, 2);
        assert.strictEqual(fake.calls[0].variables?.cursor, undefined);
        assert.strictEqual(fake.calls[1].variables?.cursor, 'cursor-1');
    });

    test('stops paginating as soon as every requested number is found', async () => {
        const fake = fakeClient([
            page([node(9), node(4)], true, 'cursor-1'),
            page([node(3)], false, null),
        ]);

        const payload = await fetchDiscussionMetrics(fake.client, [9, 4]);

        assert.deepStrictEqual(payload.found.map((entry) => entry.number), [9, 4]);
        assert.strictEqual(fake.calls.length, 1, 'the second page was not needed');
    });

    test('walks to the end when a discussion no longer exists', async () => {
        const fake = fakeClient([
            page([node(9)], true, 'cursor-1'),
            page([node(3)], false, null),
        ]);

        const payload = await fetchDiscussionMetrics(fake.client, [9, 404]);

        assert.deepStrictEqual(payload.requested, [9, 404]);
        assert.deepStrictEqual(payload.found.map((entry) => entry.number), [9]);
        assert.strictEqual(fake.calls.length, 2, 'a missing number keeps the walk going');
    });

    test('a node without usable counters decodes to zeros, never NaN', async () => {
        const { client } = fakeClient([page([node(2, {
            title: undefined,
            createdAt: 42,
            isAnswered: 'yes',
            upvoteCount: 'many',
            category: null,
            comments: {},
            reactions: { totalCount: -3 },
        })])]);

        const [metrics] = (await fetchDiscussionMetrics(client, [2])).found;

        assert.strictEqual(metrics.title, '');
        assert.strictEqual(metrics.createdAt, '');
        assert.strictEqual(metrics.isAnswered, false);
        assert.strictEqual(metrics.category, '');
        assert.strictEqual(metrics.comments, 0);
        assert.strictEqual(metrics.reactions, 0);
        assert.strictEqual(metrics.upvotes, 0);
    });

    test('a malformed node is skipped instead of aborting the collection', async () => {
        const { client } = fakeClient([page([{ title: 'no number' }, 'nonsense', node(8)])]);

        const payload = await fetchDiscussionMetrics(client, [8]);

        assert.deepStrictEqual(payload.found.map((entry) => entry.number), [8]);
    });

    test('a repository the token cannot read is a GitHubError naming the scope', async () => {
        const { client } = fakeClient([{ repository: null }]);

        await assert.rejects(
            () => fetchDiscussionMetrics(client, [1]),
            (error: unknown) => {
                assert.ok(error instanceof GitHubError);
                assert.ok(error.message.includes('Discussions: read'));
                return true;
            },
        );
    });

    test('a missing discussions connection is a GitHubError', async () => {
        const { client } = fakeClient([{ repository: {} }]);

        await assert.rejects(
            () => fetchDiscussionMetrics(client, [1]),
            (error: unknown) => error instanceof GitHubError
                && error.message.includes('could not be read'),
        );
    });

    test('hasNextPage without an endCursor is refused, not looped', async () => {
        const { client } = fakeClient([page([node(1)], true, '')]);

        await assert.rejects(
            () => fetchDiscussionMetrics(client, [1, 2]),
            (error: unknown) => error instanceof GitHubError
                && error.message.includes('no endCursor'),
        );
    });

    test('a client without an owner/repo pair is refused before any request', async () => {
        const fake = fakeClient([page([node(1)])]);
        const broken: GitHubClient = { ...fake.client, repository: 'not-a-slug' };

        await assert.rejects(
            () => fetchDiscussionMetrics(broken, [1]),
            (error: unknown) => error instanceof GitHubError
                && error.message.includes('not-a-slug'),
        );
        assert.strictEqual(fake.calls.length, 0);
    });

    test('sends the repository owner and name, not the slug', async () => {
        const fake = fakeClient([page([node(1)])]);

        await fetchDiscussionMetrics(fake.client, [1]);

        assert.deepStrictEqual(fake.calls[0].variables, { owner: 'veverke', name: 'chatwizard' });
    });
});

// ---------------------------------------------------------------------------
// Mapping
// ---------------------------------------------------------------------------

function metrics(
    number: number,
    overrides: Partial<DiscussionMetrics> = {},
): DiscussionMetrics {
    return {
        number,
        title: `Discussion ${number}`,
        url: `https://github.com/veverke/chatwizard/discussions/${number}`,
        createdAt: '2026-12-01T10:00:00Z',
        isAnswered: false,
        category: 'General',
        comments: 0,
        reactions: 0,
        upvotes: 0,
        ...overrides,
    };
}

function payload(
    requested: readonly number[],
    found: readonly DiscussionMetrics[],
): MetricsPayload {
    return { requested: [...requested], found: [...found] };
}

suite('discussionBot/analytics — toPerformanceEntries', () => {
    test('maps every field of a found discussion', () => {
        const entries = toPerformanceEntries(
            payload([7], [metrics(7, {
                comments: 3,
                reactions: 9,
                upvotes: 4,
                isAnswered: true,
                category: 'Ideas',
            })]),
            '2026-12-08T10:00:00.000Z',
        );

        assert.deepStrictEqual(entries['7'], {
            collectedAt: '2026-12-08T10:00:00.000Z',
            comments: 3,
            reactions: 9,
            upvotes: 4,
            isAnswered: true,
            category: 'Ideas',
        });
    });

    test('records one entry per requested number, keyed by the number', () => {
        const entries = toPerformanceEntries(
            payload([9, 4], [metrics(4), metrics(9)]),
            'now',
        );

        // Integer-like keys are serialised in ascending numeric order whatever order
        // they were inserted in — which is what makes an unchanged run byte-identical.
        assert.deepStrictEqual(Object.keys(entries), ['4', '9']);
        assert.strictEqual(entries['9'].comments, 0);
    });

    test('a number GitHub did not return is recorded as missing, not dropped', () => {
        const entries = toPerformanceEntries(payload([7, 8], [metrics(8)]), 'now');

        assert.deepStrictEqual(entries['7'], {
            collectedAt: 'now',
            comments: 0,
            reactions: 0,
            upvotes: 0,
            isAnswered: false,
            category: '',
            missing: true,
        });
        assert.strictEqual(entries['8'].missing, undefined, 'a found discussion is not missing');
    });

    test('nothing ever writes a view count', () => {
        const entries = toPerformanceEntries(
            payload([7, 8], [metrics(7, { comments: 2 })]),
            'now',
        );

        const serialised = JSON.stringify(entries);
        assert.ok(!serialised.includes('views'), 'the registry must not carry a views field');
        for (const entry of Object.values(entries)) {
            assert.ok(!('views' in entry));
        }
    });
});

// ---------------------------------------------------------------------------
// Engagement score
// ---------------------------------------------------------------------------

suite('discussionBot/analytics — engagementScore', () => {
    test('weighs each component exactly as documented', () => {
        assert.strictEqual(engagementScore(performance()), 0);
        assert.strictEqual(engagementScore(performance({ comments: 4 })), 4 * COMMENT_WEIGHT);
        assert.strictEqual(engagementScore(performance({ upvotes: 4 })), 4 * UPVOTE_WEIGHT);
        assert.strictEqual(engagementScore(performance({ reactions: 4 })), 4 * REACTION_WEIGHT);
        assert.strictEqual(engagementScore(performance({ isAnswered: true })), ANSWERED_BONUS);
        assert.strictEqual(
            engagementScore(performance({
                comments: 2,
                upvotes: 3,
                reactions: 5,
                isAnswered: true,
            })),
            2 * COMMENT_WEIGHT + 3 * UPVOTE_WEIGHT + 5 * REACTION_WEIGHT + ANSWERED_BONUS,
        );
    });

    test('rising engagement never lowers the score, whatever the component', () => {
        const base = performance({ comments: 1, upvotes: 1, reactions: 1 });

        assert.ok(engagementScore({ ...base, comments: 2 }) > engagementScore(base));
        assert.ok(engagementScore({ ...base, upvotes: 2 }) > engagementScore(base));
        assert.ok(engagementScore({ ...base, reactions: 2 }) > engagementScore(base));
        assert.ok(engagementScore({ ...base, isAnswered: true }) > engagementScore(base));
    });

    test('an answered discussion outranks an unanswered one with equal comments', () => {
        const answered = engagementScore(performance({ comments: 2, isAnswered: true }));
        const unanswered = engagementScore(performance({ comments: 2, reactions: 4 }));
        assert.ok(answered > unanswered, `${answered} should beat ${unanswered}`);
    });

    test('a missing discussion keeps a sample, and it scores zero', () => {
        const missing = performance({ missing: true });
        assert.strictEqual(engagementScore(missing), 0);
    });
});

// ---------------------------------------------------------------------------
// Median
// ---------------------------------------------------------------------------

suite('discussionBot/analytics — medianOf', () => {
    test('returns undefined for an empty list', () => {
        assert.strictEqual(medianOf([]), undefined);
    });

    test('takes the middle value of an odd-length list, sorted or not', () => {
        assert.strictEqual(medianOf([3]), 3);
        assert.strictEqual(medianOf([9, 1, 5]), 5);
    });

    test('averages the two middle values of an even-length list', () => {
        assert.strictEqual(medianOf([4, 8]), 6);
        assert.strictEqual(medianOf([10, 2, 4, 8]), 6);
    });

    test('does not modify its argument', () => {
        const values = [9, 1, 5];
        medianOf(values);
        assert.deepStrictEqual(values, [9, 1, 5]);
    });
});

// ---------------------------------------------------------------------------
// Rolling window
// ---------------------------------------------------------------------------

suite('discussionBot/analytics — mergePerformance', () => {
    test('appends one sample per discussion', () => {
        const registry = registryWith({
            performance: { 7: [performance({ comments: 1 })] },
        });

        const merged = mergePerformance(registry, {
            7: performance({ comments: 2, collectedAt: 'second' }),
            8: performance({ collectedAt: 'first for 8' }),
        });

        assert.deepStrictEqual(merged.performance['7'].map((entry) => entry.comments), [1, 2]);
        assert.deepStrictEqual(Object.keys(merged.performance), ['7', '8']);
    });

    test('keeps only the newest samples, so the file grows slowly', () => {
        const history = Array.from({ length: PERFORMANCE_WINDOW }, (_unused, index) =>
            performance({ comments: index }));

        const merged = mergePerformance(
            registryWith({ performance: { 7: history } }),
            { 7: performance({ comments: 99 }) },
        );

        assert.strictEqual(merged.performance['7'].length, PERFORMANCE_WINDOW);
        assert.strictEqual(merged.performance['7'][0].comments, 1, 'the oldest sample went');
        assert.strictEqual(
            merged.performance['7'][PERFORMANCE_WINDOW - 1].comments,
            99,
            'the newest sample is last',
        );
    });

    test('leaves every other discussion alone', () => {
        const other = [performance({ comments: 5 })];
        const registry = registryWith({ performance: { 1: other, 7: [] } });

        const merged = mergePerformance(registry, { 7: performance({ comments: 1 }) });

        assert.deepStrictEqual(merged.performance['1'], other);
    });

    test('an empty collection returns the registry unchanged', () => {
        const registry = registryWith({ performance: { 7: [performance()] } });
        assert.strictEqual(mergePerformance(registry, {}), registry);
    });

    test('does not mutate the input registry', () => {
        const registry = registryWith({ performance: { 7: [performance({ comments: 1 })] } });

        mergePerformance(registry, { 7: performance({ comments: 2 }) });

        assert.strictEqual(registry.performance['7'].length, 1);
    });
});

// ---------------------------------------------------------------------------
// Families
// ---------------------------------------------------------------------------

suite('discussionBot/analytics — familyEngagements', () => {
    test('groups by feature and means the newest sample of each discussion', () => {
        const registry = registryWith({
            published: [
                publishedEntry('a', 1, 'search'),
                publishedEntry('b', 2, 'search'),
                publishedEntry('c', 3, 'export'),
            ],
            performance: {
                1: [performance({ comments: 1 }), performance({ comments: 5 })],
                2: [performance({ comments: 3 })],
                3: [performance({ reactions: 4 })],
            },
        });

        assert.deepStrictEqual(familyEngagements(registry), [
            { family: 'export', published: 1, meanEngagement: 4 },
            { family: 'search', published: 2, meanEngagement: 8 },
        ]);
    });

    test('a discussion published since the last collection contributes nothing', () => {
        const registry = registryWith({
            published: [publishedEntry('a', 1, 'search'), publishedEntry('b', 2, 'search')],
            performance: { 1: [performance({ comments: 2 })] },
        });

        assert.deepStrictEqual(familyEngagements(registry), [
            { family: 'search', published: 1, meanEngagement: 4 },
        ]);
    });

    test('falls back to the use case when the feature is empty', () => {
        const registry = registryWith({
            published: [
                { ...publishedEntry('a', 1, ''), useCase: 'reverse-engineering' },
                { ...publishedEntry('b', 2, ''), useCase: 'reverse-engineering' },
            ],
            performance: { 1: [performance({ comments: 1 })], 2: [performance({ comments: 3 })] },
        });

        assert.deepStrictEqual(familyEngagements(registry), [
            { family: 'reverse-engineering', published: 2, meanEngagement: 4 },
        ]);
    });

    test('an empty registry has no families', () => {
        assert.deepStrictEqual(familyEngagements(registryWith({})), []);
    });

    test('latestPerformance returns the newest sample, or nothing', () => {
        const registry = registryWith({
            performance: { 7: [performance({ comments: 1 }), performance({ comments: 2 })] },
        });

        assert.strictEqual(latestPerformance(registry, 7)?.comments, 2);
        assert.strictEqual(latestPerformance(registry, 8), undefined);
        assert.strictEqual(latestPerformance(registryWith({ performance: { 7: [] } }), 7), undefined);
    });
});

// ---------------------------------------------------------------------------
// Learning
// ---------------------------------------------------------------------------

/**
 * Two feature families with a clear gap: `search` averages 20 engagement over two
 * published discussions, `export` averages 1 over two. The median of
 * `[20, 20, 1, 1]` is 10.5, so `search` is above it and `export` below.
 *
 * The topics list deliberately carries four shapes: a catalog entry per family (the
 * two the loop may touch), one catalog entry that is already published, and one
 * analyzer proposal — neither of which may ever be nudged.
 */
function learningRegistry(): Registry {
    return registryWith({
        topics: [
            candidate('search-follow-up', 'search'),
            candidate('export-follow-up', 'export'),
            candidate('search-published', 'search'),
            candidate('search-proposal', 'search', { source: 'analyzer' }),
        ],
        published: [
            publishedEntry('search-one', 1, 'search'),
            publishedEntry('search-two', 2, 'search'),
            publishedEntry('export-one', 3, 'export'),
            publishedEntry('export-two', 4, 'export'),
            publishedEntry('search-published', 5, 'search'),
        ],
        performance: {
            1: [performance({ comments: 10 })],
            2: [performance({ comments: 10 })],
            3: [performance({ reactions: 1 })],
            4: [performance({ reactions: 1 })],
        },
    });
}

const LEARNING_CONFIG = configWith([
    catalogEntry('search-follow-up', 'search'),
    catalogEntry('export-follow-up', 'export'),
    catalogEntry('search-published', 'search'),
    catalogEntry('search-proposal', 'search'),
]);

function topicOf(registry: Registry, topicId: string): TopicCandidate {
    const topic = registry.topics.find((entry) => entry.topicId === topicId);
    assert.ok(topic, `the registry should still carry ${topicId}`);
    return topic;
}

suite('discussionBot/analytics — applyLearning', () => {
    test('splits on the median: above gains a point, below loses one', () => {
        const result = applyLearning(learningRegistry(), LEARNING_CONFIG);

        assert.strictEqual(result.median, 10.5);
        assert.deepStrictEqual(
            result.adjustments.map((entry) => [entry.topicId, entry.previous, entry.next]),
            [['search-follow-up', 0, 1], ['export-follow-up', 0, -1]],
        );
        assert.strictEqual(
            topicOf(result.registry, 'search-follow-up').analytics?.noveltyAdjustment,
            1,
        );
        assert.strictEqual(
            topicOf(result.registry, 'export-follow-up').analytics?.noveltyAdjustment,
            -1,
        );
    });

    test('writes the reason into the topic ledger with an analytics source', () => {
        const topic = topicOf(
            applyLearning(learningRegistry(), LEARNING_CONFIG).registry,
            'search-follow-up',
        );

        assert.deepStrictEqual(topic.analytics?.breakdown, [{
            term: ANALYTICS_NOVELTY_TERM,
            value: 1,
            source: 'analytics',
            note: 'family "search" is above the repository median: it averages 20 over 2 published'
                + ' discussion(s), the median is 10.5',
        }]);
    });

    test('a family with one published discussion does not steer anything', () => {
        const registry = registryWith({
            topics: [
                candidate('search-follow-up', 'search'),
                candidate('export-follow-up', 'export'),
            ],
            published: [
                publishedEntry('search-one', 1, 'search'),
                publishedEntry('export-one', 3, 'export'),
                publishedEntry('export-two', 4, 'export'),
            ],
            performance: {
                1: [performance({ comments: 10 })],
                3: [performance()],
                4: [performance({ comments: 3 })],
            },
        });

        const result = applyLearning(registry, LEARNING_CONFIG);

        assert.strictEqual(
            result.families.find((family) => family.family === 'search')?.published,
            1,
        );
        assert.deepStrictEqual(
            result.adjustments.map((entry) => entry.topicId),
            ['export-follow-up'],
        );
        assert.strictEqual(topicOf(result.registry, 'search-follow-up').analytics, undefined);
    });

    test('a family that sits exactly on the median is left alone', () => {
        const registry = registryWith({
            topics: [candidate('search-follow-up', 'search')],
            published: [publishedEntry('a', 1, 'search'), publishedEntry('b', 2, 'search')],
            performance: {
                1: [performance({ comments: 2 })],
                2: [performance({ comments: 2 })],
            },
        });

        const result = applyLearning(registry, LEARNING_CONFIG);

        assert.strictEqual(result.median, 4);
        assert.deepStrictEqual(result.adjustments, []);
        assert.strictEqual(result.registry, registry, 'nothing moved, so nothing was rebuilt');
    });

    test('the adjustment accumulates but never passes the cap', () => {
        let registry = learningRegistry();
        const seen: number[] = [];

        for (let run = 0; run < 4; run++) {
            const result = applyLearning(registry, LEARNING_CONFIG);
            registry = result.registry;
            seen.push(topicOf(registry, 'search-follow-up').analytics?.noveltyAdjustment ?? 0);
        }

        assert.deepStrictEqual(seen, [1, 2, MAX_NOVELTY_ADJUSTMENT, MAX_NOVELTY_ADJUSTMENT]);
        assert.strictEqual(NOVELTY_STEP, 1);
        assert.strictEqual(MIN_FAMILY_ENTRIES, 2);
    });

    test('the cap holds in the negative direction too', () => {
        let registry = learningRegistry();

        for (let run = 0; run < 4; run++) {
            registry = applyLearning(registry, LEARNING_CONFIG).registry;
        }

        assert.strictEqual(
            topicOf(registry, 'export-follow-up').analytics?.noveltyAdjustment,
            -MAX_NOVELTY_ADJUSTMENT,
        );
    });

    test('returning to zero removes the ledger instead of writing a zero', () => {
        const registry = learningRegistry();
        const seeded: Registry = {
            ...registry,
            topics: registry.topics.map((topic) => (topic.topicId === 'export-follow-up'
                ? {
                    ...topic,
                    analytics: {
                        noveltyAdjustment: 1,
                        breakdown: [{
                            term: ANALYTICS_NOVELTY_TERM,
                            value: 1,
                            source: 'analytics' as const,
                        }],
                    },
                }
                : topic)),
        };

        const result = applyLearning(seeded, LEARNING_CONFIG);

        const topic = topicOf(result.registry, 'export-follow-up');
        assert.strictEqual(topic.analytics, undefined);
        assert.ok(!('analytics' in topic), 'the key is gone, so the diff shows the undo');
        assert.deepStrictEqual(
            result.adjustments.map((entry) => [entry.topicId, entry.previous, entry.next]),
            [['search-follow-up', 0, 1], ['export-follow-up', 1, 0]],
        );
    });

    test('never touches a published topic or an analyzer proposal', () => {
        const result = applyLearning(learningRegistry(), LEARNING_CONFIG);

        assert.strictEqual(topicOf(result.registry, 'search-published').analytics, undefined);
        assert.strictEqual(topicOf(result.registry, 'search-proposal').analytics, undefined);
        assert.ok(!result.adjustments.some((entry) => entry.topicId === 'search-published'));
        assert.ok(!result.adjustments.some((entry) => entry.topicId === 'search-proposal'));
    });

    test('with no samples at all the policy is unchanged', () => {
        const registry = registryWith({
            topics: [candidate('search-follow-up', 'search')],
            published: [publishedEntry('search-one', 1, 'search')],
        });

        const result = applyLearning(registry, LEARNING_CONFIG);

        assert.strictEqual(result.median, undefined);
        assert.deepStrictEqual(result.families, []);
        assert.deepStrictEqual(result.adjustments, []);
        assert.strictEqual(result.registry, registry);
    });

    test('does not mutate the registry it was given', () => {
        const registry = learningRegistry();
        const before = JSON.stringify(registry);

        applyLearning(registry, LEARNING_CONFIG);

        assert.strictEqual(JSON.stringify(registry), before);
    });

    test('the serialised registry never gains a views field', () => {
        const result = applyLearning(learningRegistry(), LEARNING_CONFIG);
        const serialised = JSON.stringify(result.registry);

        assert.ok(!serialised.includes('"views"'), 'GitHub exposes no Discussion view count');
        assert.ok(serialised.includes('"performance"'));
    });
});
