/**
 * test/e2e/agentObservatory.e2e.test.ts
 *
 * Phase 1 workflows (engine), Phase 3 workflows (live sources + registry), and
 * the regression guards. Each scenario is a user story, not a field matrix
 * (those live in `test/unit/agents.*.test.ts`).
 *
 * Phase 3 runs the real pipeline: parsed sessions → `SessionIndex` typed
 * events → `AgentHistoryIngest` → SQLite history on the shared cache
 * connection → `SessionAgentSource` → `AgentRegistry` snapshot.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { performance } from 'perf_hooks';
import { AgentAcknowledgementStore } from '../../src/agents/agentAcknowledgementStore';
import { buildExecutions } from '../../src/agents/agentExecutionBuilder';
import { SqliteAgentExecutionHistoryStore } from '../../src/agents/agentExecutionHistoryStore';
import { applyFilter, countByMode } from '../../src/agents/agentFilterEngine';
import { AgentHistoryIngest } from '../../src/agents/agentHistoryIngest';
import { AgentRegistry } from '../../src/agents/agentRegistry';
import { mergeAgentScopes } from '../../src/agents/sources/agentSource';
import { DemoAgentSource } from '../../src/agents/sources/demoAgentSource';
import { SessionAgentSource } from '../../src/agents/sources/sessionAgentSource';
import { summarise } from '../../src/agents/agentSummaryModel';
import { CacheManager } from '../../src/cache/cacheManager';
import { SessionIndex, toSummary } from '../../src/index/sessionIndex';
import { projectSessionToEvents } from '../../src/logs/projectSessionToEvents';
import { LogEvent } from '../../src/logs/types';
import { Session } from '../../src/types/index';
import {
    NOW,
    assistantMessage,
    commandBlock,
    completedSet,
    eventsOf,
    liveSet,
    makeSession,
    makeSummary,
    minutesAgo,
    minutesFrom,
    noticeBlock,
    perfSet,
    textBlock,
    thinkingBlock,
    toolBlock,
    userMessage,
} from '../fixtures/agents/agents';

const context = { now: NOW };

/** A running agent: thinking, then a tool call that has not completed. */
function midFlight() {
    const summary = makeSummary({
        id: 'mid-flight',
        title: 'Refactor the parser',
        createdAt: minutesAgo(2),
        updatedAt: minutesAgo(2),
    });
    const session = makeSession(summary, [
        userMessage('Refactor the parser', minutesAgo(2)),
        assistantMessage([
            thinkingBlock('Reading parser.ts'),
            toolBlock({
                toolId: 'view',
                label: 'Reading parser.ts',
                status: 'running',
                startedAt: minutesAgo(2),
            }),
        ], minutesAgo(2)),
    ]);
    return { summary, messages: session.messages, events: eventsOf(session) };
}

suite('Agent Observatory — Phase 1 workflows', () => {
    test('an execution mid-flight reads as running, with its cost and no outcome claim', () => {
        const [execution] = buildExecutions([midFlight()], context);

        assert.strictEqual(execution.status, 'running');
        assert.strictEqual(execution.statusBasis, 'in-flight-tool');
        assert.strictEqual(execution.statusConfidence, 'high');
        assert.strictEqual(execution.progress.basis, 'phase-heuristic');
        assert.strictEqual(execution.progress.percent, 20);
        assert.strictEqual(execution.outcome.kind, 'unknown');
        assert.strictEqual(execution.tokens.total, 3_000);
        assert.strictEqual(execution.tokens.estimated, true);
        assert.ok((execution.estimatedCostUsd ?? 0) > 0, 'a priced model yields a cost');
        assert.strictEqual(execution.endedAt, undefined);
    });

    test('the user walked away: the same execution is stuck 30 minutes later', () => {
        const later = minutesFrom(NOW, 30);
        const [execution] = buildExecutions([midFlight()], { now: later });

        assert.strictEqual(execution.status, 'stuck');
        assert.strictEqual(execution.statusConfidence, 'high');
        const elapsedMinutes = (Date.parse(later) - Date.parse(execution.startedAt)) / 60_000;
        assert.strictEqual(elapsedMinutes, 32, 'elapsed comes from real timestamps');
        assert.strictEqual(execution.endedAt, undefined, 'stuck is not finished');
    });
});

suite('Agent Observatory — finished work', () => {
    test('two finished executions, one succeeded and one failed', () => {
        const okSummary = makeSummary({
            id: 'finished-ok',
            title: 'Write the tests',
            source: 'cline',
            createdAt: minutesAgo(90),
            updatedAt: minutesAgo(30),
        });
        const failedSummary = makeSummary({
            id: 'finished-failed',
            title: 'Fix the build',
            source: 'cline',
            createdAt: minutesAgo(80),
            updatedAt: minutesAgo(60),
        });
        const executions = buildExecutions([
            { summary: okSummary, signals: { concluded: true, terminalRecord: 'success', lastActivityAt: minutesAgo(30) } },
            {
                summary: failedSummary,
                signals: { lastActivityIsError: true, errorEvidence: 'notice', lastActivityAt: minutesAgo(60) },
            },
        ], context);

        const completed = applyFilter(executions, { mode: 'completed' });
        assert.strictEqual(completed.length, 2);
        const succeeded = completed.find((execution) => execution.parentSessionId === 'finished-ok');
        const failed = completed.find((execution) => execution.parentSessionId === 'finished-failed');
        assert.strictEqual(succeeded?.outcome.kind, 'succeeded');
        assert.strictEqual(failed?.outcome.kind, 'failed');
        assert.strictEqual(succeeded?.status, 'completed');
        assert.strictEqual(failed?.status, 'failed');

        // Durations come from real timestamps, not from a guess.
        assert.strictEqual(Date.parse(succeeded!.endedAt!) - Date.parse(succeeded!.startedAt), 60 * 60_000);
        assert.strictEqual(Date.parse(failed!.endedAt!) - Date.parse(failed!.startedAt), 20 * 60_000);
    });

    test('the same goal attempted twice: attempt 1 then 2, newest end first', () => {
        const first = makeSummary({
            id: 'retry-goal',
            title: 'Ship the release',
            createdAt: minutesAgo(400),
            updatedAt: minutesAgo(300),
        });
        const second = makeSummary({
            id: 'retry-goal',
            title: 'Ship the release',
            createdAt: minutesAgo(200),
            updatedAt: minutesAgo(100),
        });
        const executions = buildExecutions([
            { summary: second, signals: { concluded: true, lastActivityAt: minutesAgo(100) } },
            { summary: first, signals: { concluded: true, lastActivityAt: minutesAgo(300) } },
        ], context);

        assert.deepStrictEqual(executions.map((execution) => execution.attempt), [2, 1]);
        const completed = applyFilter(executions, { mode: 'completed' });
        assert.strictEqual(completed.length, 2);
        assert.deepStrictEqual(
            completed.map((execution) => Date.parse(execution.endedAt!)),
            [Date.parse(minutesAgo(100)), Date.parse(minutesAgo(300))]
        );
    });
});

suite('Agent Observatory — admission is a gate, not a heuristic', () => {
    test('a conversation is not a card, in any view mode', () => {
        const chat = makeSummary({ id: 'chat-only', title: 'Just chatting', hasActionBlock: false });
        const chatSession = makeSession(chat, [
            userMessage('hello', minutesAgo(10)),
            assistantMessage([textBlock('hi!')], minutesAgo(9), 'hi!'),
        ]);
        const runner = makeSummary({ id: 'runner', title: 'Run the tests', hasActionBlock: true });
        const runnerSession = makeSession(runner, [
            userMessage('run them', minutesAgo(10)),
            assistantMessage([commandBlock('npm test', { startedAt: minutesAgo(9), completedAt: minutesAgo(8) })], minutesAgo(8)),
        ]);

        const executions = buildExecutions([
            { summary: chat, messages: chatSession.messages, events: eventsOf(chatSession) },
            { summary: runner, messages: runnerSession.messages, events: eventsOf(runnerSession) },
        ], context);

        assert.strictEqual(executions.length, 1);
        assert.strictEqual(executions[0].parentSessionId, 'runner');
        for (const mode of ['live', 'completed', 'all'] as const) {
            const scoped = applyFilter(executions, { mode });
            assert.ok(!scoped.some((execution) => execution.parentSessionId === 'chat-only'), `${mode} must not show it`);
        }
    });

    test('a mentioned delegation is not a card', () => {
        // The Copilot agent host records `subagent.started/completed` notices; the
        // parser drops the `agentId`, so the delegation is `inferred` and stays a
        // mention in the parent's details (§3.7).
        const summary = makeSummary({ id: 'agent-host', title: 'Delegate the refactor', source: 'copilot' });
        const session = makeSession(summary, [
            userMessage('refactor it', minutesAgo(20)),
            assistantMessage([
                toolBlock({ toolId: 'view', label: 'Reading the module', status: 'ok', startedAt: minutesAgo(19), completedAt: minutesAgo(18) }),
                { kind: 'notice' as const, variant: 'other' as const, title: 'subagent.started', text: 'Sub-agent explorer started' },
                { kind: 'notice' as const, variant: 'other' as const, title: 'subagent.completed', text: 'Sub-agent explorer finished' },
            ], minutesAgo(10)),
        ]);
        const executions = buildExecutions([
            { summary, messages: session.messages, events: eventsOf(session) },
        ], context);

        assert.strictEqual(executions.length, 1, 'exactly one card');
        assert.strictEqual(executions[0].agentKind, 'primary');
        assert.strictEqual(executions[0].parentExecutionId, undefined);
        assert.ok(!executions.some((execution) => execution.agentKind === 'delegated'));
    });
});


suite('Agent Observatory — the canonical data set', () => {
    test('27 live + 12 completed = 39 in All', () => {
        const executions = buildExecutions([...liveSet(), ...completedSet()], context);
        assert.strictEqual(executions.length, 39, 'every fixture is admitted');

        const counts = countByMode(executions);
        assert.strictEqual(counts.live, 27);
        assert.strictEqual(counts.completed, 12);
        assert.strictEqual(counts.all, 39);

        const live = applyFilter(executions, { mode: 'live' });
        assert.strictEqual(live.length, 27);
        assert.ok(live.every((execution) => execution.status !== 'completed'), 'completed work never stays in Live');

        const completed = applyFilter(executions, { mode: 'completed' });
        assert.strictEqual(completed.length, 12);
        assert.ok(completed.every((execution) => execution.endedAt !== undefined));

        const summaryStrip = summarise(live, 'live');
        assert.strictEqual(summaryStrip.problemCount, 11, '5 waiting + 6 stuck need the user');
    });

    test('an acknowledged failure leaves Live but stays in All', () => {
        const failed = makeSummary({ id: 'acked-failure', title: 'Broken build', createdAt: minutesAgo(60), updatedAt: minutesAgo(30) });
        const executions = buildExecutions([{
            summary: failed,
            signals: { lastActivityIsError: true, errorEvidence: 'notice', lastActivityAt: minutesAgo(30) },
            acknowledged: true,
        }], context);

        assert.strictEqual(applyFilter(executions, { mode: 'live' }).length, 0);
        assert.strictEqual(applyFilter(executions, { mode: 'all' }).length, 1);
        assert.strictEqual(executions[0].status, 'failed', 'acknowledgement is a scope, not a status');
    });
});

suite('Agent Observatory — guards', () => {
    test('an open execution is never reported as succeeded', () => {
        const summary = makeSummary({ id: 'guard-open', createdAt: minutesAgo(20), updatedAt: minutesAgo(2) });
        const [execution] = buildExecutions([{
            summary,
            signals: { inFlightTool: true, lastActivityAt: minutesAgo(2), terminalRecord: 'success' },
        }], context);
        assert.notStrictEqual(execution.outcome.kind, 'succeeded');
        assert.strictEqual(execution.endedAt, undefined);
    });

    test('an in-flight tool older than the stuck threshold is stuck, never completed', () => {
        const summary = makeSummary({ id: 'guard-stuck', createdAt: minutesAgo(300), updatedAt: minutesAgo(45) });
        const [execution] = buildExecutions([{
            summary,
            signals: { inFlightTool: true, lastActivityAt: minutesAgo(45) },
        }], context);
        assert.strictEqual(execution.status, 'stuck');
        assert.notStrictEqual(execution.status, 'completed');
        assert.strictEqual(execution.endedAt, undefined);
    });

    test('the §3.6 snapshot budget holds for 200 executions / 5 000 events', () => {
        const inputs = perfSet();
        const eventCount = inputs.reduce((sum, input) => sum + (input.events?.length ?? 0), 0);
        assert.strictEqual(eventCount, 5_000);

        const samples: number[] = [];
        for (let run = 0; run < 10; run++) {
            const started = performance.now();
            const executions = buildExecutions(inputs, context);
            const filtered = applyFilter(executions, { mode: 'all' });
            summarise(filtered, 'all');
            samples.push(performance.now() - started);
        }

        samples.sort((a, b) => a - b);
        const p95 = samples[Math.floor(samples.length * 0.95) - 1];
        const worst = samples[samples.length - 1];
        // Budget: ≤ 50 ms p95 / ≤ 150 ms worst case (§3.6). The CI ceiling is
        // deliberately generous; the measured values are logged in the evidence.
        assert.ok(p95 <= 150, `p95 ${p95.toFixed(1)} ms exceeds the CI ceiling`);
        assert.ok(worst <= 600, `worst ${worst.toFixed(1)} ms exceeds the CI ceiling`);
        console.log(`[agents] 200 executions / 5000 events: p95 ${p95.toFixed(1)} ms, worst ${worst.toFixed(1)} ms`);
    });
});


/* ── Phase 3: live sources wiring + the read-model ────────────────────────── */

function tmpDir(): string {
    const dir = path.join(os.tmpdir(), `cw-agent-sources-e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

function cleanup(dir: string): void {
    try {
        fs.rmSync(dir, { recursive: true, force: true });
    } catch {
        // A temp directory left behind is not a test failure.
    }
}

/** A chat whose last turn concluded cleanly (terminal). */
function finishedSession(dir: string, id: string, endedAgo = 60): Session {
    const summary = makeSummary({
        id,
        title: `Finished ${id}`,
        createdAt: minutesAgo(endedAgo + 30),
        updatedAt: minutesAgo(endedAgo),
        filePath: path.join(dir, 'sessions', `${id}.jsonl`),
    });
    return makeSession(summary, [
        userMessage('run the tests', minutesAgo(endedAgo + 30)),
        assistantMessage([textBlock('all green')], minutesAgo(endedAgo), 'all green'),
    ]);
}

/** A chat whose newest record is an error notice (failed, terminal). */
function failedSession(dir: string, id: string, endedAgo = 30): Session {
    const summary = makeSummary({
        id,
        title: `Broken ${id}`,
        createdAt: minutesAgo(endedAgo + 30),
        updatedAt: minutesAgo(endedAgo),
        filePath: path.join(dir, 'sessions', `${id}.jsonl`),
    });
    return makeSession(summary, [
        userMessage('fix the build', minutesAgo(endedAgo + 30)),
        assistantMessage([noticeBlock('error', 'The command failed')], minutesAgo(endedAgo)),
    ]);
}

/** A chat with an open tool call (still running). */
function runningSession(dir: string, id: string): Session {
    const summary = makeSummary({
        id,
        title: `Running ${id}`,
        createdAt: minutesAgo(10),
        updatedAt: minutesAgo(2),
        filePath: path.join(dir, 'sessions', `${id}.jsonl`),
    });
    return makeSession(summary, [
        userMessage('refactor it', minutesAgo(10)),
        assistantMessage([
            toolBlock({ toolId: 'view', label: 'Reading', status: 'running', startedAt: minutesAgo(2) }),
        ], minutesAgo(2)),
    ]);
}

/** A text-only chat: a conversation, never an execution (§3.7). */
function conversationSession(dir: string, id: string): Session {
    const summary = makeSummary({
        id,
        title: `Just chatting ${id}`,
        createdAt: minutesAgo(15),
        updatedAt: minutesAgo(4),
        filePath: path.join(dir, 'sessions', `${id}.jsonl`),
        hasActionBlock: false,
    });
    return makeSession(summary, [
        userMessage('what does this do?', minutesAgo(15)),
        assistantMessage([textBlock('It reads chats.')], minutesAgo(4), 'It reads chats.'),
    ]);
}

interface SourcesPipeline {
    readonly index: SessionIndex;
    readonly store: SqliteAgentExecutionHistoryStore;
    readonly ingest: AgentHistoryIngest;
    readonly source: SessionAgentSource;
    readonly eventQueries: () => number;
    add(sessions: readonly Session[]): void;
    dispose(): void;
}

/** The extension's Phase 3 wiring, minus VS Code: index → ingest → source. */
function createSourcesPipeline(dir: string): SourcesPipeline {
    const index = new SessionIndex();
    const cache = new CacheManager(dir);
    cache.open();
    const acks = new AgentAcknowledgementStore({ storageDir: dir });
    const store = new SqliteAgentExecutionHistoryStore({
        database: () => cache.database,
        isAcknowledged: (executionId) => acks.isAcknowledged(executionId),
    });
    const ingest = new AgentHistoryIngest({
        store,
        summarise: toSummary,
        now: () => new Date(NOW),
        coalesceMs: 0,
    });
    const events = new Map<string, LogEvent[]>();
    let eventQueries = 0;
    const listener = index.addTypedChangeListener((event) => {
        if (event.type === 'batch') {
            ingest.submit(event.sessions);
        } else if (event.type === 'upsert') {
            ingest.submit([event.session]);
        }
    });
    const source = new SessionAgentSource({
        getSummaries: () => index.getAllSummaries(),
        getEvents: (filter) => {
            eventQueries++;
            const from = filter?.from ? Date.parse(filter.from) : undefined;
            const all = [...events.values()].flat();
            const inWindow = all.filter((event) => from === undefined || (Date.parse(event.timestamp) || 0) >= from);
            return inWindow.slice(0, filter?.limit ?? inWindow.length);
        },
        getActiveLiveSessions: () => [],
        history: store,
        acknowledgements: acks,
        getConfig: () => ({
            enabled: true,
            activityWindowMinutes: 120,
            stuckAfterMinutes: 10,
            completedLimit: 200,
        }),
    });

    return {
        index,
        store,
        ingest,
        source,
        eventQueries: () => eventQueries,
        add(sessions: readonly Session[]): void {
            for (const session of sessions) {
                events.set(session.id, projectSessionToEvents(session));
            }
            index.batchUpsert([...sessions]);
            ingest.flush();
        },
        dispose(): void {
            listener.dispose();
            ingest.dispose();
            store.dispose();
            acks.dispose();
            cache.close();
        },
    };
}

const collectContext = { now: new Date(NOW), thresholds: { activityWindowMinutes: 120, stuckAfterMinutes: 10 } };


async function sleep(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
}

suite('Agent Observatory — Phase 3: real sessions in, both scopes out', () => {
    test('live and completed come from their own paths, and a changed session updates once', () => {
        const dir = tmpDir();
        const pipeline = createSourcesPipeline(dir);
        try {
            pipeline.add([
                finishedSession(dir, 'done-a', 60),
                failedSession(dir, 'failed-a', 30),
                runningSession(dir, 'running-a'),
            ]);

            const result = pipeline.source.collect(collectContext);
            assert.deepStrictEqual(
                result.live.filter((execution) => execution.endedAt === undefined).map((execution) => execution.executionId),
                ['running-a'],
                'only the open session is a live execution'
            );
            assert.deepStrictEqual(
                result.completed.map((execution) => execution.executionId).sort(),
                ['done-a', 'failed-a'],
                'Completed comes from history'
            );
            assert.strictEqual(pipeline.eventQueries(), 1, 'exactly one log query for the whole live scope');

            // The running chat finishes: the same id becomes exactly one history row.
            pipeline.add([finishedSession(dir, 'running-a', 1)]);
            const next = pipeline.source.collect(collectContext);
            assert.deepStrictEqual(
                next.completed.map((execution) => execution.executionId).sort(),
                ['done-a', 'failed-a', 'running-a']
            );
            assert.strictEqual(
                next.completed.filter((execution) => execution.executionId === 'running-a').length,
                1,
                're-indexing updates the row instead of duplicating it'
            );

            const merged = mergeAgentScopes([next]);
            assert.deepStrictEqual(
                merged.all.map((execution) => execution.executionId).sort(),
                ['done-a', 'failed-a', 'running-a'],
                'the union holds one card per execution'
            );
        } finally {
            pipeline.dispose();
            cleanup(dir);
        }
    });

    test('a just-finished execution appears once, and moves from Live to Completed', async () => {
        const dir = tmpDir();
        const pipeline = createSourcesPipeline(dir);
        const registry = new AgentRegistry({
            sources: [pipeline.source],
            now: () => new Date(NOW),
            coalesceMs: 0,
        });
        try {
            pipeline.add([runningSession(dir, 'flip')]);
            const before = await registry.refresh();
            assert.strictEqual(before.all.length, 1);
            assert.strictEqual(applyFilter(before.all, { mode: 'live' }).length, 1);
            assert.strictEqual(applyFilter(before.all, { mode: 'completed' }).length, 0);

            pipeline.add([finishedSession(dir, 'flip', 1)]);
            const after = await registry.refresh();
            assert.strictEqual(after.all.length, 1, 'one card, not a live copy plus a history copy');
            assert.strictEqual(applyFilter(after.all, { mode: 'live' }).length, 0);
            assert.strictEqual(applyFilter(after.all, { mode: 'completed' }).length, 1);
            assert.notStrictEqual(after.all[0].endedAt, undefined, 'the card is terminal now');
        } finally {
            registry.dispose();
            pipeline.dispose();
            cleanup(dir);
        }
    });
});


suite('Agent Observatory — Phase 3 guards', () => {
    test('the registry does not collect while nobody is listening', async () => {
        const dir = tmpDir();
        const pipeline = createSourcesPipeline(dir);
        const registry = new AgentRegistry({
            sources: [pipeline.source],
            now: () => new Date(NOW),
            coalesceMs: 0,
        });
        try {
            pipeline.add([runningSession(dir, 'watched')]);
            const queriesBefore = pipeline.eventQueries();

            registry.requestRefresh('index');
            await sleep(30);
            assert.strictEqual(pipeline.eventQueries(), queriesBefore, 'no consumer → no log query');
            assert.strictEqual(registry.getSnapshot().generation, 0);

            const snapshot = await registry.refresh('manual');
            assert.strictEqual(snapshot.all.length, 1);
            assert.strictEqual(pipeline.eventQueries(), queriesBefore + 1);
        } finally {
            registry.dispose();
            pipeline.dispose();
            cleanup(dir);
        }
    });

    test('demo and real sources together never leak isDemo, and demo is never persisted', async () => {
        const dir = tmpDir();
        const pipeline = createSourcesPipeline(dir);
        const demo = new DemoAgentSource({
            getConfig: () => ({ enabled: true, liveCount: 3, completedCount: 2 }),
            now: () => new Date(NOW),
            anchor: () => new Date(NOW),
        });
        const registry = new AgentRegistry({
            sources: [pipeline.source, demo],
            now: () => new Date(NOW),
            coalesceMs: 0,
        });
        try {
            pipeline.add([finishedSession(dir, 'real-done', 30), runningSession(dir, 'real-live')]);
            const snapshot = await registry.refresh();

            const real = snapshot.all.filter((execution) => !execution.executionId.startsWith('demo-'));
            const demoRows = snapshot.all.filter((execution) => execution.executionId.startsWith('demo-'));
            assert.ok(real.length >= 2);
            assert.ok(real.every((execution) => execution.isDemo === false), 'real executions stay real');
            assert.strictEqual(demoRows.length, 5);
            assert.ok(demoRows.every((execution) => execution.isDemo === true));

            const persisted = pipeline.store.list().map((row) => row.executionId);
            assert.ok(!persisted.some((id) => id.startsWith('demo-')), 'the demo cannot persist');
        } finally {
            registry.dispose();
            pipeline.dispose();
            cleanup(dir);
        }
    });

    test('a text-only chat never becomes a card, in either scope', () => {
        const dir = tmpDir();
        const pipeline = createSourcesPipeline(dir);
        try {
            pipeline.add([conversationSession(dir, 'chat-1'), runningSession(dir, 'worker-1')]);

            const result = pipeline.source.collect(collectContext);
            const ids = [...result.live, ...result.completed].map((execution) => execution.executionId);
            assert.ok(!ids.includes('chat-1'));
            assert.deepStrictEqual(
                result.live.filter((execution) => execution.endedAt === undefined).map((execution) => execution.executionId),
                ['worker-1']
            );
            assert.deepStrictEqual(pipeline.store.list(), [], 'a conversation is never written to history');
        } finally {
            pipeline.dispose();
            cleanup(dir);
        }
    });
});
