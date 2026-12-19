/**
 * test/unit/discussionBot.docAnalyzer.test.ts
 *
 * Phase 1 — the Documentation Analyzer.
 *
 * Three properties matter more than any single extraction:
 *
 *   1. a `##` line inside a fenced code block is **not** a heading;
 *   2. a section's `path#Lx-Ly` anchor is line-accurate, because it is what an
 *      article cites as evidence;
 *   3. a heading on the deny-list ("Known Limitations", "Feedback", …) can never
 *      become article material through any path.
 *
 * The last two suites run the analyzer over the fixtures and over the *real*
 * repository, which is what keeps the catalog honest as the docs change.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as botModule from '../../src/discussionBot/index';
import { loadConfig } from '../../src/discussionBot/config';
import {
    DEFAULT_HEADING_DENY_LIST,
    DEFAULT_USE_CASE_VERBS,
    README_FEATURE_SECTIONS,
    analyzeSources,
    classifySource,
    countFencedCodeBlocks,
    extractReadmeBullets,
    extractUseCases,
    findFeatureForText,
    firstParagraph,
    firstSentence,
    isDeniedHeading,
    linkChangelogFeatures,
    linkSectionRefs,
    mapUserGuideSections,
    matchTokens,
    mergeFeatureLists,
    mergeReadmeFeatures,
    readSources,
    scanChangelog,
    scanCodeBlocks,
    scanHeadings,
    sectionRef,
    sliceSections,
    toPosixPath,
} from '../../src/discussionBot/docAnalyzer';
import type { SourceFile } from '../../src/discussionBot/docAnalyzer';
import type { Feature } from '../../src/discussionBot/types';
import { removeTempDir } from '../helpers/fsCleanup';

// out/test/unit → repository root
const REPO_ROOT = path.resolve(__dirname, '../../..');
const FIXTURE_DIR = path.join(REPO_ROOT, 'test', 'fixtures', 'discussionBot');

function fixture(name: string): string {
    return fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');
}

const USER_GUIDE = fixture('user-guide.md');
const README = fixture('README.md');
const ARCHITECTURE = fixture('architecture.md');
const CHANGELOG = fixture('CHANGELOG.md');

/** The four fixtures, under the paths the real config uses. */
const FIXTURE_FILES: SourceFile[] = [
    { path: 'README.md', content: README },
    { path: 'docs/user-guide.md', content: USER_GUIDE },
    { path: 'docs/architecture.md', content: ARCHITECTURE },
    { path: 'CHANGELOG.md', content: CHANGELOG },
];

function featureById(features: readonly Feature[], id: string): Feature {
    const found = features.find((feature) => feature.id === id);
    assert.ok(found, `expected a feature with id "${id}", got: ${features.map((f) => f.id).join(', ')}`);
    return found;
}

/** A document whose section boundaries are easy to reason about by line number. */
const NUMBERED_DOC = [
    '# Title',          // 1
    '',                 // 2
    '## First',         // 3
    '',                 // 4
    'Body one.',        // 5
    '',                 // 6
    '### Nested',       // 7
    '',                 // 8
    'Nested body.',     // 9
    '',                 // 10
    '## Second',        // 11
    '',                 // 12
    'Body two.',        // 13
    '',                 // 14
].join('\n');

// ---------------------------------------------------------------------------
// scanHeadings
// ---------------------------------------------------------------------------

suite('discussionBot docAnalyzer — scanHeadings', () => {
    test('records level, text and the 1-based line of every ATX heading', () => {
        assert.deepStrictEqual(scanHeadings(NUMBERED_DOC), [
            { level: 1, text: 'Title', line: 1 },
            { level: 2, text: 'First', line: 3 },
            { level: 3, text: 'Nested', line: 7 },
            { level: 2, text: 'Second', line: 11 },
        ]);
    });

    test('ignores a ## line inside a fenced code block', () => {
        const markdown = [
            '## Real',            // 1
            '',
            '```bash',            // 3
            '## not a heading',   // 4
            '```',                // 5
            '## Also real',       // 6
        ].join('\n');

        assert.deepStrictEqual(
            scanHeadings(markdown).map((heading) => heading.text),
            ['Real', 'Also real'],
        );
    });

    test('a ~~~ fence closed by ``` is not closed, so its contents stay hidden', () => {
        const markdown = [
            '## Before',          // 1
            '',
            '~~~text',            // 3
            '```',                // 4 - wrong character, still inside the block
            '## still fenced',    // 5
            '~~~',                // 6
            '## After',           // 7
        ].join('\n');

        assert.deepStrictEqual(
            scanHeadings(markdown).map((heading) => heading.text),
            ['Before', 'After'],
        );
    });

    test('an unterminated fence hides the rest of the document rather than exposing it', () => {
        const markdown = ['## Before', '', '```', '## hidden'].join('\n');
        assert.deepStrictEqual(
            scanHeadings(markdown).map((heading) => heading.text),
            ['Before'],
        );
    });

    test('accepts a longer closing fence and a language tag on the opening one', () => {
        const markdown = ['```ts title="x"', '## hidden', '`````', '## Visible'].join('\n');
        assert.deepStrictEqual(
            scanHeadings(markdown).map((heading) => heading.text),
            ['Visible'],
        );
    });

    test('strips closing hashes, normalises inner whitespace and skips empty headings', () => {
        const markdown = ['##  Spaced   out  ##', '#', '####### seven hashes', '###\tTabbed'].join('\n');
        assert.deepStrictEqual(scanHeadings(markdown), [
            { level: 2, text: 'Spaced out', line: 1 },
            { level: 3, text: 'Tabbed', line: 4 },
        ]);
    });

    test('handles CRLF line endings and a UTF-8 BOM', () => {
        const markdown = '\uFEFF# Title\r\n\r\n## Second\r\n\r\nBody.\r\n';
        assert.deepStrictEqual(scanHeadings(markdown), [
            { level: 1, text: 'Title', line: 1 },
            { level: 2, text: 'Second', line: 3 },
        ]);
    });

    test('returns nothing for prose without headings', () => {
        assert.deepStrictEqual(scanHeadings('just prose\nand more prose\n'), []);
    });
});

// ---------------------------------------------------------------------------
// sliceSections
// ---------------------------------------------------------------------------

suite('discussionBot docAnalyzer — sliceSections', () => {
    test('keeps a subsection inside its parent section and reports the last body line', () => {
        const sections = sliceSections(scanHeadings(NUMBERED_DOC), NUMBERED_DOC);
        assert.deepStrictEqual(sections.map((section) => [section.heading, section.lineStart, section.lineEnd]), [
            ['Title', 1, 13],
            ['First', 3, 9],
            ['Nested', 7, 9],
            ['Second', 11, 13],
        ]);

        const first = sections[1];
        assert.ok(first.body.includes('### Nested'));
        assert.ok(first.body.includes('Nested body.'));
        assert.ok(!first.body.includes('Body two.'));
    });

    test('a section with no body ends on its own heading line', () => {
        const markdown = ['## Empty', '', '## Next', '', 'Body.'].join('\n');
        const sections = sliceSections(scanHeadings(markdown), markdown);
        assert.deepStrictEqual(sections[0], {
            heading: 'Empty',
            level: 2,
            body: '',
            lineStart: 1,
            lineEnd: 1,
        });
    });

    test('the last section runs to the end of the document', () => {
        const sections = sliceSections(scanHeadings(NUMBERED_DOC), NUMBERED_DOC);
        assert.strictEqual(sections[3].body, 'Body two.');
        assert.strictEqual(sections[3].lineEnd, 13);
    });

    test('builds a citable anchor', () => {
        assert.strictEqual(sectionRef('docs/user-guide.md', { lineStart: 691, lineEnd: 748 }), 'docs/user-guide.md#L691-L748');
    });
});

// ---------------------------------------------------------------------------
// Fenced code blocks — counted, never copied
// ---------------------------------------------------------------------------

suite('discussionBot docAnalyzer — fenced code blocks', () => {
    test('reports each block with its language and line span', () => {
        const markdown = [
            '## Section',   // 1
            '',
            '```ts',        // 3
            'const a = 1;', // 4
            '```',          // 5
            '',
            '~~~~',         // 7
            'raw',          // 8
            '~~~~',         // 9
        ].join('\n');

        assert.deepStrictEqual(scanCodeBlocks(markdown), [
            { language: 'ts', lineStart: 3, lineEnd: 5, lineCount: 1 },
            { language: '', lineStart: 7, lineEnd: 9, lineCount: 1 },
        ]);
        assert.strictEqual(countFencedCodeBlocks(markdown), 2);
    });

    test('counts an unterminated block once', () => {
        assert.strictEqual(countFencedCodeBlocks(['```', 'a', 'b'].join('\n')), 1);
        assert.deepStrictEqual(scanCodeBlocks(['```', 'a'].join('\n')), [
            { language: '', lineStart: 1, lineEnd: 2, lineCount: 1 },
        ]);
    });

    test('counts nothing when there is no fence', () => {
        assert.strictEqual(countFencedCodeBlocks('plain prose'), 0);
        assert.deepStrictEqual(scanCodeBlocks(''), []);
    });

    test('a fence line with trailing content does not close the block', () => {
        const markdown = ['```', 'a', '``` not a closing fence', 'b', '```', '## After'].join('\n');

        assert.strictEqual(countFencedCodeBlocks(markdown), 1);
        assert.deepStrictEqual(scanCodeBlocks(markdown), [
            { language: '', lineStart: 1, lineEnd: 5, lineCount: 3 },
        ]);
        assert.deepStrictEqual(scanHeadings(markdown).map((heading) => heading.text), ['After']);
    });

    test('the fixture keeps its fenced ## out of the inventory', () => {
        assert.strictEqual(countFencedCodeBlocks(USER_GUIDE), 1);
        assert.ok(!scanHeadings(USER_GUIDE).some((heading) => heading.text.includes('fence')));
    });
});

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

suite('discussionBot docAnalyzer — text helpers', () => {
    test('firstSentence stops at the first terminator and collapses whitespace', () => {
        assert.strictEqual(firstSentence('One.  Two.\nThree.'), 'One.');
        assert.strictEqual(firstSentence('A question? And more'), 'A question?');
        assert.strictEqual(firstSentence('No terminator at all'), 'No terminator at all');
        assert.strictEqual(firstSentence('   \n\n  '), '');
    });

    test('firstParagraph skips headings, tables, callouts, lists and rules', () => {
        const body = [
            '### Nested heading',
            '',
            '> **Beta:** a callout',
            '| a | b |',
            '- a bullet',
            '1. a step',
            '---',
            'Real prose starts here. And continues.',
            '',
            'Second paragraph is ignored.',
        ].join('\n');

        assert.strictEqual(firstParagraph(body), 'Real prose starts here. And continues.');
        assert.strictEqual(firstParagraph(''), '');
        assert.strictEqual(firstParagraph('1. only a step\n2. another'), '');
        assert.strictEqual(firstSentence(firstParagraph(body)), 'Real prose starts here.');
    });

    test('matchTokens folds accents, punctuation and case', () => {
        assert.deepStrictEqual(matchTokens('MCP Server & AI-Intégrations'), ['mcp', 'server', 'ai', 'integrations']);
        assert.deepStrictEqual(matchTokens('---'), []);
    });

    test('toPosixPath normalises Windows separators', () => {
        assert.strictEqual(toPosixPath('docs\\user-guide.md'), 'docs/user-guide.md');
        assert.strictEqual(toPosixPath('docs/user-guide.md'), 'docs/user-guide.md');
    });

    test('classifySource decides by basename alone', () => {
        assert.strictEqual(classifySource('README.md'), 'readme');
        assert.strictEqual(classifySource('readme.md'), 'readme');
        assert.strictEqual(classifySource('CHANGELOG.md'), 'changelog');
        assert.strictEqual(classifySource('docs/user-guide.md'), 'primary');
        assert.strictEqual(classifySource('docs\\architecture.md'), 'reference');
        assert.strictEqual(classifySource('NOTES.md'), 'reference');
    });

    test('isDeniedHeading is case- and punctuation-insensitive', () => {
        assert.deepStrictEqual([...DEFAULT_HEADING_DENY_LIST].length, 4);
        assert.strictEqual(isDeniedHeading('Known Limitations'), true);
        assert.strictEqual(isDeniedHeading('known  limitations!'), true);
        assert.strictEqual(isDeniedHeading('Table of Contents'), true);
        assert.strictEqual(isDeniedHeading('Troubleshooting'), true);
        assert.strictEqual(isDeniedHeading('Search'), false);
        assert.strictEqual(isDeniedHeading('', DEFAULT_HEADING_DENY_LIST), false);
        assert.strictEqual(isDeniedHeading('Anything', []), false);
    });

    test('the barrel re-exports the analyzer', () => {
        assert.strictEqual(botModule.analyzeSources, analyzeSources);
        assert.strictEqual(botModule.readSources, readSources);
    });
});

// ---------------------------------------------------------------------------
// Use cases
// ---------------------------------------------------------------------------

suite('discussionBot docAnalyzer — extractUseCases', () => {
    test('keeps only bullets that start with a verb, de-duplicated', () => {
        const body = [
            'Prose is not a use case.',
            '- Search by meaning',
            '- **Export** the matches',
            '* Search by meaning',
            '+ **Exact duplicates** collapse into one row',
            '1. Numbered lists are not use cases',
        ].join('\n');

        assert.deepStrictEqual(extractUseCases(body), [
            'Search by meaning',
            'Export the matches',
        ]);
    });

    test('strips links, ticks and emphasis from the extracted text', () => {
        const body = '- Find the `session` for [this file](../src/x.ts)';
        assert.deepStrictEqual(extractUseCases(body), ['Find the session for this file']);
    });

    test('drops an inline image from the extracted text', () => {
        assert.deepStrictEqual(
            extractUseCases('- Search ![demo](images/demo.gif) every session'),
            ['Search every session'],
        );
    });

    test('honours a custom verb list and an empty one', () => {
        const body = '- Water the plants\n- Search everything';
        assert.deepStrictEqual(extractUseCases(body, ['water']), ['Water the plants']);
        assert.deepStrictEqual(extractUseCases(body, []), []);
        assert.deepStrictEqual(DEFAULT_USE_CASE_VERBS.includes('search'), true);
    });

    test('a question mark or an empty body yields nothing', () => {
        assert.deepStrictEqual(extractUseCases(''), []);
        assert.deepStrictEqual(extractUseCases('-    '), []);
        assert.deepStrictEqual(extractUseCases('- searching is not `search`'), []);
    });

    test('does not match a verb that is only a prefix of a longer word', () => {
        assert.deepStrictEqual(extractUseCases('- Findings are listed below'), []);
    });
});

// ---------------------------------------------------------------------------
// Primary source mapper
// ---------------------------------------------------------------------------

suite('discussionBot docAnalyzer — mapUserGuideSections', () => {
    const sections = sliceSections(scanHeadings(USER_GUIDE), USER_GUIDE);
    const features = mapUserGuideSections('docs/user-guide.md', sections);

    test('creates one feature per ## heading and drops the denied ones', () => {
        assert.deepStrictEqual(features.map((feature) => feature.id), [
            'search',
            'knowledge-base',
            'empty-section',
            'cloud-sync-opt-in',
        ]);
        for (const denied of ['known-limitations', 'feedback', 'troubleshooting', 'table-of-contents']) {
            assert.strictEqual(features.some((feature) => feature.id === denied), false, denied);
        }
    });

    test('keeps the heading text as the name and slugs the id', () => {
        assert.strictEqual(featureById(features, 'cloud-sync-opt-in').name, 'Cloud Sync (Opt-In)');
        assert.strictEqual(featureById(features, 'search').name, 'Search');
    });

    test('describes a feature with the first sentence of its body', () => {
        assert.strictEqual(
            featureById(features, 'search').description,
            'Two search modes let you find past sessions.',
        );
        assert.strictEqual(featureById(features, 'empty-section').description, '');
    });

    test('anchors the section, and merges a second heading that slugs the same', () => {
        assert.deepStrictEqual(featureById(features, 'search').sectionRefs, [
            'docs/user-guide.md#L10-L28',
            'docs/user-guide.md#L42-L44',
        ]);
    });

    test('collects verb bullets, ignoring numbered list items', () => {
        assert.deepStrictEqual(featureById(features, 'search').useCases, [
            'Search by meaning across every session',
            'Export the matches to Markdown',
        ]);
        assert.deepStrictEqual(featureById(features, 'cloud-sync-opt-in').useCases, []);
    });

    test('only the requested level becomes a feature', () => {
        const levelThree = mapUserGuideSections('docs/user-guide.md', sections, { level: 3 });
        assert.deepStrictEqual(levelThree.map((feature) => feature.id), ['full-text-search']);
    });

    test('honours a custom deny-list and a custom verb list', () => {
        const custom = mapUserGuideSections('docs/user-guide.md', sections, {
            denyList: ['Search'],
        });
        assert.strictEqual(custom.some((feature) => feature.id === 'search'), false);

        const noVerbs = mapUserGuideSections('docs/user-guide.md', sections, { useCaseVerbs: [] });
        assert.deepStrictEqual(noVerbs.every((feature) => feature.useCases.length === 0), true);
    });

    test('strips a numbered heading prefix from the name', () => {
        const markdown = ['## 1. Tech Stack', '', 'Node.'].join('\n');
        const mapped = mapUserGuideSections('docs/user-guide.md', sliceSections(scanHeadings(markdown), markdown));
        assert.deepStrictEqual(mapped, [{
            id: 'tech-stack',
            name: 'Tech Stack',
            description: 'Node.',
            sectionRefs: ['docs/user-guide.md#L1-L3'],
            useCases: [],
        }]);
    });
});

// ---------------------------------------------------------------------------
// README capability bullets
// ---------------------------------------------------------------------------

suite('discussionBot docAnalyzer — README bullets', () => {
    const bullets = extractReadmeBullets(README);

    test('reads only the bullets of the feature sections', () => {
        assert.deepStrictEqual(bullets.map((bullet) => [bullet.label, bullet.line]), [
            ['Search', 13],
            ['Prompt Library', 14],
            ['Semantic search', 15],
            ['Timeline', 23],
        ]);
        assert.deepStrictEqual(README_FEATURE_SECTIONS, ['What you get', 'Feature tour']);
    });

    test('splits the label from the sentence for every separator form', () => {
        const markdown = [
            '## What you get',
            '### Sub',
            '- **Em dash** — one',
            '- **En dash** – two',
            '- **Hyphen** - three',
            '- **Colon**: four',
        ].join('\n');

        assert.deepStrictEqual(extractReadmeBullets(markdown), [
            { label: 'Em dash', text: 'one', line: 3 },
            { label: 'En dash', text: 'two', line: 4 },
            { label: 'Hyphen', text: 'three', line: 5 },
            { label: 'Colon', text: 'four', line: 6 },
        ]);
    });

    test('honours a custom section list and ignores an unlabelled bullet', () => {
        const markdown = ['## Install', '- **Step** — do it', '- plain bullet'].join('\n');
        assert.deepStrictEqual(extractReadmeBullets(markdown), []);
        assert.deepStrictEqual(extractReadmeBullets(markdown, ['Install']), [
            { label: 'Step', text: 'do it', line: 2 },
        ]);
    });

    test('merges a bullet whose label matches an existing feature name', () => {
        const base: Feature[] = [
            { id: 'search', name: 'Search', description: '', sectionRefs: ['docs/user-guide.md#L10-L28'], useCases: [] },
        ];
        const merged = mergeReadmeFeatures(base, 'README.md', bullets);

        assert.deepStrictEqual(merged.map((feature) => feature.id), [
            'search',
            'prompt-library',
            'semantic-search',
            'timeline',
        ]);
        assert.deepStrictEqual(featureById(merged, 'search').sectionRefs, [
            'docs/user-guide.md#L10-L28',
            'README.md#L13',
        ]);
        assert.strictEqual(featureById(merged, 'semantic-search').description, 'Semantic search finds sessions by meaning');
    });

    test('falls back to the slug when only the id matches', () => {
        const base: Feature[] = [
            { id: 'rest-api', name: 'REST API (v1)', description: '', sectionRefs: [], useCases: [] },
        ];
        const merged = mergeReadmeFeatures(base, 'README.md', [
            { label: 'REST API', text: 'over loopback', line: 7 },
        ]);

        assert.deepStrictEqual(merged, [{
            id: 'rest-api',
            name: 'REST API (v1)',
            description: '',
            sectionRefs: ['README.md#L7'],
            useCases: [],
        }]);
    });

    test('a created feature keeps the bullet text as its description', () => {
        const merged = mergeReadmeFeatures([], 'README.md', bullets);
        assert.deepStrictEqual(merged.map((feature) => feature.id), ['search', 'prompt-library', 'semantic-search', 'timeline']);
        assert.deepStrictEqual(featureById(merged, 'search'), {
            id: 'search',
            name: 'Search',
            description: 'Search full-text search with ranked snippets',
            sectionRefs: ['README.md#L13'],
            useCases: [],
        });
    });
});

// ---------------------------------------------------------------------------
// Reference documents, changelog, list merging
// ---------------------------------------------------------------------------

suite('discussionBot docAnalyzer — reference documents and the changelog', () => {
    const search: Feature = {
        id: 'search',
        name: 'Search',
        description: '',
        sectionRefs: ['docs/user-guide.md#L10-L28'],
        useCases: [],
    };

    test('findFeatureForText prefers an exact name match, then the longest overlap', () => {
        const features: Feature[] = [
            search,
            { ...search, id: 'full-text-search', name: 'Full-text search' },
            { ...search, id: 'knowledge-base', name: 'Knowledge Base' },
        ];

        assert.strictEqual(findFeatureForText(features, 'Search')?.id, 'search');
        assert.strictEqual(findFeatureForText(features, 'Search Engine')?.id, 'search');
        assert.strictEqual(findFeatureForText(features, 'Knowledge Base')?.id, 'knowledge-base');
        assert.strictEqual(findFeatureForText(features, 'Licensing'), undefined);
        assert.strictEqual(findFeatureForText(features, '  '), undefined);
        assert.strictEqual(findFeatureForText([{ ...search, name: '...' }], 'Search'), undefined);
    });

    test('findFeatureForText breaks a tie on the id, never on list order', () => {
        const features: Feature[] = [
            { ...search, id: 'b-search', name: 'Search' },
            { ...search, id: 'a-search', name: 'Search' },
        ];
        assert.strictEqual(findFeatureForText(features, 'Search')?.id, 'a-search');
        assert.strictEqual(findFeatureForText([...features].reverse(), 'Search')?.id, 'a-search');
    });

    test('a reference document only adds refs — it never creates a feature', () => {
        const sections = sliceSections(scanHeadings(ARCHITECTURE), ARCHITECTURE);
        const linked = linkSectionRefs([search], 'docs/architecture.md', sections);

        assert.strictEqual(linked.length, 1);
        assert.deepStrictEqual(linked[0].sectionRefs, [
            'docs/user-guide.md#L10-L28',
            'docs/architecture.md#L7-L13',
        ]);
        assert.deepStrictEqual(search.sectionRefs, ['docs/user-guide.md#L10-L28'], 'input must not be mutated');
    });

    test('a reference heading at an unlisted level is skipped', () => {
        const markdown = ['## Search', '', 'Body.', '', '## Other', '', '#### Search'].join('\n');
        const linked = linkSectionRefs([search], 'docs/architecture.md', sliceSections(scanHeadings(markdown), markdown));
        assert.deepStrictEqual(linked[0].sectionRefs, ['docs/user-guide.md#L10-L28', 'docs/architecture.md#L1-L3']);
    });

    test('scanChangelog reports every ### block with its anchor', () => {
        assert.deepStrictEqual(scanChangelog(CHANGELOG), [
            { headline: 'Search — results are ranked by meaning now', line: 5, lineEnd: 7, sectionRef: 'CHANGELOG.md#L5-L7' },
            { headline: 'Guards (rename tracking)', line: 9, lineEnd: 11, sectionRef: 'CHANGELOG.md#L9-L11' },
            { headline: 'Knowledge Base — labels merged on a second pass', line: 15, lineEnd: 17, sectionRef: 'CHANGELOG.md#L15-L17' },
        ]);
        assert.deepStrictEqual(scanChangelog(CHANGELOG, 'docs/CHANGELOG.md')[0].sectionRef, 'docs/CHANGELOG.md#L5-L7');
    });

    test('links a changelog block by its area and skips free-form titles', () => {
        const knowledgeBase: Feature = { ...search, id: 'knowledge-base', name: 'Knowledge Base' };
        const linked = linkChangelogFeatures([search, knowledgeBase], scanChangelog(CHANGELOG));

        assert.deepStrictEqual(linked[0].sectionRefs, ['docs/user-guide.md#L10-L28', 'CHANGELOG.md#L5-L7']);
        assert.deepStrictEqual(linked[1].sectionRefs, ['docs/user-guide.md#L10-L28', 'CHANGELOG.md#L15-L17']);
    });

    test('mergeFeatureLists merges by id and keeps first-seen order', () => {
        const merged = mergeFeatureLists([search], [
            { ...search, description: 'from the README', sectionRefs: ['README.md#L13'], useCases: ['Find it'] },
            { ...search, id: 'timeline', name: 'Timeline', sectionRefs: ['README.md#L23'] },
        ]);

        assert.deepStrictEqual(merged.map((feature) => feature.id), ['search', 'timeline']);
        assert.deepStrictEqual(merged[0].sectionRefs, ['docs/user-guide.md#L10-L28', 'README.md#L13']);
        assert.deepStrictEqual(merged[0].useCases, ['Find it']);
        assert.strictEqual(merged[0].description, 'from the README');
        assert.deepStrictEqual(search.sectionRefs, ['docs/user-guide.md#L10-L28'], 'input must not be mutated');
    });

    test('mergeFeatureLists keeps the first description when both are set', () => {
        const merged = mergeFeatureLists(
            [{ ...search, description: 'first' }],
            [{ ...search, description: 'second' }],
        );
        assert.strictEqual(merged[0].description, 'first');
        assert.deepStrictEqual(merged[0].sectionRefs, ['docs/user-guide.md#L10-L28']);
    });
});

// ---------------------------------------------------------------------------
// readSources
// ---------------------------------------------------------------------------

suite('discussionBot docAnalyzer — readSources', () => {
    let rootDir: string | undefined;

    setup(() => {
        rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-doc-analyzer-'));
        fs.mkdirSync(path.join(rootDir, 'docs'), { recursive: true });
        fs.writeFileSync(path.join(rootDir, 'docs', 'user-guide.md'), '## Search\n\nBody.\n', 'utf8');
        fs.writeFileSync(path.join(rootDir, 'README.md'), '# Readme\n', 'utf8');
    });

    teardown(() => {
        removeTempDir(rootDir);
        rootDir = undefined;
    });

    test('reads the listed sources and reports them POSIX-style', () => {
        const result = readSources(rootDir as string, ['README.md', 'docs/user-guide.md']);

        assert.deepStrictEqual(result.warnings, []);
        assert.deepStrictEqual(result.files.map((file) => file.path), ['README.md', 'docs/user-guide.md']);
        assert.strictEqual(result.files[1].content, '## Search\n\nBody.\n');
    });

    test('a missing source is a warning, never a throw', () => {
        const result = readSources(rootDir as string, ['docs/user-guide.md', 'docs/missing.md']);

        assert.deepStrictEqual(result.files.map((file) => file.path), ['docs/user-guide.md']);
        assert.strictEqual(result.warnings.length, 1);
        assert.strictEqual(result.warnings[0].source, 'docs/missing.md');
        assert.ok(result.warnings[0].message.includes('not found'));
    });

    test('reads a duplicate path once and normalises a Windows-separated one', () => {
        const result = readSources(rootDir as string, ['docs/user-guide.md', 'docs\\user-guide.md', 'docs/user-guide.md']);
        assert.deepStrictEqual(result.files.map((file) => file.path), ['docs/user-guide.md']);
        assert.deepStrictEqual(result.warnings, []);
    });

    test('a path that cannot be read reports the failure instead of throwing', () => {
        const result = readSources(rootDir as string, ['docs']);

        assert.deepStrictEqual(result.files, []);
        assert.strictEqual(result.warnings.length, 1);
        assert.ok(result.warnings[0].message.startsWith('cannot be read ('));
    });

    test('no sources is an empty result', () => {
        assert.deepStrictEqual(readSources(rootDir as string, []), { files: [], warnings: [] });
    });
});

// ---------------------------------------------------------------------------
// analyzeSources — composition
// ---------------------------------------------------------------------------

suite('discussionBot docAnalyzer — analyzeSources', () => {
    const inventory = analyzeSources(FIXTURE_FILES);

    test('composes the four source kinds in a fixed order', () => {
        assert.deepStrictEqual(inventory.features.map((feature) => feature.id), [
            'search',
            'knowledge-base',
            'empty-section',
            'cloud-sync-opt-in',
            'prompt-library',
            'semantic-search',
            'timeline',
        ]);
        assert.deepStrictEqual(inventory.warnings, []);
    });

    test('every source kind contributed a ref to the feature it describes', () => {
        assert.deepStrictEqual(featureById(inventory.features, 'search').sectionRefs, [
            'docs/user-guide.md#L10-L28',
            'docs/user-guide.md#L42-L44',
            'docs/architecture.md#L7-L13',
            'README.md#L13',
            'CHANGELOG.md#L5-L7',
        ]);
        assert.deepStrictEqual(featureById(inventory.features, 'knowledge-base').sectionRefs, [
            'docs/user-guide.md#L30-L34',
            'CHANGELOG.md#L15-L17',
        ]);
        assert.deepStrictEqual(featureById(inventory.features, 'timeline').sectionRefs, ['README.md#L23']);
    });

    test('the inventory does not depend on the order of the sources list', () => {
        assert.deepStrictEqual(analyzeSources([...FIXTURE_FILES].reverse()), inventory);
    });

    test('is deterministic across runs', () => {
        assert.deepStrictEqual(analyzeSources(FIXTURE_FILES), inventory);
    });

    test('no denied heading survives into the inventory', () => {
        for (const id of ['known-limitations', 'feedback', 'troubleshooting', 'table-of-contents']) {
            assert.strictEqual(inventory.features.some((feature) => feature.id === id), false, id);
        }
    });

    test('an empty source list yields an empty inventory without throwing', () => {
        assert.deepStrictEqual(analyzeSources([]), { features: [], warnings: [] });
    });

    test('a primary source without ## headings warns and extracts nothing', () => {
        const result = analyzeSources([
            { path: 'docs/user-guide.md', content: '# Title\n\n### Only a sub-heading\n\nBody.\n' },
        ]);

        assert.deepStrictEqual(result.features, []);
        assert.strictEqual(result.warnings.length, 1);
        assert.strictEqual(result.warnings[0].source, 'docs/user-guide.md');
        assert.ok(result.warnings[0].message.includes('no "##" headings'));
    });

    test('honours custom deny-list and verb lists', () => {
        const custom = analyzeSources(FIXTURE_FILES, {
            denyList: ['Search', 'Knowledge Base'],
            useCaseVerbs: [],
        });

        assert.strictEqual(
            custom.features.some((feature) => feature.sectionRefs.some((ref) => ref.startsWith('docs/user-guide.md#L10'))),
            false,
        );
        assert.strictEqual(custom.features.every((feature) => feature.useCases.length === 0), true);
    });

    test('a source list with no primary document warns instead of failing silently', () => {
        // Phase 8, found by running the pipeline against a second repository: a
        // repository whose main document is called `DOCS.md` has no `primary` source,
        // so every other file can only annotate features that do not exist — and the
        // inventory came back empty with no warning at all. Silence there is a trap,
        // because discovery then ranks a catalog against nothing.
        const result = analyzeSources([
            { path: 'DOCS.md', content: '# Docs\n\n## Widget Sync\n\nKeeps widgets aligned.\n' },
            { path: 'NEWS.md', content: '# News\n\n### Widget sync — first release\n' },
        ]);

        assert.deepStrictEqual(result.features, [], 'a non-primary document defines no features');
        assert.strictEqual(result.warnings.length, 1);
        assert.strictEqual(result.warnings[0].source, 'user-guide.md');
        assert.ok(
            result.warnings[0].message.includes('no source is named "user-guide.md"'),
            result.warnings[0].message,
        );
    });
});

// ---------------------------------------------------------------------------
// The real repository — this is what keeps the committed catalog honest
// ---------------------------------------------------------------------------

suite('discussionBot docAnalyzer — the real repository', () => {
    const config = loadConfig(REPO_ROOT);
    const read = readSources(REPO_ROOT, config.sources);
    const inventory = analyzeSources(read.files);

    test('every source listed in .github/discussion-bot.yml exists', () => {
        assert.deepStrictEqual(read.warnings, []);
        assert.ok(read.files.length >= 3, `expected several sources, got ${read.files.length}`);
    });

    test('extracts at least 20 features with unique ids', () => {
        assert.ok(inventory.features.length >= 20, `expected >= 20 features, got ${inventory.features.length}`);
        const ids = inventory.features.map((feature) => feature.id);
        assert.strictEqual(new Set(ids).size, ids.length);
    });

    test('the user-guide sections the work plan names are addressable', () => {
        for (const id of ['search', 'knowledge-base', 'mcp-server-ai-integrations', 'rest-api', 'prompt-library']) {
            assert.ok(featureById(inventory.features, id), id);
        }

        // The anchor is compared against the line the heading actually sits on
        // instead of a hard-coded `#L691`. The catalog has to stay honest while
        // the guide grows, and a literal line number turns every paragraph added
        // above `## Search` into a red CI run — the guide gained 19 lines in
        // 1.8.3 and this assertion failed with nothing about the bot broken.
        // What must not rot is the *link*: `search` has to cite the `## Search`
        // heading itself, not merely some line of the file.
        const guide = read.files.find((file) => file.path === 'docs/user-guide.md');
        assert.ok(guide, 'docs/user-guide.md must be a configured source');
        const searchHeading = scanHeadings(guide.content)
            .find((heading) => heading.level === 2 && heading.text === 'Search');
        assert.ok(searchHeading, 'the guide must still document "## Search"');

        const searchRefs = featureById(inventory.features, 'search').sectionRefs;
        const expectedRef = `docs/user-guide.md#L${searchHeading.line}-`;
        assert.ok(
            searchRefs.some((ref) => ref.startsWith(expectedRef)),
            `Search should cite its user-guide section (expected ${expectedRef}…, got ${searchRefs.join(', ')})`,
        );
    });

    test('every user-guide anchor starts on the "##" heading it claims', () => {
        // The anchor is the article's evidence, so the line arithmetic is part of
        // the contract (`test/unit` asserts it directly at the top of this file).
        // This run re-derives it from the committed guide, which catches an
        // off-by-one in `sliceSections` without pinning a line number that any
        // edit above the heading would invalidate.
        const guide = read.files.find((file) => file.path === 'docs/user-guide.md');
        assert.ok(guide, 'docs/user-guide.md must be a configured source');
        const lines = guide.content.split('\n');

        for (const feature of inventory.features) {
            for (const ref of feature.sectionRefs) {
                if (!ref.startsWith('docs/user-guide.md#L')) { continue; }
                const match = /#L(\d+)-L(\d+)$/.exec(ref);
                assert.ok(match, `${feature.id}: "${ref}" is not a path#Lx-Ly anchor`);
                const lineStart = Number(match[1]);
                const lineEnd = Number(match[2]);

                assert.ok(
                    (lines[lineStart - 1] ?? '').startsWith('## '),
                    `${feature.id}: "${ref}" does not start on a "##" heading`,
                );
                assert.ok(lineEnd >= lineStart, `${feature.id}: "${ref}" ends before it starts`);
                assert.ok(lineEnd <= lines.length, `${feature.id}: "${ref}" runs past the end of the guide`);
            }
        }
    });

    test('denied sections never reach the inventory', () => {
        assert.strictEqual(inventory.features.some((feature) => feature.id === 'known-limitations'), false);
        assert.strictEqual(inventory.features.some((feature) => feature.id === 'feedback'), false);
    });

    test('every feature carries at least one anchor from a configured source', () => {
        const sourcePaths = new Set(read.files.map((file) => file.path));
        for (const feature of inventory.features) {
            assert.ok(feature.sectionRefs.length > 0, feature.id);
            for (const ref of feature.sectionRefs) {
                assert.ok(
                    sourcePaths.has(ref.split('#')[0]),
                    `${feature.id}: "${ref}" is not a configured source`,
                );
            }
        }
    });

    test('every feature a catalog topic names exists in the documentation', () => {
        const ids = new Set(inventory.features.map((feature) => feature.id));
        const missing = config.topics.catalog
            .map((entry) => entry.feature)
            .filter((feature) => !ids.has(feature));

        assert.deepStrictEqual(missing, [], `catalog entries reference undocumented features: ${missing.join(', ')}`);
    });
});








