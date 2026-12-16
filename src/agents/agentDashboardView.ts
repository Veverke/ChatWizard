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
 * **Interim interaction (recorded on purpose):** activating a card opens the
 * parent session (`chatwizard.openSession`). `Addition II` wants the details
 * drawer instead; Phase 8 replaces this behaviour and rewrites the assertion.
 * The message slot is therefore named `activateCard { sessionId }` today;
 * `openAgentDetails` / `setDetailsFocus` / `closeDetails` are reserved names
 * for Phase 8 and are deliberately **not** stubbed with dead handlers.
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
import { AgentAggregate, AgentExecution, AgentFacets, AgentViewMode } from './types';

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
    /** Runs `chatwizard.openSession` (interim card activation — Phase 8 supersedes). */
    executeCommand: (command: string, ...args: unknown[]) => unknown;
    /** Injected clock for the elapsed badge and the time presets. */
    now?: () => Date;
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
        };
        switch (message.type) {
            case 'setMode': return this._applyMode(message.mode);
            case 'setDensity': return this._applyDensity(message.density);
            case 'activateCard': return this._activateCard(message.sessionId);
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

    /** The section's HTML (mode switch + filter bar + summary strip + legend + grid). */
    renderSection(): string {
        const matching = this._matchingExecutions();
        const summary = summarise(matching, this._mode);
        const header = `<div class="cw-agents-header-row">${renderModeSwitch(this._mode, this._snapshot)}</div>`
            + this._renderFilterBar(matching.length)
            + this._renderStrip(summary, matching)
            + (matching.length > 0 ? renderAgentLegend(this._mode) : '');
        return `<div class="cw-agents-section" data-agent-mode="${this._mode}" data-density="${this._density}">`
            + `<div class="cw-agents-header">${header}</div>${this._renderBody(matching)}</div>`;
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
        };
    }

    dispose(): void {
        if (this._disposed) { return; }
        this._disposed = true;
        this._subscription?.dispose();
        this._subscription = undefined;
        this._listeners.clear();
    }

    /* ── Internals ────────────────────────────────────────────────────────── */

    private _onSnapshotChanged(): void {
        if (this._disposed) { return; }
        this._snapshot = safeSnapshot(this._deps.readModel);
        this._lastError = undefined;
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

    private _renderBody(matching: readonly AgentExecution[] = this._matchingExecutions()): string {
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
            now: this._now(),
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
        this._notify();
        this._refresh('acknowledge');
        return true;
    }

    /**
     * **Interim** (Phase 5): activation opens the parent session. Phase 8 makes
     * the same message open the details drawer instead and moves session
     * navigation into the drawer's `Open session` action.
     */
    private _activateCard(sessionId: unknown): boolean {
        if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
            this._reportOnce('activate:no-session', 'ignored a card activation without a session id');
            return true;
        }
        try {
            // `chatwizard.openSession` takes a session *summary* and reads
            // `summary.id` (see `extension.ts`). Passing the bare id string made
            // the command resolve `undefined`, so every click reported
            // `Session not found: undefined`. `{ id }` is the minimal summary —
            // no action-item scroll target in this interim path.
            const result = this._deps.executeCommand(AGENT_OPEN_SESSION_COMMAND, { id: sessionId });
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

