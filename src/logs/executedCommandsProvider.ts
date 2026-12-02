import * as vscode from 'vscode';
import { LogService } from './logService';
import { CommandEvent, LogEvent } from './types';
import { LogViewFilters, emptyLogFilters, hasActiveFilters } from './logFilters';
import { queryScopedEvents } from './scopedEventQuery';
import { createLogger } from '../utils/logger';

/**
 * src/logs/executedCommandsProvider.ts
 *
 * Phase 2 — "Terminal Commands" section of the Commands view.
 *
 * The first user-facing surface from `docs/work-plan-watch-logs.md` Phase 2:
 * a searchable list of every shell / git / build / test command agents ran,
 * even when the model never mentioned the command in chat text.
 *
 * This section lists `command` events only — structured agent tool calls
 * (reading a file, searching, patching, …) are `toolCall` events and live in
 * their own "LLM Tool Calls" section (`toolCallsProvider.ts`). Splitting the
 * two is what makes both lists readable; the Unified Timeline remains the
 * merged feed of every kind.
 *
 * The section is intentionally tool-agnostic — it renders whatever
 * `CommandEvent`s the watch-logs store holds (fed by the Copilot, Cline / Roo
 * Code, Aider and Windsurf adapters). Commands are grouped per session, newest
 * first, and each row exposes copy + open-session actions.
 *
 * Phase 4 adds the shared view filters (`search`, agent, failures-only) so the
 * section honours exactly the same query as the other sections.
 */

const logWatch = createLogger().withContext('WatchLogs');

/** Hard cap on command rows rendered for one section render. */
export const MAX_COMMANDS_PER_QUERY = 2000;

/** Resolve a human-readable session title for an id, when available. */
export type ExecSessionTitleResolver = (sessionId: string) => string | undefined;

/**
 * Resolve the label for a session group.
 *
 * Order (mirrors the Sessions view — the chat title, never the raw id):
 *   1. the live session index (so a renamed chat is reflected immediately),
 *   2. the title captured on the events when they were harvested (sessions
 *      outside the current workspace scope / retention window),
 *   3. `Session <id>` only as a last resort.
 */
export function resolveGroupTitle(
    sessionId: string,
    titleResolver: ExecSessionTitleResolver | undefined,
    events: ReadonlyArray<{ sessionTitle?: string }>
): string {
    const live = titleResolver?.(sessionId);
    if (live && live.trim().length > 0) { return live.trim(); }

    const harvested = events.find((e) => e.sessionTitle && e.sessionTitle.trim().length > 0)?.sessionTitle;
    if (harvested && harvested.trim().length > 0) { return harvested.trim(); }

    return `Session ${sessionId.length > 12 ? sessionId.slice(0, 12) : sessionId}`;
}

// ---------------------------------------------------------------------------
// Display helpers (pure, unit-tested)
// ---------------------------------------------------------------------------

/** First non-empty line of a command, trimmed to a reasonable width. */
export function firstLineOf(commandText: string, max = 80): string {
    const line = commandText.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? '';
    if (line.length <= max) { return line; }
    return `${line.slice(0, max - 1)}…`;
}

/** Exit-status badge shown in the tree description. */
export function formatExitBadge(exitCode: number | undefined): string {
    if (exitCode === undefined) { return 'exit ?'; }
    return exitCode === 0 ? '✓ exit 0' : `✗ exit ${exitCode}`;
}

/**
 * Codicon of the session rows in the Terminal Commands section.
 *
 * Every section of the Commands view owns one icon (`terminal` / `tools` /
 * `history` / `file-code`) so a row says which sub view it belongs to without
 * being expanded — the sections used to share the Unified Timeline's
 * `history` (watch-like circle with an arrow) icon.
 */
export const EXEC_COMMANDS_GROUP_ICON = 'terminal';

/**
 * Codicon for an executed command row — the terminal family only: `run` while
 * the exit code is unknown, `terminal` for a clean exit and `error` for a
 * failure. Nothing else in the Commands view uses these three icons.
 */
export function execCommandIconId(exitCode: number | undefined): string {
    return exitCode === undefined ? 'run' : exitCode === 0 ? 'terminal' : 'error';
}

// ---------------------------------------------------------------------------
// Tree items
// ---------------------------------------------------------------------------

/**
 * A session header node. Children are the session's `ExecCommandsLeafItem`s.
 *
 * Starts **collapsed**, like every group in the Commands view: expanding the
 * "Executed Commands" section then lists one row per session instead of
 * spilling every command of every session into the sidebar.
 */
export class ExecCommandsGroupItem extends vscode.TreeItem {
    readonly sessionId: string;
    readonly commands: CommandEvent[];

    constructor(
        sessionId: string,
        title: string,
        commands: CommandEvent[],
        workspacePath?: string
    ) {
        const count = commands.length;
        super(title, count > 0 ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
        this.sessionId = sessionId;
        this.commands = commands;
        this.description = workspacePath && workspacePath.length > 0
            ? `${count} command${count === 1 ? '' : 's'} · ${workspacePath}`
            : `${count} command${count === 1 ? '' : 's'}`;
        // The label is the chat title; keep the full session id discoverable.
        this.tooltip = [title, `Session: ${sessionId}`, workspacePath ?? '']
            .filter((line) => line && line.length > 0)
            .join('\n');
        this.contextValue = 'execCommandsGroup';
        this.iconPath = new vscode.ThemeIcon(EXEC_COMMANDS_GROUP_ICON);
    }
}

/** A single executed command row. */
export class ExecCommandsLeafItem extends vscode.TreeItem {
    readonly event: CommandEvent;

    constructor(event: CommandEvent) {
        super(firstLineOf(event.commandText), vscode.TreeItemCollapsibleState.None);
        this.event = event;
        this.description = formatExitBadge(event.exitCode);
        this.tooltip = event.commandText;
        this.contextValue = 'execCommand';
        // Double-click / Enter opens a webview with the full command contents.
        this.command = {
            command: 'chatwizard.execCommands.showDetails',
            title: 'Show Full Command',
        };
        const exit = event.exitCode;
        this.iconPath = new vscode.ThemeIcon(
            execCommandIconId(exit),
            // A failed command keeps its terminal-family icon but turns red,
            // matching how the Unified Timeline colours failures.
            exit !== undefined && exit !== 0
                ? new vscode.ThemeColor('problemsErrorIcon.foreground')
                : undefined
        );
    }
}

export type ExecCommandsTreeNode = ExecCommandsGroupItem | ExecCommandsLeafItem;
// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export class ExecutedCommandsProvider implements vscode.TreeDataProvider<ExecCommandsTreeNode> {
    private readonly _onDidChangeTreeData = new vscode.EventEmitter<ExecCommandsTreeNode | undefined | void>();
    readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

    private _groups: ExecCommandsGroupItem[] = [];
    private _filters: LogViewFilters = emptyLogFilters();
    /**
     * Phase 4: an empty result set is a valid, cacheable state. Without this
     * flag every `getChildren()` on a filtered-to-nothing section would re-run
     * the store query.
     */
    private _built = false;
    /** True when the row budget stopped the query (older commands exist). */
    private _capped = false;

    constructor(
        private readonly logService: LogService,
        private readonly resolveSessionTitle?: ExecSessionTitleResolver
    ) { }

    /**
     * Replace the active filters and rebuild. `types` is ignored here — this
     * section only ever renders `command` events.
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
        this._filters = { ...this._filters, workspacePaths: workspacePaths.length > 0 ? [...workspacePaths] : undefined };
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

    /** True when `MAX_COMMANDS_PER_QUERY` stopped the query (older rows exist). */
    isCapped(): boolean {
        return this._capped;
    }

    /** Re-query the store and rebuild the tree. */
    refresh(): void {
        this._groups = this._buildGroups();
        this._built = true;
        this._onDidChangeTreeData.fire();
    }

    getChildren(element?: ExecCommandsTreeNode): ExecCommandsTreeNode[] {
        if (!element) {
            if (!this._built) { this.refresh(); }
            return this._groups;
        }
        if (element instanceof ExecCommandsGroupItem) {
            return element.commands.map((c) => new ExecCommandsLeafItem(c));
        }
        return [];
    }

    getTreeItem(element: ExecCommandsTreeNode): vscode.TreeItem {
        return element;
    }

    getParent(element: ExecCommandsTreeNode): ExecCommandsGroupItem | undefined {
        if (element instanceof ExecCommandsLeafItem) {
            return this._groups.find((g) => g.sessionId === element.event.sessionId);
        }
        return undefined;
    }

    /** All groups currently rendered (useful for tests + stats). */
    getGroups(): ExecCommandsGroupItem[] {
        // Lazily build on first read: VS Code normally calls getChildren(),
        // but tests (and any caller inspecting the tree before it rendered)
        // must see the store contents rather than a permanently empty list.
        if (!this._built) {
            this._groups = this._buildGroups();
            this._built = true;
        }
        return this._groups;
    }

    private _buildGroups(): ExecCommandsGroupItem[] {
        let events: LogEvent[];
        try {
            // `queryScopedEvents` pushes the workspace scope into the store
            // query (so the budget is spent on this workspace, not on whichever
            // repository happens to be the busiest) and pages until the budget
            // holds *matching* rows.
            const result = queryScopedEvents(this.logService, {
                filter: { type: 'command', tool: this._filters.tool, order: 'desc' },
                filters: {
                    search: this._filters.search,
                    failuresOnly: this._filters.failuresOnly,
                    workspacePaths: this._filters.workspacePaths,
                },
                limit: MAX_COMMANDS_PER_QUERY,
            });
            events = result.events;
            this._capped = result.capped;
        } catch (err) {
            // A broken/degraded store must never break tree rendering.
            logWatch.warn('executed commands query failed: %s', err);
            this._capped = false;
            return [];
        }

        const bySession = new Map<string, CommandEvent[]>();
        for (const event of events) {
            // The store narrows the event to its concrete type; cast defensively
            // here since the public LogEvent union keeps `commandText` optional.
            const command = event as CommandEvent;
            const key = command.sessionId ?? '(no session)';
            const bucket = bySession.get(key);
            if (bucket) {
                bucket.push(command);
            } else {
                bySession.set(key, [command]);
            }
        }

        const groups: ExecCommandsGroupItem[] = [];
        for (const [sessionId, commands] of bySession) {
            commands.sort((a, b) => (b.timestamp ?? '').localeCompare(a.timestamp ?? ''));
            const workspacePath = commands.find((c) => c.workspacePath)?.workspacePath;
            const title = resolveGroupTitle(sessionId, this.resolveSessionTitle, commands);
            groups.push(new ExecCommandsGroupItem(sessionId, title, commands, workspacePath));
        }

        // Newest command first across groups.
        groups.sort((a, b) => {
            const aLast = a.commands[0]?.timestamp ?? '';
            const bLast = b.commands[0]?.timestamp ?? '';
            return bLast.localeCompare(aLast);
        });

        return groups;
    }
}