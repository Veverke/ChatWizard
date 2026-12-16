/**
 * src/agents/agentFormat.ts
 *
 * The helpers the card, the details model and the drawer **share** (work plan
 * Phase 8, "Renderer split, helpers shared: `agentDetailsRenderer` and
 * `agentCardRenderer` share escaping/format helpers; neither imports the
 * other").
 *
 * Two kinds of helper live here, both pure:
 *  - formatting (`7m`, `1,234`, `72%`, `14:32`) — deterministic, no locale, no
 *    `Intl`, no clock: the instant is always a parameter;
 *  - the **honesty wording** (`GRADE_NOTE`, `displayStatus`, `displayOutcome`
 *    and the basis/confidence sentences), so the card, the drawer and the
 *    details model can never disagree about what a row may claim (§3.7,
 *    Appendix G.6).
 *
 * `agentCardRenderer` re-exports everything that was part of its public surface
 * before Phase 8, so existing callers and tests keep working.
 *
 * Pure: no `vscode`, no DOM.
 */

import { AgentStatusEncoding, statusEncoding } from './agentStatusEncoding';
import {
    AgentExecution,
    AgentOutcome,
    AgentOutcomeBasis,
    AgentProgressBasis,
    AgentStatusBasis,
    AgentTokenUsage,
} from './types';

const MONTHS: readonly string[] = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function pad2(value: number): string {
    return value < 10 ? `0${value}` : String(value);
}

/** Parse an ISO instant, tolerating garbage (`undefined` when unusable). */
export function parseInstant(value: string | undefined): number | undefined {
    if (typeof value !== 'string' || value.length === 0) { return undefined; }
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
}

/** `7m`, `1h 04m`, `2d`, `45s` — never a negative duration (clock skew, §10.3). */
export function formatDuration(ms: number): string {
    if (!Number.isFinite(ms) || ms <= 0) { return '0s'; }
    const totalSeconds = Math.floor(ms / 1000);
    if (totalSeconds < 60) { return `${totalSeconds}s`; }
    const totalMinutes = Math.floor(totalSeconds / 60);
    if (totalMinutes < 60) { return `${totalMinutes}m`; }
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (hours < 24) { return minutes === 0 ? `${hours}h` : `${hours}h ${pad2(minutes)}m`; }
    const days = Math.floor(hours / 24);
    const restHours = hours % 24;
    return restHours === 0 ? `${days}d` : `${days}d ${restHours}h`;
}

/** `1234` → `1,234`. Exact numbers on the card; no rounded-away values. */
export function formatTokenCount(value: number): string {
    if (!Number.isFinite(value) || value <= 0) { return '0'; }
    return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** `0.4237` → `$0.42`. One definition, so the card and the drawer always agree. */
export function formatCostUsd(value: number | undefined): string | undefined {
    if (value === undefined || !Number.isFinite(value) || value < 0) { return undefined; }
    return `$${value.toFixed(2)}`;
}

/** `14:32` (local time) — the full ISO instant stays in the tooltip. */
export function formatClock(iso: string | undefined): string | undefined {
    const ms = parseInstant(iso);
    if (ms === undefined) { return undefined; }
    const at = new Date(ms);
    return `${pad2(at.getHours())}:${pad2(at.getMinutes())}`;
}

/** `12 Dec 14:32` (local time) — the wider tiers show the day as well. */
export function formatDateClock(iso: string | undefined): string | undefined {
    const ms = parseInstant(iso);
    if (ms === undefined) { return undefined; }
    const at = new Date(ms);
    return `${at.getDate()} ${MONTHS[at.getMonth()]} ${formatClock(iso)}`;
}

/** `0` → `0%`, `72.4` → `72%`; `null` stays `null` (never a fake 0 %, §10.3). */
export function formatPercent(percent: number | null | undefined): string | undefined {
    if (percent === null || percent === undefined || !Number.isFinite(percent)) { return undefined; }
    return `${Math.min(100, Math.max(0, Math.round(percent)))}%`;
}

/** `3 files` / `1 file` — the ledger wording the card and the drawer share. */
export function cardinality(count: number, singular: string, plural: string): string {
    return `${count} ${count === 1 ? singular : plural}`;
}

/* ── Honesty: what a card or a drawer may claim ───────────────────────────── */

/** How each basis is worded in a tooltip, a card or the drawer (one table). */
export const STATUS_BASIS_LABELS: Readonly<Record<AgentStatusBasis, string>> = {
    'activity-recency': 'activity recency',
    'in-flight-tool': 'in-flight tool',
    'planner-step': 'planner step',
    notice: 'notice',
    demo: 'demo data',
};

export const OUTCOME_BASIS_LABELS: Readonly<Record<AgentOutcomeBasis, string>> = {
    'terminal-record': 'terminal record',
    'final-message': 'final message',
    'tool-error': 'tool error',
    heuristic: 'heuristic',
    none: 'no evidence',
};

export const PROGRESS_BASIS_LABELS: Readonly<Record<AgentProgressBasis, string>> = {
    'native-planner': 'native planner',
    'native-todo': 'native todo',
    'phase-heuristic': 'phase heuristic',
    unknown: 'unknown basis',
};

/** What the grade may claim, spelled out wherever the UI says it (§3.7). */
export const GRADE_NOTE: Readonly<Record<AgentExecution['evidenceGrade'], string>> = {
    observed: 'observed',
    reconstructed: 'reconstructed from the session record',
    inferred: 'inferred from a mention',
};

/** True when the artifact was pieced together rather than recorded (§3.7). */
export function isReconstructed(execution: AgentExecution): boolean {
    return execution.evidenceGrade !== 'observed';
}

/**
 * The status as the UI is allowed to word it.
 *
 * `reconstructed` → the `running` claim is refused: "Recently active", with the
 * hollow ring the low-confidence treatment already carries (no new badge).
 */
export function displayStatus(execution: AgentExecution): AgentStatusEncoding {
    const visual = statusEncoding(execution.status);
    if (isReconstructed(execution) && execution.status === 'running') {
        return { ...visual, label: 'Recently active' };
    }
    return visual;
}

/**
 * The outcome the UI may show: never stronger than `unknown` while the
 * execution is open, and never stronger than `unknown` for a `reconstructed`
 * execution without a provider-recorded terminal verdict (§3.7).
 */
export function displayOutcome(execution: AgentExecution): AgentOutcome {
    const outcome = execution.outcome;
    if (outcome.kind === 'unknown') { return outcome; }
    if (execution.endedAt === undefined) {
        return { kind: 'unknown', basis: 'none', confidence: 'low' };
    }
    if (isReconstructed(execution) && outcome.basis !== 'terminal-record') {
        return { kind: 'unknown', basis: 'none', confidence: 'low' };
    }
    return outcome;
}

/** `Running (in-flight tool, high confidence)` — the status sentence. */
export function statusSummary(execution: AgentExecution): string {
    const status = displayStatus(execution);
    const basis = STATUS_BASIS_LABELS[execution.statusBasis] ?? 'unknown basis';
    return `${status.label} (${basis}, ${execution.statusConfidence} confidence)`;
}

/** `Partial (final message, low confidence)` — the outcome sentence. */
export function outcomeSummary(execution: AgentExecution): string {
    const outcome = displayOutcome(execution);
    const visual = outcomeEncodingLabel(outcome.kind);
    const basis = OUTCOME_BASIS_LABELS[outcome.basis] ?? 'no evidence';
    return `${visual} (${basis}, ${outcome.confidence} confidence)`;
}

/** `~72% (phase heuristic, low confidence)` — progress never hides its basis. */
export function progressSummary(execution: AgentExecution): string {
    const percent = formatPercent(execution.progress?.percent ?? null);
    if (percent === undefined) { return 'progress unknown'; }
    const heuristic = execution.progress.basis === 'phase-heuristic';
    const basis = PROGRESS_BASIS_LABELS[execution.progress.basis] ?? 'unknown basis';
    return `${heuristic ? '~' : ''}${percent} (${basis}, ${execution.progress.confidence} confidence)`;
}

/** `est. 2,000 tokens · est. $0.42` — exact counts, labelled estimates. */
export function tokensSummary(tokens: AgentTokenUsage, estimatedCostUsd?: number): string {
    const estimated = tokens.estimated ? 'est. ' : '';
    const cost = estimatedCostUsd !== undefined ? ` · est. $${estimatedCostUsd.toFixed(2)}` : '';
    return `${estimated}${formatTokenCount(tokens.total)} tokens${cost}`;
}

/** The encoding label for an outcome kind — re-exported to avoid a renderer import. */
function outcomeEncodingLabel(kind: AgentOutcome['kind']): string {
    switch (kind) {
        case 'succeeded': return 'Succeeded';
        case 'failed': return 'Failed';
        case 'partial': return 'Partial';
        default: return 'Unknown';
    }
}
