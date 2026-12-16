/**
 * src/agents/agentFilterState.ts
 *
 * The **filter state** the Agents workspace persists and edits (work plan
 * Phase 7, R10–R14): the five dimensions plus the two toggles, separated from
 * the view mode (a scope, never a filter) and from the engine's `AgentFilter`.
 *
 * Why a separate state type:
 *  - the persisted payload must survive an upgrade, so every field is validated
 *    on read and unknown values are dropped with a warning instead of throwing;
 *  - "Last hour / 24 h / 7 days" is a *preset*, resolved against the clock when
 *    it is applied — storing an absolute bound and calling it "last hour" would
 *    silently describe a different window after a restart;
 *  - the webview sends small patches (`{ goal }`, `{ statuses }`), never a whole
 *    filter, so a stale webview cannot clobber a field it did not touch.
 *
 * Pure: no `vscode`, no DOM, no clock (the clock is a parameter).
 */

import { AgentFacets, AgentFilter, AgentStatus, AgentViewMode } from './types';
import { AGENT_STATUS_ENCODINGS, AGENT_STATUS_ORDER } from './agentStatusEncoding';

/** The time presets R11 asks for, plus the custom lower bound. */
export type AgentTimePreset = 'any' | 'hour' | '24h' | '7d' | 'custom';

export interface AgentTimePresetOption {
    value: AgentTimePreset;
    label: string;
    /** Window length in minutes; `undefined` for `any` and `custom`. */
    minutes?: number;
}

export const AGENT_TIME_PRESETS: readonly AgentTimePresetOption[] = [
    { value: 'any', label: 'Any time' },
    { value: 'hour', label: 'Last hour', minutes: 60 },
    { value: '24h', label: 'Last 24 hours', minutes: 24 * 60 },
    { value: '7d', label: 'Last 7 days', minutes: 7 * 24 * 60 },
    { value: 'custom', label: 'Since…' },
];

/** Limits on what a webview may store, so a paste cannot bloat the state. */
const MAX_GOAL_LENGTH = 200;
const MAX_MODEL_LENGTH = 120;

/** The filter the Agents section holds; persisted as `agents.filter` (§5.4). */
export interface AgentFilterState {
    /** Parent session id (R10). */
    sessionId?: string;
    /** The session's title at the time it was chosen, so a vanished session can be named. */
    sessionLabel?: string;
    /** Exact model (R12). */
    model?: string;
    /** Substring over goal + session title (R13). */
    goal?: string;
    /** Multi-select status chips (R14). */
    statuses: AgentStatus[];
    /** Time window (R11); `custom` reads `from`. */
    timePreset: AgentTimePreset;
    /** ISO lower bound, used when `timePreset === 'custom'`. */
    from?: string;
    /** "Only problematic" — the per-mode mapping lives in `agentFilterEngine`. */
    onlyProblematic: boolean;
    /** Surfaces rejected chats (§3.7); default off, seeded by the setting. */
    includeConversations: boolean;
}

/** A fresh, empty filter. */
export function emptyAgentFilterState(includeConversations = false): AgentFilterState {
    return {
        statuses: [],
        timePreset: 'any',
        onlyProblematic: false,
        includeConversations: includeConversations === true,
    };
}

function readString(value: unknown, maxLength: number): string | undefined {
    if (typeof value !== 'string') { return undefined; }
    const trimmed = value.trim();
    if (trimmed.length === 0) { return undefined; }
    return trimmed.slice(0, maxLength);
}

function readIso(value: unknown): string | undefined {
    if (typeof value !== 'string' || value.trim().length === 0) { return undefined; }
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

function isTimePreset(value: unknown): value is AgentTimePreset {
    return typeof value === 'string' && AGENT_TIME_PRESETS.some((preset) => preset.value === value);
}

/** A stored list of statuses, filtered to values that exist (documented order). */
export function normaliseStatuses(raw: unknown): AgentStatus[] {
    if (!Array.isArray(raw)) { return []; }
    const seen = new Set<AgentStatus>();
    for (const value of raw) {
        if (typeof value === 'string' && (AGENT_STATUS_ORDER as readonly string[]).includes(value)) {
            seen.add(value as AgentStatus);
        }
    }
    return AGENT_STATUS_ORDER.filter((status) => seen.has(status));
}


/**
 * Validate a persisted/`postMessage` payload.
 *
 * Never throws: a corrupt or legacy payload degrades to the documented defaults
 * and reports one warning per problem it had to drop.
 */
export function deserializeAgentFilterState(
    raw: unknown,
    defaults: { includeConversations?: boolean } = {},
): { state: AgentFilterState; warnings: string[] } {
    const state = emptyAgentFilterState(defaults.includeConversations === true);
    const warnings: string[] = [];
    if (raw === null || raw === undefined) { return { state, warnings }; }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
        warnings.push('the stored agent filter is not an object — using the defaults');
        return { state, warnings };
    }

    const stored = raw as Record<string, unknown>;
    const sessionId = readString(stored.sessionId, 512);
    if (sessionId) { state.sessionId = sessionId; }
    const sessionLabel = readString(stored.sessionLabel, 512);
    if (sessionLabel) { state.sessionLabel = sessionLabel; }
    const model = readString(stored.model, MAX_MODEL_LENGTH);
    if (model) { state.model = model; }
    const goal = readString(stored.goal, MAX_GOAL_LENGTH);
    if (goal) { state.goal = goal; }

    const statuses = normaliseStatuses(stored.statuses);
    if (Array.isArray(stored.statuses) && statuses.length !== stored.statuses.length) {
        warnings.push('the stored agent filter named an unknown status — dropped');
    }
    state.statuses = statuses;

    if (stored.timePreset !== undefined) {
        if (isTimePreset(stored.timePreset)) {
            state.timePreset = stored.timePreset;
        } else {
            warnings.push(`the stored time filter "${String(stored.timePreset)}" is unknown — using any time`);
        }
    }
    const from = readIso(stored.from);
    if (from) { state.from = from; }
    if (state.timePreset === 'custom' && !state.from) {
        warnings.push('the stored custom time filter has no usable lower bound — using any time');
        state.timePreset = 'any';
    }

    state.onlyProblematic = stored.onlyProblematic === true;
    if (stored.includeConversations !== undefined) {
        state.includeConversations = stored.includeConversations === true;
    }
    return { state, warnings };
}

/** The persisted payload — exactly the fields the state needs to round-trip. */
export function serializeAgentFilterState(state: AgentFilterState): AgentFilterState {
    const payload: AgentFilterState = {
        statuses: [...state.statuses],
        timePreset: state.timePreset,
        onlyProblematic: state.onlyProblematic,
        includeConversations: state.includeConversations,
    };
    if (state.sessionId) { payload.sessionId = state.sessionId; }
    if (state.sessionLabel) { payload.sessionLabel = state.sessionLabel; }
    if (state.model) { payload.model = state.model; }
    if (state.goal) { payload.goal = state.goal; }
    if (state.timePreset === 'custom' && state.from) { payload.from = state.from; }
    return payload;
}

/** The inclusive lower bound the preset means *now* (`undefined` = no bound). */
export function resolveAgentFilterFrom(state: AgentFilterState, now: Date): string | undefined {
    if (state.timePreset === 'custom') { return state.from; }
    if (state.timePreset === 'any') { return undefined; }
    const preset = AGENT_TIME_PRESETS.find((option) => option.value === state.timePreset);
    if (!preset?.minutes) { return undefined; }
    const nowMs = now.getTime();
    if (!Number.isFinite(nowMs)) { return undefined; }
    return new Date(nowMs - preset.minutes * 60_000).toISOString();
}

/** The engine filter this state means, in this mode, at this instant. */
export function toAgentFilter(state: AgentFilterState, mode: AgentViewMode, now: Date): AgentFilter {
    const filter: AgentFilter = {
        mode,
        onlyProblematic: state.onlyProblematic,
        includeConversations: state.includeConversations,
    };
    if (state.sessionId) { filter.sessionId = state.sessionId; }
    if (state.model) { filter.model = state.model; }
    if (state.goal) { filter.goal = state.goal; }
    if (state.statuses.length > 0) { filter.statuses = [...state.statuses]; }
    const from = resolveAgentFilterFrom(state, now);
    if (from) { filter.from = from; }
    return filter;
}


/**
 * Apply a webview patch to the state.
 *
 * The patch's shape is `Partial<Record<keyof AgentFilterState, unknown>>`: only
 * known keys are read, every value is validated, and `null` is the documented
 * "clear this field" instruction — a webview can therefore reset the goal box
 * without knowing the rest of the filter.
 */
export function applyAgentFilterPatch(
    state: AgentFilterState,
    patch: unknown,
): { state: AgentFilterState; changed: boolean; warnings: string[] } {
    const warnings: string[] = [];
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
        return { state, changed: false, warnings };
    }
    const next: AgentFilterState = { ...state, statuses: [...state.statuses] };
    const source = patch as Record<string, unknown>;

    if ('sessionId' in source) {
        const sessionId = readString(source.sessionId, 512);
        if (sessionId) {
            next.sessionId = sessionId;
            const label = readString(source.sessionLabel, 512);
            if (label) { next.sessionLabel = label; } else { delete next.sessionLabel; }
        } else {
            delete next.sessionId;
            delete next.sessionLabel;
        }
    }
    if ('model' in source) {
        const model = readString(source.model, MAX_MODEL_LENGTH);
        if (model) { next.model = model; } else { delete next.model; }
    }
    if ('goal' in source) {
        const goal = readString(source.goal, MAX_GOAL_LENGTH);
        if (goal) { next.goal = goal; } else { delete next.goal; }
    }
    if ('statuses' in source) {
        if (source.statuses === null) {
            next.statuses = [];
        } else if (Array.isArray(source.statuses)) {
            const statuses = normaliseStatuses(source.statuses);
            if (statuses.length !== source.statuses.length) {
                warnings.push('ignored an unknown status in the filter');
            }
            next.statuses = statuses;
        } else {
            warnings.push('ignored a malformed status list');
        }
    }
    if ('timePreset' in source) {
        if (source.timePreset === null || source.timePreset === 'any') {
            next.timePreset = 'any';
            delete next.from;
        } else if (isTimePreset(source.timePreset)) {
            next.timePreset = source.timePreset;
            if (source.timePreset !== 'custom') { delete next.from; }
        } else {
            warnings.push(`ignored an unknown time filter "${String(source.timePreset)}"`);
        }
    }
    if ('from' in source) {
        const from = readIso(source.from);
        if (from) {
            next.from = from;
            next.timePreset = 'custom';
        } else if (source.from === null) {
            delete next.from;
            if (next.timePreset === 'custom') { next.timePreset = 'any'; }
        } else {
            warnings.push('ignored an unusable custom lower bound');
        }
    }
    if ('onlyProblematic' in source) {
        next.onlyProblematic = source.onlyProblematic === true;
    }
    if ('includeConversations' in source) {
        next.includeConversations = source.includeConversations === true;
    }

    return { state: next, changed: !sameFilterState(state, next), warnings };
}

/** Structural equality over the documented fields. */
export function sameFilterState(a: AgentFilterState, b: AgentFilterState): boolean {
    return a.sessionId === b.sessionId
        && a.sessionLabel === b.sessionLabel
        && a.model === b.model
        && a.goal === b.goal
        && a.timePreset === b.timePreset
        && a.from === b.from
        && a.onlyProblematic === b.onlyProblematic
        && a.includeConversations === b.includeConversations
        && a.statuses.length === b.statuses.length
        && a.statuses.every((status, index) => status === b.statuses[index]);
}


/** True when at least one dimension narrows the grid (conversations included). */
export function isAgentFilterActive(state: AgentFilterState): boolean {
    return Boolean(state.sessionId || state.model || state.goal
        || state.statuses.length > 0
        || state.timePreset !== 'any'
        || state.onlyProblematic
        || state.includeConversations);
}

/** How many dimensions are active — the `3 filters:` prefix. */
export function activeFilterCount(state: AgentFilterState): number {
    let count = 0;
    if (state.sessionId) { count++; }
    if (state.model) { count++; }
    if (state.goal) { count++; }
    if (state.statuses.length > 0) { count++; }
    if (state.timePreset !== 'any') { count++; }
    if (state.onlyProblematic) { count++; }
    if (state.includeConversations) { count++; }
    return count;
}

/** The active dimensions as short labels, in the order the bar shows them. */
export function activeFilterLabels(state: AgentFilterState): string[] {
    const labels: string[] = [];
    if (state.sessionId) { labels.push(`session: ${state.sessionLabel ?? state.sessionId}`); }
    if (state.model) { labels.push(state.model); }
    if (state.goal) { labels.push(`goal: ${state.goal}`); }
    for (const status of state.statuses) { labels.push(AGENT_STATUS_ENCODINGS[status].chipLabel); }
    if (state.timePreset !== 'any') {
        const preset = AGENT_TIME_PRESETS.find((option) => option.value === state.timePreset);
        labels.push(preset ? preset.label.toLowerCase() : state.timePreset);
    }
    if (state.onlyProblematic) { labels.push('only problematic'); }
    if (state.includeConversations) { labels.push('including conversations'); }
    return labels;
}

/** `3 filters: stuck • last hour • claude-sonnet` — the dismissible summary. */
export function filterSummaryText(state: AgentFilterState): string {
    const labels = activeFilterLabels(state);
    if (labels.length === 0) { return ''; }
    return `${labels.length} ${labels.length === 1 ? 'filter' : 'filters'}: ${labels.join(' • ')}`;
}

/**
 * Is the chosen session still part of the dataset?
 *
 * A stored session filter whose session vanished is **kept** and reported
 * (`session filter: <title> (no longer in the dataset)`) — silently dropping it
 * would show a full grid the user did not ask for.
 */
export function missingSessionLabel(state: AgentFilterState, facets: AgentFacets): string | undefined {
    if (!state.sessionId) { return undefined; }
    if (facets.sessions.some((facet) => facet.value === state.sessionId)) { return undefined; }
    return state.sessionLabel ?? state.sessionId;
}
