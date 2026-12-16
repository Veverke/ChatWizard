/**
 * test/unit/agents.filterEngine.test.ts
 *
 * View scope (§10.5 E.1) and the five filter dimensions (R10–R14).
 *
 * The two behaviours the roadmap calls out explicitly: a failed execution stays
 * in Live until acknowledged, and "mode × status" must behave identically in all
 * three scopes — a filter is not a scope and a scope is not a filter.
 */

import * as assert from 'assert';
import { buildExecutions } from '../../src/agents/agentExecutionBuilder';
import { applyFilter, computeFacets, countByMode, facetsForMode, inModeScope, isProblematic } from '../../src/agents/agentFilterEngine';
import { AgentExecutionInput } from '../../src/agents/agentExecutionBuilder';
import { makeExecution, makeSummary, minutesAgo, NOW } from '../fixtures/agents/agents';

const context = { now: NOW };

function build(): ReturnType<typeof buildExecutions> {
    const inputs: AgentExecutionInput[] = [
        // live
        { summary: makeSummary({ id: 's-running', title: 'Fix the parser' }), signals: { inFlightTool: true, lastActivityAt: minutesAgo(2) } },
        { summary: makeSummary({ id: 's-stuck', title: 'Migrate the cache' }), signals: { inFlightTool: true, lastActivityAt: minutesAgo(40) } },
        { summary: makeSummary({ id: 's-waiting', title: 'Await confirmation' }), signals: { lastNoticeVariant: 'confirmation', lastActivityAt: minutesAgo(3) } },
        // a failed execution, unacknowledged
        {
            summary: makeSummary({ id: 's-failed', title: 'Broken build' }),
            signals: { lastActivityIsError: true, errorEvidence: 'notice', lastActivityAt: minutesAgo(30) },
        },
        // a failed execution the user acknowledged
        {
            summary: makeSummary({ id: 's-ack', title: 'Acknowledged failure' }),
            signals: { lastActivityIsError: true, errorEvidence: 'notice', lastActivityAt: minutesAgo(31) },
            acknowledged: true,
        },
        // completed
        {
            summary: makeSummary({ id: 's-done', title: 'Ship the docs', model: 'claude-3-5-sonnet', createdAt: minutesAgo(400), updatedAt: minutesAgo(200) }),
            signals: { concluded: true, lastActivityAt: minutesAgo(200) },
        },
    ];
    return buildExecutions(inputs, context);
}

suite('agentFilterEngine — view scope', () => {
    test('Live holds running, stuck, waiting and an unacknowledged failure — never completed', () => {
        const executions = build();
        const live = applyFilter(executions, { mode: 'live' });
        assert.deepStrictEqual(live.map((e) => e.parentSessionId).sort(), ['s-failed', 's-running', 's-stuck', 's-waiting']);
        assert.ok(live.every((execution) => execution.status !== 'completed'));
    });

    test('an acknowledged failure leaves Live but stays in Completed and All', () => {
        const executions = build();
        const live = applyFilter(executions, { mode: 'live' }).map((e) => e.parentSessionId);
        const completed = applyFilter(executions, { mode: 'completed' }).map((e) => e.parentSessionId);
        const all = applyFilter(executions, { mode: 'all' }).map((e) => e.parentSessionId);
        assert.ok(!live.includes('s-ack'));
        assert.ok(completed.includes('s-ack'));
        assert.ok(all.includes('s-ack'));
    });

    test('Completed is the terminal set, whatever the status', () => {
        const completed = applyFilter(build(), { mode: 'completed' });
        assert.deepStrictEqual(completed.map((e) => e.parentSessionId).sort(), ['s-ack', 's-done', 's-failed']);
        assert.ok(completed.every((execution) => execution.endedAt !== undefined));
    });

    test('All is the union, de-duplicated by execution id', () => {
        const all = applyFilter(build(), { mode: 'all' });
        assert.strictEqual(all.length, 6);
        assert.strictEqual(new Set(all.map((e) => e.executionId)).size, 6);
    });

    test('countByMode counts each scope independently', () => {
        assert.deepStrictEqual(countByMode(build()), { live: 4, completed: 3, all: 6 });
    });

    test('inModeScope is total: every mode answers for every execution', () => {
        for (const execution of build()) {
            for (const mode of ['live', 'completed', 'all'] as const) {
                assert.strictEqual(typeof inModeScope(execution, mode), 'boolean');
            }
        }
    });
});


suite('agentFilterEngine — dimensions', () => {
    test('session, time, model, goal and status compose', () => {
        const executions = build();
        assert.deepStrictEqual(
            applyFilter(executions, { mode: 'all', sessionId: 's-running' }).map((e) => e.executionId),
            ['s-running']
        );
        assert.deepStrictEqual(
            applyFilter(executions, { mode: 'all', model: 'claude-3-5-sonnet' }).map((e) => e.executionId),
            ['s-done']
        );
        assert.deepStrictEqual(
            applyFilter(executions, { mode: 'all', goal: 'PARSER' }).map((e) => e.executionId),
            ['s-running']
        );
        assert.deepStrictEqual(
            applyFilter(executions, { mode: 'all', statuses: ['stuck'] }).map((e) => e.executionId),
            ['s-stuck']
        );
    });

    test('time bounds are inclusive on startedAt', () => {
        const executions = build();
        const done = executions.find((e) => e.executionId === 's-done');
        assert.ok(done);
        assert.deepStrictEqual(
            applyFilter(executions, { mode: 'all', from: done.startedAt, to: done.startedAt }).map((e) => e.executionId),
            ['s-done']
        );
        assert.deepStrictEqual(applyFilter(executions, { mode: 'all', from: minutesAgo(1) }), []);
    });

    test('a status filter applies identically in all three modes', () => {
        const executions = build();
        for (const mode of ['live', 'completed', 'all'] as const) {
            const filtered = applyFilter(executions, { mode, statuses: ['failed'] });
            const expected = applyFilter(executions, { mode }).filter((execution) => execution.status === 'failed');
            assert.deepStrictEqual(filtered.map((e) => e.executionId), expected.map((e) => e.executionId));
        }
    });

    test('"only problematic" answers each mode\'s question: attention in Live, bad results in Completed', () => {
        const ids = (mode: 'live' | 'completed' | 'all') =>
            applyFilter(build(), { mode, onlyProblematic: true }).map((e) => e.parentSessionId).sort();

        // Live asks "what needs me": waiting input + stuck + an unacknowledged failure.
        assert.deepStrictEqual(ids('live'), ['s-failed', 's-stuck', 's-waiting']);
        // Completed asks "how did it go": a failed or partial outcome.
        assert.deepStrictEqual(ids('completed'), ['s-ack', 's-done', 's-failed']);
        // All is the union of both questions.
        assert.deepStrictEqual(ids('all'), ['s-ack', 's-done', 's-failed', 's-stuck', 's-waiting']);
    });

suite('agentFilterEngine — ordering', () => {
    test('Live puts urgency first, then the longest-running', () => {
        const live = applyFilter(build(), { mode: 'live' });
        assert.deepStrictEqual(live.map((e) => e.status), ['waiting-input', 'stuck', 'failed', 'running']);
    });

    test('Completed orders by endedAt, newest first', () => {
        const completed = applyFilter(build(), { mode: 'completed' });
        assert.deepStrictEqual(completed.map((e) => e.parentSessionId), ['s-failed', 's-ack', 's-done']);
    });

    test('All orders terminal first (newest ended), then everything else', () => {
        const all = applyFilter(build(), { mode: 'all' });
        assert.deepStrictEqual(all.slice(0, 3).map((e) => e.parentSessionId), ['s-failed', 's-ack', 's-done']);
    });
});

suite('agentFilterEngine — facets', () => {
    test('facets come from the unfiltered set', () => {
        const executions = build();
        const facets = computeFacets(executions);
        const filtered = applyFilter(executions, { mode: 'all', goal: 'parser' });
        assert.strictEqual(filtered.length, 1);
        // The session the filter just hid is still offered as an option.
        assert.ok(facets.sessions.some((facet) => facet.value === 's-done'));
        assert.strictEqual(facets.sessions.find((facet) => facet.value === 's-done')?.label, 'Ship the docs');
    });

    test('models, statuses and sources are counted', () => {
        const facets = computeFacets(build());
        assert.deepStrictEqual(facets.models.map((facet) => facet.value).sort(), ['claude-3-5-sonnet', 'gpt-4o']);
        assert.strictEqual(facets.sources.length, 1);
        assert.strictEqual(facets.sources[0].label, 'GitHub Copilot');
        assert.strictEqual(facets.statuses.find((facet) => facet.value === 'failed')?.count, 2);
    });
});


    test('goal matching is substring and case-insensitive, never a regex', () => {
        const executions = build();
        assert.strictEqual(applyFilter(executions, { mode: 'all', goal: 'fix the' }).length, 1);
        assert.strictEqual(applyFilter(executions, { mode: 'all', goal: '.*' }).length, 0);
    });

    test('no time bound means no time filter — an unparseable start is only excluded by a bound', () => {
        const broken = buildExecutions([{
            summary: makeSummary({ id: 'broken-timestamp', createdAt: 'not-a-date', updatedAt: 'not-a-date' }),
        }], context);
        assert.strictEqual(broken.length, 1);
        assert.strictEqual(applyFilter(broken, { mode: 'all' }).length, 1);
        assert.strictEqual(applyFilter(broken, { mode: 'all', from: minutesAgo(10) }).length, 0);
    });

suite('agentFilterEngine — Phase 7: multi-select, per-mode facets and conversations', () => {
    test('several status chips match with OR, and an unknown session id is empty rather than "all"', () => {
        const executions = build();
        const two = applyFilter(executions, { mode: 'all', statuses: ['stuck', 'waiting-input'] });
        assert.deepStrictEqual(two.map((e) => e.parentSessionId).sort(), ['s-stuck', 's-waiting']);
        assert.deepStrictEqual(applyFilter(executions, { mode: 'all', statuses: [] }).length, 6,
            'an empty chip set is no status filter');
        assert.deepStrictEqual(applyFilter(executions, { mode: 'all', sessionId: 'no-such-session' }), []);
    });

    test('facets are computed from the mode\'s unfiltered set, so a filter cannot hide a reset option', () => {
        const executions = build();
        const live = facetsForMode(executions, 'live');
        const completed = facetsForMode(executions, 'completed');
        assert.ok(!live.statuses.some((facet) => facet.value === 'completed'), 'Live lists no completed chip');
        assert.ok(completed.statuses.some((facet) => facet.value === 'completed'));
        assert.ok(completed.models.some((facet) => facet.value === 'gpt-4o'),
            'the model present in the Completed scope is listed');

        // A filter that matches nothing leaves the option list untouched.
        const filtered = applyFilter(executions, { mode: 'live', goal: 'nothing-matches-this' });
        assert.strictEqual(filtered.length, 0);
        assert.deepStrictEqual(facetsForMode(executions, 'live').models.map((facet) => facet.value).sort(),
            live.models.map((facet) => facet.value).sort());
    });

    test('session facets carry their source, so the picker can group by it', () => {
        const session = computeFacets(build()).sessions.find((facet) => facet.value === 's-running');
        assert.strictEqual(session?.source, 'copilot');
    });

    test('a conversation is never Live, never problematic and never counted as a run', () => {
        const conversation = makeExecution({
            executionId: 'c-1',
            conversation: true,
            status: 'completed',
            endedAt: minutesAgo(5),
            outcome: { kind: 'partial', basis: 'final-message', confidence: 'low' },
        });
        assert.strictEqual(inModeScope(conversation, 'live'), false, 'a conversation is not work in flight');
        assert.strictEqual(inModeScope(conversation, 'completed'), true);
        assert.strictEqual(isProblematic(conversation, 'all'), false, 'there is nothing to handle');
        assert.deepStrictEqual(countByMode([conversation]), { live: 0, completed: 0, all: 0 });
    });

    test('conversations appear only when the toggle asks for them, in every mode', () => {
        const conversation = makeExecution({
            executionId: 'c-1',
            conversation: true,
            status: 'completed',
            endedAt: minutesAgo(5),
        });
        const runs = build();
        const all = [...runs, conversation];

        for (const mode of ['live', 'completed', 'all'] as const) {
            assert.ok(!applyFilter(all, { mode }).some((e) => e.executionId === 'c-1'), `${mode}: off by default`);
            const shown = applyFilter(all, { mode, includeConversations: true });
            const expected = mode === 'live' ? 0 : 1;
            assert.strictEqual(shown.filter((e) => e.executionId === 'c-1').length, expected,
                `${mode}: the toggle is the only way in`);
        }
    });
});

});
