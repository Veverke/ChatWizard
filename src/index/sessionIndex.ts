// src/index/sessionIndex.ts

import { Session, SessionSummary, Prompt, SessionSource, IndexedCodeBlock, ChronicleData, SessionMetadata } from '../types/index';
import { candidateFileKeys, queryFileKeys } from '../utils/pathNormaliser';
import { compareSessionRecency } from '../utils/sessionRecency';
import type { SidecarMetadataStore } from './sidecarMetadataStore';

export type SessionIndexEvent =
    | { type: 'upsert'; session: Session }
    | { type: 'remove'; sessionId: string }
    | { type: 'batch'; sessions: Session[] }
    | { type: 'clear' };

/**
 * Convert a full Session to a lightweight SessionSummary.
 * Counts are computed from the messages array; message content is not retained.
 */
/** Lightweight token estimate: word count divided by 4 (GPT-style approximation). */
function estimateTokens(text: string): number {
    // Split on whitespace — fast and allocation-minimal
    let count = 0;
    let inWord = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text.charCodeAt(i);
        const ws = ch === 32 || ch === 9 || ch === 10 || ch === 13;
        if (!ws && !inWord) { count++; inWord = true; }
        else if (ws) { inWord = false; }
    }
    return Math.ceil(count / 4);
}

export function toSummary(session: Session): SessionSummary {
    let userMessageCount = 0;
    let assistantMessageCount = 0;
    let userTokens = 0;
    let assistantTokens = 0;

    for (const m of session.messages) {
        if (m.role === 'user') {
            userMessageCount++;
            userTokens += estimateTokens(m.content);
        } else {
            assistantMessageCount++;
            assistantTokens += estimateTokens(m.content);
        }
    }

    const lastMsg = session.messages[session.messages.length - 1];
    const interrupted = lastMsg?.role === 'user' ? true : undefined;

    return {
        id: session.id,
        title: session.title,
        source: session.source,
        workspaceId: session.workspaceId,
        workspacePath: session.workspacePath,
        model: session.model,
        filePath: session.filePath,
        fileSizeBytes: session.fileSizeBytes,
        messageCount: session.messages.length,
        userMessageCount,
        assistantMessageCount,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        interrupted,
        hasParseErrors: (session.parseErrors?.length ?? 0) > 0 || undefined,
        isTruncated: session.truncated ? true : undefined,
        archived: session.archived || undefined,
        userArchived: session.userArchived || undefined,
        userTokens,
        assistantTokens,
        branch: session.gitContext?.branch ?? session.chronicleData?.branch ?? undefined,
    };
}

/**
 * Lightweight in-memory head for one indexed session (audit HP‑2).
 *
 * `SessionIndex` used to keep the whole `Session` — every message and every
 * code block of every chat — for the entire process lifetime, so memory grew
 * with the user's total history (hundreds of MB on a year of Copilot/Claude
 * usage) and rose with it the GC pressure. A *head* keeps only what the hot
 * paths actually read: the pre-computed summary fields and the file-history
 * keys. The message bodies themselves live in the SQLite cache and are
 * re-hydrated on demand (see `SessionIndex.get()`).
 */
interface SessionHead {
    /** Summary fields, computed once at ingest. Custom titles are applied later. */
    summary: SessionSummary;
    /** Exact file-history keys of `importantFiles` + Chronicle `importantFiles`. */
    exactFileKeys: string[];
}

/** Builds the head of a session: its summary plus its exact file-history keys. */
function toHead(session: Session): SessionHead {
    const exactFileKeys: string[] = [];
    for (const p of session.importantFiles ?? []) {
        const key = candidateFileKeys(p).exact;
        if (key) { exactFileKeys.push(key); }
    }
    for (const p of session.chronicleData?.importantFiles ?? []) {
        const key = candidateFileKeys(p).exact;
        if (key) { exactFileKeys.push(key); }
    }
    return { summary: toSummary(session), exactFileKeys };
}

/**
 * Default number of full session bodies kept resident once a body loader is
 * wired in (audit HP‑2). Summaries stay hot for every session; only bodies are
 * bounded. 200 open conversations cover the reader, the tree selection and the
 * analytics pass without holding a whole history.
 */
export const DEFAULT_RESIDENT_BODY_BUDGET = 200;

/**
 * Sort comparator: **newest activity first**, ties broken by the newer
 * `createdAt` (issue #112).
 *
 * This used to be a raw string comparison of `updatedAt`. ISO strings only sort
 * chronologically while every producer writes the same shape — an offset stamp
 * (`+02:00`) sorts before a UTC one that is actually later — and a tie kept the
 * order the heads happened to be visited in, so a chat used a minute ago could
 * sit below an older one. `compareSessionRecency` parses the instants, floors
 * them at `createdAt` and breaks exact ties by id, which also keeps
 * `_applyToSummaryCache`'s incremental insertion consistent with this sort.
 */
function byUpdatedAtDesc(a: SessionSummary, b: SessionSummary): number {
    return compareSessionRecency(a, b);
}

/**
 * In-memory index of chat sessions.
 *
 * Every session is present as a lightweight `SessionSummary` (`_heads`); full
 * `Session` bodies are held only for a bounded window and re-hydrated from the
 * SQLite cache when they are needed again (audit HP‑2). Without a body loader
 * the class keeps every body resident, exactly as it always did — dropping a
 * body is only ever done when it can be reloaded.
 */
export class SessionIndex {
    /**
     * Every indexed session, as a head. Insertion order is kept on purpose:
     * several listings (prompts, code blocks) report sessions in ingest order.
     */
    private _heads: Map<string, SessionHead>;
    /**
     * Resident full session bodies, least-recently used first — the map's
     * insertion order *is* the LRU order.
     */
    private _bodies: Map<string, Session>;
    /** Ids whose resident body may be dropped (it is persisted, so reloadable). */
    private _rehydratableBodies: Set<string>;
    /** How to reload a body that was dropped. Wired to the SQLite cache at startup. */
    private _bodyLoader: ((sessionId: string) => Session | undefined) | null = null;
    /** Resident-body ceiling (0 = unbounded). Only enforced while a loader exists. */
    private _residentBodyBudget = 0;
    private _changeListeners: (() => void)[] = [];
    private _typedChangeListeners: ((event: SessionIndexEvent) => void)[] = [];
    private _version = 0;
    private _codeBlockCache: IndexedCodeBlock[] | null = null;
    private _promptCache: Prompt[] | null = null;
    private _summaryCache: SessionSummary[] | null = null;
    /** Session file paths, built on demand by `getAllFilePaths()`. */
    private _filePathCache: Set<string> | null = null;
    /**
     * File-history lookup (HP-1): path key → session ids.
     *
     * The CodeLens, the status-bar item, the file-history panel and the MCP tool
     * all ask "which sessions touched this file?" on every file open and every
     * tab switch. Answering that by walking every session × every path is
     * O(sessions × paths) per ask, which grows with the user's whole history;
     * this inverted index turns the same question into a handful of map lookups.
     *
     * Built from the same (retention-filtered) session set as `_summaryCache`
     * and invalidated with the other derived caches.
     */
    private _fileHistoryIndex: Map<string, string[]> | null = null;
    /** id → summary of the current cache, so file-history results cost O(matches). */
    private _summaryById: Map<string, SessionSummary> | null = null;
    /** Preloaded sidecar metadata — set by `setSidecarCache()` after async load */
    private _sidecarCache: Map<string, SessionMetadata> | null = null;
    private _sidecarStore: SidecarMetadataStore | null = null;
    /** Debounce handle — plain change listeners are coalesced within a 0 ms task boundary. */
    private _notifyDebounce: ReturnType<typeof setTimeout> | null = null;

    /** Session retention: suppress sessions older than this many days (0 = no limit) */
    private _retentionDays = 0;

    constructor() {
        this._heads = new Map();
        this._bodies = new Map();
        this._rehydratableBodies = new Set();
    }

    /**
     * Wires in the source of truth for full session bodies (audit HP‑2).
     *
     * With a loader installed — in production this is the SQLite cache, which
     * already persists every message and code block — the index keeps only the
     * summaries of a whole history resident and reloads a body when it is asked
     * for. Without one, every ingested body stays resident, so the class behaves
     * exactly as it did before the budget existed.
     *
     * The loader is synchronous because `better-sqlite3` is: `get()` stays a
     * synchronous call, so none of its ~30 call sites had to become `async`.
     */
    setBodyLoader(loader: ((sessionId: string) => Session | undefined) | null): void {
        this._bodyLoader = loader;
        if (!loader) {
            // With no way to reload, dropping a body would lose it: stop evicting
            // and forget the eviction permission. Bodies already dropped stay in
            // the cache and come back on the next restore.
            this._residentBodyBudget = 0;
            this._rehydratableBodies.clear();
        }
    }

    /** True when the index can reload a body it does not keep resident. */
    get hasBodyLoader(): boolean {
        return this._bodyLoader !== null;
    }

    /**
     * Caps how many full session bodies stay resident (0 = unbounded, the
     * default without a loader). Summaries are never evicted — only bodies.
     */
    setResidentBodyBudget(max: number): void {
        this._residentBodyBudget = Math.max(0, Math.round(max));
        this._enforceResidentBodyBudget();
    }

    /** Number of full session bodies currently held in memory. */
    get residentBodyCount(): number {
        return this._bodies.size;
    }

    /**
     * Marks sessions as safely evictable: they are persisted in the cache, so a
     * dropped body can always be reloaded. Called right after a write to the
     * cache (see `CacheIntegration.ingestSessions`).
     */
    markPersisted(sessionIds: Iterable<string>): void {
        if (!this._bodyLoader) { return; }
        let marked = false;
        for (const id of sessionIds) {
            if (this._bodies.has(id) && this._heads.has(id)) {
                this._rehydratableBodies.add(id);
                marked = true;
            }
        }
        if (marked) { this._enforceResidentBodyBudget(); }
    }

    /**
     * Set the session retention window (days). When > 0, sessions older than
     * this number of days are excluded from getAllSummaries(), search, and analytics.
     * Source files are never touched. Pass 0 to disable filtering.
     */
    setRetentionDays(days: number): void {
        const prev = this._retentionDays;
        this._retentionDays = Math.max(0, Math.round(days));
        if (prev !== this._retentionDays) {
            this._invalidateCaches();
            this._notifyListeners();
        }
    }

    /** Returns true when a session falls within the current retention window. */
    private _isWithinRetention(updatedAt: string): boolean {
        if (this._retentionDays === 0) { return true; }
        const cutoff = Date.now() - this._retentionDays * 86_400_000;
        const sessionTime = new Date(updatedAt).getTime();
        return !isNaN(sessionTime) && sessionTime >= cutoff;
    }

    /** The active retention window, in days (0 = no limit). */
    get retentionDays(): number { return this._retentionDays; }

    /**
     * Whether a session with that `updatedAt` is visible under the current
     * retention window — i.e. whether `getAllSummaries()` includes it.
     *
     * Public so consumers that maintain their own incremental mirror of the
     * summary list (audit HP‑4: `AnalyticsService`) can decide on a single
     * `upsert` exactly the way the summary cache does, without re-reading it.
     */
    isWithinRetention(updatedAt: string): boolean {
        return this._isWithinRetention(updatedAt);
    }

    /** Monotonically-increasing counter — incremented on every upsert, remove, or batchUpsert. */
    get version(): number { return this._version; }

    /**
     * Wires in the sidecar metadata store.
     * Call `store.load()` first, then pass the resulting Map here so the store
     * is immediately available for sync title/pin lookups.
     */
    setSidecarStore(store: SidecarMetadataStore, cache: Map<string, SessionMetadata>): void {
        const prev = this._sidecarCache;
        this._sidecarStore = store;
        this._sidecarCache = cache;
        this._invalidateCaches();

        // Re-index sessions whose effective title changed so the full-text search engine
        // can find them by their new title. We fire a typed 'upsert' event with the session
        // object patched to carry the new title — the engine's existing listener picks it up.
        for (const [sessionId, meta] of cache.entries()) {
            if (!meta.customTitle) { continue; }
            const head = this._heads.get(sessionId);
            if (!head) { continue; }
            const prevTitle = prev?.get(sessionId)?.customTitle ?? head.summary.title;
            if (meta.customTitle !== prevTitle) {
                // Only the few renamed sessions are hydrated — the rest never leave the cache.
                const session = this.get(sessionId);
                if (!session) { continue; }
                this._notifyTyped({ type: 'upsert', session: { ...session, title: meta.customTitle } });
            }
        }

        this._notifyListeners();
    }

    /**
     * Returns the effective title for a session, applying any `customTitle` override
     * from the sidecar metadata store.
     */
    getTitleFor(sessionId: string): string | undefined {
        const custom = this._sidecarCache?.get(sessionId)?.customTitle;
        if (custom) { return custom; }
        return this._heads.get(sessionId)?.summary.title;
    }

    /** Returns the sidecar metadata for a session, if available. */
    getSidecarMeta(sessionId: string): SessionMetadata | undefined {
        return this._sidecarCache?.get(sessionId);
    }

    /**
     * Refreshes a single sidecar metadata entry from the store into the cache.
     * Call this after modifying bookmarks, annotations, ratings, etc. so that
     * subsequent getSidecarMeta() calls return the latest data.
     */
    async refreshSidecarMeta(sessionId: string): Promise<void> {
        if (!this._sidecarStore) { return; }
        const meta = await this._sidecarStore.get(sessionId);
        if (meta && this._sidecarCache) {
            this._sidecarCache.set(sessionId, meta);
            // Entity file paths feed the file-history index — drop it so the next
            // lookup rebuilds with the fresh paths (summaries are unaffected).
            this._fileHistoryIndex = null;
        }
    }

    /** Exposes the sidecar store for commands that need to write metadata. */
    get sidecarStore(): SidecarMetadataStore | null {
        return this._sidecarStore;
    }

    addChangeListener(fn: () => void): { dispose: () => void } {
        this._changeListeners.push(fn);
        return { dispose: () => { this._changeListeners = this._changeListeners.filter(l => l !== fn); } };
    }

    addTypedChangeListener(fn: (event: SessionIndexEvent) => void): { dispose: () => void } {
        this._typedChangeListeners.push(fn);
        return { dispose: () => { this._typedChangeListeners = this._typedChangeListeners.filter(l => l !== fn); } };
    }

    private _notifyListeners(): void {
        for (const fn of this._changeListeners) { fn(); }
    }


    private _notifyTyped(event: SessionIndexEvent): void {
        for (const fn of this._typedChangeListeners) { fn(event); }
    }

    private _invalidateCaches(): void {
        this._codeBlockCache = null;
        this._promptCache = null;
        this._summaryCache = null;
        this._filePathCache = null;
        this._fileHistoryIndex = null;
        this._summaryById = null;
    }

    /**
     * Invalidation for a single-session change (audit HP‑2).
     *
     * A live chat appends every few seconds, and every append used to drop the
     * whole summary cache — so the tree, the analytics and the status bar each
     * rebuilt an O(N) aggregate right after. The derived listings still have to
     * go (one session's messages changed), but the summary cache is *patched* in
     * place by the caller instead of being thrown away, and the file-history
     * index is dropped lazily (the next lookup rebuilds it, not this call).
     */
    private _invalidateForSingleChange(): void {
        this._codeBlockCache = null;
        this._promptCache = null;
        this._filePathCache = null;
        this._fileHistoryIndex = null;
    }

    /**
     * Inserts, replaces or drops one entry of the already-built summary cache.
     * Keeps the array sorted by `updatedAt` descending without re-sorting it.
     */
    private _applyToSummaryCache(sessionId: string): void {
        const cache = this._summaryCache;
        const byId = this._summaryById;
        if (cache === null || byId === null) { return; }

        const existing = cache.findIndex(s => s.id === sessionId);
        if (existing >= 0) { cache.splice(existing, 1); }

        const head = this._heads.get(sessionId);
        if (!head || !this._isWithinRetention(head.summary.updatedAt)) {
            byId.delete(sessionId);
            return;
        }

        const custom = this._sidecarCache?.get(sessionId)?.customTitle;
        const summary = custom ? { ...head.summary, title: custom } : head.summary;
        byId.set(sessionId, summary);

        // Binary search for the insertion point in the activity-descending array.
        // `byUpdatedAtDesc` is the exact comparator `_buildSummaryCache()` sorts
        // with, so the invariant holds for ties (creation date, then id) too.
        let lo = 0;
        let hi = cache.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (byUpdatedAtDesc(summary, cache[mid]) < 0) { hi = mid; } else { lo = mid + 1; }
        }
        cache.splice(lo, 0, summary);
    }

    /** Removes one entry from the already-built summary cache. */
    private _dropFromSummaryCache(sessionId: string): void {
        this._summaryById?.delete(sessionId);
        const cache = this._summaryCache;
        if (cache === null) { return; }
        const existing = cache.findIndex(s => s.id === sessionId);
        if (existing >= 0) { cache.splice(existing, 1); }
    }

    /**
     * Moves a resident body to the most-recently-used end of the LRU map.
     * `Map` keeps insertion order, so delete + set is the whole update.
     */
    private _touchBody(sessionId: string, body: Session): void {
        this._bodies.delete(sessionId);
        this._bodies.set(sessionId, body);
    }

    /**
     * Drops the least-recently-used bodies until the budget is met.
     *
     * Only bodies that were explicitly marked reloadable are ever dropped, so a
     * session that was parsed but not (yet) persisted — an archive restore, for
     * instance — can never disappear from the index.
     */
    private _enforceResidentBodyBudget(): void {
        if (this._residentBodyBudget <= 0 || this._bodies.size <= this._residentBodyBudget) { return; }
        for (const id of Array.from(this._bodies.keys())) {
            if (this._bodies.size <= this._residentBodyBudget) { break; }
            if (!this._rehydratableBodies.has(id)) { continue; }
            this._bodies.delete(id);
        }
    }

    /** Add or replace a session by id. */
    upsert(session: Session): void {
        this._heads.set(session.id, toHead(session));
        this._bodies.set(session.id, session);
        this._rehydratableBodies.delete(session.id);
        this._version++;
        this._invalidateForSingleChange();
        this._applyToSummaryCache(session.id);
        this._notifyTyped({ type: 'upsert', session });
        this._notifyListeners();
    }

    /**
     * Drops a resident body that was explicitly marked reloadable.
     *
     * Phase 2's discovery scan hydrates one session at a time and hands it back
     * when its messages have been processed (work plan §5.5: the index caches
     * every hydrated body, so a scan that kept them would be the memory cliff
     * `getAllPrompts()` causes). Only a body that was persisted — therefore
     * reloadable through `_bodyLoader` — is dropped: a session that was parsed but
     * never written to the cache is left alone, exactly like the LRU budget.
     *
     * Returns true when a body was dropped.
     */
    releaseBody(sessionId: string): boolean {
        if (!this._bodies.has(sessionId)) { return false; }
        if (!this._rehydratableBodies.has(sessionId)) { return false; }
        return this._bodies.delete(sessionId);
    }

    /**
     * Remove a session by id.
     * Returns true if the session existed and was removed, false otherwise.
     */
    remove(sessionId: string): boolean {
        const removed = this._heads.delete(sessionId);
        this._bodies.delete(sessionId);
        this._rehydratableBodies.delete(sessionId);
        if (removed) {
            this._version++;
            this._invalidateForSingleChange();
            this._dropFromSummaryCache(sessionId);
            this._notifyTyped({ type: 'remove', sessionId });
            this._notifyListeners();
        }
        return removed;
    }

    /**
     * After re-parsing a `state.vscdb`, drop indexed sessions from the same file/source
     * whose ids are no longer present (e.g. old merged `…-cursor-aiservice` vs per-composer ids).
     */
    removeSessionsForStateFileNotIn(filePath: string, source: SessionSource, keepIds: Set<string>): void {
        const toRemove: string[] = [];
        for (const head of this._heads.values()) {
            if (head.summary.filePath === filePath && head.summary.source === source && !keepIds.has(head.summary.id)) {
                toRemove.push(head.summary.id);
            }
        }
        for (const id of toRemove) {
            this.remove(id);
        }
    }

    /**
     * Insert or replace all sessions in the array, then fire one typed 'batch' event
     * and one plain change notification.
     *
     * `retainBodies: false` keeps only the summary of each session (audit HP‑2):
     * the warm-start cache restore uses it, so startup memory is a list of
     * summaries instead of a copy of the whole history. The flag is ignored —
     * bodies are then retained — when no body loader is wired in, because a
     * dropped body would be lost.
     */
    batchUpsert(sessions: Session[], options?: { retainBodies?: boolean }): void {
        const retainBodies = options?.retainBodies !== false || !this._bodyLoader;
        for (const session of sessions) {
            this._heads.set(session.id, toHead(session));
            if (retainBodies) {
                this._bodies.set(session.id, session);
                this._rehydratableBodies.delete(session.id);
            } else {
                this._bodies.delete(session.id);
                this._rehydratableBodies.add(session.id);
            }
        }
        if (sessions.length > 0) {
            this._version++;
            const hadSummaryCache = this._summaryCache !== null;
            this._invalidateCaches();
            // Pre-build the summary cache so the first getAllSummaries() call after a bulk
            // load is O(1). The sort cost is paid here (outside any UI hot-path). A restore
            // that arrives in chunks leaves the build to the first reader: rebuilding per
            // chunk would cost O(chunks × sessions) for the same answer.
            if (hadSummaryCache) { this._buildSummaryCache(); }
        }
        this._enforceResidentBodyBudget();
        this._notifyTyped({ type: 'batch', sessions });
        this._notifyListeners();
    }

    /**
     * Get a full session by id. Returns undefined if not found.
     *
     * With a body loader installed (audit HP‑2) a body that was dropped at
     * ingest is transparently reloaded from the cache and re-inserted at the
     * most-recently-used end of the LRU window, so callers never have to know
     * whether it was resident.
     */
    get(sessionId: string): Session | undefined {
        const resident = this._bodies.get(sessionId);
        if (resident) {
            this._touchBody(sessionId, resident);
            return resident;
        }
        if (!this._bodyLoader || !this._heads.has(sessionId)) { return undefined; }

        let loaded: Session | undefined;
        try {
            loaded = this._bodyLoader(sessionId);
        } catch {
            loaded = undefined;
        }
        if (!loaded) { return undefined; }

        this._rehydratableBodies.add(sessionId);
        this._bodies.set(sessionId, loaded);
        this._enforceResidentBodyBudget();
        return loaded;
    }

    /**
     * Attach Chronicle checkpoint data to existing Copilot sessions.
     * Matches by sessionId. Silently ignores IDs that are not in the index.
     */
    mergeChronicleData(entries: Array<{ sessionId: string; data: ChronicleData }>): void {
        let changed = false;
        for (const { sessionId, data } of entries) {
            const session = this.get(sessionId);
            if (session) {
                const patched = { ...session, chronicleData: data };
                this._bodies.set(sessionId, patched);
                // Rebuild the head too: Chronicle carries `importantFiles`, which feeds
                // the file-history index, and `branch`, which the summary exposes.
                this._heads.set(sessionId, toHead(patched));
                changed = true;
            }
        }
        if (changed) {
            this._version++;
            this._invalidateCaches();
            this._notifyListeners();
        }
    }

    /**
     * Build (or rebuild) the sorted summary cache and the file-history index
     * from the current (retention-filtered) session set.
     *
     * Works off the heads, so it never touches a message body (audit HP‑2).
     */
    private _buildSummaryCache(): void {
        const byId = new Map<string, SessionSummary>();
        const summaries: SessionSummary[] = [];
        const visibleHeads: SessionHead[] = [];
        for (const head of this._heads.values()) {
            if (!this._isWithinRetention(head.summary.updatedAt)) { continue; }
            visibleHeads.push(head);
            const custom = this._sidecarCache?.get(head.summary.id)?.customTitle;
            const effective = custom ? { ...head.summary, title: custom } : head.summary;
            byId.set(effective.id, effective);
            summaries.push(effective);
        }
        summaries.sort(byUpdatedAtDesc);

        this._summaryCache = summaries;
        this._summaryById = byId;
        this._buildFileHistoryIndex(visibleHeads);
    }

    /**
     * Builds the file-history inverted index over `heads` (already
     * retention-filtered) and stores it.
     *
     * Keys come from `candidateFileKeys()`, which encodes exactly the tiers the
     * file-history matchers accept:
     * - `importantFiles` / Chronicle `importantFiles` are indexed **exactly**
     *   (all `sessionTouchesFile` ever does) — pre-computed once, at ingest;
     * - sidecar entity paths are indexed exactly *and* fuzzily (by lowercased
     *   candidate and by basename), i.e. all three tiers of `sessionMentionsFile`.
     */
    private _buildFileHistoryIndex(heads: SessionHead[]): Map<string, string[]> {
        const index = new Map<string, string[]>();
        const add = (key: string, sessionId: string): void => {
            if (!key) { return; }
            const bucket = index.get(key);
            if (!bucket) { index.set(key, [sessionId]); return; }
            // Additions for one session are contiguous, so the last entry is the
            // only duplicate worth avoiding (repeated paths within one session).
            if (bucket[bucket.length - 1] !== sessionId) { bucket.push(sessionId); }
        };

        for (const head of heads) {
            const id = head.summary.id;
            for (const key of head.exactFileKeys) { add(key, id); }
            const sidecarPaths = this._sidecarCache?.get(id)?.entities?.filePaths;
            for (const p of sidecarPaths ?? []) {
                const keys = candidateFileKeys(p);
                add(keys.exact, id);
                for (const key of keys.fuzzy) { add(key, id); }
            }
        }

        this._fileHistoryIndex = index;
        return index;
    }

    /** Returns the file-history index, rebuilding it alone if only it was invalidated. */
    private _fileHistory(): Map<string, string[]> {
        if (this._fileHistoryIndex !== null) { return this._fileHistoryIndex; }
        return this._buildFileHistoryIndex(
            Array.from(this._heads.values()).filter(h => this._isWithinRetention(h.summary.updatedAt)),
        );
    }

    /** Get all sessions as lightweight summaries, sorted by updatedAt descending. */
    getAllSummaries(): SessionSummary[] {
        if (this._summaryCache !== null) { return this._summaryCache; }
        this._buildSummaryCache();
        return this._summaryCache!;
    }

    /**
     * Sessions that touched `normalisedFilePath` — matched against
     * `importantFiles`, Chronicle `importantFiles` and sidecar entity file paths
     * with exactly the tiers `sessionTouchesFile` / `sessionMentionsFile` apply.
     *
     * Returns lightweight summaries sorted by `updatedAt` descending (the same
     * order as `getAllSummaries()`).
     *
     * Cost is O(path depth + matches), independent of the total number of
     * sessions and indexed paths, because the scan lives in the precomputed
     * `_fileHistoryIndex` (HP-1). The four file-history surfaces — CodeLens,
     * status bar, history panel and the `chatwizard_sessions_for_file` MCP tool —
     * share this one implementation (MOD-2).
     */
    getSummariesForFile(normalisedFilePath: string): SessionSummary[] {
        if (!normalisedFilePath) { return []; }
        this.getAllSummaries(); // builds the summary + file-history caches when stale
        const byId = this._summaryById;
        if (!byId) { return []; }

        const index = this._fileHistory();
        const keys = queryFileKeys(normalisedFilePath);
        const ids = new Set<string>();
        for (const key of keys.fuzzy) {
            const bucket = index.get(key);
            if (!bucket) { continue; }
            for (const id of bucket) { ids.add(id); }
        }
        const exact = keys.exact ? index.get(keys.exact) : undefined;
        if (exact) { for (const id of exact) { ids.add(id); } }

        if (ids.size === 0) { return []; }

        const summaries: SessionSummary[] = [];
        for (const id of ids) {
            const summary = byId.get(id);
            if (summary) { summaries.push(summary); }
        }
        return summaries.sort(byUpdatedAtDesc);
    }

    /** Get summaries filtered to a specific source, sorted by updatedAt descending. */
    getSummariesBySource(source: SessionSource): SessionSummary[] {
        const summaries: SessionSummary[] = [];
        for (const head of this._heads.values()) {
            if (head.summary.source === source) { summaries.push(head.summary); }
        }
        return summaries.sort(byUpdatedAtDesc);
    }

    /** Get summaries filtered to a specific workspaceId, sorted by updatedAt descending. */
    getSummariesByWorkspace(workspaceId: string): SessionSummary[] {
        const summaries: SessionSummary[] = [];
        for (const head of this._heads.values()) {
            if (head.summary.workspaceId === workspaceId) { summaries.push(head.summary); }
        }
        return summaries.sort(byUpdatedAtDesc);
    }

    /**
     * Yields every indexed session in ingest order, hydrating bodies on demand
     * (audit HP‑2).
     *
     * The listings below genuinely need message content, so they stream it: a
     * body that was dropped at ingest is reloaded from the cache, and the
     * resident-body budget keeps the peak bounded to one body plus the LRU
     * window instead of the whole history.
     */
    private *_sessionsInIngestOrder(): Generator<Session> {
        for (const id of this._heads.keys()) {
            const session = this.get(id);
            if (session) { yield session; }
        }
    }

    /**
     * Extract all user-turn prompts across every session.
     * Order is: sessions in insertion order, messages in message order.
     * Result is cached; invalidated on any mutation.
     */
    getAllPrompts(): Prompt[] {
        if (this._promptCache !== null) { return this._promptCache; }
        const prompts: Prompt[] = [];
        for (const session of this._sessionsInIngestOrder()) {
            session.messages.forEach((message, messageIndex) => {
                // Feature 51 — turns removed from the conversation by the user.
                if (message.role === 'user' && !message.removed) {
                    prompts.push({
                        content: message.content,
                        sessionId: session.id,
                        messageIndex,
                        timestamp: message.timestamp,
                    });
                }
            });
        }
        this._promptCache = prompts;
        return prompts;
    }

    /**
     * Extract all fenced code blocks across every session, with session metadata attached.
     * Order: sessions in insertion order, messages in message order, blocks in occurrence order.
     * Result is cached; invalidated on any mutation.
     */
    getAllCodeBlocks(): IndexedCodeBlock[] {
        if (this._codeBlockCache !== null) { return this._codeBlockCache; }
        const blocks: IndexedCodeBlock[] = [];
        for (const session of this._sessionsInIngestOrder()) {
            for (const message of session.messages) {
                // Feature 51 — code blocks of removed turns stay out of the view.
                if (message.removed) { continue; }
                for (const block of message.codeBlocks) {
                    blocks.push({
                        language: block.language,
                        content: block.content,
                        sessionId: block.sessionId,
                        messageIndex: block.messageIndex,
                        blockIndexInMessage: block.blockIndexInMessage,
                        messageRole: message.role,
                        sessionTitle: session.title,
                        sessionSource: session.source,
                        sessionUpdatedAt: session.updatedAt,
                        sessionWorkspacePath: session.workspacePath,
                    });
                }
            }
        }
        this._codeBlockCache = blocks;
        return blocks;
    }

    /** Number of indexed code blocks, without allocating a new array. */
    getCodeBlockCount(): number {
        if (this._codeBlockCache !== null) { return this._codeBlockCache.length; }
        let count = 0;
        for (const session of this._sessionsInIngestOrder()) {
            for (const message of session.messages) {
                // Feature 51 — removed turns are not part of the conversation.
                if (message.removed) { continue; }
                count += message.codeBlocks.length;
            }
        }
        return count;
    }

    /** Number of sessions currently held in the index. */
    get size(): number {
        return this._heads.size;
    }

    /**
     * Absolute session **file** paths currently represented in the index.
     *
     * Used by the warm-start reconciliation pass: a file on disk that is not in
     * this set was never parsed (it was created or loaded while the workspace was
     * out of scope, or it predates the cache), so it must be read even though the
     * index is already populated.
     *
     * Cached and invalidated with the other derived caches.
     */
    getAllFilePaths(): Set<string> {
        if (this._filePathCache !== null) { return this._filePathCache; }
        const paths = new Set<string>();
        for (const head of this._heads.values()) {
            if (head.summary.filePath) { paths.add(head.summary.filePath); }
        }
        this._filePathCache = paths;
        return paths;
    }

    /** Remove all sessions from the index. Fires a typed 'clear' event and a plain change notification. */
    clear(): void {
        this._heads.clear();
        this._bodies.clear();
        this._rehydratableBodies.clear();
        this._version++;
        this._invalidateCaches();
        this._notifyTyped({ type: 'clear' });
        this._notifyListeners();
    }

    /**
     * Basic full-text search across sessions.
     *
     * - Case-insensitive substring match against message content.
     * - `searchPrompts`  (default true): search user messages.
     * - `searchResponses` (default true): search assistant messages.
     * - `source`: when provided, only sessions from that source are considered.
     *
     * Returns SessionSummary[] sorted by updatedAt descending.
     */
    search(
        query: string,
        options?: { searchPrompts?: boolean; searchResponses?: boolean; source?: SessionSource }
    ): SessionSummary[] {
        const searchPrompts = options?.searchPrompts !== false;
        const searchResponses = options?.searchResponses !== false;
        const sourceFilter = options?.source;
        const lowerQuery = query.toLowerCase();

        const results: SessionSummary[] = [];

        for (const head of this._heads.values()) {
            // Apply the retention and source filters on the head first, so a filtered-out
            // session is never hydrated just to be discarded (audit HP‑2).
            if (!this._isWithinRetention(head.summary.updatedAt)) {
                continue;
            }

            if (sourceFilter !== undefined && head.summary.source !== sourceFilter) {
                continue;
            }

            const session = this.get(head.summary.id);
            if (!session) { continue; }

            const matched = session.messages.some(message => {
                // Feature 51 — removed turns are not searchable.
                if (message.removed) { return false; }
                if (message.role === 'user' && !searchPrompts) {
                    return false;
                }
                if (message.role === 'assistant' && !searchResponses) {
                    return false;
                }
                return message.content.toLowerCase().includes(lowerQuery);
            });

            if (matched) {
                results.push(toSummary(session));
            }
        }

        return results.sort(byUpdatedAtDesc);
    }
}
