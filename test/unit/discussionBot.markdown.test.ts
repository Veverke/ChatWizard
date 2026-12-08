/**
 * test/unit/discussionBot.markdown.test.ts
 *
 * Phase 0 — the frontmatter codec and the two title helpers.
 *
 * The codec has to be *deterministic* (two runs with the same inputs must give a
 * byte-identical file, so the PR diff is reviewable) and *lossless* (a body that
 * contains `---` must survive, because generated articles do). `normalizeTitle`
 * is the dedup key against titles already published on GitHub, so its table is
 * the contract that stops a second article about the same problem.
 */

import * as assert from 'assert';
import * as botModule from '../../src/discussionBot/index';
import {
    FRONTMATTER_KEY_ORDER,
    MarkdownError,
    normalizeTitle,
    orderFrontmatterKeys,
    parseFrontmatter,
    serializeFrontmatter,
    slugify,
} from '../../src/discussionBot/markdown';
import type { ArticleFrontmatter, Frontmatter } from '../../src/discussionBot/types';

const ARTICLE: ArticleFrontmatter = {
    title: 'How do you recover a design decision you made six months ago?',
    topicId: 'recover-design-decisions',
    feature: 'search',
    useCase: 'reverse-engineering',
    category: 'General',
    scenario: 'search-semantic-topic',
    generatedAt: '2026-12-14',
    generator: 'template',
    scores: { seo: 9, userValue: 10, marketing: 10, novelty: 8 },
    breakdown: [
        { term: 'seo', value: 3.15, source: 'config' },
        { term: 'userValue', value: 3, source: 'config' },
        { term: 'published', value: 0, source: 'registry', note: 'not published yet' },
    ],
    screenshots: [
        'content/discussions/2026-12-14-recover-design-decisions/01-query.png',
        'content/discussions/2026-12-14-recover-design-decisions/02-results.png',
    ],
    llm: { unavailableReason: 'no provider configured' },
};

// ---------------------------------------------------------------------------
// Key order and serialisation
// ---------------------------------------------------------------------------

suite('discussionBot markdown — serializeFrontmatter', () => {
    test('orders known keys canonically and unknown keys alphabetically', () => {
        const ordered = orderFrontmatterKeys({
            zeta: 1,
            generator: 'template',
            alpha: 2,
            title: 'x',
        });
        assert.deepStrictEqual(ordered, ['title', 'generator', 'alpha', 'zeta']);
        assert.ok(FRONTMATTER_KEY_ORDER.includes('topicId'));
    });

    test('is byte-identical regardless of how the object was built', () => {
        const first = serializeFrontmatter({ title: 'x', topicId: 'a', extra: 1 });
        const second = serializeFrontmatter({ extra: 1, topicId: 'a', title: 'x' });
        assert.strictEqual(first, second);
    });

    test('fences the YAML and ends with a newline so a body concatenates directly', () => {
        assert.strictEqual(serializeFrontmatter({ title: 'x' }), '---\ntitle: x\n---\n');
    });

    test('serialises an empty mapping without inventing keys', () => {
        assert.strictEqual(serializeFrontmatter({}), '---\n{}\n---\n');
    });
});

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

suite('discussionBot markdown — parseFrontmatter', () => {
    test('round-trips a complete article frontmatter', () => {
        const parsed = parseFrontmatter(serializeFrontmatter(ARTICLE));
        assert.deepStrictEqual(parsed.frontmatter, ARTICLE);
        assert.strictEqual(parsed.body, '');
    });

    test('keeps a body that itself contains a horizontal rule', () => {
        const body = '# The situation\n\nSome text.\n\n---\n\nMore text.\n';
        const parsed = parseFrontmatter(serializeFrontmatter(ARTICLE) + body);
        assert.deepStrictEqual(parsed.frontmatter, ARTICLE);
        assert.strictEqual(parsed.body, body);
    });

    test('a document without frontmatter is returned whole', () => {
        const parsed = parseFrontmatter('# Just a body\n');
        assert.deepStrictEqual(parsed.frontmatter, {});
        assert.strictEqual(parsed.body, '# Just a body\n');
    });

    test('an unterminated fence loses nothing', () => {
        const text = '---\ntitle: x\n\n# body\n';
        const parsed = parseFrontmatter(text);
        assert.deepStrictEqual(parsed.frontmatter, {});
        assert.strictEqual(parsed.body, text);
    });

    test('an empty frontmatter block yields an empty mapping', () => {
        const parsed = parseFrontmatter('---\n---\n# body\n');
        assert.deepStrictEqual(parsed.frontmatter, {});
        assert.strictEqual(parsed.body, '# body\n');
    });

    test('a null YAML value yields an empty mapping', () => {
        assert.deepStrictEqual(parseFrontmatter('---\nnull\n---\n# body\n').frontmatter, {});
    });

    test('normalises CRLF and strips a BOM', () => {
        const parsed = parseFrontmatter('\uFEFF---\r\ntitle: x\r\n---\r\n# body\r\n');
        assert.deepStrictEqual(parsed.frontmatter, { title: 'x' });
        assert.strictEqual(parsed.body, '# body\n');
    });

    test('rejects a frontmatter list', () => {
        assert.throws(
            () => parseFrontmatter('---\n- a\n- b\n---\n'),
            (error: unknown) => {
                assert.ok(error instanceof MarkdownError);
                assert.ok(error.message.includes('must be a YAML mapping'));
                assert.ok(error.message.includes('a list'));
                return true;
            },
        );
    });

    test('rejects scalar frontmatter', () => {
        assert.throws(
            () => parseFrontmatter('---\njust text\n---\n'),
            (error: unknown) => {
                assert.ok(error instanceof MarkdownError);
                assert.ok(error.message.includes('a string'));
                return true;
            },
        );
    });

    test('rejects invalid YAML inside the block', () => {
        assert.throws(
            () => parseFrontmatter('---\nfoo: [bar\n---\n'),
            (error: unknown) => {
                assert.ok(error instanceof MarkdownError);
                assert.ok(error.message.includes('not valid YAML'));
                return true;
            },
        );
    });

    test('round-trips a frontmatter the codec did not write', () => {
        const frontmatter: Frontmatter = { a: ['one', 'two'], b: { nested: true }, c: 1 };
        assert.deepStrictEqual(
            parseFrontmatter(serializeFrontmatter(frontmatter)).frontmatter,
            frontmatter,
        );
    });
});

// ---------------------------------------------------------------------------
// normalizeTitle — the dedup key against titles already on GitHub
// ---------------------------------------------------------------------------

interface TitleCase {
    input: string;
    expected: string;
    why: string;
}

const TITLE_CASES: TitleCase[] = [
    {
        input: 'How do you recover a design decision you made six months ago?',
        expected: 'recover a design decision you made six months ago',
        why: 'the leading "how do you" carries no meaning for dedup',
    },
    {
        input: 'Recover a design decision you made six months ago',
        expected: 'recover a design decision you made six months ago',
        why: 'the question and the statement must agree',
    },
    { input: 'What is entity extraction?', expected: 'entity extraction', why: '"what is" is stripped' },
    { input: 'Why does my history disappear?', expected: 'my history disappear', why: '"why does" is stripped' },
    { input: 'How to export a session', expected: 'export a session', why: '"how to" is stripped' },
    { input: 'WHERE CAN I FIND A SESSION', expected: 'find a session', why: 'case and "where can i" are dropped' },
    { input: 'Search: sessions, files & code!', expected: 'search sessions files code', why: 'punctuation becomes a separator' },
    { input: '  Multiple   spaces  ', expected: 'multiple spaces', why: 'whitespace collapses' },
    { input: 'Café résumé notes', expected: 'cafe resume notes', why: 'accents fold to ASCII' },
    { input: 'Entity Search', expected: 'entity search', why: 'a feature name is not a question' },
    { input: 'Is there a way to search?', expected: 'a way to search', why: '"is there" is stripped, not just "is"' },
    { input: 'Why?', expected: 'why', why: 'a title that is only the question word keeps it' },
    { input: '', expected: '', why: 'empty stays empty' },
];

suite('discussionBot markdown — normalizeTitle', () => {
    for (const testCase of TITLE_CASES) {
        test(`${JSON.stringify(testCase.input)} → ${JSON.stringify(testCase.expected)} (${testCase.why})`, () => {
            assert.strictEqual(normalizeTitle(testCase.input), testCase.expected);
        });
    }

    test('is idempotent', () => {
        for (const testCase of TITLE_CASES) {
            assert.strictEqual(normalizeTitle(normalizeTitle(testCase.input)), testCase.expected);
        }
    });
});

// ---------------------------------------------------------------------------
// slugify — article asset folders and branch names
// ---------------------------------------------------------------------------

suite('discussionBot markdown — slugify', () => {
    test('produces ASCII kebab-case', () => {
        assert.strictEqual(
            slugify('How do you recover a design decision?'),
            'how-do-you-recover-a-design-decision',
        );
        assert.strictEqual(slugify('Café résumé — notes'), 'cafe-resume-notes');
        assert.strictEqual(slugify('  Trim   me  '), 'trim-me');
    });

    test('never exceeds 60 characters and never ends with a dash', () => {
        const slug = slugify('How do you recover a design decision you made six months ago and never documented?');
        assert.ok(slug.length <= 60, `"${slug}" is ${slug.length} characters`);
        assert.ok(!slug.endsWith('-'));
        assert.strictEqual(slug, 'how-do-you-recover-a-design-decision-you-made-six-months');
    });

    test('truncates a single long word at 60 characters', () => {
        const slug = slugify('a'.repeat(80));
        assert.strictEqual(slug.length, 60);
        assert.strictEqual(slug, 'a'.repeat(60));
    });

    test('falls back to "untitled" when nothing ASCII-alphanumeric remains', () => {
        assert.strictEqual(slugify('???'), 'untitled');
        assert.strictEqual(slugify(''), 'untitled');
    });

    test('is stable: the same title always produces the same slug', () => {
        const title = 'How do you find every AI conversation that discussed a file?';
        assert.strictEqual(slugify(title), slugify(title));
    });
});

// ---------------------------------------------------------------------------
// The barrel export is the engine's public surface
// ---------------------------------------------------------------------------

suite('discussionBot index', () => {
    test('re-exports the Phase 0 contracts, config, codec and registry', () => {
        const bot: Record<string, unknown> = { ...botModule };
        for (const name of [
            'parseConfig',
            'loadConfig',
            'assertEnabled',
            'ConfigError',
            'BotDisabledError',
            'serializeFrontmatter',
            'parseFrontmatter',
            'normalizeTitle',
            'slugify',
            'loadRegistry',
            'saveRegistry',
            'isPublished',
            'emptyRegistry',
            'RegistryError',
            'DEFAULT_REGISTRY_FILE',
        ]) {
            assert.ok(name in bot, `the barrel should export ${name}`);
        }
    });
});
