// src/instructions/discoverySource.ts
//
// The two seams the discovery engine talks to, declared in one place so the
// engine, the state store and the command wiring cannot drift apart.
//
// The scan **never** receives a list of `Session` bodies. It receives summaries
// and asks for one body at a time, then hands it back (work plan §5.5): the index
// caches every hydrated body, so a scan that kept them would be exactly the
// memory cliff `getAllPrompts()` causes — multiplied by a model round trip.
//
// Host-free: `Session` is a plain data type, and nothing here imports `vscode`.

import type { Session } from '../types/index';

/**
 * What the scan may know about a session *without* hydrating its body.
 *
 * `summaryFingerprint` (in `discoveryState.ts`) is computed from these fields, so
 * an untouched session costs a comparison instead of a file read.
 */
export interface ScanSessionSummary {
    id: string;
    title: string;
    createdAt: string;
    updatedAt: string;
    /** Which assistant produced the chat (carried into the evidence note). */
    source: string;
    /** Resolved workspace root, when the source recorded one. */
    workspacePath?: string;
    /** Size of the source file on disk, when known — part of the cheap fingerprint. */
    fileSizeBytes?: number;
    /** True when the transcript was indexed from a prefix only. */
    truncated?: boolean;
}

/**
 * Where the scan gets sessions from.
 *
 * `load` hydrates **one** body; `release` drops it again. The engine calls
 * `release` for every `load` before it asks for the next one, which is what the
 * "peak retained bodies ≤ 1" acceptance test measures.
 */
export interface DiscoverySessionSource {
    /** Summary-only listing, already in the order the scan should visit. */
    list(): Promise<ScanSessionSummary[]> | ScanSessionSummary[];
    /** One body, or `undefined` when the session vanished between list and load. */
    load(sessionId: string): Promise<Session | undefined> | Session | undefined;
    /** Drops the body the scan just finished with. */
    release?(sessionId: string): void;
}

/**
 * A cancellation flag, structurally compatible with `vscode.CancellationToken`.
 *
 * Declared as an interface so the engine stays host-free: the command passes the
 * real token, a test passes `{ isCancellationRequested: true }`.
 */
export interface DiscoveryCancellation {
    readonly isCancellationRequested: boolean;
}
