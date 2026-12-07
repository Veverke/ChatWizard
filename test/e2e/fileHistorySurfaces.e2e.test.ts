// test/e2e/fileHistorySurfaces.e2e.test.ts
//
// End-to-end regression suite for the file-history fix (audit HP-1 / MOD-2).
//
// Four surfaces answer "which sessions touched this file?", and every one of them
// used to be its own copy of the same O(sessions × paths) scan:
//   1. the CodeLens (runs for EVERY opened file),
//   2. the status-bar item (refreshes on EVERY editor switch),
//   3. the File History webview panel,
//   4. the `chatwizard_sessions_for_file` MCP tool.
// They now all call one precomputed index — `SessionIndex.getSummariesForFile()`.
//
// The regression risk of that refactor is not that the extension throws: it is
// that one surface silently stops matching, or that the index drifts from the
// matching tiers. So this suite drives the REAL components (real CodeLens
// provider, real status-bar item on a real editor, real webview panel with real
// HTML, real MCP tool) against one index seeded the way production seeds it:
//
//   - a Copilot session whose evidence is Chronicle `checkpoints.important_files`
//     (absolute paths, as `parseImportantFiles` returns them),
//   - a Claude session whose only evidence is prose mentioning `src/app.ts` and
//     `docs/intent.md` — extracted by the REAL `extractEntities()` and persisted
//     through the REAL `SidecarMetadataStore`, exactly like activation does,
//   - a Cline session that mentions a bare filename (`README.md`) in prose — the
//     fuzziest tier, where a missed match would be invisible,
//   - an unrelated session (different area of the tree) that must never match,
// and real files on disk for the queries (so `normalisePath`'s realpath path is
// exercised too).

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { FileHistoryCodeLensProvider } from '../../src/ui/fileHistoryCodeLens';
import { FileHistoryStatusBarItem } from '../../src/ui/fileHistoryStatusBar';
import { FileHistoryPanel } from '../../src/views/fileHistoryPanel';
import { SessionsForFileTool } from '../../src/mcp/tools/sessionsForFileTool';
import { SessionIndex } from '../../src/index/sessionIndex';
import { SidecarMetadataStore } from '../../src/index/sidecarMetadataStore';
import { ENTITIES_VERSION, extractEntities } from '../../src/analytics/entityExtractor';
import { Message, Session } from '../../src/types/index';
import { normalisePath } from '../../src/utils/pathNormaliser';
import { removeTempDir } from '../helpers/fsCleanup';

interface Seeded {
    root: string;
    index: SessionIndex;
    /** Real files on disk, one per matching shape under test. */
    files: { app: string; util: string; intent: string; readme: string; unrelated: string };
}

function write(root: string, rel: string, body: string): string {
    const target = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
    return target;
}

function msg(id: string, role: 'user' | 'assistant', content: string): Message {
    return { id, role, content, codeBlocks: [] };
}

function makeSession(overrides: Partial<Session> & Pick<Session, 'id'>): Session {
    return {
        title: `Session ${overrides.id}`,
        source: 'copilot',
        workspaceId: 'ws-e2e',
        workspacePath: '/ws',
        messages: [],
        filePath: `/store/${overrides.id}.jsonl`,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        ...overrides,
    };
}

/** A `TextDocument` stand-in for the CodeLens provider (it only reads these two fields). */
function asDoc(file: string): vscode.TextDocument {
    return { isUntitled: false, uri: vscode.Uri.file(file) } as unknown as vscode.TextDocument;
}

/** A `TextEditor` stand-in for driving the status bar without opening a real editor. */
function asEditor(file: string): vscode.TextEditor {
    return { document: { isUntitled: false, uri: vscode.Uri.file(file) } } as unknown as vscode.TextEditor;
}

/** Opens `file` in the real editor so `vscode.window.activeTextEditor` points at it. */
async function activate(file: string): Promise<void> {
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    await vscode.window.showTextDocument(document, { preview: false });
}

/** Reads the HTML of the (real) File History webview panel that is currently open. */
function panelHtml(): string {
    const current = (FileHistoryPanel as unknown as {
        currentPanel?: { panel: vscode.WebviewPanel };
    }).currentPanel;
    assert.ok(current, 'the File History panel must be open');
    return current!.panel.webview.html;
}

suite('File history surfaces — one index, four consumers (HP-1 / MOD-2)', () => {
    let root: string;
    let seeded: Seeded;
    let prevCodeLensSetting: boolean | undefined;

    /** Seeds the index the way a real install looks: Chronicle paths + extracted entities. */
    async function seed(): Promise<Seeded> {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-fh-e2e-'));
        const files = {
            app:       write(root, 'src/app.ts', 'export const app = 1;\n'),
            util:      write(root, 'src/util.ts', 'export const util = 1;\n'),
            intent:    write(root, 'docs/intent.md', '# Intent\n'),
            readme:    write(root, 'README.md', '# ChatWizard\n'),
            unrelated: write(root, 'src/unrelated.ts', 'export const unrelated = 1;\n'),
        };

        // 1. Chronicle: the only evidence is `checkpoints.important_files`, stored as
        //    absolute paths — the parser emits them already-resolved, so do we.
        const chronicle = makeSession({
            id: 's-chronicle',
            title: 'Refactor the settings page',
            source: 'copilot',
            importantFiles: [normalisePath(files.app), normalisePath(files.util)],
            updatedAt: '2026-01-10T09:00:00.000Z',
            messages: [
                msg('c1', 'user', 'Rename the settings flag please.'),
                msg('c2', 'assistant', 'Done — the settings flag is renamed.'),
            ],
        });

        // 2. Entity extraction: the evidence is prose mentioning a workspace-relative
        //    path and a bare filename — no importantFiles at all.
        const entitiesSession = makeSession({
            id: 's-entities',
            title: 'Wire the toolbar copy button',
            source: 'claude',
            updatedAt: '2026-02-10T09:00:00.000Z',
            messages: [
                msg('e1', 'user', 'The copy button is missing in src/app.ts.'),
                msg('e2', 'assistant', 'In src/app.ts the handler ignores the docs/intent.md rule about copying.'),
            ],
        });

        const readmeSession = makeSession({
            id: 's-readme',
            title: 'Fix <b>README</b> & docs',
            source: 'cline',
            updatedAt: '2026-03-10T09:00:00.000Z',
            messages: [
                msg('r1', 'user', 'Please update README.md — it still documents the old flags.'),
            ],
        });

        const unrelatedSession = makeSession({
            id: 's-unrelated',
            title: 'Vendor the parser shim',
            source: 'cursor',
            updatedAt: '2026-02-15T09:00:00.000Z',
            messages: [msg('u1', 'assistant', 'Moved the shim into lib/vendor.ts and left the rest alone.')],
        });

        const index = new SessionIndex();
        index.batchUpsert([chronicle, entitiesSession, readmeSession, unrelatedSession]);

        // Sidecar metadata written exactly like the production extraction job writes it:
        // real extractor over the real text, persisted by the real store, then loaded.
        const store = new SidecarMetadataStore(path.join(root, '.sidecar'));
        await store.patch('s-entities', {
            entities: extractEntities(entitiesSession), entitiesVersion: ENTITIES_VERSION,
        });
        await store.patch('s-readme', {
            entities: extractEntities(readmeSession), entitiesVersion: ENTITIES_VERSION,
        });
        index.setSidecarStore(store, await store.load());

        return { root, index, files };
    }

    setup(async () => {
        const cfg = vscode.workspace.getConfiguration('chatwizard');
        prevCodeLensSetting = cfg.get<boolean>('codeLens.enabled');
        try { await cfg.update('codeLens.enabled', true, vscode.ConfigurationTarget.Global); } catch { /* default is true */ }
        seeded = await seed();
    });

    teardown(async () => {
        (FileHistoryPanel as unknown as { currentPanel?: { dispose(): void } }).currentPanel?.dispose();
        try { await vscode.commands.executeCommand('workbench.action.closeAllEditors'); } catch { /* noop */ }
        const cfg = vscode.workspace.getConfiguration('chatwizard');
        try { await cfg.update('codeLens.enabled', prevCodeLensSetting ?? true, vscode.ConfigurationTarget.Global); } catch { /* noop */ }
        removeTempDir(root);
    });

    suite('CodeLens', () => {
        test('counts a Chronicle checkpoint hit and an extracted prose mention as two sessions', () => {
            const provider = new FileHistoryCodeLensProvider(seeded.index);
            try {
                const lenses = provider.provideCodeLenses(asDoc(seeded.files.app));
                assert.strictEqual(lenses.length, 1, 'app.ts is touched by two sessions → exactly one lens');
                assert.match(lenses[0].command?.title ?? '', /ChatWizard: 2 sessions touched this file/);
            } finally {
                provider.dispose();
            }
        });

        test('counts a bare filename mentioned in prose as a hit on the real file', () => {
            const provider = new FileHistoryCodeLensProvider(seeded.index);
            try {
                const lenses = provider.provideCodeLenses(asDoc(seeded.files.readme));
                assert.strictEqual(lenses.length, 1);
                assert.match(lenses[0].command?.title ?? '', /ChatWizard: 1 session touched this file/);
            } finally {
                provider.dispose();
            }
        });

        test('shows no lens for a file no session touched', () => {
            const provider = new FileHistoryCodeLensProvider(seeded.index);
            try {
                assert.strictEqual(provider.provideCodeLenses(asDoc(seeded.files.unrelated)).length, 0);
            } finally {
                provider.dispose();
            }
        });
    });

    suite('status bar', () => {
        test('shows the count for the file the editor really has open', async function () {
            this.timeout(30_000); // opening a real editor in the test host can be slow
            const bar = new FileHistoryStatusBarItem(seeded.index);
            const item = (bar as unknown as { item: vscode.StatusBarItem }).item;
            try {
                await activate(seeded.files.util);
                bar.refresh();
                assert.strictEqual(item.text, '$(references) 1 session');
            } finally {
                bar.dispose();
            }
        });

        test('follows the active editor: 2 sessions → 1 session → hidden, never a stale count', () => {
            let current: vscode.TextEditor | undefined;
            const stub = sinon.stub(vscode.window, 'activeTextEditor').get(() => current);
            const bar = new FileHistoryStatusBarItem(seeded.index);
            const item = (bar as unknown as { item: vscode.StatusBarItem }).item;
            const show = sinon.spy(item, 'show');
            const hide = sinon.spy(item, 'hide');
            const setActive = (file?: string): void => {
                current = file === undefined ? undefined : asEditor(file);
                bar.refresh();
            };
            try {
                setActive(seeded.files.app);
                assert.strictEqual(item.text, '$(references) 2 sessions');
                assert.ok(show.called, 'the item must be shown for a file that has history');

                setActive(seeded.files.util);
                assert.strictEqual(item.text, '$(references) 1 session');

                setActive(seeded.files.unrelated);
                assert.ok(hide.called, 'the item must be hidden for a file with no history');
                assert.strictEqual(item.text, '$(references) 1 session',
                    'a file with no history hides the item instead of reporting a stale count');

                setActive(); // no active editor at all (e.g. the last tab was closed)
                assert.strictEqual(item.text, '$(references) 1 session');
            } finally {
                bar.dispose();
                stub.restore();
            }
        });
    });

    suite('File History panel', () => {
        test('lists both sessions newest-first with the real reference counts', () => {
            FileHistoryPanel.show(vscode.Uri.file(seeded.root), seeded.index, seeded.files.app);
            const html = panelHtml();

            const entitiesAt = html.indexOf('data-session-id="s-entities"');
            const chronicleAt = html.indexOf('data-session-id="s-chronicle"');
            assert.ok(entitiesAt >= 0, 'the entity-extracted session must be listed');
            assert.ok(chronicleAt >= 0, 'the Chronicle session must be listed');
            assert.ok(entitiesAt < chronicleAt, 'the newest session must come first');

            // refs = occurrences of the file's basename in that session's own text:
            // "In src/app.ts …" + "The copy button is missing in src/app.ts." = 2,
            // while the Chronicle session never wrote the name at all.
            assert.match(html, /data-session-id="s-entities"[^>]*data-refs="2"/);
            assert.match(html, /data-session-id="s-chronicle"[^>]*data-refs="0"/);
        });

        test('escapes a session title that carries markup (titles come from the session file)', () => {
            FileHistoryPanel.show(vscode.Uri.file(seeded.root), seeded.index, seeded.files.readme);
            const html = panelHtml();
            assert.ok(html.includes('Fix &lt;b&gt;README&lt;/b&gt; &amp; docs'),
                'the title must be HTML-escaped when rendered');
            assert.ok(!html.includes('<b>README</b>'), 'the raw markup must never reach the document');
        });

        test('says so when nothing matched', () => {
            FileHistoryPanel.show(vscode.Uri.file(seeded.root), seeded.index, seeded.files.unrelated);
            assert.ok(panelHtml().includes('No sessions found for this file.'));
        });
    });

    suite('MCP tool chatwizard_sessions_for_file', () => {
        test('returns both sessions with source and date, newest first', async () => {
            const result = await new SessionsForFileTool(seeded.index)
                .execute({ filePath: seeded.files.app });
            assert.strictEqual(result.isError, undefined);

            const text = result.content[0].text;
            assert.ok(text.startsWith('Sessions referencing:'), `unexpected payload:\n${text}`);
            const entitiesAt = text.indexOf('[Session: Wire the toolbar copy button]');
            const chronicleAt = text.indexOf('[Session: Refactor the settings page]');
            assert.ok(entitiesAt >= 0 && chronicleAt >= 0, `both sessions must be reported:\n${text}`);
            assert.ok(entitiesAt < chronicleAt, 'the newest session must be listed first');
            assert.ok(text.includes('Source: claude'));
            assert.ok(text.includes('Date: 2026-02-10'));
            assert.ok(text.includes('ID: s-entities'));
        });

        test('honours the limit and keeps the newest sessions', async () => {
            const result = await new SessionsForFileTool(seeded.index)
                .execute({ filePath: seeded.files.app, limit: 1 });
            const text = result.content[0].text;
            assert.ok(text.includes('ID: s-entities'));
            assert.ok(!text.includes('ID: s-chronicle'), `limit=1 returned more than one session:\n${text}`);
        });

        test('answers with a friendly message when nothing matched', async () => {
            const result = await new SessionsForFileTool(seeded.index)
                .execute({ filePath: seeded.files.unrelated });
            assert.strictEqual(result.isError, undefined);
            assert.match(result.content[0].text, /No sessions found that reference file/);
        });
    });

    test('every surface agrees with the shared index for each query file', async () => {
        const provider = new FileHistoryCodeLensProvider(seeded.index);
        try {
            const queries: Array<[string, number]> = [
                [seeded.files.app, 2],
                [seeded.files.util, 1],
                [seeded.files.intent, 1],
                [seeded.files.readme, 1],
                [seeded.files.unrelated, 0],
            ];

            for (const [file, expected] of queries) {
                const label = path.basename(file);

                assert.strictEqual(seeded.index.getSummariesForFile(normalisePath(file)).length, expected,
                    `the shared index disagrees for ${label}`);

                const lenses = provider.provideCodeLenses(asDoc(file));
                const fromLens = lenses.length === 0
                    ? 0
                    : Number(/ChatWizard: (\d+) session/.exec(lenses[0].command?.title ?? '')?.[1]);
                assert.strictEqual(fromLens, expected, `the CodeLens disagrees for ${label}`);

                FileHistoryPanel.show(vscode.Uri.file(seeded.root), seeded.index, file);
                const fromPanel = (panelHtml().match(/data-session-id="/g) ?? []).length;
                assert.strictEqual(fromPanel, expected, `the File History panel disagrees for ${label}`);

                const mcp = await new SessionsForFileTool(seeded.index).execute({ filePath: file });
                const fromMcp = (mcp.content[0].text.match(/^ID: /gm) ?? []).length;
                assert.strictEqual(fromMcp, expected, `the MCP tool disagrees for ${label}`);
            }
        } finally {
            provider.dispose();
        }
    });
});
