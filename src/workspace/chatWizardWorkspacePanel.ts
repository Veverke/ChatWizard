/**
 * src/workspace/chatWizardWorkspacePanel.ts
 *
 * The **one** WebviewPanel of the unified workspace (`Addition IV`, R29–R31).
 *
 * Responsibilities, deliberately narrow:
 *  - own the panel lifecycle (single instance, reveal-or-create, serializer),
 *  - translate webview intents into reducer calls on the pure navigation model,
 *  - persist the route/expansion and post the rendered shell regions back.
 *
 * Everything it renders comes from `workspaceShellRenderer`; nothing here knows
 * how a page looks. The panel is also where Phase 4's feasibility check lives:
 * if the host cannot present an editor Webview, the workspace is **not** opened
 * and the reason is reported (R32) instead of shipping a command that pretends
 * to work.
 *
 * Phase 9 adds exactly two responsibilities: the **render-signature guard** (an
 * unchanged payload is not posted) and the **1 Hz ticker** (`AgentTickScheduler`
 * → `AgentDashboardView.tick()` → an `agentsTick` patch, a full re-post on a
 * rebuild, or nothing). Both stop with the panel, and both are gated on the
 * Agents route **and** tab visibility, so a hidden workspace costs zero work.
 */

import * as vscode from 'vscode';
import { AgentDashboardView, AgentSnapshotPost } from '../agents/agentDashboardView';
import { AgentTickFrame, agentPayloadSignature } from '../agents/agentLiveTick';
import { AgentTickScheduler } from '../agents/agentTickScheduler';
import { chatsProxyFor } from './chatsWorkspace';
import {
    deserializeWorkspaceState,
    navigateTo,
    serializeWorkspaceState,
    toggleGroup,
} from './workspaceNavigation';
import { buildWorkspaceViewModel, renderWorkspaceShell } from './workspaceShellRenderer';
import { routeKey } from './workspaceRouter';
import {
    PersistedWorkspaceState,
    WorkspaceLayoutState,
    WorkspaceRoute,
    WorkspaceShellContext,
} from './types';

/** Serializer id; the `registerWebviewPanelSerializer` key and the tab type. */
export const WORKSPACE_VIEW_TYPE = 'chatwizardWorkspace';

/** The editor tab's title. */
export const WORKSPACE_TITLE = 'Chat Wizard';

/** What the panel needs from the extension. Injected so tests drive the real panel. */
export interface ChatWizardWorkspaceDeps {
    /** `chatwizard.workspace.defaultSection` — `agents` or `chats`. */
    defaultSection: () => unknown;
    /** `chatwizard.agents.enabled`; the Agents section explains a disabled feature. */
    isAgentsEnabled: () => boolean;
    /**
     * One honest line about the Agents data path (source failure, history
     * unavailable). Phase 5 wires the registry's failures here; `undefined`
     * means "nothing to report".
     */
    getAgentsNotice?: () => string | undefined;
    /** The `chatwizard.workspaceState` payload from global state (untrusted). */
    loadPersistedState: () => unknown;
    savePersistedState: (state: PersistedWorkspaceState) => void;
    executeCommand: (command: string, ...args: unknown[]) => unknown;
    /**
     * The Agents section controller (Phase 5). When absent the Agents region
     * keeps Phase 4's declared placeholder — the shell never invents a grid.
     */
    agents?: AgentDashboardView;
    /**
     * Capability check used by the Phase 4 gate. Defaults to "does this host
     * expose editor Webviews?", which is the fact R32 requires.
     */
    isSupported?: () => boolean;
    /** Transport seam: the host E2E collects posts; production posts to the webview. */
    post?: (message: unknown) => void;
    /**
     * Phase 9: the 1 Hz recompute cadence. Defaults to
     * `AGENT_TICK_INTERVAL_MS` (1 000 ms); `<= 0` disables the timer (tests that
     * drive `tick()` themselves, or an operator opt-out).
     */
    tickMs?: number;
    log?: (line: string) => void;
    /** Called once with the reason when the host cannot show the workspace. */
    onUnsupported?: (reason: string) => void;
}

/** The payload posted after `ready` and after every route/expansion change. */
export interface WorkspaceNavigationMessage {
    type: 'navigation';
    route: WorkspaceRoute;
    navHtml: string;
    mainHtml: string;
    announcement: string;
    agents: { enabled: boolean };
    /** The Agents read-model summary; `null` when the section is not rendered. */
    snapshot: AgentSnapshotPost | null;
}

function hostSupportsEditorWebviews(): boolean {
    return typeof vscode.window.createWebviewPanel === 'function';
}

export class ChatWizardWorkspacePanel {
    private static _current: ChatWizardWorkspacePanel | undefined;

    private readonly _panel: vscode.WebviewPanel;
    private readonly _deps: ChatWizardWorkspaceDeps;
    private readonly _disposables: vscode.Disposable[] = [];
    private readonly _reported: Set<string> = new Set();
    private _state: WorkspaceLayoutState;
    private _disposed = false;
    /** A payload skipped while the panel was hidden (posted when it returns). */
    private _pendingPost = false;
    /** Phase 9: the signature of the last payload that was actually posted. */
    private _lastPostSignature: string | undefined;
    /** Phase 9: the one timer of the section (visible + agents route only). */
    private readonly _ticker: AgentTickScheduler | undefined;

    private constructor(panel: vscode.WebviewPanel, deps: ChatWizardWorkspaceDeps, state: WorkspaceLayoutState) {
        this._panel = panel;
        this._deps = deps;
        this._state = state;
        ChatWizardWorkspacePanel._current = this;

        panel.webview.options = { enableScripts: true };
        this._ticker = deps.agents
            ? new AgentTickScheduler({
                tick: () => this._tick(),
                intervalMs: deps.tickMs,
                log: (line) => this._log(line),
            })
            : undefined;
        this._syncAgentsSection();
        panel.webview.html = renderWorkspaceShell({ state, context: this._shellContext() });

        this._disposables.push(
            panel.webview.onDidReceiveMessage((message: unknown) => this.handleMessage(message)),
            panel.onDidDispose(() => this._forget()),
            // A background tab costs nothing (§3.6): the payload that was
            // skipped while hidden is built once the tab is visible again, and
            // the 1 Hz ticker stops for as long as the tab is not visible.
            panel.onDidChangeViewState((event) => {
                this._syncTicker();
                if (event.webviewPanel.visible && this._pendingPost) { this.postNavigation(); }
            }),
        );
        const agents = this._deps.agents;
        if (agents) {
            // A snapshot refresh or a mode change re-posts the current page:
            // the panel stays the single writer on the message channel.
            this._disposables.push(agents.onDidChange(() => this.postNavigation()));
        }
        this._log(`opened at ${routeKey(state.route)}`);
    }

    /** The live workspace panel, when one is open. */
    static get current(): ChatWizardWorkspacePanel | undefined {
        return ChatWizardWorkspacePanel._current;
    }

    /** True while a workspace panel exists. */
    static isOpen(): boolean {
        return ChatWizardWorkspacePanel._current !== undefined;
    }

    /** Close the workspace (extension deactivation / tests). */
    static close(): void {
        ChatWizardWorkspacePanel._current?.dispose();
    }

    /** Open the workspace, or reveal the one that is already open. */
    static show(deps: ChatWizardWorkspaceDeps, target?: unknown): ChatWizardWorkspacePanel | undefined {
        const existing = ChatWizardWorkspacePanel._current;
        if (existing) {
            existing._panel.reveal(undefined, false);
            if (target !== undefined) { existing.applyRoute(target); }
            return existing;
        }

        const supported = deps.isSupported ? deps.isSupported() : hostSupportsEditorWebviews();
        if (!supported) {
            const reason = 'editor Webviews are unavailable in this host — the workspace cannot open here';
            deps.log?.(`[workspace] ${reason}`);
            deps.onUnsupported?.(reason);
            return undefined;
        }

        let state = ChatWizardWorkspacePanel._restoreState(deps);
        if (target !== undefined) {
            state = navigateTo(state, target, { defaultSection: deps.defaultSection() });
        }

        const panel = vscode.window.createWebviewPanel(
            WORKSPACE_VIEW_TYPE,
            WORKSPACE_TITLE,
            // `ViewColumn.One` (not `Active`): the workspace must open even when
            // every editor tab is closed, where `Active` has no column to resolve.
            vscode.ViewColumn.One,
            { enableScripts: true, retainContextWhenHidden: true },
        );
        return new ChatWizardWorkspacePanel(panel, deps, state);
    }

    /** Rebind a Webview VS Code restored after a window reload (serializer). */
    static restore(panel: vscode.WebviewPanel, deps: ChatWizardWorkspaceDeps): ChatWizardWorkspacePanel {
        const state = ChatWizardWorkspacePanel._restoreState(deps);

        // A restore must never leave two live instances behind (one panel, one controller).
        const previous = ChatWizardWorkspacePanel._current;
        if (previous && previous._panel !== panel) { previous.dispose(); }
        return new ChatWizardWorkspacePanel(panel, deps, state);
    }

    private static _restoreState(deps: ChatWizardWorkspaceDeps): WorkspaceLayoutState {
        const restored = deserializeWorkspaceState(deps.loadPersistedState(), {
            defaultSection: deps.defaultSection(),
        });
        for (const warning of restored.warnings) { deps.log?.(`[workspace] ${warning}`); }
        return restored.state;
    }

    /** The current navigation state. Read-only for callers; the reducers own changes. */
    get state(): WorkspaceLayoutState {
        return this._state;
    }

    /** True once the panel was closed or disposed. */
    get isDisposed(): boolean {
        return this._disposed;
    }

    /** Facade for every webview message — also the entry point the E2E drives. */
    handleMessage(raw: unknown): void {
        if (this._disposed) { return; }
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
            this._reportOnce('payload', 'ignored a non-object message');
            return;
        }
        const message = raw as { type?: unknown; section?: unknown; sub?: unknown; id?: unknown };
        // The Agents section gets first refusal on its own intents (`setMode`,
        // `setDensity`, `setFilter`, `refresh`, and the Phase 8 drawer protocol
        // `openAgentDetails` / `setDetailsFocus` / `setLayout` / `closeDetails` /
        // `openSession`); everything else is routing.
        if (this._state.route.section === 'agents' && this._deps.agents?.handleMessage(raw)) {
            return;
        }
        switch (message.type) {
            case 'ready':
                this.postNavigation();
                return;
            case 'navigate':
                this._applyNavigate(message.section, message.sub);
                return;
            case 'openWorkspace':
                // Protocol parity with the plan's message facade: an "open at"
                // intent is navigation, validated exactly like a click.
                this.applyRoute({ section: message.section, sub: message.sub });
                return;
            case 'toggleGroup':
                this._applyToggleGroup(message.id);
                return;
            case 'openChatsFeature':
                this._openChatsFeature(message.sub);
                return;
            default:
                this._reportOnce(`type:${String(message.type)}`, `ignored message type "${String(message.type)}"`);
                return;
        }
    }

    /** Route to a page (deep link / re-open). Persisted like a click. */
    applyRoute(target: unknown): void {
        const before = routeKey(this._state.route);
        this._state = navigateTo(this._state, target, { defaultSection: this._deps.defaultSection() });
        if (routeKey(this._state.route) !== before) {
            this._persist();
        }
        this._syncAgentsSection();
        this.postNavigation();
    }

    /** Post the rendered navigation + main region (the `ready` answer and every change). */
    postNavigation(): void {
        if (this._disposed) { return; }
        // Whole-panel work while hidden is 0 (§3.6): a background tab does not
        // rebuild the grid on every agent refresh. The harness transport
        // (`deps.post`) is always served, because it is the test's channel.
        if (!this._deps.post && this._panel.visible === false) {
            this._pendingPost = true;
            return;
        }
        this._pendingPost = false;
        const context = this._shellContext();
        const view = buildWorkspaceViewModel(this._state, context);
        const snapshot = context.agentsEnabled && this._state.route.section === 'agents'
            ? this._deps.agents?.snapshotPost() ?? null
            : null;
        // Render-signature guard (Phase 9): an unchanged payload is not posted.
        // Without it, a refresh that changed nothing would repaint the grid and
        // could move scroll or steal focus every second the dashboard is open.
        const signature = agentPayloadSignature({
            route: routeKey(this._state.route),
            navHtml: view.navHtml,
            mainHtml: view.mainHtml,
            announcement: view.announcement,
            snapshot,
        });
        if (signature === this._lastPostSignature) { return; }
        this._lastPostSignature = signature;
        const payload: WorkspaceNavigationMessage = {
            type: 'navigation',
            route: { section: this._state.route.section, sub: this._state.route.sub },
            navHtml: view.navHtml,
            mainHtml: view.mainHtml,
            announcement: view.announcement,
            agents: { enabled: context.agentsEnabled },
            snapshot,
        };
        this._post(payload);
    }

    dispose(): void {
        if (this._disposed) { return; }
        this._forget();
        this._panel.dispose();
    }

    // ── Phase 9: the tick ───────────────────────────────────────────────────

    /**
     * One tick, as the timer runs it.
     *
     * `patch` posts only the changed cells (plus the drawer's elapsed value);
     * `rebuild` posts the full navigation payload because a status transition
     * moved the summary strip; `idle` posts nothing at all.
     */
    private _tick(): void {
        const outcome = this._deps.agents?.tick();
        if (!outcome || outcome.kind === 'idle') { return; }
        if (outcome.kind === 'rebuild') {
            this.postNavigation();
            return;
        }
        this._postTick(outcome.frame);
    }

    /** The tick payload: no signatures, no section HTML — only what moved. */
    private _postTick(frame: AgentTickFrame): void {
        if (this._disposed) { return; }
        if (!this._deps.post && this._panel.visible === false) { return; }
        this._post({
            type: 'agentsTick',
            mode: frame.mode,
            density: frame.density,
            generation: frame.generation,
            cards: frame.cards,
            drawer: frame.drawer,
        });
    }

    /**
     * The timer runs only while the Agents section is on screen **and** the tab
     * itself is visible. Everything else costs zero work (§3.6).
     */
    private _syncTicker(): void {
        if (!this._ticker) { return; }
        const active = !this._disposed
            && this._state.route.section === 'agents'
            && this._isAgentsEnabled()
            && (this._deps.post !== undefined || this._panel.visible !== false);
        this._ticker.setActive(active);
    }

    /** A broken settings read must not stop the panel from working. */
    private _isAgentsEnabled(): boolean {
        try {
            return this._deps.isAgentsEnabled();
        } catch {
            return true;
        }
    }

    /** The one transport (Facade): the harness collector, or the panel's webview. */
    private _post(message: unknown): void {
        if (this._deps.post) {
            this._deps.post(message);
            return;
        }
        void this._panel.webview.postMessage(message);
    }

    // ── Internals ───────────────────────────────────────────────────────────

    private _applyNavigate(section: unknown, sub: unknown): void {
        const before = routeKey(this._state.route);
        this._state = navigateTo(
            this._state,
            { section, sub },
            { defaultSection: this._deps.defaultSection() },
        );
        if (routeKey(this._state.route) !== before) {
            this._persist();
        } else {
            this._reportOnce(
                `navigate:${String(section)}/${String(sub)}`,
                'navigation target was invalid; stayed on the current page',
            );
        }
        this._syncAgentsSection();
        this.postNavigation();
    }

    private _applyToggleGroup(id: unknown): void {
        const next = toggleGroup(this._state, id);
        if (next === this._state) {
            this._reportOnce(`group:${String(id)}`, `ignored unknown navigation group "${String(id)}"`);
            return;
        }
        this._state = next;
        this._persist();
        this.postNavigation();
    }

    /**
     * The Chats proxy. Only commands from the route table are accepted — a
     * webview message never names a command directly.
     */
    private _openChatsFeature(sub: unknown): void {
        const proxy = typeof sub === 'string' ? chatsProxyFor(sub) : undefined;
        if (!proxy) {
            this._reportOnce(`chats:${String(sub)}`, `ignored unknown Chats route "${String(sub)}"`);
            return;
        }
        if (!proxy.command) {
            this._log(`${proxy.label} has no standalone entry point yet (Phase 10); nothing to open`);
            return;
        }
        try {
            const result = this._deps.executeCommand(proxy.command);
            if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
                void Promise.resolve(result).then(undefined, (error: unknown) => {
                    this._log(`command "${proxy.command}" failed: ${String(error)}`);
                });
            }
        } catch (error) {
            // A command handler must never throw into the panel's message loop.
            this._log(`command "${proxy.command}" failed: ${String(error)}`);
        }
    }

    private _shellContext(): WorkspaceShellContext {
        const notice = this._deps.getAgentsNotice?.();
        const agentsEnabled = this._deps.isAgentsEnabled();
        // The controller renders only the section it owns: a Chats page or a
        // disabled feature never gets a grid it cannot fill.
        const agentsSectionHtml = agentsEnabled && this._state.route.section === 'agents'
            ? this._deps.agents?.renderSection()
            : undefined;
        return {
            agentsEnabled,
            agentsNotice: notice && notice.trim() !== '' ? notice : undefined,
            agentsSectionHtml,
            // The manifest the tick is allowed to patch: stamped on `<main>` so
            // the webview refuses a patch aimed at a grid it no longer shows.
            agentsGeneration: agentsSectionHtml ? this._deps.agents?.snapshot.generation : undefined,
        };
    }

    /**
     * Keep the Agents controller in step with the route: the route selects the
     * mode, and the visibility gate is what lets the registry collect at all
     * (§3.6 "whole-panel work while hidden = 0").
     */
    private _syncAgentsSection(): void {
        const agents = this._deps.agents;
        if (agents) {
            const onAgents = this._state.route.section === 'agents';
            if (onAgents) { agents.setRoute(String(this._state.route.sub)); }
            agents.setVisible(onAgents);
        }
        this._syncTicker();
    }

    private _persist(): void {
        try {
            this._deps.savePersistedState(serializeWorkspaceState(this._state));
        } catch (error) {
            this._log(`could not persist the workspace route: ${String(error)}`);
        }
    }

    /** Mark this instance gone; the panel's own onDidDispose is idempotent too. */
    private _forget(): void {
        if (this._disposed) { return; }
        this._disposed = true;
        this._lastPostSignature = undefined;
        // The tick must stop before anything else: a timer surviving dispose is
        // the leak class Phase 9's guards exist for.
        this._ticker?.dispose();
        // The controller outlives the panel; it must stop observing for it.
        this._deps.agents?.setVisible(false);
        if (ChatWizardWorkspacePanel._current === this) {
            ChatWizardWorkspacePanel._current = undefined;
        }
        for (const disposable of this._disposables.splice(0)) {
            disposable.dispose();
        }
    }

    private _log(line: string): void {
        this._deps.log?.(`[workspace] ${line}`);
    }

    private _reportOnce(key: string, line: string): void {
        if (this._reported.has(key)) { return; }
        this._reported.add(key);
        this._log(line);
    }
}

