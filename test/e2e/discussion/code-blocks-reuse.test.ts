// test/e2e/discussion/code-blocks-reuse.test.ts
//
// Phase 8 scenario — catalogue topic `find-that-code-snippet`
//   "Where did that snippet the AI wrote last month go?"
//
// What this proves: every code block the assistants produced is browsable in both
// places the article mentions — the dedicated panel (language grouping, one-click
// copy, jump back to the conversation) and the sidebar view beside the Sessions
// tree — plus the palette entry.
//
// Honest limitation: the list is built from the machine's chat history, so a cold
// runner renders the empty state after the header. The snippet recovery itself is
// guarded by `codeBlockSearchEngine` and the code-block suites.

import { assertFrames, closeAll, focusView, openStage, run, showInPalette } from './support/scenario';
import { capture, settle } from './support/screenshot';

suite('discussion:code-blocks-reuse', () => {
    test('opens the code-block panel and its sidebar view', async () => {
        await openStage(['chatwizard.showCodeBlocks']);

        // 1 — the panel: every snippet, filterable by language, content and role.
        await run('chatwizard.showCodeBlocks');
        await settle(1200);
        const panel = await capture('01-code-blocks-panel');

        // 2 — the sidebar view, which is where a snippet is found while reading a
        //     session rather than instead of it.
        await focusView('chatwizardCodeBlocks');
        await settle();
        const sidebar = await capture('02-code-blocks-sidebar');

        // 3 — the documented route.
        await showInPalette('Chat Wizard: Show Code Blocks');
        const palette = await capture('03-command-palette');

        assertFrames([
            ['01-code-blocks-panel', panel],
            ['02-code-blocks-sidebar', sidebar],
            ['03-command-palette', palette],
        ]);

        await closeAll();
    });
});
