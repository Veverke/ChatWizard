/**
 * test/unit/agents.detailsModel.test.ts
 *
 * The drawer model's contract (work plan Phase 8, Appendix G.6 + §3.6):
 * four sections from a live fixture, an honest history-only degradation, the
 * bounded slices, repeated-operation detection, planner-step mapping, clock
 * skew, token distribution and the neutral `unknown` states.
 */

import * as assert from 'assert';
import {
    buildAgentDetails,
    DEFAULT_AGENT_DETAILS_EVENT_LIMIT,
    detailsEventLimit,
    distributeTokens,
    repeatedOperationsOf,
} from '../../src/agents/agentDetailsModel';
import { AgentExecution, AgentToolInvocation } from '../../src/agents/types';
import {
    NOW,
    commandEvent,
    errorEvent,
    executionBatch,
    makeExecution,
    minutesAgo,
    minutesFrom,
    plannerStepEvent,
    toolCallEvent,
} from '../fixtures/agents/agents';

const NOW_DATE = new Date(NOW);

function liveExecution(overrides: Partial<AgentExecution> = {}): AgentExecution {
    return makeExecution({
        startedAt: minutesAgo(30),
        lastActivityAt: minutesAgo(2),
        ...overrides,
    });
}

/** A slice of commands/tools inside the execution's window. */
function eventSlice(from = minutesAgo(30)) {
    return [
        toolCallEvent(minutesFrom(from, 1), { toolName: 'view', arguments: { file_path: 'src/a.ts' }, success: true }),
        commandEvent(minutesFrom(from, 2), { commandText: 'npm test', exitCode: 0 }),
        errorEvent(minutesFrom(from, 3), 'Command failed'),
        plannerStepEvent(minutesFrom(from, 4), { description: 'Read the code', status: 'completed' }),
        plannerStepEvent(minutesFrom(from, 5), { description: 'Write the fix', status: 'in-progress' }),
        plannerStepEvent(minutesFrom(from, 6), { description: 'Run tests' }),
    ];
}

suite('Agent details model — the four sections', () => {
    test('a live execution with events fills Overview, Execution, Resources and Health', () => {
        const execution = liveExecution({ filesTouched: ['src/a.ts', 'src/b.ts'] });
        const details = buildAgentDetails(execution, eventSlice(), NOW_DATE, { eventLimit: 50 });

        assert.strictEqual(details.executionId, execution.executionId);
        assert.strictEqual(details.focus, 'overview');
        assert.deepStrictEqual(details.unavailable, [], 'a readable slice leaves every section available');

        // Overview — everything the persisted row proves.
        assert.strictEqual(details.overview.goal, execution.goal);
        assert.strictEqual(details.overview.parentSessionId, execution.parentSessionId);
        assert.strictEqual(details.overview.filesTouched, 2);
        assert.strictEqual(details.overview.statusLabel, 'Running');
        assert.match(details.overview.evidenceNote, /^observed — GitHub Copilot agent session$/);
        assert.strictEqual(details.overview.attempt, 1);

        // Execution — events, newest first, honest planner states.
        assert.strictEqual(details.execution.toolInvocations.length, 2);
        assert.strictEqual(details.execution.toolInvocations[0].name, 'command', 'newest first');
        assert.strictEqual(details.execution.toolInvocations[1].target, 'src/a.ts');
        assert.strictEqual(details.execution.plannerSteps?.length, 3);
        assert.deepStrictEqual(details.execution.plannerSteps?.map((step) => step.state), ['done', 'active', 'pending']);
        assert.ok(details.execution.timeline.length > 0, 'the timeline is bucketed, not empty');

        // Resources — exact totals, estimated series, no invented context window.
        assert.strictEqual(details.resources.tokens.total, execution.tokens.total);
        assert.strictEqual(details.resources.tokenSeries.length, 12);
        assert.strictEqual(details.resources.tokenSeriesEstimated, true);
        assert.strictEqual(details.resources.contextUtilization, undefined, 'no context window is recorded');

        // Health — newest error first, acknowledgement state from the row.
        assert.deepStrictEqual(details.health.errors.map((error) => error.message), ['Command failed']);
        assert.strictEqual(details.health.acknowledged, false);
        assert.strictEqual(details.health.stall, undefined, 'a running execution is not stalled');
    });

    test('a history-only execution keeps Overview/Health and refuses Execution/Resources', () => {
        const execution = liveExecution({
            executionId: 'history-only',
            status: 'completed',
            statusBasis: 'activity-recency',
            endedAt: minutesAgo(20),
            outcome: { kind: 'succeeded', basis: 'terminal-record', confidence: 'high' },
            acknowledged: true,
        });
        const details = buildAgentDetails(execution, [], NOW_DATE);

        assert.deepStrictEqual(details.unavailable, ['execution', 'resources']);
        assert.deepStrictEqual(details.execution.toolInvocations, [], 'no fabricated tool calls');
        assert.deepStrictEqual(details.execution.timeline, []);
        assert.deepStrictEqual(details.health.errors, []);
        assert.strictEqual(details.overview.goal, execution.goal, 'Overview is populated');
        assert.strictEqual(details.health.acknowledged, true, 'Health is populated');
        assert.strictEqual(details.overview.outcome.kind, 'succeeded');
    });

    test('an unreadable log store (`events === undefined`) degrades exactly like a pruned record', () => {
        const details = buildAgentDetails(liveExecution(), undefined, NOW_DATE);
        assert.deepStrictEqual(details.unavailable, ['execution', 'resources']);
        assert.deepStrictEqual(details.execution.toolInvocations, []);
    });

    test('a conversation never claims execution detail', () => {
        const details = buildAgentDetails(liveExecution({ conversation: true }), eventSlice(), NOW_DATE);
        assert.strictEqual(details.overview.conversation, true);
        assert.deepStrictEqual(details.unavailable, ['execution', 'resources']);
    });
});

suite('Agent details model — honesty', () => {
    test('a reconstructed execution is worded "Recently active" and never "Running"', () => {
        const execution = liveExecution({ evidenceGrade: 'reconstructed', status: 'running' });
        const details = buildAgentDetails(execution, eventSlice(), NOW_DATE);
        assert.strictEqual(details.overview.statusLabel, 'Recently active');
        assert.match(details.overview.evidenceNote, /^reconstructed — derived from the GitHub Copilot session record$/);
    });

    test('an open execution never reports a terminal outcome', () => {
        const execution = liveExecution({
            outcome: { kind: 'succeeded', basis: 'final-message', confidence: 'low' },
        });
        const details = buildAgentDetails(execution, eventSlice(), NOW_DATE);
        assert.strictEqual(details.overview.outcome.kind, 'unknown', 'completion is not success');
    });

    test('a `stuck` execution carries its stall basis and elapsed silence', () => {
        const execution = liveExecution({ status: 'stuck', statusBasis: 'in-flight-tool', lastActivityAt: minutesAgo(30) });
        const details = buildAgentDetails(execution, eventSlice(), NOW_DATE);
        assert.ok(details.health.stall, 'a stall is detected');
        assert.strictEqual(details.health.stall!.basis, 'in-flight-tool');
        assert.match(details.health.stall!.detail, /30m without new activity — an action is in flight/);
    });

    test('a future `startedAt` yields 0 elapsed, never a negative duration', () => {
        const execution = liveExecution({ startedAt: minutesFrom(NOW, 30), lastActivityAt: minutesFrom(NOW, 20) });
        const details = buildAgentDetails(execution, eventSlice(minutesFrom(NOW, 30)), NOW_DATE);
        assert.strictEqual(details.overview.elapsedMs, 0);
        assert.ok((details.health.sinceLastActivityMs ?? 0) >= 0);
    });

    test('context utilisation appears only when the artifact records a window', () => {
        const withWindow = liveExecution({ contextWindow: { usedTokens: 12_000, windowTokens: 128_000 } });
        assert.deepStrictEqual(
            buildAgentDetails(withWindow, eventSlice(), NOW_DATE).resources.contextUtilization,
            { usedTokens: 12_000, windowTokens: 128_000 },
        );
    });

    test('`isDemo` is propagated to the drawer', () => {
        const details = buildAgentDetails(liveExecution({ isDemo: true }), eventSlice(), NOW_DATE);
        assert.strictEqual(details.isDemo, true);
    });
});


suite('Agent details model — bounds & repeated operations', () => {
    test('500 events are truncated to the limit, with the rest counted', () => {
        const execution = liveExecution();
        const events = Array.from({ length: 500 }, (_value, index) =>
            toolCallEvent(minutesFrom(execution.startedAt, index % 20), { toolName: `tool-${index}`, success: true }));
        const details = buildAgentDetails(execution, events, NOW_DATE, { eventLimit: 50 });
        assert.strictEqual(details.execution.toolInvocations.length, 50);
        assert.strictEqual(details.execution.truncatedCount, 450);
    });

    test('the default limit is 50 and the stored value is clamped', () => {
        assert.strictEqual(DEFAULT_AGENT_DETAILS_EVENT_LIMIT, 50);
        assert.strictEqual(detailsEventLimit(undefined), 50);
        assert.strictEqual(detailsEventLimit('many'), 50);
        assert.strictEqual(detailsEventLimit(-4), 50);
        assert.strictEqual(detailsEventLimit(0), 50);
        assert.strictEqual(detailsEventLimit(7.9), 7);
        assert.strictEqual(detailsEventLimit(99_999), 500, 'a drawer is not a log viewer');
    });

    test('the same tool+target three times consecutively is one entry; non-consecutive is split', () => {
        const invocations: AgentToolInvocation[] = [
            { name: 'view', target: 'a.ts', startedAt: minutesAgo(5), status: 'ok' },
            { name: 'view', target: 'a.ts', startedAt: minutesAgo(4), status: 'ok' },
            { name: 'view', target: 'a.ts', startedAt: minutesAgo(3), status: 'ok' },
        ];
        assert.deepStrictEqual(repeatedOperationsOf(invocations), [{ signature: 'view a.ts', count: 3 }]);

        const split: AgentToolInvocation[] = [
            ...invocations,
            { name: 'edit', target: 'a.ts', startedAt: minutesAgo(2), status: 'ok' },
            { name: 'view', target: 'a.ts', startedAt: minutesAgo(1), status: 'ok' },
            { name: 'view', target: 'a.ts', startedAt: minutesAgo(0), status: 'ok' },
        ];
        assert.deepStrictEqual(repeatedOperationsOf(split), [
            { signature: 'view a.ts', count: 3 },
            { signature: 'view a.ts', count: 2 },
        ]);
    });

    test('errors are newest first and bounded', () => {
        const execution = liveExecution();
        const events = [
            errorEvent(minutesFrom(execution.startedAt, 1), 'first'),
            errorEvent(minutesFrom(execution.startedAt, 5), 'third'),
            errorEvent(minutesFrom(execution.startedAt, 3), 'second'),
        ];
        const details = buildAgentDetails(execution, events, NOW_DATE, { eventLimit: 2 });
        assert.deepStrictEqual(details.health.errors.map((error) => error.message), ['third', 'second']);
        assert.strictEqual(details.health.errorsTruncated, 1);
    });

    test('tokens are distributed over the activity buckets and the sum is exact', () => {
        const series = distributeTokens(1_000, [1, 0, 2, 0, 1]);
        assert.strictEqual(series.reduce((left, right) => left + right, 0), 1_000);
        assert.deepStrictEqual(distributeTokens(0, [1, 1]), [0, 0]);
        const details = buildAgentDetails(liveExecution(), eventSlice(), NOW_DATE);
        assert.strictEqual(
            details.resources.tokenSeries.reduce((left, right) => left + right, 0),
            details.resources.tokens.total,
        );
    });

    test('the timeline bucket count matches the card sparkline resolution', () => {
        const details = buildAgentDetails(liveExecution(), eventSlice(), NOW_DATE);
        assert.strictEqual(details.execution.timeline.length, 12);
    });

    test('a malformed planner payload omits the field instead of throwing', () => {
        const execution = liveExecution();
        const events = [plannerStepEvent(minutesFrom(execution.startedAt, 1), { description: '', status: undefined })];
        const details = buildAgentDetails(execution, events as never, NOW_DATE);
        assert.strictEqual(details.execution.plannerSteps?.length, 1);
        assert.strictEqual(details.execution.plannerSteps?.[0].state, 'pending');
    });

    test('the builder never throws on a hostile row', () => {
        const hostile = liveExecution({
            startedAt: 'not-a-date',
            lastActivityAt: undefined,
            tokens: undefined as never,
            activity: undefined as never,
            progress: undefined as never,
        });
        const details = buildAgentDetails(hostile, [commandEvent('also-not-a-date')], new Date('nope'), { eventLimit: 3 });
        assert.strictEqual(details.overview.elapsedMs, undefined);
        assert.strictEqual(details.execution.toolInvocations.length, 1);
        assert.strictEqual(details.resources.tokenSeries.length, 0);
    });

    test('a batch of 250 executions builds without a throw', () => {
        for (const execution of executionBatch(250)) {
            assert.ok(buildAgentDetails(execution, [], NOW_DATE));
        }
    });
});

