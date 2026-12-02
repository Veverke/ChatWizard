import * as vscode from 'vscode';
import * as path from 'path';
import { SessionIndex } from '../index/sessionIndex';
import { FolderStore } from '../index/folderStore';
import { Session, SessionFolder, SessionSummary } from '../types/index';
import { SessionTreeItem, FolderGroupTreeItem, DateGroupTreeItem, ContextGroupTreeItem, SessionTreeNode } from '../views/sessionTreeProvider';
import { serializeSession, serializeSessions, serializeFolderExport } from '../export/markdownSerializer';
import { friendlySourceName, sourceCodiconId } from '../ui/sourceUi';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Convert a session title into a safe filename fragment (no extension). */
function safeFilename(title: string): string {
    return title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'session';
}

/** Return the best default directory URI for save/open dialogs. */
function defaultFolderUri(): vscode.Uri {
    const folders = vscode.workspace.workspaceFolders;
    if (folders && folders.length > 0) { return folders[0].uri; }
    const home = process.env['USERPROFILE'] ?? process.env['HOME'] ?? '/';
    return vscode.Uri.file(home);
}

/**
 * Collects every chat of a folder — the ones filed directly in it **and** the
 * ones in all of its nested child folders — in newest-first order.
 *
 * Sessions are de-duplicated (a chat cannot be in two folders, but a tree read
 * while it is being edited can hand the same id twice) and chats missing from
 * the index are skipped. `folders` may be `null` (store not loaded, or an export
 * from a row only) — then just the folder's own sessions are returned.
 */
export function collectFolderSessions(
    folder: SessionFolder,
    folders: Map<string, SessionFolder> | null,
    getSession: (sessionId: string) => Session | undefined | null,
): Session[] {
    const tree = folders ?? new Map<string, SessionFolder>([[folder.id, folder]]);
    const root = tree.get(folder.id) ?? folder;

    const sessionIds: string[] = [...root.sessionIds];
    const visited = new Set<string>([root.id]);
    const walk = (folderId: string): void => {
        const current = tree.get(folderId);
        if (!current) { return; }
        for (const childId of current.childFolderIds) {
            if (visited.has(childId)) { continue; } // circular-reference guard
            visited.add(childId);
            const child = tree.get(childId);
            if (!child) { continue; }
            sessionIds.push(...child.sessionIds);
            walk(childId);
        }
    };
    walk(root.id);

    const seen = new Set<string>();
    const sessions: Session[] = [];
    for (const id of sessionIds) {
        if (seen.has(id)) { continue; }
        seen.add(id);
        const session = getSession(id);
        if (session) { sessions.push(session); }
    }
    return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/**
 * Ask the user for export mode (separate files or combined), pick destination,
 * write files, and open the result. Shared by exportAll and exportSelected.
 */
export async function performExport(sessions: Session[]): Promise<void> {
    if (sessions.length === 0) {
        vscode.window.showInformationMessage('No sessions to export');
        return;
    }

    type ModeItem = vscode.QuickPickItem & { id: 'separate' | 'combined' };
    const modeItems: ModeItem[] = [
        { label: '$(file)  One file per session', description: 'Creates a .md file for each session in a chosen folder', id: 'separate' },
        { label: '$(files)  Single combined file', description: 'All sessions in one .md file with a table of contents', id: 'combined' },
    ];
    const modePick = await vscode.window.showQuickPick(modeItems, {
        title: 'Export Sessions',
        placeHolder: 'Choose export format',
    });
    if (!modePick) { return; }

    if (modePick.id === 'separate') {
        const folderUris = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            title: 'Choose export folder',
            openLabel: 'Export here',
        });
        if (!folderUris || folderUris.length === 0) { return; }
        const folder = folderUris[0];
        for (const session of sessions) {
            const fileUri = vscode.Uri.joinPath(folder, `${safeFilename(session.title)}.md`);
            await vscode.workspace.fs.writeFile(fileUri, Buffer.from(serializeSession(session), 'utf8'));
        }
        vscode.window.showInformationMessage(`Exported ${sessions.length} session(s) to ${folder.fsPath}`);
        return;
    }

    // Combined file
    const saveUri = await vscode.window.showSaveDialog({
        filters: { 'Markdown': ['md'] },
        title: 'Save combined export',
        defaultUri: vscode.Uri.joinPath(defaultFolderUri(), 'chatwizard-export.md'),
    });
    if (!saveUri) { return; }
    await vscode.workspace.fs.writeFile(saveUri, Buffer.from(serializeSessions(sessions, 'combined'), 'utf8'));
    await vscode.window.showTextDocument(saveUri);
}

/**
 * Human-readable name of a tree row for **Export Group to Markdown…**.
 *
 * Covers every row that groups chats without being a folder: a date bucket
 * ("Last Week"), a branch / tag / work-item group ("main", "auth",
 * "(untagged)"), and the two system buckets — the `(uncategorized)` folder row
 * of Group by Folder and the `(unclassified)` row of Group by Context.
 *
 * Returns `undefined` for rows that are not groups (a chat, a folder — folders
 * have their own export that includes nested folders —, placeholders, "load
 * more"). Exported for the context-menu wiring test.
 */
export function groupExportLabel(item: SessionTreeNode | undefined): string | undefined {
    if (!item) { return undefined; }
    if (item instanceof DateGroupTreeItem) { return item.bucketLabel; }
    if (item instanceof ContextGroupTreeItem) { return item.groupKey; }
    const treeItem = item as vscode.TreeItem;
    if (treeItem.id === 'folder:__uncategorized__') { return '(uncategorized)'; }
    if (treeItem.id === 'autoFolder:__unclassified__') { return '(unclassified)'; }
    return undefined;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function registerExportCommands(
    context: vscode.ExtensionContext,
    index: SessionIndex,
    getOrderedSummaries?: () => SessionSummary[],
    /**
     * Resolves the folder trees the Sessions view renders (the user's own and the
     * auto-classified one), so a folder export can walk nested child folders.
     * Omit when folder export is not needed (tests).
     */
    getFolderStores?: () => { user: FolderStore | null; auto: FolderStore | null },
    /**
     * Resolves the sessions a **group** row expands to (date bucket,
     * branch / tag / work-item group, `(uncategorized)`, `(unclassified)`).
     * Backed by the Sessions view (`SessionTreeProvider.getSessionsUnderNode`) so
     * the export walks exactly the rows the view renders. Omit when group export
     * is not needed (tests).
     */
    getSessionsUnderNode?: (item: SessionTreeNode) => SessionSummary[],
): void {

    // -----------------------------------------------------------------------
    // chatwizard.exportSession — export a single session from the context menu
    // -----------------------------------------------------------------------
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.exportSession', async (item: SessionTreeItem | { id: string }) => {
            const sessionId = 'summary' in item ? item.summary.id : item.id;
            const session = index.get(sessionId);
            if (!session) {
                vscode.window.showErrorMessage(`Session not found: ${sessionId}`);
                return;
            }
            const filename = `${safeFilename(session.title)}.md`;
            const uri = await vscode.window.showSaveDialog({
                defaultUri: vscode.Uri.joinPath(defaultFolderUri(), filename),
                filters: { 'Markdown': ['md'] },
                title: 'Export Session as Markdown',
            });
            if (!uri) { return; }
            await vscode.workspace.fs.writeFile(uri, Buffer.from(serializeSession(session), 'utf8'));
            await vscode.window.showTextDocument(uri);
        })
    );

    // -----------------------------------------------------------------------
    // chatwizard.exportAll — export every indexed session
    // -----------------------------------------------------------------------
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.exportAll', async () => {
            const sessions = index.getAllSummaries()
                .map(s => index.get(s.id))
                .filter((s): s is Session => s !== null && s !== undefined);
            await performExport(sessions);
        })
    );

    // -----------------------------------------------------------------------
    // chatwizard.exportSelected — multi-pick sessions then export
    // -----------------------------------------------------------------------
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.exportSelected', async () => {
            const allSummaries = getOrderedSummaries ? getOrderedSummaries() : index.getAllSummaries();
            if (allSummaries.length === 0) {
                vscode.window.showInformationMessage('No sessions to export');
                return;
            }

            type SummaryItem = vscode.QuickPickItem & { id: string };
            const items: SummaryItem[] = allSummaries.map((s: SessionSummary) => ({
                label: s.title || 'Untitled Session',
                description: `${path.basename(s.workspacePath ?? s.workspaceId)} · ${s.updatedAt.slice(0, 10)}`,
                detail: `${friendlySourceName(s.source)} · ${s.messageCount} messages`,
                id: s.id,
            }));

            // Use createQuickPick instead of showQuickPick to avoid scroll-dismissal
            // issues that occur with canPickMany on Windows.
            const qp = vscode.window.createQuickPick<SummaryItem>();
            qp.items = items;
            qp.canSelectMany = true;
            qp.title = 'Export Selected Sessions';
            qp.placeholder = 'Type to filter · Space or click to select · Enter to export';
            qp.matchOnDescription = true;
            qp.matchOnDetail = true;

            const picked = await new Promise<readonly SummaryItem[] | undefined>(resolve => {
                qp.onDidAccept(() => { resolve(qp.selectedItems); qp.hide(); });
                qp.onDidHide(() => { resolve(undefined); qp.dispose(); });
                qp.show();
            });
            if (!picked || picked.length === 0) { return; }

            const sessions = picked
                .map(p => index.get(p.id))
                .filter((s): s is Session => s !== null && s !== undefined);
            await performExport(sessions);
        })
    );

    // -----------------------------------------------------------------------
    // chatwizard.exportFolder — export a whole folder (nested folders included)
    // -----------------------------------------------------------------------
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.exportFolder', async (item: FolderGroupTreeItem) => {
            if (!item?.folder) { return; }

            const stores = getFolderStores?.();
            const store = item.origin === 'auto' ? stores?.auto : stores?.user;
            // Prefer the store's own tree: a chat moved into the folder a second ago
            // must be in the file even when the row was rendered before that.
            let tree: Map<string, SessionFolder> | null = store?.getCached() ?? null;
            if (store && !tree) { tree = await store.getAll(); }

            const folder = tree?.get(item.folder.id) ?? item.folder;
            const folderPath = (store?.getPath(folder.id) || folder.name);
            const sessions = collectFolderSessions(folder, tree, id => index.get(id));

            if (sessions.length === 0) {
                vscode.window.showInformationMessage(`Folder "${folderPath}" has no chats to export.`);
                return;
            }

            const uri = await vscode.window.showSaveDialog({
                defaultUri: vscode.Uri.joinPath(
                    defaultFolderUri(),
                    `${safeFilename(folderPath.replace(/[\\/]+/g, '-'))}.md`,
                ),
                filters: { 'Markdown': ['md'] },
                title: `Export folder "${folderPath}" — ${sessions.length} chat${sessions.length === 1 ? '' : 's'}`,
            });
            if (!uri) { return; }

            // One document: a folder header, then every chat (nested folders
            // included) separated by a visible rule line.
            const markdown = serializeFolderExport(sessions, folderPath);
            await vscode.workspace.fs.writeFile(uri, Buffer.from(markdown, 'utf8'));
            await vscode.window.showTextDocument(uri);
        })
    );

    // -----------------------------------------------------------------------
    // chatwizard.exportGroup — export any non-folder tree row: a date bucket
    // ("Last Week"), a branch / tag / work-item group, or the system
    // (uncategorized) / (unclassified) buckets.
    // -----------------------------------------------------------------------
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.exportGroup', async (item: SessionTreeNode) => {
            if (!item || !getSessionsUnderNode) { return; }

            const label = groupExportLabel(item);
            if (!label) {
                vscode.window.showInformationMessage('This row cannot be exported as a group.');
                return;
            }

            const sessions = getSessionsUnderNode(item)
                .map(s => index.get(s.id))
                .filter((s): s is Session => s !== null && s !== undefined);

            if (sessions.length === 0) {
                vscode.window.showInformationMessage(`"${label}" has no chats to export.`);
                return;
            }

            const uri = await vscode.window.showSaveDialog({
                defaultUri: vscode.Uri.joinPath(defaultFolderUri(), `${safeFilename(label)}.md`),
                filters: { 'Markdown': ['md'] },
                title: `Export "${label}" — ${sessions.length} chat${sessions.length === 1 ? '' : 's'}`,
            });
            if (!uri) { return; }

            // Same shape as a folder export: one document with a header naming the
            // group, then every chat separated by a visible rule line.
            const markdown = serializeFolderExport(sessions, label);
            await vscode.workspace.fs.writeFile(uri, Buffer.from(markdown, 'utf8'));
            await vscode.window.showTextDocument(uri);
        })
    );

    // -----------------------------------------------------------------------
    // chatwizard.exportExcerpt — export user-selected messages from a session
    // Invoked by the webview "Export Excerpt…" button via postMessage.
    // -----------------------------------------------------------------------
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.exportExcerpt', async (sessionId: string) => {
            const session = index.get(sessionId);
            if (!session) {
                vscode.window.showErrorMessage(`Session not found: ${sessionId}`);
                return;
            }

            const visible = session.messages.filter(m => m.content.trim() !== '');
            const assistantLabel = friendlySourceName(session.source);
            const assistantIcon = sourceCodiconId(session.source);

            type MsgItem = vscode.QuickPickItem & { msgIndex: number };
            const items: MsgItem[] = visible.map((msg, i) => ({
                label: msg.role === 'user' ? '$(account) You' : `$(${assistantIcon}) ${assistantLabel}`,
                description: msg.content.split('\n')[0].slice(0, 90),
                msgIndex: i,
            }));

            const picked = await vscode.window.showQuickPick(items, {
                canPickMany: true,
                title: `Export Excerpt — ${session.title}`,
                placeHolder: 'Select messages to include (Space to toggle, Enter to confirm)',
            });
            if (!picked || picked.length === 0) { return; }

            const excerptSession: Session = {
                ...session,
                title: `${session.title} (excerpt)`,
                messages: picked.map(p => visible[p.msgIndex]),
            };

            const filename = `${safeFilename(session.title)}-excerpt.md`;
            const uri = await vscode.window.showSaveDialog({
                defaultUri: vscode.Uri.joinPath(defaultFolderUri(), filename),
                filters: { 'Markdown': ['md'] },
                title: 'Export Excerpt as Markdown',
            });
            if (!uri) { return; }
            await vscode.workspace.fs.writeFile(uri, Buffer.from(serializeSession(excerptSession), 'utf8'));
            await vscode.window.showTextDocument(uri);
        })
    );

    // -----------------------------------------------------------------------
    // chatwizard.injectAsContext — export session silently and inject into
    // a new Copilot Chat conversation as a #file: context reference.
    // -----------------------------------------------------------------------
    context.subscriptions.push(
        vscode.commands.registerCommand('chatwizard.injectAsContext', async (item: SessionTreeItem | { id: string }) => {
            const sessionId = 'summary' in item ? item.summary.id : item.id;
            const session = index.get(sessionId);
            if (!session) {
                vscode.window.showErrorMessage(`Session not found: ${sessionId}`);
                return;
            }

            // Write to workspace root (or home dir) — no save dialog so the flow
            // remains uninterrupted.
            const filename = `${safeFilename(session.title)}.md`;
            const exportUri = vscode.Uri.joinPath(defaultFolderUri(), filename);
            await vscode.workspace.fs.writeFile(exportUri, Buffer.from(serializeSession(session), 'utf8'));

            // Open the file in the editor so the user can inspect it.
            await vscode.window.showTextDocument(exportUri, { preview: false });

            // Pre-fill a new Copilot Chat with a #file: reference.
            // isPartialQuery:true lets the user review/edit before submitting.
            const fsPath = exportUri.fsPath;
            await vscode.commands.executeCommand('workbench.action.chat.open', {
                query: `#file:${fsPath} Use this exported chat session as context for our conversation.`,
                isPartialQuery: true,
            });
        })
    );
}
