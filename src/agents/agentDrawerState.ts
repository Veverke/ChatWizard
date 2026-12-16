/**
 * src/agents/agentDrawerState.ts
 *
 * The details drawer's state machine (work plan Phase 8, Appendix G.1/G.4/G.5).
 *
 * One execution, one focus, one layout, one focus-return target — nothing else.
 * The reducer is pure: no DOM, no `vscode`, no persistence. `sectionForRegion`
 * is the **only** region→section mapping in the product, so the five clickable
 * card regions and the drawer's four tabs cannot drift apart.
 *
 * Two decisions are encoded here rather than in the view:
 *  - a **view change** (mode switch, filter change) closes the drawer and says
 *    so — it never silently re-points the drawer at another card (G.5);
 *  - `close()` reports the focus target back to the caller, because only the
 *    panel can put focus on the card that opened the drawer (G.4).
 */

import {
    AgentCardRegion,
    AgentDashboardLayout,
    AgentDetailsSection,
    AgentDrawerState,
} from './types';

/** The one line posted when a mode/filter change closes the drawer (G.5). */
export const DRAWER_VIEW_CHANGED_NOTICE = 'Drawer closed — the view changed';

/** The sections, in the order the tablist declares them (G.1). */
export const AGENT_DETAILS_SECTIONS: readonly AgentDetailsSection[] = [
    'overview', 'execution', 'resources', 'health',
];

export function isAgentDetailsSection(value: unknown): value is AgentDetailsSection {
    return typeof value === 'string' && (AGENT_DETAILS_SECTIONS as readonly string[]).includes(value);
}

export function isAgentDashboardLayout(value: unknown): value is AgentDashboardLayout {
    return value === 'wide' || value === 'narrow';
}

/**
 * Card region → drawer section — the **only** mapping (Appendix G.1).
 *
 * `card` (the body) and `goal` both open Overview; `status` is the health
 * shortcut; `elapsed` and `progress` both land on Execution; `tokens` opens
 * Resources. An unknown region degrades to `card`'s behaviour, never throws.
 */
export function sectionForRegion(region: unknown): AgentDetailsSection {
    switch (region) {
        case 'status': return 'health';
        case 'elapsed': return 'execution';
        case 'progress': return 'execution';
        case 'tokens': return 'resources';
        case 'goal': return 'overview';
        case 'card': return 'overview';
        default: return 'overview';
    }
}

/** A closed drawer in the given layout — what a fresh panel starts with. */
export function initialAgentDrawerState(layout: AgentDashboardLayout = 'wide'): AgentDrawerState {
    return { open: false, focus: 'overview', layout };
}

export type AgentDrawerAction =
    | { type: 'open'; executionId: string; region: AgentCardRegion | unknown; returnFocusTo?: string }
    | { type: 'setFocus'; section: AgentDetailsSection | unknown }
    | { type: 'setLayout'; layout: AgentDashboardLayout | unknown }
    | { type: 'close' }
    | { type: 'modeOrFilterChanged' };

/** What one action produced: the next state, a notice to post and the focus target. */
export interface AgentDrawerTransition {
    state: AgentDrawerState;
    /** One-line notice to post (G.5); `undefined` when the action was silent. */
    notice?: string;
    /**
     * Where focus must go on close — the card that opened the drawer (G.4).
     * Present only for the transitions that close an open drawer.
     */
    returnFocusTo?: string;
}

/** A usable execution id: non-empty after trimming. */
function usableId(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * The drawer reducer. Every branch is total: an invalid id, section, layout or
 * region leaves the state untouched instead of guessing.
 */
export function agentDrawerReducer(state: AgentDrawerState, action: AgentDrawerAction): AgentDrawerTransition {
    switch (action.type) {
        case 'open': {
            const executionId = usableId(action.executionId);
            // A drawer never describes an execution nobody named.
            if (executionId === undefined) { return { state }; }
            return {
                state: {
                    open: true,
                    executionId,
                    focus: sectionForRegion(action.region),
                    layout: state.layout,
                    returnFocusTo: usableId(action.returnFocusTo) ?? executionId,
                },
            };
        }
        case 'setFocus': {
            if (!state.open || !isAgentDetailsSection(action.section)) { return { state }; }
            if (action.section === state.focus) { return { state }; }
            return { state: { ...state, focus: action.section } };
        }
        case 'setLayout': {
            if (!isAgentDashboardLayout(action.layout) || action.layout === state.layout) { return { state }; }
            // Changing the layout keeps the selection (G.3).
            return { state: { ...state, layout: action.layout } };
        }
        case 'close': {
            if (!state.open) { return { state }; }
            return {
                state: closedState(state),
                returnFocusTo: state.returnFocusTo,
            };
        }
        case 'modeOrFilterChanged': {
            if (!state.open) { return { state }; }
            return {
                state: closedState(state),
                notice: DRAWER_VIEW_CHANGED_NOTICE,
                returnFocusTo: state.returnFocusTo,
            };
        }
        default: return { state };
    }
}

/** The drawer closed, its layout remembered (layout is a function of the panel). */
function closedState(state: AgentDrawerState): AgentDrawerState {
    return { open: false, focus: 'overview', layout: state.layout };
}

/* ── Named wrappers (the actions the plan names) ──────────────────────────── */

export function openDrawer(
    state: AgentDrawerState,
    executionId: string,
    region: AgentCardRegion | unknown,
    returnFocusTo?: string,
): AgentDrawerTransition {
    return agentDrawerReducer(state, { type: 'open', executionId, region, returnFocusTo });
}

export function setDrawerFocus(state: AgentDrawerState, section: unknown): AgentDrawerTransition {
    return agentDrawerReducer(state, { type: 'setFocus', section });
}

export function setDrawerLayout(state: AgentDrawerState, layout: unknown): AgentDrawerTransition {
    return agentDrawerReducer(state, { type: 'setLayout', layout });
}

export function closeDrawer(state: AgentDrawerState): AgentDrawerTransition {
    return agentDrawerReducer(state, { type: 'close' });
}

/** A mode switch or a filter change: closes an open drawer and says why. */
export function drawerForViewChange(state: AgentDrawerState): AgentDrawerTransition {
    return agentDrawerReducer(state, { type: 'modeOrFilterChanged' });
}