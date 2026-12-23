/**
 * test/unit/entityExtractor.test.ts
 *
 * Unit tests for entityExtractor — pure regex-based entity extraction.
 */

import * as assert from 'assert';
import { ENTITIES_VERSION, entitiesForReader, extractEntities, hasAnyEntity } from '../../src/analytics/entityExtractor';
import type { Session, Message } from '../../src/types/index';

function msg(role: 'user' | 'assistant', content: string): Message {
    return { id: `m-${Math.random()}`, role, content, codeBlocks: [] };
}

function makeSession(overrides: Partial<Session> & { id: string }): Session {
    return {
        id: overrides.id,
        source: overrides.source ?? 'copilot',
        title: overrides.title ?? 'Test',
        messages: overrides.messages ?? [],
        createdAt: overrides.createdAt ?? '2024-01-01T00:00:00Z',
        updatedAt: overrides.updatedAt ?? '2024-01-01T00:00:00Z',
        workspaceId: 'ws',
        workspacePath: '/ws',
        filePath: `/ws/${overrides.id}.jsonl`,
        chronicleData: overrides.chronicleData,
    };
}

suite('entityExtractor', () => {
    suite('extractEntities', () => {
        test('extracts file paths from content', () => {
            const session = makeSession({
                id: 's1',
                messages: [
                    msg('user', 'Check src/utils/helper.ts for the bug'),
                ],
            });
            const result = extractEntities(session);
            assert.ok(result.filePaths.length > 0);
            assert.ok(result.filePaths.some(p => p.includes('helper.ts')));
        });

        test('extracts function and class names from content', () => {
            const session = makeSession({
                id: 's1',
                messages: [
                    msg('user', 'The function calculateTotal is buggy. Also check class UserService.'),
                ],
            });
            const result = extractEntities(session);
            assert.ok(result.functionNames.includes('calculateTotal'));
            assert.ok(result.functionNames.includes('UserService'));
        });

        test('extracts function names from backtick pattern', () => {
            const session = makeSession({
                id: 's1',
                messages: [
                    msg('user', 'Call `validateInput()` before processing'),
                ],
            });
            const result = extractEntities(session);
            assert.ok(result.functionNames.includes('validateInput'));
        });

        test('extracts error messages from content', () => {
            const session = makeSession({
                id: 's1',
                messages: [
                    msg('user', 'Getting TypeError: Cannot read property of undefined'),
                ],
            });
            const result = extractEntities(session);
            assert.ok(result.errors.length > 0);
        });

        test('does not treat plain uppercase words as error codes', () => {
            const session = makeSession({
                id: 's1',
                messages: [
                    msg('user', 'The ENTITIES functionality lists README files, API docs and TODO items.'),
                ],
            });
            const result = extractEntities(session);
            assert.deepStrictEqual(
                result.errors,
                [],
                `Uppercase words must not be errors, got: ${result.errors.join('; ')}`,
            );
        });

        test('extracts known errno and structured error codes', () => {
            const session = makeSession({
                id: 's1',
                messages: [
                    msg('user', 'ENOENT: no such file, SQLITE_BUSY and ERR_MODULE_NOT_FOUND keep appearing.'),
                ],
            });
            const result = extractEntities(session);
            const joined = result.errors.join('; ');
            assert.ok(result.errors.some(e => e.includes('ENOENT')), joined);
            assert.ok(result.errors.some(e => e.includes('SQLITE_BUSY')), joined);
            assert.ok(result.errors.some(e => e.includes('ERR_MODULE_NOT_FOUND')), joined);
        });

        test('extracts HTTP statuses only with a canonical reason phrase', () => {
            const session = makeSession({
                id: 's1',
                messages: [
                    msg('user', 'Getting 403 Forbidden and 500 Internal Server Error; the team has 503 employees.'),
                ],
            });
            const result = extractEntities(session);
            const joined = result.errors.join('; ');
            assert.ok(result.errors.some(e => e.includes('403 Forbidden')), joined);
            assert.ok(result.errors.some(e => e.includes('500 Internal Server Error')), joined);
            assert.ok(!result.errors.some(e => e.includes('employees')), joined);
        });

        test('extracts named exceptions with their message', () => {
            const session = makeSession({
                id: 's1',
                messages: [
                    msg('user', 'It failed with JsonWebTokenError: invalid signature when logging in.'),
                ],
            });
            const result = extractEntities(session);
            assert.ok(
                result.errors.some(e => e.includes('JsonWebTokenError: invalid signature')),
                `Expected the named exception, got: ${result.errors.join('; ')}`,
            );
        });

        test('extracts decision phrases from content', () => {
            const session = makeSession({
                id: 's1',
                messages: [
                    msg('user', 'I decided to use PostgreSQL for the database layer'),
                ],
            });
            const result = extractEntities(session);
            assert.ok(result.decisions.length > 0);
        });

        test('returns empty arrays for empty session', () => {
            const session = makeSession({
                id: 's1',
                messages: [],
            });
            const result = extractEntities(session);
            assert.deepStrictEqual(result.filePaths, []);
            assert.deepStrictEqual(result.functionNames, []);
            assert.deepStrictEqual(result.errors, []);
            assert.deepStrictEqual(result.decisions, []);
            assert.deepStrictEqual(result.uris, []);
        });

        test('extracts http(s) and scheme-less www URIs', () => {
            const session = makeSession({
                id: 's1',
                messages: [
                    msg('user', 'Compare http://www.google.com with https://example.com/docs and www.github.com.'),
                ],
            });
            assert.deepStrictEqual(extractEntities(session).uris, [
                'http://www.google.com',
                'https://example.com/docs',
                'www.github.com',
            ]);
        });

        test('trims sentence punctuation and unbalanced closing parens off URIs', () => {
            const session = makeSession({
                id: 's1',
                messages: [
                    msg('user', 'See (http://example.org/base), then https://example.com/a?b=1.'),
                    msg('assistant', 'Wikipedia: https://en.wikipedia.org/wiki/Foo_(bar).'),
                ],
            });
            const uris = extractEntities(session).uris ?? [];
            assert.ok(uris.includes('http://example.org/base'), `got: ${uris.join(', ')}`);
            assert.ok(uris.includes('https://example.com/a?b=1'), `got: ${uris.join(', ')}`);
            assert.ok(uris.includes('https://en.wikipedia.org/wiki/Foo_(bar)'), `got: ${uris.join(', ')}`);
        });

        test('strips markdown emphasis markers around URIs', () => {
            const session = makeSession({
                id: 's1',
                messages: [msg('user', '**https://example.com**')],
            });
            assert.deepStrictEqual(extractEntities(session).uris, ['https://example.com']);
        });

        test('de-duplicates URIs case-insensitively', () => {
            const session = makeSession({
                id: 's1',
                messages: [msg('user', 'HTTPS://Example.com and https://example.com')],
            });
            assert.strictEqual((extractEntities(session).uris ?? []).length, 1);
        });

        test('limits URIs to 30 items', () => {
            const many = Array.from({ length: 40 }, (_, i) => `https://example.com/page${i}`).join(' ');
            const session = makeSession({ id: 's1', messages: [msg('user', many)] });
            assert.ok((extractEntities(session).uris ?? []).length <= 30);
        });

        test('deduplicates extracted entities', () => {
            const session = makeSession({
                id: 's1',
                messages: [
                    msg('user', 'Fix `calculateTotal()`. Also check `calculateTotal()` for overflow.'),
                ],
            });
            const result = extractEntities(session);
            const matches = result.functionNames.filter(f => f === 'calculateTotal');
            assert.strictEqual(matches.length, 1);
        });

        test('limits file paths to 50 items', () => {
            const manyPaths = Array.from({ length: 100 }, (_, i) => `src/file${i}.ts`).join(' ');
            const session = makeSession({
                id: 's1',
                messages: [msg('user', manyPaths)],
            });
            const result = extractEntities(session);
            assert.ok(result.filePaths.length <= 50);
        });

        test('identifies pull requests from PR URLs in the conversation', () => {
            const session = makeSession({
                id: 's1',
                messages: [
                    msg('user', 'I opened https://github.com/Veverke/ChatWizard/pull/42 for this.'),
                ],
            });
            assert.deepStrictEqual(extractEntities(session).pullRequests, [{
                number: 42,
                repo: 'Veverke/ChatWizard',
                host: 'github.com',
                url: 'https://github.com/Veverke/ChatWizard/pull/42',
            }]);
        });

        test('turns a bare `PR #12` into a platform link using the session repository', () => {
            const session = makeSession({
                id: 's1',
                messages: [msg('assistant', 'Raised PR #12 and asked for a review.')],
                chronicleData: {
                    overview: null,
                    workDone: null,
                    technicalDetails: null,
                    nextSteps: null,
                    createdAt: null,
                    repository: 'Veverke/ChatWizard',
                },
            });
            const pullRequests = extractEntities(session).pullRequests ?? [];
            assert.strictEqual(pullRequests.length, 1);
            assert.strictEqual(pullRequests[0].number, 12);
            assert.strictEqual(pullRequests[0].url, 'https://github.com/Veverke/ChatWizard/pull/12');
        });

        test('finds PR references in the session title too', () => {
            const session = makeSession({
                id: 's1',
                title: 'Review PR #7',
                messages: [msg('user', 'Take a look when you can.')],
            });
            assert.deepStrictEqual(
                extractEntities(session).pullRequests?.map(pr => pr.number),
                [7],
            );
        });

        test('reports no pull requests when none are mentioned', () => {
            const session = makeSession({ id: 's1', messages: [msg('user', 'Just chatting.')] });
            assert.deepStrictEqual(extractEntities(session).pullRequests, []);
        });
    });

    suite('entitiesForReader', () => {
        const session = makeSession({
            id: 'reader-session',
            title: 'PRs I opened',
            messages: [msg('user', 'Track see https://github.com/o/r/pull/12 and fix src/app.ts')],
        });

        test('extracts on the spot when the sidecar has no entities yet', () => {
            // The exact regression: the background sweep had not reached this
            // chat, so the reader used to render "No entities".
            const entities = entitiesForReader(session);
            assert.deepStrictEqual(entities.pullRequests?.map(pr => pr.number), [12]);
            assert.ok(entities.filePaths.some(path => path.endsWith('app.ts')));
        });

        test('extracts on the spot when the cached entry is from an older extractor', () => {
            const stale = {
                entities: { filePaths: [], functionNames: [], errors: [], decisions: [], uris: [] },
                entitiesVersion: ENTITIES_VERSION - 1,
            };
            const entities = entitiesForReader(session, stale);
            assert.deepStrictEqual(entities.pullRequests?.map(pr => pr.number), [12]);
        });

        test('keeps a current cached entry as-is (its LLM pass included)', () => {
            const cached = {
                entities: {
                    filePaths: ['cached.ts'],
                    functionNames: [],
                    errors: [],
                    decisions: [],
                    uris: [],
                    semantic: ['[tool] Docker'],
                },
                entitiesVersion: ENTITIES_VERSION,
            };
            assert.strictEqual(entitiesForReader(session, cached), cached.entities);
        });

        test('keeps the semantic entities of a stale entry while refreshing the rest', () => {
            const stale = {
                entities: {
                    filePaths: ['cached.ts'],
                    functionNames: [],
                    errors: [],
                    decisions: [],
                    uris: [],
                    semantic: ['[tool] Docker'],
                },
                entitiesVersion: ENTITIES_VERSION - 1,
            };
            const entities = entitiesForReader(session, stale);
            assert.deepStrictEqual(entities.semantic, ['[tool] Docker']);
            assert.deepStrictEqual(entities.pullRequests?.map(pr => pr.number), [12]);
        });
    });

    suite('hasAnyEntity', () => {
        test('is false for a missing or empty result', () => {
            assert.strictEqual(hasAnyEntity(undefined), false);
            assert.strictEqual(hasAnyEntity(null), false);
            assert.strictEqual(hasAnyEntity({
                filePaths: [], functionNames: [], errors: [], decisions: [], uris: [], pullRequests: [],
            }), false);
        });

        test('is true when any type carries a value', () => {
            const empty = { filePaths: [], functionNames: [], errors: [], decisions: [], uris: [] };
            assert.strictEqual(hasAnyEntity({ ...empty, filePaths: ['a.ts'] }), true);
            assert.strictEqual(hasAnyEntity({ ...empty, pullRequests: [{ number: 1 }] }), true);
            assert.strictEqual(hasAnyEntity({ ...empty, semantic: ['[tool] Docker'] }), true);
        });
    });
});