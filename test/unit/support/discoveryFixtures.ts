// test/unit/support/discoveryFixtures.ts
//
// Shared fixtures for the Phase 2 discovery suites (not a suite itself: the unit
// runner only picks up `*.test.js`).
//
// The interesting helper is {@link memorySource}: it implements the streaming
// contract and *counts* what the scan retains, which is how "peak retained session
// bodies ≤ 1" and "no body survives its session" become assertions instead of
// claims.

import type { Message, Session } from '../../../src/types/index';
import type { DiscoverySessionSource, ScanSessionSummary } from '../../../src/instructions/discoverySource';
import type { DiscoveryScanState, DiscoverySink } from '../../../src/instructions/discoveryState';
import type { InstructionRecord } from '../../../src/instructions/registry';

/** A user turn. */
export function user(id: string, content: string, extra: Partial<Message> = {}): Message {
    return { id, role: 'user', content, codeBlocks: [], ...extra };
}

/** An assistant turn. */
export function assistant(id: string, content: string, extra: Partial<Message> = {}): Message {
    return { id, role: 'assistant', content, codeBlocks: [], ...extra };
}

/** A session with the fields the scan reads. */
export function session(
    id: string,
    messages: Message[],
    extra: Partial<Session> = {},
): Session {
    return {
        id,
        title: `Session ${id}`,
        source: 'copilot',
        workspaceId: 'ws',
        messages,
        filePath: `/${id}.json`,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
        ...extra,
    };
}

/** The listing entry for a session. */
export function summaryOf(target: Session, extra: Partial<ScanSessionSummary> = {}): ScanSessionSummary {
    return {
        id: target.id,
        title: target.title,
        createdAt: target.createdAt,
        updatedAt: target.updatedAt,
        source: String(target.source),
        workspacePath: target.workspacePath,
        fileSizeBytes: undefined,
        truncated: target.truncated !== undefined ? true : undefined,
        ...extra,
    };
}

/** A source that keeps everything in memory and records the streaming contract. */
export interface CountingSource extends DiscoverySessionSource {
    /** Bodies currently handed out and not released. */
    retained: number;
    /** Highest value `retained` ever reached. */
    peak: number;
    loads: number;
    releases: number;
    /** Ids in the order the scan asked for a body. */
    loaded: string[];
    /** Removes a session from the listing and from the loader. */
    remove(sessionId: string): void;
    /** Replaces a session's messages (an edited chat). */
    edit(sessionId: string, messages: Message[]): void;
    /** Makes `load` throw for one session id. */
    breakSession(sessionId: string): void;
}

/** Builds the counting source over a set of sessions. */
export function memorySource(sessions: readonly Session[]): CountingSource {
    const bodies = new Map(sessions.map(item => [item.id, item]));
    const summaries = new Map(sessions.map(item => [item.id, summaryOf(item)]));
    const broken = new Set<string>();

    const source: CountingSource = {
        retained: 0,
        peak: 0,
        loads: 0,
        releases: 0,
        loaded: [],
        list: () => [...summaries.values()],
        load: (sessionId: string) => {
            if (broken.has(sessionId)) { throw new Error(`cannot read ${sessionId}`); }
            const body = bodies.get(sessionId);
            if (!body) { return undefined; }
            source.loads += 1;
            source.loaded.push(sessionId);
            source.retained += 1;
            source.peak = Math.max(source.peak, source.retained);
            return body;
        },
        release: (sessionId: string) => {
            void sessionId;
            source.releases += 1;
            source.retained = Math.max(0, source.retained - 1);
        },
        remove: (sessionId: string) => {
            bodies.delete(sessionId);
            summaries.delete(sessionId);
        },
        edit: (sessionId: string, messages: Message[]) => {
            const body = bodies.get(sessionId);
            if (!body) { return; }
            bodies.set(sessionId, { ...body, messages });
            summaries.set(sessionId, { ...summaryOf(body), updatedAt: '2026-02-02T00:00:00.000Z' });
        },
        breakSession: (sessionId: string) => { broken.add(sessionId); },
    };
    return source;
}

/** A sink that records the order of its calls and can be made to fail. */
export interface RecordingSink extends DiscoverySink {
    /** `saveCandidates` / `saveCheckpoint`, in the order they were called. */
    calls: string[];
    saved: InstructionRecord[][];
    states: DiscoveryScanState[];
    /** Makes `saveCheckpoint` throw, to prove candidates survive it. */
    failCheckpoint?: boolean;
}

/** The recording sink. */
export function recordingSink(): RecordingSink {
    const sink: RecordingSink = {
        calls: [],
        saved: [],
        states: [],
        async saveCandidates(candidates) {
            sink.calls.push('candidates');
            sink.saved.push([...candidates]);
        },
        async saveCheckpoint(state) {
            if (sink.failCheckpoint) { throw new Error('checkpoint write failed'); }
            sink.calls.push('checkpoint');
            sink.states.push(state);
        },
    };
    return sink;
}
