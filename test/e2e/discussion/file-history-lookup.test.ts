// test/e2e/discussion/file-history-lookup.test.ts
//
// Phase 8 scenario — catalogue topic `find-chats-that-mention-a-file`
//   "How do you find every AI conversation that discussed a specific file?"
//
// What this proves: the file-history lookup is reachable from the file itself —
// the panel the command opens, the status-bar counter, and the palette entry the
// article tells the reader to run. Frames are OS grabs of the real window (see
// `support/screenshot.ts`), never mock-ups.
//
// Honest limitation: a cold runner has no Chronicle data and no open workspace, so
// the panel shows its empty state. The gate cannot tell "no matches" from "no
// history" — which is exactly why a human merges the PR. The file photographed is
// one the extension ships, so the *route* is proven even when the data is absent.

import * as assert from 'assert';
import * as vscode from 'vscode';
import { assertFrames, closeAll, EXTENSION_ID, openStage, run, showInPalette } from './support/scenario';
import { capture, settle, step } from './support/screenshot';

suite('discussion:file-history-lookup', () => {
    test('opens the session history of a file from the file itself', async () => {
        await openStage(['chatwizard.showFileHistory']);

        const extension = vscode.extensions.getExtension(EXTENSION_ID);
        assert.ok(extension !== undefined, `${EXTENSION_ID} must be loaded`);
        // A path that exists on every runner: the extension's own folder.
        const target = vscode.Uri.joinPath(extension.extensionUri, 'package.json');

        // 1 — the panel, opened for one concrete file.
        const panel = await step('01-file-history-panel', async () => {
            await run('chatwizard.showFileHistory', target);
        });

        // 2 — the status-bar counter that makes the feature discoverable without
        //     the panel: it is what an editor shows while a file is open.
        await settle();
        const statusBar = await capture('02-status-bar');

        // 3 — the documented route, so the article's "try it" section is provable.
        await showInPalette('Chat Wizard: Show File Session History');
        const palette = await capture('03-command-palette');

        assertFrames([
            ['01-file-history-panel', panel],
            ['02-status-bar', statusBar],
            ['03-command-palette', palette],
        ]);

        await closeAll();
    });
});
