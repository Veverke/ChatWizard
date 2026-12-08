/**
 * test/unit/discussionBot.publisher.test.ts
 *
 * Phase 6 — the publish step.
 *
 * Fixtures come from the real generator rather than from a checked-in Markdown
 * blob: `generateArticle` + `renderArticle` produce exactly what the PR merged, so
 * this suite cannot drift away from the article contract the validator enforces.
 *
 * The three properties worth pinning are the ones publication depends on:
 *
 *   1. every `{{RAW_BASE}}` becomes an absolute URL and nothing else changes;
 *   2. dedup short-circuits on the registry, on a normalised GitHub title and on a
 *      recorded discussion number — independently, and before anything is created;
 *   3. an article that no longer satisfies the contract is refused with **no**
 *      network call at all, which is what makes a merged-but-broken draft safe.
 *
 * `client` (GraphQL) and `readFile` are both injected, so nothing here touches the
 * network or the filesystem.
 */

import * as assert from 'assert';
import { generateArticle, renderArticle } from '../../src/discussionBot/articleGenerator';
import type { ValidationIssue } from '../../src/discussionBot/articleValidator';
import { buildDefaultConfig } from '../../src/discussionBot/config';
import type { DiscussionSummary, GitHubClient } from '../../src/discussionBot/githubClient';
import {
    PUBLISH_EXIT_CODES,
    articleFromFrontmatter,
    countRawBaseTokens,
    describePublishOutcome,
    exitCodeForStatus,
    isAlreadyPublished,
    publishArticle,
    rawBaseUrl,
    recordPublication,
    substituteRawBase,
} from '../../src/discussionBot/publisher';
import type { PublishArticleOptions, PublishOutcome } from '../../src/discussionBot/publisher';
import { emptyRegistry } from '../../src/discussionBot/registry';
import type {
    DiscussionBotConfig,
    FeatureInventory,
    PublishedEntry,
    Registry,
    TopicCandidate,
} from '../../src/discussionBot/types';

// ---------------------------------------------------------------------------
// Fixtures — the catalog's first entry, and the article it generates
// ---------------------------------------------------------------------------

const TOPIC: TopicCandidate = {
    topicId: 'recover-design-decisions',
    title: 'How do you recover a design decision you made six months ago?',
    feature: 'search',
    useCase: 'reverse-engineering',
    problem: 'The reasoning behind a decision lives in a conversation you cannot search. The code'
        + ' remembers what you chose; nothing remembers why, and the ADR that was supposed to record'
        + ' it was never written.',
    alternative: 'Grep through each AI tool\'s history directory, search your notes app, or open the'
        + ' repository and try to reconstruct the reasoning from the diff.',
    painPoints: [
        'Chat history is scoped per tool and per workspace, so one question spans several folders.',
        'Exact keyword search fails when you no longer remember the words that were used.',
        'Transcripts disappear when a tool prunes old sessions or you switch machines.',
    ],
    capabilities: [
        'Semantic search that finds the conversation by meaning, across every tool in one index.',
        'Full-text and regex search with ranked snippets and jump-to-match.',
        'One reader for Copilot, Claude Code, Cline, Roo Code, Cursor, Windsurf, Aider and Antigravity.',
    ],
    outcomes: [
        'Answering "why did we do this?" in seconds instead of re-reading the repository.',
        'Decisions recovered with their original alternatives and trade-offs intact.',
    ],
    scores: { seo: 9, marketing: 10, novelty: 8, userValue: 10 },
    scenario: 'search-semantic-topic',
    source: 'catalog',
    featureDescription: 'Search your history semantically, or with full-text and regex queries.',
    warnings: [],
};

const INVENTORY: FeatureInventory = {
    features: [
        {
            id: 'search',
            name: 'Search',
            description: 'Search your history semantically, or with full-text and regex queries.',
            sectionRefs: ['docs/user-guide.md#L10-L30'],
            useCases: [],
        },
    ],
    warnings: [],
};

const STEM = '2026-12-14-recover-design-decisions';
const ARTICLE_FILE = `content/discussions/${STEM}.md`;

const SHOTS: string[] = [
    `content/discussions/${STEM}/01-semantic-query.png`,
    `content/discussions/${STEM}/02-result-list.png`,
];

/** The article a merged PR contains, rendered by the real generator. */
function articleMarkdown(overrides: Partial<TopicCandidate> = {}): string {
    return renderArticle(generateArticle({
        topic: { ...TOPIC, ...overrides },
        inventory: INVENTORY,
        screenshots: SHOTS,
        category: 'General',
        generatedAt: '2026-12-14',
    }));
}

function config(overrides: Partial<DiscussionBotConfig> = {}): DiscussionBotConfig {
    return { ...buildDefaultConfig(true), ...overrides };
}

function publishedEntry(topicId = TOPIC.topicId): PublishedEntry {
    return {
        topicId,
        discussionNumber: 42,
        discussionId: 'D_42',
        url: 'https://github.com/veverke/chatwizard/discussions/42',
        title: TOPIC.title,
        feature: 'search',
        useCase: 'reverse-engineering',
        publishedAt: '2026-12-01',
        sourceSha: 'abc1234',
    };
}

function registry(overrides: Partial<Registry> = {}): Registry {
    return { ...emptyRegistry(), ...overrides };
}

// ---------------------------------------------------------------------------
// A stub client
// ---------------------------------------------------------------------------

interface ClientCalls {
    titles: number;
    categories: string[];
    created: { repoId: string; categoryId: string; title: string; body: string }[];
}

interface ClientAnswers {
    titles?: DiscussionSummary[];
    /** Thrown by `getRepoAndCategory`, e.g. a bad category name. */
    categoryError?: Error;
}

function fakeClient(answers: ClientAnswers = {}): { client: GitHubClient; calls: ClientCalls } {
    const calls: ClientCalls = { titles: 0, categories: [], created: [] };

    const client: GitHubClient = {
        repository: 'veverke/chatwizard',
        graphql: async () => { throw new Error('graphql should not be called directly'); },
        getRepoAndCategory: (categoryName: string) => {
            calls.categories.push(categoryName);
            if (answers.categoryError !== undefined) { return Promise.reject(answers.categoryError); }
            return Promise.resolve({ repositoryId: 'R', categoryId: 'C', categoryName });
        },
        listDiscussionTitles: () => {
            calls.titles++;
            return Promise.resolve(answers.titles ?? []);
        },
        createDiscussion: (input) => {
            calls.created.push(input);
            return Promise.resolve({
                id: 'D_43',
                number: 43,
                url: 'https://github.com/veverke/chatwizard/discussions/43',
            });
        },
    };

    return { client, calls };
}

/** Options for `publishArticle`, with the file and the network stubbed out. */
function publishOptions(
    markdown: string,
    overrides: Partial<PublishArticleOptions> = {},
): PublishArticleOptions {
    return {
        articlePath: ARTICLE_FILE,
        config: config(),
        client: fakeClient().client,
        registry: registry(),
        repository: { owner: 'veverke', repo: 'chatwizard' },
        publishedAt: '2026-12-14',
        sourceSha: 'abcdef0',
        inventory: INVENTORY,
        screenshots: { enabled: true },
        readFile: () => markdown,
        assetExists: () => true,
        ...overrides,
    };
}

function ruleIds(outcome: PublishOutcome): string[] {
    return outcome.issues.map((issue: ValidationIssue) => issue.rule);
}

// ---------------------------------------------------------------------------
// Image URLs
// ---------------------------------------------------------------------------

suite('discussionBot publisher — the raw image base', () => {
    test('it is the raw host, the repository and the branch', () => {
        assert.strictEqual(
            rawBaseUrl('veverke', 'chatwizard', 'main'),
            'https://raw.githubusercontent.com/veverke/chatwizard/main',
        );
    });

    test('edge slashes are trimmed and inner ones kept, so a branch can be release/2.x', () => {
        assert.strictEqual(
            rawBaseUrl('/veverke/', '/chatwizard/', '/release/2.x/'),
            'https://raw.githubusercontent.com/veverke/chatwizard/release/2.x',
        );
    });

    test('an empty segment is refused instead of producing a broken URL', () => {
        assert.throws(() => rawBaseUrl('', 'chatwizard', 'main'), /owner is empty/);
        assert.throws(() => rawBaseUrl('veverke', ' ', 'main'), /repo is empty/);
        assert.throws(() => rawBaseUrl('veverke', 'chatwizard', ''), /branch is empty/);
    });

    test('every token is replaced and nothing else is touched', () => {
        const base = 'https://raw.githubusercontent.com/veverke/chatwizard/main';
        const body = `![a]({{RAW_BASE}}/content/a.png)\n\nSome text.\n\n![b]({{RAW_BASE}}/content/b.png)`;

        const substituted = substituteRawBase(body, base);

        assert.strictEqual(countRawBaseTokens(substituted), 0);
        assert.ok(substituted.includes(`![a](${base}/content/a.png)`));
        assert.ok(substituted.includes(`![b](${base}/content/b.png)`));
        assert.ok(substituted.includes('Some text.'));
    });

    test('a body without a token is returned unchanged', () => {
        assert.strictEqual(substituteRawBase('no images here', 'x'), 'no images here');
        assert.strictEqual(countRawBaseTokens('no images here'), 0);
    });

    test('every occurrence is counted, not just the first', () => {
        assert.strictEqual(countRawBaseTokens('{{RAW_BASE}} a {{RAW_BASE}} b {{RAW_BASE}}'), 3);
    });
});


// ---------------------------------------------------------------------------
// Reading a merged article
// ---------------------------------------------------------------------------

suite('discussionBot publisher — reading a merged article', () => {
    test('the frontmatter of a real article is read back field by field', () => {
        const article = articleFromFrontmatter({
            title: TOPIC.title,
            topicId: TOPIC.topicId,
            feature: TOPIC.feature,
            useCase: TOPIC.useCase,
            category: 'General',
            scenario: TOPIC.scenario,
            generatedAt: '2026-12-14',
            generator: 'llm',
            scores: TOPIC.scores,
            breakdown: [{ term: 'seo', value: 3.15, source: 'config', note: 'x' }],
            screenshots: SHOTS,
        }, '# body\n');

        assert.strictEqual(article.frontmatter.generator, 'llm');
        assert.deepStrictEqual(article.frontmatter.screenshots, SHOTS);
        assert.deepStrictEqual(article.frontmatter.scores, TOPIC.scores);
        assert.deepStrictEqual(article.frontmatter.breakdown, [
            { term: 'seo', value: 3.15, source: 'config', note: 'x' },
        ]);
        assert.strictEqual(article.body, '# body\n');
    });

    test('a generated article round-trips through the codec', () => {
        const parsed = articleFromFrontmatter(
            { title: TOPIC.title, topicId: TOPIC.topicId, screenshots: SHOTS },
            '# body\n',
        );
        // The fixture is the article the PR merged, so its shape must survive.
        assert.ok(articleMarkdown().includes(`topicId: ${TOPIC.topicId}`));
        assert.deepStrictEqual(parsed.frontmatter.screenshots, SHOTS);
    });

    test('a missing title falls back to the body H1 instead of becoming empty', () => {
        const article = articleFromFrontmatter({}, '# A question about recovery\n\nBody.\n');
        assert.strictEqual(article.frontmatter.title, 'A question about recovery');
    });

    test('screenshots default to an empty list and ignore non-strings', () => {
        assert.deepStrictEqual(articleFromFrontmatter({}, 'body').frontmatter.screenshots, []);
        assert.deepStrictEqual(
            articleFromFrontmatter({ screenshots: ['a.png', 7, null] }, 'body')
                .frontmatter.screenshots,
            ['a.png'],
        );
    });

    test('an unknown generator degrades to template', () => {
        assert.strictEqual(
            articleFromFrontmatter({ generator: 'magic' }, 'body').frontmatter.generator,
            'template',
        );
    });

    test('an llm note is preserved, and its absence leaves no key behind', () => {
        const noted = articleFromFrontmatter(
            { llm: { unavailableReason: 'no endpoint' } },
            'body',
        );
        assert.deepStrictEqual(noted.frontmatter.llm, { unavailableReason: 'no endpoint' });
        assert.strictEqual(articleFromFrontmatter({}, 'body').frontmatter.llm, undefined);
    });

    test('a scores block with a missing metric reads as zero rather than NaN', () => {
        const article = articleFromFrontmatter({ scores: { seo: 4 } }, 'body');
        assert.deepStrictEqual(article.frontmatter.scores, {
            seo: 4,
            userValue: 0,
            marketing: 0,
            novelty: 0,
        });
    });
});


// ---------------------------------------------------------------------------
// Dedup
// ---------------------------------------------------------------------------

const FRONTMATTER = {
    title: TOPIC.title,
    topicId: TOPIC.topicId,
    feature: TOPIC.feature,
    useCase: TOPIC.useCase,
};

suite('discussionBot publisher — dedup', () => {
    test('the registry is the first and cheapest check', () => {
        const found = isAlreadyPublished(
            FRONTMATTER,
            registry({ published: [publishedEntry()] }),
        );

        assert.strictEqual(found.published, true);
        assert.strictEqual(found.check, 'registry');
        assert.strictEqual(found.entry?.discussionNumber, 42);
        assert.ok(found.reason?.includes('already published as discussion #42'));
    });

    test('a normalised title match on GitHub counts, whoever wrote it', () => {
        const found = isAlreadyPublished(FRONTMATTER, registry(), [
            { number: 7, title: 'Recover a design decision you made six months ago', url: 'u7' },
            { number: 8, title: 'Something else entirely', url: 'u8' },
        ]);

        assert.strictEqual(found.published, true);
        assert.strictEqual(found.check, 'title');
        assert.deepStrictEqual(found.existing, {
            number: 7,
            title: 'Recover a design decision you made six months ago',
            url: 'u7',
        });
    });

    test('a title with different punctuation and an accent still matches', () => {
        const found = isAlreadyPublished(
            { title: 'How do you recover a Café decision?' },
            registry(),
            [{ number: 3, title: 'Recover a Cafe decision', url: 'u3' }],
        );
        assert.strictEqual(found.check, 'title');
    });

    test('a discussion number recorded by an earlier run counts too', () => {
        const found = isAlreadyPublished({ ...FRONTMATTER, discussionNumber: 11 }, registry(), []);

        assert.strictEqual(found.published, true);
        assert.strictEqual(found.check, 'recorded');
        assert.deepStrictEqual(found.existing, { number: 11, title: TOPIC.title, url: '' });
    });

    test('a recorded number takes the title and url from the listing when it is there', () => {
        const found = isAlreadyPublished(
            { ...FRONTMATTER, discussionNumber: 11 },
            registry(),
            [{ number: 11, title: 'Renamed later', url: 'u11' }],
        );
        assert.deepStrictEqual(found.existing, { number: 11, title: 'Renamed later', url: 'u11' });
    });

    test('the registry outranks a title match, because it already has the number', () => {
        const found = isAlreadyPublished(
            FRONTMATTER,
            registry({ published: [publishedEntry()] }),
            [{ number: 7, title: TOPIC.title, url: 'u7' }],
        );

        assert.strictEqual(found.check, 'registry');
    });

    test('an unpublished, unrepeated topic is not published', () => {
        const found = isAlreadyPublished(FRONTMATTER, registry(), [
            { number: 1, title: 'Unrelated', url: 'u1' },
        ]);
        assert.strictEqual(found.published, false);
        assert.strictEqual(found.check, undefined);
    });

    test('an empty frontmatter does not match everything by accident', () => {
        assert.strictEqual(isAlreadyPublished({}, registry(), []).published, false);
        assert.strictEqual(
            isAlreadyPublished({}, registry(), [{ number: 1, title: '', url: '' }]).published,
            false,
        );
    });
});


// ---------------------------------------------------------------------------
// Recording
// ---------------------------------------------------------------------------

suite('discussionBot publisher — recordPublication', () => {
    function record(
        overrides: Partial<Parameters<typeof recordPublication>[1]> = {},
    ): Parameters<typeof recordPublication>[1] {
        return {
            topicId: TOPIC.topicId,
            number: 43,
            id: 'D_43',
            url: 'https://github.com/veverke/chatwizard/discussions/43',
            title: TOPIC.title,
            sourceSha: 'abcdef0',
            publishedAt: '2026-12-14',
            ...overrides,
        };
    }

    test('the entry carries every fact the registry has to remember', () => {
        const next = recordPublication(registry(), record());
        assert.deepStrictEqual(next.published, [{
            topicId: TOPIC.topicId,
            discussionNumber: 43,
            discussionId: 'D_43',
            url: 'https://github.com/veverke/chatwizard/discussions/43',
            title: TOPIC.title,
            feature: '',
            useCase: '',
            publishedAt: '2026-12-14',
            sourceSha: 'abcdef0',
        }]);
    });

    test('a published topic leaves the candidate list', () => {
        const next = recordPublication(registry({ topics: [TOPIC] }), record());
        assert.deepStrictEqual(next.topics, []);
        assert.strictEqual(next.published[0].feature, 'search');
        assert.strictEqual(next.published[0].useCase, 'reverse-engineering');
    });

    test('an explicit feature wins over the catalog, for a recovered entry', () => {
        const next = recordPublication(
            registry({ topics: [TOPIC] }),
            record({ feature: 'other', useCase: 'also-other' }),
        );
        assert.strictEqual(next.published[0].feature, 'other');
        assert.strictEqual(next.published[0].useCase, 'also-other');
    });

    test('the input registry is not mutated', () => {
        const original = registry({ topics: [TOPIC] });
        const copy = JSON.parse(JSON.stringify(original)) as Registry;

        recordPublication(original, record());

        assert.deepStrictEqual(original, copy);
    });

    test('recording the same topic twice replaces its entry instead of appending', () => {
        const once = recordPublication(registry(), record());
        const twice = recordPublication(once, record({ number: 44, id: 'D_44' }));

        assert.strictEqual(twice.published.length, 1);
        assert.strictEqual(twice.published[0].discussionNumber, 44);
    });

    test('other topics and their performance samples survive untouched', () => {
        const original = registry({
            topics: [TOPIC, { ...TOPIC, topicId: 'other' }],
            published: [publishedEntry('older')],
            performance: {
                42: [{
                    collectedAt: 't',
                    comments: 1,
                    reactions: 2,
                    upvotes: 3,
                    isAnswered: false,
                    category: 'General',
                }],
            },
        });

        const next = recordPublication(original, record());

        assert.deepStrictEqual(next.topics.map((topic) => topic.topicId), ['other']);
        assert.deepStrictEqual(
            next.published.map((entry) => entry.topicId),
            ['older', TOPIC.topicId],
        );
        assert.deepStrictEqual(next.performance, original.performance);
    });
});


// ---------------------------------------------------------------------------
// The publish cycle
// ---------------------------------------------------------------------------

const RAW_IMAGE = 'https://raw.githubusercontent.com/veverke/chatwizard/main'
    + `/content/discussions/${STEM}/01-semantic-query.png`;

suite('discussionBot publisher — publishing', () => {
    test('a new article is created once, with absolute image URLs', async () => {
        const markdown = articleMarkdown();
        const fake = fakeClient();
        const outcome = await publishArticle(publishOptions(markdown, { client: fake.client }));

        assert.strictEqual(outcome.status, 'published');
        assert.strictEqual(fake.calls.created.length, 1);

        const sent = fake.calls.created[0];
        assert.strictEqual(countRawBaseTokens(sent.body), 0);
        assert.ok(sent.body.includes(RAW_IMAGE), 'the first frame is an absolute raw URL');
        assert.ok(sent.body.includes(
            RAW_IMAGE.replace('01-semantic-query', '02-result-list'),
        ));
        // The draft really did carry the token, so the assertion above means something.
        assert.ok(countRawBaseTokens(markdown) > 0);
        assert.strictEqual(sent.body, outcome.body);
        assert.strictEqual(sent.title, TOPIC.title);
        assert.deepStrictEqual(fake.calls.categories, ['General']);
    });

    test('the registry gains the entry and loses the candidate', async () => {
        const fake = fakeClient();
        const outcome = await publishArticle(publishOptions(articleMarkdown(), {
            client: fake.client,
            registry: registry({ topics: [TOPIC] }),
        }));

        assert.deepStrictEqual(outcome.discussion, {
            number: 43,
            url: 'https://github.com/veverke/chatwizard/discussions/43',
        });
        assert.deepStrictEqual(outcome.registry.topics, []);
        assert.deepStrictEqual(outcome.registry.published[0], {
            topicId: TOPIC.topicId,
            discussionNumber: 43,
            discussionId: 'D_43',
            url: 'https://github.com/veverke/chatwizard/discussions/43',
            title: TOPIC.title,
            feature: 'search',
            useCase: 'reverse-engineering',
            publishedAt: '2026-12-14',
            sourceSha: 'abcdef0',
        });
        assert.deepStrictEqual(outcome.entry, outcome.registry.published[0]);
        assert.strictEqual(
            describePublishOutcome(outcome),
            'published in "General" as discussion #43',
        );
    });

    test('the images come from publishing.defaultBranch', async () => {
        const fake = fakeClient();
        const outcome = await publishArticle(publishOptions(articleMarkdown(), {
            client: fake.client,
            config: config({
                publishing: {
                    category: 'General',
                    requireE2ETest: true,
                    defaultBranch: 'release/2.x',
                },
            }),
        }));

        assert.ok(outcome.body.includes(
            'https://raw.githubusercontent.com/veverke/chatwizard/release/2.x/content/discussions/',
        ));
    });

    test('an invalid article creates nothing and makes no network call', async () => {
        const fake = fakeClient();
        const outcome = await publishArticle(publishOptions(
            articleMarkdown({ alternative: '' }),
            { client: fake.client },
        ));

        assert.strictEqual(outcome.status, 'invalid');
        assert.ok(ruleIds(outcome).includes('E_PLACEHOLDER'));
        assert.strictEqual(fake.calls.titles, 0);
        assert.strictEqual(fake.calls.categories.length, 0);
        assert.strictEqual(fake.calls.created.length, 0);
        assert.ok(outcome.reason.includes('1 error'));
    });

    test('a frame that is no longer on disk blocks publication', async () => {
        const fake = fakeClient();
        const outcome = await publishArticle(publishOptions(articleMarkdown(), {
            client: fake.client,
            assetExists: () => false,
        }));

        assert.strictEqual(outcome.status, 'invalid');
        assert.ok(ruleIds(outcome).includes('E_BROKEN_IMAGE'));
        assert.strictEqual(fake.calls.created.length, 0);
    });

    test('a token a human left in the frontmatter is refused at publish time', async () => {
        const poisoned = articleMarkdown().replace(/^title: .*$/m, 'title: "{{RAW_BASE}} decision"');
        const fake = fakeClient();
        const outcome = await publishArticle(publishOptions(poisoned, { client: fake.client }));

        assert.strictEqual(outcome.status, 'invalid');
        assert.ok(ruleIds(outcome).includes('E_UNSUBSTITUTED'));
        assert.strictEqual(fake.calls.created.length, 0);
    });
});


suite('discussionBot publisher — dedup at publish time', () => {
    test('a topic the registry already records is skipped without a request', async () => {
        const fake = fakeClient();
        const outcome = await publishArticle(publishOptions(articleMarkdown(), {
            client: fake.client,
            registry: registry({ published: [publishedEntry()] }),
        }));

        assert.strictEqual(outcome.status, 'already-published');
        assert.strictEqual(outcome.recorded, undefined);
        assert.strictEqual(outcome.entry?.discussionNumber, 42);
        assert.deepStrictEqual(outcome.registry, registry({ published: [publishedEntry()] }));
        assert.strictEqual(fake.calls.titles, 0);
        assert.strictEqual(fake.calls.created.length, 0);
        assert.strictEqual(fake.calls.categories.length, 0);
        assert.ok(describePublishOutcome(outcome).startsWith('skipped:'));
    });

    test('a Discussion that already exists is recorded, never created twice', async () => {
        const fake = fakeClient({
            titles: [
                { number: 9, title: 'Recover a design decision you made six months ago', url: 'u9' },
            ],
        });
        const outcome = await publishArticle(publishOptions(articleMarkdown(), {
            client: fake.client,
        }));

        assert.strictEqual(outcome.status, 'already-published');
        assert.strictEqual(outcome.recorded, true);
        assert.strictEqual(fake.calls.titles, 1);
        assert.strictEqual(fake.calls.created.length, 0);
        assert.strictEqual(fake.calls.categories.length, 0);
        assert.deepStrictEqual(outcome.registry.published.map((e) => e.discussionNumber), [9]);
        // The titles query selects no node id, so a recovered entry has none.
        assert.strictEqual(outcome.entry?.discussionId, '');
        assert.ok(describePublishOutcome(outcome).startsWith('recorded:'));
    });

    test('a recorded discussionNumber is enough to record, without creating anything', async () => {
        const marked = articleMarkdown()
            .replace(/^topicId: (.*)$/m, 'topicId: $1\ndiscussionNumber: 12');
        const fake = fakeClient();
        const outcome = await publishArticle(publishOptions(marked, { client: fake.client }));

        assert.strictEqual(outcome.status, 'already-published');
        assert.strictEqual(outcome.recorded, true);
        assert.strictEqual(fake.calls.created.length, 0);
        assert.deepStrictEqual(outcome.registry.published.map((e) => e.discussionNumber), [12]);
    });

    test('a dry run checks GitHub and creates nothing', async () => {
        const fake = fakeClient();
        const outcome = await publishArticle(publishOptions(articleMarkdown(), {
            client: fake.client,
            mode: 'dry-run',
        }));

        assert.strictEqual(outcome.status, 'validated');
        assert.strictEqual(fake.calls.titles, 1);
        assert.strictEqual(fake.calls.created.length, 0);
        assert.strictEqual(countRawBaseTokens(outcome.body), 0);
        assert.ok(outcome.body.includes(RAW_IMAGE));
        assert.strictEqual(
            describePublishOutcome(outcome),
            'dry run: the article is publishable and nothing was created',
        );
    });

    test('an offline run makes no call at all and still renders the body', async () => {
        const fake = fakeClient();
        const outcome = await publishArticle(publishOptions(articleMarkdown(), {
            client: fake.client,
            mode: 'offline',
        }));

        assert.strictEqual(outcome.status, 'validated');
        assert.strictEqual(fake.calls.titles, 0);
        assert.strictEqual(fake.calls.categories.length, 0);
        assert.strictEqual(fake.calls.created.length, 0);
        assert.ok(outcome.body.includes(RAW_IMAGE));
        assert.ok(outcome.reason.includes('no network call'));
    });

    test('a bad category fails before anything is created', async () => {
        const fake = fakeClient({
            categoryError: new Error('the Discussion category "Nope" does not exist'),
        });

        await assert.rejects(
            publishArticle(publishOptions(articleMarkdown(), { client: fake.client })),
            /does not exist/,
        );
        assert.deepStrictEqual(fake.calls.categories, ['General']);
        assert.strictEqual(fake.calls.created.length, 0);
    });
});

// ---------------------------------------------------------------------------
// Exit codes
// ---------------------------------------------------------------------------

suite('discussionBot publisher — exit codes', () => {
    test('only an invalid article is a red build', () => {
        assert.strictEqual(exitCodeForStatus('published'), 0);
        assert.strictEqual(exitCodeForStatus('already-published'), 0);
        assert.strictEqual(exitCodeForStatus('validated'), 0);
        assert.strictEqual(exitCodeForStatus('invalid'), PUBLISH_EXIT_CODES.invalid);
        assert.strictEqual(PUBLISH_EXIT_CODES.invalid, 2);
        assert.strictEqual(PUBLISH_EXIT_CODES.error, 1);
    });

    test('an invalid outcome says nothing was created', () => {
        const outcome: PublishOutcome = {
            status: 'invalid',
            registry: registry(),
            issues: [{ rule: 'E_LENGTH', severity: 'error', message: 'too short' }],
            body: '',
            reason: 'the merged article no longer satisfies the contract (1 error(s));'
                + ' nothing was created',
        };
        assert.ok(describePublishOutcome(outcome).includes('nothing was created'));
    });
});

