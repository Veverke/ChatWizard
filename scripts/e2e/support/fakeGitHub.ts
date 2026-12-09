/**
 * scripts/e2e/support/fakeGitHub.ts
 *
 * A local HTTP stand-in for the two GitHub surfaces the pipeline uses: the GraphQL
 * Discussions API and the REST pull-request API.
 *
 * Why a real server instead of a stubbed `fetch`: the scenarios have to exercise
 * the transport the workflows actually take — real sockets, real JSON, real
 * pagination, real `Authorization` headers, real non-2xx handling — because that is
 * where the failures live that a unit test with an injected fetch cannot see
 * (a `GET` that carries a body, a token header that never got set, a `head` filter
 * encoded the wrong way). `GITHUB_API_URL` / `GITHUB_GRAPHQL_URL` point the CLIs
 * here, which is exactly how a GitHub Enterprise Server install would.
 */

import * as http from 'http';
import type { AddressInfo } from 'net';

/** A discussion node, as both the dedup query and the analytics query read it. */
export interface DiscussionNode {
    number: number;
    title: string;
    url: string;
    createdAt: string;
    isAnswered: boolean;
    category: { name: string };
    comments: { totalCount: number };
    reactions: { totalCount: number };
    upvoteCount: number;
}

/** A pull request the fake remembers, so a rerun can be seen updating it. */
export interface PullRequestRecord {
    number: number;
    title: string;
    body: string;
    head: string;
    base: string;
    state: string;
    url: string;
}

/** One GraphQL round trip. */
export interface RecordedGraphQL {
    query: string;
    variables: Record<string, unknown>;
    authorization: string;
}

/** One REST round trip. */
export interface RecordedRest {
    method: string;
    path: string;
    authorization: string;
    body: unknown;
}

/** A Discussion the pipeline created. */
export interface CreatedDiscussion {
    title: string;
    body: string;
    categoryId: string;
}

/** A canned failure, consumed by the next GraphQL request. */
export interface GraphQLFault {
    status: number;
    body: unknown;
}

/** The handle a scenario uses. */
export interface FakeGitHub {
    /** `http://127.0.0.1:<port>`. */
    url: string;
    /** `http://127.0.0.1:<port>/graphql`. */
    graphqlUrl: string;
    /** `http://127.0.0.1:<port>/api/v3` — the GHES shape, so the path join is tested. */
    apiBase: string;
    /** What the repository's discussions look like right now. */
    discussions: DiscussionNode[];
    /** Open pull requests, newest last. */
    pulls: PullRequestRecord[];
    /** Every discussion the pipeline created, in order. */
    created: CreatedDiscussion[];
    graphqlCalls: RecordedGraphQL[];
    restCalls: RecordedRest[];
    /** Queued failures; each is consumed by one GraphQL request. */
    faults: GraphQLFault[];
    close(): Promise<void>;
}

/** The categories the fake repository has; `General` is the one the config names. */
const CATEGORIES = [
    { id: 'DIC_kwDOGeneral', name: 'General' },
    { id: 'DIC_kwDOIdeas', name: 'Ideas' },
];

const REPOSITORY_ID = 'R_kgDOChatWizard';

function send(response: http.ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body);
    response.writeHead(status, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(text),
    });
    response.end(text);
}

function readBody(request: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        request.on('error', reject);
    });
}

/** A GraphQL answer, or the one queued failure. */
function answerGraphQL(fake: FakeGitHub, query: string, variables: Record<string, unknown>,
    response: http.ServerResponse): void {
    const fault = fake.faults.shift();
    if (fault !== undefined) {
        send(response, fault.status, fault.body);
        return;
    }

    if (query.includes('discussionCategories')) {
        send(response, 200, {
            data: { repository: { id: REPOSITORY_ID, discussionCategories: { nodes: CATEGORIES } } },
        });
        return;
    }

    if (query.includes('createDiscussion')) {
        const title = String(variables['title'] ?? '');
        const body = String(variables['body'] ?? '');
        fake.created.push({ title, body, categoryId: String(variables['categoryId'] ?? '') });
        const number = 100 + fake.created.length;
        fake.discussions.push({
            number,
            title,
            url: `https://github.com/veverke/ChatWizard/discussions/${number}`,
            createdAt: new Date().toISOString(),
            isAnswered: false,
            category: { name: 'General' },
            comments: { totalCount: 0 },
            reactions: { totalCount: 0 },
            upvoteCount: 0,
        });
        send(response, 200, {
            data: {
                createDiscussion: {
                    discussion: {
                        id: `D_kwDO${number}`,
                        number,
                        url: `https://github.com/veverke/ChatWizard/discussions/${number}`,
                    },
                },
            },
        });
        return;
    }

    // The dedup query and the analytics query share this shape: one page, no cursor.
    send(response, 200, {
        data: {
            repository: {
                discussions: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: fake.discussions,
                },
            },
        },
    });
}

/** The REST half: just the three pull-request routes `prPublisher` sends. */
function answerRest(fake: FakeGitHub, method: string, pathname: string, search: URLSearchParams,
    body: unknown, response: http.ServerResponse): void {
    const match = /^\/api\/v3\/repos\/([^/]+)\/([^/]+)\/(.+)$/.exec(pathname);
    if (match === null) {
        send(response, 404, { message: `the fake has no route for ${method} ${pathname}` });
        return;
    }
    const [, , , rest] = match;

    if (method === 'GET' && rest === 'pulls') {
        const head = search.get('head') ?? '';
        const state = search.get('state') ?? 'open';
        const branch = head.includes(':') ? head.slice(head.indexOf(':') + 1) : head;
        send(response, 200, fake.pulls
            .filter((pull) => pull.state === state && pull.head === branch)
            .map((pull) => ({ number: pull.number, html_url: pull.url })));
        return;
    }

    if (method === 'POST' && rest === 'pulls') {
        const payload = body as { title?: unknown; body?: unknown; head?: unknown; base?: unknown };
        const number = fake.pulls.length + 1;
        const record: PullRequestRecord = {
            number,
            title: String(payload.title ?? ''),
            body: String(payload.body ?? ''),
            head: String(payload.head ?? ''),
            base: String(payload.base ?? ''),
            state: 'open',
            url: `https://github.com/veverke/ChatWizard/pull/${number}`,
        };
        fake.pulls.push(record);
        send(response, 201, { number, html_url: record.url });
        return;
    }

    const patch = /^pulls\/(\d+)$/.exec(rest);
    if (method === 'PATCH' && patch !== null) {
        const number = Number(patch[1]);
        const pull = fake.pulls.find((entry) => entry.number === number);
        const payload = body as { title?: unknown; body?: unknown };
        if (pull !== undefined) {
            pull.title = String(payload.title ?? pull.title);
            pull.body = String(payload.body ?? pull.body);
        }
        send(response, 200, { number, html_url: pull?.url ?? '' });
        return;
    }

    if (method === 'POST' && /^issues\/\d+\/labels$/.test(rest)) {
        send(response, 200, []);
        return;
    }

    send(response, 404, { message: `the fake has no route for ${method} ${pathname}` });
}

/** Starts the fake on an ephemeral loopback port. */
export async function startFakeGitHub(): Promise<FakeGitHub> {
    const fake: FakeGitHub = {
        url: '',
        graphqlUrl: '',
        apiBase: '',
        discussions: [],
        pulls: [],
        created: [],
        graphqlCalls: [],
        restCalls: [],
        faults: [],
        close: async () => { /* replaced below */ },
    };

    const server = http.createServer((request, response) => {
        void (async (): Promise<void> => {
            const raw = await readBody(request);
            const url = new URL(request.url ?? '/', 'http://127.0.0.1');
            const method = request.method ?? 'GET';
            const authorization = String(request.headers['authorization'] ?? '');
            const parsed = raw.trim() === '' ? undefined : JSON.parse(raw) as unknown;

            if (method === 'POST' && url.pathname === '/graphql') {
                const payload = parsed as { query?: unknown; variables?: unknown };
                const query = typeof payload.query === 'string' ? payload.query : '';
                const variables = (payload.variables ?? {}) as Record<string, unknown>;
                fake.graphqlCalls.push({ query, variables, authorization });
                answerGraphQL(fake, query, variables, response);
                return;
            }

            fake.restCalls.push({ method, path: url.pathname + url.search, authorization, body: parsed });
            answerRest(fake, method, url.pathname, url.searchParams, parsed, response);
        })().catch((error: unknown) => {
            send(response, 500, { message: (error as Error).message });
        });
    });

    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const port = (server.address() as AddressInfo).port;
    fake.url = `http://127.0.0.1:${port}`;
    fake.graphqlUrl = `${fake.url}/graphql`;
    fake.apiBase = `${fake.url}/api/v3`;
    fake.close = async (): Promise<void> => {
        // `fetch` keeps connections alive; without this the process would wait for
        // them and a scenario would hang after its last assertion.
        server.closeAllConnections();
        await new Promise<void>((resolve) => { server.close(() => resolve()); });
    };

    return fake;
}
