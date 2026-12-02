import * as vscode from 'vscode';
import { LogService } from './logService';
import { firstLineOf, resolveGroupTitle } from './executedCommandsProvider';
import { describeLogEvent, toolCallLabel } from './logEventSummary';
import { LogViewFilters, emptyLogFilters, hasActiveFilters } from './logFilters';
import { queryScopedEvents } from './scopedEventQuery';
import { createLogger } from '../utils/logger';
import {
    CommandEvent,
    DiffEvent,
    ErrorEvent,
    FileOperationEvent,
    LogEvent,
    LogEventType,
    PlannerStepEvent,
    ToolCallEvent,
    logEventTypeLabel,
} from './types';

/**
 * src/logs/unifiedTimelineProvider.ts
 *
 * Phase 3 — "Unified Timeline" panel.
 *
 * The cross-agent, cross-kind view of every normalized agent-execution event
 * the watch-logs store holds: executed commands, file operations, diffs, tool
 * calls, errors and planner steps — regardless of which AI coding tool produced
 * them (fed today by the GitHub Copilot and Cline / Roo Code adapters). Events
 * are grouped per session and sorted newest-first; an optional type filter
 * narrows the view to the kinds the user cares about.
 *
 * Rows expose useful actions via `contextValue`:
 *   - `logsEvent.command` → copy command / open session
 *   - `logsEvent.diff`     → open the change in VS Code's native diff editor
 *     (`openVisualDiff`, falling back to the raw patch text)
 *   - `logsEvent.fileOperation` → reveal the affected file when it exists
 *
 * Every row (session and event alike) carries the section's `history` icon;
 * outcome is carried by colour instead of by icon (red = failed command /
 * error, yellow = warning), so the merged feed stays visually apart from the
 * dedicated Terminal Commands / LLM Tool Calls / Diff Explorer sections.
 *
 * Phase 4 extends the kind filter with the shared view filters — free-text
 * search, agent (tool) and "failures only" — so all three sections of the
 * Commands view answer the same query.
 */

const logWatch = createLogger().withContext('WatchLogs');

/** Hard cap on timeline rows rendered for one section render. */
export const MAX_TIMELINE_EVENTS = 5000;

// ---------------------------------------------------------------------------
// Display helpers (pure, unit-tested)
// ---------------------------------------------------------------------------

export function formatEventTime(timestamp: string | undefined): string {
    if (!timestamp) { return ''; }
    const ms = Date.parse(timestamp);
    if (isNaN(ms)) { return ''; }
    const d = new Date(ms);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
}

/** Primary (bold) label for a single timeline row. */
export function eventPrimaryLabel(event: LogEvent): string {
    switch (event.type) {
        case 'command': return firstLineOf((event as CommandEvent).commandText, 100);
        case 'fileOperation': {
            const op = event as FileOperationEvent;
            return `${op.operationType} ${op.filePath}`;
        }
        case 'diff': return (event as DiffEvent).filePath;
        // `toolName [identifying argument]` — a list of N identical tool names
        // tells the user nothing; the target (file, command, query) does.
        case 'toolCall': return toolCallLabel(event as ToolCallEvent, 100);
        case 'error': return firstLineOf((event as ErrorEvent).message, 100);
        case 'plannerStep': return firstLineOf((event as PlannerStepEvent).description, 100);
    }
}

/** Short secondary description shown right of the label. */
export function eventDescription(event: LogEvent): string {
    const time = formatEventTime(event.timestamp);
    const timePart = time ? ` · ${time}` : '';
    switch (event.type) {
        case 'command': {
            const c = event as CommandEvent;
            const exit = c.exitCode === undefined ? 'exit ?' : c.exitCode === 0 ? 'exit 0' : `exit ${c.exitCode}`;
            return `${logEventTypeLabel('command')} · ${exit}${timePart}`;
        }
        case 'fileOperation': {
            const op = event as FileOperationEvent;
            const extra = op.detail ? ` · ${op.detail}` : '';
            return `${logEventTypeLabel('fileOperation')} · ${op.operationType}${extra}${timePart}`;
        }
        case 'diff': {
            const d = event as DiffEvent;
            const stats = (d.addedLines !== undefined || d.removedLines !== undefined)
                ? ` · +${d.addedLines ?? 0} −${d.removedLines ?? 0}` : '';
            return `${logEventTypeLabel('diff')}${stats}${timePart}`;
        }
        case 'toolCall': {
            const t = event as ToolCallEvent;
            const outcome = t.success === false ? ' · failed' : t.success === true ? ' · ok' : '';
            return `${logEventTypeLabel('toolCall')}${outcome}${timePart}`;
        }
        case 'error': {
            const e = event as ErrorEvent;
            const sev = e.severity ? ` · ${e.severity}` : '';
            return `${logEventTypeLabel('error')}${sev}${timePart}`;
        }
        case 'plannerStep': return `${logEventTypeLabel('plannerStep')}${timePart}`;
    }
}
/**
 * Codicon of every Unified Timeline row.
 *
 * The section owns `history` for its session rows *and* its event rows: the
 * kind is spelled out in the row description ("Command · exit 0",
 * "Diff / Patch · +1 −1", …), so the icon does not repeat it — and no two
 * sections of the Commands view share a row icon any more.
 */
export const TIMELINE_ROW_ICON = 'history';

/**
 * Colour carrying the *outcome* of a timeline event (the row icon no longer
 * encodes the kind): a failed command or an error is red, a warning yellow,
 * everything else stays uncoloured.
 */
export function timelineRowColor(event: LogEvent): vscode.ThemeColor | undefined {
    if (event.type === 'command') {
        const exitCode = (event as CommandEvent).exitCode;
        return exitCode !== undefined && exitCode !== 0
            ? new vscode.ThemeColor('problemsErrorIcon.foreground')
            : undefined;
    }
    if (event.type === 'error') {
        return new vscode.ThemeColor((event as ErrorEvent).severity === 'warning'
            ? 'problemsWarningIcon.foreground'
            : 'problemsErrorIcon.foreground');
    }
    return undefined;
}

/** Full tooltip text (everything we know about the event). */
export function eventTooltip(event: LogEvent): string {
    const base = event.raw && event.raw.length > 0 ? event.raw : '';
    switch (event.type) {
        case 'command': {
            const c = event as CommandEvent;
            return [c.commandText, c.cwd ? `cwd: ${c.cwd}` : '', base].filter(Boolean).join('\n');
        }
        case 'diff': return (event as DiffEvent).diffText;
        case 'fileOperation': {
            const op = event as FileOperationEvent;
            return [op.filePath, op.oldPath ? `from: ${op.oldPath}` : '', op.detail ?? '', base].filter(Boolean).join('\n');
        }
        case 'toolCall': {
            const t = event as ToolCallEvent;
            return [describeLogEvent(event), t.arguments ? JSON.stringify(t.arguments, null, 2) : '', base]
                .filter(Boolean)
                .join('\n\n');
        }
        case 'error': {
            const e = event as ErrorEvent;
            return [e.message, e.stackTrace ?? '', base].filter(Boolean).join('\n');
        }
        case 'plannerStep': {
            const p = event as PlannerStepEvent;
            return [p.description, p.status ?? '', base].filter(Boolean).join('\n');
        }
    }
}

// ---------------------------------------------------------------------------
// Tree items
// ---------------------------------------------------------------------------

export type UnifiedTimelineTreeNode = TimelineGroupItem | TimelineEventItem;

/**
 * A session header.
 *
 * Starts **collapsed**, like every group in the Commands view: expanding the
 * "Unified Timeline" section then lists one row per session (or tool bucket)
 * instead of spilling the whole event feed into the sidebar.
 */
export class TimelineGroupItem extends vscode.TreeItem {
    readonly sessionKey: string;
    readonly events: LogEvent[];

    constructor(
        sessionKey: string,
        title: string,
        events: LogEvent[],
        workspacePath?: string
    ) {
        const count = events.length;
        super(title, count > 0 ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
        this.sessionKey = sessionKey;
        this.events = events;
        this.description = workspacePath && workspacePath.length > 0
            ? `${count} event${count === 1 ? '' : 's'} · ${workspacePath}`
            : `${count} event${count === 1 ? '' : 's'}`;
        // The label is the chat title; keep the full session id discoverable.
        this.tooltip = [title, sessionKey.startsWith('tool:') ? '' : `Session: ${sessionKey}`, workspacePath ?? '']
            .filter((line) => line && line.length > 0)
            .join('\n');
        this.contextValue = 'logsTimelineGroup';
        this.iconPath = new vscode.ThemeIcon('history');
    }
}

/** A single normalized agent log event row. */
export class TimelineEventItem extends vscode.TreeItem {
    readonly event: LogEvent;

    constructor(event: LogEvent) {
        super(eventPrimaryLabel(event), vscode.TreeItemCollapsibleState.None);
        this.event = event;
        this.description = eventDescription(event);
        this.tooltip = eventTooltip(event);
        this.contextValue = `logsEvent.${event.type}`;
        // Double-click / Enter opens a webview with the full event contents.
        this.command = {
            command: 'chatwizard.logs.timeline.showDetails',
            title: 'Show Event Details',
        };
        this.iconPath = new vscode.ThemeIcon(TIMELINE_ROW_ICON, timelineRowColor(event));
    }
}
// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export class UnifiedTimelineProvider implements vscode.TreeDataProvider<UnifiedTimelineTreeNode> {
    private readonly _onDidChangeTreeData = new vscode.EventEmitter<UnifiedTimelineTreeNode | undefined | void>();
    readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

    private _groups: TimelineGroupItem[] = [];
    private _filters: LogViewFilters = emptyLogFilters();
    /** Phase 4: cache "filtered to nothing" so empty sections stop re-querying. */
    private _built = false;
    /** True when the row budget stopped the query (older events exist). */
    private _capped = false;

    constructor(
        private readonly logService: LogService,
        private readonly resolveSessionTitle?: (sessionId: string) => string | undefined
    ) { }

    /** Restrict the view to the given event kinds (undefined = all). */
    setFilter(types: LogEventType[] | undefined): void {
        this.setFilters({ ...this._filters, types });
    }

    getFilter(): LogEventType[] | undefined {
        return this._filters.types;
    }

    /** Replace all filters (search / agent / failures / kinds) and rebuild. */
    setFilters(filters: LogViewFilters): void {
        this._filters = { ...filters };
        this.refresh();
    }

    /**
     * Restrict this section to the given workspace roots (the VS Code open
     * folders). An empty array clears the restriction.
     */
    setWorkspaceScope(workspacePaths: string[]): void {
        this._filters = {
            ...this._filters,
            workspacePaths: workspacePaths.length > 0 ? [...workspacePaths] : undefined,
        };
        this.refresh();
    }

    /** Current filters (a copy — callers may mutate the result safely). */
    getFilters(): LogViewFilters {
        return { ...this._filters };
    }

    /** True when any filter dimension is narrowing this section. */
    filtersActive(): boolean {
        return hasActiveFilters(this._filters);
    }

    /** True when `MAX_TIMELINE_EVENTS` stopped the query (older events exist). */
    isCapped(): boolean {
        return this._capped;
    }

    /** Re-query the store and rebuild the tree. */
    refresh(): void {
        this._groups = this._buildGroups();
        this._built = true;
        this._onDidChangeTreeData.fire();
    }

    getChildren(element?: UnifiedTimelineTreeNode): UnifiedTimelineTreeNode[] {
        if (!element) {
            if (!this._built) { this.refresh(); }
            return this._groups;
        }
        if (element instanceof TimelineGroupItem) {
            return element.events.map((e) => new TimelineEventItem(e));
        }
        return [];
    }

    getTreeItem(element: UnifiedTimelineTreeNode): vscode.TreeItem {
        return element;
    }

    getParent(element: UnifiedTimelineTreeNode): TimelineGroupItem | undefined {
        if (element instanceof TimelineEventItem) {
            return this._groups.find((g) => g.sessionKey === groupKeyOf(element.event));
        }
        return undefined;
    }

    /** All groups currently rendered (useful for tests + stats). */
    getGroups(): TimelineGroupItem[] {
        // Lazily build on first read so callers that inspect the tree before
        // VS Code renders it still see the store contents.
        if (!this._built) {
            this._groups = this._buildGroups();
            this._built = true;
        }
        return this._groups;
    }

    private _buildGroups(): TimelineGroupItem[] {
        let events: LogEvent[];
        try {
            // Scoped + paged by `queryScopedEvents`: the workspace scope runs in
            // the store query, so the budget is spent on this workspace's
            // events instead of the newest events of every repository.
            const result = queryScopedEvents(this.logService, {
                filter: { types: this._filters.types, tool: this._filters.tool, order: 'desc' },
                filters: {
                    search: this._filters.search,
                    failuresOnly: this._filters.failuresOnly,
                    workspacePaths: this._filters.workspacePaths,
                },
                limit: MAX_TIMELINE_EVENTS,
            });
            events = result.events;
            this._capped = result.capped;
        } catch (err) {
            // A broken/degraded store must never break tree rendering.
            logWatch.warn('unified timeline query failed: %s', err);
            this._capped = false;
            return [];
        }

        const bySession = new Map<string, LogEvent[]>();
        for (const event of events) {
            const key = groupKeyOf(event);
            const bucket = bySession.get(key);
            if (bucket) {
                bucket.push(event);
            } else {
                bySession.set(key, [event]);
            }
        }

        const groups: TimelineGroupItem[] = [];
        for (const [key, sessionEvents] of bySession) {
            sessionEvents.sort((a, b) => (b.timestamp ?? '').localeCompare(a.timestamp ?? ''));
            const workspacePath = sessionEvents.find((e) => e.workspacePath && e.workspacePath.length > 0)?.workspacePath;
            const sessionId = sessionEvents.find((e) => e.sessionId)?.sessionId;
            const title = sessionKeyTitle(key, sessionId, sessionEvents, this.resolveSessionTitle);
            groups.push(new TimelineGroupItem(key, title, sessionEvents, workspacePath));
        }

        // Newest event first across groups.
        groups.sort((a, b) => {
            const aLast = a.events[0]?.timestamp ?? '';
            const bLast = b.events[0]?.timestamp ?? '';
            return bLast.localeCompare(aLast);
        });

        return groups;
    }
}

// ---------------------------------------------------------------------------
// Grouping helpers
// ---------------------------------------------------------------------------

function groupKeyOf(event: LogEvent): string {
    return event.sessionId ?? `tool:${event.tool}`;
}

function sessionKeyTitle(
    key: string,
    sessionId: string | undefined,
    events: LogEvent[],
    titleResolver: ((sessionId: string) => string | undefined) | undefined
): string {
    if (sessionId !== undefined) {
        // Live index title → harvested title → `Session <id>`.
        return resolveGroupTitle(sessionId, titleResolver, events);
    }
    if (key.startsWith('tool:')) {
        return `${key.slice(5)} (unsessioned)`;
    }
    return resolveGroupTitle(key, titleResolver, events);
}