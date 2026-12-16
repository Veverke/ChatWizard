import * as vscode from 'vscode';
import { SessionIndex, toSummary } from './index/sessionIndex';
import { Session, ScopedWorkspace, SessionSource, ChronicleData } from './types/index';
import { ChatWizardWatcher, startWatcher } from './watcher/fileWatcher';
import { WorkspaceScopeManager, workspacePathsForIds } from './watcher/workspaceScope';
import { WorkspaceLinker, readFollowRenamesMode } from './workspace/workspaceLinker';
import { isSessionInScope } from './watcher/sessionScopeFilter';
import { discoverCopilotWorkspacesAsync } from './readers/copilotWorkspace';
import { discoverClaudeWorkspacesAsync } from './readers/claudeWorkspace';
import { discoverCursorWorkspacesAsync } from './readers/cursorWorkspace';
import { discoverWindsurfWorkspacesAsync } from './readers/windsurfWorkspace';
import { friendlySourceName, sourceCodiconId } from './ui/sourceUi';
import { canReparseInFull, reparseSessionInFull } from './parsers/fullReparse';
import {
    SessionTreeProvider,
    SessionTreeItem,
    DateGroupTreeItem,
    ContextGroupTreeItem,
    FolderGroupTreeItem,
    LoadMoreTreeItem,
    SortKey,
    SortCriterion,
    SortStack,
    SORT_KEY_LABELS,
    SessionFilter,
    SessionParseWarningDecorationProvider,
    GroupMode,
    getDateBucket,
    branchGroupKey,
} from './views/sessionTreeProvider';
import { CodeBlockTreeProvider, CodeBlockFilter, CbSortMode, CodeBlockSessionRef, CbGroupMode } from './views/codeBlockTreeProvider';
import { SessionWebviewPanel } from './views/sessionWebviewPanel';
import { FullTextSearchEngine } from './search/fullTextEngine';
import { SearchPanel } from './search/searchPanel';
import { AnnotationSearchPanel } from './search/annotationSearchPanel';
import { registerExportCommands, performExport } from './export/exportCommands';
import { exportSessionAsHtml } from './export/sessionHtmlExporter';
import { CodeBlockSearchEngine } from './codeblocks/codeBlockSearchEngine';
import { CodeBlocksPanel } from './codeblocks/codeBlocksPanel';
import { PromptLibraryPanel } from './prompts/promptLibraryPanel';
import { PromptLibraryViewProvider } from './prompts/promptLibraryViewProvider';
import { AnalyticsPanel } from './analytics/analyticsPanel';
import { AnalyticsViewProvider } from './analytics/analyticsViewProvider';
import { ModelUsageViewProvider } from './analytics/modelUsageViewProvider';
import { analyticsServiceFor } from './analytics/analyticsService';
import { TimelineViewProvider } from './timeline/timelineViewProvider';
import { KbViewProvider } from './analytics/kbViewProvider';
import { KbStore } from './analytics/kbStore';
import { setKbEmbeddingEngine } from './analytics/kbClassifier';
import { ClassificationStore } from './analytics/classificationStore';
import { ChatSessionArranger, DEFAULT_AUTO_CLASSIFY_CONFIG } from './analytics/chatSessionArranger';
import type { AutoClassifyConfig, AutoClassifyRunResult } from './analytics/chatSessionArranger';
import { AutoClassifyStore } from './analytics/autoClassifyStore';
import { combineChats, toCombineInput, MAX_COMBINE_SESSIONS } from './analytics/chatCombiner';
import { isRunningInCursor } from './analytics/llmClient';
import { TelemetryRecorder } from './telemetry/telemetryRecorder';
import { registerManageWorkspacesCommand } from './commands/manageWorkspaces';
import { registerPaletteCommands } from './commands/paletteCommands';
import { registerSessionLifecycleCommands } from './commands/sessionLifecycleCommands';
import { buildSortMenuItems, DEFAULT_SORT, formatSortCriterion } from './commands/sortMenuData';
import { SemanticIndexer, defaultVsCodeApi, SEMANTIC_CONSENT_KEY } from './search/semanticIndexer';
import { EmbeddingEngine } from './search/embeddingEngine';
import { SemanticIndex } from './search/semanticIndex';
import { SemanticModelInstaller, DEFAULT_FALLBACK_BASE_URL, type SemanticModelSourceOptions } from './search/semanticModelInstaller';
import { resolveLocalModel } from './search/localModelPath';
import { registerSemanticModelCommands } from './search/semanticModelCommands';
import { extractWorkItemsFromSession } from './utils/workItemExtractor';
import { SemanticSearchPanel } from './search/semanticSearchPanel';
import { McpServer } from './mcp/mcpServer';
import { McpAuthManager } from './mcp/mcpAuthManager';
import { McpConfigHelper, McpConfigTarget } from './mcp/mcpConfigHelper';
import { SearchTool } from './mcp/tools/searchTool';
import { FindSimilarTool } from './mcp/tools/findSimilarTool';
import { GetSessionTool } from './mcp/tools/getSessionTool';
import { GetSessionFullTool } from './mcp/tools/getSessionFullTool';
import { ListRecentTool } from './mcp/tools/listRecentTool';
import { GetContextTool } from './mcp/tools/getContextTool';
import { ListSourcesTool } from './mcp/tools/listSourcesTool';
import { ServerInfoTool } from './mcp/tools/serverInfoTool';
import { QueryHistoryPrompt, ContinueFromHistoryPrompt, GetPromptsPrompt } from './mcp/prompts/contextPrompts';
import { isNewerVersion } from './utils/semver';
import { createLogger, getSharedChannel, type BoundLogger } from './utils/logger';
import { configureVSCodeLogging } from './utils/vscodeLogger';
import { loadUiState, saveUiState, loadWorkspaceState, saveWorkspaceState, loadAgentViewState, saveAgentViewState } from './utils/persistedUiState';
import { ChatWizardWorkspacePanel, ChatWizardWorkspaceDeps, WORKSPACE_VIEW_TYPE } from './workspace/chatWizardWorkspacePanel';
import { registerChatParticipant } from './mcp/chatParticipant';
import { NullSemanticIndexer, ISemanticIndexer } from './search/semanticContracts';
import { SidecarMetadataStore } from './index/sidecarMetadataStore';
import { FolderStore } from './index/folderStore';
import { SessionArchive } from './archive/sessionArchive';
import { SummaryGenerator, runSummaryBackgroundJob } from './analytics/summaryGenerator';
import { runEntityExtractionJob } from './analytics/entityExtractor';
import { ObsidianExporter } from './export/obsidianExporter';
import { NotionExporter } from './export/notionExporter';
import { SessionsForFileTool } from './mcp/tools/sessionsForFileTool';
import { SessionsForBranchTool } from './mcp/tools/sessionsForBranchTool';
import { SessionsForWorkItemTool } from './mcp/tools/sessionsForWorkItemTool';
import { FileHistoryStatusBarItem } from './ui/fileHistoryStatusBar';
import { BrandingStatusBarItem } from './ui/brandingStatusBar';
import { DidYouKnowNudge } from './ui/didYouKnowNudge';
import { startUserSurveyPrompt, showSurveyPromptManually } from './ui/userSurveyPrompt';
import { FileHistoryCodeLensProvider } from './ui/fileHistoryCodeLens';
import { FileHistoryPanel } from './views/fileHistoryPanel';
import { discoverChronicleDbsAsync } from './readers/chronicleWorkspace';
import { ActiveSessionTagButton } from './ui/activeSessionTagButton';
import { LiveSessionTracker } from './utils/liveSessionTracker';
import { PromptAnalyzer } from './analytics/promptAnalyzer';
import { readChronicleCheckpoints, readChronicleSessions } from './parsers/chronicle';
import { CacheIntegration } from './cache/cacheIntegration';
import { AgentAcknowledgementStore } from './agents/agentAcknowledgementStore';
import {
    DEFAULT_HISTORY_MAX_EXECUTIONS,
    IAgentExecutionHistoryStore,
    InMemoryAgentExecutionHistoryStore,
    SqliteAgentExecutionHistoryStore,
} from './agents/agentExecutionHistoryStore';
import { AgentHistoryIngest } from './agents/agentHistoryIngest';
import { AgentRegistry } from './agents/agentRegistry';
import { AgentDashboardView } from './agents/agentDashboardView';
import { DEFAULT_AGENT_DETAILS_EVENT_LIMIT } from './agents/agentDetailsModel';
import { sessionAgentDetailsProvider } from './agents/agentDetailsProvider';
import { DEFAULT_AGENT_MAX_CARDS } from './agents/agentCardRenderer';
import { AgentSource } from './agents/sources/agentSource';
import {
    DEFAULT_DEMO_COMPLETED_COUNT,
    DEFAULT_DEMO_LIVE_COUNT,
    DemoAgentSource,
} from './agents/sources/demoAgentSource';
import {
    AgentSourceConfig,
    DEFAULT_COMPLETED_LIMIT,
    SessionAgentSource,
    thresholdsFromConfig,
} from './agents/sources/sessionAgentSource';
import { PersistRetryQueue, isSqliteBusyError } from './cache/persistRetryQueue';
import { resolveSharedCacheDir } from './utils/sharedCachePath';
import { recordHostRuntimeInfo } from './utils/hostRuntimeInfo';
import {
    LogService,
    createDefaultLogSourceRegistry,
    ExecutedCommandsProvider,
    ToolCallsProvider,
    UnifiedTimelineProvider,
    DiffExplorerProvider,
    CommandsViewProvider,
    eventOfCommandsNode,
    registerLogCommands,
    LogTreeViews,
    LogEvent,
    showEventWebview,
    registerDiffViewer,
    openVisualDiff,
    resolveWorkspaceScope,
} from './logs';
import * as path from 'path';
import { RestApiServer } from './api/restApiServer';
import { CloudSyncManager } from './cloud/cloudSyncManager';

let watcher: ChatWizardWatcher | undefined;
/** Deferred reference — set after scopeManager is created so the archive listener
 *  (registered before scopeManager) can filter restored sessions by workspace scope. */
let _scopeManagerRef: WorkspaceScopeManager | undefined;
/**
 * Global-state key holding the workspace folder paths of the last resolved
 * Commands-view scope. Persisted so the first render after a reload is scoped
 * even though workspace discovery runs asynchronously.
 */
const COMMANDS_SCOPE_PATHS_KEY = 'chatwizard.commandsViewWorkspacePaths';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    const startedAt = Date.now();

    // Bind the logger to VS Code before the first log line (§docs/testing.md,
    // host-tier split). Module-scope `createLogger()` calls resolve lazily.
    configureVSCodeLogging(context);

    const channel = getSharedChannel();
    context.subscriptions.push(channel);
    channel.appendLine('[Chat Wizard] activate() started.');

    const log = createLogger(channel).withContext('Activate');
    log.info('Extension activation started');

    // Notify once if running in Cursor without the agent CLI
    // TEMPORARILY DISABLED: the Cursor agent CLI is unreliable. KB classification
    // falls back to the embedding-based semantic search model instead.
    //
    // Changed to allow release of 1.6 without further testing: LLMs for VSC,
    // fallback to embedding-based semantic search on Cursor/alikes.
    // maybeNotifyCursorAgentMissing(context.globalState, vscode.env.appName, process.execPath);

    // Context key so the Knowledge Base view tab only shows in VS Code.
    // Await so the `when` clause in package.json is active before the view container renders.
    await vscode.commands.executeCommand('setContext', 'chatwizard:isVSCode', !isRunningInCursor());

    // Log all chatwizard.* config settings at startup
    const cfg = vscode.workspace.getConfiguration('chatwizard');
    const allCfg = cfg.inspect<unknown>('');
    log.info('Configuration: enableSemanticSearch=%s logLevel=%s enableTelemetry=%s',
        cfg.get('enableSemanticSearch', true),
        cfg.get('logLevel', 'INFO'),
        cfg.get('enableTelemetry', false));

    // Local telemetry recorder (opt-in, no external calls)
    const telemetry = new TelemetryRecorder(context.globalStorageUri.fsPath);
    const telemetryCfg = vscode.workspace.getConfiguration('chatwizard');
    telemetry.setEnabled(telemetryCfg.get<boolean>('enableTelemetry') ?? false);

    // Non-blocking update check — rate-limited to once per day via globalState
    void checkForExtensionUpdate(context, channel);

    const index = new SessionIndex();

    // Feature 43: Apply session retention days from config (0 = no limit)
    const retentionDays = vscode.workspace.getConfiguration('chatwizard').get<number>('sessionRetentionDays', 0);
    if (retentionDays > 0) {
        index.setRetentionDays(retentionDays);
    }

    // ── Shared cache directory + extension-host runtime record ───────────────
    // Both SQLite databases live here, and so does the record of the Electron /
    // NODE_MODULE_VERSION the native `better-sqlite3` build must match.
    // `scripts/rebuild-native.js` reads that record so it always rebuilds for
    // the exact VS Code the extension is running in (the installed VS Code no
    // longer advertises its Electron version).
    const sharedCacheDirSetting = vscode.workspace.getConfiguration('chatwizard').get<string>('sharedCacheDir', '');
    const sharedCacheDir = resolveSharedCacheDir(sharedCacheDirSetting);
    const hostRuntime = recordHostRuntimeInfo(sharedCacheDir, vscode.version);
    channel.appendLine(
        `[Chat Wizard] Extension host: VS Code ${vscode.version}, Electron ${hostRuntime?.electron ?? process.versions['electron'] ?? '?'}, ` +
        `Node ${hostRuntime?.node ?? process.versions['node']}, NODE_MODULE_VERSION ${hostRuntime?.modules ?? process.versions['modules'] ?? '?'}. ` +
        `Native modules (better-sqlite3) must be built for that ABI.`
    );

    // ── Feature 24: SQLite Persistent Cache ──────────────────────────────────
    // Only enable the native better-sqlite3 cache in VS Code proper.
    // Cursor, Windsurf, and other non-VS Code IDEs bundle a different Electron
    // version whose NODE_MODULE_VERSION ABI is incompatible with better-sqlite3
    // compiled for VS Code's Electron.  The parsers for those IDEs read directly
    // from the IDE's own SQLite databases (via sql.js WASM), so re-parsing on
    // startup is fast enough that the cache is unnecessary.
    // Wrap in try/catch so a corrupt/unreadable DB does not block the entire
    // extension startup — the extension can still function without the cache.
    const enableCache = vscode.workspace.getConfiguration('chatwizard').get<boolean>('enablePersistentCache', true);
    const appName = vscode.env.appName ?? '';
    const isVSCode = /visual studio code/i.test(appName);
    let cacheIntegration: CacheIntegration | undefined;
    if (enableCache && isVSCode) {
        channel.appendLine('[Chat Wizard] Initialising SQLite persistent cache…');
        try {
            // Feature 24b (shared cache): the shared cache directory is resolved
            // once near the top of activate() — the same path the agent-log
            // store uses, so both databases stay side by side.
            channel.appendLine(`[Chat Wizard] Cache directory: ${sharedCacheDir}`);
            cacheIntegration = new CacheIntegration(sharedCacheDir);
            channel.appendLine('[Chat Wizard] SQLite persistent cache initialised.');
        } catch (err) {
            channel.appendLine(`[Chat Wizard] SQLite cache init failed (continuing without cache): ${err}`);
        }
    } else if (enableCache && !isVSCode) {
        channel.appendLine(`[Chat Wizard] Skipping SQLite cache — running in ${appName} (better-sqlite3 NODE_MODULE_VERSION mismatch).`);
    }

    // Feature 51 — turn removal is persisted in the chat DB, so the reader only
    // offers it when the cache is available.
    SessionWebviewPanel._cacheStore = cacheIntegration?.cacheManager;

    // ── Rename tracking (workspace identity + folder links) ────────────────
    // The cache also stores repository fingerprints and accepted folder links, so
    // the linker needs it. Without a cache the feature degrades to "off": nothing
    // is fingerprinted and nothing is linked.
    const workspaceLinker = cacheIntegration
        ? new WorkspaceLinker(cacheIntegration.cacheManager, channel)
        : undefined;

    // ── Commands view workspace scope (structural) ──────────────────────────
    // The agent-log store is shared by every workspace on the machine (it lives
    // in the shared cache directory), so the Commands view must be scoped — or
    // it mixes commands/diffs from other repositories that happen to be
    // indexed. The scope mirrors the Sessions view:
    //   1. the VS Code open folder(s) — the workspace that is actually active;
    //   2. otherwise the ChatWizard workspace selection ("Manage Watched
    //      Workspaces"), which is what a window without an open folder shows.
    // It is (re-)applied at activation, whenever the folders change, after
    // workspace discovery and after the selection changes. The provider is
    // created further below, so the re-application goes through a deferred
    // reference.
    let commandsViewProviderRef: CommandsViewProvider | undefined;
    // Seed from the persisted selection paths so the first render after a reload
    // is already scoped (workspace discovery runs asynchronously below).
    let selectedWorkspaceScopePaths: string[] =
        context.globalState.get<string[]>(COMMANDS_SCOPE_PATHS_KEY) ?? [];
    const applyLogWorkspaceScope = (selectedWorkspacePaths?: string[]): void => {
        if (selectedWorkspacePaths) {
            selectedWorkspaceScopePaths = selectedWorkspacePaths;
            void context.globalState.update(COMMANDS_SCOPE_PATHS_KEY, selectedWorkspacePaths);
        }
        const openFolderPaths = (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath);
        const paths = resolveWorkspaceScope(openFolderPaths, selectedWorkspaceScopePaths);
        if (!commandsViewProviderRef) { return; }
        try {
            commandsViewProviderRef.setWorkspaceScope(paths);
            channel.appendLine(
                `[Chat Wizard] Commands view workspace scope: ${paths.length > 0 ? paths.join(', ') : '(all workspaces)'}`
            );
        } catch (err) {
            channel.appendLine(`[Chat Wizard] Could not apply Commands view workspace scope: ${err}`);
        }
    };

    // ── Watch-logs Phase 1: normalized agent-execution log event store ──────
    // Uses the same shared directory as the session cache so the log event DB
    // (chatwizard-log-events.db) is readable across IDEs.
    //
    // `LogService` is self-healing: better-sqlite3 is a native dependency, and
    // when its binding cannot be loaded (extension dev host started with F5
    // without `npm run rebuild:native`, non-VS Code IDE with a different
    // Electron ABI, read-only cache dir, …) the service degrades to an
    // in-memory store instead of throwing. Losing persistence must never take
    // the whole watch-logs UI down with it.
    let logService: LogService | undefined;
    try {
        logService = new LogService(sharedCacheDir, createDefaultLogSourceRegistry());
        if (logService.isPersistent) {
            channel.appendLine(`[Chat Wizard] Watch-logs event store initialised (${logService.store.dbPath}).`);
        } else {
            const reason = logService.storeError?.message ?? 'SQLite unavailable';
            channel.appendLine(
                '[Chat Wizard] Watch-logs event store running IN MEMORY ' +
                `(events are not persisted, the Commands view starts empty): ${reason}`
            );
            channel.appendLine(
                '[Chat Wizard] The SQLite binding (better-sqlite3) must be compiled for this ' +
                `extension host's ABI (NODE_MODULE_VERSION ${process.versions['modules'] ?? '?'}). ` +
                'Rebuild it with `npm run rebuild:native` — the script now reads ' +
                `vscode-host-runtime.json from the cache directory (Electron ${hostRuntime?.electron ?? '?'}).`
            );
            // An empty Commands view with a full database is impossible to
            // diagnose otherwise (`vscode.window.showWarningMessage` avoids
            // stealing focus; the dropdown explains the fix).
            void vscode.window
                .showWarningMessage(
                    'Chat Wizard: agent-log storage is unavailable for this VS Code version, so the Commands view starts empty. ' +
                    `Reason: ${reason}`,
                    'Show Details',
                    'Dismiss'
                )
                .then((choice) => {
                    if (choice === 'Show Details') {
                        channel.show(true);
                    }
                });
        }
    } catch (err) {
        channel.appendLine(`[Chat Wizard] Watch-logs store init failed (continuing without it): ${err}`);
    }
    // ── Commands view: one pipeline, fed by the session index ──────────────
    // Every Commands source is the chat artifact itself, so the Commands view
    // never reads a file of its own: it subscribes to the session index's typed
    // events and *projects* the Session the index already parsed
    // (`LogService.ingestSession` → `projectSessionToEvents`). Initial indexing
    // and live rewrites/removals therefore keep `agent_events` in sync with
    // zero extra watching, and the reader and the Commands view share one
    // message numbering by construction.
    if (logService) {
        try {
            /**
             * Session label resolver shared by the Executed Commands and Unified
             * Timeline sections.
             *
             * The Commands view groups rows per chat session and labels each
             * group with the chat title the Sessions view shows — never the raw
             * session id. Three sources, in order:
             *   1. the live session index (custom/sidecar titles included),
             *   2. the persistent session cache (sessions that are outside the
             *      current workspace scope / retention window, so not indexed),
             *   3. the title stamped on the log events at harvest time
             *      (see `LogService.stampSessionTitle`), applied by the providers.
             */
            const resolveLogSessionTitle = (sessionId: string): string | undefined => {
                try {
                    const fromIndex = index.getTitleFor(sessionId);
                    if (fromIndex && fromIndex.trim().length > 0) { return fromIndex; }
                } catch {
                    // Index lookups must never break tree rendering.
                }
                try {
                    return cacheIntegration?.cacheManager.getSessionTitle(sessionId);
                } catch {
                    return undefined;
                }
            };
            const executedCommandsProvider = new ExecutedCommandsProvider(logService, resolveLogSessionTitle);
            const toolCallsProvider = new ToolCallsProvider(logService, resolveLogSessionTitle);
            const timelineProvider = new UnifiedTimelineProvider(logService, resolveLogSessionTitle);
            // The Diff Explorer is session-first too, so its chat rows use the
            // same live title resolver as the other three sections.
            const diffExplorerProvider = new DiffExplorerProvider(logService, resolveLogSessionTitle);
            // One sidebar view ("Commands") whose four sections are Terminal
            // Commands / LLM Tool Calls / Unified Timeline / Diff Explorer.
            const commandsViewProvider = new CommandsViewProvider(
                executedCommandsProvider,
                toolCallsProvider,
                timelineProvider,
                diffExplorerProvider
            );
            context.subscriptions.push(commandsViewProvider);

            // ── Commands view: restrict to the current workspace ────────────
            // `applyLogWorkspaceScope()` (declared above) resolves the scope from
            // the VS Code open folder(s), falling back to the ChatWizard workspace
            // selection. It is re-applied whenever the folders or the selection
            // change, and once workspace discovery has resolved the selection.
            commandsViewProviderRef = commandsViewProvider;
            applyLogWorkspaceScope();
            context.subscriptions.push(
                vscode.workspace.onDidChangeWorkspaceFolders(() => applyLogWorkspaceScope())
            );
            // Phase 4 (performance): the harvesters fire once per session file,
            // so the initial index can request hundreds of rebuilds in a burst.
            // Debounce them into one refresh per quiet window.
            let refreshTimer: ReturnType<typeof setTimeout> | undefined;
            const refreshLogPanels = () => {
                if (refreshTimer) { clearTimeout(refreshTimer); }
                refreshTimer = setTimeout(() => {
                    refreshTimer = undefined;
                    commandsViewProvider.refresh();
                }, 250);
            };
            context.subscriptions.push({
                dispose: () => { if (refreshTimer) { clearTimeout(refreshTimer); } },
            });
            /**
             * Project one parsed session into the Commands-view store.
             *
             * This is the whole ingest path: the session index hands over the
             * Session it already parsed (the same object the reader renders), and
             * `LogService.ingestSession` turns its `blocks` into events. No chat
             * artifact is read twice, and no format is interpreted twice — which
             * is what kept the Commands view and the reader in sync for Copilot
             * and broke them for everything else.
             */
            const ingestSessionIntoLedger = (session: Session): void => {
                const result = logService.ingestSession(session);
                if (result.errors.length > 0) {
                    createLogger().withContext('WatchLogs')
                        .warn('session %s: %d projection issue(s): %s',
                            session.id, result.errors.length, result.errors[0]);
                }
                // No title stamp needed: the projection already writes the session's
                // current title onto every row it inserts, so re-reading the rows
                // after each ingest would only add a query + a write per session to
                // the startup burst. `stampSessionTitle` stays for renames of a
                // session that is no longer re-parsed.
                refreshLogPanels();
            };
            const sessionEventListener = index.addTypedChangeListener((event) => {
                try {
                    switch (event.type) {
                        case 'upsert':
                            ingestSessionIntoLedger(event.session);
                            break;
                        case 'batch':
                            for (const session of event.sessions) {
                                ingestSessionIntoLedger(session);
                            }
                            break;
                        case 'remove':
                            logService.removeEventsForSession(event.sessionId);
                            refreshLogPanels();
                            break;
                        default:
                            break;
                    }
                } catch (err) {
                    // Log harvesting must never break session indexing.
                    createLogger().withContext('WatchLogs')
                        .warn('session projection failed: %s', err);
                }
            });
            context.subscriptions.push(sessionEventListener);
            const logWatch = createLogger().withContext('WatchLogs');

            // Visual diffs: register the read-only virtual-document provider that
            // feeds VS Code's native diff editor (Diff Explorer rows + the
            // "Visual Diff" button in the detail webview).
            registerDiffViewer(context);

            /**
             * Row activation target: a captured diff opens in the diff editor
             * (side-by-side / inline, like a GUI Git client) — every other event
             * kind opens the detail webview. Falls back to the webview when the
             * patch text cannot be turned into two sides.
             */
            const openLogEvent = (event: LogEvent): void => {
                if (event.type === 'diff') {
                    // Preview mode: arrowing through diff rows reuses one tab
                    // instead of piling up a tab per row.
                    void openVisualDiff(event, { preview: true }).then((opened) => {
                        if (!opened) {
                            showEventWebview(event, context.subscriptions);
                            return;
                        }
                        logWatch.info('visual diff opened: %s', event.id);
                    });
                    return;
                }
                showEventWebview(event, context.subscriptions);
            };
            // Single-click / selection activation: guarantees the detail webview
            // opens on a plain click too — belt-and-braces on top of each tree
            // row's `command` (double-click / Enter) so "show full contents"
            // never depends on the host's click-activation semantics.
            // `open` lets a view override the target (the Diff Explorer sends
            // captured diffs to the visual diff editor instead of the webview).
            const wireClickToDetails = (
                view: vscode.TreeView<unknown>,
                pick: (item: unknown) => LogEvent | undefined,
                open: (event: LogEvent) => void = (event) => showEventWebview(event, context.subscriptions)
            ): void => {
                let timer: ReturnType<typeof setTimeout> | undefined;
                let lastId = '';
                let lastAt = 0;
                view.onDidChangeSelection((e) => {
                    if (e.selection.length === 0) {
                        // Tree rebuilt / cleared — forget the last opened item so
                        // the user's next genuine click always opens again.
                        lastId = '';
                        return;
                    }
                    if (e.selection.length !== 1) { return; }
                    const event = pick(e.selection[0]);
                    if (!event) { return; }
                    const now = Date.now();
                    if (event.id === lastId && now - lastAt < 800) { return; }
                    if (timer) { clearTimeout(timer); }
                    timer = setTimeout(() => {
                        lastId = event.id;
                        lastAt = Date.now();
                        open(event);
                        logWatch.info('row opened on click: %s (%s)', event.type, event.id);
                    }, 120);
                }, undefined, context.subscriptions);
            };

            // Register every contributed watch-logs command *before* creating the
            // tree view. The view/title refresh + "Show Details" buttons and the
            // row context menus are contributed in package.json, so VS Code can
            // invoke them as soon as the view is visible — if registration were
            // skipped (or the view creation threw first) the user would see
            // "command 'chatwizard.logs.refreshAll' not found".
            // `logTreeViews` is populated below and read lazily by the
            // "Show Details" handlers.
            const logTreeViews: LogTreeViews = {};
            registerLogCommands(
                context,
                executedCommandsProvider,
                timelineProvider,
                diffExplorerProvider,
                commandsViewProvider,
                logTreeViews,
                logService,
                toolCallsProvider
            );

            // The single Commands view is created once; a failure here must not
            // prevent the commands registered above from working.
            try {
                logTreeViews.commands = vscode.window.createTreeView(CommandsViewProvider.viewType, {
                    treeDataProvider: commandsViewProvider,
                    showCollapseAll: true,
                });
                context.subscriptions.push(logTreeViews.commands);
            } catch (err) {
                channel.appendLine(
                    `[Chat Wizard] Could not create watch-logs view '${CommandsViewProvider.viewType}': ${err}`
                );
            }

            if (logTreeViews.commands) {
                wireClickToDetails(logTreeViews.commands, eventOfCommandsNode, openLogEvent);
            }
        } catch (err) {
            channel.appendLine(`[Chat Wizard] Watch-logs Phase 2/3 UI init failed (continuing without it): ${err}`);
        }
    }

    // Branding status-bar item — created early so all listeners below can call brandingBar.notify()
    const version = String(context.extension.packageJSON.version ?? '0.0.0');
    const brandingBar = new BrandingStatusBarItem(version);
    context.subscriptions.push(brandingBar);

    // Did-You-Know nudge — parses section headings from user-guide.md and
    // cycles through them on the squirrel mascot every 15 minutes. The
    // last-shown timestamp is persisted in globalState so a reloaded window
    // resumes the cadence instead of restarting it from zero.
    const userGuidePath = path.join(context.extensionPath, 'docs', 'user-guide.md');
    const didYouKnowNudge = new DidYouKnowNudge(
        brandingBar,
        userGuidePath,
        context.extensionPath,
        context.globalState,
        message => channel.appendLine(`[Chat Wizard] ${message}`),
    );
    context.subscriptions.push(
        didYouKnowNudge,
        vscode.commands.registerCommand('chatwizard.showDidYouKnowTip', () => {
            if (!didYouKnowNudge.triggerNow()) {
                channel.appendLine('[Chat Wizard] DidYouKnow nudge: nothing to show (a tip is already open).');
            }
        }),
    );
    channel.appendLine('[Chat Wizard] DidYouKnow nudge initialised.');

    // Sidecar metadata store — persists pins, custom titles, tags etc. outside source files.
    const sidecarStore = new SidecarMetadataStore(context.globalStorageUri.fsPath);
    const liveTracker = new LiveSessionTracker();
    // Best-effort load so the store's in-memory cache is warm before tree renders.
    void sidecarStore.load().then(cache => {
        index.setSidecarStore(sidecarStore, cache);
    });
    // Wire the sidecar store into SessionWebviewPanel so bookmark/annotation toggles work.
    SessionWebviewPanel._sidecarStore = sidecarStore;
    // Refresh the index sidecar cache after bookmark/annotation changes so re-opened sessions see the latest data.
    SessionWebviewPanel._onSidecarChanged = async (sessionId: string) => {
        await index.refreshSidecarMeta(sessionId);
    };
    // Feature 51 — the reader can remove turns from a conversation; re-publish the
    // mutated session so the index caches, views and chat DB stay in sync.
    SessionWebviewPanel._onSessionMutated = (session: import('./types/index').Session) => {
        index.upsert(session);
    };
    // A capped transcript (`Session.truncated`) holds only what the parser was
    // willing to read: Copilot's agent host stops at 50 MB / 50 000 events of
    // `events.jsonl`, and the Cline parsers skip a transcript file over 50 MB
    // (a JSON array cannot be read from a prefix) or an array over 50 000 turns.
    // The sessions tree says so with a ✂ badge. The reader's "Load all messages"
    // is the one place a user asks for the rest, so that is the one place the
    // budget is lifted: re-read the source in full, then re-publish it — which
    // drops the ✂, persists the full transcript and lets search cover the whole
    // chat.
    SessionWebviewPanel._reparseFull = async (session: import('./types/index').Session) => {
        if (!canReparseInFull(session)) { return undefined; }
        const complete = await vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: 'Chat Wizard: reading the full transcript…',
                cancellable: false,
            },
            async () => {
                // Let the notification paint first: the parse itself is
                // synchronous and a 173 MB transcript holds the extension host
                // for a moment, so a title that never rendered would look like a
                // frozen button.
                await new Promise<void>(resolve => setImmediate(resolve));
                return await reparseSessionInFull(session);
            }
        );
        if (!complete) { return undefined; }
        index.upsert(complete);
        return complete;
    };
    // A re-parse that *adds information without touching the transcript* — the
    // block pass that fills `messages[].blocks`, a changed
    // `chatwizard.maxBlockPayloadChars`, a re-projection after the execution
    // pipeline cutover — leaves `session.updatedAt` byte-identical. An already
    // open reader would then keep showing the prose-only transcript it rendered
    // before the upgrade (the exact complaint: "still no Thought / Edited /
    // Updated chips"). `refreshSession` compares a render signature and re-streams
    // the panel only when the rendered output can actually differ; for every
    // session without an open reader it is a single `Map` lookup.
    context.subscriptions.push(
        index.addTypedChangeListener((event) => {
            if (event.type === 'upsert') {
                SessionWebviewPanel.refreshSession(event.session);
            } else if (event.type === 'batch') {
                for (const session of event.sessions) {
                    SessionWebviewPanel.refreshSession(session);
                }
            }
        })
    );

    // Migrate legacy pin state from globalState → sidecarStore (run once, version-gated).
    if (context.globalState.get<string>('chatwizard.sidecarMigrationVersion') !== '1') {
        void (async () => {
            try {
                const pinnedJson = context.globalState.get<string>('pinnedIds');
                if (pinnedJson) {
                    const ids = JSON.parse(pinnedJson) as string[];
                    if (Array.isArray(ids)) {
                        for (const id of ids) {
                            await sidecarStore.setPin(id, true);
                        }
                        // Note: 'pinnedIds' is intentionally kept in globalState until
                        // pinning is fully migrated to the sidecar store in the tree provider.
                        channel.appendLine(`[sidecar] Migrated ${ids.length} pinned session(s) to sidecar store.`);
                    }
                }
            } catch (err) {
                channel.appendLine(`[sidecar] Migration failed: ${err}`);
            } finally {
                await context.globalState.update('chatwizard.sidecarMigrationVersion', '1');
            }
        })();
    }

    // Register sidebar WebviewView providers BEFORE the slow file-indexing await so
    // VS Code can call resolveWebviewView() immediately with fresh shell HTML instead
    // of falling back to stale cached content (which can contain non-ASCII and break
    // document.write() with a SyntaxError before the providers are even registered).
    const promptLibraryViewProvider = new PromptLibraryViewProvider(index);
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(PromptLibraryViewProvider.viewType, promptLibraryViewProvider)
    );

    // One shared analytics aggregate for every surface that reports counts or
    // roll-ups (audit HP‑4). Created up front so the editor tab, the side-bar
    // view and Model Usage read the same pass instead of re-aggregating the
    // whole history each — the aggregate itself is computed lazily, per change.
    const analyticsService = analyticsServiceFor(index);
    context.subscriptions.push({ dispose: () => analyticsService.dispose() });

    const analyticsViewProvider = new AnalyticsViewProvider(index, analyticsService);
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(AnalyticsViewProvider.viewType, analyticsViewProvider)
    );

    const modelUsageViewProvider = new ModelUsageViewProvider(context, index, analyticsService);
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(ModelUsageViewProvider.viewType, modelUsageViewProvider)
    );

    const timelineViewProvider = new TimelineViewProvider(index, context);
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(TimelineViewProvider.viewType, timelineViewProvider)
    );

    const kbStore = new KbStore(context.globalStorageUri.fsPath);
    // One classification shared by the KB view and the automatic folder tree.
    const classificationStore = new ClassificationStore(context.globalStorageUri.fsPath);
    const kbViewProvider = new KbViewProvider(index, sidecarStore, context.globalState, kbStore, classificationStore);
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(KbViewProvider.viewType, kbViewProvider)
    );
    context.subscriptions.push({ dispose: () => kbViewProvider.dispose() });

    context.subscriptions.push(
        vscode.window.registerFileDecorationProvider(new SessionParseWarningDecorationProvider())
    );

    // Build full-text search engine — populated lazily via the typed change listener.
    // The batch event fired by batchUpsert() (inside startWatcher) will index all sessions.
    const engine = new FullTextSearchEngine();
    engine.setMetadataGetter(id => index.getSidecarMeta(id));
    // Incremental updates: only re-index the changed session instead of full rebuild
    const searchIndexListener = index.addTypedChangeListener((event) => {
        if (event.type === 'upsert') {
            engine.index(event.session);
        } else if (event.type === 'remove') {
            engine.remove(event.sessionId);
        } else if (event.type === 'batch') {
            for (const session of event.sessions) { engine.index(session); }
            const stats = engine.indexStats();
            channel.appendLine(
                `[Chat Wizard] Search index ready — ` +
                `indexed tokens: ${stats.indexedTokenCount.toLocaleString()}, ` +
                `hapax (single-session): ${stats.hapaxTokenCount.toLocaleString()}, ` +
                `postings: ${stats.postingCount.toLocaleString()}, ` +
                `~${stats.memoryEstimateKB} KB`
            );
        } else if (event.type === 'clear') {
            engine.clear();
        }
    });
    context.subscriptions.push(searchIndexListener);

    // Branding status-bar: notify on session batch load and live upserts
    const _cap = (s: string) => s ? s[0].toUpperCase() + s.slice(1) : s;
    let _brandingUpsertDebounce: ReturnType<typeof setTimeout> | undefined;
    let _brandingUpsertSources: string[] = [];
    const brandingSessionListener = index.addTypedChangeListener((event) => {
        if (event.type === 'batch' && event.sessions.length > 0) {
            const bySource = new Map<string, number>();
            for (const s of event.sessions) { bySource.set(s.source, (bySource.get(s.source) ?? 0) + 1); }
            const detail = [...bySource.entries()].map(([src, n]) => `${_cap(src)}: ${n}`).join(', ');
            brandingBar.notify(`${event.sessions.length} sessions loaded (${detail})`);
        } else if (event.type === 'upsert') {
            _brandingUpsertSources.push(event.session.source ?? 'unknown');
            if (_brandingUpsertDebounce) { clearTimeout(_brandingUpsertDebounce); }
            _brandingUpsertDebounce = setTimeout(() => {
                const src = _cap(_brandingUpsertSources[0] ?? 'unknown');
                const n = _brandingUpsertSources.length;
                _brandingUpsertSources = [];
                brandingBar.notify(n === 1 ? `New ${src} session indexed` : `${n} sessions updated`);
            }, 3_000);
        }
    });
    context.subscriptions.push(brandingSessionListener);

    // ── Semantic search ──────────────────────────────────────────────────────────
    // Instantiated only when chatwizard.enableSemanticSearch is true (default).
    // The typed change listener below keeps it in sync with the main session index.
    const semanticEmbeddingsUri = vscode.Uri.joinPath(context.storageUri ?? context.globalStorageUri, 'semantic-embeddings.bin');
    /** Model cache root: `<globalStorage>/models` (markers + downloaded model folders). */
    const semanticModelsDir = path.join(context.globalStorageUri.fsPath, 'models');
    let semanticIndexer: SemanticIndexer | null = null;
    /** Debounces restarts triggered by settings changes (a command may change two keys). */
    let semanticRestartTimer: ReturnType<typeof setTimeout> | undefined;

    /**
     * Where the model should come from, resolved on every model load so settings
     * changes take effect on retry without a reload.
     *
     * Pre-staged model: an IT-deployable build can ship the files in
     * `resources/models/` (already whitelisted in `.vscodeignore`).
     */
    function resolveSemanticModelSource(): SemanticModelSourceOptions {
        const cfg = vscode.workspace.getConfiguration('chatwizard');
        const httpCfg = vscode.workspace.getConfiguration('http');
        const configuredPath = (cfg.get<string>('semanticModelPath') ?? '').trim();
        const bundledRoot = path.join(context.extensionUri.fsPath, 'resources', 'models');
        const bundledUsable = resolveLocalModel(bundledRoot).missing.length === 0;
        return {
            localModelPath: configuredPath || (bundledUsable ? bundledRoot : ''),
            mirrorHost: (cfg.get<string>('semanticModelMirror') ?? '').trim() || undefined,
            fallbackBaseUrl: DEFAULT_FALLBACK_BASE_URL,
            // Honour the proxy the user configured for VS Code itself (env vars
            // are the fallback inside the downloader).
            proxyUrl: (httpCfg.get<string>('proxy') ?? '').trim() || undefined,
            // Corporate networks re-sign TLS with their own root; VS Code reads
            // the OS store for its own traffic (`http.systemCertificates`,
            // default true), so mirror that choice for our downloads.
            useSystemCertificates: httpCfg.get<boolean>('systemCertificates') ?? true,
        };
    }

    function createAndInitSemanticIndexer(): void {
        try {
            const semanticLog = createLogger(channel).withContext('Semantic');
            // Owns model provisioning: local folder → cache → mirror → HF → GitHub asset.
            // The transformers loader is then handed a folder and never touches the network.
            const modelInstaller = new SemanticModelInstaller(
                path.join(semanticModelsDir, 'downloaded'),
                resolveSemanticModelSource,
                semanticLog.withContext('ModelInstaller'),
            );
            const indexer = new SemanticIndexer(
                context.globalStorageUri.fsPath, // model cache dir (shared across workspaces)
                (cacheDir) => new EmbeddingEngine(cacheDir, undefined, semanticLog),
                () => new SemanticIndex(),
                defaultVsCodeApi(context.globalState, semanticLog),
                undefined, /* queueStartDebounceMs */
                semanticLog,
                semanticEmbeddingsUri.fsPath, // embeddings file (per-workspace)
                modelInstaller,
            );
            channel.appendLine('[Chat Wizard] SemanticIndexer constructed.');
            // Feature 43: Apply semantic index max age from config
            const maxAgeDays = vscode.workspace.getConfiguration('chatwizard').get<number>('semanticIndexMaxAgeDays', 365);
            if (maxAgeDays > 0) {
                indexer.setMaxAgeDays(maxAgeDays);
                channel.appendLine(`[Chat Wizard] Semantic index max age set to ${maxAgeDays} days.`);
            }
            semanticIndexer = indexer;
            // Wire the embedding engine into KB classifier for embedding-based fallback
            setKbEmbeddingEngine(indexer.embeddingEngine);
            channel.appendLine('[Chat Wizard] KB embedding engine registered via SemanticIndexer.');
            void indexer.initialize().then(() => {
                if (!indexer.isReady) {
                    // No model (blocked network, declined consent, …). The indexer
                    // already notified the user; keyword search is unaffected.
                    channel.appendLine(
                        '[Chat Wizard] Semantic search unavailable — keyword search remains active.'
                        + (indexer.modelLoadError ? ` Reason: ${indexer.modelLoadError}` : ''),
                    );
                    return;
                }
                const cachedCount = indexer.indexedCount;
                const summaries = index.getAllSummaries();
                if (cachedCount > 0) {
                    // Reconcile source fingerprints without re-embedding unchanged sessions.
                    // Changed sessions are replaced incrementally by scheduleSession().
                    channel.appendLine(`[Chat Wizard] Semantic indexer ready — ${cachedCount} session(s) restored; checking ${summaries.length} session(s) for changes.`);
                } else {
                    channel.appendLine(`[Chat Wizard] Semantic indexer ready — scheduling ${summaries.length} existing session(s).`);
                }
                for (const summary of summaries) {
                    const session = index.get(summary.id);
                    if (session) {
                        indexer.scheduleSession(session);
                    }
                }
            }).catch((err: unknown) => {
                // Model problems are reported (once) inside the indexer — this only
                // fires for unexpected failures, so log instead of alarming the user.
                channel.appendLine(`[Chat Wizard] Semantic indexer init failed: ${err}`);
            });
        } catch (err) {
            channel.appendLine(`[Chat Wizard] Failed to construct SemanticIndexer: ${err}`);
            // Don't throw — the extension can still function without semantic search.
        }
    }

    /** Dispose the semantic indexer and start over (new settings, retry, reset cache). */
    function restartSemanticIndexer(): void {
        if (semanticIndexer) {
            semanticIndexer.dispose();
            semanticIndexer = null;
        }
        if (vscode.workspace.getConfiguration('chatwizard').get<boolean>('enableSemanticSearch') ?? true) {
            createAndInitSemanticIndexer();
        }
    }

    /** Coalesces rapid settings changes into one indexer restart. */
    function scheduleSemanticRestart(): void {
        if (semanticRestartTimer !== undefined) {
            clearTimeout(semanticRestartTimer);
        }
        semanticRestartTimer = setTimeout(() => {
            semanticRestartTimer = undefined;
            restartSemanticIndexer();
        }, 300);
    }

    // Commands: configure the model source, retry, or clear a corrupt cache.
    registerSemanticModelCommands(context, {
        modelsDir: semanticModelsDir,
        restart: restartSemanticIndexer,
        isEnabled: () => vscode.workspace.getConfiguration('chatwizard').get<boolean>('enableSemanticSearch') ?? true,
        clearConsent: async () => { await context.globalState.update(SEMANTIC_CONSENT_KEY, undefined); },
    });

    if (vscode.workspace.getConfiguration('chatwizard').get<boolean>('enableSemanticSearch') ?? true) {
        createAndInitSemanticIndexer();
    }

    // Dispose on extension deactivation (proxy follows the current semanticIndexer reference)
    context.subscriptions.push({ dispose: () => { semanticIndexer?.dispose(); } });

    // Keep the semantic index in sync with the main session index
    const semanticListener = index.addTypedChangeListener((event) => {
        if (!semanticIndexer) { return; }
        if (event.type === 'batch') {
            for (const session of event.sessions) {
                semanticIndexer.scheduleSession(session);
            }
        } else if (event.type === 'upsert') {
            semanticIndexer.scheduleSession(event.session);
        } else if (event.type === 'remove') {
            semanticIndexer.removeSession(event.sessionId);
        } else if (event.type === 'clear') {
            semanticIndexer.dispose();
            semanticIndexer = null;
            void vscode.workspace.fs.delete(semanticEmbeddingsUri).then(undefined, () => { /* ignore missing file */ });
            void vscode.workspace.fs.delete(vscode.Uri.file(`${semanticEmbeddingsUri.fsPath}.meta.json`)).then(undefined, () => { /* ignore missing file */ });
            if (vscode.workspace.getConfiguration('chatwizard').get<boolean>('enableSemanticSearch') ?? true) {
                createAndInitSemanticIndexer();
            }
        }
    });
    context.subscriptions.push(semanticListener);

    // Proxy that delegates to the current semanticIndexer reference.
    // Passed into buildMcpTools() once so tools always see the live indexer
    // even when enableSemanticSearch is toggled at runtime without a reload.
    const _nullIndexerForProxy = new NullSemanticIndexer();
    const semanticProxy: ISemanticIndexer = {
        get isReady()      { return (semanticIndexer ?? _nullIndexerForProxy).isReady; },
        get isIndexing()   { return (semanticIndexer ?? _nullIndexerForProxy).isIndexing; },
        get indexedCount() { return (semanticIndexer ?? _nullIndexerForProxy).indexedCount; },
        get modelLoadError() { return (semanticIndexer ?? _nullIndexerForProxy).modelLoadError; },
        initialize()       { return (semanticIndexer ?? _nullIndexerForProxy).initialize(); },
        scheduleSession(s) { return (semanticIndexer ?? _nullIndexerForProxy).scheduleSession(s); },
        removeSession(id)  { return (semanticIndexer ?? _nullIndexerForProxy).removeSession(id); },
        search(q, k, s)    { return (semanticIndexer ?? _nullIndexerForProxy).search(q, k, s); },
        dispose()          { /* proxy is not the owner; do nothing */ },
    };

    // Build code block engine — populated by the codeBlockListener when batchUpsert fires.
    const codeBlockEngine = new CodeBlockSearchEngine();

    // Register WebviewPanel serializers so VS Code calls our code (with clean getShellHtml())
    // instead of restoring stale cached panel HTML that may contain non-ASCII characters,
    // which causes a SyntaxError in VS Code's document.write() on restart.
    context.subscriptions.push(
        vscode.window.registerWebviewPanelSerializer('chatwizardAnalytics', {
            async deserializeWebviewPanel(webviewPanel: vscode.WebviewPanel) {
                webviewPanel.webview.options = { enableScripts: true };
                webviewPanel.webview.html = AnalyticsPanel.getShellHtml();
                webviewPanel.onDidDispose(() => { /* VS Code handles cleanup */ }, null, context.subscriptions);
                webviewPanel.webview.onDidReceiveMessage((msg: { type: string }) => {
                    if (msg.type === 'ready') {
                        void webviewPanel.webview.postMessage({ type: 'update', data: AnalyticsPanel.build(index, analyticsService) });
                    }
                }, undefined, context.subscriptions);
                void webviewPanel.webview.postMessage({ type: 'update', data: AnalyticsPanel.build(index, analyticsService) });
            }
        })
    );
    context.subscriptions.push(
        vscode.window.registerWebviewPanelSerializer('chatwizardCodeBlocks', {
            async deserializeWebviewPanel(webviewPanel: vscode.WebviewPanel) {
                webviewPanel.webview.options = { enableScripts: true };
                webviewPanel.webview.html = CodeBlocksPanel.getShellHtml();
                webviewPanel.onDidDispose(() => { /* VS Code handles cleanup */ }, null, context.subscriptions);
                const blocks = index.getAllCodeBlocks();
                webviewPanel.webview.onDidReceiveMessage((msg: { type?: string; command?: string; text?: string }) => {
                    if (msg.command === 'copy') {
                        void vscode.env.clipboard.writeText(msg.text ?? '');
                    } else if (msg.type === 'ready') {
                        void webviewPanel.webview.postMessage({ type: 'update', data: CodeBlocksPanel.buildPayload(blocks, codeBlockEngine) });
                    }
                }, undefined, context.subscriptions);
                void webviewPanel.webview.postMessage({ type: 'update', data: CodeBlocksPanel.buildPayload(blocks, codeBlockEngine) });
            }
        })
    );
    context.subscriptions.push(
        vscode.window.registerWebviewPanelSerializer('chatwizardPromptLibrary', {
            async deserializeWebviewPanel(webviewPanel: vscode.WebviewPanel) {
                webviewPanel.dispose();
            }
        })
    );
    context.subscriptions.push(
        vscode.window.registerWebviewPanelSerializer('chatwizardSession3', {
            async deserializeWebviewPanel(webviewPanel: vscode.WebviewPanel) {
                // Session panels need the session data; dispose gracefully.
                // The user can reopen from the Chat Sessions tree view.
                webviewPanel.dispose();
            }
        })
    );

    // Create code blocks tree provider (before the listener so it can reference both)
    const codeBlockProvider = new CodeBlockTreeProvider(index, codeBlockEngine);

    /** Build the standard tree-view empty-state message (matches the webview panels' empty-state UI). */
    function makeEmptyStateMsg(noun: string): string {
        return (
            `No ${noun} indexed yet.\n\n` +
            `Chat Wizard reads your Claude Code and GitHub Copilot chat history. ` +
            `Make sure the data paths are configured correctly.`
        );
    }

    // NOTE: codeBlockListener is registered AFTER codeBlockTreeView is declared (below)
    // to avoid a temporal dead zone ReferenceError when the listener fires during init.

    // Refresh Prompt Library panel (editor tab) and sidebar view when index changes
    const promptLibraryListener = index.addChangeListener(() => {
        PromptLibraryPanel.refresh(index);
        promptLibraryViewProvider.refresh();
    });
    context.subscriptions.push(promptLibraryListener);

    // Refresh Analytics panel (editor tab) and sidebar view when index changes
    const analyticsListener = index.addChangeListener(() => {
        AnalyticsPanel.refresh(index, analyticsService);
        analyticsViewProvider.refresh();
    });
    context.subscriptions.push(analyticsListener);

    const timelineListener = index.addChangeListener(() => {
        timelineViewProvider.refresh();
    });
    context.subscriptions.push(timelineListener);

    const kbListener = index.addTypedChangeListener((event) => {
        if (event.type === 'upsert') {
            kbViewProvider.refreshForSession(event.session.id);
        } else if (event.type === 'remove') {
            kbViewProvider.removeSession(event.sessionId);
        } else if (event.type === 'batch') {
            // KB generation is user-initiated; no auto-run on batch load.
            // But refresh the view so it transitions from "Waiting for sessions
            // to be indexed…" to the empty state (with generate button).
            kbViewProvider.refreshView();
        } else if (event.type === 'clear') {
            // On clear, the next user-initiated generation will rebuild from scratch
            kbViewProvider.refreshView();
        }
    });
    context.subscriptions.push(kbListener);

    // ── Feature 12: Session archive ──────────────────────────────────────────
    // Registered here (before startWatcher) so it receives the initial batch event.
    const archive = new SessionArchive(context.globalStorageUri.fsPath);
    const archiveListener = index.addTypedChangeListener((event) => {
        const cfg = vscode.workspace.getConfiguration('chatwizard');
        const maxAgeDays = cfg.get<number>('archive.maxAgeDays', 0);
        const maxSizeMB  = cfg.get<number>('archive.maxSizeMB',  0);

        const archiveSession = async (session: import('./types').Session) => {
            if (archive.has(session.id, session.source)) { return; }
            await archive.save(session.id, session.source, JSON.stringify(session));
        };

        if (event.type === 'batch') {
            // Skip restoring archive-only sessions on the second (archive-restore) batch
            // to avoid an infinite loop: only act when the batch contains non-archived sessions.
            if (event.sessions.some(s => !s.archived)) {
                void (async () => {
                    await archive.init();
                    await Promise.all(event.sessions.filter(s => !s.archived).map(archiveSession));
                    const pruned = await archive.prune({ maxAgeDays, maxSizeMB });

                    // 12-D: restore sessions that exist in the archive but not in the live index
                    // Workspace-scope filter: `isSessionInScope` is the single source of truth
                    // shared with the live watchers, the batch collector and the cache restore.
                    // It handles ID-scoped sources (Copilot/Claude/Cursor/Windsurf), path-scoped
                    // sources (Cline/Roo/Aider) and the machine-global Copilot agent chats (path
                    // scoped by their cwd). Sources that cannot be scoped pass through.
                    const scopeRef = _scopeManagerRef;
                    const selectedIds = scopeRef?.getSelectedIds() ?? [];
                    const openFolderPaths = scopeRef?.getOpenFolderPaths() ?? [];
                    const allArchived = await archive.loadAllSources();
                    const archivedOnly: import('./types').Session[] = [];
                    let scopedOut = 0;
                    for (const entry of allArchived) {
                        if (!index.get(entry.sessionId)) {
                            const raw = await archive.loadRaw(entry.sessionId, entry.source);
                            if (raw) {
                                try {
                                    const session = { ...JSON.parse(raw) as import('./types').Session, archived: true as const };
                                    // Apply workspace scope
                                    if (isSessionInScope(session, selectedIds, openFolderPaths)) {
                                        archivedOnly.push(session);
                                    } else {
                                        scopedOut++;
                                    }
                                } catch { /* ignore corrupt archive entries */ }
                            }
                        }
                    }

                    const stats = await archive.stats();
                    channel.appendLine(
                        `[Archive] ${stats.totalSessions} session(s) archived ` +
                        `(${(stats.totalBytes / 1024).toFixed(1)} KB)` +
                        (pruned > 0 ? `, pruned ${pruned}` : '') +
                        (archivedOnly.length > 0 ? `, restored ${archivedOnly.length} from archive` : '') +
                        (scopedOut > 0 ? `, ${scopedOut} scoped out by workspace filter` : '')
                    );

                    if (archivedOnly.length > 0) {
                        index.batchUpsert(archivedOnly);
                    }
                })();
            }
        } else if (event.type === 'upsert') {
            void archiveSession(event.session);
        } else if (event.type === 'remove') {
            // Source file was deleted — re-surface the archived copy in the live index.
            // The archive outlives the source file and can hold sessions of *other*
            // workspaces, so the same scope rule as the batch restore applies here:
            // otherwise a file deletion (or a removed out-of-scope live session) would
            // resurrect a chat that does not belong to this window.
            void (async () => {
                const entry = await archive.findAnySource(event.sessionId);
                if (!entry) { return; }
                const raw = await archive.loadRaw(entry.sessionId, entry.source);
                if (!raw) { return; }
                try {
                    const restored = { ...JSON.parse(raw) as import('./types').Session, archived: true as const };
                    const scopeRef = _scopeManagerRef;
                    if (!isSessionInScope(
                        restored,
                        scopeRef?.getSelectedIds() ?? [],
                        scopeRef?.getOpenFolderPaths() ?? []
                    )) {
                        channel.appendLine(`[Archive] not restoring ${restored.id} — out of workspace scope`);
                        return;
                    }
                    index.upsert(restored);
                } catch { /* ignore corrupt archive entry */ }
            })();
        }
    });
    context.subscriptions.push(archiveListener);

    // ── Feature 24: Cache listener — persist sessions to SQLite ──────────────
    //
    // This listener is reached from the watcher's debounce `setTimeout`, where no
    // caller can catch a throw, and the cache DB is shared with every other Chat
    // Wizard window and IDE (`sharedCachePath.ts`) — so it is the one place that
    // reliably meets a SQLite write lock. An unguarded `SQLITE_BUSY` used to
    // surface as an extension-host *uncaught error* (the counter in *Show Running
    // Extensions*); a busy DB is a cache-write problem, never a chat problem, so
    // feature 24d defers the write and retries it in the background.
    if (cacheIntegration) {
        const cache = cacheIntegration;
        const persistRetries = new PersistRetryQueue({
            resolve: (sessionId) => index.get(sessionId),
            persist: (sessions) => cache.ingestSessions(index, sessions),
            log: (line) => channel.appendLine(line),
        });

        const cacheListener = index.addTypedChangeListener((event) => {
            try {
                if (event.type === 'batch') {
                    cache.ingestSessions(index, event.sessions);
                } else if (event.type === 'upsert') {
                    cache.ingestSessions(index, [event.session]);
                } else if (event.type === 'remove') {
                    cache.removeSession(event.sessionId);
                } else if (event.type === 'clear') {
                    channel.appendLine('[Chat Wizard] Cache cleared due to index clear.');
                }
            } catch (err) {
                const sessions = event.type === 'batch'
                    ? event.sessions
                    : event.type === 'upsert' ? [event.session] : [];
                if (sessions.length > 0 && isSqliteBusyError(err)) {
                    persistRetries.defer(sessions);
                    return;
                }
                // Anything else (a deletion, a corrupt DB) cannot be replayed from
                // the index: report it instead of letting it escape as uncaught.
                const detail = err instanceof Error ? err.message : String(err);
                channel.appendLine(
                    `[warn] Chat Wizard cache ${event.type} write failed (non-fatal): ${detail}`
                );
            }
        });
        context.subscriptions.push(cacheListener);

        // One disposable for both, in this order: a queued retry must never run
        // against a DB that `dispose()` has already closed (it would reopen it).
        context.subscriptions.push({
            dispose: () => {
                persistRetries.dispose();
                cache.dispose();
            },
        });
    }

    // ── Watch-logs Phase 1: dispose the log event store on deactivation ─────
    if (logService) {
        context.subscriptions.push({ dispose: () => logService.dispose() });
    }

    // ── Agent Observatory Phase 2: durable execution history (§5.2, R19) ────
    // History is written at **ingest time**, from the index's typed change
    // events — never by the dashboard. The panel may never be opened, and a
    // chat indexed once stays in history even if its source tool prunes the
    // file later. Live executions are never persisted: a `running` row that
    // outlives a crash would be a lie in the Completed view.
    const agentAcknowledgements = new AgentAcknowledgementStore({
        storageDir: context.globalStorageUri.fsPath,
        log: (line) => channel.appendLine(line),
    });
    context.subscriptions.push({ dispose: () => agentAcknowledgements.dispose() });

    // ── Agent Observatory Phase 3: settings, read at use time (§5.4) ────────
    // One reader per consumer, resolved whenever a refresh/ingest runs, so a
    // settings change applies without a reload and the wiring site stays the
    // single place a `chatwizard.agents.*` value is interpreted.
    const readAgentSourceConfig = (): AgentSourceConfig => {
        const cfg = vscode.workspace.getConfiguration('chatwizard');
        return {
            enabled: cfg.get<boolean>('agents.enabled', true),
            activityWindowMinutes: cfg.get<number>('agents.activityWindowMinutes', 120),
            stuckAfterMinutes: cfg.get<number>('agents.stuckAfterMinutes', 10),
            // Phase 5's setting: how many stored terminal rows one collect loads.
            completedLimit: cfg.get<number>('agents.completedLimit', DEFAULT_COMPLETED_LIMIT),
        };
    };
    const readDemoSourceConfig = () => {
        const cfg = vscode.workspace.getConfiguration('chatwizard');
        return {
            enabled: cfg.get<boolean>('agents.demo.enabled', false),
            liveCount: cfg.get<number>('agents.demo.liveCount', DEFAULT_DEMO_LIVE_COUNT),
            completedCount: cfg.get<number>('agents.demo.completedCount', DEFAULT_DEMO_COMPLETED_COUNT),
        };
    };

    let agentHistory: IAgentExecutionHistoryStore | undefined;
    if (cacheIntegration) {
        const cache = cacheIntegration;
        // The store shares the cache's open connection (no second SQLite handle
        // on the same file); acknowledgements are joined at read time because
        // that sidecar store owns them.
        agentHistory = new SqliteAgentExecutionHistoryStore({
            database: () => cache.cacheManager.database,
            isAcknowledged: (executionId) => agentAcknowledgements.isAcknowledged(executionId),
            limits: () => {
                const agentsCfg = vscode.workspace.getConfiguration('chatwizard');
                return {
                    maxExecutions: agentsCfg.get<number>('agents.history.maxExecutions', DEFAULT_HISTORY_MAX_EXECUTIONS),
                    retentionDays: agentsCfg.get<number>('agents.history.retentionDays', 0),
                };
            },
            log: (line) => channel.appendLine(line),
        });

        const agentHistoryIngest = new AgentHistoryIngest({
            store: agentHistory,
            summarise: toSummary,
            enabled: () => readAgentSourceConfig().enabled,
            maxExecutions: () => vscode.workspace
                .getConfiguration('chatwizard')
                .get<number>('agents.history.maxExecutions', DEFAULT_HISTORY_MAX_EXECUTIONS),
            log: (line) => channel.appendLine(line),
        });

        context.subscriptions.push(
            index.addTypedChangeListener((event) => {
                if (event.type === 'batch') {
                    agentHistoryIngest.submit(event.sessions);
                } else if (event.type === 'upsert') {
                    agentHistoryIngest.submit([event.session]);
                }
                // `remove` is deliberately ignored: the source file being pruned
                // is exactly when history must survive (R19).
            }),
            { dispose: () => agentHistoryIngest.dispose() },
        );

        // Startup retention/cap enforcement (the ingest hook enforces the cap
        // again after any batch that writes, §3.6).
        try {
            const pruned = agentHistory.prune();
            if (pruned > 0) { channel.appendLine(`[agents] history: pruned ${pruned} execution(s) on startup`); }
            // Acknowledgements only make sense for executions that still exist,
            // so the sidecar is bounded by history instead of growing forever
            // (§5.2 "Acknowledgement pruning").
            const validIds = new Set(agentHistory.list().map((execution) => execution.executionId));
            const staleAcks = agentAcknowledgements.pruneTo(validIds);
            if (staleAcks > 0) {
                channel.appendLine(`[agents] history: dropped ${staleAcks} acknowledgement(s) with no execution.`);
            }
            channel.appendLine(`[agents] execution history ready — ${agentHistory.count()} terminal execution(s).`);
        } catch (err) {
            channel.appendLine(`[agents] history startup prune failed (non-fatal): ${err}`);
        }

        // Pushed after the cache's own disposable, so it runs before the
        // connection is closed (subscriptions are disposed last-in-first-out).
        context.subscriptions.push({ dispose: () => agentHistory?.dispose() });
    } else {
        channel.appendLine(
            '[agents] execution history is unavailable (SQLite cache disabled or unsupported here) — ' +
            'the Completed view starts empty; nothing is faked.'
        );
    }

    // ── Agent Observatory Phase 3: the read-model over live + history ────────
    // `SessionAgentSource` is always registered (it degrades to empty when the
    // log cache is unavailable); `DemoAgentSource` obeys its own setting at
    // collect time. The registry collects **only** while a consumer exists, so
    // a closed dashboard costs nothing while indexing continues normally.
    const agentSources: AgentSource[] = [
        new SessionAgentSource({
            getSummaries: () => index.getAllSummaries(),
            getEvents: (filter) => logService?.getEvents(filter) ?? [],
            getActiveLiveSessions: (windowMs) => liveTracker.getActive(windowMs),
            history: agentHistory ?? new InMemoryAgentExecutionHistoryStore(),
            acknowledgements: agentAcknowledgements,
            getConfig: readAgentSourceConfig,
            log: (line) => channel.appendLine(line),
        }),
        new DemoAgentSource({
            getConfig: readDemoSourceConfig,
            log: (line) => channel.appendLine(line),
        }),
    ];
    const agentRegistry = new AgentRegistry({
        sources: agentSources,
        isEnabled: () => readAgentSourceConfig().enabled,
        getThresholds: () => thresholdsFromConfig(readAgentSourceConfig()),
        log: (line) => channel.appendLine(line),
    });
    context.subscriptions.push(
        { dispose: () => agentRegistry.dispose() },
        // Index events drive the Completed scope (history is written by the
        // ingest hook above); live writes drive the Live scope in near-real time.
        index.addTypedChangeListener(() => agentRegistry.requestRefresh('index')),
        liveTracker.onDidUpdate(() => agentRegistry.requestRefresh('live')),
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration('chatwizard.agents')) {
                agentRegistry.requestRefresh('configuration');
            }
        })
    );

    // ── Agent Observatory Phase 5: the Agents section controller ──────────────
    // Mode + density, the in-memory scope switch and the (interim) card
    // activation. It owns no panel: the workspace asks for the section's HTML
    // and posts it, so there is exactly one writer on the message channel.
    const agentDetails = sessionAgentDetailsProvider({
        readModel: agentRegistry,
        // No log store means no event detail — the drawer says so rather than
        // pretending the session had no tool calls.
        logSource: logService ?? {
            getEvents: () => { throw new Error('the agent-log store is unavailable'); },
        },
        eventLimit: () => vscode.workspace
            .getConfiguration('chatwizard')
            .get<number>('agents.details.eventLimit', DEFAULT_AGENT_DETAILS_EVENT_LIMIT),
        now: () => new Date(),
        log: (line) => channel.appendLine(line),
    });
    context.subscriptions.push({ dispose: () => agentDetails.dispose() });

    const agentDashboardView = new AgentDashboardView({
        readModel: agentRegistry,
        maxCards: () => vscode.workspace
            .getConfiguration('chatwizard')
            .get<number>('agents.maxCards', DEFAULT_AGENT_MAX_CARDS),
        includeConversationsDefault: () => vscode.workspace
            .getConfiguration('chatwizard')
            .get<boolean>('agents.includeConversations', false),
        loadViewState: () => loadAgentViewState(context),
        saveViewState: (state) => saveAgentViewState(context, state),
        // Phase 7: the durable acknowledgement store (R21). The view patches the
        // published snapshot for the immediate feedback and asks for a refresh,
        // so a restart shows exactly what the sidecar recorded.
        acknowledgements: {
            acknowledge: (executionId) => agentAcknowledgements.acknowledge(executionId),
            unacknowledge: (executionId) => agentAcknowledgements.unacknowledge(executionId),
        },
        details: agentDetails,
        eventLimit: () => vscode.workspace
            .getConfiguration('chatwizard')
            .get<number>('agents.details.eventLimit', DEFAULT_AGENT_DETAILS_EVENT_LIMIT),
        executeCommand: (command, ...args) => vscode.commands.executeCommand(command, ...args),
        now: () => new Date(),
        // Phase 9: the tick's one time-only status transition reads the same
        // thresholds a collect does, so `running → stuck` flips on time alone.
        getThresholds: () => {
            const config = readAgentSourceConfig();
            return {
                activityWindowMinutes: config.activityWindowMinutes,
                stuckAfterMinutes: config.stuckAfterMinutes,
            };
        },
        log: (line) => channel.appendLine(line),
    });
    context.subscriptions.push({ dispose: () => agentDashboardView.dispose() });

    // ── Agent Observatory Phase 4: unified editor workspace (§5.2, R29–R31) ──
    // The workspace is the single Webview the product is reached through; the
    // sidebar stays as a bounded fallback until Phase 10 reaches Chats parity.
    // `isSupported` is the feasibility gate (R32): a host where editor Webviews
    // cannot be created gets an honest message, never a command that pretends to
    // have opened a window.
    const workspaceDeps: ChatWizardWorkspaceDeps = {
        defaultSection: () => vscode.workspace
            .getConfiguration('chatwizard')
            .get<string>('workspace.defaultSection', 'agents'),
        isAgentsEnabled: () => readAgentSourceConfig().enabled,
        agents: agentDashboardView,
        loadPersistedState: () => loadWorkspaceState(context),
        savePersistedState: (state) => saveWorkspaceState(context, state),
        executeCommand: (command, ...args) => vscode.commands.executeCommand(command, ...args),
        log: (line) => channel.appendLine(line),
        onUnsupported: (reason) => {
            void vscode.window.showWarningMessage(`Chat Wizard: ${reason}.`);
        },
    };
    const openWorkspace = (target?: { section?: string; sub?: string }): void => {
        try {
            ChatWizardWorkspacePanel.show(workspaceDeps, target);
        } catch (error) {
            // A command handler must never surface an exception to VS Code.
            channel.appendLine(`[workspace] failed to open: ${String(error)}`);
            void vscode.window.showErrorMessage('Chat Wizard: the workspace could not be opened.');
        }
    };
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.openWorkspace', (target?: { section?: string; sub?: string }) => {
            openWorkspace(target);
        }),
        // Thin deep-link kept for muscle memory and the Phase 5 dashboard tests.
        vscode.commands.registerCommand('chatwizard.showAgentDashboard', () => {
            openWorkspace({ section: 'agents', sub: 'live' });
        }),
        vscode.window.registerWebviewPanelSerializer(WORKSPACE_VIEW_TYPE, {
            async deserializeWebviewPanel(panel: vscode.WebviewPanel) {
                ChatWizardWorkspacePanel.restore(panel, workspaceDeps);
            },
        }),
        { dispose: () => ChatWizardWorkspacePanel.close() },
    );

    const provider = new SessionTreeProvider(index, context.extensionUri);

    // Restore consolidated UI state (Item 10) — single globalState read instead of 5.
    const uiState = loadUiState(context);
    if (uiState.sortStack.length > 0) { provider.restoreStack(uiState.sortStack); }
    if (uiState.pinnedIds.length > 0) { provider.setPinnedIds(uiState.pinnedIds); }
    if (uiState.manualOrder.length > 0) { provider.setManualOrder(uiState.manualOrder); }
    provider.setGroupMode(uiState.sessionGroupMode);
    codeBlockProvider.setGroupMode(uiState.cbGroupMode);

    // ── Feature: Folder store ────────────────────────────────────────────
    const folderStore = new FolderStore(context.globalStorageUri.fsPath);
    // Best-effort load so the in-memory cache is warm before folder tree render.
    void folderStore.load().then(() => {
        provider.setFolderStore(folderStore);
    });
    // If the store was already loaded (cache warm), attach immediately.
    if (folderStore.getCached()) {
        provider.setFolderStore(folderStore);
    }

    // ── Feature: Automatic chat-history classification ────────────────────
    // A separate, relaxed background worker classifies the whole history into a
    // topic folder tree. It writes to its own folder file so it can never move or
    // delete folders the user created by hand, and it only re-runs when the
    // history fingerprint (or the settings) changed.
    //
    // This tree *is* the shared classification structure: both the Sessions view
    // ("Group by Context") and the Knowledge Base render it, so folders the user
    // creates/renames/moves/deletes and chats they re-place are visible in both.
    const autoFolderStore = new FolderStore(context.globalStorageUri.fsPath, 'chatwizard-auto-folders.json');
    const autoClassifyStore = new AutoClassifyStore(context.globalStorageUri.fsPath);
    void autoFolderStore.load().then(() => {
        provider.setAutoFolderStore(autoFolderStore);
        kbViewProvider.setFolderStore(autoFolderStore);
        provider.refresh();
    });
    if (autoFolderStore.getCached()) {
        provider.setAutoFolderStore(autoFolderStore);
    }
    // Attach immediately too: the KB re-renders from the structure as soon as the
    // tree is loaded, and follows every later edit through `onDidChange`.
    kbViewProvider.setFolderStore(autoFolderStore);

    /** Reads the auto-classification settings (each run re-reads them). */
    function readAutoClassifyConfig(): AutoClassifyConfig {
        const cfg = vscode.workspace.getConfiguration('chatwizard');
        return {
            enabled: cfg.get<boolean>('autoClassify.enabled', DEFAULT_AUTO_CLASSIFY_CONFIG.enabled),
            intervalMinutes: cfg.get<number>('autoClassify.intervalMinutes', DEFAULT_AUTO_CLASSIFY_CONFIG.intervalMinutes),
            categoryCount: cfg.get<number>('autoClassify.categoryCount', DEFAULT_AUTO_CLASSIFY_CONFIG.categoryCount),
            maxDepth: cfg.get<number>('autoClassify.maxDepth', DEFAULT_AUTO_CLASSIFY_CONFIG.maxDepth),
        };
    }

    const arranger = new ChatSessionArranger(index, autoFolderStore, autoClassifyStore, classificationStore, {
        log: createLogger(channel).withContext('AutoClassify'),
        onDidUpdate: (result: AutoClassifyRunResult) => {
            if (!result.ran) { return; }
            if (!autoFolderStore.getCached()) { provider.setAutoFolderStore(autoFolderStore); }
            provider.refresh();
            syncTreeChrome();
        },
    });
    context.subscriptions.push({ dispose: () => arranger.stop() });

    // Whichever feature classifies first feeds the other one: when the KB (or any
    // other writer) updates the shared classification, rebuild the folder tree
    // from it — no model calls, the labels are already there.
    const sharedClassificationListener = classificationStore.onDidChange(() => {
        arranger.scheduleRun();
    });
    context.subscriptions.push(sharedClassificationListener);

    // Settings changes take effect without a reload (the interval and the
    // category cap both change what the next run does).
    const autoClassifyConfigListener = vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration('chatwizard.autoClassify')) {
            arranger.restart(readAutoClassifyConfig);
        }
    });
    context.subscriptions.push(autoClassifyConfigListener);

    // ── Folder actions: which tree do they edit? ───────────────────────────
    // Folder actions are driven by the row they act on: a row of the
    // auto-classified tree amends the classifier's tree, a row of your own tree
    // edits it. The two stores stay separate, but **Group by Context renders
    // both** (your folders are listed after the categories), so a folder you
    // create is visible in Group by Folder as well — and vice versa.

    /** The store that owns a folder tree item. */
    function storeForFolderItem(item?: FolderGroupTreeItem): FolderStore {
        return item?.origin === 'auto' ? autoFolderStore : folderStore;
    }

    /**
     * Folder quick pick used by **Filter Sessions… → Folders… → Select folders…**.
     *
     * Lists every folder of both trees — your own and the auto-classified one —
     * with a checkbox each (VS Code renders a multi-select QuickPick as tick
     * boxes), pre-ticked with the current selection. Returns the ticked folder
     * IDs, or `undefined` when the picker was dismissed.
     */
    async function pickFolderIdsForFilter(selectedIds: string[] | undefined): Promise<string[] | undefined> {
        const selected = new Set(selectedIds ?? []);
        type FolderPick = vscode.QuickPickItem & { folderIds: string[] };
        const picks: FolderPick[] = [];

        const trees: Array<{ store: FolderStore; label: string }> = [
            { store: folderStore, label: 'Your folders' },
            { store: autoFolderStore, label: 'Auto-classified folders' },
        ];
        for (const { store, label } of trees) {
            const folders = store.getCached() ?? await store.load();
            const rows = Array.from(folders.values())
                .map(folder => ({ folder, path: store.getPath(folder.id) || folder.name }))
                .sort((a, b) => a.path.localeCompare(b.path));
            if (rows.length === 0) { continue; }
            picks.push({ label, kind: vscode.QuickPickItemKind.Separator, folderIds: [] });
            for (const { folder, path } of rows) {
                const count = folder.sessionIds.length;
                picks.push({
                    label: `${folder.origin === 'auto' ? '$(symbol-folder)' : '$(folder)'}  ${path}`,
                    description: `${count} session${count === 1 ? '' : 's'}${folder.manual ? ' · yours' : ''}`,
                    picked: selected.has(folder.id),
                    folderIds: [folder.id],
                });
            }
        }

        if (picks.length === 0) {
            void vscode.window.showInformationMessage(
                'No folders exist yet. Create one with the new-folder button in the Sessions view.',
            );
            return undefined;
        }

        const chosen = await vscode.window.showQuickPick(picks, {
            title: 'Filter by folder — tick the folders to keep',
            placeHolder: 'Sessions in a ticked folder (and in its subfolders) stay visible',
            canPickMany: true,
        });
        if (!chosen) { return undefined; }
        return chosen.flatMap(c => c.folderIds);
    }

    /**
     * Moves a session into (or out of) a folder, recording the placement as a
     * user amendment when it happens inside the auto-classified tree.
     */
    async function placeSessionInFolder(
        sessionId: string,
        folderId: string | undefined,
        store: FolderStore,
    ): Promise<void> {
        if (store !== autoFolderStore) {
            await folderStore.moveSessionToFolder(sessionId, folderId);
            return;
        }

        if (folderId) {
            await autoFolderStore.moveSessionToFolder(sessionId, folderId);
            await arranger.recordSessionOverride(sessionId, folderId);
            return;
        }

        // "Remove from folder" inside the auto tree = undo the manual placement:
        // the session returns to the folder the classifier gave it (if any).
        const classified = await arranger.releaseSessionOverride(sessionId);
        const target = classified && autoFolderStore.getCached()?.has(classified) ? classified : undefined;
        await autoFolderStore.moveSessionToFolder(sessionId, target);
    }

    // Push current view state to VS Code context (drives the toolbar `when` clauses).
    // The sort key/direction used to live here too, but nothing consumes them now
    // that the per-field sort buttons are gone — the sort menu reads the provider.
    function syncContext(): void {
        void vscode.commands.executeCommand('setContext', 'chatwizard.hasFilter', provider.hasActiveFilter());
        void vscode.commands.executeCommand('setContext', 'chatwizard.sessionGrouped', provider.isGrouped());
        void vscode.commands.executeCommand('setContext', 'chatwizard.sessionGroupMode', provider.getGroupMode());
    }
    syncContext();

    function syncCbGroupContext(): void {
        void vscode.commands.executeCommand('setContext', 'chatwizard.cbGrouped', codeBlockProvider.isGrouped());
    }
    syncCbGroupContext();

    /** Persist all UI state in a single globalState write (Item 10). */
    function saveUiStateNow(): void {
        saveUiState(context, {
            sortStack: provider.getSortStack(),
            pinnedIds: provider.getPinnedIds(),
            manualOrder: provider.getManualOrder(),
            sessionGroupMode: provider.getGroupMode(),
            cbGroupMode: codeBlockProvider.getGroupMode(),
        });
    }
    function savePins(): void { saveUiStateNow(); }

    // Drag-and-drop controller for reordering tree items and folder assignment
    const dragDropController: vscode.TreeDragAndDropController<SessionTreeItem | FolderGroupTreeItem> = {
        dragMimeTypes: ['application/vnd.chatwizard.session', 'application/vnd.chatwizard.folder'],
        dropMimeTypes: ['application/vnd.chatwizard.session', 'application/vnd.chatwizard.folder'],
        handleDrag(items, dataTransfer) {
            const sessionIds: string[] = [];
            const folderIds: string[] = [];
            for (const item of items) {
                if (item instanceof FolderGroupTreeItem) {
                    folderIds.push(item.folder.id);
                } else {
                    sessionIds.push(item.summary.id);
                }
            }
            if (sessionIds.length > 0) {
                dataTransfer.set(
                    'application/vnd.chatwizard.session',
                    new vscode.DataTransferItem(sessionIds)
                );
            }
            if (folderIds.length > 0) {
                dataTransfer.set(
                    'application/vnd.chatwizard.folder',
                    new vscode.DataTransferItem(folderIds)
                );
            }
        },
        async handleDrop(target, dataTransfer) {
            // Dropping session(s) onto a folder → move to that folder (in the tree
            // that owns the target: the manual tree or the auto-classified one)
            const draggedSessions = dataTransfer.get('application/vnd.chatwizard.session');
            if (draggedSessions && target instanceof FolderGroupTreeItem) {
                const ids = draggedSessions.value as string[];
                const store = storeForFolderItem(target);
                for (const id of ids) {
                    await placeSessionInFolder(id, target.folder.id, store);
                }
                provider.refresh();
                syncTreeChrome();
                return;
            }

            // Dropping session(s) onto (uncategorized) → remove from the manual folder tree
            if (draggedSessions && target instanceof vscode.TreeItem && (target as vscode.TreeItem).id === 'folder:__uncategorized__') {
                const ids = draggedSessions.value as string[];
                for (const id of ids) {
                    await folderStore.moveSessionToFolder(id, undefined);
                }
                provider.refresh();
                syncTreeChrome();
                return;
            }

            // Dropping session(s) onto (unclassified) → undo the manual placement in the auto tree
            if (draggedSessions && target instanceof vscode.TreeItem && (target as vscode.TreeItem).id === 'autoFolder:__unclassified__') {
                const ids = draggedSessions.value as string[];
                for (const id of ids) {
                    await placeSessionInFolder(id, undefined, autoFolderStore);
                }
                provider.refresh();
                syncTreeChrome();
                return;
            }

            // Dropping folder(s) onto a folder → move inside the same tree
            const draggedFolders = dataTransfer.get('application/vnd.chatwizard.folder');
            if (draggedFolders && target instanceof FolderGroupTreeItem) {
                const ids = draggedFolders.value as string[];
                const store = storeForFolderItem(target);
                const cached = store.getCached();
                // Folders cannot cross between the manual tree and the auto tree.
                if (!cached || !ids.every(id => cached.has(id))) { return; }
                for (const id of ids) {
                    try {
                        await store.moveFolder(id, target.folder.id);
                        if (store === autoFolderStore) {
                            // A folder the user re-parented must survive re-classification.
                            await store.markManual(id);
                        }
                    } catch (err) {
                        void vscode.window.showErrorMessage(`Failed to move folder: ${err}`);
                    }
                }
                provider.refresh();
                syncTreeChrome();
                return;
            }

            // Default: reorder sessions in flat/grouped list
            const dragged = dataTransfer.get('application/vnd.chatwizard.session');
            if (!dragged) { return; }
            const ids = dragged.value as string[];
            if (target && 'summary' in target) {
                provider.reorder(ids, (target as SessionTreeItem).summary.id);
            }
            syncTreeChrome();
            provider.refresh();
            savePins();
        },
    };

    const treeView = vscode.window.createTreeView('chatwizardSessions', {
        treeDataProvider: provider,
        dragAndDropController: dragDropController,
        canSelectMany: true,
        // Folder checkboxes drive the folder filter; the extension owns the state
        // (a ticked parent must not silently tick its children — a folder filter
        // already includes subfolders).
        manageCheckboxStateManually: true,
    });
    context.subscriptions.push(treeView);

    /**
     * Keeps the view chrome in sync with the provider's state: the description
     * (count · sort · filter summary) and the message line.
     *
     * A folder filter hides every chat outside the chosen folders — including the
     * whole `(uncategorized)` bucket and every other date group — which is
     * indistinguishable from a broken tree when it is only mentioned in the
     * description. So the message says what is filtered, and a **Clear Folder
     * Filter** button appears in the title bar for as long as it says it
     * (`when: chatwizard.folderFilterActive`).
     */
    function syncTreeChrome(): void {
        treeView.description = provider.getDescription();
        // A classification run in flight: the Context tree shows a spinner row only,
        // so say what is happening (and do not report a partial category count).
        if (provider.getGroupMode() === 'context' && provider.isClassificationBusy()) {
            void vscode.commands.executeCommand('setContext', 'chatwizard.folderFilterActive', false);
            treeView.message =
                `${provider.getClassificationBusyLabel() ?? 'Auto-classification is running…'} ` +
                `The topic folders and your folders stay hidden until it completes — the categories built so far are not the final classification.`;
            return;
        }
        const summary = provider.getFolderFilterSummary();
        void vscode.commands.executeCommand('setContext', 'chatwizard.folderFilterActive', summary !== null);
        if (summary) {
            treeView.message =
                `Showing only chats filed in ${summary}. ` +
                `Every other chat is hidden by this filter — use “Clear Folder Filter” in the title bar to see them again.`;
            return;
        }
        treeView.message = index.size === 0 ? makeEmptyStateMsg('sessions') : undefined;
    }
    syncTreeChrome();

    // ── Group by Context: spinner for as long as a classification runs ─────
    // The store announces every (re)classification in flight. While it runs the
    // Context tree renders a single animated row instead of a partial structure,
    // and the spinner disappears exactly when the run reports it is done.
    // Showing is delayed (like the KB overlay) so a run that finishes in a few
    // milliseconds never makes the tree blink.
    const CLASSIFYING_SPINNER_DELAY_MS = 400;
    let classifyingSpinnerTimer: ReturnType<typeof setTimeout> | null = null;
    const clearClassifyingSpinnerTimer = (): void => {
        if (classifyingSpinnerTimer) { clearTimeout(classifyingSpinnerTimer); classifyingSpinnerTimer = null; }
    };
    provider.setClassificationBusy(classificationStore.isBusy(), classificationStore.getBusyLabel());
    context.subscriptions.push(classificationStore.onDidChangeBusy((busy, label) => {
        clearClassifyingSpinnerTimer();
        if (busy) {
            classifyingSpinnerTimer = setTimeout(() => {
                classifyingSpinnerTimer = null;
                provider.setClassificationBusy(true, classificationStore.getBusyLabel() ?? label);
                syncTreeChrome();
            }, CLASSIFYING_SPINNER_DELAY_MS);
            return;
        }
        provider.setClassificationBusy(false);
        syncTreeChrome();
    }));
    context.subscriptions.push({ dispose: clearClassifyingSpinnerTimer });

    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.clearFolderFilter', () => {
            const cleared = provider.clearFolderFilter();
            syncContext();
            provider.refresh();
            syncTreeChrome();
            vscode.window.showInformationMessage(
                cleared
                    ? 'Chat Wizard: folder filter cleared — every session is back in the view.'
                    : 'Chat Wizard: no folder filter is active.',
            );
        }),
    );

    // ── Filter by Folder — folder rows as checkboxes ──────────────────────
    // "Select Folders to Filter…" turns every folder row into a checkbox;
    // ticking one keeps only that folder's chats (subfolders included), which
    // is exactly `SessionFilter.folderIds`.
    context.subscriptions.push(
        treeView.onDidChangeCheckboxState(event => {
            const current = provider.getFilter();
            const ids = new Set(current.folderIds ?? []);
            for (const [item, state] of event.items) {
                if (!(item instanceof FolderGroupTreeItem)) { continue; }
                if (state === vscode.TreeItemCheckboxState.Checked) { ids.add(item.folder.id); }
                else { ids.delete(item.folder.id); }
            }
            provider.setFilter({ ...current, folderIds: ids.size > 0 ? [...ids] : undefined });
            syncTreeChrome();
            provider.refresh();
            void vscode.commands.executeCommand('setContext', 'chatwizard.hasFilter', provider.hasActiveFilter());
        }),
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.selectFolderFilter', () => {
            const next = !provider.isFolderCheckboxMode();
            // Checkboxes only exist on folder rows — make sure the view shows them.
            if (next && provider.getGroupMode() !== 'folder' && provider.getGroupMode() !== 'context') {
                provider.setGroupMode('folder');
                saveUiStateNow();
                syncContext();
            }
            const hadFolderFilter = provider.hasFolderFilter();
            provider.setFolderCheckboxMode(next);
            if (!next && hadFolderFilter && !provider.hasFolderFilter()) {
                // The mode owned the ticked folders; leaving it clears them, and
                // saying so explains why the tree suddenly shows everything again.
                vscode.window.showInformationMessage(
                    'Chat Wizard: folder filter cleared — every session is back in the view.',
                );
            }
            syncTreeChrome();
            void vscode.commands.executeCommand('setContext', 'chatwizard.hasFilter', provider.hasActiveFilter());
            if (next) {
                void vscode.window.showInformationMessage(
                    'Chat Wizard: tick the folders in the view to filter by folder — untick all of them to clear it.',
                );
            }
        }),
    );

    // ── Register session lifecycle commands (Features 28-32, 35) ──────────
    registerSessionLifecycleCommands(context, sidecarStore, index, provider, treeView as vscode.TreeView<SessionTreeItem>);

    // Keep treeView description (session count + sort) and the filter message fresh
    // when the index changes.
    const sessionDescListener = index.addChangeListener(() => {
        syncTreeChrome();
    });
    context.subscriptions.push(sessionDescListener);

    const codeBlockTreeView = vscode.window.createTreeView('chatwizardCodeBlocks', {
        treeDataProvider: codeBlockProvider,
        canSelectMany: false,
    });
    codeBlockTreeView.description = codeBlockProvider.getDescription();
    // Show rich empty-state message initially (no data yet); cleared once code blocks are indexed.
    codeBlockTreeView.message = makeEmptyStateMsg('code blocks');
    context.subscriptions.push(codeBlockTreeView);

    // Register codeBlockListener here (after codeBlockTreeView is initialised)
    // to avoid accessing the const before its declaration (TDZ ReferenceError).
    let _prevCodeBlockCount = 0;
    const codeBlockListener = index.addChangeListener(() => {
        const blocks = index.getAllCodeBlocks(); // single allocation per event
        codeBlockEngine.index(blocks);
        CodeBlocksPanel.refresh(index, codeBlockEngine);
        codeBlockTreeView.description = codeBlockProvider.getDescription();
        codeBlockTreeView.message = blocks.length === 0 ? makeEmptyStateMsg('code blocks') : undefined;
        if (blocks.length > _prevCodeBlockCount) {
            const added = blocks.length - _prevCodeBlockCount;
            brandingBar.notify(`${added} new code block${added === 1 ? '' : 's'} extracted`, 'chatwizard.showCodeBlocks');
        }
        _prevCodeBlockCount = blocks.length;
    });
    context.subscriptions.push(codeBlockListener);

    /** Apply a full sort stack (from the sort builder). */
    function applyStack(stack: SortStack): void {
        provider.setSortStack(stack);
        syncTreeChrome();
        provider.refresh();
        syncContext();
        saveUiStateNow();
    }

    /** Push current code block sort state to VS Code context (drives Code Blocks toolbar). */
    function syncCbContext(): void {
        void vscode.commands.executeCommand('setContext', 'chatwizard.cbSortKey', codeBlockProvider.getSortMode());
        void vscode.commands.executeCommand('setContext', 'chatwizard.cbSortDir', codeBlockProvider.getSortDir());
    }
    syncCbContext();

    /** Apply a sort mode to the Code Blocks view. */
    function applyCbSort(mode: CbSortMode): void {
        codeBlockProvider.setSortMode(mode);
        codeBlockTreeView.description = codeBlockProvider.getDescription();
        codeBlockProvider.refresh();
        syncCbContext();
    }

    // ------------------------------------------------------------------
    // Sessions sort menu — the single toolbar button
    //
    // The view title used to carry one button per sort field, each with a
    // `.asc` / `.desc` variant picked by `when` clauses. They are replaced by
    // one button that lists every option, in the spirit of "Configure Sort
    // Order…", so direction is chosen explicitly instead of by clicking twice.
    // ------------------------------------------------------------------
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.sortSessions', async () => {
            const current = provider.getPrimary();

            type SortPickItem = vscode.QuickPickItem & {
                criterion?: SortCriterion;
                action?: 'configure' | 'reset';
            };
            const items: SortPickItem[] = buildSortMenuItems(current).map(item => ({
                label: `${item.isCurrent ? '$(check)' : '$(blank)'}  ${item.label}`,
                description: item.isCurrent ? `current — ${item.description}` : item.description,
                criterion: { key: item.key, direction: item.direction },
            }));
            items.push(
                { label: '', kind: vscode.QuickPickItemKind.Separator },
                {
                    label: '$(settings-gear)  Configure Sort Order…',
                    description: 'combine up to 3 criteria',
                    action: 'configure',
                },
                {
                    label: '$(discard)  Reset to Default',
                    description: formatSortCriterion(DEFAULT_SORT),
                    action: 'reset',
                },
            );

            const picked = await vscode.window.showQuickPick(items, {
                title: 'Sort Sessions',
                placeHolder: `Current sort: ${formatSortCriterion(current)}`,
            });
            if (!picked) { return; }

            if (picked.action === 'configure') {
                await vscode.commands.executeCommand('chatwizard.configureSortOrder');
                return;
            }
            if (picked.action === 'reset') {
                applyStack([{ ...DEFAULT_SORT }]);
                return;
            }
            if (picked.criterion) {
                applyStack([{ ...picked.criterion }]);
            }
        })
    );

    // ------------------------------------------------------------------
    // Code Blocks sort commands (base + direction variants)
    // ------------------------------------------------------------------
    const cbSortModes: CbSortMode[] = ['date', 'workspace', 'length', 'title', 'language'];
    for (const mode of cbSortModes) {
        context.subscriptions.push(
            vscode.commands.registerCommand(`chatwizard.cbSortBy${capitalise(mode)}`, () => applyCbSort(mode))
        );
        context.subscriptions.push(
            vscode.commands.registerCommand(`chatwizard.cbSortBy${capitalise(mode)}.asc`, () => applyCbSort(mode))
        );
        context.subscriptions.push(
            vscode.commands.registerCommand(`chatwizard.cbSortBy${capitalise(mode)}.desc`, () => applyCbSort(mode))
        );
    }

    // ------------------------------------------------------------------
    // Composite sort builder
    // ------------------------------------------------------------------
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.configureSortOrder', async () => {
            const allKeys: SortKey[] = ['date', 'workspace', 'length', 'title', 'model', 'source'];
            const newStack: SortCriterion[] = [];

            for (let round = 0; round < 3; round++) {
                const remaining = allKeys.filter(k => !newStack.some(c => c.key === k));
                const ordinal = ['1st (primary)', '2nd', '3rd'][round];

                type KeyItem = vscode.QuickPickItem & { key: SortKey | '_done' };
                const items: KeyItem[] = remaining.map(k => ({
                    label: SORT_KEY_LABELS[k],
                    key: k,
                }));
                if (round > 0) {
                    items.push({ label: '$(check)  Done — apply current sort', key: '_done', alwaysShow: true });
                }

                const keyPick = await vscode.window.showQuickPick(items, {
                    title: `Sort order — ${ordinal} criterion`,
                    placeHolder: round === 0
                        ? 'Pick the primary sort key'
                        : 'Pick an additional key, or Done to finish',
                });
                if (!keyPick || keyPick.key === '_done') { break; }

                type DirItem = vscode.QuickPickItem & { dir: 'asc' | 'desc' };
                const dirItems: DirItem[] = [
                    { label: '$(arrow-down)  Descending', description: 'Newest · Largest · Z→A', dir: 'desc' },
                    { label: '$(arrow-up)  Ascending', description: 'Oldest · Smallest · A→Z', dir: 'asc' },
                ];
                const dirPick = await vscode.window.showQuickPick(dirItems, {
                    title: `Direction for "${SORT_KEY_LABELS[keyPick.key]}"`,
                });
                if (!dirPick) { break; }

                newStack.push({ key: keyPick.key, direction: dirPick.dir });
            }

            if (newStack.length > 0) { applyStack(newStack); }
        })
    );

    // ------------------------------------------------------------------
    // Filter command
    // ------------------------------------------------------------------
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.filterSessions', async () => {
            const current = provider.getFilter();

            type FilterItem = vscode.QuickPickItem & { id: string };
            const folderFilterSummary = [
                current.folderName ? `"${current.folderName}"` : '',
                current.folderIds && current.folderIds.length > 0
                    ? `${current.folderIds.length} folder${current.folderIds.length === 1 ? '' : 's'} selected`
                    : '',
            ].filter(Boolean).join(' · ');
            const items: FilterItem[] = [
                {
                    id: 'title',
                    label: '$(symbol-text)  Title contains…',
                    description: current.title ? `current: "${current.title}"` : undefined,
                },
                {
                    id: 'content',
                    label: '$(search)  Session contains…',
                    description: current.content
                        ? `current: "${current.content}"${current.contentSessionIds ? ` (${current.contentSessionIds.size} matched)` : ''}`
                        : undefined,
                },
                {
                    id: 'dateFrom',
                    label: '$(calendar)  Updated from… (YYYY-MM-DD)',
                    description: current.dateFrom ? `current: ${current.dateFrom}` : undefined,
                },
                {
                    id: 'dateTo',
                    label: '$(calendar)  Updated until… (YYYY-MM-DD)',
                    description: current.dateTo ? `current: ${current.dateTo}` : undefined,
                },
                {
                    id: 'model',
                    label: '$(symbol-event)  Model contains…',
                    description: current.model ? `current: "${current.model}"` : undefined,
                },
                {
                    id: 'source',
                    label: '$(extensions)  Source (AI assistant)…',
                    description: current.source ? `current: ${friendlySourceName(current.source)}` : undefined,
                },
                {
                    id: 'minMessages',
                    label: '$(list-ordered)  Minimum messages',
                    description: current.minMessages !== undefined ? `current: ${current.minMessages}` : undefined,
                },
                {
                    id: 'maxMessages',
                    label: '$(list-ordered)  Maximum messages',
                    description: current.maxMessages !== undefined ? `current: ${current.maxMessages}` : undefined,
                },
                {
                    id: 'hideInterrupted',
                    label: current.hideInterrupted
                        ? '$(eye)  Show interrupted sessions'
                        : '$(eye-closed)  Hide interrupted sessions',
                    description: current.hideInterrupted ? 'currently hidden' : undefined,
                },
                {
                    id: 'onlyWithWarnings',
                    label: current.onlyWithWarnings
                        ? '$(warning)  Show all sessions'
                        : '$(warning)  Show only sessions with warnings',
                    description: current.onlyWithWarnings ? 'currently active' : undefined,
                },
                {
                    id: 'status',
                    label: '$(symbol-misc)  Session Status…',
                    description: current.status
                        ? `current: ${current.status}`
                        : undefined,
                },
                {
                    id: 'tags',
                    label: '$(tag)  Tags…',
                    description: current.tags && current.tags.length > 0
                        ? `current: ${current.tags.map(t => `#${t}`).join(', ')}`
                        : undefined,
                },
                {
                    id: 'folders',
                    label: '$(folder)  Folders…',
                    description: folderFilterSummary ? `current: ${folderFilterSummary}` : undefined,
                },
                {
                    id: '_clear',
                    label: '$(close)  Clear all filters',
                    alwaysShow: true,
                },
            ];

            const pick = await vscode.window.showQuickPick(items, {
                title: 'Filter Sessions',
                placeHolder: 'Choose a filter criterion to set (or clear all)',
            });
            if (!pick) { return; }

            if (pick.id === '_clear') {
                provider.clearFilter();
                syncTreeChrome();
                provider.refresh();
                void vscode.commands.executeCommand('setContext', 'chatwizard.hasFilter', false);
                return;
            }

            const newFilter: SessionFilter = { ...current };

            if (pick.id === 'title') {
                const val = await vscode.window.showInputBox({
                    title: 'Filter by title (case-insensitive substring)',
                    value: current.title ?? '',
                    placeHolder: 'Leave blank to remove this filter',
                });
                if (val === undefined) { return; }
                newFilter.title = val.trim() || undefined;

            } else if (pick.id === 'content') {
                // "Session contains…" runs the full-text search quick pick in
                // filter mode: the result list is a read-only preview and the ✓ OK
                // button applies the matching sessions as a view filter.
                SearchPanel.showFilter(
                    context,
                    index,
                    engine,
                    (query, matchedSessionIds) => {
                        const next: SessionFilter = { ...provider.getFilter() };
                        next.content = query || undefined;
                        next.contentSessionIds = query ? new Set(matchedSessionIds) : undefined;
                        provider.setFilter(next);
                        syncTreeChrome();
                        provider.refresh();
                        void vscode.commands.executeCommand('setContext', 'chatwizard.hasFilter', provider.hasActiveFilter());
                        vscode.window.showInformationMessage(
                            query
                                ? `Chat Wizard: ${matchedSessionIds.length} session${matchedSessionIds.length === 1 ? '' : 's'} contain "${query}"`
                                : 'Chat Wizard: content filter cleared'
                        );
                    },
                    current.content,
                );
                // The filter is applied asynchronously by the OK button above.
                return;

            } else if (pick.id === 'dateFrom') {
                const val = await vscode.window.showInputBox({
                    title: 'Updated from (YYYY-MM-DD, inclusive)',
                    value: current.dateFrom ?? '',
                    placeHolder: 'e.g. 2024-01-01  —  blank to remove',
                    validateInput: v => (!v || /^\d{4}-\d{2}-\d{2}$/.test(v)) ? undefined : 'Use YYYY-MM-DD format',
                });
                if (val === undefined) { return; }
                newFilter.dateFrom = val.trim() || undefined;

            } else if (pick.id === 'dateTo') {
                const val = await vscode.window.showInputBox({
                    title: 'Updated until (YYYY-MM-DD, inclusive)',
                    value: current.dateTo ?? '',
                    placeHolder: 'e.g. 2024-12-31  —  blank to remove',
                    validateInput: v => (!v || /^\d{4}-\d{2}-\d{2}$/.test(v)) ? undefined : 'Use YYYY-MM-DD format',
                });
                if (val === undefined) { return; }
                newFilter.dateTo = val.trim() || undefined;

            } else if (pick.id === 'model') {
                const val = await vscode.window.showInputBox({
                    title: 'Filter by model (case-insensitive substring)',
                    value: current.model ?? '',
                    placeHolder: 'e.g. gpt-4  —  blank to remove',
                });
                if (val === undefined) { return; }
                newFilter.model = val.trim() || undefined;

            } else if (pick.id === 'source') {
                const allSources: SessionSource[] = ['claude', 'copilot', 'cline', 'roocode', 'cursor', 'windsurf', 'aider', 'antigravity'];
                type SourceItem = vscode.QuickPickItem & { value: SessionSource | undefined };
                const sourceItems: SourceItem[] = [
                    { label: '$(close)  Show all sources', value: undefined },
                    ...allSources.map(s => ({
                        label: `$(${sourceCodiconId(s)})  ${friendlySourceName(s)}`,
                        value: s,
                        description: current.source === s ? 'current' : undefined,
                    })),
                ];
                const chosen = await vscode.window.showQuickPick(sourceItems, {
                    title: 'Filter by source (AI assistant)',
                });
                if (chosen === undefined) { return; }
                newFilter.source = chosen.value;

            } else if (pick.id === 'minMessages') {
                const val = await vscode.window.showInputBox({
                    title: 'Minimum message count (inclusive)',
                    value: current.minMessages !== undefined ? String(current.minMessages) : '',
                    placeHolder: 'e.g. 10  —  blank to remove',
                    validateInput: v => (!v || /^\d+$/.test(v)) ? undefined : 'Enter a whole number',
                });
                if (val === undefined) { return; }
                newFilter.minMessages = val.trim() ? parseInt(val.trim(), 10) : undefined;

            } else if (pick.id === 'maxMessages') {
                const val = await vscode.window.showInputBox({
                    title: 'Maximum message count (inclusive)',
                    value: current.maxMessages !== undefined ? String(current.maxMessages) : '',
                    placeHolder: 'e.g. 100  —  blank to remove',
                    validateInput: v => (!v || /^\d+$/.test(v)) ? undefined : 'Enter a whole number',
                });
                if (val === undefined) { return; }
                newFilter.maxMessages = val.trim() ? parseInt(val.trim(), 10) : undefined;

            } else if (pick.id === 'hideInterrupted') {
                newFilter.hideInterrupted = !current.hideInterrupted || undefined;

            } else if (pick.id === 'onlyWithWarnings') {
                newFilter.onlyWithWarnings = !current.onlyWithWarnings || undefined;

            } else if (pick.id === 'status') {
                type StatusItem = vscode.QuickPickItem & { value: 'open' | 'resolved' | 'revisit' | undefined };
                const statusItems: StatusItem[] = [
                    { label: '$(circle)  Open', value: 'open', description: current.status === 'open' ? 'current' : undefined },
                    { label: '$(check)  Resolved', value: 'resolved', description: current.status === 'resolved' ? 'current' : undefined },
                    { label: '$(refresh)  Revisit', value: 'revisit', description: current.status === 'revisit' ? 'current' : undefined },
                    { label: '$(close)  Clear filter', value: undefined },
                ];
                const chosen = await vscode.window.showQuickPick(statusItems, {
                    title: 'Filter by Session Status',
                    placeHolder: 'Choose a status',
                });
                if (chosen === undefined) { return; }
                newFilter.status = chosen.value;

            } else if (pick.id === 'tags') {
                const allTags = await sidecarStore.getAllTags();
                if (allTags.length === 0) { void vscode.window.showInformationMessage('No tags defined yet.'); return; }
                const tagItems = allTags.map(t => ({
                    label: `#${t.tag}`,
                    description: `${t.count} session${t.count === 1 ? '' : 's'}`,
                    picked: current.tags?.includes(t.tag) ?? false,
                }));
                const chosen = await vscode.window.showQuickPick(tagItems, {
                    title: 'Filter by tags — sessions matching any selected tag',
                    canPickMany: true,
                });
                if (chosen === undefined) { return; }
                newFilter.tags = chosen.length > 0 ? chosen.map(c => c.label.slice(1)) : undefined;

            } else if (pick.id === 'folders') {
                // Filter by Folder — either narrow the folders by name, or tick
                // the folders you want in a checkable list. Both write the same
                // criterion; the tree shows the folder subtree either way.
                type FolderAction = vscode.QuickPickItem & { action: 'name' | 'pick' | 'clear' };
                const action = await vscode.window.showQuickPick<FolderAction>([
                    {
                        action: 'name',
                        label: '$(symbol-text)  Folder name contains…',
                        description: current.folderName ? `current: "${current.folderName}"` : undefined,
                    },
                    {
                        action: 'pick',
                        label: '$(checklist)  Select folders…',
                        description: current.folderIds && current.folderIds.length > 0
                            ? `current: ${current.folderIds.length} selected`
                            : undefined,
                    },
                    { action: 'clear', label: '$(close)  Clear folder filter' },
                ], {
                    title: 'Filter by Folder',
                    placeHolder: 'Search folders by name, or pick them from a list',
                });
                if (!action) { return; }

                if (action.action === 'clear') {
                    newFilter.folderName = undefined;
                    newFilter.folderIds = undefined;
                } else if (action.action === 'name') {
                    const val = await vscode.window.showInputBox({
                        title: 'Filter by folder name (case-insensitive, matches the folder path)',
                        value: current.folderName ?? '',
                        placeHolder: 'e.g. Git  —  matches "Git" and "Git/Branching"  —  blank to remove',
                    });
                    if (val === undefined) { return; }
                    newFilter.folderName = val.trim() || undefined;
                } else {
                    const picked = await pickFolderIdsForFilter(current.folderIds);
                    if (picked === undefined) { return; }
                    newFilter.folderIds = picked.length > 0 ? picked : undefined;
                }
            }

            provider.setFilter(newFilter);
            syncTreeChrome();
            provider.refresh();
            void vscode.commands.executeCommand('setContext', 'chatwizard.hasFilter', provider.hasActiveFilter());
        })
    );

    // ------------------------------------------------------------------
    // Combine Chats — merge the sessions currently in view into one chat
    // ------------------------------------------------------------------
    // The Sessions view title-bar button (and `Chat Wizard: Session…`) operates
    // on exactly what the filter leaves in the tree: same chats, same order, no
    // filter meaning the whole history. The merge itself (prompts, budget,
    // per-chat condensing, fallback) lives in `analytics/chatCombiner`; the
    // "ask a free model, best effort" policy comes from `analytics/freeModel`,
    // so this handler only handles scope, confirmation and presentation.
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.combineChats', async () => {
            const visible = provider.getVisibleSummaries();

            if (visible.length < 2) {
                void vscode.window.showInformationMessage(
                    visible.length === 1
                        ? 'Chat Wizard: combining needs at least two chats — widen or clear the filter to include more.'
                        : 'Chat Wizard: no chats are in view to combine.',
                );
                return;
            }

            // When the filter leaves more chats than one prompt can hold, the view
            // order decides which ones are merged (newest first by default). Slicing
            // the summaries first avoids hydrating thousands of sessions.
            const selected = visible.slice(0, MAX_COMBINE_SESSIONS);
            const sessions = selected
                .map(summary => index.get(summary.id))
                .filter((session): session is Session => session !== undefined);

            if (sessions.length < 2) {
                void vscode.window.showInformationMessage(
                    'Chat Wizard: the chats in view could not be loaded — try Rescan Sessions.',
                );
                return;
            }

            const scope = provider.hasActiveFilter()
                ? `the ${sessions.length} chats matching the current filter`
                : `all ${sessions.length} chats`;
            const capped = visible.length > sessions.length
                ? ` Only the first ${sessions.length} of ${visible.length} matching chats are merged.`
                : '';

            const answer = await vscode.window.showWarningMessage(
                `Combine ${scope} into one organised chat?`,
                {
                    modal: true,
                    detail: 'A free AI model merges the conversations into one chat that flows naturally and '
                        + 'covers every topic that was discussed. Nothing is deleted: the result opens as an '
                        + `unsaved Markdown document you can save or read as a preview.${capped}`,
                },
                'Combine',
            );
            if (answer !== 'Combine') { return; }

            const result = await vscode.window.withProgress(
                {
                    location: vscode.ProgressLocation.Notification,
                    title: 'Chat Wizard: combining chats',
                    cancellable: true,
                },
                (progress, token) => combineChats(
                    sessions.map(toCombineInput),
                    {
                        onProgress: update => progress.report({ message: update.message }),
                        isCancelled: () => token.isCancellationRequested,
                    },
                ),
            );

            if (!result) {
                void vscode.window.showInformationMessage('Chat Wizard: combining chats was cancelled.');
                return;
            }

            const document = await vscode.workspace.openTextDocument({
                content: result.markdown,
                language: 'markdown',
            });
            await vscode.window.showTextDocument(document, { preview: false });

            const note = result.usedLlm
                ? `Chat Wizard: combined ${result.included} chats into one — save it or open the preview.`
                : `Chat Wizard: no free model answered, so the ${result.included} chats were kept as-is in one document.`;
            void vscode.window.showInformationMessage(note, 'Open Preview', 'Save As…').then(async (action) => {
                try {
                    if (action === 'Open Preview') {
                        await vscode.commands.executeCommand('markdown.showPreview', document.uri);
                    } else if (action === 'Save As…') {
                        await vscode.commands.executeCommand('workbench.action.files.saveAs');
                    }
                } catch (err) {
                    channel.appendLine(`[CombineChats] follow-up action failed: ${err}`);
                }
            });
        })
    );

    // ------------------------------------------------------------------
    // Code blocks filter command
    // ------------------------------------------------------------------
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.filterCodeBlocks', async () => {
            const current = codeBlockProvider.getFilter();

            type FilterItem = vscode.QuickPickItem & { id: string };
            const items: FilterItem[] = [
                {
                    id: 'language',
                    label: '$(symbol-event)  Language',
                    description: current.language ? `current: "${current.language}"` : undefined,
                },
                {
                    id: 'content',
                    label: '$(symbol-text)  Content contains…',
                    description: current.content ? `current: content:"${current.content}"` : undefined,
                },
                {
                    id: 'sessionSource',
                    label: '$(symbol-class)  Source',
                    description: current.sessionSource ? `current: ${current.sessionSource}` : undefined,
                },
                {
                    id: 'messageRole',
                    label: '$(person)  Role (User/AI)',
                    description: current.messageRole ? `current: ${current.messageRole}` : undefined,
                },
                {
                    id: '_clear',
                    label: '$(close)  Clear all filters',
                    alwaysShow: true,
                },
            ];

            const pick = await vscode.window.showQuickPick(items, {
                title: 'Filter Code Blocks',
                placeHolder: 'Choose a filter criterion to set (or clear all)',
            });
            if (!pick) { return; }

            if (pick.id === '_clear') {
                codeBlockProvider.clearFilter();
                codeBlockTreeView.description = codeBlockProvider.getDescription();
                codeBlockProvider.refresh();
                return;
            }

            const newFilter: CodeBlockFilter = { ...current };

            if (pick.id === 'language') {
                const langs = codeBlockProvider.getLanguages();
                type LangItem = vscode.QuickPickItem & { lang: string | undefined };
                const langItems: LangItem[] = [
                    ...langs.map(l => ({
                        label: l || '[No Language]',
                        lang: l,
                        description: current.language === l ? 'current' : undefined,
                    })),
                    { label: '$(close)  Clear filter', lang: undefined },
                ];
                const langPick = await vscode.window.showQuickPick(langItems, {
                    title: 'Filter by language',
                    placeHolder: 'Select a language',
                });
                if (!langPick) { return; }
                newFilter.language = langPick.lang;

            } else if (pick.id === 'content') {
                const val = await vscode.window.showInputBox({
                    title: 'Filter by content (case-insensitive substring)',
                    value: current.content ?? '',
                    placeHolder: 'Search within code block content',
                });
                if (val === undefined) { return; }
                newFilter.content = val.trim() || undefined;

            } else if (pick.id === 'sessionSource') {
                const allSources: SessionSource[] = ['copilot', 'claude', 'cline', 'roocode', 'cursor', 'windsurf', 'aider', 'antigravity'];
                const sourceItems: (vscode.QuickPickItem & { source?: SessionSource })[] = [
                    ...allSources.map(s => ({
                        label: `$(${sourceCodiconId(s)})  ${friendlySourceName(s)}`,
                        source: s,
                    })),
                    { label: '$(close)  Clear filter', source: undefined },
                ];
                const sourcePick = await vscode.window.showQuickPick(sourceItems, {
                    title: 'Filter by source',
                });
                if (!sourcePick) { return; }
                newFilter.sessionSource = sourcePick.source;

            } else if (pick.id === 'messageRole') {
                const roleItems: (vscode.QuickPickItem & { role?: 'user' | 'assistant' })[] = [
                    { label: '$(person)  User', role: 'user' },
                    { label: '$(hubot)  AI Assistant', role: 'assistant' },
                    { label: '$(close)  Clear filter', role: undefined },
                ];
                const rolePick = await vscode.window.showQuickPick(roleItems, {
                    title: 'Filter by message role',
                });
                if (!rolePick) { return; }
                newFilter.messageRole = rolePick.role;
            }

            codeBlockProvider.setFilter(newFilter);
            codeBlockTreeView.description = codeBlockProvider.getDescription();
            codeBlockProvider.refresh();
        })
    );

    // ------------------------------------------------------------------
    // Pin / unpin commands
    // ------------------------------------------------------------------
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.pinSession', (item: SessionTreeItem) => {
            provider.pin(item.summary.id);
            provider.refresh();
            savePins();
        })
    );
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.unpinSession', (item: SessionTreeItem) => {
            provider.unpin(item.summary.id);
            provider.refresh();
            savePins();
        })
    );
    // Reveals the file behind a session in the OS file explorer, with that file
    // selected. Archived sessions no longer have a source file, so the
    // ChatWizard archive copy is revealed instead. Shared by the Sessions tree
    // context menu and the chat reader's metadata header link.
    const revealSessionFile = async (sessionId: string, filePath: string, archived: boolean): Promise<void> => {
        const target = archived ? (await archive.findAnySource(sessionId))?.filePath : filePath;
        if (!target) {
            vscode.window.showErrorMessage('Archived file not found in the ChatWizard archive.');
            return;
        }
        await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(target));
    };
    SessionWebviewPanel._revealSessionFile = revealSessionFile;
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.revealSessionInExplorer', async (item: SessionTreeItem) => {
            await revealSessionFile(item.summary.id, item.summary.filePath, !!item.summary.archived);
        })
    );
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.archiveSession', async (item: SessionTreeItem) => {
            const summary = item.summary;
            if (summary.archived) { return; }

            // Cursor (and similar) use a shared .vscdb SQLite file — deleting it would
            // remove all sessions stored in that database, not just this one.
            if (summary.filePath.endsWith('.vscdb') || summary.filePath.endsWith('.db')) {
                vscode.window.showErrorMessage(
                    `Cannot archive ${friendlySourceName(summary.source)} sessions: ` +
                    `the source file is a shared database and cannot be safely deleted.`
                );
                return;
            }

            const confirm = await vscode.window.showWarningMessage(
                `Archive "${summary.title}"?\n\n` +
                `The original source file will be permanently deleted — only the ChatWizard copy will remain.`,
                { modal: true },
                'Archive'
            );
            if (confirm !== 'Archive') { return; }

            // Ensure the session is saved to the archive before the source is removed
            const session = index.get(summary.id);
            if (!session) {
                vscode.window.showErrorMessage('Session not found in index — cannot archive.');
                return;
            }
            try {
                // Mark as userArchived in the stored copy so the flag survives restore.
                await archive.save(session.id, session.source, JSON.stringify({ ...session, userArchived: true }));
            } catch (err) {
                vscode.window.showErrorMessage(`Failed to write to archive: ${err}`);
                return;
            }

            // Delete the source file. The file watcher fires onDidDelete → index.remove
            // → archive listener re-surfaces the session with archived: true.
            try {
                const { promises: fsPromises } = await import('fs');
                await fsPromises.unlink(summary.filePath);
            } catch (err) {
                vscode.window.showErrorMessage(`Failed to delete source file: ${err}`);
            }
        })
    );
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.deleteArchivedSession', async (item: SessionTreeItem) => {
            const summary = item.summary;
            if (!summary.archived) { return; }

            const confirm = await vscode.window.showWarningMessage(
                `Permanently delete "${summary.title}"?\n\n` +
                `The ChatWizard archive copy will be deleted. This cannot be undone.`,
                { modal: true },
                'Delete'
            );
            if (confirm !== 'Delete') { return; }

            // Remove from archive on disk
            const session = index.get(summary.id);
            const source = session?.source ?? summary.source;
            await archive.delete(summary.id, source);

            // Remove from the live index — no restore will happen because the archive
            // entry is now gone
            index.remove(summary.id);
        })
    );

    // ------------------------------------------------------------------
    // Load more commands (pagination)
    // ------------------------------------------------------------------
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.loadMoreSessions', () => provider.loadMore())
    );
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.loadMoreCodeBlocks', () => codeBlockProvider.loadMore())
    );

    // ------------------------------------------------------------------
    // Group toggle commands
    // ------------------------------------------------------------------
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.groupSessions', async () => {
            const hasBranch = provider.hasBranchData();
            const hasWorkItems = provider.hasWorkItems();
            const hasTags = provider.hasTags();
            const hasFolders = folderStore.getCached() !== null && folderStore.getCached()!.size > 0;
            const hasAutoFolders = autoFolderStore.getCached() !== null && autoFolderStore.getCached()!.size > 0;
            const current = provider.getGroupMode();
            const workItemPattern = vscode.workspace.getConfiguration('chatwizard').get<string>('workItemPattern', '');

            const items: Array<{ label: string; description?: string; mode: GroupMode }> = [
                { label: '$(list-flat) No grouping',    mode: 'none' },
                { label: '$(calendar) Group by Date',   mode: 'date' },
                { label: `$(git-branch) Group by Branch${!hasBranch ? '  \u2014 open chats to populate' : ''}`, mode: 'branch' },
                { label: `$(bookmark) Group by Tag${!hasTags ? '  \u2014 tag sessions to populate' : ''}`, mode: 'tag' },
                ...(workItemPattern ? [{ label: '$(tag) Group by Work Item', mode: 'workItem' as GroupMode,
                  description: hasWorkItems ? undefined : 'No work items found in sessions' }] : []),
                { label: `$(folder) Group by Folder${!hasFolders ? '  \u2014 create folders to organize' : ''}`, mode: 'folder' as GroupMode },
                { label: `$(sparkle) Group by Context (auto-classified)${!hasAutoFolders ? '  \u2014 not built yet' : ''}`, mode: 'context' as GroupMode },
            ];

            const activeLabel = {
                none: '$(list-flat) No grouping',
                date: '$(calendar) Group by Date',
                branch: `$(git-branch) Group by Branch${!hasBranch ? '  \u2014 open chats to populate' : ''}`,
                tag: `$(bookmark) Group by Tag${!hasTags ? '  \u2014 tag sessions to populate' : ''}`,
                workItem: workItemPattern ? '$(tag) Group by Work Item' : undefined,
                folder: `$(folder) Group by Folder${!hasFolders ? '  \u2014 create folders to organize' : ''}`,
                context: `$(sparkle) Group by Context (auto-classified)${!hasAutoFolders ? '  \u2014 not built yet' : ''}`,
            }[current];

            const picked = await vscode.window.showQuickPick(
                items.map(i => ({ ...i, picked: i.label === activeLabel })),
                { placeHolder: 'Choose how to group sessions\u2026', title: 'Group Sessions' },
            );
            if (!picked) { return; }

            if (picked.mode === 'workItem' && !hasWorkItems) {
                void vscode.window.showInformationMessage(
                    'No work items found. Add ticket references (e.g. prefix-12345) to session titles, or set chatwizard.workItemPattern in settings.',
                    'Open Settings',
                ).then(choice => {
                    if (choice === 'Open Settings') {
                        void vscode.commands.executeCommand('workbench.action.openSettings', 'chatwizard.workItemPattern');
                    }
                });
                return;
            }

            provider.setGroupMode(picked.mode);
            syncTreeChrome();
            saveUiStateNow();
            syncContext();

            if (picked.mode === 'context' && !hasAutoFolders) {
                // The tree is a rendering of the shared classification. When the
                // KB (or another writer) already classified the history, building
                // it is immediate and model-free — nothing is re-classified here.
                arranger.scheduleRun(0);
            }
        })
    );
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.enableSessionGrouping', () => {
            provider.setGroupMode('date');
            syncTreeChrome();
            saveUiStateNow();
            syncContext();
        })
    );
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.disableSessionGrouping', () => {
            provider.setGroupMode('none');
            syncTreeChrome();
            saveUiStateNow();
            syncContext();
        })
    );

    // ------------------------------------------------------------------
    // Folder management commands
    // ------------------------------------------------------------------

    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.createFolder', async () => {
            // A folder the user creates is *theirs*, whichever view it is created
            // in: it goes into their own folder tree (`chatwizard-folders.json`),
            // which both **Group by Folder** and **Group by Context** render. That
            // is what keeps a folder created under one grouping visible after
            // switching to the other — the reported bug was the auto tree being
            // edited instead, which the manual tree never shows.
            const inContextTree = provider.getGroupMode() === 'context';
            const name = await vscode.window.showInputBox({
                title: inContextTree ? 'Create your own folder (shown in both folder views)' : 'Create New Folder',
                placeHolder: 'Folder name',
                prompt: inContextTree
                    ? 'Enter a name for the new folder. Your folders are listed under the auto-classified categories and stay when you switch to Group by Folder.'
                    : 'Enter a name for the new folder',
                validateInput: v => v && v.trim().length > 0 ? undefined : 'Name is required',
            });
            if (!name) { return; }
            try {
                await folderStore.createFolder(name);
                // If folder store wasn't attached yet, attach it
                if (!provider.getFolderStore()) {
                    provider.setFolderStore(folderStore);
                }
                // Auto-switch to folder group mode — never away from the auto view,
                // where the new folder is listed alongside the categories already.
                if (!inContextTree && provider.getGroupMode() !== 'folder') {
                    provider.setGroupMode('folder');
                    saveUiStateNow();
                    syncContext();
                }
                provider.refresh();
                syncTreeChrome();
            } catch (err) {
                void vscode.window.showErrorMessage(`Failed to create folder: ${err}`);
            }
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.createSubfolder', async (item: FolderGroupTreeItem) => {
            if (!item?.folder) { return; }
            const store = storeForFolderItem(item);
            const inAutoTree = item.origin === 'auto';
            const name = await vscode.window.showInputBox({
                title: inAutoTree ? 'Create Topic Subfolder (auto-classified tree)' : 'Create Subfolder',
                placeHolder: 'Subfolder name',
                prompt: `Enter a name for the new subfolder under "${item.folder.name}"`,
                validateInput: v => v && v.trim().length > 0 ? undefined : 'Name is required',
            });
            if (!name) { return; }
            try {
                const folder = await store.createFolder(
                    name,
                    item.folder.id,
                    inAutoTree ? { origin: 'auto', manual: true } : {},
                );
                if (inAutoTree) {
                    await arranger.clearSuppressedPath(store.getPath(folder.id));
                }
                provider.refresh();
                syncTreeChrome();
            } catch (err) {
                void vscode.window.showErrorMessage(`Failed to create subfolder: ${err}`);
            }
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.renameFolder', async (item: FolderGroupTreeItem) => {
            if (!item?.folder) { return; }
            const store = storeForFolderItem(item);
            const name = await vscode.window.showInputBox({
                title: item.origin === 'auto' ? 'Rename Topic Folder (auto-classified tree)' : 'Rename Folder',
                placeHolder: 'New folder name',
                value: item.folder.name,
                validateInput: v => v && v.trim().length > 0 ? undefined : 'Name is required',
            });
            if (!name) { return; }
            try {
                await store.renameFolder(item.folder.id, name);
                if (item.origin === 'auto') {
                    // Keep the user's name when the classifier rebuilds the tree.
                    await store.markManual(item.folder.id);
                }
                provider.refresh();
                syncTreeChrome();
            } catch (err) {
                void vscode.window.showErrorMessage(`Failed to rename folder: ${err}`);
            }
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.deleteFolder', async (item: FolderGroupTreeItem) => {
            if (!item?.folder) { return; }
            const store = storeForFolderItem(item);
            const inAutoTree = item.origin === 'auto';
            const confirm = await vscode.window.showWarningMessage(
                `Delete folder "${item.folder.name}"?\n\n` +
                (inAutoTree
                    ? `Its sessions move to (unclassified) and the auto-classifier will not recreate this folder. `
                    : `Sessions inside the folder will be moved to (uncategorized). `) +
                `Subfolders will also be removed. This cannot be undone.`,
                { modal: true },
                'Delete'
            );
            if (confirm !== 'Delete') { return; }
            try {
                if (inAutoTree) {
                    // Remember the deletion (before the folder is gone) so the next
                    // classification run does not resurrect it.
                    await arranger.recordFolderRemoval(item.folder.id);
                }
                await store.deleteFolder(item.folder.id);
                provider.refresh();
                syncTreeChrome();
            } catch (err) {
                void vscode.window.showErrorMessage(`Failed to delete folder: ${err}`);
            }
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.moveSessionToFolder', async (item: SessionTreeItem) => {
            // Group by Context shows the auto-classified categories **and** the
            // user's own folders side by side, so both trees are valid targets
            // there; Group by Folder (and every other mode) targets your tree.
            const inAutoTree = provider.getGroupMode() === 'context';
            const stores = inAutoTree ? [autoFolderStore, folderStore] : [folderStore];
            const targets: Array<{ store: FolderStore; folderId: string; path: string; current: boolean }> = [];
            for (const store of stores) {
                const allFolders = await store.getAll();
                const currentFolderId = await store.getSessionFolderId(item.summary.id);
                for (const f of allFolders.values()) {
                    targets.push({
                        store,
                        folderId: f.id,
                        path: store.getPath(f.id) || f.name,
                        current: f.id === currentFolderId,
                    });
                }
            }
            if (targets.length === 0) {
                void vscode.window.showInformationMessage(
                    inAutoTree
                        ? 'No folders exist yet — neither the auto-classified tree nor yours. They are built/created in the Sessions view.'
                        : 'No folders exist. Create one first.',
                );
                return;
            }
            const inAnyFolder = targets.some(t => t.current);
            const picks: Array<vscode.QuickPickItem & { folderId: string; store?: FolderStore }> = targets
                .sort((a, b) => a.path.localeCompare(b.path))
                .map(t => ({
                    label: `${t.store === autoFolderStore ? '$(symbol-folder)' : '$(folder)'} ${t.path}`,
                    description: t.current
                        ? 'current'
                        : (inAutoTree ? (t.store === autoFolderStore ? 'auto-classified' : 'your folder') : undefined),
                    folderId: t.folderId,
                    store: t.store,
                }));
            picks.unshift({
                label: '$(close) Remove from folder',
                description: inAnyFolder ? undefined : 'current',
                folderId: '__none__',
            });

            const chosen = await vscode.window.showQuickPick(picks, {
                title: inAutoTree
                    ? `Move "${item.summary.title}" to a folder`
                    : `Move "${item.summary.title}" to folder`,
                placeHolder: 'Choose a folder',
            });
            if (!chosen) { return; }
            try {
                if (chosen.folderId === '__none__') {
                    // Unfile from the user's tree and, in the auto view, release the
                    // manual placement so the classifier's folder owns it again.
                    await folderStore.moveSessionToFolder(item.summary.id, undefined);
                    if (inAutoTree) {
                        await placeSessionInFolder(item.summary.id, undefined, autoFolderStore);
                    }
                } else {
                    await placeSessionInFolder(item.summary.id, chosen.folderId, chosen.store ?? folderStore);
                }
                provider.refresh();
                syncTreeChrome();
            } catch (err) {
                void vscode.window.showErrorMessage(`Failed to move session: ${err}`);
            }
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.addSessionToFolder', async (item: SessionTreeItem, folderId?: string) => {
            if (!folderId) { return; }
            try {
                const isAutoFolder = autoFolderStore.getCached()?.has(folderId) === true;
                const store = isAutoFolder ? autoFolderStore : folderStore;
                await placeSessionInFolder(item.summary.id, folderId, store);
                provider.refresh();
                syncTreeChrome();
            } catch (err) {
                void vscode.window.showErrorMessage(`Failed to add session to folder: ${err}`);
            }
        })
    );

    // The automatic classification is not a user action any more: it runs in the
    // background (shared with the knowledge base) and is selected purely as a
    // Sessions-view grouping mode. Nothing to register here.

    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.toggleCbGrouping', () => {
            const next: CbGroupMode = codeBlockProvider.getGroupMode() === 'language' ? 'none' : 'language';
            codeBlockProvider.setGroupMode(next);
            codeBlockTreeView.description = codeBlockProvider.getDescription();
            saveUiStateNow();
            syncCbGroupContext();
        })
    );
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.enableCbGrouping', () => {
            codeBlockProvider.setGroupMode('language');
            codeBlockTreeView.description = codeBlockProvider.getDescription();
            saveUiStateNow();
            syncCbGroupContext();
        })
    );
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.disableCbGrouping', () => {
            codeBlockProvider.setGroupMode('none');
            codeBlockTreeView.description = codeBlockProvider.getDescription();
            saveUiStateNow();
            syncCbGroupContext();
        })
    );

    // ------------------------------------------------------------------
    // Other commands
    // ------------------------------------------------------------------
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.openSession', (summary, searchTerm?: string, highlightContainer?: boolean) => {
            // Callers pass a session summary (the tree view, the analytics panels)
            // or a minimal `{ id }` (the Agents dashboard). Reading `summary.id`
            // off a bare string used to surface `Session not found: undefined` in a
            // real window; a wrong argument shape now fails with a message that
            // says so instead of blaming a session that never existed.
            const summaryId = summary && typeof summary === 'object' && typeof summary.id === 'string'
                ? summary.id
                : undefined;
            if (!summaryId) {
                log.warn('chatwizard.openSession called without a session summary `{ id }` — ignored');
                void vscode.window.showErrorMessage('Cannot open session: the command expects a session summary with an "id".');
                return;
            }
            const session = index.get(summaryId);
            if (!session) {
                vscode.window.showErrorMessage(`Session not found: ${summaryId}`);
                return;
            }
            telemetry.record('session.opened', { source: session.source });
            const meta = index.getSidecarMeta(session.id);
            // If the caller provided a message index (action item), scroll to it.
            // Fallback: search session messages for the action item text.
            let scrollToMsgIdx = summary.actionItemMsgIdx;
            if (scrollToMsgIdx === undefined && summary.actionItemText) {
                const lowerText = summary.actionItemText.toLowerCase();
                for (let i = 0; i < session.messages.length; i++) {
                    if (session.messages[i].content.toLowerCase().includes(lowerText)) {
                        scrollToMsgIdx = i;
                        break;
                    }
                }
            }
            SessionWebviewPanel.show(context, session, searchTerm, false, scrollToMsgIdx, undefined, undefined, highlightContainer, meta?.tags, meta?.entities, meta?.summary, meta?.status, meta?.bookmarks, meta?.annotations);
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.openSessionFromCodeBlock', (ref: CodeBlockSessionRef) => {
            const session = index.get(ref.sessionId);
            if (!session) {
                vscode.window.showErrorMessage(`Session not found: ${ref.sessionId}`);
                return;
            }

            // Open the session and scroll to / highlight code blocks.
            // Parent (group) click: just open, no scroll. Leaf click: scroll to specific block.
            const isLeaf = ref.blocks.length === 1;
            const targetMsgIdx = isLeaf ? ref.blocks[0].messageIndex : undefined;
            const targetBlockIdx = isLeaf ? (ref.blocks[0].blockIndexInMessage ?? 0) : undefined;
            const meta2 = index.getSidecarMeta(session.id);
            SessionWebviewPanel.show(context, session, undefined, isLeaf, targetMsgIdx, undefined, targetBlockIdx, undefined, meta2?.tags, meta2?.entities, meta2?.summary, meta2?.status, meta2?.bookmarks, meta2?.annotations);
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.search', () => {
            telemetry.record('search.opened');
            SearchPanel.show(context, index, engine);
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.semanticSearch', () => {
            if (!semanticIndexer) {
                void vscode.window.showInformationMessage(
                    'Chat Wizard: Topic similarity search is disabled. Enable it in settings to find past sessions by topic.',
                    'Open Settings',
                ).then(action => {
                    if (action === 'Open Settings') {
                        void vscode.commands.executeCommand(
                            'workbench.action.openSettings',
                            'chatwizard.enableSemanticSearch',
                        );
                    }
                });
                return;
            }
            SemanticSearchPanel.show(context, semanticIndexer, index);
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.searchAnnotations', () => {
            telemetry.record('searchAnnotations.opened');
            AnnotationSearchPanel.show(context, index, sidecarStore);
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.showCodeBlocks', () => {
            CodeBlocksPanel.show(context, index, codeBlockEngine);
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.showPromptLibrary', () => {
            PromptLibraryPanel.show(context, index);
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.showAnalytics', () => {
            AnalyticsPanel.show(context, index, analyticsService);
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.showTimeline', () => {
            void vscode.commands.executeCommand('chatwizardTimeline.focus');
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.generateDigest', async () => {
            const { buildDigest } = await import('./analytics/digestBuilder.js');
            const summaries = index.getAllSummaries();
            const sessions = summaries
                .map(s => index.get(s.id))
                .filter((s): s is Session => s !== null && s !== undefined);
            if (sessions.length === 0) {
                void vscode.window.showInformationMessage('No sessions found to generate digest.');
                return;
            }
            // Prompt for time window
            const windowPick = await vscode.window.showQuickPick(
                [
                    { label: 'Today',       description: 'Digest of sessions from today',       value: 'today' as const },
                    { label: 'This Week',   description: 'Digest of sessions from this week',   value: 'thisWeek' as const },
                    { label: 'This Sprint', description: 'Digest of sessions from this sprint', value: 'thisSprint' as const },
                ],
                { title: 'Digest Time Window', placeHolder: 'Select a time window for the digest' }
            );
            if (!windowPick) { return; }
            // Load sidecar summaries for richer digest output
            const metaCache = sidecarStore ? await sidecarStore.load() : undefined;
            const summariesMap = new Map<string, string>();
            if (metaCache) {
                for (const [id, meta] of Object.entries(metaCache)) {
                    if (meta.summary) summariesMap.set(id, meta.summary);
                }
            }
            const result = buildDigest(sessions, windowPick.value, new Date(), summariesMap);
            const doc = await vscode.workspace.openTextDocument({ content: result.markdown, language: 'markdown' });
            await vscode.window.showTextDocument(doc);
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.shareSession', async (item?: SessionTreeItem) => {
            const sessionId = item?.summary?.id;
            if (!sessionId) {
                const picked = await vscode.window.showInputBox({ prompt: 'Enter session ID to share' });
                if (!picked?.trim()) { return; }
                const s = index.get(picked.trim());
                if (!s) { void vscode.window.showWarningMessage(`Session "${picked.trim()}" not found.`); return; }
                await doShare(s);
                return;
            }
            const session = index.get(sessionId);
            if (!session) { void vscode.window.showWarningMessage(`Session "${sessionId}" not found.`); return; }
            await doShare(session);

            async function doShare(s: Session): Promise<void> {
                const uri = await vscode.window.showSaveDialog({
                    title: 'Export Session as HTML',
                    defaultUri: vscode.Uri.file(`${s.title.replace(/[^a-zA-Z0-9_-]/g, '_')}.html`),
                    filters: { 'HTML files': ['html'] },
                });
                if (!uri) { return; }
                const meta = index.getSidecarMeta(s.id);
                await exportSessionAsHtml(s, uri.fsPath, {
                    includeAnnotations: true,
                    annotations: meta?.annotations?.map(a => ({
                        messageIndex: a.messageIndex,
                        text: (a as any).text ?? (a as any).noteText ?? '',
                        createdAt: a.createdAt,
                    })),
                });
                void vscode.window.showInformationMessage(`Session exported to ${uri.fsPath}`);
            }
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.revealInSessionsTree', async (sessionId: string) => {
            const summary = index.getAllSummaries().find(s => s.id === sessionId);
            if (!summary) { return; }
            const item = new SessionTreeItem(summary, provider.isPinned(sessionId), context.extensionUri);
            await vscode.commands.executeCommand('chatwizardSessions.focus');
            // focus:false keeps the webview focused; select:true highlights the row
            await treeView.reveal(item, { select: true, focus: false });
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand(
            'chatwizard.regenerateTitle',
            // VS Code passes (primaryItem, allSelected) when canSelectMany is true.
            async (treeItemOrSessionId?: unknown, allSelected?: unknown) => {
                const { resolveSessionTitle } = await import('./utils/titleNormalizer.js');

                // ── Multi-select path ────────────────────────────────────────
                const selectedItems = Array.isArray(allSelected) && allSelected.length > 1 ? allSelected : null;
                if (selectedItems) {
                    const sessions = (selectedItems as unknown[])
                        .map(item => {
                            if (item && 'summary' in (item as object)) {
                                return index.get((item as { summary: { id: string } }).summary.id);
                            }
                            return null;
                        })
                        .filter((s): s is Session => s !== null && s !== undefined);

                    if (sessions.length === 0) { return; }
                    await vscode.window.withProgress(
                        { location: vscode.ProgressLocation.Notification, title: `Regenerating titles for ${sessions.length} sessions…`, cancellable: false },
                        async (progress) => {
                            let done = 0;
                            for (const session of sessions) {
                                const title = await resolveSessionTitle(session, { useLmApi: true });
                                if (sidecarStore) { await sidecarStore.setTitle(session.id, title); }
                                done++;
                                progress.report({ message: `${done}/${sessions.length}`, increment: 100 / sessions.length });
                            }
                            if (sidecarStore) {
                                const cache = await sidecarStore.load();
                                index.setSidecarStore(sidecarStore, cache);
                            }
                        }
                    );
                    void vscode.window.showInformationMessage(`Updated ${sessions.length} session titles.`);
                    return;
                }

                // ── Single-session path ──────────────────────────────────────
                let sessionId: string | undefined;
                if (typeof treeItemOrSessionId === 'string') {
                    sessionId = treeItemOrSessionId;
                } else if (treeItemOrSessionId && 'summary' in (treeItemOrSessionId as object)) {
                    sessionId = (treeItemOrSessionId as { summary: { id: string } }).summary.id;
                } else if (treeItemOrSessionId && typeof (treeItemOrSessionId as { sessionId?: string }).sessionId === 'string') {
                    sessionId = (treeItemOrSessionId as { sessionId: string }).sessionId;
                }
                if (!sessionId) {
                    const picked = await vscode.window.showInputBox({ prompt: 'Enter session ID to regenerate title for' });
                    sessionId = picked?.trim();
                }
                if (!sessionId) { return; }
                const session = index.get(sessionId);
                if (!session) {
                    void vscode.window.showWarningMessage(`Session "${sessionId}" not found in index.`);
                    return;
                }
                const title = await resolveSessionTitle(session, { useLmApi: true });
                if (sidecarStore) {
                    await sidecarStore.setTitle(sessionId, title);
                    const cache = await sidecarStore.load();
                    index.setSidecarStore(sidecarStore, cache);
                }
                void vscode.window.showInformationMessage(`Title updated: "${title}"`);
            }
        )
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.regenerateAllTitles', async () => {
            const { resolveSessionTitle } = await import('./utils/titleNormalizer.js');
            // Use the tree view's sorted/filtered list so that active filters are respected.
            const summaries = provider.getSortedSummaries();
            const total = summaries.length;
            if (total === 0) {
                void vscode.window.showInformationMessage('No sessions to update.');
                return;
            }
            await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Notification, title: `Regenerating titles for ${total} sessions…`, cancellable: false },
                async (progress) => {
                    let done = 0;
                    for (const summary of summaries) {
                        const session = index.get(summary.id);
                        if (!session) { done++; continue; }
                        const title = await resolveSessionTitle(session, { useLmApi: false });
                        if (sidecarStore) {
                            await sidecarStore.setTitle(summary.id, title);
                        }
                        done++;
                        progress.report({ message: `${done}/${total}`, increment: 100 / total });
                    }
                    if (sidecarStore) {
                        const cache = await sidecarStore.load();
                        index.setSidecarStore(sidecarStore, cache);
                    }
                }
            );
            void vscode.window.showInformationMessage(`Updated ${total} session titles.`);
        })
    );

    // Regenerate titles for all sessions under a date-group header (e.g. "This Week").
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.regenerateTitlesInGroup', async (groupItem: DateGroupTreeItem) => {
            if (!groupItem?.bucketLabel) { return; }
            const { resolveSessionTitle } = await import('./utils/titleNormalizer.js');
            const summaries = provider.getSortedSummaries()
                .filter(s => getDateBucket(s.updatedAt) === groupItem.bucketLabel);
            if (summaries.length === 0) {
                void vscode.window.showInformationMessage('No sessions found in this group.');
                return;
            }
            await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Notification, title: `Regenerating titles for "${groupItem.bucketLabel}" (${summaries.length} sessions)…`, cancellable: false },
                async (progress) => {
                    let done = 0;
                    for (const summary of summaries) {
                        const session = index.get(summary.id);
                        if (!session) { done++; continue; }
                        const title = await resolveSessionTitle(session, { useLmApi: true });
                        if (sidecarStore) { await sidecarStore.setTitle(summary.id, title); }
                        done++;
                        progress.report({ message: `${done}/${summaries.length}`, increment: 100 / summaries.length });
                    }
                    if (sidecarStore) {
                        const cache = await sidecarStore.load();
                        index.setSidecarStore(sidecarStore, cache);
                    }
                }
            );
            void vscode.window.showInformationMessage(`Updated ${summaries.length} session titles in "${groupItem.bucketLabel}".`);
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.rescan', async () => {
            // A "reload the window" hint used to live here, but a reload is exactly the
            // warm start that skips the full parse — so it could not recover a session
            // file that was never cached. Restart the watcher instead: it clears the
            // index, which makes `start()` fall through to `buildInitialIndex()`.
            if (!watcher) {
                void vscode.window.showInformationMessage(
                    'Chat Wizard is still starting up — try again in a moment.'
                );
                return;
            }
            await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Notification, title: 'Chat Wizard: rescanning session files…', cancellable: false },
                async () => { await watcher?.restart(); }
            );
            void vscode.window.showInformationMessage(
                `Chat Wizard: rescan complete — ${index.size} session(s) indexed.`
            );
        })
    );

    // React to configuration changes
    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration((e) => {
            if (e.affectsConfiguration('chatwizard.enableTelemetry')) {
                const cfg = vscode.workspace.getConfiguration('chatwizard');
                telemetry.setEnabled(cfg.get<boolean>('enableTelemetry') ?? false);
            }
            if (e.affectsConfiguration('chatwizard.enableSemanticSearch')) {
                const cfg = vscode.workspace.getConfiguration('chatwizard');
                const enabled = cfg.get<boolean>('enableSemanticSearch') ?? false;
                if (enabled && !semanticIndexer) {
                    createAndInitSemanticIndexer();
                } else if (!enabled && semanticIndexer) {
                    semanticIndexer.dispose();
                    semanticIndexer = null;
                }
            }
            if (
                e.affectsConfiguration('chatwizard.semanticModelPath') ||
                e.affectsConfiguration('chatwizard.semanticModelMirror')
            ) {
                // New model source → reload it (debounced: one command may set both).
                channel.appendLine('[Chat Wizard] Semantic model source changed — restarting semantic search.');
                scheduleSemanticRestart();
            }
            if (
                e.affectsConfiguration('chatwizard.claudeProjectsPath') ||
                e.affectsConfiguration('chatwizard.copilotStoragePath') ||
                e.affectsConfiguration('chatwizard.cursorStoragePath')
            ) {
                const pathKeys = ['chatwizard.claudeProjectsPath','chatwizard.copilotStoragePath','chatwizard.cursorStoragePath'].filter(k => e.affectsConfiguration(k));
                channel.appendLine('[Chat Wizard] Data path setting changed (' + pathKeys.join(', ') + ') — re-discovering workspaces and restarting index...');
                void (async () => {
                    // Re-discover available workspaces under the new paths.
                    channel.appendLine('[Chat Wizard] Re-discovering workspaces after path change…');
                    const [copilotWs, claudeWs, cursorWs, windsurfWs] = await Promise.all([
                        withTimeout(
                            discoverCopilotWorkspacesAsync().then(list =>
                                list.map(ws => ({
                                    id: ws.workspaceId,
                                    source: 'copilot' as const,
                                    workspacePath: ws.workspacePath,
                                    storageDir: ws.storageDir,
                                }) satisfies ScopedWorkspace)
                            ),
                            15_000
                        ).catch(() => [] as ScopedWorkspace[]),
                        withTimeout(discoverClaudeWorkspacesAsync(), 15_000).catch(() => [] as ScopedWorkspace[]),
                        withTimeout(discoverCursorWorkspacesAsync(), 15_000).catch(() => [] as ScopedWorkspace[]),
                        withTimeout(discoverWindsurfWorkspacesAsync(), 15_000).catch(() => [] as ScopedWorkspace[]),
                    ]);
                    const allAvailable: ScopedWorkspace[] = [...copilotWs, ...claudeWs, ...cursorWs, ...windsurfWs];

                    // Reset to default so initDefault() re-detects from the new path.
                    scopeManager.resetToDefault();
                    await scopeManager.initDefault(allAvailable);

                    const selectedIds = scopeManager.getSelectedIds();
                    channel.appendLine(
                        `[Chat Wizard] Scope reset after path change — ${selectedIds.length} workspace(s): ${selectedIds.join(', ')}`
                    );

                    // The Commands view follows the re-detected scope as well.
                    applyLogWorkspaceScope(workspacePathsForIds(allAvailable, selectedIds));

                    if (watcher) {
                        await watcher.restart();
                        channel.appendLine('[Chat Wizard] Watcher restarted after path change.');
                    }
                })().catch(err => channel.appendLine(`[error] Path-change restart failed: ${err}`));
            }
            if (
                e.affectsConfiguration('chatwizard.oldestSessionDate') ||
                e.affectsConfiguration('chatwizard.maxSessions') ||
                e.affectsConfiguration('chatwizard.indexCursor')
            ) {
                const filterKeys = ['chatwizard.oldestSessionDate','chatwizard.maxSessions','chatwizard.indexCursor'].filter(k => e.affectsConfiguration(k));
                channel.appendLine('[Chat Wizard] Session filter setting changed (' + filterKeys.join(', ') + ') — restarting index...');
                void watcher?.restart()
                    .then(() => channel.appendLine('[Chat Wizard] Watcher restarted after filter change.'))
                    .catch(err => channel.appendLine(`[error] Filter-change restart failed: ${err}`));
            }
        })
    );

    // ------------------------------------------------------------------
    // MCP server — Phase 4 wiring
    // ------------------------------------------------------------------
    const mcpCfg = vscode.workspace.getConfiguration('chatwizard');
    await vscode.workspace.fs.createDirectory(context.globalStorageUri);
    const mcpTokenPath = vscode.Uri.joinPath(context.globalStorageUri, 'mcp-token.txt').fsPath;
    const mcpAuthManager = new McpAuthManager((msg) => channel.appendLine(msg));
    const mcpConfigHelper = new McpConfigHelper();

    // Resolve the extension version once (used by ServerInfoTool).
    const extensionVersion = context.extension.packageJSON.version as string ?? '0.0.0';

    // Date the server instance was created (uptime reference).
    const mcpServerStartTime = new Date();

    // Build tools and prompts with shared instances so prompts can deterministically
    // pre-fetch context before the model composes its answer.
    function buildMcpCapabilities() {
        const searchTool = new SearchTool(engine, index);
        const findSimilarTool = new FindSimilarTool(semanticProxy, index);
        const listRecentTool = new ListRecentTool(index);
        const getContextTool = new GetContextTool(findSimilarTool, searchTool, index);

        const tools = [
            searchTool,
            findSimilarTool,
            new GetSessionTool(index),
            new GetSessionFullTool(index),
            listRecentTool,
            getContextTool,
            new ListSourcesTool(index),
            new ServerInfoTool(index, semanticProxy, extensionVersion, mcpServerStartTime),
            new SessionsForFileTool(index),
            new SessionsForBranchTool(index),
            new SessionsForWorkItemTool(index),
        ];

        const getSessionFullTool = new GetSessionFullTool(index);
        const prompts = [
            new QueryHistoryPrompt(getContextTool, getSessionFullTool),
            new ContinueFromHistoryPrompt(listRecentTool, getContextTool, index),
            new GetPromptsPrompt(getContextTool, listRecentTool, getSessionFullTool),
        ];

        return { tools, prompts };
    }

    const mcpCapabilities = buildMcpCapabilities();

    // Register VS Code chat participant (@chatwizard) — same prompts as MCP, no server needed.
    const watcherRef = { current: watcher };
    registerChatParticipant(context, mcpCapabilities.prompts, index, watcherRef, sidecarStore, liveTracker);

    const mcpServer = new McpServer(
        {
            enabled: mcpCfg.get<boolean>('mcpServer.enabled') ?? false,
            port: mcpCfg.get<number>('mcpServer.port') ?? 6789,
            tokenPath: mcpTokenPath,
        },
        mcpCapabilities.tools,
        mcpCapabilities.prompts,
        (msg) => channel.appendLine(msg),
        () => index.size,
    );
    context.subscriptions.push({ dispose: () => void mcpServer.stop() });

    // Ensure global instructions file exists even before MCP is started manually.
    void setupGlobalCopilotInstructions(context, channel, /* silent */ true);

    // ── Status bar item ────────────────────────────────────────────────────────
    const mcpStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 50);
    context.subscriptions.push(mcpStatusBar);

    function isCopilotConnected(port: number): boolean {
        const servers = vscode.workspace.getConfiguration('github.copilot.chat')
            .get<Record<string, unknown>>('mcpServers') ?? {};
        const entry = servers['chatwizard'] as { url?: string } | undefined;
        return typeof entry?.url === 'string' && entry.url.includes(`:${port}/`);
    }

    function updateMcpStatusBar(): void {
        const cfg = vscode.workspace.getConfiguration('chatwizard');
        const enabled = cfg.get<boolean>('mcpServer.enabled') ?? false;
        if (!enabled && !mcpServer.isRunning) {
            mcpStatusBar.hide();
            return;
        }
        const port = mcpServer.isRunning ? mcpServer.port : (cfg.get<number>('mcpServer.port') ?? 6789);
        if (mcpServer.isRunning) {
            if (isCopilotConnected(port)) {
                mcpStatusBar.text = '$(broadcast) MCP';
                mcpStatusBar.tooltip = `ChatWizard MCP server running on port ${port} — Copilot connected — click to stop`;
                mcpStatusBar.command = 'chatwizard.stopMcpServer';
            } else {
                mcpStatusBar.text = '$(broadcast) MCP $(warning)';
                mcpStatusBar.tooltip = `ChatWizard MCP server running on port ${port} — click to connect GitHub Copilot`;
                mcpStatusBar.command = 'chatwizard.connectCopilot';
            }
            mcpStatusBar.backgroundColor = undefined;
        } else {
            mcpStatusBar.text = '$(broadcast) MCP';
            mcpStatusBar.tooltip = `ChatWizard MCP server is stopped — click to start`;
            mcpStatusBar.command = 'chatwizard.startMcpServer';
            mcpStatusBar.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
        }
        mcpStatusBar.show();
    }

    // ── Auto-start when enabled at activation ──────────────────────────────────
    // Only auto-start if the token file already exists (i.e. consent was given in a
    // previous session). If the token file is absent the user must run the explicit
    // "Start MCP Server" command so the first-run consent modal can be shown.
    if (mcpCfg.get<boolean>('mcpServer.enabled') ?? false) {
        void (async () => {
            const fsSync = await import('fs');
            if (!fsSync.existsSync(mcpTokenPath)) {
                channel.appendLine(
                    '[Chat Wizard] MCP auto-start skipped — no token file found. ' +
                    'Run "Chat Wizard: Start MCP Server" to initialise.'
                );
                updateMcpStatusBar(); // show the amber "stopped" indicator
                return;
            }
            try {
                await mcpServer.start();
                updateMcpStatusBar();
                // Ensure global Copilot instructions are present for plain-language prompts.
                void setupGlobalCopilotInstructions(context, channel, /* silent */ true);
            } catch (err) {
                channel.appendLine(`[Chat Wizard] MCP server auto-start failed: ${String(err)}`);
            }
        })();
    }

    // ── startMcpServer command ─────────────────────────────────────────────────
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.startMcpServer', async () => {
            if (mcpServer.isRunning) {
                void vscode.window.showInformationMessage(
                    `Chat Wizard MCP server is already running on port ${mcpServer.port}.`
                );
                return;
            }

            // First-run consent: show modal if no token file exists yet.
            const fs = await import('fs');
            const tokenExists = fs.existsSync(mcpTokenPath);
            if (!tokenExists) {
                const choice = await vscode.window.showWarningMessage(
                    'The MCP server will listen on localhost only. ' +
                    'A bearer token will be generated and stored in your VS Code extension storage. ' +
                    'Only tools you configure with this token can query your chat history. Continue?',
                    { modal: true },
                    'Enable',
                );
                if (choice !== 'Enable') { return; }
            }

            try {
                await mcpAuthManager.getOrCreateToken(mcpTokenPath);
                await mcpServer.start();
                updateMcpStatusBar();
                // Persist the enabled setting so the server auto-starts next session.
                await vscode.workspace.getConfiguration('chatwizard').update(
                    'mcpServer.enabled', true, vscode.ConfigurationTarget.Global
                );
                // Ensure global Copilot instructions are present for plain-language prompts.
                void setupGlobalCopilotInstructions(context, channel, /* silent */ true);
                const port = mcpServer.port;
                brandingBar.notify(`MCP server running on :${port}`, 'chatwizard.startMcpServer');
                void vscode.window.showInformationMessage(
                    `Chat Wizard MCP server started on port ${port}. ` +
                    `Use 'Chat Wizard: Copy MCP Config to Clipboard' to set up your AI tool.`
                );
            } catch (err) {
                void vscode.window.showErrorMessage(
                    `Chat Wizard: Failed to start MCP server — ${String(err)}`
                );
            }
        })
    );

    // ── stopMcpServer command ──────────────────────────────────────────────────
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.stopMcpServer', async () => {
            if (!mcpServer.isRunning) {
                void vscode.window.showInformationMessage('Chat Wizard MCP server is not running.');
                return;
            }
            await mcpServer.stop();
            updateMcpStatusBar();
            void vscode.window.showInformationMessage('Chat Wizard MCP server stopped.');
        })
    );

    // ── copyMcpConfig command — quick-pick flow ────────────────────────────────
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.copyMcpConfig', async () => {
            type ToolItem = vscode.QuickPickItem & { target: McpConfigTarget };
            const toolItems: ToolItem[] = [
                { label: '$(copilot) GitHub Copilot', description: 'VS Code settings.json', target: 'copilot' },
                { label: '$(comment-discussion) Claude Desktop', description: 'claude_desktop_config.json', target: 'claude' },
                { label: '$(terminal) Cursor', description: '.cursor/mcp.json', target: 'cursor' },
                { label: '$(sync) Continue', description: '.continue/mcpServers/chatwizard.json', target: 'continue' },
                { label: '$(link) Generic (URL + token)', description: 'Any MCP-aware client', target: 'generic' },
            ];

            const picked = await vscode.window.showQuickPick(toolItems, {
                title: 'Copy MCP Config — choose your AI tool',
                placeHolder: 'Select the AI tool you want to configure',
            });
            if (!picked) { return; }

            const cfg2 = vscode.workspace.getConfiguration('chatwizard');
            const port = mcpServer.isRunning
                ? mcpServer.port
                : (cfg2.get<number>('mcpServer.port') ?? 6789);

            let token: string;
            try {
                const existing = await mcpAuthManager.readToken(mcpTokenPath);
                if (!existing) {
                    void vscode.window.showErrorMessage(
                        'Chat Wizard: No MCP token found. Run "Chat Wizard: Start MCP Server" first to initialise the server and generate a token.'
                    );
                    return;
                }
                token = existing;
            } catch {
                void vscode.window.showErrorMessage(
                    'Chat Wizard: Could not read MCP token. Start the MCP server first.'
                );
                return;
            }

            const snippet = mcpConfigHelper.getConfigSnippet(picked.target, port, token);
            await vscode.env.clipboard.writeText(snippet);

            const action = await vscode.window.showInformationMessage(
                `Config copied! Paste it into your tool's MCP configuration.`,
                'Show instructions',
            );

            if (action === 'Show instructions') {
                const instructions = mcpConfigHelper.getSetupInstructions(picked.target, port);
                const doc = await vscode.workspace.openTextDocument({
                    language: 'markdown',
                    content: instructions,
                });
                await vscode.window.showTextDocument(doc, { preview: true, preserveFocus: false });
            }
        })
    );

    // ── connectCopilot command ─────────────────────────────────────────────────
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.connectCopilot', async () => {
            const port = mcpServer.isRunning
                ? mcpServer.port
                : (vscode.workspace.getConfiguration('chatwizard').get<number>('mcpServer.port') ?? 6789);

            let token: string;
            try {
                const existing = await mcpAuthManager.readToken(mcpTokenPath);
                if (!existing) {
                    void vscode.window.showErrorMessage(
                        'Chat Wizard: No MCP token found. Run "Chat Wizard: Start MCP Server" first.'
                    );
                    return;
                }
                token = existing;
            } catch {
                void vscode.window.showErrorMessage(
                    'Chat Wizard: Could not read MCP token. Start the MCP server first.'
                );
                return;
            }

            const sseUrl = `http://localhost:${port}/sse`;
            // Use the root configuration with the full dotted key to avoid the
            // "not a registered configuration" error when Copilot is not installed
            // or not loaded (e.g. Extension Development Host).
            const rootCfg = vscode.workspace.getConfiguration();
            const existing = rootCfg.get<Record<string, unknown>>('github.copilot.chat.mcpServers') ?? {};
            const updated = {
                ...existing,
                chatwizard: {
                    type: 'sse',
                    url: sseUrl,
                    headers: { Authorization: `Bearer ${token}` },
                },
            };
            try {
                await rootCfg.update('github.copilot.chat.mcpServers', updated, vscode.ConfigurationTarget.Global);
                updateMcpStatusBar();
                void vscode.window.showInformationMessage(
                    `GitHub Copilot connected to ChatWizard MCP on port ${port}. No restart needed.`
                );
            } catch {
                // The VS Code config API rejects unregistered keys (e.g. when Copilot is not
                // loaded in the Extension Development Host). Use the document editing API so
                // VS Code handles JSONC parsing (comments, trailing commas) itself — no manual
                // regex stripping that breaks on control characters inside string values.
                try {
                    const pathModule = await import('path');
                    // globalStorageUri → …/User/globalStorage/<ext-id>/  →  up 2 levels → …/User/
                    const userDir = pathModule.resolve(context.globalStorageUri.fsPath, '../../');
                    const settingsPath = pathModule.join(userDir, 'settings.json');
                    const settingsUri = vscode.Uri.file(settingsPath);

                    // Open (or create) the document so VS Code owns the JSONC parsing.
                    const doc = await vscode.workspace.openTextDocument(settingsUri).then(
                        d => d,
                        async () => {
                            // File doesn't exist yet — create it empty then open.
                            await vscode.workspace.fs.writeFile(settingsUri, Buffer.from('{}', 'utf8'));
                            return vscode.workspace.openTextDocument(settingsUri);
                        }
                    );

                    // Build a targeted JSON patch: insert/replace only the key we own.
                    const newEntry = JSON.stringify(updated, null, 2);
                    const keyLine = '"github.copilot.chat.mcpServers"';
                    const fullText = doc.getText();

                    let newText: string;
                    const keyIdx = fullText.indexOf(keyLine);
                    if (keyIdx === -1) {
                        // Key absent — inject before the closing brace of the top-level object.
                        const closeIdx = fullText.lastIndexOf('}');
                        const prefix = fullText.slice(0, closeIdx).trimEnd();
                        const comma = prefix.endsWith('{') ? '' : ',';
                        newText = prefix + comma + '\n  ' + keyLine + ': ' + newEntry + '\n}';
                    } else {
                        // Key present — replace from the key through its value.
                        // Find the matching closing brace/bracket by scanning from the colon.
                        const colonIdx = fullText.indexOf(':', keyIdx + keyLine.length);
                        let depth = 0;
                        let valueEnd = colonIdx + 1;
                        let inStr = false;
                        for (let ci = colonIdx + 1; ci < fullText.length; ci++) {
                            const ch = fullText[ci];
                            if (inStr) {
                                if (ch === '\\') { ci++; continue; }
                                if (ch === '"') { inStr = false; }
                            } else {
                                if (ch === '"') { inStr = true; }
                                else if (ch === '{' || ch === '[') { depth++; }
                                else if (ch === '}' || ch === ']') {
                                    depth--;
                                    if (depth === 0) { valueEnd = ci + 1; break; }
                                }
                            }
                        }
                        newText = fullText.slice(0, keyIdx) + keyLine + ': ' + newEntry + fullText.slice(valueEnd);
                    }

                    const edit = new vscode.WorkspaceEdit();
                    edit.replace(settingsUri, new vscode.Range(0, 0, doc.lineCount, 0), newText);
                    await vscode.workspace.applyEdit(edit);
                    await doc.save();

                    updateMcpStatusBar();
                    void vscode.window.showInformationMessage(
                        `GitHub Copilot connected to ChatWizard MCP on port ${port}. No restart needed.`
                    );
                } catch (writeErr) {
                    void vscode.window.showErrorMessage(
                        `Chat Wizard: Could not write to settings.json — ${String(writeErr)}`
                    );
                }
            }
        })
    );

    // ── rotateMcpToken command ─────────────────────────────────────────────────
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.rotateMcpToken', async () => {
            const cfg3 = vscode.workspace.getConfiguration('chatwizard');
            const rotationAllowed = cfg3.get<boolean>('mcpServer.allowTokenRotation') ?? false;

            if (!rotationAllowed) {
                void vscode.window.showWarningMessage(
                    'Token rotation is disabled. Enable the "Chat Wizard: Allow Token Rotation" setting ' +
                    '(chatwizard.mcpServer.allowTokenRotation) first, then run this command again.',
                    'Open Settings',
                ).then(action => {
                    if (action === 'Open Settings') {
                        void vscode.commands.executeCommand(
                            'workbench.action.openSettings',
                            'chatwizard.mcpServer.allowTokenRotation'
                        );
                    }
                });
                return;
            }

            const confirmed = await vscode.window.showWarningMessage(
                'Rotate the MCP bearer token?\n\n' +
                'This will immediately invalidate the current token. ' +
                'Every AI tool you have configured with the current token (Copilot, Claude, Cursor, Continue, etc.) ' +
                'will stop working until you copy the new config and update each tool manually. ' +
                'If the MCP server is currently running, it will restart automatically with the new token.',
                { modal: true },
                'Rotate Token',
            );
            if (confirmed !== 'Rotate Token') { return; }

            try {
                await mcpAuthManager.rotateToken(mcpTokenPath);

                // Restart the server so it loads the new token immediately.
                if (mcpServer.isRunning) {
                    await mcpServer.stop();
                    await mcpServer.start();
                    updateMcpStatusBar();
                }

                const copyAction = await vscode.window.showInformationMessage(
                    'MCP token rotated. Copy the new config and update every tool that was using the old token.',
                    'Copy New Config',
                );
                if (copyAction === 'Copy New Config') {
                    await vscode.commands.executeCommand('chatwizard.copyMcpConfig');
                }
            } catch (err) {
                void vscode.window.showErrorMessage(
                    `Chat Wizard: Failed to rotate MCP token — ${String(err)}`
                );
            }
        })
    );

    registerExportCommands(
        context,
        index,
        () => provider.getSortedSummaries(),
        // A folder row can come from either tree; the export walks the same store
        // the view renders, so nested folders are always part of the file.
        () => ({ user: provider.getFolderStore(), auto: provider.getAutoFolderStore() }),
        // Non-folder rows (date buckets, branch / tag / work-item groups, the
        // (uncategorized) / (unclassified) buckets) export exactly what the row
        // expands to in the view.
        (item) => provider.getSessionsUnderNode(item),
    );

    // Export sessions selected via Ctrl+Click in the tree view.
    // VS Code passes (primaryItem, allSelectedItems) when canSelectMany is true.
    context.subscriptions.push(
        vscode.commands.registerCommand(
            'chatwizard.exportFromTreeSelection',
            async (item: SessionTreeItem, allSelected: SessionTreeItem[]) => {
                const items = (allSelected && allSelected.length > 0) ? allSelected : (item ? [item] : []);
                const sessions = items
                    .map(i => index.get(i.summary.id))
                    .filter((s): s is Session => s !== null && s !== undefined);
                await performExport(sessions);
            }
        )
    );

    // ── setupGlobalInstructions command ───────────────────────────────────────
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.setupGlobalInstructions', async () => {
            await setupGlobalCopilotInstructions(context, channel);
        })
    );

    // Build the workspace scope manager (persists scope across VS Code restarts).
    const scopeManager = new WorkspaceScopeManager(context);
    _scopeManagerRef = scopeManager;

    // Register the manage-workspaces command (scope changes take effect via watcher.restart()).
    registerManageWorkspacesCommand(
        context,
        scopeManager,
        () => watcher,
        channel,
        index,
        // Keep the Commands view on the same workspaces the Sessions view shows.
        (selectedWorkspacePaths) => applyLogWorkspaceScope(selectedWorkspacePaths)
    );
    registerPaletteCommands(context);

    // ── Rename tracking commands ───────────────────────────────────────────
    // `Link Previous Location…` covers the case the automatic matcher cannot: no
    // repository fingerprint (folder never seen by Chat Wizard, or no git) and no
    // obvious name similarity. `Unlink` restores the previous view.
    if (workspaceLinker) {
        const scopedFromDiscovery = async (): Promise<ScopedWorkspace[]> => {
            const list = await discoverCopilotWorkspacesAsync().catch(() => []);
            return list.map(ws => ({
                id: ws.workspaceId,
                source: 'copilot' as const,
                workspacePath: ws.workspacePath,
                storageDir: ws.storageDir,
                missing: ws.missing,
            }));
        };
        const refreshScopeAndWatcher = async (): Promise<void> => {
            const available = await scopedFromDiscovery();
            scopeManager.setWorkspaceAliases(workspaceLinker.activeAliases());
            scopeManager.recomputeEffective(available);
            await watcher?.restart();
        };

        context.subscriptions.push(
            vscode.commands.registerCommand('chatwizard.linkPreviousLocation', async () => {
                const openFolders = scopeManager.getOpenFolderPaths();
                if (openFolders.length === 0) {
                    void vscode.window.showInformationMessage(
                        'Chat Wizard: open the folder the repository lives in before linking a previous location.'
                    );
                    return;
                }
                const available = await scopedFromDiscovery();
                const linked = new Set(workspaceLinker.activeAliases().map(a => a.oldPath.toLowerCase()));
                const knownPaths = new Set<string>();
                for (const ws of available) { knownPaths.add(ws.workspacePath); }
                for (const identity of cacheIntegration?.cacheManager.getWorkspaceIdentities() ?? []) {
                    knownPaths.add(identity.path);
                }
                const candidates = [...knownPaths]
                    .filter(p => !linked.has(p.toLowerCase()))
                    .filter(p => !openFolders.some(open => p.toLowerCase() === open))
                    .sort();
                if (candidates.length === 0) {
                    void vscode.window.showInformationMessage(
                        'Chat Wizard: no other workspace folders are known — nothing to link.'
                    );
                    return;
                }
                const picked = await vscode.window.showQuickPick(
                    candidates.map(p => ({
                        label: p,
                        description: available.some(ws => ws.workspacePath === p) ? 'has Copilot chats' : '',
                    })),
                    { placeHolder: 'Previous location of this repository (chats recorded under the old folder)' }
                );
                if (!picked) { return; }
                let target = openFolders[0];
                if (openFolders.length > 1) {
                    const folder = await vscode.window.showQuickPick(openFolders, { placeHolder: 'Link it to which open folder?' });
                    if (!folder) { return; }
                    target = folder;
                }
                workspaceLinker.link(picked.label, target);
                await refreshScopeAndWatcher();
                void vscode.window.showInformationMessage(
                    `Chat Wizard: linked "${picked.label}" — its chats are now part of this workspace.`
                );
            })
        );

        context.subscriptions.push(
            vscode.commands.registerCommand('chatwizard.unlinkPreviousLocation', async () => {
                const aliases = workspaceLinker.activeAliases();
                if (aliases.length === 0) {
                    void vscode.window.showInformationMessage('Chat Wizard: there are no linked previous locations.');
                    return;
                }
                const picked = await vscode.window.showQuickPick(
                    aliases.map(a => ({ label: a.oldPath, description: `→ ${a.newPath} (${a.status})` })),
                    { placeHolder: 'Previous location to unlink (its chats will stop being shown)' }
                );
                if (!picked) { return; }
                workspaceLinker.unlink(picked.label);
                await refreshScopeAndWatcher();
            })
        );
    }

    // Yield for webview IPC round-trips, then start the file watcher in the background.
    // activate() returns immediately so VS Code is never blocked — the tree view is already
    // registered (empty) and will populate when batchUpsert() fires the change listeners.
    await new Promise<void>(resolve => setTimeout(resolve, 200));
    void (async () => {
        channel.appendLine('[Chat Wizard] Starting workspace discovery…');
        // Discover all available workspaces to initialise the default scope.
        const [copilotWs, claudeWs, cursorWs, windsurfWs] = await Promise.all([
            withTimeout(
                discoverCopilotWorkspacesAsync().then(list =>
                    list.map(ws => ({
                        id: ws.workspaceId,
                        source: 'copilot' as const,
                        workspacePath: ws.workspacePath,
                        storageDir: ws.storageDir,
                    }) satisfies ScopedWorkspace)
                ),
                15_000
            ).catch(() => [] as ScopedWorkspace[]),
            withTimeout(discoverClaudeWorkspacesAsync(), 15_000).catch(() => [] as ScopedWorkspace[]),
            withTimeout(discoverCursorWorkspacesAsync(), 15_000).catch(() => [] as ScopedWorkspace[]),
            withTimeout(discoverWindsurfWorkspacesAsync(), 15_000).catch(() => [] as ScopedWorkspace[]),
        ]);
        const allAvailable: ScopedWorkspace[] = [...copilotWs, ...claudeWs, ...cursorWs, ...windsurfWs];
        channel.appendLine(
            `[Chat Wizard] Discovered ${allAvailable.length} workspace(s) for scope detection: ` +
            allAvailable.map(ws => `${ws.source}:${ws.id} (${ws.workspacePath})`).join(', ')
        );

        // ── Rename tracking ───────────────────────────────────────────────
        // 1. Fingerprint every folder we can still see (repo root commit + remote).
        // 2. Match previously seen folders against the open one(s).
        // 3. Adopt the confident matches (or ask, per `chatwizard.followRenames`).
        // 4. Widen the effective scope with the adopted previous locations, so the
        //    chats recorded under the old folder name are loaded/parsed again.
        const scopeRecompute = () => {
            scopeManager.setWorkspaceAliases(workspaceLinker?.activeAliases() ?? []);
            scopeManager.recomputeEffective(allAvailable);
        };
        if (workspaceLinker) {
            const openFolders = scopeManager.getOpenFolderPaths();
            const foldersToFingerprint = [
                ...openFolders,
                ...allAvailable.filter(ws => !ws.missing).map(ws => ws.workspacePath),
            ];
            try {
                workspaceLinker.refreshIdentities(foldersToFingerprint);
            } catch (err) {
                channel.appendLine(`[identity] fingerprinting failed: ${err}`);
            }
            // Renames are matched against the open folder; with no folder open there
            // is no "current location" to link to, so nothing is proposed.
            if (openFolders.length > 0) {
                try {
                    // Folders that any chat source still knows about, even when they
                    // were never fingerprinted (a rename that happened before Chat
                    // Wizard ran there leaves no identity row behind). Their chats are
                    // on disk, so they have to take part in matching — otherwise the
                    // old chats stay invisible with nothing in the log explaining why.
                    const observedPaths = allAvailable
                        .map(ws => ws.workspacePath)
                        .filter((p): p is string => typeof p === 'string' && p.trim().length > 0);
                    const candidates = workspaceLinker.candidates(openFolders, observedPaths);
                    const linkedNow = workspaceLinker.applyCandidates(
                        candidates,
                        readFollowRenamesMode(),
                        // An accepted question arrives after activation: restart the
                        // watcher so the newly linked chats are loaded right away.
                        () => {
                            scopeRecompute();
                            void watcher?.restart();
                        },
                    );
                    if (linkedNow > 0) {
                        channel.appendLine(`[identity] ${linkedNow} previous location(s) adopted automatically.`);
                    }
                } catch (err) {
                    channel.appendLine(`[identity] link matching failed: ${err}`);
                }
            }
        }

        await scopeManager.initDefault(allAvailable);
        scopeRecompute();

        // Effective ids/paths include adopted previous locations, so both the cache
        // restore and the initial parse see the chats stored under the old name.
        const selectedIds = scopeManager.getEffectiveIds();
        const openFolderPaths = scopeManager.getEffectivePaths();
        channel.appendLine(
            `[Chat Wizard] Workspace scope initialised — ${selectedIds.length} workspace(s) selected: ${selectedIds.join(', ')}`
        );

        // Keep the Commands view on the same workspaces the Sessions view shows.
        // This matters when no VS Code folder is open (the open-folder scope is
        // empty): the Commands view then follows this selection instead of
        // showing every repository in the shared event store.
        applyLogWorkspaceScope(workspacePathsForIds(allAvailable, selectedIds));

        // ── Feature 24: Try to load sessions from SQLite cache first ────────
        if (cacheIntegration) {
            const cachedCount = cacheIntegration.cacheManager.getSessionCount();
            if (cachedCount > 0) {
                channel.appendLine(`[Chat Wizard] Loading ${cachedCount} sessions from SQLite cache…`);
                // Passing the open-folder paths keeps a cache restore identical to a
                // fresh parse: path-scoped sources (Cline/Roo/Aider) and global
                // sources (Copilot agent chats) are no longer dropped just because
                // their workspace id is not a VS Code workspace hash.
                await cacheIntegration.loadIntoIndex(index, selectedIds, openFolderPaths);
                const withheld = cacheIntegration.cacheManager.skippedParseVersions;
                channel.appendLine(
                    `[Chat Wizard] Loaded ${index.size} of ${cachedCount} cached session(s) — `
                    + (withheld.length > 0
                        ? `the rest were parsed by an older build (parse version ${withheld.map((v) => v ?? 'unknown').join(', ')}) and are being re-parsed now.`
                        : 'only changed files will be re-parsed.')
                );
            } else {
                channel.appendLine('[Chat Wizard] Empty cache — will re-parse all source files.');
            }
        }

        const w = await startWatcher(index, channel, scopeManager, cacheIntegration?.cacheManager);
        watcher = w;
        watcherRef.current = w;
        context.subscriptions.push(w);

        // ── Feature: Automatic chat-history classification ─────────────────────
        // Started after the initial index pass so the first (delayed) run sees the
        // history. It re-reads its settings on every tick and on every change.
        await autoFolderStore.load();
        provider.setAutoFolderStore(autoFolderStore);
        arranger.start(readAutoClassifyConfig);

        // ── Feature 13-H: Active session tag button ───────────────────────────
        w.setLiveTracker(liveTracker);
        const activeSessionTagBtn = new ActiveSessionTagButton(liveTracker);
        context.subscriptions.push(activeSessionTagBtn);

        context.subscriptions.push(
            vscode.commands.registerCommand('chatwizard.tagActiveSession', async () => {
                const windowMs = (vscode.workspace.getConfiguration('chatwizard').get<number>('activeSessionWindowMinutes') ?? 120) * 60_000;
                const active = liveTracker.getActive(windowMs);
                const entry = active[0] ?? liveTracker.getMostRecent();
                if (!entry) {
                    void vscode.window.showInformationMessage('No active session found.');
                    return;
                }
                const input = await vscode.window.showInputBox({
                    prompt: 'Enter tag(s) for the active session, comma-separated',
                    placeHolder: 'e.g. refactor, auth, bugfix',
                });
                const tags = input?.split(',').map(t => t.trim()).filter(Boolean) ?? [];
                if (tags.length === 0) { return; }
                for (const t of tags) { await sidecarStore.addTag(entry.sessionId, t); }
                const reloadedCache = await sidecarStore.load();
                index.setSidecarStore(sidecarStore, reloadedCache);
                void vscode.window.showInformationMessage(`Tagged active session: ${tags.map(t => `"${t}"`).join(', ')}`);
            })
        );

        const copilotCount = index.getSummariesBySource('copilot').length;
        const claudeCount = index.getSummariesBySource('claude').length;
        channel.appendLine(
            `Chat Wizard activated — ${index.size} sessions indexed (${copilotCount} Copilot, ${claudeCount} Claude)`
        );
        log.info('Activation complete — %d sessions in %dms', index.size, Date.now() - startedAt);
        telemetry.record('extension.activated', { sessionCount: index.size });

        // ── Feature 18: AI summaries background job ───────────────────────────
        void runSummaryBackgroundJob(
            () => index.getAllSummaries().map(s => s.id),
            (id) => index.get(id),
            sidecarStore,
            channel,
            new SummaryGenerator(),
        );

        // ── Feature 19: Entity extraction background job ──────────────────────
        void runEntityExtractionJob(
            () => index.getAllSummaries().map(s => s.id),
            (id) => index.get(id),
            sidecarStore,
            channel,
        );

        // ── Branding status-bar item ────────────────────────────────────────────
        // ── Feature 10: File history UI ────────────────────────────────────────
        const fileHistoryStatusBar = new FileHistoryStatusBarItem(index, (count, normPath) => {
            const fileName = normPath.split(/[\\/]/).pop() ?? normPath;
            brandingBar.notify(
                `${count} session${count === 1 ? '' : 's'} touched ${fileName}`,
                'chatwizard.showFileHistory',
            );
        });
        context.subscriptions.push(fileHistoryStatusBar);

        const fileHistoryCodeLens = new FileHistoryCodeLensProvider(index);
        context.subscriptions.push(
            vscode.languages.registerCodeLensProvider({ scheme: 'file' }, fileHistoryCodeLens),
            fileHistoryCodeLens,
        );

        context.subscriptions.push(
            vscode.commands.registerCommand('chatwizard.showFileHistory', (arg?: vscode.Uri | string) => {
                const filePath = arg instanceof vscode.Uri ? arg.fsPath : arg;
                FileHistoryPanel.show(context.extensionUri, index, filePath);
            }),
        );

        // ── Chronicle integration (branch + checkpoint data for branch grouping) ──
        // 1. Optionally enable Copilot's local index so sessions.branch gets populated.
        //    Gracefully skip if the config key is not registered (e.g. Copilot not installed).
        const cwCfg = vscode.workspace.getConfiguration('chatwizard');
        if (cwCfg.get<boolean>('chronicle.enableLocalIndex', true)) {
            const currentValue = vscode.workspace.getConfiguration().get<boolean>('chat.localIndex.enabled');
            if (currentValue !== true) {
                vscode.workspace.getConfiguration().update(
                    'chat.localIndex.enabled',
                    true,
                    vscode.ConfigurationTarget.Global,
                ).then(undefined, () => {
                    // Setting may not be registered (e.g. Copilot not installed) — non-fatal.
                });
            }
        }

        // 2. Read Chronicle DBs and merge branch + checkpoint data into the index.
        const globalStorageDir = require('path').dirname(context.globalStorageUri.fsPath) as string;
        const globalChronicleDbPath = require('path').join(globalStorageDir, 'GitHub.copilot-chat', 'session-store.db') as string;

        let chronicleMergeActive = false; // prevents the debounce from firing during our own merge

        async function loadChronicleData(): Promise<void> {
            try {
                const perWorkspaceDbs = await discoverChronicleDbsAsync();
                const dbPaths = new Set<string>([
                    globalChronicleDbPath,
                    ...perWorkspaceDbs.map(d => d.dbPath),
                ]);

                const bySessionId = new Map<string, ChronicleData>();

                for (const dbPath of dbPaths) {
                    const sessions = await readChronicleSessions(dbPath);
                    for (const s of sessions) {
                        const existing = bySessionId.get(s.sessionId);
                        bySessionId.set(s.sessionId, {
                            overview:         existing?.overview         ?? null,
                            workDone:         existing?.workDone         ?? null,
                            technicalDetails: existing?.technicalDetails ?? null,
                            nextSteps:        existing?.nextSteps        ?? null,
                            createdAt:        existing?.createdAt        ?? null,
                            importantFiles:   existing?.importantFiles,
                            branch:           s.branch     ?? existing?.branch     ?? null,
                            repository:       s.repository ?? existing?.repository ?? null,
                        });
                    }
                    const checkpoints = await readChronicleCheckpoints(dbPath);
                    for (const cp of checkpoints) {
                        const existing = bySessionId.get(cp.sessionId);
                        bySessionId.set(cp.sessionId, {
                            overview:         cp.overview         ?? existing?.overview         ?? null,
                            workDone:         cp.workDone         ?? existing?.workDone         ?? null,
                            technicalDetails: cp.technicalDetails ?? existing?.technicalDetails ?? null,
                            nextSteps:        cp.nextSteps        ?? existing?.nextSteps        ?? null,
                            createdAt:        cp.createdAt        ?? existing?.createdAt        ?? null,
                            importantFiles:   cp.importantFiles   ?? existing?.importantFiles,
                            branch:           existing?.branch     ?? null,
                            repository:       existing?.repository ?? null,
                        });
                    }
                }

                chronicleMergeActive = true;
                try {
                    if (bySessionId.size > 0) {
                        index.mergeChronicleData(
                            Array.from(bySessionId.entries()).map(([sessionId, data]) => ({ sessionId, data })),
                        );
                        const withFiles = Array.from(bySessionId.values()).filter(d => d.importantFiles && d.importantFiles.length > 0).length;
                        channel.appendLine(`[Chronicle] Merged ${bySessionId.size} session(s) from Chronicle (${withFiles} with importantFiles)`);
                        brandingBar.notify(`Branch context merged for ${bySessionId.size} session${bySessionId.size === 1 ? '' : 's'}`);
                    } else {
                        channel.appendLine('[Chronicle] Connected to Chronicle DB — no checkpoints yet');
                    }
                } finally {
                    chronicleMergeActive = false;
                }
            } catch (err) {
                chronicleMergeActive = false;
                channel.appendLine(`[Chronicle] Failed to load: ${err}`);
            }
        }

        // Load on activation
        void loadChronicleData();

        // Re-read after genuinely new sessions appear (debounced 4 s).
        // Guarded by chronicleMergeActive so Chronicle's own mergeChronicleData()
        // notification doesn't trigger a redundant re-read.
        let chronicleDebounce: ReturnType<typeof setTimeout> | undefined;
        context.subscriptions.push(index.addChangeListener(() => {
            if (chronicleMergeActive) { return; }
            if (chronicleDebounce) { clearTimeout(chronicleDebounce); }
            chronicleDebounce = setTimeout(() => { void loadChronicleData(); }, 4000);
        }));

        // ── Feature 13: Tagging commands ──────────────────────────────────────
        context.subscriptions.push(
            vscode.commands.registerCommand('chatwizard.addTag', async (sessionId?: string) => {
                const id = sessionId ?? await pickSessionId(index);
                if (!id) { return; }
                const input = await vscode.window.showInputBox({ prompt: 'Enter tag(s), comma-separated', placeHolder: 'e.g. refactor, auth, bugfix' });
                const tags = input?.split(',').map(t => t.trim()).filter(Boolean) ?? [];
                if (tags.length === 0) { return; }
                for (const t of tags) { await sidecarStore.addTag(id, t); }
                const reloadedCache = await sidecarStore.load();
                index.setSidecarStore(sidecarStore, reloadedCache);
                void vscode.window.showInformationMessage(`Added: ${tags.map(t => `"${t}"`).join(', ')}`);
            }),
            vscode.commands.registerCommand('chatwizard.removeTag', async (sessionId?: string) => {
                const id = sessionId ?? await pickSessionId(index);
                if (!id) { return; }
                const existing = (await sidecarStore.get(id))?.tags ?? [];
                if (existing.length === 0) { void vscode.window.showInformationMessage('No tags to remove.'); return; }
                const tag = await vscode.window.showQuickPick(existing, { placeHolder: 'Select tag to remove' });
                if (tag) {
                    await sidecarStore.removeTag(id, tag);
                    const reloadedCache = await sidecarStore.load();
                    index.setSidecarStore(sidecarStore, reloadedCache);
                    void vscode.window.showInformationMessage(`Tag "${tag}" removed.`);
                }
            }),
            vscode.commands.registerCommand('chatwizard.addTagFromTree', async (item: SessionTreeItem) => {
                const input = await vscode.window.showInputBox({ prompt: 'Enter tag(s), comma-separated', placeHolder: 'e.g. refactor, auth, bugfix' });
                const tags = input?.split(',').map(t => t.trim()).filter(Boolean) ?? [];
                if (tags.length === 0) { return; }
                for (const t of tags) { await sidecarStore.addTag(item.summary.id, t); }
                const reloadedCache = await sidecarStore.load();
                index.setSidecarStore(sidecarStore, reloadedCache);
                void vscode.window.showInformationMessage(`Added: ${tags.map(t => `"${t}"`).join(', ')}`);
            }),
            vscode.commands.registerCommand('chatwizard.removeTagFromTree', async (item: SessionTreeItem) => {
                const existing = (await sidecarStore.get(item.summary.id))?.tags ?? [];
                if (existing.length === 0) {
                    void vscode.window.showInformationMessage('This session has no tags.');
                    return;
                }
                const picks = await vscode.window.showQuickPick(
                    existing.map(t => ({ label: t })),
                    { placeHolder: 'Select tags to remove', canPickMany: true }
                );
                if (!picks || picks.length === 0) { return; }
                for (const pick of picks) { await sidecarStore.removeTag(item.summary.id, pick.label); }
                const reloadedCache = await sidecarStore.load();
                index.setSidecarStore(sidecarStore, reloadedCache);
            }),
            vscode.commands.registerCommand('chatwizard.clearTags', async (sessionId?: string) => {
                const id = sessionId ?? await pickSessionId(index);
                if (!id) { return; }
                const existing = (await sidecarStore.get(id))?.tags ?? [];
                if (existing.length === 0) { void vscode.window.showInformationMessage('No tags to clear.'); return; }
                await sidecarStore.clearTags(id);
                const reloadedCache = await sidecarStore.load();
                index.setSidecarStore(sidecarStore, reloadedCache);
                void vscode.window.showInformationMessage(`Cleared ${existing.length} tag${existing.length === 1 ? '' : 's'} from session.`);
            }),
            vscode.commands.registerCommand('chatwizard.clearTagsFromGroup', async (item: DateGroupTreeItem | ContextGroupTreeItem | FolderGroupTreeItem) => {
                const all = provider.getSortedSummaries();
                let ids: string[] = [];
                if (item instanceof DateGroupTreeItem) {
                    ids = all.filter(s => getDateBucket(s.updatedAt) === item.bucketLabel).map(s => s.id);
                } else if (item instanceof ContextGroupTreeItem) {
                    const pattern = vscode.workspace.getConfiguration('chatwizard').get<string>('workItemPattern', '');
                    ids = all.filter(s => {
                        if (item.groupMode === 'branch') {
                            const session = index.get(s.id);
                            if (!session) { return false; }
                            return branchGroupKey(session) === item.groupKey;
                        } else if (item.groupMode === 'tag') {
                            const tags = (index.getSidecarMeta(s.id)?.tags) ?? [];
                            return tags.length === 0 ? item.groupKey === '(untagged)' : tags.includes(item.groupKey);
                        } else {
                            const session = index.get(s.id);
                            if (!session) { return false; }
                            const keys = extractWorkItemsFromSession(session.title, session.messages, pattern || undefined);
                            return keys.length === 0 ? item.groupKey === '(no work item)' : keys.includes(item.groupKey);
                        }
                    }).map(s => s.id);
                } else if (item instanceof FolderGroupTreeItem) {
                    const folderStore = item.origin === 'auto'
                        ? provider.getAutoFolderStore()
                        : provider.getFolderStore();
                    const folders = folderStore?.getCached();
                    if (folders) {
                        const collect = (folderId: string, visited: Set<string>): string[] => {
                            if (visited.has(folderId)) { return []; }
                            visited.add(folderId);
                            const f = folders.get(folderId);
                            if (!f) { return []; }
                            const result = [...f.sessionIds];
                            for (const childId of f.childFolderIds) {
                                result.push(...collect(childId, visited));
                            }
                            return result;
                        };
                        ids = collect(item.folder.id, new Set());
                    } else {
                        ids = [...item.folder.sessionIds];
                    }
                }
                if (ids.length === 0) { void vscode.window.showInformationMessage('No sessions found in this group.'); return; }
                const tagged = ids.filter(id => (index.getSidecarMeta(id)?.tags ?? []).length > 0);
                if (tagged.length === 0) { void vscode.window.showInformationMessage('No tags to clear in this group.'); return; }
                for (const id of tagged) { await sidecarStore.clearTags(id); }
                const reloadedCache = await sidecarStore.load();
                index.setSidecarStore(sidecarStore, reloadedCache);
                void vscode.window.showInformationMessage(`Cleared tags from ${tagged.length} session${tagged.length === 1 ? '' : 's'} in "${item.label}".`);
            }),
        );

        // ── Feature 18-E: Regenerate summary command ──────────────────────────
        context.subscriptions.push(
            vscode.commands.registerCommand('chatwizard.regenerateSummary', async (item: SessionTreeItem) => {
                const id = item?.summary?.id;
                if (!id) { return; }
                await sidecarStore.patch(id, { summary: undefined });
                const session = index.get(id);
                if (!session) { return; }
                void vscode.window.showInformationMessage('Regenerating summary…');
                const generator = new SummaryGenerator();
                const newSummary = await generator.generate(session);
                await sidecarStore.patch(id, { summary: newSummary });
                const reloadedCache = await sidecarStore.load();
                index.setSidecarStore(sidecarStore, reloadedCache);
                provider.refresh();
            }),
        );

        // ── Feature 20-D: Analyze Selected Prompt command (disabled for 1.5.0 — testing deferred to P3) ──
        // context.subscriptions.push(
        //     vscode.commands.registerCommand('chatwizard.analyzeSelectedPrompt', async () => {
        //         const editor = vscode.window.activeTextEditor;
        //         const selection = editor?.selection;
        //         const text = editor?.document.getText(selection);
        //         if (!text?.trim()) {
        //             void vscode.window.showInformationMessage('Select some text first to analyze as a prompt.');
        //             return;
        //         }
        //         const analyzer = new PromptAnalyzer();
        //         const analysis = await analyzer.analyze(text);
        //         const detail = [
        //             `Tokens: ~${analysis.tokenCount.toLocaleString()}`,
        //             analysis.costEstimates.length > 0
        //                 ? `Est. cost: ${analysis.costEstimates.map(c => `${c.model}: $${c.estimate.totalUsd.toFixed(4)}`).join(' | ')}`
        //                 : '',
        //             analysis.verbosityFlags.length > 0
        //                 ? `Flags: ${analysis.verbosityFlags.map(f => f.description).join('; ')}`
        //                 : 'No verbosity issues.',
        //         ].filter(Boolean).join('\n');
        //         const choice = await vscode.window.showInformationMessage(analysis.summary, 'View Details');
        //         if (choice === 'View Details') {
        //             const panel = vscode.window.createWebviewPanel(
        //                 'chatwizard.promptAnalysis',
        //                 'Prompt Analysis',
        //                 vscode.ViewColumn.Beside,
        //                 {},
        //             );
        //             panel.webview.html = `<!DOCTYPE html><html><body><pre style="font-family:monospace;padding:16px;">${detail.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}</pre></body></html>`;
        //         }
        //     }),
        // );

        // ── Feature 22: Export commands ───────────────────────────────────────
        context.subscriptions.push(
            vscode.commands.registerCommand('chatwizard.exportToObsidian', async () => {
                const uri = await vscode.window.showOpenDialog({
                    canSelectFolders: true, canSelectFiles: false, openLabel: 'Select Obsidian vault folder',
                });
                if (!uri?.[0]) { return; }
                const sessions = index.getAllSummaries().map(s => index.get(s.id)).filter((s): s is Session => s !== null && s !== undefined);
                const exporter = new ObsidianExporter();
                const result = await exporter.export(sessions, { targetDir: uri[0].fsPath, overwrite: false }, async (id) => {
                    return await sidecarStore.get(id) ?? undefined;
                });
                void vscode.window.showInformationMessage(`Obsidian export: ${result.written} written, ${result.skipped} skipped, ${result.errors.length} errors.`);
            }),
            vscode.commands.registerCommand('chatwizard.exportToNotion', async () => {
                const secretStorage = context.secrets;
                let apiKey = await secretStorage.get('chatwizard.notionApiKey');
                if (!apiKey) {
                    apiKey = await vscode.window.showInputBox({
                        prompt: 'Enter your Notion integration API key (stored in VS Code SecretStorage)',
                        password: true,
                    });
                    if (!apiKey) { return; }
                    await secretStorage.store('chatwizard.notionApiKey', apiKey);
                }
                const databaseId = await vscode.window.showInputBox({ prompt: 'Enter Notion database ID' });
                if (!databaseId) { return; }
                const sessions = index.getAllSummaries().map(s => index.get(s.id)).filter((s): s is Session => s !== null && s !== undefined);
                const exporter = new NotionExporter();
                void vscode.window.showInformationMessage(`Exporting ${sessions.length} sessions to Notion…`);
                const result = await exporter.export(sessions, { databaseId, apiKey });
                void vscode.window.showInformationMessage(`Notion export: ${result.written} written, ${result.errors.length} errors.`);
            }),
            vscode.commands.registerCommand('chatwizard.forgetNotionApiKey', async () => {
                await context.secrets.delete('chatwizard.notionApiKey');
                void vscode.window.showInformationMessage('Notion API key removed from SecretStorage.');
            }),
        );

        // ── Feature 12: Archive stats command ─────────────────────────────────
        context.subscriptions.push(
            vscode.commands.registerCommand('chatwizard.showArchiveStats', async () => {
                const stats = await archive.stats();
                void vscode.window.showInformationMessage(
                    `Archive: ${stats.totalSessions} session(s), ${(stats.totalBytes / 1024).toFixed(1)} KB` +
                    (stats.oldestDate ? `, oldest: ${stats.oldestDate.slice(0, 10)}` : '')
                );
            }),
        );

        // ── User Survey Prompt ─────────────────────────────────────────────────
        // Show a one-time-per-day notification to fill in the user survey,
        // 30 minutes after extension activation.
        context.subscriptions.push(startUserSurveyPrompt(context));
        context.subscriptions.push(
            vscode.commands.registerCommand('chatwizard.showSurvey', () => {
                showSurveyPromptManually(context);
            }),
        );

        // ── Feature 44: REST API Server ───────────────────────────────────────
        const restCfg = vscode.workspace.getConfiguration('chatwizard');
        const restApiEnabled = restCfg.get<boolean>('restApi.enabled', false);
        let restApiServer: RestApiServer | undefined;
        if (restApiEnabled) {
            const restApiPort = restCfg.get<number>('restApi.port', 6790);
            const restApiDocs = restCfg.get<boolean>('restApi.enableDocs', true);
            restApiServer = new RestApiServer(
                {
                    enabled: true,
                    port: restApiPort,
                    tokenPath: mcpTokenPath,
                    enableApiDocs: restApiDocs,
                },
                index,
                extensionVersion,
                (msg) => channel.appendLine(msg),
            );
            void restApiServer.start().catch((err: unknown) => {
                channel.appendLine(`[Chat Wizard] REST API server failed to start: ${String(err)}`);
            });
            context.subscriptions.push({ dispose: () => void restApiServer?.stop() });
            channel.appendLine(`[Chat Wizard] REST API server configured on port ${restApiPort}`);
        }

        // ── Feature 27: Cloud Sync (opt-in) ───────────────────────────────────
        const cloudCfg = vscode.workspace.getConfiguration('chatwizard');
        const cloudSyncEnabled = cloudCfg.get<boolean>('cloudSync.enabled', false);
        let cloudSync: CloudSyncManager | undefined;
        if (cloudSyncEnabled && cacheIntegration) {
            const cloudSyncType = cloudCfg.get<string>('cloudSync.type', 'gist');
            cloudSync = new CloudSyncManager(
                index,
                context.globalStorageUri.fsPath,
                cloudSyncType,
                (msg) => channel.appendLine(msg),
            );
            void cloudSync.initialize(cacheIntegration.dbPath).catch((err: unknown) => {
                channel.appendLine(`[Chat Wizard] Cloud sync init failed: ${String(err)}`);
            });
            context.subscriptions.push({ dispose: () => cloudSync?.dispose() });
            channel.appendLine(`[Chat Wizard] Cloud sync (${cloudSyncType}) initialised.`);
        }
    })().catch(err => {
        channel.appendLine(`[error] Watcher init failed: ${err}`);
        // Fire an empty batch to clear the loading spinner in the tree view.
        index.batchUpsert([]);
    });
}

export function deactivate(): void {
    watcher?.dispose();
    watcher = undefined;
}

function capitalise(s: string): string {
    return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * Returns a promise that resolves with the given promise's value, or rejects
 * with a TimeoutError after `ms` milliseconds — whichever comes first.
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms`)), ms);
        promise.then(
            (v) => { clearTimeout(timer); resolve(v); },
            (e) => { clearTimeout(timer); reject(e); },
        );
    });
}

/** Quick-pick helper for tag/session commands that need a session ID. */
async function pickSessionId(index: SessionIndex): Promise<string | undefined> {
    const summaries = index.getAllSummaries().slice(0, 50);
    const pick = await vscode.window.showQuickPick(
        summaries.map(s => ({ label: s.title, description: s.id, id: s.id })),
        { placeHolder: 'Select a session' },
    );
    return pick?.id;
}

/**
 * Writes a user-level ChatWizard instructions file to `~/.copilot/instructions`
 * so it is automatically applied across all workspaces.
 *
 * @param silent  When true, suppresses success/info UI popups.
 */
async function setupGlobalCopilotInstructions(
    context: vscode.ExtensionContext,
    channel: vscode.OutputChannel,
    silent = false,
): Promise<void> {
    void context; // Reserved for future migration/version tracking in globalState.

    const homeDir = process.env.USERPROFILE ?? process.env.HOME;
    if (!homeDir) {
        void vscode.window.showErrorMessage('Chat Wizard: Could not locate your home directory to set up global instructions.');
        return;
    }

    const instructionsDirUri = vscode.Uri.joinPath(vscode.Uri.file(homeDir), '.copilot', 'instructions');
    const instructionsUri = vscode.Uri.joinPath(instructionsDirUri, 'chatwizard-global.instructions.md');
    const instructionsPath = instructionsUri.fsPath;

    const instructionsContent = [
        '---',
        'name: ChatWizard Global Context Retrieval',
        'description: Always use ChatWizard MCP tools to retrieve prior decisions and debugging history.',
        'applyTo: "**"',
        '---',
        '',
        '# Copilot instructions for ChatWizard context retrieval',
        '',
        '## Context retrieval via ChatWizard MCP',
        '',
        'A ChatWizard MCP server is running with access to your full AI chat history across all projects.',
        'Use it before answering. These rules apply to every response:',
        '',
        '**On every architecture, design, or implementation question:**',
        'Call `chatwizard_get_context` with the core topic before answering.',
        'Each result includes a Passage — the most relevant excerpt from that session.',
        'Use the session Title and Passage to judge whether the session is relevant to the topic.',
        'Vouch for EVERY session whose Title or Passage contains the topic — reference it by its exact Title as shown in the [Session: ...] header.',
        'Reference each confirmed match: "Based on a session on [date and time], you decided..."',
        'Do NOT vouch for sessions whose Title and Passage do not mention the topic.',
        'Do NOT invent session names from text within a passage.',
        '',
        '**On every error message or debugging question:**',
        'Call `chatwizard_search` with the exact error string or a short keyword form of it.',
        'Each result includes a Passage — the most relevant excerpt from that session.',
        'Vouch for EVERY session whose Title or Passage mentions the error or topic.',
        'Reference each confirmed match: "You solved a similar issue on [date and time] - here is what worked:"',
        'Do NOT vouch for sessions whose Title and Passage do not mention the topic.',
        'Do NOT invent session names from text within a passage.',
        '',
        '**At the start of a new working session (when asked what to work on or how to continue):**',
        'Call `chatwizard_list_recent` with limit 5, then `chatwizard_get_session` on the most relevant result.',
        'Open with: "Your last session on this project was [date and time] - you were..." then summarise where the work stands and what the open question was.',
        '',
        '**CRITICAL — vouching rules:**',
        '- Always vouch using the exact session Title from the [Session: ...] header in the tool output.',
        '- Never derive a session name from text inside a Passage — that is message content, not a session title.',
        '- Sessions whose Title and Passage do not mention the topic must be omitted entirely.',
        '',
        '**Never say** "I do not have access to your previous conversations." You do - use the tools above.',
    ].join('\n');

    let alreadyConfigured = false;
    try {
        const existingBytes = await vscode.workspace.fs.readFile(instructionsUri);
        const existingContent = Buffer.from(existingBytes).toString('utf8');
        alreadyConfigured = existingContent === instructionsContent;
    } catch {
        alreadyConfigured = false;
    }

    if (alreadyConfigured) {
        channel.appendLine(`[Chat Wizard] Global instructions already present: ${instructionsPath}`);
        if (!silent) {
            void vscode.window.showInformationMessage('Chat Wizard: Global Copilot instructions are already set up.');
        }
        return;
    }

    try {
        await vscode.workspace.fs.createDirectory(instructionsDirUri);
        await vscode.workspace.fs.writeFile(instructionsUri, Buffer.from(instructionsContent, 'utf8'));
        channel.appendLine(`[Chat Wizard] Global instructions created: ${instructionsPath}`);

        const instructionLocations = vscode.workspace.getConfiguration().get<Record<string, boolean>>('chat.instructionsFilesLocations');
        if (instructionLocations && instructionLocations['~/.copilot/instructions'] === false) {
            if (!silent) {
                void vscode.window.showWarningMessage(
                    'Chat Wizard: ~/.copilot/instructions is disabled in chat.instructionsFilesLocations. Enable it so global instructions are applied.',
                    'Open Setting',
                ).then(choice => {
                    if (choice === 'Open Setting') {
                        void vscode.commands.executeCommand('workbench.action.openSettings', 'chat.instructionsFilesLocations');
                    }
                });
            }
        } else {
            if (!silent) {
                void vscode.window.showInformationMessage(
                    'Chat Wizard: Global Copilot instructions set up via ~/.copilot/instructions.',
                    'Open Instructions',
                ).then(choice => {
                    if (choice === 'Open Instructions') {
                        void vscode.window.showTextDocument(instructionsUri);
                    }
                });
            }
        }
    } catch (err) {
        channel.appendLine(`[Chat Wizard] Failed to write global instructions file: ${String(err)}`);
        void vscode.window.showErrorMessage(`Chat Wizard: Could not write global instructions file - ${String(err)}`);
    }
}

// ── Extension update notifier ─────────────────────────────────────────────────

const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000; // 1 day
const EXTENSION_MARKETPLACE_ID = 'Veverke.chatwizard';

/**
 * Checks the VS Code Marketplace for a newer version of this extension.
 * Rate-limited to once per day using globalState. Errors are suppressed silently.
 */
async function checkForExtensionUpdate(
    context: vscode.ExtensionContext,
    channel: vscode.OutputChannel,
): Promise<void> {
    const now = Date.now();
    const lastCheck = context.globalState.get<number>('lastUpdateCheckMs', 0);
    if (now - lastCheck < UPDATE_CHECK_INTERVAL_MS) { return; }

    // Record the check time upfront so a network failure doesn't cause a retry
    // on every subsequent activation within the same day.
    await context.globalState.update('lastUpdateCheckMs', now);

    try {
        const latestVersion = await fetchLatestMarketplaceVersion(EXTENSION_MARKETPLACE_ID);
        if (!latestVersion) { return; }

        const installed = (context.extension.packageJSON.version as string) || '0.0.0';
        if (!isNewerVersion(latestVersion, installed)) { return; }

        channel.appendLine(`[Chat Wizard] Update available: v${latestVersion} (installed: v${installed})`);

        const action = await vscode.window.showInformationMessage(
            `Chat Wizard v${latestVersion} is available (you have v${installed}).`,
            'Open Marketplace',
            'Dismiss',
        );
        if (action === 'Open Marketplace') {
            void vscode.env.openExternal(
                vscode.Uri.parse(`https://marketplace.visualstudio.com/items?itemName=${EXTENSION_MARKETPLACE_ID}`)
            );
        }
    } catch (err) {
        // Never surface network or parse errors to the user
        channel.appendLine(`[Chat Wizard] Update check failed: ${String(err)}`);
    }
}

/** Queries the VS Code Marketplace REST API and returns the latest published version string. */
async function fetchLatestMarketplaceVersion(extensionId: string): Promise<string | undefined> {
    const https = await import('https');
    const body = JSON.stringify({
        filters: [{ criteria: [{ filterType: 7, value: extensionId }] }],
        flags: 512,
    });

    return new Promise<string | undefined>((resolve) => {
        const req = https.request(
            {
                hostname: 'marketplace.visualstudio.com',
                path: '/_apis/public/gallery/extensionquery',
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Accept': 'application/json;api-version=3.0-preview.1',
                    'User-Agent': 'vscode-chatwizard-update-check',
                    'Content-Length': Buffer.byteLength(body),
                },
            },
            (res) => {
                let data = '';
                res.on('data', (chunk: string) => { data += chunk; });
                res.on('end', () => {
                    try {
                        const json = JSON.parse(data) as {
                            results?: Array<{
                                extensions?: Array<{
                                    versions?: Array<{ version: string }>;
                                }>;
                            }>;
                        };
                        const version = json.results?.[0]?.extensions?.[0]?.versions?.[0]?.version;
                        resolve(typeof version === 'string' ? version : undefined);
                    } catch {
                        resolve(undefined);
                    }
                });
            }
        );
        req.on('error', () => resolve(undefined));
        req.setTimeout(8000, () => { req.destroy(); resolve(undefined); });
        req.write(body);
        req.end();
    });
}


