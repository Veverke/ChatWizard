/**
 * src/readers/copilotAgentHostDb.ts
 *
 * Chat **titles** for GitHub Copilot agent-host sessions, read from VS Code's
 * own agent-host database.
 *
 * WHY THIS EXISTS
 * ---------------
 * A Copilot chat is stored twice, in two different places:
 *
 *   `<COPILOT_HOME || ~/.copilot>/session-state/<sdkSessionId>/events.jsonl`
 *       the transcript ChatWizard parses (plus `workspace.yaml` metadata)
 *
 *   `<userData>/globalStorage/agent-host.db`   (SQLite)
 *       what the VS Code *chat UI* lists: one `chats_v2` row per chat, with
 *       `metadata.data.summary` — **the title the user sees in the chat list**.
 *
 * Renaming a chat updates only the database. Verified against a live install
 * (VS Code 1.148 / "Copilot Fusion"): after a rename the `session-state` files
 * keep the original first prompt *and* `user_named: false` — so neither
 * `workspace.yaml` nor `events.jsonl` carries the new title, and a rename is
 * invisible to anything that only reads the session directory.
 *
 * The two halves are joined through `chats_v2.provider_data`:
 *
 *   {"sdkSessionId":"cc796560-cf8f-4b5d-92ff-326553423434","model":{…}}
 *
 * `sdkSessionId` is exactly the `session-state/<id>` directory name, i.e. the
 * session id ChatWizard indexes. `metadata.data.summary` is the title, and
 * `metadata.data.titleSource` says where Copilot got it from:
 *
 *   `auto`  a truncation of the first prompt (still what the UI shows)
 *   `agent` the agent proposed a title — this is also what a *user* rename in
 *           the chat list is recorded as on current builds
 *   `user`  an explicit user title
 *
 * `titleSource` is therefore **informational only**: it cannot tell a rename
 * from an auto title (`Copilot Fusion test`, renamed by hand, is recorded as
 * `auto`). The summary itself is authoritative — the Sessions view then shows
 * the same title as Copilot's own chat list, renames included.
 *
 * Reading the database is cheap (one scan of ~100 rows) and is cached here,
 * keyed on the mtime/size of the database **and its `-wal` file** — a rename
 * lands in the WAL long before the next checkpoint.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { openReadonlyDb } from '../utils/sqliteDb';

// ─── Paths ───────────────────────────────────────────────────────────────────

/** Per-user application-data root that holds every VS Code variant's folder. */
function userDataBase(): string {
    if (process.platform === 'win32') {
        return process.env['APPDATA'] || path.join(os.homedir(), 'AppData', 'Roaming');
    }
    if (process.platform === 'darwin') {
        return path.join(os.homedir(), 'Library', 'Application Support');
    }
    return process.env['XDG_CONFIG_HOME'] || path.join(os.homedir(), '.config');
}

/** VS Code variants that can host the Copilot agent host. */
const VSCODE_VARIANTS = ['Code', 'Code - Insiders'];

/** Set by tests so nothing ever touches the real user database. */
let _pathsOverride: string[] | null = null;

/**
 * Absolute paths of the agent-host databases that exist on this machine.
 *
 * `globalStorage/agent-host.db` is machine-global (not per workspace), and a
 * user may run stable and Insiders side by side — both are returned.
 */
export function getCopilotAgentHostDbPaths(): string[] {
    if (_pathsOverride) { return _pathsOverride; }
    const base = userDataBase();
    return VSCODE_VARIANTS
        .map(variant => path.join(base, variant, 'User', 'globalStorage', 'agent-host.db'))
        .filter(dbPath => { try { return fs.statSync(dbPath).isFile(); } catch { return false; } });
}

/**
 * Overrides the database paths (tests, or a non-standard VS Code install).
 *
 * Pass `null` to go back to the discovered locations. An override is used
 * verbatim — it is not existence-checked — so a test can point at a path that
 * does not exist to assert "no agent host here".
 */
export function setCopilotAgentHostDbPathsOverride(paths: string[] | null): void {
    _pathsOverride = paths;
    resetCopilotAgentHostTitleCache();
}

// ─── Cache ───────────────────────────────────────────────────────────────────

/** What one read of the agent-host database produced. */
export interface CopilotAgentHostTitleSnapshot {
    /** `sdkSessionId` → the chat title as the Copilot UI shows it. */
    titles: Map<string, string>;
    /** Database files that were read (empty when the agent host never ran here). */
    dbPaths: string[];
    /** Non-fatal failures, for the output channel. */
    errors: string[];
}

interface CopilotAgentHostTitleCache {
    /** Fingerprint of the files the map was built from. */
    stamp: string;
    snapshot: CopilotAgentHostTitleSnapshot;
}

let _cache: CopilotAgentHostTitleCache | null = null;

/** Drops the memoised titles — the next prime re-reads the database. */
export function resetCopilotAgentHostTitleCache(): void {
    _cache = null;
}

/**
 * Fingerprint of `agent-host.db` and `agent-host.db-wal`.
 *
 * The `-wal` file matters more than the database itself: SQLite appends a
 * rename there immediately and may not checkpoint for minutes. An empty WAL is
 * ignored — SQLite creates one (0 bytes) the moment a read-only connection
 * touches the file, and that must not look like a title change.
 */
function stampOf(dbPaths: string[]): string {
    const parts: string[] = [];
    for (const dbPath of dbPaths) {
        for (const candidate of [dbPath, `${dbPath}-wal`]) {
            try {
                const stat = fs.statSync(candidate);
                if (stat.size > 0) { parts.push(`${candidate}|${stat.mtimeMs}|${stat.size}`); }
            } catch {
                // Missing file — same fingerprint as "nothing written yet".
            }
        }
    }
    return parts.join(';');
}

// ─── Reading ─────────────────────────────────────────────────────────────────

interface ChatTitleRow extends Record<string, unknown> {
    provider_data?: unknown;
    metadata?: unknown;
    chat_order?: unknown;
    archived?: unknown;
    tombstoned?: unknown;
}

/**
 * Coerces a column value to an object: parses JSON text, passes an already
 * parsed object through, and yields `undefined` for anything else.
 */
function jsonObject(raw: unknown): Record<string, unknown> | undefined {
    let value: unknown = raw;
    if (typeof value === 'string') {
        if (value.length === 0) { return undefined; }
        try {
            value = JSON.parse(value);
        } catch {
            return undefined;
        }
    }
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : undefined;
}

/** `true` for 1 / '1' / true — SQLite has no boolean type. */
function truthy(value: unknown): boolean {
    return value === 1 || value === '1' || value === true;
}

function errorText(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

/**
 * Reads `sdkSessionId → chat title` from every agent-host database given.
 *
 * Never throws: an unreadable database (locked, corrupt, a schema from another
 * build) yields an empty map plus an entry in `errors`, and the caller keeps
 * whatever titles it had.
 *
 * @param dbPaths Defaults to `getCopilotAgentHostDbPaths()`.
 */
export async function readCopilotAgentHostChatTitlesAsync(
    dbPaths: string[] = getCopilotAgentHostDbPaths()
): Promise<CopilotAgentHostTitleSnapshot> {
    const titles = new Map<string, string>();
    const errors: string[] = [];
    const read: string[] = [];

    for (const dbPath of dbPaths) {
        let db: Awaited<ReturnType<typeof openReadonlyDb>> = null;
        try {
            db = await openReadonlyDb(dbPath);
        } catch (err) {
            errors.push(`${dbPath}: ${errorText(err)}`);
            continue;
        }
        if (!db) {
            // A missing file is the normal case on a machine that never used the
            // Copilot agent host; anything else is worth a log line.
            if (fs.existsSync(dbPath)) { errors.push(`${dbPath}: could not be opened as a SQLite database`); }
            continue;
        }
        read.push(dbPath);

        const opened = db;
        try {
            const rows = opened.query<ChatTitleRow>(
                'SELECT provider_data, metadata, chat_order, archived, tombstoned FROM chats_v2'
            );
            for (const row of rows) {
                if (truthy(row.tombstoned)) { continue; }
                const provider = jsonObject(row.provider_data);
                const sessionId = typeof provider?.['sdkSessionId'] === 'string'
                    ? (provider['sdkSessionId'] as string).trim()
                    : '';
                if (sessionId === '') { continue; }
                const data = jsonObject(jsonObject(row.metadata)?.['data']);
                const summary = typeof data?.['summary'] === 'string' ? data['summary'].trim() : '';
                if (summary === '') { continue; }

                // A session and its child chats each have their own row and their
                // own `sdkSessionId`, but guard anyway: the default chat (order 0,
                // not archived) wins, so the result never depends on row order.
                const isDefaultChat = Number(row.chat_order) === 0 && !truthy(row.archived);
                if (titles.has(sessionId) && !isDefaultChat) { continue; }
                titles.set(sessionId, summary);
            }
        } catch (err) {
            errors.push(`${dbPath}: ${errorText(err)}`);
        } finally {
            try { opened.close(); } catch { /* ignore */ }
        }
    }

    return { titles, dbPaths: read, errors };
}

/**
 * Refreshes the memoised title map when the database (or its WAL) changed.
 *
 * Safe to call as often as you like: one `stat` per file decides whether
 * anything is re-read.
 */
export async function primeCopilotAgentHostTitlesAsync(
    dbPaths?: string[]
): Promise<CopilotAgentHostTitleSnapshot> {
    const paths = dbPaths ?? getCopilotAgentHostDbPaths();
    const stamp = stampOf(paths);
    if (_cache && _cache.stamp === stamp) { return _cache.snapshot; }

    const snapshot = await readCopilotAgentHostChatTitlesAsync(paths);
    _cache = { stamp, snapshot };
    return snapshot;
}

/**
 * The title the Copilot chat list shows for `sessionId`, or `undefined` when
 * the agent-host database recorded none (older Copilot, another machine/user).
 *
 * Synchronous: answers from the cache primed by
 * `primeCopilotAgentHostTitlesAsync()`, so a synchronous parser can use it
 * without I/O. Callers that want renames must prime once per activation (the
 * watcher does, at start and whenever the database changes).
 */
export function getCopilotAgentHostTitle(sessionId: string): string | undefined {
    const title = _cache?.snapshot.titles.get(sessionId);
    return title && title.trim() !== '' ? title.trim() : undefined;
}

