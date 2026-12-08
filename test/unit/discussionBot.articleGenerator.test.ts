/**
 * test/unit/discussionBot.articleGenerator.test.ts
 *
 * Phase 4 — the deterministic article generator.
 *
 * The properties that matter beyond "it renders something":
 *
 *   1. the seven `##` headings appear in the contract's order, and the title is
 *      the question — a generated article is recognisable as this pipeline's
 *      output even before a reviewer reads a word of it;
 *   2. the product is named in section 4 and nowhere else, because a
 *      problem-driven post that leads with the product is an advert;
 *   3. a catalog field nobody filled in becomes a `TODO:` placeholder rather than
 *      a missing section, so `E_PLACEHOLDER` can refuse it (a silent gap would
 *      ship an article with a hole in the argument);
 *   4. the frontmatter is byte-identical across two runs with the same inputs —
 *      that is what makes a regenerated draft a reviewable diff instead of noise.
 */

import * as assert from 'assert';
import {
    ARTICLE_CONTENT_DIR,
    ARTICLE_SECTION_KEYS,
    DEFAULT_PRODUCT_NAME,
    PLACEHOLDER_MARKER,
    RAW_BASE_TOKEN,
    articleImageMarkdown,
    articleStem,
    buildFrontmatter,
    extractImageTargets,
    findFeature,
    formatArticleDate,
    generateArticle,
    imageAltText,
    placeholderText,
    renderArticle,
    renderBody,
    sectionHeadings,
    sectionTitle,
} from '../../src/discussionBot/articleGenerator';
import type { ArticleInput } from '../../src/discussionBot/articleGenerator';
import type {
    Feature,
    FeatureInventory,
    ScoreBreakdownEntry,
    TopicCandidate,
    TopicCatalogEntry,
} from '../../src/discussionBot/types';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const GENERATED_AT = '2026-12-08';

const SHOTS: string[] = [
    `content/discussions/2026-12-08-find-the-thing/01-semantic-query.png`,
    `content/discussions/2026-12-08-find-the-thing/02-result-list.png`,
];

const BREAKDOWN: ScoreBreakdownEntry[] = [
    { term: 'seo', value: 3.15, source: 'config', note: 'score 9 x weight 0.35' },
    { term: 'userValue', value: 3, source: 'config', note: 'score 10 x weight 0.3' },
];

function catalogEntry(overrides: Partial<TopicCatalogEntry> = {}): TopicCatalogEntry {
    return {
        topicId: 'recover-design-decisions',
        title: 'How do you recover a design decision you made six months ago?',
        feature: 'search',
        useCase: 'reverse-engineering',
        problem: 'The reasoning behind a decision lives in a conversation you cannot search.',
        alternative: "Grep through each AI tool's history directory.",
        painPoints: [
            'Chat history is scoped per tool and per workspace.',
            'Exact keyword search fails when you forget the words.',
        ],
        capabilities: [
            'Semantic search across every tool in one index.',
            'Full-text and regex search with ranked snippets.',
        ],
        outcomes: ['Answering "why did we do this?" in seconds.'],
        scores: { seo: 9, marketing: 10, novelty: 8, userValue: 10 },
        scenario: 'search-semantic-topic',
        ...overrides,
    };
}

function candidate(overrides: Partial<TopicCandidate> = {}): TopicCandidate {
    return {
        ...catalogEntry(),
        source: 'catalog',
        featureDescription: 'Search across every tool.',
        warnings: [],
        ...overrides,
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

function completeInventory(): FeatureInventory {
    return inventory(feature('search', {
        name: 'Search',
        description: 'Two search modes let you find past sessions.',
        sectionRefs: ['docs/user-guide.md#L691-L748'],
    }));
}

function input(overrides: Partial<ArticleInput> = {}): ArticleInput {
    return {
        topic: candidate(),
        inventory: completeInventory(),
        breakdown: BREAKDOWN,
        screenshots: SHOTS,
        category: 'General',
        generatedAt: GENERATED_AT,
        ...overrides,
    };
}

/** The `##` headings of a rendered body, in order. */
function headingsOf(body: string): string[] {
    return body.split('\n').filter((line) => line.startsWith('## ')).map((line) => line.slice(3));
}

/** How many times a phrase occurs in a string. */
function occurrences(haystack: string, needle: string): number {
    return haystack.split(needle).length - 1;
}

// ---------------------------------------------------------------------------
// The contract
// ---------------------------------------------------------------------------

suite('discussionBot/articleGenerator — the contract', () => {
    test('defines exactly seven sections', () => {
        assert.strictEqual(ARTICLE_SECTION_KEYS.length, 7);
        assert.strictEqual(new Set(ARTICLE_SECTION_KEYS).size, 7);
    });

    test('names the seven headings in the order the plan fixes', () => {
        assert.deepStrictEqual(sectionHeadings(), [
            'The situation',
            'What people do today',
            'Where it breaks down',
            `How ${DEFAULT_PRODUCT_NAME} changes that`,
            'What it saves you',
            'Seeing it work',
            'Try it',
        ]);
    });

    test('takes the product name from its argument, not from a constant', () => {
        assert.strictEqual(sectionTitle('capabilities', 'Acme'), 'How Acme changes that');
        assert.ok(sectionHeadings('Acme').includes('How Acme changes that'));
    });

    test('names the product in exactly one heading', () => {
        const named = sectionHeadings().filter((heading) => heading.includes(DEFAULT_PRODUCT_NAME));

        assert.deepStrictEqual(named, [`How ${DEFAULT_PRODUCT_NAME} changes that`]);
    });
});

// ---------------------------------------------------------------------------
// The body
// ---------------------------------------------------------------------------

suite('discussionBot/articleGenerator — the body', () => {
    test('renders every section from a complete catalog entry', () => {
        const body = renderBody(input());

        assert.deepStrictEqual(headingsOf(body), sectionHeadings());
        assert.ok(body.startsWith(`# ${catalogEntry().title}\n`), 'the body opens with the H1 question');
    });

    test('uses the catalog fields verbatim', () => {
        const entry = catalogEntry();
        const body = renderBody(input({ topic: { ...candidate(), ...entry } }));

        assert.ok(body.includes(entry.problem));
        assert.ok(body.includes(entry.alternative));
        for (const painPoint of entry.painPoints) {
            assert.ok(body.includes(`- ${painPoint}`), `missing pain point: ${painPoint}`);
        }
        for (const capability of entry.capabilities) {
            assert.ok(body.includes(`- ${capability}`), `missing capability: ${capability}`);
        }
        for (const outcome of entry.outcomes) {
            assert.ok(body.includes(`- ${outcome}`), `missing outcome: ${outcome}`);
        }
    });

    test('names the product only inside section 4', () => {
        const body = renderBody(input());
        const [before, after] = body.split(`## How ${DEFAULT_PRODUCT_NAME} changes that`);

        assert.ok(before !== undefined && after !== undefined, 'section 4 is present');
        assert.strictEqual(occurrences(before, DEFAULT_PRODUCT_NAME), 0, 'the H1 and sections 1-3 stay product-free');
        assert.ok(after.trimStart().startsWith(`${DEFAULT_PRODUCT_NAME} addresses this through`));
        // Exactly one mention in the prose: the section heading is the other one.
        assert.strictEqual(occurrences(after, DEFAULT_PRODUCT_NAME), 1);
    });

    test('quotes the documentation and cites the anchor it came from', () => {
        const body = renderBody(input());

        assert.ok(body.includes('**Search**'));
        assert.ok(body.includes('Two search modes let you find past sessions.'));
        assert.ok(body.includes('`docs/user-guide.md#L691-L748`'));
    });

    test('says so when the catalog names a feature the documentation does not have', () => {
        const body = renderBody(input({ inventory: inventory() }));

        assert.ok(body.includes('has no documented section for `search`'));
        assert.ok(!body.includes('Documented in'), 'no evidence line without a documented feature');
        assert.deepStrictEqual(headingsOf(body), sectionHeadings());
    });

    test('falls back to the documentation use cases when the catalog lists no capabilities', () => {
        const body = renderBody(input({
            topic: candidate({ capabilities: [] }),
            inventory: inventory(feature('search', {
                useCases: ['Search by meaning', 'Search by keyword'],
            })),
        }));

        assert.ok(body.includes('- Search by meaning'));
        assert.ok(body.includes('- Search by keyword'));
    });

    test('placeholders a missing problem instead of dropping the section', () => {
        const body = renderBody(input({ topic: candidate({ problem: '' }) }));

        assert.ok(body.includes(placeholderText('problem')));
        assert.ok(body.includes(`${PLACEHOLDER_MARKER}:`));
        assert.deepStrictEqual(headingsOf(body), sectionHeadings());
    });

    test('placeholders missing alternative, pain points, capabilities and outcomes', () => {
        const body = renderBody(input({
            topic: candidate({ painPoints: [], outcomes: [], capabilities: [], alternative: '' }),
            inventory: inventory(),
        }));

        for (const field of ['alternative', 'pain points', 'capabilities', 'outcomes']) {
            assert.ok(body.includes(placeholderText(field)), `no placeholder for ${field}`);
        }
    });

    test('ignores blank list items rather than rendering an empty bullet', () => {
        const body = renderBody(input({ topic: candidate({ painPoints: ['  ', 'a real pain point'] }) }));

        assert.ok(body.includes('- a real pain point'));
        assert.ok(!body.includes('- \n'), 'no empty bullet');
    });

    test('embeds the frames with a literal {{RAW_BASE}} token, in order', () => {
        const body = renderBody(input());
        const images = extractImageTargets(body);

        assert.deepStrictEqual(images, [
            `${RAW_BASE_TOKEN}/${SHOTS[0]}`,
            `${RAW_BASE_TOKEN}/${SHOTS[1]}`,
        ]);
        assert.ok(body.includes(`scenario \`${catalogEntry().scenario}\``));
    });

    test('says plainly that a draft without frames is not ready', () => {
        const body = renderBody(input({ screenshots: [] }));

        assert.deepStrictEqual(extractImageTargets(body), []);
        assert.ok(body.includes('no captured frames'));
        // Not a TODO: this is a gate rule, not a half-written catalog field.
        assert.ok(!body.includes(PLACEHOLDER_MARKER));
    });

    test('ends with exactly one newline and one blank line between sections', () => {
        const body = renderBody(input());

        assert.ok(body.endsWith('\n'));
        assert.ok(!body.endsWith('\n\n'));
        assert.ok(!body.includes('\n\n\n'), 'sections are separated by one blank line');
    });

    test('a missing title still produces a placeholder H1', () => {
        const body = renderBody(input({ topic: candidate({ title: '' }) }));

        assert.ok(body.startsWith(`# ${placeholderText('title')}`));
    });
});

// ---------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------

suite('discussionBot/articleGenerator — images', () => {
    test('derives readable alt text from the file name', () => {
        assert.strictEqual(imageAltText('01-semantic-query.png'), 'semantic query');
        assert.strictEqual(imageAltText('02_result_list.png'), 'result list');
        assert.strictEqual(imageAltText('content/discussions/x/03-opened-session.png'), 'opened session');
        assert.strictEqual(imageAltText('no-order.png'), 'no order');
        assert.strictEqual(imageAltText(''), 'Screenshot');
        assert.strictEqual(imageAltText('01-.png'), 'Screenshot');
    });

    test('builds the embed from a repository-relative path', () => {
        assert.strictEqual(
            articleImageMarkdown('content/discussions/x/01-a.png'),
            `![a](${RAW_BASE_TOKEN}/content/discussions/x/01-a.png)`,
        );
    });

    test('normalises separators, a leading ./ and an explicit alt', () => {
        assert.strictEqual(
            articleImageMarkdown('.\\content\\discussions\\x\\01-a.png', 'the query'),
            `![the query](${RAW_BASE_TOKEN}/content/discussions/x/01-a.png)`,
        );
    });

    test('extracts every image target, including a title and another extension', () => {
        const body = [
            '![a](one.png)',
            '![b](two.jpg "a title")',
            'text ![c](three.png) more',
            '![not an image](https://example.com/page)',
        ].join('\n');

        assert.deepStrictEqual(extractImageTargets(body), [
            'one.png',
            'two.jpg',
            'three.png',
            'https://example.com/page',
        ]);
        assert.deepStrictEqual(extractImageTargets('no images here'), []);
    });
});

// ---------------------------------------------------------------------------
// Frontmatter
// ---------------------------------------------------------------------------

suite('discussionBot/articleGenerator — frontmatter', () => {
    test('records the catalog identity, the score and its breakdown', () => {
        const frontmatter = buildFrontmatter({
            topic: candidate(),
            screenshots: SHOTS,
            breakdown: BREAKDOWN,
            category: 'Announcements',
            generatedAt: GENERATED_AT,
        });

        assert.strictEqual(frontmatter.title, catalogEntry().title);
        assert.strictEqual(frontmatter.topicId, 'recover-design-decisions');
        assert.strictEqual(frontmatter.feature, 'search');
        assert.strictEqual(frontmatter.useCase, 'reverse-engineering');
        assert.strictEqual(frontmatter.category, 'Announcements');
        assert.strictEqual(frontmatter.scenario, 'search-semantic-topic');
        assert.strictEqual(frontmatter.generatedAt, GENERATED_AT);
        assert.strictEqual(frontmatter.generator, 'template');
        assert.deepStrictEqual(frontmatter.scores, catalogEntry().scores);
        assert.deepStrictEqual(frontmatter.breakdown, BREAKDOWN);
        assert.deepStrictEqual(frontmatter.screenshots, SHOTS);
        assert.strictEqual(frontmatter.llm, undefined);
    });

    test('defaults the category and the generator', () => {
        const frontmatter = buildFrontmatter({
            topic: candidate(),
            screenshots: [],
            generatedAt: GENERATED_AT,
        });

        assert.strictEqual(frontmatter.category, 'General');
        assert.strictEqual(frontmatter.generator, 'template');
        assert.deepStrictEqual(frontmatter.breakdown, []);
        assert.deepStrictEqual(frontmatter.screenshots, []);
    });

    test('accepts an explicit score set (the caller may recompute it)', () => {
        const scores = { seo: 1, marketing: 2, novelty: 3, userValue: 4 };
        const frontmatter = buildFrontmatter({
            topic: candidate(),
            screenshots: [],
            scores,
            generatedAt: GENERATED_AT,
        });

        assert.deepStrictEqual(frontmatter.scores, scores);
        assert.notStrictEqual(frontmatter.scores, scores, 'the scores are copied, not aliased');
    });

    test('records why a configured LLM was not used', () => {
        const frontmatter = buildFrontmatter({
            topic: candidate(),
            screenshots: [],
            generatedAt: GENERATED_AT,
            llm: { unavailableReason: 'the LLM was disabled for this run (--no-llm)' },
        });

        assert.deepStrictEqual(frontmatter.llm, { unavailableReason: 'the LLM was disabled for this run (--no-llm)' });
    });

    test('generateArticle assembles frontmatter and body together', () => {
        const article = generateArticle(input({ generator: 'llm' }));

        assert.strictEqual(article.frontmatter.generator, 'llm');
        assert.strictEqual(article.frontmatter.screenshots.length, SHOTS.length);
        assert.deepStrictEqual(headingsOf(article.body), sectionHeadings());
    });

    test('two runs over the same inputs render byte-identical files', () => {
        const first = renderArticle(generateArticle(input()));
        const second = renderArticle(generateArticle(input()));

        assert.strictEqual(first, second);
        assert.ok(first.startsWith('---\n'), 'the file opens with the frontmatter fence');
        assert.ok(first.includes('\n---\n# '), 'the body follows the closing fence');
    });

    test('different dates produce different, still deterministic, files', () => {
        const a = renderArticle(generateArticle(input({ generatedAt: '2026-12-08' })));
        const b = renderArticle(generateArticle(input({ generatedAt: '2026-12-09' })));

        assert.notStrictEqual(a, b);
        assert.ok(b.includes('generatedAt: "2026-12-09"'));
    });
});

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

suite('discussionBot/articleGenerator — helpers', () => {
    test('formats the date as yyyy-mm-dd in UTC', () => {
        assert.strictEqual(formatArticleDate(new Date('2026-12-08T23:30:00Z')), '2026-12-08');
        assert.strictEqual(formatArticleDate(new Date('2026-01-02T00:00:00Z')), '2026-01-02');
    });

    test('builds the article stem from the date and the topic id', () => {
        assert.strictEqual(articleStem(candidate(), GENERATED_AT), '2026-12-08-recover-design-decisions');
        assert.strictEqual(
            articleStem(candidate({ topicId: 'Some Topic!' }), GENERATED_AT),
            '2026-12-08-some-topic',
        );
    });

    test('keeps the article directory in one place', () => {
        assert.strictEqual(ARTICLE_CONTENT_DIR, 'content/discussions');
    });

    test('finds a documented feature by id', () => {
        const known = completeInventory();

        assert.strictEqual(findFeature(known, 'search')?.name, 'Search');
        assert.strictEqual(findFeature(known, 'nope'), undefined);
    });

    test('placeholder sentences name the field and the fix', () => {
        const text = placeholderText('pain points');

        assert.ok(text.startsWith(`${PLACEHOLDER_MARKER}:`));
        assert.ok(text.includes('pain points'));
        assert.ok(text.includes('topics.catalog'));
    });
});
