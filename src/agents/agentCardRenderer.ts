/**
 * src/agents/agentCardRenderer.ts
 *
 * **One** card component with two emphases (work plan Phase 5, Appendix F).
 *
 * Live emphasis:      status ring · progress arc · elapsed · activity sparkline · token meter · goal
 * Completed emphasis: outcome badge · duration · end time · token meter · goal · result excerpt · files chip
 *
 * The card is a data-driven list of fields, not two bespoke implementations:
 * `emphasisFor()` decides which documented fields a mode renders, and the
 * density tier decides which of those survive as the cell shrinks. Nothing here
 * reads a clock, a store or `vscode` — `now` is a parameter, so every string is
 * reproducible in a plain Node test.
 *
 * Honesty rules carried by the markup (Phase 5 gate):
 *  - a `reconstructed` execution never renders `running` — it reads
 *    "recently active" and keeps a hollow ring (`~`/hatch marks heuristic progress);
 *  - an outcome is never stronger than `unknown` without a terminal record;
 *  - the evidence grade is stated in the tooltip and the accessible name;
 *  - `inferred` delegations are never rendered as cards at all (the sources do
 *    not admit them; `admit()` is the only gate — §3.7).
 *
 * Phase 6 moved the two presentation tables to `agentStatusEncoding.ts` /
 * `agentOutcomeEncoding.ts` (re-exported below for callers of this module), so
 * the card, the summary strip and the legend share one definition. Phase 8 adds
 * the clickable regions on the already-emitted `data-region` / `data-shape`
 * markers without touching this file's structure.
 */

import { escapeHtml } from '../views/sessionRenderer';
import { AGENT_OUTCOME_ENCODINGS, AgentOutcomeEncoding } from './agentOutcomeEncoding';
import { AGENT_STATUS_ENCODINGS, AgentStatusEncoding } from './agentStatusEncoding';
import {
    AgentExecution,
    AgentOutcome,
    AgentOutcomeBasis,
    AgentOutcomeKind,
    AgentProgressBasis,
    AgentStatus,
    AgentStatusBasis,
    AgentTokenLevel,
    AgentViewMode,
} from './types';

/* ── Density tiers (Appendix F) ───────────────────────────────────────────── */

export type AgentCardDensity = 'xl' | 'l' | 'm' | 's';

/** Widest first — the order Appendix F's table uses. */
export const AGENT_CARD_DENSITIES: readonly AgentCardDensity[] = ['xl', 'l', 'm', 's'];

/** What a first paint (before the `ResizeObserver` reports) uses. */
export const DEFAULT_AGENT_CARD_DENSITY: AgentCardDensity = 'l';

/** `chatwizard.agents.maxCards` default (§3.6 render cap). */
export const DEFAULT_AGENT_MAX_CARDS = 500;

export function isAgentCardDensity(value: unknown): value is AgentCardDensity {
    return typeof value === 'string' && (AGENT_CARD_DENSITIES as readonly string[]).includes(value);
}

/**
 * Card width → tier: `xl ≥220` · `l 180–219` · `m 140–179` · `s <140`.
 * One function, so the webview script and the tests can never disagree about a
 * boundary (the script mirrors this shape in `workspaceShellRenderer`).
 */
export function densityForWidth(widthPx: number): AgentCardDensity {
    if (!Number.isFinite(widthPx)) { return DEFAULT_AGENT_CARD_DENSITY; }
    if (widthPx >= 220) { return 'xl'; }
    if (widthPx >= 180) { return 'l'; }
    if (widthPx >= 140) { return 'm'; }
    return 's';
}

/* ── Status & outcome presentation (one definition) ───────────────────────── */

/**
 * The card does **not** own a presentation table: Phase 6 moved the single
 * definition to `agentStatusEncoding.ts` / `agentOutcomeEncoding.ts`, so the
 * card, the summary strip and the legend cannot drift apart (Appendix F
 * "Palette — one definition only"). Re-exported here because the card's public
 * surface is what Phase 5 callers already import.
 */
export {
    AGENT_STATUS_ENCODINGS as AGENT_STATUS_VISUALS,
    AgentStatusEncoding as AgentStatusVisual,
} from './agentStatusEncoding';
export {
    AGENT_OUTCOME_ENCODINGS as AGENT_OUTCOME_VISUALS,
    AgentOutcomeEncoding as AgentOutcomeVisual,
} from './agentOutcomeEncoding';


const STATUS_BASIS_LABELS: Readonly<Record<AgentStatusBasis, string>> = {
    'activity-recency': 'activity recency',
    'in-flight-tool': 'in-flight tool',
    'planner-step': 'planner step',
    notice: 'notice',
    demo: 'demo data',
};

const OUTCOME_BASIS_LABELS: Readonly<Record<AgentOutcomeBasis, string>> = {
    'terminal-record': 'terminal record',
    'final-message': 'final message',
    'tool-error': 'tool error',
    heuristic: 'heuristic',
    none: 'no evidence',
};

const PROGRESS_BASIS_LABELS: Readonly<Record<AgentProgressBasis, string>> = {
    'native-planner': 'native planner',
    'native-todo': 'native todo',
    'phase-heuristic': 'phase heuristic',
    unknown: 'unknown basis',
};

/** What the grade may claim, spelled out wherever the card says it (§3.7). */
export const GRADE_NOTE: Readonly<Record<AgentExecution['evidenceGrade'], string>> = {
    observed: 'observed',
    reconstructed: 'reconstructed from the session record',
    inferred: 'inferred from a mention',
};


/* ── Honesty: what a card may claim ───────────────────────────────────────── */

/** True when the artifact was pieced together rather than recorded (§3.7). */
export function isReconstructed(execution: AgentExecution): boolean {
    return execution.evidenceGrade !== 'observed';
}

/**
 * The status as the card is allowed to word it.
 *
 * `reconstructed` → the `running` claim is refused: "Recently active", with the
 * hollow ring the low-confidence treatment already carries (no new badge).
 */
export function displayStatus(execution: AgentExecution): AgentStatusEncoding {
    const visual = AGENT_STATUS_ENCODINGS[execution.status] ?? AGENT_STATUS_ENCODINGS.idle;
    if (isReconstructed(execution) && execution.status === 'running') {
        return { ...visual, label: 'Recently active' };
    }
    return visual;
}

/**
 * The outcome the card may show: never stronger than `unknown` while the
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

/* ── Formatting (deterministic, no locale) ────────────────────────────────── */

const MONTHS: readonly string[] = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function pad2(value: number): string {
    return value < 10 ? `0${value}` : String(value);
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

/** `0.4237` → `$0.42`. One definition, so the card and the strip always agree. */
export function formatCostUsd(value: number | undefined): string | undefined {
    if (value === undefined || !Number.isFinite(value) || value < 0) { return undefined; }
    return `$${value.toFixed(2)}`;
}

function parseInstant(value: string | undefined): number | undefined {
    if (typeof value !== 'string' || value.length === 0) { return undefined; }
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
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

/* ── Emphasis & density field lists (the one place they are decided) ──────── */

/** Which emphasis a mode gives an execution (`all` decides per execution). */
export type AgentCardEmphasis = 'live' | 'completed';

export function emphasisFor(execution: AgentExecution, mode: AgentViewMode): AgentCardEmphasis {
    if (mode === 'live') { return 'live'; }
    if (mode === 'completed') { return 'completed'; }
    // `all` shows both kinds in one grid: terminal work reads as Completed and
    // open work reads as Live, so the two are distinguishable at a glance.
    return execution.endedAt === undefined ? 'live' : 'completed';
}

/** A field's survival per density tier — the Appendix F tables as data. */
export interface AgentCardFieldSet {
    /** `2` / `1` clamped goal lines; `0` drops the goal (tooltip only). */
    goalLines: 0 | 1 | 2;
    showTokenNumber: boolean;
    showSparkline: boolean;
    showEndDate: boolean;
    showEndTime: boolean;
    showResultExcerpt: boolean;
    showFilesChip: boolean;
}

/** Live: status → progress → elapsed → tokens → goal (Appendix F). */
export function liveFieldSet(density: AgentCardDensity): AgentCardFieldSet {
    return {
        goalLines: density === 'xl' || density === 'l' ? 2 : density === 'm' ? 1 : 0,
        showTokenNumber: density === 'xl' || density === 'l',
        showSparkline: density !== 's',
        showEndDate: false,
        showEndTime: false,
        showResultExcerpt: false,
        showFilesChip: false,
    };
}

/** Completed: outcome → duration → end time → tokens → goal → excerpt → files. */
export function completedFieldSet(density: AgentCardDensity): AgentCardFieldSet {
    return {
        goalLines: density === 'xl' || density === 'l' ? 2 : density === 'm' ? 1 : 0,
        showTokenNumber: density === 'xl' || density === 'l',
        showSparkline: false,
        showEndDate: density === 'xl' || density === 'l',
        showEndTime: density !== 's',
        showResultExcerpt: density === 'xl' || density === 'l',
        showFilesChip: density === 'xl' || density === 'l',
    };
}

export function fieldSetFor(emphasis: AgentCardEmphasis, density: AgentCardDensity): AgentCardFieldSet {
    return emphasis === 'live' ? liveFieldSet(density) : completedFieldSet(density);
}

/* ── Small render helpers ─────────────────────────────────────────────────── */

/** One `data-` value, escaped. Never interpolate user text without this. */
function attribute(value: string): string {
    return escapeHtml(value);
}

function cardinality(count: number, singular: string, plural: string): string {
    return `${count} ${count === 1 ? singular : plural}`;
}

/** Percent for display; `null` stays `null` (never a fake 0 %). */
function percentText(percent: number | null): string | undefined {
    if (percent === null || !Number.isFinite(percent)) { return undefined; }
    return `${Math.min(100, Math.max(0, Math.round(percent)))}%`;
}

/** A live execution's elapsed time, or `undefined` when the start is unusable. */
function elapsedOf(execution: AgentExecution, now: Date): number | undefined {
    const started = parseInstant(execution.startedAt);
    if (started === undefined) { return undefined; }
    return Math.max(0, now.getTime() - started);
}

/** A terminal execution's total duration, or `undefined` when either end is unusable. */
function durationOf(execution: AgentExecution): number | undefined {
    const started = parseInstant(execution.startedAt);
    const ended = parseInstant(execution.endedAt);
    if (started === undefined || ended === undefined) { return undefined; }
    return Math.max(0, ended - started);
}

/* ── The interaction contract Phase 8 fills (regions are data, not handlers) */

const REGION = {
    card: 'card',
    status: 'status',
    elapsed: 'elapsed',
    progress: 'progress',
    tokens: 'tokens',
    goal: 'goal',
} as const;


/* ── Card pieces ──────────────────────────────────────────────────────────── */

function renderStatusRing(execution: AgentExecution, status: AgentStatusEncoding): string {
    const hollow = isReconstructed(execution) ? ' cw-status-hollow' : '';
    const confidence = `${execution.statusConfidence} confidence`;
    const title = `${status.label} · ${STATUS_BASIS_LABELS[execution.statusBasis] ?? 'unknown basis'} · ${confidence}`;
    return `<span class="cw-status ${status.className}${hollow}"${regionAttribute('status')}`
        + ` data-shape="${attribute(status.shape)}"`
        + ` aria-hidden="true" title="${attribute(title)}">${status.icon}</span>`;
}

function renderProgress(execution: AgentExecution, title: string): string {
    const progress = execution.progress;
    const percent = percentText(progress?.percent ?? null);
    if (percent === undefined) {
        // No planner/todo/phase evidence: `…`, and no arc fill at all.
        return `<span class="cw-metric cw-progress cw-progress-unknown"${regionAttribute('progress')}`
            + ` title="${attribute(`${title} — progress unavailable (no planner or phase evidence)`)}">…</span>`;
    }
    const heuristic = progress?.basis === 'phase-heuristic';
    const basis = PROGRESS_BASIS_LABELS[progress?.basis ?? 'unknown'] ?? 'unknown basis';
    const confidence = progress?.confidence ?? 'low';
    const arc = `<svg class="cw-arc" viewBox="0 0 36 36" aria-hidden="true" focusable="false">`
        + '<circle class="cw-arc-track" cx="18" cy="18" r="15.9155"></circle>'
        + `<circle class="cw-arc-fill" cx="18" cy="18" r="15.9155" pathLength="100"`
        + ` stroke-dasharray="${parseInt(percent, 10)} 100"></circle></svg>`;
    const text = `${heuristic ? '~' : ''}${percent}`;
    const marker = heuristic ? ' cw-progress-heuristic' : '';
    return `<span class="cw-metric cw-progress${marker}"${regionAttribute('progress')}`
        + ` title="${attribute(`${text} · ${basis} · ${confidence} confidence`)}">${arc}`
        + `<span class="cw-progress-text">${text}</span></span>`;
}

function tokenTitle(execution: AgentExecution): string {
    const tokens = execution.tokens;
    const estimated = tokens.estimated ? 'estimated · ' : '';
    const cost = execution.estimatedCostUsd !== undefined
        ? ` · est. $${execution.estimatedCostUsd.toFixed(2)}`
        : '';
    return `${estimated}in ${formatTokenCount(tokens.input)} · out ${formatTokenCount(tokens.output)}`
        + ` · total ${formatTokenCount(tokens.total)}${cost}`;
}

function renderTokenMeter(execution: AgentExecution, fields: AgentCardFieldSet): string {
    const tokens = execution.tokens;
    const level: AgentTokenLevel = tokens.level ?? 'green';
    const width = Math.min(100, Math.max(0, Math.round((tokens.total / 100_000) * 100)));
    const value = fields.showTokenNumber
        ? `<span class="cw-meter-value">${tokens.estimated ? 'est. ' : ''}${formatTokenCount(tokens.total)}</span>`
        : '';
    return `<span class="cw-metric cw-meter cw-token-${level}"${regionAttribute('tokens')}`
        + ` title="${attribute(tokenTitle(execution))}">`
        + `<span class="cw-meter-bar" aria-hidden="true"><span class="cw-meter-fill" style="width:${width}%"></span></span>`
        + `${value}</span>`;
}

function renderSparkline(execution: AgentExecution): string {
    const buckets = Array.isArray(execution.activity) ? execution.activity : [];
    if (buckets.length === 0) { return ''; }
    const max = Math.max(1, ...buckets.map((count) => (Number.isFinite(count) ? count : 0)));
    const width = buckets.length * 5;
    const bars = buckets.map((count, index) => {
        const value = Number.isFinite(count) ? Math.max(0, count) : 0;
        const height = Math.max(value > 0 ? 2 : 1, Math.round((value / max) * 16));
        return `<rect x="${index * 5}" y="${16 - height}" width="3" height="${height}"></rect>`;
    }).join('');
    const summary = buckets.join(', ');
    return `<span class="cw-metric cw-spark"${regionAttribute('tokens')} title="${attribute(`activity per bucket: ${summary}`)}">`
        + `<svg viewBox="0 0 ${width} 16" aria-hidden="true" focusable="false">${bars}</svg></span>`;
}

function renderGoal(execution: AgentExecution, fields: AgentCardFieldSet): string {
    if (fields.goalLines === 0) { return ''; }
    return `<p class="cw-goal cw-goal-${fields.goalLines}"${regionAttribute('goal')}`
        + ` title="${attribute(execution.goal)}">${escapeHtml(execution.goal)}</p>`;
}

function renderOutcomeBadge(execution: AgentExecution): string {
    const outcome = displayOutcome(execution);
    const visual: AgentOutcomeEncoding = AGENT_OUTCOME_ENCODINGS[outcome.kind];
    const basis = OUTCOME_BASIS_LABELS[outcome.basis] ?? 'no evidence';
    const title = `${visual.label} · ${basis} · ${outcome.confidence} confidence`;
    return `<span class="cw-outcome ${visual.className}" data-shape="${attribute(visual.shape)}" title="${attribute(title)}">`
        + `<span class="cw-outcome-icon" aria-hidden="true">${visual.icon}</span>`
        + `<span class="cw-outcome-text">${escapeHtml(visual.label)}</span></span>`;
}

function regionAttribute(region: keyof typeof REGION): string {
    return ` data-region="${REGION[region]}"`;
}


/* ── Facts shared by the tooltip and the accessible name ──────────────────── */

function statusSummary(execution: AgentExecution): string {
    const status = displayStatus(execution);
    const basis = STATUS_BASIS_LABELS[execution.statusBasis] ?? 'unknown basis';
    return `${status.label} (${basis}, ${execution.statusConfidence} confidence)`;
}

function outcomeSummary(execution: AgentExecution): string {
    const outcome = displayOutcome(execution);
    const visual = AGENT_OUTCOME_ENCODINGS[outcome.kind];
    const basis = OUTCOME_BASIS_LABELS[outcome.basis] ?? 'no evidence';
    return `${visual.label} (${basis}, ${outcome.confidence} confidence)`;
}

function progressSummary(execution: AgentExecution): string {
    const percent = percentText(execution.progress.percent);
    if (percent === undefined) { return 'progress unknown'; }
    const heuristic = execution.progress.basis === 'phase-heuristic';
    const basis = PROGRESS_BASIS_LABELS[execution.progress.basis] ?? 'unknown basis';
    return `${heuristic ? '~' : ''}${percent} (${basis}, ${execution.progress.confidence} confidence)`;
}

function tokensSummary(execution: AgentExecution): string {
    const estimated = execution.tokens.estimated ? 'est. ' : '';
    const cost = execution.estimatedCostUsd !== undefined
        ? ` · est. $${execution.estimatedCostUsd.toFixed(2)}`
        : '';
    return `${estimated}${formatTokenCount(execution.tokens.total)} tokens${cost}`;
}

function elapsedSummary(execution: AgentExecution, now: Date): string | undefined {
    const elapsed = elapsedOf(execution, now);
    return elapsed === undefined ? undefined : formatDuration(elapsed);
}

function durationSummary(execution: AgentExecution): string | undefined {
    const duration = durationOf(execution);
    return duration === undefined ? undefined : formatDuration(duration);
}

/** Native `title` (Appendix G.2): facts only — never controls, never graphics. */
export function buildTooltip(execution: AgentExecution, emphasis: AgentCardEmphasis, now: Date): string {
    const parts: string[] = [`Goal: ${execution.goal}`];
    if (execution.conversation === true) {
        parts.push('Conversation — no agent action was recorded, so this is not an agent run');
    } else if (emphasis === 'live') {
        parts.push(`Status: ${statusSummary(execution)}`);
        parts.push(`Progress: ${progressSummary(execution)}`);
        const elapsed = elapsedSummary(execution, now);
        parts.push(`Elapsed: ${elapsed ?? 'unavailable'}`);
    } else {
        parts.push(`Outcome: ${outcomeSummary(execution)}`);
        const duration = durationSummary(execution);
        if (duration !== undefined) { parts.push(`Duration: ${duration}`); }
        if (execution.endedAt !== undefined) { parts.push(`Ended: ${execution.endedAt}`); }
    }
    parts.push(`Tokens: ${tokensSummary(execution)}`);
    if (execution.model) { parts.push(`Model: ${execution.model}`); }
    parts.push(`Session: ${execution.parentSessionId}`);
    if (execution.evidenceGrade !== 'observed') { parts.push(`Evidence: ${GRADE_NOTE[execution.evidenceGrade]}`); }
    if (execution.isDemo) { parts.push('Synthetic demo data'); }
    return parts.join(' · ');
}

/** The accessible name carries the mode's required facts (Appendix F). */
export function buildAriaLabel(execution: AgentExecution, emphasis: AgentCardEmphasis, now: Date): string {
    const facts: string[] = [execution.goal];
    if (execution.conversation === true) {
        facts.push('conversation — not an agent run');
    } else if (emphasis === 'live') {
        facts.push(displayStatus(execution).label);
        facts.push(progressSummary(execution));
        facts.push(`elapsed ${elapsedSummary(execution, now) ?? 'unknown'}`);
        facts.push(tokensSummary(execution));
    } else {
        facts.push(outcomeSummary(execution));
        facts.push(`duration ${durationSummary(execution) ?? 'unknown'}`);
        facts.push(`ended ${formatDateClock(execution.endedAt) ?? 'unknown'}`);
        facts.push(tokensSummary(execution));
    }
    if (execution.evidenceGrade !== 'observed') { facts.push(GRADE_NOTE[execution.evidenceGrade]); }
    if (execution.isDemo) { facts.push('demo data'); }
    return facts.join(' — ');
}


/* ── The card ─────────────────────────────────────────────────────────────── */

function renderElapsed(execution: AgentExecution, now: Date): string {
    const elapsed = elapsedOf(execution, now);
    const title = `started ${execution.startedAt}`
        + ` · last activity ${execution.lastActivityAt ?? 'not recorded'}`;
    // The em dash is a literal (never user text), so it stays readable in tests
    // and in the DOM instead of being escaped into a numeric entity.
    const text = elapsed === undefined ? '—' : escapeHtml(formatDuration(elapsed));
    return `<span class="cw-metric cw-elapsed"${regionAttribute('elapsed')}`
        + ` title="${attribute(title)}">${text}</span>`;
}

function renderDuration(execution: AgentExecution): string {
    const duration = durationSummary(execution);
    const title = `started ${execution.startedAt} · ended ${execution.endedAt ?? 'not recorded'}`;
    const text = duration === undefined ? '—' : escapeHtml(duration);
    return `<span class="cw-metric cw-duration"${regionAttribute('elapsed')}`
        + ` title="${attribute(title)}">${text}</span>`;
}

function renderEndTime(execution: AgentExecution, fields: AgentCardFieldSet): string {
    if (!fields.showEndTime || execution.endedAt === undefined) { return ''; }
    const text = fields.showEndDate ? formatDateClock(execution.endedAt) : formatClock(execution.endedAt);
    if (text === undefined) { return ''; }
    return `<span class="cw-metric cw-ended"${regionAttribute('elapsed')}`
        + ` title="${attribute(`ended ${execution.endedAt}`)}">${escapeHtml(text)}</span>`;
}

function renderChips(execution: AgentExecution, fields: AgentCardFieldSet): string {
    const chips: string[] = [];
    if (execution.acknowledged === true) {
        chips.push('<span class="cw-chip cw-chip-ack" title="Acknowledged — hidden from Live">acknowledged</span>');
    }
    if (fields.showFilesChip) {
        const files = execution.filesTouched?.length ?? 0;
        if (files > 0) {
            chips.push('<span class="cw-chip cw-chip-files" title="files touched by this execution">'
                + `${escapeHtml(cardinality(files, 'file', 'files'))}</span>`);
        }
    }
    return chips.join('');
}

/** One-line result excerpt — only when the artifact carried text (no empty pill). */
function renderResultExcerpt(execution: AgentExecution, fields: AgentCardFieldSet): string {
    if (!fields.showResultExcerpt) { return ''; }
    const summary = displayOutcome(execution).summary;
    if (!summary || summary.trim().length === 0) { return ''; }
    return `<p class="cw-result" title="${attribute(summary)}">${escapeHtml(summary.trim())}</p>`;
}

function renderDemoBadge(execution: AgentExecution): string {
    return execution.isDemo
        ? '<span class="cw-badge-demo" title="Synthetic data — the demo source is enabled">DEMO</span>'
        : '';
}

/**
 * The conversation label (§3.7 + Phase 7's toggle).
 *
 * A chat that only exchanged text is shown as a card **only** when the user
 * asked for conversations, and it says what it is: no status ring and no
 * outcome badge, because neither is a statement about agent work.
 */
function renderConversationChip(): string {
    return '<span class="cw-chip cw-chip-conversation"'
        + ' title="A chat that only exchanged text — a conversation, not an agent run">conversation</span>';
}

/**
 * Which acknowledgement action a card offers (Phase 7, R21).
 *
 * A `failed` execution can be acknowledged; an acknowledged one can be undone.
 * Conversations are never acknowledged — there is nothing to handle.
 */
export function acknowledgementActionFor(execution: AgentExecution): 'acknowledge' | 'unacknowledge' | undefined {
    if (execution.conversation === true) { return undefined; }
    if (execution.acknowledged === true) { return 'unacknowledge'; }
    if (execution.status === 'failed') { return 'acknowledge'; }
    return undefined;
}

/**
 * The card's acknowledgement control.
 *
 * It is rendered **beside** the card, not inside it: the card is a
 * `role="button"` hit target (Appendix G.1), and nesting a button inside a
 * button makes the inner control unreachable for assistive technology.
 */
export function renderCardActions(execution: AgentExecution): string {
    const action = acknowledgementActionFor(execution);
    if (!action) { return ''; }
    const acknowledged = action === 'unacknowledge';
    const label = acknowledged ? 'Unacknowledge' : 'Acknowledge';
    const title = acknowledged
        ? 'Undo the acknowledgement — the failure returns to Live'
        : 'Mark this failure as seen: it leaves Live and stays in Completed and All';
    return '<div class="cw-agent-card-actions">'
        + `<button type="button" class="cw-ack" data-ack-id="${attribute(execution.executionId)}"`
        + ` data-ack-acknowledged="${acknowledged ? 'true' : 'false'}"`
        + ` aria-pressed="${acknowledged ? 'true' : 'false'}" title="${attribute(title)}">`
        + `${escapeHtml(label)}</button></div>`;
}

/**
 * One card. `mode` decides the emphasis; `density` decides which documented
 * fields survive; `now` is the clock the elapsed badge uses.
 */
export function renderCard(
    execution: AgentExecution,
    density: AgentCardDensity,
    mode: AgentViewMode,
    now: Date,
): string {
    const emphasis = emphasisFor(execution, mode);
    const fields = fieldSetFor(emphasis, density);
    const status = displayStatus(execution);
    const tooltip = buildTooltip(execution, emphasis, now);
    const ariaLabel = buildAriaLabel(execution, emphasis, now);
    const classes = [
        'cw-agent-card',
        `cw-agent-card-${emphasis}`,
        `cw-agent-card-${density}`,
        execution.isDemo ? 'cw-agent-card-demo' : '',
    ].filter((value) => value.length > 0).join(' ');

    const head = '<div class="cw-agent-card-head">'
        + (execution.conversation === true
            ? renderConversationChip()
            : emphasis === 'live'
                ? renderStatusRing(execution, status)
                    + `<span class="cw-status-text${status.label === 'Recently active' ? ' cw-status-soft' : ''}">`
                    + `${escapeHtml(status.label)}</span>`
                : renderOutcomeBadge(execution))
        + renderChips(execution, fields)
        + renderDemoBadge(execution)
        + '</div>';

    const metrics = emphasis === 'live'
        ? renderProgress(execution, `progress ${progressSummary(execution)}`)
            + renderElapsed(execution, now)
            + renderTokenMeter(execution, fields)
        : renderDuration(execution)
            + renderEndTime(execution, fields)
            + renderTokenMeter(execution, fields);

    const body = `<div class="cw-agent-card-metrics">${metrics}</div>`
        + (emphasis === 'live' && fields.showSparkline ? renderSparkline(execution) : '')
        + renderGoal(execution, fields)
        + renderResultExcerpt(execution, fields);

    const dataOutcome = emphasis === 'completed' ? ` data-outcome="${displayOutcome(execution).kind}"` : '';
    return `<article class="${classes}" data-card-id="${attribute(execution.executionId)}"`
        + ` data-session-id="${attribute(execution.parentSessionId)}"`
        + ` data-status="${attribute(execution.status)}"${dataOutcome}`
        + ` data-density="${density}" data-evidence="${attribute(execution.evidenceGrade)}"${regionAttribute('card')}`
        + ` role="button" tabindex="0" aria-label="${attribute(ariaLabel)}" title="${attribute(tooltip)}">`
        + `${head}${body}</article>`;
}

/* ── The grid ─────────────────────────────────────────────────────────────── */

/** Display label of a mode (the mode switch and the grid's accessible name). */
export const AGENT_MODE_LABELS: Readonly<Record<AgentViewMode, string>> = {
    live: 'Live',
    completed: 'Completed',
    all: 'All',
};

export interface AgentGridOptions {
    executions: readonly AgentExecution[];
    mode: AgentViewMode;
    density: AgentCardDensity;
    /** The clock the elapsed badge uses; injected, never read here. */
    now: Date;
    /** `chatwizard.agents.maxCards` — the §3.6 render cap. */
    maxCards?: number;
    /** Matching executions before the cap; defaults to `executions.length`. */
    totalMatching?: number;
    /** Accessible name of the grid; defaults to `<Mode> agent executions`. */
    label?: string;
}

/** A settings value clamped to something a grid can render. */
export function maxCardsOf(value: unknown): number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) { return DEFAULT_AGENT_MAX_CARDS; }
    return Math.max(1, Math.floor(value));
}

/**
 * The grid: one `data-density` attribute drives the CSS tier, the cards carry
 * their mode/emphasis, and a capped render says so instead of hiding rows.
 */
export function renderGrid(options: AgentGridOptions): string {
    const label = options.label ?? `${AGENT_MODE_LABELS[options.mode]} agent executions`;
    const maxCards = maxCardsOf(options.maxCards);
    const total = Math.max(options.totalMatching ?? options.executions.length, options.executions.length);
    const shown = options.executions.slice(0, maxCards);
    const cards = shown
        // One grid cell per execution: the card (a `role="button"` hit target)
        // plus its actions. The acknowledgement control must not be nested in
        // another button, so the cell — not the card — owns the pair.
        .map((execution) => '<div class="cw-card-cell" data-card-cell="' + attribute(execution.executionId) + '">'
            + renderCard(execution, options.density, options.mode, options.now)
            + renderCardActions(execution)
            + '</div>')
        .join('');
    const notice = total > shown.length
        ? `<p class="cw-grid-note" role="note">Showing ${shown.length} of ${total} — `
            + 'raise <code>chatwizard.agents.maxCards</code> or narrow the time range to see fewer rows.'
            + '</p>'
        : '';
    return `<div class="cw-agent-panel" id="cw-agent-panel" role="tabpanel"`
        + ` aria-label="${attribute(label)}" data-mode="${options.mode}" data-density="${options.density}">`
        + `<div class="cw-agent-grid" data-density="${options.density}" data-mode="${options.mode}"`
        + ` role="group" aria-label="${attribute(label)}">${cards}</div>${notice}</div>`;
}

/* ── Section CSS (interpolated into the workspace shell) ──────────────────── */

/**
 * The Agents section's styles: one grid, one card, four density tiers.
 *
 * Only theme variables (`cwThemeCss()` tokens and VS Code colour ids) are used,
 * so light/dark/high-contrast need no separate rules. No motion, no gradients,
 * no external asset (CSP lives in the panel).
 */
export function agentDashboardCss(): string {
    return `
.cw-agents-section { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.cw-agents-header {
  position: sticky;
  top: 0;
  z-index: 2;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
  padding: 8px 0 10px;
  background: var(--vscode-editor-background);
  border-bottom: 1px solid var(--cw-border, rgba(128,128,128,0.2));
}
.cw-agents-header-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
.cw-mode-switch {
  display: inline-flex;
  align-self: flex-start;
  border: 1px solid var(--cw-border-strong, rgba(128,128,128,0.4));
  border-radius: var(--cw-radius-sm, 5px);
  overflow: hidden;
}
.cw-mode-tab {
  padding: 4px 12px;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 0.88em;
  cursor: pointer;
  white-space: nowrap;
}
.cw-mode-tab + .cw-mode-tab { border-left: 1px solid var(--cw-border, rgba(128,128,128,0.2)); }
.cw-mode-tab:hover { background: var(--cw-surface-subtle, rgba(128,128,128,0.18)); }
.cw-mode-tab[aria-selected="true"] {
  background: var(--cw-accent, #5B8AF5);
  color: var(--cw-accent-text, #ffffff);
  font-weight: 600;
}
.cw-mode-tab:focus-visible,
.cw-agent-card:focus-visible,
.cw-agents-retry:focus-visible {
  outline: 2px solid var(--vscode-focusBorder, var(--cw-accent, #5B8AF5));
  outline-offset: -2px;
}
.cw-agents-state {
  margin: 14px 0;
  padding: 14px 16px;
  border: 1px dashed var(--cw-border-strong, rgba(128,128,128,0.4));
  border-radius: var(--cw-radius, 8px);
}
.cw-agents-state-error { border-left: 3px solid var(--vscode-errorForeground, #f14c4c); border-style: solid; }
.cw-agents-state-title { margin: 0 0 4px; font-weight: 600; }
.cw-agents-state-text { margin: 0; font-size: 0.92em; opacity: 0.8; }
.cw-agents-retry {
  margin-top: 10px;
  padding: 4px 12px;
  border: 1px solid var(--cw-border-strong, rgba(128,128,128,0.4));
  border-radius: var(--cw-radius-sm, 5px);
  background: var(--cw-surface-subtle, rgba(128,128,128,0.18));
  color: inherit;
  font: inherit;
  font-size: 0.9em;
  cursor: pointer;
}
.cw-agents-state-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.cw-agent-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 10px;
  align-items: start;
  min-width: 0;
}
.cw-card-cell { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.cw-agent-card-actions { display: flex; justify-content: flex-end; min-width: 0; }
.cw-ack {
  padding: 2px 9px;
  border: 1px dashed var(--cw-border-strong, rgba(128,128,128,0.4));
  border-radius: 10px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 0.78em;
  cursor: pointer;
  white-space: nowrap;
}
.cw-ack:hover { border-style: solid; background: var(--cw-surface-subtle, rgba(128,128,128,0.18)); }
.cw-ack[aria-pressed="true"] { border-style: solid; font-weight: 600; }
.cw-ack:focus-visible { outline: 2px solid var(--vscode-focusBorder, var(--cw-accent, #5B8AF5)); outline-offset: -2px; }
.cw-chip-conversation {
  padding: 0 6px;
  border: 1px dashed var(--cw-border-strong, rgba(128,128,128,0.4));
  border-radius: var(--cw-radius-xs, 3px);
  font-size: 0.8em;
  font-style: italic;
  white-space: nowrap;
}
.cw-agent-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  padding: 8px 10px;
  border: 1px solid var(--cw-border, rgba(128,128,128,0.2));
  border-radius: var(--cw-radius-sm, 5px);
  background: var(--cw-surface-raised, rgba(128,128,128,0.08));
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.cw-agent-card:hover { border-color: var(--cw-border-strong, rgba(128,128,128,0.4)); box-shadow: var(--cw-shadow, none); }
.cw-agent-card-live { box-shadow: inset 2px 0 0 var(--cw-accent, #5B8AF5); }
.cw-agent-card-completed { box-shadow: inset 2px 0 0 var(--cw-border-strong, rgba(128,128,128,0.4)); }
.cw-agent-card-head { display: flex; align-items: center; gap: 6px; min-width: 0; }
.cw-status { flex: 0 0 auto; display: inline-flex; align-items: center; justify-content: center; font-size: 0.95em; line-height: 1; border-radius: 50%; }
.cw-status-hollow { border: 1px dashed currentColor; padding: 0 1px; }
.cw-status-text { font-size: 0.82em; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.cw-status-soft { font-weight: 500; font-style: italic; opacity: 0.85; }
/* Status colours are generated from agentStatusEncoding.ts — never duplicated here. */
.cw-agent-card-metrics { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 0.85em; }
.cw-metric { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }
.cw-arc { width: 22px; height: 22px; transform: rotate(-90deg); flex: 0 0 auto; }
.cw-arc-track { fill: none; stroke: var(--cw-border-strong, rgba(128,128,128,0.4)); stroke-width: 4; }
.cw-arc-fill { fill: none; stroke: var(--cw-accent, #5B8AF5); stroke-width: 4; }
.cw-progress-text { font-variant-numeric: tabular-nums; }
.cw-progress-unknown { opacity: 0.75; }
.cw-progress-heuristic .cw-progress-text { border-bottom: 2px dotted currentColor; }
.cw-progress-heuristic .cw-arc-fill { opacity: 0.6; }
.cw-elapsed, .cw-duration, .cw-ended { font-variant-numeric: tabular-nums; opacity: 0.9; }
.cw-meter-bar {
  display: inline-block;
  width: 42px;
  height: 5px;
  border-radius: 3px;
  background: var(--cw-border, rgba(128,128,128,0.2));
  overflow: hidden;
}
.cw-meter-fill { display: block; height: 100%; }
.cw-meter-value { font-size: 0.92em; opacity: 0.85; font-variant-numeric: tabular-nums; }
.cw-token-green .cw-meter-fill { background: var(--vscode-testing-iconPassed, #3fb950); }
.cw-token-amber .cw-meter-fill { background: var(--vscode-editorWarning-foreground, #cca700); }
.cw-token-red .cw-meter-fill { background: var(--vscode-errorForeground, #f14c4c); }
.cw-spark svg { display: block; width: 60px; height: 16px; }
.cw-spark rect { fill: var(--cw-accent, #5B8AF5); opacity: 0.65; }
.cw-goal {
  margin: 0;
  min-width: 0;
  overflow: hidden;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  word-break: break-word;
}
.cw-goal-2 { -webkit-line-clamp: 2; }
.cw-goal-1 { -webkit-line-clamp: 1; }
.cw-result {
  margin: 0;
  font-size: 0.82em;
  opacity: 0.75;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.cw-outcome {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  border: 1px solid currentColor;
  border-radius: 10px;
  font-size: 0.82em;
  font-weight: 600;
  white-space: nowrap;
}
/* Outcome colours are generated from agentOutcomeEncoding.ts — never duplicated here. */
.cw-chip {
  padding: 1px 6px;
  border: 1px solid var(--cw-border, rgba(128,128,128,0.2));
  border-radius: var(--cw-radius-xs, 3px);
  background: var(--cw-surface-subtle, rgba(128,128,128,0.12));
  font-size: 0.74em;
  white-space: nowrap;
}
.cw-badge-demo {
  margin-left: auto;
  padding: 1px 6px;
  border: 1px solid var(--cw-border-strong, rgba(128,128,128,0.4));
  border-radius: var(--cw-radius-xs, 3px);
  font-size: 0.7em;
  font-weight: 700;
  letter-spacing: 0.06em;
  opacity: 0.85;
}
.cw-agent-card[data-density="m"] .cw-agent-card-metrics,
.cw-agent-card[data-density="s"] .cw-agent-card-metrics { font-size: 0.8em; }
.cw-agent-card[data-density="s"] { padding: 6px 8px; gap: 4px; }
.cw-agent-card[data-density="s"] .cw-status-text { display: none; }
.cw-agent-card[data-density="s"] .cw-arc { width: 16px; height: 16px; }
.cw-agent-card[data-density="s"] .cw-meter-bar { width: 34px; }
.cw-grid-note { margin: 10px 0 0; font-size: 0.86em; opacity: 0.7; }
.cw-grid-note code { font-family: var(--vscode-editor-font-family, monospace); }
`;
}

