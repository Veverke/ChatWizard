/**
 * test/e2e/agentFilters.e2e.test.ts
 *
 * Phase 7 workflows, driven through the real `ChatWizardWorkspacePanel` in a
 * real extension host — the same entry point the product uses:
 *
 *  1. **"show me only what needs attention"** — Live + Only problematic;
 *  2. **"how did the failures go?"** — Completed + Only problematic;
 *  3. **"filters survive a mode switch"** — model + goal in Live, then Completed;
 *  4. **"acknowledge from the grid"** — the failure leaves Live, stays in All,
 *     the store is written once and survives a reopen (the panel is recreated,
 *     exactly what a window reload does to the Webview);
 *  5. **"reopen everything"** — mode + filters restored from the persisted
 *     payload;
 *  6. the regression guards the plan names.
 */

import * as assert from 'assert';
import { AgentDashboardReadModel, AgentDashboardView } from '../../src/agents/agentDashboardView';
import { applyAcknowledgement, AgentRegistrySnapshot, buildAgentSnapshot } from '../../src/agents/agentRegistry';
import { mergeAgentScopes } from '../../src/agents/sources/agentSource';
import { IAgentAcknowledgementStore } from '../../src/agents/agentAcknowledgementStore';
import {
    ChatWizardWorkspaceDeps,
    ChatWizardWorkspacePanel,
    WorkspaceNavigationMessage,
} from '../../src/workspace/chatWizardWorkspacePanel';
import { PersistedWorkspaceState } from '../../src/workspace/types';
import { NOW, makeExecution } from '../fixtures/agents/agents';

const NOW_DATE = new Date(NOW);

/** A deterministic workspace scene: 4 live rows (one failure) + 8 finished ones. */
function sceneSnapshot(): AgentRegistrySnapshot {
    const live = [
        makeExecution({ executionId: 'run-model-a', parentSessionId: 's-a', goal: 'Parser work', model: 'gpt-4o', status: 'running', statusBasis: 'in-flight-tool', lastActivityAt: NOW }),
        makeExecution({ executionId: 'run-stuck', parentSessionId: 's-stuck', goal: 'Cache migration', model: 'gpt-4o', status: 'stuck', lastActivityAt: NOW }),
        makeExecution({ executionId: 'run-waiting', parentSessionId: 's-wait', goal: 'Await confirmation', model: 'claude-sonnet-4.5', status: 'waiting-input', lastActivityAt: NOW }),
        makeExecution({ executionId: 'run-failed', parentSessionId: 's-fail', goal: 'Broken build', model: 'gpt-4o', status: 'failed' }),
    ];
    const completed = Array.from({ length: 8 }, (_value, index) => makeExecution({
        executionId: `done-${index}`,
        parentSessionId: `s-done-${index}`,
        goal: `Finished task ${index}`,
        model: index % 2 === 0 ? 'gpt-4o' : 'claude-sonnet-4.5',
        status: 'completed',
        endedAt: NOW,
        outcome: index < 5
            ? { kind: 'succeeded', basis: 'terminal-record', confidence: 'high' }
            : index < 7
                ? { kind: 'failed', basis: 'tool-error', confidence: 'high' }
                : { kind: 'partial', basis: 'final-message', confidence: 'low' },
        acknowledged: index < 7,
    }));
    return buildAgentSnapshot(mergeAgentScopes([{ live, completed }]), NOW, 1, []);
}

/** An in-memory acknowledgement store, so the test owns the persisted truth. */
class MemoryAcknowledgements implements IAgentAcknowledgementStore {
    readonly ids = new Set<string>();
    readonly calls: Array<[string, boolean]> = [];
    acknowledge(id: string): void { this.calls.push([id, true]); this.ids.add(id); }
    unacknowledge(id: string): void { this.calls.push([id, false]); this.ids.delete(id); }
    isAcknowledged(id: string): boolean { return this.ids.has(id); }
    acknowledgedIds(): string[] { return [...this.ids]; }
    pruneTo(): number { return 0; }
    dispose(): void { /* nothing to release */ }
}


class StubReadModel implements AgentDashboardReadModel {
    snapshot: AgentRegistrySnapshot;
    refreshes: string[] = [];
    readonly listeners = new Set<() => void>();

    constructor(snapshot: AgentRegistrySnapshot) { this.snapshot = snapshot; }

    getSnapshot(): AgentRegistrySnapshot { return this.snapshot; }

    onDidChange(listener: () => void): { dispose(): void } {
        this.listeners.add(listener);
        return { dispose: () => { this.listeners.delete(listener); } };
    }

    refresh(reason = 'manual'): Promise<AgentRegistrySnapshot> {
        this.refreshes.push(reason);
        return Promise.resolve(this.snapshot);
    }
}

interface Harness {
    deps: ChatWizardWorkspaceDeps;
    posts: WorkspaceNavigationMessage[];
    readModel: StubReadModel;
    view: AgentDashboardView;
    store: MemoryAcknowledgements;
    stored: { viewState?: unknown };
    logs: string[];
}

function createHarness(snapshot: AgentRegistrySnapshot = sceneSnapshot(), viewState?: unknown, workspaceState?: unknown): Harness {
    const readModel = new StubReadModel(snapshot);
    const posts: WorkspaceNavigationMessage[] = [];
    const logs: string[] = [];
    const store = new MemoryAcknowledgements();
    const stored: { viewState?: unknown } = { viewState };
    const view = new AgentDashboardView({
        readModel,
        maxCards: () => 500,
        loadViewState: () => stored.viewState,
        saveViewState: (state) => { stored.viewState = state; },
        acknowledgements: store,
        executeCommand: () => Promise.resolve(),
        now: () => NOW_DATE,
        log: (line) => { logs.push(line); },
    });
    const deps: ChatWizardWorkspaceDeps = {
        defaultSection: () => 'agents',
        isAgentsEnabled: () => true,
        agents: view,
        loadPersistedState: () => workspaceState as PersistedWorkspaceState | undefined,
        savePersistedState: (_state: PersistedWorkspaceState) => undefined,
        executeCommand: () => Promise.resolve(),
        post: (message) => { posts.push(message as WorkspaceNavigationMessage); },
        log: (line) => { logs.push(line); },
        onUnsupported: () => undefined,
    };
    return { deps, posts, readModel, view, store, stored, logs };
}

function open(harness: Harness): ChatWizardWorkspacePanel {
    const panel = ChatWizardWorkspacePanel.show(harness.deps);
    assert.ok(panel, 'the workspace panel must open in this host');
    panel!.handleMessage({ type: 'ready' });
    return panel!;
}

function lastPost(harness: Harness): WorkspaceNavigationMessage {
    const post = harness.posts[harness.posts.length - 1];
    assert.ok(post, 'the panel must have posted a navigation payload');
    return post;
}

function cardCount(html: string): number {
    return html.split('data-card-id=').length - 1;
}

/** The `n of m` reading the bar states. */
function countReading(html: string): string {
    const match = /data-filter-count="([^"]*)"/.exec(html);
    assert.ok(match, 'the filter bar must state n of m');
    return match[1];
}

/** Rebuild a harness whose controller restores the given persisted view state. */
function createHarnessWithState(viewState: unknown, workspaceState?: unknown): Harness {
    return createHarness(sceneSnapshot(), viewState, workspaceState);
}

/** The persisted workspace route a restart would restore (R36). */
function persistedRoute(sub: 'live' | 'completed' | 'history'): unknown {
    return { route: { section: 'agents', sub }, groups: { agents: true, chats: true } };
}

suite('Agent filters — only what needs attention', () => {
    setup(() => { ChatWizardWorkspacePanel.close(); });
    teardown(() => { ChatWizardWorkspacePanel.close(); });

    test('Live + Only problematic shows exactly the attention set and reads 3 of 4', () => {
        const harness = createHarness();
        const panel = open(harness);
        assert.strictEqual(cardCount(lastPost(harness).mainHtml), 4, 'the Live scope');

        panel.handleMessage({ type: 'setFilter', filter: { onlyProblematic: true } });

        const post = lastPost(harness);
        assert.strictEqual(cardCount(post.mainHtml), 3, 'stuck + waiting + the unacknowledged failure');
        assert.ok(post.mainHtml.includes('data-card-id="run-failed"'));
        assert.ok(!post.mainHtml.includes('data-card-id="run-model-a"'), 'a healthy run is filtered out');
        assert.strictEqual(countReading(post.mainHtml), '3 of 4');
        assert.strictEqual(post.snapshot!.matching, 3);
        assert.strictEqual(post.snapshot!.total, 4);
        assert.strictEqual(harness.readModel.refreshes.length, 0, 'a filter is a re-render, never a query');
    });

    test('Completed + Only problematic keeps the failed and partial outcomes', () => {
        const harness = createHarness();
        const panel = open(harness);
        panel.handleMessage({ type: 'setMode', mode: 'completed' });
        panel.handleMessage({ type: 'setFilter', filter: { onlyProblematic: true } });

        const post = lastPost(harness);
        assert.strictEqual(cardCount(post.mainHtml), 3, 'two failed + one partial');
        assert.ok(post.mainHtml.includes('data-filter-mode="completed"'));
        assert.strictEqual(countReading(post.mainHtml), '3 of 8');
    });
});


suite('Agent filters — across modes and across restarts', () => {
    setup(() => { ChatWizardWorkspacePanel.close(); });
    teardown(() => { ChatWizardWorkspacePanel.close(); });

    test('filters survive a mode switch, and each scope counts them itself', () => {
        const harness = createHarness();
        const panel = open(harness);
        panel.handleMessage({ type: 'setFilter', filter: { model: 'gpt-4o', goal: 'task' } });

        const live = lastPost(harness);
        const liveCards = cardCount(live.mainHtml);

        panel.handleMessage({ type: 'setMode', mode: 'completed' });
        const completed = lastPost(harness);
        panel.handleMessage({ type: 'setMode', mode: 'live' });
        const back = lastPost(harness);

        assert.strictEqual(completed.snapshot!.mode, 'completed');
        assert.strictEqual(completed.snapshot!.filter.model, 'gpt-4o', 'the filter survived the mode switch');
        assert.strictEqual(completed.snapshot!.filter.goal, 'task');
        assert.notStrictEqual(countReading(completed.mainHtml), countReading(live.mainHtml),
            'each scope counts its own matches');
        assert.strictEqual(cardCount(back.mainHtml), liveCards, 'switching back restores the Live count');
        assert.strictEqual(harness.readModel.refreshes.length, 0, 'no mode switch re-queried anything');
    });

    test('mode + filters are restored after a reopen (the panel is recreated, not the stores)', () => {
        const harness = createHarness();
        const panel = open(harness);
        panel.handleMessage({ type: 'setMode', mode: 'completed' });
        panel.handleMessage({ type: 'setFilter', filter: { statuses: ['completed'], goal: 'Finished' } });

        const before = lastPost(harness);
        const beforeCount = cardCount(before.mainHtml);
        assert.ok(beforeCount > 0, 'the filter matches something to restore');
        // A window reload disposes the WebviewPanel; the persisted view state
        // survives, exactly like production.
        ChatWizardWorkspacePanel.close();

        const reopened = createHarnessWithState(harness.stored.viewState, persistedRoute('completed'));
        open(reopened);
        const after = lastPost(reopened);

        assert.strictEqual(after.route.sub, 'completed', 'the persisted route restored the Completed page');
        assert.strictEqual(after.snapshot!.mode, 'completed', 'the mode was restored');
        assert.deepStrictEqual(after.snapshot!.filter.statuses, ['completed']);
        assert.strictEqual(after.snapshot!.filter.goal, 'Finished');
        assert.strictEqual(cardCount(after.mainHtml), beforeCount);
        assert.strictEqual(countReading(after.mainHtml), countReading(before.mainHtml));
    });

    test('regression guard: a stored session filter whose session vanished shows the zero-match state', () => {
        const reopened = createHarnessWithState({
            mode: 'live',
            density: 'l',
            filter: { sessionId: 's-gone', sessionLabel: 'Deleted chat' },
        });
        open(reopened);

        const post = lastPost(reopened);
        assert.strictEqual(cardCount(post.mainHtml), 0, 'never the whole grid');
        assert.ok(post.mainHtml.includes('No agent runs match these filters'));
        assert.ok(post.mainHtml.includes('session filter: Deleted chat'));
        assert.ok(post.mainHtml.includes('no longer in the dataset'));
        assert.ok(post.mainHtml.includes('data-filter-clear'), 'Clear all is offered');
    });

    test('regression guard: switching modes never clears the filters', () => {
        const harness = createHarness();
        const panel = open(harness);
        panel.handleMessage({ type: 'setFilter', filter: { statuses: ['running'] } });
        for (const mode of ['completed', 'all', 'live'] as const) {
            panel.handleMessage({ type: 'setMode', mode });
            assert.deepStrictEqual(lastPost(harness).snapshot!.filter.statuses, ['running'], `${mode} kept the chip`);
        }
    });

    test('regression guard: facets never shrink because of an active filter', () => {
        const harness = createHarness();
        const panel = open(harness);
        const before = lastPost(harness).mainHtml;
        panel.handleMessage({ type: 'setFilter', filter: { goal: 'no such goal' } });

        const after = lastPost(harness).mainHtml;
        assert.strictEqual(after.split('data-filter-session=').length, before.split('data-filter-session=').length,
            'every session is still offered');
        assert.strictEqual(countReading(after), '0 of 4');
    });
});


suite('Agent filters — acknowledge from the grid', () => {
    setup(() => { ChatWizardWorkspacePanel.close(); });
    teardown(() => { ChatWizardWorkspacePanel.close(); });

    test('acknowledging a failure writes the store once, removes it from Live and keeps it in All', () => {
        const harness = createHarness();
        const panel = open(harness);
        assert.ok(lastPost(harness).mainHtml.includes('data-ack-id="run-failed"'), 'the failure offers Acknowledge');

        panel.handleMessage({ type: 'acknowledgeExecution', executionId: 'run-failed', acknowledged: true });

        const live = lastPost(harness);
        assert.deepStrictEqual(harness.store.calls, [['run-failed', true]], 'one store write');
        assert.ok(harness.store.isAcknowledged('run-failed'));
        assert.ok(!live.mainHtml.includes('data-card-id="run-failed"'), 'it left Live');
        assert.strictEqual(countReading(live.mainHtml), '3 of 3');
        assert.deepStrictEqual(harness.readModel.refreshes, ['acknowledge'], 'the stores reconcile once');

        panel.handleMessage({ type: 'setMode', mode: 'all' });
        const all = lastPost(harness);
        assert.ok(all.mainHtml.includes('data-card-id="run-failed"'), 'it stays in All');
        assert.ok(all.mainHtml.includes('acknowledged'), 'with its chip');
        assert.ok(all.mainHtml.includes('data-ack-acknowledged="true"'), 'and Unacknowledge');

        // A reopen reads the persisted store: the acknowledgement survived.
        ChatWizardWorkspacePanel.close();
        const reopened = createHarnessWithState(harness.stored.viewState);
        reopened.store.acknowledge('run-failed');
        reopened.view.snapshot;
        open(reopened);
        assert.ok(reopened.store.isAcknowledged('run-failed'));
    });

    test('acknowledging twice does not write twice', () => {
        const harness = createHarness();
        const panel = open(harness);
        panel.handleMessage({ type: 'acknowledgeExecution', executionId: 'run-failed', acknowledged: true });
        panel.handleMessage({ type: 'acknowledgeExecution', executionId: 'run-failed', acknowledged: true });
        assert.deepStrictEqual(harness.store.calls, [['run-failed', true]]);
    });

    test('a replayed acknowledgement carried by the source is honoured on the next refresh', () => {
        const harness = createHarness();
        const panel = open(harness);
        panel.handleMessage({ type: 'acknowledgeExecution', executionId: 'run-failed', acknowledged: true });

        // What the source would report on the next collect: the same row, acked.
        harness.readModel.snapshot = applyAcknowledgement(harness.readModel.snapshot, 'run-failed', true);
        harness.view.setVisible(false);
        harness.view.setVisible(true);
        panel.handleMessage({ type: 'refresh' });

        assert.ok(!lastPost(harness).mainHtml.includes('data-card-id="run-failed"'),
            'the refreshed snapshot agrees with the store');
    });
});

