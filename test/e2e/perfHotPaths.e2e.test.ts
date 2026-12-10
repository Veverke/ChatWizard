/**
 * test/e2e/perfHotPaths.e2e.test.ts
 *
 * Guards, from a CPU profile, the paths a **field host-profile** found hot —
 * before a user has to feel them.
 *
 * Why not drive VS Code's own profiler
 * ------------------------------------
 * "Start Host Profile" lives in the renderer, relaunches the host with
 * `--inspect` and saves a `.cpuprofile` to a path it decides. An extension-host
 * test cannot press that button, and a test that parses a file it did not ask
 * for is not a test. So this suite records the *same thing* the button records —
 * a `Profiler.start()`/`Profiler.stop()` pair over the extension-host isolate —
 * through `node:inspector` (see `test/helpers/perfProbe.ts`). The artifact is
 * byte-compatible with the IDE's `.cpuprofile`, so a failure can be opened in
 * DevTools / VS Code / speedscope.
 *
 * What is asserted
 * ----------------
 *  1. **Scaling, not stopwatch times.** Absolute milliseconds differ per machine
 *     and per CI runner, so each phase runs the *same work* over a 2x corpus and
 *     the budget is the growth factor. That is machine-independent, and it is
 *     what an accidental O(n^2) breaks. A shared runner can still stretch the
 *     wall time of one phase without the code doing more work (the windows
 *     runner descheduled `parse-large` for ~180ms), so a phase also passes when
 *     its *CPU* growth is inside the same budget — see `assertScaling`.
 *  2. **The workload actually ran our code.** A profile of an empty workload is
 *     green and worthless, so every phase asserts that frames attributed to
 *     `src/**` own a meaningful share of the sampled window.
 *  3. **No over-fetch.** `queryScopedEvents` must not ask the store for a page
 *     bigger than the section renders — the deterministic, timing-free form of
 *     "most of the JSON parsing in the field profile was thrown away".
 *
 * Every phase prints its summary and writes `<label>.cpuprofile` to
 * `CW_PERF_PROFILE_DIR` (default: `<tmp>/chatwizard-perf-profiles`).
 *
 * Why these phases are skipped by `npm run test:coverage`
 * ------------------------------------------------------
 * `vscode-test --coverage` runs the host under `NODE_V8_COVERAGE`, i.e. V8 block
 * coverage, and the CLI writes one Istanbul report from every process of the
 * run. Attaching an inspector `Profiler` to that same isolate degrades the
 * block-level ranges V8 reports: the neighbouring suites' coverage came back
 * partial or wholly absent (branches fell 91.1% -> 89.8% and most `test/e2e`
 * files vanished from the report), which is why CI's gate failed on a commit
 * that only added these tests. The numbers here are also meaningless under
 * coverage: the instrumentation is charged to every phase, so the probes
 * reported `loop p50 0.0ms`.
 *
 * So `perfSuite` below is `suite.skip` whenever coverage is being collected,
 * and CI runs these phases in their own `npm run test:perf` step, where the
 * profiler is the only thing measuring the isolate.
 *
 * The hot paths, and where they came from (field profile of 2026-12-09):
 *   - `parseCopilotAgentSession` + `blocksFromInvocation` + `buildSearchReplaceDiff`
 *     — the live watcher re-parses the whole transcript per burst;
 *   - `queryScopedEvents` -> `getEvents` — one huge page per panel refresh, per section;
 *   - `CacheManager.upsertSessions` — delete-and-reinsert of messages + FTS per ingest;
 *   - `SessionIndex.search` — "find the chat that mentioned X".
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CacheIntegration } from '../../src/cache/cacheIntegration';
import { SessionIndex } from '../../src/index/sessionIndex';
import { LogService } from '../../src/logs/logService';
import { queryScopedEvents } from '../../src/logs/scopedEventQuery';
import type { LogEventFilter } from '../../src/logs/types';
import { parseCopilotAgentSession } from '../../src/parsers/copilotAgent';
import type { Message, MessageBlock, Session } from '../../src/types/index';
import { removeTempDir } from '../helpers/fsCleanup';
import { formatSummary, ownerFromModulePath } from '../helpers/cpuProfileSummary';
import { formatSample, measurePhase, measureProbeOverhead, type PerfProbeSample } from '../helpers/perfProbe';

// ── Coverage guard ─────────────────────────────────────────────────────────

/**
 * True when the CLI is collecting V8 coverage for this run
 * (`vscode-test --coverage` exports `NODE_V8_COVERAGE` into the host).
 *
 * The profiler and coverage cannot share an isolate — see the note at the top
 * of this file — so the phases below are skipped instead of corrupting the
 * report the CI gate is measured from.
 */
const COVERAGE_RUN = Boolean(process.env['NODE_V8_COVERAGE']);

/** `suite`, or `suite.skip` under a coverage run. */
const perfSuite = COVERAGE_RUN ? suite.skip : suite;

// ── Budgets ────────────────────────────────────────────────────────────────

/**
 * Allowed growth factor when the corpus doubles.
 *
 * Linear work lands at ~2.0x (plus profiler noise), so 2.6 tolerates a slow
 * runner while still failing a quadratic path (~4x) and a cost that grows with
 * the *whole* store instead of the rows the section shows (the field bug).
 */
const MAX_SCALING = 2.6;

/**
 * Slack added to the scaling budget, in ms. A timer tick or one GC pause is
 * invisible on a 300ms phase and decisive on a 4ms one, so the budget is growth
 * *plus* this floor rather than a bare ratio.
 */
const SCALING_FLOOR_MS = 25;

/** Share of the sampled window `src/**` must own for a phase to mean anything. */
const MIN_OWNER_SHARE = 0.2;

/**
 * Smoke ceiling on a single synchronous block. Not a performance budget: it
 * fails only on a catastrophic stall (a whole-store parse inside one timer
 * callback), which is the symptom the field profile showed.
 */
const MAX_STALL_MS = 3000;

/** Where the `.cpuprofile` artifacts go. */
const PROFILE_DIR = process.env['CW_PERF_PROFILE_DIR']
    ?? path.join(os.tmpdir(), 'chatwizard-perf-profiles');

/** Attribute a profile frame to this extension, or to nobody. */
const ownerOf = (url: string): string | undefined =>
    ownerFromModulePath(url) === undefined ? undefined : 'ChatWizard';

// ── Corpus builders ────────────────────────────────────────────────────────

const iso = (ms: number): string => new Date(ms).toISOString();

/** One executed command, as the agent logs it (`command` + `toolCall` events). */
function commandBlock(index: number, cwd: string): MessageBlock {
    return {
        kind: 'command',
        commandText: `npm run step-${index} -- --workspace ${cwd}`,
        cwd,
        shell: 'pwsh',
        exitCode: index % 7 === 0 ? 1 : 0,
        output: `step ${index} finished in ${index}ms`,
        startedAt: iso(index * 1000),
        completedAt: iso(index * 1000 + 250),
    };
}

/** A chat with `turns` user/assistant pairs, each assistant turn carrying a command. */
function makeSession(id: string, workspacePath: string, turns: number, baseMs: number): Session {
    const messages: Message[] = [];
    for (let t = 0; t < turns; t++) {
        messages.push({
            id: `${id}-u${t}`,
            role: 'user',
            // `/`-delimited so one id is not a prefix of another (`s42` vs `s420`):
            // the search phase asserts an exact hit count at two corpus sizes.
            content: `prompt ${t} of ${id} about needle/${id}/`,
            blocks: [{ kind: 'text', text: `prompt ${t} of ${id}` }],
            codeBlocks: [],
            timestamp: iso(baseMs + t * 1000),
        });
        messages.push({
            id: `${id}-a${t}`,
            role: 'assistant',
            content: `answer ${t} of ${id}`,
            blocks: [commandBlock(t, workspacePath)],
            codeBlocks: [],
            timestamp: iso(baseMs + t * 1000 + 500),
        });
    }
    return {
        id,
        title: `Chat ${id}`,
        source: 'copilot',
        workspaceId: `ws-${workspacePath.replace(/[^a-z0-9]+/gi, '-')}`,
        workspacePath,
        filePath: `/store/${id}.jsonl`,
        createdAt: iso(baseMs),
        updatedAt: iso(baseMs + turns * 1000),
        messages,
    };
}

/**
 * Write `<dir>/<sessionId>/{workspace.yaml,events.jsonl}` — the Copilot
 * agent-host layout — with `turns` turns of tool activity.
 *
 * The tool requests matter: they are what makes the parser build message blocks
 * and search/replace diffs, i.e. the frames that were hot in the field profile
 * (`blocksFromInvocation`, `buildSearchReplaceDiff`, `sizeOf`).
 */
function writeCopilotAgentTranscript(dir: string, sessionId: string, turns: number): string {
    const sessionDir = path.join(dir, sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });
    const cwd = 'c:\\src\\selling';
    fs.writeFileSync(path.join(sessionDir, 'workspace.yaml'), [
        `id: ${sessionId}`,
        `cwd: ${cwd}`,
        `git_root: ${cwd}`,
        'name: Agent chat',
        `created_at: ${iso(0)}`,
        `updated_at: ${iso(turns * 10_000)}`,
        '',
    ].join('\n'), 'utf8');

    const searchBody = Array.from({ length: 40 }, (_, l) => `const previous${l} = ${l};`).join('\n');
    const replaceBody = Array.from({ length: 40 }, (_, l) => `const next${l} = ${l};`).join('\n');

    const lines: string[] = [JSON.stringify({
        type: 'session.start',
        data: { selectedModel: 'gpt-6-luna', context: { cwd } },
        id: 'ev-0',
        timestamp: iso(0),
    })];

    for (let t = 0; t < turns; t++) {
        lines.push(JSON.stringify({
            type: 'user.message',
            data: { content: `Refactor region ${t} please` },
            id: `ev-u${t}`,
            timestamp: iso(t * 10_000),
        }));
        lines.push(JSON.stringify({
            type: 'assistant.message',
            data: {
                content: `Refactoring region ${t} now.\n${'detail '.repeat(60)}`,
                toolRequests: [
                    {
                        name: 'apply_patch',
                        toolCallId: `call-${t}`,
                        arguments: { path: `src/region${t}.ts`, search: searchBody, replace: replaceBody },
                    },
                    {
                        name: 'run_in_terminal',
                        toolCallId: `call-${t}-term`,
                        arguments: { command: `npm run test:${t}` },
                    },
                ],
            },
            id: `ev-a${t}`,
            timestamp: iso(t * 10_000 + 5_000),
        }));
    }

    fs.writeFileSync(path.join(sessionDir, 'events.jsonl'), lines.join('\n') + '\n', 'utf8');
    return sessionDir;
}
/** Print a phase the way a perf run has to be readable from CI logs. */
function report(sample: PerfProbeSample): void {
    console.log(formatSample(sample));
    console.log(formatSummary(sample.profile, sample.label, 5));
}

/** Every phase asserts the same two invariants; keeping it here keeps them honest. */
function assertHealthy(sample: PerfProbeSample): void {
    const owned = sample.profile.ownerMs['ChatWizard'] ?? 0;
    const share = sample.profile.windowMs > 0 ? owned / sample.profile.windowMs : 0;
    assert.ok(
        share >= MIN_OWNER_SHARE,
        `${sample.label}: only ${(share * 100).toFixed(1)} % of the sampled window is our code ` +
        `(${owned.toFixed(1)}ms of ${sample.profile.windowMs.toFixed(1)}ms) — the workload did not ` +
        'exercise the path, so its numbers prove nothing',
    );
    assert.ok(
        sample.profile.maxGapMs <= MAX_STALL_MS,
        `${sample.label}: a single synchronous block of ${sample.profile.maxGapMs.toFixed(1)}ms ` +
        `exceeds the ${MAX_STALL_MS}ms ceiling — stack: ` +
        `${(sample.profile.stalls[0]?.stack ?? []).slice(0, 4).join(' < ')}`,
    );
}

/**
 * Slack added to the CPU-time budget, in ms.
 *
 * `process.cpuUsage` is a whole-process counter with ~1ms granularity
 * (`cache-60` measured 0ms for an 11ms phase), so a short phase cannot say
 * anything with it. Below this floor the CPU time is not consulted at all and
 * the wall-time budget decides alone.
 */
const MEASURABLE_CPU_MS = 20;

/**
 * Growth factor between the small and the doubled corpus, with the numbers in
 * the message.
 *
 * Two metrics, deliberately. Wall time is what a user feels, but it is also the
 * one thing a CI runner inflates without the code doing more work: on the
 * windows-latest runner the `parse-large` phase spent ~180ms descheduled / in
 * page faults (wall 382ms, CPU 203ms) and read as a 3.29x "super-linear path"
 * while the process had burned only 1.62x the CPU of the small phase. So a
 * phase passes when *either* metric is inside the budget: a genuine regression
 * — a quadratic parse is ~4x — shows up in both, while a stall on the runner
 * shows up in wall time only.
 */
function assertScaling(label: string, small: PerfProbeSample, large: PerfProbeSample): number {
    const ratio = small.wallMs > 0 ? large.wallMs / small.wallMs : Number.POSITIVE_INFINITY;
    // A baseline of a few ms is dominated by timer granularity and a stray GC,
    // so the budget is "linear growth plus a fixed slack" rather than a bare
    // ratio — otherwise a 3ms hiccup on a 4ms phase reads as a regression.
    const allowed = small.wallMs * MAX_SCALING + SCALING_FLOOR_MS;

    const cpuRatio = small.cpuMs > 0 ? large.cpuMs / small.cpuMs : Number.POSITIVE_INFINITY;
    const allowedCpu = small.cpuMs * MAX_SCALING + SCALING_FLOOR_MS;
    const cpuMeasured = small.cpuMs >= MEASURABLE_CPU_MS && large.cpuMs >= MEASURABLE_CPU_MS;

    const wallOk = large.wallMs <= allowed;
    const cpuOk = cpuMeasured && large.cpuMs <= allowedCpu;

    const wallStory = `wall time grew ${ratio.toFixed(2)}x ` +
        `(${small.wallMs.toFixed(0)}ms -> ${large.wallMs.toFixed(0)}ms, budget ` +
        `${allowed.toFixed(0)}ms = ${MAX_SCALING}x + ${SCALING_FLOOR_MS}ms)`;
    const cpuStory = cpuMeasured
        ? `the process burned ${cpuRatio.toFixed(2)}x the CPU ` +
          `(${small.cpuMs.toFixed(0)}ms -> ${large.cpuMs.toFixed(0)}ms, budget ${allowedCpu.toFixed(0)}ms)`
        : `CPU time is below the ${MEASURABLE_CPU_MS}ms measurement floor ` +
          `(${small.cpuMs.toFixed(0)}ms -> ${large.cpuMs.toFixed(0)}ms)`;

    assert.ok(
        wallOk || cpuOk,
        `${label}: doubling the corpus grew the work — ${wallStory}, and ${cpuStory}. ` +
        'That is a super-linear path, not a slow machine',
    );

    if (!wallOk) {
        // Say so: a green run whose log shows 3x wall time must explain itself,
        // otherwise the next reader hunts a regression that is not there.
        console.log(
            `[perf] ${label}: ${wallStory} — over budget, but ${cpuStory}, so the runner ` +
            'stalled the phase instead of the code doing more work',
        );
    }
    return ratio;
}

/** A throwaway directory for one phase's fixtures and databases. */
function makeTempDir(prefix: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), `cw-${prefix}-`));
}

// ── 1. Watcher ingest: parsing a Copilot agent transcript ──────────────────

/** Turns in the small transcript; the large one is exactly twice that. */
const TURNS_SMALL = 800;

/**
 * Parses per measured phase. Two ~1.3 MB transcripts (~70 / ~110 profiler
 * samples) give a stable ratio without a multi-second suite.
 */
const PARSE_ITERATIONS = 2;

perfSuite('E2E perf: parsing a Copilot agent transcript stays linear', () => {
    let dir = '';

    suiteSetup(function (): void {
        this.timeout(240_000);
        dir = makeTempDir('perf-parse');
    });

    suiteTeardown(() => {
        removeTempDir(dir);
    });

    test('doubling the transcript does not more than double the parse', async function () {
        this.timeout(240_000);

        // The profiler's own cost, printed so the budgets below are honest: it
        // must be far smaller than the work being measured.
        const overhead = await measureProbeOverhead();
        console.log(`[perf] profiler + event-loop overhead per phase: ${overhead.toFixed(1)}ms`);

        const smallDir = writeCopilotAgentTranscript(dir, 'session-small', TURNS_SMALL);
        const largeDir = writeCopilotAgentTranscript(dir, 'session-large', TURNS_SMALL * 2);

        // The parse is what the live watcher does on every burst; the fixture is
        // asserted to produce real messages, otherwise this measures nothing.
        let parsedMessages = 0;
        const small = await measurePhase('parse-small', () => {
            for (let i = 0; i < PARSE_ITERATIONS; i++) {
                parsedMessages = parseCopilotAgentSession(smallDir).session.messages.length;
            }
        }, { profileDir: PROFILE_DIR, ownerOf });

        const large = await measurePhase('parse-large', () => {
            for (let i = 0; i < PARSE_ITERATIONS; i++) {
                parsedMessages = parseCopilotAgentSession(largeDir).session.messages.length;
            }
        }, { profileDir: PROFILE_DIR, ownerOf });

        report(small);
        report(large);

        assert.ok(parsedMessages >= TURNS_SMALL * 2,
            `the fixture must parse into a conversation, got ${parsedMessages} messages`);
        assertHealthy(small);
        assertHealthy(large);
        assertScaling('parse', small, large);
    });
});

// ── 2. Panel refresh: the workspace-scoped event query ────────────────────

/** Rows the section renders — `MAX_COMMANDS_PER_QUERY` / `MAX_TOOL_CALLS_PER_QUERY`. */
const SECTION_BUDGET = 2000;

/** The workspace the panels are scoped to, and the neighbour polluting the store. */
const IN_SCOPE_ROOT = 'c:\\src\\selling';
const OTHER_ROOT = 'c:\\src\\chatwizard';

/** Chats in the active workspace; the noise store doubles only the *other* one. */
const IN_SCOPE_SESSIONS = 40;
const NOISE_SESSIONS = 200;

/**
 * Refreshes per measured phase. One refresh of one section is a few
 * milliseconds — too few profiler samples to reason about — so the phase
 * repeats it, exactly as a burst of debounced refreshes does in the real host.
 */
const SCOPED_QUERY_ITERATIONS = 5;

/**
 * Seed a store: the active workspace's chats, plus `noise` chats from another.
 *
 * The noise is deliberately *newer* than the in-scope rows, which is the case
 * that exposed the field bug: a newest-first page has to walk past every other
 * repository's rows before it finds enough of the active workspace's.
 */
function seedStore(service: LogService, noise: number): void {
    for (let i = 0; i < IN_SCOPE_SESSIONS; i++) {
        service.ingestSession(makeSession(`in${i}`, IN_SCOPE_ROOT, 3, i * 1000));
    }
    for (let i = 0; i < noise; i++) {
        service.ingestSession(makeSession(`out${i}`, OTHER_ROOT, 3, 100 * 24 * 3600 * 1000 + i * 1000));
    }
}

/** One panel refresh of one section, exactly as the providers issue it. */
function scopedQuery(service: LogService): { returned: number; capped: boolean } {
    const result = queryScopedEvents(service, {
        filter: { types: ['command', 'toolCall'], order: 'desc' },
        filters: { workspacePaths: [IN_SCOPE_ROOT] },
        limit: SECTION_BUDGET,
    });
    return { returned: result.events.length, capped: result.capped };
}

perfSuite('E2E perf: the scoped event query does not pay for other workspaces', () => {
    let dir = '';
    let service: LogService | undefined;

    setup(function (): void {
        this.timeout(240_000);
        dir = makeTempDir('perf-logs');
        service = new LogService(dir);
    });

    teardown(() => {
        service?.store.close();
        service = undefined;
        removeTempDir(dir);
    });

    test('the section is not charged for rows it throws away', function () {
        this.timeout(240_000);
        assert.ok(service, 'store must be open');
        seedStore(service, NOISE_SESSIONS);

        // Deterministic, timing-free: record the page the query asks the store for.
        const requested: Array<number | undefined> = [];
        const recording = {
            getEvents: (filter?: LogEventFilter) => {
                requested.push(filter?.limit);
                return service!.getEvents(filter);
            },
        };

        queryScopedEvents(recording, {
            filter: { types: ['command'] },
            filters: { workspacePaths: [IN_SCOPE_ROOT] },
            limit: SECTION_BUDGET,
        });

        assert.deepStrictEqual(
            requested,
            [SECTION_BUDGET],
            `over-fetch: the section renders at most ${SECTION_BUDGET} rows but asked the store ` +
            `for ${requested.join(', ')}. \`getEvents\` hydrates (JSON-parses) every row of the ` +
            'page before `queryScopedEvents` applies `accept` / `matchesLogFilters`, so the excess ' +
            'is waste on the extension-host thread. Fix: pass `pageSize: limit` in ' +
            '`queryScopedEvents` (or hydrate after filtering).',
        );
    });

    test('doubling other workspaces does not double the refresh query', async function () {
        this.timeout(240_000);
        assert.ok(service, 'store must be open');
        seedStore(service, NOISE_SESSIONS);

        const sanity = scopedQuery(service);
        assert.ok(sanity.returned > 0, 'the scope must match the seeded rows, or this proves nothing');

        const small = await measurePhase('scoped-200-noise', () => {
            for (let i = 0; i < SCOPED_QUERY_ITERATIONS; i++) { scopedQuery(service!); }
        }, { profileDir: PROFILE_DIR, ownerOf });

        // A second store: same in-scope rows, twice the unrelated rows.
        const largeDir = makeTempDir('perf-logs-large');
        const largeService = new LogService(largeDir);
        try {
            seedStore(largeService, NOISE_SESSIONS * 2);
            const large = await measurePhase('scoped-400-noise', () => {
                for (let i = 0; i < SCOPED_QUERY_ITERATIONS; i++) { scopedQuery(largeService); }
            }, { profileDir: PROFILE_DIR, ownerOf });

            report(small);
            report(large);
            assertHealthy(small);
            assertHealthy(large);
            assertScaling('scoped query', small, large);
        } finally {
            largeService.store.close();
            removeTempDir(largeDir);
        }
    });
});
// ── 3. Cache writes: a batch of chats ─────────────────────────────────────

/** Chats in the small batch; the large one is exactly twice that. */
const CACHE_SMALL = 60;
const CACHE_TURNS = 4;

/**
 * Upsert `sessionCount` chats into a fresh cache and measure the write.
 *
 * This is the `_upsertSessionRaw` path from the field profile: delete the
 * session's messages/code blocks, re-insert them, then rebuild its FTS rows.
 */
async function measureCacheUpsert(label: string, sessionCount: number): Promise<PerfProbeSample> {
    const dir = makeTempDir('perf-cache');
    const integration = new CacheIntegration(dir);
    try {
        const sessions = Array.from(
            { length: sessionCount },
            (_, i) => makeSession(`c${i}`, IN_SCOPE_ROOT, CACHE_TURNS, i * 1000),
        );
        const sample = await measurePhase(label, () => {
            integration.cacheManager.upsertSessions(sessions);
        }, { profileDir: PROFILE_DIR, ownerOf });

        // A write that silently stored nothing would time beautifully.
        const stored = integration.cacheManager.getSession('c0');
        assert.strictEqual(stored?.messages.length, CACHE_TURNS * 2,
            `the cache must hold the written conversation, got ${stored?.messages.length ?? 0} messages`);
        return sample;
    } finally {
        integration.dispose();
        removeTempDir(dir);
    }
}

perfSuite('E2E perf: caching a batch of chats stays linear', () => {
    test('doubling the batch does not more than double the write', async function () {
        this.timeout(240_000);

        const small = await measureCacheUpsert('cache-60', CACHE_SMALL);
        const large = await measureCacheUpsert('cache-120', CACHE_SMALL * 2);

        report(small);
        report(large);
        assertHealthy(small);
        assertHealthy(large);
        assertScaling('cache upsert', small, large);
    });
});

// ── 4. Search: find the chat that mentioned X ─────────────────────────────

/** Chats in the small corpus; the large one is exactly twice that. */
const SEARCH_SMALL = 300;
const SEARCH_TURNS = 4;

/**
 * Searches per phase. One search over 300 chats is ~1 ms, so a handful of them
 * would be four profiler samples — too few for a ratio. A hundred keeps the
 * window in the tens of milliseconds.
 */
const SEARCH_ITERATIONS = 100;

/** Build an in-memory index of `count` chats and time the content search. */
async function measureSearch(label: string, count: number): Promise<PerfProbeSample> {
    const index = new SessionIndex();
    index.batchUpsert(Array.from(
        { length: count },
        (_, i) => makeSession(`s${i}`, IN_SCOPE_ROOT, SEARCH_TURNS, i * 1000),
    ));
    assert.strictEqual(index.size, count, 'the whole corpus must be indexed');

    let hits = 0;
    const sample = await measurePhase(label, () => {
        for (let i = 0; i < SEARCH_ITERATIONS; i++) { hits = index.search('needle/s42/').length; }
    }, { profileDir: PROFILE_DIR, ownerOf });

    assert.strictEqual(hits, 1, `search must still find exactly one chat, got ${hits}`);
    return sample;
}

perfSuite('E2E perf: searching chats by content stays linear', () => {
    test('doubling the corpus does not more than double the search', async function () {
        this.timeout(240_000);

        const small = await measureSearch(`search-${SEARCH_SMALL}`, SEARCH_SMALL);
        const large = await measureSearch(`search-${SEARCH_SMALL * 2}`, SEARCH_SMALL * 2);

        report(small);
        report(large);
        assertHealthy(small);
        assertHealthy(large);
        assertScaling('search', small, large);
    });
});

