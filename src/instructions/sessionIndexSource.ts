// src/instructions/sessionIndexSource.ts
//
// `SessionIndex` → the scan's streaming source (Phase 2 / P2-A).
//
// The scan contract is deliberately smaller than the index: a summary listing, one
// body at a time, and a way to give the body back. This module is the only place
// that knows how those three map onto `SessionIndex`, so the engine never touches
// the index and no test needs a real one.
//
// Why not `getAllPrompts()`: it materialises and caches every user prompt body in
// the index (work plan §5.5). Iterating heads, hydrating with `get()` and calling
// `releaseBody()` afterwards keeps the peak at one body while still visiting every
// session, and it skips the sessions the retention window already hides.

import type { SessionIndex } from '../index/sessionIndex';
import type { Session } from '../types/index';
import type { DiscoverySessionSource, ScanSessionSummary } from './discoverySource';

/** Options for {@link createSessionIndexSource}. */
export interface SessionIndexSourceOptions {
    /**
     * Restrict the scan to these session ids (already ordered by the caller).
     *
     * The command leaves this out; a test uses it to prove the scan visits only
     * what it was given.
     */
    sessionIds?: readonly string[];
}

/**
 * Builds the discovery source over an index.
 *
 * `release` drops the body only when the index can reload it (persisted in the
 * SQLite cache). When it cannot — a session parsed but not yet cached — the body
 * stays resident, which is the index's own documented behaviour and never loses
 * data.
 */
export function createSessionIndexSource(
    index: SessionIndex,
    options: SessionIndexSourceOptions = {},
): DiscoverySessionSource {
    /**
     * A snapshot of the listing, taken once.
     *
     * `getAllSummaries()` is retention-filtered and already sorted, and taking a
     * copy here keeps the scan's own view stable while live chats keep appending
     * (the scan would otherwise see a different listing per call).
     */
    const summaries = new Map<string, ScanSessionSummary>();
    const ids: string[] = [];
    for (const summary of index.getAllSummaries()) {
        if (options.sessionIds && !options.sessionIds.includes(summary.id)) { continue; }
        ids.push(summary.id);
        summaries.set(summary.id, {
            id: summary.id,
            title: summary.title,
            createdAt: summary.createdAt,
            updatedAt: summary.updatedAt,
            source: String(summary.source),
            workspacePath: summary.workspacePath,
            fileSizeBytes: summary.fileSizeBytes,
            truncated: summary.isTruncated === true ? true : undefined,
        });
    }

    return {
        list(): ScanSessionSummary[] {
            return ids
                .map(id => summaries.get(id))
                .filter((summary): summary is ScanSessionSummary => summary !== undefined);
        },
        load(sessionId: string): Session | undefined {
            return index.get(sessionId);
        },
        release(sessionId: string): void {
            index.releaseBody(sessionId);
        },
    };
}
