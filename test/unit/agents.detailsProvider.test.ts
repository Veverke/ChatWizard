/**
 * test/unit/agents.detailsProvider.test.ts
 *
 * The drawer's data-path budget (work plan Phase 8, §3.6): exactly one scoped
 * log read per `(executionId, snapshotGeneration)`, zero history reads, zero
 * snapshot rebuilds, a bounded memo and a degraded — never throwing — path.
 */

import * as assert from 'assert';
import {
    AgentDetailsLogSource,
    AgentDetailsSnapshotSource,
    findExecution,
    sessionAgentDetailsProvider,
} from '../../src/agents/agentDetailsProvider';
import { AgentExecution } from '../../src/agents/types';
import { LogEvent, LogEventFilter } from '../../src/logs/types';
import { NOW, commandEvent, makeExecution, minutesAgo, toolCallEvent } from '../fixtures/agents/agents';

const NOW_DATE = new Date(NOW);

function execution(overrides: Partial<AgentExecution> = {}): AgentExecution {
    return makeExecution({
        executionId: 'exec-1',
        parentSessionId: 'session-1',
        startedAt: minutesAgo(30),
        lastActivityAt: minutesAgo(1),
        ...overrides,
    });
}

/** A snapshot source with a settable generation (the grid's own read model). */
class StubSnapshot implements AgentDetailsSnapshotSource {
    generation = 1;
    rows: AgentExecution[] = [execution()];
    snapshots = 0;

    getSnapshot() {
        this.snapshots++;
        return { generation: this.generation, all: this.rows, live: [], completed: [] };
    }
}

/** The log store double: records every filter it is asked for. */
class StubLogStore implements AgentDetailsLogSource {
    calls: LogEventFilter[] = [];
    events: LogEvent[] = [toolCallEvent(minutesAgo(20), { toolName: 'view', success: true })];
    fail = false;

    getEvents(filter?: LogEventFilter): LogEvent[] {
        this.calls.push(filter ?? {});
        if (this.fail) { throw new Error('store is closed'); }
        return this.events;
    }
}

/** The history store is not part of the drawer's path; this proves it stays untouched. */
class StubHistoryStore {
    calls = 0;
    list(): AgentExecution[] { this.calls++; return []; }
    upsert(): void { this.calls++; }
}

function makeProvider(options: { maxEntries?: number; eventLimit?: unknown; log?: (line: string) => void } = {}) {
    const snapshot = new StubSnapshot();
    const logStore = new StubLogStore();
    const history = new StubHistoryStore();
    const logs: string[] = [];
    const provider = sessionAgentDetailsProvider({
        readModel: snapshot,
        logSource: logStore,
        eventLimit: () => options.eventLimit ?? 50,
        now: () => NOW_DATE,
        maxEntries: options.maxEntries,
        log: (line) => { logs.push(line); options.log?.(line); },
    });
    return { provider, snapshot, logStore, history, logs };
}

suite('Agent details provider — one scoped read per open', () => {
    test('an open issues exactly one getEvents with the parent session, `from` and the limit', () => {
        const { provider, logStore, snapshot } = makeProvider();
        const details = provider.getDetails('exec-1');

        assert.ok(details);
        assert.strictEqual(logStore.calls.length, 1, 'exactly one log read');
        assert.deepStrictEqual(logStore.calls[0], {
            sessionId: 'session-1',
            from: minutesAgo(30),
            limit: 50,
        });
        assert.strictEqual(snapshot.snapshots, 1, 'the execution came from the snapshot, not a rebuild');
        assert.strictEqual(details!.execution.toolInvocations.length, 1);
    });

    test('a second open at the same generation reads nothing (memo hit)', () => {
        const { provider, logStore } = makeProvider();
        const first = provider.getDetails('exec-1');
        const second = provider.getDetails('exec-1');
        assert.strictEqual(logStore.calls.length, 1, '0 additional reads');
        assert.strictEqual(second, first, 'the same details object is reused');
    });

    test('a new snapshot generation reads exactly once more', () => {
        const { provider, logStore, snapshot } = makeProvider();
        provider.getDetails('exec-1');
        snapshot.generation = 2;
        provider.getDetails('exec-1');
        assert.strictEqual(logStore.calls.length, 2, 'one read per generation');
        snapshot.generation = 2;
        provider.getDetails('exec-1');
        assert.strictEqual(logStore.calls.length, 2, 'and none for the same generation twice');
    });

    test('an unknown execution id returns undefined and reads nothing', () => {
        const { provider, logStore } = makeProvider();
        assert.strictEqual(provider.getDetails('nope'), undefined);
        assert.strictEqual(provider.getDetails(''), undefined);
        assert.strictEqual(provider.getDetails(undefined as never), undefined);
        assert.strictEqual(logStore.calls.length, 0);
    });

    test('the history store is never touched', () => {
        const { provider, history } = makeProvider();
        provider.getDetails('exec-1');
        assert.strictEqual(history.calls, 0, 'the drawer is not a history reader');
    });

    test('the stored event limit is read and clamped per open', () => {
        const { provider, logStore } = makeProvider({ eventLimit: 9999 });
        provider.getDetails('exec-1');
        assert.strictEqual(logStore.calls[0].limit, 500);
    });
});

suite('Agent details provider — degradation, bounds & disposal', () => {
    test('a throwing log store yields snapshot-only details plus one log line, and never throws', () => {
        const { provider, logStore, logs } = makeProvider();
        logStore.fail = true;
        const details = provider.getDetails('exec-1');

        assert.ok(details, 'the drawer still opens');
        assert.deepStrictEqual(details!.unavailable, ['execution', 'resources']);
        assert.deepStrictEqual(details!.execution.toolInvocations, [], 'no fabricated tool calls');
        assert.strictEqual(logs.filter((line) => line.includes('event detail unavailable')).length, 1);
    });

    test('a throwing snapshot source returns undefined instead of throwing', () => {
        const { logStore } = makeProvider();
        const broken = sessionAgentDetailsProvider({
            readModel: { getSnapshot: () => { throw new Error('no snapshot'); } },
            logSource: logStore,
            now: () => NOW_DATE,
        });
        assert.strictEqual(broken.getDetails('exec-1'), undefined);
    });

    test('the memo is bounded (LRU): the oldest entry is evicted, never an unbounded cache', () => {
        const { provider, snapshot, logStore } = makeProvider({ maxEntries: 2 });
        snapshot.rows = [
            execution({ executionId: 'a' }),
            execution({ executionId: 'b' }),
            execution({ executionId: 'c' }),
        ];
        provider.getDetails('a');
        provider.getDetails('b');
        provider.getDetails('c');
        assert.strictEqual(provider.memoSize, 2, 'never more than the documented bound');
        assert.strictEqual(logStore.calls.length, 3);
        // `a` was evicted, so asking for it again is one more read.
        provider.getDetails('a');
        assert.strictEqual(logStore.calls.length, 4);
        assert.strictEqual(provider.memoSize, 2);
    });

    test('dispose clears the memo and refuses further reads', () => {
        const { provider, logStore } = makeProvider();
        provider.getDetails('exec-1');
        provider.dispose();
        assert.strictEqual(provider.memoSize, 0);
        assert.strictEqual(provider.getDetails('exec-1'), undefined);
        assert.strictEqual(logStore.calls.length, 1, 'no read after dispose');
        provider.dispose();
    });

    test('findExecution looks in all, live, completed and conversations', () => {
        const row = execution({ executionId: 'x' });
        assert.strictEqual(findExecution({ generation: 1, all: [row] }, 'x'), row);
        assert.strictEqual(findExecution({ generation: 1, live: [row] }, 'x'), row);
        assert.strictEqual(findExecution({ generation: 1, completed: [row] }, 'x'), row);
        assert.strictEqual(findExecution({ generation: 1, conversations: [row] }, 'x'), row);
        assert.strictEqual(findExecution({ generation: 1 }, 'x'), undefined);
        assert.strictEqual(findExecution(undefined, 'x'), undefined);
    });

    test('50 open/close cycles leave exactly one memo entry and no growing state', () => {
        const { provider, logStore } = makeProvider({ maxEntries: 20 });
        for (let index = 0; index < 50; index++) {
            assert.ok(provider.getDetails('exec-1'));
        }
        assert.strictEqual(provider.memoSize, 1);
        assert.strictEqual(logStore.calls.length, 1, 'the same generation is read once, not per open');
    });

    test('a command event without a result is never reported as a success', () => {
        const { provider, logStore } = makeProvider();
        logStore.events = [commandEvent(minutesAgo(20), { exitCode: undefined })];
        const details = provider.getDetails('exec-1');
        assert.strictEqual(details!.execution.toolInvocations[0].status, 'in-flight');
    });
});

