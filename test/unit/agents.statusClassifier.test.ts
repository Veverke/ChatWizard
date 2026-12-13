/**
 * test/unit/agents.statusClassifier.test.ts
 *
 * One test per rule of §10.2, plus the invariants the table states: an open tool
 * is never `completed`, `queued` means *zero* activity, a `reconstructed`
 * execution may not claim a confident `running`, and clock skew never produces a
 * negative duration or a confident verdict.
 */

import * as assert from 'assert';
import { classifyStatus, AgentStatusSignals, AgentStatusThresholds } from '../../src/agents/agentStatusClassifier';
import { NOW, minutesAgo, minutesFrom } from '../fixtures/agents/agents';

const thresholds: AgentStatusThresholds = { activityWindowMinutes: 120, stuckAfterMinutes: 10 };

function signals(overrides: Partial<AgentStatusSignals> = {}): AgentStatusSignals {
    return { evidenceGrade: 'observed', ...overrides };
}

suite('agentStatusClassifier — §10.2 rules', () => {
    test('row 2 — quiet past the window and the turn concluded → completed', () => {
        const result = classifyStatus(
            signals({ startedAt: minutesAgo(400), lastActivityAt: minutesAgo(130), concluded: true }),
            NOW,
            thresholds
        );
        assert.strictEqual(result.status, 'completed');
        assert.strictEqual(result.basis, 'activity-recency');
        assert.strictEqual(result.confidence, 'high');
        assert.strictEqual(result.terminal, true);
    });

    test('row 3 — quiet past the window without a conclusion → idle (ended by inactivity)', () => {
        const result = classifyStatus(
            signals({ startedAt: minutesAgo(400), lastActivityAt: minutesAgo(130) }),
            NOW,
            thresholds
        );
        assert.strictEqual(result.status, 'idle');
        assert.strictEqual(result.confidence, 'low');
        assert.strictEqual(result.terminal, true, 'the inactivity boundary is a terminal event (§10.5 E.2)');
    });

    test('the activity window is exclusive: exactly 120 quiet minutes is still live', () => {
        const atBoundary = classifyStatus(
            signals({ startedAt: minutesAgo(400), lastActivityAt: minutesAgo(120) }),
            NOW,
            thresholds
        );
        assert.strictEqual(atBoundary.status, 'running');
        assert.notStrictEqual(atBoundary.status, 'idle');

        const past = classifyStatus(
            signals({ startedAt: minutesAgo(400), lastActivityAt: minutesAgo(121) }),
            NOW,
            thresholds
        );
        assert.strictEqual(past.status, 'idle');
        assert.strictEqual(past.terminal, true);
    });

    test('a concluded turn is completed immediately, without waiting for the window', () => {
        const result = classifyStatus(
            signals({ startedAt: minutesAgo(30), lastActivityAt: minutesAgo(2), concluded: true }),
            NOW,
            thresholds
        );
        assert.strictEqual(result.status, 'completed');
        assert.strictEqual(result.terminal, true, 'an ended execution must not sit in Live');
    });

    test('row 4 — an error notice as the newest record → failed, on the notice', () => {
        const result = classifyStatus(
            signals({ lastActivityAt: minutesAgo(1), lastActivityIsError: true, errorEvidence: 'notice' }),
            NOW,
            thresholds
        );
        assert.strictEqual(result.status, 'failed');
        assert.strictEqual(result.basis, 'notice');
        assert.strictEqual(result.confidence, 'high');
        assert.strictEqual(result.terminal, true);
    });

    test('row 4 — an errored tool block is (also) a failure, on the tool', () => {
        const result = classifyStatus(
            signals({ lastActivityAt: minutesAgo(1), lastActivityIsError: true, errorEvidence: 'tool' }),
            NOW,
            thresholds
        );
        assert.strictEqual(result.status, 'failed');
        assert.strictEqual(result.basis, 'in-flight-tool');
    });

    test('row 5 — a confirmation notice means the agent waits for the user', () => {
        const result = classifyStatus(
            signals({ lastActivityAt: minutesAgo(1), lastNoticeVariant: 'confirmation' }),
            NOW,
            thresholds
        );
        assert.strictEqual(result.status, 'waiting-input');
        assert.strictEqual(result.basis, 'notice');
        assert.strictEqual(result.terminal, false);
    });

    test('row 5 — a limit notice waits for the user too', () => {
        assert.strictEqual(
            classifyStatus(signals({ lastActivityAt: minutesAgo(1), lastNoticeVariant: 'limit' }), NOW, thresholds).status,
            'waiting-input'
        );
    });

    test('row 5 — `interrupted` waits only when the execution is observed', () => {
        const observed = classifyStatus(
            signals({ lastActivityAt: minutesAgo(1), interrupted: true }),
            NOW,
            thresholds
        );
        assert.strictEqual(observed.status, 'waiting-input');

        const reconstructed = classifyStatus(
            signals({ lastActivityAt: minutesAgo(1), interrupted: true, evidenceGrade: 'reconstructed' }),
            NOW,
            thresholds
        );
        assert.notStrictEqual(reconstructed.status, 'waiting-input', 'a derived flag cannot outrank the grade');
        assert.strictEqual(reconstructed.confidence, 'low');
    });
});

suite('agentStatusClassifier — in-flight work and recency', () => {
    test('row 6 — an open tool silent past the stuck threshold → stuck', () => {
        const result = classifyStatus(
            signals({ lastActivityAt: minutesAgo(30), inFlightTool: true }),
            NOW,
            thresholds
        );
        assert.strictEqual(result.status, 'stuck');
        assert.strictEqual(result.basis, 'in-flight-tool');
        assert.strictEqual(result.confidence, 'high');
    });

    test('row 6 boundary — exactly 10 quiet minutes is still running, not stuck', () => {
        const result = classifyStatus(
            signals({ lastActivityAt: minutesAgo(10), inFlightTool: true }),
            NOW,
            thresholds
        );
        assert.strictEqual(result.status, 'running');
        assert.strictEqual(result.confidence, 'high');
    });

    test('row 7 — an open tool inside the threshold → running, high confidence when observed', () => {
        const result = classifyStatus(
            signals({ lastActivityAt: minutesAgo(2), inFlightTool: true }),
            NOW,
            thresholds
        );
        assert.strictEqual(result.status, 'running');
        assert.strictEqual(result.confidence, 'high');
        assert.strictEqual(result.terminal, false);
    });

    test('row 7 grade gate — a reconstructed execution is "recently active", not confidently running', () => {
        const result = classifyStatus(
            signals({ lastActivityAt: minutesAgo(2), inFlightTool: true, evidenceGrade: 'reconstructed' }),
            NOW,
            thresholds
        );
        assert.strictEqual(result.status, 'running');
        assert.strictEqual(result.confidence, 'low');
    });

    test('row 8 — a live file within the stuck window → running', () => {
        const result = classifyStatus(
            signals({ lastActivityAt: minutesAgo(1), isLive: true }),
            NOW,
            thresholds
        );
        assert.strictEqual(result.status, 'running');
        assert.strictEqual(result.basis, 'activity-recency');
        assert.strictEqual(result.confidence, 'high');
    });

    test('row 9 — spawned with zero activity → queued', () => {
        const result = classifyStatus(signals({ startedAt: minutesAgo(5) }), NOW, thresholds);
        assert.strictEqual(result.status, 'queued');
        assert.strictEqual(result.confidence, 'low');
        assert.strictEqual(result.terminal, false);
    });

    test('row 9 requires *zero* activity: one event makes it merely recent', () => {
        const result = classifyStatus(
            signals({ startedAt: minutesAgo(5), lastActivityAt: minutesAgo(1) }),
            NOW,
            thresholds
        );
        assert.strictEqual(result.status, 'running');
        assert.strictEqual(result.confidence, 'low');
    });

    test('row 10 — recent activity, not live, nothing in flight → running, low confidence', () => {
        const result = classifyStatus(
            signals({ startedAt: minutesAgo(30), lastActivityAt: minutesAgo(20) }),
            NOW,
            thresholds
        );
        assert.strictEqual(result.status, 'running');
        assert.strictEqual(result.basis, 'activity-recency');
        assert.strictEqual(result.confidence, 'low');
    });

    test('row 11 — unusable timestamps → idle, low confidence, not terminal', () => {
        const result = classifyStatus(signals({ startedAt: 'garbage', lastActivityAt: 'garbage' }), NOW, thresholds);
        assert.strictEqual(result.status, 'idle');
        assert.strictEqual(result.confidence, 'low');
        assert.strictEqual(result.terminal, false);
    });

    test('a quiet agent with nothing open is never stuck', () => {
        const result = classifyStatus(signals({ lastActivityAt: minutesAgo(60) }), NOW, thresholds);
        assert.notStrictEqual(result.status, 'stuck');
    });
});

suite('agentStatusClassifier — clock skew and determinism', () => {
    test('a future start is clamped to now and the verdict is low confidence', () => {
        const result = classifyStatus(
            signals({ startedAt: minutesFrom(NOW, 30) }),
            NOW,
            thresholds
        );
        assert.strictEqual(result.status, 'queued', 'the clamped start is zero minutes old');
        assert.strictEqual(result.confidence, 'low');
    });

    test('a future activity timestamp is clamped, never a negative quiet period', () => {
        const result = classifyStatus(
            signals({ startedAt: minutesAgo(5), lastActivityAt: minutesFrom(NOW, 30), inFlightTool: true }),
            NOW,
            thresholds
        );
        assert.strictEqual(result.status, 'running');
        assert.strictEqual(result.confidence, 'low');
        assert.strictEqual(result.lastActivityAt, NOW);
    });

    test('now === lastActivityAt is zero quiet minutes', () => {
        const result = classifyStatus(signals({ startedAt: minutesAgo(5), lastActivityAt: NOW }), NOW, thresholds);
        assert.strictEqual(result.status, 'running');
    });

    test('the same inputs always produce the same verdict', () => {
        const input = signals({ startedAt: minutesAgo(5), lastActivityAt: minutesAgo(1), inFlightTool: true });
        const first = classifyStatus(input, NOW, thresholds);
        const second = classifyStatus(input, NOW, thresholds);
        assert.deepStrictEqual(first, second);
    });

    test('a demo execution decides its own status', () => {
        const result = classifyStatus(signals({ isDemo: true, demoStatus: 'waiting-input' }), NOW, thresholds);
        assert.strictEqual(result.status, 'waiting-input');
        assert.strictEqual(result.basis, 'demo');
    });

    test('never throws, whatever the caller passes', () => {
        const broken = signals({ startedAt: '', lastActivityAt: 'not-a-date', lastActivityKind: 'none' });
        assert.doesNotThrow(() => classifyStatus(broken, 'not-a-date-either', thresholds));
        assert.doesNotThrow(() => classifyStatus(signals(), 0 as unknown as Date, thresholds));
    });
});
