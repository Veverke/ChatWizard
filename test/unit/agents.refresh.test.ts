/**
 * test/unit/agents.refresh.test.ts
 *
 * Phase 9 — the refresh model, the 1 Hz tick, card patching, memo hygiene and
 * the hardening pass. Every assertion is about behaviour a user would notice:
 *
 *  1. an unchanged payload is not posted (render signature);
 *  2. a tick moves only the elapsed/status values, never a token, a progress
 *     arc or an event-derived drawer section — and it issues **zero** queries;
 *  3. only cards whose visible fields changed are re-rendered;
 *  4. a hidden dashboard, a disposed dashboard and a stopped scheduler do no
 *     work and leave no timer, listener or memo entry behind;
 *  5. hostile text (goals, ids, tool targets, planner labels, error messages)
 *     is inert in the card's attributes and in the drawer;
 *  6. the workspace document keeps its CSP (no CDN, no eval, no absolute path).
 *
 * Pure Node tier: no `vscode` import anywhere in this file's graph.
 */

import * as assert from 'assert';
import { buildAgentDetails } from '../../src/agents/agentDetailsModel';
import { sessionAgentDetailsProvider } from '../../src/agents/agentDetailsProvider';
import { AgentDashboardReadModel, AgentDashboardView } from '../../src/agents/agentDashboardView';
import { renderCard } from '../../src/agents/agentCardRenderer';
import { AgentRegistrySnapshot, buildAgentSnapshot } from '../../src/agents/agentRegistry';
import { openDrawer, initialAgentDrawerState } from '../../src/agents/agentDrawerState';
import { renderAgentDrawer } from '../../src/agents/agentDetailsRenderer';
import {
    AGENT_TICK_INTERVAL_MS,
    agentPayloadSignature,
    buildAgentTickFrame,
    cardTickSignature,
    hashAgentText,
} from '../../src/agents/agentLiveTick';
import { AgentTickScheduler, AgentTickTimer } from '../../src/agents/agentTickScheduler';
import { ErrorEvent, LogEvent, PlannerStepEvent, ToolCallEvent } from '../../src/logs/types';
import { renderWorkspaceShell } from '../../src/workspace/workspaceShellRenderer';
import { createWorkspaceState } from '../../src/workspace/workspaceNavigation';
import { AgentExecution } from '../../src/agents/types';
import { executionBatch, makeExecution, minutesAgo } from '../fixtures/agents/agents';

const NOW = new Date('2026-12-13T12:00:00.000Z');

/** Advance a clock without touching the machine's. */
function plusMinutes(base: Date, minutes: number): Date {
    return new Date(base.getTime() + minutes * 60_000);
}

function snapshotOf(executions: AgentExecution[], generation = 1): AgentRegistrySnapshot {
    return buildAgentSnapshot(
        { live: [], completed: [], all: executions },
        NOW.toISOString(),
        generation,
        [],
    );
}

/** One running and one completed execution: the smallest grid that can diff. */
function mixedExecutions(): AgentExecution[] {
    return [
        makeExecution({
            executionId: 'run-1',
            parentSessionId: 'session-run-1',
            goal: 'Refactor the parser',
            startedAt: minutesAgo(5),
            lastActivityAt: minutesAgo(1),
            status: 'running',
            statusBasis: 'in-flight-tool',
        }),
        makeExecution({
            executionId: 'done-1',
            parentSessionId: 'session-done-1',
            goal: 'Ship the drawer',
            startedAt: minutesAgo(20),
            lastActivityAt: minutesAgo(2),
            endedAt: minutesAgo(2),
            status: 'completed',
            statusBasis: 'activity-recency',
            outcome: { kind: 'partial', basis: 'final-message', confidence: 'low', summary: 'Finished' },
        }),
    ];
}

class StubReadModel implements AgentDashboardReadModel {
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

    get listenerCount(): number { return this.listeners.size; }
}

interface ViewHarness {
    readModel: StubReadModel;
    view: AgentDashboardView;
    clock: { now: Date };
    logReads: LogEvent[][];
    memoSize(): number;
    logs: string[];
}

function viewHarness(executions: AgentExecution[] = mixedExecutions()): ViewHarness {
    const readModel = new StubReadModel(snapshotOf(executions));
    const clock = { now: NOW };
    const logReads: LogEvent[][] = [];
    const logs: string[] = [];
    const provider = sessionAgentDetailsProvider({
        readModel,
        logSource: {
            getEvents: () => {
                const events: LogEvent[] = [];
                logReads.push(events);
                return events;
            },
        },
        eventLimit: () => 50,
        now: () => clock.now,
        maxEntries: 20,
        log: (line) => { logs.push(line); },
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
        log: (line) => { logs.push(line); },
    });
    view.setVisible(true);
    return {
        readModel,
        view,
        clock,
        logReads,
        memoSize: () => provider.memoSize,
        logs,
    };
}

/* ── 1. The render-signature guard ────────────────────────────────────────── */

suite('Agent refresh — render signature', () => {
    test('identical payloads hash identically; a changed card does not', () => {
        const base = {
            route: 'agents/live',
            navHtml: '<nav></nav>',
            mainHtml: '<main>one card</main>',
            announcement: '',
            snapshot: { mode: 'live', generation: 1 },
        };
        assert.strictEqual(agentPayloadSignature(base), agentPayloadSignature({ ...base }));
        assert.notStrictEqual(
            agentPayloadSignature(base),
            agentPayloadSignature({ ...base, mainHtml: '<main>two cards</main>' }),
        );
        assert.notStrictEqual(
            agentPayloadSignature(base),
            agentPayloadSignature({ ...base, route: 'agents/completed' }),
        );
        assert.notStrictEqual(
            agentPayloadSignature(base),
            agentPayloadSignature({ ...base, snapshot: { mode: 'live', generation: 2 } }),
        );
    });

    test('the hash is stable, bounded and distinct for neighbouring strings', () => {
        const seen = new Set<string>();
        for (let index = 0; index < 200; index++) {
            const hash = hashAgentText(`execution-${index}`);
            assert.strictEqual(hash.length, 8);
            assert.ok(!seen.has(hash), `hash collision at ${index}`);
            seen.add(hash);
        }
        assert.strictEqual(hashAgentText(''), hashAgentText(''));
        assert.strictEqual(hashAgentText('a'), hashAgentText('a'));
    });

    test('a section re-rendered from the same snapshot produces the same signature', () => {
        const harness = viewHarness();
        const first = harness.view.renderSection();
        const second = harness.view.renderSection();
        assert.strictEqual(first, second, 'two renders of one snapshot are byte-identical');
    });
});

/* ── 2. The tick ──────────────────────────────────────────────────────────── */

suite('Agent refresh — the 1 Hz tick', () => {
    test('a tick with no clock movement is idle and posts nothing', () => {
        const harness = viewHarness();
        harness.view.renderSection();
        assert.deepStrictEqual(harness.view.tick(), { kind: 'idle' });
    });

    test('a tick moves the elapsed value of running cards and nothing else', () => {
        const harness = viewHarness();
        harness.view.renderSection();
        harness.clock.now = plusMinutes(NOW, 2);

        const outcome = harness.view.tick();
        assert.strictEqual(outcome.kind, 'patch');
        if (outcome.kind !== 'patch') { return; }
        assert.deepStrictEqual(outcome.frame.cards.map((card) => card.cellId), ['run-1'],
            'the completed card\'s duration did not change, so it is not replaced');
        const html = outcome.frame.cards[0].html;
        assert.ok(html.includes('data-card-cell="run-1"'), 'the patch replaces the whole cell');
        assert.ok(html.includes('7m'), 'the new elapsed value is in the markup');
        assert.ok(!html.includes('5m'), 'the old value is gone');
    });

    test('a tick never reads the log store, the history store or the details provider', () => {
        const harness = viewHarness();
        harness.view.renderSection();
        const readsBefore = harness.logReads.length;
        const refreshesBefore = harness.readModel.refreshes.length;
        for (let second = 1; second <= 5; second++) {
            harness.clock.now = plusMinutes(NOW, second);
            harness.view.tick();
        }
        assert.strictEqual(harness.logReads.length, readsBefore, '0 log reads per tick');
        assert.strictEqual(harness.readModel.refreshes.length, refreshesBefore, '0 collects per tick');
    });

    test('a tick keeps the open drawer and updates only its elapsed value', () => {
        const harness = viewHarness();
        harness.view.renderSection();
        harness.view.handleMessage({ type: 'openAgentDetails', executionId: 'run-1', region: 'card' });
        const details = harness.view.drawerDetails;
        const reads = harness.logReads.length;
        assert.ok(details, 'the drawer opened from the published snapshot');

        harness.clock.now = plusMinutes(NOW, 6);
        const outcome = harness.view.tick();
        assert.strictEqual(outcome.kind, 'patch');
        if (outcome.kind !== 'patch') { return; }
        assert.deepStrictEqual(outcome.frame.drawer, { executionId: 'run-1', elapsed: '11m' });
        assert.strictEqual(harness.view.drawerDetails, details, 'the drawer sections are not rebuilt');
        assert.strictEqual(harness.logReads.length, reads, '0 log reads during the tick');
    });
});

suite('Agent refresh — status, visibility and disposal', () => {
    test('a status transition is a rebuild, not a patch: the strip must agree', () => {
        const executions = [makeExecution({
            executionId: 'slow-1',
            startedAt: minutesAgo(30),
            lastActivityAt: minutesAgo(11),
            status: 'running',
            statusBasis: 'in-flight-tool',
        })];
        const harness = viewHarness(executions);
        harness.view.renderSection();
        const generation = harness.view.snapshot.generation;

        harness.clock.now = plusMinutes(NOW, 1);
        assert.deepStrictEqual(harness.view.tick(), { kind: 'rebuild' });
        const row = harness.view.snapshot.all[0];
        assert.strictEqual(row.status, 'stuck');
        assert.strictEqual(row.statusBasis, 'in-flight-tool');
        assert.strictEqual(harness.view.snapshot.generation, generation,
            'a re-derivation is not a new collection (the drawer memo stays valid)');
        assert.strictEqual(harness.view.snapshot.summaryByMode.live.statusCounts.stuck, 1,
            'the aggregate moved with the row');
    });

    test('a hidden section performs zero work, even when the clock moves', () => {
        const harness = viewHarness();
        harness.view.renderSection();
        harness.view.setVisible(false);
        const snapshots = harness.readModel.snapshots;
        for (let second = 1; second <= 10; second++) {
            harness.clock.now = plusMinutes(NOW, second);
            assert.deepStrictEqual(harness.view.tick(), { kind: 'idle' });
        }
        assert.strictEqual(harness.readModel.refreshes.length, 0);
        assert.strictEqual(harness.readModel.snapshots, snapshots, 'the hidden view never reads the snapshot');
        assert.strictEqual(harness.view.isVisible, false);
    });

    test('a disposed section ignores ticks and drops its listeners', () => {
        const harness = viewHarness();
        harness.view.renderSection();
        harness.view.dispose();
        harness.clock.now = plusMinutes(NOW, 5);
        assert.deepStrictEqual(harness.view.tick(), { kind: 'idle' });
        assert.strictEqual(harness.readModel.listenerCount, 0, 'the registry subscription was released');
    });
});

/* ── 3. Card patching ─────────────────────────────────────────────────────── */

suite('Agent refresh — card patching', () => {
    test('a 500-card grid diffs without re-rendering unchanged cards', () => {
        const executions = executionBatch(500);
        const previous: Record<string, string> = {};
        for (const execution of executions) {
            previous[execution.executionId] = cardTickSignature(execution, 'live', 'l', NOW);
        }
        const advanced = plusMinutes(NOW, 3);
        const frame = buildAgentTickFrame({
            previous,
            executions,
            mode: 'live',
            density: 'l',
            generation: 1,
            now: advanced,
        });
        assert.strictEqual(frame.cards.length, 500, 'a three-minute jump moves all 500 elapsed badges');
        assert.strictEqual(Object.keys(frame.signatures).length, 500);

        const unchanged = buildAgentTickFrame({
            previous: frame.signatures,
            executions,
            mode: 'live',
            density: 'l',
            generation: 1,
            now: advanced,
        });
        assert.strictEqual(unchanged.cards.length, 0, 'an identical clock renders nothing');
    });

    test('a changed goal replaces only that card', () => {
        const executions = executionBatch(10);
        const previous: Record<string, string> = {};
        for (const execution of executions) {
            previous[execution.executionId] = cardTickSignature(execution, 'live', 'l', NOW);
        }
        const changed = executions.map((execution) => execution.executionId === 'batch-4'
            ? { ...execution, goal: 'A different goal' }
            : execution);
        const frame = buildAgentTickFrame({
            previous,
            executions: changed,
            mode: 'live',
            density: 'l',
            generation: 1,
            now: NOW,
        });
        assert.deepStrictEqual(frame.cards.map((card) => card.cellId), ['batch-4']);
        assert.ok(frame.cards[0].html.includes('A different goal'));
    });

    test('the frame signature is deterministic and content-sensitive', () => {
        const executions = executionBatch(3);
        const build = (list: AgentExecution[], now: Date) => buildAgentTickFrame({
            previous: {},
            executions: list,
            mode: 'all',
            density: 'm',
            generation: 7,
            now,
        });
        assert.strictEqual(build(executions, NOW).signature, build(executions, NOW).signature);
        assert.notStrictEqual(build(executions, NOW).signature, build(executions, plusMinutes(NOW, 2)).signature);
    });
});

/* ── 4. Drawer memo hygiene & query amplification ─────────────────────────── */

suite('Agent refresh — drawer memo hygiene', () => {
    test('a mode switch never re-queries for the drawer', () => {
        const harness = viewHarness();
        harness.view.renderSection();
        harness.view.handleMessage({ type: 'openAgentDetails', executionId: 'run-1', region: 'card' });
        assert.strictEqual(harness.logReads.length, 1, 'the open read its events once');

        harness.view.handleMessage({ type: 'setMode', mode: 'completed' });
        harness.view.handleMessage({ type: 'setMode', mode: 'all' });
        harness.view.handleMessage({ type: 'openAgentDetails', executionId: 'run-1', region: 'card' });
        assert.strictEqual(harness.logReads.length, 1, 're-opening at the same generation is a memo hit');
        assert.strictEqual(harness.readModel.refreshes.length, 0, 'a mode switch never collects');
    });

    test('closing the drawer releases its DOM but keeps at most the LRU bound', () => {
        const harness = viewHarness(executionBatch(10));
        harness.view.renderSection();
        for (let cycle = 0; cycle < 50; cycle++) {
            const id = `batch-${(cycle % 10) + 1}`;
            harness.view.handleMessage({ type: 'openAgentDetails', executionId: id, region: 'card' });
            assert.ok(harness.view.drawerDetails, `cycle ${cycle}: the drawer opened`);
            harness.view.handleMessage({ type: 'closeDetails' });
            assert.strictEqual(harness.view.drawerDetails, undefined, `cycle ${cycle}: closing releases the details`);
            assert.ok(harness.memoSize() <= 20, `cycle ${cycle}: the memo stays bounded (${harness.memoSize()})`);
        }
        assert.strictEqual(harness.logReads.length, 10,
            '50 open/close cycles over 10 executions cost 10 reads — one per (id, generation)');
        assert.strictEqual(harness.memoSize(), 10);
    });

    test('the detail memo is bounded by the LRU, not by the executions inspected', () => {
        const harness = viewHarness(executionBatch(30));
        harness.view.renderSection();
        for (let index = 1; index <= 30; index++) {
            harness.view.handleMessage({ type: 'openAgentDetails', executionId: `batch-${index}`, region: 'card' });
            harness.view.handleMessage({ type: 'closeDetails' });
        }
        assert.strictEqual(harness.logReads.length, 30, 'one scoped read per execution');
        assert.strictEqual(harness.memoSize(), 20, 'memory cannot grow with the number of inspected executions');
    });

    test('a reader that fails every time still yields an honest drawer and one log line', () => {
        const readModel = new StubReadModel(snapshotOf(mixedExecutions()));
        const logs: string[] = [];
        const provider = sessionAgentDetailsProvider({
            readModel,
            logSource: { getEvents: () => { throw new Error('source record pruned'); } },
            eventLimit: () => 50,
            now: () => NOW,
            log: (line) => { logs.push(line); },
        });
        const details = provider.getDetails('run-1');
        assert.ok(details, 'the drawer still opens from the snapshot');
        assert.deepStrictEqual([...details!.unavailable].sort(), ['execution', 'resources']);
        assert.ok(logs.some((line) => line.includes('pruned')), 'the failure is stated once');
        provider.dispose();
        assert.strictEqual(provider.memoSize, 0, 'dispose clears the memo');
    });
});

/* ── 5. The scheduler ─────────────────────────────────────────────────────── */

class FakeTimer implements AgentTickTimer {
    readonly scheduled: Array<{ handler: () => void; ms: number; handle: number }> = [];
    readonly cleared: number[] = [];

    set(handler: () => void, ms: number): unknown {
        const handle = this.scheduled.length + 1;
        this.scheduled.push({ handler, ms, handle });
        return handle;
    }

    clear(handle: unknown): void {
        this.cleared.push(Number(handle));
    }

    /** Fire the newest interval handler once. */
    fire(): void {
        const last = this.scheduled[this.scheduled.length - 1];
        if (last) { last.handler(); }
    }
}

suite('Agent refresh — the tick scheduler', () => {
    test('starts on demand at 1 Hz, ticks, and stops when hidden', () => {
        const timer = new FakeTimer();
        let ticks = 0;
        const scheduler = new AgentTickScheduler({ tick: () => { ticks++; }, timer });
        assert.strictEqual(scheduler.isRunning, false);
        assert.strictEqual(scheduler.intervalMs, AGENT_TICK_INTERVAL_MS);

        scheduler.setActive(true);
        scheduler.setActive(true);
        assert.strictEqual(scheduler.isRunning, true);
        assert.strictEqual(timer.scheduled.length, 1, 'starting twice must not create a second interval');
        assert.strictEqual(timer.scheduled[0].ms, AGENT_TICK_INTERVAL_MS);

        timer.fire();
        assert.strictEqual(ticks, 1);

        scheduler.setActive(false);
        assert.strictEqual(scheduler.isRunning, false);
        assert.deepStrictEqual(timer.cleared, [1], 'hiding clears the one interval');
        timer.fire();
        assert.strictEqual(ticks, 1, 'a stopped scheduler does not tick');
    });

    test('dispose stops the timer and is idempotent', () => {
        const timer = new FakeTimer();
        const scheduler = new AgentTickScheduler({ tick: () => undefined, timer });
        scheduler.setActive(true);
        scheduler.dispose();
        scheduler.dispose();
        assert.strictEqual(scheduler.isRunning, false);
        assert.deepStrictEqual(timer.cleared, [1]);
        scheduler.setActive(true);
        assert.strictEqual(timer.scheduled.length, 1, 'a disposed scheduler never restarts');
    });

    test('a cadence of 0 disables the timer instead of scheduling it', () => {
        const timer = new FakeTimer();
        let ticks = 0;
        const scheduler = new AgentTickScheduler({ tick: () => { ticks++; }, timer, intervalMs: 0 });
        scheduler.setActive(true);
        assert.strictEqual(scheduler.isRunning, false);
        assert.strictEqual(timer.scheduled.length, 0);
        scheduler.runNow();
        assert.strictEqual(ticks, 0);
    });

    test('a throwing tick is isolated and logged once', () => {
        const timer = new FakeTimer();
        const logs: string[] = [];
        const scheduler = new AgentTickScheduler({
            tick: () => { throw new Error('boom'); },
            timer,
            log: (line) => { logs.push(line); },
        });
        scheduler.setActive(true);
        timer.fire();
        timer.fire();
        assert.strictEqual(scheduler.isRunning, true, 'the interval survives a bad tick');
        assert.strictEqual(logs.length, 1, 'one line, not one per second');
        assert.ok(logs[0].includes('boom'));
    });
});

/* ── 6. Hardening ─────────────────────────────────────────────────────────── */

/** Hostile text in every field the card draws. */
const HOSTILE_GOAL = '<img src=x onerror="alert(1)"> "quoted" & co';
const HOSTILE_ID = 'x" onmouseover="alert(2)';

suite('Agent refresh — hardening', () => {
    test('a goal and an id containing markup cannot become markup or break an attribute', () => {
        const execution = makeExecution({
            executionId: HOSTILE_ID,
            parentSessionId: 'session" onload="alert(3)',
            goal: HOSTILE_GOAL,
            model: '<script>alert(4)</script>',
        });
        const html = renderCard(execution, 'l', 'live', NOW);
        assert.ok(!/<img/i.test(html), 'no live element from the goal');
        assert.ok(!/<script/i.test(html), 'no script from the model');
        assert.ok(!/\son\w+\s*=\s*["']/i.test(html), 'no unescaped event handler attribute');
        assert.strictEqual((html.match(/"/g) ?? []).length % 2, 0, 'every attribute value is closed');
        assert.ok(html.includes('&lt;img'), 'the goal is shown, escaped');
    });

    test('the tooltip and accessible name carry the escaped facts only', () => {
        const execution = makeExecution({ goal: HOSTILE_GOAL });
        const html = renderCard(execution, 'l', 'live', NOW);
        assert.ok(!html.includes(`title="Goal: ${HOSTILE_GOAL}`), 'the raw goal is never in a title');
        assert.ok(html.includes('&lt;img'), 'the escaped goal is in the tooltip/aria');
    });

    test('the drawer escapes error messages, tool targets and planner labels', () => {
        const execution = makeExecution({
            executionId: 'run-1',
            goal: HOSTILE_GOAL,
            startedAt: minutesAgo(10),
            lastActivityAt: minutesAgo(1),
        });
        const events: LogEvent[] = [
            {
                id: 'tool-1',
                timestamp: minutesAgo(5),
                tool: 'copilot',
                type: 'toolCall',
                toolName: '<img src=x onerror=alert(1)>',
                arguments: { file_path: '"><img src=x onerror=alert(2)>' },
                success: false,
            } as ToolCallEvent,
            {
                id: 'error-1',
                timestamp: minutesAgo(4),
                tool: 'copilot',
                type: 'error',
                message: '<script>alert(3)</script>',
                severity: 'error',
            } as ErrorEvent,
            {
                id: 'step-1',
                timestamp: minutesAgo(3),
                tool: 'copilot',
                type: 'plannerStep',
                description: '<img src=x onerror=alert(4)>',
                stepType: 'execute',
                status: 'in-progress',
            } as PlannerStepEvent,
        ];
        const details = buildAgentDetails(execution, events, NOW, { eventLimit: 50 });
        const state = openDrawer(initialAgentDrawerState('wide'), 'run-1', 'card', 'run-1').state;
        const html = renderAgentDrawer({ state, details, now: NOW });
        assert.ok(!/<img/i.test(html), 'no live element from a target, an error or a step');
        assert.ok(!/<script/i.test(html), 'no script from an error message');
        assert.ok(!/\son\w+\s*=\s*["']/i.test(html), 'no unescaped handler anywhere in the drawer');
        assert.strictEqual((html.match(/"/g) ?? []).length % 2, 0, 'every drawer attribute is closed');
    });

    test('the workspace document keeps its CSP: no CDN, no external host, no eval', () => {
        const html = renderWorkspaceShell({
            state: createWorkspaceState({ defaultSection: 'agents' }),
            context: { agentsEnabled: true },
        });
        assert.ok(html.includes("default-src 'none'"), 'the CSP is present');
        assert.ok(html.includes("script-src 'unsafe-inline'"), 'only inline script is allowed');
        assert.ok(!/https?:\/\//i.test(html), 'no external host is referenced');
        assert.ok(!/\beval\s*\(/.test(html), 'no eval');
        assert.ok(!/new\s+Function\s*\(/.test(html), 'no Function constructor');
        assert.ok(html.includes('data-agent-generation'), 'the tick generation guard is in the document');
    });

    test('no absolute path reaches the DOM (session ids only)', () => {
        const execution = makeExecution({
            executionId: 'run-1',
            parentSessionId: 'session-run-1',
            goal: 'Refactor the parser',
        });
        const harness = viewHarness([execution]);
        const html = harness.view.renderSection();
        assert.ok(!/[A-Za-z]:\\/.test(html), 'no Windows absolute path in the rendered section');
        assert.ok(html.includes('session-run-1'), 'the session id is what the DOM carries');
    });
});
