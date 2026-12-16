/**
 * test/unit/agents.summaryModel.test.ts
 *
 * Per-mode aggregates for the header strip (Phase 5 renders them).
 */

import * as assert from 'assert';
import { escapeHtml } from '../../src/views/sessionRenderer';
import { buildExecutions } from '../../src/agents/agentExecutionBuilder';
import { inModeScope } from '../../src/agents/agentFilterEngine';
import { successRateOf, summarise } from '../../src/agents/agentSummaryModel';
import {
    completedSummaryText,
    liveSummaryText,
    renderAgentLegend,
    renderSummaryStrip,
    successRateText,
    summaryText,
} from '../../src/agents/agentSummaryStrip';
import { NOW, commandEvent, fileOperationEvent, makeExecution, makeSummary, minutesAgo, roadmapCompletedSet, roadmapLiveSet } from '../fixtures/agents/agents';

const context = { now: NOW };

function executions() {
    return buildExecutions([
        { summary: makeSummary({ id: 'running', userTokens: 1_000, assistantTokens: 1_000 }), signals: { inFlightTool: true, lastActivityAt: minutesAgo(2) } },
        { summary: makeSummary({ id: 'stuck' }), signals: { inFlightTool: true, lastActivityAt: minutesAgo(40) } },
        {
            summary: makeSummary({ id: 'failed' }),
            signals: { lastActivityIsError: true, errorEvidence: 'notice', lastActivityAt: minutesAgo(30) },
        },
        {
            summary: makeSummary({ id: 'ack', createdAt: minutesAgo(300), updatedAt: minutesAgo(200) }),
            signals: { lastActivityIsError: true, errorEvidence: 'notice', lastActivityAt: minutesAgo(200) },
            acknowledged: true,
        },
        {
            summary: makeSummary({ id: 'done', createdAt: minutesAgo(400), updatedAt: minutesAgo(200) }),
            signals: { concluded: true, lastActivityAt: minutesAgo(200), terminalRecord: 'success' },
        },
    ], context);
}

suite('agentSummaryModel — per-mode aggregates', () => {
    test('Live counts statuses and problems, and carries no outcome counts', () => {
        const live = executions().filter((execution) => inModeScope(execution, 'live'));
        const aggregate = summarise(live, 'live');
        assert.strictEqual(aggregate.total, 3);
        assert.strictEqual(aggregate.statusCounts.running, 1);
        assert.strictEqual(aggregate.statusCounts.stuck, 1);
        assert.strictEqual(aggregate.statusCounts.failed, 1);
        assert.strictEqual(aggregate.problemCount, 2, 'stuck + the unresolved failure');
        assert.strictEqual(aggregate.outcomeCounts, undefined);
    });

    test('Completed counts outcomes; an acknowledged failure is not a problem', () => {
        const completed = executions().filter((execution) => inModeScope(execution, 'completed'));
        const aggregate = summarise(completed, 'completed');
        assert.strictEqual(aggregate.total, 3);
        assert.strictEqual(aggregate.problemCount, 1, 'the unacknowledged failed one only');
        assert.strictEqual(aggregate.acknowledgedCount, 1);
        assert.strictEqual(aggregate.outcomeCounts?.failed, 2, 'failure is an outcome, acknowledged or not');
        assert.strictEqual(aggregate.outcomeCounts?.succeeded, 1);
    });

    test('All counts everything', () => {
        const aggregate = summarise(executions(), 'all');
        assert.strictEqual(aggregate.total, 5);
        assert.strictEqual(Object.values(aggregate.statusCounts).reduce((sum, value) => sum + (value ?? 0), 0), 5);
    });

    test('tokens are summed; the cost is only present when something was priced', () => {
        const aggregate = summarise(executions(), 'all');
        assert.strictEqual(aggregate.tokens.total, 2_000 + 4 * 3_000);
        assert.ok(aggregate.tokens.estimatedCostUsd !== undefined);

        const unpriced = summarise(buildExecutions([{ summary: makeSummary({ model: 'mystery' }) }], context), 'all');
        assert.strictEqual(unpriced.tokens.estimatedCostUsd, undefined);
    });

    test('overall progress is the mean of the known values, with its count', () => {
        const executionsWithProgress = buildExecutions([
            {
                summary: makeSummary({ id: 'p1', createdAt: minutesAgo(30) }),
                events: [fileOperationEvent(minutesAgo(20), 'src/a.ts')],
                signals: { lastActivityAt: minutesAgo(20) },
            },
            {
                summary: makeSummary({ id: 'p2', createdAt: minutesAgo(30) }),
                events: [fileOperationEvent(minutesAgo(20), 'src/b.ts'), commandEvent(minutesAgo(15))],
                signals: { lastActivityAt: minutesAgo(15) },
            },
        ], context);

        const aggregate = summarise(executionsWithProgress, 'live');
        assert.strictEqual(aggregate.overallProgress.knownCount, 2);
        assert.strictEqual(aggregate.overallProgress.percent, Math.round((55 + 80) / 2));
    });

    test('an empty snapshot yields zeros and a null progress, never NaN', () => {
        const aggregate = summarise([], 'live');
        assert.strictEqual(aggregate.total, 0);
        assert.deepStrictEqual(aggregate.statusCounts, {});
        assert.strictEqual(aggregate.problemCount, 0);
        assert.strictEqual(aggregate.overallProgress.percent, null);
        assert.strictEqual(aggregate.overallProgress.knownCount, 0);
        assert.strictEqual(aggregate.overallProgress.heuristicCount, 0);
        assert.strictEqual(aggregate.tokens.total, 0);
        assert.ok(!Number.isNaN(aggregate.overallProgress.percent ?? 0));
    });

    test('heuristic progress is counted, so the strip knows when to say ~', () => {
        const withHeuristic = summarise([
            makeExecution({ progress: { percent: 40, basis: 'phase-heuristic', confidence: 'low' } }),
            makeExecution({ progress: { percent: 80, basis: 'native-planner', confidence: 'high' } }),
        ], 'live');
        assert.strictEqual(withHeuristic.overallProgress.heuristicCount, 1);
        assert.strictEqual(withHeuristic.overallProgress.percent, 60);

        const withoutHeuristic = summarise([
            makeExecution({ progress: { percent: 80, basis: 'native-planner', confidence: 'high' } }),
        ], 'live');
        assert.strictEqual(withoutHeuristic.overallProgress.heuristicCount, 0);
    });

    test('the honesty counters count what they name: estimated tokens, reconstructed and demo rows', () => {
        const recorded = { input: 1, output: 1, total: 2, level: 'green' as const, estimated: false };
        const aggregate = summarise([
            makeExecution({ executionId: 'a', tokens: { ...recorded, estimated: true } }),
            makeExecution({ executionId: 'b', tokens: recorded, evidenceGrade: 'reconstructed' }),
            makeExecution({ executionId: 'c', tokens: recorded, isDemo: true }),
        ], 'all');
        assert.strictEqual(aggregate.estimatedTokenCount, 1);
        assert.strictEqual(aggregate.reconstructedCount, 1);
        assert.strictEqual(aggregate.demoCount, 1);
    });
});

suite('agentSummaryModel — success rate (unknown is neither success nor failure)', () => {
    test('Completed counts outcomes and reports the rate over known outcomes only', () => {
        const aggregate = summarise(roadmapCompletedSet(), 'completed');
        assert.strictEqual(aggregate.total, 12);
        assert.strictEqual(aggregate.outcomeCounts?.succeeded, 9);
        assert.strictEqual(aggregate.outcomeCounts?.failed, 2);
        assert.strictEqual(aggregate.outcomeCounts?.partial, 1);
        assert.strictEqual(aggregate.successRate?.knownCount, 12);
        assert.strictEqual(aggregate.successRate?.percent, 75);
    });

    test('an unknown outcome is never counted as a failure', () => {
        const rate = successRateOf({ succeeded: 1, failed: 1, unknown: 8 });
        assert.strictEqual(rate.knownCount, 2, 'only the two known outcomes form the denominator');
        assert.strictEqual(rate.percent, 50, '1 of 2 known — the eight unknowns neither help nor hurt');
    });

    test('regression guard: the rate is null, not 0 %, when every outcome is unknown', () => {
        const rate = successRateOf({ unknown: 5 });
        assert.strictEqual(rate.percent, null);
        assert.strictEqual(rate.knownCount, 0);

        const aggregate = summarise([makeExecution({ outcome: { kind: 'unknown', basis: 'none', confidence: 'low' } })], 'completed');
        assert.strictEqual(aggregate.successRate?.percent, null);
        assert.ok(!renderSummaryStrip(aggregate).includes('0% success'));
    });

    test('total duration sums only the finished rows', () => {
        const aggregate = summarise([
            makeExecution({ executionId: 'done', startedAt: minutesAgo(124), endedAt: minutesAgo(60) }),
            makeExecution({ executionId: 'open', startedAt: minutesAgo(30), endedAt: undefined }),
        ], 'all');
        assert.strictEqual(aggregate.totalDurationMs, 64 * 60_000);

        const clockSkewed = summarise([makeExecution({ startedAt: minutesAgo(10), endedAt: minutesAgo(70) })], 'completed');
        assert.strictEqual(clockSkewed.totalDurationMs, 0, 'a negative duration never renders');
    });
});

suite('agentSummaryStrip — the header reads the engine, per mode', () => {
    test('Live reads the roadmap example exactly: 27 need attention · 18 running · …', () => {
        const summary = summarise(roadmapLiveSet(), 'live');
        assert.strictEqual(summary.total, 27);
        assert.strictEqual(summary.statusCounts.running, 18);
        assert.strictEqual(summary.statusCounts['waiting-input'], 4);
        assert.strictEqual(summary.statusCounts.stuck, 2);
        assert.strictEqual(summary.statusCounts.failed, 1);
        assert.strictEqual(summary.statusCounts.completed, 2);
        assert.strictEqual(liveSummaryText(summary),
            '27 need attention · 18 running · 4 waiting · 2 stuck · 1 failed · 2 completed');

        const html = renderSummaryStrip(summary);
        // The attribute is HTML-escaped with the shared helper (non-ASCII becomes a
        // numeric entity), so the assertion escapes the expected text the same way.
        assert.ok(html.includes(`data-summary-text="${escapeHtml(liveSummaryText(summary))}"`));
        assert.ok(html.includes('data-summary-block="live"'));
        assert.ok(!html.includes('data-summary-block="completed"'), 'Live alone carries no outcome block');
        assert.ok(!html.includes('cw-summary-rate'), 'no success rate over unfinished work');
    });

    test('Completed reads the Addition example: 12 completed · 9 succeeded · … and 9 of 12', () => {
        const summary = summarise(roadmapCompletedSet(), 'completed');
        assert.strictEqual(completedSummaryText(summary), '12 completed · 9 succeeded · 2 failed · 1 partial');
        assert.strictEqual(successRateText(summary), '75% success · 9 of 12 with known outcome');

        const html = renderSummaryStrip(summary);
        assert.ok(html.includes('data-summary-block="completed"'));
        assert.ok(!html.includes('data-summary-block="live"'), 'Completed alone carries no status block');
        assert.ok(html.includes('9 of 12 with known outcome'));
        assert.ok(html.includes('data-success-rate="75"'));
        assert.ok(html.includes('data-known-outcomes="12"'));
        assert.ok(html.includes('1h 04m') === false, 'no fabricated duration');
        assert.ok(html.includes('total run time'), 'the finished work total is stated');
    });

    test('All states both blocks and their union', () => {
        const summary = summarise([...roadmapLiveSet(), ...roadmapCompletedSet()], 'all');
        assert.strictEqual(summary.total, 39);
        // 2 from the Live set + 10 from the Completed set: the other two completed
        // rows carry the `failed` status (a failure that is an outcome, not a live one).
        assert.strictEqual(summary.statusCounts.completed, 12);
        assert.strictEqual(summary.statusCounts.failed, 3);
        const text = summaryText(summary);
        assert.ok(text.startsWith('39 need attention · '));
        assert.ok(text.includes(' · 39 completed · '), 'both blocks are in the header reading');
        assert.strictEqual(text.split(' · ').filter((part) => part.endsWith('completed')).length, 2);
    });

    test('a zero count is rendered but dimmed, and kept out of the header reading', () => {
        const summary = summarise(roadmapCompletedSet(), 'completed');
        const html = renderSummaryStrip(summary);
        assert.ok(html.includes('cw-chip-zero'), 'the empty buckets still occupy their slot');
        assert.ok(/class="cw-summary-chip cw-outcome-unknown cw-chip-zero"[^>]*aria-hidden="true"/.test(html),
            'the zero chip is dimmed and hidden from the header reading');
        assert.ok(!completedSummaryText(summary).includes('unknown'));
    });

    test('~ appears on the mean progress when at least one contributor is heuristic', () => {
        const heuristic = summarise([
            makeExecution({ progress: { percent: 60, basis: 'phase-heuristic', confidence: 'low' } }),
            makeExecution({ progress: { percent: 60, basis: 'phase-heuristic', confidence: 'low' } }),
        ], 'live');
        assert.ok(renderSummaryStrip(heuristic).includes('data-heuristic="true"'));
        assert.ok(renderSummaryStrip(heuristic).includes('~60%'), 'the ring text carries the mark');

        const measured = summarise([
            makeExecution({ progress: { percent: 60, basis: 'native-planner', confidence: 'high' } }),
        ], 'live');
        assert.ok(renderSummaryStrip(measured).includes('data-heuristic="false"'));
        assert.ok(!renderSummaryStrip(measured).includes('~60%'));
    });

    test('unknown progress renders an ellipsis, never a 0 % ring', () => {
        const summary = summarise([
            makeExecution({ progress: { percent: null, basis: 'unknown', confidence: 'low' } }),
        ], 'live');
        const html = renderSummaryStrip(summary);
        assert.ok(html.includes('cw-summary-ring-unknown'));
        assert.ok(!html.includes('stroke-dasharray'));
    });

    test('est. marks derived tokens and cost; demo data and reconstructed are stated', () => {
        const summary = summarise([
            makeExecution({
                executionId: 'mixed',
                tokens: { input: 10, output: 5, total: 15, level: 'green', estimated: true },
                estimatedCostUsd: 0.42,
                isDemo: true,
                evidenceGrade: 'reconstructed',
                status: 'completed',
                endedAt: minutesAgo(10),
                outcome: { kind: 'succeeded', basis: 'terminal-record', confidence: 'high' },
            }),
        ], 'completed');
        const html = renderSummaryStrip(summary);
        assert.ok(html.includes('est. 15 tokens'));
        assert.ok(html.includes('est. $0.42'));
        assert.ok(html.includes('demo data'));
        assert.ok(html.includes('1 reconstructed'));
    });
});

suite('agentSummaryStrip — the legend explains only what the mode draws', () => {
    test('Live explains statuses, Completed explains outcomes, All explains both', () => {
        const live = renderAgentLegend('live');
        assert.ok(live.includes('data-legend-group="status"'));
        assert.ok(!live.includes('data-legend-group="outcome"'), 'no outcome legend where no outcome is drawn');

        const completed = renderAgentLegend('completed');
        assert.ok(completed.includes('data-legend-group="outcome"'));
        assert.ok(!completed.includes('data-legend-group="status"'));

        const all = renderAgentLegend('all');
        assert.ok(all.includes('data-legend-group="status"') && all.includes('data-legend-group="outcome"'));
    });

    test('it is collapsible, and every symbol it lists carries its one-line meaning', () => {
        const legend = renderAgentLegend('all');
        assert.ok(legend.startsWith('<details class="cw-legend">'), 'a native details element: no script needed');
        assert.ok(legend.includes('<summary class="cw-legend-summary">Legend</summary>'));
        assert.strictEqual(legend.split('cw-legend-entry').length - 1, 11, '7 statuses + 4 outcomes');

        for (const marker of ['~', 'est.', 'dashed', 'DEMO']) {
            assert.ok(legend.includes(`<span class="cw-legend-token">${marker}</span>`),
                `the legend explains the ${marker} marker`);
        }
        assert.ok(legend.includes('the agent asked a question'), 'a status explains itself in words');
        assert.ok(legend.includes('finished, but a planned step or a verification never completed'),
            'an outcome explains itself in words');
    });
});




suite('agentSummaryModel — conversations are not agent runs (Phase 7)', () => {
    test('a conversation contributes to no count, no total and no success rate', () => {
        const run = makeExecution({ executionId: 'run-1', status: 'completed', endedAt: minutesAgo(10), outcome: { kind: 'succeeded', basis: 'terminal-record', confidence: 'high' } });
        const conversation = makeExecution({
            executionId: 'conversation-1',
            conversation: true,
            status: 'completed',
            endedAt: minutesAgo(5),
            outcome: { kind: 'partial', basis: 'final-message', confidence: 'low' },
            tokens: { input: 900, output: 900, total: 1_800, level: 'green', estimated: true },
        });
        const aggregate = summarise([run, conversation], 'completed');

        assert.strictEqual(aggregate.total, 1, 'one agent run, one conversation');
        assert.deepStrictEqual(aggregate.outcomeCounts, { succeeded: 1 }, 'the conversation outcome is not counted');
        assert.strictEqual(aggregate.successRate?.knownCount, 1);
        assert.strictEqual(aggregate.tokens.total, run.tokens.total, 'its tokens are not part of the strip');
    });
});

