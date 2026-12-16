/**
 * src/agents/sources/demoAgentSource.ts
 *
 * The deterministic demo source (work plan Phase 3).
 *
 * Real history is thin and uneven — "few completed executions" is the normal
 * case (§Phase 0) — so the Completed view and the density of the Live grid can
 * only be exercised on every machine by a synthetic source. It generates:
 *
 *  - `liveCount` live executions spanning every live status and every token
 *    level (running / waiting-input / stuck / queued / idle),
 *  - `completedCount` terminal executions spanning every outcome
 *    (`succeeded` / `partial` / `failed` / `unknown`), each with a plausible
 *    duration, end time, files touched and result summary,
 *  - **3 text-only conversations** that the same admission rule must reject —
 *    if one ever survives, the source logs it, so the §3.7 exclusion stays
 *    demonstrable instead of merely asserted in a test.
 *
 * Everything is derived through the **real engine** (`buildExecutions`), not
 * hand-written cards: the demo exercises the classifier it is meant to
 * decorate. Records are anchored to the collect clock (or to an explicit
 * `anchor` in tests), so advancing time turns a `running` row into `stuck`.
 *
 * No store, no history, no writes: the demo cannot persist anything (Phase 2
 * guard + §3.7), and `isDemo: true` marks every execution it produces.
 */

import { LogEvent } from '../../logs/types';
import { Message, SessionSource, SessionSummary } from '../../types/index';
import { AgentExecutionInput, buildExecutions } from '../agentExecutionBuilder';
import { emptySourceResult, AgentSource, AgentSourceCollectContext, AgentSourceResult } from './agentSource';

/** Defaults from §5.4 (`chatwizard.agents.demo.*`). */
export const DEFAULT_DEMO_LIVE_COUNT = 27;
export const DEFAULT_DEMO_COMPLETED_COUNT = 12;

/** The exclusion fixtures (§3.7) — three chats that only exchanged text. */
export const DEMO_CONVERSATION_COUNT = 3;

/** The demo dataset is capped like a render set, so a typo cannot hang a refresh. */
export const DEMO_MAX_PER_SCOPE = 500;

/** Every demo id is prefixed, so a demo row can never collide with a real one. */
export const DEMO_ID_PREFIX = 'demo-';

/** Scores of the synthetic records (a fake cohort, not the user's machine). */
const DEMO_WORKSPACE_PATH = 'C:\\ws';

const DEMO_SOURCES: readonly SessionSource[] = ['copilot', 'cline', 'claude'];
const DEMO_MODELS: readonly string[] = ['gpt-4o', 'claude-sonnet-4.5', 'gemini-2.5-pro'];

/** One token set per meter level (green / amber / red), cycled by index. */
const DEMO_TOKENS: ReadonlyArray<{ user: number; assistant: number }> = [
    { user: 2_000, assistant: 1_200 },
    { user: 40_000, assistant: 18_000 },
    { user: 150_000, assistant: 60_000 },
];

type DemoLiveKind = 'running' | 'waiting-input' | 'stuck' | 'queued' | 'idle';
type DemoOutcome = 'succeeded' | 'partial' | 'failed' | 'unknown';

/** Spread of live statuses over the 27 default rows (12 + 4 + 4 + 3 + 4). */
const LIVE_PATTERN: readonly DemoLiveKind[] = [
    ...repeat<DemoLiveKind>('running', 12),
    ...repeat<DemoLiveKind>('waiting-input', 4),
    ...repeat<DemoLiveKind>('stuck', 4),
    ...repeat<DemoLiveKind>('queued', 3),
    ...repeat<DemoLiveKind>('idle', 4),
];

/** Spread of outcomes over the 12 default rows (4 + 3 + 3 + 2). */
const OUTCOME_PATTERN: readonly DemoOutcome[] = [
    ...repeat<DemoOutcome>('succeeded', 4),
    ...repeat<DemoOutcome>('partial', 3),
    ...repeat<DemoOutcome>('failed', 3),
    ...repeat<DemoOutcome>('unknown', 2),
];

function repeat<T>(value: T, count: number): T[] {
    return Array.from({ length: count }, () => value);
}

/** Mulberry32 — tiny, seeded, deterministic; no dependency (§1 rule 5). */
function createPrng(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6D2B79F5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };
}

/** ISO timestamp `minutes` before the anchor. */
function isoBefore(anchorMs: number, minutes: number): string {
    return new Date(anchorMs - Math.round(minutes * 60_000)).toISOString();
}

/** Clamp a configured count into `[0, DEMO_MAX_PER_SCOPE]`. */
function countOf(value: number | undefined, fallback: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) { return fallback; }
    return Math.max(0, Math.min(DEMO_MAX_PER_SCOPE, Math.floor(value)));
}


/* ── Synthetic artifacts ──────────────────────────────────────────────────── */

/** A complete `SessionSummary`, so the engine sees the same shape as production. */
function demoSummary(overrides: Partial<SessionSummary> & {
    id: string;
    title: string;
    source: SessionSource;
    createdAt: string;
    updatedAt: string;
}): SessionSummary {
    return {
        workspaceId: 'ws-demo',
        workspacePath: DEMO_WORKSPACE_PATH,
        model: DEMO_MODELS[0],
        filePath: `${DEMO_WORKSPACE_PATH}\\.demo\\${overrides.id}.jsonl`,
        messageCount: 2,
        userMessageCount: 1,
        assistantMessageCount: 1,
        userTokens: DEMO_TOKENS[0].user,
        assistantTokens: DEMO_TOKENS[0].assistant,
        hasActionBlock: true,
        ...overrides,
    };
}

/** A handful of plausible events, so progress, files and the sparkline are real. */
function demoEvents(rand: () => number, sessionId: string, source: SessionSource, fromMs: number, toMs: number, count: number): LogEvent[] {
    const events: LogEvent[] = [];
    const span = Math.max(toMs - fromMs, 60_000);
    for (let index = 0; index < count; index++) {
        const timestamp = new Date(fromMs + Math.round((span * (index + 1)) / (count + 1))).toISOString();
        const base = { id: `${sessionId}-event-${index}`, timestamp, tool: source, sessionId };
        const roll = rand();
        if (roll < 0.45) {
            events.push({ ...base, type: 'toolCall', toolName: 'read_file', success: true });
        } else if (roll < 0.75) {
            events.push({
                ...base,
                type: 'fileOperation',
                operationType: 'patch',
                filePath: `${DEMO_WORKSPACE_PATH}\\src\\file-${index + 1}.ts`,
            });
        } else {
            events.push({ ...base, type: 'command', commandText: 'npm test', exitCode: 0 });
        }
    }
    return events;
}

/** Token set for the row's meter level (green / amber / red). */
function tokenSet(index: number): { userTokens: number; assistantTokens: number } {
    const set = DEMO_TOKENS[index % DEMO_TOKENS.length];
    return { userTokens: set.user, assistantTokens: set.assistant };
}

/* ── Live rows ────────────────────────────────────────────────────────────── */

function demoLiveInput(rand: () => number, index: number, anchorMs: number): AgentExecutionInput {
    const kind = LIVE_PATTERN[index % LIVE_PATTERN.length];
    const source = DEMO_SOURCES[index % DEMO_SOURCES.length];
    const id = `${DEMO_ID_PREFIX}live-${index + 1}`;
    const title = `Demo ${kind} task ${index + 1}`;
    const identity = { id, title, source, model: DEMO_MODELS[index % DEMO_MODELS.length], ...tokenSet(index) };

    if (kind === 'queued') {
        // Spawned, nothing recorded yet: `updatedAt === createdAt` (§10.2 row 8).
        const at = isoBefore(anchorMs, 3 + Math.floor(rand() * 5));
        return { summary: demoSummary({ ...identity, createdAt: at, updatedAt: at }), isDemo: true };
    }
    if (kind === 'idle') {
        // Unusable timestamps are exactly the low-confidence `idle` row §10.5 E.1 keeps in Live.
        return {
            summary: demoSummary({ ...identity, createdAt: 'not-a-date', updatedAt: 'not-a-date' }),
            isDemo: true,
        };
    }

    const startedMinutesAgo = 10 + Math.floor(rand() * 160);
    const quietMinutesAgo = kind === 'stuck'
        ? 15 + Math.floor(rand() * 30)
        : kind === 'waiting-input'
            ? 2 + Math.floor(rand() * 6)
            : 1 + Math.floor(rand() * 5);
    const createdAt = isoBefore(anchorMs, startedMinutesAgo);
    const updatedAt = isoBefore(anchorMs, quietMinutesAgo);
    const signals: AgentExecutionInput['signals'] = { lastActivityAt: updatedAt };
    if (kind === 'running' || kind === 'stuck') { signals.inFlightTool = true; }
    if (kind === 'waiting-input') { signals.lastNoticeVariant = 'confirmation'; }

    return {
        summary: demoSummary({ ...identity, createdAt, updatedAt }),
        events: demoEvents(rand, id, source, Date.parse(createdAt), Date.parse(updatedAt), 2 + Math.floor(rand() * 4)),
        signals,
        isDemo: true,
    };
}

/* ── Completed rows ───────────────────────────────────────────────────────── */

function demoCompletedInput(rand: () => number, index: number, anchorMs: number): AgentExecutionInput {
    const outcome = OUTCOME_PATTERN[index % OUTCOME_PATTERN.length];
    const source = DEMO_SOURCES[index % DEMO_SOURCES.length];
    const id = `${DEMO_ID_PREFIX}done-${index + 1}`;
    const title = `Demo completed task ${index + 1}`;
    const identity = { id, title, source, model: DEMO_MODELS[index % DEMO_MODELS.length], ...tokenSet(index) };

    const durationMinutes = 5 + Math.floor(rand() * 120);
    // `unknown` ends by inactivity past the activity window (§10.5 E.2 last resort).
    const quietMinutesAgo = outcome === 'unknown' ? 130 + Math.floor(rand() * 60) : 10 + Math.floor(rand() * 60);
    const createdAt = isoBefore(anchorMs, quietMinutesAgo + durationMinutes);
    const updatedAt = isoBefore(anchorMs, quietMinutesAgo);

    const signals: AgentExecutionInput['signals'] = { lastActivityAt: updatedAt };
    if (outcome === 'succeeded') {
        signals.concluded = true;
        signals.terminalRecord = 'success';
    } else if (outcome === 'partial') {
        signals.concluded = true;
    } else if (outcome === 'failed') {
        signals.lastActivityIsError = true;
        signals.errorEvidence = 'notice';
    } else {
        signals.concluded = false;
    }

    return {
        summary: demoSummary({ ...identity, createdAt, updatedAt }),
        events: demoEvents(rand, id, source, Date.parse(createdAt), Date.parse(updatedAt), 2 + Math.floor(rand() * 4)),
        signals,
        isDemo: true,
        // A historical failure the user has already seen: still in Completed, not in Live.
        acknowledged: outcome === 'failed',
    };
}

/* ── Conversations (the exclusion fixtures) ───────────────────────────────── */

/** A text-only message pair — prose and nothing else. */
function textOnlyMessages(sessionId: string, timestamp: string): Message[] {
    return [
        {
            id: `${sessionId}-user`,
            role: 'user',
            content: 'What does this repository do?',
            codeBlocks: [],
            timestamp,
        },
        {
            id: `${sessionId}-assistant`,
            role: 'assistant',
            content: 'It reads chat artifacts written by other tools.',
            codeBlocks: [],
            timestamp,
            blocks: [{ kind: 'text', text: 'It reads chat artifacts written by other tools.' }],
        },
    ];
}

/**
 * The three conversations the admission rule must reject (§3.7).
 *
 * They are `chat`-class sources with `hasActionBlock: false`, so `admit()`
 * returns `conversation` and the builder never produces a card. Exported so a
 * test can prove the exclusion, and used by the source itself as a live
 * self-check (if one is ever admitted, a regression is logged).
 */
export function demoConversationInputs(anchor: Date): AgentExecutionInput[] {
    const inputs: AgentExecutionInput[] = [];
    for (let index = 0; index < DEMO_CONVERSATION_COUNT; index++) {
        const id = `${DEMO_ID_PREFIX}conversation-${index + 1}`;
        const at = isoBefore(anchor.getTime(), 10 + index * 5);
        inputs.push({
            summary: demoSummary({
                id,
                title: `Demo conversation ${index + 1}`,
                source: 'cursor',
                createdAt: at,
                updatedAt: at,
                model: undefined,
                hasActionBlock: false,
            }),
            messages: textOnlyMessages(id, at),
            isDemo: true,
        });
    }
    return inputs;
}

/* ── The source ───────────────────────────────────────────────────────────── */

/** `chatwizard.agents.demo.*`, read at collect time so a toggle needs no reload. */
export interface DemoAgentSourceConfig {
    enabled: boolean;
    liveCount: number;
    completedCount: number;
}

export interface DemoAgentSourceOptions {
    getConfig: () => DemoAgentSourceConfig;
    /** The classifier's clock (defaults to `new Date()`). */
    now?: () => Date;
    /** When the synthetic records were "written"; tests pin it to watch time advance. */
    anchor?: () => Date;
    /** PRNG seed; defaults to a fixed value, so the same settings yield the same data. */
    seed?: number;
    log?: (line: string) => void;
}

/** Deterministic synthetic executions for both scopes; never persisted. */
export class DemoAgentSource implements AgentSource {
    readonly id = 'demo';

    private readonly _options: DemoAgentSourceOptions;
    private readonly _seed: number;
    private _conversationLeakReported = false;

    constructor(options: DemoAgentSourceOptions) {
        this._options = options;
        this._seed = Number.isFinite(options.seed) ? (options.seed as number) : 0x5EED_1234;
    }

    collect(context: AgentSourceCollectContext): AgentSourceResult {
        const config = this._options.getConfig();
        if (!config.enabled) { return emptySourceResult(); }

        const now = context.now ?? this._options.now?.() ?? new Date();
        const anchor = this._options.anchor?.() ?? now;
        const anchorMs = anchor.getTime();
        const rand = createPrng(this._seed);

        this._assertConversationsStayOut(context, anchor);

        const liveInputs: AgentExecutionInput[] = [];
        for (let index = 0; index < countOf(config.liveCount, DEFAULT_DEMO_LIVE_COUNT); index++) {
            liveInputs.push(demoLiveInput(rand, index, anchorMs));
        }
        const completedInputs: AgentExecutionInput[] = [];
        for (let index = 0; index < countOf(config.completedCount, DEFAULT_DEMO_COMPLETED_COUNT); index++) {
            completedInputs.push(demoCompletedInput(rand, index, anchorMs));
        }
        return {
            live: buildExecutions(liveInputs, context),
            completed: buildExecutions(completedInputs, context),
            // The three fixtures the rule rejects, built as **conversations** so
            // the "Include conversations" toggle (Phase 7) has something to show
            // on any machine — and flagged so they are never counted as runs.
            conversations: buildExecutions(
                demoConversationInputs(anchor).map((input) => ({ ...input, conversation: true })),
                context,
            ),
            // …and counted for the Live empty state's explanation.
            excludedConversations: DEMO_CONVERSATION_COUNT,
        };
    }

    /**
     * The §3.7 exclusion is demonstrable on any machine, not just in a test:
     * the source runs its own conversation fixtures through the real admission
     * path and reports the day one of them becomes a card.
     */
    private _assertConversationsStayOut(context: AgentSourceCollectContext, anchor: Date): void {
        try {
            const admitted = buildExecutions(demoConversationInputs(anchor), context);
            if (admitted.length > 0 && !this._conversationLeakReported) {
                this._conversationLeakReported = true;
                this._options.log?.(
                    `[agents] demo: ${admitted.length} text-only conversation(s) were admitted — the §3.7 rule regressed`
                );
            }
        } catch {
            // The self-check must never be the reason a refresh fails.
        }
    }
}
