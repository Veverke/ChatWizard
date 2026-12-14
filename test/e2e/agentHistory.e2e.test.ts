/**
 * test/e2e/agentHistory.e2e.test.ts
 *
 * Phase 2 workflows, driven through the pipeline the extension actually runs:
 * parsed sessions â†’ `SessionIndex` typed events â†’ `AgentHistoryIngest` â†’
 * SQLite history on the shared cache connection â†’ the Completed query.
 *
 * **No panel is created anywhere in this file** â€” that is the point (R19).
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentAcknowledgementStore } from '../../src/agents/agentAcknowledgementStore';
import { buildExecutions } from '../../src/agents/agentExecutionBuilder';
import { SqliteAgentExecutionHistoryStore } from '../../src/agents/agentExecutionHistoryStore';
import { applyFilter } from '../../src/agents/agentFilterEngine';
import { AgentHistoryIngest } from '../../src/agents/agentHistoryIngest';
import { SessionIndex, toSummary } from '../../src/index/sessionIndex';
import { CacheManager } from '../../src/cache/cacheManager';
import { Session } from '../../src/types/index';
import {
    NOW,
    assistantMessage,
    makeSession,
    makeSummary,
    minutesAgo,
    noticeBlock,
    textBlock,
    toolBlock,
    userMessage,
} from '../fixtures/agents/agents';

function tmpDir(): string {
    const dir = path.join(os.tmpdir(), `cw-agent-history-e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

/** Windows keeps SQLite's WAL/SHM handles for a moment after `close()`. */
function cleanup(dir: string): void {
    try {
        fs.rmSync(dir, { recursive: true, force: true });
    } catch {
        // A temp directory left behind is not a test failure.
    }
}

/** A chat whose last turn concluded cleanly (terminal, no provider verdict). */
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

/** The extension's Phase 2 wiring, minus VS Code. */
interface Pipeline {
    readonly index: SessionIndex;
    readonly store: SqliteAgentExecutionHistoryStore;
    readonly acks: AgentAcknowledgementStore;
    readonly ingest: AgentHistoryIngest;
    readonly logs: string[];
    indexSessions(sessions: readonly Session[]): void;
    dispose(): void;
}

function createPipeline(dir: string): Pipeline {
    const logs: string[] = [];
    const index = new SessionIndex();
    const cache = new CacheManager(dir);
    cache.open();

    const acks = new AgentAcknowledgementStore({ storageDir: dir, log: (line) => logs.push(line) });
    const store = new SqliteAgentExecutionHistoryStore({
        database: () => cache.database,
        isAcknowledged: (executionId) => acks.isAcknowledged(executionId),
        log: (line) => logs.push(line),
    });
    const ingest = new AgentHistoryIngest({
        store,
        summarise: toSummary,
        now: () => new Date(NOW),
        log: (line) => logs.push(line),
        coalesceMs: 0,
    });
    const listener = index.addTypedChangeListener((event) => {
        if (event.type === 'batch') {
            ingest.submit(event.sessions);
        } else if (event.type === 'upsert') {
            ingest.submit([event.session]);
        }
    });

    return {
        index,
        store,
        acks,
        ingest,
        logs,
        indexSessions(sessions: readonly Session[]): void {
            for (const session of sessions) {
                fs.mkdirSync(path.dirname(session.filePath), { recursive: true });
                fs.writeFileSync(session.filePath, '{}', 'utf-8');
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

suite('Agent history â€” the Completed view exists without the dashboard', () => {
    test('indexing chats writes their terminal executions and nothing else', () => {
        const dir = tmpDir();
        const pipeline = createPipeline(dir);
        try {
            pipeline.indexSessions([
                finishedSession(dir, 'finished-1', 60),
                finishedSession(dir, 'finished-2', 120),
                failedSession(dir, 'failed-1', 30),
                runningSession(dir, 'still-running'),
            ]);

            // The index saw every chat; history kept the finished ones only.
            assert.strictEqual(pipeline.index.getAllSummaries().length, 4);
            const rows = pipeline.store.list();
            assert.deepStrictEqual(rows.map((row) => row.executionId), ['failed-1', 'finished-1', 'finished-2']);
            assert.ok(rows.every((row) => row.endedAt !== undefined));

            const failed = pipeline.store.get('failed-1');
            assert.strictEqual(failed?.status, 'failed');
            assert.strictEqual(failed?.outcome.kind, 'failed', 'an error notice is outcome evidence');
            const finished = pipeline.store.get('finished-1');
            assert.strictEqual(finished?.status, 'completed');
            assert.strictEqual(finished?.outcome.kind, 'partial', 'no verification â†’ partial, never succeeded (E.3)');
            assert.strictEqual(pipeline.store.get('still-running'), undefined, 'live work is never persisted');
        } finally {
            pipeline.dispose();
            cleanup(dir);
        }
    });

    test('re-indexing the same chats twice does not duplicate rows', () => {
        const dir = tmpDir();
        const pipeline = createPipeline(dir);
        try {
            const sessions = [finishedSession(dir, 'stable'), failedSession(dir, 'stable-failure')];
            pipeline.indexSessions(sessions);
            pipeline.indexSessions(sessions);
            assert.strictEqual(pipeline.store.count(), 2);
        } finally {
            pipeline.dispose();
            cleanup(dir);
        }
    });

    test('a chat that was persisted as finished and is then resumed leaves Completed', () => {
        const dir = tmpDir();
        const pipeline = createPipeline(dir);
        try {
            pipeline.indexSessions([finishedSession(dir, 'resumed', 60)]);
            assert.ok(pipeline.store.get('resumed'));

            // Same chat, now with an open tool call â€” work is running again.
            pipeline.indexSessions([runningSession(dir, 'resumed')]);
            assert.strictEqual(pipeline.store.get('resumed'), undefined);
            assert.strictEqual(applyFilter(pipeline.store.list(), { mode: 'completed' }).length, 0);
        } finally {
            pipeline.dispose();
            cleanup(dir);
        }
    });
});

suite('Agent history â€” survives a restart', () => {
    test('a full close/reopen returns identical completed rows', () => {
        const dir = tmpDir();
        try {
            const first = createPipeline(dir);
            first.indexSessions([
                finishedSession(dir, 'restart-ok', 90),
                failedSession(dir, 'restart-failed', 40),
            ]);
            const before = first.store.list();
            assert.strictEqual(before.length, 2);
            first.dispose();

            // The automated analogue of closing VS Code: new cache handle, new
            // stores, same storage directory.
            const second = createPipeline(dir);
            try {
                const after = second.store.list();
                assert.deepStrictEqual(after, before, 'ids, end times, tokens and outcomes are identical');
                assert.deepStrictEqual(
                    after.map((row) => row.outcome.kind),
                    before.map((row) => row.outcome.kind)
                );
            } finally {
                second.dispose();
            }
        } finally {
            cleanup(dir);
        }
    });

    test('the provider pruning the source file does not remove the history row', () => {
        const dir = tmpDir();
        try {
            const first = createPipeline(dir);
            const session = finishedSession(dir, 'pruned', 60);
            first.indexSessions([session]);
            assert.ok(first.store.get('pruned'));
            first.dispose();

            // The tool pruned its transcript, and the watcher would report a
            // removal â€” which the ingest hook deliberately ignores (R19).
            fs.rmSync(session.filePath, { force: true });

            const second = createPipeline(dir);
            try {
                assert.strictEqual(second.index.getAllSummaries().length, 0, 'the chat is gone from the index');
                const kept = second.store.get('pruned');
                assert.ok(kept, 'history is the only remaining record â€” and it is listed');
                assert.strictEqual(kept?.goal, 'Finished pruned');
                assert.deepStrictEqual(second.store.list().map((row) => row.executionId), ['pruned']);
            } finally {
                second.dispose();
            }
        } finally {
            cleanup(dir);
        }
    });
});


suite('Agent history â€” acknowledge a failure (R21)', () => {
    test('an acknowledged failure leaves Live, stays in Completed/All, and survives a restart', () => {
        const dir = tmpDir();
        try {
            const first = createPipeline(dir);
            first.indexSessions([failedSession(dir, 'needs-attention', 30), finishedSession(dir, 'healthy', 60)]);

            const before = first.store.list();
            assert.deepStrictEqual(
                applyFilter(before, { mode: 'live' }).map((row) => row.executionId),
                ['needs-attention'],
                'a failed execution stays in Live until acknowledged'
            );

            first.acks.acknowledge('needs-attention');
            const after = first.store.list();
            assert.deepStrictEqual(applyFilter(after, { mode: 'live' }), []);
            assert.strictEqual(applyFilter(after, { mode: 'completed' }).length, 2);
            assert.strictEqual(applyFilter(after, { mode: 'all' }).length, 2);
            first.dispose();

            const second = createPipeline(dir);
            try {
                const restored = second.store.get('needs-attention');
                assert.strictEqual(restored?.acknowledged, true, 'the acknowledgement survived the restart');
                assert.strictEqual(restored?.status, 'failed', 'acknowledgement is a scope, not a status');
                assert.deepStrictEqual(applyFilter(second.store.list(), { mode: 'live' }), []);
            } finally {
                second.dispose();
            }
        } finally {
            cleanup(dir);
        }
    });

    test('acknowledgements are pruned to the executions that still exist', () => {
        const dir = tmpDir();
        const pipeline = createPipeline(dir);
        try {
            pipeline.acks.acknowledge('gone');
            pipeline.acks.acknowledge('alive');
            const valid = new Set(pipeline.store.list().map((row) => row.executionId));
            assert.strictEqual(pipeline.acks.pruneTo(valid), 2);
            assert.deepStrictEqual(pipeline.acks.acknowledgedIds(), []);
        } finally {
            pipeline.dispose();
            cleanup(dir);
        }
    });
});

suite('Agent history â€” regression guards', () => {
    test('demo executions are never written to history', () => {
        const dir = tmpDir();
        const pipeline = createPipeline(dir);
        try {
            const summary = makeSummary({ id: 'demo-run', createdAt: minutesAgo(120), updatedAt: minutesAgo(60) });
            const [demo] = buildExecutions([{
                summary,
                signals: { concluded: true, lastActivityAt: minutesAgo(60), terminalRecord: 'success' },
                isDemo: true,
            }], { now: NOW });

            assert.strictEqual(demo.isDemo, true);
            assert.strictEqual(pipeline.store.upsert([demo]), 0);
            assert.strictEqual(pipeline.store.count(), 0);
        } finally {
            pipeline.dispose();
            cleanup(dir);
        }
    });

    test('an execution that never terminated is never persisted', () => {
        const dir = tmpDir();
        const pipeline = createPipeline(dir);
        try {
            pipeline.indexSessions([runningSession(dir, 'never-ended')]);
            assert.strictEqual(pipeline.store.count(), 0);
            assert.ok(!pipeline.logs.some((line) => line.includes('ingest failed')), 'nothing failed â€” it was refused');
        } finally {
            pipeline.dispose();
            cleanup(dir);
        }
    });

    test('history stays independent of the index: clearing the index keeps the rows', () => {
        const dir = tmpDir();
        const pipeline = createPipeline(dir);
        try {
            pipeline.indexSessions([finishedSession(dir, 'outlives-index')]);
            assert.strictEqual(pipeline.store.count(), 1);

            pipeline.index.clear();
            pipeline.ingest.flush();
            assert.strictEqual(pipeline.index.getAllSummaries().length, 0);
            assert.strictEqual(pipeline.store.count(), 1);
        } finally {
            pipeline.dispose();
            cleanup(dir);
        }
    });
});


