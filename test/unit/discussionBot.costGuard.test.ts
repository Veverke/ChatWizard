/**
 * test/unit/discussionBot.costGuard.test.ts
 *
 * Phase 8 — the "zero cost by default" promise, measured.
 *
 * The pipeline's first constraint is that the default path produces a publishable
 * draft with **no LLM, no API key and no outbound call beyond GitHub**. A promise
 * like that decays silently: one `fetch` added to a code path that "only runs when
 * something is configured" and the free weekly job is quietly paying for tokens.
 *
 * These tests are the alarm:
 *
 *   1. `meterFetch` counts what the real transport was asked to do, and changes
 *      nothing about the request it passes through;
 *   2. a run with no `DISCUSSION_BOT_LLM_*` variable makes **zero** calls — the
 *      template provider writes the article, `polish` is never reached;
 *   3. a run that *is* configured does call, so the counter is not vacuous (a
 *      counter that can only read zero proves nothing);
 *   4. the generator and the validator have no network path of their own: with
 *      `globalThis.fetch` replaced by a throwing stub, generating and validating a
 *      real article still succeeds;
 *   5. `costGuardReport` fails the run in exactly one case — a request on the free
 *      path.
 */

import * as assert from 'assert';
import { generateArticle } from '../../src/discussionBot/articleGenerator';
import { hasErrors, validate } from '../../src/discussionBot/articleValidator';
import { loadConfig } from '../../src/discussionBot/config';
import { analyzeSources, readSources } from '../../src/discussionBot/docAnalyzer';
import {
    LLM_API_KEY_ENV,
    LLM_BASE_URL_ENV,
    LLM_ENV_VARS,
    LLM_MODEL_ENV,
    TEMPLATE_PROVIDER_NAME,
    costGuardReport,
    meterFetch,
    polish,
    resolveProvider,
} from '../../src/discussionBot/llmProviders';
import { emptyRegistry } from '../../src/discussionBot/registry';
import { buildCandidates, scoreCandidates } from '../../src/discussionBot/topicSelector';
import { repositoryRoot } from '../helpers/repoRoot';
import type { FetchLike, HttpResponseLike } from '../../src/discussionBot/llmProviders';
import type { DiscussionBotConfig, FeatureInventory, ScoredTopic } from '../../src/discussionBot/types';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** An environment in which nothing LLM-shaped is set. */
const NO_LLM_ENV: Record<string, string | undefined> = {};

/** `yyyy-mm-dd`, fixed so two runs of this suite are identical. */
const GENERATED_AT = '2026-12-08';

/** An environment in which the three variables are set, i.e. an LLM is configured. */
const CONFIGURED_ENV: Record<string, string | undefined> = {
    [LLM_BASE_URL_ENV]: 'https://llm.example/v1',
    [LLM_API_KEY_ENV]: 'test-key',
    [LLM_MODEL_ENV]: 'test-model',
};

/** The topic and inventory a real generation uses; both come from the repository. */
function realInputs(): {
    topic: ScoredTopic;
    inventory: FeatureInventory;
    config: DiscussionBotConfig;
} {
    const root = repositoryRoot();
    const config = loadConfig(root);
    const inventory = analyzeSources(readSources(root, config.sources).files);
    const registry = emptyRegistry();
    const scored = scoreCandidates(buildCandidates(config, inventory, registry), registry, [], config, {
        scenarioStatuses: {},
    });
    const topic = scored.find((entry) => entry.topicId === 'recover-design-decisions');
    assert.ok(topic !== undefined, 'the catalog must still contain "recover-design-decisions"');
    return { topic, inventory, config };
}

/** A transport that never touches the network and records what it was asked. */
function stubTransport(reply: string = 'rewritten'): { fetch: FetchLike; urls: string[] } {
    const urls: string[] = [];
    const transport: FetchLike = (url) => {
        urls.push(url);
        const response: HttpResponseLike = {
            ok: true,
            status: 200,
            text: () => Promise.resolve(JSON.stringify({ choices: [{ message: { content: reply } }] })),
        };
        return Promise.resolve(response);
    };
    return { fetch: transport, urls };
}

// ---------------------------------------------------------------------------
// The counter and its verdict
// ---------------------------------------------------------------------------

suite('discussionBot cost guard', () => {
    test('meterFetch counts calls and passes the request through untouched', async () => {
        const inner = stubTransport();
        const meter = meterFetch(inner.fetch);
        assert.ok(meter.fetch !== null);
        assert.strictEqual(meter.calls(), 0);

        await meter.fetch('https://llm.example/v1/chat/completions', {
            method: 'POST',
            headers: { Authorization: 'Bearer k' },
            body: '{}',
        });

        assert.strictEqual(meter.calls(), 1);
        assert.deepStrictEqual(inner.urls, ['https://llm.example/v1/chat/completions']);

        meter.reset();
        assert.strictEqual(meter.calls(), 0, 'reset exists so one run can measure a second phase');
    });

    test('meterFetch(null) stays a null transport, so an old runtime is not a crash', () => {
        const meter = meterFetch(null);
        assert.strictEqual(meter.fetch, null);
        assert.strictEqual(meter.calls(), 0);
    });

    test('costGuardReport fails only the free path that made a call', () => {
        const free = costGuardReport({ usedLlm: false, calls: 0 });
        assert.strictEqual(free.ok, true);
        assert.ok(free.message.includes('0 outbound request'), free.message);

        const leaked = costGuardReport({ usedLlm: false, calls: 2 });
        assert.strictEqual(leaked.ok, false);
        assert.ok(leaked.message.includes('2 outbound request'), leaked.message);

        const configured = costGuardReport({ usedLlm: true, calls: 1 });
        assert.strictEqual(configured.ok, true);
        assert.ok(configured.message.includes('LLM path'), configured.message);
    });

    // -----------------------------------------------------------------------
    // The paths a cycle actually takes
    // -----------------------------------------------------------------------

    test('with no LLM configured, generation makes zero network calls', () => {
        const { topic, inventory, config } = realInputs();
        const transport = stubTransport();
        const meter = meterFetch(transport.fetch);

        const resolution = resolveProvider({ env: NO_LLM_ENV, fetchImpl: meter.fetch });
        assert.strictEqual(resolution.usedLlm, false, 'an empty environment must not select an LLM');
        assert.strictEqual(resolution.provider.name, TEMPLATE_PROVIDER_NAME);
        assert.strictEqual(
            resolution.unavailableReason,
            undefined,
            'nothing configured is the normal case, never a warning',
        );

        const article = generateArticle({
            topic,
            inventory,
            breakdown: topic.breakdown,
            screenshots: [],
            category: config.publishing.category,
            generatedAt: GENERATED_AT,
        });
        const issues = validate(article, { inventory, screenshots: { enabled: false } });
        assert.strictEqual(hasErrors(issues), false);

        assert.strictEqual(meter.calls(), 0, 'the free path must not touch the transport');
        assert.deepStrictEqual(transport.urls, []);
        assert.deepStrictEqual(
            costGuardReport({ usedLlm: resolution.usedLlm, calls: meter.calls() }),
            { ok: true, message: 'zero-cost path: 0 outbound request(s) (template provider)' },
        );
    });

    test('an LLM, when configured, is called exactly once — so the counter is not vacuous', async () => {
        const { topic, inventory } = realInputs();
        const transport = stubTransport(topic.problem);
        const meter = meterFetch(transport.fetch);

        const resolution = resolveProvider({ env: CONFIGURED_ENV, fetchImpl: meter.fetch });
        assert.strictEqual(resolution.usedLlm, true, 'a complete environment must select the LLM');

        const article = generateArticle({
            topic,
            inventory,
            breakdown: topic.breakdown,
            screenshots: [],
            category: 'General',
            generatedAt: GENERATED_AT,
        });
        await polish(resolution.provider, article, inventory);

        assert.strictEqual(meter.calls(), 1, 'one polish, one request');
        assert.strictEqual(transport.urls.length, 1);
        assert.strictEqual(costGuardReport({ usedLlm: true, calls: meter.calls() }).ok, true);
    });

    test('the generator and the validator have no network path of their own', () => {
        const { topic, inventory, config } = realInputs();
        const original = (globalThis as { fetch?: unknown }).fetch;
        let reached = 0;

        try {
            (globalThis as { fetch?: unknown }).fetch = () => {
                reached++;
                throw new Error('the generator must not use the network');
            };

            const article = generateArticle({
                topic,
                inventory,
                breakdown: topic.breakdown,
                screenshots: [],
                category: config.publishing.category,
                generatedAt: GENERATED_AT,
            });
            validate(article, { inventory, screenshots: { enabled: false } });
        } finally {
            (globalThis as { fetch?: unknown }).fetch = original;
        }

        assert.strictEqual(reached, 0, 'nothing on the template path may reach globalThis.fetch');
    });

    test('a partial configuration is reported, not silently charged', () => {
        // The middle outcome of `resolveProvider`: somebody set *some* variables.
        const resolution = resolveProvider({ env: { [LLM_BASE_URL_ENV]: 'https://llm.example/v1' } });
        assert.strictEqual(resolution.usedLlm, false);
        assert.ok(
            (resolution.unavailableReason ?? '').includes(LLM_API_KEY_ENV),
            `the reason must name the missing variable, got: ${resolution.unavailableReason}`,
        );
        assert.strictEqual(LLM_ENV_VARS.length, 3);
    });
});
