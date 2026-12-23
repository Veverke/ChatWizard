/**
 * test/unit/sessionEntities.test.ts
 *
 * Unit tests for the entity dropdown model behind the session reader's
 * Entities row: an entity-type dropdown (sorted alphabetically) and a
 * value dropdown that lists the entities of the selected type (also sorted).
 * Semantic `[type] value` entities are split into one type per sub-type and
 * their `[type]` marker is stripped from the values shown/searched.
 */

import * as assert from 'assert';
import {
    buildEntityTypeGroups,
    buildPullRequestGroup,
    buildPullRequestSearchTerms,
    compareAlphabetically,
    entityValueOccursInText,
    normalizeEntityValues,
    parseSemanticValue,
    PULL_REQUEST_GROUP_KEY,
    PULL_REQUEST_GROUP_LABEL,
    semanticTypeLabel,
} from '../../src/views/sessionEntities';
import { SessionWebviewPanel } from '../../src/views/sessionWebviewPanel';
import type { ExtractedEntities } from '../../src/types/index';

function entities(overrides?: Partial<ExtractedEntities>): ExtractedEntities {
    return {
        filePaths: [],
        functionNames: [],
        errors: [],
        decisions: [],
        ...overrides,
    };
}

suite('sessionEntities – entity dropdown model', () => {
    suite('normalizeEntityValues', () => {
        test('returns an empty array for missing or empty input', () => {
            assert.deepStrictEqual(normalizeEntityValues(undefined), []);
            assert.deepStrictEqual(normalizeEntityValues(null), []);
            assert.deepStrictEqual(normalizeEntityValues([]), []);
        });

        test('sorts values alphabetically, case-insensitively', () => {
            assert.deepStrictEqual(
                normalizeEntityValues(['zeta.ts', 'Alpha.ts', 'beta.ts']),
                ['Alpha.ts', 'beta.ts', 'zeta.ts']
            );
        });

        test('trims values and drops blanks', () => {
            assert.deepStrictEqual(
                normalizeEntityValues(['  b.ts ', '', '   ', 'a.ts']),
                ['a.ts', 'b.ts']
            );
        });

        test('de-duplicates case-insensitively, keeping the first spelling', () => {
            assert.deepStrictEqual(normalizeEntityValues(['Foo()', 'foo()', 'FOO()']), ['Foo()']);
        });
    });

    suite('compareAlphabetically', () => {
        test('compares case-insensitively', () => {
            assert.ok(compareAlphabetically('alpha', 'Beta') < 0);
            assert.ok(compareAlphabetically('Beta', 'alpha') > 0);
        });

        test('returns 0 for equal values', () => {
            assert.strictEqual(compareAlphabetically('Files', 'Files'), 0);
        });
    });

    suite('parseSemanticValue', () => {
        test('splits a leading [type] marker from the value', () => {
            assert.deepStrictEqual(parseSemanticValue('[tool] Docker'), { type: 'tool', value: 'Docker' });
        });

        test('is case-insensitive and trims surrounding whitespace', () => {
            assert.deepStrictEqual(parseSemanticValue('  [TOOL]   Docker  '), { type: 'tool', value: 'Docker' });
        });

        test('returns unprefixed values untouched', () => {
            assert.deepStrictEqual(parseSemanticValue('OAuth 2.0'), { type: null, value: 'OAuth 2.0' });
        });

        test('supports multi-word types', () => {
            assert.deepStrictEqual(parseSemanticValue('[build system] Nx'), { type: 'build system', value: 'Nx' });
        });
    });

    suite('semanticTypeLabel', () => {
        test('maps the LLM sub-types to plural labels', () => {
            assert.strictEqual(semanticTypeLabel('framework'), 'Frameworks');
            assert.strictEqual(semanticTypeLabel('api'), 'APIs');
            assert.strictEqual(semanticTypeLabel('concept'), 'Concepts');
            assert.strictEqual(semanticTypeLabel('tool'), 'Tools');
            assert.strictEqual(semanticTypeLabel('language'), 'Languages');
        });

        test('accepts already-plural markers', () => {
            assert.strictEqual(semanticTypeLabel('tools'), 'Tools');
            assert.strictEqual(semanticTypeLabel('apis'), 'APIs');
        });

        test('pluralizes unknown types and title-cases them', () => {
            assert.strictEqual(semanticTypeLabel('database'), 'Databases');
            assert.strictEqual(semanticTypeLabel('library'), 'Libraries');
        });

        test('falls back to Concepts without a marker', () => {
            assert.strictEqual(semanticTypeLabel(null), 'Concepts');
            assert.strictEqual(semanticTypeLabel(undefined), 'Concepts');
            assert.strictEqual(semanticTypeLabel(''), 'Concepts');
        });
    });

    suite('entityValueOccursInText', () => {
        test('matches a value only when it stands alone', () => {
            assert.strictEqual(entityValueOccursInText('Go', 'run `go build` first'), true);
            assert.strictEqual(entityValueOccursInText('Go', 'I am going to mongo'), false);
            assert.strictEqual(entityValueOccursInText('TypeScript', 'TypeScript-based tooling'), true);
        });

        test('handles values whose ends are not word characters', () => {
            assert.strictEqual(entityValueOccursInText('C#', 'the C# project'), true);
            assert.strictEqual(entityValueOccursInText('C++', 'C++ is used'), true);
            assert.strictEqual(entityValueOccursInText('.NET', 'on .NET 8'), true);
            assert.strictEqual(entityValueOccursInText('#12', 'see PR #12.'), true);
            assert.strictEqual(entityValueOccursInText('#12', 'see PR #123.'), false);
        });

        test('is case-insensitive and ignores empty inputs', () => {
            assert.strictEqual(entityValueOccursInText('react', 'React powers it'), true);
            assert.strictEqual(entityValueOccursInText('', 'anything'), false);
            assert.strictEqual(entityValueOccursInText('React', ''), false);
        });
    });

    suite('buildEntityTypeGroups', () => {
        test('returns no groups when there are no entities', () => {
            assert.deepStrictEqual(buildEntityTypeGroups(undefined), []);
            assert.deepStrictEqual(buildEntityTypeGroups(null), []);
            assert.deepStrictEqual(buildEntityTypeGroups(entities()), []);
        });

        test('sorts entity types alphabetically by label', () => {
            const groups = buildEntityTypeGroups(entities({
                filePaths: ['b.ts'],
                functionNames: ['fn'],
                errors: ['TypeError'],
                decisions: ['we chose X'],
                uris: ['https://example.com'],
                semantic: ['GraphQL'],
            }));
            assert.deepStrictEqual(
                groups.map(g => g.label),
                ['Concepts', 'Decisions', 'Errors', 'Files', 'Functions', 'Uris']
            );
        });

        test('maps each label back to its ExtractedEntities field', () => {
            const groups = buildEntityTypeGroups(entities({
                semantic: ['GraphQL'],
                filePaths: ['src/a.ts'],
            }));
            assert.deepStrictEqual(groups.map(g => g.key), ['semantic:concept', 'filePaths']);
        });

        test('only includes entity types that have values', () => {
            const groups = buildEntityTypeGroups(entities({ filePaths: ['a.ts'] }));
            assert.strictEqual(groups.length, 1);
            assert.strictEqual(groups[0].label, 'Files');
        });

        test('gives URIs their own type, with sorted values', () => {
            const groups = buildEntityTypeGroups(entities({
                uris: ['https://b.example/docs', 'http://a.example'],
            }));
            assert.strictEqual(groups.length, 1);
            assert.strictEqual(groups[0].label, 'Uris');
            assert.strictEqual(groups[0].key, 'uris');
            assert.deepStrictEqual(groups[0].items, ['http://a.example', 'https://b.example/docs']);
        });

        test('sorts the values inside each type alphabetically', () => {
            const groups = buildEntityTypeGroups(entities({
                filePaths: ['src/zeta.ts', 'src/Alpha.ts', 'package.json'],
            }));
            assert.deepStrictEqual(groups[0].items, ['package.json', 'src/Alpha.ts', 'src/zeta.ts']);
        });

        test('includes the Concepts group when the LLM pass added semantic entities', () => {
            const groups = buildEntityTypeGroups(entities({ semantic: ['React', 'ASP.NET'] }));
            assert.strictEqual(groups.length, 1);
            assert.strictEqual(groups[0].label, 'Concepts');
            assert.deepStrictEqual(groups[0].items, ['ASP.NET', 'React']);
        });

        test('splits `[type] value` entities into one group per sub-type', () => {
            const groups = buildEntityTypeGroups(entities({
                semantic: [
                    '[framework] React',
                    '[api] REST /api/users',
                    '[concept] event sourcing',
                    '[tool] Docker',
                    '[language] TypeScript',
                ],
            }));
            assert.deepStrictEqual(
                groups.map(g => g.label),
                ['APIs', 'Concepts', 'Frameworks', 'Languages', 'Tools']
            );
        });

        test('strips the `[type]` marker from the dropdown values', () => {
            const groups = buildEntityTypeGroups(entities({
                semantic: ['[concept] xxxx', '[tool] yyyy', '[language] zzzz'],
            }));
            const byLabel = new Map(groups.map(g => [g.label, g.items]));

            assert.deepStrictEqual(byLabel.get('Concepts'), ['xxxx']);
            assert.deepStrictEqual(byLabel.get('Tools'), ['yyyy']);
            assert.deepStrictEqual(byLabel.get('Languages'), ['zzzz']);
            for (const group of groups) {
                for (const item of group.items) {
                    assert.ok(!item.startsWith('['), `value must not carry its [type] marker: ${item}`);
                }
            }
        });

        test('sorts sub-type labels and their values alphabetically', () => {
            const groups = buildEntityTypeGroups(entities({
                semantic: [
                    '[language] TypeScript',
                    '[language] C#',
                    '[tool] Webpack',
                    '[tool] Docker',
                ],
            }));
            assert.deepStrictEqual(groups.map(g => g.label), ['Languages', 'Tools']);
            assert.deepStrictEqual(groups[0].items, ['C#', 'TypeScript']);
            assert.deepStrictEqual(groups[1].items, ['Docker', 'Webpack']);
        });

        test('merges values that differ only by their `[type]` marker', () => {
            const groups = buildEntityTypeGroups(entities({ semantic: ['[concept] React', 'React'] }));
            assert.strictEqual(groups.length, 1);
            assert.strictEqual(groups[0].label, 'Concepts');
            assert.deepStrictEqual(groups[0].items, ['React']);
        });

        test('gives unknown `[type]` markers their own pluralized group', () => {
            const groups = buildEntityTypeGroups(entities({
                semantic: ['[protocol] WebSocket', '[database] Postgres'],
            }));
            assert.deepStrictEqual(groups.map(g => g.label), ['Databases', 'Protocols']);
            assert.deepStrictEqual(groups[0].items, ['Postgres']);
            assert.deepStrictEqual(groups[1].items, ['WebSocket']);
        });

        test('sorts regex and semantic groups together by label', () => {
            const groups = buildEntityTypeGroups(entities({
                filePaths: ['src/a.ts'],
                semantic: ['[tool] Docker', '[language] TypeScript'],
            }));
            assert.deepStrictEqual(groups.map(g => g.label), ['Files', 'Languages', 'Tools']);
        });

        test('drops semantic values that are empty after stripping the marker', () => {
            assert.deepStrictEqual(buildEntityTypeGroups(entities({ semantic: ['[tool]   '] })), []);
        });
    });

    suite('buildEntityTypeGroups – transcript validation', () => {
        test('drops semantic values the chat never spells out', () => {
            const groups = buildEntityTypeGroups(entities({
                semantic: ['[language] C#', '[language] Go', '[framework] React'],
            }), 'I am going to use React for this.');

            assert.deepStrictEqual(groups.map(g => g.label), ['Frameworks']);
            assert.deepStrictEqual(groups[0].items, ['React']);
        });

        test('keeps a short entity that the chat contains as a whole value', () => {
            const groups = buildEntityTypeGroups(
                entities({ semantic: ['[language] Go'] }),
                'Run `go build` before `go test`.',
            );
            assert.deepStrictEqual(groups.map(g => g.label), ['Languages']);
            assert.deepStrictEqual(groups[0].items, ['Go']);
        });

        test('never filters the regex-extracted types (they came from this text)', () => {
            const groups = buildEntityTypeGroups(
                entities({ filePaths: ['src/a.ts'] }),
                'nothing about that file here',
            );
            assert.deepStrictEqual(groups.map(g => g.items), [['src/a.ts']]);
        });

        test('filters pull requests through their number or URL spelling', () => {
            const entitiesWithPr = entities({
                pullRequests: [{ number: 4, repo: 'o/r', url: 'https://github.com/o/r/pull/4' }],
            });

            const linked = buildEntityTypeGroups(entitiesWithPr, 'merged https://github.com/o/r/pull/4 yesterday');
            assert.deepStrictEqual(linked.map(g => g.items), [['#4']]);
            assert.deepStrictEqual(linked[0].searchTerms, { '#4': ['/pull/4'] });

            const missing = buildEntityTypeGroups(entitiesWithPr, 'no pull request here');
            assert.deepStrictEqual(missing, []);
        });

        test('keeps the unfiltered behaviour when no transcript text is provided', () => {
            const groups = buildEntityTypeGroups(entities({ semantic: ['[language] C#'] }));
            assert.deepStrictEqual(groups[0].items, ['C#']);
        });
    });

    suite('buildPullRequestGroup', () => {
        test('returns nothing when the session references no PR', () => {
            assert.strictEqual(buildPullRequestGroup(undefined), undefined);
            assert.strictEqual(buildPullRequestGroup(null), undefined);
            assert.strictEqual(buildPullRequestGroup([]), undefined);
        });

        test('lists PR numbers in numeric order with their platform URLs', () => {
            const group = buildPullRequestGroup([
                { number: 10, repo: 'o/r', host: 'github.com', url: 'https://github.com/o/r/pull/10' },
                { number: 2, repo: 'o/r', host: 'github.com', url: 'https://github.com/o/r/pull/2' },
            ]);
            assert.strictEqual(group?.label, PULL_REQUEST_GROUP_LABEL);
            assert.strictEqual(group?.key, PULL_REQUEST_GROUP_KEY);
            assert.deepStrictEqual(group?.items, ['#2', '#10']);
            assert.deepStrictEqual(group?.urls, {
                '#2': 'https://github.com/o/r/pull/2',
                '#10': 'https://github.com/o/r/pull/10',
            });
            assert.deepStrictEqual(group?.searchTerms, {
                '#2': ['/pull/2'],
                '#10': ['/pull/10'],
            });
        });

        test('builds the URL-path fallback searched when `#n` is not in the chat', () => {
            assert.deepStrictEqual(
                buildPullRequestSearchTerms({ number: 7, url: 'https://github.com/o/r/pull/7' }),
                ['/pull/7'],
            );
            assert.deepStrictEqual(
                buildPullRequestSearchTerms({ number: 7, url: 'https://bitbucket.org/o/r/pull-requests/7' }),
                ['/pull-requests/7'],
            );
            assert.deepStrictEqual(
                buildPullRequestSearchTerms({ number: 7, url: 'https://gitlab.com/g/r/-/merge_requests/7' }),
                ['/merge_requests/7'],
            );
            assert.deepStrictEqual(
                buildPullRequestSearchTerms({ number: 7, url: 'https://dev.azure.com/org/P/_git/r/pullrequest/7' }),
                ['/pullrequest/7'],
            );
            assert.deepStrictEqual(buildPullRequestSearchTerms({ number: 7 }), []);
            assert.deepStrictEqual(buildPullRequestSearchTerms({ number: 7, url: 'https://example.com/x' }), []);
        });

        test('prepends the repository only when two repositories share a number', () => {
            const group = buildPullRequestGroup([
                { number: 5, repo: 'o/one', url: 'https://github.com/o/one/pull/5' },
                { number: 5, repo: 'o/two', url: 'https://github.com/o/two/pull/5' },
                { number: 6, repo: 'o/one', url: 'https://github.com/o/one/pull/6' },
            ]);
            assert.deepStrictEqual(group?.items, ['o/one#5', 'o/two#5', '#6']);
            assert.strictEqual(group?.urls?.['o/two#5'], 'https://github.com/o/two/pull/5');
        });

        test('keeps a PR listed even when its platform URL is unknown', () => {
            const group = buildPullRequestGroup([{ number: 8 }]);
            assert.deepStrictEqual(group?.items, ['#8']);
            assert.strictEqual(group?.urls, undefined);
            assert.strictEqual(group?.searchTerms, undefined);
        });

        test('drops malformed entries and duplicates', () => {
            const group = buildPullRequestGroup([
                { number: Number.NaN },
                { number: 0 },
                { number: 3, repo: 'o/r' },
                { number: 3, repo: 'o/r', url: 'https://github.com/o/r/pull/3' },
            ] as never);
            assert.deepStrictEqual(group?.items, ['#3']);
            assert.deepStrictEqual(group?.urls, { '#3': 'https://github.com/o/r/pull/3' });
        });
    });

    suite('buildEntityTypeGroups – pull requests', () => {
        test('adds a Pull Requests group next to the other entity types', () => {
            const groups = buildEntityTypeGroups(entities({
                filePaths: ['src/a.ts'],
                pullRequests: [{ number: 4, repo: 'o/r', url: 'https://github.com/o/r/pull/4' }],
            }));
            assert.deepStrictEqual(groups.map(g => g.label), ['Files', 'Pull Requests']);
            const pullRequests = groups.find(g => g.label === PULL_REQUEST_GROUP_LABEL);
            assert.deepStrictEqual(pullRequests?.items, ['#4']);
            assert.deepStrictEqual(pullRequests?.urls, { '#4': 'https://github.com/o/r/pull/4' });
            assert.deepStrictEqual(pullRequests?.searchTerms, { '#4': ['/pull/4'] });
        });

        test('keeps the numeric PR order inside the merged model', () => {
            const groups = buildEntityTypeGroups(entities({
                pullRequests: [
                    { number: 9, repo: 'o/r', url: 'https://github.com/o/r/pull/9' },
                    { number: 10, repo: 'o/r', url: 'https://github.com/o/r/pull/10' },
                ],
            }));
            assert.deepStrictEqual(groups[0].items, ['#9', '#10']);
        });

        test('adds no PR group when the extractor found none', () => {
            assert.deepStrictEqual(buildEntityTypeGroups(entities({ filePaths: ['a.ts'] })).length, 1);
        });
    });
});

suite('SessionWebviewPanel – entities row markup', () => {
    const html = (SessionWebviewPanel as unknown as { _getShellHtml(): string })._getShellHtml();

    test('renders an entity-type dropdown and an entity-value dropdown', () => {
        assert.ok(html.includes('id="entity-type-select"'));
        assert.ok(html.includes('id="entity-value-select"'));
        assert.ok(!html.includes('cw-entity-chip'), 'chips should be replaced by dropdowns');
    });

    test('is an always-visible one-line row, not a collapsible section', () => {
        assert.ok(html.includes('<div id="session-entities"'));
        assert.ok(!html.includes('<details id="session-entities"'));
        assert.ok(!html.includes('cw-entities-summary'));

        const rowStart = html.indexOf('<div id="session-entities"');
        const rowEnd = html.indexOf('</div>', rowStart);
        const row = html.slice(rowStart, rowEnd);
        assert.ok(row.includes('class="cw-entity-label">Entities<'));
        assert.ok(row.indexOf('entity-type-select') < row.indexOf('entity-value-select'));
        assert.ok(!/id="session-entities"[^>]*display:\s*none/.test(html), 'row must always be visible');
    });

    test('styles the row as one compact line matching the surrounding text', () => {
        assert.ok(html.includes('#session-entities {'));
        assert.ok(html.includes('.cw-entity-label {'));
        assert.ok(html.includes('.cw-entity-select {'));
        assert.ok(html.includes('flex-wrap: nowrap'));
        assert.ok(html.includes('font-size: 1em;'));
        assert.ok(html.includes('height: 20px;'));
    });

    test('no longer hides the row while rendering', () => {
        assert.ok(!html.includes('entitiesEl.style.display'));
    });

    test('refreshes the value dropdown when the type dropdown changes', () => {
        assert.ok(html.includes("entTypeSel.addEventListener('change', populateEntityValues)"));
    });

    test('selecting an entity value seeds the search box and runs the search', () => {
        assert.ok(html.includes('function searchForEntity(value)'));
        assert.ok(html.includes('srchInput.value = term;'));
        assert.ok(html.includes('runSearch(term, true);'));
        assert.ok(html.includes("entValueSel.addEventListener('change'"));
    });

    test('populates both dropdowns from the host-provided entityGroups payload', () => {
        assert.ok(html.includes('renderEntityDropdowns(data.entityGroups || [])'));
    });

    test('shows a disabled empty state when a session has no entities', () => {
        assert.ok(html.includes("addPlaceholderOption(entTypeSel, 'No entities')"));
        assert.ok(html.includes('entTypeSel.disabled = true;'));
        assert.ok(html.includes('entValueSel.disabled = items.length === 0;'));
    });

    test('renders a hidden clickable reference next to the dropdowns', () => {
        assert.ok(html.includes('id="entity-ref-link"'));
        assert.ok(html.includes('#entity-ref-link {'));

        const rowStart = html.indexOf('<div id="session-entities"');
        const rowEnd = html.indexOf('</div>', rowStart);
        const row = html.slice(rowStart, rowEnd);
        assert.ok(row.includes('id="entity-ref-link"'), 'reference belongs to the entities row');
        assert.ok(
            row.indexOf('entity-value-select') < row.indexOf('entity-ref-link'),
            'reference follows the value dropdown',
        );
    });

    test('picking a PR moves to the chat reference and shows its platform link', () => {
        assert.ok(html.includes('function showEntityRefLink(label, url)'));
        assert.ok(html.includes('function hideEntityRefLink()'));
        assert.ok(html.includes('function entityUrlOf(group, label)'));
        assert.ok(html.includes('if (url) { showEntityRefLink(label, url); } else { hideEntityRefLink(); }'));
        assert.ok(html.includes('searchForEntity(entitySearchTerms(group, label));'));
    });

    test('retries a PR search with its URL spelling when `#n` is not found', () => {
        assert.ok(html.includes('function entitySearchTerms(group, label)'));
        assert.ok(html.includes('group.searchTerms[label]'));
        assert.ok(html.includes(
            'if (cwMarks.length > 0 || cwMsgMarks.length > 0 || _pendingSearchQuery) { return; }',
        ));
    });

    test('the reference link is opened by the host, not navigated in the webview', () => {
        assert.ok(html.includes("vscode.postMessage({ type: 'openExternalUrl', url: url })"));
        assert.ok(html.includes('e.preventDefault();'));
    });

    test('pins the entity dropdowns and the search toolbar in one sticky header', () => {
        assert.ok(html.includes('<div class="cw-sticky-head">'));
        assert.ok(html.includes('.cw-sticky-head {'));

        const cssStart = html.indexOf('.cw-sticky-head {');
        const cssEnd   = html.indexOf('}', cssStart);
        const css      = html.slice(cssStart, cssEnd);
        assert.ok(css.includes('position: sticky;'), 'the header itself is sticky');
        assert.ok(css.includes('top: 0;'));

        const headStart      = html.indexOf('<div class="cw-sticky-head">');
        const containerStart = html.indexOf('id="messages-container"');
        const head           = html.slice(headStart, containerStart);
        assert.ok(head.includes('id="session-entities"'), 'entity dropdowns live in the sticky header');
        assert.ok(head.includes('id="entity-type-select"'));
        assert.ok(head.includes('id="entity-value-select"'));
        assert.ok(head.includes('<div class="toolbar">'), 'search toolbar lives in the sticky header');
    });

    test('an entity pick searches the whole value, not substrings of longer words', () => {
        assert.ok(html.includes('function entityRxSource(term)'));

        const helperStart = html.indexOf('function entityRxSource(term)');
        const helper      = html.slice(helperStart, html.indexOf('return source;', helperStart));
        assert.ok(helper.includes('(?<!'), 'a left boundary is added when the value starts with a word character');
        assert.ok(helper.includes('(?!'), 'a right boundary is added when the value ends with a word character');
        assert.ok(helper.includes('escRx(term)'), 'the value itself is still matched literally');

        assert.ok(html.includes('runSearch(term, true)'), 'picking an entity runs a whole-value search');
        assert.ok(
            html.includes('runSearch(query, entitySearch)'),
            'a full-transcript reload keeps the entity matching rule',
        );
        assert.ok(
            html.includes('? entityRxSource(query)'),
            'the entity search builds its pattern from the boundary source',
        );
    });

    test('the webview entity matcher behaves like the host helper', () => {
        const start = html.indexOf('function entityRxSource(term)');
        assert.ok(start > -1, 'the matcher helper is present');
        const end = html.indexOf('}', html.indexOf('return source;', start));
        const src = html.slice(start, end + 1);

        const escRx = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        // eslint-disable-next-line no-new-func
        const entityRxSource = new Function('escRx', src + '\nreturn entityRxSource;')(escRx) as
            (term: string) => string;

        assert.strictEqual(new RegExp(entityRxSource('Go'), 'i').test('going'), false);
        assert.strictEqual(new RegExp(entityRxSource('Go'), 'i').test('mongo'), false);
        assert.strictEqual(new RegExp(entityRxSource('Go'), 'i').test('run go build'), true);
        assert.strictEqual(new RegExp(entityRxSource('C#'), 'i').test('the C# project'), true);
        assert.strictEqual(new RegExp(entityRxSource('#12'), 'i').test('PR #123'), false);
        assert.strictEqual(new RegExp(entityRxSource('#12'), 'i').test('PR #12.'), true);
    });
});
