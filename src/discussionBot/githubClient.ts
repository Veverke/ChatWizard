// src/discussionBot/githubClient.ts
//
// Phase 6 — the only place in the engine that speaks GraphQL.
//
// Everything the pipeline needs from GitHub Discussions goes through this file:
// the two ids `createDiscussion` wants, the creation itself, and the list of
// discussion titles that makes dedup possible. Keeping it in one module is a risk
// mitigation, not tidiness: when GitHub renames a field, exactly one file changes
// and the unit tests — which pin the query strings — show the change in review.
//
// Three properties matter:
//
// 1. **The transport is a parameter.** `createClient({ fetchImpl })` defaults to
//    the runtime's `fetch`, so no unit test opens a socket, and the retry logic —
//    the one thing that is hard to exercise against the real API — is testable
//    with a stub. `sleep` is injectable for the same reason: a test that waits a
//    real second per attempt is a test nobody runs.
// 2. **A failure says what to do.** The token failure is the one everyone hits
//    first — `GITHUB_TOKEN` simply cannot create Discussions, and a bare 403 is
//    otherwise a mystery — so the message names `DISCUSSION_BOT_TOKEN` and the
//    scopes it needs. GraphQL `errors[]` are surfaced verbatim, never summarised
//    away.
// 3. **Rate limits are respected, not guessed.** `rateLimitDelay` is a pure
//    function of the response headers and the attempt number, so the backoff is
//    unit-tested without a clock.
//
// ── Folder rule ──────────────────────────────────────────────────────────────
// Pure apart from the injected `fetch`: no `spawn`, no `process.platform`, no
// repository path — see the header of `types.ts`.

import { AUTH_HINT, TOKEN_ENV } from './prPublisher';

// ── Endpoint and limits ──────────────────────────────────────────────────────

/** GitHub's single GraphQL endpoint. REST is not used by this phase. */
export const GITHUB_GRAPHQL_ENDPOINT = 'https://api.github.com/graphql';

/** One page of discussions is 100; GitHub's maximum for this connection. */
export const DISCUSSION_PAGE_SIZE = 100;

/**
 * Hard stop on pagination. 100 pages is 10 000 discussions — far beyond any
 * repository this engine is meant for, and the guard that keeps a `hasNextPage`
 * that never clears from looping forever.
 */
export const MAX_DISCUSSION_PAGES = 100;

/** How often one query is attempted before its failure is reported. */
export const MAX_RATE_LIMIT_ATTEMPTS = 3;

/** First backoff step; each further attempt doubles it. */
export const RATE_LIMIT_BACKOFF_MS = 1_000;

/** Never sleep longer than this, whatever GitHub asks for. */
export const MAX_RATE_LIMIT_DELAY_MS = 60_000;

/** The three GraphQL documents this phase sends, verbatim. */
export const REPOSITORY_QUERY = `query ($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    id
    discussionCategories(first: 25) { nodes { id name } }
  }
}`;

export const DISCUSSIONS_QUERY = `query ($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    discussions(first: ${DISCUSSION_PAGE_SIZE}, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes { number title url }
    }
  }
}`;

export const CREATE_DISCUSSION_MUTATION = `mutation ($repositoryId: ID!, $categoryId: ID!, $title: String!, $body: String!) {
  createDiscussion(input: {
    repositoryId: $repositoryId
    categoryId: $categoryId
    title: $title
    body: $body
  }) {
    discussion { id number url }
  }
}`;

// ── Errors ───────────────────────────────────────────────────────────────────

/**
 * A failed GraphQL round trip: a non-2xx status, a transport failure, or a
 * response that carried `errors[]`.
 *
 * `graphqlErrors` keeps GitHub's own wording, because "Could not resolve to a
 * node with the global id" is the message a human has to search for.
 */
export class GitHubError extends Error {
    constructor(
        message: string,
        /** HTTP status, when the failure came from the transport. */
        readonly status?: number,
        /** GitHub's `errors[].message` values, unmodified. */
        readonly graphqlErrors: readonly string[] = [],
    ) {
        super(message);
        this.name = 'GitHubError';
    }
}

// ── The transport seam ───────────────────────────────────────────────────────

/** The subset of a `Headers` object this module reads. */
export interface HeaderLookup {
    get(name: string): string | null;
}

/** The subset of a `fetch` response this module reads. */
export interface GraphQLResponseLike {
    ok: boolean;
    status: number;
    text(): Promise<string>;
    /** Present on the runtime's `Response`; the rate-limit check uses it. */
    headers?: HeaderLookup;
}

/** A request this module sends. A GraphQL call is always a `POST` with a body. */
export interface GraphQLRequestInit {
    method: string;
    headers: Record<string, string>;
    body: string;
}

/**
 * A minimal `fetch`, injectable so no unit test touches the network.
 *
 * Deliberately **not** `prPublisher.RestFetch`: that seam's `body` is optional
 * (REST sends bodyless `GET`s) and its response carries no headers, while a
 * GraphQL call always has a body and its retry decision needs the rate-limit
 * headers. The runtime's `fetch` satisfies both structurally, which is why the
 * CLIs pass `globalThis.fetch` to either.
 */
export type GraphQLFetch = (url: string, init: GraphQLRequestInit) => Promise<GraphQLResponseLike>;

/** Options for {@link createClient}. */
export interface CreateClientOptions {
    /** A PAT with Discussions read/write. **`GITHUB_TOKEN` cannot create them.** */
    token: string;
    owner: string;
    repo: string;
    /** Defaults to the runtime's `fetch`; tests inject a stub. */
    fetchImpl?: GraphQLFetch;
    /** Defaults to {@link GITHUB_GRAPHQL_ENDPOINT}; a test may point it anywhere. */
    endpoint?: string;
    /** Waits between rate-limited attempts; injectable so a test never waits. */
    sleep?: (ms: number) => Promise<void>;
}

// ── Rate limiting ────────────────────────────────────────────────────────────

/** `''` and absence are the same thing: "the header is not there". */
function headerValue(headers: HeaderLookup | undefined, name: string): string | undefined {
    const value = headers?.get(name);
    return value === null || value === undefined || value.trim() === '' ? undefined : value.trim();
}

/** A `Retry-After` value in milliseconds, when it is the numeric-seconds form. */
function retryAfterMs(value: string | undefined): number | undefined {
    if (value === undefined) { return undefined; }
    const seconds = Number(value);
    if (!Number.isFinite(seconds) || seconds < 0) { return undefined; }
    return Math.min(Math.round(seconds * 1_000), MAX_RATE_LIMIT_DELAY_MS);
}

/**
 * How long to wait before retrying a request GitHub rate-limited.
 *
 * `undefined` means *GitHub did not ask us to slow down* — which is different
 * from `0`, the value `Retry-After: 0` legitimately produces.
 *
 * `Retry-After` wins when it is present, because it is GitHub's own instruction.
 * `x-ratelimit-remaining: 0` without one falls back to an exponential backoff
 * based on `attempt` (1-based): 1 s, 2 s, 4 s, … capped at
 * {@link MAX_RATE_LIMIT_DELAY_MS}. `x-ratelimit-reset` is deliberately **not**
 * read: turning it into a delay needs a clock, and a function of its arguments
 * cannot have one — the backoff covers the same case without the impurity.
 */
export function rateLimitDelay(
    headers: HeaderLookup | undefined,
    attempt = 1,
): number | undefined {
    if (headers === undefined) { return undefined; }

    const explicit = retryAfterMs(headerValue(headers, 'retry-after'));
    if (explicit !== undefined) { return explicit; }

    if (headerValue(headers, 'x-ratelimit-remaining') !== '0') { return undefined; }

    const step = Math.max(1, Math.trunc(attempt)) - 1;
    return Math.min(RATE_LIMIT_BACKOFF_MS * 2 ** step, MAX_RATE_LIMIT_DELAY_MS);
}


// ── Response decoding ────────────────────────────────────────────────────────

function isMapping(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * GitHub's own error sentences, from either half of a failure body.
 *
 * A GraphQL error arrives as a 200 with `errors[]`; a transport error arrives as
 * a non-2xx with `message` (and sometimes `errors[]` too). Both are collected so
 * the message a human reads is GitHub's wording, not a paraphrase.
 */
function errorMessages(payload: Record<string, unknown>): string[] {
    const messages: string[] = [];

    if (typeof payload.message === 'string' && payload.message.trim() !== '') {
        messages.push(payload.message.trim());
    }
    if (Array.isArray(payload.errors)) {
        for (const entry of payload.errors) {
            if (typeof entry === 'string') {
                if (entry.trim() !== '') { messages.push(entry.trim()); }
            } else if (isMapping(entry)
                && typeof entry.message === 'string'
                && entry.message.trim() !== '') {
                messages.push(entry.message.trim());
            }
        }
    }

    return messages;
}

/** Names the token and its scopes when the failure looks like an auth problem. */
function authHintFor(status: number, messages: readonly string[]): string {
    const inaccessible = messages.some((message) =>
        /resource not accessible|bad credentials/i.test(message));
    return status === 401 || status === 403 || inaccessible ? ` — ${AUTH_HINT}` : '';
}

/** `data` of a GraphQL envelope, or a `GitHubError` describing why there is none. */
function decodeEnvelope(
    status: number,
    ok: boolean,
    text: string,
    operation: string,
): Record<string, unknown> {
    let parsed: unknown;
    try {
        parsed = text.trim() === '' ? {} : JSON.parse(text);
    } catch {
        throw new GitHubError(`${operation} did not answer with JSON (HTTP ${status})`, status);
    }

    const payload = isMapping(parsed) ? parsed : {};
    const messages = errorMessages(payload);

    // `errors[]` first: a 200 carrying them is still a failure, and GitHub's
    // wording is what the reader needs.
    if (messages.length > 0) {
        throw new GitHubError(
            `${operation} failed: ${messages.join('; ')}${authHintFor(status, messages)}`,
            status,
            messages,
        );
    }

    if (!ok) {
        throw new GitHubError(`${operation} answered ${status}${authHintFor(status, [])}`, status);
    }

    const data = payload.data;
    if (!isMapping(data)) {
        throw new GitHubError(`${operation} returned no "data" object (HTTP ${status})`, status);
    }
    return data;
}

/** Whether a failed answer is worth retrying at all. */
function isRetryableStatus(status: number): boolean {
    return status === 403 || status === 429 || status >= 500;
}


// ── The client ───────────────────────────────────────────────────────────────

/** A Discussion that now exists. */
export interface DiscussionRef {
    /** GraphQL node id (`D_kwDO…`). */
    id: string;
    number: number;
    url: string;
}

/** An already-existing Discussion, as the titles query reports it. */
export interface DiscussionSummary {
    number: number;
    title: string;
    url: string;
}

/** One Discussion category. `name` is what `publishing.category` names. */
export interface DiscussionCategory {
    id: string;
    name: string;
}

/** The two ids `createDiscussion` needs, plus the category name that resolved. */
export interface RepositoryTarget {
    repositoryId: string;
    categoryId: string;
    /** The configured name, as GitHub spells it. */
    categoryName: string;
}

/** The publication API. `publisher.ts` — and later `analytics.ts` — codes against this. */
export interface GitHubClient {
    /** `owner/repo`, for messages. */
    readonly repository: string;
    /** One GraphQL round trip with the retry policy applied. */
    graphql(query: string, variables?: Record<string, unknown>): Promise<Record<string, unknown>>;
    /** The repository id and the category id for `publishing.category`. */
    getRepoAndCategory(categoryName: string): Promise<RepositoryTarget>;
    /** Every Discussion title in the repository, across all pages. */
    listDiscussionTitles(): Promise<DiscussionSummary[]>;
    /** Creates the Discussion and returns its id, number and URL. */
    createDiscussion(input: {
        repoId: string;
        categoryId: string;
        title: string;
        body: string;
    }): Promise<DiscussionRef>;
}

/** The runtime's `fetch`, read lazily so a stubbed client never needs one. */
function defaultFetch(): GraphQLFetch {
    const candidate = (globalThis as { fetch?: unknown }).fetch;
    if (typeof candidate !== 'function') {
        throw new GitHubError('this runtime has no "fetch"; publishing needs Node 18 or newer');
    }
    return candidate as unknown as GraphQLFetch;
}

/** A required string out of a GraphQL node, with a message that names the field. */
function requireString(value: unknown, what: string): string {
    if (typeof value !== 'string' || value.trim() === '') {
        throw new GitHubError(`the GraphQL answer contained no usable ${what}`);
    }
    return value;
}

/** The default wait between rate-limited attempts. */
function defaultSleep(ms: number): Promise<void> {
    return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/**
 * Builds a client bound to one repository.
 *
 * @throws {GitHubError} when the token is empty — before any request is sent, so
 *         a missing secret is one clear line instead of a 401 per query.
 */
export function createClient(options: CreateClientOptions): GitHubClient {
    const token = options.token.trim();
    const owner = options.owner.trim();
    const repo = options.repo.trim();
    const endpoint = options.endpoint ?? GITHUB_GRAPHQL_ENDPOINT;
    const sleep = options.sleep ?? defaultSleep;
    const repository = `${owner}/${repo}`;

    if (token === '') {
        throw new GitHubError(
            `${TOKEN_ENV} is empty: a personal access token is required — ${AUTH_HINT}`,
        );
    }
    if (owner === '' || repo === '') {
        throw new GitHubError(`the repository is not known (owner "${owner}", repo "${repo}"):`
            + ' set GITHUB_REPOSITORY, which GitHub Actions provides for every job');
    }

    let fetchImpl: GraphQLFetch | undefined = options.fetchImpl;

    async function graphql(
        query: string,
        variables: Record<string, unknown> = {},
    ): Promise<Record<string, unknown>> {
        if (fetchImpl === undefined) { fetchImpl = defaultFetch(); }

        for (let attempt = 1; attempt <= MAX_RATE_LIMIT_ATTEMPTS; attempt++) {
            let response: GraphQLResponseLike;
            let text: string;
            try {
                response = await fetchImpl(endpoint, {
                    method: 'POST',
                    headers: {
                        Authorization: `Bearer ${token}`,
                        'Content-Type': 'application/json',
                        // Both are what GitHub's API expects, and a request that
                        // announces itself is easier to find in an audit log.
                        Accept: 'application/json',
                        'User-Agent': 'chatwizard-discussion-bot',
                    },
                    body: JSON.stringify({ query, variables }),
                });
                text = await response.text();
            } catch (error) {
                throw new GitHubError(
                    `the GraphQL request could not be sent: ${(error as Error).message}`,
                );
            }

            const delay = rateLimitDelay(response.headers, attempt);
            // Only a *failed* attempt is retried: a 200 that carries an answer is
            // done, even when the quota it reported is now empty.
            const retry = delay !== undefined
                && !response.ok
                && isRetryableStatus(response.status)
                && attempt < MAX_RATE_LIMIT_ATTEMPTS;

            if (retry) {
                await sleep(delay);
                continue;
            }

            return decodeEnvelope(response.status, response.ok, text, 'the GraphQL request');
        }

        // Unreachable: the last attempt always returns or throws above.
        throw new GitHubError(`the GraphQL request failed after ${MAX_RATE_LIMIT_ATTEMPTS} attempts`);
    }


    async function getRepoAndCategory(categoryName: string): Promise<RepositoryTarget> {
        const data = await graphql(REPOSITORY_QUERY, { owner, name: repo });
        const repositoryNode = data.repository;
        if (!isMapping(repositoryNode)) {
            throw new GitHubError(`the repository ${repository} could not be read: check that the`
                + ' token has "Contents: read" and that the repository exists');
        }

        const repositoryId = requireString(repositoryNode.id, `id for ${repository}`);
        const connection = repositoryNode.discussionCategories;
        const nodes = isMapping(connection) && Array.isArray(connection.nodes)
            ? connection.nodes
            : [];

        const categories: DiscussionCategory[] = nodes
            .filter((node): node is Record<string, unknown> => isMapping(node))
            .filter((node) => typeof node.id === 'string' && typeof node.name === 'string')
            .map((node) => ({ id: node.id as string, name: node.name as string }));

        const wanted = categoryName.trim();
        // Exact match first, then case-insensitive: "general" is a typo a human
        // makes, and refusing it would be pedantry rather than safety. Anything
        // else is a real mistake, and the message lists what does exist — a typo
        // between "General" and "Ideas" is otherwise a mystery.
        const category = categories.find((entry) => entry.name === wanted)
            ?? categories.find((entry) => entry.name.toLowerCase() === wanted.toLowerCase());

        if (category === undefined) {
            const available = categories.map((entry) => entry.name).join(', ') || '(none)';
            throw new GitHubError(
                `the Discussion category "${categoryName}" does not exist in ${repository};`
                    + ` available categories: ${available}. Fix "publishing.category" in`
                    + ' .github/discussion-bot.yml',
            );
        }

        return { repositoryId, categoryId: category.id, categoryName: category.name };
    }

    async function listDiscussionTitles(): Promise<DiscussionSummary[]> {
        const titles: DiscussionSummary[] = [];
        let cursor: string | undefined;

        for (let page = 0; page < MAX_DISCUSSION_PAGES; page++) {
            const data = await graphql(DISCUSSIONS_QUERY, {
                owner,
                name: repo,
                ...(cursor === undefined ? {} : { cursor }),
            });

            const repositoryNode = data.repository;
            if (!isMapping(repositoryNode)) {
                throw new GitHubError(`the repository ${repository} could not be read while listing`
                    + ' discussions');
            }
            const connection = repositoryNode.discussions;
            if (!isMapping(connection)) {
                throw new GitHubError(`the discussions of ${repository} could not be read`);
            }

            const nodes = Array.isArray(connection.nodes) ? connection.nodes : [];
            for (const node of nodes) {
                if (!isMapping(node)
                    || typeof node.number !== 'number'
                    || typeof node.title !== 'string') {
                    continue;
                }
                titles.push({
                    number: node.number,
                    title: node.title,
                    url: typeof node.url === 'string' ? node.url : '',
                });
            }

            const pageInfo = isMapping(connection.pageInfo) ? connection.pageInfo : {};
            if (pageInfo.hasNextPage !== true) { return titles; }

            if (typeof pageInfo.endCursor !== 'string' || pageInfo.endCursor === '') {
                throw new GitHubError('the discussion list reported another page but returned no'
                    + ' endCursor; refusing to loop and hoping');
            }
            cursor = pageInfo.endCursor;
        }

        throw new GitHubError(`the discussion list did not finish within ${MAX_DISCUSSION_PAGES} pages`);
    }

    async function createDiscussion(input: {
        repoId: string;
        categoryId: string;
        title: string;
        body: string;
    }): Promise<DiscussionRef> {
        const data = await graphql(CREATE_DISCUSSION_MUTATION, {
            repositoryId: input.repoId,
            categoryId: input.categoryId,
            title: input.title,
            body: input.body,
        });

        const payload = data.createDiscussion;
        const discussion = isMapping(payload) ? payload.discussion : undefined;
        if (!isMapping(discussion)) {
            throw new GitHubError('createDiscussion answered without a discussion');
        }
        if (typeof discussion.number !== 'number') {
            throw new GitHubError('createDiscussion answered without a discussion number');
        }

        return {
            id: requireString(discussion.id, 'discussion id'),
            number: discussion.number,
            url: requireString(discussion.url, 'discussion url'),
        };
    }

    return {
        repository,
        graphql: (query, variables) => graphql(query, variables),
        getRepoAndCategory,
        listDiscussionTitles,
        createDiscussion,
    };
}

