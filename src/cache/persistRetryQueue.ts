/**
 * src/cache/persistRetryQueue.ts
 *
 * Feature 24d — a cache write that loses a SQLite write-lock race is retried in
 * the background instead of being thrown out of a watcher timer.
 *
 * Why this exists. The cache database is *shared* (`%LOCALAPPDATA%\ChatWizard\
 * chatwizard-cache.db` on Windows — see `sharedCachePath.ts`), so every VS Code
 * window running Chat Wizard writes to the same file, and a live chat appends
 * every few seconds. `busy_timeout` (3 s, `CacheManager.open`) absorbs a *short*
 * lock wait, but a writer that holds the write lock longer than that — another
 * window persisting a large chat, or a `wal_checkpoint(TRUNCATE)` during a
 * window shutdown — makes `better-sqlite3` throw `SQLITE_BUSY`
 * ("database is locked").
 *
 * That throw used to escape straight out of the debounce `setTimeout` in
 * `fileWatcher.ts`, where nothing can catch it: the extension host counted it as
 * an **uncaught error** (*Show Running Extensions* showed "17 uncaught errors"
 * for one window, 58 across the five windows that shared the file) and the only
 * explanation was a stack trace. The chats were never lost — the transcripts are
 * the source of truth — they simply stayed unwritten until the chat was appended
 * to again, or were re-parsed on the next start.
 *
 * The queue turns that into: one `[warn]`, a retry with a growing delay, one
 * `[info]` when the rows finally land, and a bounded number of attempts so a
 * permanently unusable DB cannot spin forever.
 */

import { Session } from '../types/index';

/** Delay before retry attempt N; the last entry is reused for later attempts. */
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1000, 2000, 4000];

export interface PersistRetryQueueOptions {
    /** Existence check: a session removed from the index is dropped from the queue. */
    resolve: (sessionId: string) => Session | undefined;
    /** One write attempt; throws `SQLITE_BUSY` while the DB is locked. */
    persist: (sessions: Session[]) => void;
    /** Sink for the two log lines (the "Chat Wizard" output channel). */
    log: (line: string) => void;
    /** Overrides the backoff, in milliseconds (tests use tiny delays). */
    retryDelaysMs?: readonly number[];
}

/** True for the `SQLITE_BUSY` family — "database is locked" and friends. */
export function isSqliteBusyError(err: unknown): boolean {
    if (!err || typeof err !== 'object') { return false; }
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' &&
        (code === 'SQLITE_BUSY' || code === 'SQLITE_BUSY_SNAPSHOT' ||
            code === 'SQLITE_LOCKED' || code === 'SQLITE_LOCKED_SHAREDCACHE')) {
        return true;
    }
    const message = (err as { message?: unknown }).message;
    return typeof message === 'string' &&
        (message.includes('database is locked') || message.includes('database table is locked'));
}

/**
 * Sessions whose cache write failed on a busy database, retried until one
 * attempt succeeds (or the attempt budget runs out).
 *
 * Nothing here throws: a background watcher callback must never hand an
 * exception to the extension host.
 */
export class PersistRetryQueue {
    private readonly _resolve: PersistRetryQueueOptions['resolve'];
    private readonly _persist: PersistRetryQueueOptions['persist'];
    private readonly _log: PersistRetryQueueOptions['log'];
    private readonly _retryDelaysMs: readonly number[];
    /**
     * The sessions themselves, keyed by id — not just their ids. The body the
     * write failed on is the freshest one there is; re-reading it from the index
     * later could hand back an older, rehydrated body and overwrite a newer row.
     */
    private readonly _pending = new Map<string, Session>();
    private _timer: ReturnType<typeof setTimeout> | undefined;
    /** Attempts made since the last success — indexes `_retryDelaysMs`. */
    private _attempt = 0;
    /** Whether the "deferred" line has already been logged for this streak. */
    private _loggedDeferral = false;

    constructor(options: PersistRetryQueueOptions) {
        this._resolve = options.resolve;
        this._persist = options.persist;
        this._log = options.log;
        this._retryDelaysMs = options.retryDelaysMs && options.retryDelaysMs.length > 0
            ? options.retryDelaysMs
            : DEFAULT_RETRY_DELAYS_MS;
    }

    /** Sessions still waiting for a successful write. */
    get pendingCount(): number { return this._pending.size; }

    /**
     * Remembers sessions whose write just failed and schedules a retry.
     * Safe to call with the same sessions on every failing append.
     */
    defer(sessions: Session[] | readonly Session[]): void {
        for (const session of sessions) { this._pending.set(session.id, session); }
        if (this._pending.size === 0) { return; }
        if (!this._loggedDeferral) {
            this._loggedDeferral = true;
            this._log(
                `[warn] Chat Wizard cache is locked by another window or IDE (` +
                `${this._pending.size} chat(s) not saved yet). Retrying in the background — ` +
                'the chats stay visible, they are only missing from the warm-start cache.'
            );
        }
        this._schedule();
    }

    /**
     * Runs one write attempt for everything pending.
     * Returns the number of sessions still pending afterwards.
     */
    flush(): number {
        this._clearTimer();
        if (this._pending.size === 0) { return 0; }

        const sessions: Session[] = [];
        for (const [id, session] of this._pending) {
            // Gone from the index (removed, or out of scope): drop it instead of
            // resurrecting a chat the user deleted.
            if (this._resolve(id)) { sessions.push(session); } else { this._pending.delete(id); }
        }
        if (this._pending.size === 0) { return this._settle(); }

        try {
            this._persist(sessions);
        } catch (err) {
            this._attempt++;
            if (!isSqliteBusyError(err) || this._attempt >= this._retryDelaysMs.length) {
                const reason = err instanceof Error ? err.message : String(err);
                this._log(
                    `[warn] Chat Wizard cache write gave up after ${this._attempt} attempt(s) ` +
                    `(${this._pending.size} chat(s)): ${reason}. They will be re-read from their ` +
                    'transcripts on the next start.'
                );
                return this._settle(false);
            }
            this._schedule();
            return this._pending.size;
        }

        return this._settle();
    }

    /** Cancels the pending retry; nothing else is written afterwards. */
    dispose(): void {
        this._clearTimer();
        this._pending.clear();
        this._attempt = 0;
        this._loggedDeferral = false;
    }

    /** Starts the timer for the next attempt. */
    private _schedule(): void {
        this._clearTimer();
        const delay = this._retryDelaysMs[Math.min(this._attempt, this._retryDelaysMs.length - 1)];
        this._timer = setTimeout(() => {
            this._timer = undefined;
            this.flush();
        }, delay);
        // A pending retry must not keep the extension host alive.
        (this._timer as { unref?: () => void }).unref?.();
    }

    private _clearTimer(): void {
        if (this._timer !== undefined) {
            clearTimeout(this._timer);
            this._timer = undefined;
        }
    }

    /** Resets the streak, logging the recovery when there was a failure. */
    private _settle(logRecovery = true): number {
        const recovered = logRecovery && this._attempt > 0;
        this._clearTimer();
        this._pending.clear();
        if (recovered && this._loggedDeferral) {
            this._log(
                '[info] Chat Wizard cache is writable again — the deferred chat(s) are saved ' +
                `after ${this._attempt} retry attempt(s).`
            );
        }
        this._attempt = 0;
        this._loggedDeferral = false;
        return 0;
    }
}
