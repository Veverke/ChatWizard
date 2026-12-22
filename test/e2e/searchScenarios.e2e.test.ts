// test/e2e/searchScenarios.e2e.test.ts
//
// End-to-end scenarios for the keyword ("Chat Wizard: Search") feature: the
// search box a user actually types into.
//
// The suite deliberately mirrors how people search a chat history — a PR
// number, a piece of a link, a library name, an error id, a file path — instead
// of only well-formed multi-word English phrases. Those shapes are where the
// engine used to go quiet:
//
//   * a term present in exactly ONE session (every PR number, error id and URL
//     slug) lived in the hapax store and was never consulted by `search()`, so
//     the query returned nothing until a second chat happened to mention it;
//   * the index is filled progressively (cache restore → watcher batch → archive
//     batch), and an empty list looked identical to "not indexed yet".
//
// Both are reported as scenarios below so a regression shows up as a failing
// scenario rather than as "search feels flaky".

import * as assert from 'assert';

import { FullTextSearchEngine } from '../../src/search/fullTextEngine';
import {
    buildSearchItems,
    buildSearchNotices,
    isSearchIndexIncomplete,
} from '../../src/search/searchPanel';
import { SearchIndexStatus, SearchResponse } from '../../src/search/types';
import { Message, Session, SessionSummary } from '../../src/types/index';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let _idCounter = 0;

function makeMessage(role: 'user' | 'assistant', content: string, removed?: boolean): Message {
    return {
        id: `msg-${++_idCounter}`,
        role,
        content,
        codeBlocks: [],
        ...(removed ? { removed: true } : {}),
    };
}

interface SessionOpts {
    source?: string;
    workspaceId?: string;
    workspacePath?: string;
    title?: string;
    updatedAt?: string;
}

function makeSession(id: string, messages: Message[], opts: SessionOpts = {}): Session {
    return {
        id,
        title: opts.title ?? `Session ${id}`,
        source: (opts.source ?? 'copilot') as Session['source'],
        workspaceId: opts.workspaceId ?? 'ws-default',
        workspacePath: opts.workspacePath,
        messages,
        filePath: `/fake/${id}.jsonl`,
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: opts.updatedAt ?? '2024-06-01T00:00:00.000Z',
    };
}

function makeTranscript(...lines: string[]): Message[] {
    return lines.map(line => makeMessage('user', line));
}

function makeSummary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
    return {
        id,
        title: `Session ${id}`,
        source: 'copilot',
        workspaceId: 'ws-default',
        filePath: `/fake/${id}.jsonl`,
        messageCount: 1,
        userMessageCount: 1,
        assistantMessageCount: 0,
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-06-01T00:00:00.000Z',
        ...overrides,
    };
}

function responseOf(engine: FullTextSearchEngine, text: string): SearchResponse {
    return engine.search({ text });
}

function sessionIdsOf(engine: FullTextSearchEngine, text: string): string[] {
    return responseOf(engine, text).results.map(r => r.sessionId);
}


// ---------------------------------------------------------------------------
// A. Term shapes — what people actually paste into the search box
// ---------------------------------------------------------------------------

suite('Search scenarios — exact term shapes', () => {

    test('a single word that only one chat mentions is found (hapax regression)', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-tf', makeTranscript('Can you check the terraform plan output?')));

        assert.deepStrictEqual(sessionIdsOf(engine, 'terraform'), ['s-tf']);
    });

    test('a bare PR number is found', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-pr', makeTranscript('Please review PR #148 in the devops repo')));

        const { results, totalCount } = responseOf(engine, '148');
        assert.strictEqual(totalCount, 1);
        assert.strictEqual(results[0].sessionId, 's-pr');
        assert.strictEqual(results[0].messageIndex, 0);
    });

    test('a PR reference with its marker (#148) is found', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-pr', makeTranscript('Please review PR #148 in the devops repo')));

        assert.deepStrictEqual(sessionIdsOf(engine, '#148'), ['s-pr']);
    });

    test('a compound PR phrase (PR #148) is found', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-pr', makeTranscript('Please review PR #148 in the devops repo')));

        assert.deepStrictEqual(sessionIdsOf(engine, 'PR #148'), ['s-pr']);
    });

    test('a number mentioned by two chats returns both, newest first', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-old', makeTranscript('rolled back build 148'), { updatedAt: '2024-02-01T00:00:00.000Z' }));
        engine.index(makeSession('s-new', makeTranscript('shipped build 148'),    { updatedAt: '2024-09-01T00:00:00.000Z' }));

        const { results, totalCount } = responseOf(engine, '148');
        assert.strictEqual(totalCount, 2);
        assert.deepStrictEqual(results.map(r => r.sessionId), ['s-new', 's-old']);
    });

    test('a full URL is found', () => {
        const engine = new FullTextSearchEngine();
        const url = 'https://github.com/acme/devops/pull/148';
        engine.index(makeSession('s-url', makeTranscript(`See ${url} for details`)));

        assert.deepStrictEqual(sessionIdsOf(engine, url), ['s-url']);
    });

    test('part of a URL (the /pull/148 suffix) is found', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-url', makeTranscript('See https://github.com/acme/devops/pull/148 for details')));

        assert.deepStrictEqual(sessionIdsOf(engine, '/pull/148'), ['s-url']);
    });

    test('part of a URL (host + repo path) is found', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-url', makeTranscript('See https://github.com/acme/devops/pull/148 for details')));

        assert.deepStrictEqual(sessionIdsOf(engine, 'github.com/acme/devops'), ['s-url']);
    });

    test('a file path fragment is found', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-path', makeTranscript('the pipeline lives in src/devops/pipeline.yml today')));

        assert.deepStrictEqual(sessionIdsOf(engine, 'src/devops/pipeline.yml'), ['s-path']);
    });

    test('a term with special characters (C++) is found literally', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-cpp', makeTranscript('the parser is written in C++ now')));
        engine.index(makeSession('s-c',   makeTranscript('the parser is written in C now')));

        const ids = sessionIdsOf(engine, 'C++');
        assert.ok(ids.includes('s-cpp'), 'C++ must match the C++ chat');
        assert.ok(!ids.includes('s-c'),  'C++ must not match the plain C chat');
    });

    test('a dotted acronym is found in either spelling (S.O.L.I.D / SOLID)', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-dotted', makeTranscript('We follow S.O.L.I.D principles here')));
        engine.index(makeSession('s-plain',  makeTranscript('SOLID principles matter in this service')));

        const ids = sessionIdsOf(engine, 'S.O.L.I.D');
        assert.ok(ids.includes('s-dotted'), 'dotted spelling must be found');
        assert.ok(ids.includes('s-plain'),  'de-dotted spelling must be found too');
    });

    test('a non-ASCII term is found literally', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-jp', makeTranscript('the report is written in 日本語 for the client')));

        assert.deepStrictEqual(sessionIdsOf(engine, '日本語'), ['s-jp']);
    });

    test('a hyphenated compound term is found', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-e2e', makeTranscript('run the e2e-tests suite nightly')));

        assert.deepStrictEqual(sessionIdsOf(engine, 'e2e-tests'), ['s-e2e']);
    });

    test('a snake_case identifier is found', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-col', makeTranscript('the user_id column is null in production')));

        assert.deepStrictEqual(sessionIdsOf(engine, 'user_id'), ['s-col']);
    });

    test('plain-text search is case-insensitive', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-docker', makeTranscript('DOCKER refuses to start after reboot')));

        // The session id also contains the term, so the title posting adds a
        // second (title) hit for the same chat — compare distinct session ids.
        assert.deepStrictEqual([...new Set(sessionIdsOf(engine, 'docker'))], ['s-docker']);
        assert.deepStrictEqual([...new Set(sessionIdsOf(engine, 'DoCkEr'))], ['s-docker']);
    });

    test('a long hash (beyond the tokenizer limit) is found literally', () => {
        const engine = new FullTextSearchEngine();
        const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff00';
        engine.index(makeSession('s-sha', makeTranscript(`the failing commit is ${sha}`)));

        assert.deepStrictEqual(sessionIdsOf(engine, sha), ['s-sha']);
    });

    test('a single character is refused (it would match everything)', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-1', makeTranscript('a b c d e')));

        assert.strictEqual(responseOf(engine, 'a').totalCount, 0);
    });

    test('a whitespace-only query returns nothing', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-1', makeTranscript('anything at all')));

        assert.strictEqual(responseOf(engine, '   ').totalCount, 0);
    });

    test('a contiguous phrase is found, the same words out of order are not', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-phrase', makeTranscript('the docker container refuses to start after reboot')));

        assert.deepStrictEqual(sessionIdsOf(engine, 'refuses to start'), ['s-phrase'],
            'contiguous phrase must match');
        assert.deepStrictEqual(sessionIdsOf(engine, 'docker start'), [],
            'strict mode matches a phrase, not an unordered set of words');
    });

    test('a unique chat title is searchable by a word from it', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-title', makeTranscript('unrelated body text'), {
            title: 'Test Edge Observability Dashboard workflow',
        }));

        const { results } = responseOf(engine, 'Observability');
        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0].sessionId, 's-title');
        assert.strictEqual(results[0].messageIndex, -1, 'title hits use the -1 sentinel');
    });
});

// ---------------------------------------------------------------------------
// B. Workspace isolation — the "148 in c:/src/devops" report
// ---------------------------------------------------------------------------

suite('Search scenarios — workspace isolation', () => {

    test('a PR number in two workspaces: unfiltered finds both, the workspace filter narrows to one', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-devops', makeTranscript('PR #148 merged into main'), {
            workspaceId: 'c:/src/devops',
            workspacePath: 'c:/src/devops',
        }));
        engine.index(makeSession('s-other', makeTranscript('PR #148 reverted'), {
            workspaceId: 'c:/src/other',
            workspacePath: 'c:/src/other',
        }));

        assert.strictEqual(responseOf(engine, '148').totalCount, 2, 'unfiltered search sees both workspaces');

        const scoped = engine.search({ text: '148', filter: { workspaceId: 'c:/src/devops' } });
        assert.deepStrictEqual(scoped.results.map(r => r.sessionId), ['s-devops']);
    });

    test('the reported scenario: a rare term is found before the rest of the history is indexed', () => {
        // Only part of the devops history has reached the index yet — exactly the
        // state the user searched in when "148" came back empty.
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-only', makeTranscript('Should we ship PR #148 today?'), {
            workspaceId: 'c:/src/devops',
            workspacePath: 'c:/src/devops',
        }));

        const status: SearchIndexStatus = {
            indexedSessions: engine.size,
            totalSessions: 120,
            isIndexing: true,
        };
        assert.strictEqual(isSearchIndexIncomplete(status), true);

        const response = engine.search({ text: '148', filter: { workspaceId: 'c:/src/devops' } });
        assert.deepStrictEqual(response.results.map(r => r.sessionId), ['s-only'],
            'a term in a single indexed chat must already be found');

        // The remaining chats arrive later; the same query must keep working and
        // simply gain the additional matches.
        engine.index(makeSession('s-later', makeTranscript('PR #148 is blocked on review'), {
            workspaceId: 'c:/src/devops',
            workspacePath: 'c:/src/devops',
        }));
        const grown = engine.search({ text: '148', filter: { workspaceId: 'c:/src/devops' } });
        assert.strictEqual(grown.totalCount, 2, 'results grow as sessions are indexed');
    });

    test('a workspace filter that matches nothing returns no results', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-devops', makeTranscript('PR #148 merged into main'), { workspaceId: 'c:/src/devops' }));

        const scoped = engine.search({ text: '148', filter: { workspaceId: 'c:/src/elsewhere' } });
        assert.strictEqual(scoped.totalCount, 0);
        assert.deepStrictEqual(scoped.results, []);
        // Counts are taken over the whole result set, so a miss also reports an
        // empty per-session count map.
        assert.strictEqual(scoped.matchesBySession?.size, 0);
    });

    test('the workspace folder path is not chat content — filter by workspace instead', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-quiet', makeTranscript('hello world'), {
            workspaceId: 'c:/src/devops',
            workspacePath: 'c:/src/devops',
        }));

        assert.strictEqual(responseOf(engine, 'c:/src/devops').totalCount, 0,
            'the folder path is session metadata, not indexed message text');
        assert.deepStrictEqual(
            engine.search({ text: 'hello', filter: { workspaceId: 'c:/src/devops' } }).results.map(r => r.sessionId),
            ['s-quiet'],
        );
    });

// ---------------------------------------------------------------------------
// C. Readiness — "is it not ready, or does it have no matches?"
// ---------------------------------------------------------------------------

suite('Search scenarios — index readiness feedback', () => {

    const complete: SearchIndexStatus = { indexedSessions: 120, totalSessions: 120, isIndexing: false };

    test('an index counts as incomplete while indexing or while sessions are missing', () => {
        assert.strictEqual(isSearchIndexIncomplete({ indexedSessions: 0,   totalSessions: 0,   isIndexing: true  }), true);
        assert.strictEqual(isSearchIndexIncomplete({ indexedSessions: 2,   totalSessions: 10,  isIndexing: true  }), true);
        assert.strictEqual(isSearchIndexIncomplete({ indexedSessions: 2,   totalSessions: 10,  isIndexing: false }), true);
        assert.strictEqual(isSearchIndexIncomplete({ indexedSessions: 10,  totalSessions: 10,  isIndexing: true  }), true);
        assert.strictEqual(isSearchIndexIncomplete({ indexedSessions: 10,  totalSessions: 10,  isIndexing: false }), false);
    });

    test('nothing indexed yet → a spinner row says the index is being built', () => {
        const rows = buildSearchNotices(
            { results: [], totalCount: 0 },
            '148',
            { indexedSessions: 0, totalSessions: 0, isIndexing: true },
        );

        assert.strictEqual(rows.length, 1);
        assert.ok(rows[0].label.includes('$(loading~spin)'), 'spinner codicon is used');
        assert.ok(rows[0].label.includes('Building the search index'), `unexpected label: ${rows[0].label}`);
        assert.strictEqual(rows[0].alwaysShow, true, 'notice must survive QuickPick input filtering');
        assert.strictEqual(rows[0].result, undefined, 'notice must not be selectable');
    });

    test('no matches while the index is still filling → "still loading", never a bare empty list', () => {
        const rows = buildSearchNotices(
            { results: [], totalCount: 0 },
            '148',
            { indexedSessions: 3, totalSessions: 40, isIndexing: true },
        );

        assert.strictEqual(rows.length, 1);
        assert.ok(rows[0].label.includes('$(loading~spin)'), 'spinner codicon is used');
        assert.ok(rows[0].label.includes('still loading'), `unexpected label: ${rows[0].label}`);
        assert.ok((rows[0].description ?? '').includes('3 of 40 sessions indexed'),
            `progress must be visible: ${rows[0].description}`);
    });

    test('no matches on a complete index → an explicit "No matches" row with a hint', () => {
        const rows = buildSearchNotices({ results: [], totalCount: 0 }, 'xyzzy_nonexistent', complete);

        assert.strictEqual(rows.length, 1);
        assert.ok(rows[0].label.includes('$(search) No matches'), `unexpected label: ${rows[0].label}`);
        assert.ok(rows[0].label.includes('xyzzy_nonexistent'), 'the query is echoed back');
        assert.ok((rows[0].detail ?? '').includes('/ for a regex'), 'the hint explains regex mode');
        assert.ok((rows[0].description ?? '').includes('120 sessions searched'));
    });

    test('matches on a partial index → a spinner row warns that more matches may appear', () => {
        const rows = buildSearchNotices(
            { results: [], totalCount: 4 },
            '148',
            { indexedSessions: 3, totalSessions: 40, isIndexing: true },
        );

        assert.strictEqual(rows.length, 1);
        assert.ok(rows[0].label.includes('$(loading~spin)'));
        assert.ok(rows[0].label.includes('more matches may appear'), `unexpected label: ${rows[0].label}`);
    });

    test('a complete index with matches adds no notice rows', () => {
        const rows = buildSearchNotices({ results: [], totalCount: 4 }, '148', complete);
        assert.deepStrictEqual(rows, []);
    });

    test('without an index status the panel still explains an empty result set', () => {
        const rows = buildSearchNotices({ results: [], totalCount: 0 }, '148');
        assert.strictEqual(rows.length, 1);
        assert.ok(rows[0].label.includes('No matches'));
    });

    test('a long pasted query is shortened in the notice row', () => {
        const longQuery = 'a'.repeat(200);
        const rows = buildSearchNotices({ results: [], totalCount: 0 }, longQuery, complete);

        assert.ok(rows[0].label.length < 100, 'notice stays a single readable line');
        assert.ok(rows[0].label.includes('…'), 'the shortened query is marked with an ellipsis');
    });

    test('notice rows are prepended to the preview rows and stay non-selectable', () => {
        const response: SearchResponse = {
            totalCount: 1,
            results: [{
                sessionId: 's-1',
                messageIndex: 0,
                messageRole: 'user',
                snippet: 'PR #148 merged',
                matchStart: 3,
                matchEnd: 7,
                score: 1,
            }],
        };
        const summaryMap = new Map([[ 's-1', makeSummary('s-1') ]]);

        const items = [
            ...buildSearchNotices(response, '148', { indexedSessions: 1, totalSessions: 9, isIndexing: true }),
            ...buildSearchItems(response, summaryMap),
        ];

        assert.strictEqual(items.length, 2);
        assert.strictEqual(items[0].result, undefined, 'the notice row is not a result');
        assert.ok(items[0].alwaysShow);
        assert.strictEqual(items[1].result?.sessionId, 's-1', 'the matched session is selectable');
    });
});


// ---------------------------------------------------------------------------
// D. Snippets and highlight ranges — the match must be where the preview says
// ---------------------------------------------------------------------------

suite('Search scenarios — snippets and highlights', () => {

    test('a number hit points at the number inside the snippet', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-pr', makeTranscript('Long preamble. Please review PR #148 in the devops repo before Friday.')));

        const [hit] = engine.search({ text: '148' }).results;
        assert.strictEqual(hit.snippet.slice(hit.matchStart, hit.matchEnd), '148');
    });

    test('a URL hit points at the whole URL inside the snippet', () => {
        const engine = new FullTextSearchEngine();
        const url = 'https://github.com/acme/devops/pull/148';
        engine.index(makeSession('s-url', makeTranscript(`Long preamble. Open ${url} for details please.`)));

        const [hit] = engine.search({ text: url }).results;
        assert.strictEqual(hit.snippet.slice(hit.matchStart, hit.matchEnd), url);
    });

    test('a title hit reports the whole title as its snippet', () => {
        const engine = new FullTextSearchEngine();
        const title = 'Test Edge Observability Dashboard workflow';
        engine.index(makeSession('s-title', makeTranscript('body without the term'), { title }));

        const [hit] = engine.search({ text: 'Observability' }).results;
        assert.strictEqual(hit.snippet, title);
        assert.strictEqual(hit.matchStart, 0);
        assert.strictEqual(hit.matchEnd, title.length);
        assert.strictEqual(hit.messageRole, 'user');
    });

    test('the QuickPick highlight range covers the searched term in the detail line', () => {
        const response: SearchResponse = {
            totalCount: 1,
            results: [{
                sessionId: 's-1',
                messageIndex: 0,
                messageRole: 'user',
                snippet: 'Please review PR #148 in the devops repo',
                matchStart: 18,
                matchEnd: 21,
                score: 1,
            }],
        };
        const summaryMap = new Map([[ 's-1', makeSummary('s-1', { title: 'PR review' }) ]]);

        const [item] = buildSearchItems(response, summaryMap);
        const highlight = (item as unknown as { highlights: { detail: number[][] } }).highlights.detail[0];

        assert.strictEqual(item.detail!.slice(highlight[0], highlight[1]), '148',
            'the highlighted slice must be exactly the matched term');
    });
});


// ---------------------------------------------------------------------------
// E. Filters, roles, removed turns, regex, caps and lifecycle
// ---------------------------------------------------------------------------

suite('Search scenarios — filters and modes', () => {

    test('searchPrompts:false and searchResponses:false restrict the searched role', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-roles', [
            makeMessage('user',      'the deploy script lives in tools/deploy.sh'),
            makeMessage('assistant', 'the deploy script lives in tools/deploy.sh'),
        ]));

        assert.strictEqual(responseOf(engine, 'deploy script').totalCount, 2);

        const promptsOnly = engine.search({ text: 'deploy script', filter: { searchPrompts: true, searchResponses: false } });
        assert.deepStrictEqual(promptsOnly.results.map(r => r.messageRole), ['user']);

        const responsesOnly = engine.search({ text: 'deploy script', filter: { searchPrompts: false, searchResponses: true } });
        assert.deepStrictEqual(responsesOnly.results.map(r => r.messageRole), ['assistant']);
    });

    test('the source filter keeps only chats from that assistant', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-copilot', makeTranscript('PR #148 merged'), { source: 'copilot' }));
        engine.index(makeSession('s-claude',  makeTranscript('PR #148 merged'), { source: 'claude' }));

        assert.deepStrictEqual(
            engine.search({ text: '148', filter: { source: 'claude' } }).results.map(r => r.sessionId),
            ['s-claude'],
        );
    });

    test('date filters exclude sessions outside the range', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-old', makeTranscript('PR #148 shipped'), { updatedAt: '2023-03-01T00:00:00.000Z' }));
        engine.index(makeSession('s-new', makeTranscript('PR #148 shipped'), { updatedAt: '2025-03-01T00:00:00.000Z' }));

        const recent = engine.search({ text: '148', filter: { dateFrom: '2025-01-01T00:00:00.000Z' } });
        assert.deepStrictEqual(recent.results.map(r => r.sessionId), ['s-new']);

        const historical = engine.search({ text: '148', filter: { dateTo: '2024-01-01T00:00:00.000Z' } });
        assert.deepStrictEqual(historical.results.map(r => r.sessionId), ['s-old']);
    });

    test('regex mode matches a pattern across words', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-regex', makeTranscript('the deploy fails at 03:15 every night')));

        const { results } = engine.search({ text: 'deploy.*03:15', isRegex: true });
        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0].sessionId, 's-regex');
    });

    test('regex mode is case-sensitive while plain text is not', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-case', makeTranscript('Docker refuses to start')));

        assert.strictEqual(engine.search({ text: 'DOCKER' }).totalCount, 1, 'plain text ignores case');
        assert.strictEqual(engine.search({ text: 'DOCKER', isRegex: true }).totalCount, 0,
            'regex mode uses the pattern as written');
        assert.strictEqual(engine.search({ text: 'Docker', isRegex: true }).totalCount, 1);
    });

    test('an invalid or ReDoS-prone regex returns no results instead of throwing', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-x', makeTranscript('aaaaaaaaaaaaaaaaab')));

        assert.deepStrictEqual(engine.search({ text: '[invalid(', isRegex: true }), { results: [], totalCount: 0 });
        assert.deepStrictEqual(engine.search({ text: '(a+)+b',   isRegex: true }), { results: [], totalCount: 0 });
    });


    test('removed turns are not searchable', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-removed', [
            makeMessage('user', 'PR #148 merged yesterday', true),
            makeMessage('assistant', 'Acknowledged.'),
        ]));

        assert.strictEqual(responseOf(engine, '148').totalCount, 0);
    });

    test('results are capped while totalCount reports the full match count', () => {
        const engine = new FullTextSearchEngine();
        for (let i = 0; i < 505; i++) {
            engine.index(makeSession(`s-cap-${i}`, makeTranscript(`sharedterm entry ${i}`)));
        }

        const { results, totalCount } = responseOf(engine, 'sharedterm');
        assert.strictEqual(results.length, 500);
        assert.strictEqual(totalCount, 505);
    });

    test('re-indexing a chat replaces its searchable content', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-mut', makeTranscript('kubernetes rollout in progress')));
        assert.deepStrictEqual(sessionIdsOf(engine, 'kubernetes'), ['s-mut']);

        engine.index(makeSession('s-mut', makeTranscript('terraform rollout in progress'), {
            updatedAt: '2024-12-31T00:00:00.000Z',
        }));

        assert.strictEqual(responseOf(engine, 'kubernetes').totalCount, 0, 'the old term is gone');
        assert.deepStrictEqual(sessionIdsOf(engine, 'terraform'), ['s-mut'], 'the new term is found');
    });

    test('remove() and clear() drop the affected chats from results', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-a', makeTranscript('PR #148 merged')));
        engine.index(makeSession('s-b', makeTranscript('PR #148 reverted')));

        engine.remove('s-a');
        assert.deepStrictEqual(sessionIdsOf(engine, '148'), ['s-b']);

        engine.clear();
        assert.strictEqual(responseOf(engine, '148').totalCount, 0);
        assert.strictEqual(engine.size, 0);
    });
});

// ---------------------------------------------------------------------------
// F. Entity filters (error ids, file paths, decisions)
// ---------------------------------------------------------------------------

suite('Search scenarios — entity filters', () => {

    test('entityType/entityValue narrows the result to chats whose entities match', () => {
        const engine = new FullTextSearchEngine();
        engine.index(makeSession('s-with-entity', makeTranscript('PR #148 merged into main')));
        engine.index(makeSession('s-without',     makeTranscript('PR #148 reverted')));

        engine.setMetadataGetter(id => id === 's-with-entity'
            ? { entities: { filePaths: ['src/search/fullTextEngine.ts'], functionNames: [], errors: [], decisions: [] } }
            : undefined);

        const scoped = engine.search({
            text: '148',
            filter: { entityType: 'filePaths', entityValue: 'fullTextEngine' },
        });

        assert.deepStrictEqual(scoped.results.map(r => r.sessionId), ['s-with-entity']);
    });
});

});
