/**
 * test/unit/agents.historyIngest.test.ts
 *
 * Phase 2 â€” the ingest hook: coalescing, terminal-only persistence, the
 * "resumed execution" removal rule and failure isolation.
 */

import * as assert from 'assert';
import { AgentHistoryIngest, HISTORY_COALESCE_MS } from '../../src/agents/agentHistoryIngest';
import {
    HistoryQuery,
    IAgentExecutionHistoryStore,
} from '../../src/agents/agentExecutionHistoryStore';
import { AgentExecution } from '../../src/agents/types';
import { toSummary } from '../../src/index/sessionIndex';
import { Session } from '../../src/types/index';
import {
    NOW,
    assistantMessage,
    makeSession,
    makeSummary,
    minutesAgo,
    textBlock,
    toolBlock,
    userMessage,
} from '../fixtures/agents/agents';

/** A session whose final assistant message concluded the turn (terminal). */
function finishedSession(id: string, endedAgo = 60): Session {
    const summary = makeSummary({
        id,
        title: `Finished ${id}`,
        createdAt: minutesAgo(endedAgo + 30),
        updatedAt: minutesAgo(endedAgo),
    });
    return makeSession(summary, [
        userMessage('run the tests', minutesAgo(endedAgo + 30)),
        assistantMessage([textBlock('all green')], minutesAgo(endedAgo), 'all green'),
    ]);
}

/** A session with an open tool call (still running). */
function liveSession(id: string): Session {
    const summary = makeSummary({
        id,
        title: `Running ${id}`,
        createdAt: minutesAgo(10),
        updatedAt: minutesAgo(2),
    });
    return makeSession(summary, [
        userMessage('refactor it', minutesAgo(10)),
        assistantMessage([
            toolBlock({ toolId: 'view', label: 'Reading', status: 'running', startedAt: minutesAgo(2) }),
        ], minutesAgo(2)),
    ]);
}

/** A store that records what the hook handed over. */
class RecordingStore implements IAgentExecutionHistoryStore {
    readonly upserts: AgentExecution[][] = [];
    readonly removed: string[][] = [];
    readonly rows = new Map<string, AgentExecution>();
    pruneCalls = 0;
    pruneResult = 0;
    countOverride: number | undefined;
    failOnUpsert = false;

    upsert(rows: readonly AgentExecution[]): number {
        if (this.failOnUpsert) { throw new Error('disk on fire'); }
        this.upserts.push([...rows]);
        for (const row of rows) { this.rows.set(row.executionId, row); }
        return rows.length;
    }

    list(_query?: HistoryQuery): AgentExecution[] {
        return [...this.rows.values()];
    }

    get(id: string): AgentExecution | undefined {
        return this.rows.get(id);
    }

    count(): number {
        return this.countOverride ?? this.rows.size;
    }

    prune(): number {
        this.pruneCalls++;
        return this.pruneResult;
    }

    remove(ids: readonly string[]): number {
        this.removed.push([...ids]);
        let removed = 0;
        for (const id of ids) {
            if (this.rows.delete(id)) { removed++; }
        }
        return removed;
    }

    dispose(): void { /* nothing to release */ }
}

function ingestFor(store: IAgentExecutionHistoryStore, logs: string[] = []): AgentHistoryIngest {
    return new AgentHistoryIngest({
        store,
        summarise: toSummary,
        now: () => new Date(NOW),
        log: (line) => logs.push(line),
        coalesceMs: 0,
    });
}

suite('AgentHistoryIngest â€” terminal-only persistence', () => {
    test('a finished session is written, a running one is not', () => {
        const store = new RecordingStore();
        const ingest = ingestFor(store);
        try {
            ingest.submit([finishedSession('done'), liveSession('busy')]);
            const written = ingest.flush();

            assert.strictEqual(written, 1);
            assert.strictEqual(store.upserts.length, 1);
            assert.deepStrictEqual(store.upserts[0].map((row) => row.executionId), ['done']);
            assert.deepStrictEqual(store.removed, [['busy']], 'a live execution is never persisted');
        } finally {
            ingest.dispose();
        }
    });

    test('the same session submitted twice in one window is ingested once', () => {
        const store = new RecordingStore();
        const ingest = ingestFor(store);
        try {
            ingest.submit([finishedSession('twice')]);
            ingest.submit([finishedSession('twice')]);
            assert.strictEqual(ingest.pendingCount, 1);
            ingest.flush();
            assert.strictEqual(store.upserts.length, 1);
        } finally {
            ingest.dispose();
        }
    });

    test('a terminal row is removed when the same execution is resumed', () => {
        const store = new RecordingStore();
        const ingest = ingestFor(store);
        try {
            ingest.submit([finishedSession('resumed', 60)]);
            ingest.flush();
            assert.strictEqual(store.rows.size, 1);

            // The user answers the finished chat: the execution is live again.
            ingest.submit([liveSession('resumed')]);
            ingest.flush();
            assert.deepStrictEqual(store.removed.at(-1), ['resumed']);
            assert.strictEqual(store.rows.size, 0, 'no finished card for work that is running again');
        } finally {
            ingest.dispose();
        }
    });

    test('the cap is enforced only when the batch pushed past it', () => {
        const store = new RecordingStore();
        store.countOverride = 5;
        const ingest = new AgentHistoryIngest({
            store,
            summarise: toSummary,
            now: () => new Date(NOW),
            maxExecutions: () => 3,
            coalesceMs: 0,
        });
        try {
            ingest.submit([finishedSession('over-cap')]);
            ingest.flush();
            assert.strictEqual(store.pruneCalls, 1);

            store.countOverride = 2;
            ingest.submit([finishedSession('under-cap')]);
            ingest.flush();
            assert.strictEqual(store.pruneCalls, 1, 'a batch under the cap never prunes');
        } finally {
            ingest.dispose();
        }
    });

    test('submit([]) and a session without an id are ignored', () => {
        const store = new RecordingStore();
        const ingest = ingestFor(store);
        try {
            ingest.submit([]);
            ingest.submit([{ id: '' } as Session]);
            assert.strictEqual(ingest.pendingCount, 0);
            assert.strictEqual(ingest.flush(), 0);
        } finally {
            ingest.dispose();
        }
    });

    test('a failing store is logged once and never thrown into the watcher path', () => {
        const logs: string[] = [];
        const store = new RecordingStore();
        store.failOnUpsert = true;
        const ingest = ingestFor(store, logs);
        try {
            ingest.submit([finishedSession('boom')]);
            assert.doesNotThrow(() => ingest.flush());
            assert.strictEqual(logs.filter((line) => line.includes('ingest failed')).length, 1);

            ingest.submit([finishedSession('boom-again')]);
            ingest.flush();
            assert.strictEqual(
                logs.filter((line) => line.includes('ingest failed')).length,
                1,
                'one line, not one per batch'
            );
        } finally {
            ingest.dispose();
        }
    });

    test('a non-finite cap never prunes (a broken setting must not delete history)', () => {
        const store = new RecordingStore();
        store.countOverride = 10;
        const ingest = new AgentHistoryIngest({
            store,
            summarise: toSummary,
            now: () => new Date(NOW),
            maxExecutions: () => Number.NaN,
            coalesceMs: 0,
        });
        try {
            ingest.submit([finishedSession('nan-cap')]);
            ingest.flush();
            assert.strictEqual(store.pruneCalls, 0);
        } finally {
            ingest.dispose();
        }
    });

    test('dispose() drops queued sessions without touching the store', () => {
        const store = new RecordingStore();
        const ingest = ingestFor(store);
        ingest.submit([finishedSession('pending')]);
        ingest.dispose();

        assert.strictEqual(ingest.pendingCount, 0);
        assert.strictEqual(ingest.flush(), 0);
        assert.strictEqual(store.upserts.length, 0);
    });

    test('the master switch stops history writes and drops queued batches', () => {
        const store = new RecordingStore();
        let enabled = false;
        const ingest = new AgentHistoryIngest({
            store,
            summarise: toSummary,
            now: () => new Date(NOW),
            enabled: () => enabled,
            coalesceMs: 0,
        });
        try {
            ingest.submit([finishedSession('disabled')]);
            assert.strictEqual(ingest.pendingCount, 0, 'nothing is queued while disabled');
            assert.strictEqual(ingest.flush(), 0);
            assert.strictEqual(store.upserts.length, 0);

            enabled = true;
            ingest.submit([finishedSession('enabled')]);
            assert.strictEqual(ingest.flush(), 1);

            // A batch queued while enabled must not be written after a disable.
            ingest.submit([finishedSession('flip')]);
            enabled = false;
            assert.strictEqual(ingest.flush(), 0);
            assert.strictEqual(store.rows.has('flip'), false, 'the switch wins over a queued batch');
        } finally {
            ingest.dispose();
        }
    });

    test('the coalescing window is honoured (nothing is written before the timer)', async () => {
        const store = new RecordingStore();
        const ingest = new AgentHistoryIngest({
            store,
            summarise: toSummary,
            now: () => new Date(NOW),
            coalesceMs: 10,
        });
        try {
            ingest.submit([finishedSession('delayed')]);
            assert.strictEqual(store.upserts.length, 0, 'still coalescing');

            await new Promise((resolve) => setTimeout(resolve, HISTORY_COALESCE_MS));
            assert.strictEqual(store.upserts.length, 1, 'the timer flushed the batch');
        } finally {
            ingest.dispose();
        }
    });

    test('a throwing master-switch getter fails open (a broken setting never stops history)', () => {
        const store = new RecordingStore();
        const ingest = new AgentHistoryIngest({
            store,
            summarise: toSummary,
            now: () => new Date(NOW),
            enabled: () => { throw new Error('settings broken'); },
            coalesceMs: 0,
        });
        try {
            ingest.submit([finishedSession('fail-open')]);
            assert.strictEqual(ingest.flush(), 1);
        } finally {
            ingest.dispose();
        }
    });

    test('a prune that removed rows is reported once', () => {
        const logs: string[] = [];
        const store = new RecordingStore();
        store.countOverride = 10;
        store.pruneResult = 4;
        const ingest = new AgentHistoryIngest({
            store,
            summarise: toSummary,
            now: () => new Date(NOW),
            maxExecutions: () => 3,
            log: (line) => logs.push(line),
            coalesceMs: 0,
        });
        try {
            ingest.submit([finishedSession('prune-log')]);
            ingest.flush();
            assert.strictEqual(store.pruneCalls, 1);
            assert.strictEqual(logs.filter((line) => line.includes('pruned 4 execution')).length, 1);
        } finally {
            ingest.dispose();
        }
    });


});

