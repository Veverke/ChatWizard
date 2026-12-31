// test/unit/instructionsDiscovery.noLlm.test.ts
//
// Phase 2 / P2-B acceptance: "core discovery works with no model" is a state, not
// a hope (principle P9).
//
// Three ways of having no model, all of which must still produce candidates and
// must say which one happened:
//   - the switch is off (`chatwizard.instructions.discovery.useLlm: false`);
//   - the switch is on but no provider answers (`complete: async () => null`);
//   - the switch is on but the user never consented, and there is no way to ask.
//
// The `complete` spy is the point: "zero model calls" is asserted by counting, not
// by reading the code.

import * as assert from 'assert';

import { runDiscovery } from '../../src/instructions/discovery';
import { clearInstructionsLlmCache } from '../../src/instructions/llm';
import { memorySource, session, user } from './support/discoveryFixtures';
import type { Session } from '../../src/types/index';

/** One session with a directive and a second one the model might find. */
function corpus(): Session[] {
    return [
        session('s1', [
            user('m1', 'Always use pnpm instead of npm in this repo.'),
            user('m2', 'I like the blue theme, keep it.'),
        ]),
        session('s2', [user('m1', 'Never commit directly to main.')]),
    ];
}

/** A transport that records how often it was called. */
function spyCompletion(answer: string | null = null) {
    const calls: string[] = [];
    return {
        calls,
        complete: async (
            _systemPrompt: string | undefined,
            userContent: string,
        ): Promise<string | null> => {
            calls.push(userContent);
            return answer;
        },
    };
}

suite('instructionsDiscovery.noLlm — degraded modes', () => {
    setup(() => { clearInstructionsLlmCache(); });

    test('useLlm: false makes zero model calls and says so', async () => {
        const spy = spyCompletion('{"rules":[]}');
        const result = await runDiscovery({
            source: memorySource(corpus()),
            llm: { enabled: false, consent: 'granted', deps: { complete: spy.complete } },
            now: () => 0,
        });

        assert.deepStrictEqual(spy.calls, [], 'the kill switch must prevent every call');
        assert.strictEqual(result.llm.mode, 'off');
        assert.strictEqual(result.llm.requests, 0);
        assert.strictEqual(result.candidates.length, 2, 'heuristics still work');
    });

    test('a model that never answers degrades to heuristics only', async () => {
        const spy = spyCompletion(null);
        const result = await runDiscovery({
            source: memorySource(corpus()),
            llm: { enabled: true, consent: 'granted', deps: { complete: spy.complete } },
            now: () => 0,
        });

        assert.ok(spy.calls.length > 0, 'the scan did ask');
        assert.strictEqual(result.llm.mode, 'heuristics-only');
        assert.strictEqual(result.llm.used, false);
        assert.strictEqual(result.candidates.length, 2, 'the heuristic result survives');
        assert.ok(
            result.notes.some(note => note.includes('heuristics only (no model available)')),
            'the report must disclose reduced coverage',
        );
        assert.ok(result.candidates.every(candidate => candidate.extractedBy === 'heuristic'));
    });

    test('no recorded consent and no way to ask means no call at all', async () => {
        const spy = spyCompletion('{"rules":[]}');
        const result = await runDiscovery({
            source: memorySource(corpus()),
            llm: { enabled: true, consent: 'unknown', deps: { complete: spy.complete } },
            now: () => 0,
        });

        assert.deepStrictEqual(spy.calls, [], 'consent fails closed');
        assert.strictEqual(result.candidates.length, 2);
        assert.strictEqual(result.llm.mode, 'heuristics-only');
    });

    test('a declined consent request stops the model stage and is reported', async () => {
        const spy = spyCompletion('{"rules":[]}');
        const result = await runDiscovery({
            source: memorySource(corpus()),
            llm: {
                enabled: true,
                consent: 'unknown',
                deps: { complete: spy.complete },
                requestConsent: async () => ({ granted: false, date: '2026-01-01' }),
            },
            now: () => 0,
        });

        assert.deepStrictEqual(spy.calls, []);
        assert.ok(result.notes.some(note => note.includes('no consent')));
        assert.strictEqual(result.consent, undefined, 'a refusal is not recorded as consent');
        assert.strictEqual(result.candidates.length, 2);
    });

    test('a granted consent is recorded once and passed to the caller', async () => {
        const spy = spyCompletion('{"rules":[]}');
        let asked = 0;
        const result = await runDiscovery({
            source: memorySource(corpus()),
            llm: {
                enabled: true,
                consent: 'unknown',
                deps: { complete: spy.complete },
                provider: 'vscode',
                requestConsent: async request => {
                    asked += 1;
                    return { granted: true, date: '2026-01-01', provider: request.provider };
                },
            },
            now: () => 0,
        });

        assert.strictEqual(asked, 1, 'the dialog is asked once per scan, not per request');
        assert.ok(spy.calls.length > 0);
        assert.strictEqual(result.consent?.granted, true);
        assert.strictEqual(result.consent?.provider, 'vscode');
        assert.ok(
            (result.llm.provider ?? '').includes('chatwizard.llmProvider=vscode'),
            'the report names the provider that was asked',
        );
        assert.strictEqual(result.llm.model, undefined, 'no model is claimed: the transport does not report one');
    });
});
