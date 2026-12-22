// src/search/searchPanel.ts

import * as vscode from 'vscode';
import { SessionIndex } from '../index/sessionIndex';
import { SessionSummary, SessionSource } from '../types/index';
import { FullTextSearchEngine } from './fullTextEngine';
import { SearchResult, SearchFilter, SearchResponse, SearchIndexStatus } from './types';
import { friendlySourceName, sourceCodiconId } from '../ui/sourceUi';

export interface SearchResultItem extends vscode.QuickPickItem {
    result: SearchResult;
    summary: SessionSummary;
}

type SourceFilterState = 'all' | SessionSource;
type MessageTypeState = 'all' | 'prompts' | 'responses';

/** Options accepted by {@link SearchPanel.show}. */
export interface SearchPanelOptions {
    /** Text prefilled into the search box when the panel opens. */
    initialValue?: string;
    /**
     * Run the panel in **filter mode**. When set, the result list is a read-only
     * preview — selecting a row does nothing — and the ✓ OK button in the search
     * box reports the query plus the distinct IDs of the sessions it matched.
     */
    onApplyFilter?: (query: string, matchedSessionIds: string[]) => void;
    /**
     * Current readiness of the keyword index.
     *
     * Supplied by the extension host, which is the only place that knows how many
     * sessions exist versus how many are already indexed. Without it a search over
     * a half-built index is indistinguishable from a search that genuinely has no
     * matches, which is exactly how "search sometimes returns nothing for a minute
     * after startup" felt.
     */
    getIndexStatus?: () => SearchIndexStatus;
}

// ---------------------------------------------------------------------------
// Result mapping (exported for unit tests)
// ---------------------------------------------------------------------------

/**
 * Maps a raw search response to QuickPick items — at most one item per session
 * (results arrive score-descending, so the first hit per session is the best).
 * Each row's description names how many matches its session has, so a chat that
 * matched in five messages is not mistaken for a one-line mention.
 * Pure function: no VS Code API calls.
 */
export function buildSearchItems(
    response: SearchResponse,
    summaryMap: Map<string, SessionSummary>,
): SearchResultItem[] {
    const items: SearchResultItem[] = [];

    // Prefer the engine's counts: it counts every match before capping at
    // MAX_RESULTS, so a session whose other hits were truncated out of
    // `response.results` still reports its real count.
    const matchCounts = response.matchesBySession ?? countMatchesBySession(response.results);

    if (response.totalCount > response.results.length) {
        items.push({
            label: `$(info) Showing top ${response.results.length} of ${response.totalCount} results — refine your query`,
            result: undefined as unknown as SearchResult,
            summary: undefined as unknown as SessionSummary,
            alwaysShow: true,
        });
    }

    const seenSessions = new Set<string>();
    for (const result of response.results) {
        // results are sorted score-descending; first hit per session is the best
        if (seenSessions.has(result.sessionId)) { continue; }
        seenSessions.add(result.sessionId);

        const summary = summaryMap.get(result.sessionId);
        if (!summary) { continue; }

        // Source icon in label so source is instantly recognisable
        const srcIcon = `$(${sourceCodiconId(summary.source)})`;
        const label = `${srcIcon}  ${summary.title}`;

        const workspace = summary.workspacePath ?? summary.workspaceId;
        // Every row stands for one session; say how many of its messages matched.
        const matches = matchCounts.get(result.sessionId) ?? 1;
        const description = `${workspace}  ·  ${summary.updatedAt.slice(0, 10)}  ·  ${matches} match${matches === 1 ? '' : 'es'}`;

        // Prefix snippet with which side of the conversation matched
        const assistantName = friendlySourceName(summary.source);
        const rolePrefix = result.messageRole === 'user' ? 'You' : assistantName;
        const detail = `${rolePrefix}:  ${result.snippet}`;

        // Explicitly highlight the match range inside the detail string
        const prefixLen = rolePrefix.length + 3; // ":  "
        const item = { label, description, detail, result, summary } as SearchResultItem;
        // VS Code QuickPickItem supports 'highlights' for explicit range highlighting
        (item as unknown as Record<string, unknown>).highlights = {
            detail: [[prefixLen + result.matchStart, prefixLen + result.matchEnd]],
        };
        items.push(item);
    }

    return items;
}

/**
 * Matches per session in a result list.
 *
 * The fallback used when a {@link SearchResponse} carries no
 * `matchesBySession` (a hand-built response or a test): every hit the response
 * holds is one match for its session. Note that `SearchResponse.results` is
 * capped at MAX_RESULTS, so counts obtained this way only cover what was
 * returned — `FullTextSearchEngine.search()` supplies the complete counts.
 */
export function countMatchesBySession(results: readonly SearchResult[]): Map<string, number> {
    const counts = new Map<string, number>();
    for (const result of results) {
        counts.set(result.sessionId, (counts.get(result.sessionId) ?? 0) + 1);
    }
    return counts;
}

/**
 * Distinct session IDs in a search response, in result order.
 * Used to build a content filter ("Session contains…") from a search.
 */
export function collectMatchedSessionIds(response: SearchResponse): string[] {
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const result of response.results) {
        if (seen.has(result.sessionId)) { continue; }
        seen.add(result.sessionId);
        ids.push(result.sessionId);
    }
    return ids;
}

// ---------------------------------------------------------------------------
// Index-readiness notices (exported for unit/e2e tests)
// ---------------------------------------------------------------------------

/** Query length kept in a notice row so a pasted log line stays readable. */
const NOTICE_QUERY_MAX = 60;

/** True while the index is still being built, or provably holds fewer sessions than the view knows about. */
export function isSearchIndexIncomplete(status: SearchIndexStatus): boolean {
    return status.isIndexing || status.indexedSessions < status.totalSessions;
}

/** A non-selectable QuickPick row that explains the state of the index. */
function noticeRow(label: string, description?: string, detail?: string): SearchResultItem {
    return {
        label,
        description,
        detail,
        result: undefined as unknown as SearchResult,
        summary: undefined as unknown as SessionSummary,
        alwaysShow: true,
    };
}

/**
 * Rows that explain the state of the index around a result list.
 *
 * Returned rows are meant to be placed **above** the result rows. They exist
 * because the keyword index is populated progressively (cache restore → watcher
 * batch → archive batch): a query typed while sessions are still arriving must
 * not look identical to a query that genuinely has no matches.
 *
 * - nothing indexed yet → spinner "Building the search index…"
 * - no matches, still loading → spinner "No matches yet — the index is still loading"
 * - no matches, index complete → "No matches for …" with a hint
 * - matches, still loading → spinner "Index still loading — more matches may appear"
 */
export function buildSearchNotices(
    response: SearchResponse,
    query: string,
    status?: SearchIndexStatus,
): SearchResultItem[] {
    const rows: SearchResultItem[] = [];
    const incomplete = status !== undefined && isSearchIndexIncomplete(status);
    const progress = status === undefined || status.totalSessions === 0
        ? undefined
        : `${status.indexedSessions} of ${status.totalSessions} session${status.totalSessions === 1 ? '' : 's'} indexed`;
    const hasMatches = response.totalCount > 0;
    const trimmed = query.trim();
    const shownQuery = trimmed.length > NOTICE_QUERY_MAX
        ? `${trimmed.slice(0, NOTICE_QUERY_MAX - 1)}…`
        : trimmed;

    if (status !== undefined && status.indexedSessions === 0 && incomplete) {
        rows.push(noticeRow(
            '$(loading~spin) Building the search index…',
            progress,
            'Chats become searchable as they are indexed — results refresh automatically.',
        ));
    } else if (!hasMatches && incomplete) {
        rows.push(noticeRow(
            '$(loading~spin) No matches yet — the search index is still loading',
            progress,
            'Chats indexed after this search appear automatically while the panel is open.',
        ));
    } else if (!hasMatches && shownQuery.length > 0) {
        rows.push(noticeRow(
            `$(search) No matches for “${shownQuery}”`,
            status !== undefined ? `${status.indexedSessions} session${status.indexedSessions === 1 ? '' : 's'} searched` : undefined,
            'Try fewer or shorter words, or prefix the query with / for a regex.',
        ));
    }

    if (hasMatches && incomplete) {
        rows.push(noticeRow(
            '$(loading~spin) Index still loading — more matches may appear',
            progress,
        ));
    }

    return rows;
}

// ---------------------------------------------------------------------------
// Source filter button
// ---------------------------------------------------------------------------

const SOURCE_CYCLE_ORDER: SourceFilterState[] = [
    'all', 'copilot', 'claude', 'antigravity', 'cursor', 'cline', 'roocode', 'windsurf', 'aider',
];

function nextSourceState(current: SourceFilterState): SourceFilterState {
    const idx = SOURCE_CYCLE_ORDER.indexOf(current);
    return SOURCE_CYCLE_ORDER[(idx + 1) % SOURCE_CYCLE_ORDER.length];
}

function sourceButtonIcon(state: SourceFilterState): vscode.ThemeIcon {
    if (state === 'all') { return new vscode.ThemeIcon('list-filter'); }
    return new vscode.ThemeIcon(sourceCodiconId(state as SessionSource));
}

function sourceButtonTooltip(state: SourceFilterState): string {
    if (state === 'all') { return 'Source: All — click to filter by source'; }
    return `Source: ${friendlySourceName(state as SessionSource)} — click to cycle`;
}

// ---------------------------------------------------------------------------
// Message-type filter button  (all / prompts-only / responses-only)
// ---------------------------------------------------------------------------

function nextMsgTypeState(current: MessageTypeState): MessageTypeState {
    if (current === 'all') { return 'prompts'; }
    if (current === 'prompts') { return 'responses'; }
    return 'all';
}

function msgTypeIcon(state: MessageTypeState): vscode.ThemeIcon {
    if (state === 'prompts') { return new vscode.ThemeIcon('person'); }
    if (state === 'responses') { return new vscode.ThemeIcon('hubot'); }
    return new vscode.ThemeIcon('comment-discussion');
}

function msgTypeTooltip(state: MessageTypeState): string {
    if (state === 'all') { return 'Messages: All — click for prompts only'; }
    if (state === 'prompts') { return 'Messages: Prompts only — click for responses only'; }
    return 'Messages: Responses only — click for All';
}

// ---------------------------------------------------------------------------
// SearchPanel
// ---------------------------------------------------------------------------

export class SearchPanel {
    /**
     * Open the search QuickPick.
     *
     * Without `options.onApplyFilter` this is the regular *Chat Wizard: Search*
     * behaviour: results are clickable and open the matched session. With it, the
     * panel runs in **filter mode** — a read-only preview plus a ✓ OK button that
     * hands the query and its matching session IDs back to the caller.
     *
     * When `options.getIndexStatus` is supplied the panel also explains a partial
     * index (spinner rows, live refresh) instead of showing an empty list.
     */
    static show(
        context: vscode.ExtensionContext,
        index: SessionIndex,
        engine: FullTextSearchEngine,
        options: SearchPanelOptions = {}
    ): void {
        const onApplyFilter = options.onApplyFilter;
        const filterMode = onApplyFilter !== undefined;

        // Build summary lookup map once
        const summaryMap = new Map<string, SessionSummary>();
        for (const summary of index.getAllSummaries()) {
            summaryMap.set(summary.id, summary);
        }

        // Filter state
        let sourceFilter: SourceFilterState = 'all';
        let msgTypeFilter: MessageTypeState = 'all';
        /** Session IDs matched by the most recent search (filter mode → applied on OK). */
        let lastMatchedSessionIds: string[] = [];

        // Buttons — cast to mutable so we can update iconPath/tooltip in place
        type MutableButton = { iconPath: vscode.ThemeIcon; tooltip: string };

        const sourceButton = {
            iconPath: sourceButtonIcon(sourceFilter),
            tooltip: sourceButtonTooltip(sourceFilter),
        } as MutableButton;

        const msgTypeButton = {
            iconPath: msgTypeIcon(msgTypeFilter),
            tooltip: msgTypeTooltip(msgTypeFilter),
        } as MutableButton;

        const semanticButton: vscode.QuickInputButton = {
            iconPath: new vscode.ThemeIcon('sparkle'),
            tooltip: 'Switch to topic similarity search',
        };

        // Filter mode: the ✓ OK button lives in the search box and applies the
        // current result set to the Sessions view instead of opening a result.
        const okButton: vscode.QuickInputButton = {
            iconPath: new vscode.ThemeIcon('check'),
            tooltip: 'OK — filter the Sessions view by this search',
        };

        const buildButtons = (): vscode.QuickInputButton[] => filterMode
            ? [okButton, sourceButton as vscode.QuickInputButton, msgTypeButton as vscode.QuickInputButton]
            : [sourceButton as vscode.QuickInputButton, msgTypeButton as vscode.QuickInputButton, semanticButton];

        const quickPick = vscode.window.createQuickPick<SearchResultItem>();
        quickPick.placeholder = filterMode
            ? 'Session contains… (preview only — click OK to filter the Sessions view)'
            : 'Search chat history… (prefix with / for regex)';
        if (filterMode) {
            quickPick.title = 'Session contains… — results are a preview; click ✓ OK to apply the filter';
        }
        // matchOnDetail lets VS Code highlight the query text inside the snippet
        quickPick.matchOnDescription = false;
        quickPick.matchOnDetail = true;
        quickPick.buttons = buildButtons();

        let debounceTimer: ReturnType<typeof setTimeout> | undefined;
        let indexRefreshTimer: ReturnType<typeof setInterval> | undefined;

        /**
         * Stop re-running the query when the index finishes loading (or the panel
         * closes). Safe to call at any time.
         */
        function stopIndexRefresh(): void {
            if (indexRefreshTimer !== undefined) {
                clearInterval(indexRefreshTimer);
                indexRefreshTimer = undefined;
            }
        }

        /**
         * While the index is still being built, re-run the current query so matches
         * appear without the user retyping. Sessions arrive progressively (cache
         * restore → watcher batch → archive batch), and "it works if I search
         * again later" is exactly what this removes.
         */
        function keepRefreshingWhileIndexing(): void {
            const status = options.getIndexStatus?.();
            if (status === undefined || !isSearchIndexIncomplete(status)) {
                stopIndexRefresh();
                return;
            }
            if (indexRefreshTimer !== undefined) { return; }
            indexRefreshTimer = setInterval(() => {
                const current = options.getIndexStatus?.();
                if (current === undefined || !isSearchIndexIncomplete(current)) {
                    stopIndexRefresh();
                    return;
                }
                if (quickPick.value) { runSearch(quickPick.value); }
            }, 1_500);
        }

        function runSearch(value: string): void {
            const isRegex = value.startsWith('/');
            const text = isRegex ? value.slice(1) : value;

            if (!text) {
                lastMatchedSessionIds = [];
                quickPick.items = [];
                stopIndexRefresh();
                return;
            }

            const filter: SearchFilter = {};
            if (sourceFilter !== 'all') {
                filter.source = sourceFilter as SessionSource;
            }
            filter.searchPrompts = msgTypeFilter !== 'responses';
            filter.searchResponses = msgTypeFilter !== 'prompts';

            const status = options.getIndexStatus?.();

            let response: SearchResponse;
            try {
                response = engine.search({ text, isRegex, filter });
            } catch {
                lastMatchedSessionIds = [];
                quickPick.items = [];
                return;
            }

            lastMatchedSessionIds = collectMatchedSessionIds(response);
            // Readiness notices first: a spinner row while the index is still
            // filling up keeps "not ready yet" distinguishable from "no matches".
            quickPick.items = [
                ...buildSearchNotices(response, text, status),
                ...buildSearchItems(response, summaryMap),
            ];
            keepRefreshingWhileIndexing();
        }

        quickPick.onDidChangeValue((value) => {
            if (debounceTimer !== undefined) { clearTimeout(debounceTimer); }
            debounceTimer = setTimeout(() => {
                debounceTimer = undefined;
                runSearch(value);
            }, 300);
        });

        quickPick.onDidTriggerButton((button) => {
            if (button === okButton && onApplyFilter) {
                // Cancel a pending debounce so the applied set matches what is on
                // screen, then hand the query + its sessions to the caller.
                if (debounceTimer !== undefined) {
                    clearTimeout(debounceTimer);
                    debounceTimer = undefined;
                }
                const query = quickPick.value.trim();
                runSearch(quickPick.value);
                onApplyFilter(query, query ? lastMatchedSessionIds : []);
                quickPick.hide();
                return;
            }
            if (button === semanticButton) {
                vscode.commands.executeCommand('chatwizard.semanticSearch');
                quickPick.hide();
                return;
            }
            if (button === sourceButton) {
                sourceFilter = nextSourceState(sourceFilter);
                sourceButton.iconPath = sourceButtonIcon(sourceFilter);
                sourceButton.tooltip = sourceButtonTooltip(sourceFilter);
            } else if (button === msgTypeButton) {
                msgTypeFilter = nextMsgTypeState(msgTypeFilter);
                msgTypeButton.iconPath = msgTypeIcon(msgTypeFilter);
                msgTypeButton.tooltip = msgTypeTooltip(msgTypeFilter);
            }
            quickPick.buttons = buildButtons();
            runSearch(quickPick.value);
        });

        quickPick.onDidAccept(() => {
            // Filter mode: rows are a read-only preview. Only the ✓ OK button
            // accepts — clicking a result must never open (or navigate to) it.
            if (filterMode) { return; }

            const active = quickPick.activeItems[0];
            if (active && active.result) {
                const raw = quickPick.value;
                const term = raw.startsWith('/') ? raw.slice(1) : raw;
                vscode.commands.executeCommand('chatwizard.openSession', active.summary, term);
            }
        });

        quickPick.onDidHide(() => {
            if (debounceTimer !== undefined) { clearTimeout(debounceTimer); }
            stopIndexRefresh();
            quickPick.dispose();
        });

        if (options.initialValue) {
            quickPick.value = options.initialValue;
            runSearch(options.initialValue);
        }

        quickPick.show();
    }

    /**
     * Open the search QuickPick in **filter mode** — the "Session contains…"
     * entry of `Chat Wizard: Filter Sessions…`.
     *
     * Differences from {@link SearchPanel.show}:
     * - result rows are previews only; accepting one does nothing,
     * - a ✓ OK button in the search box applies the query, reporting the query
     *   text plus the distinct IDs of every session it matched.
     */
    static showFilter(
        context: vscode.ExtensionContext,
        index: SessionIndex,
        engine: FullTextSearchEngine,
        onApplyFilter: (query: string, matchedSessionIds: string[]) => void,
        initialValue?: string,
        getIndexStatus?: () => SearchIndexStatus,
    ): void {
        SearchPanel.show(context, index, engine, { initialValue, onApplyFilter, getIndexStatus });
    }
}
