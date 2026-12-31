/**
 * scripts/instructions-precision.ts
 *
 * Phase 2 deliverable: the precision study and the kill-signal measurement for
 * AI-instruction discovery, reproducible on any machine.
 *
 * Two measurements, deliberately kept apart:
 *
 *   1. **Precision / recall over a labelled corpus.** Every fixture session has a
 *      known answer: a directive the user wrote (a true rule), or a distractor
 *      that must produce nothing (an assistant-only suggestion, a bare
 *      acknowledgement, a question, a pasted README, a blockquote, a removed or
 *      skipped turn, a one-word turn). The prefilter is deterministic, so this
 *      figure is exact and regression-checkable.
 *   2. **Wall clock and peak memory over a large corpus.** Sessions are generated
 *      lazily inside `load()`, so the corpus is *not* resident and the figures
 *      describe the scan (one body at a time) rather than the fixture.
 *
 * The real corpus is not readable from here: the repository's test host runs with
 * a hermetic home, and a developer's chats are personal data. `--corpus <dir>`
 * therefore runs the same scan over a JSON export you point it at, locally, with
 * no model calls:
 *
 *   npx tsx scripts/instructions-precision.ts
 *   npx tsx scripts/instructions-precision.ts --sessions 2000 --messages 60
 *   npx tsx scripts/instructions-precision.ts --corpus C:\tmp\chat-export
 *
 * Nothing here writes a file, calls a model, or imports `vscode`.
 */

import * as fs from 'fs';
import * as path from 'path';

import { runDiscovery } from '../src/instructions/discovery';
import type {
    DiscoverySessionSource,
    ScanSessionSummary,
} from '../src/instructions/discoverySource';
import type { EvidenceType, InstructionRecord } from '../src/instructions/registry';
import { normaliseRuleText } from '../src/instructions/ruleKey';
import type { Message, Session } from '../src/types/index';

// ── Small builders ─────────────────────────────────────────────────────────────

/** A user turn. */
function user(id: string, content: string, extra: Partial<Message> = {}): Message {
    return { id, role: 'user', content, codeBlocks: [], ...extra };
}

/** An assistant turn. */
function assistant(id: string, content: string): Message {
    return { id, role: 'assistant', content, codeBlocks: [] };
}

/** A session carrying the fields the scan reads. */
function session(id: string, messages: Message[], extra: Partial<Session> = {}): Session {
    return {
        id,
        title: `Study session ${id}`,
        source: 'copilot',
        workspaceId: 'workspace',
        messages,
        filePath: `/study/${id}.json`,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-05T00:00:00.000Z',
        ...extra,
    };
}

/** The listing entry for a session (the scan never sees the body first). */
function summaryOf(target: Session): ScanSessionSummary {
    return {
        id: target.id,
        title: target.title,
        createdAt: target.createdAt,
        updatedAt: target.updatedAt,
        source: String(target.source),
        workspacePath: target.workspacePath,
        truncated: target.truncated !== undefined ? true : undefined,
    };
}

// ── The labelled corpus ───────────────────────────────────────────────────────

/** What one produced candidate must look like, beyond its wording. */
interface ExpectedRule {
    /** Verbatim sentence the user wrote — the only text a rule may use. */
    wording: string;
    evidenceType?: EvidenceType;
    evidenceSessions?: number;
    partialEvidence?: boolean;
    requiresConfirmation?: boolean;
}

/**
 * The directives the corpus contains, one per realistic phrasing variant.
 *
 * This list *is* the ground truth: anything the scan returns that is not in it is
 * a false positive, and anything in it the scan misses is a false negative.
 */
const EXPECTED_RULES: readonly ExpectedRule[] = [
    { wording: 'Always run the unit tests before you commit.' },
    { wording: 'Never use `any` in TypeScript code.' },
    { wording: 'From now on, name test files after the module they cover.' },
    { wording: "Don't add comments that restate the code." },
    { wording: 'Prefer small pure functions over long methods.' },
    { wording: 'Use Vitest for new unit tests instead of Mocha.' },
    { wording: 'Stop adding barrel files to new feature folders.' },
    { wording: 'Remember to update the changelog for user-visible changes.' },
    { wording: 'Make sure every new command is covered by a test.' },
    { wording: 'Going forward, keep error messages actionable.' },
    { wording: 'No longer support Node 16 in the build scripts.' },
    { wording: 'I want you to explain trade-offs before writing code.' },
    { wording: 'You must always run the linter before pushing.' },
    { wording: 'Stick to the existing folder structure when adding modules.' },
    { wording: 'I would rather you ask a question than guess.' },
    {
        wording: 'Never commit an API key or a password to the repository.',
        requiresConfirmation: true,
    },
    {
        wording: 'Always run the setup script with curl before building.',
        requiresConfirmation: true,
    },
    {
        wording: 'Always keep the changelog entry short.',
        evidenceType: 'repetition',
        evidenceSessions: 2,
    },
    {
        wording: 'No, always mock only the network layer in tests.',
        evidenceType: 'correction',
    },
    {
        wording: 'Never reorder migration files in the repository.',
        partialEvidence: true,
    },
];

/** Filler that carries no standing preference and must never become a rule. */
const FILLER = [
    'The tests failed with a timeout in the widget module.',
    'Can you check the parser output for this file?',
    'This error appears only on the second run.',
];

/** The positive fixtures: sessions that contain a rule the user wrote. */
function positiveSessions(): Session[] {
    const sessions: Session[] = [];

    EXPECTED_RULES.slice(0, 17).forEach((rule, index) => {
        sessions.push(session(`pos-${index}`, [
            assistant(`pos-${index}-a`, 'Here is what I would do for this task.'),
            user(`pos-${index}-u`, `${FILLER[index % FILLER.length]}\n${rule.wording}`),
        ]));
    });

    // The same wording in two independent sessions: `repetition`, one candidate.
    const repeated = EXPECTED_RULES[17].wording;
    sessions.push(
        session('pos-rep-1', [user('pos-rep-1-u', repeated)]),
        session('pos-rep-2', [user('pos-rep-2-u', `${FILLER[0]}\n${repeated}`)]),
    );

    // The user rejects the assistant's previous suggestion: `correction`.
    sessions.push(session('pos-correction', [
        assistant('pos-correction-a', 'I will add a global mock for every test.'),
        user('pos-correction-u', EXPECTED_RULES[18].wording),
    ]));

    // A transcript the parser only indexed a prefix of: `partialEvidence`.
    sessions.push(session('pos-truncated', [
        user('pos-truncated-u', EXPECTED_RULES[19].wording),
    ], {
        truncated: { limit: 'bytes', kept: 4096, totalBytes: 900000 },
    }));

    return sessions;
}

/** The distractors: sessions that must produce zero candidates. */
function negativeSessions(): Session[] {
    return [
        // (a) An assistant-only suggestion — never a user preference.
        session('neg-assistant', [
            user('neg-assistant-u', 'How should I structure the new parser?'),
            assistant('neg-assistant-a', 'Always add a README to every new folder.'),
        ]),
        // (b) A bare acknowledgement of an assistant suggestion.
        session('neg-ack', [
            assistant('neg-ack-a', 'I suggest we always use a factory here.'),
            user('neg-ack-u', 'ok'),
        ]),
        // (c) A question, not a standing preference.
        session('neg-question', [
            user('neg-question-u', 'Should I always use dependency injection?'),
        ]),
        // (d) Third-party text the user pasted inside a fence.
        session('neg-fence', [
            user('neg-fence-u', 'Here is our README:\n```\nAlways run npm install first.\n```'),
        ]),
        // (e) Third-party text the user quoted.
        session('neg-blockquote', [
            user('neg-blockquote-u', '> Always add a license header to every file.'),
        ]),
        // (f) A turn the user removed from the conversation.
        session('neg-removed', [
            user('neg-removed-u', 'Always use tabs for indentation.', { removed: true }),
        ]),
        // (g) A turn the parser skipped (oversized line).
        session('neg-skipped', [
            user('neg-skipped-u', 'Never delete the migration history.', { skipped: true }),
        ]),
        // (h) Too short to be a rule.
        session('neg-short', [user('neg-short-u', 'Never.')]),
    ];
}

// ── The labelled measurement ──────────────────────────────────────────────────

/** A source over an in-memory set of sessions, counting what the scan retains. */
function memorySource(sessions: readonly Session[]): {
    source: DiscoverySessionSource;
    peak: () => number;
} {
    const bodies = new Map(sessions.map(item => [item.id, item]));
    const summaries = sessions.map(summaryOf);
    let retained = 0;
    let peak = 0;
    return {
        peak: () => peak,
        source: {
            list: () => summaries,
            load: (sessionId: string) => {
                const body = bodies.get(sessionId);
                if (!body) { return undefined; }
                retained += 1;
                peak = Math.max(peak, retained);
                return body;
            },
            release: () => { retained = Math.max(0, retained - 1); },
        },
    };
}

/** The scored result of the labelled corpus. */
interface LabelledResult {
    sessions: number;
    expected: number;
    produced: number;
    truePositives: number;
    falsePositives: InstructionRecord[];
    missed: ExpectedRule[];
    attributeMismatches: string[];
    peakRetainedBodies: number;
}

/** Runs the labelled corpus and scores it against {@link EXPECTED_RULES}. */
async function runLabelledCorpus(): Promise<LabelledResult> {
    const positives = positiveSessions();
    const negatives = negativeSessions();
    const { source } = memorySource([...positives, ...negatives]);

    const result = await runDiscovery({ source, llm: { enabled: false } });

    const byWording = new Map(
        result.candidates.map(candidate => [normaliseRuleText(candidate.wording), candidate]),
    );
    const expectedByWording = new Map(
        EXPECTED_RULES.map(rule => [normaliseRuleText(rule.wording), rule]),
    );

    const falsePositives: InstructionRecord[] = [];
    let truePositives = 0;
    for (const candidate of result.candidates) {
        const expected = expectedByWording.get(normaliseRuleText(candidate.wording));
        if (!expected) { falsePositives.push(candidate); continue; }
        truePositives += 1;
    }

    const missed = EXPECTED_RULES.filter(
        rule => !byWording.has(normaliseRuleText(rule.wording)),
    );

    // Attribute checks: the classification must match the labelled expectation,
    // so a right wording with a wrong endorsement is still reported.
    const attributeMismatches: string[] = [];
    for (const expected of EXPECTED_RULES) {
        const candidate = byWording.get(normaliseRuleText(expected.wording));
        if (!candidate) { continue; }
        if (expected.evidenceType && candidate.confidence.evidenceType !== expected.evidenceType) {
            attributeMismatches.push(
                `"${expected.wording}" evidenceType ${candidate.confidence.evidenceType}`
                + ` (expected ${expected.evidenceType})`,
            );
        }
        if (expected.evidenceSessions !== undefined
            && candidate.evidenceSessions !== expected.evidenceSessions) {
            attributeMismatches.push(
                `"${expected.wording}" evidenceSessions ${candidate.evidenceSessions}`
                + ` (expected ${expected.evidenceSessions})`,
            );
        }
        if (expected.partialEvidence !== undefined
            && (candidate.partialEvidence === true) !== expected.partialEvidence) {
            attributeMismatches.push(
                `"${expected.wording}" partialEvidence ${candidate.partialEvidence === true}`
                + ` (expected ${expected.partialEvidence})`,
            );
        }
        if (expected.requiresConfirmation !== undefined
            && (candidate.requiresExplicitConfirmation === true) !== expected.requiresConfirmation) {
            attributeMismatches.push(
                `"${expected.wording}" requiresExplicitConfirmation `
                + `${candidate.requiresExplicitConfirmation === true}`
                + ` (expected ${expected.requiresConfirmation})`,
            );
        }
    }

    return {
        sessions: positives.length + negatives.length,
        expected: EXPECTED_RULES.length,
        produced: result.candidates.length,
        truePositives,
        falsePositives,
        missed,
        attributeMismatches,
        peakRetainedBodies: result.peakRetainedBodies,
    };
}

// ── The performance measurement ───────────────────────────────────────────────

/** Deterministic PRNG, so two runs generate the same corpus. */
function mulberry32(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** A paragraph of assistant-length prose, built from the PRNG. */
function prose(random: () => number, sentences: number): string {
    const words = [
        'the', 'module', 'parser', 'index', 'cache', 'token', 'window', 'session',
        'widget', 'handler', 'buffer', 'queue', 'event', 'stream', 'test', 'runner',
    ];
    const parts: string[] = [];
    for (let index = 0; index < sentences; index++) {
        const length = 6 + Math.floor(random() * 10);
        const body = Array.from({ length }, () => words[Math.floor(random() * words.length)]);
        parts.push(`${body.join(' ')}.`);
    }
    return parts.join(' ');
}

/** One lazily generated benchmark session. */
function benchmarkSession(index: number, messagesPerSession: number, directiveEvery: number): Session {
    const random = mulberry32(index + 1);
    const messages: Message[] = [];
    const id = `bench-${String(index).padStart(6, '0')}`;
    for (let position = 0; position < messagesPerSession; position += 2) {
        messages.push(user(`${id}-u${position}`, `${prose(random, 1)} ${FILLER[position % FILLER.length]}`));
        messages.push(assistant(`${id}-a${position}`, prose(random, 4)));
    }
    if (index % directiveEvery === 0) {
        messages.splice(1, 0, user(`${id}-rule`, EXPECTED_RULES[index % 17].wording));
    }
    return session(id, messages, { updatedAt: '2026-02-01T00:00:00.000Z' });
}

/**
 * A source that generates one body on demand and forgets it on release.
 *
 * `list()` creates summaries only, so the corpus never becomes resident: what the
 * scan retains is the only thing the memory figure can see.
 */
function lazySource(count: number, messagesPerSession: number, directiveEvery: number): {
    source: DiscoverySessionSource;
    peak: () => number;
} {
    const ids = Array.from({ length: count }, (_, index) => `bench-${String(index).padStart(6, '0')}`);
    const summaries = ids.map(id => ({
        id,
        title: `Benchmark ${id}`,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-02-01T00:00:00.000Z',
        source: 'copilot',
    }));
    let retained = 0;
    let peak = 0;
    return {
        peak: () => peak,
        source: {
            list: () => summaries,
            load: (sessionId: string) => {
                const index = Number.parseInt(sessionId.replace(/^bench-/, ''), 10);
                if (!Number.isInteger(index)) { return undefined; }
                retained += 1;
                peak = Math.max(peak, retained);
                return benchmarkSession(index, messagesPerSession, directiveEvery);
            },
            release: () => { retained = Math.max(0, retained - 1); },
        },
    };
}

/** One performance measurement. */
interface BenchmarkResult {
    sessions: number;
    messagesPerSession: number;
    userTurns: number;
    candidates: number;
    durationMs: number;
    peakRetainedBodies: number;
    rssBeforeMb: number;
    rssPeakMb: number;
}

/** Runs one discovery pass over a lazily generated corpus, sampling RSS. */
async function benchmark(
    sessionCount: number,
    messagesPerSession: number,
    directiveEvery: number,
): Promise<BenchmarkResult> {
    const { source, peak } = lazySource(sessionCount, messagesPerSession, directiveEvery);
    const rssBeforeMb = process.memoryUsage().rss / 1024 / 1024;
    let rssPeakMb = rssBeforeMb;
    const sampler = setInterval(() => {
        rssPeakMb = Math.max(rssPeakMb, process.memoryUsage().rss / 1024 / 1024);
    }, 20);
    const started = performance.now();
    let result: Awaited<ReturnType<typeof runDiscovery>>;
    try {
        result = await runDiscovery({ source, llm: { enabled: false } });
    } finally {
        clearInterval(sampler);
    }
    const durationMs = performance.now() - started;
    rssPeakMb = Math.max(rssPeakMb, process.memoryUsage().rss / 1024 / 1024);
    return {
        sessions: sessionCount,
        messagesPerSession,
        userTurns: result.messagesScanned,
        candidates: result.candidates.length,
        durationMs,
        peakRetainedBodies: Math.max(result.peakRetainedBodies, peak()),
        rssBeforeMb,
        rssPeakMb,
    };
}

// ── A real corpus, when you point it at one ───────────────────────────────────

/** True when a parsed JSON value looks like a session the scan can read. */
function isSessionLike(value: unknown): value is Session {
    if (value === null || typeof value !== 'object') { return false; }
    const record = value as Record<string, unknown>;
    return typeof record['id'] === 'string' && Array.isArray(record['messages']);
}

/**
 * Reads a directory of JSON exports.
 *
 * Accepted shapes per file: one session, an array of sessions, or `{ sessions }`.
 * Invalid entries are counted and skipped, never guessed at.
 */
function readCorpus(dir: string): { sessions: Session[]; files: number; skipped: number } {
    const sessions: Session[] = [];
    let files = 0;
    let skipped = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            const nested = readCorpus(full);
            sessions.push(...nested.sessions);
            files += nested.files;
            skipped += nested.skipped;
            continue;
        }
        if (!entry.name.endsWith('.json')) { continue; }
        files += 1;
        let parsed: unknown;
        try {
            // `\uFEFF` is the BOM Windows PowerShell's `Set-Content -Encoding utf8`
            // writes; `JSON.parse` rejects it, and a whole export would look empty.
            const text = fs.readFileSync(full, 'utf8').replace(/^\uFEFF/, '');
            parsed = JSON.parse(text);
        } catch {
            skipped += 1;
            continue;
        }
        const candidates = Array.isArray(parsed)
            ? parsed
            : (isSessionLike(parsed) ? [parsed] : (parsed as { sessions?: unknown }).sessions);
        if (!Array.isArray(candidates)) { skipped += 1; continue; }
        for (const candidate of candidates) {
            if (isSessionLike(candidate)) { sessions.push(candidate); } else { skipped += 1; }
        }
    }
    return { sessions, files, skipped };
}

// ── Reporting ─────────────────────────────────────────────────────────────────

/** Percentage with one decimal, from a `0..1` ratio. */
function percent(value: number): string {
    return `${(value * 100).toFixed(1)}%`;
}

/** Megabytes with one decimal. */
function mb(value: number): string {
    return `${value.toFixed(1)} MB`;
}

/** Seconds with three decimals. */
function seconds(ms: number): string {
    return `${(ms / 1000).toFixed(3)} s`;
}

/** Median of a list of numbers. */
function median(values: readonly number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 0
        ? (sorted[middle - 1] + sorted[middle]) / 2
        : sorted[middle];
}

/** Prints the labelled measurement and returns true when it is clean. */
function reportLabelled(result: LabelledResult): boolean {
    const precision = result.produced === 0 ? 1 : result.truePositives / result.produced;
    const recall = result.expected === 0 ? 1 : result.truePositives / result.expected;
    const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);

    console.log('── Labelled corpus (heuristics only, no model) ──');
    console.log(`sessions: ${result.sessions} (${EXPECTED_RULES.length} expected rules + distractors)`);
    console.log(`produced: ${result.produced} candidates, ${result.truePositives} true positives`);
    console.log(`precision ${percent(precision)}   recall ${percent(recall)}   f1 ${percent(f1)}`);
    console.log(`peak retained session bodies: ${result.peakRetainedBodies} (contract ≤ 1)`);

    if (result.falsePositives.length > 0) {
        console.log('false positives:');
        for (const candidate of result.falsePositives) {
            console.log(`  - ${candidate.id} ${candidate.wording}`);
        }
    }
    if (result.missed.length > 0) {
        console.log('missed rules:');
        for (const rule of result.missed) { console.log(`  - ${rule.wording}`); }
    }
    if (result.attributeMismatches.length > 0) {
        console.log('attribute mismatches:');
        for (const mismatch of result.attributeMismatches) { console.log(`  - ${mismatch}`); }
    }

    const clean = result.falsePositives.length === 0
        && result.missed.length === 0
        && result.attributeMismatches.length === 0
        && result.peakRetainedBodies <= 1;
    console.log(clean ? 'result: clean' : 'result: REGRESSION');
    console.log('');
    return clean;
}

/** Prints the performance measurements. */
function reportBenchmark(runs: readonly BenchmarkResult[]): void {
    const first = runs[0];
    console.log('── Performance (synthetic corpus, generated lazily) ──');
    console.log(`corpus: ${first.sessions} sessions × ${first.messagesPerSession} messages, `
        + `${first.userTurns} user turns read, ${first.candidates} candidates`);
    console.log(`wall clock: median ${seconds(median(runs.map(run => run.durationMs)))} `
        + `(${runs.map(run => seconds(run.durationMs)).join(', ')})`);
    console.log(`peak retained session bodies: ${Math.max(...runs.map(run => run.peakRetainedBodies))}`);
    console.log(`RSS: baseline ${mb(first.rssBeforeMb)}, `
        + `peak ${mb(Math.max(...runs.map(run => run.rssPeakMb)))}, `
        + `growth ${mb(Math.max(...runs.map(run => run.rssPeakMb)) - first.rssBeforeMb)}`);
    console.log('');
}

// ── Entry point ──────────────────────────────────────────────────────────────

/** Command-line options. */
interface StudyArgs {
    sessions: number;
    messages: number;
    runs: number;
    directiveEvery: number;
    corpus?: string;
    showWording: boolean;
}

/** Reads `--flag value` pairs, rejecting nonsense instead of guessing. */
function parseArgs(argv: readonly string[]): StudyArgs {
    const args: StudyArgs = {
        sessions: 1000,
        messages: 40,
        runs: 3,
        directiveEvery: 7,
        showWording: false,
    };
    for (let index = 0; index < argv.length; index++) {
        const flag = argv[index];
        const value = argv[index + 1];
        switch (flag) {
            case '--sessions':
                args.sessions = Number.parseInt(value, 10) || args.sessions;
                index += 1;
                break;
            case '--messages':
                args.messages = Number.parseInt(value, 10) || args.messages;
                index += 1;
                break;
            case '--runs':
                args.runs = Math.max(1, Number.parseInt(value, 10) || args.runs);
                index += 1;
                break;
            case '--directive-every':
                args.directiveEvery = Math.max(1, Number.parseInt(value, 10) || args.directiveEvery);
                index += 1;
                break;
            case '--corpus':
                args.corpus = value;
                index += 1;
                break;
            case '--show-wording':
                args.showWording = true;
                break;
            default:
                break;
        }
    }
    return args;
}

/** Runs the same scan over a corpus the caller supplies. */
async function runRealCorpus(dir: string, showWording: boolean): Promise<void> {
    if (!fs.existsSync(dir)) {
        console.error(`corpus directory not found: ${dir}`);
        process.exitCode = 1;
        return;
    }
    const loaded = readCorpus(dir);
    if (loaded.sessions.length === 0) {
        console.error(`no readable sessions in ${dir} (${loaded.files} JSON file(s), `
            + `${loaded.skipped} skipped)`);
        process.exitCode = 1;
        return;
    }
    const { source, peak } = memorySource(loaded.sessions);
    const rssBeforeMb = process.memoryUsage().rss / 1024 / 1024;
    const started = performance.now();
    const result = await runDiscovery({ source, llm: { enabled: false } });
    const durationMs = performance.now() - started;

    console.log('── Supplied corpus (local, heuristics only, nothing sent to a model) ──');
    console.log(`files: ${loaded.files} (${loaded.skipped} unreadable entries skipped)`);
    console.log(`sessions: ${result.sessionsScanned} scanned, ${result.sessionsSkipped} skipped, `
        + `${result.sessionsStale.length} stale`);
    console.log(`user turns read: ${result.messagesScanned}`);
    console.log(`candidates: ${result.candidates.length}`);
    console.log(`precedence: ${result.alreadyPresentIds.length} already present`);
    console.log(`confirmation: ${result.requiresConfirmationIds.length} need explicit confirmation`);
    console.log(`wall clock: ${seconds(durationMs)}`);
    console.log(`peak retained session bodies: ${Math.max(result.peakRetainedBodies, peak())}`);
    console.log(`RSS growth: ${mb(process.memoryUsage().rss / 1024 / 1024 - rssBeforeMb)}`);
    if (showWording) {
        console.log('');
        console.log('candidate wording (check each against your own judgement):');
        for (const candidate of result.candidates) {
            console.log(`  - [${candidate.confidence.evidenceType}] ${candidate.wording}`);
        }
    }
    console.log('');
}

/** Runs the study. */
async function main(): Promise<void> {
    const args = parseArgs(process.argv.slice(2));
    console.log('Chat Wizard — instruction discovery precision study');
    console.log('');

    if (args.corpus) {
        await runRealCorpus(args.corpus, args.showWording);
        return;
    }

    const labelled = await runLabelledCorpus();
    const clean = reportLabelled(labelled);

    const runs: BenchmarkResult[] = [];
    for (let run = 0; run < args.runs; run++) {
        runs.push(await benchmark(args.sessions, args.messages, args.directiveEvery));
    }
    reportBenchmark(runs);

    // A precision study that silently degrades is not a study: fail the run.
    if (!clean) { process.exitCode = 1; }
}

void main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
});


