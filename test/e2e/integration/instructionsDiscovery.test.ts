// test/e2e/integration/instructionsDiscovery.test.ts
//
// Phase 2 integration: ingest → scan → state → (mocked) model → classification →
// registry write, over real fixture files and a real filesystem.
//
// The unit suites test each link. This one exists because a chain can be green
// link by link and still lose a fact at a seam — a rule the user already wrote in
// `.github/copilot-instructions.md` that discovery proposes anyway, a candidate
// that reaches the registry without its session state, a file written outside the
// declared paths. It re-asserts the phase's hardest promise at the top level:
// **nothing is written except `registry.json` and `scan-state.json`**.
//
// Host-free (no `vscode` import): every module in the chain is plain Node code,
// which is exactly what `instructionsBoundaries` requires of them.

import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { nodeInstructionFs } from '../../../src/instructions/adapters/fs';
import { BUILT_IN_ADAPTERS } from '../../../src/instructions/adapters/index';
import { renderDiscoveryReport } from '../../../src/instructions/discoverCommand';
import { runDiscovery, serialiseCandidates } from '../../../src/instructions/discovery';
import {
    createEmptyScanState,
    createRegistryDiscoverySink,
    DiscoveryStateStore,
} from '../../../src/instructions/discoveryState';
import { ingestExistingInstructions } from '../../../src/instructions/ingest';
import { clearInstructionsLlmCache } from '../../../src/instructions/llm';
import { instructionsPathKey } from '../../../src/instructions/paths';
import { RegistryStore, type InstructionsRegistry } from '../../../src/instructions/registry';
import { createSessionIndexSource } from '../../../src/instructions/sessionIndexSource';
import { SessionIndex } from '../../../src/index/sessionIndex';
import type { Message, Session } from '../../../src/types/index';

const FIXTURES = path.join(__dirname, '..', '..', 'fixtures', 'instructions', 'copilot');

/** The rule the fixtures already carry in two files. */
const SHARED_RULE = 'Always run the full test suite before opening a pull request.';

function makeTempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'cw-discovery-chain-'));
}

/** Content hash of every file under `root`, keyed by normalised path. */
function hashTree(root: string): Map<string, string> {
    const hashes = new Map<string, string>();
    const walk = (dir: string): void => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) { walk(full); continue; }
            hashes.set(
                instructionsPathKey(full),
                crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'),
            );
        }
    };
    walk(root);
    return hashes;
}

function userMessage(id: string, content: string): Message {
    return { id, role: 'user', content, codeBlocks: [] };
}

function fixtureSession(id: string, messages: Message[], extra: Partial<Session> = {}): Session {
    return {
        id,
        title: `Chat ${id}`,
        source: 'copilot',
        workspaceId: 'ws',
        messages,
        filePath: `/sessions/${id}.json`,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-02T00:00:00.000Z',
        ...extra,
    };
}

/** The synthetic history the walkthrough in the phase document asks for. */
function history(): Session[] {
    return [
        // (a) an explicit user directive
        fixtureSession('chat-a', [
            assistantMessage('m1', 'I used npm.'),
            userMessage('m2', 'Always use pnpm instead of npm in this repo.'),
        ]),
        // (b) an assistant suggestion the user ignores
        fixtureSession('chat-b', [
            assistantMessage('m1', 'You should always commit straight to main.'),
            userMessage('m2', 'Can you summarise the file?'),
        ]),
        // (c) an assistant suggestion the user corrects
        fixtureSession('chat-c', [
            assistantMessage('m1', 'I will install jest for you.'),
            userMessage('m2', 'No, always use vitest for unit tests instead of jest.'),
        ]),
        // (d) the same directive as (a), in a second session
        fixtureSession('chat-d', [userMessage('m1', 'Always use pnpm instead of npm in this repo.')]),
        // (e) a truncated session
        fixtureSession('chat-e', [userMessage('m1', 'Never commit secrets to the repository.')], {
            truncated: { limit: 'events', kept: 5, totalBytes: 40_000 },
        }),
        // (f) a rule that already exists in the fixture instruction files
        fixtureSession('chat-f', [userMessage('m1', SHARED_RULE)]),
    ];
}

function assistantMessage(id: string, content: string): Message {
    return { id, role: 'assistant', content, codeBlocks: [] };
}

/** Builds an index over the synthetic history, as the extension would. */
function indexOver(sessions: readonly Session[]): SessionIndex {
    const index = new SessionIndex();
    for (const session of sessions) { index.upsert(session); }
    return index;
}

/** Everything the chain produces for one run. */
async function runChain(options: { useLlm?: boolean; answer?: string } = {}) {
    // Each chain starts from a cold model cache: the free-model client memoises
    // answers per batch, and a warm cache would make one test's answer visible to
    // the next (which is exactly what the memoisation test asserts, elsewhere).
    clearInstructionsLlmCache();
    const dir = makeTempDir();
    const before = hashTree(FIXTURES);

    const ingest = await ingestExistingInstructions({
        root: {
            workspaceRoot: path.join(FIXTURES, 'workspace'),
            userHome: path.join(FIXTURES, 'user'),
        },
        adapters: BUILT_IN_ADAPTERS,
        fs: nodeInstructionFs,
    });

    const registry = new RegistryStore({ storageDir: dir });
    const state = new DiscoveryStateStore({ storageDir: dir });
    const sink = createRegistryDiscoverySink({ registry, state });
    const index = indexOver(history());

    const calls: string[] = [];
    const completion = async (_system: string | undefined, content: string): Promise<string | null> => {
        calls.push(content);
        return options.answer ?? null;
    };

    const result = await runDiscovery({
        source: createSessionIndexSource(index),
        sink,
        state: createEmptyScanState(),
        existing: ingest.suppression,
        llm: {
            enabled: options.useLlm === true,
            consent: 'granted',
            deps: { complete: completion },
            provider: 'vscode',
        },
        now: () => 0,
    });

    const registryOnDisk = JSON.parse(
        fs.readFileSync(path.join(dir, 'instructions', 'registry.json'), 'utf8'),
    ) as InstructionsRegistry;
    const stateOnDisk = JSON.parse(
        fs.readFileSync(path.join(dir, 'instructions', 'scan-state.json'), 'utf8'),
    ) as { sessions: Array<{ sessionId: string; status: string; candidateIds: string[] }> };

    return { dir, result, registryOnDisk, stateOnDisk, before, calls, ingest };
}

suite('instructionsDiscovery integration — the whole chain', () => {
    test('the walkthrough: repeated directive merged, ignored suggestion dropped, correction and partial evidence kept', async () => {
        const { dir, result } = await runChain();
        try {
            const wordings = result.candidates.map(candidate => candidate.wording);

            // (a) + (d) merged into one rule with two independent sessions.
            const pnpm = result.candidates.find(candidate => candidate.wording.includes('pnpm'))!;
            assert.ok(pnpm, 'the repeated directive must be discovered');
            assert.strictEqual(pnpm.confidence.evidenceType, 'repetition');
            assert.strictEqual(pnpm.evidenceSessions, 2);
            assert.deepStrictEqual(pnpm.evidence.map(ref => ref.sessionId), ['chat-a', 'chat-d']);

            // (b) the ignored assistant suggestion produced nothing.
            assert.ok(
                !wordings.some(wording => wording.includes('main')),
                'an assistant suggestion the user ignored is not a rule',
            );

            // (c) the corrected suggestion is a correction.
            const vitest = result.candidates.find(candidate => candidate.wording.includes('vitest'))!;
            assert.ok(vitest, 'the corrected suggestion must be discovered');
            assert.strictEqual(vitest.confidence.evidenceType, 'correction');

            // (e) the truncated session is marked partial.
            const secrets = result.candidates.find(candidate => candidate.wording.includes('secrets'))!;
            assert.strictEqual(secrets.partialEvidence, true);
            assert.strictEqual(secrets.evidence[0].sessionTruncated, true);

            // (f) the rule that already exists is suppressed, naming the file.
            const existing = result.candidates.find(candidate => candidate.wording === SHARED_RULE)!;
            assert.strictEqual(existing.status, 'already-present');
            assert.ok(
                (existing.suppressedBy?.files ?? []).some(file => file.endsWith('copilot-instructions.md')),
                `expected the fixture file to be named, got ${JSON.stringify(existing.suppressedBy)}`,
            );
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});


suite('instructionsDiscovery integration — persistence and honesty', () => {
    test('the registry and the scan state on disk agree with the returned result', async () => {
        const chain = await runChain();
        try {
            const discovered = chain.registryOnDisk.instructions.filter(i => i.origin === 'discovered');
            assert.strictEqual(
                serialiseCandidates(discovered),
                serialiseCandidates(chain.result.candidates),
                'the registry holds exactly the candidates the scan reported',
            );
            assert.strictEqual(chain.registryOnDisk.schemaVersion, 1);

            const processed = chain.stateOnDisk.sessions.filter(session => session.status === 'processed');
            assert.strictEqual(processed.length, 6, 'every session is recorded as processed');
            const repeated = chain.stateOnDisk.sessions.find(session => session.sessionId === 'chat-a')!;
            assert.ok(repeated.candidateIds.length > 0, 'the session that carried a rule lists it');
        } finally {
            fs.rmSync(chain.dir, { recursive: true, force: true });
        }
    });

    test('nothing is written outside the declared paths', async () => {
        const chain = await runChain();
        try {
            const after = hashTree(FIXTURES);
            assert.deepStrictEqual(
                [...after.entries()],
                [...chain.before.entries()],
                'the fixture tree is untouched',
            );

            const written = fs.readdirSync(path.join(chain.dir, 'instructions')).sort();
            assert.deepStrictEqual(
                written,
                ['registry.json', 'scan-state.json'],
                `discovery wrote ${written.join(', ')}`,
            );
        } finally {
            fs.rmSync(chain.dir, { recursive: true, force: true });
        }
    });

    test('a mocked model answer is merged, then rejected when it is not the user\'s rule', async () => {
        const answer = JSON.stringify({
            rules: [{ turnId: 't1', wording: 'Can you summarise the file?', category: 'quality' }],
        });
        const chain = await runChain({ useLlm: true, answer });
        try {
            assert.ok(chain.calls.length > 0, 'the model was asked');
            assert.strictEqual(chain.result.llm.mode, 'llm');
            assert.ok(chain.result.llm.rejected > 0, 'a rule with no directive signal is rejected');
            assert.ok(
                !chain.result.candidates.some(candidate => candidate.wording.includes('summarise')),
                'the rejected rule never becomes a candidate',
            );
        } finally {
            fs.rmSync(chain.dir, { recursive: true, force: true });
        }
    });

    test('the printed report states the degradation honestly', async () => {
        const chain = await runChain({ useLlm: true });
        try {
            const text = renderDiscoveryReport(
                chain.result,
                path.join(chain.dir, 'instructions', 'registry.json'),
                path.join(chain.dir, 'instructions', 'scan-state.json'),
            );
            assert.ok(
                text.includes('heuristics only (no model available)'),
                `the report must disclose reduced coverage:\n${text}`,
            );
            assert.ok(text.includes('peak retained session bodies: 1'));
            assert.ok(text.includes('already-present'));
        } finally {
            fs.rmSync(chain.dir, { recursive: true, force: true });
        }
    });
});

