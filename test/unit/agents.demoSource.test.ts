/**
 * test/unit/agents.demoSource.test.ts
 *
 * Phase 3 — the demo source: deterministic per seed, both scopes populated,
 * every status/outcome/level reachable, time advancing degrades `running` to
 * `stuck`, and the three text-only conversations never become cards.
 */

import * as assert from 'assert';
import { buildExecutions } from '../../src/agents/agentExecutionBuilder';
import {
    DEFAULT_DEMO_COMPLETED_COUNT,
    DEFAULT_DEMO_LIVE_COUNT,
    DEMO_CONVERSATION_COUNT,
    DEMO_ID_PREFIX,
    DemoAgentSource,
    DemoAgentSourceConfig,
    demoConversationInputs,
} from '../../src/agents/sources/demoAgentSource';
import { AgentStatus } from '../../src/agents/types';
import { NOW, minutesFrom } from '../fixtures/agents/agents';

const THRESHOLDS = { activityWindowMinutes: 120, stuckAfterMinutes: 10 };

function config(overrides: Partial<DemoAgentSourceConfig> = {}): DemoAgentSourceConfig {
    return {
        enabled: true,
        liveCount: DEFAULT_DEMO_LIVE_COUNT,
        completedCount: DEFAULT_DEMO_COMPLETED_COUNT,
        ...overrides,
    };
}

function makeSource(
    cfg: DemoAgentSourceConfig = config(),
    now: string = NOW,
    seed: number | undefined = undefined
): DemoAgentSource {
    return new DemoAgentSource({
        getConfig: () => cfg,
        now: () => new Date(now),
        ...(seed === undefined ? {} : { seed }),
    });
}

function collectAt(source: DemoAgentSource, now: string) {
    return source.collect({ now: new Date(now), thresholds: THRESHOLDS });
}

suite('DemoAgentSource — shape of the data', () => {
    test('27 live + 12 completed by default, every status and outcome represented', () => {
        const result = collectAt(makeSource(), NOW);

        assert.strictEqual(result.live.length, DEFAULT_DEMO_LIVE_COUNT);
        assert.strictEqual(result.completed.length, DEFAULT_DEMO_COMPLETED_COUNT);

        const statuses = new Set<AgentStatus>([
            ...result.live.map((execution) => execution.status),
            ...result.completed.map((execution) => execution.status),
        ]);
        for (const status of ['queued', 'running', 'waiting-input', 'stuck', 'failed', 'completed', 'idle'] as const) {
            assert.ok(statuses.has(status), `status "${status}" must be represented`);
        }

        const outcomes = new Set(result.completed.map((execution) => execution.outcome.kind));
        for (const outcome of ['succeeded', 'partial', 'failed', 'unknown'] as const) {
            assert.ok(outcomes.has(outcome), `outcome "${outcome}" must be represented`);
        }

        const levels = new Set([...result.live, ...result.completed].map((execution) => execution.tokens.level));
        assert.deepStrictEqual([...levels].sort(), ['amber', 'green', 'red']);
    });

    test('every demo execution is marked isDemo and prefixed, and every completed row is terminal', () => {
        const result = collectAt(makeSource(), NOW);

        for (const execution of [...result.live, ...result.completed]) {
            assert.strictEqual(execution.isDemo, true);
            assert.ok(execution.executionId.startsWith(DEMO_ID_PREFIX), `unprefixed id ${execution.executionId}`);
        }
        assert.ok(result.completed.every((execution) => execution.endedAt !== undefined), 'completed is terminal');
        assert.ok(result.completed.some((execution) => execution.acknowledged === true), 'a historical failure is acknowledged');
    });

    test('the completed rows carry plausible durations, files and result data', () => {
        const result = collectAt(makeSource(config({ liveCount: 0 })), NOW);

        for (const execution of result.completed) {
            const duration = Date.parse(execution.endedAt!) - Date.parse(execution.startedAt);
            assert.ok(duration > 0, 'a terminal execution ends after it starts');
            assert.ok(duration >= 5 * 60_000, `duration ${duration} ms is implausibly short`);
            assert.ok(execution.filesTouched === undefined || execution.filesTouched.length > 0);
            assert.ok(execution.tokens.total > 0);
        }
    });

suite('DemoAgentSource — determinism and time', () => {
    test('two sources with the same seed produce identical executions', () => {
        const first = collectAt(makeSource(config(), NOW, 42), NOW);
        const second = collectAt(makeSource(config(), NOW, 42), NOW);
        assert.deepStrictEqual(
            first.live.map((execution) => [execution.executionId, execution.status, execution.startedAt, execution.tokens.total]),
            second.live.map((execution) => [execution.executionId, execution.status, execution.startedAt, execution.tokens.total])
        );
        assert.deepStrictEqual(
            first.completed.map((execution) => [execution.executionId, execution.outcome.kind, execution.endedAt]),
            second.completed.map((execution) => [execution.executionId, execution.outcome.kind, execution.endedAt])
        );
    });

    test('a different seed produces different synthetic timestamps', () => {
        const first = collectAt(makeSource(config(), NOW, 1), NOW);
        const second = collectAt(makeSource(config(), NOW, 2), NOW);
        assert.notDeepStrictEqual(
            first.live.map((execution) => execution.startedAt),
            second.live.map((execution) => execution.startedAt)
        );
    });

    test('advancing the clock turns a running row into stuck (the real classifier decides)', () => {
        const source = new DemoAgentSource({
            getConfig: () => config(),
            now: () => new Date(NOW),
            // The records were "written" at NOW; the dashboard is read 45 minutes later.
            anchor: () => new Date(NOW),
        });
        const before = collectAt(source, NOW);
        const after = collectAt(source, minutesFrom(NOW, 45));

        const runningBefore = before.live.find((execution) => execution.executionId === `${DEMO_ID_PREFIX}live-1`);
        const sameLater = after.live.find((execution) => execution.executionId === `${DEMO_ID_PREFIX}live-1`);
        assert.strictEqual(runningBefore?.status, 'running');
        assert.strictEqual(sameLater?.status, 'stuck');
    });

    test('configured counts are respected and 0 yields an empty scope', () => {
        const result = collectAt(makeSource(config({ liveCount: 3, completedCount: 0 })), NOW);
        assert.strictEqual(result.live.length, 3);
        assert.deepStrictEqual(result.completed, []);
    });

    test('the demo is off unless enabled — no data, no cost', () => {
        const result = collectAt(makeSource(config({ enabled: false })), NOW);
        assert.deepStrictEqual(result, { live: [], completed: [] });
    });
});

suite('DemoAgentSource — the exclusion fixtures', () => {
    test('the source reports the three conversations it keeps out', () => {
        const result = collectAt(makeSource(config()), NOW);
        assert.strictEqual(result.excludedConversations, 3, 'the Live empty state can explain itself on any machine');
    });

    test('the three text-only conversations are never admitted', () => {
        const inputs = demoConversationInputs(new Date(NOW));
        assert.strictEqual(inputs.length, DEMO_CONVERSATION_COUNT);
        assert.ok(inputs.every((input) => input.summary.hasActionBlock === false));

        const executions = buildExecutions(inputs, { now: NOW, thresholds: THRESHOLDS });
        assert.deepStrictEqual(executions, [], 'a chat that only exchanged text is a conversation');
    });

    test('the conversation fixtures do not leak into either demo scope', () => {
        const result = collectAt(makeSource(), NOW);
        const ids = new Set([...result.live, ...result.completed].map((execution) => execution.executionId));
        for (const input of demoConversationInputs(new Date(NOW))) {
            assert.ok(!ids.has(input.summary.id), `${input.summary.id} must not become a card`);
        }
    });
});

});
