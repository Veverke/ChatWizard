/**
 * src/agents/agentFilterBar.ts
 *
 * The **filter bar** of the Agents workspace (work plan Phase 7, R10–R14).
 *
 * One sticky, wrapping row of controls answers the roadmap's four filters plus
 * the two toggles; the webview only emits intents (`setFilter` patches), the
 * engine applies them. Three rules keep it honest:
 *
 *  1. **Every option comes from the mode's unfiltered set** (`facetsForMode`),
 *     so a filter can never hide its own reset option, and switching the mode
 *     recomputes what can be picked.
 *  2. **The active filter is stated, not implied** — `n of m` plus a dismissible
 *     `3 filters: stuck • last hour • claude-sonnet` line and a `Clear all` that
 *     only exists when there is something to clear.
 *  3. **Nothing is silently reset.** A zero-match scope names the filters that
 *     produced it; a vanished session is reported as such.
 *
 * Pure: no `vscode`, no DOM, no clock. All interpolated text is escaped.
 */

import { escapeHtml } from '../views/sessionRenderer';
import { friendlySourceName } from '../ui/sourceUi';
import { AGENT_STATUS_ENCODINGS, AGENT_STATUS_ORDER } from './agentStatusEncoding';
import {
    AGENT_TIME_PRESETS,
    AgentFilterState,
    activeFilterCount,
    filterSummaryText,
    isAgentFilterActive,
} from './agentFilterState';
import { AgentFacets, AgentViewMode } from './types';
import type { SessionSource } from '../types/index';

/** What each mode means by "only problematic" — stated in the control's tooltip. */
export const ONLY_PROBLEMATIC_TITLES: Readonly<Record<AgentViewMode, string>> = {
    live: 'Live: waiting input, stuck, and a failed run nobody has acknowledged yet.',
    completed: 'Completed: runs whose outcome is failed or partial.',
    all: 'All: the Live attention set plus the failed/partial outcomes.',
};

/** Why the conversations toggle exists — a text-only chat is not an agent run. */
export const INCLUDE_CONVERSATIONS_TITLE =
    'Show chats that only exchanged text. They are conversations, not agent runs: '
    + 'never counted in the totals and never acknowledged.';

function attribute(value: string): string {
    return escapeHtml(value);
}

/* ── Session picker (searchable, grouped by source) ────────────────────────── */

interface SessionGroup {
    source: string;
    label: string;
    sessions: AgentFacets['sessions'];
}

/** Group the session facets by source, most-populated source first. */
export function groupSessionFacets(facets: AgentFacets): SessionGroup[] {
    const groups = new Map<string, SessionGroup>();
    for (const session of facets.sessions) {
        const source = session.source ?? 'unknown';
        const existing = groups.get(source);
        if (existing) {
            existing.sessions.push(session);
            continue;
        }
        groups.set(source, {
            source,
            label: session.source ? friendlySourceName(session.source as SessionSource) : 'Unknown source',
            sessions: [session],
        });
    }
    const ordered = [...groups.values()];
    for (const group of ordered) {
        group.sessions = [...group.sessions].sort((a, b) => a.label.localeCompare(b.label));
    }
    return ordered.sort((a, b) => b.sessions.length - a.sessions.length || a.label.localeCompare(b.label));
}

function renderSessionPicker(state: AgentFilterState, facets: AgentFacets): string {
    const selectedLabel = state.sessionId
        ? (state.sessionLabel ?? facets.sessions.find((facet) => facet.value === state.sessionId)?.label ?? state.sessionId)
        : 'All sessions';
    const groups = groupSessionFacets(facets);
    const all = '<li class="cw-filter-option" data-search-text="all sessions">'
        + `<button type="button" class="cw-filter-option-button${state.sessionId ? '' : ' cw-filter-option-active'}"`
        + ` data-filter-session="" data-session-label="" aria-pressed="${state.sessionId ? 'false' : 'true'}">All sessions</button></li>`;
    const groupHtml = groups.map((group) => {
        const options = group.sessions.map((session) => {
            const active = session.value === state.sessionId;
            const search = `${session.label} ${group.label} ${session.value}`.toLowerCase();
            return '<li class="cw-filter-option" data-search-text="' + attribute(search) + '">'
                + `<button type="button" class="cw-filter-option-button${active ? ' cw-filter-option-active' : ''}"`
                + ` data-filter-session="${attribute(session.value)}"`
                + ` data-session-label="${attribute(session.label)}"`
                + ` aria-pressed="${active ? 'true' : 'false'}">`
                + `<span class="cw-filter-option-label">${escapeHtml(session.label)}</span>`
                + `<span class="cw-filter-option-count" title="executions in this session">${session.count}</span>`
                + '</button></li>';
        }).join('');
        return `<li class="cw-filter-group" role="presentation">${escapeHtml(group.label)}</li>${options}`;
    }).join('');
    return '<div class="cw-filter-field cw-filter-field-session">'
        + '<details class="cw-filter-picker">'
        + `<summary class="cw-filter-summary" data-filter-focus="session" title="${attribute(`Session filter — ${selectedLabel}`)}">`
        + '<span class="cw-filter-label">Session</span>'
        + `<span class="cw-filter-value">${escapeHtml(selectedLabel)}</span></summary>`
        + '<div class="cw-filter-menu">'
        + '<input type="search" class="cw-filter-search" data-filter-search="session"'
        + ' placeholder="Search sessions…" aria-label="Search sessions">'
        + `<ul class="cw-filter-options" role="list">${all}${groupHtml}</ul>`
        + '</div></details></div>';
}

/* ── Selects, inputs and chips ─────────────────────────────────────────────── */

function renderModelField(state: AgentFilterState, facets: AgentFacets): string {
    const options = ['<option value="">All models</option>'].concat(
        facets.models.map((model) => `<option value="${attribute(model.value)}"`
            + `${model.value === state.model ? ' selected' : ''}>${escapeHtml(model.label)} (${model.count})</option>`)
    ).join('');
    return '<label class="cw-filter-field">'
        + '<span class="cw-filter-label">Model</span>'
        + `<select class="cw-filter-select" data-filter-select="model" aria-label="Filter by model">${options}</select></label>`;
}

function renderGoalField(state: AgentFilterState): string {
    return '<label class="cw-filter-field cw-filter-field-grow">'
        + '<span class="cw-filter-label">Goal</span>'
        + '<input type="search" class="cw-filter-input" data-filter-input="goal" data-filter-focus="goal"'
        + ` value="${attribute(state.goal ?? '')}" placeholder="Goal or session title" aria-label="Filter by goal or session title"></label>`;
}

function renderTimeField(state: AgentFilterState): string {
    const options = AGENT_TIME_PRESETS.map((preset) => `<option value="${preset.value}"`
        + `${preset.value === state.timePreset ? ' selected' : ''}>${escapeHtml(preset.label)}</option>`).join('');
    const custom = state.timePreset === 'custom'
        ? '<label class="cw-filter-field">'
            + '<span class="cw-filter-label">Since</span>'
            + '<input type="date" class="cw-filter-input" data-filter-input="from" data-filter-focus="from"'
            + ` value="${attribute((state.from ?? '').slice(0, 10))}" aria-label="Only executions started since this date"></label>`
        : '';
    return '<label class="cw-filter-field">'
        + '<span class="cw-filter-label">Time</span>'
        + `<select class="cw-filter-select" data-filter-select="time" aria-label="Filter by start time">${options}</select></label>`
        + custom;
}

function renderStatusChips(state: AgentFilterState): string {
    const chips = AGENT_STATUS_ORDER.map((status) => {
        const encoding = AGENT_STATUS_ENCODINGS[status];
        const pressed = state.statuses.includes(status);
        return `<button type="button" class="cw-filter-chip ${encoding.className}${pressed ? ' cw-filter-chip-active' : ''}"`
            + ` data-filter-status="${status}" aria-pressed="${pressed ? 'true' : 'false'}"`
            + ` title="${attribute(`${encoding.label} — ${encoding.explanation}`)}">`
            + `<span class="cw-filter-chip-icon" aria-hidden="true">${encoding.icon}</span>`
            + `${escapeHtml(encoding.label)}</button>`;
    }).join('');
    return '<span class="cw-filter-field cw-filter-chips" role="group" aria-label="Filter by status">'
        + `<span class="cw-filter-label">Status</span>${chips}</span>`;
}

function renderToggles(state: AgentFilterState, mode: AgentViewMode): string {
    return '<button type="button" class="cw-filter-toggle" data-filter-problematic'
        + ` aria-pressed="${state.onlyProblematic ? 'true' : 'false'}"`
        + ` title="${attribute(`Only problematic — ${ONLY_PROBLEMATIC_TITLES[mode]}`)}">Only problematic</button>`
        + '<button type="button" class="cw-filter-toggle" data-filter-conversations'
        + ` aria-pressed="${state.includeConversations ? 'true' : 'false'}"`
        + ` title="${attribute(INCLUDE_CONVERSATIONS_TITLE)}">Include conversations</button>`;
}

/* ── The bar ──────────────────────────────────────────────────────────────── */

export interface AgentFilterBarOptions {
    state: AgentFilterState;
    mode: AgentViewMode;
    /** The mode's unfiltered facets (`facetsForMode`). */
    facets: AgentFacets;
    /** Executions that match the active filter (`n`). */
    matching: number;
    /** Executions in the mode's scope before filtering (`m`). */
    total: number;
    /** A vanished session the stored filter still names, when there is one. */
    missingSession?: string;
}

/** `7 of 27`, stated as text and as data so tests read the same number. */
export function effectiveCountText(matching: number, total: number): string {
    const safeMatching = Number.isFinite(matching) ? Math.max(0, Math.floor(matching)) : 0;
    const safeTotal = Number.isFinite(total) ? Math.max(0, Math.floor(total)) : 0;
    return `${safeMatching} of ${safeTotal}`;
}

/**
 * The filter bar: one sticky row (session · model · goal · time · status ·
 * toggles) plus the active-filter summary and the `n of m` result.
 */
export function renderFilterBar(options: AgentFilterBarOptions): string {
    const { state, mode, facets, matching, total } = options;
    const active = isAgentFilterActive(state);
    const summary = filterSummaryText(state);
    const count = effectiveCountText(matching, total);
    const clear = active
        ? '<button type="button" class="cw-filter-clear" data-filter-clear title="Clear every filter">Clear all</button>'
        : '';
    const stale = options.missingSession
        ? `<p class="cw-filter-stale" role="note">session filter: ${escapeHtml(options.missingSession)}`
            + ' (no longer in the dataset)</p>'
        : '';
    const activeRow = active
        ? '<div class="cw-filter-active">'
            + `<span class="cw-filter-active-text" data-filter-summary="${attribute(summary)}">`
            + `<span class="cw-filter-count" title="active filters">${activeFilterCount(state)}</span> `
            + `${escapeHtml(summary)}</span>${clear}</div>`
        : '';
    return `<div class="cw-filter-bar" role="group" aria-label="Filter agent executions" data-filter-mode="${mode}">`
        + '<div class="cw-filter-row">'
        + renderSessionPicker(state, facets)
        + renderModelField(state, facets)
        + renderGoalField(state)
        + renderTimeField(state)
        + renderStatusChips(state)
        + renderToggles(state, mode)
        + `<span class="cw-filter-result" data-filter-count="${attribute(count)}" data-filter-matching="${matching}"`
        + ` data-filter-total="${total}" title="executions matching the active filters, of those in this view">`
        + `${escapeHtml(count)}</span>`
        + '</div>'
        + `${activeRow}${stale}</div>`;
}


/* ── Styles ───────────────────────────────────────────────────────────────── */

/**
 * Filter bar styles: one wrapping flex row, theme variables only, no motion.
 * The sticky positioning belongs to the section header (`agentDashboardCss`),
 * because the bar and the strip scroll together.
 */
export function agentFilterBarCss(): string {
    return `
.cw-filter-bar { display: flex; flex-direction: column; gap: 6px; min-width: 0; font-size: 0.82em; }
.cw-filter-row { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 6px 10px; min-width: 0; }
.cw-filter-field { display: inline-flex; flex-direction: column; gap: 2px; min-width: 0; }
.cw-filter-field-grow { flex: 1 1 190px; }
.cw-filter-field-session { flex: 0 1 210px; }
.cw-filter-label {
  font-size: 0.82em;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  opacity: 0.6;
  white-space: nowrap;
}
.cw-filter-input, .cw-filter-select, .cw-filter-search {
  padding: 3px 6px;
  border: 1px solid var(--cw-border-strong, rgba(128,128,128,0.4));
  border-radius: var(--cw-radius-sm, 5px);
  background: var(--vscode-input-background, var(--cw-surface, transparent));
  color: var(--vscode-input-foreground, inherit);
  font: inherit;
  font-size: 0.95em;
  min-width: 0;
}
.cw-filter-input:focus-visible, .cw-filter-select:focus-visible, .cw-filter-search:focus-visible,
.cw-filter-toggle:focus-visible, .cw-filter-chip:focus-visible, .cw-filter-clear:focus-visible,
.cw-filter-option-button:focus-visible, .cw-filter-summary:focus-visible {
  outline: 2px solid var(--vscode-focusBorder, var(--cw-accent, #5B8AF5));
  outline-offset: -1px;
}
.cw-filter-picker { position: relative; min-width: 0; }
.cw-filter-summary {
  display: flex;
  align-items: baseline;
  gap: 6px;
  padding: 3px 6px;
  border: 1px solid var(--cw-border-strong, rgba(128,128,128,0.4));
  border-radius: var(--cw-radius-sm, 5px);
  background: var(--cw-surface-raised, rgba(128,128,128,0.08));
  cursor: pointer;
  min-width: 0;
  overflow: hidden;
}
.cw-filter-summary .cw-filter-value { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cw-filter-menu {
  position: absolute;
  z-index: 6;
  top: calc(100% + 2px);
  left: 0;
  width: 300px;
  max-width: min(300px, 80vw);
  padding: 6px;
  border: 1px solid var(--cw-border-strong, rgba(128,128,128,0.4));
  border-radius: var(--cw-radius-sm, 5px);
  background: var(--vscode-editorWidget-background, var(--vscode-editor-background));
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.35);
}
.cw-filter-search { width: 100%; }
.cw-filter-options {
  display: flex;
  flex-direction: column;
  gap: 1px;
  margin: 6px 0 0;
  padding: 0;
  max-height: 260px;
  overflow-y: auto;
  list-style: none;
}
.cw-filter-group {
  padding: 4px 6px 2px;
  font-size: 0.82em;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  opacity: 0.55;
}
.cw-filter-option[hidden], .cw-filter-group[hidden] { display: none; }
.cw-filter-option-button {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 3px 6px;
  border: none;
  border-radius: var(--cw-radius-xs, 3px);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.cw-filter-option-button:hover { background: var(--cw-surface-subtle, rgba(128,128,128,0.18)); }
.cw-filter-option-active { box-shadow: inset 2px 0 0 var(--cw-accent, #5B8AF5); font-weight: 600; }
.cw-filter-option-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cw-filter-option-count { opacity: 0.6; font-variant-numeric: tabular-nums; }
.cw-filter-chips { flex-direction: row; align-items: center; flex-wrap: wrap; gap: 4px; }
.cw-filter-chips .cw-filter-label { margin-right: 2px; }
.cw-filter-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 7px;
  border: 1px solid var(--cw-border, rgba(128,128,128,0.2));
  border-radius: 10px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 0.95em;
  cursor: pointer;
  white-space: nowrap;
}
.cw-filter-chip:hover { border-color: var(--cw-border-strong, rgba(128,128,128,0.4)); }
.cw-filter-chip-icon { color: inherit; }
.cw-filter-chip-active {
  background: var(--cw-surface-subtle, rgba(128,128,128,0.18));
  border-color: var(--cw-accent, #5B8AF5);
  font-weight: 600;
}
.cw-filter-toggle {
  padding: 3px 10px;
  border: 1px solid var(--cw-border-strong, rgba(128,128,128,0.4));
  border-radius: 10px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 0.95em;
  cursor: pointer;
  white-space: nowrap;
}
.cw-filter-toggle[aria-pressed="true"] {
  background: var(--cw-accent, #5B8AF5);
  color: var(--cw-accent-text, #ffffff);
  border-color: var(--cw-accent, #5B8AF5);
  font-weight: 600;
}
.cw-filter-result { margin-left: auto; opacity: 0.85; font-variant-numeric: tabular-nums; white-space: nowrap; }
.cw-filter-active { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; min-width: 0; }
.cw-filter-active-text { opacity: 0.85; overflow: hidden; text-overflow: ellipsis; }
.cw-filter-count {
  padding: 0 5px;
  border: 1px solid var(--cw-border-strong, rgba(128,128,128,0.4));
  border-radius: 8px;
  font-variant-numeric: tabular-nums;
}
.cw-filter-clear {
  padding: 2px 9px;
  border: 1px solid var(--cw-border-strong, rgba(128,128,128,0.4));
  border-radius: var(--cw-radius-sm, 5px);
  background: var(--cw-surface-subtle, rgba(128,128,128,0.18));
  color: inherit;
  font: inherit;
  font-size: 0.95em;
  cursor: pointer;
  white-space: nowrap;
}
.cw-filter-stale { margin: 0; font-size: 0.95em; color: var(--vscode-editorWarning-foreground, #cca700); }
`;
}

/** What a zero-match scope says — every active filter, so the cause is visible. */
export function zeroMatchCopy(state: AgentFilterState, missingSession?: string): { title: string; detail: string } {
    const labels = filterSummaryText(state);
    const filters = labels || 'the active filters';
    return {
        title: 'No agent runs match these filters',
        detail: `${filters}. ${missingSession
            ? `The chosen session (${missingSession}) is no longer in the dataset. `
            : ''}Clear the filters to see the whole view again.`,
    };
}
