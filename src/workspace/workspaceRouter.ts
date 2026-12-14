/**
 * src/workspace/workspaceRouter.ts
 *
 * Route validation and rendering targets for the unified workspace
 * (Appendix H.4).
 *
 * A route is `{ section, sub }`. Anything a webview sends — or a stored state
 * from a previous release — is untrusted, so every entry point goes through
 * `resolveRoute()`: a valid route is returned untouched, an unknown section
 * falls back to the configured default section, an unknown sub-route falls back
 * to that section's default, and the caller gets one warning per fallback to
 * log. Resolution never throws.
 *
 * Pure: no DOM, no `vscode`.
 */

import {
    AgentsRoute,
    ChatsRoute,
    WorkspaceRoute,
    WorkspaceSection,
} from './types';

/** The Agents secondary navigation (R33). */
export const AGENTS_ROUTES: readonly AgentsRoute[] = ['live', 'completed', 'history'];

/** The Chats secondary navigation (R34). */
export const CHATS_ROUTES: readonly ChatsRoute[] = [
    'sessions',
    'search',
    'entities',
    'file-references',
    'prompts',
    'tool-calls',
    'analytics',
    'timeline',
];

/** The section the workspace opens on when nothing else is configured (`agents`, §5.4). */
export const DEFAULT_SECTION: WorkspaceSection = 'agents';

/** The first entry of each section (Appendix H.1). */
export const DEFAULT_SUB_ROUTE: Readonly<Record<WorkspaceSection, AgentsRoute | ChatsRoute>> = {
    agents: 'live',
    chats: 'sessions',
};

export function isWorkspaceSection(value: unknown): value is WorkspaceSection {
    return value === 'chats' || value === 'agents';
}

export function isAgentsRoute(value: unknown): value is AgentsRoute {
    return typeof value === 'string' && (AGENTS_ROUTES as readonly string[]).includes(value);
}

export function isChatsRoute(value: unknown): value is ChatsRoute {
    return typeof value === 'string' && (CHATS_ROUTES as readonly string[]).includes(value);
}

/** True when `sub` belongs to `section` — the only place that pairing is decided. */
export function isRouteForSection(section: WorkspaceSection, sub: unknown): boolean {
    return section === 'agents' ? isAgentsRoute(sub) : isChatsRoute(sub);
}

/** The section's first page. */
export function defaultRouteFor(section: WorkspaceSection): WorkspaceRoute {
    return { section, sub: DEFAULT_SUB_ROUTE[section] };
}

/** `agents/live` — used in log lines and test assertions, never rendered. */
export function routeKey(route: WorkspaceRoute): string {
    return `${route.section}/${route.sub}`;
}

/** What a route renders: the section's controller plus the feature id inside it. */
export interface WorkspaceRenderTarget {
    section: WorkspaceSection;
    /** The active feature (`live`, `search`, …). */
    feature: string;
}

/** Maps a valid route to the section that owns the main region (Appendix H.4). */
export function renderTargetFor(route: WorkspaceRoute): WorkspaceRenderTarget {
    return { section: route.section, feature: String(route.sub) };
}

/** The result of validating an untrusted route payload. */
export interface RouteResolution {
    route: WorkspaceRoute;
    /** One entry per fallback that happened — logged once by the caller, never thrown. */
    warnings: string[];
}

/** Options accepted by `resolveRoute`; an invalid default section is ignored, not trusted. */
export interface ResolveRouteOptions {
    defaultSection?: unknown;
}

function describePayload(value: unknown): string {
    if (Array.isArray(value)) { return 'array'; }
    if (value === null) { return 'null'; }
    return typeof value;
}

/**
 * Validate a route payload and return the route the workspace should render.
 *
 * - absent payload → the default route, no warning (a first open is not an error)
 * - non-object payload → default route + one warning
 * - unknown section → default section + one warning
 * - unknown sub-route for the resolved section → that section's default + one warning
 */
export function resolveRoute(raw: unknown, options: ResolveRouteOptions = {}): RouteResolution {
    const warnings: string[] = [];
    const fallbackSection: WorkspaceSection = isWorkspaceSection(options.defaultSection)
        ? options.defaultSection
        : DEFAULT_SECTION;

    if (raw === undefined || raw === null) {
        return { route: defaultRouteFor(fallbackSection), warnings };
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
        warnings.push(`invalid route payload (${describePayload(raw)}) — opened ${routeKey(defaultRouteFor(fallbackSection))}`);
        return { route: defaultRouteFor(fallbackSection), warnings };
    }

    const candidate = raw as { section?: unknown; sub?: unknown };

    let section = fallbackSection;
    if (isWorkspaceSection(candidate.section)) {
        section = candidate.section;
    } else if (candidate.section !== undefined) {
        warnings.push(`unknown section "${String(candidate.section)}" — opened "${fallbackSection}"`);
    }

    if (candidate.sub === undefined) {
        return { route: defaultRouteFor(section), warnings };
    }
    if (!isRouteForSection(section, candidate.sub)) {
        warnings.push(
            `unknown sub-route "${String(candidate.sub)}" for section "${section}" — opened "${DEFAULT_SUB_ROUTE[section]}"`
        );
        return { route: defaultRouteFor(section), warnings };
    }
    return { route: { section, sub: candidate.sub as AgentsRoute | ChatsRoute }, warnings };
}
