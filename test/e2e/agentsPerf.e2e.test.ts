/**
 * test/e2e/agentsPerf.e2e.test.ts
 *
 * Phase 9 — the budgets and workflows the plan names (§3.6, §10.4):
 *
 *  - **Budget: live snapshot** — 200 executions / 5 000 events through the real
 *    `SessionAgentSource` (one `getEvents` per collect).
 *  - **Budget: completed snapshot** — 500 history rows, **zero** log reads.
 *  - **Budget: render + payload** — 500 cards, the 200-card postMessage payload.
 *  - **Budget: drawer** — one scoped read with 50 invocations, ≤ 100 KB payload,
 *    a second open at the same generation costs nothing.
 *  - **Workflow: live burst** — 100 index demands coalesce into ≤ 2 collects.
 *  - **Workflow: drawer × tick × modes** — 50 open/close cycles interleaved with
 *    ticks and mode switches: reads equal the opens that missed the memo, the
 *    memo stays at its bound, and the final state is correct.
 *  - **Leak guards** — hidden = 0 work; dispose leaves no timer/listener/memo.
 *  - **Virtualisation** — the 500-card cost is measured and printed, so §9's
 *    "needed or not" decision is a number, not an opinion.
 *
 * Measured values are logged (`[agents-perf]`) and asserted against generous
 * CI ceilings, exactly like `agentObservatory.e2e.test.ts`'s §3.6 guard.
 */

import * as assert from 'assert';
import { performance } from 'perf_hooks';
import { AgentDashboardView, AgentDashboardReadModel } from '../../src/agents/agentDashboardView';
import { renderGrid } from '../../src/agents/agentCardRenderer';
import { sessionAgentDetailsProvider } from '../../src/agents/agentDetailsProvider';
import { renderAgentDrawer } from '../../src/agents/agentDetailsRenderer';
import { initialAgentDrawerState, openDrawer } from '../../src/agents/agentDrawerState';
import { InMemoryAgentExecutionHistoryStore } from '../../src/agents/agentExecutionHistoryStore';
import { applyLiveStatusUpdates, buildAgentTickFrame, cardTickSignature } from '../../src/agents/agentLiveTick';
import { AgentRegistry, buildAgentSnapshot, AgentRegistrySnapshot } from '../../src/agents/agentRegistry';
import { AgentTickScheduler, AgentTickTimer } from '../../src/agents/agentTickScheduler';
import { SessionAgentSource } from '../../src/agents/sources/sessionAgentSource';
import { summarise } from '../../src/agents/agentSummaryModel';
import { applyFilter } from '../../src/agents/agentFilterEngine';
import { LogEvent } from '../../src/logs/types';
import { AgentExecution } from '../../src/agents/types';
import {
    NOW,
    executionBatch,
    makeExecution,
    minutesAgo,
    perfSet,
} from '../fixtures/agents/agents';

const NOW_DATE = new Date(NOW);

/** A p95 over `runs` samples, first run discarded as warm-up. */
function p95Of(runs: number, work: () => void): { p95: number; worst: number; average: number } {
    work();
    const samples: number[] = [];
    for (let run = 0; run < runs; run++) {
        const started = performance.now();
        work();
        samples.push(performance.now() - started);
    }
    samples.sort((a, b) => a - b);
    return {
        p95: samples[Math.max(0, Math.floor(samples.length * 0.95) - 1)],
        worst: samples[samples.length - 1],
        average: samples.reduce((sum, value) => sum + value, 0) / samples.length,
    };
}

function report(label: string, measured: { p95: number; worst: number; average: number }): void {
    console.log(`[agents-perf] ${label}: p95 ${measured.p95.toFixed(1)} ms, `
        + `avg ${measured.average.toFixed(1)} ms, worst ${measured.worst.toFixed(1)} ms`);
}

/** A terminal row for the history store (500 of them). */
function completedRows(count: number): AgentExecution[] {
    return Array.from({ length: count }, (_value, index) => makeExecution({
        executionId: `done-${index + 1}`,
        parentSessionId: `done-session-${index + 1}`,
        goal: `Completed task ${index + 1}`,
        startedAt: minutesAgo(600 + index),
        lastActivityAt: minutesAgo(500 + index),
        endedAt: minutesAgo(500 + index),
        status: 'completed',
        statusBasis: 'activity-recency',
        outcome: { kind: 'partial', basis: 'final-message', confidence: 'low', summary: `Finished ${index + 1}` },
    }));
}

function snapshotOf(executions: AgentExecution[], generation = 1): AgentRegistrySnapshot {
    return buildAgentSnapshot({ live: [], completed: [], all: executions }, NOW, generation, []);
}

class CountingReadModel implements AgentDashboardReadModel {
    snapshot: AgentRegistrySnapshot;
    refreshes: string[] = [];
    snapshots = 0;
    readonly listeners = new Set<() => void>();

    constructor(snapshot: AgentRegistrySnapshot) {
        this.snapshot = snapshot;
    }

    getSnapshot(): AgentRegistrySnapshot {
        this.snapshots++;
        return this.snapshot;
    }

    onDidChange(listener: () => void): { dispose(): void } {
        this.listeners.add(listener);
        return { dispose: () => { this.listeners.delete(listener); } };
    }

    refresh(reason = 'manual'): Promise<AgentRegistrySnapshot> {
        this.refreshes.push(reason);
        return Promise.resolve(this.snapshot);
    }
}

/* ── Budget: live snapshot ────────────────────────────────────────────────── */

suite('Agents perf — live snapshot build', () => {
    test('200 executions / 5 000 events stay inside the §3.6 budget', () => {
        const inputs = perfSet();
        const events = inputs.flatMap((input) => input.events ?? []);
        assert.strictEqual(events.length, 5_000, 'the fixture is the documented corpus');
        let eventReads = 0;
        const source = new SessionAgentSource({
            getSummaries: () => inputs.map((input) => input.summary),
            getEvents: () => {
                eventReads++;
                return events;
            },
            getActiveLiveSessions: () => [],
            history: new InMemoryAgentExecutionHistoryStore(),
            getConfig: () => ({
                enabled: true,
                activityWindowMinutes: 60 * 24 * 365,
                stuckAfterMinutes: 10,
                completedLimit: 0,
            }),
            now: () => NOW_DATE,
        });

        let collected = 0;
        const measured = p95Of(10, () => {
            const result = source.collect({
                now: NOW_DATE,
                thresholds: { activityWindowMinutes: 60 * 24 * 365, stuckAfterMinutes: 10 },
            });
            collected = result.live.length;
        });
        report('live snapshot (200 executions / 5000 events)', measured);
        assert.ok(collected > 0, 'the collect produced cards');
        assert.strictEqual(eventReads, 1 + 10, 'exactly one log read per collect');
        // Budget: ≤ 50 ms p95 / ≤ 150 ms worst; the CI ceiling is generous.
        assert.ok(measured.p95 <= 150, `p95 ${measured.p95.toFixed(1)} ms exceeds the CI ceiling`);
        assert.ok(measured.worst <= 600, `worst ${measured.worst.toFixed(1)} ms exceeds the CI ceiling`);
    });
});

/* ── Budget: completed snapshot ───────────────────────────────────────────── */

suite('Agents perf — completed snapshot build', () => {
    test('500 history rows cost a range read, never a log scan', () => {
        const history = new InMemoryAgentExecutionHistoryStore();
        history.upsert(completedRows(500));
        let logReads = 0;
        let listCalls = 0;
        const source = new SessionAgentSource({
            getSummaries: () => [],
            getEvents: () => {
                logReads++;
                return [];
            },
            getActiveLiveSessions: () => [],
            history: {
                upsert: (rows) => history.upsert(rows),
                list: (query) => { listCalls++; return history.list(query); },
                remove: (id) => history.remove(id),
                prune: () => history.prune(),
                count: () => history.count(),
                get: (id) => history.get(id),
                dispose: () => undefined,
            },
            getConfig: () => ({
                enabled: true,
                activityWindowMinutes: 120,
                stuckAfterMinutes: 10,
                completedLimit: 500,
            }),
            now: () => NOW_DATE,
        });

        let rows = 0;
        const measured = p95Of(10, () => {
            const result = source.collect({
                now: NOW_DATE,
                thresholds: { activityWindowMinutes: 120, stuckAfterMinutes: 10 },
            });
            rows = result.completed.length;
        });
        report('completed snapshot (500 history rows)', measured);
        assert.strictEqual(rows, 500, 'the whole completed limit is served');
        assert.strictEqual(logReads, 0, '0 log queries for a completed-only collect');
        assert.strictEqual(listCalls, 1 + 10, 'exactly one history query per refresh');
        // Budget: ≤ 60 ms p95; CI ceiling is generous.
        assert.ok(measured.p95 <= 180, `p95 ${measured.p95.toFixed(1)} ms exceeds the CI ceiling`);
    });
});

/* ── Budget: render + payload ─────────────────────────────────────────────── */

suite('Agents perf — grid render and payload', () => {
    test('500 cards render inside the budget and 200 cards fit in 1 MB', () => {
        const batch = executionBatch(500);
        const measured = p95Of(10, () => {
            renderGrid({ executions: batch, mode: 'all', density: 'm', now: NOW_DATE, maxCards: 500 });
        });
        report('grid render (500 cards)', measured);
        assert.ok(measured.p95 <= 400, `p95 ${measured.p95.toFixed(1)} ms exceeds the CI ceiling`);

        const snapshot = snapshotOf(executionBatch(200));
        const payload = {
            mainHtml: renderGrid({ executions: snapshot.all, mode: 'all', density: 'l', now: NOW_DATE, maxCards: 500 }),
            snapshot: {
                mode: 'all',
                shown: 200,
                total: 200,
                matching: 200,
                summary: summarise(snapshot.all, 'all'),
            },
        };
        const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
        console.log(`[agents-perf] payload (200 cards): ${(bytes / 1024).toFixed(1)} KB`);
        assert.ok(bytes <= 1024 * 1024, `payload ${bytes} bytes exceeds the 1 MB budget`);
    });

    test('virtualisation: the 500-card update cost is measured, not guessed', () => {
        const batch = executionBatch(500);
        // The full-render cost a virtualiser would replace…
        const full = p95Of(5, () => {
            renderGrid({ executions: batch, mode: 'live', density: 'l', now: NOW_DATE, maxCards: 500 });
        });
        // …the tick the dashboard actually pays each second (nothing moved)…
        const previous: Record<string, string> = {};
        for (const execution of batch) {
            previous[execution.executionId] = cardTickSignature(execution, 'live', 'l', NOW_DATE);
        }
        const noOp = p95Of(10, () => {
            buildAgentTickFrame({
                previous,
                executions: batch,
                mode: 'live',
                density: 'l',
                generation: 1,
                now: new Date(NOW_DATE.getTime() + 1_000),
            });
        });
        // …and the worst case a clock jump produces: every elapsed value moves.
        const advanced = new Date(NOW_DATE.getTime() + 2 * 60_000);
        const worst = p95Of(5, () => {
            buildAgentTickFrame({
                previous,
                executions: batch,
                mode: 'live',
                density: 'l',
                generation: 1,
                now: advanced,
            });
        });
        report('virtualisation — full grid render (500 cards)', full);
        report('virtualisation — 1 Hz tick, nothing moved (500 cards)', noOp);
        report('virtualisation — 1 Hz tick, every elapsed moved (500 cards)', worst);
        assert.ok(noOp.p95 <= 16, `an idle tick must stay under one frame: p95 ${noOp.p95.toFixed(1)} ms`);
        // A worst-case tick re-renders every card; the CI ceiling allows a busy
        // runner, and the numbers above are what §9's decision is recorded from.
        assert.ok(worst.p95 <= 120, `the worst-case tick exceeded the CI ceiling: p95 ${worst.p95.toFixed(1)} ms`);
        assert.ok(full.p95 <= 400, `the full render exceeded the CI ceiling: p95 ${full.p95.toFixed(1)} ms`);
    });
});

/* ── Budget: the drawer ───────────────────────────────────────────────────── */

suite('Agents perf — the drawer', () => {
    test('one scoped read, a ≤ 100 KB payload and a fast render at 50 invocations', () => {
        const execution = makeExecution({
            executionId: 'run-1',
            startedAt: minutesAgo(30),
            lastActivityAt: minutesAgo(1),
            status: 'running',
            statusBasis: 'in-flight-tool',
        });
        const events: LogEvent[] = Array.from({ length: 50 }, (_value, index) => ({
            id: `tool-${index}`,
            timestamp: minutesAgo(25 - index * 0.5),
            tool: 'copilot',
            type: 'toolCall',
            toolName: 'readFile',
            arguments: { file_path: `src/agents/file-${index}.ts` },
            success: index % 7 !== 0,
            durationMs: 120,
        })) as LogEvent[];
        let reads = 0;
        const readModel = new CountingReadModel(snapshotOf([execution]));
        const provider = sessionAgentDetailsProvider({
            readModel,
            logSource: { getEvents: () => { reads++; return events; } },
            eventLimit: () => 50,
            now: () => NOW_DATE,
        });

        const details = provider.getDetails('run-1');
        assert.ok(details, 'the drawer opened');
        assert.strictEqual(reads, 1, 'exactly one scoped log read per open');
        const bytes = Buffer.byteLength(JSON.stringify(details), 'utf8');
        console.log(`[agents-perf] drawer payload (50 invocations): ${(bytes / 1024).toFixed(1)} KB`);
        assert.ok(bytes <= 100 * 1024, `drawer payload ${bytes} bytes exceeds the 100 KB budget`);

        const render = p95Of(10, () => {
            // The renderer is exercised through the view below; this guard only
            // proves the *payload* stays bounded while the clock moves.
            provider.getDetails('run-1');
        });
        report('drawer resolve at the same generation (50 invocations)', render);
        assert.strictEqual(reads, 1, 'a second open at the same generation is a memo hit');

        const wide = openDrawer(initialAgentDrawerState('wide'), 'run-1', 'card', 'run-1').state;
        const narrow = openDrawer(initialAgentDrawerState('narrow'), 'run-1', 'card', 'run-1').state;
        const wideRender = p95Of(10, () => {
            renderAgentDrawer({ state: wide, details: details!, now: NOW_DATE });
        });
        const narrowRender = p95Of(10, () => {
            renderAgentDrawer({ state: narrow, details: details!, now: NOW_DATE });
        });
        report('drawer render (50 invocations, wide)', wideRender);
        report('drawer render (50 invocations, narrow)', narrowRender);
        assert.ok(wideRender.p95 <= 16, `wide drawer render p95 ${wideRender.p95.toFixed(1)} ms exceeds 16 ms`);
        assert.ok(narrowRender.p95 <= 16, `narrow drawer render p95 ${narrowRender.p95.toFixed(1)} ms exceeds 16 ms`);
        provider.dispose();
    });
});

/* ── Workflow: a live burst ───────────────────────────────────────────────── */

/** A source whose collect is counted and whose result is stable. */
function countingSource(result: AgentExecution[]): {
    source: { id: string; collect: () => { live: AgentExecution[]; completed: AgentExecution[] } };
    collects: () => number;
} {
    let collects = 0;
    return {
        source: {
            id: 'counting',
            collect: () => {
                collects++;
                return { live: result, completed: [] };
            },
        },
        collects: () => collects,
    };
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

suite('Agents perf — workflows', () => {
    test('100 index demands in a burst coalesce into at most two collects', async () => {
        const counted = countingSource(executionBatch(5));
        const registry = new AgentRegistry({
            sources: [counted.source],
            coalesceMs: 5,
            now: () => NOW_DATE,
        });
        const seen: number[] = [];
        const subscription = registry.onDidChange(() => { seen.push(registry.getSnapshot().all.length); });
        await sleep(20);
        const baseline = counted.collects();

        for (let event = 0; event < 100; event++) { registry.requestRefresh(`index-${event}`); }
        await sleep(80);

        const extra = counted.collects() - baseline;
        console.log(`[agents-perf] live burst: 100 demands → ${extra} collect(s)`);
        assert.ok(extra <= 2, `a burst must coalesce (saw ${extra} collects)`);
        assert.strictEqual(registry.getSnapshot().all.length, 5, 'the final snapshot is correct');
        assert.ok(seen.length >= 1);
        subscription.dispose();
        registry.dispose();
    });
});

suite('Agents perf — drawer × tick × modes', () => {
    test('50 open/close cycles interleaved with ticks and mode switches never amplify queries', () => {
        const executions = executionBatch(12);
        const clock = { now: NOW_DATE };
        const readModel = new CountingReadModel(snapshotOf(executions));
        let reads = 0;
        const provider = sessionAgentDetailsProvider({
            readModel,
            logSource: { getEvents: () => { reads++; return []; } },
            eventLimit: () => 50,
            now: () => clock.now,
            maxEntries: 20,
        });
        const view = new AgentDashboardView({
            readModel,
            maxCards: () => 500,
            loadViewState: () => undefined,
            saveViewState: () => undefined,
            details: provider,
            eventLimit: () => 50,
            getThresholds: () => ({ activityWindowMinutes: 120, stuckAfterMinutes: 10 }),
            executeCommand: () => Promise.resolve(),
            now: () => clock.now,
        });
        view.setVisible(true);
        view.renderSection();

        const seen = new Set<string>();
        let expectedMisses = 0;
        let ticks = 0;
        for (let cycle = 0; cycle < 50; cycle++) {
            const id = `batch-${(cycle % 12) + 1}`;
            if (cycle % 7 === 0) {
                view.handleMessage({ type: 'setMode', mode: cycle % 14 === 0 ? 'all' : 'live' });
            }
            clock.now = new Date(clock.now.getTime() + 30_000);
            view.handleMessage({ type: 'openAgentDetails', executionId: id, region: 'card' });
            const key = `${id}@${view.snapshot.generation}`;
            if (!seen.has(key)) { seen.add(key); expectedMisses++; }
            view.handleMessage({ type: 'closeDetails' });
            if (view.tick().kind !== 'idle') { ticks++; }
        }
        console.log(`[agents-perf] drawer × tick × modes: ${reads} read(s) for ${expectedMisses} memo miss(es), ${ticks} tick(s)`);
        assert.strictEqual(reads, expectedMisses, 'reads equal the opens that missed the memo');
        assert.ok(provider.memoSize <= 20, `the memo stays bounded (${provider.memoSize})`);
        assert.strictEqual(view.drawer.open, false, 'the final state has no dangling drawer');
        assert.strictEqual(view.mode, 'live', 'the last mode switch (cycle 49) selected Live');

        provider.dispose();
        view.dispose();
        assert.strictEqual(provider.memoSize, 0, 'dispose clears the memo');
        assert.strictEqual(readModel.listeners.size, 0, 'dispose releases the read-model listener');
    });
});

/* ── Leak guards ──────────────────────────────────────────────────────────── */

class ManualTimer implements AgentTickTimer {
    active = 0;
    readonly cleared: unknown[] = [];
    set(_handler: () => void): unknown {
        this.active++;
        return this.active;
    }
    clear(handle: unknown): void {
        this.active--;
        this.cleared.push(handle);
    }
}

suite('Agents perf — leak guards', () => {
    test('a hidden dashboard performs zero work for ten simulated seconds', () => {
        const clock = { now: NOW_DATE };
        const readModel = new CountingReadModel(snapshotOf(executionBatch(5)));
        const view = new AgentDashboardView({
            readModel,
            loadViewState: () => undefined,
            saveViewState: () => undefined,
            executeCommand: () => Promise.resolve(),
            now: () => clock.now,
        });
        view.setVisible(true);
        view.renderSection();
        view.setVisible(false);
        const snapshots = readModel.snapshots;

        for (let second = 1; second <= 10; second++) {
            clock.now = new Date(clock.now.getTime() + 1_000);
            assert.deepStrictEqual(view.tick(), { kind: 'idle' });
        }
        assert.strictEqual(readModel.refreshes.length, 0, '0 collects while hidden');
        assert.strictEqual(readModel.snapshots, snapshots, '0 snapshot reads while hidden');
        assert.strictEqual(readModel.listeners.size, 0, 'the registry subscription was released');
        view.dispose();
    });

    test('dispose leaves no timer, listener or open store handle behind', () => {
        const timer = new ManualTimer();
        let ticks = 0;
        const scheduler = new AgentTickScheduler({ tick: () => { ticks++; }, timer });
        scheduler.setActive(true);
        assert.strictEqual(timer.active, 1);
        scheduler.dispose();
        assert.strictEqual(timer.active, 0, 'the interval was cleared');
        assert.strictEqual(scheduler.isRunning, false);

        const readModel = new CountingReadModel(snapshotOf(executionBatch(3)));
        const provider = sessionAgentDetailsProvider({
            readModel,
            logSource: { getEvents: () => [] },
            now: () => NOW_DATE,
        });
        const view = new AgentDashboardView({
            readModel,
            loadViewState: () => undefined,
            saveViewState: () => undefined,
            details: provider,
            executeCommand: () => Promise.resolve(),
            now: () => NOW_DATE,
        });
        view.setVisible(true);
        view.renderSection();
        view.handleMessage({ type: 'openAgentDetails', executionId: 'batch-1', region: 'card' });
        assert.ok(view.drawerDetails, 'the drawer is open before disposal');
        view.dispose();
        assert.strictEqual(view.drawerDetails, undefined, 'the drawer state was released');
        assert.strictEqual(readModel.listeners.size, 0, 'the listener was released');
        provider.dispose();
        assert.strictEqual(provider.memoSize, 0, 'the detail cache was released');
    });
});
