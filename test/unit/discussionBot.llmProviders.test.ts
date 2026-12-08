/**
 * test/unit/discussionBot.llmProviders.test.ts
 *
 * Phase 4 — the optional half of generation.
 *
 * The rules the suite exists for:
 *
 *   1. **nothing here touches the network** — `fetch` is injected, so a provider
 *      test is a pure function of a canned response;
 *   2. an LLM is used only when *all three* variables are set; a half-configured
 *      endpoint falls back to the template **and records why**, because a silent
 *      fallback is how "we thought the LLM was polishing this" happens;
 *   3. a rewrite that changes a heading or an image is discarded wholesale —
 *      the model may rephrase, never restructure;
 *   4. no provider failure can fail the build: every error path returns the
 *      template article plus a warning.
 */

import * as assert from 'assert';
import {
    DEFAULT_LLM_TIMEOUT_MS,
    LLM_API_KEY_ENV,
    LLM_BASE_URL_ENV,
    LLM_ENV_VARS,
    LLM_MODEL_ENV,
    LlmError,
    POLISH_SYSTEM_PROMPT,
    TEMPLATE_PROVIDER_NAME,
    createOpenAiCompatProvider,
    describeResolution,
    polish,
    resolveProvider,
    rewriteProblem,
    templateProvider,
} from '../../src/discussionBot/llmProviders';
import type { FetchLike, HttpRequestInit, HttpResponseLike } from '../../src/discussionBot/llmProviders';
import { RAW_BASE_TOKEN, generateArticle } from '../../src/discussionBot/articleGenerator';
import type { FeatureInventory, GeneratedArticle, TopicCandidate } from '../../src/discussionBot/types';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const BASE_URL = 'https://llm.example/v1';
const API_KEY = 'test-key';
const MODEL = 'test-model';

/** All three variables set. */
const FULL_ENV: Record<string, string | undefined> = {
    [LLM_BASE_URL_ENV]: BASE_URL,
    [LLM_API_KEY_ENV]: API_KEY,
    [LLM_MODEL_ENV]: MODEL,
};

/** Every variable absent. */
const EMPTY_ENV: Record<string, string | undefined> = {};

function inventory(): FeatureInventory {
    return {
        features: [{
            id: 'search',
            name: 'Search',
            description: 'Two search modes let you find past sessions.',
            sectionRefs: ['docs/user-guide.md#L1-L2'],
            useCases: [],
        }],
        warnings: [],
    };
}

function topic(): TopicCandidate {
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
    };
}

function article(): GeneratedArticle {
    return generateArticle({
        topic: topic(),
        inventory: inventory(),
        screenshots: ['content/discussions/2026-12-08-x/01-query.png'],
        generatedAt: '2026-12-08',
    });
}

/** One captured request, so a test can assert on what was actually sent. */
interface CapturedRequest {
    url: string;
    init: HttpRequestInit;
}

/** A `fetch` that records the request and answers with a fixed body. */
function recorder(body: string, status = 200): { fetch: FetchLike; requests: CapturedRequest[] } {
    const requests: CapturedRequest[] = [];
    const fetchImpl: FetchLike = (url, init) => {
        requests.push({ url, init });
        const response: HttpResponseLike = {
            ok: status >= 200 && status < 300,
            status,
            text: () => Promise.resolve(body),
        };
        return Promise.resolve(response);
    };
    return { fetch: fetchImpl, requests };
}

/** A `fetch` that always fails. */
function failingFetch(error: Error): FetchLike {
    return () => Promise.reject(error);
}

/** The JSON body an OpenAI-compatible endpoint returns for one message. */
function completion(content: string): string {
    return JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] });
}

/** A provider whose `complete()` is a canned function. */
function fakeProvider(name: string, complete: (system: string, user: string) => Promise<string>): {
    name: string;
    available: () => boolean;
    complete: (system: string, user: string) => Promise<string>;
} {
    return { name, available: () => true, complete };
}

// ---------------------------------------------------------------------------
// templateProvider
// ---------------------------------------------------------------------------

suite('discussionBot/llmProviders — templateProvider', () => {
    test('is always available', () => {
        assert.strictEqual(templateProvider.name, TEMPLATE_PROVIDER_NAME);
        assert.strictEqual(templateProvider.available(), true);
    });

    test('echoes the text it is given', async () => {
        const echo = await templateProvider.complete('a system instruction', 'the draft body');

        assert.strictEqual(echo, 'the draft body');
    });
});

// ---------------------------------------------------------------------------
// openAiCompatProvider
// ---------------------------------------------------------------------------

suite('discussionBot/llmProviders — openAiCompatProvider', () => {
    test('is unavailable without configuration', () => {
        const provider = createOpenAiCompatProvider({ env: EMPTY_ENV, fetchImpl: recorder('').fetch });

        assert.strictEqual(provider.available(), false);
    });

    test('is unavailable until all three variables are set', () => {
        const fetchImpl = recorder(completion('x')).fetch;

        for (const variable of LLM_ENV_VARS) {
            const env = { ...FULL_ENV, [variable]: undefined };
            const provider = createOpenAiCompatProvider({ env, fetchImpl });

            assert.strictEqual(provider.available(), false, `${variable} must be required`);
        }
        assert.strictEqual(createOpenAiCompatProvider({ env: FULL_ENV, fetchImpl }).available(), true);
    });

    test('is unavailable when the runtime has no fetch', () => {
        const provider = createOpenAiCompatProvider({ env: FULL_ENV, fetchImpl: null });

        assert.strictEqual(provider.available(), false);
    });

    test('treats a whitespace-only variable as unset', () => {
        const provider = createOpenAiCompatProvider({
            env: { ...FULL_ENV, [LLM_MODEL_ENV]: '   ' },
            fetchImpl: recorder('').fetch,
        });

        assert.strictEqual(provider.available(), false);
    });

    test('posts the two messages to /chat/completions', async () => {
        const { fetch, requests } = recorder(completion('  the rewrite  '));
        const provider = createOpenAiCompatProvider({ env: FULL_ENV, fetchImpl: fetch });

        const answer = await provider.complete('the system prompt', 'the draft body');

        assert.strictEqual(answer, 'the rewrite', 'the answer is trimmed');
        assert.strictEqual(requests.length, 1);
        assert.strictEqual(requests[0].url, `${BASE_URL}/chat/completions`);
        assert.strictEqual(requests[0].init.method, 'POST');
        assert.strictEqual(requests[0].init.headers.Authorization, `Bearer ${API_KEY}`);
        assert.strictEqual(requests[0].init.headers['Content-Type'], 'application/json');
        assert.ok(requests[0].init.headers['User-Agent'] !== undefined);

        const body = JSON.parse(requests[0].init.body) as {
            model: string;
            temperature: number;
            messages: { role: string; content: string }[];
        };
        assert.strictEqual(body.model, MODEL);
        assert.strictEqual(body.temperature, 0, 'rewriting is not sampling');
        assert.deepStrictEqual(body.messages, [
            { role: 'system', content: 'the system prompt' },
            { role: 'user', content: 'the draft body' },
        ]);
    });

    test('trims a trailing slash from the base URL', async () => {
        const { fetch, requests } = recorder(completion('x'));
        const provider = createOpenAiCompatProvider({
            baseUrl: `${BASE_URL}/`,
            apiKey: API_KEY,
            model: MODEL,
            fetchImpl: fetch,
        });

        await provider.complete('s', 'u');

        assert.strictEqual(requests[0].url, `${BASE_URL}/chat/completions`);
    });

    test('defaults to a 60 s timeout', () => {
        assert.strictEqual(DEFAULT_LLM_TIMEOUT_MS, 60_000);
    });

    test('falls back to the runtime fetch when none is injected', () => {
        // No `fetchImpl`: the provider looks for a global `fetch`. Whether this
        // runtime has one is an environment detail, so the assertion is only that
        // the lookup happens and yields a decision.
        const provider = createOpenAiCompatProvider({ env: FULL_ENV });

        assert.strictEqual(typeof provider.available(), 'boolean');
    });
});

// ---------------------------------------------------------------------------
// Failure paths
// ---------------------------------------------------------------------------

suite('discussionBot/llmProviders — openAiCompatProvider failures', () => {
    test('reports a non-2xx answer with its status and body', async () => {
        const provider = createOpenAiCompatProvider({
            env: FULL_ENV,
            fetchImpl: recorder('rate limited', 429).fetch,
        });

        await assert.rejects(() => provider.complete('s', 'u'), (error: unknown) => {
            assert.ok(error instanceof LlmError);
            assert.strictEqual(error.status, 429);
            assert.ok(error.message.includes('429'));
            assert.ok(error.message.includes('rate limited'));
            return true;
        });
    });

    test('rejects an answer that is not JSON', async () => {
        const provider = createOpenAiCompatProvider({
            env: FULL_ENV,
            fetchImpl: recorder('<html>nope</html>').fetch,
        });

        await assert.rejects(() => provider.complete('s', 'u'), /did not answer with JSON/);
    });

    test('rejects an answer without message content', async () => {
        const provider = createOpenAiCompatProvider({
            env: FULL_ENV,
            fetchImpl: recorder(JSON.stringify({ choices: [] })).fetch,
        });

        await assert.rejects(() => provider.complete('s', 'u'), /without message content/);
    });

    test('rejects an empty completion', async () => {
        const provider = createOpenAiCompatProvider({
            env: FULL_ENV,
            fetchImpl: recorder(completion('   ')).fetch,
        });

        await assert.rejects(() => provider.complete('s', 'u'), /without message content/);
    });

    test('turns an abort into a timeout message', async () => {
        const abort = new Error('The operation was aborted');
        abort.name = 'AbortError';
        const provider = createOpenAiCompatProvider({
            env: FULL_ENV,
            fetchImpl: failingFetch(abort),
            timeoutMs: 1234,
        });

        await assert.rejects(() => provider.complete('s', 'u'), /did not answer within 1234 ms/);
    });

    test('turns a transport failure into a readable error', async () => {
        const provider = createOpenAiCompatProvider({
            env: FULL_ENV,
            fetchImpl: failingFetch(new Error('getaddrinfo ENOTFOUND')),
        });

        await assert.rejects(() => provider.complete('s', 'u'), /could not be reached: getaddrinfo/);
    });

    test('refuses to run when it is not configured', async () => {
        const provider = createOpenAiCompatProvider({ env: EMPTY_ENV, fetchImpl: recorder('').fetch });

        await assert.rejects(() => provider.complete('s', 'u'), /not configured/);
    });

    test('refuses to run without a fetch', async () => {
        const provider = createOpenAiCompatProvider({ env: FULL_ENV, fetchImpl: null });

        await assert.rejects(() => provider.complete('s', 'u'), /no "fetch"/);
    });
});

// ---------------------------------------------------------------------------
// resolveProvider
// ---------------------------------------------------------------------------

suite('discussionBot/llmProviders — resolveProvider', () => {
    const fetchImpl = recorder(completion('x')).fetch;

    test('uses the LLM when all three variables are set', () => {
        const resolution = resolveProvider({ env: FULL_ENV, fetchImpl });

        assert.strictEqual(resolution.usedLlm, true);
        assert.strictEqual(resolution.provider.name, 'openai-compatible');
        assert.strictEqual(resolution.unavailableReason, undefined);
    });

    test('stays silent when nothing is configured: that is the default path', () => {
        const resolution = resolveProvider({ env: EMPTY_ENV, fetchImpl });

        assert.strictEqual(resolution.usedLlm, false);
        assert.strictEqual(resolution.provider, templateProvider);
        assert.strictEqual(resolution.unavailableReason, undefined);
    });

    test('falls back with a reason when the configuration is incomplete', () => {
        const resolution = resolveProvider({ env: { ...FULL_ENV, [LLM_MODEL_ENV]: '' }, fetchImpl });

        assert.strictEqual(resolution.usedLlm, false);
        assert.strictEqual(resolution.provider, templateProvider);
        assert.ok(resolution.unavailableReason?.includes(LLM_MODEL_ENV));
        assert.ok(resolution.unavailableReason?.includes('is not set'));
    });

    test('pluralises the missing variables', () => {
        const resolution = resolveProvider({ env: { [LLM_BASE_URL_ENV]: BASE_URL }, fetchImpl });

        assert.ok(resolution.unavailableReason?.includes('are not set'));
        assert.ok(resolution.unavailableReason?.includes(LLM_API_KEY_ENV));
        assert.ok(resolution.unavailableReason?.includes(LLM_MODEL_ENV));
    });

    test('records that the runtime has no HTTP client', () => {
        const resolution = resolveProvider({ env: FULL_ENV, fetchImpl: null });

        assert.strictEqual(resolution.usedLlm, false);
        assert.ok(resolution.unavailableReason?.includes('no HTTP client'));
    });

    test('honours --no-llm even when the environment is complete', () => {
        const resolution = resolveProvider({ env: FULL_ENV, fetchImpl, disabled: true });

        assert.strictEqual(resolution.usedLlm, false);
        assert.strictEqual(resolution.provider, templateProvider);
        assert.ok(resolution.unavailableReason?.includes('--no-llm'));
    });

    test('describeResolution explains each outcome in one line', () => {
        assert.strictEqual(
            describeResolution(resolveProvider({ env: FULL_ENV, fetchImpl })),
            'llm: openai-compatible',
        );
        assert.strictEqual(
            describeResolution(resolveProvider({ env: EMPTY_ENV, fetchImpl })),
            'llm: not configured (template only)',
        );
        assert.ok(
            describeResolution(resolveProvider({ env: { [LLM_API_KEY_ENV]: 'k' }, fetchImpl }))
                .startsWith('llm: template fallback'),
        );
    });
});

// ---------------------------------------------------------------------------
// The rewrite guard
// ---------------------------------------------------------------------------

suite('discussionBot/llmProviders — rewriteProblem', () => {
    const original = article().body;

    test('accepts a rewrite that keeps the headings and the images', () => {
        const rewritten = original.replace('The reasoning behind a decision', 'The thinking behind a decision');

        assert.strictEqual(rewriteProblem(original, rewritten), undefined);
    });

    test('accepts an identical body', () => {
        assert.strictEqual(rewriteProblem(original, original), undefined);
    });

    test('rejects a renamed heading', () => {
        const rewritten = original.replace('## What it saves you', '## What you get');

        assert.ok(rewriteProblem(original, rewritten)?.includes('changed the heading set'));
    });

    test('rejects an added heading', () => {
        const rewritten = `${original}\n## One more thing\n\nprose\n`;

        assert.ok(rewriteProblem(original, rewritten)?.includes('changed the heading set'));
    });

    test('rejects a dropped image', () => {
        const rewritten = original.replace(
            new RegExp(`!\\[[^\\]]*\\]\\(${RAW_BASE_TOKEN}/[^)]*\\)`),
            '',
        );

        assert.ok(rewriteProblem(original, rewritten)?.includes('changed the image list'));
    });

    test('rejects a rewrite that adds a pasted file', () => {
        const code = `\`\`\`ts\n${'const a = 1;\n'.repeat(13)}\`\`\`\n`;

        assert.ok(rewriteProblem(original, `${original}\n${code}`)?.includes('code block'));
    });

    test('the system prompt forbids restructuring', () => {
        assert.ok(POLISH_SYSTEM_PROMPT.includes('Keep every heading'));
        assert.ok(POLISH_SYSTEM_PROMPT.includes('Keep every image reference'));
        assert.ok(POLISH_SYSTEM_PROMPT.includes('Name no other product'));
    });
});

// ---------------------------------------------------------------------------
// polish
// ---------------------------------------------------------------------------

suite('discussionBot/llmProviders — polish', () => {
    test('is a no-op for the template provider, and not a warning', async () => {
        const draft = article();
        const result = await polish(templateProvider, draft, inventory());

        assert.strictEqual(result.applied, false);
        assert.strictEqual(result.article, draft);
        assert.strictEqual(result.warning, undefined);
    });

    test('keeps a faithful rewrite and marks the article llm-written', async () => {
        const draft = article();
        const rewritten = draft.body.replace('The reasoning behind a decision', 'The thinking behind a decision');
        const result = await polish(
            fakeProvider('openai-compatible', () => Promise.resolve(rewritten)),
            draft,
            inventory(),
        );

        assert.strictEqual(result.applied, true);
        assert.strictEqual(result.article.frontmatter.generator, 'llm');
        assert.ok(result.article.body.includes('The thinking behind a decision'));
    });

    test('sends the draft as the user message and the facts as the system message', async () => {
        const draft = article();
        const seen: { system: string; user: string }[] = [];
        const provider = fakeProvider('openai-compatible', (system, user) => {
            seen.push({ system, user });
            return Promise.resolve(draft.body);
        });

        await polish(provider, draft, inventory(), { productName: 'Chat Wizard' });

        assert.strictEqual(seen.length, 1);
        assert.strictEqual(seen[0].user, draft.body);
        assert.ok(seen[0].system.includes('Keep every heading'));
        assert.ok(seen[0].system.includes('Chat Wizard'));
        assert.ok(seen[0].system.includes('Search'));
    });

    test('describes the absence of a documented feature in the system message', async () => {
        const draft = article();
        const seen: string[] = [];
        const provider = fakeProvider('openai-compatible', (system) => {
            seen.push(system);
            return Promise.resolve(draft.body);
        });

        await polish(provider, draft, { features: [], warnings: [] });

        assert.ok(seen[0].includes('no dedicated section'));
    });

    test('discards a rewrite that drops a heading', async () => {
        const draft = article();
        const rewritten = draft.body.replace('## What it saves you', '## What you get');
        const result = await polish(
            fakeProvider('openai-compatible', () => Promise.resolve(rewritten)),
            draft,
            inventory(),
        );

        assert.strictEqual(result.applied, false);
        assert.strictEqual(result.article, draft);
        assert.ok(result.warning?.includes('heading set'));
        assert.ok(result.warning?.includes('template draft is used'));
    });

    test('discards a rewrite that drops an image', async () => {
        const draft = article();
        const rewritten = draft.body.replace(
            new RegExp(`!\\[[^\\]]*\\]\\(${RAW_BASE_TOKEN}/[^)]*\\)`),
            '',
        );
        const result = await polish(
            fakeProvider('openai-compatible', () => Promise.resolve(rewritten)),
            draft,
            inventory(),
        );

        assert.strictEqual(result.applied, false);
        assert.ok(result.warning?.includes('image list'));
    });

    test('never fails the build over a provider error', async () => {
        const draft = article();
        const result = await polish(
            fakeProvider('openai-compatible', () => Promise.reject(new LlmError('boom'))),
            draft,
            inventory(),
        );

        assert.strictEqual(result.applied, false);
        assert.strictEqual(result.article, draft);
        assert.ok(result.warning?.includes('boom'));
    });

    test('never fails the build over an empty answer', async () => {
        const draft = article();
        const result = await polish(
            fakeProvider('openai-compatible', () => Promise.resolve('   ')),
            draft,
            inventory(),
        );

        assert.strictEqual(result.applied, false);
        assert.ok(result.warning?.includes('empty rewrite'));
    });
});

