/**
 * test/e2e/agentDrawer.e2e.test.ts
 *
 * Phase 8 workflows, driven against the real `ChatWizardWorkspacePanel` and the
 * real section controller:
 *
 *  1. **"click a card, inspect it, then go to the session"** — a card activation
 *     opens the drawer (Overview) and never navigates; `Open session` performs
 *     the same `chatwizard.openSession` invocation the tree view does;
 *  2. **"the user clicks the token sparkline"** — Resources opens focused;
 *  3. **"an execution whose source file is gone"** — a pruned record states its
 *     unavailability and fabricates no tool call;
 *  4. **"a 600 px panel"** — `narrow` replaces the grid, Back restores it, and
 *     re-widening puts the drawer beside the same selection;
 *  5. **"27 live / 12 completed"** — each mode gets its own emphasis;
 *  6. **"tick while the drawer is open"** — the elapsed value moves, the log is
 *     not read again and the grid is untouched;
 *  7. the five regression guards the plan names.
 */

import * as assert from 'assert';
import { AgentDashboardView } from '../../src/agents/agentDashboardView';
import { sessionAgentDetailsProvider } from '../../src/agents/agentDetailsProvider';
import { PRUNED_NOTICE } from '../../src/agents/agentDetailsRenderer';
import { DRAWER_VIEW_CHANGED_NOTICE } from '../../src/agents/agentDrawerState';
import { AgentRegistrySnapshot, buildAgentSnapshot } from '../../src/agents/agentRegistry';
import { mergeAgentScopes } from '../../src/agents/sources/agentSource';
import { AgentExecution } from '../../src/agents/types';
import { LogEvent, LogEventFilter } from '../../src/logs/types';
import {
    ChatWizardWorkspaceDeps,
    ChatWizardWorkspacePanel,
    WorkspaceNavigationMessage,
} from '../../src/workspace/chatWizardWorkspacePanel';
import { PersistedWorkspaceState } from '../../src/workspace/types';
import {
    NOW,
    makeExecution,
    minutesAgo,
    roadmapCompletedSet,
    roadmapLiveSet,
    toolCallEvent,
} from '../fixtures/agents/agents';

/** The log store double: counts reads and hands back one fixed slice. */
class CountingLogStore {
    calls: LogEventFilter[] = [];
    events: LogEvent[] = [
        toolCallEvent(minutesAgo(5), { toolName: 'view', arguments: { file_path: 'src/a.ts' }, success: true }),
    ];

    getEvents(filter?: LogEventFilter): LogEvent[] {
        this.calls.push(filter ?? {});
        return this.events;
    }
}

class StubReadModel {
    snapshot: AgentRegistrySnapshot;
    refreshes = 0;
    readonly listeners = new Set<() => void>();

    constructor(snapshot: AgentRegistrySnapshot) { this.snapshot = snapshot; }

    getSnapshot(): AgentRegistrySnapshot { return this.snapshot; }

    onDidChange(listener: () => void): { dispose(): void } {
        this.listeners.add(listener);
        return { dispose: () => { this.listeners.delete(listener); } };
    }

    refresh(): Promise<AgentRegistrySnapshot> {
        this.refreshes++;
        return Promise.resolve(this.snapshot);
    }
}

/** The canonical fixture: 27 live, 12 completed. */
function canonicalSnapshot(): AgentRegistrySnapshot {
    return buildAgentSnapshot(
        mergeAgentScopes([{ live: roadmapLiveSet(), completed: roadmapCompletedSet() }]),
        NOW,
        1,
        [],
    );
}

function snapshotOf(live: AgentExecution[], completed: AgentExecution[] = []): AgentRegistrySnapshot {
    return buildAgentSnapshot(mergeAgentScopes([{ live, completed }]), NOW, 1, []);
}

interface DrawerHarness {
    deps: ChatWizardWorkspaceDeps;
    posts: WorkspaceNavigationMessage[];
    executed: unknown[][];
    stored: { current?: PersistedWorkspaceState };
    readModel: StubReadModel;
    view: AgentDashboardView;
    logStore: CountingLogStore;
    logs: string[];
    clock: { now: Date };
}

function createHarness(snapshot: AgentRegistrySnapshot = canonicalSnapshot()): DrawerHarness {
    const readModel = new StubReadModel(snapshot);
    const logStore = new CountingLogStore();
    const posts: WorkspaceNavigationMessage[] = [];
    const executed: unknown[][] = [];
    const logs: string[] = [];
    const stored: { current?: PersistedWorkspaceState } = {};
    const clock = { now: new Date(NOW) };
    const details = sessionAgentDetailsProvider({
        readModel,
        logSource: logStore,
        eventLimit: () => 50,
        now: () => clock.now,
        log: (line) => { logs.push(line); },
    });
    const view = new AgentDashboardView({
        readModel,
        maxCards: () => 500,
        loadViewState: () => undefined,
        saveViewState: () => undefined,
        details,
        eventLimit: () => 50,
        executeCommand: (command, ...args) => { executed.push([command, ...args]); return Promise.resolve(); },
        now: () => clock.now,
        log: (line) => { logs.push(line); },
    });
    const deps: ChatWizardWorkspaceDeps = {
        defaultSection: () => 'agents',
        isAgentsEnabled: () => true,
        agents: view,
        loadPersistedState: () => stored.current,
        savePersistedState: (state) => { stored.current = state; },
        executeCommand: (command, ...args) => { executed.push([command, ...args]); return Promise.resolve(); },
        post: (message) => { posts.push(message as WorkspaceNavigationMessage); },
        log: (line) => { logs.push(line); },
        onUnsupported: () => undefined,
    };
    return { deps, posts, executed, stored, readModel, view, logStore, logs, clock };
}

function openHarness(harness: DrawerHarness): ChatWizardWorkspacePanel {
    const panel = ChatWizardWorkspacePanel.show(harness.deps);
    assert.ok(panel, 'the workspace panel must open in this host');
    panel!.handleMessage({ type: 'ready' });
    return panel!;
}

function lastPost(harness: DrawerHarness): WorkspaceNavigationMessage {
    const post = harness.posts[harness.posts.length - 1];
    assert.ok(post, 'the panel must have posted a navigation payload');
    return post;
}

function cardCount(html: string): number {
    return html.split('data-card-id=').length - 1;
}

/** The drawer's own markup — grid-level controls (e.g. ack buttons) must not leak in. */
function drawerOf(html: string): string {
    const start = html.indexOf('<aside class="cw-drawer');
    return start < 0 ? '' : html.slice(start);
}

/** Decode the entities `escapeHtml` emits (the em dash becomes `&#8212;`). */
function decodeHtml(html: string): string {
    return html
        .replace(/&#(\d+);/g, (_all, code: string) => String.fromCodePoint(Number(code)))
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}

/** A live row the drawer can describe, plus one tool event from the store. */
function liveRow(overrides: Partial<AgentExecution> = {}): AgentExecution {
    return makeExecution({
        executionId: 'exec-live',
        parentSessionId: 'session-live',
        goal: 'Refactor the parser',
        startedAt: minutesAgo(30),
        lastActivityAt: minutesAgo(2),
        ...overrides,
    });
}


suite('Agent Drawer — click a card, inspect it, then go to the session', () => {
    setup(() => { ChatWizardWorkspacePanel.close(); });
    teardown(() => { ChatWizardWorkspacePanel.close(); });

    test('a card click opens Overview and never navigates', () => {
        const harness = createHarness(snapshotOf([liveRow()]));
        const panel = openHarness(harness);

        panel.handleMessage({ type: 'openAgentDetails', executionId: 'exec-live', region: 'card' });

        const post = lastPost(harness);
        assert.strictEqual(post.snapshot!.drawer.open, true);
        assert.strictEqual(post.snapshot!.drawer.executionId, 'exec-live');
        assert.strictEqual(post.snapshot!.drawer.focus, 'overview');
        assert.strictEqual(post.snapshot!.drawer.returnFocusTo, 'exec-live', 'focus returns to the card');
        assert.ok(post.mainHtml.includes('data-drawer-id="exec-live"'), 'the drawer is in the section');
        assert.ok(post.mainHtml.includes('cw-agents-body-wide'), 'wide renders beside the grid');
        assert.strictEqual(cardCount(post.mainHtml), 1, 'the grid is still there');

        // Overview carries the facts the plan names.
        assert.ok(post.mainHtml.includes('Refactor the parser'));
        assert.ok(post.mainHtml.includes('session-live'));
        assert.ok(post.mainHtml.includes('gpt-4o'));
        assert.ok(post.mainHtml.includes('data-drawer-elapsed'));

        assert.deepStrictEqual(harness.executed, [], 'opening details is not navigation');
        assert.strictEqual(harness.readModel.refreshes, 0, 'opening details is not a refresh');
    });

    test('Open session performs the same invocation the tree view does', () => {
        const harness = createHarness(snapshotOf([liveRow()]));
        const panel = openHarness(harness);
        panel.handleMessage({ type: 'openAgentDetails', executionId: 'exec-live', region: 'goal' });

        panel.handleMessage({ type: 'openSession', sessionId: 'session-live' });

        assert.deepStrictEqual(harness.executed, [['chatwizard.openSession', { id: 'session-live' }]]);
        assert.strictEqual(lastPost(harness).snapshot!.drawer.open, true, 'opening the session keeps the drawer');
    });
});

suite('Agent Drawer — the token sparkline focuses Resources', () => {
    setup(() => { ChatWizardWorkspacePanel.close(); });
    teardown(() => { ChatWizardWorkspacePanel.close(); });

    test('the tokens region opens the drawer at Resources', () => {
        const harness = createHarness(snapshotOf([liveRow()]));
        const panel = openHarness(harness);

        panel.handleMessage({ type: 'openAgentDetails', executionId: 'exec-live', region: 'tokens' });

        const post = lastPost(harness);
        assert.strictEqual(post.snapshot!.drawer.focus, 'resources');
        assert.match(post.mainHtml, /data-drawer-section="resources"[^>]*aria-selected="true"/);
        assert.ok(post.mainHtml.includes('data-drawer-series'), 'the token series renders');
        assert.strictEqual(harness.logStore.calls.length, 1, 'one scoped read, not one per section');
    });

    test('each region focuses the section the mapping declares', () => {
        const harness = createHarness(snapshotOf([liveRow()]));
        const panel = openHarness(harness);
        const cases: Array<[string, string]> = [
            ['status', 'health'],
            ['elapsed', 'execution'],
            ['progress', 'execution'],
            ['tokens', 'resources'],
            ['goal', 'overview'],
            ['card', 'overview'],
        ];
        for (const [region, section] of cases) {
            panel.handleMessage({ type: 'openAgentDetails', executionId: 'exec-live', region });
            assert.strictEqual(lastPost(harness).snapshot!.drawer.focus, section, `${region} → ${section}`);
        }
    });
});


suite('Agent Drawer — a pruned source record', () => {
    setup(() => { ChatWizardWorkspacePanel.close(); });
    teardown(() => { ChatWizardWorkspacePanel.close(); });

    test('a history-only execution states its unavailability and fabricates nothing', () => {
        const completed = makeExecution({
            executionId: 'exec-history-only',
            parentSessionId: 'session-gone',
            goal: 'Fix the failing build',
            status: 'completed',
            statusBasis: 'activity-recency',
            startedAt: minutesAgo(300),
            endedAt: minutesAgo(240),
            outcome: { kind: 'succeeded', basis: 'terminal-record', confidence: 'high' },
        });
        // An empty log store is exactly what a pruned source looks like.
        const harness = createHarness(snapshotOf([], [completed]));
        harness.logStore.events = [];
        const panel = openHarness(harness);
        panel.handleMessage({ type: 'setMode', mode: 'completed' });
        panel.handleMessage({ type: 'openAgentDetails', executionId: 'exec-history-only', region: 'card' });

        const post = lastPost(harness);
        assert.ok(decodeHtml(post.mainHtml).includes(PRUNED_NOTICE), 'the honest sentence is rendered');
        assert.ok(post.mainHtml.includes('Fix the failing build'), 'Overview is populated');
        assert.ok(post.mainHtml.includes('data-drawer-last-activity'), 'Health is populated');
        assert.ok(!post.mainHtml.includes('data-tool-status'), 'no fabricated tool call');
        assert.ok(!post.mainHtml.includes('cw-agents-state-error'), 'not an error state');
    });
});

suite('Agent Drawer — the 600 px panel', () => {
    setup(() => { ChatWizardWorkspacePanel.close(); });
    teardown(() => { ChatWizardWorkspacePanel.close(); });

    test('narrow replaces the grid, Back restores it, re-widening keeps the selection', () => {
        const harness = createHarness();
        const panel = openHarness(harness);
        const cardId = 'roadmap-running-0';
        panel.handleMessage({ type: 'openAgentDetails', executionId: cardId, region: 'card' });
        const wide = lastPost(harness);
        assert.strictEqual(wide.snapshot!.drawer.layout, 'wide');
        assert.strictEqual(cardCount(wide.mainHtml), 25, 'the Live grid renders 25 cards (27 rows, 2 terminal)');

        // ~600 px: the drawer takes the main region.
        panel.handleMessage({ type: 'setLayout', layout: 'narrow' });
        const narrow = lastPost(harness);
        assert.strictEqual(narrow.snapshot!.drawer.layout, 'narrow');
        assert.strictEqual(cardCount(narrow.mainHtml), 0, 'no squeezed cards behind the drawer');
        assert.ok(narrow.mainHtml.includes('data-drawer-back'), 'Back is the way out');
        assert.strictEqual(narrow.snapshot!.drawer.executionId, cardId, 'the same selection');

        // Back restores the grid (the script also restores scroll + focus).
        panel.handleMessage({ type: 'closeDetails', returnFocusTo: cardId });
        const back = lastPost(harness);
        assert.strictEqual(back.snapshot!.drawer.open, false);
        assert.strictEqual(cardCount(back.mainHtml), 25, 'the grid is back');
        assert.ok(!back.mainHtml.includes('data-drawer-id'), 'no drawer left behind');

        // Re-widen (still narrow until told otherwise): the drawer, when open
        // again, is beside the grid at the same selection.
        panel.handleMessage({ type: 'setLayout', layout: 'wide' });
        panel.handleMessage({ type: 'openAgentDetails', executionId: cardId, region: 'elapsed' });
        const rewidened = lastPost(harness);
        assert.strictEqual(rewidened.snapshot!.drawer.layout, 'wide');
        assert.strictEqual(rewidened.snapshot!.drawer.focus, 'execution');
        assert.strictEqual(cardCount(rewidened.mainHtml), 25);
        assert.strictEqual(harness.logStore.calls.length, 1,
            'one read per (execution, generation) — reopening at the same generation is free');
    });
});


suite('Agent Drawer — 27 live / 12 completed', () => {
    setup(() => { ChatWizardWorkspacePanel.close(); });
    teardown(() => { ChatWizardWorkspacePanel.close(); });

    test('Live emphasis: current operation, health and the acknowledge action', () => {
        const failed = roadmapLiveSet().find((execution) => execution.status === 'failed');
        assert.ok(failed, 'the fixture contains one failed live row');
        const harness = createHarness();
        const panel = openHarness(harness);

        // A running row shows what is happening now.
        panel.handleMessage({ type: 'openAgentDetails', executionId: 'roadmap-running-0', region: 'card' });
        const running = drawerOf(lastPost(harness).mainHtml);
        assert.ok(running.includes('data-drawer-operation'), 'Live shows the current operation');
        assert.ok(running.includes('data-drawer-last-activity'), 'Live shows health');
        assert.ok(running.includes('data-drawer-status="running"'));

        // A failed live row offers the Phase 7 workflow from inside the drawer.
        panel.handleMessage({ type: 'openAgentDetails', executionId: failed!.executionId, region: 'card' });
        const failedDrawer = drawerOf(lastPost(harness).mainHtml);
        assert.ok(failedDrawer.includes('data-ack-id'), 'a failed live row can be acknowledged here');
        assert.ok(failedDrawer.includes('data-drawer-status="failed"'));
    });

    test('Completed emphasis: outcome, duration, end time and result', () => {
        const completed = roadmapCompletedSet()[0];
        assert.ok(completed.endedAt, 'the completed fixture is terminal');
        const harness = createHarness();
        const panel = openHarness(harness);
        panel.handleMessage({ type: 'setMode', mode: 'completed' });

        panel.handleMessage({ type: 'openAgentDetails', executionId: completed.executionId, region: 'card' });

        const drawer = drawerOf(lastPost(harness).mainHtml);
        assert.ok(drawer.includes(`data-drawer-outcome="${completed.outcome.kind}"`));
        assert.ok(drawer.includes('>Ended<'), 'the end time is stated');
        assert.ok(drawer.includes('>Duration<'), 'the duration is stated');
        assert.ok(drawer.includes('data-drawer-elapsed'));
        assert.ok(!drawer.includes('data-drawer-operation'), 'a terminal run has no current operation');
        assert.ok(!drawer.includes('data-ack-id'), 'a completed run is not acknowledged');
    });
});

suite('Agent Drawer — a tick while it is open', () => {
    setup(() => { ChatWizardWorkspacePanel.close(); });
    teardown(() => { ChatWizardWorkspacePanel.close(); });

    test('60 simulated seconds move the elapsed value, read nothing and leave the grid alone', () => {
        const harness = createHarness(snapshotOf([liveRow()]));
        const panel = openHarness(harness);
        panel.handleMessage({ type: 'openAgentDetails', executionId: 'exec-live', region: 'card' });
        const before = lastPost(harness);

        harness.clock.now = new Date(Date.parse(NOW) + 60_000);
        // A tick repaints the section (a focus repaint is the cheapest trigger).
        panel.handleMessage({ type: 'setDetailsFocus', section: 'health' });
        const after = lastPost(harness);

        assert.ok(before.mainHtml.includes('30m'), 'the drawer starts at 30m');
        assert.ok(after.mainHtml.includes('31m'), 'one minute later it reads 31m');
        assert.strictEqual(harness.logStore.calls.length, 1, '0 additional log reads');
        assert.strictEqual(harness.readModel.refreshes, 0, '0 history/snapshot work');

        // The grid keeps exactly the same cards (ids and order). The only text
        // that moves is elapsed time — the narrow 1 Hz DOM patch that keeps it
        // off the re-render path is Phase 9's tick, not a second data read.
        const ids = (html: string) => (html.match(/data-card-id="[^"]+"/g) ?? []).join(',');
        assert.strictEqual(ids(after.mainHtml), ids(before.mainHtml), 'the same cards, in the same order');
        assert.strictEqual(cardCount(after.mainHtml), cardCount(before.mainHtml));
    });
});


suite('Agent Drawer — regression guards', () => {
    setup(() => { ChatWizardWorkspacePanel.close(); });
    teardown(() => { ChatWizardWorkspacePanel.close(); });

    test('a card click no longer opens a session directly', () => {
        const harness = createHarness();
        const panel = openHarness(harness);
        panel.handleMessage({ type: 'openAgentDetails', executionId: 'roadmap-running-0', region: 'card' });
        assert.deepStrictEqual(harness.executed, [], 'inspection is not navigation');
    });

    test('a mode change closes the drawer with the documented notice', () => {
        const harness = createHarness();
        const panel = openHarness(harness);
        panel.handleMessage({ type: 'openAgentDetails', executionId: 'roadmap-running-0', region: 'card' });
        panel.handleMessage({ type: 'setMode', mode: 'completed' });

        const post = lastPost(harness);
        assert.strictEqual(post.snapshot!.drawer.open, false, 'never left describing a card outside the grid');
        assert.strictEqual(post.snapshot!.drawer.notice, DRAWER_VIEW_CHANGED_NOTICE);
        assert.ok(!post.mainHtml.includes('data-drawer-id'));
    });

    test('a filter change closes the drawer with the same notice', () => {
        const harness = createHarness();
        const panel = openHarness(harness);
        panel.handleMessage({ type: 'openAgentDetails', executionId: 'roadmap-running-0', region: 'card' });
        panel.handleMessage({ type: 'setFilter', filter: { goal: 'zzz-no-match' } });

        const post = lastPost(harness);
        assert.strictEqual(post.snapshot!.drawer.open, false);
        assert.strictEqual(post.snapshot!.drawer.notice, DRAWER_VIEW_CHANGED_NOTICE);
    });

    test('opening the drawer issues 0 history queries and at most 1 log query', () => {
        const harness = createHarness(snapshotOf([liveRow()]));
        const panel = openHarness(harness);
        panel.handleMessage({ type: 'openAgentDetails', executionId: 'exec-live', region: 'card' });
        panel.handleMessage({ type: 'setDetailsFocus', section: 'health' });
        panel.handleMessage({ type: 'setDetailsFocus', section: 'execution' });

        assert.strictEqual(harness.logStore.calls.length, 1, 'exactly one scoped read');
        assert.deepStrictEqual(harness.logStore.calls[0], {
            sessionId: 'session-live',
            from: minutesAgo(30),
            limit: 50,
        });
        assert.strictEqual(harness.readModel.refreshes, 0, 'no history/snapshot queries');
    });

    test('a pruned execution never shows fabricated tool calls', () => {
        const completed = makeExecution({
            executionId: 'exec-pruned',
            status: 'completed',
            statusBasis: 'activity-recency',
            endedAt: minutesAgo(30),
            startedAt: minutesAgo(90),
        });
        const harness = createHarness(snapshotOf([], [completed]));
        harness.logStore.events = [];
        const panel = openHarness(harness);
        panel.handleMessage({ type: 'setMode', mode: 'completed' });
        panel.handleMessage({ type: 'openAgentDetails', executionId: 'exec-pruned', region: 'card' });

        const post = lastPost(harness);
        const drawer = drawerOf(post.mainHtml);
        assert.ok(decodeHtml(drawer).includes(PRUNED_NOTICE));
        assert.ok(!drawer.includes('data-tool-status'));
        assert.ok(drawer.includes('data-drawer-errors-unavailable'), 'errors are not claimed either');
    });

    test('closing the drawer returns the focus target to the card that opened it', () => {
        const harness = createHarness();
        const panel = openHarness(harness);
        panel.handleMessage({ type: 'openAgentDetails', executionId: 'roadmap-stuck-0', region: 'status' });
        const open = lastPost(harness);
        assert.match(open.mainHtml, /data-drawer-return="roadmap-stuck-0"/);
        assert.strictEqual(open.snapshot!.drawer.returnFocusTo, 'roadmap-stuck-0');
        assert.strictEqual(open.snapshot!.drawer.focus, 'health');

        panel.handleMessage({ type: 'closeDetails', returnFocusTo: 'roadmap-stuck-0' });
        const closed = lastPost(harness);
        assert.strictEqual(closed.snapshot!.drawer.open, false);
        assert.ok(!closed.mainHtml.includes('data-drawer-id'), 'the grid has the stage again');
    });

    test('a snapshot refresh keeps the drawer open while its execution exists', () => {
        const harness = createHarness(snapshotOf([liveRow()]));
        const panel = openHarness(harness);
        panel.handleMessage({ type: 'openAgentDetails', executionId: 'exec-live', region: 'card' });
        assert.strictEqual(harness.logStore.calls.length, 1);

        // The registry publishes the same row at a new generation.
        harness.readModel.snapshot = buildAgentSnapshot(
            mergeAgentScopes([{ live: [liveRow()], completed: [] }]), NOW, 2, [],
        );
        for (const listener of [...harness.readModel.listeners]) { listener(); }

        const post = lastPost(harness);
        assert.strictEqual(post.snapshot!.drawer.open, true, 'a refresh keeps the drawer open');
        assert.strictEqual(harness.logStore.calls.length, 2, 'exactly one read per new generation');
    });

    test('the workspace document loads no external host and no drawer script', () => {
        const harness = createHarness();
        const post = openHarness(harness) && lastPost(harness);
        assert.ok(!/https?:\/\//.test(post.mainHtml), 'no external host in the section');
        assert.ok(!/<script/i.test(post.mainHtml), 'the section ships no script of its own');
    });
});

