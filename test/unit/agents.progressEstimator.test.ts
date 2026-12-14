/**
 * test/unit/agents.progressEstimator.test.ts
 *
 * §10.3 — strategies in priority order, `100` only with a terminal signal, the
 * monotonic guard, and the "malformed payload never throws" rule.
 */

import * as assert from 'assert';
import { estimateProgress, parseTodoProgress } from '../../src/agents/agentProgressEstimator';
import { AgentProgress } from '../../src/agents/types';
import {
    NOW,
    commandEvent,
    diffEvent,
    fileOperationEvent,
    minutesAgo,
    plannerStepEvent,
    toolCallEvent,
} from '../fixtures/agents/agents';

suite('agentProgressEstimator — planner & todo strategies', () => {
    test('a complete planner step is 100 %, on the planner', () => {
        const result = estimateProgress({
            events: [
                plannerStepEvent(minutesAgo(10), { stepType: 'plan' }),
                plannerStepEvent(minutesAgo(5), { stepType: 'complete' }),
            ],
        });
        assert.strictEqual(result.percent, 100);
        assert.strictEqual(result.basis, 'native-planner');
        assert.strictEqual(result.confidence, 'high');
        assert.strictEqual(result.completedSteps, 1);
        assert.strictEqual(result.totalSteps, 2);
    });

    test('a partial planner payload reports the ratio, never 100', () => {
        const result = estimateProgress({
            events: [plannerStepEvent(minutesAgo(5), {
                stepType: 'plan',
                description: '- [x] read\n- [ ] write\n- [ ] test\n- [ ] ship',
            })],
        });
        assert.strictEqual(result.percent, 25);
        assert.strictEqual(result.basis, 'native-planner');
        assert.strictEqual(result.completedSteps, 1);
        assert.strictEqual(result.totalSteps, 4);
    });

    test('a malformed planner payload falls through to the phase heuristic', () => {
        const result = estimateProgress({
            events: [plannerStepEvent(minutesAgo(5), { stepType: 'plan', description: 'no list here', raw: '' })],
        });
        assert.strictEqual(result.basis, 'phase-heuristic', 'the planner strategy degrades, it never throws');
        assert.strictEqual(result.percent, 20);
    });

    test('a todo-list tool result is the second strategy', () => {
        const result = estimateProgress({
            events: [toolCallEvent(minutesAgo(5), {
                toolName: 'manage_todo_list',
                resultSummary: '[x] one\n[x] two\n[ ] three\n[ ] four',
                success: true,
            })],
        });
        assert.strictEqual(result.basis, 'native-todo');
        assert.strictEqual(result.percent, 50);
        assert.strictEqual(result.confidence, 'medium');
    });

    test('todo text is parsed from `arguments` when the result carries none', () => {
        const result = estimateProgress({
            events: [toolCallEvent(minutesAgo(5), {
                toolName: 'todo_write',
                arguments: { items: '[x] a\n[ ] b' },
            })],
        });
        assert.strictEqual(result.basis, 'native-todo');
        assert.strictEqual(result.percent, 50);
    });

    test('a todo tool with no parseable list is skipped, not guessed', () => {
        const result = estimateProgress({
            events: [toolCallEvent(minutesAgo(5), { toolName: 'manage_todo_list', resultSummary: 'ok' })],
        });
        assert.strictEqual(result.basis, 'phase-heuristic');
        assert.strictEqual(result.percent, 20);
    });
});


suite('agentProgressEstimator — phase heuristic', () => {
    test('analysis only → 20', () => {
        const result = estimateProgress({ events: [toolCallEvent(minutesAgo(5), { success: true })] });
        assert.strictEqual(result.percent, 20);
        assert.strictEqual(result.basis, 'phase-heuristic');
        assert.strictEqual(result.confidence, 'low');
    });

    test('a mutation → 55', () => {
        const result = estimateProgress({ events: [fileOperationEvent(minutesAgo(5), 'src/a.ts')] });
        assert.strictEqual(result.percent, 55);
    });

    test('edit + verify, no answer yet → 80 (a heuristic value is never 100)', () => {
        const result = estimateProgress({
            events: [
                fileOperationEvent(minutesAgo(10), 'src/a.ts'),
                diffEvent(minutesAgo(9), 'src/a.ts'),
                commandEvent(minutesAgo(5), { exitCode: 0 }),
            ],
        });
        assert.strictEqual(result.percent, 80);
        assert.notStrictEqual(result.percent, 100);
    });

    test('a command *before* the last mutation does not count as verification', () => {
        const result = estimateProgress({
            events: [
                commandEvent(minutesAgo(20), { exitCode: 0 }),
                fileOperationEvent(minutesAgo(10), 'src/a.ts'),
            ],
        });
        assert.strictEqual(result.percent, 55);
    });

    test('a concluding message after verification is the terminal signal → 100', () => {
        const result = estimateProgress({
            events: [fileOperationEvent(minutesAgo(10), 'src/a.ts'), commandEvent(minutesAgo(5), { exitCode: 0 })],
            concluded: true,
        });
        assert.strictEqual(result.percent, 100);
    });

    test('a concluding message without verification → 95', () => {
        const result = estimateProgress({
            events: [fileOperationEvent(minutesAgo(10), 'src/a.ts')],
            concluded: true,
        });
        assert.strictEqual(result.percent, 95);
    });

    test('no events at all → unknown, `null` percent', () => {
        const result = estimateProgress({ events: [], concluded: true });
        assert.strictEqual(result.percent, null);
        assert.strictEqual(result.basis, 'unknown');
    });

    test('events are ordered chronologically even when the caller passes them newest first', () => {
        const result = estimateProgress({
            events: [
                commandEvent(minutesAgo(5)),
                fileOperationEvent(minutesAgo(10), 'src/a.ts'),
            ],
        });
        assert.strictEqual(result.percent, 80);
    });
});

suite('agentProgressEstimator — monotonic guard', () => {
    const published: AgentProgress = { percent: 80, basis: 'phase-heuristic', confidence: 'low' };

    test('a re-parse that lowers the estimate keeps the published value', () => {
        const result = estimateProgress({
            events: [toolCallEvent(minutesAgo(5), { success: true })],
            previous: published,
        });
        assert.deepStrictEqual(result, published);
    });

    test('a re-parse that raises the estimate is accepted', () => {
        const result = estimateProgress({
            events: [fileOperationEvent(minutesAgo(5), 'src/a.ts'), commandEvent(minutesAgo(4))],
            previous: { percent: 20, basis: 'phase-heuristic', confidence: 'low' },
        });
        assert.strictEqual(result.percent, 80);
    });

    test('unknown evidence keeps a published value instead of erasing it', () => {
        const result = estimateProgress({ events: [], previous: published });
        assert.deepStrictEqual(result, published);
    });

    test('a previous unknown does not block a fresh number', () => {
        const result = estimateProgress({
            events: [fileOperationEvent(minutesAgo(5), 'src/a.ts')],
            previous: { percent: null, basis: 'unknown', confidence: 'low' },
        });
        assert.strictEqual(result.percent, 55);
    });

    test('frozen: the same inputs (a finished execution) always yield the same value', () => {
        const inputs = {
            events: [fileOperationEvent(minutesAgo(10), 'src/a.ts'), commandEvent(minutesAgo(5))],
            concluded: true,
        };
        assert.deepStrictEqual(estimateProgress(inputs), estimateProgress(inputs));
    });
});

suite('parseTodoProgress', () => {
    test('counts checked and unchecked boxes', () => {
        assert.deepStrictEqual(parseTodoProgress('[x] a\n[ ] b\n- [X] c'), { checked: 2, total: 3 });
    });

    test('no list → undefined', () => {
        assert.strictEqual(parseTodoProgress('all done'), undefined);
        assert.strictEqual(parseTodoProgress(undefined), undefined);
    });

    test('repeated calls do not leak the global regex state', () => {
        assert.deepStrictEqual(parseTodoProgress('[x] a'), { checked: 1, total: 1 });
        assert.deepStrictEqual(parseTodoProgress('[x] a'), { checked: 1, total: 1 });
    });

    test('the fixture clock is readable (guards the fixture module itself)', () => {
        assert.ok(NOW.endsWith('Z'));
    });
});
