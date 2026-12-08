/**
 * src/cache/cacheIntegration.ts
 *
 * Feature 24 — Integration bridge between CacheManager, SessionIndex, and fileWatcher.
 *
 * Provides a clean integration point so extension.ts doesn't need to know
 * the internal details of the cache layer. Follows a Facade pattern.
 */

import { CacheManager, ICacheManager } from './cacheManager';
import { DEFAULT_RESIDENT_BODY_BUDGET, SessionIndex } from '../index/sessionIndex';
import { Session } from '../types/index';

export interface ICacheIntegration {
    readonly cacheManager: ICacheManager;
    readonly dbPath: string;
    /** Load all sessions from DB into the index (startup path), optionally filtered by workspace IDs. */
    loadIntoIndex(index: SessionIndex, workspaceIds?: string[], openFolderPaths?: string[]): Promise<void>;
    /** After a parse completes, write sessions to DB and index. */
    ingestSessions(index: SessionIndex, sessions: Session[]): void;
    /** After a session is removed from the index, also remove from DB. */
    removeSession(sessionId: string): void;
    /** Dispose the cache manager. */
    dispose(): void;
}

export class CacheIntegration implements ICacheIntegration {
    public readonly cacheManager: ICacheManager;

    public get dbPath(): string { return this.cacheManager.dbPath; }

    constructor(storageDir: string) {
        this.cacheManager = new CacheManager(storageDir);
        this.cacheManager.open();
    }

    /**
     * Restores the cache into the index (audit HP‑2).
     *
     * Two things are wired here, in this order:
     *  1. the index's **body loader** — the cache is the source of truth for
     *     messages and code blocks, so a body the index drops can always come
     *     back (`getSession()`);
     *  2. a **resident-body budget**, so the restore keeps summaries only and
     *     the bodies are re-read on demand instead of living for the whole
     *     process.
     *
     * The loader must be installed first: `loadAll` only drops bodies when the
     * index can reload them.
     */
    async loadIntoIndex(index: SessionIndex, workspaceIds?: string[], openFolderPaths?: string[]): Promise<void> {
        index.setBodyLoader((sessionId) => this.cacheManager.getSession(sessionId));
        index.setResidentBodyBudget(DEFAULT_RESIDENT_BODY_BUDGET);
        await this.cacheManager.loadAll(index, workspaceIds, openFolderPaths);
    }

    ingestSessions(index: SessionIndex, sessions: Session[]): void {
        if (sessions.length === 0) { return; }
        this.cacheManager.upsertSessions(sessions);
        // The watcher already calls index.batchUpsert() — we just need to persist to DB.
        // Marking the ids persisted is what lets the index drop those bodies later
        // without ever losing a session (HP‑2): from here on `get()` can reload them.
        index.markPersisted(sessions.map(s => s.id));
    }

    removeSession(sessionId: string): void {
        this.cacheManager.removeSession(sessionId);
    }

    dispose(): void {
        this.cacheManager.close();
    }
}