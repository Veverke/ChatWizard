// src/instructions/discoveryState.ts
//
// Incremental, resumable, idempotent scan state (Phase 2 / P2-C).
//
// The promise this file has to keep is narrow and testable: **an interrupted scan
// resumes without duplicate work and without data loss**, and a re-run over
// unchanged history is byte-identical. Three mechanisms get there:
//
//   1. Two fingerprints per session. `summaryFingerprint` is computed from the
//      cheap listing (title, timestamps, file size) and decides whether the scan
//      needs to hydrate a body at all; `fingerprint` hashes the *shape* of the
//      messages (role, timestamp, length and a content hash) and decides whether
//      the wording has to be re-extracted. Nothing but digests is stored — the
//      state file never contains a message body.
//   2. Candidates before the checkpoint. {@link RegistryDiscoverySink} writes
//      `registry.json` first and advances `scan-state.json` second, so a crash in
//      between re-processes one session instead of losing its rules.
//   3. A deleted or re-parsed session marks dependent evidence `stale` instead of
//      dropping the candidate. A rule whose justification disappeared is
//      something the user has to look at (work plan §5.2).
//
// Host-free: `JsonStore` owns the atomic write, `RegistryStore` owns the wording.

import { sha256Hex } from './hash';
import {
    JSON_STORE_SCHEMA_VERSION,
    JsonStore,
    type JsonStoreFs,
    type JsonStoreMigration,
    type JsonStoreReadResult,
    type JsonStoreSchemaHistoryEntry,
} from './jsonStore';
import { scanStatePath } from './paths';
import type { InstructionRecord, InstructionsRegistry } from './registry';
import type { ScanSessionSummary } from './discoverySource';
import type { Message, Session } from '../types/index';

/** Schema version of `scan-state.json`. */
export const SCAN_STATE_SCHEMA_VERSION = JSON_STORE_SCHEMA_VERSION;

/**
 * Written migration history. Append one entry per version bump; never rewrite an
 * old line (P2-C handoff: the schema is documented, not discovered by reading
 * the code).
 */
export const SCAN_STATE_SCHEMA_HISTORY: readonly JsonStoreSchemaHistoryEntry[] = [
    {
        version: 1,
        description:
            'Initial shape: per-session summary/content fingerprints, per-message fingerprints, '
            + 'status, candidate ids, and the resume checkpoint.',
    },
];

/** Additive migrations, ascending by `from`. Version 1 is the baseline. */
export const SCAN_STATE_MIGRATIONS: readonly JsonStoreMigration[] = [];

/**
 * What the scan knows about one session.
 *
 * `pending` is written when a scan starts on a session and the process dies
 * before the commit, which is exactly the state a resume has to pick up.
 */
export type DiscoverySessionStatus =
    /** Listed, not processed yet (or interrupted mid-session). */
    | 'pending'
    /** Processed with a matching fingerprint; skipped until something changes. */
    | 'processed'
    /** The source session is gone; its evidence is flagged, its rules are kept. */
    | 'stale'
    /** The last pass threw on this session; the next pass retries it. */
    | 'failed';

/** Per-session scan state. */
export interface DiscoverySessionState {
    sessionId: string;
    /** Cheap fingerprint from the listing only — decides whether to hydrate. */
    summaryFingerprint: string;
    /** Fingerprint of the stable message shape — decides whether to re-extract. */
    fingerprint: string;
    /** One fingerprint per message, in message order. */
    messageFingerprints: string[];
    /** How many messages the last successful pass read. */
    lastProcessedRevision: number;
    status: DiscoverySessionStatus;
    /** Candidate ids this session contributed to, sorted. */
    candidateIds: string[];
    /** Why the session is `failed`, in one line. */
    error?: string;
}

/** Where an interrupted scan stopped. */
export interface DiscoveryCheckpoint {
    /** The session the last commit finished with (`null` before the first one). */
    sessionId: string | null;
    /** Sessions the scan was asked to visit. */
    totalSessions: number;
    /** Sessions in a terminal state (`processed`/`stale`) for the current listing. */
    processedSessions: number;
    /** Commits performed, so an interrupted run is visible without a timestamp. */
    commits: number;
}

/** The document persisted as `scan-state.json`. */
export interface DiscoveryScanState {
    schemaVersion: number;
    /** Sorted by `sessionId`, so two runs serialise identically. */
    sessions: DiscoverySessionState[];
    checkpoint: DiscoveryCheckpoint;
}

/** A fresh, empty scan state. */
export function createEmptyScanState(): DiscoveryScanState {
    return {
        schemaVersion: SCAN_STATE_SCHEMA_VERSION,
        sessions: [],
        checkpoint: { sessionId: null, totalSessions: 0, processedSessions: 0, commits: 0 },
    };
}


/** `sha256` prefix used for every fingerprint, so the length is predictable. */
function shortHash(text: string): string {
    return sha256Hex(text).slice(0, 32);
}

/** Fingerprint of one message: role, timestamp, removal, size and content digest. */
export function messageFingerprint(message: Message): string {
    const content = message.content ?? '';
    return shortHash([
        message.role,
        message.timestamp ?? '',
        message.removed ? 'removed' : '',
        message.skipped ? 'skipped' : '',
        String(content.length),
        sha256Hex(content),
    ].join('|'));
}

/**
 * Fingerprints of a hydrated session.
 *
 * The title is part of the session hash on purpose: a renamed chat is a session
 * whose identity changed, and the title is what the review UI shows.
 */
export function sessionFingerprints(session: Session): {
    fingerprint: string;
    messageFingerprints: string[];
    lastProcessedRevision: number;
} {
    const messageFingerprints = session.messages.map(messageFingerprint);
    return {
        fingerprint: shortHash([session.title ?? '', ...messageFingerprints].join('|')),
        messageFingerprints,
        lastProcessedRevision: session.messages.length,
    };
}

/** Fingerprint of a listing entry — cheap enough to compute without a body. */
export function summaryFingerprint(summary: ScanSessionSummary): string {
    return shortHash([
        summary.title ?? '',
        summary.createdAt ?? '',
        summary.updatedAt ?? '',
        summary.source ?? '',
        summary.workspacePath ?? '',
        summary.fileSizeBytes === undefined ? '' : String(summary.fileSizeBytes),
    ].join('|'));
}

/** One session's state, by id. */
export function findSessionState(
    state: DiscoveryScanState,
    sessionId: string,
): DiscoverySessionState | undefined {
    return state.sessions.find(entry => entry.sessionId === sessionId);
}

/**
 * Returns a new state with `entry` inserted or replaced, keeping `sessions`
 * sorted by id and recomputing the checkpoint counters.
 */
export function upsertSessionState(
    state: DiscoveryScanState,
    entry: DiscoverySessionState,
): DiscoveryScanState {
    const sessions = state.sessions.filter(candidate => candidate.sessionId !== entry.sessionId);
    sessions.push(entry);
    sessions.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
    return {
        ...state,
        sessions,
        checkpoint: {
            ...state.checkpoint,
            processedSessions: sessions.filter(candidate =>
                candidate.status === 'processed' || candidate.status === 'stale').length,
        },
    };
}

/** True when a recorded session still has work to do for this listing. */
export function needsProcessing(
    recorded: DiscoverySessionState | undefined,
    summary: ScanSessionSummary,
): boolean {
    if (!recorded) { return true; }
    if (recorded.status !== 'processed') { return true; }
    // A cheap mismatch means "hydrate and check properly"; a match means the body
    // does not have to be read at all.
    return recorded.summaryFingerprint !== summaryFingerprint(summary);
}

/** Deterministic text of a scan state, for a diffable export or a test. */
export function serialiseScanState(state: DiscoveryScanState): string {
    const document: DiscoveryScanState = {
        schemaVersion: SCAN_STATE_SCHEMA_VERSION,
        sessions: [...state.sessions]
            .sort((a, b) => a.sessionId.localeCompare(b.sessionId))
            .map(session => ({
                ...session,
                messageFingerprints: [...session.messageFingerprints],
                candidateIds: [...session.candidateIds].sort(),
            })),
        checkpoint: {
            sessionId: state.checkpoint.sessionId,
            totalSessions: state.checkpoint.totalSessions,
            processedSessions: state.checkpoint.processedSessions,
            commits: state.checkpoint.commits,
        },
    };
    return `${JSON.stringify(document, null, 2)}\n`;
}

export interface DiscoveryStateStoreOptions {
    /** `context.globalStorageUri.fsPath`. */
    storageDir: string;
    /** Receives recovery/migration notices (the output channel). */
    report?: (message: string) => void;
    /** Filesystem seam, for tests. */
    fs?: JsonStoreFs;
}

/** Reads and writes `<globalStorage>/instructions/scan-state.json`. */
export class DiscoveryStateStore {
    private readonly store: JsonStore<DiscoveryScanState>;

    constructor(options: DiscoveryStateStoreOptions) {
        this.store = new JsonStore<DiscoveryScanState>({
            filePath: scanStatePath(options.storageDir),
            createEmpty: createEmptyScanState,
            migrations: SCAN_STATE_MIGRATIONS,
            report: options.report,
            fs: options.fs,
        });
    }

    /** Absolute path of `scan-state.json`. */
    get path(): string {
        return this.store.path;
    }

    /** Reads the state, recovering from a missing/corrupt/newer file. */
    async load(): Promise<JsonStoreReadResult<DiscoveryScanState>> {
        return this.store.read();
    }

    /** Atomically persists the whole state. */
    async save(state: DiscoveryScanState): Promise<void> {
        await this.store.write(state);
    }

    /** Forgets every fingerprint, so the next scan re-reads everything. */
    async reset(): Promise<DiscoveryScanState> {
        return this.store.reset();
    }
}

/**
 * Where a committed session goes.
 *
 * Two methods rather than one on purpose: the order *is* the resumability
 * guarantee, and a test can fail the second call to prove that the candidates
 * survive it.
 */
export interface DiscoverySink {
    /** Persist the merged discovered candidates (called before the checkpoint). */
    saveCandidates(candidates: readonly InstructionRecord[]): Promise<void>;
    /** Persist the scan state once the candidates are durable. */
    saveCheckpoint(state: DiscoveryScanState): Promise<void>;
}

/** The canonical registry plus the scan state: the production sink. */
export interface RegistryDiscoverySinkOptions {
    /** Loads/saves `registry.json`. */
    loadRegistry(): Promise<InstructionsRegistry>;
    saveRegistry(registry: InstructionsRegistry): Promise<void>;
    /** Persists `scan-state.json`. */
    saveState(state: DiscoveryScanState): Promise<void>;
}

/** Deterministic evidence key, shared by the sink's de-duplication. */
function evidenceKey(ref: InstructionRecord['evidence'][number]): string {
    return `${ref.sessionId}|${ref.messageIndex}|${ref.messageId ?? ''}|${ref.quoteHash ?? ''}`;
}

/**
 * Writes discovered candidates into `registry.json` and only then advances the
 * checkpoint.
 *
 * Records of any other origin (`existing`, `user-adopted`, an approved rule) are
 * preserved byte for byte: discovery adds proposals, it never rewrites what the
 * user already has.
 */
export class RegistryDiscoverySink implements DiscoverySink {
    constructor(private readonly options: RegistryDiscoverySinkOptions) {}

    async saveCandidates(candidates: readonly InstructionRecord[]): Promise<void> {
        const registry = await this.options.loadRegistry();
        const kept = registry.instructions.filter(instruction => instruction.origin !== 'discovered');
        const instructions = [...kept, ...candidates].sort((a, b) => a.id.localeCompare(b.id));

        // The flat evidence store mirrors every ref the records point at, so a
        // consumer can walk evidence without walking instructions first.
        const seen = new Set<string>();
        const evidence = instructions
            .flatMap(instruction => instruction.evidence)
            .filter(ref => {
                const key = evidenceKey(ref);
                if (seen.has(key)) { return false; }
                seen.add(key);
                return true;
            })
            .sort((a, b) => evidenceKey(a).localeCompare(evidenceKey(b)));

        await this.options.saveRegistry({ ...registry, instructions, evidence });
    }

    async saveCheckpoint(state: DiscoveryScanState): Promise<void> {
        await this.options.saveState(state);
    }
}

/** The production sink over the two stores. */
export function createRegistryDiscoverySink(options: {
    registry: {
        load(): Promise<{ data: InstructionsRegistry }>;
        save(registry: InstructionsRegistry): Promise<void>;
    };
    state: DiscoveryStateStore;
}): DiscoverySink {
    return new RegistryDiscoverySink({
        loadRegistry: async () => (await options.registry.load()).data,
        saveRegistry: registry => options.registry.save(registry),
        saveState: state => options.state.save(state),
    });
}

