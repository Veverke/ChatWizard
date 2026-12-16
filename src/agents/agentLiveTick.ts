/**
 * src/agents/agentLiveTick.ts
 *
 * The **1 Hz tick** (work plan Phase 9): what a visible dashboard recomputes
 * between refreshes, and nothing else.
 *
 * The budgets this module exists to keep (§3.6):
 *  - a tick starts **no** data read — no `LogService`, no history store, no
 *    details provider, no source collect; the executions come from the snapshot
 *    the grid already renders;
 *  - only cards whose **visible fields** changed are re-rendered, so unchanged
 *    DOM nodes keep their identity (no scroll jumps, no lost focus);
 *  - the open drawer's elapsed text is the only drawer value a tick touches;
 *  - a status transition that would change the mode's aggregates is reported as
 *    `rebuild`, because a patched card with a stale summary strip would be a lie.
 *
 * `cardTickSignature()` is the cheap fingerprint: it hashes the visible values
 * (status, elapsed text, progress, tokens, goal, outcome, chips) **without**
 * building markup, so a 500-card diff is a few hundred string comparisons.
 * `buildAgentTickFrame()` renders a cell only when its signature moved.
 *
 * Pure: no `vscode`, no DOM, no timers, no clock — `now` and the thresholds are
 * parameters.
 */

import { formatDuration, parseInstant } from './agentFormat';
import { AgentCardDensity, renderCardCell } from './agentCardRenderer';
import { AgentStatusThresholds } from './agentStatusClassifier';
import { AgentRegistrySnapshot, summariseByMode } from './agentRegistry';
import {
    AgentConfidence,
    AgentExecution,
    AgentStatus,
    AgentStatusBasis,
    AgentViewMode,
} from './types';

/** `tickMs` default: one recompute per second while the section is visible. */
export const AGENT_TICK_INTERVAL_MS = 1_000;

/** A field-level status change the tick can prove from the persisted row alone. */
export interface AgentStatusTick {
    status: AgentStatus;
    statusBasis: AgentStatusBasis;
    statusConfidence: AgentConfidence;
}

/** One cell that must be replaced, and the markup replacing it. */
export interface AgentCardCellPatch {
    cellId: string;
    html: string;
}

/** The drawer's one live value: the elapsed text of the open execution. */
export interface AgentTickDrawerValue {
    executionId: string;
    elapsed: string;
}

/**
 * What one tick computed.
 *
 * `signatures` is the next diff base (host-side only — it is removed before the
 * payload is posted, because the webview has no use for 500 hashes).
 */
export interface AgentTickFrame {
    mode: AgentViewMode;
    density: AgentCardDensity;
    generation: number;
    signatures: Record<string, string>;
    cards: AgentCardCellPatch[];
    drawer?: AgentTickDrawerValue;
    /** Hash of the frame, so an identical tick is not posted at all. */
    signature: string;
}

/** What the controller should do after a tick. */
export type AgentTickOutcome =
    | { kind: 'idle' }
    | { kind: 'patch'; frame: AgentTickFrame }
    | { kind: 'rebuild' };

/** FNV-1a (32-bit) — a cheap, stable fingerprint; not a security hash. */
export function hashAgentText(value: string): string {
    let hash = 0x811c9dc5;
    for (let index = 0; index < value.length; index++) {
        hash ^= value.charCodeAt(index);
        // `>>> 0` keeps this in uint32 space without BigInt or allocation churn.
        hash = (hash + (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24)) >>> 0;
    }
    return hash.toString(16).padStart(8, '0');
}

/**
 * The visible elapsed value of a card, exactly as the card words it.
 *
 * Live executions read `now − startedAt`; a terminal one reads its recorded
 * duration. Nothing here is rounded beyond the shared `formatDuration`.
 */
export function cardElapsedText(execution: AgentExecution, now: Date): string {
    const started = parseInstant(execution.startedAt);
    if (started === undefined) { return '—'; }
    if (execution.endedAt !== undefined) {
        const ended = parseInstant(execution.endedAt);
        if (ended === undefined) { return '—'; }
        return formatDuration(Math.max(0, ended - started));
    }
    const nowMs = now instanceof Date ? now.getTime() : NaN;
    if (!Number.isFinite(nowMs)) { return '—'; }
    return formatDuration(Math.max(0, nowMs - started));
}


/**
 * The fields a card draws (and the facts its tooltip/accessible name states).
 *
 * Derived values are not repeated: `displayStatus`/`displayOutcome` are
 * functions of the fields below, and the tooltip is a function of the same
 * fields plus the elapsed text. One list, so a new visible field must be added
 * here or the patch will miss it — the boundary test in `agents.refresh.test.ts`
 * fails if a rendered value changes without its signature changing.
 */
export function cardTickSignature(
    execution: AgentExecution,
    mode: AgentViewMode,
    density: AgentCardDensity,
    now: Date,
): string {
    const tokens = execution.tokens;
    const progress = execution.progress;
    const parts = [
        execution.executionId,
        mode,
        density,
        execution.status,
        execution.statusBasis,
        execution.statusConfidence,
        execution.evidenceGrade,
        execution.conversation === true ? 'conversation' : 'run',
        execution.acknowledged === true ? 'acknowledged' : 'open',
        execution.isDemo ? 'demo' : 'real',
        cardElapsedText(execution, now),
        execution.startedAt,
        execution.lastActivityAt ?? '',
        execution.endedAt ?? '',
        execution.goal,
        execution.model ?? '',
        execution.parentSessionId,
        progress?.basis ?? 'unknown',
        progress?.percent === null || progress?.percent === undefined ? '' : String(progress.percent),
        progress?.confidence ?? '',
        tokens.input,
        tokens.output,
        tokens.total,
        tokens.level,
        tokens.estimated ? 'est' : 'exact',
        execution.estimatedCostUsd === undefined ? '' : String(execution.estimatedCostUsd),
        execution.outcome.kind,
        execution.outcome.basis,
        execution.outcome.summary ?? '',
        execution.filesTouched?.length ?? 0,
    ];
    return hashAgentText(parts.join('\u0001'));
}

/** Card id → its visible fingerprint, in grid order. */
export function cardTickSignatures(
    executions: readonly AgentExecution[],
    mode: AgentViewMode,
    density: AgentCardDensity,
    now: Date,
): Record<string, string> {
    const signatures: Record<string, string> = {};
    for (const execution of executions) {
        signatures[execution.executionId] = cardTickSignature(execution, mode, density, now);
    }
    return signatures;
}


export interface AgentTickFrameInput {
    /** The signatures the visible grid was rendered with. */
    previous: Readonly<Record<string, string>>;
    /** Exactly the executions the grid currently shows, in grid order. */
    executions: readonly AgentExecution[];
    mode: AgentViewMode;
    density: AgentCardDensity;
    generation: number;
    now: Date;
    /** `undefined` when the drawer is closed, or when its elapsed value is unchanged. */
    drawer?: AgentTickDrawerValue;
}

/** The parts of a navigation payload that decide what the webview paints. */
export interface AgentPayloadSignatureParts {
    /** `section/sub` — a route change always repaints. */
    route: string;
    navHtml: string;
    mainHtml: string;
    announcement: string;
    /** The reserved `snapshot` slot (or `null`). */
    snapshot: unknown;
}

/**
 * The render-signature guard (Phase 9, the same idea as
 * `sessionWebviewPanel.renderSignature`): an unchanged payload is **not**
 * posted, so a refresh that changed nothing cannot repaint the grid, move the
 * scroll position or steal focus.
 */
export function agentPayloadSignature(parts: AgentPayloadSignatureParts): string {
    return hashAgentText([
        parts.route,
        parts.navHtml,
        parts.mainHtml,
        parts.announcement,
        JSON.stringify(parts.snapshot ?? null),
    ].join('\u0000'));
}


/**
 * Diff the grid against the rendered signatures and render only what moved.
 *
 * Membership never changes here: the caller passes the rendered executions, so a
 * tick can only update values. A changed membership is a rebuild (`renderSection`)
 * and is the caller's decision, not this module's.
 */
export function buildAgentTickFrame(input: AgentTickFrameInput): AgentTickFrame {
    const signatures = cardTickSignatures(input.executions, input.mode, input.density, input.now);
    const cards: AgentCardCellPatch[] = [];
    for (const execution of input.executions) {
        const id = execution.executionId;
        if (input.previous[id] === signatures[id]) { continue; }
        cards.push({
            cellId: id,
            html: renderCardCell(execution, input.density, input.mode, input.now),
        });
    }
    const frame = {
        mode: input.mode,
        density: input.density,
        generation: input.generation,
        signatures,
        cards,
        drawer: input.drawer,
    };
    return {
        ...frame,
        signature: hashAgentText(JSON.stringify({
            mode: frame.mode,
            density: frame.density,
            generation: frame.generation,
            // The clock and the new fingerprints are part of the signature: two
            // frames that patch the same ids with different text are not equal.
            at: input.now instanceof Date ? input.now.getTime() : 0,
            cards: frame.cards.map((card) => `${card.cellId}:${signatures[card.cellId]}`),
            drawer: frame.drawer,
        })),
    };
}

/**
 * A status transition a tick can prove **from the persisted row alone**.
 *
 * Only one rule is time-decodable without the classifier's signals: a run whose
 * status was derived from an in-flight tool and that has been silent past
 * `stuckAfterMinutes` is `stuck` (§10.2 row 5). `running → idle` is deliberately
 * **not** applied: `idle` leaves the Live scope (§10.5 E.1), i.e. it changes
 * membership, and a tick may not add or remove cards.
 */
export function tickLiveStatus(
    execution: AgentExecution,
    now: Date,
    thresholds: AgentStatusThresholds | undefined,
): AgentStatusTick | undefined {
    if (execution.endedAt !== undefined) { return undefined; }
    if (execution.conversation === true) { return undefined; }
    if (execution.status !== 'running' || execution.statusBasis !== 'in-flight-tool') { return undefined; }
    const last = parseInstant(execution.lastActivityAt);
    if (last === undefined) { return undefined; }
    const nowMs = now instanceof Date ? now.getTime() : NaN;
    if (!Number.isFinite(nowMs)) { return undefined; }
    const quietMinutes = (nowMs - Math.min(last, nowMs)) / 60_000;
    const stuckAfter = typeof thresholds?.stuckAfterMinutes === 'number' && Number.isFinite(thresholds.stuckAfterMinutes)
        ? thresholds.stuckAfterMinutes
        : 10;
    if (quietMinutes <= stuckAfter) { return undefined; }
    return {
        status: 'stuck',
        statusBasis: 'in-flight-tool',
        statusConfidence: execution.statusConfidence,
    };
}

/**
 * Apply a tick's status transitions to the published snapshot.
 *
 * Returns a new snapshot with the affected rows replaced and the per-mode
 * aggregates recomputed, so the strip and the cards keep agreeing. Pure: the
 * input is never mutated and nothing is written. The snapshot's `generation`
 * is **unchanged** — a re-derivation of in-memory data is not a new collection,
 * and the drawer's memo must not be invalidated by it.
 */
export function applyLiveStatusUpdates(
    snapshot: AgentRegistrySnapshot,
    updates: ReadonlyMap<string, AgentStatusTick>,
): AgentRegistrySnapshot {
    if (updates.size === 0) { return snapshot; }
    const patch = (execution: AgentExecution): AgentExecution => {
        const next = updates.get(execution.executionId);
        if (!next || execution.status === next.status) { return execution; }
        return {
            ...execution,
            status: next.status,
            statusBasis: next.statusBasis,
            statusConfidence: next.statusConfidence,
        };
    };
    const all = snapshot.all.map(patch);
    return {
        ...snapshot,
        live: snapshot.live.map(patch),
        all,
        summaryByMode: summariseByMode(all),
    };
}
