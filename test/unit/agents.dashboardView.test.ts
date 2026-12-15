/**
 * test/unit/agents.dashboardView.test.ts
 *
 * The Agents section controller (work plan Phase 5): the mode switch is a
 * re-render of the published snapshot (never a query), the route selects the
 * mode, activation runs the interim `chatwizard.openSession`, the states are
 * honest about *why* a scope is empty, and the section is invisible to the
 * registry while the workspace shows another page.
 */

import * as assert from 'assert';
import { AgentDashboardReadModel, AgentDashboardView, modeForRoute, normaliseAgentViewMode } from '../../src/agents/agentDashboardView';
import { buildExecutions } from '../../src/agents/agentExecutionBuilder';
import { buildAgentSnapshot, AgentRegistrySnapshot } from '../../src/agents/agentRegistry';
import { mergeAgentScopes } from '../../src/agents/sources/agentSource';
import { NOW, completedSet, executionBatch, liveSet, makeExecution } from '../fixtures/agents/agents';

const NOW_DATE = new Date(NOW);

/** The canonical fixture: 27 live, 12 completed, 39 in total. */
function canonicalSnapshot(): AgentRegistrySnapshot {
    const merged = mergeAgentScopes([{
        live: buildExecutions(liveSet(), { now: NOW }),
        completed: buildExecutions(completedSet(), { now: NOW }),
    }]);
    return buildAgentSnapshot(merged, NOW, 1, []);
}

function emptySnapshot(overrides: Partial<AgentRegistrySnapshot> = {}): AgentRegistrySnapshot {
    return { ...buildAgentSnapshot({ live: [], completed: [], all: [] }, NOW, 1, []), ...overrides };
}

function snapshotOf(executions: ReturnType<typeof makeExecution>[], overrides: Partial<AgentRegistrySnapshot> = {}) {
    return {
        ...buildAgentSnapshot({ live: [], completed: [], all: executions }, NOW, 1, []),
        ...overrides,
    };
}

class StubReadModel implements AgentDashboardReadModel {
    snapshot: AgentRegistrySnapshot;
    readonly refreshes: string[] = [];
    readonly listeners = new Set<() => void>();
    refreshImpl: () => Promise<AgentRegistrySnapshot>;

    constructor(snapshot: AgentRegistrySnapshot) {
        this.snapshot = snapshot;
        this.refreshImpl = () => Promise.resolve(this.snapshot);
    }

    getSnapshot(): AgentRegistrySnapshot { return this.snapshot; }

    onDidChange(listener: () => void): { dispose(): void } {
        this.listeners.add(listener);
        return { dispose: () => { this.listeners.delete(listener); } };
    }

    refresh(reason = 'manual'): Promise<AgentRegistrySnapshot> {
        this.refreshes.push(reason);
        return this.refreshImpl();
    }

    publish(snapshot: AgentRegistrySnapshot): void {
        this.snapshot = snapshot;
        for (const listener of [...this.listeners]) { listener(); }
    }
}

interface Harness {
    readModel: StubReadModel;
    view: AgentDashboardView;
    executed: unknown[][];
    saved: Array<{ mode: string; density: string }>;
    logs: string[];
}

function harness(snapshot: AgentRegistrySnapshot = canonicalSnapshot(), stored?: unknown): Harness {
    const readModel = new StubReadModel(snapshot);
    const executed: unknown[][] = [];
    const saved: Array<{ mode: string; density: string }> = [];
    const logs: string[] = [];
    const view = new AgentDashboardView({
        readModel,
        maxCards: () => 500,
        loadViewState: () => stored,
        saveViewState: (state) => { saved.push(state); },
        executeCommand: (command, ...args) => { executed.push([command, ...args]); return Promise.resolve(); },
        now: () => NOW_DATE,
        log: (line) => { logs.push(line); },
    });
    return { readModel, view, executed, saved, logs };
}

function cardCount(html: string): number {
    return html.split('data-card-id=').length - 1;
}

function count(html: string, needle: string): number {
    return html.split(needle).length - 1;
}

/**
 * The status each rendered *card* declares (`data-status`); the strip's chips and
 * the legend carry classes only, so this is exactly the grid's composition.
 */
function cardStatusCounts(html: string): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const match of html.matchAll(/data-status="([^"]+)"/g)) {
        counts[match[1]] = (counts[match[1]] ?? 0) + 1;
    }
    return counts;
}


suite('AgentDashboardView — modes', () => {
    test('Live is the default even when completed history exists', () => {
        const { view } = harness();
        assert.strictEqual(view.mode, 'live');

        const html = view.renderSection();
        assert.strictEqual(cardCount(html), 27, 'the Live scope holds the 27 observations');
        assert.ok(html.includes('data-agent-mode="live"'));
        assert.ok(html.includes('Live 27'), 'the tab carries the live count');
        assert.ok(html.includes('Completed 12'));
        assert.ok(html.includes('All 39'));
    });

    test('the header carries the mode-aware summary strip and legend', () => {
        const { view } = harness();
        const live = view.renderSection();
        assert.ok(live.includes('cw-summary-strip'), 'Phase 6: the strip is part of the header');
        assert.ok(live.includes('data-summary-mode="live"'));
        assert.ok(live.includes('data-legend-group="status"'));
        assert.ok(!live.includes('data-legend-group="outcome"'), 'Live never explains an outcome');

        view.handleMessage({ type: 'setMode', mode: 'completed' });
        const completed = view.renderSection();
        assert.ok(completed.includes('data-summary-mode="completed"'));
        assert.ok(completed.includes('data-legend-group="outcome"'));
        assert.ok(!completed.includes('data-legend-group="status"'));
        assert.ok(completed.includes('data-success-rate='), 'the rate replaces the progress ring');
        assert.ok(!completed.includes('cw-summary-ring'), 'no meaningless mean progress over finished work');
    });

    test('every number the strip states matches the cards the same render produced', () => {
        const { view } = harness();
        for (const mode of ['live', 'completed', 'all'] as const) {
            view.handleMessage({ type: 'setMode', mode });
            const html = view.renderSection();
            const summary = view.snapshotPost().filteredSummary;
            assert.strictEqual(cardCount(html), summary.total, `${mode}: the strip total is the card count`);
            const cards = cardStatusCounts(html);
            for (const [status, count] of Object.entries(summary.statusCounts)) {
                if (mode === 'completed') { continue; }
                assert.strictEqual(cards[status] ?? 0, count, `${mode}: the ${status} chip is the card count`);
            }
        }
    });

    test('switching modes re-renders the same snapshot and never re-queries', () => {
        const { view, readModel } = harness();
        let snapshotReads = 0;
        const originalGet = readModel.getSnapshot.bind(readModel);
        readModel.getSnapshot = () => { snapshotReads++; return originalGet(); };

        assert.strictEqual(view.handleMessage({ type: 'setMode', mode: 'completed' }), true);
        assert.strictEqual(cardCount(view.renderSection()), 12);
        assert.strictEqual(view.handleMessage({ type: 'setMode', mode: 'all' }), true);
        assert.strictEqual(cardCount(view.renderSection()), 39);
        assert.strictEqual(view.handleMessage({ type: 'setMode', mode: 'live' }), true);
        assert.strictEqual(cardCount(view.renderSection()), 27);

        assert.deepStrictEqual(readModel.refreshes, [], 'a mode switch never triggers a collect');
        assert.strictEqual(snapshotReads, 0, 'a mode switch renders the snapshot it already holds');
    });

    test('the selected mode and density are persisted, and a same-mode switch writes nothing', () => {
        const { view, saved } = harness();
        view.handleMessage({ type: 'setMode', mode: 'completed' });
        view.handleMessage({ type: 'setDensity', density: 's' });
        assert.deepStrictEqual(saved, [
            { mode: 'completed', density: 'l' },
            { mode: 'completed', density: 's' },
        ]);

        view.handleMessage({ type: 'setMode', mode: 'completed' });
        assert.strictEqual(saved.length, 2, 'setting the current mode is not a change');
    });

    test('an invalid mode or density is ignored with one log line and no state change', () => {
        const { view, logs, saved } = harness();
        view.handleMessage({ type: 'setMode', mode: 'everything' });
        view.handleMessage({ type: 'setDensity', density: 'xs' });
        view.handleMessage({ type: 'setMode', mode: 'everything' });

        assert.strictEqual(view.mode, 'live');
        assert.strictEqual(view.density, 'l');
        assert.deepStrictEqual(saved, []);
        assert.strictEqual(logs.filter((line) => line.includes('everything')).length, 1, 'reported once');
        assert.strictEqual(logs.filter((line) => line.includes('xs')).length, 1);
    });

    test('a stored mode is restored, and the route wins when it disagrees', () => {
        const restored = harness(canonicalSnapshot(), { mode: 'all', density: 'm' });
        assert.strictEqual(restored.view.mode, 'all');
        assert.strictEqual(restored.view.density, 'm');

        restored.view.setRoute('live');
        assert.strictEqual(restored.view.mode, 'live', 'the nav entry and the grid always agree');
        assert.deepStrictEqual(restored.saved[0], { mode: 'live', density: 'm' });
    });

    test('modeForRoute maps the three nav entries, history being the complete record', () => {
        assert.strictEqual(modeForRoute('live'), 'live');
        assert.strictEqual(modeForRoute('completed'), 'completed');
        assert.strictEqual(modeForRoute('history'), 'all');
        assert.strictEqual(modeForRoute('chats'), undefined);
        assert.strictEqual(normaliseAgentViewMode('all'), 'all');
        assert.strictEqual(normaliseAgentViewMode('everything'), undefined);
    });
});


suite('AgentDashboardView — activation, refresh and failure', () => {
    test('activating a card opens the parent session (the documented interim behaviour)', () => {
        const { view, executed, readModel } = harness();
        assert.strictEqual(view.handleMessage({ type: 'activateCard', sessionId: 'session-1' }), true);

        // The command takes a summary and reads `summary.id`, so the argument must
        // be an object — a bare id string resolved to `undefined` and every click
        // reported `Session not found: undefined` in a real window.
        assert.deepStrictEqual(executed, [['chatwizard.openSession', { id: 'session-1' }]]);
        assert.deepStrictEqual(readModel.refreshes, [], 'activation never re-queries');
    });

    test('the activation argument is a summary `chatwizard.openSession` can resolve', () => {
        const { view, executed } = harness();
        view.handleMessage({ type: 'activateCard', sessionId: 'session-1' });

        const [, argument] = executed[0];
        assert.strictEqual(typeof argument, 'object', 'the command reads `summary.id`, so a string never resolves');
        assert.strictEqual((argument as { id?: unknown }).id, 'session-1');
    });

    test('an activation without a session id is ignored and reported once', () => {
        const { view, executed, logs } = harness();
        view.handleMessage({ type: 'activateCard' });
        view.handleMessage({ type: 'activateCard', sessionId: '   ' });

        assert.deepStrictEqual(executed, []);
        assert.strictEqual(logs.filter((line) => line.includes('without a session id')).length, 1);
    });

    test('a command that throws is logged and never escapes the message loop', () => {
        const readModel = new StubReadModel(canonicalSnapshot());
        const logs: string[] = [];
        const view = new AgentDashboardView({
            readModel,
            executeCommand: () => { throw new Error('command missing'); },
            now: () => NOW_DATE,
            log: (line) => { logs.push(line); },
        });

        assert.strictEqual(view.handleMessage({ type: 'activateCard', sessionId: 'session-1' }), true);
        assert.ok(logs.some((line) => line.includes('command missing')));
    });

    test('refresh asks the read model once and re-renders the new snapshot', async () => {
        const { view, readModel } = harness(emptySnapshot());
        readModel.refreshImpl = () => {
            readModel.snapshot = canonicalSnapshot();
            return Promise.resolve(readModel.snapshot);
        };

        assert.strictEqual(view.handleMessage({ type: 'refresh' }), true);
        await new Promise((resolve) => setTimeout(resolve, 0));

        assert.deepStrictEqual(readModel.refreshes, ['manual']);
        assert.strictEqual(cardCount(view.renderSection()), 27);
    });

    test('a failing refresh renders an error state with a retry control', async () => {
        const { view, readModel } = harness();
        readModel.refreshImpl = () => Promise.reject(new Error('log store offline'));

        view.handleMessage({ type: 'refresh' });
        await new Promise((resolve) => setTimeout(resolve, 0));

        const html = view.renderSection();
        assert.ok(html.includes('cw-agents-state-error'));
        assert.ok(html.includes('log store offline'));
        assert.ok(html.includes('data-agents-retry'), 'the user can retry without reopening the panel');
        assert.ok(html.includes('Retry'));
    });

    test('a failure with no rows is an error; a partial failure keeps the grid and says so', () => {
        const failed = harness(emptySnapshot({ failures: [{ sourceId: 'session', message: 'disk gone' }] }));
        const errorHtml = failed.view.renderSection();
        assert.ok(errorHtml.includes('cw-agents-state-error'));
        assert.ok(errorHtml.includes('session'));

        const partial = harness({ ...canonicalSnapshot(), failures: [{ sourceId: 'demo', message: 'seed error' }] });
        const partialHtml = partial.view.renderSection();
        assert.strictEqual(cardCount(partialHtml), 27);
        assert.ok(partialHtml.includes('Some agent sources failed'));
        assert.ok(partialHtml.includes('seed error'));
    });
});


suite('AgentDashboardView — visibility, states and accessibility', () => {
    test('a hidden section observes nothing and a visible one talks to the read model', () => {
        const { view, readModel } = harness();
        let renders = 0;
        view.onDidChange(() => { renders++; });

        view.setVisible(false);
        assert.strictEqual(readModel.listeners.size, 0, 'hidden means no subscription, so no collect');

        view.setVisible(true);
        assert.strictEqual(readModel.listeners.size, 1);
        readModel.publish(canonicalSnapshot());
        assert.strictEqual(renders, 1, 'a published snapshot re-renders a visible section');

        view.setVisible(false);
        readModel.publish(emptySnapshot());
        assert.strictEqual(renders, 1, 'a hidden section does no work at all');
    });

    test('dispose releases the subscription and the listeners', () => {
        const { view, readModel } = harness();
        let renders = 0;
        view.onDidChange(() => { renders++; });
        view.setVisible(true);

        view.dispose();
        assert.strictEqual(readModel.listeners.size, 0);
        view.setVisible(true);
        readModel.publish(canonicalSnapshot());
        assert.strictEqual(renders, 0);
        assert.strictEqual(view.isDisposed, true);
        assert.strictEqual(view.handleMessage({ type: 'setMode', mode: 'all' }), false, 'a disposed view ignores intents');
    });

    test('the first paint is a loading state, not an empty grid', () => {
        const { view } = harness(emptySnapshot({ generation: 0 }));
        const html = view.renderSection();
        assert.ok(html.includes('Loading agent executions'));
        assert.strictEqual(cardCount(html), 0);
        assert.ok(!html.includes('Live 0'), 'a first paint does not invent counts');
    });

    test('the empty Live scope explains the admission rule with the conversation count', () => {
        const { view } = harness(emptySnapshot({ excludedConversations: 14 }));
        const html = view.renderSection();
        assert.ok(html.includes('No agent runs in the last 2 hours'));
        assert.ok(html.includes('14 chats used no tools'));
        assert.ok(html.includes('a chat that only exchanged text is not an agent run'));
    });

    test('the empty Live scope with no conversations says something else, not "0 chats"', () => {
        const { view } = harness(emptySnapshot());
        const html = view.renderSection();
        assert.ok(html.includes('No agent runs in the last 2 hours'));
        assert.ok(!html.includes('0 chats'));
    });

    test('Completed and All have their own empty copy', () => {
        const completed = harness(emptySnapshot()).view;
        completed.handleMessage({ type: 'setMode', mode: 'completed' });
        assert.ok(completed.renderSection().includes('No completed executions in this range'));
        assert.ok(completed.renderSection().includes('Try Last 7 days'));

        const all = harness(emptySnapshot()).view;
        all.handleMessage({ type: 'setMode', mode: 'all' });
        assert.ok(all.renderSection().includes('No agent runs in this range'));
    });

    test('the maxCards cap is announced instead of silently dropping rows', () => {
        const readModel = new StubReadModel(snapshotOf(executionBatch(250)));
        const view = new AgentDashboardView({
            readModel,
            maxCards: () => 25,
            executeCommand: () => undefined,
            now: () => NOW_DATE,
        });

        const html = view.renderSection();
        assert.strictEqual(cardCount(html), 25);
        assert.ok(html.includes('Showing 25 of 250'));
        assert.strictEqual(view.snapshotPost().shown, 25);
    });

    test('the mode control is a tablist with exactly one selected tab', () => {
        const { view } = harness();
        const html = view.renderSection();

        assert.ok(html.includes('role="tablist"'));
        assert.strictEqual(count(html, 'role="tab"'), 3);
        assert.strictEqual(count(html, 'aria-selected="true"'), 1);
        assert.strictEqual(count(html, 'tabindex="-1"'), 2, 'roving tabindex: only the active tab is in the tab order');
        assert.ok(html.includes('aria-controls="cw-agent-panel"'));
    });

    test('the snapshot post describes exactly what was rendered', () => {
        const { view } = harness();
        view.handleMessage({ type: 'setMode', mode: 'completed' });
        view.handleMessage({ type: 'setDensity', density: 'xl' });

        const post = view.snapshotPost();
        assert.strictEqual(post.mode, 'completed');
        assert.strictEqual(post.density, 'xl');
        assert.strictEqual(post.total, 12);
        assert.strictEqual(post.shown, 12);
        assert.strictEqual(post.generation, 1);
        assert.deepStrictEqual(post.failures, []);
    });

    test('a malformed message is refused without a throw and without stealing a routing intent', () => {
        const { view } = harness();
        assert.strictEqual(view.handleMessage(null), false);
        assert.strictEqual(view.handleMessage('setMode'), false);
        assert.strictEqual(view.handleMessage({ type: 'navigate', section: 'chats', sub: 'search' }), false);
        assert.strictEqual(view.isDisposed, false);
    });
});

suite('AgentDashboardView — defensive paths', () => {
    test('a read model that throws on read degrades to the loading state instead of crashing', () => {
        const broken: AgentDashboardReadModel = {
            getSnapshot: () => { throw new Error('no snapshot'); },
            onDidChange: () => ({ dispose: () => undefined }),
            refresh: () => Promise.resolve(emptySnapshot()),
        };
        const view = new AgentDashboardView({ readModel: broken, executeCommand: () => undefined });

        const html = view.renderSection();
        assert.ok(html.includes('Loading agent executions'));
        assert.strictEqual(view.snapshotPost().generation, 0);
    });

    test('a read model that cannot be subscribed to is reported and the section still renders', () => {
        const logs: string[] = [];
        const readModel: AgentDashboardReadModel = {
            getSnapshot: () => canonicalSnapshot(),
            onDidChange: () => { throw new Error('observer unavailable'); },
            refresh: () => Promise.resolve(canonicalSnapshot()),
        };
        const view = new AgentDashboardView({ readModel, executeCommand: () => undefined, log: (l) => logs.push(l) });

        view.setVisible(true);

        assert.ok(logs.some((line) => line.includes('observer unavailable')));
        assert.strictEqual(cardCount(view.renderSection()), 27);
    });

    test('a persistence failure is logged and the in-memory mode still changes', () => {
        const readModel = new StubReadModel(canonicalSnapshot());
        const logs: string[] = [];
        const view = new AgentDashboardView({
            readModel,
            executeCommand: () => undefined,
            loadViewState: () => { throw new Error('state unreadable'); },
            saveViewState: () => { throw new Error('state unwritable'); },
            log: (line) => logs.push(line),
        });

        view.handleMessage({ type: 'setMode', mode: 'completed' });

        assert.strictEqual(view.mode, 'completed');
        assert.ok(logs.some((line) => line.includes('state unwritable')));
    });

    test('a throwing maxCards getter falls back to the documented cap', () => {
        const readModel = new StubReadModel(snapshotOf(executionBatch(3)));
        const view = new AgentDashboardView({
            readModel,
            maxCards: () => { throw new Error('settings unavailable'); },
            executeCommand: () => undefined,
            now: () => NOW_DATE,
        });

        assert.strictEqual(cardCount(view.renderSection()), 3);
        assert.strictEqual(view.snapshotPost().shown, 3);
    });

    test('a corrupt snapshot (no `all` array) yields an empty state, never a throw', () => {
        const readModel = new StubReadModel({ ...canonicalSnapshot(), all: null as never });
        const view = new AgentDashboardView({ readModel, executeCommand: () => undefined });

        const html = view.renderSection();
        assert.ok(html.includes('No agent runs in the last 2 hours'));
    });

    test('a refresh that throws synchronously is reported like a rejected one', () => {
        const readModel = new StubReadModel(canonicalSnapshot());
        readModel.refreshImpl = () => { throw new Error('read model exploded'); };
        const view = new AgentDashboardView({ readModel, executeCommand: () => undefined });

        assert.strictEqual(view.handleMessage({ type: 'refresh' }), true);
        assert.strictEqual(view.lastError, 'read model exploded');
    });

    test('a clock that throws does not stop the grid', () => {
        const readModel = new StubReadModel(canonicalSnapshot());
        const view = new AgentDashboardView({
            readModel,
            executeCommand: () => undefined,
            now: () => { throw new Error('no clock'); },
        });

        assert.strictEqual(cardCount(view.renderSection()), 27);
    });
});
