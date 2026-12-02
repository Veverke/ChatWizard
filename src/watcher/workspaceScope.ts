// src/watcher/workspaceScope.ts
import * as fs from 'fs';
import * as path from 'path';
import { ScopedWorkspace, SessionSource } from '../types/index';
import {
    WorkspaceAlias,
    expandPathsWithAliases,
    workspaceIdsForPaths,
} from '../workspace/workspaceLinks';

const STORAGE_KEY = 'chatwizard.selectedWorkspaceIds';
/** Legacy key — read once for migration, cleared by resetToDefault(). */
const LEGACY_MANUAL_KEY = 'chatwizard.workspaceScopeManuallySet';

// Minimal interface so that the class is testable without a full vscode.ExtensionContext.
interface GlobalState {
    get<T>(key: string): T | undefined;
    update(key: string, value: unknown): Thenable<void>;
}

export interface ExtensionContextLike {
    globalState: GlobalState;
}

/** Small, stable hash for the per-window state key (djb2 → 8 hex chars). */
function shortHash(value: string): string {
    let hash = 5381;
    for (let i = 0; i < value.length; i++) {
        hash = ((hash << 5) + hash + value.charCodeAt(i)) | 0;
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
}

function dedupe(values: readonly string[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const value of values) {
        if (!value || seen.has(value)) { continue; }
        seen.add(value);
        out.push(value);
    }
    return out;
}

/**
 * Owns the persisted workspace scope selection **and** the effective scope used
 * by the index.
 *
 * **Persisted selection (per window).**
 * - Stored under a key derived from the currently open folder(s), so two VS Code
 *   windows no longer fight over one global value (they used to: whichever window
 *   activated last won, and the other window silently changed scope on its next
 *   restart).
 * - `initDefault()` *adds* the open folder's workspace ids to the window's
 *   selection instead of replacing it, so a manual pick survives reloads.
 * - The legacy global value is read once (no `::<window>` suffix) so existing
 *   users keep their selection until their first activation writes the new key.
 *
 * **Effective scope.**
 * - `setWorkspaceAliases()` + `recomputeEffective()` widen the selection with
 *   folders that are a previous location of the current one (rename tracking,
 *   see `src/workspace/workspaceLinks.ts`).
 * - `getEffectiveIds()` / `getEffectivePaths()` are what the collectors and the
 *   scope filters consume; `getSelectedIds()` keeps returning *only* what the
 *   user picked, which is what `Manage Watched Workspaces` displays.
 *
 * **Scope logic:**
 * - On activation with an open workspace folder, `initDefault()` unions the
 *   workspaces matching that folder with the window's persisted selection.
 * - On activation with **no** open workspace folder (e.g. a debug Extension Host
 *   launched without a folder), the persisted selection is kept as-is.
 * - Path changes (claudeProjectsPath etc.) call `resetToDefault()` first so that
 *   `initDefault()` re-detects from the new path on the following call.
 */
export class WorkspaceScopeManager {
    private readonly _context: ExtensionContextLike;
    /** Test seam — when omitted the key is derived from the real VS Code window. */
    private readonly _windowKeyOverride: string | undefined;
    private _aliases: WorkspaceAlias[] = [];
    private _effectiveIds: string[] = [];
    private _effectivePaths: string[] = [];

    constructor(context: ExtensionContextLike, windowKey?: string) {
        this._context = context;
        this._windowKeyOverride = windowKey;
    }

    /** Returns the normalised, lowercase paths of currently open VS Code workspace folders. */
    private _getOpenFolderPaths(): string[] {
        try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const vscode = require('vscode') as typeof import('vscode');
            return (vscode.workspace.workspaceFolders ?? []).map(f =>
                path.normalize(f.uri.fsPath).toLowerCase()
            );
        } catch {
            // Not running in a VS Code extension host (e.g. unit tests).
            return [];
        }
    }

    /** Per-window suffix: the sorted folder URIs of this window, hashed. */
    private _windowKey(): string {
        if (this._windowKeyOverride !== undefined) { return this._windowKeyOverride; }
        try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const vscode = require('vscode') as typeof import('vscode');
            const folders = (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.toString()).sort();
            return folders.length === 0 ? 'empty' : shortHash(folders.join('|'));
        } catch {
            return 'test';
        }
    }

    /** Storage key for this window's selection. */
    private _storageKey(): string {
        return `${STORAGE_KEY}::${this._windowKey()}`;
    }

    /** This window's persisted selection, or `undefined` when nothing was stored yet. */
    private _readWindowSelection(): string[] | undefined {
        const value = this._context.globalState.get<unknown>(this._storageKey());
        return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : undefined;
    }

    /**
     * Called on every activation. Sets the scope to the workspaces matching the
     * currently open VS Code workspace folder(s), keeping the window's manual picks.
     *
     * - Open folder found → scope = union(window selection, ids of matching workspaces).
     * - Open folder not in `available` (no chat history yet) → the window selection
     *   is kept (possibly `[]`).
     * - **No folder open** (e.g. debug Extension Host without a workspace) → keep
     *   the existing persisted selection unchanged.
     *
     * On Windows path comparison is case-insensitive; both sides are `path.normalize()`d.
     */
    async initDefault(available: ScopedWorkspace[]): Promise<void> {
        const openFolderPaths = this._getOpenFolderPaths();

        if (openFolderPaths.length === 0) {
            this.recomputeEffective(available);
            return;
        }

        const openIds = available
            .filter(ws => openFolderPaths.includes(path.normalize(ws.workspacePath).toLowerCase()))
            .map(ws => ws.id);

        // Only union with a selection that belongs to this window: the legacy
        // global value may have been written by a *different* window, so it is
        // used once as the starting point and then replaced by the window key.
        const previous = this._readWindowSelection();
        const ids = dedupe(previous ? [...openIds, ...previous] : openIds);

        await this._context.globalState.update(this._storageKey(), ids);
        this.recomputeEffective(available);
    }

    /** Returns the workspace ids the user picked (window-scoped; legacy value as fallback). */
    getSelectedIds(): string[] {
        const scoped = this._readWindowSelection();
        if (scoped) { return scoped; }
        return this._context.globalState.get<string[]>(STORAGE_KEY) ?? [];
    }

    /** Returns the normalised, lowercase paths of the currently open VS Code workspace folders. */
    getOpenFolderPaths(): string[] {
        return this._getOpenFolderPaths();
    }

    /** Persists a new selection of workspace IDs for this window. */
    setSelectedIds(ids: string[]): void {
        void this._context.globalState.update(this._storageKey(), ids);
    }

    /**
     * Clears the persisted scope so `initDefault()` re-detects on next activation.
     * Also clears any legacy manual-mode flag from earlier versions.
     */
    resetToDefault(): void {
        void this._context.globalState.update(this._storageKey(), undefined);
        void this._context.globalState.update(STORAGE_KEY, undefined);
        void this._context.globalState.update(LEGACY_MANUAL_KEY, undefined);
    }

    // ── Rename tracking ──────────────────────────────────────────────────────

    /** Installs the folder links used to widen the effective scope. */
    setWorkspaceAliases(aliases: WorkspaceAlias[]): void {
        this._aliases = aliases;
    }

    /** Currently installed folder links (accepted `auto`/`user` and `rejected`). */
    getWorkspaceAliases(): WorkspaceAlias[] {
        return this._aliases;
    }

    /**
     * Recomputes the effective scope from the persisted selection, the open
     * folders and the installed aliases. Call after changing any of the three.
     */
    recomputeEffective(available: readonly ScopedWorkspace[]): void {
        const openPaths = this._getOpenFolderPaths();
        const paths = expandPathsWithAliases(openPaths, this._aliases);
        const aliasIds = workspaceIdsForPaths(available, paths);
        this._effectiveIds = dedupe([...this.getSelectedIds(), ...aliasIds]);
        this._effectivePaths = paths;
    }

    /**
     * Workspace ids to index: the user selection **plus** any workspace whose
     * folder is a previous location of an open folder (rename tracking).
     */
    getEffectiveIds(): string[] {
        return this._effectiveIds.length > 0 ? this._effectiveIds : this.getSelectedIds();
    }

    /**
     * Folder paths that count as "in scope" for path-scoped sources: the open
     * folders plus their aliased previous locations.
     */
    getEffectivePaths(): string[] {
        // Fall back through the *public* accessor, not `_getOpenFolderPaths()`:
        // the two must be interchangeable so a caller (or a test host) that
        // pins the open folders via `getOpenFolderPaths()` also drives the
        // live-watcher scope check, which reads this method.
        return this._effectivePaths.length > 0
            ? this._effectivePaths
            : this.getOpenFolderPaths();
    }
}

/**
 * The workspace folder paths behind a set of scoped workspace IDs.
 *
 * One row per folder: Copilot, Cursor and Windsurf all report the same folder
 * under different IDs, so the result is de-duplicated (case-insensitively on
 * Windows). IDs that are not in `available` contribute nothing.
 */
export function workspacePathsForIds(
    available: readonly ScopedWorkspace[],
    ids: readonly string[]
): string[] {
    const wanted = new Set(ids);
    if (wanted.size === 0) { return []; }

    const seen = new Set<string>();
    const paths: string[] = [];
    for (const ws of available) {
        if (!wanted.has(ws.id)) { continue; }
        if (!ws.workspacePath || ws.workspacePath.trim().length === 0) { continue; }
        const key = path.normalize(ws.workspacePath).toLowerCase();
        if (seen.has(key)) { continue; }
        seen.add(key);
        paths.push(ws.workspacePath);
    }
    return paths;
}

/**
 * Returns the total size in **bytes** of session data files for a workspace.
 * File selection depends on the source:
 * - **copilot**: `<storageDir>/chatSessions/*.jsonl`
 * - **claude**:  `<storageDir>/*.jsonl`
 * - **cline / roocode**: `<storageDir>/<taskId>/api_conversation_history.json` (one per task subdir)
 * - **cursor / windsurf**: `<storageDir>/state.vscdb`
 * - **aider**: `<storageDir>/.aider.chat.history.md`
 *
 * Returns `0` on any I/O error.
 */
export async function calcWorkspaceSizeBytes(
    storageDir: string,
    source: SessionSource
): Promise<number> {
    try {
        if (source === 'copilot') {
            const dir = path.join(storageDir, 'chatSessions');
            const entries = await fs.promises.readdir(dir);
            const sizes = await Promise.all(
                entries.filter(e => e.endsWith('.jsonl')).map(async f => {
                    try { return (await fs.promises.stat(path.join(dir, f))).size; } catch { return 0; }
                })
            );
            return sizes.reduce((acc, s) => acc + s, 0);
        }

        if (source === 'claude') {
            const entries = await fs.promises.readdir(storageDir);
            const sizes = await Promise.all(
                entries.filter(e => e.endsWith('.jsonl')).map(async f => {
                    try { return (await fs.promises.stat(path.join(storageDir, f))).size; } catch { return 0; }
                })
            );
            return sizes.reduce((acc, s) => acc + s, 0);
        }

        if (source === 'cline' || source === 'roocode') {
            const entries = await fs.promises.readdir(storageDir, { withFileTypes: true });
            const sizes = await Promise.all(
                entries.filter(e => e.isDirectory()).map(async entry => {
                    const convFile = path.join(storageDir, entry.name, 'api_conversation_history.json');
                    try { return (await fs.promises.stat(convFile)).size; } catch { return 0; }
                })
            );
            return sizes.reduce((acc, s) => acc + s, 0);
        }

        if (source === 'cursor' || source === 'windsurf') {
            const vscdb = path.join(storageDir, 'state.vscdb');
            try { return (await fs.promises.stat(vscdb)).size; } catch { return 0; }
        }

        if (source === 'aider') {
            const histFile = path.join(storageDir, '.aider.chat.history.md');
            try { return (await fs.promises.stat(histFile)).size; } catch { return 0; }
        }

        // Antigravity is not workspace-scoped (brain dir is global); not reachable via ScopedWorkspace.
        if (source === 'antigravity') { return 0; }

        return 0;
    } catch {
        return 0;
    }
}

/**
 * Calculates the total size in MB of session data files for a workspace.
 * Uses the same source-specific logic as `calcWorkspaceSizeBytes`.
 * Returns the result rounded to two decimal places, or `0` on any I/O error.
 */
export async function calcWorkspaceSizeMb(
    storageDir: string,
    source: SessionSource
): Promise<number> {
    const totalBytes = await calcWorkspaceSizeBytes(storageDir, source);
    return Math.round((totalBytes / (1024 * 1024)) * 100) / 100;
}

/**
 * Counts the number of session files/tasks for a workspace (from disk).
 * - **copilot**: counts `<storageDir>/chatSessions/*.jsonl`
 * - **claude**:  counts `<storageDir>/*.jsonl`
 * - **cline / roocode**: counts task subdirectories that contain `api_conversation_history.json`
 * - **cursor / windsurf**: returns 1 if `state.vscdb` exists, else 0
 * - **aider**: returns 1 if `.aider.chat.history.md` exists, else 0
 *
 * Returns 0 on any I/O error.
 */
export async function countWorkspaceSessions(
    storageDir: string,
    source: SessionSource
): Promise<number> {
    try {
        if (source === 'copilot') {
            const dir = path.join(storageDir, 'chatSessions');
            const entries = await fs.promises.readdir(dir);
            return entries.filter(e => e.endsWith('.jsonl')).length;
        }

        if (source === 'claude') {
            const entries = await fs.promises.readdir(storageDir);
            return entries.filter(e => e.endsWith('.jsonl')).length;
        }

        if (source === 'cline' || source === 'roocode') {
            const entries = await fs.promises.readdir(storageDir, { withFileTypes: true });
            const counts = await Promise.all(
                entries.filter(e => e.isDirectory()).map(async entry => {
                    const convFile = path.join(storageDir, entry.name, 'api_conversation_history.json');
                    try { await fs.promises.access(convFile); return 1 as number; } catch { return 0 as number; }
                })
            );
            return counts.reduce((acc, c) => acc + c, 0);
        }

        if (source === 'cursor' || source === 'windsurf') {
            const vscdb = path.join(storageDir, 'state.vscdb');
            try { await fs.promises.access(vscdb); return 1; } catch { return 0; }
        }

        if (source === 'aider') {
            const histFile = path.join(storageDir, '.aider.chat.history.md');
            try { await fs.promises.access(histFile); return 1; } catch { return 0; }
        }

        // Antigravity is not workspace-scoped (brain dir is global); not reachable via ScopedWorkspace.
        if (source === 'antigravity') { return 0; }

        return 0;
    } catch {
        return 0;
    }
}
