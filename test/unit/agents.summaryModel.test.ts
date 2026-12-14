/**
 * test/unit/agents.summaryModel.test.ts
 *
 * Per-mode aggregates for the header strip (Phase 5 renders them).
 */

import * as assert from 'assert';
import { buildExecutions } from '../../src/agents/agentExecutionBuilder';
import { inModeScope } from '../../src/agents/agentFilterEngine';
import { summarise } from '../../src/agents/agentSummaryModel';
import { commandEvent, fileOperationEvent, makeSummary, minutesAgo, NOW } from '../fixtures/agents/agents';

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
        assert.strictEqual(aggregate.tokens.total, 0);
        assert.ok(!Number.isNaN(aggregate.overallProgress.percent ?? 0));
    });
});
