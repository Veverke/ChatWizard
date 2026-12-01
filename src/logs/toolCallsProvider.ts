import * as vscode from 'vscode';
import { LogService } from './logService';
import { ToolCallEvent } from './types';
import { LogViewFilters, emptyLogFilters, hasActiveFilters } from './logFilters';
import { queryScopedEvents } from './scopedEventQuery';
import {
    ExecSessionTitleResolver,
    resolveGroupTitle,
} from './executedCommandsProvider';
import { formatEventTime } from './unifiedTimelineProvider';
import {
    describeToolCall,
    toolCallInputText,
    toolCallLabel,
    toolCallTarget,
} from './logEventSummary';
import { createLogger } from '../utils/logger';

/**
 * src/logs/toolCallsProvider.ts
 *
 * UX pass — "LLM Tool Calls" section of the Commands view.
 *
 * The "Terminal Commands" section only lists `command` events (shell / git /
 * build / test invocations). Everything else an agent *did* through a
 * structured tool — reading a file, searching the codebase, applying a patch,
 * asking a question — is normalized as a `ToolCallEvent` and used to be
 * visible only inside the Unified Timeline, which made the Commands view look
 * empty for tool-heavy agents (GitHub Copilot's agent host emits almost
 * nothing else).
 *
 * This section lists those tool calls, grouped per chat session and newest
 * first, using the same shared filters (search / agent / failures-only) and
 * workspace scope as the other sections.
 *
 * **Consecutive identical calls collapse into one run row.** An agent that
 * reads the same file twelve times in a row (or re-runs the same command while
 * debugging) used to spill twelve identical rows into the tree; the run row
 * says `view [src/app.ts] × 12` and expands into the individual calls, so the
 * signal (how many times, how recently) survives without the noise.
 *
 * Rows are self-describing: the label is `toolName [identifying argument]`
 * (`view [src/extension.ts]`, `powershell [npm test]`), the tooltip carries
 * the plain-English description and the arguments, and clicking a row opens
 * the shared detail webview with the Description + Input/Output sections.
 */

const logWatch = createLogger().withContext('WatchLogs');

/** Hard cap on tool-call rows rendered for one section render. */
export const MAX_TOOL_CALLS_PER_QUERY = 2000;

// ---------------------------------------------------------------------------
// Display helpers (pure, unit-tested)
// ---------------------------------------------------------------------------

/** Outcome badge shown in the tree description (empty when unknown). */
export function formatToolCallBadge(event: ToolCallEvent): string {
    if (event.success === false) { return '✗ failed'; }
    if (event.success === true) { return '✓ ok'; }
    return '';
}

/** Secondary description: outcome badge + timestamp. */
export function toolCallDescription(event: ToolCallEvent): string {
    const time = formatEventTime(event.timestamp);
    return [formatToolCallBadge(event), time].filter((part) => part.length > 0).join(' · ');
}

/**
 * Codicon shared by the "LLM Tool Calls" session rows and its leaf rows.
 *
 * The section owns `tools` exactly like Terminal Commands owns `terminal`, the
 * Unified Timeline owns `history` and the Diff Explorer owns `file-code`, so a
 * row is attributable to its sub view at a glance.
 */
export const TOOL_CALLS_ICON = 'tools';

// ---------------------------------------------------------------------------
// Consecutive-run grouping (pure, unit-tested)
// ---------------------------------------------------------------------------

/**
 * What makes two tool calls "identical" for run grouping.
 *
 * The tool id plus the argument that identifies the call (`path`, `command`,
 * `query`, …) — i.e. exactly the pair the row label is built from, only wider,
 * so two long paths that share a truncated prefix are not merged. Calls with no
 * identifying argument fall back to their serialized arguments rather than
 * being merged on the tool name alone.
 */
export function toolCallIdentity(event: ToolCallEvent): string {
    const name = (event.toolName ?? '').trim().toLowerCase();
    const target = toolCallTarget(event, 400);
    if (target) { return `${name}\u0000${target}`; }
    let args = '';
    try {
        args = event.arguments ? JSON.stringify(event.arguments) : '';
    } catch {
        args = '';
    }
    return `${name}\u0000${args}`;
}

/** A stretch of consecutive identical tool calls (1..n events, newest first). */
export interface ToolCallRun {
    /** Identity shared by every event in the run (`toolCallIdentity`). */
    identity: string;
    /** The events of the run, in the order they were handed in (newest first). */
    events: ToolCallEvent[];
}

/**
 * Collapse **consecutive** identical tool calls into runs.
 *
 * Only neighbouring calls merge: `view a`, `view a`, `grep x`, `view a` is
 * three runs, not two — the interleaved call is part of the story, and a
 * cross-session "top tools" ranking is a different question (the Unified
 * Timeline and `logStats` answer it).
 */
export function groupConsecutiveToolCalls(events: readonly ToolCallEvent[]): ToolCallRun[] {
    const runs: ToolCallRun[] = [];
    for (const event of events) {
        const identity = toolCallIdentity(event);
        const last = runs[runs.length - 1];
        if (last && last.identity === identity) {
            last.events.push(event);
            continue;
        }
        runs.push({ identity, events: [event] });
    }
    return runs;
}

/** `10:05` for one call, `10:02–10:44` for a run (newest first). */
export function toolCallRunTimeSpan(events: readonly ToolCallEvent[]): string {
    const times = events
        .map((event) => formatEventTime(event.timestamp))
        .filter((time) => time.length > 0);
    if (times.length === 0) { return ''; }
    const newest = times[0];
    const oldest = times[times.length - 1];
    return newest === oldest ? newest : `${oldest}–${newest}`;
}

/**
 * Secondary description of a run row: how it ended + when it happened.
 * A run that contains failures says so — merging must never hide a red row.
 */
export function toolCallRunDescription(events: readonly ToolCallEvent[]): string {
    const failed = events.filter((event) => event.success === false).length;
    const outcome = failed > 0
        ? `✗ ${failed} failed`
        : events.every((event) => event.success === true) ? '✓ ok' : '';
    return [outcome, toolCallRunTimeSpan(events)].filter((part) => part.length > 0).join(' · ');
}

// ---------------------------------------------------------------------------
// Tree items
// ---------------------------------------------------------------------------

/**
 * A session header. Children are the session's runs and single calls.
 *
 * Starts **collapsed**, like every group in the Commands view, so expanding
 * the section lists one row per session instead of spilling every tool call
 * of every session into the sidebar.
 */
export class ToolCallsGroupItem extends vscode.TreeItem {
    readonly sessionId: string;
    readonly events: ToolCallEvent[];
    /** Child rows, built on first expansion (a session can hold thousands). */
    private _children?: ToolCallsChildNode[];

    constructor(
        sessionId: string,
        title: string,
        events: ToolCallEvent[],
        workspacePath?: string
    ) {
        const count = events.length;
        super(title, count > 0 ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
        this.sessionId = sessionId;
        this.events = events;
        this.description = workspacePath && workspacePath.length > 0
            ? `${count} tool call${count === 1 ? '' : 's'} · ${workspacePath}`
            : `${count} tool call${count === 1 ? '' : 's'}`;
        // The label is the chat title; keep the full session id discoverable.
        this.tooltip = [title, `Session: ${sessionId}`, workspacePath ?? '']
            .filter((line) => line && line.length > 0)
            .join('\n');
        this.contextValue = 'toolCallsGroup';
        this.iconPath = new vscode.ThemeIcon(TOOL_CALLS_ICON);
    }

    /** Rows of this session: one per run of identical calls, else per call. */
    children(): ToolCallsChildNode[] {
        if (!this._children) { this._children = buildToolCallRows(this.events); }
        return this._children;
    }
}

/** A single tool-call row: `toolName [file / command / query]`. */
export class ToolCallLeafItem extends vscode.TreeItem {
    readonly event: ToolCallEvent;

    constructor(event: ToolCallEvent) {
        super(toolCallLabel(event), vscode.TreeItemCollapsibleState.None);
        this.event = event;
        this.description = toolCallDescription(event);
        // Full description + arguments + raw payload — everything the row is
        // about, without opening the detail webview.
        this.tooltip = [
            describeToolCall(event),
            toolCallInputText(event) ?? '',
            event.raw ?? '',
        ].filter((part) => part.length > 0).join('\n\n');
        this.contextValue = 'toolCall';
        // Double-click / Enter opens a webview with the full call contents.
        this.command = {
            command: 'chatwizard.logs.toolCalls.showDetails',
            title: 'Show Tool Call Details',
        };
        this.iconPath = new vscode.ThemeIcon(
            TOOL_CALLS_ICON,
            event.success === false ? new vscode.ThemeColor('problemsErrorIcon.foreground') : undefined
        );
    }
}

/**
 * A run of consecutive identical tool calls, collapsed into one row.
 *
 * The count lives **in the title** (`view [src/app.ts] × 12`) because that is
 * what the row is: the same call twelve times. Expanding it lists the twelve
 * individual calls, each with its own time and detail webview, so grouping
 * hides noise without hiding anything else.
 */
export class ToolCallRunItem extends vscode.TreeItem {
    readonly events: ToolCallEvent[];

    constructor(events: ToolCallEvent[]) {
        const first = events[0];
        super(
            `${toolCallLabel(first)} × ${events.length}`,
            vscode.TreeItemCollapsibleState.Collapsed
        );
        this.events = events;
        this.description = toolCallRunDescription(events);
        this.tooltip = [
            `${events.length} consecutive identical calls`,
            describeToolCall(first),
            toolCallRunTimeSpan(events),
            toolCallInputText(first) ?? '',
        ].filter((part) => part.length > 0).join('\n\n');
        this.contextValue = 'toolCallRun';
        this.iconPath = new vscode.ThemeIcon(
            TOOL_CALLS_ICON,
            events.some((event) => event.success === false)
                ? new vscode.ThemeColor('problemsErrorIcon.foreground')
                : undefined
        );
    }
}

/** A child row of a session group: one call, or one run of identical calls. */
export type ToolCallsChildNode = ToolCallRunItem | ToolCallLeafItem;

/**
 * Session events → child rows. Singleton runs stay plain rows, so the tree only
 * grows a level where there is actually repetition to collapse.
 */
export function buildToolCallRows(events: readonly ToolCallEvent[]): ToolCallsChildNode[] {
    return groupConsecutiveToolCalls(events).map((run) => (
        run.events.length > 1
            ? new ToolCallRunItem(run.events)
            : new ToolCallLeafItem(run.events[0])
    ));
}

export type ToolCallsTreeNode = ToolCallsGroupItem | ToolCallsChildNode;

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export class ToolCallsProvider implements vscode.TreeDataProvider<ToolCallsTreeNode> {
    private readonly _onDidChangeTreeData = new vscode.EventEmitter<ToolCallsTreeNode | undefined | void>();
    readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

    private _groups: ToolCallsGroupItem[] = [];
    private _filters: LogViewFilters = emptyLogFilters();
    /**
     * An empty result set is a valid, cacheable state: without this flag every
     * `getChildren()` on a filtered-to-nothing section would re-run the query.
     */
    private _built = false;
    /** True when the row budget stopped the query (older tool calls exist). */
    private _capped = false;

    constructor(
        private readonly logService: LogService,
        private readonly resolveSessionTitle?: ExecSessionTitleResolver
    ) { }

    /**
     * Replace the active filters and rebuild. `types` is ignored here — this
     * section only ever renders `toolCall` events.
     */
    setFilters(filters: LogViewFilters): void {
        this._filters = {
            search: filters.search,
            tool: filters.tool,
            failuresOnly: filters.failuresOnly,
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

    /** True when a search / agent / failures filter is narrowing this section. */
    filtersActive(): boolean {
        return hasActiveFilters(this._filters);
    }

    /** True when `MAX_TOOL_CALLS_PER_QUERY` stopped the query. */
    isCapped(): boolean {
        return this._capped;
    }

    /** Re-query the store and rebuild the tree. */
    refresh(): void {
        this._groups = this._buildGroups();
        this._built = true;
        this._onDidChangeTreeData.fire();
    }

    getChildren(element?: ToolCallsTreeNode): ToolCallsTreeNode[] {
        if (!element) {
            if (!this._built) { this.refresh(); }
            return this._groups;
        }
        if (element instanceof ToolCallsGroupItem) {
            return element.children();
        }
        if (element instanceof ToolCallRunItem) {
            return element.events.map((event) => new ToolCallLeafItem(event));
        }
        return [];
    }

    getTreeItem(element: ToolCallsTreeNode): vscode.TreeItem {
        return element;
    }

    getParent(element: ToolCallsTreeNode): ToolCallsGroupItem | ToolCallRunItem | undefined {
        if (element instanceof ToolCallRunItem) {
            return this._groups.find((g) => g.sessionId === element.events[0]?.sessionId);
        }
        if (element instanceof ToolCallLeafItem) {
            const group = this._groups.find((g) => g.sessionId === element.event.sessionId);
            if (!group) { return undefined; }
            // A leaf rendered under a run reports that run, so `reveal()` can
            // walk the chain it is actually part of.
            const run = group.children().find(
                (node): node is ToolCallRunItem =>
                    node instanceof ToolCallRunItem && node.events.some((e) => e.id === element.event.id)
            );
            return run ?? group;
        }
        return undefined;
    }

    /** All groups currently rendered (useful for tests + stats). */
    getGroups(): ToolCallsGroupItem[] {
        // Lazily build on first read: VS Code normally calls getChildren(),
        // but tests (and any caller inspecting the tree before it rendered)
        // must see the store contents rather than a permanently empty list.
        if (!this._built) {
            this._groups = this._buildGroups();
            this._built = true;
        }
        return this._groups;
    }

    private _buildGroups(): ToolCallsGroupItem[] {
        let events: ToolCallEvent[];
        try {
            // Scoped (and paged) by `queryScopedEvents`: the budget must be
            // spent on this workspace's calls, not on the newest calls of every
            // repository in the shared store.
            const result = queryScopedEvents(this.logService, {
                filter: { type: 'toolCall', tool: this._filters.tool, order: 'desc' },
                filters: {
                    search: this._filters.search,
                    failuresOnly: this._filters.failuresOnly,
                    workspacePaths: this._filters.workspacePaths,
                },
                limit: MAX_TOOL_CALLS_PER_QUERY,
            });
            events = result.events as ToolCallEvent[];
            this._capped = result.capped;
        } catch (err) {
            // A broken/degraded store must never break tree rendering.
            logWatch.warn('tool calls query failed: %s', err);
            this._capped = false;
            return [];
        }

        const bySession = new Map<string, ToolCallEvent[]>();
        for (const event of events) {
            const key = event.sessionId ?? '(no session)';
            const bucket = bySession.get(key);
            if (bucket) {
                bucket.push(event);
            } else {
                bySession.set(key, [event]);
            }
        }

        const groups: ToolCallsGroupItem[] = [];
        for (const [sessionId, calls] of bySession) {
            calls.sort((a, b) => (b.timestamp ?? '').localeCompare(a.timestamp ?? ''));
            const workspacePath = calls.find((c) => c.workspacePath)?.workspacePath;
            const title = resolveGroupTitle(sessionId, this.resolveSessionTitle, calls);
            groups.push(new ToolCallsGroupItem(sessionId, title, calls, workspacePath));
        }

        // Newest call first across groups.
        groups.sort((a, b) => {
            const aLast = a.events[0]?.timestamp ?? '';
            const bLast = b.events[0]?.timestamp ?? '';
            return bLast.localeCompare(aLast);
        });

        return groups;
    }
}

