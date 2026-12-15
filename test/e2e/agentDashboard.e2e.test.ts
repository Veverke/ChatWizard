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
import { mergeAgentScopes } from '../../src/agents/sources/agentSource';
import {
    ChatWizardWorkspaceDeps,
    ChatWizardWorkspacePanel,
    WorkspaceNavigationMessage,
} from '../../src/workspace/chatWizardWorkspacePanel';
import { createWorkspaceState } from '../../src/workspace/workspaceNavigation';
import { renderWorkspaceShell } from '../../src/workspace/workspaceShellRenderer';
import { PersistedWorkspaceState } from '../../src/workspace/types';
import { NOW, completedSet, executionBatch, liveSet } from '../fixtures/agents/agents';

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

    test('activating a card opens the parent session (the interim Phase 5 behaviour)', () => {
        const harness = createHarness();
        const panel = openHarness(harness);

        panel.handleMessage({ type: 'activateCard', sessionId: 'session-42' });

        assert.deepStrictEqual(harness.executed, [['chatwizard.openSession', { id: 'session-42' }]],
            'the same summary-shaped invocation the tree view performs — the command reads `summary.id`');
        assert.strictEqual(harness.readModel.refreshes, 0, 'activation is not a refresh');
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
});
