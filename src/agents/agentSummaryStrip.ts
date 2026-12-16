/**
 * src/agents/agentSummaryStrip.ts
 *
 * The **mode-aware header strip and legend** (work plan Phase 6).
 *
 * Answers "how bad is it?" (Live) and "how did it go?" (Completed) before a
 * single card is read. Three rules make it trustworthy:
 *
 *  1. **It is derived, never recomputed by the webview.** Every number comes
 *     from `AgentAggregate` (the engine's per-mode aggregate), so the strip and
 *     the grid can never disagree — the panel posts `{ summary, filteredSummary }`.
 *  2. **The encodings are the only mappings.** Chips and legend entries read
 *     `agentStatusEncoding.ts` / `agentOutcomeEncoding.ts`, exactly like cards.
 *  3. **Nothing is silently upgraded.** `~` marks a mean that includes heuristic
 *     progress, `est.` marks derived tokens and cost, `unknown` stays its own
 *     bucket, `DEMO` is a text badge and a reconstructed row is a "partial
 *     record" — never a success and never hidden.
 *
 * Pure: no `vscode`, no DOM, no clock.
 */

import { escapeHtml } from '../views/sessionRenderer';
import { formatCostUsd, formatDuration, formatTokenCount } from './agentCardRenderer';
import { AGENT_OUTCOME_ENCODINGS, AGENT_OUTCOME_ORDER } from './agentOutcomeEncoding';
import { AGENT_STATUS_ENCODINGS, AGENT_STATUS_ORDER } from './agentStatusEncoding';
import { AgentAggregate, AgentOutcomeKind, AgentStatus, AgentViewMode } from './types';

/** A count chip's accessible/visible text: `18 running`. */
function chipText(label: string, count: number): string {
    return `${count} ${label}`;
}

/** Statuses with a non-zero count, in the documented order. */
function statusCountsOf(summary: AgentAggregate): Array<{ status: AgentStatus; count: number }> {
    return AGENT_STATUS_ORDER
        .map((status) => ({ status, count: summary.statusCounts[status] ?? 0 }))
        .filter((entry) => entry.count > 0);
}

/** Outcomes with a non-zero count, in the documented order. */
function outcomeCountsOf(summary: AgentAggregate): Array<{ kind: AgentOutcomeKind; count: number }> {
    return AGENT_OUTCOME_ORDER
        .map((kind) => ({ kind, count: summary.outcomeCounts?.[kind] ?? 0 }))
        .filter((entry) => entry.count > 0);
}

/**
 * The Live line, in plain text: `27 need attention · 18 running · 4 waiting · …`.
 *
 * The total is the scope's size — the strip's six or seven numbers always add
 * up, and each chip breaks the total down instead of adding a second claim.
 */
export function liveSummaryText(summary: AgentAggregate): string {
    const parts = [`${summary.total} need attention`];
    for (const { status, count } of statusCountsOf(summary)) {
        parts.push(chipText(AGENT_STATUS_ENCODINGS[status].chipLabel, count));
    }
    return parts.join(' · ');
}

/** The Completed line, in plain text: `12 completed · 9 succeeded · 2 failed · 1 partial`. */
export function completedSummaryText(summary: AgentAggregate): string {
    const parts = [`${summary.total} completed`];
    for (const { kind, count } of outcomeCountsOf(summary)) {
        parts.push(chipText(AGENT_OUTCOME_ENCODINGS[kind].chipLabel, count));
    }
    return parts.join(' · ');
}

/** The success-rate sentence: `75% success · 9 of 12 with known outcome`. */
export function successRateText(summary: AgentAggregate): string {
    const rate = summary.successRate;
    if (!rate || rate.percent === null) { return 'no known outcome yet'; }
    const succeeded = summary.outcomeCounts?.succeeded ?? 0;
    return `${rate.percent}% success · ${succeeded} of ${rate.knownCount} with known outcome`;
}

/**
 * Every line the strip states, in render order. `all` carries both blocks —
 * the Live block answers "how bad is it", the Completed block "how did it go".
 */
export function summaryTextLines(summary: AgentAggregate): string[] {
    if (summary.mode === 'live') { return [liveSummaryText(summary)]; }
    if (summary.mode === 'completed') { return [completedSummaryText(summary)]; }
    return [liveSummaryText(summary), completedSummaryText(summary)];
}

/** The whole strip as one string — the `data-summary-text` attribute and its accessible name. */
export function summaryText(summary: AgentAggregate): string {
    return summaryTextLines(summary).join(' · ');
}

/* ── Rendering helpers ────────────────────────────────────────────────────── */

function attribute(value: string): string {
    return escapeHtml(value);
}

/**
 * One count chip. A zero count is **rendered but dimmed** — the layout must not
 * jump when a status appears or disappears — and kept out of the header's
 * reading (`aria-hidden`), so the strip reads as `27 need attention · 18
 * running · …` and not as a wall of zeros.
 *
 * A non-zero **status** chip is also a filter control (Phase 7 manual step 6):
 * clicking it toggles that status in the filter, with `aria-pressed` carrying
 * the current state. Outcome chips stay informative — the filter dimensions are
 * the five R10–R14 ones, not a second classification.
 */
function renderCountChip(
    label: string,
    count: number,
    className: string,
    icon: string,
    shape: string,
    options: { status?: AgentStatus; pressed?: boolean; colourVar?: string } = {},
): string {
    const zero = count === 0;
    const role = !zero && options.status
        ? ` data-filter-status="${options.status}" aria-pressed="${options.pressed ? 'true' : 'false'}"`
            + ` title="Filter by ${attribute(label)}"`
        : '';
    const tag = !zero && options.status ? 'button' : 'span';
    const type = tag === 'button' ? ' type="button"' : '';
    // The colour comes from the encoding table either way; as an inline style it
    // also survives the button's user-agent colour (one definition, no override).
    const colour = options.colourVar ? ` style="color:${attribute(options.colourVar)}"` : '';
    return `<${tag}${type} class="cw-summary-chip ${className}${zero ? ' cw-chip-zero' : ''}"${colour}`
        + ` data-shape="${attribute(shape)}" data-chip-count="${count}"${zero ? ' aria-hidden="true"' : ''}${role}>`
        + `<span class="cw-summary-chip-icon" aria-hidden="true">${icon}</span>`
        + `<span class="cw-summary-chip-text">${escapeHtml(chipText(label, count))}</span></${tag}>`;
}

/** A stacked composition bar; the segments carry the same classes as the cards. */
function renderCompositionBar(
    total: number,
    segments: ReadonlyArray<{ count: number; className: string; label: string }>,
    label: string,
): string {
    const safeTotal = total > 0 ? total : 0;
    if (safeTotal === 0) { return ''; }
    const parts: string[] = [];
    const described: string[] = [];
    for (const segment of segments) {
        if (segment.count <= 0) { continue; }
        const width = Math.round((segment.count / safeTotal) * 1000) / 10;
        parts.push(`<span class="cw-summary-seg ${segment.className}" style="width:${width}%"></span>`);
        described.push(segment.label);
    }
    if (parts.length === 0) { return ''; }
    return `<span class="cw-summary-bar" role="img" aria-label="${attribute(`${label}: ${described.join(', ')}`)}">`
        + `${parts.join('')}</span>`;
}

/** `est. 1,234 tokens · est. $0.42` — the prefixes are the honesty markers. */
function tokensText(summary: AgentAggregate): string {
    if (summary.tokens.total <= 0 && summary.tokens.estimatedCostUsd === undefined) { return ''; }
    const estimated = summary.estimatedTokenCount > 0 ? 'est. ' : '';
    const tokens = `${estimated}${formatTokenCount(summary.tokens.total)} tokens`;
    const cost = summary.tokens.estimatedCostUsd !== undefined
        ? ` · est. ${formatCostUsd(summary.tokens.estimatedCostUsd)}`
        : '';
    return tokens + cost;
}

/**
 * The Live progress ring. `~` appears when at least one contributor is a phase
 * heuristic — the mean must not look more precise than its worst input.
 */
function renderProgressRing(summary: AgentAggregate): string {
    const progress = summary.overallProgress;
    if (progress.percent === null) {
        return '<span class="cw-summary-ring cw-summary-ring-unknown" data-progress="unknown"'
            + ' title="mean progress unavailable — no card reports progress">…</span>';
    }
    const percent = progress.percent;
    const heuristic = progress.heuristicCount > 0;
    const text = `${heuristic ? '~' : ''}${percent}%`;
    const title = `mean progress ${text} · ${progress.knownCount} of ${summary.total} report progress`
        + (heuristic ? ` · ${progress.heuristicCount} estimated from the phase heuristic` : '');
    const fill = heuristic ? 'cw-summary-ring-fill cw-summary-ring-heuristic' : 'cw-summary-ring-fill';
    return `<span class="cw-summary-ring" data-progress="${percent}" data-heuristic="${heuristic ? 'true' : 'false'}"`
        + ` title="${attribute(title)}"><svg viewBox="0 0 36 36" aria-hidden="true" focusable="false">`
        + '<circle class="cw-summary-ring-track" cx="18" cy="18" r="15.9155"></circle>'
        + `<circle class="${fill}" cx="18" cy="18" r="15.9155" pathLength="100"`
        + ` stroke-dasharray="${percent} 100"></circle></svg>`
        + `<span class="cw-summary-ring-text">${escapeHtml(text)}</span></span>`;
}

/* ── The two mode blocks ──────────────────────────────────────────────────── */

/** Live: total · status chips · composition bar · progress ring · tokens · acknowledged. */
function renderLiveBlock(summary: AgentAggregate, options: AgentSummaryStripOptions): string {
    const chips = AGENT_STATUS_ORDER.map((status) => {
        const encoding = AGENT_STATUS_ENCODINGS[status];
        return renderCountChip(
            encoding.chipLabel,
            summary.statusCounts[status] ?? 0,
            encoding.className,
            encoding.icon,
            encoding.shape,
            options.interactive === false
                ? { colourVar: encoding.colourVar }
                : { status, pressed: options.activeStatuses?.includes(status) === true, colourVar: encoding.colourVar },
        );
    }).join('');
    const segments = AGENT_STATUS_ORDER.map((status) => ({
        count: summary.statusCounts[status] ?? 0,
        className: AGENT_STATUS_ENCODINGS[status].className,
        label: AGENT_STATUS_ENCODINGS[status].chipLabel,
    }));
    const tokens = tokensText(summary);
    const acknowledged = summary.acknowledgedCount > 0
        ? `<span class="cw-summary-note" title="failures the user already dismissed — they stay in All">`
            + `${summary.acknowledgedCount} acknowledged</span>`
        : '';
    return '<div class="cw-summary-row" data-summary-block="live">'
        + `<span class="cw-summary-total"><span class="cw-summary-number">${summary.total}</span> need attention</span>`
        + `<span class="cw-summary-chips">${chips}</span>`
        + renderCompositionBar(summary.total, segments, 'Status composition')
        + renderProgressRing(summary)
        + (tokens ? `<span class="cw-summary-cost">${escapeHtml(tokens)}</span>` : '')
        + acknowledged
        + '</div>';
}

/** Completed: total · outcome chips · composition bar · success rate · duration · tokens. */
function renderCompletedBlock(summary: AgentAggregate): string {
    const chips = AGENT_OUTCOME_ORDER.map((kind) => {
        const encoding = AGENT_OUTCOME_ENCODINGS[kind];
        return renderCountChip(encoding.chipLabel, summary.outcomeCounts?.[kind] ?? 0, encoding.className, encoding.icon, encoding.shape);
    }).join('');
    const segments = AGENT_OUTCOME_ORDER.map((kind) => ({
        count: summary.outcomeCounts?.[kind] ?? 0,
        className: AGENT_OUTCOME_ENCODINGS[kind].className,
        label: AGENT_OUTCOME_ENCODINGS[kind].chipLabel,
    }));
    const rate = summary.successRate;
    const rateAttributes = `data-success-rate="${rate?.percent ?? 'null'}" data-known-outcomes="${rate?.knownCount ?? 0}"`;
    const rateTitle = rate && rate.percent !== null
        ? `${rate.percent}% of the ${rate.knownCount} executions with a known outcome succeeded — `
            + 'unknown outcomes are excluded from both sides of the rate'
        : 'no execution in this range has a known outcome — never shown as 0 %';
    const duration = summary.totalDurationMs !== undefined && summary.totalDurationMs > 0
        ? `<span class="cw-summary-duration" title="summed duration of the finished rows">`
            + `${formatDuration(summary.totalDurationMs)} total run time</span>`
        : '';
    const tokens = tokensText(summary);
    return '<div class="cw-summary-row" data-summary-block="completed">'
        + `<span class="cw-summary-total"><span class="cw-summary-number">${summary.total}</span> completed</span>`
        + `<span class="cw-summary-chips">${chips}</span>`
        + renderCompositionBar(summary.total, segments, 'Outcome composition')
        + `<span class="cw-summary-rate" ${rateAttributes} title="${attribute(rateTitle)}">`
        + `${escapeHtml(successRateText(summary))}</span>`
        + duration
        + (tokens ? `<span class="cw-summary-cost">${escapeHtml(tokens)}</span>` : '')
        + '</div>';
}

/** Honesty markers shared by the strip: `demo data`, `n reconstructed`. */
function renderMarkers(summary: AgentAggregate): string {
    const markers: string[] = [];
    if (summary.mode !== 'live' && summary.reconstructedCount > 0) {
        markers.push(`<span class="cw-summary-marker" title="pieced together from persisted artifacts — a partial record">`
            + `${summary.reconstructedCount} reconstructed</span>`);
    }
    if (summary.demoCount > 0) {
        markers.push('<span class="cw-summary-marker cw-summary-marker-demo" title="synthetic data — the demo source is enabled">demo data</span>');
    }
    return markers.length > 0 ? `<span class="cw-summary-markers">${markers.join('')}</span>` : '';
}

/* ── The strip & the legend ───────────────────────────────────────────────── */

/** How the strip may be rendered (Phase 7 makes the status chips controls). */
export interface AgentSummaryStripOptions {
    /** `false` renders every chip as inert text (tests, print-style dumps). */
    interactive?: boolean;
    /** The statuses currently in the filter — drives each chip's `aria-pressed`. */
    activeStatuses?: readonly AgentStatus[];
}

/**
 * The header strip for one mode. `summary` is the engine's aggregate for the
 * cards on screen, so the strip never states a number the grid contradicts.
 */
export function renderSummaryStrip(summary: AgentAggregate, options: AgentSummaryStripOptions = {}): string {
    const blocks = summary.mode === 'completed'
        ? [renderCompletedBlock(summary)]
        : summary.mode === 'live'
            ? [renderLiveBlock(summary, options)]
            : [renderLiveBlock(summary, options), renderCompletedBlock(summary)];
    const text = summaryText(summary);
    return `<section class="cw-summary-strip" role="group" aria-label="${attribute(text)}"`
        + ` data-summary-mode="${summary.mode}" data-summary-text="${attribute(text)}">`
        + `<div class="cw-summary-blocks">${blocks.join('')}</div>${renderMarkers(summary)}</section>`;
}

/** One legend row: the mark, its name, and what it means. */
function renderLegendEntry(icon: string, shape: string, className: string, label: string, explanation: string): string {
    return '<li class="cw-legend-entry">'
        + `<span class="cw-legend-icon ${className}" data-shape="${attribute(shape)}" aria-hidden="true">${icon}</span>`
        + `<span class="cw-legend-label">${escapeHtml(label)}</span>`
        + `<span class="cw-legend-text">${escapeHtml(explanation)}</span></li>`;
}

/**
 * The collapsible legend, **mode-aware**: Live explains the statuses it draws,
 * Completed explains the outcomes, All explains both. A legend that lists
 * symbols the page never shows is noise — and a reader who cannot find the mark
 * they see is worse off than one with no legend at all.
 *
 * A native `<details>` element: keyboard operable and open/close state handled
 * by the browser, so the strip needs no JavaScript of its own.
 */
export function renderAgentLegend(mode: AgentViewMode): string {
    const groups: string[] = [];
    if (mode !== 'completed') {
        const entries = AGENT_STATUS_ORDER.map((status) => {
            const encoding = AGENT_STATUS_ENCODINGS[status];
            return renderLegendEntry(encoding.icon, encoding.shape, encoding.className, encoding.label, encoding.explanation);
        }).join('');
        groups.push('<div class="cw-legend-group" data-legend-group="status">'
            + '<p class="cw-legend-title">Status</p>'
            + `<ul class="cw-legend-list" role="list">${entries}</ul></div>`);
    }
    if (mode !== 'live') {
        const entries = AGENT_OUTCOME_ORDER.map((kind) => {
            const encoding = AGENT_OUTCOME_ENCODINGS[kind];
            return renderLegendEntry(encoding.icon, encoding.shape, encoding.className, encoding.label, encoding.explanation);
        }).join('');
        groups.push('<div class="cw-legend-group" data-legend-group="outcome">'
            + '<p class="cw-legend-title">Outcome</p>'
            + `<ul class="cw-legend-list" role="list">${entries}</ul></div>`);
    }
    const note = '<p class="cw-legend-note">'
        + '<span class="cw-legend-token">~</span> estimated progress (phase heuristic) · '
        + '<span class="cw-legend-token">est.</span> estimated tokens or cost · '
        + '<span class="cw-legend-token">dashed</span> partial record — reconstructed from what the tool left behind · '
        + '<span class="cw-legend-token">DEMO</span> synthetic data'
        + '</p>';
    return '<details class="cw-legend">'
        + '<summary class="cw-legend-summary">Legend</summary>'
        + `<div class="cw-legend-body">${groups.join('')}${note}</div></details>`;
}

/* ── Section CSS ──────────────────────────────────────────────────────────── */

/**
 * Strip + legend styles. Theme variables only, no motion, one flex column —
 * the strip is a header, not a chart.
 */
export function agentSummaryStripCss(): string {
    return `
.cw-summary-strip { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.cw-summary-blocks { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.cw-summary-row { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; font-size: 0.82em; min-width: 0; }
.cw-summary-total { font-weight: 600; white-space: nowrap; }
.cw-summary-number { font-variant-numeric: tabular-nums; }
.cw-summary-chips { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 4px; min-width: 0; }
.cw-summary-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 0 6px 0 5px;
  border: 1px solid var(--cw-border, rgba(128,128,128,0.2));
  border-radius: 10px;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.cw-summary-chip-icon { font-size: 0.9em; line-height: 1; }
/* A status chip is a filter control (Phase 7); outcome chips stay informative. */
button.cw-summary-chip {
  background: transparent;
  font: inherit;
  font-size: 1em;
  cursor: pointer;
}
button.cw-summary-chip:hover { border-color: var(--cw-border-strong, rgba(128,128,128,0.4)); }
button.cw-summary-chip[aria-pressed="true"] {
  background: var(--cw-surface-subtle, rgba(128,128,128,0.18));
  border-color: var(--cw-accent, #5B8AF5);
  font-weight: 600;
}
button.cw-summary-chip:focus-visible {
  outline: 2px solid var(--vscode-focusBorder, var(--cw-accent, #5B8AF5));
  outline-offset: -1px;
}
.cw-chip-zero { opacity: 0.35; }
.cw-summary-bar {
  display: inline-flex;
  width: 96px;
  height: 6px;
  border-radius: 3px;
  overflow: hidden;
  background: var(--cw-border, rgba(128,128,128,0.2));
}
.cw-summary-seg { height: 100%; }
.cw-summary-ring {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  flex: 0 0 auto;
}
.cw-summary-ring svg { position: absolute; top: 0; left: 0; width: 34px; height: 34px; transform: rotate(-90deg); }
.cw-summary-ring-track { fill: none; stroke: var(--cw-border-strong, rgba(128,128,128,0.4)); stroke-width: 4; }
.cw-summary-ring-fill { fill: none; stroke: var(--cw-accent, #5B8AF5); stroke-width: 4; }
.cw-summary-ring-heuristic { opacity: 0.6; }
.cw-summary-ring-text { font-size: 0.72em; font-variant-numeric: tabular-nums; }
.cw-summary-ring-unknown { opacity: 0.75; font-size: 1.1em; }
.cw-summary-rate, .cw-summary-cost, .cw-summary-duration, .cw-summary-note { white-space: nowrap; opacity: 0.85; }
.cw-summary-rate { font-variant-numeric: tabular-nums; }
.cw-summary-markers { display: inline-flex; flex-wrap: wrap; gap: 6px; font-size: 0.76em; }
.cw-summary-marker {
  padding: 0 6px;
  border: 1px dashed var(--cw-border-strong, rgba(128,128,128,0.4));
  border-radius: var(--cw-radius-xs, 3px);
  opacity: 0.8;
}
.cw-summary-marker-demo { font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; }
.cw-legend { font-size: 0.78em; }
.cw-legend-summary { cursor: pointer; width: max-content; opacity: 0.75; }
.cw-legend-summary:hover { opacity: 1; }
.cw-legend-summary:focus-visible { outline: 2px solid var(--vscode-focusBorder, var(--cw-accent, #5B8AF5)); outline-offset: 1px; }
.cw-legend-body { display: flex; flex-wrap: wrap; gap: 6px 22px; padding: 6px 0 2px; }
.cw-legend-group { flex: 1 1 240px; min-width: 220px; }
.cw-legend-title {
  margin: 0 0 2px;
  font-size: 0.9em;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  opacity: 0.6;
}
.cw-legend-list { display: flex; flex-direction: column; gap: 2px; margin: 0; padding: 0; list-style: none; }
.cw-legend-entry { display: flex; align-items: baseline; gap: 6px; }
.cw-legend-icon { width: 1em; flex: 0 0 auto; text-align: center; }
.cw-legend-label { font-weight: 600; white-space: nowrap; }
.cw-legend-text { opacity: 0.75; }
.cw-legend-note { width: 100%; margin: 6px 0 0; opacity: 0.65; }
.cw-legend-token { font-family: var(--vscode-editor-font-family, monospace); }
`;
}




