/**
 * test/e2e/workspaceShell.e2e.test.ts
 *
 * Phase 4 workflows, driven against the real extension host:
 *
 *  1. the **feasibility spike** (R32) — extension activation, command
 *     invocation, `createWebviewPanel()` availability and a real two-way
 *     message round-trip in an editor Webview;
 *  2. **"open the workspace and move between areas"** — one panel, `navigation`
 *     posted, `agents/live` → `chats/search`, still one panel;
 *  3. **"collapsing a group keeps my page"** — route and main region unchanged;
 *  4. **"deep link"** — `chatwizard.showAgentDashboard` routes to `agents/live`;
 *  5. **"restart (panel lifecycle)"** — route/expansion survive a dispose and
 *     recreate through the persisted payload;
 *  6. the regression guards the plan names.
 *
 * The *Agents window* half of R32 is an interactive check (manual step 6): this
 * file records the VS Code build it ran on and the Agents-window command
 * surface that build exposes, so the manual finding has a date and a build
 * beside it instead of an assumption.
 */

import * as assert from 'assert';
import * as vscode from 'vscode';
import {
    ChatWizardWorkspaceDeps,
    ChatWizardWorkspacePanel,
    WORKSPACE_VIEW_TYPE,
    WorkspaceNavigationMessage,
} from '../../src/workspace/chatWizardWorkspacePanel';
import { PersistedWorkspaceState } from '../../src/workspace/types';

// ── Helpers ─────────────────────────────────────────────────────────────────

/** Wait for the next webview message that matches `predicate`, or fail. */
function nextMessage(
    panel: vscode.WebviewPanel,
    predicate: (message: any) => boolean,
    timeoutMs = 10000,
): Promise<any> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            subscription.dispose();
            reject(new Error('timed out waiting for a webview message'));
        }, timeoutMs);
        const subscription = panel.webview.onDidReceiveMessage((message) => {
            if (!predicate(message)) { return; }
            clearTimeout(timer);
            subscription.dispose();
            resolve(message);
        });
    });
}

/**
 * The view type of a webview tab.
 *
 * VS Code namespaces the type it shows on `TabInputWebview.viewType`
 * (`mainThreadWebview-<type>` in the build this suite runs on), so match both
 * the bare type and the namespaced form instead of trusting one spelling.
 */
function viewTypeOf(tab: vscode.Tab): string | undefined {
    const input = tab.input as { viewType?: unknown } | undefined;
    return input && typeof input.viewType === 'string' ? input.viewType : undefined;
}

function isWorkspaceTab(tab: vscode.Tab): boolean {
    const viewType = viewTypeOf(tab);
    return viewType === WORKSPACE_VIEW_TYPE || viewType === `mainThreadWebview-${WORKSPACE_VIEW_TYPE}`;
}

/**
 * How many `chatwizardWorkspace` webview tabs exist right now.
 *
 * `undefined` when the host exposes no tab model at all: the CLI-launched test
 * host has been observed to run without tab groups, and a `0` there would be a
 * silent false negative. The panel singleton still proves "exactly one panel";
 * tab assertions are skipped, never faked.
 */
function workspaceTabCount(): number | undefined {
    const groups = vscode.window.tabGroups?.all;
    if (!groups || groups.length === 0) { return undefined; }
    return groups.flatMap((group) => group.tabs).filter(isWorkspaceTab).length;
}

/** Close every workspace tab, including one opened by the real extension. */
async function closeWorkspaceTabs(): Promise<void> {
    const groups = vscode.window.tabGroups?.all;
    if (!groups) { return; }
    const tabs = groups.flatMap((group) => group.tabs).filter(isWorkspaceTab);
    if (tabs.length === 0) { return; }
    try {
        // Bounded: the workbench can leave this promise pending while it shuts
        // the window down, and a hanging teardown fails the run as a timeout.
        // `close()` is invoked inside the raced promise so the timer exists even
        // when the call itself blocks the host for a moment.
        await Promise.race([
            Promise.resolve().then(() => vscode.window.tabGroups.close(tabs, true)),
            new Promise((resolve) => setTimeout(resolve, 750)),
        ]);
    } catch {
        // A host without tab closing support still gets the panel disposed above.
    }
}


/**
 * Poll the workspace tab count until `predicate` holds.
 *
 * The workbench registers a created webview's tab a moment after
 * `createWebviewPanel` returns, so a synchronous read right after the command
 * can legitimately see the previous count. Bounded, never a sleep-and-hope.
 *
 * Observe **before** testing the deadline: the first version sampled the count
 * at the end of each iteration, so the sample taken when the deadline expired
 * was reported in the failure message without ever being tested. On a host that
 * announced itself unresponsive for ~3 s the tab did appear — and the helper
 * still failed with the contradictory `timed out … (tab count 1)`. The loop now
 * tests every sample it takes; 5 s tolerates a briefly unresponsive host
 * without weakening the assertion (`undefined` = no tab model, still skipped).
 */
async function waitForWorkspaceTabs(
    predicate: (count: number | undefined) => boolean,
    what: string,
    timeoutMs = 5000,
): Promise<number | undefined> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const count = workspaceTabCount();
        if (predicate(count)) { return count; }
        if (Date.now() >= deadline) {
            assert.fail(`timed out waiting for ${what} (tab count ${String(count)})`);
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
}

/**
 * A harness that drives the real `ChatWizardWorkspacePanel` (a real editor
 * Webview) while keeping every host dependency injectable, so the assertions do
 * not depend on the machine's saved route or on commands doing real work.
 *
 * `post` is the panel's transport seam: the payloads the panel would send to
 * the webview are collected here. The webview itself may also post `ready`,
 * which re-posts the current state — hence assertions read the **last** payload.
 */
interface Harness {
    deps: ChatWizardWorkspaceDeps;
    posts: WorkspaceNavigationMessage[];
    saved: PersistedWorkspaceState[];
    stored: { current?: PersistedWorkspaceState };
    executed: string[];
    unsupported: string[];
    logs: string[];
}

function createHarness(overrides: Partial<ChatWizardWorkspaceDeps> = {}): Harness {
    const harness: Harness = {
        deps: undefined as unknown as ChatWizardWorkspaceDeps,
        posts: [],
        saved: [],
        stored: {},
        executed: [],
        unsupported: [],
        logs: [],
    };
    harness.deps = {
        defaultSection: () => 'agents',
        isAgentsEnabled: () => true,
        loadPersistedState: () => harness.stored.current,
        savePersistedState: (state) => {
            harness.saved.push(state);
            harness.stored.current = state;
        },
        executeCommand: (command) => {
            harness.executed.push(command);
            return Promise.resolve();
        },
        post: (message) => { harness.posts.push(message as WorkspaceNavigationMessage); },
        log: (line) => { harness.logs.push(line); },
        onUnsupported: (reason) => { harness.unsupported.push(reason); },
        ...overrides,
    };
    return harness;
}

function lastPost(harness: Harness): WorkspaceNavigationMessage {
    const post = harness.posts[harness.posts.length - 1];
    assert.ok(post, 'the panel must have posted a navigation payload');
    return post;
}

/** Open a harness-backed workspace and flush its initial `navigation` payload. */
function openHarness(harness: Harness): ChatWizardWorkspacePanel {
    const panel = ChatWizardWorkspacePanel.show(harness.deps);
    assert.ok(panel, 'the workspace panel must open in this host');
    panel!.handleMessage({ type: 'ready' });
    return panel!;
}



// ── R32 — the feasibility spike ─────────────────────────────────────────────

suite('Workspace shell — Phase 4 feasibility spike (R32)', () => {
    test('the host activates the extension and exposes editor Webviews', async () => {
        const extension = vscode.extensions.getExtension('Veverke.chatwizard');
        assert.ok(extension, 'ChatWizard must be installed in the test host');
        if (!extension!.isActive) { await extension!.activate(); }
        assert.ok(extension!.isActive, 'the extension must activate');

        assert.strictEqual(
            typeof vscode.window.createWebviewPanel,
            'function',
            'createWebviewPanel() must exist in the target host',
        );

        // Recorded, not asserted on: the interactive Agents-window check (manual
        // step 6) is the gate; this keeps the automated run's build documented.
        const commands = await vscode.commands.getCommands(true);
        const agentsWindowSurface = commands.filter((id) => /agent/i.test(id) && /(window|sessions)/i.test(id));
        console.log(`[phase-4 spike] VS Code ${vscode.version}; extension active=${extension!.isActive}; `
            + `agents-window command surface: ${agentsWindowSurface.length > 0 ? agentsWindowSurface.join(', ') : 'none exposed'}`);
    });

    test('a minimal two-tab editor Webview completes a two-way message round-trip', async () => {
        const panel = vscode.window.createWebviewPanel(
            'chatwizardFeasibilitySpike',
            'Chat Wizard feasibility spike',
            vscode.ViewColumn.Active,
            { enableScripts: true },
        );
        try {
            const hello = nextMessage(panel, (message) => message?.type === 'hello');
            panel.webview.html = `<!DOCTYPE html><html lang="en"><body>
<div role="tablist" aria-label="Sections">
  <button role="tab" aria-selected="true">Chats</button>
  <button role="tab" aria-selected="false">Agents</button>
</div>
<script>
  var vscode = acquireVsCodeApi();
  window.addEventListener('message', function (event) {
    if (event.data && event.data.type === 'ping') {
      vscode.postMessage({ type: 'pong', seen: event.data.value });
    }
  });
  vscode.postMessage({ type: 'hello' });
</script></body></html>`;
            await hello;

            const pong = nextMessage(panel, (message) => message?.type === 'pong');
            await panel.webview.postMessage({ type: 'ping', value: 42 });
            const echoed = await pong;
            assert.strictEqual(echoed.seen, 42, 'the webview must receive and answer a posted message');
        } finally {
            panel.dispose();
        }
    });

    test('the workspace and deep-link commands are registered', async () => {
        const commands = await vscode.commands.getCommands(true);
        for (const id of ['chatwizard.openWorkspace', 'chatwizard.showAgentDashboard']) {
            assert.ok(commands.includes(id), `${id} must be registered`);
        }
    });
});


// ── 1–3: open, navigate, collapse ───────────────────────────────────────────

suite('Workspace shell — open the workspace and move between areas', () => {
    setup(() => { ChatWizardWorkspacePanel.close(); });
    teardown(() => { ChatWizardWorkspacePanel.close(); });

    test('opens on agents/live and posts navigation for both groups', () => {
        const harness = createHarness();
        openHarness(harness);

        const post = lastPost(harness);
        assert.strictEqual(post.type, 'navigation');
        assert.deepStrictEqual(post.route, { section: 'agents', sub: 'live' });
        assert.strictEqual(post.snapshot, null, 'the Agents snapshot arrives in Phase 5');
        assert.deepStrictEqual(post.agents, { enabled: true });
        assert.strictEqual(post.announcement, 'Agents — Live Dashboard');
        assert.ok(post.navHtml.includes('data-toggle-group="agents"'));
        assert.ok(post.navHtml.includes('data-toggle-group="chats"'));
        assert.ok(post.mainHtml.includes('data-route="agents/live"'));
    });

    test('navigate { chats, search } patches the main region and keeps one panel', () => {
        const harness = createHarness();
        const panel = openHarness(harness);
        const tabs = workspaceTabCount();

        panel.handleMessage({ type: 'navigate', section: 'chats', sub: 'search' });

        const post = lastPost(harness);
        assert.deepStrictEqual(post.route, { section: 'chats', sub: 'search' });
        assert.ok(post.mainHtml.includes('data-route="chats/search"'));
        assert.ok(post.mainHtml.includes('Full-text and semantic search'));
        assert.ok(post.navHtml.includes('data-section="chats" data-sub="search" aria-current="page"'));
        assert.strictEqual(ChatWizardWorkspacePanel.current, panel, 'navigation never spawns a second panel');
        if (tabs !== undefined) {
            assert.strictEqual(workspaceTabCount(), tabs, 'navigation never opens a second tab');
        }

        const stored = harness.saved[harness.saved.length - 1];
        assert.deepStrictEqual(stored.route, { section: 'chats', sub: 'search' }, 'the route is persisted on change');
    });

    test('collapsing the active group keeps the page and the main region', () => {
        const harness = createHarness();
        const panel = openHarness(harness);
        panel.handleMessage({ type: 'navigate', section: 'chats', sub: 'analytics' });

        panel.handleMessage({ type: 'toggleGroup', id: 'chats' });

        const post = lastPost(harness);
        assert.deepStrictEqual(post.route, { section: 'chats', sub: 'analytics' }, 'collapsing is not navigation');
        assert.ok(post.mainHtml.includes('data-route="chats/analytics"'), 'the active page keeps rendering');
        assert.ok(/id="cw-entries-chats" role="list" hidden/.test(post.navHtml), 'the group is collapsed');
        assert.ok(/aria-expanded="false"/.test(post.navHtml));
        assert.deepStrictEqual(
            harness.saved[harness.saved.length - 1].groups,
            { agents: true, chats: false },
            'the expansion is persisted',
        );

        panel.handleMessage({ type: 'toggleGroup', id: 'chats' });
        assert.deepStrictEqual(lastPost(harness).route, { section: 'chats', sub: 'analytics' });
        assert.ok(/id="cw-entries-chats" role="list"(?! hidden)/.test(lastPost(harness).navHtml));
    });
});


// ── 3–4: deep links, the proxy and the disabled state ───────────────────────

suite('Workspace shell — interaction honesty', () => {
    setup(() => { ChatWizardWorkspacePanel.close(); });
    teardown(() => { ChatWizardWorkspacePanel.close(); });

    test('a deep link into a collapsed group expands it, so the landing page is visible', () => {
        const harness = createHarness();
        const panel = openHarness(harness);
        panel.handleMessage({ type: 'toggleGroup', id: 'agents' });
        assert.ok(/aria-expanded="false"/.test(lastPost(harness).navHtml));

        panel.handleMessage({ type: 'navigate', section: 'agents', sub: 'history' });

        const post = lastPost(harness);
        assert.deepStrictEqual(post.route, { section: 'agents', sub: 'history' });
        assert.ok(post.navHtml.includes('data-toggle-group="agents" aria-expanded="true"'));
    });

    test('the openWorkspace message routes exactly like a click', () => {
        const harness = createHarness();
        const panel = openHarness(harness);

        panel.handleMessage({ type: 'openWorkspace', section: 'chats', sub: 'timeline' });
        assert.deepStrictEqual(panel.state.route, { section: 'chats', sub: 'timeline' });

        panel.handleMessage({ type: 'openWorkspace', section: 'agents', sub: 'not-a-page' });
        assert.deepStrictEqual(panel.state.route, { section: 'agents', sub: 'live' });
        assert.deepStrictEqual(lastPost(harness).route, { section: 'agents', sub: 'live' });
    });

    test('the Chats proxy runs only the command the route table maps, and never fakes one', () => {
        const harness = createHarness();
        const panel = openHarness(harness);

        panel.handleMessage({ type: 'openChatsFeature', sub: 'analytics' });
        panel.handleMessage({ type: 'openChatsFeature', sub: 'entities' });
        panel.handleMessage({ type: 'openChatsFeature', sub: 'not-a-route' });

        assert.deepStrictEqual(harness.executed, ['chatwizard.showAnalytics'],
            'only the mapped command runs; `entities` has no entry point and an unknown route is refused');
        assert.ok(harness.logs.some((line) => line.includes('not-a-route')), 'the refused route is reported once');
    });

    test('a disabled Agent Observatory is explained in the Agents region, not hidden', () => {
        const harness = createHarness({ isAgentsEnabled: () => false });
        openHarness(harness);

        const post = lastPost(harness);
        assert.deepStrictEqual(post.agents, { enabled: false });
        assert.ok(post.mainHtml.includes('The Agent Observatory is disabled'));
        assert.ok(post.mainHtml.includes('chatwizard.agents.enabled'));
        assert.ok(post.mainHtml.includes('data-route="agents/live"'), 'the workspace still opens');
    });
});


// ── 4–5: entry points and persistence ───────────────────────────────────────

suite('Workspace shell — entry points and persistence', () => {
    // These are the only hooks in the file that close a real webview tab. When
    // the host announces itself unresponsive, mocha's timers are starved on the
    // same thread, so the default 10 s limit fires while the teardown is still
    // finishing (the work itself is bounded — see closeWorkspaceTabs). Observed
    // twice on 15 Dec 2026 (`"before/after each" hook … 10000 ms exceeded`
    // around an `Extension host … is unresponsive` line). 30 s tolerates the
    // stall; the assertions are untouched.
    setup(function () {
        this.timeout(30000);
        ChatWizardWorkspacePanel.close();
        return closeWorkspaceTabs();
    });
    teardown(function () {
        this.timeout(30000);
        ChatWizardWorkspacePanel.close();
        return closeWorkspaceTabs();
    });

    test('chatwizard.openWorkspace opens the workspace and repeated calls reuse it', async () => {
        // The host may restore a workspace webview from a previous run, so the
        // guard is relative: a repeat call reveals, it never adds a tab.
        await vscode.commands.executeCommand('chatwizard.openWorkspace');
        const before = await waitForWorkspaceTabs((count) => count === undefined || count >= 1,
            'the workspace tab to open');
        if (before !== undefined) {
            assert.ok(before >= 1, 'the command leaves the workspace open');
        }

        await vscode.commands.executeCommand('chatwizard.openWorkspace');
        const after = await waitForWorkspaceTabs((count) => count === undefined || count === before,
            'the repeat call to reveal without adding a tab');
        if (before !== undefined && after !== undefined) {
            assert.strictEqual(after, before, 'repeated calls reveal, never duplicate');
        }
    });

    test('chatwizard.showAgentDashboard reveals the workspace without opening another tab', async () => {
        await vscode.commands.executeCommand('chatwizard.openWorkspace');
        const opened = await waitForWorkspaceTabs((count) => count === undefined || count >= 1,
            'the workspace tab to open');

        await vscode.commands.executeCommand('chatwizard.showAgentDashboard');
        const revealed = await waitForWorkspaceTabs((count) => count === undefined || count === opened,
            'the deep link to reveal without adding a tab');
        if (opened !== undefined && revealed !== undefined) {
            assert.strictEqual(revealed, opened, 'the deep link reveals, it never duplicates');
        }
    });

    test('a deep-link target is applied when the workspace opens (agents/live)', () => {
        // The production command calls `show(deps, target)`; the harness proves
        // the target lands on `agents/live` without depending on the bundle's
        // own module instance (the extension runs from `dist/extension.js`).
        const harness = createHarness();
        const panel = ChatWizardWorkspacePanel.show(harness.deps, { section: 'agents', sub: 'live' });
        assert.ok(panel);
        panel!.handleMessage({ type: 'ready' });

        assert.deepStrictEqual(panel!.state.route, { section: 'agents', sub: 'live' });
        assert.deepStrictEqual(lastPost(harness).route, { section: 'agents', sub: 'live' });
    });

    test('the deep link retargets an already-open workspace', () => {
        const harness = createHarness();
        const panel = openHarness(harness);
        panel.handleMessage({ type: 'navigate', section: 'chats', sub: 'timeline' });
        assert.deepStrictEqual(panel.state.route, { section: 'chats', sub: 'timeline' });

        ChatWizardWorkspacePanel.show(harness.deps, { section: 'agents', sub: 'live' });

        assert.strictEqual(ChatWizardWorkspacePanel.current, panel, 'the open panel is reused');
        assert.deepStrictEqual(panel.state.route, { section: 'agents', sub: 'live' });
    });

    test('route and expansion are restored when the panel is disposed and recreated', () => {
        const harness = createHarness();
        const first = openHarness(harness);
        first.handleMessage({ type: 'navigate', section: 'chats', sub: 'analytics' });
        first.handleMessage({ type: 'toggleGroup', id: 'agents' });

        assert.deepStrictEqual(harness.saved[harness.saved.length - 1], {
            route: { section: 'chats', sub: 'analytics' },
            groups: { agents: false, chats: true },
        }, 'exactly `{ route, groups }` is persisted — no drawer state');

        first.dispose();
        assert.strictEqual(ChatWizardWorkspacePanel.isOpen(), false);

        const second = openHarness(harness);
        assert.deepStrictEqual(second.state.route, { section: 'chats', sub: 'analytics' });
        assert.deepStrictEqual(second.state.groups.map((group) => group.expanded), [false, true]);
    });

    test('a stored route that no longer exists is reported and falls back to the default page', () => {
        const harness = createHarness();
        harness.stored.current = { route: { section: 'agents', sub: 'retired-page' }, groups: {} };
        openHarness(harness);

        assert.deepStrictEqual(lastPost(harness).route, { section: 'agents', sub: 'live' });
        assert.ok(harness.logs.some((line) => line.includes('retired-page')), 'the fallback is logged, not silent');
    });
});


// ── 6: regression guards ────────────────────────────────────────────────────

suite('Workspace shell — regression guards', () => {
    setup(() => { ChatWizardWorkspacePanel.close(); });
    teardown(() => { ChatWizardWorkspacePanel.close(); });

    test('a negative feasibility result opens nothing and never pretends it worked', async () => {
        const harness = createHarness({ isSupported: () => false });
        const before = workspaceTabCount();

        const panel = ChatWizardWorkspacePanel.show(harness.deps);

        assert.strictEqual(panel, undefined, 'no panel is created');
        assert.strictEqual(ChatWizardWorkspacePanel.isOpen(), false);
        const after = workspaceTabCount();
        if (before !== undefined && after !== undefined) {
            assert.strictEqual(after, before, 'no workspace tab appears');
        }
        assert.strictEqual(harness.unsupported.length, 1, 'the user is told once why it cannot open');
        assert.ok(harness.unsupported[0].includes('editor Webviews are unavailable'), harness.unsupported[0]);
        assert.deepStrictEqual(harness.posts, [], 'nothing is rendered');
        assert.deepStrictEqual(harness.saved, [], 'nothing is persisted');
    });

    test('collapsing a group never closes the panel', () => {
        const harness = createHarness();
        const panel = openHarness(harness);
        const tabs = workspaceTabCount();

        panel.handleMessage({ type: 'toggleGroup', id: 'agents' });
        panel.handleMessage({ type: 'toggleGroup', id: 'chats' });

        assert.strictEqual(panel.isDisposed, false);
        assert.strictEqual(ChatWizardWorkspacePanel.isOpen(), true);
        if (tabs !== undefined) {
            assert.strictEqual(workspaceTabCount(), tabs, 'the tab stays open');
        }
    });

    test('a tampered route payload cannot escape the declared routes', () => {
        const harness = createHarness();
        const panel = openHarness(harness);

        panel.handleMessage({ type: 'navigate', section: 'agents', sub: 'search' });

        assert.deepStrictEqual(lastPost(harness).route, { section: 'agents', sub: 'live' });
        assert.ok(harness.logs.some((line) => line.includes('invalid')), 'the invalid target is reported');
    });

    test('a non-object message is ignored with one log line and no throw', () => {
        const harness = createHarness();
        const panel = openHarness(harness);

        panel.handleMessage(null);
        panel.handleMessage({ type: 'unknown-intent' });

        assert.strictEqual(panel.isDisposed, false);
        assert.strictEqual(
            harness.logs.filter((line) => line.includes('ignored')).length,
            2,
            'one line per distinct bad payload, never a throw',
        );
    });
});

