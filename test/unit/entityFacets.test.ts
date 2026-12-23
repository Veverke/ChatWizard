/**
 * test/unit/entityFacets.test.ts
 *
 * Unit tests for the whole-history entity facets behind
 * `Chat Wizard: Filter by Entity…` (see src/views/entityFacets.ts):
 *
 *   - normalisation of values and queries (the keys two spellings must share),
 *   - the short error identity a history-wide facet groups on,
 *   - the three builders (Files / Pull Requests / Errors): grouping, counts,
 *     labels, ordering, and the PR collision rule,
 *   - value resolution (exact key → label → substring) including the `#123`
 *     spelling a caller passes from the reader.
 *
 * The builders are pure, so most of this needs no VS Code host; the last suite
 * wires a real `SessionIndex` to prove the facets read the same metadata the
 * reader and the background entity job write.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
    buildEntityFacets,
    buildErrorFacet,
    buildFileFacet,
    buildPullRequestFacet,
    collectEntityFacetSources,
    ENTITY_FACET_TYPES,
    entityFacetLabel,
    facetTypeOfReaderGroup,
    normalizeFacetQuery,
    normalizeFacetValue,
    resolveFacetValues,
    sessionsOfFacetValues,
    shortErrorIdentity,
    type EntityFacetSource,
} from '../../src/views/entityFacets';
import { SessionIndex } from '../../src/index/sessionIndex';
import { SidecarMetadataStore } from '../../src/index/sidecarMetadataStore';
import type { Session, SessionMetadata } from '../../src/types/index';

function fileSource(sessionId: string, filePaths: string[]): EntityFacetSource {
    return { sessionId, filePaths };
}

function errorSource(sessionId: string, errors: string[]): EntityFacetSource {
    return { sessionId, errors };
}

suite('entityFacets — history-level entity facets', () => {

    // ── Facet types ───────────────────────────────────────────────────────

    suite('ENTITY_FACET_TYPES', () => {
        test('offers exactly the three identity entities', () => {
            assert.deepStrictEqual(
                ENTITY_FACET_TYPES.map(def => def.key),
                ['files', 'pullRequests', 'errors'],
            );
        });

        test('carries a label, an icon and a description for every type', () => {
            for (const def of ENTITY_FACET_TYPES) {
                assert.ok(def.label.length > 0, `${def.key} needs a label`);
                assert.ok(/^\$\(.+\)$/.test(def.icon), `${def.key} needs a codicon`);
                assert.ok(def.description.length > 0, `${def.key} needs a description`);
            }
        });

        test('entityFacetLabel maps every type, and echoes unknown ones', () => {
            assert.strictEqual(entityFacetLabel('files'), 'Files');
            assert.strictEqual(entityFacetLabel('pullRequests'), 'Pull Requests');
            assert.strictEqual(entityFacetLabel('errors'), 'Errors');
            assert.strictEqual(entityFacetLabel('nope' as never), 'nope');
        });
    });

    // ── Normalisation ─────────────────────────────────────────────────────

    suite('normalizeFacetValue', () => {
        test('is case-insensitive and separator-insensitive', () => {
            assert.strictEqual(
                normalizeFacetValue('C:\\Repo\\Src\\Auth.ts'),
                normalizeFacetValue('c:/repo/src/auth.ts'),
            );
        });

        test('collapses whitespace, so an error message matches itself', () => {
            assert.strictEqual(
                normalizeFacetValue('  TypeError:  Cannot   read  '),
                'typeerror: cannot read',
            );
        });

        test('returns an empty string for non-strings and blank input', () => {
            assert.strictEqual(normalizeFacetValue(undefined), '');
            assert.strictEqual(normalizeFacetValue(null), '');
            assert.strictEqual(normalizeFacetValue('   '), '');
        });
    });

    suite('normalizeFacetQuery', () => {
        test('drops a leading # so "#123" finds the PR 123@owner/repo', () => {
            assert.strictEqual(normalizeFacetQuery('#123'), '123');
            assert.strictEqual(normalizeFacetQuery('  #123  '), '123');
        });

        test('leaves everything else as a normalised value', () => {
            assert.strictEqual(normalizeFacetQuery('src/Auth.ts'), 'src/auth.ts');
            assert.strictEqual(normalizeFacetQuery(''), '');
        });
    });

    // ── Error identity ────────────────────────────────────────────────────

    suite('shortErrorIdentity', () => {
        test('keeps the exception name and drops the per-incident message', () => {
            assert.strictEqual(
                shortErrorIdentity("TypeError: Cannot read properties of undefined (reading 'x')"),
                'TypeError',
            );
            assert.strictEqual(shortErrorIdentity('Error: boom'), 'Error');
            assert.strictEqual(shortErrorIdentity('JsonWebTokenError'), 'JsonWebTokenError');
        });

        test('recognises uppercase codes (errno, SQLite, Node)', () => {
            assert.strictEqual(shortErrorIdentity('SQLITE_BUSY: database is locked'), 'SQLITE_BUSY');
            assert.strictEqual(shortErrorIdentity("ENOENT: no such file or directory, open 'x'"), 'ENOENT');
            assert.strictEqual(shortErrorIdentity('ERR_MODULE_NOT_FOUND'), 'ERR_MODULE_NOT_FOUND');
        });

        test('keeps the code and the reason of an HTTP status', () => {
            assert.strictEqual(shortErrorIdentity('404 Not Found'), '404 Not Found');
            assert.strictEqual(shortErrorIdentity('  500 Internal Server Error '), '500 Internal Server Error');
        });

        test('falls back to the whole value when it has no recognisable shape', () => {
            assert.strictEqual(shortErrorIdentity('the build failed'), 'the build failed');
        });

        test('returns an empty string for blank and non-string input', () => {
            assert.strictEqual(shortErrorIdentity(''), '');
            assert.strictEqual(shortErrorIdentity(undefined), '');
            assert.strictEqual(shortErrorIdentity(null), '');
        });
    });

    // ── Files ─────────────────────────────────────────────────────────────

    suite('buildFileFacet', () => {
        test('groups two spellings of one file and keeps the first one as the label', () => {
            const facet = buildFileFacet([
                fileSource('s1', ['src/Auth.ts']),
                fileSource('s2', ['SRC/AUTH.TS']),
            ]);
            assert.strictEqual(facet.length, 1);
            assert.strictEqual(facet[0].label, 'src/Auth.ts');
            assert.strictEqual(facet[0].count, 2);
            assert.deepStrictEqual([...facet[0].sessionIds].sort(), ['s1', 's2']);
        });

        test('counts each session once, even when it repeats the path', () => {
            const facet = buildFileFacet([fileSource('s1', ['src/a.ts', 'src/a.ts'])]);
            assert.strictEqual(facet[0].count, 1);
        });

        test('normalises backslashes in the label so the picker reads one way', () => {
            const facet = buildFileFacet([fileSource('s1', ['src\\nested\\b.ts'])]);
            assert.strictEqual(facet[0].label, 'src/nested/b.ts');
        });

        test('orders by prevalence, alphabetically inside a tie', () => {
            const facet = buildFileFacet([
                fileSource('s1', ['common.ts', 'zebra.ts']),
                fileSource('s2', ['common.ts', 'alpha.ts']),
            ]);
            assert.deepStrictEqual(facet.map(value => value.label), ['common.ts', 'alpha.ts', 'zebra.ts']);
        });

        test('a resolver decides the retained sessions (and prunes empty values)', () => {
            const facet = buildFileFacet(
                [fileSource('s1', ['src/a.ts']), fileSource('s2', ['ghost.ts'])],
                value => (value === 'src/a.ts' ? ['s1', 's7'] : []),
            );
            assert.strictEqual(facet.length, 1, 'the unresolvable path must not be offered');
            assert.strictEqual(facet[0].count, 2);
            assert.deepStrictEqual([...facet[0].sessionIds].sort(), ['s1', 's7']);
        });

        test('returns nothing for no sources or blank paths', () => {
            assert.deepStrictEqual(buildFileFacet([]), []);
            assert.deepStrictEqual(buildFileFacet([fileSource('s1', ['', '   '])]), []);
        });
    });

    // ── Errors ────────────────────────────────────────────────────────────

    suite('buildErrorFacet', () => {
        test('folds every TypeError variant into one entry', () => {
            const facet = buildErrorFacet([
                errorSource('s1', ["TypeError: Cannot read properties of undefined (reading 'a')"]),
                errorSource('s2', ["TypeError: Cannot read properties of null (reading 'b')"]),
                errorSource('s3', ['SQLITE_BUSY']),
            ]);
            assert.deepStrictEqual(facet.map(value => value.label), ['TypeError', 'SQLITE_BUSY']);
            assert.strictEqual(facet[0].key, 'typeerror');
            assert.strictEqual(facet[0].count, 2);
        });

        test('one session mentioning the same error twice counts once', () => {
            const facet = buildErrorFacet([
                errorSource('s1', ['ENOENT: no such file', 'ENOENT: no such file']),
            ]);
            assert.strictEqual(facet.length, 1);
            assert.strictEqual(facet[0].count, 1);
        });

        test('orders by prevalence, alphabetically inside a tie', () => {
            const facet = buildErrorFacet([
                errorSource('s1', ['404 Not Found', '500 Internal Server Error']),
                errorSource('s2', ['404 Not Found']),
            ]);
            assert.deepStrictEqual(
                facet.map(value => value.label),
                ['404 Not Found', '500 Internal Server Error'],
            );
        });

        test('skips blank values and returns nothing for no sources', () => {
            assert.deepStrictEqual(buildErrorFacet([errorSource('s1', ['', '  '])]), []);
            assert.deepStrictEqual(buildErrorFacet([]), []);
        });
    });

    // ── Pull requests ─────────────────────────────────────────────────────

    suite('buildPullRequestFacet', () => {
        test('labels a PR #123 and carries its platform url', () => {
            const facet = buildPullRequestFacet([{
                sessionId: 's1',
                pullRequests: [{
                    number: 123,
                    repo: 'owner/repo',
                    url: 'https://github.com/owner/repo/pull/123',
                }],
            }]);
            assert.strictEqual(facet.length, 1);
            assert.strictEqual(facet[0].label, '#123');
            assert.strictEqual(facet[0].url, 'https://github.com/owner/repo/pull/123');
            assert.deepStrictEqual(facet[0].searchTerms, ['/pull/123']);
        });

        test('one (repo, number) across sessions is one value with both sessions', () => {
            const facet = buildPullRequestFacet([
                { sessionId: 's1', pullRequests: [{ number: 7, repo: 'o/r' }] },
                { sessionId: 's2', pullRequests: [{ number: 7, repo: 'o/r', url: 'https://x/pull-requests/7' }] },
            ]);
            assert.strictEqual(facet.length, 1);
            assert.strictEqual(facet[0].count, 2);
            assert.strictEqual(facet[0].url, 'https://x/pull-requests/7', 'the url-bearing record wins');
        });

        test('a number shared by two repositories carries the repository in both labels', () => {
            const facet = buildPullRequestFacet([
                { sessionId: 's1', pullRequests: [{ number: 12, repo: 'a/one' }] },
                { sessionId: 's2', pullRequests: [{ number: 12, repo: 'b/two' }] },
            ]);
            assert.deepStrictEqual(
                facet.map(value => value.label).sort(),
                ['a/one#12', 'b/two#12'],
            );
        });

        test('a unique number keeps the short #12 label', () => {
            const facet = buildPullRequestFacet([
                { sessionId: 's1', pullRequests: [{ number: 12, repo: 'a/one' }] },
                { sessionId: 's2', pullRequests: [{ number: 13, repo: 'b/two' }] },
            ]);
            assert.deepStrictEqual(facet.map(value => value.label), ['#13', '#12']);
        });

        test('orders by prevalence, then by number descending', () => {
            const facet = buildPullRequestFacet([
                { sessionId: 's1', pullRequests: [{ number: 5, repo: 'o/r' }] },
                { sessionId: 's2', pullRequests: [{ number: 5, repo: 'o/r' }] },
                { sessionId: 's3', pullRequests: [{ number: 9, repo: 'o/r' }, { number: 4, repo: 'o/r' }] },
            ]);
            assert.deepStrictEqual(facet.map(value => value.label), ['#5', '#9', '#4']);
        });

        test('skips malformed numbers instead of inventing entries', () => {
            const facet = buildPullRequestFacet([{
                sessionId: 's1',
                pullRequests: [
                    { number: 0, repo: 'o/r' },
                    { number: -3, repo: 'o/r' },
                    { number: Number.NaN, repo: 'o/r' },
                    { number: 3, repo: 'o/r' },
                ],
            }]);
            assert.deepStrictEqual(facet.map(value => value.label), ['#3']);
        });

        test('a PR without a repo still groups, label stays #N', () => {
            const facet = buildPullRequestFacet([
                { sessionId: 's1', pullRequests: [{ number: 21 }] },
            ]);
            assert.strictEqual(facet[0].label, '#21');
            assert.strictEqual(facet[0].url, undefined);
        });
    });

    // ── Resolution ────────────────────────────────────────────────────────

    suite('resolveFacetValues', () => {
        const values = buildFileFacet([
            fileSource('s1', ['src/auth.ts', 'src/authService.ts']),
            fileSource('s2', ['src/auth.ts']),
        ]);

        test('finds a value by its normalised key, case-insensitively', () => {
            assert.deepStrictEqual(
                resolveFacetValues(values, 'SRC/AUTH.TS').map(value => value.label),
                ['src/auth.ts'],
            );
        });

        test('finds a PR by the "#123" spelling the reader passes', () => {
            const prs = buildPullRequestFacet([
                { sessionId: 's1', pullRequests: [{ number: 123, repo: 'o/r' }] },
            ]);
            assert.strictEqual(resolveFacetValues(prs, '#123').length, 1);
            assert.strictEqual(resolveFacetValues(prs, '123').length, 1);
        });

        test('falls back to every value containing the query', () => {
            const matched = resolveFacetValues(values, 'auth');
            assert.deepStrictEqual(
                matched.map(value => value.label),
                ['src/auth.ts', 'src/authService.ts'],
            );
        });

        test('returns nothing for a blank query or no match', () => {
            assert.deepStrictEqual(resolveFacetValues(values, ''), []);
            assert.deepStrictEqual(resolveFacetValues(values, '   '), []);
            assert.deepStrictEqual(resolveFacetValues(values, 'nonexistent.ts'), []);
        });

        test('an exact key wins over a longer value containing it', () => {
            const exact = resolveFacetValues(values, 'src/auth.ts');
            assert.strictEqual(exact.length, 1);
            assert.strictEqual(exact[0].label, 'src/auth.ts');
        });
    });

    suite('sessionsOfFacetValues', () => {
        test('unions the sessions of every value, without duplicates', () => {
            const values = buildFileFacet([
                fileSource('s1', ['a.ts', 'b.ts']),
                fileSource('s2', ['b.ts']),
            ]);
            const ids = sessionsOfFacetValues(values);
            assert.deepStrictEqual([...ids].sort(), ['s1', 's2']);
        });

        test('returns an empty set for no values', () => {
            assert.strictEqual(sessionsOfFacetValues([]).size, 0);
        });
    });

    suite('facetTypeOfReaderGroup', () => {
        test('maps the faceted reader groups', () => {
            assert.strictEqual(facetTypeOfReaderGroup('filePaths'), 'files');
            assert.strictEqual(facetTypeOfReaderGroup('errors'), 'errors');
            assert.strictEqual(facetTypeOfReaderGroup('pullRequests'), 'pullRequests');
        });

        test('returns undefined for the groups that are deliberately not faceted', () => {
            assert.strictEqual(facetTypeOfReaderGroup('functionNames'), undefined);
            assert.strictEqual(facetTypeOfReaderGroup('decisions'), undefined);
            assert.strictEqual(facetTypeOfReaderGroup('uris'), undefined);
            assert.strictEqual(facetTypeOfReaderGroup('semantic:language'), undefined);
            assert.strictEqual(facetTypeOfReaderGroup(undefined), undefined);
        });
    });

    // ── Index wiring ──────────────────────────────────────────────────────

    suite('SessionIndex wiring', () => {
        let tempDir = '';
        let index: SessionIndex;
        let store: SidecarMetadataStore;
        let cache: Map<string, SessionMetadata>;

        const NOW = new Date().toISOString();

        function makeSession(id: string, updatedAt = NOW): Session {
            return {
                id,
                title: `Session ${id}`,
                source: 'copilot',
                workspaceId: 'ws',
                workspacePath: '/home/user/project',
                messages: [
                    { id: `${id}-u`, role: 'user', content: 'Hello', codeBlocks: [] },
                    { id: `${id}-a`, role: 'assistant', content: 'Hi', codeBlocks: [] },
                ],
                filePath: `/tmp/${id}.jsonl`,
                createdAt: updatedAt,
                updatedAt,
            };
        }

        setup(() => {
            tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-entity-facets-'));
            index = new SessionIndex();
            store = new SidecarMetadataStore(tempDir);
            cache = new Map<string, SessionMetadata>();
        });

        teardown(() => {
            try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* best effort */ }
        });

        test('collectEntityFacetSources skips sessions without extracted entities', () => {
            index.upsert(makeSession('with-meta'));
            index.upsert(makeSession('no-meta'));
            cache.set('with-meta', {
                sessionId: 'with-meta',
                entities: {
                    filePaths: ['src/auth.ts'],
                    functionNames: [],
                    errors: ['TypeError: boom'],
                    decisions: [],
                },
            });
            index.setSidecarStore(store, cache);

            const sources = collectEntityFacetSources(index);

            assert.strictEqual(sources.length, 1);
            assert.strictEqual(sources[0].sessionId, 'with-meta');
            assert.deepStrictEqual(sources[0].filePaths, ['src/auth.ts']);
            assert.deepStrictEqual(sources[0].errors, ['TypeError: boom']);
        });

        test('buildEntityFacets resolves files through the file-history matcher', () => {
            index.upsert(makeSession('chat-a'));
            index.upsert(makeSession('chat-b'));
            cache.set('chat-a', {
                sessionId: 'chat-a',
                entities: { filePaths: ['src/auth.ts'], functionNames: [], errors: [], decisions: [] },
            });
            cache.set('chat-b', {
                sessionId: 'chat-b',
                entities: { filePaths: [], functionNames: [], errors: [], decisions: [] },
            });
            index.setSidecarStore(store, cache);

            const facets = buildEntityFacets(index);

            // The path was only ever *extracted* — no session file exists on
            // disk — yet the facet offers it, and the session that mentioned it
            // is the one the filter will show.
            assert.strictEqual(facets.files.length, 1);
            assert.strictEqual(facets.files[0].label, 'src/auth.ts');
            assert.deepStrictEqual([...facets.files[0].sessionIds], ['chat-a']);
            assert.deepStrictEqual(facets.errors, []);
            assert.deepStrictEqual(facets.pullRequests, []);
        });

        test('buildEntityFacets exposes errors and pull requests from the same metadata', () => {
            index.upsert(makeSession('chat-c'));
            cache.set('chat-c', {
                sessionId: 'chat-c',
                entities: {
                    filePaths: [],
                    functionNames: [],
                    errors: ['SQLITE_BUSY: database is locked'],
                    decisions: [],
                    pullRequests: [{ number: 42, repo: 'o/r', url: 'https://github.com/o/r/pull/42' }],
                },
            });
            index.setSidecarStore(store, cache);

            const facets = buildEntityFacets(index);

            assert.deepStrictEqual(facets.errors.map(value => value.label), ['SQLITE_BUSY']);
            assert.deepStrictEqual(facets.pullRequests.map(value => value.label), ['#42']);
            assert.deepStrictEqual([...facets.pullRequests[0].sessionIds], ['chat-c']);
        });

        test('an empty index yields three empty facets', () => {
            index.setSidecarStore(store, cache);
            assert.deepStrictEqual(buildEntityFacets(index), {
                files: [],
                pullRequests: [],
                errors: [],
            });
        });
    });
});
