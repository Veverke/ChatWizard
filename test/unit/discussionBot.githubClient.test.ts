/**
 * test/unit/discussionBot.githubClient.test.ts
 *
 * Phase 6 — the GraphQL client.
 *
 * Everything GitHub-side lives behind one injectable `fetch`, so this suite pins
 * the four things a maintainer needs to trust it:
 *
 *   1. the requests are shaped exactly as the work plan documents them (the query
 *      strings are asserted, so a rename by GitHub shows up in review);
 *   2. every failure is reported with GitHub's own wording, and an auth failure
 *      names the token and the scopes it needs;
 *   3. pagination walks every page and refuses to loop when GitHub stops making
 *      sense;
 *   4. rate limits are respected — `Retry-After`, the exhausted-quota backoff and
 *      the three-attempt ceiling — with the sleep injected, so no test waits.
 */

import * as assert from 'assert';
import {
    CREATE_DISCUSSION_MUTATION,
    DISCUSSION_PAGE_SIZE,
    DISCUSSIONS_QUERY,
    GITHUB_GRAPHQL_ENDPOINT,
    GitHubError,
    MAX_RATE_LIMIT_ATTEMPTS,
    MAX_RATE_LIMIT_DELAY_MS,
    RATE_LIMIT_BACKOFF_MS,
    REPOSITORY_QUERY,
    createClient,
    rateLimitDelay,
} from '../../src/discussionBot/githubClient';
import type {
    GraphQLFetch,
    GraphQLRequestInit,
    GraphQLResponseLike,
    HeaderLookup,
} from '../../src/discussionBot/githubClient';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const TOKEN = 'ghp_test_token';

interface FetchCall {
    url: string;
    method: string;
    headers: Record<string, string>;
    body: string;
}

type FetchAnswer = { status?: number; body?: string; headers?: Record<string, string> };

/** A `Headers`-shaped lookup over a plain record; names are case-insensitive. */
function headersOf(record: Record<string, string>): HeaderLookup {
    const lower = new Map(Object.entries(record).map(([key, value]) => [key.toLowerCase(), value]));
    return { get: (name: string): string | null => lower.get(name.toLowerCase()) ?? null };
}

/** A recorder that answers `fetch` the way a test says it should. */
function fakeFetch(answers: (call: FetchCall, index: number) => FetchAnswer = () => ({})): {
    fetch: GraphQLFetch;
    calls: FetchCall[];
} {
    const calls: FetchCall[] = [];
    const fetchImpl: GraphQLFetch = async (
        url: string,
        init: GraphQLRequestInit,
    ): Promise<GraphQLResponseLike> => {
        const call: FetchCall = {
            url,
            method: init.method,
            headers: init.headers,
            body: init.body,
        };
        calls.push(call);
        const answer = answers(call, calls.length - 1);
        const status = answer.status ?? 200;
        const text = answer.body ?? '{}';
        return {
            ok: status >= 200 && status < 300,
            status,
            text: async () => text,
            headers: headersOf(answer.headers ?? {}),
        };
    };
    return { fetch: fetchImpl, calls };
}

/** A recorder that never actually waits. */
function fakeSleep(): { sleep: (ms: number) => Promise<void>; delays: number[] } {
    const delays: number[] = [];
    return {
        sleep: async (ms: number): Promise<void> => { delays.push(ms); },
        delays,
    };
}

/** A GraphQL answer carrying `data`. */
function data(body: unknown): FetchAnswer {
    return { body: JSON.stringify({ data: body }) };
}

/** The `{ query, variables }` a call carried. */
function sent(call: FetchCall): { query: string; variables: Record<string, unknown> } {
    return JSON.parse(call.body) as { query: string; variables: Record<string, unknown> };
}

function client(
    fetchImpl: GraphQLFetch,
    sleep: (ms: number) => Promise<void> = async () => undefined,
): ReturnType<typeof createClient> {
    return createClient({
        token: TOKEN,
        owner: 'veverke',
        repo: 'chatwizard',
        fetchImpl,
        sleep,
    });
}

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------

suite('discussionBot githubClient — rate limiting', () => {
    test('no headers at all is not a rate limit', () => {
        assert.strictEqual(rateLimitDelay(undefined), undefined);
        assert.strictEqual(rateLimitDelay(headersOf({})), undefined);
    });

    test('a remaining quota is not a rate limit either', () => {
        assert.strictEqual(rateLimitDelay(headersOf({ 'x-ratelimit-remaining': '42' })), undefined);
    });

    test('Retry-After seconds become milliseconds', () => {
        assert.strictEqual(rateLimitDelay(headersOf({ 'retry-after': '5' })), 5_000);
    });

    test('Retry-After: 0 is a real answer, not an absence', () => {
        assert.strictEqual(rateLimitDelay(headersOf({ 'retry-after': '0' })), 0);
    });

    test('an absurd Retry-After is capped', () => {
        assert.strictEqual(
            rateLimitDelay(headersOf({ 'retry-after': '100000' })),
            MAX_RATE_LIMIT_DELAY_MS,
        );
    });

    test('an exhausted quota backs off exponentially', () => {
        const headers = headersOf({ 'x-ratelimit-remaining': '0' });
        assert.strictEqual(rateLimitDelay(headers, 1), RATE_LIMIT_BACKOFF_MS);
        assert.strictEqual(rateLimitDelay(headers, 2), RATE_LIMIT_BACKOFF_MS * 2);
        assert.strictEqual(rateLimitDelay(headers, 3), RATE_LIMIT_BACKOFF_MS * 4);
    });

    test('the backoff is capped, however many attempts are asked about', () => {
        assert.strictEqual(
            rateLimitDelay(headersOf({ 'x-ratelimit-remaining': '0' }), 20),
            MAX_RATE_LIMIT_DELAY_MS,
        );
    });

    test('Retry-After wins over the backoff, because it is GitHub own instruction', () => {
        assert.strictEqual(
            rateLimitDelay(headersOf({ 'retry-after': '3', 'x-ratelimit-remaining': '0' }), 1),
            3_000,
        );
    });

    test('a non-numeric Retry-After falls back to the backoff', () => {
        assert.strictEqual(
            rateLimitDelay(headersOf({ 'retry-after': 'later', 'x-ratelimit-remaining': '0' }), 2),
            RATE_LIMIT_BACKOFF_MS * 2,
        );
    });
});


// ---------------------------------------------------------------------------
// The request itself
// ---------------------------------------------------------------------------

suite('discussionBot githubClient — the request', () => {
    test('an empty token fails before any request', () => {
        assert.throws(
            () => createClient({ token: '   ', owner: 'o', repo: 'r' }),
            (error: Error) => error instanceof GitHubError
                && error.message.includes('DISCUSSION_BOT_TOKEN')
                && error.message.includes('Discussions'),
        );
    });

    test('an unknown repository fails before any request', () => {
        assert.throws(
            () => createClient({ token: TOKEN, owner: '', repo: '' }),
            /GITHUB_REPOSITORY/,
        );
    });

    test('every request is an authenticated POST of the query and its variables', async () => {
        const fake = fakeFetch(() => data({ ok: true }));
        await client(fake.fetch).graphql('query X { viewer { login } }', { a: 1 });

        assert.strictEqual(fake.calls.length, 1);
        const call = fake.calls[0];
        assert.strictEqual(call.url, GITHUB_GRAPHQL_ENDPOINT);
        assert.strictEqual(call.method, 'POST');
        assert.strictEqual(call.headers.Authorization, `Bearer ${TOKEN}`);
        assert.strictEqual(call.headers['Content-Type'], 'application/json');
        assert.strictEqual(call.headers['User-Agent'], 'chatwizard-discussion-bot');
        assert.deepStrictEqual(sent(call), {
            query: 'query X { viewer { login } }',
            variables: { a: 1 },
        });
    });

    test('a transport failure is reported, not thrown raw', async () => {
        const fetchImpl: GraphQLFetch = async () => { throw new Error('ECONNRESET'); };
        await assert.rejects(
            client(fetchImpl).graphql('query X { a }'),
            /could not be sent: ECONNRESET/,
        );
    });

    test('a 200 carrying errors[] is a failure, in GitHub own words', async () => {
        const fake = fakeFetch(() => ({
            body: JSON.stringify({ errors: [{ message: 'Could not resolve to a node' }] }),
        }));

        await assert.rejects(client(fake.fetch).graphql('query X { a }'), (error: unknown) => {
            assert.ok(error instanceof GitHubError);
            assert.ok(error.message.includes('Could not resolve to a node'));
            assert.deepStrictEqual(error.graphqlErrors, ['Could not resolve to a node']);
            return true;
        });
    });

    test('a 401 names the token and the scopes it needs', async () => {
        const fake = fakeFetch(() => ({
            status: 401,
            body: JSON.stringify({ message: 'Bad credentials' }),
        }));

        await assert.rejects(client(fake.fetch).graphql('query X { a }'), (error: unknown) => {
            assert.ok(error instanceof GitHubError);
            assert.strictEqual(error.status, 401);
            assert.ok(error.message.includes('DISCUSSION_BOT_TOKEN'));
            assert.ok(error.message.includes('Discussions: read/write'));
            return true;
        });
    });

    test('a 403 "Resource not accessible" also names the token', async () => {
        const fake = fakeFetch(() => ({
            status: 403,
            body: JSON.stringify({ message: 'Resource not accessible by personal access token' }),
        }));

        await assert.rejects(
            client(fake.fetch).graphql('query X { a }'),
            /DISCUSSION_BOT_TOKEN/,
        );
    });

    test('an answer that is not JSON is reported as such', async () => {
        const fake = fakeFetch(() => ({ body: '<html>gateway</html>' }));
        await assert.rejects(
            client(fake.fetch).graphql('query X { a }'),
            /did not answer with JSON/,
        );
    });

    test('an answer without a data object is reported as such', async () => {
        const fake = fakeFetch(() => ({ body: JSON.stringify({ data: null }) }));
        await assert.rejects(client(fake.fetch).graphql('query X { a }'), /returned no "data"/);
    });

    test('a 429 waits for Retry-After and then succeeds', async () => {
        const sleep = fakeSleep();
        const fake = fakeFetch((_call, index) => (index === 0
            ? { status: 429, headers: { 'retry-after': '2' }, body: '{}' }
            : data({ ok: true })));

        const result = await client(fake.fetch, sleep.sleep).graphql('query X { a }');

        assert.deepStrictEqual(result, { ok: true });
        assert.strictEqual(fake.calls.length, 2);
        assert.deepStrictEqual(sleep.delays, [2_000]);
    });

    test('a permanently rate-limited request gives up after three attempts', async () => {
        const sleep = fakeSleep();
        const fake = fakeFetch(() => ({
            status: 429,
            headers: { 'retry-after': '0' },
            body: '{}',
        }));

        await assert.rejects(
            client(fake.fetch, sleep.sleep).graphql('query X { a }'),
            /answered 429/,
        );
        assert.strictEqual(fake.calls.length, MAX_RATE_LIMIT_ATTEMPTS);
        assert.strictEqual(sleep.delays.length, MAX_RATE_LIMIT_ATTEMPTS - 1);
    });

    test('a successful answer is never retried, even with the quota exhausted', async () => {
        const sleep = fakeSleep();
        const fake = fakeFetch(() => ({
            ...data({ ok: true }),
            headers: { 'x-ratelimit-remaining': '0' },
        }));

        await client(fake.fetch, sleep.sleep).graphql('query X { a }');
        assert.strictEqual(fake.calls.length, 1);
        assert.deepStrictEqual(sleep.delays, []);
    });

    test('a 500 without a rate-limit header is reported at once', async () => {
        const fake = fakeFetch(() => ({ status: 500, body: '{}' }));
        await assert.rejects(client(fake.fetch).graphql('query X { a }'), /answered 500/);
        assert.strictEqual(fake.calls.length, 1);
    });
});


// ---------------------------------------------------------------------------
// The three calls
// ---------------------------------------------------------------------------

/** A repository node with two categories, the way GitHub answers. */
function repositoryNode(): FetchAnswer {
    return data({
        repository: {
            id: 'R_repo',
            discussionCategories: {
                nodes: [
                    { id: 'DIC_general', name: 'General' },
                    { id: 'DIC_ideas', name: 'Ideas' },
                ],
            },
        },
    });
}

suite('discussionBot githubClient — repository and category', () => {
    test('resolves the repository id and the category id', async () => {
        const fake = fakeFetch(repositoryNode);
        const target = await client(fake.fetch).getRepoAndCategory('Ideas');

        assert.deepStrictEqual(target, {
            repositoryId: 'R_repo',
            categoryId: 'DIC_ideas',
            categoryName: 'Ideas',
        });
        assert.strictEqual(sent(fake.calls[0]).query, REPOSITORY_QUERY);
        assert.deepStrictEqual(sent(fake.calls[0]).variables, {
            owner: 'veverke',
            name: 'chatwizard',
        });
    });

    test('offers the exact match when the name differs only in case', async () => {
        const target = await client(fakeFetch(repositoryNode).fetch).getRepoAndCategory('general');
        assert.strictEqual(target.categoryId, 'DIC_general');
        assert.strictEqual(target.categoryName, 'General');
    });

    test('an unknown category lists the real ones instead of failing silently', async () => {
        await assert.rejects(
            client(fakeFetch(repositoryNode).fetch).getRepoAndCategory('Anouncements'),
            (error: Error) => error.message.includes('available categories: General, Ideas')
                && error.message.includes('publishing.category'),
        );
    });

    test('a repository the token cannot read is reported', async () => {
        const fake = fakeFetch(() => data({ repository: null }));
        await assert.rejects(client(fake.fetch).getRepoAndCategory('General'), /Contents: read/);
    });
});


suite('discussionBot githubClient — discussion titles', () => {
    test('paginates until hasNextPage is false', async () => {
        const fake = fakeFetch((_call, index) => (index === 0
            ? data({
                repository: {
                    discussions: {
                        pageInfo: { hasNextPage: true, endCursor: 'c1' },
                        nodes: [
                            { number: 1, title: 'First', url: 'u1' },
                            { number: 2, title: 'Second', url: 'u2' },
                        ],
                    },
                },
            })
            : data({
                repository: {
                    discussions: {
                        pageInfo: { hasNextPage: false, endCursor: 'c2' },
                        nodes: [{ number: 3, title: 'Third', url: 'u3' }],
                    },
                },
            })));

        const titles = await client(fake.fetch).listDiscussionTitles();

        assert.deepStrictEqual(titles.map((entry) => entry.number), [1, 2, 3]);
        assert.strictEqual(fake.calls.length, 2);
        assert.strictEqual(sent(fake.calls[0]).query, DISCUSSIONS_QUERY);
        assert.deepStrictEqual(sent(fake.calls[0]).variables, {
            owner: 'veverke',
            name: 'chatwizard',
        });
        assert.deepStrictEqual(sent(fake.calls[1]).variables, {
            owner: 'veverke',
            name: 'chatwizard',
            cursor: 'c1',
        });
        assert.ok(DISCUSSIONS_QUERY.includes(`first: ${DISCUSSION_PAGE_SIZE}`));
    });

    test('skips a node without a number or a title instead of recording nonsense', async () => {
        const fake = fakeFetch(() => data({
            repository: {
                discussions: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                        { number: 1, title: 'Fine', url: 'u1' },
                        { title: 'No number' },
                        { number: 2 },
                        null,
                    ],
                },
            },
        }));

        const titles = await client(fake.fetch).listDiscussionTitles();
        assert.deepStrictEqual(titles, [{ number: 1, title: 'Fine', url: 'u1' }]);
    });

    test('a missing url degrades to an empty string rather than dropping the entry', async () => {
        const fake = fakeFetch(() => data({
            repository: {
                discussions: {
                    pageInfo: { hasNextPage: false },
                    nodes: [{ number: 7, title: 'Seventh' }],
                },
            },
        }));

        assert.deepStrictEqual(
            await client(fake.fetch).listDiscussionTitles(),
            [{ number: 7, title: 'Seventh', url: '' }],
        );
    });

    test('another page without a cursor is an error, not a loop', async () => {
        const fake = fakeFetch(() => data({
            repository: {
                discussions: {
                    pageInfo: { hasNextPage: true, endCursor: '' },
                    nodes: [],
                },
            },
        }));

        await assert.rejects(client(fake.fetch).listDiscussionTitles(), /no\s+endCursor/);
        assert.strictEqual(fake.calls.length, 1);
    });

    test('a repository without a discussions connection is reported', async () => {
        const fake = fakeFetch(() => data({ repository: {} }));
        await assert.rejects(client(fake.fetch).listDiscussionTitles(), /discussions of/);
    });
});


suite('discussionBot githubClient — creating a discussion', () => {
    const created: FetchAnswer = data({
        createDiscussion: { discussion: { id: 'D_1', number: 1, url: 'https://x/1' } },
    });

    const input = { repoId: 'R_repo', categoryId: 'DIC_general', title: 'A question', body: 'Body' };

    test('sends the mutation with the four ids and returns the discussion', async () => {
        const fake = fakeFetch(() => created);
        const ref = await client(fake.fetch).createDiscussion(input);

        assert.deepStrictEqual(ref, { id: 'D_1', number: 1, url: 'https://x/1' });
        const payload = sent(fake.calls[0]);
        assert.strictEqual(payload.query, CREATE_DISCUSSION_MUTATION);
        assert.deepStrictEqual(payload.variables, {
            repositoryId: 'R_repo',
            categoryId: 'DIC_general',
            title: 'A question',
            body: 'Body',
        });
    });

    test('an answer without a discussion is reported', async () => {
        const fake = fakeFetch(() => data({ createDiscussion: {} }));
        await assert.rejects(client(fake.fetch).createDiscussion(input), /without a discussion/);
    });

    test('an answer without a number is reported', async () => {
        const fake = fakeFetch(() => data({
            createDiscussion: { discussion: { id: 'D_1', url: 'https://x/1' } },
        }));
        await assert.rejects(client(fake.fetch).createDiscussion(input), /discussion number/);
    });

    test('an answer without a url is reported', async () => {
        const fake = fakeFetch(() => data({
            createDiscussion: { discussion: { id: 'D_1', number: 1 } },
        }));
        await assert.rejects(client(fake.fetch).createDiscussion(input), /discussion url/);
    });
});

// ---------------------------------------------------------------------------
// The documents themselves
// ---------------------------------------------------------------------------

suite('discussionBot githubClient — the query documents', () => {
    test('the repository query asks for the id and the categories', () => {
        assert.ok(REPOSITORY_QUERY.includes('repository(owner: $owner, name: $name)'));
        assert.ok(REPOSITORY_QUERY.includes('discussionCategories(first: 25)'));
        assert.ok(REPOSITORY_QUERY.includes('nodes { id name }'));
    });

    test('the titles query selects exactly number, title and url, and paginates', () => {
        assert.ok(DISCUSSIONS_QUERY.includes('discussions(first: 100, after: $cursor)'));
        assert.ok(DISCUSSIONS_QUERY.includes('pageInfo { hasNextPage endCursor }'));
        assert.ok(DISCUSSIONS_QUERY.includes('nodes { number title url }'));
    });

    test('the mutation is createDiscussion with the four documented inputs', () => {
        assert.ok(CREATE_DISCUSSION_MUTATION.startsWith('mutation'));
        assert.ok(CREATE_DISCUSSION_MUTATION.includes('createDiscussion(input:'));
        for (const field of ['repositoryId', 'categoryId', 'title', 'body']) {
            assert.ok(CREATE_DISCUSSION_MUTATION.includes(field), field);
        }
        assert.ok(CREATE_DISCUSSION_MUTATION.includes('discussion { id number url }'));
    });
});

