/**
 * src/agents/agentDashboardView.ts
 *
 * The **Agents section controller** (work plan Phase 5) — the visible product
 * inside Phase 4's `chatWizardWorkspacePanel`.
 *
 * It owns exactly four things: the selected view mode, the density tier, the
 * published snapshot it renders, and the webview intents addressed to it
 * (Facade). It owns **no** `WebviewPanel`, no serializer and no transport: the
 * panel supplies the shell, the `chatwizardWorkspace` serializer and the
 * message channel, and asks this class for the section's HTML.
 *
 * Mode is a *scope*: switching it re-renders the already-published snapshot
 * through `applyFilter()` in memory, so Live → Completed → All never re-queries
 * a source, the log store or history (§3.6).
 *
 * Route ↔ mode: the Agents secondary navigation is `live` / `completed` /
 * `history` and the mode switch is `live` / `completed` / `all`. One mapping
 * keeps them from ever disagreeing — `history` **is** `all` (the complete
 * record: open work plus every stored terminal execution), so a route change
 * and a mode change describe the same page. `agents.mode` is persisted beside
 * `agents.density` (§5.4) and mirrored from the route on open.
 *
 * **Interaction (Phase 8):** activating a card — or any of its five regions —
 * opens the in-panel **details drawer** (`Addition II`), never a second window;
 * session navigation is the drawer's **Open session** action. The drawer's state
 * lives in `agentDrawerState` (one region→section mapping), its details come from
 * `agentDetailsProvider` (one scoped log read per open and generation), and its
 * markup comes from `agentDetailsRenderer`.
 *
 * **Live refresh (Phase 9):** `renderSection()` records a manifest of what it put
 * on screen, and `tick()` diffs the next second against **that** — never against
 * a fresh query. A tick is `idle` (nothing moved), `patch` (some cards' visible
 * values and/or the drawer's elapsed text moved, computed by `agentLiveTick`) or
 * `rebuild` (a status transition moved the aggregates, so only a full render
 * keeps the strip truthful). The 1 Hz timer itself lives outside this file
 * (`agentTickScheduler`), so this class stays free of timers.
 *
 * Pure: no `vscode`, no DOM, no timers. The clock, the read model and the
 * command runner are injected.
 */

import { escapeHtml } from '../views/sessionRenderer';
import {
    AGENT_MODE_LABELS,
    AgentCardDensity,
    DEFAULT_AGENT_CARD_DENSITY,
    isAgentCardDensity,
    maxCardsOf,
    renderGrid,
} from './agentCardRenderer';
import { buildAgentDetails, detailsEventLimit } from './agentDetailsModel';
import { IAgentDetailsProvider } from './agentDetailsProvider';
import { elapsedText, renderAgentDrawer } from './agentDetailsRenderer';
import {
    AgentStatusTick,
    AgentTickDrawerValue,
    AgentTickOutcome,
    applyLiveStatusUpdates,
    buildAgentTickFrame,
    cardTickSignatures,
    tickLiveStatus,
} from './agentLiveTick';
import { AgentStatusThresholds } from './agentStatusClassifier';
import {
    closeDrawer,
    drawerForViewChange,
    initialAgentDrawerState,
    openDrawer,
    setDrawerFocus,
    setDrawerLayout,
} from './agentDrawerState';
import { applyAcknowledgement, AgentRegistrySnapshot } from './agentRegistry';
import { applyFilter, facetsForMode } from './agentFilterEngine';
import { renderFilterBar, zeroMatchCopy } from './agentFilterBar';
import {
    AgentFilterState,
    activeFilterCount,
    applyAgentFilterPatch,
    deserializeAgentFilterState,
    emptyAgentFilterState,
    isAgentFilterActive,
    missingSessionLabel,
    serializeAgentFilterState,
    toAgentFilter,
} from './agentFilterState';
import { emptyAggregate, summarise } from './agentSummaryModel';
import { renderAgentLegend, renderSummaryStrip } from './agentSummaryStrip';
import {
    AgentAggregate,
    AgentDashboardLayout,
    AgentDetails,
    AgentDetailsSection,
    AgentDrawerState,
    AgentExecution,
    AgentFacets,
    AgentViewMode,
} from './types';

/* ── Ports & persisted state ──────────────────────────────────────────────── */

/**
 * The read model the section consumes. `AgentRegistry` satisfies it
 * structurally; tests supply a stub with the same three members.
 */
export interface AgentDashboardReadModel {
    getSnapshot(): AgentRegistrySnapshot;
    onDidChange(listener: () => void): { dispose(): void };
    refresh(reason?: string): Promise<AgentRegistrySnapshot>;
}

/** What `persistedUiState` stores for the Agents section (§5.4 UI state). */
export interface PersistedAgentViewState {
    mode: string;
    density: string;
    /** `agents.filter` — validated by `deserializeAgentFilterState` on read. */
    filter?: unknown;
}

/** Everything the controller needs, injected so a test needs no VS Code. */
export interface AgentDashboardViewDeps {
    readModel: AgentDashboardReadModel;
    /** `chatwizard.agents.maxCards`, read per render (settings change, no reload). */
    maxCards?: () => unknown;
    /**
     * `chatwizard.agents.includeConversations` — the default for the toggle when
     * nothing was persisted (off by default: a text-only chat is not a run).
     */
    includeConversationsDefault?: () => unknown;
    /** The stored `{ mode, density, filter }` payload (untrusted). */
    loadViewState?: () => unknown;
    saveViewState?: (state: PersistedAgentViewState) => void;
    /** Phase 7: the durable acknowledgement store (R21). */
    acknowledgements?: AgentAcknowledgementActions;
    /**
     * Phase 8: the on-demand details provider. When absent, the drawer still
     * opens from the published snapshot and marks the event-derived sections
     * unavailable — it never invents a tool call.
     */
    details?: IAgentDetailsProvider;
    /** `chatwizard.agents.details.eventLimit`, read per open (fallback path). */
    eventLimit?: () => unknown;
    /** Runs `chatwizard.openSession` (the drawer's **Open session** action). */
    executeCommand: (command: string, ...args: unknown[]) => unknown;
    /** Injected clock for the elapsed badge, the drawer and the time presets. */
    now?: () => Date;
    /**
     * `chatwizard.agents.stuckAfterMinutes` / `.activityWindowMinutes`, read per
     * tick. Phase 9 uses them for the one time-only status transition a tick can
     * prove (`running → stuck`); a missing reader falls back to the defaults.
     */
    getThresholds?: () => AgentStatusThresholds | undefined;
    log?: (line: string) => void;
}

/** The narrow acknowledgement port the section consumes (the store satisfies it). */
export interface AgentAcknowledgementActions {
    acknowledge(executionId: string): void;
    unacknowledge(executionId: string): void;
}

/** The command the interim card activation runs. */
export const AGENT_OPEN_SESSION_COMMAND = 'chatwizard.openSession';

/** The routes that select a mode, in the order the nav declares them. */
export function modeForRoute(sub: unknown): AgentViewMode | undefined {
    switch (sub) {
        case 'live': return 'live';
        case 'completed': return 'completed';
        // "Execution History" is the complete record: open work + stored terminal rows.
        case 'history': return 'all';
        default: return undefined;
    }
}

/** Validate a view mode from the webview or from persisted state. */
export function normaliseAgentViewMode(value: unknown): AgentViewMode | undefined {
    return value === 'live' || value === 'completed' || value === 'all' ? value : undefined;
}

function readStoredViewState(raw: unknown): { mode?: unknown; density?: unknown; filter?: unknown } {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) { return {}; }
    const stored = raw as { mode?: unknown; density?: unknown; filter?: unknown };
    return { mode: stored.mode, density: stored.density, filter: stored.filter };
}

/** What the panel posts beside the navigation payload (the reserved `snapshot`). */
export interface AgentSnapshotPost {
    mode: AgentViewMode;
    density: AgentCardDensity;
    /** Cards actually rendered (after the `maxCards` cap). */
    shown: number;
    /** Executions in the mode's scope, before filtering (`m`). */
    total: number;
    /** Executions matching the active filter (`n`). */
    matching: number;
    /** How many filter dimensions are active. */
    activeFilters: number;
    /** The persisted filter, for the harness and the log. */
    filter: AgentFilterState;
    generatedAt: string;
    generation: number;
    /**
     * The mode's aggregate over the whole published scope (what the mode tab
     * labels count), and the aggregate over the cards actually on screen. They
     * are identical until a filter narrows the grid — posting both means the
     * strip can say "7 of 27" without the panel learning to aggregate.
     */
    summary: AgentAggregate;
    filteredSummary: AgentAggregate;
    /** One line per broken source — the UI says why a scope is thin. */
    failures: string[];
    /** Chats the admission rule rejected in the activity window (§3.7). */
    excludedConversations: number;
    /**
     * The details drawer (Phase 8). Posted here — not as a second message — so
     * the panel keeps exactly one writer on the channel.
     */
    drawer: AgentDrawerPost;
}

/** The drawer state the panel and the tests read (Appendix G.5). */
export interface AgentDrawerPost {
    open: boolean;
    executionId?: string;
    focus: AgentDetailsSection;
    layout: AgentDashboardLayout;
    /** The card that must receive focus when the drawer closes (G.4). */
    returnFocusTo?: string;
    /** One-line notice to announce once (`Drawer closed — the view changed`). */
    notice?: string;
}

/**
 * What the last `renderSection()` actually put on screen (Phase 9).
 *
 * A tick diffs against **this**, never against a fresh query: the visible
 * executions, the mode/density they were drawn at, the snapshot generation they
 * belong to, and each card's visible fingerprint. It is the reason a tick can
 * never add, remove or reorder a card — membership only changes through a
 * refresh, which re-renders (and re-records) the manifest.
 */
interface AgentRenderManifest {
    mode: AgentViewMode;
    density: AgentCardDensity;
    generation: number;
    executions: AgentExecution[];
    signatures: Record<string, string>;
    /** The drawer's elapsed value as rendered, so a tick compares against it. */
    drawer?: AgentTickDrawerValue;
}


/* ── States (per mode, honest about *why* a scope is empty) ───────────────── */

export interface AgentStateCopy {
    title: string;
    detail: string;
}

/** `14 chats used no tools` — the admission explanation, never a second query. */
export function excludedConversationsText(count: number): string {
    const safe = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
    return `${safe} ${safe === 1 ? 'chat' : 'chats'} used no tools`;
}

/**
 * The empty-scope copy, per mode.
 *
 * `unsupported` sources have no message of their own because no source is
 * `unsupported` today (§3.7) — the sentence is not written until it can be
 * reached, rather than shipped as dead copy.
 */
export function emptyStateFor(mode: AgentViewMode, snapshot: AgentRegistrySnapshot): AgentStateCopy {
    switch (mode) {
        case 'live':
            return {
                title: 'No agent runs in the last 2 hours',
                detail: snapshot.excludedConversations > 0
                    ? `${excludedConversationsText(snapshot.excludedConversations)} — a chat that only exchanged text `
                        + 'is not an agent run. Widen the time filter to look further back.'
                    : 'Nothing is running right now — widen the time filter, or check that a tool is writing to a session.',
            };
        case 'completed':
            return {
                title: 'No completed executions in this range',
                detail: 'Try Last 7 days — terminal executions stay in history even after their source file is pruned.',
            };
        default:
            return {
                title: 'No agent runs in this range',
                detail: 'Try Last 7 days — or check that chatwizard.agents.enabled is on.',
            };
    }
}

function renderState(
    title: string,
    detail: string,
    options: { error?: boolean; retry?: boolean; actions?: string } = {},
): string {
    const variant = options.error ? ' cw-agents-state-error' : '';
    const retry = options.retry
        ? '<button type="button" class="cw-agents-retry" data-agents-retry>Retry</button>'
        : '';
    return `<div class="cw-agents-state${variant}" role="status">`
        + `<p class="cw-agents-state-title">${escapeHtml(title)}</p>`
        + `<p class="cw-agents-state-text">${escapeHtml(detail)}</p>${retry}${options.actions ?? ''}</div>`;
}

/** The zero-match state: `Clear all` and, when time is the culprit, `Widen to 24 h`. */
function renderZeroMatchActions(canWiden: boolean): string {
    return '<div class="cw-agents-state-actions">'
        + '<button type="button" class="cw-agents-retry" data-filter-clear>Clear all</button>'
        + (canWiden
            ? '<button type="button" class="cw-agents-retry" data-filter-widen title="Set the time filter to the last 24 hours">Widen to 24 h</button>'
            : '')
        + '</div>';
}

function renderFailureBanner(snapshot: AgentRegistrySnapshot): string {
    if (snapshot.failures.length === 0) { return ''; }
    const names = snapshot.failures.map((failure) => `${failure.sourceId}: ${failure.message}`).join(' · ');
    return '<p class="cw-note cw-note-warning" role="note">Some agent sources failed — the grid shows '
        + `what could be read. ${escapeHtml(names)}</p>`;
}

/** The segmented mode control: a real tablist, arrow-key reachable (Appendix F). */
export function renderModeSwitch(mode: AgentViewMode, snapshot: AgentRegistrySnapshot): string {
    const modes: readonly AgentViewMode[] = ['live', 'completed', 'all'];
    const tabs = modes.map((candidate) => {
        const selected = candidate === mode;
        const total = snapshot.generation > 0 ? snapshot.summaryByMode[candidate]?.total : undefined;
        const label = total === undefined
            ? AGENT_MODE_LABELS[candidate]
            : `${AGENT_MODE_LABELS[candidate]} ${total}`;
        return `<button type="button" role="tab" class="cw-mode-tab${selected ? ' cw-mode-tab-active' : ''}"`
            + ` data-agent-mode="${candidate}" aria-controls="cw-agent-panel"`
            + ` aria-selected="${selected ? 'true' : 'false'}" tabindex="${selected ? '0' : '-1'}">`
            + `${escapeHtml(label)}</button>`;
    }).join('');
    return `<div class="cw-mode-switch" role="tablist" aria-label="Agent view mode">${tabs}</div>`;
}

/* ── The controller ───────────────────────────────────────────────────────── */

/**
 * The Agents section: mode, density, snapshot and the intents addressed to it.
 *
 * Consumers subscribe with `onDidChange()` and re-render; the panel posts the
 * navigation payload after every change. It never posts on its own, so there
 * is exactly one writer on the message channel (Facade).
 */
export class AgentDashboardView {
    private readonly _deps: AgentDashboardViewDeps;
    private readonly _listeners = new Set<() => void>();
    private readonly _reported = new Set<string>();
    private _mode: AgentViewMode;
    private _density: AgentCardDensity;
    private _filter: AgentFilterState;
    private _snapshot: AgentRegistrySnapshot;
    private _subscription: { dispose(): void } | undefined;
    private _visible = false;
    private _disposed = false;
    private _lastError: string | undefined;
    /** Phase 8: the drawer's single state (never persisted, Appendix G.5). */
    private _drawer: AgentDrawerState;
    /** The details behind the open drawer; `undefined` while none is open. */
    private _drawerDetails: AgentDetails | undefined;
    /** A one-line notice owed to the announcement region (G.5). */
    private _drawerNotice: string | undefined;
    /**
     * What the last render put on screen (Phase 9). A 1 Hz tick diffs against
     * it; `undefined` until the section has rendered at least once.
     */
    private _renderManifest: AgentRenderManifest | undefined;

    constructor(deps: AgentDashboardViewDeps) {
        this._deps = deps;
        const stored = readStoredViewState(safeCall(() => deps.loadViewState?.()));
        this._mode = normaliseAgentViewMode(stored.mode) ?? 'live';
        this._density = isAgentCardDensity(stored.density) ? stored.density : DEFAULT_AGENT_CARD_DENSITY;
        const includeConversations = safeCall(() => deps.includeConversationsDefault?.()) === true;
        const restored = deserializeAgentFilterState(stored.filter, { includeConversations });
        this._filter = restored.state;
        for (const warning of restored.warnings) { this._log(`[filter] ${warning}`); }
        this._snapshot = safeSnapshot(deps.readModel);
        // A restored panel starts closed and wide; the observer reports the width.
        this._drawer = initialAgentDrawerState('wide');
    }

    get mode(): AgentViewMode { return this._mode; }
    get density(): AgentCardDensity { return this._density; }
    /** The active filter (a copy — the controller owns the instance). */
    get filter(): AgentFilterState { return { ...this._filter, statuses: [...this._filter.statuses] }; }
    get snapshot(): AgentRegistrySnapshot { return this._snapshot; }
    get isVisible(): boolean { return this._visible; }
    get isDisposed(): boolean { return this._disposed; }
    /** The last refresh failure, when the sources could not be read at all. */
    get lastError(): string | undefined { return this._lastError; }
    /** The drawer's state (a copy; the reducer owns changes). */
    get drawer(): AgentDrawerState { return { ...this._drawer }; }
    /** The details currently backing the drawer (`undefined` when closed). */
    get drawerDetails(): AgentDetails | undefined { return this._drawerDetails; }

    /** Subscribe to state changes (snapshot, mode, density). */
    onDidChange(listener: () => void): { dispose(): void } {
        if (this._disposed) { return { dispose: () => undefined }; }
        this._listeners.add(listener);
        return { dispose: () => { this._listeners.delete(listener); } };
    }

    /**
     * Align the mode with the active Agents route. Route-driven, so the nav
     * highlight and the grid never disagree; no re-query, and the caller posts.
     */
    setRoute(sub: unknown): void {
        if (this._disposed) { return; }
        const mode = modeForRoute(sub);
        if (!mode || mode === this._mode) { return; }
        this._mode = mode;
        this._closeDrawerForViewChange();
        this._persist();
    }

    /**
     * Visibility gate: the registry only collects while a consumer exists, so a
     * workspace showing the Chats section costs zero agent work (§3.6).
     */
    setVisible(visible: boolean): void {
        if (this._disposed || visible === this._visible) { return; }
        this._visible = visible;
        if (!visible) {
            this._subscription?.dispose();
            this._subscription = undefined;
            return;
        }
        this._snapshot = safeSnapshot(this._deps.readModel);
        try {
            this._subscription = this._deps.readModel.onDidChange(() => this._onSnapshotChanged());
        } catch (error) {
            this._subscription = undefined;
            this._log(`could not subscribe to the agent read model: ${String(error)}`);
        }
    }

    /**
     * Facade for the intents addressed to this section. `false` means "not
     * mine" — the panel's own navigation protocol handles the message then.
     */
    handleMessage(raw: unknown): boolean {
        if (this._disposed) { return false; }
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) { return false; }
        const message = raw as {
            type?: unknown;
            mode?: unknown;
            density?: unknown;
            sessionId?: unknown;
            filter?: unknown;
            executionId?: unknown;
            acknowledged?: unknown;
            region?: unknown;
            section?: unknown;
            layout?: unknown;
            returnFocusTo?: unknown;
        };
        switch (message.type) {
            case 'setMode': return this._applyMode(message.mode);
            case 'setDensity': return this._applyDensity(message.density);
            // Phase 8 supersedes Phase 5's `activateCard`: a card click opens
            // the drawer; session navigation lives in its `Open session` action.
            case 'openAgentDetails':
                return this._openDetails(message.executionId, message.region);
            case 'setDetailsFocus': return this._setDetailsFocus(message.section);
            case 'setLayout': return this._setLayout(message.layout);
            case 'closeDetails': return this._closeDetails(message.returnFocusTo);
            case 'openSession': return this._openSession(message.sessionId);
            case 'setFilter': return this._applyFilterPatch(message.filter);
            case 'clearFilters': return this._clearFilters();
            case 'acknowledgeExecution':
                return this._applyAcknowledgement(message.executionId, message.acknowledged === true);
            case 'refresh':
                this._refresh('manual');
                return true;
            default:
                return false;
        }
    }

    /** The section's HTML (mode switch + filter bar + strip + legend + grid + drawer). */
    renderSection(): string {
        const matching = this._matchingExecutions();
        const now = this._now();
        const summary = summarise(matching, this._mode);
        const header = `<div class="cw-agents-header-row">${renderModeSwitch(this._mode, this._snapshot)}</div>`
            + this._renderFilterBar(matching.length)
            + this._renderStrip(summary, matching)
            + (matching.length > 0 ? renderAgentLegend(this._mode) : '');
        const body = this._renderBody(matching, now);
        const drawer = this._renderDrawer(now);
        // Narrow: the drawer *replaces* the grid (G.3) — never a squeezed grid.
        const content = drawer && this._drawer.layout === 'narrow'
            ? drawer
            : `<div class="cw-agents-body${drawer ? ' cw-agents-body-wide' : ''}">${body}${drawer}</div>`;
        this._recordRender(matching, now);
        return `<div class="cw-agents-section" data-agent-mode="${this._mode}" data-density="${this._density}"`
            + ` data-layout="${this._drawer.layout}" data-drawer-open="${this._drawer.open ? 'true' : 'false'}">`
            + `<div class="cw-agents-header">${header}</div>${content}</div>`;
    }

    /**
     * One 1 Hz tick (Phase 9) — the only work a visible dashboard does between
     * refreshes.
     *
     * - `idle`: nothing it may change has changed (or the section is hidden);
     * - `patch`: some cards' visible values moved (and/or the drawer's elapsed
     *   text); the caller posts the changed cells only;
     * - `rebuild`: a status transition moved an aggregate — the summary strip must
     *   be re-rendered too, and only a full section render keeps it truthful.
     *
     * It never reads a log store, a history store, a source or the details
     * provider: `tickLiveStatus`/`buildAgentTickFrame` are pure functions over the
     * executions the grid already renders. **Zero** queries, asserted on stubs in
     * `agents.refresh.test.ts` and `agentsPerf.e2e.test.ts`.
     */
    tick(): AgentTickOutcome {
        const manifest = this._renderManifest;
        if (this._disposed || !this._visible || !manifest) { return { kind: 'idle' }; }
        const now = this._now();
        // A refresh landed without a render (a consumer re-posted nothing): the
        // grid on screen describes the previous snapshot, so re-render it.
        if (manifest.generation !== this._snapshot.generation) { return { kind: 'rebuild' }; }

        const updates = new Map<string, AgentStatusTick>();
        for (const execution of manifest.executions) {
            const next = tickLiveStatus(execution, now, this._thresholds());
            if (next && next.status !== execution.status) { updates.set(execution.executionId, next); }
        }
        if (updates.size > 0) {
            // A status change moves the strip's counts; a patched card with a
            // stale summary would contradict itself.
            this._snapshot = applyLiveStatusUpdates(this._snapshot, updates);
            return { kind: 'rebuild' };
        }

        const drawer = this._drawerValue(now);
        const drawerChanged = drawer !== undefined
            && (manifest.drawer === undefined
                || manifest.drawer.executionId !== drawer.executionId
                || manifest.drawer.elapsed !== drawer.elapsed);
        const frame = buildAgentTickFrame({
            previous: manifest.signatures,
            executions: manifest.executions,
            mode: manifest.mode,
            density: manifest.density,
            generation: manifest.generation,
            now,
            drawer: drawerChanged ? drawer : undefined,
        });
        manifest.drawer = drawer;
        if (frame.cards.length === 0 && frame.drawer === undefined) { return { kind: 'idle' }; }
        manifest.signatures = frame.signatures;
        return { kind: 'patch', frame };
    }

    /** The reserved `snapshot` slot of the navigation payload. */
    snapshotPost(): AgentSnapshotPost {
        const matching = this._matchingExecutions();
        const total = this._modeScopedExecutions().length;
        return {
            mode: this._mode,
            density: this._density,
            shown: Math.min(matching.length, maxCardsOf(safeCall(() => this._deps.maxCards?.()))),
            total,
            matching: matching.length,
            activeFilters: activeFilterCount(this._filter),
            filter: this.filter,
            generatedAt: this._snapshot.generatedAt,
            generation: this._snapshot.generation,
            summary: this._snapshot.summaryByMode[this._mode] ?? emptyAggregate(this._mode),
            filteredSummary: summarise(matching, this._mode),
            failures: this._snapshot.failures.map((failure) => `${failure.sourceId}: ${failure.message}`),
            excludedConversations: this._snapshot.excludedConversations,
            drawer: {
                open: this._drawer.open,
                executionId: this._drawer.executionId,
                focus: this._drawer.focus,
                layout: this._drawer.layout,
                returnFocusTo: this._drawer.returnFocusTo,
                notice: this._drawerNotice,
            },
        };
    }

    dispose(): void {
        if (this._disposed) { return; }
        this._disposed = true;
        this._subscription?.dispose();
        this._subscription = undefined;
        this._drawer = initialAgentDrawerState(this._drawer.layout);
        this._drawerDetails = undefined;
        this._drawerNotice = undefined;
        this._renderManifest = undefined;
        this._listeners.clear();
    }

    /* ── Internals ────────────────────────────────────────────────────────── */

    private _onSnapshotChanged(): void {
        if (this._disposed) { return; }
        this._snapshot = safeSnapshot(this._deps.readModel);
        this._lastError = undefined;
        // A refresh keeps the drawer open while its execution still exists (G.5);
        // if it vanished from the grid, the drawer closes instead of describing
        // a card nobody can see.
        if (this._drawer.open) {
            const id = this._drawer.executionId;
            const stillThere = id !== undefined
                && this._matchingExecutions().some((execution) => execution.executionId === id);
            if (!stillThere) {
                this._applyDrawerTransition(drawerForViewChange(this._drawer));
            } else {
                // New generation → exactly one new scoped read (memoised per pair).
                this._refreshDetails();
            }
        }
        this._notify();
    }

    /**
     * The strip, once the section has something to summarise. Loading and
     * failure states keep the header honest by *not* showing numbers that were
     * never read — a zeroed strip next to "could not be loaded" would be a lie.
     */
    private _renderStrip(summary: AgentAggregate, matching: readonly AgentExecution[]): string {
        if (this._lastError !== undefined) { return ''; }
        if (this._snapshot.generation === 0) { return ''; }
        if (matching.length === 0 && this._snapshot.failures.length > 0) { return ''; }
        return renderSummaryStrip(summary, { activeStatuses: this._filter.statuses });
    }

    /**
     * The filter bar. It is rendered whenever a scope exists — a zero-match
     * state must still offer the controls that produced it.
     */
    private _renderFilterBar(matching: number): string {
        if (this._snapshot.generation === 0) { return ''; }
        const facets = this._facets();
        return renderFilterBar({
            state: this._filter,
            mode: this._mode,
            facets,
            matching,
            total: this._modeScopedExecutions().length,
            missingSession: missingSessionLabel(this._filter, facets),
        });
    }

    private _renderBody(matching: readonly AgentExecution[] = this._matchingExecutions(), now: Date = this._now()): string {
        if (this._lastError !== undefined) {
            return renderState('Agent data could not be loaded', this._lastError, { error: true, retry: true });
        }
        if (this._snapshot.generation === 0) {
            return renderState('Loading agent executions…', 'Collecting live sources and execution history.');
        }
        if (matching.length === 0 && this._snapshot.failures.length > 0) {
            const names = this._snapshot.failures.map((failure) => failure.sourceId).join(', ');
            return renderState('Agent data could not be loaded', `No source could be read (${names}).`, {
                error: true,
                retry: true,
            });
        }
        if (matching.length === 0) {
            // A zero-match scope names the filters that produced it — never a
            // silent reset, and never the misleading "nothing is running" copy.
            if (isAgentFilterActive(this._filter)) {
                const facets = this._facets();
                const copy = zeroMatchCopy(this._filter, missingSessionLabel(this._filter, facets));
                const canWiden = this._filter.timePreset !== 'any' && this._filter.timePreset !== '24h';
                return renderState(copy.title, copy.detail, { actions: renderZeroMatchActions(canWiden) });
            }
            const copy = emptyStateFor(this._mode, this._snapshot);
            return renderState(copy.title, copy.detail);
        }
        const grid = renderGrid({
            executions: matching,
            mode: this._mode,
            density: this._density,
            now,
            maxCards: maxCardsOf(safeCall(() => this._deps.maxCards?.())),
            totalMatching: matching.length,
        });
        return renderFailureBanner(this._snapshot) + grid;
    }

    /**
     * Every row the filters may see: the admitted union plus the conversations
     * the source kept (§3.7). `applyFilter` drops the conversations unless the
     * toggle asks for them, so the default path never renders one.
     */
    private _candidates(): AgentExecution[] {
        const all = Array.isArray(this._snapshot.all) ? this._snapshot.all : [];
        const conversations = Array.isArray(this._snapshot.conversations) ? this._snapshot.conversations : [];
        if (conversations.length === 0) { return [...all]; }
        const seen = new Set(all.map((execution) => execution.executionId));
        return [...all, ...conversations.filter((execution) => !seen.has(execution.executionId))];
    }

    /** The mode's unfiltered scope — what `n of m` reports as `m`. */
    private _modeScopedExecutions(): AgentExecution[] {
        try {
            return applyFilter(this._candidates(), {
                mode: this._mode,
                includeConversations: this._filter.includeConversations,
            });
        } catch (error) {
            this._log(`could not apply the ${this._mode} scope: ${String(error)}`);
            return [];
        }
    }

    /** Facets for the current mode, from its unfiltered set (Phase 7). */
    private _facets(): AgentFacets {
        try {
            return facetsForMode(this._candidates(), this._mode, {
                includeConversations: this._filter.includeConversations,
            });
        } catch (error) {
            this._log(`could not compute the ${this._mode} facets: ${String(error)}`);
            return { sessions: [], models: [], statuses: [], sources: [] };
        }
    }

    /** In-memory scope + filter application — the only way a change reads data (§3.6). */
    private _matchingExecutions(): AgentExecution[] {
        try {
            return applyFilter(this._candidates(), toAgentFilter(this._filter, this._mode, this._now()));
        } catch (error) {
            this._log(`could not apply the ${this._mode} scope: ${String(error)}`);
            return [];
        }
    }

    private _applyMode(value: unknown): boolean {
        const mode = normaliseAgentViewMode(value);
        if (!mode) {
            this._reportOnce(`mode:${String(value)}`, `ignored unknown agent view mode "${String(value)}"`);
            return true;
        }
        if (mode === this._mode) { return true; }
        this._mode = mode;
        this._closeDrawerForViewChange();
        this._persist();
        this._notify();
        return true;
    }

    private _applyDensity(value: unknown): boolean {
        if (!isAgentCardDensity(value)) {
            this._reportOnce(`density:${String(value)}`, `ignored unknown density "${String(value)}"`);
            return true;
        }
        if (value === this._density) { return true; }
        this._density = value;
        this._persist();
        this._notify();
        return true;
    }

    /**
     * Apply one filter patch (`setFilter`). The webview never sends a whole
     * filter, so a stale page cannot clobber a field it did not touch; a
     * malformed patch is reported once and changes nothing.
     */
    private _applyFilterPatch(patch: unknown): boolean {
        const applied = applyAgentFilterPatch(this._filter, patch);
        for (const warning of applied.warnings) { this._reportOnce(`filter:${warning}`, `[filter] ${warning}`); }
        if (!applied.changed) { return true; }
        this._filter = applied.state;
        this._closeDrawerForViewChange();
        this._persist();
        this._notify();
        return true;
    }

    /**
     * `Clear all` — every dimension back to its default, the mode untouched.
     *
     * The conversations toggle is reset too: it is part of "everything I applied
     * to this view", and leaving it on would keep `Clear all` visible while
     * changing nothing. The setting seeds the *first* load, not every reset.
     */
    private _clearFilters(): boolean {
        if (!isAgentFilterActive(this._filter)) { return true; }
        this._filter = emptyAgentFilterState(false);
        this._closeDrawerForViewChange();
        this._persist();
        this._notify();
        return true;
    }

    /**
     * Acknowledge / unacknowledge a failure (R21).
     *
     * Idempotent by design: acknowledging an already-acknowledged execution is a
     * no-op (no store write, no refresh), so a double click cannot churn the
     * sidecar. The grid is patched **immediately** from the store's new state and
     * a refresh reconciles with what the sources read.
     */
    private _applyAcknowledgement(executionId: unknown, acknowledged: boolean): boolean {
        if (typeof executionId !== 'string' || executionId.trim().length === 0) {
            this._reportOnce('ack:no-id', 'ignored an acknowledgement without an execution id');
            return true;
        }
        const id = executionId.trim();
        const execution = this._candidates().find((candidate) => candidate.executionId === id);
        if (!execution) {
            this._reportOnce(`ack:unknown:${id}`, `ignored an acknowledgement for an execution not in the view (${id})`);
            return true;
        }
        if (execution.conversation === true) {
            this._reportOnce(`ack:conversation:${id}`, 'ignored an acknowledgement for a conversation — there is nothing to handle');
            return true;
        }
        if ((execution.acknowledged === true) === acknowledged) {
            // Already in the requested state: nothing to write, nothing to reload.
            return true;
        }
        const store = this._deps.acknowledgements;
        if (!store) {
            this._reportOnce('ack:no-store', 'ignored an acknowledgement — no acknowledgement store is wired');
            return true;
        }
        try {
            if (acknowledged) { store.acknowledge(id); } else { store.unacknowledge(id); }
        } catch (error) {
            this._log(`could not ${acknowledged ? 'acknowledge' : 'unacknowledge'} ${id}: ${String(error)}`);
            return true;
        }
        this._snapshot = applyAcknowledgement(this._snapshot, id, acknowledged);
        // The drawer stays open and shows the new state immediately — the
        // acknowledgement is a Phase 7 store write, not a drawer close (G.5).
        if (this._drawerDetails && this._drawerDetails.executionId === id) {
            const details = this._drawerDetails;
            this._drawerDetails = {
                ...details,
                overview: { ...details.overview, acknowledged },
                health: { ...details.health, acknowledged },
            };
        }
        this._notify();
        this._refresh('acknowledge');
        return true;
    }

    /* ── The details drawer (Phase 8) ─────────────────────────────────────── */

    /**
     * `openAgentDetails` — a card region was activated.
     *
     * The execution must be **in the grid**: a drawer never describes a row the
     * current scope does not contain (G.5), and an unknown id reads nothing.
     */
    private _openDetails(executionId: unknown, region: unknown): boolean {
        if (typeof executionId !== 'string' || executionId.trim().length === 0) {
            this._reportOnce('details:no-id', 'ignored a details request without an execution id');
            return true;
        }
        const id = executionId.trim();
        const inGrid = this._matchingExecutions().some((execution) => execution.executionId === id);
        if (!inGrid) {
            this._reportOnce(`details:unknown:${id}`, `ignored a details request for an execution not in the grid (${id})`);
            return true;
        }
        this._applyDrawerTransition(openDrawer(this._drawer, id, region, id));
        this._drawerNotice = undefined;
        this._refreshDetails();
        this._notify();
        return true;
    }

    /** `setDetailsFocus` — a tab was selected (0 reads: the details are memoised). */
    private _setDetailsFocus(section: unknown): boolean {
        const transition = setDrawerFocus(this._drawer, section);
        if (transition.state === this._drawer) { return true; }
        this._drawer = transition.state;
        this._notify();
        return true;
    }

    /** `setLayout` — the one `ResizeObserver` reports the panel width (G.3). */
    private _setLayout(layout: unknown): boolean {
        const transition = setDrawerLayout(this._drawer, layout);
        if (transition.state === this._drawer) { return true; }
        this._drawer = transition.state;
        this._notify();
        return true;
    }

    /** `closeDetails` — Esc/Back/close; focus goes back to the originating card. */
    private _closeDetails(returnFocusTo: unknown): boolean {
        const transition = closeDrawer(this._drawer);
        if (transition.state === this._drawer) { return true; }
        this._applyDrawerTransition(transition);
        void returnFocusTo;
        this._notify();
        return true;
    }

    /** `openSession` — the drawer's only navigation action (§G.1). */
    private _openSession(sessionId: unknown): boolean {
        if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
            this._reportOnce('session:no-id', 'ignored an open-session request without a session id');
            return true;
        }
        try {
            // `chatwizard.openSession` reads `summary.id` (see `extension.ts`), so
            // the drawer passes the same summary shape the tree view does.
            const result = this._deps.executeCommand(AGENT_OPEN_SESSION_COMMAND, { id: sessionId.trim() });
            if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
                void Promise.resolve(result).then(undefined, (error: unknown) => {
                    this._log(`"${AGENT_OPEN_SESSION_COMMAND}" failed: ${String(error)}`);
                });
            }
        } catch (error) {
            // A command handler must never throw into the message loop.
            this._log(`"${AGENT_OPEN_SESSION_COMMAND}" failed: ${String(error)}`);
        }
        return true;
    }

    /** A mode switch, a filter change or a vanished execution: close and say why. */
    private _closeDrawerForViewChange(): void {
        if (!this._drawer.open) { return; }
        this._applyDrawerTransition(drawerForViewChange(this._drawer));
    }

    private _applyDrawerTransition(transition: { state: AgentDrawerState; notice?: string }): void {
        this._drawer = transition.state;
        if (transition.state.open !== true) { this._drawerDetails = undefined; }
        if (transition.notice !== undefined) { this._drawerNotice = transition.notice; }
    }

    /**
     * Rebuild the open drawer's details (0 reads when the provider memo hits at
     * the same generation; exactly 1 when the snapshot moved on).
     */
    private _refreshDetails(): void {
        const id = this._drawer.executionId;
        if (!this._drawer.open || id === undefined) {
            this._drawerDetails = undefined;
            return;
        }
        const execution = this._matchingExecutions().find((candidate) => candidate.executionId === id);
        if (!execution) {
            this._drawerDetails = undefined;
            return;
        }
        if (this._deps.details) {
            try {
                this._drawerDetails = this._deps.details.getDetails(id);
                if (this._drawerDetails) { return; }
            } catch (error) {
                this._log(`could not read details for ${id}: ${String(error)}`);
            }
        }
        // No provider (or it failed): snapshot-only details, honestly labelled.
        try {
            const limit = safeCall(() => this._deps.eventLimit?.());
            this._drawerDetails = buildAgentDetails(execution, undefined, this._now(), {
                eventLimit: detailsEventLimit(limit),
            });
        } catch (error) {
            this._drawerDetails = undefined;
            this._log(`could not build details for ${id}: ${String(error)}`);
        }
    }

    private _renderDrawer(now: Date = this._now()): string {
        if (!this._drawer.open || !this._drawerDetails) { return ''; }
        if (this._drawerDetails.executionId !== this._drawer.executionId) { return ''; }
        try {
            return renderAgentDrawer({ state: this._drawer, details: this._drawerDetails, now });
        } catch (error) {
            this._log(`could not render the details drawer: ${String(error)}`);
            return '';
        }
    }

    /**
     * Record what went on screen, so the next tick diffs against reality rather
     * than against a guess. Called by every `renderSection()`; the manifests of
     * the loading/empty/error states are recorded too (no cards, no diff).
     */
    private _recordRender(executions: readonly AgentExecution[], now: Date): void {
        this._renderManifest = {
            mode: this._mode,
            density: this._density,
            generation: this._snapshot.generation,
            executions: [...executions],
            signatures: cardTickSignatures(executions, this._mode, this._density, now),
            drawer: this._drawerValue(now),
        };
    }

    /** The open drawer's one live value (elapsed text), or `undefined` when closed. */
    private _drawerValue(now: Date): AgentTickDrawerValue | undefined {
        const id = this._drawer.executionId;
        if (!this._drawer.open || id === undefined || !this._drawerDetails) { return undefined; }
        if (this._drawerDetails.executionId !== id) { return undefined; }
        try {
            return { executionId: id, elapsed: elapsedText(this._drawerDetails, now) };
        } catch {
            return undefined;
        }
    }

    /** `chatwizard.agents.*` thresholds, with the classifier's documented defaults. */
    private _thresholds(): AgentStatusThresholds | undefined {
        try {
            return this._deps.getThresholds?.();
        } catch {
            // A broken setting read must not stop the elapsed tick.
            return undefined;
        }
    }


    private _refresh(reason: string): void {
        let pending: Promise<AgentRegistrySnapshot>;
        try {
            pending = this._deps.readModel.refresh(reason);
        } catch (error) {
            this._fail(error);
            return;
        }
        void Promise.resolve(pending).then(
            (snapshot) => {
                if (this._disposed) { return; }
                this._snapshot = snapshot ?? this._snapshot;
                this._lastError = undefined;
                this._notify();
            },
            (error: unknown) => this._fail(error),
        );
    }

    private _fail(error: unknown): void {
        if (this._disposed) { return; }
        this._lastError = error instanceof Error ? error.message : String(error);
        this._log(`agent data refresh failed: ${this._lastError}`);
        this._notify();
    }

    private _now(): Date {
        try {
            return this._deps.now?.() ?? new Date();
        } catch {
            return new Date();
        }
    }

    private _persist(): void {
        try {
            this._deps.saveViewState?.({
                mode: this._mode,
                density: this._density,
                filter: serializeAgentFilterState(this._filter),
            });
        } catch (error) {
            this._log(`could not persist the Agents view state: ${String(error)}`);
        }
    }

    private _notify(): void {
        for (const listener of [...this._listeners]) {
            try {
                listener();
            } catch {
                // A consumer's bug must not break the section.
            }
        }
    }

    private _log(line: string): void {
        this._deps.log?.(`[agents] ${line}`);
    }

    private _reportOnce(key: string, line: string): void {
        if (this._reported.has(key)) { return; }
        this._reported.add(key);
        this._log(line);
    }
}

/** Read the snapshot without letting a broken read model break the section. */
function safeSnapshot(readModel: AgentDashboardReadModel): AgentRegistrySnapshot {
    try {
        return readModel.getSnapshot();
    } catch {
        return {
            live: [],
            completed: [],
            all: [],
            conversations: [],
            facets: { sessions: [], models: [], statuses: [], sources: [] },
            summaryByMode: {
                live: emptyAggregate('live'),
                completed: emptyAggregate('completed'),
                all: emptyAggregate('all'),
            },
            generatedAt: new Date(0).toISOString(),
            generation: 0,
            failures: [],
            excludedConversations: 0,
        };
    }
}

/** A deps getter that throws must not take the section down with it. */
function safeCall<T>(read: () => T): T | undefined {
    try {
        return read();
    } catch {
        return undefined;
    }
}

