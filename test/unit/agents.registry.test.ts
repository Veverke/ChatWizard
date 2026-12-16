/**
 * test/unit/agents.registry.test.ts
 *
 * Phase 3 â€” the read-model: consumer-gated collection, coalescing with one
 * follow-up, stale-result rejection, source failure isolation, and the merge
 * precedence between live observations and history rows.
 */

import * as assert from 'assert';
import { applyFilter } from '../../src/agents/agentFilterEngine';
import { AgentRegistry, DEFAULT_REGISTRY_COALESCE_MS } from '../../src/agents/agentRegistry';
import { AgentSource, AgentSourceCollectContext, AgentSourceResult } from '../../src/agents/sources/agentSource';
import { AgentStatusThresholds } from '../../src/agents/agentStatusClassifier';
import { AgentExecution } from '../../src/agents/types';
import { NOW, minutesAgo } from '../fixtures/agents/agents';

/** A complete execution, so the tests state only what they care about. */
function execution(overrides: Partial<AgentExecution> & { executionId: string }): AgentExecution {
    return {
        agentId: 'source:copilot',
        attempt: 1,
        agentKind: 'primary',
        evidenceGrade: 'observed',
        admissionBasis: 'work-evidence',
        parentSessionId: overrides.executionId,
        source: 'copilot',
        goal: `Goal ${overrides.executionId}`,
        startedAt: minutesAgo(30),
        status: 'running',
        statusBasis: 'activity-recency',
        statusConfidence: 'low',
        progress: { percent: null, basis: 'unknown', confidence: 'low' },
        tokens: { input: 1_000, output: 500, total: 1_500, level: 'green', estimated: true },
        outcome: { kind: 'unknown', basis: 'none', confidence: 'low' },
        isDemo: false,
        activity: [],
        ...overrides,
    };
}

/** A source whose result and timing the test controls. */
class StubSource implements AgentSource {
    readonly id: string;
    calls = 0;
    result: AgentSourceResult = { live: [], completed: [] };
    gate: Promise<void> | undefined;
    fail = false;
    thresholdsSeen: AgentStatusThresholds[] = [];
    disposeHandler?: () => void;

    constructor(id = 'stub') {
        this.id = id;
    }

    async collect(context: AgentSourceCollectContext): Promise<AgentSourceResult> {
        this.calls++;
        this.thresholdsSeen.push({ ...context.thresholds });
        if (this.gate) { await this.gate; }
        if (this.fail) { throw new Error(`${this.id} failed`); }
        return this.result;
    }

    dispose(): void {
        this.disposeHandler?.();
    }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve: () => void = () => undefined;
    const promise = new Promise<void>((done) => { resolve = done; });
    return { promise, resolve };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
    const startedAt = Date.now();
    while (!predicate()) {
        if (Date.now() - startedAt > timeoutMs) { throw new Error('condition timed out'); }
        await sleep(5);
    }
}

function makeRegistry(
    sources: AgentSource[],
    options: { coalesceMs?: number; isEnabled?: () => boolean; enabled?: boolean } = {}
): { registry: AgentRegistry; logs: string[] } {
    const logs: string[] = [];
    const registry = new AgentRegistry({
        sources,
        now: () => new Date(NOW),
        coalesceMs: options.coalesceMs ?? 0,
        isEnabled: options.isEnabled ?? (() => options.enabled ?? true),
        log: (line) => logs.push(line),
    });
    return { registry, logs };
}


suite('AgentRegistry â€” collection is consumer-gated', () => {
    test('does not collect while nobody is listening', async () => {
        const source = new StubSource();
        const { registry } = makeRegistry([source]);
        try {
            registry.requestRefresh('index');
            await sleep(30);
            assert.strictEqual(source.calls, 0);
            assert.strictEqual(registry.getSnapshot().generation, 0);
            assert.strictEqual(registry.consumerCount, 0);
        } finally {
            registry.dispose();
        }
    });

    test('the first consumer starts the first collect and every publish notifies once', async () => {
        const source = new StubSource();
        source.result = { live: [execution({ executionId: 'a' })], completed: [] };
        const { registry } = makeRegistry([source]);
        let changes = 0;
        const subscription = registry.onDidChange(() => changes++);
        try {
            await waitFor(() => registry.getSnapshot().generation === 1);
            assert.strictEqual(source.calls, 1);
            assert.strictEqual(changes, 1);

            await registry.refresh();
            assert.strictEqual(changes, 2, 'one notification per published snapshot');
            assert.strictEqual(registry.getSnapshot().all.length, 1);
        } finally {
            subscription.dispose();
            registry.dispose();
        }
    });

    test('an explicit refresh collects without a subscriber (the caller is the consumer)', async () => {
        const source = new StubSource();
        source.result = { live: [execution({ executionId: 'manual' })], completed: [] };
        const { registry } = makeRegistry([source]);
        try {
            const snapshot = await registry.refresh('manual');
            assert.strictEqual(source.calls, 1);
            assert.strictEqual(snapshot.generation, 1);
            assert.strictEqual(snapshot.all.length, 1);
        } finally {
            registry.dispose();
        }
    });

    test('the snapshot carries the conversations the admission rule rejected', async () => {
        const source = new StubSource();
        source.result = { live: [], completed: [], excludedConversations: 14 };
        const { registry } = makeRegistry([source]);
        try {
            const snapshot = await registry.refresh('manual');

            assert.strictEqual(snapshot.excludedConversations, 14, 'the Live empty state quotes this number');
            assert.strictEqual(snapshot.all.length, 0);
        } finally {
            registry.dispose();
        }
    });

    test('two sources reporting conversations are summed, and zero is the default', async () => {
        const first = new StubSource('first');
        first.result = { live: [], completed: [], excludedConversations: 3 };
        const second = new StubSource('second');
        second.result = { live: [], completed: [], excludedConversations: 11 };
        const quiet = new StubSource('quiet');
        const { registry } = makeRegistry([first, second, quiet]);
        try {
            const snapshot = await registry.refresh('manual');

            assert.strictEqual(snapshot.excludedConversations, 14);
        } finally {
            registry.dispose();
        }
    });

    test('a disabled master switch publishes an empty snapshot without querying a source', async () => {
        const source = new StubSource();
        source.result = { live: [execution({ executionId: 'never' })], completed: [] };
        const { registry } = makeRegistry([source], { enabled: false });
        try {
            const snapshot = await registry.refresh();
            assert.strictEqual(source.calls, 0);
            assert.deepStrictEqual(snapshot.all, []);
            assert.deepStrictEqual(snapshot.failures, []);
            assert.strictEqual(snapshot.generation, 1, 'an honest empty snapshot is still published');
        } finally {
            registry.dispose();
        }
    });
});


suite('AgentRegistry â€” coalescing, follow-ups and staleness', () => {
    test('two demands inside one window share a single collect', async () => {
        const source = new StubSource();
        const { registry } = makeRegistry([source], { coalesceMs: 15 });
        try {
            const first = registry.refresh('a');
            const second = registry.refresh('b');
            const [firstSnapshot, secondSnapshot] = await Promise.all([first, second]);
            assert.strictEqual(source.calls, 1, 'one collect for the coalesced window');
            assert.strictEqual(firstSnapshot.generation, 1);
            assert.strictEqual(secondSnapshot.generation, 1, 'both demands see the same snapshot');
        } finally {
            registry.dispose();
        }
    });

    test('a demand during an in-flight collect schedules exactly one follow-up', async () => {
        const source = new StubSource();
        const gate = deferred();
        source.gate = gate.promise;
        const { registry } = makeRegistry([source]);
        try {
            const first = registry.refresh('first');
            await waitFor(() => source.calls === 1);

            const second = registry.refresh('second');
            const third = registry.refresh('third');
            gate.resolve();

            const firstSnapshot = await first;
            await waitFor(() => source.calls === 2);
            const [secondSnapshot, thirdSnapshot] = await Promise.all([second, third]);

            assert.strictEqual(source.calls, 2, 'exactly one follow-up, not one per demand');
            assert.strictEqual(firstSnapshot.generation, 1);
            assert.strictEqual(secondSnapshot.generation, 2);
            assert.strictEqual(thirdSnapshot.generation, 2);
        } finally {
            registry.dispose();
        }
    });

    test('a result that settles after dispose is discarded', async () => {
        const source = new StubSource();
        const gate = deferred();
        source.gate = gate.promise;
        source.result = { live: [execution({ executionId: 'late' })], completed: [] };
        const { registry } = makeRegistry([source]);
        const demand = registry.refresh();
        await waitFor(() => source.calls === 1);

        registry.dispose();
        const resolved = await demand;
        gate.resolve();
        await sleep(25);

        assert.strictEqual(resolved.generation, 0);
        assert.strictEqual(registry.getSnapshot().generation, 0, 'nothing was published after dispose');
        assert.deepStrictEqual(registry.getSnapshot().all, []);
    });

    test('the coalescing default is documented and positive', () => {
        assert.ok(DEFAULT_REGISTRY_COALESCE_MS > 0 && DEFAULT_REGISTRY_COALESCE_MS <= 2000);
    });
});

suite('AgentRegistry â€” failure isolation', () => {
    test('a throwing source is excluded and logged once; the healthy source still publishes', async () => {
        const broken = new StubSource('broken');
        broken.fail = true;
        const healthy = new StubSource('healthy');
        healthy.result = { live: [execution({ executionId: 'kept' })], completed: [] };
        const { registry, logs } = makeRegistry([broken, healthy]);
        try {
            await registry.refresh();
            const snapshot = registry.getSnapshot();
            assert.deepStrictEqual(snapshot.all.map((row) => row.executionId), ['kept']);
            assert.deepStrictEqual(snapshot.failures, [{ sourceId: 'broken', message: 'broken failed' }]);

            await registry.refresh();
            assert.strictEqual(logs.filter((line) => line.includes('broken failed')).length, 1);
            assert.strictEqual(registry.getSnapshot().failures.length, 1, 'still reported, not re-logged');
        } finally {
            registry.dispose();
        }
    });
});


suite('AgentRegistry â€” merge precedence (live observations vs history)', () => {
    test('when both sides are terminal the history row wins', async () => {
        const source = new StubSource();
        source.result = {
            live: [execution({
                executionId: 'both-terminal',
                status: 'completed',
                endedAt: minutesAgo(5),
                outcome: { kind: 'unknown', basis: 'none', confidence: 'low' },
            })],
            completed: [execution({
                executionId: 'both-terminal',
                status: 'completed',
                endedAt: minutesAgo(5),
                outcome: { kind: 'succeeded', basis: 'terminal-record', confidence: 'high' },
            })],
        };
        const { registry } = makeRegistry([source]);
        try {
            const snapshot = await registry.refresh();
            assert.strictEqual(snapshot.all.length, 1);
            assert.strictEqual(snapshot.live.length, 0, 'history owns the terminal card');
            assert.strictEqual(snapshot.completed.length, 1);
            assert.strictEqual(snapshot.all[0].outcome.kind, 'succeeded');
        } finally {
            registry.dispose();
        }
    });

    test('a resumed run beats a stale finished row', async () => {
        const source = new StubSource();
        source.result = {
            live: [execution({ executionId: 'resumed', status: 'running' })],
            completed: [execution({
                executionId: 'resumed',
                status: 'completed',
                endedAt: minutesAgo(60),
                outcome: { kind: 'partial', basis: 'final-message', confidence: 'low' },
            })],
        };
        const { registry } = makeRegistry([source]);
        try {
            const snapshot = await registry.refresh();
            assert.strictEqual(snapshot.all.length, 1);
            assert.strictEqual(snapshot.all[0].status, 'running', 'the open observation wins');
            assert.strictEqual(snapshot.live.length, 1);
            assert.strictEqual(snapshot.completed.length, 0, 'Completed must not keep a resumed card');
        } finally {
            registry.dispose();
        }
    });

    test('a just-finished run appears in exactly one card, owned by Completed', async () => {
        const source = new StubSource();
        source.result = {
            live: [execution({ executionId: 'just-finished', status: 'completed', endedAt: minutesAgo(1) })],
            completed: [],
        };
        const { registry } = makeRegistry([source]);
        try {
            const snapshot = await registry.refresh();
            assert.strictEqual(snapshot.all.length, 1);
            assert.strictEqual(snapshot.completed.length, 1, 'finished work belongs to Completed even before the write');
            assert.strictEqual(snapshot.live.length, 0, 'a terminal observation is not a live execution');

            const completedScope = applyFilter(snapshot.all, { mode: 'completed' });
            const liveScope = applyFilter(snapshot.all, { mode: 'live' });
            assert.strictEqual(completedScope.length, 1);
            assert.strictEqual(liveScope.length, 0, 'a completed execution is never counted as live');
        } finally {
            registry.dispose();
        }
    });

    test('the same execution reported by two sources is one card; the first observation wins', async () => {
        const first = new StubSource('first');
        first.result = { live: [execution({ executionId: 'dup', status: 'running' })], completed: [] };
        const second = new StubSource('second');
        second.result = { live: [execution({ executionId: 'dup', status: 'waiting-input' })], completed: [] };
        const { registry } = makeRegistry([first, second]);
        try {
            const snapshot = await registry.refresh();
            assert.strictEqual(snapshot.all.length, 1);
            assert.strictEqual(snapshot.all[0].status, 'running');
        } finally {
            registry.dispose();
        }
    });

    test('a finished chat whose conclusion produced no log event is still Completed', async () => {
        // Regression guard (found by the Phase 3 E2E): a clean final assistant
        // message emits no LogEvent, so the live adapter cannot see the end â€”
        // the history row, written by the ingest path that has the messages,
        // must win over that "running" observation.
        const source = new StubSource();
        source.result = {
            live: [execution({ executionId: 'quiet-finish', status: 'running', lastActivityAt: minutesAgo(60) })],
            completed: [execution({
                executionId: 'quiet-finish',
                status: 'completed',
                endedAt: minutesAgo(60),
                outcome: { kind: 'partial', basis: 'final-message', confidence: 'low' },
            })],
        };
        const { registry } = makeRegistry([source]);
        try {
            const snapshot = await registry.refresh();
            assert.strictEqual(snapshot.all.length, 1);
            assert.strictEqual(snapshot.all[0].status, 'completed');
            assert.strictEqual(applyFilter(snapshot.all, { mode: 'live' }).length, 0);
            assert.strictEqual(applyFilter(snapshot.all, { mode: 'completed' }).length, 1);
        } finally {
            registry.dispose();
        }
    });
});


suite('AgentRegistry â€” read-model breadth', () => {
    test('demo and real sources together never leak isDemo into real executions', async () => {
        const real = new StubSource('real');
        real.result = { live: [execution({ executionId: 'real-1', isDemo: false })], completed: [] };
        const demo = new StubSource('demo');
        demo.result = {
            live: [execution({ executionId: 'demo-1', isDemo: true })],
            completed: [execution({ executionId: 'demo-2', isDemo: true, status: 'completed', endedAt: minutesAgo(10) })],
        };
        const { registry } = makeRegistry([real, demo]);
        try {
            const snapshot = await registry.refresh();
            assert.strictEqual(snapshot.all.length, 3);
            const realRows = snapshot.all.filter((row) => row.executionId.startsWith('real-'));
            const demoRows = snapshot.all.filter((row) => row.executionId.startsWith('demo-'));
            assert.ok(realRows.every((row) => row.isDemo === false));
            assert.ok(demoRows.every((row) => row.isDemo === true));
        } finally {
            registry.dispose();
        }
    });

    test('mode aggregates and facets are computed once per publish, and reading them queries nothing', async () => {
        const source = new StubSource();
        source.result = {
            live: [execution({ executionId: 'failed-live', status: 'failed', endedAt: minutesAgo(10) })],
            completed: [execution({
                executionId: 'done',
                status: 'completed',
                endedAt: minutesAgo(20),
                outcome: { kind: 'succeeded', basis: 'terminal-record', confidence: 'high' },
            })],
        };
        const { registry } = makeRegistry([source]);
        try {
            const snapshot = await registry.refresh();
            assert.strictEqual(snapshot.summaryByMode.live.problemCount, 1);
            assert.strictEqual(snapshot.summaryByMode.live.total, 1);
            // Both rows are terminal: the failure stays in Live until acknowledged
            // *and* is finished work, so Completed contains both.
            assert.strictEqual(snapshot.summaryByMode.completed.total, 2);
            assert.strictEqual(snapshot.summaryByMode.all.total, 2);
            assert.ok(snapshot.facets.statuses.some((facet) => facet.value === 'failed'));
            assert.ok(snapshot.facets.statuses.some((facet) => facet.value === 'completed'));

            const callsAfterCollect = source.calls;
            applyFilter(snapshot.all, { mode: 'completed' });
            applyFilter(snapshot.all, { mode: 'all', statuses: ['failed'] });
            assert.strictEqual(source.calls, callsAfterCollect, 'a mode switch never re-queries a source');
        } finally {
            registry.dispose();
        }
    });
});



suite('AgentRegistry — multi-source observations', () => {
    test('an open observation from one source outranks a terminal duplicate from another', async () => {
        const terminal = new StubSource('terminal');
        terminal.result = {
            live: [execution({ executionId: 'shared', status: 'completed', endedAt: minutesAgo(10) })],
            completed: [],
        };
        const open = new StubSource('open');
        open.result = { live: [execution({ executionId: 'shared', status: 'running' })], completed: [] };
        const { registry } = makeRegistry([terminal, open]);
        try {
            const snapshot = await registry.refresh();
            assert.strictEqual(snapshot.all.length, 1);
            assert.strictEqual(snapshot.all[0].status, 'running', 'the open observation is the newer truth');
        } finally {
            registry.dispose();
        }
    });
});

suite('AgentRegistry — defensive paths', () => {
    test('a throwing clock still produces a snapshot', async () => {
        const source = new StubSource();
        source.result = { live: [execution({ executionId: 'clock' })], completed: [] };
        const registry = new AgentRegistry({
            sources: [source],
            now: () => { throw new Error('clock broken'); },
            coalesceMs: 0,
        });
        try {
            const snapshot = await registry.refresh();
            assert.strictEqual(snapshot.generation, 1);
            assert.strictEqual(snapshot.all.length, 1);
            assert.ok(!Number.isNaN(Date.parse(snapshot.generatedAt)));
        } finally {
            registry.dispose();
        }
    });

    test('a clock whose serialisation throws is logged once and keeps the last snapshot', async () => {
        const source = new StubSource();
        const brokenClock = { toISOString: () => { throw new Error('bad clock'); } } as unknown as Date;
        const logs: string[] = [];
        const registry = new AgentRegistry({
            sources: [source],
            now: () => brokenClock,
            coalesceMs: 0,
            log: (line) => logs.push(line),
        });
        try {
            await registry.refresh();
            assert.strictEqual(registry.getSnapshot().generation, 0, 'no half-built snapshot is published');
            assert.strictEqual(logs.filter((line) => line.includes('bad clock')).length, 1);
        } finally {
            registry.dispose();
        }
    });

    test('throwing thresholds fall back to the documented defaults', async () => {
        const source = new StubSource();
        const registry = new AgentRegistry({
            sources: [source],
            getThresholds: () => { throw new Error('settings broken'); },
            coalesceMs: 0,
        });
        try {
            await registry.refresh();
            assert.deepStrictEqual(source.thresholdsSeen[0], { activityWindowMinutes: 120, stuckAfterMinutes: 10 });
        } finally {
            registry.dispose();
        }
    });

    test('a throwing master switch fails open', async () => {
        const source = new StubSource();
        const registry = new AgentRegistry({
            sources: [source],
            isEnabled: () => { throw new Error('settings broken'); },
            coalesceMs: 0,
        });
        try {
            await registry.refresh();
            assert.strictEqual(source.calls, 1, 'a broken setting read must not disable the dashboard');
        } finally {
            registry.dispose();
        }
    });

    test('requestRefresh schedules once a consumer is attached', async () => {
        const source = new StubSource();
        const { registry } = makeRegistry([source], { coalesceMs: 5 });
        let changes = 0;
        const subscription = registry.onDidChange(() => changes++);
        try {
            await waitFor(() => registry.getSnapshot().generation === 1);
            registry.requestRefresh('index');
            await waitFor(() => registry.getSnapshot().generation === 2);
            assert.strictEqual(changes, 2);
        } finally {
            subscription.dispose();
            registry.dispose();
        }
    });

    test('dispose clears a pending coalescing timer and resolves the demand', async () => {
        const source = new StubSource();
        source.result = { live: [execution({ executionId: 'never-published' })], completed: [] };
        const { registry } = makeRegistry([source], { coalesceMs: 100 });
        const demand = registry.refresh();
        registry.dispose();
        const snapshot = await demand;
        await sleep(150);
        assert.strictEqual(source.calls, 0, 'the timer never fired');
        assert.strictEqual(snapshot.generation, 0);
    });

    test('a source that throws on dispose cannot break shutdown, and a throwing listener cannot break publishing', async () => {
        const source = new StubSource();
        source.disposeHandler = () => { throw new Error('cannot release'); };
        source.result = { live: [execution({ executionId: 'published' })], completed: [] };
        const { registry } = makeRegistry([source]);
        let secondListenerCalls = 0;
        registry.onDidChange(() => { throw new Error('bad consumer'); });
        registry.onDidChange(() => secondListenerCalls++);
        try {
            await waitFor(() => registry.getSnapshot().generation === 1);
            assert.strictEqual(secondListenerCalls, 1, 'a broken consumer does not stop the next one');
        } finally {
            assert.doesNotThrow(() => registry.dispose());
        }
    });
});

