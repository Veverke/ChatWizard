/**
 * src/workspace/workspaceNavigation.ts
 *
 * The navigation model of the unified workspace (Appendix H.1–H.2).
 *
 * Two groups, each independently collapsible, one active route. Everything here
 * is a reducer over `WorkspaceLayoutState`: the webview sends an intent
 * (`navigate`, `toggleGroup`), the panel applies it, persists the result and
 * re-renders. **Collapsing a group never changes the active page** — the main
 * region keeps rendering the current route while its own group is closed.
 *
 * Pure: no DOM, no clock, no `vscode`.
 */

import {
    PersistedWorkspaceState,
    WorkspaceLayoutState,
    WorkspaceNavEntry,
    WorkspaceNavGroup,
    WorkspaceRoute,
    WorkspaceSection,
} from './types';
import {
    DEFAULT_SECTION,
    isWorkspaceSection,
    ResolveRouteOptions,
    resolveRoute,
} from './workspaceRouter';

/** Agents secondary navigation (R33), in the order Appendix H.1 fixes. */
export const AGENTS_ENTRIES: readonly WorkspaceNavEntry[] = [
    { id: 'live', label: 'Live Dashboard', route: { section: 'agents', sub: 'live' } },
    { id: 'completed', label: 'Completed', route: { section: 'agents', sub: 'completed' } },
    { id: 'history', label: 'Execution History', route: { section: 'agents', sub: 'history' } },
];

/** Chats secondary navigation (R34), in the order Appendix H.1 fixes. */
export const CHATS_ENTRIES: readonly WorkspaceNavEntry[] = [
    { id: 'sessions', label: 'Sessions', route: { section: 'chats', sub: 'sessions' } },
    { id: 'search', label: 'Search', route: { section: 'chats', sub: 'search' } },
    { id: 'entities', label: 'Entities', route: { section: 'chats', sub: 'entities' } },
    { id: 'file-references', label: 'File references', route: { section: 'chats', sub: 'file-references' } },
    { id: 'prompts', label: 'Prompts & code', route: { section: 'chats', sub: 'prompts' } },
    { id: 'tool-calls', label: 'Tool calls', route: { section: 'chats', sub: 'tool-calls' } },
    { id: 'analytics', label: 'Analytics', route: { section: 'chats', sub: 'analytics' } },
    { id: 'timeline', label: 'Timeline', route: { section: 'chats', sub: 'timeline' } },
];

/** The two groups in their fixed order — `Agents` first, the page the workspace opens on. */
export const WORKSPACE_GROUPS: ReadonlyArray<{ id: WorkspaceSection; label: string; entries: readonly WorkspaceNavEntry[] }> = [
    { id: 'agents', label: 'Agents', entries: AGENTS_ENTRIES },
    { id: 'chats', label: 'Chats', entries: CHATS_ENTRIES },
];

/** Display label of a section (`Agents`, `Chats`). */
export function groupLabelFor(section: WorkspaceSection): string {
    const group = WORKSPACE_GROUPS.find((candidate) => candidate.id === section);
    return group ? group.label : section;
}

/** The entry that owns a route, when the route is one of the declared entries. */
export function findEntryForRoute(route: WorkspaceRoute): WorkspaceNavEntry | undefined {
    for (const group of WORKSPACE_GROUPS) {
        const entry = group.entries.find((candidate) => candidate.route.section === route.section
            && candidate.route.sub === route.sub);
        if (entry) { return entry; }
    }
    return undefined;
}

/** Label used by the page heading, the accessibility announcement and the tests. */
export function entryLabelFor(route: WorkspaceRoute): string {
    return findEntryForRoute(route)?.label ?? String(route.sub);
}

/** `Agents — Live Dashboard`; announced through the shell's polite live region. */
export function announcementFor(state: WorkspaceLayoutState): string {
    return `${groupLabelFor(state.route.section)} — ${entryLabelFor(state.route)}`;
}

/** Options for building a fresh state. */
export interface CreateWorkspaceStateOptions extends ResolveRouteOptions {
    /** Stored per-group expansion; missing keys default to expanded. */
    expanded?: Record<string, unknown>;
    /** A route to restore. Untrusted: resolved through the router. */
    route?: unknown;
}

function copyGroups(expanded: Record<string, unknown> = {}): WorkspaceNavGroup[] {
    return WORKSPACE_GROUPS.map((group) => {
        const stored = expanded[group.id];
        return {
            id: group.id,
            label: group.label,
            expanded: typeof stored === 'boolean' ? stored : true,
            entries: group.entries.map((entry) => ({ ...entry, route: { ...entry.route } })),
        };
    });
}

/**
 * Build the state the workspace opens with.
 *
 * The default page is `agents/live` unless `chatwizard.workspace.defaultSection`
 * says `chats`, in which case it is `chats/sessions` (§5.4).
 */

/** Options accepted by `navigateTo`. */
export interface NavigateOptions extends ResolveRouteOptions {
    /**
     * Expand the target's group so the active entry is visible (default `true`).
     * A deep link into a collapsed group must show where it landed.
     */
    expandTarget?: boolean;
}

function cloneGroups(groups: readonly WorkspaceNavGroup[]): WorkspaceNavGroup[] {
    return groups.map((group) => ({
        ...group,
        entries: group.entries.map((entry) => ({ ...entry, route: { ...entry.route } })),
    }));
}

/**
 * Set the active page. The target is validated, so a malformed webview message
 * can never put the workspace on a page that does not exist.
 */
export function navigateTo(
    state: WorkspaceLayoutState,
    target: unknown,
    options: NavigateOptions = {},
): WorkspaceLayoutState {
    const resolved = resolveRoute(target, { defaultSection: options.defaultSection });
    const expandTarget = options.expandTarget !== false;
    const groups = cloneGroups(state.groups).map((group) => {
        if (group.id === resolved.route.section && expandTarget) {
            return { ...group, expanded: true };
        }
        return group;
    });
    return { ...state, route: resolved.route, groups };
}

/** Expand or collapse one group. The active route is never touched (Appendix H.2). */
export function setGroupExpanded(
    state: WorkspaceLayoutState,
    id: unknown,
    expanded: boolean,
): WorkspaceLayoutState {
    if (!isWorkspaceSection(id)) { return state; }
    return {
        ...state,
        groups: state.groups.map((group) => (group.id === id ? { ...group, expanded } : group)),
    };
}

/** Flip one group's expansion. Unknown ids are ignored — never a throw. */
export function toggleGroup(state: WorkspaceLayoutState, id: unknown): WorkspaceLayoutState {
    if (!isWorkspaceSection(id)) { return state; }
    const group = state.groups.find((candidate) => candidate.id === id);
    return setGroupExpanded(state, id, group ? !group.expanded : true);
}

/** The shape written to `chatwizard.workspaceState` (R36). */
export function serializeWorkspaceState(state: WorkspaceLayoutState): PersistedWorkspaceState {
    const groups: Record<string, boolean> = {};
    for (const group of state.groups) {
        groups[group.id] = group.expanded;
    }
    return {
        route: { section: state.route.section, sub: String(state.route.sub) },
        groups,
    };
}

export function createWorkspaceState(options: CreateWorkspaceStateOptions = {}): WorkspaceLayoutState {
    const fallbackSection: WorkspaceSection = isWorkspaceSection(options.defaultSection)
        ? options.defaultSection
        : DEFAULT_SECTION;
    const resolved = resolveRoute(options.route, { defaultSection: fallbackSection });
    return {
        route: resolved.route,
        groups: copyGroups(options.expanded),
        detailsLayout: 'wide',
    };
}

/** What restoring a stored state produced — warnings are logged, not swallowed. */
export interface WorkspaceStateRestore {
    state: WorkspaceLayoutState;
    warnings: string[];
}

/**
 * Restore the persisted route and expansion.
 *
 * A stored route that no longer exists falls back to the default page **and is
 * reported**; it is never silently dropped (Appendix H.4). Corrupt payloads
 * degrade to the default state instead of failing the panel.
 */
export function deserializeWorkspaceState(
    raw: unknown,
    options: ResolveRouteOptions = {},
): WorkspaceStateRestore {
    const warnings: string[] = [];
    let storedRoute: unknown;
    let storedGroups: Record<string, unknown> = {};

    if (raw !== undefined && raw !== null) {
        if (typeof raw !== 'object' || Array.isArray(raw)) {
            warnings.push('stored workspace state is not an object — using the default page');
        } else {
            const stored = raw as { route?: unknown; groups?: unknown };
            storedRoute = stored.route;
            if (stored.groups !== undefined && stored.groups !== null) {
                if (typeof stored.groups !== 'object' || Array.isArray(stored.groups)) {
                    warnings.push('stored group expansion is not an object — every group starts expanded');
                } else {
                    storedGroups = stored.groups as Record<string, unknown>;
                }
            }
        }
    }

    const resolved = resolveRoute(storedRoute, options);
    warnings.push(...resolved.warnings);

    const known = new Set<string>(WORKSPACE_GROUPS.map((group) => group.id));
    for (const key of Object.keys(storedGroups)) {
        if (!known.has(key)) {
            warnings.push(`ignored stored navigation group "${key}" — it no longer exists`);
            continue;
        }
        if (typeof storedGroups[key] !== 'boolean') {
            warnings.push(`stored expansion of "${key}" is not a boolean — defaulted to expanded`);
        }
    }

    return {
        state: {
            route: resolved.route,
            groups: copyGroups(storedGroups),
            detailsLayout: 'wide',
        },
        warnings,
    };
}
