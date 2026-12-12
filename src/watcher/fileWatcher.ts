import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { SessionIndex } from '../index/sessionIndex';
import { parseCopilotSession } from '../parsers/copilot';
import {
    parseCopilotAgentSession,
    readCopilotAgentSourceTitle,
    readCopilotAgentWorkspaceMeta,
} from '../parsers/copilotAgent';
import {
    getCopilotAgentHostDbPaths,
    primeCopilotAgentHostTitlesAsync,
} from '../readers/copilotAgentHostDb';
import {
    parseClaudeSession,
    DEFAULT_MAX_LINE_CHARS,
    ClaudeParseResult,
} from '../parsers/claude';
import type { JsonlTailState } from '../parsers/jsonlRead';
import {
    discoverCopilotWorkspaces,
    discoverCopilotWorkspacesAsync,
    listSessionFiles,
    listSessionFilesAsync,
    getWorkspaceStorageRoots,
    discoverCopilotAgentSessionsAsync,
    getCopilotAgentSessionStateRoot,
} from '../readers/copilotWorkspace';
import { Session, SessionSource } from '../types/index';
import { resolveClaudeProjectsPath, resolveClineStoragePath, resolveRooCodeStoragePath, resolveCursorStoragePath, resolveWindsurfStoragePath, resolveAntigravityBrainPath } from './configPaths';
import { WorkspaceScopeManager } from './workspaceScope';
import { filterSessionsByWorkspaceScope, isPathInScope, isSessionInScope } from './sessionScopeFilter';
import { getSharedChannel } from '../utils/logger';
import { parseProblemLogLines } from '../logs/parseProblems';
import {
    discoverClineTasksAsync,
    discoverRooCodeTasksAsync,
    discoverClineV4SessionsAsync,
    getClineV4SessionsRoot,
} from '../readers/clineWorkspace';
import { parseClineTask, parseClineV4Session } from '../parsers/cline';
import { isIndexableSession } from '../parsers/sessionAcceptance';
import { discoverCursorWorkspacesAsync, getCursorGlobalDbPath } from '../readers/cursorWorkspace';
import { parseCursorWorkspace, parseCursorGlobalDb } from '../parsers/cursor';
import { discoverWindsurfWorkspacesAsync } from '../readers/windsurfWorkspace';
import { parseWindsurfWorkspace } from '../parsers/windsurf';
import { discoverAiderHistoryFilesAsync } from '../readers/aiderWorkspace';
import { parseAiderHistory } from '../parsers/aider';
import { discoverAntigravityConversationsAsync } from '../readers/antigravityWorkspace';
import { parseAntigravityConversation, parseAntigravityJsonConversation } from '../parsers/antigravity';
import { discoverAntigravityJsonConversationsAsync, getAntigravityConversationsRoot } from '../readers/antigravityWorkspace';
import { discoverChronicleDbsAsync } from '../readers/chronicleWorkspace';
import { readChronicleCheckpoints, readChronicleSessions } from '../parsers/chronicle';
import { ChronicleData, GitContext } from '../types/index';
import { discoverContinueSessionFilesAsync } from '../readers/continueWorkspace';
import { parseContinueSession } from '../parsers/continueDev';
import { discoverAmazonQSessionFilesAsync } from '../readers/amazonQWorkspace';
import { LiveSessionTracker } from '../utils/liveSessionTracker';
import { parseAmazonQSession } from '../parsers/amazonQ';
import { discoverGeminiCodeAssistSessionFilesAsync } from '../readers/geminiCodeAssistWorkspace';
import { parseGeminiCodeAssistSession } from '../parsers/geminiCodeAssist';
import { discoverTabnineConversationsAsync } from '../readers/tabnineWorkspace';
import { parseTabnineConversation } from '../parsers/tabnine';
import type { ICacheManager } from '../cache/cacheManager';
import { GitContextCache } from '../utils/gitContextReader';

export class ChatWizardWatcher implements vscode.Disposable {
    private disposables: vscode.Disposable[] = [];
    private index: SessionIndex;
    private channel: vscode.OutputChannel;
    private scopeManager: WorkspaceScopeManager;
    /** Native Node.js fs.watch handles — faster than VS Code's external-path watcher. */
    private _nodeWatchers: fs.FSWatcher[] = [];
    /** Per-file debounce timers for native watcher events. */
    private _nodeDebounceMap = new Map<string, ReturnType<typeof setTimeout>>();
    /** Debounce timer for agent-host database (chat title) changes. */
    private _agentHostDbTimer: ReturnType<typeof setTimeout> | undefined;
    /** Fingerprints of already-logged parse warnings — suppresses duplicate noise from live updates. */
    private _loggedParseWarnings = new Set<string>();
    /**
     * Fingerprints of already-reported out-of-scope sessions — suppresses the
     * identical `[live] skipped out-of-scope …` line that every write to a live
     * chat of *another* workspace would otherwise re-emit.
     *
     * The machine-global stores (Cline 4.x `~/.cline/data/sessions`, Copilot
     * agent-host `~/.copilot/session-state`) are written while a chat runs — one
     * append per agent turn — and every VS Code window watches them, so a single
     * running out-of-scope chat produced thousands of identical log lines. The
     * skip itself still happens on every event (the session must be kept out of
     * the index); only the log line is reported once per session and scope.
     * Cleared on `dispose()` so a scope change reports the situation again.
     */
    private _loggedOutOfScope = new Set<string>();
    /** Optional live session tracker — fed by every live (non-batch) upsert. */
    private _liveTracker: LiveSessionTracker | undefined;
    /** Feature 24: Optional cache manager for incremental parsing. */
    private _cacheManager: ICacheManager | undefined;
    /** Feature 25: Cached git context reader — avoids repeated subprocess calls. */
    private _gitContextCache: GitContextCache;
    /**
     * Warm-start reconciliation: session files already represented in the index.
     * While non-null, collectors skip these files, so only never-parsed files are
     * read. Set for the duration of `reconcileMissingSessionsAsync()`.
     */
    private _skipKnownFiles: Set<string> | null = null;
    /** Guards against two concurrent reconciliation passes (restart while running). */
    private _reconciling = false;
    /**
     * Where the last parse of each append-only transcript stopped (audit HP‑5).
     *
     * A live chat *appends* to its JSONL on every turn; re-reading and re-parsing
     * the whole file each time is what made the extension slower the longer a
     * chat ran. Holding the previous parse lets the next one read only the bytes
     * that were added — see `parseClaudeSession(…, resume)`.
     *
     * Bounded on purpose (the HP‑2 rule: nothing that can be re-parsed should be
     * retained without a cap). Only transcripts that are being appended to stay
     * here; anything else is evicted oldest-first.
     */
    private readonly _jsonlAnchors = new Map<string, { result: ClaudeParseResult; state: JsonlTailState }>();
    /** How many live append-only transcripts keep a resume anchor (LRU). */
    private static readonly MAX_JSONL_ANCHORS = 8;

    constructor(index: SessionIndex, channel: vscode.OutputChannel, scopeManager: WorkspaceScopeManager) {
        this.index = index;
        this.channel = channel;
        this.scopeManager = scopeManager;
        this._gitContextCache = new GitContextCache(5 * 60_000);
    }

    // SEC-6: Symlink traversal guards — ensure resolved path stays within base directory.

    /**
     * Returns true if `filePath`, after resolving all symlinks, is contained within
     * `resolvedBase`. Prevents symlink-based path traversal to files outside the
     * expected session directories.
     */
    private static _isSafeFilePath(resolvedBase: string, filePath: string): boolean {
        try {
            const realPath = fs.realpathSync(filePath);
            return realPath.startsWith(resolvedBase + path.sep) || realPath === resolvedBase;
        } catch {
            return false; // Cannot resolve → skip
        }
    }

    private static async _isSafeFilePathAsync(resolvedBase: string, filePath: string): Promise<boolean> {
        try {
            const realPath = await fs.promises.realpath(filePath);
            return realPath.startsWith(resolvedBase + path.sep) || realPath === resolvedBase;
        } catch {
            return false;
        }
    }

    async start(): Promise<void> {
        const cfg = vscode.workspace.getConfiguration('chatwizard');
        // SEC-10: per-source enable/disable settings
        const enabled       = cfg.get<boolean>('enabled', true);
        const indexClaude   = cfg.get<boolean>('indexClaude', true);
        const indexCopilot   = cfg.get<boolean>('indexCopilot', true);
        const indexChronicle = cfg.get<boolean>('indexChronicle', true);
        const indexCline    = cfg.get<boolean>('indexCline', true);
        const indexRooCode  = cfg.get<boolean>('indexRooCode', true);
        const indexCursor   = cfg.get<boolean>('indexCursor', true);
        const indexWindsurf = cfg.get<boolean>('indexWindsurf', true);
        const indexAider    = cfg.get<boolean>('indexAider', true);
        const indexAntigravity = cfg.get<boolean>('indexAntigravity', true);
        const indexContinue  = cfg.get<boolean>('indexContinue', true);
        const indexAmazonQ   = cfg.get<boolean>('indexAmazonQ', true);
        const indexGemini    = cfg.get<boolean>('indexGeminiCodeAssist', true);
        const indexTabnine   = cfg.get<boolean>('indexTabnine', true);

        if (!enabled) {
            this.channel.appendLine('[Chat Wizard] Extension disabled via chatwizard.enabled setting — skipping indexing and file watching.');
            // Fire an empty batch so tree providers clear their _loading state and show empty-state UI.
            this.index.batchUpsert([]);
            return;
        }

        // ── Cache-accelerated startup ─────────────────────────────────────
        // If the index already has sessions (loaded from SQLite cache by
        // extension.ts before calling start()), skip full re-parsing and only
        // register file watchers. New/changed files will be indexed as they
        // arrive. This cuts startup from minutes to <1 second.
        const indexAlreadyPopulated = this.index.size > 0;
        if (indexAlreadyPopulated) {
            this.channel.appendLine(`[Chat Wizard] Index already has ${this.index.size} sessions from cache — skipping full re-parse.`);
            // The SQLite cache stores neither `chronicleData` nor `gitContext`, so a
            // warm start would otherwise leave **Group by Branch** empty of real
            // branches ("[no branch recorded]") until files change on disk.
            // Chronicle first — a Copilot chat has an authoritative branch there and
            // must not be given a reflog guess — then the git backfill.
            void (async () => {
                // Titles first: a chat renamed in its own extension rewrites only a
                // metadata sidecar, which no cache entry and no transcript watcher
                // ever notices (see `refreshSessionTitlesAsync`). Running it before
                // the Chronicle/git backfills means a re-parsed session still gets
                // its branch and checkpoint data attached.
                await this.refreshSessionTitlesAsync();
                if (indexCopilot && indexChronicle) { await this.mergeChronicleDataAsync(); }
                await this.backfillGitContextAsync();
                // A warm start skips `buildInitialIndex()`, so a session file that was
                // never cached (created while its workspace was out of scope, or older
                // than the cache) would stay invisible forever: no watcher event fires
                // for an existing file. Reconcile disk against the index afterwards.
                await this.reconcileMissingSessionsAsync();
            })();
        } else {
            this.channel.appendLine(
                '[Chat Wizard] No restorable cache (empty, or written by an older parser) — performing full re-parse of source files.'
            );
            await this.buildInitialIndex(indexClaude, indexCopilot, indexCline, indexRooCode, indexCursor, indexWindsurf, indexAider, indexAntigravity, indexChronicle, indexContinue, indexAmazonQ, indexGemini, indexTabnine);
            // Nothing to stamp here: every session the scan parses is written
            // with `sessions.parse_version = CACHE_SCHEMA_VERSION`, so the next
            // start restores it — while a chat this scan could not reach keeps
            // its older stamp and is re-parsed on that later start (see
            // `CacheManager.loadAll`). An interrupted scan therefore cannot
            // vouch for chats it never read.
        }

        if (indexClaude) {
            // Watch Claude sessions
            const claudeBaseDir = resolveClaudeProjectsPath();
            const claudePattern = new vscode.RelativePattern(
                vscode.Uri.file(claudeBaseDir),
                '**/*.jsonl'
            );
            const claudeWatcher = vscode.workspace.createFileSystemWatcher(claudePattern);

            claudeWatcher.onDidCreate((uri) => this.onFileChanged(uri, 'claude'));
            claudeWatcher.onDidChange((uri) => this.onFileChanged(uri, 'claude'));
            claudeWatcher.onDidDelete((uri) => {
                const sessionId = path.basename(uri.fsPath, '.jsonl');
                this.index.remove(sessionId);
                // Drop the resume anchor too: the file is gone, so there is nothing
                // to append to (and the anchor would pin its body in memory).
                this._jsonlAnchors.delete(uri.fsPath);
                this.channel.appendLine(`[live] removed session ${sessionId}`);
            });

            this.disposables.push(claudeWatcher);

            // Supplemental native watcher: fires within ~300 ms (VS Code watcher can poll at 5-10 s)
            // Claude sessions are two levels deep: <projects>/<hash>/*.jsonl — watch each subdirectory.
            // Cap at 50 most-recently-modified project directories to avoid excessive file handles.
            try {
                const entries = fs.readdirSync(claudeBaseDir, { withFileTypes: true })
                    .filter(e => e.isDirectory());
                const capped = entries.length > 50
                    ? entries
                        .map(e => ({ e, mtime: (() => { try { return fs.statSync(path.join(claudeBaseDir, e.name)).mtimeMs; } catch { return 0; } })() }))
                        .sort((a, b) => b.mtime - a.mtime)
                        .slice(0, 50)
                        .map(x => x.e)
                    : entries;
                for (const entry of capped) {
                    const projDir = path.join(claudeBaseDir, entry.name);
                    this._watchDirFast(projDir, '.jsonl', (fullPath) => {
                        if (!fs.existsSync(fullPath)) { return; }
                        if (!ChatWizardWatcher._isSafeFilePath(claudeBaseDir, fullPath)) { return; }
                        this.indexFile(fullPath, 'claude')
                            .catch((err) => this._warnBackground(`claude re-index of ${fullPath}`, err));
                    });
                }
            } catch { /* directory unreadable — skip */ }
        }

        if (indexCopilot) {
            // Watch Copilot sessions
            let copilotWorkspaces: ReturnType<typeof discoverCopilotWorkspaces> = [];
            try {
                const all = discoverCopilotWorkspaces();
                // Effective ids = the user's selection *plus* workspaces that are a
                // previous location of the open folder (rename tracking).
                const selectedIds = this.scopeManager.getEffectiveIds();
                // Empty selectedIds means no workspace in scope — watch nothing.
                copilotWorkspaces = all.filter(ws => selectedIds.includes(ws.workspaceId));
            } catch (err) {
                this.channel.appendLine(`[error] Failed to discover Copilot workspaces for watching: ${err}`);
            }

            for (const workspace of copilotWorkspaces) {
                const chatSessionsDir = path.join(workspace.storageDir, 'chatSessions');
                const copilotPattern = new vscode.RelativePattern(
                    vscode.Uri.file(chatSessionsDir),
                    '*.jsonl'
                );
                const copilotWatcher = vscode.workspace.createFileSystemWatcher(copilotPattern);

                copilotWatcher.onDidCreate((uri) =>
                    this.onFileChanged(uri, 'copilot', workspace.workspaceId, workspace.workspacePath)
                );
                copilotWatcher.onDidChange((uri) =>
                    this.onFileChanged(uri, 'copilot', workspace.workspaceId, workspace.workspacePath)
                );
                copilotWatcher.onDidDelete((uri) => {
                    const sessionId = path.basename(uri.fsPath, '.jsonl');
                    this.index.remove(sessionId);
                    this.channel.appendLine(`[live] removed session ${sessionId}`);
                });

                this.disposables.push(copilotWatcher);

                // Supplemental native watcher: fires within ~300 ms (VS Code watcher can poll at 5-10 s
                // for workspaceStorage paths outside workspace folders on Windows).
                const wsId = workspace.workspaceId;
                const wsPath = workspace.workspacePath;
                this._watchDirFast(chatSessionsDir, '.jsonl', (fullPath) => {
                    if (!fs.existsSync(fullPath)) { return; }
                    this.indexFile(fullPath, 'copilot', wsId, wsPath)
                        .catch((err) => this._warnBackground(`copilot re-index of ${fullPath}`, err));
                });
            }

            // Copilot agent-host sessions (VS Code 1.146+ / Copilot Chat 1.0+):
            // `<COPILOT_HOME || ~/.copilot>/session-state/<id>/events.jsonl`.
            // They are global (not per VS Code workspace), so they are watched
            // once — outside the per-workspace loop above.
            const agentRoot = getCopilotAgentSessionStateRoot();
            if (fs.existsSync(agentRoot)) {
                const agentPattern = new vscode.RelativePattern(
                    vscode.Uri.file(agentRoot),
                    '*/{events.jsonl,workspace.yaml}'
                );
                const agentWatcher = vscode.workspace.createFileSystemWatcher(agentPattern);

                agentWatcher.onDidCreate((uri) => this.onCopilotAgentFileChanged(uri));
                agentWatcher.onDidChange((uri) => this.onCopilotAgentFileChanged(uri));
                agentWatcher.onDidDelete((uri) => {
                    // Only a removed transcript removes the session; the
                    // workspace.yaml can be rewritten while the chat runs.
                    if (!uri.fsPath.endsWith('events.jsonl')) { return; }
                    const sessionId = path.basename(path.dirname(uri.fsPath));
                    this.index.remove(sessionId);
                    this.channel.appendLine(`[live] removed copilot agent session ${sessionId}`);
                });

                this.disposables.push(agentWatcher);

                // Supplemental native watcher: the agent root lives outside every
                // workspace folder, where VS Code's watcher can lag by seconds — a
                // transcript append must not wait for a poll.
                this._watchCopilotAgentRootFast(agentRoot);
            }

            // Chat *titles* do not live in the session directory at all: a rename
            // rewrites only VS Code's agent-host database (`globalStorage/
            // agent-host.db`, `chats_v2.metadata.summary`), see
            // `readers/copilotAgentHostDb.ts`. Watch that database so a rename
            // reaches the Sessions view without a restart.
            this._watchCopilotAgentHostDbFast();
        }

        if (indexCline) {
            // Watch Cline task files
            const clineRoot = resolveClineStoragePath();
            const clinePattern = new vscode.RelativePattern(
                vscode.Uri.file(clineRoot),
                '**/api_conversation_history.json'
            );
            const clineWatcher = vscode.workspace.createFileSystemWatcher(clinePattern);

            clineWatcher.onDidCreate((uri) => this.onClineFileChanged(uri));
            clineWatcher.onDidChange((uri) => this.onClineFileChanged(uri));
            clineWatcher.onDidDelete((uri) => {
                // Task directory name is the parent of the changed file.
                const taskId = path.basename(path.dirname(uri.fsPath));
this.index.remove(taskId);
                this.channel.appendLine(`[live] removed cline session ${taskId}`);
            });

            this.disposables.push(clineWatcher);

            // Cline 4.x keeps its history in `~/.cline/data/sessions/<id>/`
            // (`<id>.json` metadata + `<id>.messages.json` transcript) instead of
            // VS Code's globalStorage — watch both files, since the transcript
            // grows while a task runs and the metadata is rewritten on exit.
            const clineV4Root = getClineV4SessionsRoot();
            if (fs.existsSync(clineV4Root)) {
                const clineV4Pattern = new vscode.RelativePattern(
                    vscode.Uri.file(clineV4Root),
                    '*/*.json'
                );
                const clineV4Watcher = vscode.workspace.createFileSystemWatcher(clineV4Pattern);

                clineV4Watcher.onDidCreate((uri) => this.onClineV4FileChanged(uri));
                clineV4Watcher.onDidChange((uri) => this.onClineV4FileChanged(uri));
                clineV4Watcher.onDidDelete((uri) => {
                    // Only a vanished metadata file removes the session; the
                    // transcript can be rotated/re-written mid-session.
                    if (uri.fsPath.endsWith('.messages.json')) { return; }
                    const sessionId = path.basename(path.dirname(uri.fsPath));
                    this.index.remove(sessionId);
                    this.channel.appendLine(`[live] removed cline 4.x session ${sessionId}`);
                });

                this.disposables.push(clineV4Watcher);
            }
        }

        if (indexRooCode) {
            // Watch Roo Code task files
            const rooCodeRoot = resolveRooCodeStoragePath();
            const rooCodePattern = new vscode.RelativePattern(
                vscode.Uri.file(rooCodeRoot),
                '**/api_conversation_history.json'
            );
            const rooCodeWatcher = vscode.workspace.createFileSystemWatcher(rooCodePattern);

            rooCodeWatcher.onDidCreate((uri) => this.onRooCodeFileChanged(uri));
            rooCodeWatcher.onDidChange((uri) => this.onRooCodeFileChanged(uri));
            rooCodeWatcher.onDidDelete((uri) => {
                const taskId = path.basename(path.dirname(uri.fsPath));
                this.index.remove(taskId);
                this.channel.appendLine(`[live] removed roocode session ${taskId}`);
            });

            this.disposables.push(rooCodeWatcher);
        }

        if (indexCursor) {
            // Watch Cursor state.vscdb files
            const cursorRoot = resolveCursorStoragePath();
            const cursorPattern = new vscode.RelativePattern(
                vscode.Uri.file(cursorRoot),
                '**/state.vscdb'
            );
            const cursorWatcher = vscode.workspace.createFileSystemWatcher(cursorPattern);

            cursorWatcher.onDidCreate((uri) => this.onCursorFileChanged(uri));
            cursorWatcher.onDidChange((uri) => this.onCursorFileChanged(uri));
            cursorWatcher.onDidDelete((uri) => {
                // When a state.vscdb is deleted, we can't know which composerIds were in it.
                // Best effort: remove sessions whose filePath matches this vscdb.
                const vscdbPath = uri.fsPath;
                this.channel.appendLine(`[live] cursor state.vscdb deleted: ${vscdbPath}`);
                // Sessions keyed by composerId — log only; index cleanup happens on next rescan.
            });

            this.disposables.push(cursorWatcher);
        }

        if (indexWindsurf) {
            // Watch Windsurf state.vscdb files
            const windsurfRoot = resolveWindsurfStoragePath();
            const windsurfPattern = new vscode.RelativePattern(
                vscode.Uri.file(windsurfRoot),
                '**/state.vscdb'
            );
            const windsurfWatcher = vscode.workspace.createFileSystemWatcher(windsurfPattern);

            windsurfWatcher.onDidCreate((uri) => this.onWindsurfFileChanged(uri));
            windsurfWatcher.onDidChange((uri) => this.onWindsurfFileChanged(uri));
            windsurfWatcher.onDidDelete((uri) => {
                const vscdbPath = uri.fsPath;
                this.channel.appendLine(`[live] windsurf state.vscdb deleted: ${vscdbPath}`);
                // Sessions keyed by sessionId — log only; index cleanup happens on next rescan.
            });

            this.disposables.push(windsurfWatcher);
        }

        if (indexAider) {
            // Watch Aider history files in VS Code workspace folders
            const aiderWatcher = vscode.workspace.createFileSystemWatcher('**/.aider.chat.history.md');

            aiderWatcher.onDidCreate((uri) => this.onAiderFileChanged(uri));
            aiderWatcher.onDidChange((uri) => this.onAiderFileChanged(uri));
            aiderWatcher.onDidDelete((uri) => {
                const sessionId = require('crypto').createHash('sha1').update(uri.fsPath).digest('hex');
                this.index.remove(sessionId);
                this.channel.appendLine(`[live] removed aider session ${uri.fsPath}`);
            });

            this.disposables.push(aiderWatcher);
        }

        if (indexAntigravity) {
            // Watch Antigravity overview.txt conversation logs
            const antigravityRoot = resolveAntigravityBrainPath();
            const antigravityPattern = new vscode.RelativePattern(
                vscode.Uri.file(antigravityRoot),
                '**/.system_generated/logs/overview.txt'
            );
            const antigravityWatcher = vscode.workspace.createFileSystemWatcher(antigravityPattern);

            antigravityWatcher.onDidCreate((uri) => this.onAntigravityFileChanged(uri));
            antigravityWatcher.onDidChange((uri) => this.onAntigravityFileChanged(uri));
            antigravityWatcher.onDidDelete((uri) => {
                // Conversation UUID is three levels above overview.txt:
                //   <brainRoot>/<uuid>/.system_generated/logs/overview.txt
                const conversationId = path.basename(path.dirname(path.dirname(path.dirname(uri.fsPath))));
                this.index.remove(conversationId);
                this.channel.appendLine(`[live] removed antigravity session ${conversationId}`);
            });

            this.disposables.push(antigravityWatcher);
        }

        if (indexAntigravity) {
            // Watch Antigravity conversations/*.json files
            const conversationsRoot = getAntigravityConversationsRoot();
            let conversationsRootExists = false;
            try { conversationsRootExists = fs.statSync(conversationsRoot).isDirectory(); } catch { /* not found */ }
            if (conversationsRootExists) {
                const jsonPattern = new vscode.RelativePattern(
                    vscode.Uri.file(conversationsRoot),
                    '*.json'
                );
                const jsonWatcher = vscode.workspace.createFileSystemWatcher(jsonPattern);
                jsonWatcher.onDidCreate((uri) => this.onAntigravityJsonFileChanged(uri));
                jsonWatcher.onDidChange((uri) => this.onAntigravityJsonFileChanged(uri));
                jsonWatcher.onDidDelete((uri) => {
                    const sessionId = path.basename(uri.fsPath, '.json');
                    this.index.remove(sessionId);
                    this.channel.appendLine(`[live] removed antigravity-json session ${sessionId}`);
                });
                this.disposables.push(jsonWatcher);
            }
        }

        // Watch Chronicle session-store.db files for changes (Copilot Chronicle feature).
        // Chronicle DBs live in workspaceStorage/<hash>/GitHub.copilot-chat/debug-logs/session-store.db
        // We watch all workspaceStorage roots since the roots are known at startup.
        if (indexCopilot && indexChronicle) {
            for (const root of getWorkspaceStorageRoots()) {
                const chroniclePattern = new vscode.RelativePattern(
                    vscode.Uri.file(root),
                    '**/GitHub.copilot-chat/debug-logs/session-store.db'
                );
                const chronicleWatcher = vscode.workspace.createFileSystemWatcher(chroniclePattern);
                const onChronicleChange = () => { void this.mergeChronicleDataAsync(); };
                chronicleWatcher.onDidCreate(onChronicleChange);
                chronicleWatcher.onDidChange(onChronicleChange);
                this.disposables.push(chronicleWatcher);
            }
        }

        // Watch Continue.dev session files
        if (indexContinue) {
            const continueRoot = require('os').homedir() + '/.continue/sessions';
            if (fs.existsSync(continueRoot)) {
                const continuePattern = new vscode.RelativePattern(vscode.Uri.file(continueRoot), '**/*.{json,jsonl}');
                const continueWatcher = vscode.workspace.createFileSystemWatcher(continuePattern);
                continueWatcher.onDidCreate((uri) => this.onContinueFileChanged(uri));
                continueWatcher.onDidChange((uri) => this.onContinueFileChanged(uri));
                continueWatcher.onDidDelete((uri) => {
                    const sessionId = path.basename(uri.fsPath).replace(/\.[^.]+$/, '');
                    this.index.remove(sessionId);
                });
                this.disposables.push(continueWatcher);
            }
        }
    }

    /**
     * Stops all active file watchers, clears the session index, and re-runs the full
     * discovery + indexing flow. Used when the workspace scope changes.
     */
    async restart(): Promise<void> {
        this.channel.appendLine('[Chat Wizard] restart() triggered — stack: ' + new Error().stack?.split('\n').slice(1, 5).join(' | '));
        this.dispose();
        this.index.clear();
        await this.start();
    }

    dispose(): void {
        for (const disposable of this.disposables) {
            disposable.dispose();
        }
        this.disposables = [];
        for (const w of this._nodeWatchers) { try { w.close(); } catch { /* ignore */ } }
        this._nodeWatchers = [];
        for (const t of this._nodeDebounceMap.values()) { clearTimeout(t); }
        this._nodeDebounceMap.clear();
        // A new scope generation (restart / workspace switch) must be able to
        // report the out-of-scope sessions again.
        this._loggedOutOfScope.clear();
        if (this._agentHostDbTimer) {
            clearTimeout(this._agentHostDbTimer);
            this._agentHostDbTimer = undefined;
        }
    }

    /**
     * Watch a flat directory using Node.js native fs.watch (fires within ~300 ms via OS events).
     * Supplements the VS Code FileSystemWatcher which can poll at 5–10 s intervals for paths
     * outside workspace folders on Windows.
     * Only handles files directly in `dir` (non-recursive).
     */
    private _watchDirFast(
        dir: string,
        ext: string,
        handler: (fullPath: string) => void
    ): void {
        if (!fs.existsSync(dir)) { return; }
        try {
            const w = fs.watch(dir, { persistent: false }, (_event, filename) => {
                if (!filename || !filename.endsWith(ext)) { return; }
                const fullPath = path.join(dir, filename);
                const prev = this._nodeDebounceMap.get(fullPath);
                if (prev) { clearTimeout(prev); }
                this._nodeDebounceMap.set(fullPath, setTimeout(() => {
                    this._nodeDebounceMap.delete(fullPath);
                    this._runBackground(`live parse of ${fullPath}`, () => handler(fullPath));
                }, 300));
            });
            w.on('error', () => { /* swallow — e.g. remote/network filesystem */ });
            this._nodeWatchers.push(w);
        } catch {
            // fs.watch not supported on this filesystem — fall back to VS Code watcher only
        }
    }
    /**
     * Recursive native watcher over the Copilot agent-host session root.
     *
     * One handle covers every `session-state/<id>/{events.jsonl,workspace.yaml}`,
     * so a *metadata-only* rewrite — i.e. a chat rename, which never touches the
     * transcript — is noticed in ~300 ms instead of waiting for the next turn.
     * Recursive `fs.watch` is unavailable on some platforms/filesystems; the
     * try/catch leaves the VS Code watcher in charge there.
     */
    private _watchCopilotAgentRootFast(root: string): void {
        try {
            const w = fs.watch(root, { persistent: false, recursive: true }, (_event, filename) => {
                if (!filename) { return; }
                const relative = filename.toString();
                if (!relative.endsWith('events.jsonl') && !relative.endsWith('workspace.yaml')) { return; }
                const sessionDir = path.dirname(path.join(root, relative));
                const prev = this._nodeDebounceMap.get(sessionDir);
                if (prev) { clearTimeout(prev); }
                this._nodeDebounceMap.set(sessionDir, setTimeout(() => {
                    this._nodeDebounceMap.delete(sessionDir);
                    this._runBackground(
                        `copilot agent refresh of ${sessionDir}`,
                        () => this.onCopilotAgentSessionDirChanged(sessionDir)
                    );
                }, 300));
            });
            w.on('error', () => { /* swallow — e.g. remote/network filesystem */ });
            this._nodeWatchers.push(w);
        } catch {
            // Recursive fs.watch not supported here — the VS Code watcher still applies.
        }
    }

    /**
     * Native watcher over the folder holding VS Code's agent-host database.
     *
     * A **rename never touches the session directory**: Copilot rewrites
     * `chats_v2.metadata.summary` in `<userData>/globalStorage/agent-host.db`
     * and leaves `events.jsonl` and `workspace.yaml` byte-identical. Neither the
     * transcript watcher nor the warm-start path comparison can therefore see
     * it, so the only way a rename reaches the Sessions view is to watch the
     * database itself. The directory is watched (not the file) because SQLite
     * writes through `agent-host.db-wal` and may replace/truncate it; every
     * `agent-host.db*` event is debounced into one title refresh.
     */
    private _watchCopilotAgentHostDbFast(): void {
        for (const dbPath of getCopilotAgentHostDbPaths()) {
            const dir = path.dirname(dbPath);
            const base = path.basename(dbPath);
            // The database and its write-ahead log only. `-shm` is the shared
            // WAL index and is touched by mere readers (including our own), so
            // watching it would feed this refresh its own reads.
            const watched = new Set([base, `${base}-wal`]);
            try {
                const w = fs.watch(dir, { persistent: false }, (_event, filename) => {
                    if (!filename) { return; }
                    if (!watched.has(filename.toString())) { return; }
                    if (this._agentHostDbTimer) { clearTimeout(this._agentHostDbTimer); }
                    this._agentHostDbTimer = setTimeout(() => {
                        this._agentHostDbTimer = undefined;
                        // `refreshSessionTitlesAsync` primes the title cache from
                        // the database first, so this picks up the new title.
                        this.refreshSessionTitlesAsync()
                            .catch((err) => this._warnBackground('copilot title refresh', err));
                    }, 500);
                });
                w.on('error', () => { /* swallow — watcher unavailable here */ });
                this._nodeWatchers.push(w);
            } catch {
                // Directory unreadable / watch handles exhausted — the warm-start
                // refresh still runs on every activation.
            }
        }
    }



    /**
     * True when `filePath` is already represented in the index, i.e. the warm
     * start restored it from the cache and the file does not need re-parsing.
     *
     * Always `false` outside a reconciliation pass, so normal (live) ingestion is
     * unaffected.
     */
    private _isKnownFile(filePath: string | undefined): boolean {
        if (!this._skipKnownFiles || !filePath) { return false; }
        try {
            return this._skipKnownFiles.has(path.resolve(filePath));
        } catch {
            return false;
        }
    }

    /**
     * Warm-start reconciliation — the fix for "the chat exists but Chat Wizard
     * never shows it".
     *
     * `start()` skips `buildInitialIndex()` whenever the cache restored at least
     * one session (`indexAlreadyPopulated`), on the assumption that the cache is
     * complete. It is not: a session file that was created while its workspace
     * was out of scope — or that simply predates the cache — is not in the
     * database, and no watcher event ever fires for a file that just sits there.
     * The chat then stays invisible forever, surviving restarts and even the
     * "Rescan" command (which only suggests reloading the window, and a reload is
     * another warm start).
     *
     * This pass closes the gap: it enumerates the same sources as a full scan but
     * parses only files the index does not know (see `_isKnownFile`). Enumeration
     * is `readdir`-cheap, so startup stays fast; the results are indexed and —
     * via the index's `batch` event — persisted to the cache.
     */
    async reconcileMissingSessionsAsync(): Promise<void> {
        if (this._reconciling) { return; }
        const cfg = vscode.workspace.getConfiguration('chatwizard');
        if (!cfg.get<boolean>('enabled', true)) { return; }

        this._reconciling = true;
        const started = Date.now();
        const known = new Set<string>();
        for (const filePath of this.index.getAllFilePaths()) {
            try { known.add(path.resolve(filePath)); } catch { /* ignore */ }
        }
        this._skipKnownFiles = known;

        try {
            const ids = this.scopeManager.getEffectiveIds();
            if (ids.length === 0) {
                this.channel.appendLine('[reconcile] Scope is empty — nothing to reconcile.');
                return;
            }
            const enabled = (key: string) => cfg.get<boolean>(key, true);

            const [
                claudeSessions, copilotSessions, clineSessions, rooCodeSessions,
                cursorSessions, windsurfSessions, aiderSessions, antigravitySessions,
                antigravityJsonSessions, continueSessions, amazonQSessions,
                geminiSessions, tabnineSessions,
            ] = await Promise.all([
                enabled('indexClaude')      ? this.collectClaudeSessionsAsync(undefined, ids) : Promise.resolve([]),
                enabled('indexCopilot')     ? this.collectAllCopilotSessionsAsync(undefined, ids) : Promise.resolve([]),
                enabled('indexCline')       ? this.collectClineSessionsAsync() : Promise.resolve([]),
                enabled('indexRooCode')     ? this.collectRooCodeTasksAsync() : Promise.resolve([]),
                enabled('indexCursor')      ? this.collectCursorSessionsAsync(undefined, undefined, undefined, ids) : Promise.resolve([]),
                enabled('indexWindsurf')    ? this.collectWindsurfSessionsAsync(undefined, undefined, ids) : Promise.resolve([]),
                enabled('indexAider')       ? this.collectAiderSessionsAsync() : Promise.resolve([]),
                enabled('indexAntigravity') ? this.collectAntigravitySessionsAsync() : Promise.resolve([]),
                enabled('indexAntigravity') ? this.collectAntigravityJsonSessionsAsync() : Promise.resolve([]),
                enabled('indexContinue')    ? this.collectContinueSessionsAsync() : Promise.resolve([]),
                enabled('indexAmazonQ')     ? this.collectAmazonQSessionsAsync() : Promise.resolve([]),
                enabled('indexGeminiCodeAssist') ? this.collectGeminiSessionsAsync() : Promise.resolve([]),
                enabled('indexTabnine')     ? this.collectTabnineSessionsAsync() : Promise.resolve([]),
            ]);

            const brainIds = new Set(antigravitySessions.map(s => s.id));
            const deduplicatedJson = antigravityJsonSessions.filter(s => !brainIds.has(s.id));

            const collected = [
                ...claudeSessions, ...copilotSessions, ...clineSessions, ...rooCodeSessions,
                ...cursorSessions, ...windsurfSessions, ...aiderSessions, ...antigravitySessions,
                ...deduplicatedJson, ...continueSessions, ...amazonQSessions,
                ...geminiSessions, ...tabnineSessions,
            ];
            const scoped = filterSessionsByWorkspaceScope(
                applySessionFilters(collected, cfg, this.channel),
                ids,
                this.scopeManager.getEffectivePaths(),
            );
            // Belt and braces: collectors already skip known files, but a parser may
            // report several sessions per file (Cursor/Windsurf DBs) — keep only ids
            // the index has never seen.
            const fresh = scoped.filter(s => !this.index.get(s.id));

            if (fresh.length > 0) {
                this.index.batchUpsert(fresh);
                this.channel.appendLine(
                    `[reconcile] Indexed ${fresh.length} session(s) that were on disk but not in the cache ` +
                    `(${Date.now() - started}ms).`
                );
            } else {
                this.channel.appendLine(`[reconcile] Nothing missing (${Date.now() - started}ms).`);
            }
        } catch (err) {
            this.channel.appendLine(`[reconcile] failed: ${err}`);
        } finally {
            this._skipKnownFiles = null;
            this._reconciling = false;
        }
    }

    /**
     * Re-reads the *title carrier* of every session whose title is not stored in
     * the transcript, and re-parses the ones that were renamed.
     *
     * Renaming a chat in GitHub Copilot updates **only** VS Code's agent-host
     * database (`<userData>/globalStorage/agent-host.db`,
     * `chats_v2.metadata.summary`) — it appends nothing to `events.jsonl` and
     * (on current builds, verified against a live 1.148 install) does not even
     * touch `workspace.yaml`. A rename is not an event, so nothing in the
     * transcript path can notice it:
     *
     *   - a warm start restores titles from the SQLite cache, and `loadAll` never
     *     re-validates source files;
     *   - `reconcileMissingSessionsAsync()` compares *paths*, and the path
     *     (`events.jsonl`) of a renamed chat does not change;
     *   - the transcript watcher only fires when the chat is written to again.
     *
     * The result was a rename that never reached the Sessions view — the chat
     * kept its old title until something appended to its transcript.
     *
     * Cheap by construction: one read of a ~100-row table per changed database
     * (`primeCopilotAgentHostTitlesAsync` is stamp-cached on the db + WAL), one
     * small file read per candidate session, and a full re-parse only for the
     * sessions whose title actually moved. A title the user set in Chat Wizard
     * (`chatwizard.renameSession`, sidecar `customTitle`) always wins over the
     * source's, so this never overwrites it.
     *
     * @returns the number of sessions whose title was refreshed.
     */
    async refreshSessionTitlesAsync(): Promise<number> {
        const cfg = vscode.workspace.getConfiguration('chatwizard');
        if (!cfg.get<boolean>('enabled', true) || !cfg.get<boolean>('indexCopilot', true)) { return 0; }
        if (this.index.size === 0) { return 0; }

        const started = Date.now();
        let candidates = 0;
        let refreshed = 0;

        // Titles live in the agent-host database; load them before comparing.
        const titles = await primeCopilotAgentHostTitlesAsync();
        for (const error of titles.errors) {
            this.channel.appendLine(`[warn] Copilot agent-host titles: ${error}`);
        }

        for (const summary of this.index.getSummariesBySource('copilot')) {
            // `getSummariesBySource` (not `getAllSummaries`) on purpose: the latter
            // applies the retention window, and a renamed chat older than that
            // window would keep its stale title for good.
            const carrier = this._titleCarrierFor(summary.id);
            if (!carrier) { continue; }
            candidates++;
            // `getTitleFor` applies the sidecar `customTitle` — when the user
            // named the chat in Chat Wizard the source title is irrelevant.
            if (this.index.getTitleFor(summary.id) === carrier.title) { continue; }

            const session = await carrier.reparse();
            if (!session) { continue; }
            // The chat's own `cwd` decides scope: a rename must not pull a chat of
            // another repository into this window, and must not evict one either.
            if (!this._isInScope(session)) { continue; }
            if (this.index.getTitleFor(session.id) === session.title) { continue; }

            this.index.upsert(session);
            refreshed++;
            this.channel.appendLine(`[title] refreshed "${session.title}" (${session.id})`);
        }

        if (refreshed > 0) {
            this.channel.appendLine(
                `[title] Refreshed ${refreshed} renamed session(s) from source metadata ` +
                `(${candidates} candidate(s) checked, ${titles.titles.size} agent-host title(s), ` +
                `${Date.now() - started}ms).`
            );
        }
        return refreshed;
    }

    /**
     * Locates the source that carries a session's title when that is *not* the
     * transcript already indexed as `session.filePath`.
     *
     * Today only the Copilot agent-host layout qualifies: the transcript is
     * `events.jsonl` while the title lives in VS Code's agent-host database
     * (renames) or the sibling `workspace.yaml` (first prompt).
     * Returning `undefined` means "the transcript is authoritative" — for those
     * sources the regular watcher and reconcile paths already cover a change.
     */
    private _titleCarrierFor(
        sessionId: string
    ): { title: string; reparse: () => Promise<Session | undefined> } | undefined {
        const session = this.index.get(sessionId);
        if (!session || session.source !== 'copilot') { return undefined; }
        const filePath = session.filePath;
        if (!filePath || path.basename(filePath) !== 'events.jsonl') { return undefined; }

        const sessionDir = path.dirname(filePath);
        // Same rule the parser applies — the two must never disagree, otherwise
        // every warm start would see a phantom rename.
        const title = readCopilotAgentSourceTitle(sessionDir);
        if (!title) { return undefined; }

        return {
            title,
            reparse: async (): Promise<Session | undefined> => {
                const result = parseCopilotAgentSession(sessionDir);
                this._logParseProblems({
                    source: 'Copilot agent',
                    where: sessionDir,
                    errors: result.errors,
                    truncation: result.session.truncated
                        ? { fileName: 'events.jsonl', truncation: result.session.truncated }
                        : undefined,
                });
                // Same acceptance rule the collectors use.
                if (result.session.messages.length === 0 ||
                    result.session.createdAt === new Date(0).toISOString()) {
                    return undefined;
                }
                return result.session;
            },
        };
    }

    private async buildInitialIndex(indexClaude: boolean, indexCopilot: boolean, indexCline: boolean, indexRooCode: boolean = true, indexCursor: boolean = true, indexWindsurf: boolean = true, indexAider: boolean = true, indexAntigravity: boolean = true, indexChronicle: boolean = true, indexContinue: boolean = true, indexAmazonQ: boolean = true, indexGemini: boolean = true, indexTabnine: boolean = true): Promise<void> {
        const startTime = Date.now();
        this.channel.appendLine('[Chat Wizard] buildInitialIndex() started');
        await vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Window,
                title: 'Chat Wizard: parsing session files…',
                cancellable: false,
            },
            async (progress) => {
                // Each collector runs in parallel with its own current/total counters.
                // Aggregate into a global count so the status bar shows cumulative
                // progress (e.g. 1/83, 2/83…) rather than per-source local values.
                type Slot = { current: number; total: number };
                const slots = new Map<string, Slot>([
                    ['claude',       { current: 0, total: 0 }],
                    ['copilot',      { current: 0, total: 0 }],
                    ['cline',        { current: 0, total: 0 }],
                    ['roo',          { current: 0, total: 0 }],
                    ['cursor',       { current: 0, total: 0 }],
                    ['windsurf',     { current: 0, total: 0 }],
                    ['aider',        { current: 0, total: 0 }],
                    ['antigravity',  { current: 0, total: 0 }],
                ]);
                const makeProgress = (key: string) => (current: number, total: number) => {
                    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
                    const slot = slots.get(key)!;
                    slot.current = current;
                    slot.total   = total;
                    let gCurrent = 0;
                    let gTotal   = 0;
                    for (const s of slots.values()) { gCurrent += s.current; gTotal += s.total; }
                    if (gTotal > 0) { progress.report({ message: `${gCurrent}/${gTotal}` }); }
                };

                // Effective scope: the user's selection plus the workspaces that are a
                // previous location of an open folder (rename tracking).
                const selectedIds = this.scopeManager.getEffectiveIds();
                if (selectedIds.length === 0) {
                    this.channel.appendLine('[Chat Wizard] Scope is empty — no sessions will be indexed.');
                } else {
                    this.channel.appendLine(`[Chat Wizard] Building index with scope filter: [${selectedIds.join(', ')}]`);
                }
                const [claudeSessions, copilotSessions, clineSessions, rooCodeSessions, cursorSessions, windsurfSessions, aiderSessions, antigravitySessions, antigravityJsonSessions, continueSessions, amazonQSessions, geminiSessions, tabnineSessions] = await Promise.all([
                    // Always pass selectedIds (even empty array) — empty = index nothing, no fallback to all.
                    indexClaude       ? this.collectClaudeSessionsAsync(makeProgress('claude'),      selectedIds)  : Promise.resolve([]),
                    indexCopilot      ? this.collectAllCopilotSessionsAsync(makeProgress('copilot'),    selectedIds)  : Promise.resolve([]),
                    indexCline        ? this.collectClineSessionsAsync(makeProgress('cline'))                      : Promise.resolve([]),
                    indexRooCode      ? this.collectRooCodeTasksAsync(makeProgress('roo'))                         : Promise.resolve([]),
                    indexCursor       ? this.collectCursorSessionsAsync(makeProgress('cursor'), undefined, undefined, selectedIds)   : Promise.resolve([]),
                    indexWindsurf     ? this.collectWindsurfSessionsAsync(makeProgress('windsurf'), undefined, selectedIds)           : Promise.resolve([]),
                    indexAider        ? this.collectAiderSessionsAsync(makeProgress('aider'))                      : Promise.resolve([]),
                    indexAntigravity  ? this.collectAntigravitySessionsAsync(makeProgress('antigravity'))          : Promise.resolve([]),
                    indexAntigravity  ? this.collectAntigravityJsonSessionsAsync()                                 : Promise.resolve([]),
                    indexContinue     ? this.collectContinueSessionsAsync()                                        : Promise.resolve([]),
                    indexAmazonQ      ? this.collectAmazonQSessionsAsync()                                         : Promise.resolve([]),
                indexGemini       ? this.collectGeminiSessionsAsync()                                          : Promise.resolve([]),
                    indexTabnine      ? this.collectTabnineSessionsAsync()                                        : Promise.resolve([]),
                ]);

                // Deduplicate: if a conversation UUID was already indexed from brain/, skip JSON version.
                const brainIds = new Set(antigravitySessions.map(s => s.id));
                const deduplicatedJsonSessions = antigravityJsonSessions.filter(s => !brainIds.has(s.id));

                const cfg = vscode.workspace.getConfiguration('chatwizard');
                const all = applySessionFilters([...claudeSessions, ...copilotSessions, ...clineSessions, ...rooCodeSessions, ...cursorSessions, ...windsurfSessions, ...aiderSessions, ...antigravitySessions, ...deduplicatedJsonSessions, ...continueSessions, ...amazonQSessions, ...geminiSessions, ...tabnineSessions], cfg, this.channel);

                // Workspace-scope filtering for non-Copilot sources that carry a real
                // workspace path (Cline, Roo Code, Aider). Copilot/Claude/Cursor/Windsurf
                // are already filtered upstream via `selectedIds`. Sources that surface no
                // workspace path (Antigravity, Continue, Amazon Q, Gemini, Tabnine) cannot
                // be scoped by path and are kept as-is.
                // `getEffectivePaths()` = open folders + their aliased previous
                // locations, so chats recorded before a folder rename stay in scope.
                const openFolderPaths = this.scopeManager.getEffectivePaths();
                const allScoped = filterSessionsByWorkspaceScope(
                    all,
                    selectedIds,
                    openFolderPaths,
                );

                // Feature 25: Enrich sessions with git context (best-effort, non-blocking).
                {
                    const enriched = await this._enrichSessionsWithGitContextAsync(allScoped);
                    if (enriched.length > 0) {
                        this.channel.appendLine(`[init] Enriched ${enriched.length} session(s) with git context`);
                    }
                }

                this.channel.appendLine(
                    `[init] Discovered — Claude: ${claudeSessions.length}, ` +
                    `Copilot: ${copilotSessions.length}, Cline: ${clineSessions.length}, ` +
                    `Roo: ${rooCodeSessions.length}, Cursor: ${cursorSessions.length}, ` +
                    `Windsurf: ${windsurfSessions.length}, Aider: ${aiderSessions.length}, ` +
                    `Antigravity: ${antigravitySessions.length + deduplicatedJsonSessions.length}, ` +
                    `Continue: ${continueSessions.length}, AmazonQ: ${amazonQSessions.length}, ` +
                    `Gemini: ${geminiSessions.length}, Tabnine: ${tabnineSessions.length}`
                );
                this.channel.appendLine(
                    `[init] Workspace scope applied — ${all.length} → ${allScoped.length} session(s) after path filtering`
                );
                this.index.batchUpsert(allScoped);
                this.channel.appendLine(`[init] Batch indexed ${allScoped.length} sessions in ${Date.now() - startTime}ms`);

                // Merge Chronicle checkpoint data for Copilot sessions (best-effort, non-blocking).
                if (indexCopilot && indexChronicle) {
                    void this.mergeChronicleDataAsync();
                }
            }
        );
    }

    /** Async: parse all Claude sessions using non-blocking directory reads.
     *
     * @param onProgress           Optional progress callback.
     * @param selectedIds          When provided, only project directories whose name appears in
     *                             this list are processed (used for workspace scope filtering).
     * @param _claudeBaseDirOverride  Test-only: override the Claude projects base directory.
     */
    async collectClaudeSessionsAsync(
        onProgress?: (current: number, total: number) => void,
        selectedIds?: string[],
        _claudeBaseDirOverride?: string
    ): Promise<Session[]> {
        const claudeProjectsDir = resolveClaudeProjectsPath(_claudeBaseDirOverride);
        try {
            let exists = false;
            try { exists = (await fs.promises.stat(claudeProjectsDir)).isDirectory(); } catch { /* not found */ }
            if (!exists) { return []; }

            // SEC-6: resolve base once so per-file containment check is accurate for symlinks
            const resolvedBase = await fs.promises.realpath(claudeProjectsDir).catch(() => claudeProjectsDir);

            const projectDirEntries = await fs.promises.readdir(claudeProjectsDir, { withFileTypes: true });
            const allDirEntries = projectDirEntries.filter(d => d.isDirectory());
            // Apply scope filter when selectedIds are provided
            const dirEntries = selectedIds
                ? allDirEntries.filter(d => selectedIds.includes(d.name))
                : allDirEntries;

            // Collect all file lists in parallel
            const fileLists = await Promise.all(dirEntries.map(async (d) => {
                const projectPath = path.join(claudeProjectsDir, d.name);
                try {
                    const files = await fs.promises.readdir(projectPath, { withFileTypes: true });
                    return { projectPath, files: files.filter(f => f.isFile() && f.name.endsWith('.jsonl')) };
                } catch {
                    return { projectPath, files: [] };
                }
            }));
            const total = fileLists.reduce((s, { files }) => s + files.length, 0);
            let current = 0;

            // Parse each directory's files in parallel across directories.
            // parseFile uses readFileSync, so we yield every 10 files (when a progress
            // callback is active) to let VS Code flush queued progress.report IPC messages
            // without adding per-file scheduling overhead.
            const dirResults = await Promise.all(fileLists.map(async ({ projectPath, files }) => {
                const dirSessions: Session[] = [];
                for (const file of files) {
                    const filePath = path.join(projectPath, file.name);
                    // SEC-6: skip files that resolve outside the projects base directory
                    if (!await ChatWizardWatcher._isSafeFilePathAsync(resolvedBase, filePath)) {
                        this.channel.appendLine(`[security] Skipping ${filePath}: resolves outside base directory`);
                        current++;
                        onProgress?.(current, total);
                        continue;
                    }
                    if (this._isKnownFile(filePath)) {
                        current++;
                        onProgress?.(current, total);
                        continue;
                    }
                    const session = this.parseFile(filePath, 'claude');
                    if (session) { dirSessions.push(session); }
                    current++;
                    onProgress?.(current, total);
                    // Yield to the event loop every 10 files (only when progress is active)
                    // to keep UI responsive without adding scheduling overhead per file.
                    if (onProgress && current % 10 === 0) {
                        await new Promise<void>(r => setImmediate(r));
                    }
                }
                return dirSessions;
            }));

            return dirResults.flat();
        } catch (err) {
            this.channel.appendLine(`[error] Failed to collect Claude sessions: ${err}`);
            return [];
        }
    }

    /** Async: parse all Copilot sessions using non-blocking discovery + parallel workspace reads. */
    async collectCopilotSessionsAsync(
        onProgress?: (current: number, total: number) => void,
        selectedIds?: string[]
    ): Promise<Session[]> {
        try {
            const all = await discoverCopilotWorkspacesAsync();
            const workspaces = selectedIds
                ? all.filter(ws => selectedIds.includes(ws.workspaceId))
                : all;

            if (selectedIds && workspaces.length === 0 && all.length > 0) {
                this.channel.appendLine(
                    `[Chat Wizard] Copilot scope filter produced 0 matches from ${all.length} discovered workspace(s). ` +
                    `Filter IDs: [${selectedIds.join(', ')}]. ` +
                    `Discovered: [${all.map(ws => ws.workspaceId).join(', ')}]`
                );
            }

            // Discover all session file paths across workspaces in parallel
            const fileListsPerWorkspace = await Promise.all(
                workspaces.map(ws => listSessionFilesAsync(ws.storageDir))
            );

            const total = fileListsPerWorkspace.reduce((s, files) => s + files.length, 0);
            let current = 0;

            // Parse each workspace's files in parallel.
            // parseFile uses readFileSync, so we yield every 10 files (when a progress
            // callback is active) to let VS Code flush queued progress.report IPC messages
            // without adding per-file scheduling overhead.
            const wsResults = await Promise.all(workspaces.map(async (workspace, idx) => {
                const files = fileListsPerWorkspace[idx];
                const wsSessions: Session[] = [];
                // SEC-6: resolve base once per workspace for symlink containment check
                const resolvedBase = await fs.promises.realpath(workspace.storageDir).catch(() => workspace.storageDir);
                for (const filePath of files) {
                    if (!await ChatWizardWatcher._isSafeFilePathAsync(resolvedBase, filePath)) {
                        this.channel.appendLine(`[security] Skipping ${filePath}: resolves outside workspace storage`);
                        current++;
                        onProgress?.(current, total);
                        continue;
                    }
                    if (this._isKnownFile(filePath)) {
                        current++;
                        onProgress?.(current, total);
                        continue;
                    }
                    const session = this.parseFile(filePath, 'copilot', workspace.workspaceId, workspace.workspacePath);
                    if (session) { wsSessions.push(session); }
                    current++;
                    onProgress?.(current, total);
                    // Yield to the event loop every 10 files (only when progress is active)
                    // to keep UI responsive without adding scheduling overhead per file.
                    if (onProgress && current % 10 === 0) {
                        await new Promise<void>(r => setImmediate(r));
                    }
                }
                return wsSessions;
            }));

            return wsResults.flat();
        } catch (err) {
            this.channel.appendLine(`[error] Failed to collect Copilot sessions: ${err}`);
            return [];
        }
    }

    /**
     * Async: every Copilot session — the legacy per-workspace
     * `chatSessions/*.jsonl` files *and* the newer agent-host sessions in
     * `~/.copilot/session-state/<id>/`.
     */
    async collectAllCopilotSessionsAsync(
        onProgress?: (current: number, total: number) => void,
        selectedIds?: string[]
    ): Promise<Session[]> {
        const [legacy, agent] = await Promise.all([
            this.collectCopilotSessionsAsync(onProgress, selectedIds),
            this.collectCopilotAgentSessionsAsync(),
        ]);
        return [...legacy, ...agent];
    }

    /**
     * Async: parse every Copilot **agent-host** session
     * (`<COPILOT_HOME || ~/.copilot>/session-state/<id>/`).
     *
     * VS Code 1.146+ / Copilot Chat 1.0+ writes new chats here instead of
     * `workspaceStorage/<hash>/chatSessions/*.jsonl`, so without this the
     * Sessions view never shows a chat started after the upgrade.
     *
     * These sessions are global (not per VS Code workspace), so they are not
     * narrowed by the persisted workspace scope — the same choice the Cline 4.x
     * layout gets. Each one carries its own `cwd`, so workspace grouping and
     * the workspace-path filters still work.
     */
    async collectCopilotAgentSessionsAsync(
        onProgress?: (current: number, total: number) => void,
        sessionStateRootOverride?: string
    ): Promise<Session[]> {
        try {
            const infos = await discoverCopilotAgentSessionsAsync(sessionStateRootOverride);
            const total = infos.length;
            let current = 0;

            // Chat titles — including renames, which touch nothing but this
            // database — live in VS Code's agent-host DB; the parser is
            // synchronous, so load them once up front. Skipped when the caller
            // points at another root (tests), because then the machine's real
            // database is not the source of truth.
            if (sessionStateRootOverride === undefined) {
                try {
                    const snapshot = await primeCopilotAgentHostTitlesAsync();
                    for (const error of snapshot.errors) {
                        this.channel.appendLine(`[warn] Copilot agent-host titles: ${error}`);
                    }
                } catch (err) {
                    this.channel.appendLine(`[warn] Copilot agent-host titles unavailable: ${err}`);
                }
            }

            const results = await Promise.all(infos.map(async (info) => {
                if (this._isKnownFile(info.eventsFile)) {
                    current++;
                    onProgress?.(current, total);
                    return null;
                }
                const result = parseCopilotAgentSession(info.sessionDir);
                current++;
                onProgress?.(current, total);
                this._logParseProblems({
                    source: 'Copilot agent',
                    where: info.sessionDir,
                    errors: result.errors,
                    truncation: result.session.truncated
                        ? { fileName: 'events.jsonl', truncation: result.session.truncated }
                        : undefined,
                });
                if (result.session.messages.length === 0 ||
                    result.session.createdAt === new Date(0).toISOString()) {
                    return null;
                }
                return result.session;
            }));

            return results.filter((s): s is Session => s !== null);
        } catch (err) {
            this.channel.appendLine(`[error] Failed to collect Copilot agent sessions: ${err}`);
            return [];
        }
    }

    /** Async: parse all Cline tasks using non-blocking directory reads. */
    async collectClineTasksAsync(
        onProgress?: (current: number, total: number) => void,
        _clineRootOverride?: string
    ): Promise<Session[]> {
        const root = _clineRootOverride ?? resolveClineStoragePath();
        try {
            const tasks = await discoverClineTasksAsync(root);
            const total = tasks.length;
            let current = 0;

            const results = await Promise.all(tasks.map(async (task) => {
                if (this._isKnownFile(path.join(task.storageDir, 'api_conversation_history.json'))) {
                    current++;
                    onProgress?.(current, total);
                    return null;
                }
                const result = await parseClineTask(task.storageDir);
                current++;
                onProgress?.(current, total);
                this._logParseProblems({
                    source: 'Cline',
                    where: task.storageDir,
                    errors: result.errors,
                    truncation: result.session.truncated
                        ? { truncation: result.session.truncated }
                        : undefined,
                });
                if (!isIndexableSession(result.session)) {
                    return null;
                }
                return result.session;
            }));

            return results.filter((s): s is Session => s !== null);
        } catch (err) {
            this.channel.appendLine(`[error] Failed to collect Cline tasks: ${err}`);
            return [];
        }
    }

    /**
     * Async: parse every Cline session — legacy `tasks/<id>/` directories *and*
     * Cline 4.x `<data>/sessions/<id>/` directories.
     *
     * Cline 4.x moved its history out of VS Code's globalStorage into
     * `~/.cline/data`, leaving the old task directories behind, so both layouts
     * are read. Nothing is de-duplicated: the two id spaces cannot collide
     * (legacy ids are bare epoch millis, 4.x ids are `<epoch>_<suffix>`).
     */
    async collectClineSessionsAsync(
        onProgress?: (current: number, total: number) => void,
        _clineRootOverride?: string,
        _clineV4RootOverride?: string
    ): Promise<Session[]> {
        const [legacy, v4] = await Promise.all([
            this.collectClineTasksAsync(onProgress, _clineRootOverride),
            this.collectClineV4SessionsAsync(undefined, _clineV4RootOverride),
        ]);
        return [...legacy, ...v4];
    }

    /** Async: parse all Cline 4.x session directories (new `~/.cline/data` layout). */
    async collectClineV4SessionsAsync(
        onProgress?: (current: number, total: number) => void,
        sessionsRootOverride?: string
    ): Promise<Session[]> {
        try {
            const sessions = await discoverClineV4SessionsAsync(sessionsRootOverride);
            const total = sessions.length;
            let current = 0;

            const results = await Promise.all(sessions.map(async (info) => {
                if (this._isKnownFile(info.storageDir)) {
                    current++;
                    onProgress?.(current, total);
                    return null;
                }
                const result = await parseClineV4Session(info.storageDir);
                current++;
                onProgress?.(current, total);
                this._logParseProblems({
                    source: 'Cline 4.x',
                    where: info.storageDir,
                    errors: result.errors,
                    truncation: result.session.truncated
                        ? { truncation: result.session.truncated }
                        : undefined,
                });
                if (!isIndexableSession(result.session)) {
                    return null;
                }
                return result.session;
            }));

            return results.filter((s): s is Session => s !== null);
        } catch (err) {
            this.channel.appendLine(`[error] Failed to collect Cline 4.x sessions: ${err}`);
            return [];
        }
    }

    /** Async: parse all Roo Code tasks using non-blocking directory reads. */
    async collectRooCodeTasksAsync(
        onProgress?: (current: number, total: number) => void,
        _rooCodeRootOverride?: string
    ): Promise<Session[]> {
        const root = _rooCodeRootOverride ?? resolveRooCodeStoragePath();
        try {
            const tasks = await discoverRooCodeTasksAsync(root);
            const total = tasks.length;
            let current = 0;

            const results = await Promise.all(tasks.map(async (task) => {
                if (this._isKnownFile(path.join(task.storageDir, 'api_conversation_history.json'))) {
                    current++;
                    onProgress?.(current, total);
                    return null;
                }
                const result = await parseClineTask(task.storageDir, undefined, 'roocode');
                current++;
                onProgress?.(current, total);
                this._logParseProblems({
                    source: 'Roo Code',
                    where: task.storageDir,
                    errors: result.errors,
                    truncation: result.session.truncated
                        ? { truncation: result.session.truncated }
                        : undefined,
                });
                if (!isIndexableSession(result.session)) {
                    return null;
                }
                return result.session;
            }));

            return results.filter((s): s is Session => s !== null);
        } catch (err) {
            this.channel.appendLine(`[error] Failed to collect Roo Code tasks: ${err}`);
            return [];
        }
    }

    /** Async: parse all Cursor sessions by reading state.vscdb files across discovered workspaces. */
    async collectCursorSessionsAsync(
        onProgress?: (current: number, total: number) => void,
        _cursorRootOverride?: string,
        _globalDbPathOverride?: string,
        selectedIds?: string[]
    ): Promise<Session[]> {
        const root = _cursorRootOverride ?? resolveCursorStoragePath();
        try {
            const ws = await discoverCursorWorkspacesAsync(root);
            const workspaces = selectedIds
                ? ws.filter(w => selectedIds.includes(w.id))
                : ws;
            const total = workspaces.length;
            let current = 0;

            // ── Parse workspace-specific state.vscdb files ────────────────────
            // These give us session metadata and workspace paths, but typically
            // lack AI assistant responses (stored only in global cursorDiskKV).
            const composerIdToWorkspaceInfo = new Map<string, { workspaceId: string; workspacePath: string | undefined }>();
            const wsSessionsById = new Map<string, Session>();

            const wsResults = await Promise.all(workspaces.map(async (ws) => {
                const vscdbPath = require('path').join(ws.storageDir, 'state.vscdb');
                if (this._isKnownFile(vscdbPath)) {
                    current++;
                    onProgress?.(current, total);
                    return [] as Session[];
                }
                const parseResults = await parseCursorWorkspace(vscdbPath, ws.id, ws.workspacePath);
                current++;
                onProgress?.(current, total);

                const sessions: Session[] = [];
                for (const result of parseResults) {
                    if (result.errors.length > 0) {
                        this.channel.appendLine(
                            `[warn] Cursor parse errors in ${vscdbPath}: ${result.errors.join('; ')}`
                        );
                    }
                    // Always track composer→workspace mapping so global DB sessions
                    // can be enriched even when the workspace-specific vscdb has no
                    // messages (Cursor 0.43+ moved conversations to cursorDiskKV).
                    if (result.session.id && !result.session.id.endsWith('-cursor-error')) {
                        composerIdToWorkspaceInfo.set(result.session.id, {
                            workspaceId: ws.id,
                            workspacePath: ws.workspacePath,
                        });
                    }
                    if (result.session.messages.length === 0 ||
                        result.session.createdAt === new Date(0).toISOString()) {
                        continue;
                    }
                    sessions.push(result.session);
                }
                return sessions;
            }));

            for (const session of wsResults.flat()) {
                wsSessionsById.set(session.id, session);
            }

            // ── Parse global cursorDiskKV (Cursor 0.43+) ──────────────────────
            // Contains full conversations including AI responses for all workspaces.
            const globalDbPath = getCursorGlobalDbPath(_globalDbPathOverride);
            let globalSessions: Session[] = [];
            try {
                const globalResults = await parseCursorGlobalDb(globalDbPath);
                for (const result of globalResults) {
                    if (result.errors.length > 0) {
                        this.channel.appendLine(`[warn] Cursor global DB errors: ${result.errors.join('; ')}`);
                    }
                    if (result.session.messages.length === 0 ||
                        result.session.createdAt === new Date(0).toISOString()) {
                        continue;
                    }
                    // Enrich with workspace info from the workspace-specific parse.
                    const wsInfo = composerIdToWorkspaceInfo.get(result.session.id);
                    if (wsInfo) {
                        result.session.workspaceId  = wsInfo.workspaceId;
                        result.session.workspacePath = wsInfo.workspacePath;
                    }
                    globalSessions.push(result.session);
                }
                if (globalSessions.length > 0) {
                    this.channel.appendLine(
                        `[init] Cursor global DB: ${globalSessions.length} sessions with full conversations`
                    );
                }
            } catch (err) {
                this.channel.appendLine(`[warn] Failed to read Cursor global DB: ${err}`);
            }

            // ── Merge: global DB sessions take precedence (have AI responses) ─
            // Keep workspace-specific sessions only when they have no global entry.
            const globalById = new Map<string, Session>();
            for (const s of globalSessions) { globalById.set(s.id, s); }

            const merged: Session[] = [...globalSessions];
            for (const s of wsSessionsById.values()) {
                if (!globalById.has(s.id)) {
                    merged.push(s);
                }
            }

            return merged;
        } catch (err) {
            this.channel.appendLine(`[error] Failed to collect Cursor sessions: ${err}`);
            return [];
        }
    }

    /** Async: parse all Windsurf sessions by reading state.vscdb files across discovered workspaces. */
    async collectWindsurfSessionsAsync(
        onProgress?: (current: number, total: number) => void,
        _windsurfRootOverride?: string,
        selectedIds?: string[]
    ): Promise<Session[]> {
        const root = _windsurfRootOverride ?? resolveWindsurfStoragePath();
        try {
            const ws = await discoverWindsurfWorkspacesAsync(root);
            const workspaces = selectedIds
                ? ws.filter(w => selectedIds.includes(w.id))
                : ws;
            const total = workspaces.length;
            let current = 0;

            const wsResults = await Promise.all(workspaces.map(async (ws) => {
                const vscdbPath = require('path').join(ws.storageDir, 'state.vscdb');
                if (this._isKnownFile(vscdbPath)) {
                    current++;
                    onProgress?.(current, total);
                    return [] as Session[];
                }
                const parseResults = await parseWindsurfWorkspace(vscdbPath, ws.id, ws.workspacePath);
                current++;
                onProgress?.(current, total);

                const sessions: Session[] = [];
                for (const result of parseResults) {
                    if (result.errors.length > 0) {
                        this.channel.appendLine(
                            `[warn] Windsurf parse errors in ${vscdbPath}: ${result.errors.join('; ')}`
                        );
                    }
                    if (result.session.messages.length === 0 ||
                        result.session.createdAt === new Date(0).toISOString()) {
                        continue;
                    }
                    sessions.push(result.session);
                }
                return sessions;
            }));

            return wsResults.flat();
        } catch (err) {
            this.channel.appendLine(`[error] Failed to collect Windsurf sessions: ${err}`);
            return [];
        }
    }

    /**
     * Async: parse all Aider sessions by scanning VS Code workspace folders and
     * any user-configured extra roots for `.aider.chat.history.md` files.
     */
    async collectAiderSessionsAsync(
        onProgress?: (current: number, total: number) => void,
        _rootsOverride?: string[]
    ): Promise<Session[]> {
        try {
            const cfg = vscode.workspace.getConfiguration('chatwizard');
            const extraRoots = cfg.get<string[]>('aiderSearchRoots', []);
            const maxDepth   = cfg.get<number>('aiderSearchDepth', 3);

            const wsFolders = vscode.workspace.workspaceFolders?.map(f => f.uri.fsPath) ?? [];
            const roots = _rootsOverride ?? [...wsFolders, ...extraRoots];

            const infos = await discoverAiderHistoryFilesAsync(roots, maxDepth);
            const total = infos.length;
            let current = 0;

            const results = await Promise.all(infos.map(async (info) => {
                if (this._isKnownFile(info.historyFile)) {
                    current++;
                    onProgress?.(current, total);
                    return null;
                }
                const result = parseAiderHistory(info);
                current++;
                onProgress?.(current, total);
                if (result.errors.length > 0) {
                    this.channel.appendLine(`[warn] Aider parse errors in ${info.historyFile}: ${result.errors.join('; ')}`);
                }
                if (result.session.messages.length === 0 ||
                    result.session.createdAt === new Date(0).toISOString()) {
                    return null;
                }
                return result.session;
            }));

            return results.filter((s): s is Session => s !== null);
        } catch (err) {
            this.channel.appendLine(`[error] Failed to collect Aider sessions: ${err}`);
            return [];
        }
    }

    /** Async: parse all Antigravity conversations from the brain directory. */
    async collectAntigravitySessionsAsync(
        onProgress?: (current: number, total: number) => void,
        _brainRootOverride?: string
    ): Promise<Session[]> {
        const root = _brainRootOverride ?? resolveAntigravityBrainPath();
        try {
            const infos = await discoverAntigravityConversationsAsync(root);
            const total = infos.length;
            let current = 0;

            const results = await Promise.all(infos.map(async (info) => {
                if (this._isKnownFile(info.overviewFile)) {
                    current++;
                    onProgress?.(current, total);
                    return null;
                }
                const result = parseAntigravityConversation(info);
                current++;
                onProgress?.(current, total);
                if (result.errors.length > 0) {
                    this.channel.appendLine(`[warn] Antigravity parse errors in ${info.overviewFile}: ${result.errors.join('; ')}`);
                }
                if (result.session.messages.length === 0 ||
                    result.session.createdAt === new Date(0).toISOString()) {
                    return null;
                }
                return result.session;
            }));

            return results.filter((s): s is Session => s !== null);
        } catch (err) {
            this.channel.appendLine(`[error] Failed to collect Antigravity sessions: ${err}`);
            return [];
        }
    }

    /**
     * Async: parse all Antigravity JSON conversations from conversations/ directory.
     * Deduplication against brain/ sessions is handled at the call site.
     */
    async collectAntigravityJsonSessionsAsync(): Promise<Session[]> {
        try {
            const infos = await discoverAntigravityJsonConversationsAsync();
            const results = await Promise.all(infos.map(async (info): Promise<Session | null> => {
                if (this._isKnownFile(info.jsonFile)) { return null; }
                const result = parseAntigravityJsonConversation(info);
                if (result.errors.length > 0) {
                    this.channel.appendLine(`[antigravity-json] Parse errors for ${info.jsonFile}: ${result.errors.join('; ')}`);
                }
                return result.session;
            }));
            return results.filter((s): s is Session => s !== null);
        } catch (err) {
            this.channel.appendLine(`[error] Failed to collect Antigravity JSON sessions: ${err}`);
            return [];
        }
    }

    async collectContinueSessionsAsync(): Promise<Session[]> {
        try {
            const files = await discoverContinueSessionFilesAsync();
            const sessions: Session[] = [];
            for (const filePath of files) {
                if (this._isKnownFile(filePath)) { continue; }
                try {
                    const result = parseContinueSession(filePath);
                    if (result.errors.length > 0) {
                        this.channel.appendLine(`[continue] Parse errors for ${filePath}: ${result.errors.join('; ')}`);
                    }
                    if (result.session.messages.length > 0) { sessions.push(result.session); }
                } catch (err) {
                    this.channel.appendLine(`[continue] Failed to parse ${filePath}: ${err}`);
                }
            }
            this.channel.appendLine(`[continue] Indexed ${sessions.length} session(s)`);
            return sessions;
        } catch (err) {
            this.channel.appendLine(`[error] Failed to collect Continue.dev sessions: ${err}`);
            return [];
        }
    }

    async collectAmazonQSessionsAsync(): Promise<Session[]> {
        try {
            const files = await discoverAmazonQSessionFilesAsync();
            const sessions: Session[] = [];
            for (const filePath of files) {
                if (this._isKnownFile(filePath)) { continue; }
                try {
                    const result = parseAmazonQSession(filePath);
                    if (result.errors.length > 0) {
                        this.channel.appendLine(`[amazonq] Parse errors for ${filePath}: ${result.errors.join('; ')}`);
                    }
                    if (result.session.messages.length > 0) { sessions.push(result.session); }
                } catch (err) {
                    this.channel.appendLine(`[amazonq] Failed to parse ${filePath}: ${err}`);
                }
            }
            this.channel.appendLine(`[amazonq] Indexed ${sessions.length} session(s)`);
            return sessions;
        } catch (err) {
            this.channel.appendLine(`[error] Failed to collect Amazon Q sessions: ${err}`);
            return [];
        }
    }

    async collectTabnineSessionsAsync(): Promise<Session[]> {
        try {
            const files = await discoverTabnineConversationsAsync();
            const sessions: Session[] = [];
            for (const filePath of files) {
                if (this._isKnownFile(filePath)) { continue; }
                try {
                    const result = parseTabnineConversation(filePath);
                    if (result.errors.length > 0) {
                        this.channel.appendLine(`[tabnine] Parse errors for ${filePath}: ${result.errors.join('; ')}`);
                    }
                    if (result.session.messages.length > 0) { sessions.push(result.session); }
                } catch (err) {
                    this.channel.appendLine(`[tabnine] Failed to parse ${filePath}: ${err}`);
                }
            }
            this.channel.appendLine(`[tabnine] Indexed ${sessions.length} session(s)`);
            return sessions;
        } catch (err) {
            this.channel.appendLine(`[error] Failed to collect Tabnine sessions: ${err}`);
            return [];
        }
    }

    async collectGeminiSessionsAsync(): Promise<Session[]> {
        try {
            const files = await discoverGeminiCodeAssistSessionFilesAsync();
            const sessions: Session[] = [];
            for (const filePath of files) {
                if (this._isKnownFile(filePath)) { continue; }
                try {
                    const result = parseGeminiCodeAssistSession(filePath);
                    if (result.errors.length > 0) {
                        this.channel.appendLine(`[gemini] Parse errors for ${filePath}: ${result.errors.join('; ')}`);
                    }
                    if (result.session.messages.length > 0) { sessions.push(result.session); }
                } catch (err) {
                    this.channel.appendLine(`[gemini] Failed to parse ${filePath}: ${err}`);
                }
            }
            this.channel.appendLine(`[gemini] Indexed ${sessions.length} session(s)`);
            return sessions;
        } catch (err) {
            this.channel.appendLine(`[error] Failed to collect Gemini Code Assist sessions: ${err}`);
            return [];
        }
    }

    /**
     * Feature 25 (follow-up) — attach `gitContext` to sessions that have none.
     *
     * Chat files of Cline / Roo / Claude / … do not record a branch, and the
     * SQLite session cache does not store `gitContext`, so a warm start left
     * every cached chat under **[no branch recorded]** in Group by Branch.
     *
     * The branch is reconstructed from the repository's HEAD reflog at the
     * session's last-activity timestamp — a chat from three branches ago is
     * attributed to the branch that was checked out *then*, not to today's HEAD.
     * When the reflog does not reach back that far (fresh clone, git missing)
     * the current HEAD is used as a fallback.
     *
     * Copilot sessions are skipped: their branch comes from Chronicle
     * (`chronicleData.branch`) and must not be overwritten by a guess.
     *
     * @returns the sessions that received a git context (mutated in place).
     */
    private async _enrichSessionsWithGitContextAsync(sessions: Session[]): Promise<Session[]> {
        const pending = sessions.filter(s => s.workspacePath && !s.gitContext && !s.chronicleData?.branch);
        if (pending.length === 0) { return []; }

        const byPath = new Map<string, Session[]>();
        for (const session of pending) {
            const workspacePath = session.workspacePath as string;
            const list = byPath.get(workspacePath);
            if (list) { list.push(session); } else { byPath.set(workspacePath, [session]); }
        }

        const enriched: Session[] = [];
        await Promise.all(Array.from(byPath.entries()).map(async ([workspacePath, list]) => {
            // Current HEAD is only needed for sessions the reflog cannot date.
            let head: GitContext | undefined;
            let headFetched = false;

            for (const session of list) {
                const branch = await this._gitContextCache.getBranchAtAsync(workspacePath, session.updatedAt);
                if (branch) {
                    session.gitContext = { branch, repoRoot: workspacePath };
                    enriched.push(session);
                    continue;
                }
                if (!headFetched) {
                    head = await this._gitContextCache.getOrFetch(workspacePath);
                    headFetched = true;
                }
                if (head?.branch) {
                    session.gitContext = head;
                    enriched.push(session);
                }
            }
        }));
        return enriched;
    }

    /**
     * Rebuild `gitContext` for sessions restored from the SQLite cache.
     *
     * Called (fire-and-forget) by {@link start} when the index came from cache,
     * so **Group by Branch** is correct without waiting for a full re-parse of
     * the chat history. One `git reflog` read per repository, cached for the
     * lifetime of the watcher's git-context cache.
     */
    async backfillGitContextAsync(): Promise<void> {
        try {
            const all = this.index.getAllSummaries()
                .map(s => this.index.get(s.id))
                .filter((s): s is Session => s !== undefined);
            const enriched = await this._enrichSessionsWithGitContextAsync(all);
            if (enriched.length === 0) { return; }
            // One notification for the whole batch: the tree refreshes once.
            this.index.batchUpsert(enriched);
            this.channel.appendLine(`[git] Attached branch context to ${enriched.length} cached session(s)`);
        } catch (err) {
            this.channel.appendLine(`[git] Error backfilling branch context: ${err}`);
        }
    }

    /**
     * Discovers all Chronicle session-store.db files, reads their checkpoints,
     * and calls `mergeChronicleData` on the session index.
     * Best-effort: any individual DB that fails is silently skipped.
     */
    async mergeChronicleDataAsync(): Promise<void> {
        try {
            const dbs = await discoverChronicleDbsAsync();
            if (dbs.length === 0) {
                this.channel.appendLine('[chronicle] No session-store.db found — Copilot Chronicle not active for this workspace');
                return;
            }

            // One record per session, built from both tables of every DB: a chat
            // can have a branch without a checkpoint, and vice versa.
            const dataBySession = new Map<string, ChronicleData>();
            const ensure = (sessionId: string): ChronicleData => {
                let data = dataBySession.get(sessionId);
                if (!data) {
                    data = {
                        overview: null,
                        workDone: null,
                        technicalDetails: null,
                        nextSteps: null,
                        createdAt: null,
                    };
                    dataBySession.set(sessionId, data);
                }
                return data;
            };

            for (const { dbPath } of dbs) {
                const checkpoints = await readChronicleCheckpoints(dbPath);
                for (const cp of checkpoints) {
                    Object.assign(ensure(cp.sessionId), {
                        overview:         cp.overview,
                        workDone:         cp.workDone,
                        technicalDetails: cp.technicalDetails,
                        nextSteps:        cp.nextSteps,
                        createdAt:        cp.createdAt,
                        importantFiles:   cp.importantFiles,
                    });
                }

                // Copilot's own record of the branch a chat ran on. This used to be
                // ignored, which is why Group by Branch filed every Copilot chat
                // under "[no branch recorded]" even when Chronicle knew the branch.
                const metas = await readChronicleSessions(dbPath);
                for (const meta of metas) {
                    const data = ensure(meta.sessionId);
                    if (meta.branch) { data.branch = meta.branch; }
                    if (meta.repository) { data.repository = meta.repository; }
                }
            }

            const entries = Array.from(dataBySession.entries())
                .map(([sessionId, data]) => ({ sessionId, data }));

            if (entries.length > 0) {
                this.index.mergeChronicleData(entries);
                const withBranch = entries.filter(e => e.data.branch).length;
                this.channel.appendLine(
                    `[chronicle] Merged ${entries.length} checkpoint(s) — ${withBranch} with branch data`
                );
            }
        } catch (err) {
            this.channel.appendLine(`[chronicle] Error merging Chronicle data: ${err}`);
        }
    }

    /** Synchronous collectors kept for internal use by live-update code paths. */
    private collectClaudeSessions(): Session[] {
        const sessions: Session[] = [];
        const claudeProjectsDir = resolveClaudeProjectsPath();

        try {
            if (!fs.existsSync(claudeProjectsDir)) {
                return sessions;
            }

            // SEC-6: resolve base to defend against symlink traversal
            const resolvedBase = (() => { try { return fs.realpathSync(claudeProjectsDir); } catch { return claudeProjectsDir; } })();

            const projectDirs = fs.readdirSync(claudeProjectsDir, { withFileTypes: true });

            for (const projectDir of projectDirs) {
                if (!projectDir.isDirectory()) { continue; }

                const projectPath = path.join(claudeProjectsDir, projectDir.name);

                try {
                    const files = fs.readdirSync(projectPath, { withFileTypes: true });

                    for (const file of files) {
                        if (!file.isFile() || !file.name.endsWith('.jsonl')) { continue; }

                        const filePath = path.join(projectPath, file.name);
                        if (!ChatWizardWatcher._isSafeFilePath(resolvedBase, filePath)) {
                            this.channel.appendLine(`[security] Skipping ${filePath}: resolves outside base directory`);
                            continue;
                        }
                        const session = this.parseFile(filePath, 'claude');
                        if (session) { sessions.push(session); }
                    }
                } catch (err) {
                    this.channel.appendLine(`[error] Failed to read Claude project directory ${projectPath}: ${err}`);
                }
            }
        } catch (err) {
            this.channel.appendLine(`[error] Failed to collect Claude sessions: ${err}`);
        }

        return sessions;
    }

    private collectCopilotSessions(): Session[] {
        const sessions: Session[] = [];

        try {
            const workspaces = discoverCopilotWorkspaces();
            for (const workspace of workspaces) {
                try {
                    // SEC-6: resolve base to defend against symlink traversal
                    const resolvedBase = (() => { try { return fs.realpathSync(workspace.storageDir); } catch { return workspace.storageDir; } })();
                    const sessionFiles = listSessionFiles(workspace.storageDir);
                    for (const filePath of sessionFiles) {
                        if (!ChatWizardWatcher._isSafeFilePath(resolvedBase, filePath)) {
                            this.channel.appendLine(`[security] Skipping ${filePath}: resolves outside workspace storage`);
                            continue;
                        }
                        const session = this.parseFile(filePath, 'copilot', workspace.workspaceId, workspace.workspacePath);
                        if (session) { sessions.push(session); }
                    }
                } catch (err) {
                    this.channel.appendLine(
                        `[error] Failed to collect Copilot sessions for workspace ${workspace.workspaceId}: ${err}`
                    );
                }
            }
        } catch (err) {
            this.channel.appendLine(`[error] Failed to discover Copilot workspaces: ${err}`);
        }

        return sessions;
    }

    /**
     * Parses one Claude JSONL transcript, reading only the appended bytes when the
     * previous parse of the *same* file is still held (audit HP‑5).
     *
     * A live chat appends a line (or a few) every turn. Without this, each
     * debounced change re-read and re-parsed the whole file — the longer the chat,
     * the slower every append, which is the tail-latency half of why long agent
     * sessions felt heavy. The resume anchor is dropped (and the file read whole)
     * whenever the file could have been rewritten, so correctness never depends on
     * the transcript being append-only: `parseClaudeSession` itself verifies the
     * head fingerprint and the line boundary before it trusts the offset.
     *
     * @param filePath     Absolute path to the `.jsonl` transcript.
     * @param maxLineChars Oversized-line limit (`chatwizard.maxLineLengthChars`).
     */
    private _parseClaudeTranscript(filePath: string, maxLineChars: number): ClaudeParseResult {
        const anchor = this._jsonlAnchors.get(filePath);
        const result = parseClaudeSession(
            filePath,
            maxLineChars,
            anchor ? { previous: anchor.result.session, state: anchor.state } : undefined
        );

        if (result.anchor) {
            // LRU: re-insert so the transcripts being appended to stay anchored.
            this._jsonlAnchors.delete(filePath);
            this._jsonlAnchors.set(filePath, { result, state: result.anchor });
            while (this._jsonlAnchors.size > ChatWizardWatcher.MAX_JSONL_ANCHORS) {
                const oldest = this._jsonlAnchors.keys().next();
                if (oldest.done) { break; }
                this._jsonlAnchors.delete(oldest.value);
            }
        } else {
            this._jsonlAnchors.delete(filePath);
        }

        if (anchor && result.tailParsed) {
            this.channel.appendLine(
                `[live] tail-parsed claude session ${result.session.id} ` +
                `(${result.session.messages.length} message(s), ` +
                `${result.session.fileSizeBytes ?? 0} byte transcript)`
            );
        }
        return result;
    }

    /**
     * Parse a single session file and return the Session object, or null if it
     * should be skipped (empty, epoch-dated, or parse error).
     * Does NOT modify the index — call index.upsert() or batchUpsert() separately.
     */
    private parseFile(
        filePath: string,
        source: SessionSource,
        workspaceId?: string,
        workspacePath?: string
    ): Session | null {
        try {
            if (source === 'claude') {
                const maxLineChars = vscode.workspace.getConfiguration('chatwizard')
                    .get<number>('maxLineLengthChars', DEFAULT_MAX_LINE_CHARS);
                const result = this._parseClaudeTranscript(filePath, maxLineChars);
                if (result.errors.length > 0) {
                    const key = `${filePath}:${result.errors.join(';')}`;
                    if (!this._loggedParseWarnings.has(key)) {
                        this._loggedParseWarnings.add(key);
                        this.channel.appendLine(`[warn] Parse errors in ${filePath}: ${result.errors.join('; ')}`);
                    }
                }
                // `session.parseErrors` is set by the parser itself (real errors
                // plus one summary line for skipped oversized lines), so the
                // banner, the ⚠ decoration and the cache all agree on it.
                if (result.session.messages.length === 0 || result.session.createdAt === new Date(0).toISOString()) {
                    // Nothing usable in the file: drop the anchor too, so a file that
                    // later becomes a real transcript is read from the start.
                    this._jsonlAnchors.delete(filePath);
                    return null;
                }
                return result.session;
            } else if (source === 'copilot') {
                const result = parseCopilotSession(filePath, workspaceId!, workspacePath);
                if (result.errors.length > 0) {
                    const key = `${filePath}:${result.errors.join(';')}`;
                    if (!this._loggedParseWarnings.has(key)) {
                        this._loggedParseWarnings.add(key);
                        this.channel.appendLine(`[warn] Parse errors in ${filePath}: ${result.errors.join('; ')}`);
                    }
                }
                if (result.session.messages.length === 0) {
                    return null;
                }
                return result.session;
            }
        } catch (err) {
            this.channel.appendLine(`[error] Failed to parse file ${filePath}: ${err}`);
        }
        return null;
    }

    /**
     * Writes the lines describing one parse pass — the capped-transcript line and
     * the (non-fatal) parse-errors line — suppressing repeats.
     *
     * Both statements are stable for a given transcript state, and the
     * agent-host handler re-parses on a 500 ms debounce *while the agent writes*,
     * so an unguarded `appendLine` would repeat the same sentence on every
     * append of a chat that is merely large or mildly damaged. The fingerprint is
     * the whole line, so a *new* problem (a worse truncation, another bad line)
     * still gets through.
     */
    private _logParseProblems(input: Parameters<typeof parseProblemLogLines>[0]): void {
        for (const line of parseProblemLogLines(input)) {
            if (this._loggedParseWarnings.has(line)) { continue; }
            this._loggedParseWarnings.add(line);
            this.channel.appendLine(line);
        }
    }

    /**
     * Runs a background callback without letting a transient failure reach the
     * extension host as an *uncaught error*.
     *
     * Every live handler below runs from a debounce `setTimeout` or a `void`ed
     * promise, so there is no caller left to catch a throw: a cache DB locked by
     * another window, a file that vanished mid-parse, an unreadable transcript.
     * VS Code reports those as extension-host uncaught errors (the counter in
     * *Show Running Extensions*) with nothing but a stack trace. These handlers
     * are background refreshes — the transcripts stay the source of truth — so
     * the failure goes to our own channel and the watcher keeps running.
     */
    private _runBackground(what: string, fn: () => void): void {
        try {
            fn();
        } catch (err) {
            this._warnBackground(what, err);
        }
    }

    /** Reports a background task failure on the Chat Wizard channel (never throws). */
    private _warnBackground(what: string, err: unknown): void {
        const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
        this.channel.appendLine(
            `[warn] ${what} failed (non-fatal — retried on the next change): ${detail}`
        );
    }

    /** Wires in a live session tracker that gets notified on every non-batch upsert. */
    public setLiveTracker(tracker: LiveSessionTracker): void {
        this._liveTracker = tracker;
    }

    /** Feature 24: Set the cache manager for incremental parsing. */
    setCacheManager(cm: ICacheManager | undefined): void {
        this._cacheManager = cm;
    }

    /**
     * Feature 24: Check if a file has changed since last parse using the cache's parse_state.
     * Returns true when the file is unchanged and can be skipped (session is already in index).
     */
    private _isFileUnchanged(filePath: string): boolean {
        if (!this._cacheManager) { return false; }
        try {
            const stat = fs.statSync(filePath);
            const state = this._cacheManager.getParseState(filePath);
            if (!state) { return false; }
            // Compare mtime and size — if both match, the file hasn't changed
            const mtimeMs = stat.mtimeMs;
            const size = stat.size;
            return Math.abs(state.lastMtime - mtimeMs) < 100 && state.lastSize === size;
        } catch {
            return false;
        }
    }

    /**
     * Feature 24: After parsing a file successfully, update the parse state in the cache.
     */
    private _updateParseState(filePath: string, source: string): void {
        if (!this._cacheManager) { return; }
        try {
            const stat = fs.statSync(filePath);
            this._cacheManager.setParseState(filePath, {
                filePath,
                source,
                lastMtime: stat.mtimeMs,
                lastSize: stat.size,
                lastOffset: stat.size, // For JSONL: full file parsed
            });
        } catch { /* ignore */ }
    }

    /**
     * Re-read and re-index a session by its ID.
     * Called by `/referMessage` to guarantee the index is up-to-date before a turn lookup.
     */
    public refreshSessionById(sessionId: string): void {
        const session = this.index.get(sessionId);
        if (!session?.filePath) { return; }
        this.indexFile(session.filePath, session.source, session.workspaceId, session.workspacePath)
            .catch((err) => this._warnBackground(`re-index of ${session.filePath}`, err));
    }

    /**
     * Live-path workspace scoping.
     *
     * The batch collector (`buildInitialIndex`) and the cache restore
     * (`CacheManager.loadAll`) filter by workspace scope, but the incremental
     * handlers below write straight into the index. Cline 4.x (and Claude,
     * Cursor, Windsurf) keep their sessions in machine-global stores, so without
     * this check a chat being written in another window/repository would appear
     * in *this* window's Sessions view. See `isSessionInScope` for the rules.
     */
    private _isInScope(session: Session): boolean {
        return isSessionInScope(
            session,
            this.scopeManager.getEffectiveIds(),
            this.scopeManager.getEffectivePaths()
        );
    }

    /**
     * Drops an out-of-scope session from the index (it may have been indexed
     * before a scope change or by an older build) and records the reason.
     *
     * The drop happens on every call — a live chat of another workspace is
     * re-delivered on each write — but the log line is emitted only once per
     * (label, session, workspace): see `_loggedOutOfScope`.
     */
    private _skipOutOfScope(
        session: Pick<Session, 'id' | 'workspaceId' | 'workspacePath'>,
        label: string
    ): void {
        this.index.remove(session.id);
        const workspace = session.workspacePath ?? session.workspaceId;
        const key = `${label}:${session.id}:${workspace}`;
        if (this._loggedOutOfScope.has(key)) { return; }
        this._loggedOutOfScope.add(key);
        this.channel.appendLine(
            `[live] skipped out-of-scope ${label} session ${session.id} ` +
            `(workspace: ${workspace})`
        );
    }

    /** Parse and immediately upsert a single file into the index (used for live file-change events). */
    private async indexFile(
        filePath: string,
        source: SessionSource,
        workspaceId?: string,
        workspacePath?: string
    ): Promise<Session | undefined> {
        const session = this.parseFile(filePath, source, workspaceId, workspacePath);
        if (session) {
            if (!this._isInScope(session)) {
                this._skipOutOfScope(session, source);
                return undefined;
            }
            // Feature 25: Attach git context (branch + commit) at index time.
            // Try the session's own workspacePath first, then fall back to the configured workspace.
            const wsPath = session.workspacePath ?? workspacePath;
            if (!session.gitContext && wsPath) {
                const gitCtx = await this._gitContextCache.getOrFetch(wsPath);
                if (gitCtx) { session.gitContext = gitCtx; }
            }
            this.index.upsert(session);
            return session;
        } else {
            this.channel.appendLine(`[skip] empty/epoch session ${filePath}`);
            return undefined;
        }
    }

    private async onClineFileChanged(uri: vscode.Uri): Promise<void> {
        // The watched file is api_conversation_history.json; its parent is the task dir.
        const taskDir = path.dirname(uri.fsPath);
        const taskId = path.basename(taskDir);
        const result = await parseClineTask(taskDir);
        this._logParseProblems({
            source: 'Cline',
            where: taskDir,
            errors: result.errors,
            truncation: result.session.truncated
                ? { truncation: result.session.truncated }
                : undefined,
        });
        if (!isIndexableSession(result.session)) {
            this.channel.appendLine(`[skip] empty/epoch cline session ${taskId}`);
            return;
        }
        if (!this._isInScope(result.session)) {
            this._skipOutOfScope(result.session, 'cline');
            return;
        }
        const before = this.index.size;
        this.index.upsert(result.session);
        this._liveTracker?.record(result.session.source, result.session.id);
        const verb = this.index.size > before ? 'added' : 'updated';
        this.channel.appendLine(`[live] ${verb} cline session ${taskId}`);
    }

    /**
     * Live update for a Copilot agent-host session directory.
     *
     * The transcript is appended to on every turn, so parses are debounced per
     * session directory (same mechanism the native directory watchers use).
     */
    private onCopilotAgentFileChanged(uri: vscode.Uri): void {
        const sessionDir = path.dirname(uri.fsPath);
        const prev = this._nodeDebounceMap.get(sessionDir);
        if (prev) { clearTimeout(prev); }
        this._nodeDebounceMap.set(sessionDir, setTimeout(() => {
            this._nodeDebounceMap.delete(sessionDir);
            this._runBackground(
                `copilot agent refresh of ${sessionDir}`,
                () => this.onCopilotAgentSessionDirChanged(sessionDir)
            );
        }, 500));
    }

    private onCopilotAgentSessionDirChanged(sessionDir: string): void {
        const sessionId = path.basename(sessionDir);
        // Scope pre-check before the transcript is read.
        //
        // `~/.copilot/session-state` is machine-global, so a chat running in
        // *another* window re-triggers this handler on every append, and its
        // `events.jsonl` can be tens of megabytes (the parser reads up to 50 MB
        // of it). The ~300-byte `workspace.yaml` already carries the `cwd` the
        // parser resolves `workspacePath` from, so an out-of-scope chat is
        // dropped without touching the transcript at all. Falls through to the
        // full parse whenever the yaml does not declare a path (the parser then
        // falls back to the transcript's `session.start` context).
        const declared = readCopilotAgentWorkspaceMeta(sessionDir);
        const declaredPath = declared['cwd'] || declared['git_root'];
        if (declaredPath && !isPathInScope(declaredPath, this.scopeManager.getEffectivePaths())) {
            this._skipOutOfScope(
                { id: sessionId, workspaceId: 'copilot-agent', workspacePath: declaredPath },
                'copilot agent'
            );
            return;
        }
        const result = parseCopilotAgentSession(sessionDir);
        this._logParseProblems({
            source: 'Copilot agent',
            where: sessionDir,
            errors: result.errors,
            truncation: result.session.truncated
                ? { fileName: 'events.jsonl', truncation: result.session.truncated }
                : undefined,
        });
        if (result.session.messages.length === 0 ||
            result.session.createdAt === new Date(0).toISOString()) {
            this.channel.appendLine(`[skip] empty/epoch copilot agent session ${sessionId}`);
            return;
        }
        // `~/.copilot/session-state` is machine-global: without this check a
        // chat opened in another workspace would be indexed live in *this*
        // window (every agent-host chat shares the `copilot-agent` id, so the
        // id rule alone cannot tell them apart — they are scoped by `cwd`).
        if (!this._isInScope(result.session)) {
            this._skipOutOfScope(result.session, 'copilot agent');
            return;
        }
        const before = this.index.size;
        this.index.upsert(result.session);
        this._liveTracker?.record(result.session.source, result.session.id);
        const verb = this.index.size > before ? 'added' : 'updated';
        this.channel.appendLine(`[live] ${verb} copilot agent session ${sessionId}`);
    }

    /**
     * Live update for a Cline 4.x session (`~/.cline/data/sessions/<id>/`).
     *
     * Both files in the session directory are watched, and the transcript is
     * rewritten on every agent turn — so the parse is debounced per session
     * directory (the same mechanism the native directory watchers use).
     */
    private onClineV4FileChanged(uri: vscode.Uri): void {
        const sessionDir = path.dirname(uri.fsPath);
        const prev = this._nodeDebounceMap.get(sessionDir);
        if (prev) { clearTimeout(prev); }
        this._nodeDebounceMap.set(sessionDir, setTimeout(() => {
            this._nodeDebounceMap.delete(sessionDir);
            this.onClineV4SessionDirChanged(sessionDir)
                .catch((err) => this._warnBackground(`cline 4.x refresh of ${sessionDir}`, err));
        }, 500));
    }

    private async onClineV4SessionDirChanged(sessionDir: string): Promise<void> {
        const sessionId = path.basename(sessionDir);
        const result = await parseClineV4Session(sessionDir);
        this._logParseProblems({
            source: 'Cline 4.x',
            where: sessionDir,
            errors: result.errors,
            truncation: result.session.truncated
                ? { truncation: result.session.truncated }
                : undefined,
        });
        if (!isIndexableSession(result.session)) {
            this.channel.appendLine(`[skip] empty/epoch cline 4.x session ${sessionId}`);
            return;
        }
        if (!this._isInScope(result.session)) {
            this._skipOutOfScope(result.session, 'cline 4.x');
            return;
        }
        const before = this.index.size;
        this.index.upsert(result.session);
        this._liveTracker?.record(result.session.source, result.session.id);
        const verb = this.index.size > before ? 'added' : 'updated';
        this.channel.appendLine(`[live] ${verb} cline 4.x session ${sessionId}`);
    }

    private async onRooCodeFileChanged(uri: vscode.Uri): Promise<void> {
        const taskDir = path.dirname(uri.fsPath);
        const taskId = path.basename(taskDir);
        const result = await parseClineTask(taskDir, undefined, 'roocode');
        this._logParseProblems({
            source: 'Roo Code',
            where: taskDir,
            errors: result.errors,
            truncation: result.session.truncated
                ? { truncation: result.session.truncated }
                : undefined,
        });
        if (!isIndexableSession(result.session)) {
            this.channel.appendLine(`[skip] empty/epoch roocode session ${taskId}`);
            return;
        }
        if (!this._isInScope(result.session)) {
            this._skipOutOfScope(result.session, 'roocode');
            return;
        }
        const before = this.index.size;
        this.index.upsert(result.session);
        this._liveTracker?.record(result.session.source, result.session.id);
        const verb = this.index.size > before ? 'added' : 'updated';
        this.channel.appendLine(`[live] ${verb} roocode session ${taskId}`);
    }

    private async onCursorFileChanged(uri: vscode.Uri): Promise<void> {
        const vscdbPath = uri.fsPath;
        // workspaceId is the hash directory name (parent of state.vscdb)
        const workspaceId = path.basename(path.dirname(vscdbPath));
        // Try to resolve workspacePath from workspace.json in the same directory
        let workspacePath: string | undefined;
        try {
            const wsJson = path.join(path.dirname(vscdbPath), 'workspace.json');
            const raw = require('fs').readFileSync(wsJson, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed.folder) {
                let decoded = decodeURIComponent(parsed.folder.replace('file://', ''));
                if (process.platform === 'win32' && decoded.startsWith('/')) {
                    decoded = decoded.slice(1);
                }
                workspacePath = decoded;
            }
        } catch {
            // workspace.json missing or unreadable — workspacePath stays undefined
        }

        // ── Parse workspace-specific vscdb for composer metadata ─────────────
        const wsParseResults = await parseCursorWorkspace(vscdbPath, workspaceId, workspacePath);
        const composerIdToWsInfo = new Map<string, { workspaceId: string; workspacePath: string | undefined }>();
        const wsSessionsById = new Map<string, typeof wsParseResults[0]['session']>();
        for (const result of wsParseResults) {
            if (result.errors.length > 0) {
                this.channel.appendLine(`[warn] Cursor parse errors in ${vscdbPath}: ${result.errors.join('; ')}`);
            }
            if (result.session.id && !result.session.id.endsWith('-cursor-error')) {
                composerIdToWsInfo.set(result.session.id, { workspaceId, workspacePath });
                wsSessionsById.set(result.session.id, result.session);
            }
        }

        // ── Re-read global DB and merge (global has AI responses) ────────────
        const globalDbPath = getCursorGlobalDbPath();
        const globalById = new Map<string, typeof wsParseResults[0]['session']>();
        try {
            const globalResults = await parseCursorGlobalDb(globalDbPath);
            for (const result of globalResults) {
                if (result.session.messages.length === 0 ||
                    result.session.createdAt === new Date(0).toISOString()) { continue; }
                const wsInfo = composerIdToWsInfo.get(result.session.id);
                if (wsInfo) {
                    result.session.workspaceId  = wsInfo.workspaceId;
                    result.session.workspacePath = wsInfo.workspacePath;
                }
                // Only index sessions belonging to this workspace vscdb
if (composerIdToWsInfo.has(result.session.id)) {
                    globalById.set(result.session.id, result.session);
                }
            }
} catch {
            // Global DB unavailable — fall through to workspace-only sessions
        }

        const keepIds = new Set<string>();
        let upsertCount = 0;

        // Global DB sessions take precedence
        for (const session of globalById.values()) {
            if (!this._isInScope(session)) {
                this._skipOutOfScope(session, 'cursor');
                continue;
            }
            keepIds.add(session.id);
            this.index.upsert(session);
            this._liveTracker?.record(session.source, session.id);
            upsertCount++;
        }

        // Workspace-only sessions (no global DB entry) — only if non-empty
        for (const session of wsSessionsById.values()) {
            if (!globalById.has(session.id)) {
                if (session.messages.length === 0 ||
                    session.createdAt === new Date(0).toISOString()) { continue; }
                if (!this._isInScope(session)) {
                    this._skipOutOfScope(session, 'cursor');
                    continue;
                }
                keepIds.add(session.id);
                this.index.upsert(session);
                this._liveTracker?.record(session.source, session.id);
                upsertCount++;
            }
        }

        this.index.removeSessionsForStateFileNotIn(vscdbPath, 'cursor', keepIds);
        this.channel.appendLine(`[live] cursor updated ${upsertCount} session(s) from ${vscdbPath}`);
    }

    private async onWindsurfFileChanged(uri: vscode.Uri): Promise<void> {
        const vscdbPath = uri.fsPath;
        // workspaceId is the hash directory name (parent of state.vscdb)
        const workspaceId = path.basename(path.dirname(vscdbPath));
        // Try to resolve workspacePath from workspace.json in the same directory
        let workspacePath: string | undefined;
        try {
            const wsJson = path.join(path.dirname(vscdbPath), 'workspace.json');
            const raw = require('fs').readFileSync(wsJson, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed.folder) {
                let decoded = decodeURIComponent(parsed.folder.replace('file://', ''));
                if (process.platform === 'win32' && decoded.startsWith('/')) {
                    decoded = decoded.slice(1);
                }
                workspacePath = decoded;
            }
        } catch {
            // workspace.json missing or unreadable — workspacePath stays undefined
        }

        const parseResults = await parseWindsurfWorkspace(vscdbPath, workspaceId, workspacePath);
        const keepIds = new Set<string>();
        let upsertCount = 0;
        for (const result of parseResults) {
            if (result.errors.length > 0) {
                this.channel.appendLine(
                    `[warn] Windsurf parse errors in ${vscdbPath}: ${result.errors.join('; ')}`
                );
            }
            if (result.session.messages.length === 0 ||
                result.session.createdAt === new Date(0).toISOString()) {
                continue;
            }
            if (!this._isInScope(result.session)) {
                this._skipOutOfScope(result.session, 'windsurf');
                continue;
            }
            keepIds.add(result.session.id);
            this.index.upsert(result.session);
            this._liveTracker?.record(result.session.source, result.session.id);
            upsertCount++;
        }
        this.index.removeSessionsForStateFileNotIn(vscdbPath, 'windsurf', keepIds);
        this.channel.appendLine(`[live] windsurf updated ${upsertCount} session(s) from ${vscdbPath}`);
    }

    private onAiderFileChanged(uri: vscode.Uri): void {
        const historyFile = uri.fsPath;
        const workspacePath = require('path').dirname(historyFile);
        const configFile = (() => {
            const candidate = require('path').join(workspacePath, '.aider.conf.yml');
            try { require('fs').accessSync(candidate); return candidate; } catch { return undefined; }
        })();
        const result = parseAiderHistory({ historyFile, workspacePath, configFile });
        if (result.errors.length > 0) {
            this.channel.appendLine(`[warn] Aider parse errors in ${historyFile}: ${result.errors.join('; ')}`);
        }
        if (result.session.messages.length === 0 ||
            result.session.createdAt === new Date(0).toISOString()) {
            this.channel.appendLine(`[skip] empty/epoch aider session ${historyFile}`);
            return;
        }
        if (!this._isInScope(result.session)) {
            this._skipOutOfScope(result.session, 'aider');
            return;
        }
        const before = this.index.size;
        this.index.upsert(result.session);
        this._liveTracker?.record(result.session.source, result.session.id);
        const verb = this.index.size > before ? 'added' : 'updated';
        this.channel.appendLine(`[live] ${verb} aider session ${historyFile}`);
    }

    private async onAntigravityFileChanged(uri: vscode.Uri): Promise<void> {
        const brainRoot = resolveAntigravityBrainPath();
        const resolvedBase = await fs.promises.realpath(brainRoot).catch(() => brainRoot);
        const overviewFile = await fs.promises.realpath(uri.fsPath).catch(() => uri.fsPath);
        if (!(await ChatWizardWatcher._isSafeFilePathAsync(resolvedBase, overviewFile))) {
            this.channel.appendLine(`[warn] Unsafe file path detected: ${overviewFile}`);
            return;
        }
        // UUID is the directory three levels above overview.txt:
        //   <brainRoot>/<uuid>/.system_generated/logs/overview.txt
        const conversationId = path.basename(path.dirname(path.dirname(path.dirname(overviewFile))));
        const result = parseAntigravityConversation({ conversationId, overviewFile });
        if (result.errors.length > 0) {
            this.channel.appendLine(`[warn] Antigravity parse errors in ${overviewFile}: ${result.errors.join('; ')}`);
        }
        if (result.session.messages.length === 0 ||
            result.session.createdAt === new Date(0).toISOString()) {
            this.channel.appendLine(`[skip] empty/epoch antigravity session ${conversationId}`);
            return;
        }
        const before = this.index.size;
        this.index.upsert(result.session);
        this._liveTracker?.record(result.session.source, result.session.id);
        const verb = this.index.size > before ? 'added' : 'updated';
        this.channel.appendLine(`[live] ${verb} antigravity session ${conversationId}`);
    }

    private async onAntigravityJsonFileChanged(uri: vscode.Uri): Promise<void> {
        const conversationsRoot = getAntigravityConversationsRoot();
        const resolvedBase = await fs.promises.realpath(conversationsRoot).catch(() => conversationsRoot);
        const jsonFile = await fs.promises.realpath(uri.fsPath).catch(() => uri.fsPath);
        if (!(await ChatWizardWatcher._isSafeFilePathAsync(resolvedBase, jsonFile))) {
            this.channel.appendLine(`[warn] Unsafe file path (antigravity-json): ${jsonFile}`);
            return;
        }
        const conversationId = path.basename(jsonFile, '.json');
        // Deduplication: skip if already indexed from brain/
        const existing = this.index.get(conversationId);
        if (existing && existing.subSource !== 'conversations') {
            return; // brain/ version wins
        }
        const result = parseAntigravityJsonConversation({ conversationId, jsonFile });
        if (result.errors.length > 0) {
            this.channel.appendLine(`[warn] Antigravity JSON parse errors in ${jsonFile}: ${result.errors.join('; ')}`);
        }
        const before = this.index.size;
        this.index.upsert(result.session);
        this._liveTracker?.record(result.session.source, result.session.id);
        const verb = this.index.size > before ? 'added' : 'updated';
        this.channel.appendLine(`[live] ${verb} antigravity-json session ${conversationId}`);
    }

    private async onContinueFileChanged(uri: vscode.Uri): Promise<void> {
        try {
            const result = parseContinueSession(uri.fsPath);
            if (result.session.messages.length > 0) {
                this.index.upsert(result.session);
                this._liveTracker?.record(result.session.source, result.session.id);
                this.channel.appendLine(`[live] updated continue session ${result.session.id}`);
            }
        } catch (err) {
            this.channel.appendLine(`[live] Failed to parse continue file ${uri.fsPath}: ${err}`);
        }
    }

    private async onFileChanged(
        uri: vscode.Uri,
        source: SessionSource,
        workspaceId?: string,
        workspacePath?: string
    ): Promise<void> {
        const before = this.index.size;
        const session = await this.indexFile(uri.fsPath, source, workspaceId, workspacePath);
        // `undefined` means skipped (out of workspace scope, or empty/epoch) —
        // `indexFile` already logged the reason, so don't claim an update.
        if (!session) { return; }
        this._liveTracker?.record(session.source, session.id);
        const sessionId = path.basename(uri.fsPath, '.jsonl');
        const verb = this.index.size > before ? 'added' : 'updated';
        this.channel.appendLine(`[live] ${verb} session ${sessionId} (${source})`);
    }
}

/**
 * Applies the `chatwizard.oldestSessionDate` and `chatwizard.maxSessions` settings
 * to a collected batch of sessions, returning the filtered/trimmed list.
 *
 * - `oldestSessionDate` (YYYY-MM-DD): sessions whose `createdAt` date portion is
 *   strictly before this date are excluded. Time is ignored; comparison is by date only.
 * - `maxSessions` (positive integer): after the date filter, only the N most recently
 *   updated sessions are kept. 0 or negative = no limit.
 */
function applySessionFilters(
    sessions: Session[],
    cfg: vscode.WorkspaceConfiguration,
    channel: vscode.OutputChannel
): Session[] {
    const oldestDate = cfg.get<string>('oldestSessionDate', '').trim();
    const maxSessions = cfg.get<number>('maxSessions', 0);

    let result = sessions;

    if (oldestDate) {
        const before = result.length;
        result = result.filter(s => s.updatedAt.slice(0, 10) >= oldestDate);
        const dropped = before - result.length;
        channel.appendLine(`[Chat Wizard] Date filter (>= ${oldestDate}): kept ${result.length}, dropped ${dropped} session(s).`);
    } else {
        channel.appendLine(`[Chat Wizard] Date filter: not set, all ${result.length} session(s) kept.`);
    }

    if (maxSessions > 0 && result.length > maxSessions) {
        // Keep the N most recently updated sessions.
        result = result
            .slice()
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
            .slice(0, maxSessions);
        channel.appendLine(`[Chat Wizard] Session cap (${maxSessions}) applied — retained ${result.length} session(s).`);
    }

    return result;
}

export async function startWatcher(
    index: SessionIndex,
    channel?: vscode.OutputChannel,
    scopeManager?: WorkspaceScopeManager,
    cacheManager?: ICacheManager
): Promise<ChatWizardWatcher> {
    const ch = channel ?? getSharedChannel();
    // When no scope manager is provided (legacy / tests), create a no-op instance
    // whose empty selection triggers the all-workspace fallback inside start().
    const mgr = scopeManager ?? new WorkspaceScopeManager({
        globalState: {
            get: () => undefined,
            update: (_key: string, _value: unknown) => Promise.resolve(),
        },
    });
    const watcher = new ChatWizardWatcher(index, ch, mgr);
    watcher.setCacheManager(cacheManager);
    await watcher.start();
    return watcher;
}

// ---------------------------------------------------------------------------
// Workspace-scope filtering — re-exported for backwards compatibility
// ---------------------------------------------------------------------------
//
// The rule itself lives in `./sessionScopeFilter` so that the batch collector,
// the incremental live watchers, the archive restore and `CacheManager.loadAll`
// share a single implementation (this module used to keep its own copy, and
// `extension.ts` a third).

export { filterSessionsByWorkspaceScope };