/**
 * test/unit/agents.executionBuilder.test.ts
 *
 * The builder is where every derivation meets: admission, status, progress,
 * outcome, tokens, files and the sparkline. These tests pin the composition
 * rules a card depends on — stable ids, `endedAt` only when terminal, the goal
 * fallback chain, and `attempt` as an ordinal inside one parent session.
 */

import * as assert from 'assert';
import {
    DEFAULT_AGENT_THRESHOLDS,
    UNTITLED_GOAL,
    actorFor,
    buildExecutions,
    bucketActivity,
    filesTouchedBy,
    repoRelativePath,
    scanEvents,
    scanMessages,
} from '../../src/agents/agentExecutionBuilder';
import {
    NOW,
    assistantMessage,
    commandBlock,
    commandEvent,
    diffEvent,
    errorEvent,
    eventsOf,
    fileEditBlock,
    fileOperationEvent,
    makeSession,
    makeSummary,
    minutesAgo,
    noticeBlock,
    textBlock,
    thinkingBlock,
    toolBlock,
    toolCallEvent,
    userMessage,
} from '../fixtures/agents/agents';

const context = { now: NOW };

suite('agentExecutionBuilder — admitted executions only', () => {
    test('zero sessions → []', () => {
        assert.deepStrictEqual(buildExecutions([], context), []);
    });

    test('a text-only chat produces no execution (§3.7 conversation)', () => {
        const summary = makeSummary({ hasActionBlock: false, title: 'Just chatting' });
        const session = makeSession(summary, [
            userMessage('hello', minutesAgo(10)),
            assistantMessage([textBlock('hi!')], minutesAgo(9), 'hi!'),
        ]);
        assert.deepStrictEqual(buildExecutions([{ summary, messages: session.messages }], context), []);
    });

    test('a one-command chat is admitted on work evidence', () => {
        const summary = makeSummary({ hasActionBlock: true, title: 'Run the tests' });
        const session = makeSession(summary, [
            userMessage('run tests', minutesAgo(10)),
            assistantMessage([commandBlock('npm test')], minutesAgo(9)),
        ]);
        const [execution] = buildExecutions([{ summary, messages: session.messages }], context);
        assert.ok(execution);
        assert.strictEqual(execution.admissionBasis, 'work-evidence');
        assert.strictEqual(execution.evidenceGrade, 'observed');
    });

    test('a task-class source is admitted without any blocks', () => {
        const summary = makeSummary({ source: 'cline', hasActionBlock: false, title: 'Cline task' });
        const [execution] = buildExecutions([{ summary }], context);
        assert.strictEqual(execution.admissionBasis, 'provider-context');
        assert.strictEqual(execution.source, 'cline');
    });

    test('a reconstructed source carries its capped grade onto the execution', () => {
        const summary = makeSummary({ source: 'aider', hasActionBlock: false });
        const [execution] = buildExecutions([{ summary }], context);
        assert.strictEqual(execution.evidenceGrade, 'reconstructed');
    });
});

suite('agentExecutionBuilder — identity', () => {
    test('the execution id is the session id, or the provider composite', () => {
        const summary = makeSummary({ id: 'session-1' });
        const [plain] = buildExecutions([{ summary }], context);
        assert.strictEqual(plain.executionId, 'session-1');

        const [native] = buildExecutions([{
            summary,
            nativeExecutionId: 'run-2',
            agentKind: 'delegated',
            parentExecutionId: 'session-1',
        }], context);
        assert.strictEqual(native.executionId, 'copilot:session-1:run-2');
        assert.strictEqual(native.agentKind, 'delegated');
        assert.strictEqual(native.parentExecutionId, 'session-1');
    });

    test('the actor is derived from the source, never from the goal', () => {
        const one = makeSummary({ id: 'a', source: 'claude', title: 'Fix the parser' });
        const two = makeSummary({ id: 'b', source: 'claude', title: 'Write the docs' });
        const executions = buildExecutions([{ summary: one }, { summary: two }], context);
        assert.strictEqual(executions[0].agentId, executions[1].agentId);
        assert.strictEqual(executions[0].agentId, 'source:claude');

        const named = actorFor(one, 'reviewer', 'delegated');
        assert.strictEqual(named.id, 'source:claude#role:reviewer');
        assert.strictEqual(named.kind, 'delegated');
        assert.strictEqual(named.name, 'reviewer');
        assert.strictEqual(named.label, 'Claude Code');
    });

    test('the goal falls back to a stable placeholder, never empty', () => {
        const summary = makeSummary({ title: '   ' });
        const [execution] = buildExecutions([{ summary }], context);
        assert.strictEqual(execution.goal, UNTITLED_GOAL);
    });

    test('attempts number the executions of one parent session in start order', () => {
        const first = makeSummary({ id: 'multi', createdAt: minutesAgo(300), updatedAt: minutesAgo(220) });
        const second = makeSummary({ id: 'multi', createdAt: minutesAgo(200), updatedAt: minutesAgo(130) });
        const executions = buildExecutions([
            { summary: second, signals: { concluded: true, lastActivityAt: minutesAgo(130) } },
            { summary: first, signals: { concluded: true, lastActivityAt: minutesAgo(220) } },
        ], context);
        assert.deepStrictEqual(executions.map((execution) => execution.attempt), [2, 1]);
        assert.deepStrictEqual(executions.map((execution) => execution.executionId), ['multi', 'multi']);
    });

    test('an explicit attempt wins over the derived ordinal', () => {
        const summary = makeSummary({ id: 'explicit' });
        const [execution] = buildExecutions([{ summary, attempt: 7 }], context);
        assert.strictEqual(execution.attempt, 7);
    });
});


suite('agentExecutionBuilder — terminal boundaries and metrics', () => {
    test('endedAt is present only when the execution ended', () => {
        const running = makeSummary({ id: 'running', createdAt: minutesAgo(20), updatedAt: minutesAgo(2) });
        const [live] = buildExecutions([{
            summary: running,
            signals: { inFlightTool: true, lastActivityAt: minutesAgo(2) },
        }], context);
        assert.strictEqual(live.endedAt, undefined);
        assert.strictEqual(live.status, 'running');

        const done = makeSummary({ id: 'done', createdAt: minutesAgo(400), updatedAt: minutesAgo(130) });
        const [finished] = buildExecutions([{
            summary: done,
            signals: { concluded: true, lastActivityAt: minutesAgo(130) },
        }], context);
        assert.strictEqual(finished.status, 'completed');
        assert.strictEqual(finished.endedAt, minutesAgo(130));
    });

    test('a failed execution is terminal but its status stays failed', () => {
        const summary = makeSummary({ id: 'failed', createdAt: minutesAgo(60), updatedAt: minutesAgo(30) });
        const [execution] = buildExecutions([{
            summary,
            signals: { lastActivityIsError: true, errorEvidence: 'notice', lastActivityAt: minutesAgo(30) },
        }], context);
        assert.strictEqual(execution.status, 'failed');
        assert.strictEqual(execution.endedAt, minutesAgo(30));
        assert.strictEqual(execution.outcome.kind, 'failed');
        assert.strictEqual(execution.outcome.basis, 'tool-error');
    });

    test('an open execution is never reported as succeeded', () => {
        const summary = makeSummary({ id: 'open', createdAt: minutesAgo(20), updatedAt: minutesAgo(2) });
        const [execution] = buildExecutions([{
            summary,
            signals: { inFlightTool: true, lastActivityAt: minutesAgo(2), terminalRecord: 'success' },
        }], context);
        assert.strictEqual(execution.status, 'running');
        assert.strictEqual(execution.outcome.kind, 'unknown');
    });

    test('tokens are estimated, cost follows the model, and level follows the total', () => {
        const summary = makeSummary({
            id: 'tokens',
            userTokens: 60_000,
            assistantTokens: 60_000,
            model: 'gpt-4o',
            createdAt: minutesAgo(20),
            updatedAt: minutesAgo(2),
        });
        const [execution] = buildExecutions([{
            summary,
            signals: { inFlightTool: true, lastActivityAt: minutesAgo(2) },
        }], context);
        assert.strictEqual(execution.tokens.total, 120_000);
        assert.strictEqual(execution.tokens.level, 'red');
        assert.strictEqual(execution.tokens.estimated, true);
        // 60k input × $5/M + 60k output × $15/M = $0.30 + $0.90
        assert.strictEqual(execution.estimatedCostUsd, 1.2);
    });

    test('an unpriced model leaves the cost out instead of guessing', () => {
        const [execution] = buildExecutions([{ summary: makeSummary({ id: 'unpriced', model: 'mystery-model' }) }], context);
        assert.strictEqual(execution.estimatedCostUsd, undefined);
    });

    test('the sparkline has a fixed resolution and counts every event once', () => {
        const summary = makeSummary({ id: 'spark', createdAt: minutesAgo(100), updatedAt: minutesAgo(10) });
        const events = [commandEvent(minutesAgo(60)), commandEvent(minutesAgo(30)), errorEvent(minutesAgo(20))];
        const [execution] = buildExecutions([{ summary, events, signals: { lastActivityAt: minutesAgo(10) } }], context);
        assert.strictEqual(execution.activity.length, 12);
        assert.strictEqual(execution.activity.reduce((sum, value) => sum + value, 0), 3);
    });

    test('a provider terminal record ends the execution even when the activity is recent', () => {
        const summary = makeSummary({
            id: 'record-success',
            source: 'cline',
            createdAt: minutesAgo(30),
            updatedAt: minutesAgo(2),
        });
        const [execution] = buildExecutions([{
            summary,
            signals: { terminalRecord: 'success', lastActivityAt: minutesAgo(2) },
        }], context);
        assert.strictEqual(execution.status, 'completed');
        assert.strictEqual(execution.statusBasis, 'notice', 'the record is the evidence');
        assert.strictEqual(execution.endedAt, minutesAgo(2));
        assert.strictEqual(execution.outcome.kind, 'succeeded');
        assert.strictEqual(execution.outcome.basis, 'terminal-record');
    });

    test('a provider failure record is failed even without an error notice', () => {
        const summary = makeSummary({
            id: 'record-failure',
            source: 'cline',
            createdAt: minutesAgo(30),
            updatedAt: minutesAgo(2),
        });
        const [execution] = buildExecutions([{
            summary,
            signals: { terminalRecord: 'failure', lastActivityAt: minutesAgo(2) },
        }], context);
        assert.strictEqual(execution.status, 'failed');
        assert.strictEqual(execution.outcome.kind, 'failed');
        assert.strictEqual(execution.outcome.basis, 'terminal-record');
    });

    test('scanMessages reports a failed tool block as tool evidence', () => {
        const scan = scanMessages([
            userMessage('run it', minutesAgo(10)),
            assistantMessage([toolBlock({ status: 'error', label: 'Run tests' })], minutesAgo(2)),
        ]);
        assert.strictEqual(scan.lastActivityIsError, true);
        assert.strictEqual(scan.errorEvidence, 'tool');
        assert.strictEqual(scan.concluded, false, 'a failure does not conclude the turn');
    });

    test('acknowledged is copied from the store, never derived', () => {
        const summary = makeSummary({ id: 'ack', createdAt: minutesAgo(60), updatedAt: minutesAgo(30) });
        const [execution] = buildExecutions([{
            summary,
            signals: { lastActivityIsError: true, errorEvidence: 'notice', lastActivityAt: minutesAgo(30) },
            acknowledged: true,
        }], context);
        assert.strictEqual(execution.status, 'failed', 'acknowledgement is not a status');
        assert.strictEqual(execution.acknowledged, true);
    });

    test('no sessions at all is an empty array, not a throw', () => {
        assert.deepStrictEqual(buildExecutions([], { now: NOW }), []);
    });
});


suite('agentExecutionBuilder — helpers', () => {
    test('filesTouched is de-duplicated and repo-relative', () => {
        const events = [
            fileOperationEvent(minutesAgo(9), 'C:\\ws\\src\\a.ts'),
            fileOperationEvent(minutesAgo(8), 'C:\\ws\\src\\a.ts'),
            diffEvent(minutesAgo(7), 'C:\\ws\\src\\a.ts'),
            fileOperationEvent(minutesAgo(6), 'C:\\ws\\src\\b.ts'),
        ];
        assert.deepStrictEqual(filesTouchedBy(events, 'C:\\ws'), ['src/a.ts', 'src/b.ts']);
    });

    test('without a workspace root the absolute path is kept, POSIX-normalised', () => {
        assert.strictEqual(repoRelativePath('C:\\ws\\src\\a.ts', undefined), 'C:/ws/src/a.ts');
        assert.deepStrictEqual(
            filesTouchedBy([fileOperationEvent(minutesAgo(5), '/ws/src/a.ts')], undefined),
            ['/ws/src/a.ts']
        );
    });

    test('a mutation message contributes its blocks’ path through the real projection', () => {
        const summary = makeSummary({
            id: 'paths',
            workspacePath: 'C:\\ws',
            createdAt: minutesAgo(20),
            updatedAt: minutesAgo(2),
        });
        const session = makeSession(summary, [
            userMessage('edit it', minutesAgo(19)),
            assistantMessage([fileEditBlock('C:\\ws\\src\\x.ts'), fileEditBlock('C:\\ws\\src\\x.ts')], minutesAgo(3)),
        ]);
        const [execution] = buildExecutions([{
            summary,
            messages: session.messages,
            events: eventsOf(session),
            signals: { lastActivityAt: minutesAgo(2) },
        }], context);
        assert.deepStrictEqual(execution.filesTouched, ['src/x.ts']);
    });

    test('the blocks alone are enough — the ingest path has no events yet', () => {
        const summary = makeSummary({ id: 'blocks-only', workspacePath: 'C:\\ws', createdAt: minutesAgo(20) });
        const session = makeSession(summary, [
            userMessage('edit it', minutesAgo(19)),
            assistantMessage([fileEditBlock('C:\\ws\\src\\y.ts')], minutesAgo(3)),
        ]);
        const [execution] = buildExecutions([{
            summary,
            messages: session.messages,
            signals: { lastActivityAt: minutesAgo(3) },
        }], context);
        assert.deepStrictEqual(execution.filesTouched, ['src/y.ts']);
    });

    test('scanMessages reads the last block, in-flight state and conclusion', () => {
        const scan = scanMessages([
            userMessage('do it', minutesAgo(10)),
            assistantMessage([thinkingBlock(), toolBlock({ status: 'running', startedAt: minutesAgo(2) })], minutesAgo(2)),
        ]);
        assert.strictEqual(scan.inFlightTool, true);
        assert.strictEqual(scan.concluded, false, 'an open tool means the turn has not concluded');
        assert.strictEqual(scan.lastBlockKind, 'tool');
        assert.strictEqual(scan.lastActivityAt, minutesAgo(2));

        const finished = scanMessages([
            userMessage('do it', minutesAgo(10)),
            assistantMessage([noticeBlock('confirmation', 'Allow?')], minutesAgo(5)),
        ]);
        assert.strictEqual(finished.concluded, true);
        assert.strictEqual(finished.lastNoticeVariant, 'confirmation');
    });

    test('scanMessages ignores removed turns, like the event projection does', () => {
        const removed = assistantMessage([toolBlock({ status: 'running' })], minutesAgo(1));
        removed.removed = true;
        const scan = scanMessages([userMessage('do it', minutesAgo(10)), removed]);
        assert.strictEqual(scan.inFlightTool, false);
        assert.strictEqual(scan.concluded, false, 'the conversation now ends on the user turn');
    });

    test('scanEvents records a last error and an unfinished tool call', () => {
        const error = scanEvents([commandEvent(minutesAgo(9)), errorEvent(minutesAgo(1))]);
        assert.strictEqual(error.lastActivityIsError, true);
        assert.strictEqual(error.errorEvidence, 'notice');

        const open = scanEvents([commandEvent(minutesAgo(9)), toolCallEvent(minutesAgo(1))]);
        assert.strictEqual(open.inFlightTool, true);
    });

    test('bucketActivity clamps out-of-range timestamps into the strip', () => {
        const buckets = bucketActivity(
            [commandEvent('2000-01-01T00:00:00.000Z'), commandEvent('2099-01-01T00:00:00.000Z')],
            Date.parse(NOW) - 3_600_000,
            Date.parse(NOW)
        );
        assert.strictEqual(buckets[0], 1);
        assert.strictEqual(buckets[buckets.length - 1], 1);
    });

    test('defaults match the settings table (§5.4)', () => {
        assert.deepStrictEqual(DEFAULT_AGENT_THRESHOLDS, { activityWindowMinutes: 120, stuckAfterMinutes: 10 });
    });
});
