/**
 * src/workspace/chatsWorkspace.ts
 *
 * The Chats section's route table (§5.2, R34).
 *
 * Phase 4 does **not** re-implement the Chats features: each entry proxies the
 * existing command the sidebar already offers, and the main region says so
 * ("opens the existing view"). Phase 10 replaces the proxies with in-workspace
 * renders and retires the sidebar; the table stays the single place that maps a
 * route to its current entry point.
 *
 * Some entries have no standalone entry point today (`Entities` lives in the
 * session reader). Those are declared honestly with `command: undefined` — the
 * shell shows what exists instead of inventing a command.
 *
 * Pure: no `vscode`, no DOM.
 */

import { ChatsRoute } from './types';

/** One Chats route and the existing surface that provides it today. */
export interface ChatsRouteProxy {
    route: ChatsRoute;
    label: string;
    /** One sentence shown in the workspace main region. */
    description: string;
    /**
     * The command that already provides this feature. `undefined` when the
     * feature has no standalone entry point yet (Phase 10 builds the view).
     */
    command?: string;
    /** True when clicking the proxy runs a command; false when only the note applies. */
    proxyNote: string;
}

/** The Chats route table, in the order Appendix H.1 fixes. */
export const CHATS_ROUTE_PROXIES: readonly ChatsRouteProxy[] = [
    {
        route: 'sessions',
        label: 'Sessions',
        description: 'Browse every indexed conversation by date, workspace or folder.',
        command: 'chatwizard.focusSessionTree',
        proxyNote: 'Proxy — opens the existing Chat Sessions view in the sidebar.',
    },
    {
        route: 'search',
        label: 'Search',
        description: 'Full-text and semantic search across every indexed conversation.',
        command: 'chatwizard.search',
        proxyNote: 'Proxy — opens the existing Search panel.',
    },
    {
        route: 'entities',
        label: 'Entities',
        description: 'Files, functions, errors and decisions extracted from a conversation.',
        proxyNote: 'Today the Entities row lives inside the session reader; a dedicated workspace view arrives in Phase 10.',
    },
    {
        route: 'file-references',
        label: 'File references',
        description: 'Which conversations mentioned the file you are looking at.',
        command: 'chatwizard.showFileHistory',
        proxyNote: 'Proxy — shows session history for the active file (open a file first).',
    },
    {
        route: 'prompts',
        label: 'Prompts & code',
        description: 'Reusable prompts and code blocks extracted from your history.',
        command: 'chatwizard.showPromptLibrary',
        proxyNote: 'Proxy — opens the existing Prompt Library panel.',
    },
    {
        route: 'tool-calls',
        label: 'Tool calls',
        description: 'Tool and MCP invocations recorded across agent sessions.',
        command: 'chatwizard.showToolCalls',
        proxyNote: 'Proxy — focuses the LLM Tool Calls section of the Commands view.',
    },
    {
        route: 'analytics',
        label: 'Analytics',
        description: 'Token usage, cost and activity across your sessions.',
        command: 'chatwizard.showAnalytics',
        proxyNote: 'Proxy — opens the existing Analytics dashboard.',
    },
    {
        route: 'timeline',
        label: 'Timeline',
        description: 'Conversation activity in chronological order.',
        command: 'chatwizard.showTimeline',
        proxyNote: 'Proxy — focuses the existing Timeline view.',
    },
];

/** Look up a route's proxy; `undefined` for a route the table does not declare. */
export function chatsProxyFor(route: string): ChatsRouteProxy | undefined {
    return CHATS_ROUTE_PROXIES.find((proxy) => proxy.route === route);
}
