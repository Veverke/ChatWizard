// src/index/sessionIndex.ts

import { Session, SessionSummary, Prompt, SessionSource, IndexedCodeBlock, ChronicleData, SessionMetadata } from '../types/index';
import { candidateFileKeys, queryFileKeys } from '../utils/pathNormaliser';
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
        archived: session.archived || undefined,
        userArchived: session.userArchived || undefined,
        userTokens,
        assistantTokens,
        branch: session.gitContext?.branch ?? session.chronicleData?.branch ?? undefined,
    };
}

/** Sort comparator: descending by updatedAt (ISO strings sort lexicographically) */
function byUpdatedAtDesc(a: SessionSummary, b: SessionSummary): number {
    if (b.updatedAt > a.updatedAt) { return 1; }
    if (b.updatedAt < a.updatedAt) { return -1; }
    return 0;
}

/**
 * In-memory index of chat sessions.
 * Stores full Session objects keyed by session id and exposes
 * query helpers that return lightweight SessionSummary objects.
 */
export class SessionIndex {
    private sessions: Map<string, Session>;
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
        this.sessions = new Map();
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
            const session = this.sessions.get(sessionId);
            if (!session) { continue; }
            const prevTitle = prev?.get(sessionId)?.customTitle ?? session.title;
            if (meta.customTitle !== prevTitle) {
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
        return this.sessions.get(sessionId)?.title;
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

    /** Add or replace a session by id. */
    upsert(session: Session): void {
        this.sessions.set(session.id, session);
        this._version++;
        this._invalidateCaches();
        this._notifyTyped({ type: 'upsert', session });
        this._notifyListeners();
    }

    /**
     * Remove a session by id.
     * Returns true if the session existed and was removed, false otherwise.
     */
    remove(sessionId: string): boolean {
        const removed = this.sessions.delete(sessionId);
        if (removed) {
            this._version++;
            this._invalidateCaches();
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
        for (const [id, session] of this.sessions) {
            if (session.filePath === filePath && session.source === source && !keepIds.has(id)) {
                toRemove.push(id);
            }
        }
        for (const id of toRemove) {
            this.remove(id);
        }
    }

    /**
     * Insert or replace all sessions in the array, then fire one typed 'batch' event
     * and one plain change notification.
     */
    batchUpsert(sessions: Session[]): void {
        for (const session of sessions) {
            this.sessions.set(session.id, session);
        }
        if (sessions.length > 0) {
            this._version++;
            this._invalidateCaches();
            // Pre-build the summary cache so the first getAllSummaries() call after a bulk
            // load is O(1). The sort cost is paid here (outside any UI hot-path).
            this._buildSummaryCache();
        }
        this._notifyTyped({ type: 'batch', sessions });
        this._notifyListeners();
    }

    /** Get a full session by id. Returns undefined if not found. */
    get(sessionId: string): Session | undefined {
        return this.sessions.get(sessionId);
    }

    /**
     * Attach Chronicle checkpoint data to existing Copilot sessions.
     * Matches by sessionId. Silently ignores IDs that are not in the index.
     */
    mergeChronicleData(entries: Array<{ sessionId: string; data: ChronicleData }>): void {
        let changed = false;
        for (const { sessionId, data } of entries) {
            const session = this.sessions.get(sessionId);
            if (session) {
                this.sessions.set(sessionId, { ...session, chronicleData: data });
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
     */
    private _buildSummaryCache(): void {
        const visible = Array.from(this.sessions.values())
            .filter(s => this._isWithinRetention(s.updatedAt));

        const byId = new Map<string, SessionSummary>();
        const summaries: SessionSummary[] = [];
        for (const session of visible) {
            const summary = toSummary(session);
            const custom = this._sidecarCache?.get(session.id)?.customTitle;
            const effective = custom ? { ...summary, title: custom } : summary;
            byId.set(effective.id, effective);
            summaries.push(effective);
        }
        summaries.sort(byUpdatedAtDesc);

        this._summaryCache = summaries;
        this._summaryById = byId;
        this._buildFileHistoryIndex(visible);
    }

    /**
     * Builds the file-history inverted index over `sessions` (already
     * retention-filtered) and stores it.
     *
     * Keys come from `candidateFileKeys()`, which encodes exactly the tiers the
     * file-history matchers accept:
     * - `importantFiles` / Chronicle `importantFiles` are indexed **exactly**
     *   (all `sessionTouchesFile` ever does);
     * - sidecar entity paths are indexed exactly *and* fuzzily (by lowercased
     *   candidate and by basename), i.e. all three tiers of `sessionMentionsFile`.
     */
    private _buildFileHistoryIndex(sessions: Session[]): Map<string, string[]> {
        const index = new Map<string, string[]>();
        const add = (key: string, sessionId: string): void => {
            if (!key) { return; }
            const bucket = index.get(key);
            if (!bucket) { index.set(key, [sessionId]); return; }
            // Additions for one session are contiguous, so the last entry is the
            // only duplicate worth avoiding (repeated paths within one session).
            if (bucket[bucket.length - 1] !== sessionId) { bucket.push(sessionId); }
        };

        for (const session of sessions) {
            const id = session.id;
            for (const p of session.importantFiles ?? []) {
                add(candidateFileKeys(p).exact, id);
            }
            for (const p of session.chronicleData?.importantFiles ?? []) {
                add(candidateFileKeys(p).exact, id);
            }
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
            Array.from(this.sessions.values()).filter(s => this._isWithinRetention(s.updatedAt)),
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
        return Array.from(this.sessions.values())
            .filter(s => s.source === source)
            .map(toSummary)
            .sort(byUpdatedAtDesc);
    }

    /** Get summaries filtered to a specific workspaceId, sorted by updatedAt descending. */
    getSummariesByWorkspace(workspaceId: string): SessionSummary[] {
        return Array.from(this.sessions.values())
            .filter(s => s.workspaceId === workspaceId)
            .map(toSummary)
            .sort(byUpdatedAtDesc);
    }

    /**
     * Extract all user-turn prompts across every session.
     * Order is: sessions in insertion order, messages in message order.
     * Result is cached; invalidated on any mutation.
     */
    getAllPrompts(): Prompt[] {
        if (this._promptCache !== null) { return this._promptCache; }
        const prompts: Prompt[] = [];
        for (const session of this.sessions.values()) {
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
        for (const session of this.sessions.values()) {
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
        for (const session of this.sessions.values()) {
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
        return this.sessions.size;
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
        for (const session of this.sessions.values()) {
            if (session.filePath) { paths.add(session.filePath); }
        }
        this._filePathCache = paths;
        return paths;
    }

    /** Remove all sessions from the index. Fires a typed 'clear' event and a plain change notification. */
    clear(): void {
        this.sessions.clear();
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

        for (const session of this.sessions.values()) {
            // Apply retention filter
            if (!this._isWithinRetention(session.updatedAt)) {
                continue;
            }

            if (sourceFilter !== undefined && session.source !== sourceFilter) {
                continue;
            }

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
