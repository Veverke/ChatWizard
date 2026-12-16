/**
 * src/workspace/types.ts
 *
 * Types for the `Addition IV` unified editor workspace (§5.3).
 *
 * The workspace is **one** Webview whose top-level sections are `Chats` and
 * `Agents`. Navigation is a reducer over these types, not DOM state, so it can
 * be unit-tested in plain Node and persisted/restored deterministically.
 *
 * Zero runtime code: this module is imported by pure renderers, by the panel and
 * by the persistence helper, and must stay free of a `vscode` import.
 */

import type { AgentDashboardLayout } from '../agents/types';

/** Top-level sections of the editor-based workspace (Appendix H.1). */
export type WorkspaceSection = 'chats' | 'agents';

/** Agents workspace routes (R33). Health, timeline, tokens and insights live in cards + drawer. */
export type AgentsRoute = 'live' | 'completed' | 'history';

/** Chats workspace routes (R34) — the existing features, rendered at full size in Phase 10. */
export type ChatsRoute =
    | 'sessions'
    | 'search'
    | 'entities'
    | 'file-references'
    | 'prompts'
    | 'tool-calls'
    | 'analytics'
    | 'timeline';

/** Exactly one route is active at a time: `{ section, sub }` (Appendix H.2). */
export interface WorkspaceRoute {
    section: WorkspaceSection;
    sub: AgentsRoute | ChatsRoute;
}

/** One secondary-navigation entry. */
export interface WorkspaceNavEntry {
    /** Stable id (`ChatsRoute` value for Chats entries, `AgentsRoute` for Agents ones). */
    id: string;
    label: string;
    route: WorkspaceRoute;
}

/** One independently collapsible top-level navigation group (Appendix H.2). */
export interface WorkspaceNavGroup {
    id: WorkspaceSection;
    label: string;
    expanded: boolean;
    entries: WorkspaceNavEntry[];
}

/** The live navigation state of the workspace. */
export interface WorkspaceLayoutState {
    /** The active page. Persisted as `workspace.route` (R36). */
    route: WorkspaceRoute;
    /** The two groups, in their fixed order. Persisted as `workspace.groups.<id>.expanded` (R36). */
    groups: WorkspaceNavGroup[];
    /**
     * Where the Agent details drawer renders (Appendix G.3).
     *
     * Shape only: Phase 8 finalises it, and it is **never persisted** — the
     * layout is a function of the panel width, not of user preference (§5.4).
     */
    detailsLayout: AgentDashboardLayout;
}

/**
 * What survives a restart (R36): the route and per-group expansion.
 *
 * Drawer and filter state are deliberately absent (§5.4, Appendix G.5).
 */
export interface PersistedWorkspaceState {
    route: { section: string; sub: string };
    groups: Record<string, boolean>;
}

/** What the workspace panel needs to know about the Agents section it hosts. */
export interface WorkspaceShellContext {
    /** `chatwizard.agents.enabled` — when false the Agents section says so, it does not lie. */
    agentsEnabled: boolean;
    /**
     * One honest line about the Agents data path (source failure, history
     * unavailable). Empty when there is nothing to report.
     */
    agentsNotice?: string;
    /**
     * The Agents section controller's HTML for the active route (Phase 5).
     *
     * Absent when the controller is not wired, when the Agents section is
     * disabled, or when a Chats route is active — the shell then renders its
     * declared placeholder instead of pretending a grid exists.
     */
    agentsSectionHtml?: string;
    /**
     * The snapshot generation the section's HTML was rendered from (Phase 9).
     * The shell stamps it on `<main>`; a `agentsTick` patch is applied only when
     * it matches, so a tick can never repaint a grid a later refresh replaced.
     */
    agentsGeneration?: number;
}

/** The payload the shell renderer produces for one route. */
export interface WorkspaceViewModel {
    navHtml: string;
    mainHtml: string;
    /** Screen-reader announcement for the route that just became active. */
    announcement: string;
}
