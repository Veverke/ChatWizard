// src/utils/persistedUiState.ts
// Item 10: Consolidated globalState persistence.
// Replaces 5 separate globalState.update() calls per user action with a single write.

import * as vscode from 'vscode';
import { SortStack } from '../views/sessionTreeProvider';
import { GroupMode } from '../views/sessionTreeProvider';
import { CbGroupMode } from '../views/codeBlockTreeProvider';
import type { PersistedWorkspaceState } from '../workspace/types';
import type { PersistedAgentViewState } from '../agents/agentDashboardView';

export interface PersistedUiState {
    sortStack: SortStack;
    pinnedIds: string[];
    manualOrder: string[];
    sessionGroupMode: GroupMode;
    cbGroupMode: CbGroupMode;
}

const STORAGE_KEY = 'chatwizard.uiState';

const DEFAULTS: PersistedUiState = {
    sortStack: [{ key: 'date', direction: 'desc' }],
    pinnedIds: [],
    manualOrder: [],
    sessionGroupMode: 'date',
    cbGroupMode: 'language',
};

/**
 * Load the consolidated UI state from globalState.
 * Gracefully handles missing or corrupt data by returning defaults.
 */
export function loadUiState(context: vscode.ExtensionContext): PersistedUiState {
    const VALID_GROUP_MODES: GroupMode[] = ['none', 'date', 'branch', 'workItem', 'tag', 'folder', 'context'];
    const VALID_CB_GROUP_MODES: CbGroupMode[] = ['none', 'language'];
    try {
        const raw = context.globalState.get<string>(STORAGE_KEY);
        if (raw) {
            const parsed = JSON.parse(raw) as Partial<PersistedUiState>;
            const sessionGroupMode: GroupMode = VALID_GROUP_MODES.includes(parsed.sessionGroupMode as GroupMode)
                ? parsed.sessionGroupMode as GroupMode
                : DEFAULTS.sessionGroupMode;
            const cbGroupMode: CbGroupMode = VALID_CB_GROUP_MODES.includes(parsed.cbGroupMode as CbGroupMode)
                ? parsed.cbGroupMode as CbGroupMode
                : DEFAULTS.cbGroupMode;
            return {
                // Spread-copy the sortStack so callers can't mutate DEFAULTS.
                sortStack: parsed.sortStack?.length ? [...parsed.sortStack] : [...DEFAULTS.sortStack],
                pinnedIds: Array.isArray(parsed.pinnedIds) ? parsed.pinnedIds : [],
                manualOrder: Array.isArray(parsed.manualOrder) ? parsed.manualOrder : [],
                sessionGroupMode,
                cbGroupMode,
            };
        }
    } catch {
        // Fall through to defaults
    }
    return { ...DEFAULTS, sortStack: [...DEFAULTS.sortStack] };
}

/**
 * Persist the consolidated UI state.
 * Single globalState.update() call regardless of which field changed (Item 10).
 */
export function saveUiState(context: vscode.ExtensionContext, state: PersistedUiState): void {
    void context.globalState.update(STORAGE_KEY, JSON.stringify(state));
}

// ── Unified workspace route (R36) ───────────────────────────────────────────
//
// Stored beside the session view state, not inside it: the workspace panel
// writes on every navigation, and rewriting the session view state from the
// panel would risk clobbering a tree action that happened in between. The
// payload is exactly `{ route, groups }`; whether it is still valid is decided
// by `deserializeWorkspaceState` (pure), not here.

const WORKSPACE_STORAGE_KEY = 'chatwizard.workspaceState';

/** Load the persisted workspace route/expansion; `undefined` when nothing was stored. */
export function loadWorkspaceState(context: vscode.ExtensionContext): PersistedWorkspaceState | undefined {
    try {
        const raw = context.globalState.get<PersistedWorkspaceState>(WORKSPACE_STORAGE_KEY);
        return raw && typeof raw === 'object' ? raw : undefined;
    } catch {
        // A corrupt global state must never stop the workspace from opening.
        return undefined;
    }
}

/** Persist the workspace route/expansion. One write per navigation (§5.4, R36). */
export function saveWorkspaceState(context: vscode.ExtensionContext, state: PersistedWorkspaceState): void {
    try {
        void context.globalState.update(WORKSPACE_STORAGE_KEY, state);
    } catch {
        // Persistence is best effort; the in-memory route stays correct.
    }
}

// ── Agents section view state (Phase 5) ─────────────────────────────────────
//
// `agents.mode` + `agents.density` (§5.4 UI state). The payload is untrusted on
// read: `AgentDashboardView` validates it through its own pure helpers, so a
// stored mode that no longer exists falls back instead of breaking the panel.

const AGENT_VIEW_STORAGE_KEY = 'chatwizard.agentsViewState';

/** Load `{ mode, density }`; `undefined` when nothing usable was stored. */
export function loadAgentViewState(context: vscode.ExtensionContext): PersistedAgentViewState | undefined {
    try {
        const raw = context.globalState.get<PersistedAgentViewState>(AGENT_VIEW_STORAGE_KEY);
        return raw && typeof raw === 'object' ? raw : undefined;
    } catch {
        return undefined;
    }
}

/** Persist the Agents mode/density. One write per change. */
export function saveAgentViewState(context: vscode.ExtensionContext, state: PersistedAgentViewState): void {
    try {
        void context.globalState.update(AGENT_VIEW_STORAGE_KEY, state);
    } catch {
        // Best effort: the in-memory mode stays correct.
    }
}
