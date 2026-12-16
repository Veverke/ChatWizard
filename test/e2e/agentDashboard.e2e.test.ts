/**
 * test/e2e/agentDashboard.e2e.test.ts
 *
 * Phase 5 workflows, driven against the real `ChatWizardWorkspacePanel` in a
 * real extension host — the same entry point the product uses:
 *
 *  1. **"open the Agents section"** — `agents.live` is posted with a snapshot,
 *     and the grid renders one card per visible execution;
 *  2. **"switch modes"** — Live → Completed → All changes the scope and the
 *     counts, and never asks a source again;
 *  3. **"1 / 27 / 250"** — the card count equals the observation count, capped
 *     by `maxCards` with an explicit "showing N of M" notice;
 *  4. **"activate a card"** — the documented *interim* behaviour: the same
 *     `chatwizard.openSession` invocation the tree view performs. Phase 8
 *     rewrites this assertion when the details drawer replaces it;
 *  5. the regression guards the plan names.
 */

import * as assert from 'assert';
import { AgentDashboardReadModel, AgentDashboardView } from '../../src/agents/agentDashboardView';
import { buildExecutions } from '../../src/agents/agentExecutionBuilder';
import { AgentRegistrySnapshot, buildAgentSnapshot } from '../../src/agents/agentRegistry';
import { summarise } from '../../src/agents/agentSummaryModel';
import { renderSummaryStrip } from '../../src/agents/agentSummaryStrip';
import { mergeAgentScopes } from '../../src/agents/sources/agentSource';
import {
    ChatWizardWorkspaceDeps,
    ChatWizardWorkspacePanel,
    WorkspaceNavigationMessage,
} from '../../src/workspace/chatWizardWorkspacePanel';
import { createWorkspaceState } from '../../src/workspace/workspaceNavigation';
import { renderWorkspaceShell } from '../../src/workspace/workspaceShellRenderer';
import { PersistedWorkspaceState } from '../../src/workspace/types';
import {
    NOW,
    completedSet,
    executionBatch,
    liveSet,
    makeExecution,
    roadmapCompletedSet,
    roadmapLiveSet,
} from '../fixtures/agents/agents';

const NOW_DATE = new Date(NOW);

/** The canonical fixture: 27 live, 12 completed, 39 in total. */
function canonicalSnapshot(): AgentRegistrySnapshot {
    const merged = mergeAgentScopes([{
        live: buildExecutions(liveSet(), { now: NOW }),
        completed: buildExecutions(completedSet(), { now: NOW }),
    }]);
    return buildAgentSnapshot(merged, NOW, 1, []);
}

class StubReadModel implements AgentDashboardReadModel {
    snapshot: AgentRegistrySnapshot;
    refreshes = 0;
    readonly listeners = new Set<() => void>();

    constructor(snapshot: AgentRegistrySnapshot) {
        this.snapshot = snapshot;
    }

    getSnapshot(): AgentRegistrySnapshot { return this.snapshot; }

    onDidChange(listener: () => void): { dispose(): void } {
        this.listeners.add(listener);
        return { dispose: () => { this.listeners.delete(listener); } };
    }

    refresh(): Promise<AgentRegistrySnapshot> {
        this.refreshes++;
        return Promise.resolve(this.snapshot);
    }

    publish(snapshot: AgentRegistrySnapshot): void {
        this.snapshot = snapshot;
        for (const listener of [...this.listeners]) { listener(); }
    }
}

interface Harness {
    deps: ChatWizardWorkspaceDeps;
    posts: WorkspaceNavigationMessage[];
    saved: PersistedWorkspaceState[];
    executed: unknown[][];
    stored: { current?: PersistedWorkspaceState };
    readModel: StubReadModel;
    view: AgentDashboardView;
    logs: string[];
}

function createHarness(snapshot: AgentRegistrySnapshot = canonicalSnapshot(), maxCards = 500): Harness {
    const readModel = new StubReadModel(snapshot);
    const posts: WorkspaceNavigationMessage[] = [];
    const saved: PersistedWorkspaceState[] = [];
    const executed: unknown[][] = [];
    const logs: string[] = [];
    const stored: { current?: PersistedWorkspaceState } = {};
    const view = new AgentDashboardView({
        readModel,
        maxCards: () => maxCards,
        loadViewState: () => undefined,
        saveViewState: () => undefined,
        executeCommand: (command, ...args) => { executed.push([command, ...args]); return Promise.resolve(); },
        now: () => NOW_DATE,
        log: (line) => { logs.push(line); },
    });
    const deps: ChatWizardWorkspaceDeps = {
        defaultSection: () => 'agents',
        isAgentsEnabled: () => true,
        agents: view,
        loadPersistedState: () => stored.current,
        savePersistedState: (state) => { saved.push(state); stored.current = state; },
        executeCommand: (command, ...args) => { executed.push([command, ...args]); return Promise.resolve(); },
        post: (message) => { posts.push(message as WorkspaceNavigationMessage); },
        log: (line) => { logs.push(line); },
        onUnsupported: () => undefined,
    };
    return { deps, posts, saved, executed, stored, readModel, view, logs };
}

function lastPost(harness: Harness): WorkspaceNavigationMessage {
    const post = harness.posts[harness.posts.length - 1];
    assert.ok(post, 'the panel must have posted a navigation payload');
    return post;
}

function openHarness(harness: Harness): ChatWizardWorkspacePanel {
    const panel = ChatWizardWorkspacePanel.show(harness.deps);
    assert.ok(panel, 'the workspace panel must open in this host');
    panel!.handleMessage({ type: 'ready' });
    return panel!;
}

function cardCount(html: string): number {
    return html.split('data-card-id=').length - 1;
}

/** A snapshot over the given observations, merged exactly like a real refresh. */
function snapshotFrom(live: ReturnType<typeof makeExecution>[], completed: ReturnType<typeof makeExecution>[] = []): AgentRegistrySnapshot {
    return buildAgentSnapshot(mergeAgentScopes([{ live, completed }]), NOW, 1, []);
}

/**
 * What the strip says, as the browser would read it: the attribute is
 * HTML-escaped (the middle dot becomes a numeric entity), so decode it the same
 * way `getAttribute()` would before comparing with the expected sentence.
 */
function summaryReading(html: string): string {
    const match = /data-summary-text="([^"]*)"/.exec(html);
    assert.ok(match, 'the header must state its reading in data-summary-text');
    return match[1]
        .replace(/&#(\d+);/g, (_all, code: string) => String.fromCodePoint(Number(code)))
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}

suite('Agent Dashboard — open the Agents section', () => {
    setup(() => { ChatWizardWorkspacePanel.close(); });
    teardown(() => { ChatWizardWorkspacePanel.close(); });

    test('the workspace opens on agents/live and posts a snapshot with the grid', () => {
        const harness = createHarness();
        openHarness(harness);

        const post = lastPost(harness);
        assert.deepStrictEqual(post.route, { section: 'agents', sub: 'live' });
        assert.ok(post.snapshot, 'the reserved snapshot slot is filled in Phase 5');
        assert.strictEqual(post.snapshot!.mode, 'live');
        assert.strictEqual(post.snapshot!.total, 27);
        assert.strictEqual(post.snapshot!.shown, 27);
        assert.strictEqual(cardCount(post.mainHtml), 27, 'one card per live execution');
        assert.ok(post.mainHtml.includes('cw-agent-grid'));
        assert.ok(post.mainHtml.includes('Live 27'));
        assert.ok(!post.mainHtml.includes('Phase 5'), 'the placeholder is gone');
    });

    test('activation on open subscribes the section to the read model', () => {
        const harness = createHarness();
        openHarness(harness);

        assert.strictEqual(harness.view.isVisible, true);
        assert.strictEqual(harness.readModel.listeners.size, 1, 'the visible section observes the read model');
    });
});

suite('Agent Dashboard — switch modes', () => {
    setup(() => { ChatWizardWorkspacePanel.close(); });
    teardown(() => { ChatWizardWorkspacePanel.close(); });

    test('Live 27 → Completed 12 → All 39 changes the cards and never collects again', () => {
        const harness = createHarness();
        const panel = openHarness(harness);
        const baselinePosts = harness.posts.length;

        panel.handleMessage({ type: 'setMode', mode: 'completed' });
        let post = lastPost(harness);
        assert.strictEqual(post.snapshot!.mode, 'completed');
        assert.strictEqual(cardCount(post.mainHtml), 12);
        assert.ok(post.mainHtml.includes('Completed 12'));

        panel.handleMessage({ type: 'setMode', mode: 'all' });
        post = lastPost(harness);
        assert.strictEqual(post.snapshot!.mode, 'all');
        assert.strictEqual(cardCount(post.mainHtml), 39, 'All shows both kinds in one grid');
        assert.ok(post.mainHtml.includes('cw-agent-card-live'));
        assert.ok(post.mainHtml.includes('cw-agent-card-completed'));

        panel.handleMessage({ type: 'setMode', mode: 'live' });
        post = lastPost(harness);
        assert.strictEqual(post.snapshot!.mode, 'live');
        assert.strictEqual(cardCount(post.mainHtml), 27);

        assert.strictEqual(harness.readModel.refreshes, 0, 'a mode switch is a re-render, never a query');
        assert.ok(harness.posts.length > baselinePosts);
        assert.deepStrictEqual(post.route, { section: 'agents', sub: 'live' }, 'the mode switch is not navigation');
    });

    test('a mode the model does not know is refused and the grid stays put', () => {
        const harness = createHarness();
        const panel = openHarness(harness);
        const before = cardCount(lastPost(harness).mainHtml);

        panel.handleMessage({ type: 'setMode', mode: 'everything' });

        assert.strictEqual(lastPost(harness).snapshot!.mode, 'live');
        assert.strictEqual(cardCount(lastPost(harness).mainHtml), before);
        assert.ok(harness.logs.some((line) => line.includes('everything')));
    });
});


suite('Agent Dashboard — card volume and activation', () => {
    setup(() => { ChatWizardWorkspacePanel.close(); });
    teardown(() => { ChatWizardWorkspacePanel.close(); });

    test('1 / 27 / 250 observations render exactly that many cards', () => {
        const cases: Array<[number, AgentRegistrySnapshot]> = [
            [1, buildAgentSnapshot({ live: [], completed: [], all: executionBatch(1) }, NOW, 1, [])],
            [27, canonicalSnapshot()],
            [250, buildAgentSnapshot({ live: [], completed: [], all: executionBatch(250) }, NOW, 1, [])],
        ];
        for (const [expected, snapshot] of cases) {
            const harness = createHarness(snapshot);
            openHarness(harness);
            const post = lastPost(harness);
            assert.strictEqual(cardCount(post.mainHtml), expected === 27 ? 27 : expected,
                `${expected} observations must render ${expected} cards`);
            assert.strictEqual(post.snapshot!.shown, expected);
            ChatWizardWorkspacePanel.close();
        }
    });

    test('a capped render announces "Showing N of M" instead of hiding rows silently', () => {
        const harness = createHarness(
            buildAgentSnapshot({ live: [], completed: [], all: executionBatch(250) }, NOW, 1, []),
            100,
        );
        openHarness(harness);

        const post = lastPost(harness);
        assert.strictEqual(cardCount(post.mainHtml), 100);
        assert.strictEqual(post.snapshot!.shown, 100);
        assert.strictEqual(post.snapshot!.total, 250);
        assert.ok(post.mainHtml.includes('Showing 100 of 250'));
    });

    test('activating a card opens the details drawer — Phase 8 supersedes the interim session open', () => {
        const harness = createHarness();
        const panel = openHarness(harness);

        // Phase 5 opened the parent session here. Phase 8 rewrote that assertion:
        // a card click inspects, it does not navigate (Appendix G.1).
        panel.handleMessage({ type: 'openAgentDetails', executionId: 'live-running-0', region: 'card' });

        assert.deepStrictEqual(harness.executed, [], 'a card click no longer runs chatwizard.openSession');
        assert.strictEqual(harness.readModel.refreshes, 0, 'opening details is not a refresh');
        assert.strictEqual(lastPost(harness).snapshot!.drawer.open, true, 'the drawer is open instead');

        // The retired message is not a second activation path.
        const postsBefore = harness.posts.length;
        panel.handleMessage({ type: 'activateCard', sessionId: 'session-42' });
        assert.deepStrictEqual(harness.executed, [], 'the superseded intent does nothing at all');
        assert.strictEqual(harness.posts.length, postsBefore, 'and it is not even acknowledged');
    });
});

suite('Agent Dashboard — summary strip (Phase 6)', () => {
    setup(() => { ChatWizardWorkspacePanel.close(); });
    teardown(() => { ChatWizardWorkspacePanel.close(); });

    test('the roadmap Live example reads 27 need attention · 18 running · 4 waiting · 2 stuck · 1 failed · 2 completed', () => {
        // The roadmap's own header mock: 27 executions, 18/4/2/1/2. The strip is an
        // engine function (`renderSummaryStrip(summarise(...))`) — exactly what the
        // section renders — so the example is exercised on the 27 rows it describes.
        const set = roadmapLiveSet();
        assert.strictEqual(set.length, 27);
        const reading = summaryReading(renderSummaryStrip(summarise(set, 'live')));
        assert.strictEqual(reading,
            '27 need attention · 18 running · 4 waiting · 2 stuck · 1 failed · 2 completed');

        // In the workspace the Live page states its own scope: the two completed rows
        // are cards in Completed, so the Live total is the card count (never a number
        // the grid contradicts — manual step 1).
        const harness = createHarness(snapshotFrom(set, roadmapCompletedSet()));
        openHarness(harness);
        const post = lastPost(harness);
        assert.strictEqual(cardCount(post.mainHtml), 25, 'the terminal rows are not Live cards');
        assert.strictEqual(summaryReading(post.mainHtml),
            '25 need attention · 18 running · 4 waiting · 2 stuck · 1 failed');
        assert.strictEqual(post.snapshot!.filteredSummary.total, 25, 'the posted summary is the cards on screen');

        // …and the pair really is in the Completed scope, counted there — as is the
        // failed row, because a failure is terminal too and may sit in both scopes
        // (E.1: still Live until acknowledged, already Completed because it ended).
        harness.deps.agents!.handleMessage({ type: 'setMode', mode: 'completed' });
        const completed = lastPost(harness);
        assert.strictEqual(cardCount(completed.mainHtml), 15,
            '2 concluded rows + 1 terminal failure + 12 completed rows');
        assert.ok(summaryReading(completed.mainHtml).startsWith('15 completed · '));
    });

    test('the Addition Completed example reads 12 completed · 9 succeeded · 2 failed · 1 partial and 9 of 12', () => {
        const harness = createHarness(snapshotFrom([], roadmapCompletedSet()), 500);
        const panel = openHarness(harness);
        panel.handleMessage({ type: 'setMode', mode: 'completed' });

        const post = lastPost(harness);
        assert.strictEqual(cardCount(post.mainHtml), 12);
        assert.strictEqual(summaryReading(post.mainHtml), '12 completed · 9 succeeded · 2 failed · 1 partial');
        assert.ok(post.mainHtml.includes('9 of 12 with known outcome'));
        assert.ok(post.mainHtml.includes('data-success-rate="75"'));
        assert.ok(post.mainHtml.includes('data-known-outcomes="12"'));
        assert.ok(!post.mainHtml.includes('data-summary-block="live"'), 'Completed carries no status block');
        assert.strictEqual(harness.readModel.refreshes, 0, 'the strip never queries anything');
    });

    test('regression guard: all-unknown outcomes state "no known outcome yet", never 0 %', () => {
        const unknownOnly = Array.from({ length: 5 }, (_value, index) => makeExecution({
            executionId: `unknown-${index}`,
            status: 'completed',
            startedAt: '2026-12-13T09:00:00.000Z',
            endedAt: '2026-12-13T10:00:00.000Z',
            outcome: { kind: 'unknown', basis: 'none', confidence: 'low' },
        }));
        const harness = createHarness(snapshotFrom([], unknownOnly));
        const panel = openHarness(harness);
        panel.handleMessage({ type: 'setMode', mode: 'completed' });

        const post = lastPost(harness);
        assert.strictEqual(cardCount(post.mainHtml), 5);
        assert.ok(post.mainHtml.includes('no known outcome yet'));
        assert.ok(!post.mainHtml.includes('0% success'), 'a scope with no evidence is not a scope that failed');
        assert.strictEqual(summaryReading(post.mainHtml), '5 completed · 5 unknown',
            'unknown is its own bucket (read from the attribute, where the dot is entity-escaped)');
        assert.strictEqual(post.snapshot!.filteredSummary.successRate?.percent, null);
        assert.strictEqual(post.snapshot!.filteredSummary.successRate?.knownCount, 0);
    });

    test('regression guard: an unknown outcome is never counted as a failure in the rate', () => {
        const mixed = [
            makeExecution({
                executionId: 'ok',
                endedAt: '2026-12-13T10:00:00.000Z',
                outcome: { kind: 'succeeded', basis: 'terminal-record', confidence: 'high' },
            }),
            makeExecution({
                executionId: 'bad',
                endedAt: '2026-12-13T10:00:00.000Z',
                outcome: { kind: 'failed', basis: 'tool-error', confidence: 'high' },
            }),
            ...Array.from({ length: 8 }, (_value, index) => makeExecution({
                executionId: `quiet-${index}`,
                endedAt: '2026-12-13T10:00:00.000Z',
                outcome: { kind: 'unknown', basis: 'none', confidence: 'low' },
            })),
        ];
        const harness = createHarness(snapshotFrom([], mixed));
        const panel = openHarness(harness);
        panel.handleMessage({ type: 'setMode', mode: 'completed' });

        const post = lastPost(harness);
        assert.ok(post.mainHtml.includes('1 of 2 with known outcome'), 'the eight unknowns are not failures');
        assert.ok(post.mainHtml.includes('data-success-rate="50"'));
    });

    test('regression guard: mixed demo + real rows show the real summary and the demo marker', () => {
        const rows = [
            makeExecution({ executionId: 'real', isDemo: false, tokens: { input: 10, output: 10, total: 20, level: 'green', estimated: false } }),
            makeExecution({ executionId: 'demo', isDemo: true, tokens: { input: 1000, output: 1000, total: 2000, level: 'green', estimated: false } }),
        ];
        const harness = createHarness(snapshotFrom(rows));
        openHarness(harness);

        const post = lastPost(harness);
        assert.ok(post.mainHtml.includes('2 need attention'), 'both rows are counted — nothing is hidden');
        assert.ok(post.mainHtml.includes('2,020 tokens'), 'the summary is the real token total');
        assert.ok(post.mainHtml.includes('demo data'), 'the strip admits that synthetic data is present');
    });
});

suite('Agent Dashboard — regression guards', () => {
    setup(() => { ChatWizardWorkspacePanel.close(); });
    teardown(() => { ChatWizardWorkspacePanel.close(); });

    test('the default mode is Live even when completed history exists', () => {
        const harness = createHarness();
        openHarness(harness);

        assert.strictEqual(harness.view.mode, 'live');
        const post = lastPost(harness);
        assert.strictEqual(post.snapshot!.mode, 'live');
        assert.ok(post.mainHtml.includes('aria-selected="true" tabindex="0">Live 27'));
    });

    test('a panel showing Chats does nothing while agent data changes', () => {
        const harness = createHarness();
        const panel = openHarness(harness);
        panel.handleMessage({ type: 'navigate', section: 'chats', sub: 'search' });
        const postsAfterLeaving = harness.posts.length;
        assert.strictEqual(harness.readModel.listeners.size, 0, 'leaving the Agents section releases the subscription');

        harness.readModel.publish(canonicalSnapshot());

        assert.strictEqual(harness.posts.length, postsAfterLeaving, 'no work is done for a hidden section');
        assert.strictEqual(lastPost(harness).snapshot, null, 'the Chats page carries no agent snapshot');
    });

    test('closing the panel releases the section and its read-model subscription', () => {
        const harness = createHarness();
        const panel = openHarness(harness);
        assert.strictEqual(harness.readModel.listeners.size, 1);

        panel.dispose();

        assert.strictEqual(ChatWizardWorkspacePanel.isOpen(), false);
        assert.strictEqual(harness.readModel.listeners.size, 0, 'no listener survives the panel');
        assert.strictEqual(harness.view.isVisible, false);
    });

    test('the workspace document names no external host', () => {
        const html = renderWorkspaceShell({ state: createWorkspaceState(), context: { agentsEnabled: true } });
        assert.ok(html.includes("default-src 'none'"));
        assert.ok(html.includes("img-src data:"));
        const external = /(src|href)="(https?:)?\/\//i.exec(html);
        assert.strictEqual(external, null, 'no external resource may be referenced');
        assert.ok(!html.includes('cdn'), 'no CDN reference in the document');
    });

    test('the section renders the CSP-safe card markup, not a script hook', () => {
        const harness = createHarness();
        openHarness(harness);
        const post = lastPost(harness);

        assert.ok(!/<script/i.test(post.mainHtml), 'the agent section ships no script of its own');
        assert.ok(!post.mainHtml.includes('onclick'), 'no inline event handler attributes');
    });

/* ── Phase 9: refresh model, signature guard & the 1 Hz ticker ────────────── */

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Poll until `predicate` holds. A real 1 Hz timer (here 5 ms) runs on the host's
 * event loop, so a fixed sleep is a flake waiting to happen on a loaded machine;
 * this waits for the observable outcome and still fails on a genuine hang.
 */
async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) { return true; }
        await sleep(10);
    }
    return predicate();
}

suite('Agent Dashboard — Phase 9 refresh & ticker', () => {
    setup(() => { ChatWizardWorkspacePanel.close(); });
    teardown(() => { ChatWizardWorkspacePanel.close(); });

    test('an identical snapshot is not posted again; one changed execution is posted once', () => {
        const harness = createHarness();
        openHarness(harness);
        const baseline = harness.posts.length;

        harness.readModel.publish(canonicalSnapshot());
        assert.strictEqual(harness.posts.length, baseline, 'an unchanged payload is skipped');

        const changed = canonicalSnapshot();
        // A Live page renders live executions only: change a row the grid shows.
        const target = changed.all.findIndex((execution) => execution.endedAt === undefined);
        assert.ok(target >= 0, 'the fixture has a live execution');
        changed.all = changed.all.map((execution, index) => index === target
            ? { ...execution, goal: 'A goal that changed' }
            : execution);
        harness.readModel.publish(changed);
        assert.strictEqual(harness.posts.length, baseline + 1, 'one changed execution → exactly one post');
        assert.ok(lastPost(harness).mainHtml.includes('A goal that changed'));
    });

    test('the 1 Hz ticker posts a patch only when a visible value moved, and stops on dispose', async () => {
        const clock = { now: NOW_DATE };
        const readModel = new StubReadModel(canonicalSnapshot());
        const posts: unknown[] = [];
        const view = new AgentDashboardView({
            readModel,
            maxCards: () => 500,
            loadViewState: () => undefined,
            saveViewState: () => undefined,
            executeCommand: () => Promise.resolve(),
            now: () => clock.now,
            getThresholds: () => ({ activityWindowMinutes: 120, stuckAfterMinutes: 10 }),
        });
        const panel = ChatWizardWorkspacePanel.show({
            defaultSection: () => 'agents',
            isAgentsEnabled: () => true,
            agents: view,
            loadPersistedState: () => undefined,
            savePersistedState: () => undefined,
            executeCommand: () => Promise.resolve(),
            post: (message) => { posts.push(message); },
            tickMs: 5,
            log: () => undefined,
            onUnsupported: () => undefined,
        });
        assert.ok(panel, 'the workspace opens in this host');
        panel!.handleMessage({ type: 'ready' });
        const baseline = posts.length;

        await sleep(40);
        assert.strictEqual(posts.length, baseline, 'an unmoving clock ticks without posting');

        const tickMessages = () => posts.slice(baseline)
            .filter((message) => (message as { type?: string }).type === 'agentsTick');
        clock.now = new Date(clock.now.getTime() + 3 * 60_000);
        assert.ok(await waitFor(() => tickMessages().length > 0), 'a moved clock produces one patch');
        await sleep(60);
        const ticks = tickMessages();
        assert.strictEqual(ticks.length, 1, 'one elapsed change → one patch; later ticks are idle');
        const tick = ticks[0] as { cards: Array<{ cellId: string; html: string }>; generation: number };
        assert.ok(tick.cards.length > 0, 'the patch carries the changed cards');
        assert.ok(tick.cards[0].html.includes('data-card-cell='));
        assert.strictEqual(tick.generation, readModel.snapshot.generation);

        panel!.dispose();
        const afterDispose = posts.length;
        clock.now = new Date(clock.now.getTime() + 10 * 60_000);
        await sleep(120);
        assert.strictEqual(posts.length, afterDispose, 'dispose stops the ticker');
        view.dispose();
    });
});

});
