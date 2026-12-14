/**
 * src/agents/agentAcknowledgementStore.ts
 *
 * Persisted "I have seen this failure" state (work plan Phase 2, R21).
 *
 * Acknowledging is a **scope**, not a status: an acknowledged `failed`
 * execution leaves the Live view but stays in Completed and All (§10.5 E.1).
 * That makes the acknowledgement a small, user-owned artefact, so it lives in
 * its own JSON file next to the other sidecars instead of in the cache
 * database — the history table stays a pure projection of what the tools wrote.
 *
 * Written with the same atomic temp-file + rename pattern as
 * `SidecarMetadataStore`, bounded to `maxIds` (oldest acknowledgements are
 * dropped first), and never throws: a corrupt file degrades to "nothing is
 * acknowledged" with one explanatory log line.
 */

import * as fs from 'fs';
import * as path from 'path';

/** Default file name inside `globalStorageUri.fsPath`. */
export const ACKNOWLEDGEMENT_FILE_NAME = 'agent-acknowledgements.json';

/** Default bound (§5.2 "bounded (default 5 000 ids, oldest dropped)"). */
export const DEFAULT_MAX_ACKNOWLEDGED_IDS = 5_000;

/** On-disk format version — bumped only on an incompatible shape change. */
const FILE_VERSION = 1;

export interface IAgentAcknowledgementStore {
    acknowledge(id: string): void;
    unacknowledge(id: string): void;
    isAcknowledged(id: string): boolean;
    acknowledgedIds(): string[];
    /** Drop ids whose execution no longer exists in history. Returns the number dropped. */
    pruneTo(validIds: Set<string>): number;
    dispose(): void;
}

export interface AgentAcknowledgementStoreOptions {
    /** `globalStorageUri.fsPath` — the sidecar directory. */
    storageDir: string;
    /** Override for tests; defaults to `agent-acknowledgements.json`. */
    fileName?: string;
    /** Hard cap on remembered ids (default 5 000). */
    maxIds?: number;
    /** Injected clock, so "oldest" is deterministic in tests. */
    now?: () => Date;
    /** Sink for the one-line diagnostics (the extension's output channel). */
    log?: (line: string) => void;
}

/** `{ version, acknowledgedAt: Record<executionId, ISO> }` (§5.2). */
interface AcknowledgementFile {
    version: number;
    acknowledgedAt: Record<string, string>;
}

export class AgentAcknowledgementStore implements IAgentAcknowledgementStore {
    private readonly _filePath: string;
    private readonly _storageDir: string;
    private readonly _maxIds: number;
    private readonly _now: () => Date;
    private readonly _log?: (line: string) => void;

    /** `executionId → acknowledgedAt`, loaded lazily on first use. */
    private _ids: Map<string, string> | null = null;
    private _writeFailed = false;
    private _disposed = false;

    constructor(options: AgentAcknowledgementStoreOptions) {
        this._storageDir = options.storageDir;
        this._filePath = path.join(options.storageDir, options.fileName ?? ACKNOWLEDGEMENT_FILE_NAME);
        const max = options.maxIds ?? DEFAULT_MAX_ACKNOWLEDGED_IDS;
        this._maxIds = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : DEFAULT_MAX_ACKNOWLEDGED_IDS;
        this._now = options.now ?? (() => new Date());
        this._log = options.log;
    }

    acknowledge(id: string): void {
        if (!id) { return; }
        const ids = this._load();
        if (!ids.has(id)) {
            ids.set(id, this._now().toISOString());
            this._enforceBound(ids);
            this._persist(ids);
            return;
        }
        // Re-acknowledging refreshes the timestamp, which is the tie-breaker the
        // bound evicts by; keeping the old value would make the order arbitrary.
        ids.set(id, this._now().toISOString());
        this._persist(ids);
    }

    unacknowledge(id: string): void {
        if (!id) { return; }
        const ids = this._load();
        if (ids.delete(id)) {
            this._persist(ids);
        }
    }

    isAcknowledged(id: string): boolean {
        if (!id || this._disposed) { return false; }
        return this._load().has(id);
    }

    acknowledgedIds(): string[] {
        return [...this._load().keys()];
    }

    pruneTo(validIds: Set<string>): number {
        const ids = this._load();
        let removed = 0;
        for (const id of [...ids.keys()]) {
            if (!validIds.has(id)) {
                ids.delete(id);
                removed++;
            }
        }
        if (removed > 0) {
            this._persist(ids);
        }
        return removed;
    }

    /**
     * Mutations are written synchronously (a keystroke-sized file), so there is
     * nothing left to flush; disposing only stops further writes.
     */
    dispose(): void {
        this._disposed = true;
        this._ids = null;
    }


    /* ── Internals ────────────────────────────────────────────────────────── */

    /**
     * The in-memory id set, read from disk once.
     *
     * A missing file is the normal first-run state (silent). A file that exists
     * but cannot be parsed is reported once and treated as empty — refusing to
     * start over it would take the whole dashboard down for one bad byte.
     */
    private _load(): Map<string, string> {
        if (this._ids) { return this._ids; }

        const ids = new Map<string, string>();
        if (!fs.existsSync(this._filePath)) {
            this._ids = ids;
            return ids;
        }

        try {
            const parsed = JSON.parse(fs.readFileSync(this._filePath, 'utf-8')) as Partial<AcknowledgementFile>;
            const entries = parsed?.acknowledgedAt;
            if (entries && typeof entries === 'object' && !Array.isArray(entries)) {
                for (const [id, at] of Object.entries(entries)) {
                    if (typeof id === 'string' && id.length > 0 && typeof at === 'string') {
                        ids.set(id, at);
                    }
                }
            } else if (!this._writeFailed) {
                this._writeFailed = true;
                this._log?.(
                    `[agents] ${path.basename(this._filePath)} has no acknowledgedAt map — ` +
                    'starting from an empty acknowledgement set'
                );
            }
        } catch (error) {
            if (!this._writeFailed) {
                this._writeFailed = true;
                const detail = error instanceof Error ? error.message : String(error);
                this._log?.(
                    `[agents] ${path.basename(this._filePath)} is unreadable (${detail}) — ` +
                    'starting from an empty acknowledgement set'
                );
            }
        }

        this._ids = ids;
        return ids;
    }

    /** Drop the oldest acknowledgements until the bound holds (§5.2). */
    private _enforceBound(ids: Map<string, string>): void {
        while (ids.size > this._maxIds) {
            let oldestId: string | undefined;
            let oldestAt = Number.POSITIVE_INFINITY;
            for (const [id, at] of ids) {
                const parsed = Date.parse(at);
                const value = Number.isFinite(parsed) ? parsed : 0;
                if (value < oldestAt) {
                    oldestAt = value;
                    oldestId = id;
                }
            }
            if (!oldestId) { return; }
            ids.delete(oldestId);
        }
    }

    /** Atomic temp-file + rename write; failures are logged once, never thrown. */
    private _persist(ids: Map<string, string>): void {
        if (this._disposed) { return; }
        try {
            fs.mkdirSync(this._storageDir, { recursive: true });
            const payload: AcknowledgementFile = {
                version: FILE_VERSION,
                acknowledgedAt: Object.fromEntries(ids),
            };
            const tmpPath = this._filePath + '.tmp';
            fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf-8');
            fs.renameSync(tmpPath, this._filePath);
            this._writeFailed = false;
        } catch (error) {
            if (!this._writeFailed) {
                this._writeFailed = true;
                const detail = error instanceof Error ? error.message : String(error);
                this._log?.(`[agents] could not write ${path.basename(this._filePath)} (non-fatal): ${detail}`);
            }
        }
    }
}

