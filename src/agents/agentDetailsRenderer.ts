/**
 * src/agents/agentDetailsRenderer.ts
 *
 * **The** drawer component (work plan Phase 8, `Addition II`, Appendix G).
 *
 * One drawer, four panels, five card entry points — there is no second detail
 * interface anywhere in the product. The rules it carries:
 *
 *  - the section list is a real `tablist` with exactly **one** `aria-selected`;
 *  - `wide` renders beside the grid, `narrow` replaces it and offers **Back**
 *    (the panel, not this file, decides which one is live — G.3);
 *  - every empty section says **why** it is empty (`No tool calls recorded`,
 *    `No errors recorded`, `Context utilisation not recorded`) and a pruned
 *    record says `event detail unavailable — source record pruned` (G.6);
 *  - the honesty markers (`~`, `est.`, `unknown`) are part of the strings, not
 *    decoration;
 *  - **Open session** and **Acknowledge/Unacknowledge** are the only two
 *    actions, and both are intents the panel owns (the drawer never navigates);
 *  - everything interpolated goes through `escapeHtml()`.
 *
 * Pure: no `vscode`, no DOM, no clock (`now` is a parameter, so the elapsed
 * value ticks from a re-render without rebuilding the details).
 */

import { escapeHtml } from '../views/sessionRenderer';
import { AGENT_DETAILS_SECTIONS, isAgentDetailsSection } from './agentDrawerState';
import { AGENT_OUTCOME_ENCODINGS } from './agentOutcomeEncoding';
import { statusEncoding } from './agentStatusEncoding';
import {
    cardinality,
    formatCostUsd,
    formatDateClock,
    formatDuration,
    formatPercent,
    formatTokenCount,
    OUTCOME_BASIS_LABELS,
    parseInstant,
    PROGRESS_BASIS_LABELS,
    STATUS_BASIS_LABELS,
} from './agentFormat';
import {
    AdmissionOutcome,
    AgentDetails,
    AgentDetailsSection,
    AgentDrawerState,
    AgentProgress,
} from './types';

/** Display label of each section (the tablist and each panel's heading). */
export const AGENT_SECTION_LABELS: Readonly<Record<AgentDetailsSection, string>> = {
    overview: 'Overview',
    execution: 'Execution',
    resources: 'Resources',
    health: 'Health',
};

/** The sentence a section shows when the log store no longer holds the events (§G.6). */
export const PRUNED_NOTICE = 'event detail unavailable — source record pruned';

/** Why a section is empty — never a blank panel, never an invented row (§G.6). */
export const DRAWER_EMPTY_COPY = {
    toolCalls: 'No tool calls recorded',
    errors: 'No errors recorded',
    context: 'Context utilisation not recorded',
    planner: 'No planner steps recorded',
    repeated: 'No repeated operations recorded',
    activity: 'No activity recorded',
    cost: 'Cost not recorded',
} as const;

/** Why an execution became a row (§3.7) — stated in Overview. */
export const ADMISSION_LABELS: Readonly<Record<AdmissionOutcome['basis'], string>> = {
    'provider-context': 'provider-created execution context',
    'work-evidence': 'admitted on work evidence',
    conversation: 'a conversation, not an agent run',
    'unsupported-source': 'unsupported source',
};

export interface AgentDrawerRenderOptions {
    /** The drawer's live state (`open`, `executionId`, `focus`, `layout`, `returnFocusTo`). */
    state: AgentDrawerState;
    /** The details the provider built for this execution. */
    details: AgentDetails;
    /** Injected clock: the elapsed value ticks without a new details read. */
    now: Date;
}

/** One attribute/text value, escaped. Never interpolate raw data without this. */
function text(value: string): string {
    return escapeHtml(value);
}

function unavailable(details: AgentDetails, section: AgentDetailsSection): boolean {
    return details.unavailable.includes(section);
}

/** The explicit neutral state a section shows instead of pretending it has data. */
function renderUnavailable(): string {
    return `<p class="cw-drawer-muted cw-drawer-pruned" role="note" data-drawer-unavailable>${text(PRUNED_NOTICE)}</p>`;
}


/* ── Small pieces ─────────────────────────────────────────────────────────── */

/**
 * The elapsed value as the drawer shows it.
 *
 * For an open run it is recomputed from the injected clock, so a 1 Hz tick
 * updates the text without a new details read; a terminal run shows its
 * recorded duration instead.
 */
export function elapsedText(details: AgentDetails, now: Date): string {
    const { overview } = details;
    if (overview.durationMs !== undefined) { return formatDuration(overview.durationMs); }
    const startedMs = parseInstant(overview.startedAt);
    const nowMs = now instanceof Date ? now.getTime() : NaN;
    if (startedMs === undefined || !Number.isFinite(nowMs)) { return '—'; }
    return formatDuration(Math.max(0, nowMs - startedMs));
}

/** `~72%` and its basis, or the explicit "progress unavailable" (§10.3). */
export function progressText(progress: AgentProgress | undefined): string {
    const percent = formatPercent(progress?.percent ?? null);
    if (percent === undefined) { return 'progress unavailable (no planner or phase evidence)'; }
    const heuristic = progress?.basis === 'phase-heuristic';
    const basis = PROGRESS_BASIS_LABELS[progress?.basis ?? 'unknown'] ?? 'unknown basis';
    return `${heuristic ? '~' : ''}${percent} · ${basis} · ${progress?.confidence ?? 'low'} confidence`;
}

/** A compact SVG bar chart — the same micro-visual the cards use, no library. */
function renderBars(values: readonly number[], title: string, attributeName: string): string {
    const bars = values.length > 0 ? values : [0];
    const max = Math.max(1, ...bars.map((value) => (Number.isFinite(value) ? value : 0)));
    const width = bars.length * 7;
    const rects = bars.map((value, index) => {
        const safe = Number.isFinite(value) ? Math.max(0, value) : 0;
        const height = Math.max(safe > 0 ? 2 : 1, Math.round((safe / max) * 28));
        return `<rect x="${index * 7}" y="${28 - height}" width="5" height="${height}"></rect>`;
    }).join('');
    return `<span class="cw-drawer-series" ${attributeName}="${text(title)}" title="${text(title)}">`
        + `<svg viewBox="0 0 ${width} 28" aria-hidden="true" focusable="false">${rects}</svg></span>`;
}

function renderFact(label: string, value: string, attributeName?: string): string {
    const marker = attributeName ? ` ${attributeName}` : '';
    return `<div class="cw-drawer-fact"><dt>${text(label)}</dt><dd${marker}>${value}</dd></div>`;
}


/* ── Overview ─────────────────────────────────────────────────────────────── */

function renderOverviewPanel(details: AgentDetails, now: Date): string {
    const overview = details.overview;
    const status = statusEncoding(overview.status);
    const statusBasis = STATUS_BASIS_LABELS[overview.statusBasis] ?? 'unknown basis';
    const statusTitle = `${overview.statusLabel} · ${statusBasis} · ${overview.statusConfidence} confidence`;
    const outcomeVisual = AGENT_OUTCOME_ENCODINGS[overview.outcome.kind] ?? AGENT_OUTCOME_ENCODINGS.unknown;
    const outcomeBasis = OUTCOME_BASIS_LABELS[overview.outcome.basis] ?? 'no evidence';
    const started = formatDateClock(overview.startedAt);
    const ended = formatDateClock(overview.endedAt);

    const rows: string[] = [];
    rows.push(renderFact('Status',
        `<span class="cw-status ${status.className}">${status.icon}</span>`
        + ` ${text(overview.statusLabel)} <span class="cw-drawer-muted">`
        + `${text(`${statusBasis} · ${overview.statusConfidence} confidence`)}</span>`,
        `data-drawer-status="${text(overview.status)}"`));
    rows.push(renderFact('Outcome',
        `<span class="cw-outcome ${outcomeVisual.className}" data-shape="${text(outcomeVisual.shape)}">`
        + `<span class="cw-outcome-text">${text(outcomeVisual.label)}</span></span>`
        + ` <span class="cw-drawer-muted">`
        + `${text(`${outcomeBasis} · ${overview.outcome.confidence} confidence`)}</span>`,
        `data-drawer-outcome="${text(overview.outcome.kind)}"`));
    if (overview.outcome.summary && overview.outcome.summary.trim().length > 0) {
        rows.push(renderFact('Result', text(overview.outcome.summary.trim())));
    }
    rows.push(renderFact('Session',
        `<code>${text(overview.parentSessionId)}</code>`
        + `<button type="button" class="cw-drawer-action" data-open-session="${text(overview.parentSessionId)}"`
        + ' title="Open the parent session in the Chat Wizard views">Open session</button>',
        'data-drawer-session'));
    if (overview.model) { rows.push(renderFact('Model', text(overview.model))); }
    rows.push(renderFact('Actor',
        `${text(overview.actor.label)} <span class="cw-drawer-muted">${text(overview.actor.kind)}</span>`,
        `data-drawer-actor="${text(overview.actor.id)}"`));
    rows.push(renderFact('Started',
        started ? `<span title="${text(overview.startedAt)}">${text(started)}</span>` : text('not recorded')));
    if (overview.endedAt) {
        rows.push(renderFact('Ended',
            ended ? `<span title="${text(overview.endedAt)}">${text(ended)}</span>` : text(overview.endedAt)));
    }
    rows.push(renderFact(overview.durationMs !== undefined ? 'Duration' : 'Elapsed',
        text(elapsedText(details, now)), 'data-drawer-elapsed'));
    rows.push(renderFact('Attempt', text(String(overview.attempt))));
    rows.push(renderFact('Files', text(cardinality(overview.filesTouched, 'file', 'files'))));
    rows.push(renderFact('Evidence', text(overview.evidenceNote), 'data-drawer-evidence'));
    rows.push(renderFact('Admission', text(ADMISSION_LABELS[overview.admissionBasis] ?? 'unknown')));
    if (overview.conversation) {
        rows.push('<p class="cw-drawer-muted" role="note">This row is a conversation — it exchanged text '
            + 'and performed no agent action.</p>');
    }
    return `<dl class="cw-drawer-facts">${rows.join('')}</dl>`;
}


/* ── Execution ────────────────────────────────────────────────────────────── */

/** A tool invocation's status, worded honestly for an open vs terminal run. */
function toolStatusLabel(status: 'ok' | 'error' | 'in-flight', ended: boolean): string {
    if (status === 'ok') { return 'ok'; }
    if (status === 'error') { return 'error'; }
    return ended ? 'no result recorded' : 'in flight';
}

function renderToolList(details: AgentDetails): string {
    const execution = details.execution;
    if (execution.toolInvocations.length === 0) {
        return `<p class="cw-drawer-muted" data-drawer-empty="toolCalls">${text(DRAWER_EMPTY_COPY.toolCalls)}</p>`;
    }
    const ended = details.overview.endedAt !== undefined;
    const rows = execution.toolInvocations.map((invocation) => {
        const started = formatDateClock(invocation.startedAt) ?? invocation.startedAt;
        const completed = formatDateClock(invocation.completedAt);
        const target = invocation.target
            ? ` <span class="cw-drawer-tool-target">${text(invocation.target)}</span>`
            : '';
        return `<li class="cw-drawer-tool" data-tool-status="${text(invocation.status)}">`
            + `<span class="cw-drawer-tool-name">${text(invocation.name)}</span>${target}`
            + `<span class="cw-drawer-tool-times">${text(started)}`
            + `${completed ? ` → ${text(completed)}` : ''}</span>`
            + `<span class="cw-chip">${text(toolStatusLabel(invocation.status, ended))}</span></li>`;
    }).join('');
    const truncated = execution.truncatedCount > 0
        ? `<p class="cw-drawer-muted" data-drawer-truncated>+${execution.truncatedCount} more tool calls `
            + '(raise <code>chatwizard.agents.details.eventLimit</code> to see them)</p>'
        : '';
    return `<ul class="cw-drawer-tools">${rows}</ul>${truncated}`;
}

function renderPlannerSteps(details: AgentDetails): string {
    const steps = details.execution.plannerSteps ?? [];
    if (steps.length === 0) {
        return `<p class="cw-drawer-muted" data-drawer-empty="planner">${text(DRAWER_EMPTY_COPY.planner)}</p>`;
    }
    const rows = steps.map((step) => `<li data-step-state="${text(step.state)}">`
        + `<span class="cw-drawer-step-label">${text(step.label)}</span>`
        + `<span class="cw-chip">${text(step.state)}</span></li>`).join('');
    return `<ol class="cw-drawer-steps">${rows}</ol>`;
}

function renderExecutionPanel(details: AgentDetails): string {
    if (unavailable(details, 'execution')) {
        return renderUnavailable();
    }
    const execution = details.execution;
    const progress = `<p class="cw-drawer-progress" data-drawer-progress>`
        + `${text(progressText(execution.progress))}</p>`;
    const operation = execution.currentOperation
        ? `<p class="cw-drawer-operation" data-drawer-operation>`
            + `<span class="cw-drawer-muted">now:</span> ${text(execution.currentOperation)}</p>`
        : '';
    const counts = execution.timeline.map((point) => point.count);
    const activity = execution.timeline.length > 0
        ? renderBars(counts, `activity per bucket: ${counts.join(', ')}`, 'data-drawer-timeline')
        : `<p class="cw-drawer-muted" data-drawer-empty="activity">${text(DRAWER_EMPTY_COPY.activity)}</p>`;
    return `<h4 class="cw-drawer-subheading">Progress</h4>${progress}`
        + `<h4 class="cw-drawer-subheading">Planner steps</h4>${renderPlannerSteps(details)}`
        + `<h4 class="cw-drawer-subheading">Activity</h4>${activity}`
        + (operation ? `<h4 class="cw-drawer-subheading">Current operation</h4>${operation}` : '')
        + `<h4 class="cw-drawer-subheading">Tool invocations</h4>${renderToolList(details)}`;
}


/* ── Resources ────────────────────────────────────────────────────────────── */

function renderResourcesPanel(details: AgentDetails): string {
    if (unavailable(details, 'resources')) {
        return renderUnavailable();
    }
    const resources = details.resources;
    const tokens = resources.tokens;
    const estimated = tokens.estimated ? 'est. ' : '';
    const cost = formatCostUsd(resources.estimatedCostUsd);
    const rows: string[] = [
        renderFact('Input', text(`${estimated}${formatTokenCount(tokens.input)}`)),
        renderFact('Output', text(`${estimated}${formatTokenCount(tokens.output)}`)),
        renderFact('Total', `${text(`${estimated}${formatTokenCount(tokens.total)}`)}`
            + ` <span class="cw-drawer-muted">${text(`${tokens.level} level`)}</span>`,
        'data-drawer-tokens'),
        renderFact('Cost', cost
            ? text(`est. ${cost}`)
            : `<span class="cw-drawer-muted">${text(DRAWER_EMPTY_COPY.cost)}</span>`),
    ];
    const series = renderBars(resources.tokenSeries,
        `estimated tokens per bucket: ${resources.tokenSeries.join(', ')}`, 'data-drawer-series');
    const context = resources.contextUtilization
        ? `<p data-drawer-context>${text(`${formatTokenCount(resources.contextUtilization.usedTokens)} of `
            + `${formatTokenCount(resources.contextUtilization.windowTokens)} tokens used`)}</p>`
        : `<p class="cw-drawer-muted" data-drawer-empty="context">${text(DRAWER_EMPTY_COPY.context)}</p>`;
    return `<dl class="cw-drawer-facts">${rows.join('')}</dl>`
        + '<h4 class="cw-drawer-subheading">Tokens over time (est.)</h4>'
        + series
        + '<h4 class="cw-drawer-subheading">Context utilisation</h4>'
        + context;
}


/* ── Health ───────────────────────────────────────────────────────────────── */

function renderErrors(details: AgentDetails): string {
    const health = details.health;
    // A section that could not read events must not claim "no errors recorded".
    if (unavailable(details, 'execution')) {
        return `<p class="cw-drawer-muted" role="note" data-drawer-errors-unavailable>${text(PRUNED_NOTICE)}</p>`;
    }
    if (health.errors.length === 0) {
        return `<p class="cw-drawer-muted" data-drawer-empty="errors">${text(DRAWER_EMPTY_COPY.errors)}</p>`;
    }
    const rows = health.errors.map((error) => {
        const at = formatDateClock(error.at) ?? error.at;
        return '<li data-error-at="' + text(error.at) + '">'
            + `<span class="cw-drawer-tool-times">${text(at)}</span> `
            + (error.severity ? `<span class="cw-chip">${text(error.severity)}</span> ` : '')
            + `${text(error.message)}</li>`;
    }).join('');
    const truncated = health.errorsTruncated > 0
        ? `<p class="cw-drawer-muted">+${health.errorsTruncated} more errors</p>`
        : '';
    return `<ul class="cw-drawer-errors">${rows}</ul>${truncated}`;
}

function renderRepeated(details: AgentDetails): string {
    const repeated = details.health.repeatedOperations;
    if (repeated.length === 0) {
        return `<p class="cw-drawer-muted" data-drawer-empty="repeated">${text(DRAWER_EMPTY_COPY.repeated)}</p>`;
    }
    const rows = repeated.map((entry) => '<li data-repeat-count="' + text(String(entry.count)) + '">'
        + `<span class="cw-drawer-tool-name">${text(entry.signature)}</span> `
        + `<span class="cw-chip">×${text(String(entry.count))}</span></li>`).join('');
    return `<ul class="cw-drawer-repeats">${rows}</ul>`;
}

/** Which acknowledgement action the drawer offers — the Phase 7 workflow (§R21). */
export function drawerAcknowledgementFor(details: AgentDetails): 'acknowledge' | 'unacknowledge' | undefined {
    const overview = details.overview;
    if (overview.conversation) { return undefined; }
    if (overview.acknowledged) { return 'unacknowledge'; }
    if (overview.status === 'failed') { return 'acknowledge'; }
    return undefined;
}

function renderAcknowledgement(details: AgentDetails): string {
    const action = drawerAcknowledgementFor(details);
    const state = details.overview.acknowledged ? 'Acknowledged' : 'Not acknowledged';
    const title = action === 'unacknowledge'
        ? 'Undo the acknowledgement — the failure returns to Live'
        : 'Mark this failure as seen: it leaves Live and stays in Completed and All';
    const button = action
        ? `<button type="button" class="cw-ack" data-ack-id="${text(details.executionId)}"`
            + ` data-ack-acknowledged="${action === 'unacknowledge' ? 'true' : 'false'}"`
            + ` aria-pressed="${action === 'unacknowledge' ? 'true' : 'false'}"`
            + ` title="${text(title)}">`
            + `${action === 'unacknowledge' ? 'Unacknowledge' : 'Acknowledge'}</button>`
        : '';
    return `<p class="cw-drawer-ack" data-drawer-acknowledged="${details.overview.acknowledged ? 'true' : 'false'}">`
        + `<span class="cw-drawer-muted">${text(state)}</span>${button}</p>`;
}

function renderHealthPanel(details: AgentDetails): string {
    const health = details.health;
    const since = health.sinceLastActivityMs !== undefined
        ? formatDuration(health.sinceLastActivityMs)
        : 'not recorded';
    const stall = health.stall
        ? `<p class="cw-drawer-stall" data-drawer-stall="${text(health.stall.basis)}" role="note">`
            + `<strong>Stalled</strong> — ${text(health.stall.detail)}</p>`
        : '';
    const lastActivity = details.overview.lastActivityAt
        ? `<span title="${text(details.overview.lastActivityAt)}">${text(since)}</span>`
        : text(since);
    return `<dl class="cw-drawer-facts">`
        + renderFact('Last activity', lastActivity, 'data-drawer-last-activity')
        + '</dl>'
        + stall
        + '<h4 class="cw-drawer-subheading">Repeated operations</h4>' + renderRepeated(details)
        + '<h4 class="cw-drawer-subheading">Errors</h4>' + renderErrors(details)
        + '<h4 class="cw-drawer-subheading">Acknowledgement</h4>' + renderAcknowledgement(details);
}


/* ── The drawer ───────────────────────────────────────────────────────────── */

function renderTabs(selected: AgentDetailsSection): string {
    const tabs = AGENT_DETAILS_SECTIONS.map((section) => {
        const active = section === selected;
        return `<button type="button" role="tab" class="cw-drawer-tab${active ? ' cw-drawer-tab-active' : ''}"`
            + ` id="cw-drawer-tab-${section}" data-drawer-section="${section}"`
            + ` aria-controls="cw-drawer-panel-${section}"`
            + ` aria-selected="${active ? 'true' : 'false'}" tabindex="${active ? '0' : '-1'}">`
            + `${text(AGENT_SECTION_LABELS[section])}</button>`;
    }).join('');
    return `<div class="cw-drawer-tabs" role="tablist" aria-label="Detail sections">${tabs}</div>`;
}

function renderPanel(
    section: AgentDetailsSection,
    selected: AgentDetailsSection,
    details: AgentDetails,
    now: Date,
): string {
    const hidden = section === selected ? '' : ' hidden';
    const body = section === 'overview'
        ? renderOverviewPanel(details, now)
        : section === 'execution'
            ? renderExecutionPanel(details)
            : section === 'resources'
                ? renderResourcesPanel(details)
                : renderHealthPanel(details);
    return `<section class="cw-drawer-panel" id="cw-drawer-panel-${section}" role="tabpanel"`
        + ` aria-labelledby="cw-drawer-tab-${section}" data-drawer-panel="${section}"${hidden}>`
        + `<h3 class="cw-drawer-heading" tabindex="-1" data-drawer-heading="${section}">`
        + `${text(AGENT_SECTION_LABELS[section])}</h3>${body}</section>`;
}

function renderHead(state: AgentDrawerState, details: AgentDetails): string {
    const back = state.layout === 'narrow'
        ? '<button type="button" class="cw-drawer-back" data-drawer-back'
            + ' title="Back to the agents grid">← Back</button>'
        : '';
    const demo = details.isDemo
        ? '<span class="cw-badge-demo" title="Synthetic data — the demo source is enabled">DEMO</span>'
        : '';
    return `<div class="cw-drawer-head">${back}`
        + `<h2 class="cw-drawer-title" id="cw-drawer-title" tabindex="-1" data-drawer-title>`
        + `${text(details.overview.goal)}</h2>${demo}`
        + '<button type="button" class="cw-drawer-close" data-drawer-close'
        + ' aria-label="Close details" title="Close details (Esc)">✕</button></div>'
        + `<p class="cw-drawer-sub" data-drawer-sub>${text(details.overview.actor.label)}`
        + `${details.overview.model ? ` · ${text(details.overview.model)}` : ''}`
        + ` · ${text(details.overview.parentSessionId)}</p>`;
}

/**
 * The drawer. `wide` renders beside the grid; `narrow` is the whole main
 * region with a **Back** button (the section's own layout class does the rest).
 */
export function renderAgentDrawer(options: AgentDrawerRenderOptions): string {
    const { state, details, now } = options;
    if (state.open !== true) { return ''; }
    const executionId = state.executionId ?? details.executionId;
    if (!executionId) { return ''; }
    const layout = state.layout === 'narrow' ? 'narrow' : 'wide';
    const selected = isAgentDetailsSection(state.focus) ? state.focus : 'overview';
    const panels = AGENT_DETAILS_SECTIONS
        .map((section) => renderPanel(section, selected, details, now))
        .join('');
    return `<aside class="cw-drawer cw-drawer-${layout}" id="cw-agent-drawer" role="complementary"`
        + ` aria-label="Execution details" data-drawer-id="${text(executionId)}"`
        + ` data-drawer-layout="${layout}"`
        + ` data-drawer-return="${text(state.returnFocusTo ?? executionId)}">`
        + renderHead(state, details)
        + renderTabs(selected)
        + `<div class="cw-drawer-panels">${panels}</div>`
        + '</aside>';
}


/* ── Drawer CSS (theme variables only; no motion, no external asset) ─────── */

/**
 * The drawer's styles.
 *
 * `wide` sits beside the grid at 320–420 px and never changes the grid's
 * density tier; `narrow` takes the whole main region. Only `--vscode-*` /
 * `--cw-*` tokens are used, so light/dark/high-contrast need no extra rules.
 */
export function agentDrawerCss(): string {
    return `
.cw-agents-body { display: block; min-width: 0; }
.cw-agents-body-wide {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(320px, 420px);
  gap: 14px;
  align-items: start;
  min-width: 0;
}
.cw-agents-body-wide > .cw-agent-panel,
.cw-agents-body-wide > .cw-agents-state { min-width: 0; }
.cw-drawer {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  padding: 10px 12px 14px;
  border: 1px solid var(--cw-border-strong, rgba(128,128,128,0.4));
  border-radius: var(--cw-radius, 8px);
  background: var(--cw-surface-raised, rgba(128,128,128,0.08));
  color: inherit;
}
.cw-drawer-wide { position: sticky; top: 10px; max-height: calc(100vh - 40px); overflow-y: auto; }
.cw-drawer-narrow { width: 100%; }
.cw-drawer-head { display: flex; align-items: flex-start; gap: 8px; min-width: 0; }
.cw-drawer-title {
  flex: 1 1 auto;
  margin: 0;
  font-size: 1em;
  font-weight: 600;
  line-height: 1.35;
  word-break: break-word;
}
.cw-drawer-title:focus { outline: none; }
.cw-drawer-sub { margin: 0; font-size: 0.8em; opacity: 0.7; word-break: break-word; }
.cw-drawer-back, .cw-drawer-close, .cw-drawer-action, .cw-drawer-tab {
  font: inherit;
  color: inherit;
  cursor: pointer;
  border-radius: var(--cw-radius-sm, 5px);
}
.cw-drawer-back {
  flex: 0 0 auto;
  padding: 3px 9px;
  border: 1px solid var(--cw-border-strong, rgba(128,128,128,0.4));
  background: transparent;
  font-size: 0.84em;
  white-space: nowrap;
}
.cw-drawer-close {
  flex: 0 0 auto;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 1px solid transparent;
  background: transparent;
  font-size: 0.9em;
  line-height: 1;
}
.cw-drawer-close:hover, .cw-drawer-back:hover { background: var(--cw-surface-subtle, rgba(128,128,128,0.18)); }
.cw-drawer-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  border-bottom: 1px solid var(--cw-border, rgba(128,128,128,0.2));
}
.cw-drawer-tab {
  padding: 4px 10px;
  border: none;
  border-bottom: 2px solid transparent;
  background: transparent;
  font-size: 0.86em;
  white-space: nowrap;
}
.cw-drawer-tab:hover { background: var(--cw-surface-subtle, rgba(128,128,128,0.18)); }
.cw-drawer-tab[aria-selected="true"] {
  border-bottom-color: var(--cw-accent, #5B8AF5);
  font-weight: 600;
}
.cw-drawer-tab:focus-visible,
.cw-drawer-back:focus-visible,
.cw-drawer-close:focus-visible,
.cw-drawer-action:focus-visible,
.cw-drawer-heading:focus-visible,
.cw-drawer .cw-ack:focus-visible {
  outline: 2px solid var(--vscode-focusBorder, var(--cw-accent, #5B8AF5));
  outline-offset: -2px;
}
.cw-drawer-panels { display: flex; flex-direction: column; min-width: 0; }
.cw-drawer-panel { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.cw-drawer-panel[hidden] { display: none; }
.cw-drawer-heading { margin: 0; font-size: 0.92em; font-weight: 600; }
.cw-drawer-heading:focus { outline: none; }
.cw-drawer-subheading {
  margin: 8px 0 0;
  font-size: 0.76em;
  font-weight: 600;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  opacity: 0.65;
}
.cw-drawer-facts { display: flex; flex-direction: column; gap: 3px; margin: 0; }
.cw-drawer-fact { display: grid; grid-template-columns: 88px minmax(0, 1fr); gap: 6px; min-width: 0; }
.cw-drawer-fact dt { font-size: 0.78em; opacity: 0.65; }
.cw-drawer-fact dd { margin: 0; min-width: 0; word-break: break-word; }
.cw-drawer-fact code { font-family: var(--vscode-editor-font-family, monospace); font-size: 0.86em; }
.cw-drawer-action {
  margin-left: 8px;
  padding: 1px 8px;
  border: 1px dashed var(--cw-border-strong, rgba(128,128,128,0.4));
  background: transparent;
  font-size: 0.82em;
  white-space: nowrap;
}
.cw-drawer-action:hover { border-style: solid; background: var(--cw-surface-subtle, rgba(128,128,128,0.18)); }
.cw-drawer-muted { font-size: 0.82em; opacity: 0.72; margin: 0; word-break: break-word; }
.cw-drawer-pruned, .cw-drawer-stall {
  padding: 6px 8px;
  border-left: 3px solid var(--vscode-editorWarning-foreground, #cca700);
  background: var(--cw-surface-subtle, rgba(128,128,128,0.12));
  opacity: 1;
}
.cw-drawer-series svg { display: block; width: 100%; max-width: 220px; height: 28px; }
.cw-drawer-series rect { fill: var(--cw-accent, #5B8AF5); opacity: 0.65; }
.cw-drawer-tools, .cw-drawer-steps, .cw-drawer-errors, .cw-drawer-repeats {
  display: flex;
  flex-direction: column;
  gap: 3px;
  margin: 0;
  padding: 0;
  list-style: none;
  font-size: 0.84em;
}
.cw-drawer-tools li, .cw-drawer-steps li, .cw-drawer-errors li, .cw-drawer-repeats li {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 5px;
  min-width: 0;
  padding: 2px 0;
  border-bottom: 1px solid var(--cw-border, rgba(128,128,128,0.12));
}
.cw-drawer-tool-name { font-family: var(--vscode-editor-font-family, monospace); font-size: 0.92em; }
.cw-drawer-tool-target {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  opacity: 0.8;
}
.cw-drawer-tool-times { margin-left: auto; font-variant-numeric: tabular-nums; opacity: 0.7; font-size: 0.92em; }
.cw-drawer-steps li[data-step-state="done"] .cw-chip { opacity: 0.75; }
.cw-drawer-steps li[data-step-state="active"] .cw-drawer-step-label { font-weight: 600; }
.cw-drawer-ack { display: flex; align-items: center; gap: 8px; margin: 0; font-size: 0.86em; }
.cw-drawer-ack .cw-ack { margin-left: auto; }
`;
}

