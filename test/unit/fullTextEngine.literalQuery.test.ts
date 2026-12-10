// test/unit/fullTextEngine.literalQuery.test.ts
//
// Search queries the word index cannot express.
//
// The regression: searching `S.O.L.I.D` in the sessions search returned nothing,
// although the term sits in the transcript. `tokenize()` splits on every
// non-word character and keeps only tokens of two or more characters, so
// `S.O.L.I.D` became an empty token list — and an empty token list was answered
// with "no results" without reading a single message. Nothing to do with regex:
// plain-text search simply had no path for a query made of punctuation and
// single letters.

import * as assert from 'assert';
import { FullTextSearchEngine, literalQueryVariants } from '../../src/search/fullTextEngine';
import { Session } from '../../src/types/index';

function makeSession(id: string, contents: string[], overrides: Partial<Session> = {}): Session {
    return {
        id,
        title: overrides.title ?? `Session ${id}`,
        source: 'cline',
        workspaceId: 'ws1',
        workspacePath: '/ws1',
        messages: contents.map((content, i) => ({
            id: `${id}-${i}`,
            role: i % 2 === 0 ? 'user' : 'assistant',
            content,
            codeBlocks: [],
        })),
        filePath: `/ws1/${id}`,
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        ...overrides,
    };
}

suite('FullTextSearchEngine – queries with no word tokens', () => {
    test('a dotted acronym finds the chat that contains it', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s1', ['Which principles do we follow here?']));
        engine.index(makeSession('s2', ['We follow S.O.L.I.D principles in this service']));

        const response = engine.search({ text: 'S.O.L.I.D' });

        assert.strictEqual(response.totalCount, 1);
        assert.strictEqual(response.results[0].sessionId, 's2');
        assert.strictEqual(response.results[0].messageIndex, 0);
        assert.match(response.results[0].snippet, /S\.O\.L\.I\.D/);
    });

    test('the de-dotted spelling is searched too (S.O.L.I.D → SOLID)', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s1', ['The SOLID principles matter here']));

        const response = engine.search({ text: 'S.O.L.I.D' });

        assert.strictEqual(response.totalCount, 1, 'S.O.L.I.D has to reach a chat that spells it SOLID');
        assert.strictEqual(response.results[0].sessionId, 's1');
    });

    test('a term with a plus sign is matched literally', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s1', ['the parser is written in C++ now']));
        engine.index(makeSession('s2', ['the parser is written in C now']));

        const response = engine.search({ text: 'C++' });

        assert.strictEqual(response.totalCount, 1);
        assert.strictEqual(response.results[0].sessionId, 's1');
    });

    test('a single character is still refused (it matches everywhere)', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s1', ['a b c d e']));

        assert.strictEqual(engine.search({ text: 's' }).totalCount, 0);
        assert.strictEqual(engine.search({ text: ' ' }).totalCount, 0);
    });

    test('filters and removed turns still apply on the literal path', () => {
        const engine = new FullTextSearchEngine();
        const session = makeSession('s1', ['S.O.L.I.D in a user prompt', 'S.O.L.I.D in a response']);
        engine.index(session);

        assert.strictEqual(engine.search({ text: 'S.O.L.I.D', filter: { searchPrompts: false } }).totalCount, 1);
        assert.strictEqual(engine.search({ text: 'S.O.L.I.D', filter: { source: 'roocode' } }).totalCount, 0);

        const onlyUser = engine.search({ text: 'S.O.L.I.D', filter: { searchResponses: false } });
        assert.strictEqual(onlyUser.totalCount, 1);
        assert.strictEqual(onlyUser.results[0].messageRole, 'user');

        // Feature 51 — a removed turn is not searchable.
        session.messages[0].removed = true;
        assert.strictEqual(engine.search({ text: 'S.O.L.I.D', filter: { searchResponses: false } }).totalCount, 0);
    });

    test('a query with real words keeps using the word index', () => {
        const engine = new FullTextSearchEngine();
        // Two sessions, so the token clears MIN_DOC_FREQ and is promoted into
        // the inverted index — the path a word query has always taken.
        engine.index(makeSession('s1', ['docker compose up', 'the SOLID principles']));
        engine.index(makeSession('s2', ['docker build .']));

        const response = engine.search({ text: 'docker' });
        assert.strictEqual(response.totalCount, 2);
        assert.deepStrictEqual(response.results.map(r => r.sessionId).sort(), ['s1', 's2']);
    });

    test('regex mode is unaffected (the dots are the caller\'s business)', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s1', ['We follow S.O.L.I.D principles']));

        assert.strictEqual(engine.search({ text: 'S\\.O\\.L\\.I\\.D', isRegex: true }).totalCount, 1);
    });
});

suite('literalQueryVariants', () => {
    test('a letter-by-letter acronym gains its joined form', () => {
        assert.deepStrictEqual(literalQueryVariants('S.O.L.I.D'), ['S.O.L.I.D', 'SOLID']);
        assert.deepStrictEqual(literalQueryVariants('U.S.A.'), ['U.S.A.', 'USA']);
    });

    test('anything else is searched exactly as typed', () => {
        assert.deepStrictEqual(literalQueryVariants('C++'), ['C++']);
        assert.deepStrictEqual(literalQueryVariants('foo.bar'), ['foo.bar']);
        assert.deepStrictEqual(literalQueryVariants('S.O.L.I.D principles'), ['S.O.L.I.D principles']);
    });
});
