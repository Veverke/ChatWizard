/**
 * test/unit/discussionBot.articleValidator.test.ts
 *
 * Phase 4 — the structural contract, enforced.
 *
 * One test per rule, and each one asserts *both* directions: the rule fires for
 * exactly the defect it names, and it stays silent on a clean article. A rule that
 * only ever fails is as useless as one that never does.
 *
 * The clean article is built with the real generator (not a hand-written fixture),
 * because the contract is a pair: what the writer produces is what the checker must
 * accept.
 */

import * as assert from 'assert';
import * as path from 'path';
import {
    MIN_ARTICLE_WORDS,
    MAX_ARTICLE_WORDS,
    MAX_CODE_BLOCK_LINES,
    MAX_PARAGRAPH_WORDS,
    HYPE_WORDS,
    VALIDATION_RULES,
    articleTitle,
    countWords,
    errorsOf,
    formatIssues,
    hasErrors,
    sectionHeadingTexts,
    toRepoRelativeImage,
    validate,
} from '../../src/discussionBot/articleValidator';
import type { ValidationIssue, ValidationOptions } from '../../src/discussionBot/articleValidator';
import {
    RAW_BASE_TOKEN,
    generateArticle,
    sectionHeadings,
} from '../../src/discussionBot/articleGenerator';
import type { Feature, FeatureInventory, GeneratedArticle, TopicCandidate } from '../../src/discussionBot/types';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const SHOTS: string[] = [
    'content/discussions/2026-12-08-x/01-query.png',
    'content/discussions/2026-12-08-x/02-results.png',
];

function topic(overrides: Partial<TopicCandidate> = {}): TopicCandidate {
    return {
        topicId: 'recover-design-decisions',
        title: 'How do you recover a design decision you made six months ago?',
        feature: 'search',
        useCase: 'reverse-engineering',
        problem: 'The reasoning behind a decision lives in a conversation you cannot search. The code'
            + ' remembers what you chose; nothing remembers why, and the ADR that was supposed to'
            + ' record it was never written.',
        alternative: "Grep through each AI tool's history directory, search your notes app, or open the"
            + ' repository and try to reconstruct the reasoning from the diff.',
        painPoints: [
            'Chat history is scoped per tool and per workspace, so one question spans several folders.',
            'Exact keyword search fails when you no longer remember the words that were used.',
            'Transcripts disappear when a tool prunes old sessions or you switch machines.',
        ],
        capabilities: [
            'Semantic search that finds the conversation by meaning, across every tool in one index.',
            'Full-text and regex search with ranked snippets and jump-to-match.',
            'One reader for every supported source tool, so the index is shared rather than duplicated.',
        ],
        outcomes: [
            'Answering "why did we do this?" in seconds instead of re-reading the repository.',
            'Decisions recovered with their original alternatives and trade-offs intact.',
        ],
        scores: { seo: 9, marketing: 10, novelty: 8, userValue: 10 },
        scenario: 'search-semantic-topic',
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

/** A feature named `Entity Search`, which is exactly the shape a feature-first title takes. */
function featureFirstInventory(): FeatureInventory {
    return inventory(feature('entity-search', { name: 'Entity Search' }));
}

function cleanArticle(overrides: { screenshots?: string[]; topic?: TopicCandidate } = {}): GeneratedArticle {
    return generateArticle({
        topic: overrides.topic ?? topic(),
        inventory: inventory(feature('search', { name: 'Search' })),
        screenshots: overrides.screenshots ?? SHOTS,
        generatedAt: '2026-12-08',
    });
}

/** Validation options that accept every image, so only the rule under test fires. */
function options(overrides: Partial<ValidationOptions> = {}): ValidationOptions {
    return {
        inventory: inventory(feature('search', { name: 'Search' })),
        screenshots: { enabled: true },
        assetExists: () => true,
        ...overrides,
    };
}

/** Only the issues raised by one rule. */
function issuesFor(article: GeneratedArticle, opts: ValidationOptions, rule: string): ValidationIssue[] {
    return validate(article, opts).filter((issue) => issue.rule === rule);
}

/** The article with its body replaced, keeping the frontmatter. */
function withBody(article: GeneratedArticle, body: string): GeneratedArticle {
    return { frontmatter: article.frontmatter, body };
}

/** Tokens the prefix of {@link bodyOfWords} contributes: `#`, 5 title words, `##`, 2 words. */
const BODY_PREFIX_WORDS = 9;

/** A body of exactly `words` words behind a title and one heading. */
function bodyOfWords(words: number): string {
    const filler = Math.max(0, words - BODY_PREFIX_WORDS);
    return `# How do you do it?\n\n## The situation\n\n${'word '.repeat(filler).trim()}\n`;
}

// ---------------------------------------------------------------------------
// The clean article
// ---------------------------------------------------------------------------

suite('discussionBot/articleValidator — a generated article passes', () => {
    test('the generator and the validator agree on the contract', () => {
        assert.deepStrictEqual(validate(cleanArticle(), options()), []);
        assert.strictEqual(hasErrors(validate(cleanArticle(), options())), false);
    });

    test('a clean article passes even with an empty inventory', () => {
        // An empty inventory means `E_FEATURE_FIRST` has nothing to compare with.
        assert.deepStrictEqual(validate(cleanArticle(), options({ inventory: inventory() })), []);
    });
});

// ---------------------------------------------------------------------------
// E_HEADING_SET
// ---------------------------------------------------------------------------

suite('discussionBot/articleValidator — E_HEADING_SET', () => {
    test('accepts the seven headings in order', () => {
        assert.deepStrictEqual(sectionHeadingTexts(cleanArticle().body), sectionHeadings());
    });

    test('rejects a renamed section', () => {
        const article = withBody(cleanArticle(), cleanArticle().body.replace('## The situation', '## Where it hurts'));
        const [issue] = issuesFor(article, options(), VALIDATION_RULES.headingSet);

        assert.ok(issue !== undefined, 'a renamed heading must be reported');
        assert.strictEqual(issue.severity, 'error');
        assert.ok(issue.message.includes('section 1'));
        assert.ok(issue.message.includes('Where it hurts'));
        assert.ok(issue.message.includes('the contract is'));
    });

    test('rejects a reordered section', () => {
        const swapped = cleanArticle().body
            .replace('## The situation', '## TEMP')
            .replace('## What people do today', '## The situation')
            .replace('## TEMP', '## What people do today');

        const issues = issuesFor(withBody(cleanArticle(), swapped), options(), VALIDATION_RULES.headingSet);

        assert.strictEqual(issues.length, 1);
        assert.ok(issues[0].message.includes('section 1'));
    });

    test('rejects a missing section', () => {
        const body = cleanArticle().body.replace('## Try it', '## Extra');
        const issues = issuesFor(withBody(cleanArticle(), body), options(), VALIDATION_RULES.headingSet);

        assert.strictEqual(issues.length, 1);
        assert.ok(issues[0].message.includes('section 7'));
    });

    test('rejects an added section', () => {
        const body = `${cleanArticle().body}\n## One more thing\n\nprose\n`;
        const issues = issuesFor(withBody(cleanArticle(), body), options(), VALIDATION_RULES.headingSet);

        assert.strictEqual(issues.length, 1);
        assert.ok(issues[0].message.includes('section 8'));
        assert.ok(issues[0].message.includes('(none)'));
    });

    test('accepts a caller-supplied heading list', () => {
        const article = withBody(cleanArticle(), '# Title\n\n## Only\n\nprose\n');
        const issues = validate(article, options({ sections: ['Only'] }))
            .filter((issue) => issue.rule === VALIDATION_RULES.headingSet);

        assert.deepStrictEqual(issues, []);
    });
});

// ---------------------------------------------------------------------------
// E_FEATURE_FIRST
// ---------------------------------------------------------------------------

suite('discussionBot/articleValidator — E_FEATURE_FIRST', () => {
    const withTitle = (title: string): GeneratedArticle =>
        withBody(cleanArticle(), cleanArticle().body.replace(/^# .*$/m, `# ${title}`));

    test('catches a title that is the feature name', () => {
        const issues = issuesFor(withTitle('Entity Search'),
            options({ inventory: featureFirstInventory() }), VALIDATION_RULES.featureFirst);

        assert.strictEqual(issues.length, 1);
        assert.strictEqual(issues[0].severity, 'error');
        assert.ok(issues[0].message.includes('Entity Search'));
        assert.ok(issues[0].message.includes('must state the problem'));
    });

    test('catches a title that starts with the feature name', () => {
        const issues = issuesFor(withTitle('Entity Search explained'),
            options({ inventory: featureFirstInventory() }), VALIDATION_RULES.featureFirst);

        assert.strictEqual(issues.length, 1);
    });

    test('catches a title that starts with the feature id', () => {
        const issues = issuesFor(withTitle('entity search: the basics'),
            options({ inventory: featureFirstInventory() }), VALIDATION_RULES.featureFirst);

        assert.strictEqual(issues.length, 1);
    });

    test('accepts a problem-shaped question that merely contains a feature word', () => {
        const issues = issuesFor(withTitle('How do you find every conversation that discussed a file?'),
            options({ inventory: featureFirstInventory() }), VALIDATION_RULES.featureFirst);

        assert.deepStrictEqual(issues, []);
    });

    test('rejects a body with no H1 at all', () => {
        const issues = issuesFor(withBody(cleanArticle(), '## The situation\n\nprose\n'),
            options(), VALIDATION_RULES.featureFirst);

        assert.strictEqual(issues.length, 1);
        assert.ok(issues[0].message.includes('no "# " title'));
    });

    test('a feature with a blank name cannot match every title', () => {
        const issues = issuesFor(withTitle('Anything at all'),
            options({ inventory: inventory(feature('empty', { name: '   ' })) }),
            VALIDATION_RULES.featureFirst);

        assert.deepStrictEqual(issues, []);
    });
});

// ---------------------------------------------------------------------------
// E_PLACEHOLDER
// ---------------------------------------------------------------------------

suite('discussionBot/articleValidator — E_PLACEHOLDER', () => {
    const flagged = (text: string): ValidationIssue[] =>
        issuesFor(withBody(cleanArticle(), `${cleanArticle().body}\n${text}\n`),
            options(), VALIDATION_RULES.placeholder);

    test('catches TODO, TBD, Lorem and an unsubstituted template token', () => {
        for (const marker of ['TODO: fill this in', 'TBD', 'Lorem ipsum dolor', '{{OWNER}}/repo']) {
            const issues = flagged(marker);

            assert.strictEqual(issues.length, 1, `"${marker}" must be reported`);
            assert.strictEqual(issues[0].severity, 'error');
            assert.ok(issues[0].message.includes('line'), 'the message names the line');
        }
    });

    test('does not flag the {{RAW_BASE}} token the publisher substitutes', () => {
        assert.deepStrictEqual(flagged(`![a](${RAW_BASE_TOKEN}/content/discussions/x/01-a.png)`), []);
    });

    test('reports every marker it finds in one issue', () => {
        const [issue] = flagged('TODO and TBD');

        assert.ok(issue.message.includes('TODO'));
        assert.ok(issue.message.includes('TBD'));
    });
});

// ---------------------------------------------------------------------------
// E_NO_SCREENSHOT and E_BROKEN_IMAGE
// ---------------------------------------------------------------------------

suite('discussionBot/articleValidator — screenshots', () => {
    test('E_NO_SCREENSHOT fires when the article shows nothing', () => {
        const issues = issuesFor(cleanArticle({ screenshots: [] }), options(), VALIDATION_RULES.noScreenshot);

        assert.strictEqual(issues.length, 1);
        assert.strictEqual(issues[0].severity, 'error');
        assert.ok(issues[0].message.includes('no screenshot'));
    });

    test('E_NO_SCREENSHOT is silent when screenshots are disabled', () => {
        const issues = issuesFor(cleanArticle({ screenshots: [] }),
            options({ screenshots: { enabled: false } }), VALIDATION_RULES.noScreenshot);

        assert.deepStrictEqual(issues, []);
    });

    test('a body image is enough even when the frontmatter lists none', () => {
        const article = cleanArticle();
        const imagesOnlyInBody: GeneratedArticle = {
            frontmatter: { ...article.frontmatter, screenshots: [] },
            body: article.body,
        };

        assert.deepStrictEqual(
            issuesFor(imagesOnlyInBody, options(), VALIDATION_RULES.noScreenshot),
            [],
        );
    });

    test('E_BROKEN_IMAGE names the file that is not on disk', () => {
        const issues = issuesFor(cleanArticle(),
            options({ assetRoot: 'checkout', assetExists: () => false }), VALIDATION_RULES.brokenImage);

        assert.strictEqual(issues.length, 1);
        assert.strictEqual(issues[0].severity, 'error');
        assert.ok(issues[0].message.includes('checkout'));
        assert.ok(issues[0].message.includes(SHOTS[0]));
    });

    test('E_BROKEN_IMAGE checks the path the raw URL points at', () => {
        const checked: string[] = [];
        const article = cleanArticle({ screenshots: [SHOTS[0]] });

        issuesFor(article, options({
            assetExists: (relative) => {
                checked.push(relative);
                return true;
            },
        }), VALIDATION_RULES.brokenImage);

        assert.deepStrictEqual(checked, [SHOTS[0]]);
    });

    test('E_BROKEN_IMAGE ignores an absolute URL: another host is not this checkout', () => {
        const article = withBody(cleanArticle(),
            `${cleanArticle().body}\n![x](https://example.com/a.png)\n`);
        const issues = issuesFor(article, options({ assetExists: () => true }), VALIDATION_RULES.brokenImage);

        assert.deepStrictEqual(issues, []);
    });

    test('E_BROKEN_IMAGE reports each missing file once', () => {
        const article = cleanArticle();
        const doubled: GeneratedArticle = {
            frontmatter: article.frontmatter,
            body: `${article.body}\n\n![again](${RAW_BASE_TOKEN}/${SHOTS[0]})\n`,
        };
        const issues = issuesFor(doubled, options({ assetExists: () => false }), VALIDATION_RULES.brokenImage);

        assert.strictEqual(issues.length, 1);
        assert.ok(!issues[0].message.includes('and 1 more'), 'duplicates are collapsed, not counted');
    });

    test('toRepoRelativeImage strips the token and the leading slash, and skips URLs', () => {
        assert.strictEqual(toRepoRelativeImage(`${RAW_BASE_TOKEN}/content/a.png`), 'content/a.png');
        assert.strictEqual(toRepoRelativeImage('./content/a.png'), 'content/a.png');
        assert.strictEqual(toRepoRelativeImage('content\\a.png'), 'content/a.png');
        assert.strictEqual(toRepoRelativeImage('https://example.com/a.png'), undefined);
    });
});

// ---------------------------------------------------------------------------
// E_LENGTH and E_SOURCE_PASTE
// ---------------------------------------------------------------------------

suite('discussionBot/articleValidator — size and shape', () => {
    test('E_LENGTH rejects a stub', () => {
        const issues = issuesFor(withBody(cleanArticle(), bodyOfWords(100)), options(), VALIDATION_RULES.length);

        assert.strictEqual(issues.length, 1);
        assert.ok(issues[0].message.includes('100 words'));
        assert.ok(issues[0].message.includes(String(MIN_ARTICLE_WORDS)));
    });

    test('E_LENGTH rejects a wall of text', () => {
        const issues = issuesFor(withBody(cleanArticle(), bodyOfWords(MAX_ARTICLE_WORDS + 1)),
            options(), VALIDATION_RULES.length);

        assert.strictEqual(issues.length, 1);
        assert.ok(issues[0].message.includes(String(MAX_ARTICLE_WORDS)));
    });

    test('E_LENGTH accepts both boundaries', () => {
        for (const words of [MIN_ARTICLE_WORDS, MAX_ARTICLE_WORDS]) {
            const body = bodyOfWords(words);
            assert.strictEqual(countWords(body), words, 'the fixture has the intended length');
            assert.deepStrictEqual(
                issuesFor(withBody(cleanArticle(), body), options(), VALIDATION_RULES.length),
                [],
                `${words} words must be accepted`,
            );
        }
    });

    test('E_SOURCE_PASTE rejects a pasted file', () => {
        const code = `\`\`\`ts\n${'const a = 1;\n'.repeat(MAX_CODE_BLOCK_LINES + 1)}\`\`\`\n`;
        const issues = issuesFor(withBody(cleanArticle(), `${cleanArticle().body}\n${code}`),
            options(), VALIDATION_RULES.sourcePaste);

        assert.strictEqual(issues.length, 1);
        assert.ok(issues[0].message.includes('13 lines'));
        assert.ok(issues[0].message.includes('starting at line'));
    });

    test('E_SOURCE_PASTE accepts a short illustration', () => {
        const code = `\`\`\`ts\n${'const a = 1;\n'.repeat(MAX_CODE_BLOCK_LINES)}\`\`\`\n`;

        assert.deepStrictEqual(
            issuesFor(withBody(cleanArticle(), `${cleanArticle().body}\n${code}`),
                options(), VALIDATION_RULES.sourcePaste),
            [],
        );
    });
});

// ---------------------------------------------------------------------------
// E_UNSUBSTITUTED
// ---------------------------------------------------------------------------

suite('discussionBot/articleValidator — E_UNSUBSTITUTED', () => {
    test('a draft keeps the token and is not flagged', () => {
        assert.deepStrictEqual(
            issuesFor(cleanArticle(), options(), VALIDATION_RULES.unsubstituted),
            [],
        );
    });

    test('publish time rejects a body that still contains the token', () => {
        const issues = issuesFor(cleanArticle(), options({ atPublish: true }), VALIDATION_RULES.unsubstituted);

        assert.strictEqual(issues.length, 1);
        assert.strictEqual(issues[0].severity, 'error');
        assert.ok(issues[0].message.includes(RAW_BASE_TOKEN));
        assert.ok(issues[0].message.includes('substitute'));
    });

    test('publish time rejects a frontmatter path that still contains the token', () => {
        const article = cleanArticle();
        const frontmatterOnly: GeneratedArticle = {
            frontmatter: { ...article.frontmatter, screenshots: [`${RAW_BASE_TOKEN}/content/a.png`] },
            body: article.body.replaceAll(RAW_BASE_TOKEN, 'https://raw.githubusercontent.com/o/r/main'),
        };

        assert.strictEqual(
            issuesFor(frontmatterOnly, options({ atPublish: true }), VALIDATION_RULES.unsubstituted).length,
            1,
        );
    });

    test('publish time accepts a substituted article', () => {
        const article = cleanArticle();
        const substituted: GeneratedArticle = {
            frontmatter: article.frontmatter,
            body: article.body.replaceAll(
                RAW_BASE_TOKEN,
                'https://raw.githubusercontent.com/o/r/main',
            ),
        };

        assert.deepStrictEqual(
            issuesFor(substituted, options({ atPublish: true }), VALIDATION_RULES.unsubstituted),
            [],
        );
    });
});

// ---------------------------------------------------------------------------
// W_MARKETING and W_READABILITY
// ---------------------------------------------------------------------------

suite('discussionBot/articleValidator — warnings', () => {
    test('W_MARKETING warns about every hype word, and never blocks', () => {
        const body = `${cleanArticle().body}\nThis is revolutionary and effortless.\n`;
        const issues = issuesFor(withBody(cleanArticle(), body), options(), VALIDATION_RULES.marketing);

        assert.strictEqual(issues.length, 1);
        assert.strictEqual(issues[0].severity, 'warning');
        assert.ok(issues[0].message.includes('"revolutionary"'));
        assert.ok(issues[0].message.includes('"effortless"'));
        assert.strictEqual(hasErrors(issues), false);
    });

    test('W_MARKETING recognises the whole hype list', () => {
        for (const word of HYPE_WORDS) {
            const issues = issuesFor(withBody(cleanArticle(), `${cleanArticle().body}\n${word}\n`),
                options(), VALIDATION_RULES.marketing);

            assert.strictEqual(issues.length, 1, `"${word}" must be flagged`);
        }
    });

    test('W_MARKETING is silent on a clean article', () => {
        assert.deepStrictEqual(issuesFor(cleanArticle(), options(), VALIDATION_RULES.marketing), []);
    });

    test('W_READABILITY warns about a paragraph over the limit', () => {
        const paragraph = `${'word '.repeat(MAX_PARAGRAPH_WORDS + 5).trim()}\n`;
        const issues = issuesFor(withBody(cleanArticle(), `${cleanArticle().body}\n${paragraph}`),
            options(), VALIDATION_RULES.readability);

        assert.strictEqual(issues.length, 1);
        assert.strictEqual(issues[0].severity, 'warning');
        assert.ok(issues[0].message.includes(String(MAX_PARAGRAPH_WORDS + 5)));
    });

    test('W_READABILITY ignores lists, headings, images and short paragraphs', () => {
        const long = `${'word '.repeat(MAX_PARAGRAPH_WORDS + 5).trim()}`;
        const body = [
            cleanArticle().body,
            `- ${long}`,
            `## A heading with ${long}`,
            `![alt](https://example.com/a.png) ${long}`,
            `1. ${long}`,
            `> ${long}`,
            `| ${long} |`,
            `${'word '.repeat(MAX_PARAGRAPH_WORDS).trim()}`,
            '',
        ].join('\n\n');

        assert.deepStrictEqual(
            issuesFor(withBody(cleanArticle(), body), options(), VALIDATION_RULES.readability),
            [],
        );
    });

    test('warnings do not block and errors do', () => {
        const article = withBody(cleanArticle(), `${cleanArticle().body}\nrevolutionary\n`);
        const issues = validate(article, options());

        assert.deepStrictEqual(issues.map((issue) => issue.severity), ['warning']);
        assert.strictEqual(hasErrors(issues), false);
        assert.deepStrictEqual(errorsOf(issues), []);
    });
});

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

suite('discussionBot/articleValidator — reporting', () => {
    test('formatIssues says so when there is nothing to report', () => {
        const text = formatIssues([]);

        assert.ok(text.startsWith('### Article validation'));
        assert.ok(text.includes('No issues'));
    });

    test('formatIssues renders a table with every issue', () => {
        const text = formatIssues([
            { rule: VALIDATION_RULES.length, severity: 'error', message: 'too short' },
            { rule: VALIDATION_RULES.marketing, severity: 'warning', message: 'hype' },
        ]);

        assert.ok(text.includes('**1 error, 1 warning**'));
        assert.ok(text.includes('errors block this PR'));
        assert.ok(text.includes('| error | `E_LENGTH` | too short |'));
        assert.ok(text.includes('| warning | `W_MARKETING` | hype |'));
    });

    test('formatIssues pluralises the counts', () => {
        const errors: ValidationIssue[] = [
            { rule: 'E_A', severity: 'error', message: 'a' },
            { rule: 'E_B', severity: 'error', message: 'b' },
        ];

        assert.ok(formatIssues(errors).includes('**2 errors**'));
        assert.ok(formatIssues([{ rule: 'W_A', severity: 'warning', message: 'a' }])
            .includes('**1 warning**.'));
    });

    test('formatIssues escapes a pipe and flattens a newline', () => {
        const text = formatIssues([{ rule: 'E_A', severity: 'error', message: 'a | b\nc' }]);

        assert.ok(text.includes('a \\| b c'));
    });

    test('errorsOf keeps only the blocking issues', () => {
        const issues: ValidationIssue[] = [
            { rule: 'W_A', severity: 'warning', message: 'a' },
            { rule: 'E_A', severity: 'error', message: 'b' },
        ];

        assert.deepStrictEqual(errorsOf(issues).map((issue) => issue.rule), ['E_A']);
        assert.strictEqual(hasErrors(issues), true);
        assert.strictEqual(hasErrors([]), false);
    });

    test('countWords ignores empty tokens', () => {
        assert.strictEqual(countWords('one two  three\n'), 3);
        assert.strictEqual(countWords('   '), 0);
    });

    test('articleTitle returns the H1 text, or undefined', () => {
        assert.strictEqual(articleTitle('# How do you do it?\n\n## Next\n'), 'How do you do it?');
        assert.strictEqual(articleTitle('## Only a section\n'), undefined);
    });

    test('sectionHeadingTexts ignores fenced pseudo-headings', () => {
        const body = '## Real\n\n```sh\n## not a heading\n```\n\n## Also real\n';

        assert.deepStrictEqual(sectionHeadingTexts(body), ['Real', 'Also real']);
    });

    test('the default asset check resolves against the given root', () => {
        // Not injected: this exercises the `fs.existsSync` default with a root that
        // cannot contain the path, which is the error a missing asset produces.
        const issues = validate(cleanArticle(), {
            inventory: inventory(),
            assetRoot: path.join(__dirname, 'definitely-not-here'),
        }).filter((issue) => issue.rule === VALIDATION_RULES.brokenImage);

        assert.strictEqual(issues.length, 1);
    });
});
