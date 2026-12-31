// test/suite/integration/lifecycle.test.ts
//
// Integration tests — Extension Lifecycle (scenarios 1–3)
//
// These tests run inside the VS Code Extension Development Host and require
// the vscode API. They verify the extension activates correctly and that all
// contributed commands are registered.

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { sha256Hex } from '../../../src/instructions/hash';
import { instructionsPathKey } from '../../../src/instructions/paths';

// The publisher.name used in package.json
const EXTENSION_ID = 'Veverke.chatwizard';

// Subset of contributed commands expected to be registered after activation.
// (Full list is in package.json contributes.commands — we check the most important ones.)
const EXPECTED_COMMANDS = [
    'chatwizard.openSession',
    'chatwizard.openSessionFromCodeBlock',
    'chatwizard.search',
    'chatwizard.filterSessions',
    'chatwizard.filterByEntity',
    'chatwizard.filterCodeBlocks',
    'chatwizard.configureSortOrder',
    'chatwizard.sortSessions',
    'chatwizard.pinSession',
    'chatwizard.unpinSession',
    'chatwizard.loadMoreSessions',
    'chatwizard.loadMoreCodeBlocks',
    'chatwizard.enableSessionGrouping',
    'chatwizard.disableSessionGrouping',
    'chatwizard.enableCbGrouping',
    'chatwizard.disableCbGrouping',
    'chatwizard.exportSession',
    'chatwizard.exportAll',
    'chatwizard.exportSelected',
    'chatwizard.exportExcerpt',
    'chatwizard.exportFromTreeSelection',
    'chatwizard.manageWatchedWorkspaces',
    // 1.4.0 additions
    'chatwizard.rotateMcpToken',
    'chatwizard.connectCopilot',
    'chatwizard.setupGlobalInstructions',
    // 1.9.x instructions manager (Phase 1) — read-only effective-set report.
    'chatwizard.instructions.inspect',
    // 1.9.x instructions manager (Phase 2) — streaming discovery from history.
    'chatwizard.instructions.discover',
    // 1.8.4 addition — an explicit update check, because VS Code's own Auto
    // Update stays off for a VSIX install (the version is pinned).
    'chatwizard.checkForUpdates',
];

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

suite('Extension Lifecycle', function () {
    // Activation can take a moment on a cold start
    this.timeout(15_000);

    // Ensure the extension is active before any test runs in this suite
    suiteSetup(async () => {
        const ext = vscode.extensions.getExtension(EXTENSION_ID);
        if (ext && !ext.isActive) {
            await ext.activate();
        }
    });

    // ── Test 1: extension is present ──────────────────────────────────────

    test('extension is present in the host', () => {
        const ext = vscode.extensions.getExtension(EXTENSION_ID);
        assert.ok(ext, `Extension "${EXTENSION_ID}" not found — is it installed in the test host?`);
    });

    // ── Test 2: extension activates without error ─────────────────────────

    test('extension activates successfully', async () => {
        const ext = vscode.extensions.getExtension(EXTENSION_ID);
        assert.ok(ext, 'extension not found');
        if (!ext.isActive) {
            await ext.activate();
        }
        assert.ok(ext.isActive, 'extension did not become active');
    });

    // ── Test 3: all contributed commands are registered ───────────────────

    test('all expected commands are registered', async () => {
        const registeredCommands = await vscode.commands.getCommands(/* filterInternal */ true);
        const missing: string[] = [];
        for (const cmd of EXPECTED_COMMANDS) {
            if (!registeredCommands.includes(cmd)) {
                missing.push(cmd);
            }
        }
        assert.deepStrictEqual(
            missing,
            [],
            `These commands were not registered: ${missing.join(', ')}`
        );
    });

    // ── Test 3b: contributed views exist (extension active → views registered)

    test('all contributed view IDs are declared in package.json and extension is active', () => {
        // VS Code has no public API to enumerate registered views at runtime.
        // We assert indirectly: if the extension is active the contributes.views
        // entries are registered as part of the activation path.
        const ext = vscode.extensions.getExtension(EXTENSION_ID);
        assert.ok(ext?.isActive, 'extension must be active for views to be registered');

        const EXPECTED_VIEW_IDS = [
            'chatwizardSessions',
            'chatwizardPromptLibrary',
            'chatwizardCodeBlocks',
            'chatwizardAnalytics',
            'chatwizardModelUsage',
            'chatwizardTimeline',
        ];

        // Verify all expected IDs appear in the extension's package.json metadata
        const pkg = ext.packageJSON as {
            contributes?: {
                views?: Record<string, Array<{ id: string }>>;
            };
        };
        const declaredIds = Object.values(pkg.contributes?.views ?? {})
            .flat()
            .map((v) => v.id);

        for (const id of EXPECTED_VIEW_IDS) {
            assert.ok(
                declaredIds.includes(id),
                `View "${id}" is not declared in package.json contributes.views`
            );
        }
    });

    // ── Test 3c: chat participant commands registered at runtime ─────────
    // chatwizard.query.continued and chatwizard.query.general are NOT declared
    // in package.json — they are registered dynamically by registerChatParticipant()
    // at activation time. If they go missing (e.g. due to a refactor), the "Yes"
    // and "No" buttons in the chat participant stream would silently do nothing.

    test('chat participant button commands are registered at runtime', async () => {
        const registeredCommands = await vscode.commands.getCommands(true);
        const PARTICIPANT_COMMANDS = [
            'chatwizard.query.continued',
            'chatwizard.query.general',
        ];
        const missing = PARTICIPANT_COMMANDS.filter(cmd => !registeredCommands.includes(cmd));
        assert.deepStrictEqual(
            missing,
            [],
            `Chat participant commands not registered at runtime: ${missing.join(', ')}`,
        );
    });

    // ── Test 3d: chat participant declared in package.json ───────────────
    // Verifies that the @chatwizard participant and its /queryHistory and
    // /continueFromHistory slash commands are declared in contributes.chatParticipants.
    // A mismatch here means the slash commands are invisible in the VS Code chat UI.

    test('chat participant slash commands declared in package.json', () => {
        const ext = vscode.extensions.getExtension(EXTENSION_ID);
        assert.ok(ext, 'extension must be present');

        const pkg = ext!.packageJSON as {
            contributes?: {
                chatParticipants?: Array<{
                    id: string;
                    commands?: Array<{ name: string }>;
                }>;
            };
        };

        const participants = pkg.contributes?.chatParticipants ?? [];
        const chatwizardParticipant = participants.find(p => p.id === 'Veverke.chatwizard');
        assert.ok(chatwizardParticipant, 'Veverke.chatwizard chat participant not declared in package.json');

        const declaredCommands = (chatwizardParticipant!.commands ?? []).map(c => c.name);
        for (const expectedCmd of ['queryHistory', 'continueFromHistory']) {
            assert.ok(
                declaredCommands.includes(expectedCmd),
                `Slash command "/${expectedCmd}" not declared in contributes.chatParticipants`,
            );
        }

        // Verify removed commands are NOT present (guards against accidental re-addition)
        for (const removedCmd of ['answerFromHistory', 'troubleshootFromHistory', 'debugWithHistory']) {
            assert.ok(
                !declaredCommands.includes(removedCmd),
                `Removed command "/${removedCmd}" should NOT be in package.json — was it re-added accidentally?`,
            );
        }
    });

    // ── Test 3e: Create Folder lives in the Sessions title bar, left of the sort ──
    // Folders could only be created from the palette or a folder's context menu.
    // The title-bar button creates a root folder, so it must render to the left
    // of the sort button (same "navigation" group, lower order → left).

    test('Sessions view title bar offers Create Folder left of the sort button', () => {
        const ext = vscode.extensions.getExtension(EXTENSION_ID);
        assert.ok(ext, 'extension must be present');

        const pkg = ext!.packageJSON as {
            contributes?: {
                commands?: Array<{ command: string; icon?: string }>;
                menus?: Record<string, Array<{ command: string; when?: string; group?: string }>>;
            };
        };

        const titleItems = (pkg.contributes?.menus?.['view/title'] ?? [])
            .filter(item => (item.when ?? '').includes('view == chatwizardSessions'));

        const createFolderIdx = titleItems.findIndex(i => i.command === 'chatwizard.createFolder');
        assert.notStrictEqual(createFolderIdx, -1, 'Create Folder is not contributed to the Sessions view/title toolbar');

        const firstSortIdx = titleItems.findIndex(i => i.command === 'chatwizard.sortSessions');
        assert.notStrictEqual(firstSortIdx, -1, 'No sort button declared in the Sessions view/title toolbar');

        // "navigation@N" → { name: 'navigation', order: N } — VS Code renders the
        // navigation group first and orders its items by N (ties: declaration order).
        const groupOf = (item: { group?: string }) => {
            const [name, order] = (item.group ?? '').split('@');
            return { name, order: Number.parseInt(order ?? '0', 10) };
        };
        const createFolderGroup = groupOf(titleItems[createFolderIdx]);
        const firstSortGroup = groupOf(titleItems[firstSortIdx]);

        assert.strictEqual(createFolderGroup.name, 'navigation', 'Create Folder must sit in the toolbar\'s navigation group');
        assert.strictEqual(firstSortGroup.name, 'navigation', 'The sort button must sit in the toolbar\'s navigation group');
        assert.ok(
            createFolderGroup.order < firstSortGroup.order
            || (createFolderGroup.order === firstSortGroup.order && createFolderIdx < firstSortIdx),
            'Create Folder must be ordered before the sort button so it renders to its left',
        );

        // A view/title item only renders as an icon button when the command declares one.
        const command = (pkg.contributes?.commands ?? []).find(c => c.command === 'chatwizard.createFolder');
        assert.strictEqual(command?.icon, '$(new-folder)', 'Create Folder needs an icon to render as a title-bar button');
    });

    // ── Test 3f: Combine Chats lives in the Sessions title bar ────────────────
    // The command merges whatever the current filter leaves in the view, so it is
    // only reachable if it is contributed as a toolbar button (it is hidden from
    // the flat palette and exposed through `Chat Wizard: Session…`).

    test('Sessions view title bar offers Combine Chats', () => {
        const ext = vscode.extensions.getExtension(EXTENSION_ID);
        assert.ok(ext, 'extension must be present');

        const pkg = ext!.packageJSON as {
            contributes?: {
                commands?: Array<{ command: string; icon?: string }>;
                menus?: Record<string, Array<{ command: string; when?: string; group?: string }>>;
            };
        };

        const titleItems = (pkg.contributes?.menus?.['view/title'] ?? [])
            .filter(item => (item.when ?? '').includes('view == chatwizardSessions'));

        const combine = titleItems.find(i => i.command === 'chatwizard.combineChats');
        assert.ok(combine, 'Combine Chats is not contributed to the Sessions view/title toolbar');
        assert.ok((combine!.group ?? '').startsWith('navigation'), 'Combine Chats must sit in the toolbar navigation group');

        const command = (pkg.contributes?.commands ?? []).find(c => c.command === 'chatwizard.combineChats');
        assert.ok(command, 'chatwizard.combineChats is not declared in contributes.commands');
        assert.strictEqual(command?.icon, '$(git-merge)', 'Combine Chats needs an icon to render as a title-bar button');
    });

    // ── Test 3g: Select Folders to Filter lives in the Sessions title bar ─────
    // The toggle turns folder rows into checkboxes that drive `SessionFilter.folderIds`,
    // so it is only useful — and only contributed — where folders are on screen.

    test('Sessions view title bar offers Select Folders to Filter', () => {
        const ext = vscode.extensions.getExtension(EXTENSION_ID);
        assert.ok(ext, 'extension must be present');

        const pkg = ext!.packageJSON as {
            contributes?: {
                commands?: Array<{ command: string; icon?: string }>;
                menus?: Record<string, Array<{ command: string; when?: string; group?: string }>>;
            };
        };

        const titleItems = (pkg.contributes?.menus?.['view/title'] ?? [])
            .filter(item => (item.when ?? '').includes('view == chatwizardSessions'));

        const toggle = titleItems.find(i => i.command === 'chatwizard.selectFolderFilter');
        assert.ok(toggle, 'Select Folders to Filter is not contributed to the Sessions view/title toolbar');
        assert.ok((toggle!.group ?? '').startsWith('navigation'), 'Select Folders to Filter must sit in the toolbar navigation group');
        assert.ok(
            (toggle!.when ?? '').includes('chatwizard.sessionGroupMode'),
            'Select Folders to Filter should only appear while sessions are grouped by folder or context',
        );

        const command = (pkg.contributes?.commands ?? []).find(c => c.command === 'chatwizard.selectFolderFilter');
        assert.ok(command, 'chatwizard.selectFolderFilter is not declared in contributes.commands');
        assert.strictEqual(command?.icon, '$(checklist)', 'Select Folders to Filter needs an icon to render as a title-bar button');
    });

    // ── Test 3h: the Sessions title bar carries a single sort button ──────────
    // The per-field sort buttons (15 commands: field × { base, .asc, .desc },
    // each shown by a `when` clause) were merged into one "Sort Sessions…"
    // button whose quickPick offers every field × direction, in the spirit of
    // "Configure Sort Order…". This guards against the buttons creeping back.

    test('Sessions view title bar exposes a single sort button', () => {
        const ext = vscode.extensions.getExtension(EXTENSION_ID);
        assert.ok(ext, 'extension must be present');

        const pkg = ext!.packageJSON as {
            contributes?: {
                commands?: Array<{ command: string; icon?: string }>;
                menus?: Record<string, Array<{ command: string; when?: string; group?: string }>>;
            };
        };

        const titleItems = (pkg.contributes?.menus?.['view/title'] ?? [])
            .filter(item => (item.when ?? '').includes('view == chatwizardSessions'));

        const sortItems = titleItems.filter(i => i.command === 'chatwizard.sortSessions');
        assert.strictEqual(sortItems.length, 1, 'The Sessions toolbar must carry exactly one sort button');

        const legacyTitleItems = titleItems.filter(i => i.command.startsWith('chatwizard.sortBy'));
        assert.deepStrictEqual(
            legacyTitleItems.map(i => i.command),
            [],
            'Per-field sort buttons must not be contributed anymore — they live inside the sort menu',
        );

        const declaredCommands = pkg.contributes?.commands ?? [];
        const legacyCommands = declaredCommands
            .filter(c => c.command.startsWith('chatwizard.sortBy'))
            .map(c => c.command);
        assert.deepStrictEqual(
            legacyCommands,
            [],
            'Per-field sort commands must not be declared anymore — use chatwizard.sortSessions',
        );

        const sortCommand = declaredCommands.find(c => c.command === 'chatwizard.sortSessions');
        assert.ok(sortCommand, 'chatwizard.sortSessions is not declared in contributes.commands');
        assert.strictEqual(
            sortCommand?.icon,
            '$(sort-precedence)',
            'The sort button needs an icon to render as a title-bar button',
        );
    });

    // ── Test 3i: the instructions write-safety suites are part of the run ─────
    // Phase 0 added two suites that encode the feature's promises: the import
    // boundary (unit) and the no-stray-writes snapshot (e2e). A rename or a moved
    // file would silently drop them from the label globs, so assert they exist.

    test('instructions write-safety suites are compiled into the run', () => {
        const unitSuite = path.join(__dirname, '..', '..', 'unit', 'instructionsBoundaries.test.js');
        const e2eSuite = path.join(__dirname, '..', 'instructionsNoStrayWrites.e2e.test.js');
        assert.ok(fs.existsSync(unitSuite), `missing compiled suite: ${unitSuite}`);
        assert.ok(fs.existsSync(e2eSuite), `missing compiled suite: ${e2eSuite}`);
    });

    // ── Test 3j: no Chat Wizard-owned file exists without an ownership record ──
    // Phase 0's exit criterion. Activation with default settings must not install
    // anything (the MCP server is off, D3), but if a previous step did install the
    // priming file, the manifest must own it — with the hash of the bytes on disk.

    test('the priming file, if present, is owned by the manifest', () => {
        const homeDir = process.env.USERPROFILE ?? process.env.HOME;
        const globalStorage = process.env.CW_TEST_GLOBAL_STORAGE;
        if (!homeDir || !globalStorage) {
            // No hermetic home (macOS) or no injected path: nothing to assert safely.
            return;
        }
        const primingPath = path.join(homeDir, '.copilot', 'instructions', 'chatwizard-global.instructions.md');
        const manifestPath = path.join(globalStorage, 'instructions', 'manifest.json');

        if (!fs.existsSync(primingPath)) {
            assert.ok(
                !fs.existsSync(manifestPath),
                'a manifest entry exists but there is no priming file — nothing should have been installed',
            );
            return;
        }

        assert.ok(fs.existsSync(manifestPath), `${primingPath} exists without a manifest entry`);
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
            deployments: Array<{ key: string; hash: string }>;
        };
        const entry = manifest.deployments.find(
            deployment => deployment.key === instructionsPathKey(primingPath),
        );
        assert.ok(entry, 'the priming file exists but the manifest does not own it');
        assert.strictEqual(
            entry!.hash,
            sha256Hex(fs.readFileSync(primingPath, 'utf8')),
            'the manifest hash no longer matches the bytes on disk',
        );
    });

});
