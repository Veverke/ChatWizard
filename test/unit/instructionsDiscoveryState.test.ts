// test/unit/instructionsDiscoveryState.test.ts
//
// Phase 2 / P2-C acceptance: incremental, resumable, idempotent state.
//
// Four promises, each one a test:
//   1. an interrupted scan resumed at any point converges on the *same* candidate
//      set as an uninterrupted run, with no duplicates;
//   2. editing one message in an old session reprocesses exactly that session;
//   3. a deleted source session flags its evidence instead of dropping the rule;
//   4. a re-run over unchanged history is byte-identical and touches no body.
//
// Plus the ordering guarantee the whole scheme rests on: candidates are written
// **before** the checkpoint advances, so a failed checkpoint write costs one
// session, not its rules.

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { runDiscovery, serialiseCandidates } from '../../src/instructions/discovery';
import {
    createEmptyScanState,
    createRegistryDiscoverySink,
    DiscoveryStateStore,
    findSessionState,
    messageFingerprint,
    needsProcessing,
    SCAN_STATE_MIGRATIONS,
    SCAN_STATE_SCHEMA_HISTORY,
    SCAN_STATE_SCHEMA_VERSION,
    serialiseScanState,
    sessionFingerprints,
    summaryFingerprint,
    type DiscoveryScanState,
} from '../../src/instructions/discoveryState';
import type { InstructionRecord } from '../../src/instructions/registry';
import { RegistryStore } from '../../src/instructions/registry';
import type { Session } from '../../src/types/index';
import { memorySource, recordingSink, session, summaryOf, user } from './support/discoveryFixtures';

/** Five independent sessions, each with one directive. */
function corpus(): Session[] {
    return [
        session('s1', [user('m1', 'Always use pnpm in this repo.')]),
        session('s2', [user('m1', 'Never commit directly to main.')]),
        session('s3', [user('m1', 'Prefer small modules over large files.')]),
        session('s4', [assistantOnly()]),
        session('s5', [user('m1', 'Always use pnpm in this repo.')]),
    ];
}

/** An assistant-only session, which must contribute nothing. */
function assistantOnly() {
    return { id: 'm1', role: 'assistant' as const, content: 'Always do the thing.', codeBlocks: [] };
}

function makeTempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'cw-discovery-state-'));
}

suite('instructionsDiscoveryState — resumability', () => {
    /** One uninterrupted pass, used as the expected outcome. */
    async function baseline(): Promise<string> {
        const sink = recordingSink();
        const result = await runDiscovery({
            source: memorySource(corpus()),
            sink,
            llm: { enabled: false },
            now: () => 0,
        });
        return serialiseCandidates(result.candidates);
    }

    for (const abortAfter of [0, 1, 2, 3, 4, 5, 6, 8, 10]) {
        test(`an abort after ${abortAfter} session check(s) resumes to the same set`, async () => {
            const expected = await baseline();
            const bodies = corpus();

            // First pass: cancel once the token has been consulted `abortAfter` times.
            const firstSource = memorySource(bodies);
            const firstSink = recordingSink();
            let checks = 0;
            const first = await runDiscovery({
                source: firstSource,
                sink: firstSink,
                llm: { enabled: false },
                now: () => 0,
                signal: { get isCancellationRequested() { return ++checks > abortAfter; } },
            });
            const resumeState = firstSink.states[firstSink.states.length - 1] ?? createEmptyScanState();
            const prior: InstructionRecord[] = firstSink.saved[firstSink.saved.length - 1] ?? [];
            assert.ok(
                first.sessionsScanned <= abortAfter + 1,
                'the first pass must stop where the token said to',
            );

            // Second pass: the registry loads what the first one persisted.
            const secondSource = memorySource(bodies);
            const second = await runDiscovery({
                source: secondSource,
                sink: recordingSink(),
                priorCandidates: prior,
                state: resumeState,
                llm: { enabled: false },
                now: () => 0,
            });

            assert.strictEqual(serialiseCandidates(second.candidates), expected);
            const ids = second.candidates.map(candidate => candidate.id);
            assert.deepStrictEqual(ids, [...new Set(ids)], 'no duplicate candidates after a resume');
            assert.ok(
                second.sessionsScanned + second.sessionsSkipped <= 5,
                'a resumed scan never visits more sessions than exist',
            );
            if (resumeState.sessions.length > 0) {
                assert.ok(
                    secondSource.loaded.length < 5,
                    'a resumed scan must not re-read the sessions it already processed',
                );
            }
        });
    }

    test('a re-run over unchanged history reads no body and stays byte-identical', async () => {
        const bodies = corpus();
        const sink = recordingSink();
        const first = await runDiscovery({
            source: memorySource(bodies), sink, llm: { enabled: false }, now: () => 0,
        });
        const prior: InstructionRecord[] = sink.saved[sink.saved.length - 1] ?? [];

        const secondSource = memorySource(bodies);
        const second = await runDiscovery({
            source: secondSource,
            priorCandidates: prior,
            state: sink.states[sink.states.length - 1],
            llm: { enabled: false },
            now: () => 0,
        });

        assert.strictEqual(secondSource.loads, 0, 'an unchanged session must not be rehydrated');
        assert.strictEqual(second.sessionsSkipped, 5);
        assert.strictEqual(serialiseCandidates(second.candidates), serialiseCandidates(first.candidates));
        assert.deepStrictEqual(second.newCandidateIds, []);
    });
});

suite('instructionsDiscoveryState — change detection', () => {
    test('editing one message in an old session reprocesses exactly that session', async () => {
        const bodies = corpus();
        const sink = recordingSink();
        await runDiscovery({
            source: memorySource(bodies), sink, llm: { enabled: false }, now: () => 0,
        });
        const prior: InstructionRecord[] = sink.saved[sink.saved.length - 1] ?? [];
        const state = sink.states[sink.states.length - 1];

        const edited = memorySource(bodies);
        edited.edit('s1', [user('m1', 'Always use yarn instead of pnpm in this repo.')]);
        const second = await runDiscovery({
            source: edited,
            priorCandidates: prior,
            state,
            llm: { enabled: false },
            now: () => 0,
        });

        assert.deepStrictEqual(edited.loaded, ['s1'], 'only the edited session is re-read');
        assert.strictEqual(second.sessionsScanned, 1);
        // The new wording is a *new* candidate; the old one keeps its flagged
        // evidence instead of being edited in place.
        const wordings = second.candidates.map(candidate => candidate.wording).sort();
        assert.ok(wordings.includes('Always use yarn instead of pnpm in this repo.'));
        assert.ok(wordings.includes('Always use pnpm in this repo.'));
        assert.ok(
            second.candidates.some(candidate =>
                candidate.evidence.some(ref => ref.stale === true && ref.sessionId === 's1')),
            'the quote that no longer exists must be flagged, not dropped',
        );
    });

    test('a fingerprint changes when a message body changes but its length does not', () => {
        const before = session('s1', [user('m1', 'Always use pnpm.')]);
        const after = session('s1', [user('m1', 'Always use yarn.')]);
        assert.notStrictEqual(
            sessionFingerprints(before).fingerprint,
            sessionFingerprints(after).fingerprint,
        );
        assert.notStrictEqual(
            messageFingerprint(before.messages[0]),
            messageFingerprint(after.messages[0]),
        );
    });

    test('needsProcessing compares the cheap listing fingerprint, not the body', () => {
        const body = session('s1', [user('m1', 'Always use pnpm.')]);
        const fingerprints = sessionFingerprints(body);
        const summary = summaryOf(body);
        const processed = {
            sessionId: 's1',
            summaryFingerprint: summaryFingerprint(summary),
            fingerprint: fingerprints.fingerprint,
            messageFingerprints: fingerprints.messageFingerprints,
            lastProcessedRevision: fingerprints.lastProcessedRevision,
            status: 'processed' as const,
            candidateIds: [],
        };
        assert.strictEqual(needsProcessing(processed, summary), false);
        assert.strictEqual(needsProcessing(processed, { ...summary, fileSizeBytes: 10_000 }), true);
        assert.strictEqual(needsProcessing(undefined, summary), true);
        assert.strictEqual(needsProcessing({ ...processed, status: 'failed' }, summary), true);
    });

    test('a deleted source session flags its evidence and keeps the rule', async () => {
        const bodies = corpus();
        const sink = recordingSink();
        await runDiscovery({
            source: memorySource(bodies), sink, llm: { enabled: false }, now: () => 0,
        });
        const prior: InstructionRecord[] = sink.saved[sink.saved.length - 1] ?? [];
        const state = sink.states[sink.states.length - 1];
        const before = prior.find(candidate => candidate.wording === 'Never commit directly to main.')!;

        const shrunk = memorySource(bodies);
        shrunk.remove('s2');
        const second = await runDiscovery({
            source: shrunk,
            priorCandidates: prior,
            state,
            llm: { enabled: false },
            now: () => 0,
        });

        assert.deepStrictEqual(second.sessionsStale, ['s2']);
        const after = second.candidates.find(candidate => candidate.id === before.id);
        assert.ok(after, 'the candidate must survive its source session');
        assert.ok(after!.evidence.every(ref => ref.stale === true));
        assert.ok(after!.evidence.every(ref => (ref.staleReason ?? '').includes('no longer exists')));
        assert.strictEqual(
            findSessionState(second.candidates.length > 0 ? sink.states[sink.states.length - 1] : state, 's2')
                ?.status,
            'processed',
            'the state from the first pass is unchanged',
        );
    });
});


suite('instructionsDiscoveryState — commit ordering and the store', () => {
    test('candidates are persisted before the checkpoint advances', async () => {
        const sink = recordingSink();
        await runDiscovery({
            source: memorySource(corpus()), sink, llm: { enabled: false }, now: () => 0,
        });

        const firstCandidates = sink.calls.indexOf('candidates');
        const firstCheckpoint = sink.calls.indexOf('checkpoint');
        assert.ok(firstCandidates >= 0, 'candidates must be written');
        assert.ok(firstCheckpoint >= 0, 'the checkpoint must be written');
        assert.ok(
            firstCandidates < firstCheckpoint,
            `candidates must precede the checkpoint (got ${sink.calls.join(',')})`,
        );
    });

    test('a failed checkpoint write leaves the candidates written', async () => {
        const sink = recordingSink();
        sink.failCheckpoint = true;
        await assert.rejects(
            runDiscovery({ source: memorySource(corpus()), sink, llm: { enabled: false }, now: () => 0 }),
            /checkpoint write failed/,
        );
        assert.deepStrictEqual(sink.calls, ['candidates'], 'the rules survived the failed checkpoint');
        assert.ok(sink.saved[0].length > 0);
    });

    test('the scan state schema is versioned, documented and has no migrations yet', () => {
        assert.strictEqual(SCAN_STATE_SCHEMA_VERSION, 1);
        assert.deepStrictEqual(SCAN_STATE_SCHEMA_HISTORY.map(entry => entry.version), [1]);
        assert.ok(SCAN_STATE_SCHEMA_HISTORY[0].description.length > 20);
        assert.deepStrictEqual(SCAN_STATE_MIGRATIONS, []);
    });

    test('the state file lives under <globalStorage>/instructions and round-trips', async () => {
        const dir = makeTempDir();
        try {
            const store = new DiscoveryStateStore({ storageDir: dir });
            assert.ok(store.path.endsWith(path.join('instructions', 'scan-state.json')));
            await store.save(createEmptyScanState());
            const { data, status } = await store.load();
            assert.strictEqual(status, 'loaded');
            assert.deepStrictEqual(data.sessions, []);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('a corrupt state file is backed up and reported, never silently lost', async () => {
        const dir = makeTempDir();
        try {
            const store = new DiscoveryStateStore({ storageDir: dir });
            fs.mkdirSync(path.dirname(store.path), { recursive: true });
            fs.writeFileSync(store.path, '{ this is not json', 'utf8');

            const messages: string[] = [];
            const reopened = new DiscoveryStateStore({ storageDir: dir, report: message => messages.push(message) });
            const { data, status } = await reopened.load();

            assert.strictEqual(status, 'recovered');
            assert.deepStrictEqual(data.sessions, []);
            assert.ok(fs.existsSync(`${store.path}.bak`), 'the previous bytes must be kept');
            assert.ok(messages.some(message => message.includes('not valid JSON')));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('a scan state serialises deterministically whatever the insertion order', () => {
        const one: DiscoveryScanState = {
            ...createEmptyScanState(),
            sessions: [
                { sessionId: 'b', summaryFingerprint: 'b1', fingerprint: 'b2', messageFingerprints: ['b3'], lastProcessedRevision: 1, status: 'processed', candidateIds: ['c2', 'c1'] },
                { sessionId: 'a', summaryFingerprint: 'a1', fingerprint: 'a2', messageFingerprints: ['a3'], lastProcessedRevision: 1, status: 'processed', candidateIds: ['c1'] },
            ],
        };
        const two: DiscoveryScanState = { ...one, sessions: [...one.sessions].reverse() };
        assert.strictEqual(serialiseScanState(one), serialiseScanState(two));
        assert.ok(serialiseScanState(one).includes('"c1",\n        "c2"'), 'candidate ids are sorted');
    });
});


suite('instructionsDiscoveryState — the registry sink', () => {
    test('discovery rewrites only its own candidates and keeps approved wording', async () => {
        const dir = makeTempDir();
        try {
            const registry = new RegistryStore({ storageDir: dir });
            const existing = {
                id: 'existing_abc',
                wording: 'Always run the full test suite.',
                category: 'testing' as const,
                conditions: {},
                scope: 'global' as const,
                evidence: [],
                confidence: { value: 0.5, evidenceType: 'directive' as const },
                extractedBy: 'file-ingest' as const,
                origin: 'existing' as const,
                status: 'already-present' as const,
                revision: 1,
            };
            const approved = { ...existing, id: 'instr_kept', origin: 'user-adopted' as const, status: 'approved' as const };
            await registry.save({ ...(await registry.load()).data, instructions: [existing, approved] });

            const state = new DiscoveryStateStore({ storageDir: dir });
            const sink = createRegistryDiscoverySink({ registry, state });
            const discovered = {
                ...existing,
                id: 'cand_1',
                origin: 'discovered' as const,
                status: 'proposed' as const,
                evidence: [{ sessionId: 's1', messageIndex: 0, role: 'user' as const, quoteHash: 'h', quote: 'q' }],
            };
            await sink.saveCandidates([discovered]);
            await sink.saveCheckpoint(createEmptyScanState());

            const { data } = await registry.load();
            assert.deepStrictEqual(
                data.instructions.map(instruction => instruction.id).sort(),
                ['cand_1', 'existing_abc', 'instr_kept'],
            );
            assert.strictEqual(data.instructions.find(i => i.id === 'cand_1')!.wording, existing.wording);
            assert.deepStrictEqual(data.evidence.map(ref => ref.quoteHash), ['h']);
            assert.ok(fs.existsSync(state.path), 'the checkpoint is written after the candidates');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

