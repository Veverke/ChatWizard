import * as vscode from 'vscode';
import { LogService } from './logService';
import { LogViewFilters, emptyLogFilters, hasActiveFilters } from './logFilters';
import { queryScopedEvents } from './scopedEventQuery';
import { ExecSessionTitleResolver, resolveGroupTitle } from './executedCommandsProvider';
import { createLogger } from '../utils/logger';
import {
    DiffEvent,
    FileOperationEvent,
    LogEvent,
    getEventFilePath,
    logEventTypeLabel,
} from './types';

/**
 * src/logs/diffExplorerProvider.ts
 *
 * Phase 3 — "Diff Explorer" panel.
 *
 * A session-first, cross-agent view of every code change the watch-logs store
 * captured: `diff` events (inline edit groups, apply_patch payloads) plus the
 * file operations that never produce a paired diff (create/delete/rename/
 * move/mkdir), grouped **per chat session** (newest first, with the chat title
 * the Sessions view shows), then **per changed file** (alphabetical inside the
 * session) and finally into the change rows of that file (**newest first**):
 *
 *   Chat A · 42 changes · 9 files
 *   └── src/views/sessionWebviewPanel.ts   · 6 changes · src/views
 *       ├── diff  · +12 −3 · cline
 *       └── delete · cline
 *
 * The session level is deliberate. A change belongs to the chat turn that made
 * it — every event carries `sessionId`, `sessionTitle` and `messageIndex` — so
 * grouping per file *across* sessions (the previous shape) merged a file's
 * edits from every chat and every day into one undated, unattributed list
 * (`sessionWebviewPanel.ts` read as 135 rows from 11 chats over 12 days) and
 * left this section as the only one that could not answer "what did this chat
 * change".
 *
 * Change rows offer:
 * The section is scoped to the active workspace (see `resolveWorkspaceScope`),
 * so the changed files are the section's direct children — a workspace binder
 * level would only repeat the folder that is already in scope on every row.
 * That scope is applied **in the query** (`LogEventFilter.workspacePaths`) and
 * the read is paged, so `MAX_DIFFS_PER_QUERY` counts change rows *of this
 * workspace*: it used to be spent on the newest rows of the whole store, and
 * the section then dropped the other repositories' rows — a day of edits could
 * render as a few hundred changes from the last hour. When the budget does run
 * out, `isCapped()` says so and the section subtitle shows `· capped`.
 *
 * Feeds today from the GitHub Copilot, Cline / Roo Code, Aider and Windsurf
 * adapters — all of them stream into the same normalized store.
 *
 * Phase 4 honours the shared view filters: the free-text search and the agent
 * filter narrow this section exactly like the other two.
 *
 * Phase 5 — the section is session-first (`DiffSessionGroupItem`), so a chat row
 * answers "what did this conversation change" the way the other three sections
 * do, and every change row inherits its session from the parent instead of
 * being an unattributed entry in a twelve-day file history.
 */

const logWatch = createLogger().withContext('WatchLogs');

/**
 * Hard cap on change rows rendered for one section render.
 *
 * `queryScopedEvents` keeps paging until this many *matching* rows are
 * collected, so the budget is spent on the rows the section actually shows
 * (scoped to the active workspace, `patch` file operations excluded) instead of
 * on whatever the newest rows of the whole store happened to be.
 */
export const MAX_DIFFS_PER_QUERY = 2000;

// ---------------------------------------------------------------------------
// Selection helpers (pure, unit-tested)
// ---------------------------------------------------------------------------

/**
 * Whether an event belongs in the Diff Explorer. Patch-type file operations
 * are excluded because every inline edit group already emits a paired DiffEvent
 * (showing both would duplicate the same row).
 */
export function isDiffCandidate(event: LogEvent): boolean {
    if (event.type === 'diff') { return true; }
    if (event.type === 'fileOperation') {
        const op = (event as FileOperationEvent).operationType;
        return op !== 'patch';
    }
    return false;
}

/** 'create', 'delete', 'move', … for a file-op event. */
export function fileOperationLabel(event: FileOperationEvent): string {
    return event.operationType;
}

/** '+A −R' or '±?' badge text for a diff event. */
export function diffStatsLabel(event: DiffEvent): string {
    if (event.addedLines !== undefined || event.removedLines !== undefined) {
        return `+${event.addedLines ?? 0} −${event.removedLines ?? 0}`;
    }
    return '±?';
}

/** Short row description for a diff-candidate event. */
export function diffEventDescription(event: LogEvent): string {
    if (event.type === 'diff') {
        const d = event as DiffEvent;
        return `${logEventTypeLabel('diff')} · ${diffStatsLabel(d)} · ${event.tool}`;
    }
    const op = event as FileOperationEvent;
    return `${logEventTypeLabel('fileOperation')} · ${fileOperationLabel(op)} · ${event.tool}`;
}

/** Row label for a diff-candidate event (kept tight for narrow trees). */
export function diffEventLabel(event: LogEvent): string {
    return event.type === 'diff'
        ? 'diff'
        : (event as FileOperationEvent).operationType;
}

/**
 * VS Code codicon for a change row — one icon per operation, so the Diff
 * Explorer's leaves never wear the generic `file` (or the Unified Timeline's
 * `history`) icon of another section.
 */
export function diffEventIconId(event: LogEvent): string {
    if (event.type === 'diff') { return 'diff'; }
    switch ((event as FileOperationEvent).operationType) {
        case 'create': return 'file-add';
        case 'delete': return 'trash';
        case 'rename': return 'arrow-swap';
        case 'move': return 'move';
        case 'mkdir': return 'new-folder';
        // `patch` operations are filtered out (isDiffCandidate), but a store
        // written by an older adapter may still carry one.
        case 'patch': return 'diff';
        default: return 'file';
    }
}

/**
 * A human-friendly markdown document representing the event's change, used by
 * the "Open Patch" action (opened in a disposable untitled editor).
 */
export function renderPatchMarkdown(event: LogEvent): string {
    const when = event.timestamp ? new Date(event.timestamp).toLocaleString() : 'unknown';
    const filePath = getEventFilePath(event) ?? 'unknown path';
    const lines: string[] = [];
    lines.push(`## ${event.type === 'diff' ? 'Diff' : 'File operation'} — \`${filePath}\``);
    lines.push('');
    lines.push(`- **Tool:** ${event.tool}`);
    lines.push(`- **When:** ${when}`);
    if (event.sessionId) {
        lines.push(`- **Session:** ${event.sessionId}`);
    }
    if (event.type === 'diff') {
        const d = event as DiffEvent;
        if (d.addedLines !== undefined || d.removedLines !== undefined) {
            lines.push(`- **Lines:** +${d.addedLines ?? 0} −${d.removedLines ?? 0}`);
        }
        lines.push('');
        lines.push('```diff');
        lines.push(d.diffText);
        lines.push('```');
    } else {
        const op = event as FileOperationEvent;
        lines.push(`- **Operation:** ${op.operationType}`);
        if (op.oldPath) {
            lines.push(`- **From:** ${op.oldPath}`);
        }
        if (op.detail) {
            lines.push(`- **Detail:** ${op.detail}`);
        }
        if (event.raw && event.raw.length > 0) {
            lines.push('');
            lines.push('```json');
            lines.push(event.raw);
            lines.push('```');
        }
    }
    lines.push('');
    return lines.join('\n');
}

/**
 * Hover tooltip for a change row: a *short* patch preview rather than the whole
 * patch (a hovered 500-line diff is unreadable — the visual diff editor shows
 * the full change).
 */
export function diffEventTooltip(event: LogEvent, maxLines = 40): string {
    if (event.type !== 'diff') { return renderPatchMarkdown(event); }
    const d = event as DiffEvent;
    const text = d.diffText ?? '';
    const lines = text.split('\n');
    if (lines.length <= maxLines) { return text; }
    const remaining = lines.length - maxLines;
    return [
        ...lines.slice(0, maxLines),
        `… ${remaining} more line${remaining === 1 ? '' : 's'} — open the visual diff for the full change`,
    ].join('\n');
}

/** Split a file path into { basename, dirname } for compact tree labels. */
export function pathToDisplayInfo(filePath: string): { basename: string; dirname: string } {
    const normalized = filePath.replace(/\\/g, '/');
    const idx = normalized.lastIndexOf('/');
    if (idx < 0) {
        return { basename: normalized, dirname: '' };
    }
    return { basename: normalized.slice(idx + 1), dirname: normalized.slice(0, idx) };
}

/**
 * Case-insensitive collation with a case-sensitive tiebreaker.
 *
 * `sensitivity: 'base'` alone reports `a.ts` and `A.ts` as equal, which would
 * make the sort order depend on the input order; the second comparison makes
 * the order total (and therefore stable across refreshes).
 */
function collate(a: string, b: string): number {
    return a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true })
        || a.localeCompare(b);
}

/** Alphabetical comparison of two changed-file paths (case-insensitive). */
export function compareDiffFilePaths(a: string, b: string): number {
    return collate(a, b);
}

// ---------------------------------------------------------------------------
// Tree items
// ---------------------------------------------------------------------------

export type DiffExplorerTreeNode = DiffSessionGroupItem | DiffFileGroupItem | DiffEventLeafItem;

/**
 * Codicon of a session row.
 *
 * The section's icon family is the file family below this level (`file-code`
 * for a changed file, one operation icon per change row), so a chat row wears
 * the discussion icon — the same one the Sessions view uses for a chat — and
 * no row of this section can be mistaken for one of the other three.
 */
const DIFF_SESSION_ICON = 'comment-discussion';

/**
 * One chat session's changes — the section's root rows.
 *
 * The changes of a chat are a unit: they answer "what did this conversation
 * change", which is the question the other three sections answer too. Grouping
 * the changes by file *across sessions* (the previous shape) mixed a file's
 * edits from every chat and every day into one list — `sessionWebviewPanel.ts`
 * read as 135 rows from 11 chats spanning 12 days — and left every row
 * unattributed, so the section could not be read as the execution log of a
 * chat.
 *
 * Starts **collapsed**, like every group in the Commands view: opening the
 * section lists the chats, a chat lists its changed files, a file lists its
 * changes.
 */
export class DiffSessionGroupItem extends vscode.TreeItem {
    readonly sessionId: string;
    /** The session's changed files, alphabetically. */
    readonly fileGroups: DiffFileGroupItem[];

    constructor(sessionId: string, title: string, fileGroups: DiffFileGroupItem[], workspacePath?: string) {
        const changes = fileGroups.reduce((total, file) => total + file.events.length, 0);
        const files = fileGroups.length;
        super(title, changes > 0
            ? vscode.TreeItemCollapsibleState.Collapsed
            : vscode.TreeItemCollapsibleState.None);
        this.sessionId = sessionId;
        this.fileGroups = fileGroups;

        const parts = [`${changes} change${changes === 1 ? '' : 's'}`, `${files} file${files === 1 ? '' : 's'}`];
        if (workspacePath && workspacePath.length > 0) { parts.push(workspacePath); }
        this.description = parts.join(' · ');
        this.tooltip = [
            title,
            sessionId.startsWith('(') ? '' : `Session: ${sessionId}`,
            workspacePath ?? '',
        ].filter((line) => line.length > 0).join('\n');
        this.contextValue = 'logsDiffSession';
        this.iconPath = new vscode.ThemeIcon(DIFF_SESSION_ICON);
    }
}

/** A changed file inside one session — a chat's rows, listed alphabetically. */
export class DiffFileGroupItem extends vscode.TreeItem {
    readonly filePath: string;
    readonly events: LogEvent[];

    constructor(filePath: string, events: LogEvent[]) {
        const display = pathToDisplayInfo(filePath);
        super(display.basename || filePath, events.length > 0
            ? vscode.TreeItemCollapsibleState.Collapsed
            : vscode.TreeItemCollapsibleState.None);
        this.filePath = filePath;
        this.events = events;
        this.description = display.dirname
            ? `${events.length} change${events.length === 1 ? '' : 's'} · ${display.dirname}`
            : `${events.length} change${events.length === 1 ? '' : 's'}`;
        this.contextValue = 'logsDiffFile';
        this.iconPath = new vscode.ThemeIcon('file-code');
        this.tooltip = filePath;
    }
}

/** A single change row. */
export class DiffEventLeafItem extends vscode.TreeItem {
    readonly event: LogEvent;

    constructor(event: LogEvent) {
        super(diffEventLabel(event), vscode.TreeItemCollapsibleState.None);
        this.event = event;
        this.description = diffEventDescription(event);
        this.tooltip = diffEventTooltip(event);
        this.contextValue = event.type === 'diff' ? 'logsDiffEvent' : 'logsDiffFileOp';
        // Double-click / Enter: a diff opens in VS Code's native diff editor
        // (side-by-side visual diff); a file operation — which carries no
        // patch text — falls back to the detail webview.
        this.command = event.type === 'diff'
            ? { command: 'chatwizard.logs.diff.viewDiff', title: 'Open Visual Diff' }
            : { command: 'chatwizard.logs.diff.showDetails', title: 'Show Change Details' };
        this.iconPath = new vscode.ThemeIcon(diffEventIconId(event));
    }
}
// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export class DiffExplorerProvider implements vscode.TreeDataProvider<DiffExplorerTreeNode> {
    private readonly _onDidChangeTreeData = new vscode.EventEmitter<DiffExplorerTreeNode | undefined | void>();
    readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

    /** Changed files, alphabetically — flattened across the session groups. */
    private _fileGroups: DiffFileGroupItem[] = [];
    /** Chat sessions, newest first — the section's root rows. */
    private _sessionGroups: DiffSessionGroupItem[] = [];
    private _filters: LogViewFilters = emptyLogFilters();
    /** Phase 4: cache "filtered to nothing" so empty sections stop re-querying. */
    private _built = false;
    /** True when the row budget stopped the query (older changes exist). */
    private _capped = false;

    constructor(
        private readonly logService: LogService,
        private readonly resolveSessionTitle?: ExecSessionTitleResolver
    ) { }

    /**
     * Replace the active filters and rebuild. Only the search + agent facets
     * apply here — the Diff Explorer never lists command/error kinds.
     */
    setFilters(filters: LogViewFilters): void {
        this._filters = {
            search: filters.search,
            tool: filters.tool,
            workspacePaths: filters.workspacePaths,
        };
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

    /** True when a search / agent filter is narrowing this section. */
    filtersActive(): boolean {
        return hasActiveFilters(this._filters);
    }

    /** Re-query the store and rebuild the tree. */
    refresh(): void {
        this._rebuild();
        this._onDidChangeTreeData.fire();
    }

    getChildren(element?: DiffExplorerTreeNode): DiffExplorerTreeNode[] {
        if (!element) {
            if (!this._built) { this.refresh(); }
            return this._sessionGroups;
        }
        if (element instanceof DiffSessionGroupItem) {
            return element.fileGroups;
        }
        if (element instanceof DiffFileGroupItem) {
            return element.events.map((e) => new DiffEventLeafItem(e));
        }
        return [];
    }

    getTreeItem(element: DiffExplorerTreeNode): vscode.TreeItem {
        return element;
    }

    getParent(element: DiffExplorerTreeNode): DiffExplorerTreeNode | undefined {
        if (element instanceof DiffEventLeafItem) {
            return this._fileGroups.find((g) => g.events.some((e) => e.id === element.event.id));
        }
        if (element instanceof DiffFileGroupItem) {
            return this._sessionGroups.find((s) => s.fileGroups.includes(element));
        }
        // Session groups are the roots of this section, so they report the
        // section row as their parent (the composite view falls back to it).
        return undefined;
    }

    /**
     * Chat sessions currently rendered, newest first — the section's roots,
     * exactly like the other three Commands sections.
     */
    getSessionGroups(): DiffSessionGroupItem[] {
        this._ensureBuilt();
        return this._sessionGroups;
    }

    /**
     * Changed-file groups currently rendered, flattened across sessions.
     *
     * A file touched by three chats contributes three groups (one per chat) —
     * `getDistinctFileCount()` is what the section subtitle counts.
     */
    getFileGroups(): DiffFileGroupItem[] {
        this._ensureBuilt();
        return this._fileGroups;
    }

    /** How many *distinct* files the rendered sessions changed. */
    getDistinctFileCount(): number {
        return new Set(this.getFileGroups().map((group) => group.filePath)).size;
    }

    /** Total number of change events rendered across all files and sessions. */
    getTotalEvents(): number {
        return this.getFileGroups().reduce((total, file) => total + file.events.length, 0);
    }

    /**
     * True when `MAX_DIFFS_PER_QUERY` stopped the query, i.e. older changes of
     * this workspace exist in the store but are not rendered (the section
     * subtitle says so instead of pretending the history starts here).
     */
    isCapped(): boolean {
        return this._capped;
    }

    /** Build both views (sessions, and files flattened across them). */
    private _rebuild(): void {
        this._sessionGroups = this._buildSessionGroups();
        this._fileGroups = this._sessionGroups.flatMap((session) => session.fileGroups);
        this._built = true;
    }

    /** Lazily build on first read (VS Code may render before any accessor). */
    private _ensureBuilt(): void {
        if (!this._built) { this._rebuild(); }
    }

    private _buildSessionGroups(): DiffSessionGroupItem[] {
        let events: LogEvent[];
        try {
            // The search + workspace scope are applied by `queryScopedEvents`,
            // and the scope itself runs in SQL: the row budget must be spent on
            // *this* workspace, otherwise another repository's newest changes
            // push the active workspace's history out of the page (the bug that
            // made this section show only the last hour of a full day's work).
            // `isDiffCandidate` is the section predicate, so `patch` file
            // operations — already represented by their paired DiffEvent — do
            // not eat the budget either.
            const result = queryScopedEvents(this.logService, {
                filter: {
                    types: ['diff', 'fileOperation'],
                    tool: this._filters.tool,
                    order: 'desc',
                },
                filters: {
                    search: this._filters.search,
                    workspacePaths: this._filters.workspacePaths,
                },
                accept: isDiffCandidate,
                limit: MAX_DIFFS_PER_QUERY,
            });
            events = result.events;
            this._capped = result.capped;
        } catch (err) {
            // A broken/degraded store must never break tree rendering.
            logWatch.warn('diff explorer query failed: %s', err);
            this._capped = false;
            return [];
        }

        const bySession = new Map<string, LogEvent[]>();
        for (const event of events) {
            const key = event.sessionId ?? NO_SESSION_KEY;
            const bucket = bySession.get(key);
            if (bucket) { bucket.push(event); } else { bySession.set(key, [event]); }
        }

        const sessionGroups: DiffSessionGroupItem[] = [];
        for (const [sessionId, sessionEvents] of bySession) {
            const byFile = new Map<string, LogEvent[]>();
            for (const event of sessionEvents) {
                const key = getEventFilePath(event) ?? '';
                const bucket = byFile.get(key);
                if (bucket) { bucket.push(event); } else { byFile.set(key, [event]); }
            }

            const fileGroups: DiffFileGroupItem[] = [];
            for (const [filePath, fileEvents] of byFile) {
                // Change rows inside one file keep the edit timeline: newest
                // first, so a session's edits to a file read chronologically.
                fileEvents.sort((a, b) => (b.timestamp ?? '').localeCompare(a.timestamp ?? ''));
                fileGroups.push(new DiffFileGroupItem(filePath, fileEvents));
            }
            // Files stay alphabetical inside a session (case-insensitive, with a
            // case-sensitive tiebreaker) so a file is found by name instead of
            // by "when was it last touched".
            fileGroups.sort((a, b) => compareDiffFilePaths(a.filePath, b.filePath));

            const workspacePath = sessionEvents.find(
                (event) => event.workspacePath && event.workspacePath.length > 0
            )?.workspacePath;
            const title = resolveGroupTitle(sessionId, this.resolveSessionTitle, sessionEvents);
            sessionGroups.push(new DiffSessionGroupItem(sessionId, title, fileGroups, workspacePath));
        }

        // Newest change first across sessions, matching the other sections.
        sessionGroups.sort((a, b) => newestChangeOf(b).localeCompare(newestChangeOf(a)));
        return sessionGroups;
    }
}

/** Group key for events that carry no session id. */
export const NO_SESSION_KEY = '(no session)';

/** Timestamp of the newest change inside a session group. */
function newestChangeOf(group: DiffSessionGroupItem): string {
    let newest = '';
    for (const file of group.fileGroups) {
        const timestamp = file.events[0]?.timestamp ?? '';
        if (timestamp > newest) { newest = timestamp; }
    }
    return newest;
}
