// src/discussionBot/llmProviders.ts
//
// Phase 4 — the optional half of generation.
//
// Two providers exist and they are not interchangeable:
//
//   templateProvider        deterministic, offline, free. `complete()` echoes the
//                           text it is given, which is exactly what makes it the
//                           CI default and the fallback for everything else.
//   openAiCompatProvider    any OpenAI-compatible `/chat/completions` endpoint,
//                           enabled only when all three env vars are set.
//
// The LLM is allowed to **rephrase**, never to restructure. `polish` therefore
// runs *after* the skeleton has been validated and *before* the final validation
// pass, and it compares the rewrite against the original: if a heading or an image
// disappeared, the rewrite is discarded and the template version ships. A build is
// never failed over prose — a model outage is a warning in the frontmatter, not a
// red build.
//
// Pure apart from the HTTP call, which is behind an injectable `fetch`, so the unit
// tests never touch the network. No `process.platform`, no spawn, no repository
// path — see the folder rule in `types.ts`.

import { scanCodeBlocks, scanHeadings } from './docAnalyzer';
import { extractImageTargets } from './articleGenerator';
import type { Feature, FeatureInventory, GeneratedArticle } from './types';

// ── Environment ──────────────────────────────────────────────────────────────

/** OpenAI-compatible endpoint, e.g. `https://api.openai.com/v1`. */
export const LLM_BASE_URL_ENV = 'DISCUSSION_BOT_LLM_BASE_URL';

/** API key for that endpoint. */
export const LLM_API_KEY_ENV = 'DISCUSSION_BOT_LLM_API_KEY';

/** Model name the endpoint should use. */
export const LLM_MODEL_ENV = 'DISCUSSION_BOT_LLM_MODEL';

/** Every variable the LLM needs; `available()` requires all of them. */
export const LLM_ENV_VARS: readonly string[] = [LLM_BASE_URL_ENV, LLM_API_KEY_ENV, LLM_MODEL_ENV];

/** A polish call that takes longer than this is abandoned. */
export const DEFAULT_LLM_TIMEOUT_MS = 60_000;

/** `templateProvider`'s name; `polish` refuses to mark its output as LLM-written. */
export const TEMPLATE_PROVIDER_NAME = 'template';

/** Raised when an endpoint is unusable: non-2xx, timed out, or the wrong shape. */
export class LlmError extends Error {
    constructor(
        message: string,
        /** HTTP status, when the failure came from the transport. */
        readonly status?: number,
    ) {
        super(message);
        this.name = 'LlmError';
    }
}

// ── The seam ─────────────────────────────────────────────────────────────────

/** The subset of a `fetch` response this module reads. */
export interface HttpResponseLike {
    ok: boolean;
    status: number;
    text(): Promise<string>;
}

/** Request init this module sends; a superset of what `fetch` needs. */
export interface HttpRequestInit {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
}

/**
 * A minimal `fetch`, injectable so unit tests never touch the network and the
 * extension host never needs a polyfill.
 */
export type FetchLike = (url: string, init: HttpRequestInit) => Promise<HttpResponseLike>;

/**
 * A provider of prose. `available()` is checked *before* any work is done, so an
 * unconfigured endpoint is a template run rather than a failed one.
 */
export interface LlmProvider {
    /** `template` or `openai-compatible`; ends up in warnings and the frontmatter. */
    name: string;
    available(): boolean;
    complete(system: string, user: string): Promise<string>;
}

/** The global `fetch` when the runtime has one (Node 20 does), else `undefined`. */
function globalFetch(): FetchLike | undefined {
    const candidate = (globalThis as { fetch?: unknown }).fetch;
    return typeof candidate === 'function' ? (candidate as unknown as FetchLike) : undefined;
}

/** Reads one variable, treating whitespace-only as unset. */
function readEnv(env: Record<string, string | undefined>, name: string): string {
    const value = env[name];
    return value === undefined ? '' : value.trim();
}

// ── The deterministic provider ───────────────────────────────────────────────

/**
 * The default provider: it writes nothing and changes nothing.
 *
 * `complete()` echoing its input is not a stub — it is the contract. `polish`
 * hands it the finished body, gets the same body back, and the guard therefore
 * always passes, which is what makes "no LLM configured" indistinguishable from
 * "LLM returned the article untouched".
 */
export const templateProvider: LlmProvider = {
    name: TEMPLATE_PROVIDER_NAME,
    available: () => true,
    complete: (_system: string, user: string) => Promise.resolve(user),
};

// ── The OpenAI-compatible provider ───────────────────────────────────────────

/** Options for {@link createOpenAiCompatProvider}; every one has a default. */
export interface OpenAiCompatOptions {
    baseUrl?: string;
    apiKey?: string;
    model?: string;
    /** Injectable transport; defaults to the runtime's `fetch`. */
    fetchImpl?: FetchLike | null;
    timeoutMs?: number;
    /** Environment to read the three variables from; defaults to `process.env`. */
    env?: Record<string, string | undefined>;
}

/** `choices[0].message.content` of an OpenAI-compatible response. */
interface ChatCompletionPayload {
    choices?: { message?: { content?: unknown } }[];
}

/** `https://x/v1/` and `https://x/v1` must produce the same URL. */
function trimTrailingSlash(url: string): string {
    return url.replace(/\/+$/, '');
}

/**
 * An OpenAI-compatible `/chat/completions` provider.
 *
 * `temperature: 0` because the task is rewriting, not inventing: the same draft
 * should come back as the same rewrite. The 60 s timeout exists so a hung endpoint
 * delays a weekly job by a minute rather than ten (the scenario gate's limit).
 */
export function createOpenAiCompatProvider(options: OpenAiCompatOptions = {}): LlmProvider {
    const env = options.env ?? process.env;
    const baseUrl = trimTrailingSlash(options.baseUrl ?? readEnv(env, LLM_BASE_URL_ENV));
    const apiKey = options.apiKey ?? readEnv(env, LLM_API_KEY_ENV);
    const model = options.model ?? readEnv(env, LLM_MODEL_ENV);
    const timeoutMs = options.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
    const fetchImpl = options.fetchImpl === undefined ? globalFetch() : (options.fetchImpl ?? undefined);

    return {
        name: 'openai-compatible',
        available: () => baseUrl !== '' && apiKey !== '' && model !== '' && fetchImpl !== undefined,
        complete: async (system: string, user: string): Promise<string> => {
            if (baseUrl === '' || apiKey === '' || model === '') {
                throw new LlmError(
                    `the OpenAI-compatible endpoint is not configured: set ${LLM_ENV_VARS.join(', ')}`,
                );
            }
            if (fetchImpl === undefined) {
                throw new LlmError('this runtime has no "fetch"; pass one explicitly to use an LLM');
            }

            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);

            let response: HttpResponseLike;
            let text: string;
            try {
                response = await fetchImpl(`${baseUrl}/chat/completions`, {
                    method: 'POST',
                    headers: {
                        Authorization: `Bearer ${apiKey}`,
                        'Content-Type': 'application/json',
                        'User-Agent': 'chatwizard-discussion-bot',
                    },
                    body: JSON.stringify({
                        model,
                        temperature: 0,
                        messages: [
                            { role: 'system', content: system },
                            { role: 'user', content: user },
                        ],
                    }),
                    signal: controller.signal,
                });
                text = await response.text();
            } catch (error) {
                if ((error as Error).name === 'AbortError') {
                    throw new LlmError(`the LLM did not answer within ${timeoutMs} ms`);
                }
                throw new LlmError(`the LLM endpoint could not be reached: ${(error as Error).message}`);
            } finally {
                clearTimeout(timer);
            }

            if (!response.ok) {
                throw new LlmError(
                    `the LLM endpoint answered ${response.status}: ${text.slice(0, 300)}`,
                    response.status,
                );
            }

            let payload: ChatCompletionPayload;
            try {
                payload = JSON.parse(text) as ChatCompletionPayload;
            } catch {
                throw new LlmError('the LLM endpoint did not answer with JSON');
            }

            const content = payload.choices?.[0]?.message?.content;
            if (typeof content !== 'string' || content.trim() === '') {
                throw new LlmError('the LLM endpoint answered without message content');
            }
            return content.trim();
        },
    };
}

// ── Resolution ───────────────────────────────────────────────────────────────

/** What {@link resolveProvider} decided. */
export interface ProviderResolution {
    provider: LlmProvider;
    /** True only when a real LLM answered `available()`; drives `generator: llm`. */
    usedLlm: boolean;
    /**
     * Why an LLM that was *configured* was not used. Copied into
     * `frontmatter.llm.unavailableReason`, so a reviewer never has to guess why an
     * article is template-written. Absent when no LLM was configured at all.
     */
    unavailableReason?: string;
}

/** Options for {@link resolveProvider}. */
export interface ResolveProviderOptions extends OpenAiCompatOptions {
    /** `--no-llm`: ignore whatever the environment says. */
    disabled?: boolean;
}

/**
 * Chooses the provider for one run.
 *
 * Three outcomes, and the middle one is the interesting one: **all** variables set
 * means the LLM is used; **none** set means a silent, fully deterministic template
 * run (the normal case, not a problem); **some** set means somebody tried to
 * configure an LLM and half-succeeded, which is recorded rather than swallowed.
 */
export function resolveProvider(options: ResolveProviderOptions = {}): ProviderResolution {
    if (options.disabled === true) {
        return {
            provider: templateProvider,
            usedLlm: false,
            unavailableReason: 'the LLM was disabled for this run (--no-llm)',
        };
    }

    const provider = createOpenAiCompatProvider(options);
    if (provider.available()) {
        return { provider, usedLlm: true };
    }

    const env = options.env ?? process.env;
    const missing = LLM_ENV_VARS.filter((name) => readEnv(env, name) === '');
    if (missing.length === LLM_ENV_VARS.length) {
        // Nothing was configured: the default path, and deliberately not a warning.
        return { provider: templateProvider, usedLlm: false };
    }

    const reason = missing.length > 0
        ? `an LLM was configured but incomplete: ${missing.join(', ')} `
            + `${missing.length === 1 ? 'is' : 'are'} not set`
        : 'an LLM was configured but no HTTP client is available in this runtime';

    return { provider: templateProvider, usedLlm: false, unavailableReason: reason };
}

// ── Polish ───────────────────────────────────────────────────────────────────

/**
 * The rewriting-only instruction.
 *
 * Every rule here exists because a model will happily do the opposite: rename a
 * heading to something it prefers, drop an image it cannot see, add a section it
 * thinks is missing. The guard in {@link polish} enforces the first two; this
 * prompt is what makes the guard fire rarely.
 */
export const POLISH_SYSTEM_PROMPT = [
    'You are editing a draft discussion post about a software problem.',
    '',
    'Rewrite the body for clarity and flow. The rules below are absolute, in order of',
    'importance:',
    '',
    '1. Keep every heading exactly as it is: same text, same order, same level.',
    '   Add no heading and remove none.',
    '2. Keep every image reference exactly as it is, on its own line, in the same',
    '   order. Do not add, remove or reorder images, and do not change their paths.',
    '3. Do not add sections, bullet points or facts that are not already present.',
    '4. Name no other product, tool or vendor as an alternative or comparison.',
    '5. Invent no numbers, benchmarks, dates, quotes or customer names.',
    '6. Prefer concrete, plain sentences. Remove hype adjectives.',
    '7. Return Markdown only: no preamble, no explanation, no wrapping code fence.',
].join('\n');

/** What {@link polish} decided about one draft. */
export interface PolishResult {
    /** The article to ship: the rewrite when it passed the guard, else the input. */
    article: GeneratedArticle;
    /** True when the LLM's text was kept. */
    applied: boolean;
    /** Why the rewrite was discarded, or that the provider failed. */
    warning?: string;
}

/** Options for {@link polish}. */
export interface PolishOptions {
    /** Product name the fact sheet mentions; `the product` when the caller omits it. */
    productName?: string;
}

/** Level + text of every heading, in order — the rewrite must match it exactly. */
function headingSignature(markdown: string): string[] {
    return scanHeadings(markdown).map((heading) => `${heading.level}:${heading.text}`);
}

/** The documented facts a rewrite may restate but must not contradict. */
function factSheet(feature: Feature | undefined, productName: string): string {
    if (feature === undefined) {
        return `The product is ${productName}. Its documentation has no dedicated section for this`
            + ' workflow, so the draft does not cite one.';
    }
    return [
        `The product is ${productName}. The documented feature is "${feature.name}".`,
        feature.description === '' ? '' : `The documentation describes it as: ${feature.description}`,
        'These are the only facts you may rely on.',
    ].filter((line) => line !== '').join('\n');
}

/** Human description of the first place two lists disagree. */
function firstDifference(original: readonly string[], rewritten: readonly string[]): string {
    const limit = Math.max(original.length, rewritten.length);
    for (let index = 0; index < limit; index++) {
        if (original[index] !== rewritten[index]) {
            const before = original[index] === undefined ? '(missing)' : JSON.stringify(original[index]);
            const after = rewritten[index] === undefined ? '(dropped)' : JSON.stringify(rewritten[index]);
            return `entry ${index + 1}: ${before} → ${after}`;
        }
    }
    return 'no difference found';
}

/**
 * Why a rewrite is not the same article, or `undefined` when it is acceptable.
 *
 * Comparing heading signatures catches renames, reordering, additions and
 * deletions in one check; comparing image targets catches a model that decided an
 * `{{RAW_BASE}}` URL was noise and removed it.
 */
export function rewriteProblem(original: string, rewritten: string): string | undefined {
    const originalHeadings = headingSignature(original);
    const rewrittenHeadings = headingSignature(rewritten);
    if (originalHeadings.join('|') !== rewrittenHeadings.join('|')) {
        return `the rewrite changed the heading set (${firstDifference(originalHeadings, rewrittenHeadings)})`;
    }

    const originalImages = extractImageTargets(original);
    const rewrittenImages = extractImageTargets(rewritten);
    if (originalImages.join('|') !== rewrittenImages.join('|')) {
        return `the rewrite changed the image list (${firstDifference(originalImages, rewrittenImages)})`;
    }

    // A rewrite that turns prose into a wall of code has changed the genre.
    if (scanCodeBlocks(rewritten).some((span) => span.lineCount > 12)) {
        return 'the rewrite added a fenced code block longer than 12 lines';
    }

    return undefined;
}

/**
 * Rephrases a validated draft, then proves it is still the same article.
 *
 * Ordering matters and is the point of this function: the skeleton has already
 * passed `articleValidator`, so an "improvement" that renames a section or drops a
 * screenshot can only make things worse. The guard compares heading signatures and
 * image targets; any difference — or any provider error, or an empty answer —
 * discards the rewrite and returns the template article untouched. `applied` says
 * which happened, so the caller can set `generator` honestly.
 */
export async function polish(
    provider: LlmProvider,
    article: GeneratedArticle,
    inventory: FeatureInventory,
    options: PolishOptions = {},
): Promise<PolishResult> {
    if (provider.name === TEMPLATE_PROVIDER_NAME) {
        // Not a failure: this is the default, deterministic path.
        return { article, applied: false };
    }

    const feature = inventory.features.find((entry) => entry.id === article.frontmatter.feature);
    const system = `${POLISH_SYSTEM_PROMPT}\n\n`
        + factSheet(feature, options.productName ?? 'the product');

    let rewritten: string;
    try {
        rewritten = (await provider.complete(system, article.body)).trim();
    } catch (error) {
        return {
            article,
            applied: false,
            warning: 'the LLM rewrite failed, so the template draft is used: '
                + `${(error as Error).message}`,
        };
    }

    if (rewritten === '') {
        return {
            article,
            applied: false,
            warning: 'the LLM returned an empty rewrite, so the template draft is used',
        };
    }

    const problem = rewriteProblem(article.body, rewritten);
    if (problem !== undefined) {
        return { article, applied: false, warning: `${problem}; the template draft is used` };
    }

    return {
        article: { frontmatter: { ...article.frontmatter, generator: 'llm' }, body: rewritten },
        applied: true,
    };
}

// ── The cost guard ───────────────────────────────────────────────────────────

/**
 * A transport that counts what it was asked to do.
 *
 * The engine's whole promise is **zero cost by default**: with none of the three
 * `DISCUSSION_BOT_LLM_*` variables set, a cycle must make no outbound request at
 * all. That is easy to state and easy to break — one eager `fetch` in a code path
 * nobody thought about, and the "free" weekly job is quietly calling somebody's
 * API. So the transport the CLI hands to `resolveProvider` is instrumented, and
 * `costGuardReport` turns the count into a verdict the CLI can act on.
 */
export interface MeteredFetch {
    /**
     * The instrumented transport. `null` when the runtime has no `fetch` at all —
     * passed straight through to `createOpenAiCompatProvider`, which then reports
     * the provider as unavailable rather than crashing.
     */
    fetch: FetchLike | null;
    /** How many calls have been made so far. */
    calls: () => number;
    /** Back to zero, so one run can measure a second phase separately. */
    reset: () => void;
}

/**
 * Wraps a transport in a call counter.
 *
 * The wrapper adds nothing to the request or the response: it delegates and counts,
 * so the instrumented path is the real path.
 */
export function meterFetch(impl: FetchLike | null): MeteredFetch {
    let calls = 0;

    return {
        fetch: impl === null
            ? null
            : (url: string, init: HttpRequestInit): Promise<HttpResponseLike> => {
                calls++;
                return impl(url, init);
            },
        calls: () => calls,
        reset: () => {
            calls = 0;
        },
    };
}

/** The cost guard's verdict, ready to print or to fail a run with. */
export interface CostGuardReport {
    /** False only when the free path made a request. */
    ok: boolean;
    /** One line for the CLI log; also the failure reason. */
    message: string;
}

/**
 * Judges one generation run by what it actually did.
 *
 * `usedLlm: false` (the default, and the only mode CI uses unless a secret is
 * configured) **must** mean zero requests. `usedLlm: true` means the LLM was asked
 * at most once by `polish`, so anything above one there is a retry loop that should
 * be looked at — reported, not failed, because a slow endpoint legitimately retries
 * inside `polish`'s own budget.
 */
export function costGuardReport(options: { usedLlm: boolean; calls: number }): CostGuardReport {
    const { usedLlm, calls } = options;

    if (!usedLlm) {
        return calls === 0
            ? { ok: true, message: 'zero-cost path: 0 outbound request(s) (template provider)' }
            : {
                ok: false,
                message: `the zero-cost path made ${calls} outbound request(s): the template run`
                    + ' must not touch the network — set the LLM variables deliberately, or'
                    + ' remove the call',
            };
    }

    return { ok: true, message: `LLM path: ${calls} outbound request(s)` };
}

/** One line per provider decision, for a CLI log. */
export function describeResolution(resolution: ProviderResolution): string {
    if (resolution.usedLlm) {
        return `llm: ${resolution.provider.name}`;
    }
    return resolution.unavailableReason === undefined
        ? 'llm: not configured (template only)'
        : `llm: template fallback — ${resolution.unavailableReason}`;
}
