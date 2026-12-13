/**
 * test/unit/agents.outcomeClassifier.test.ts
 *
 * §10.5 E.3 — completion is not success.
 *
 * The two claims that matter most: an *open* execution is never `succeeded`, and
 * only an `observed` execution may claim `succeeded` at all (the grade gate).
 */

import * as assert from 'assert';
import { classifyOutcome, AgentOutcomeSignals } from '../../src/agents/agentOutcomeClassifier';

function signals(overrides: Partial<AgentOutcomeSignals> = {}): AgentOutcomeSignals {
    return { evidenceGrade: 'observed', open: false, ...overrides };
}

suite('agentOutcomeClassifier — §10.5 E.3', () => {
    test('an open execution is always unknown, whatever evidence it already carries', () => {
        const result = classifyOutcome(signals({
            open: true,
            terminalRecord: 'success',
            concluded: true,
            plannerAllComplete: true,
            verificationAfterLastMutation: true,
        }));
        assert.strictEqual(result.kind, 'unknown');
        assert.strictEqual(result.basis, 'none');
    });

    test('a terminal failure record → failed, high confidence', () => {
        const result = classifyOutcome(signals({ terminalRecord: 'failure' }));
        assert.strictEqual(result.kind, 'failed');
        assert.strictEqual(result.basis, 'terminal-record');
        assert.strictEqual(result.confidence, 'high');
    });

    test('a tool error → failed, on the error itself', () => {
        const result = classifyOutcome(signals({ toolError: true }));
        assert.strictEqual(result.kind, 'failed');
        assert.strictEqual(result.basis, 'tool-error');
    });

    test('failure evidence outranks a success claim (documented precedence)', () => {
        const result = classifyOutcome(signals({ terminalRecord: 'failure', toolError: true, concluded: true }));
        assert.strictEqual(result.kind, 'failed');
        assert.strictEqual(result.basis, 'terminal-record');
    });

    test('a terminal success record → succeeded for an observed execution', () => {
        const result = classifyOutcome(signals({ terminalRecord: 'success' }));
        assert.strictEqual(result.kind, 'succeeded');
        assert.strictEqual(result.basis, 'terminal-record');
        assert.strictEqual(result.confidence, 'high');
    });

    test('the grade gate — a reconstructed success record caps at partial', () => {
        const result = classifyOutcome(signals({ terminalRecord: 'success', evidenceGrade: 'reconstructed' }));
        assert.strictEqual(result.kind, 'partial');
        assert.strictEqual(result.confidence, 'low');
    });

    test('a clean finish with planner complete and verification → succeeded', () => {
        const result = classifyOutcome(signals({
            concluded: true,
            plannerAllComplete: true,
            verificationAfterLastMutation: true,
        }));
        assert.strictEqual(result.kind, 'succeeded');
        assert.strictEqual(result.basis, 'final-message');
        assert.strictEqual(result.confidence, 'high');
    });

    test('the same clean finish, reconstructed, caps at partial', () => {
        const result = classifyOutcome(signals({
            evidenceGrade: 'reconstructed',
            concluded: true,
            plannerAllComplete: true,
            verificationAfterLastMutation: true,
        }));
        assert.strictEqual(result.kind, 'partial');
    });

    test('a clean finish without verification is partial, never succeeded', () => {
        const result = classifyOutcome(signals({ concluded: true, plannerAllComplete: true }));
        assert.strictEqual(result.kind, 'partial');
        assert.strictEqual(result.confidence, 'low');
    });

    test('a clean finish with an unfinished planner step is partial', () => {
        const result = classifyOutcome(signals({ concluded: true, plannerAllComplete: false }));
        assert.strictEqual(result.kind, 'partial');
    });

    test('ending by inactivity with no conclusive message → unknown, heuristic', () => {
        const result = classifyOutcome(signals({ endedByInactivity: true }));
        assert.strictEqual(result.kind, 'unknown');
        assert.strictEqual(result.basis, 'heuristic');
    });

    test('no evidence at all → unknown / none, never a guess', () => {
        const result = classifyOutcome(signals());
        assert.strictEqual(result.kind, 'unknown');
        assert.strictEqual(result.basis, 'none');
    });

    test('a summary is carried through only when the artifact supplied one', () => {
        assert.strictEqual(classifyOutcome(signals({ terminalRecord: 'success', summary: 'All tests pass' })).summary, 'All tests pass');
        assert.strictEqual(classifyOutcome(signals({ terminalRecord: 'success', summary: '   ' })).summary, undefined);
    });

    test('never throws with partial inputs', () => {
        assert.doesNotThrow(() => classifyOutcome({ evidenceGrade: 'reconstructed', open: false }));
    });
});
