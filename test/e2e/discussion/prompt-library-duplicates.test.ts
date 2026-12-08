// test/e2e/discussion/prompt-library-duplicates.test.ts
//
// Phase 8 scenario — catalogue topic `stop-rewriting-the-same-prompt`
//   "How do you stop rewriting the same prompt every week?"
//
// What this proves: the prompt library is a real surface with a real entry point —
// the webview panel the command opens, the sidebar view that keeps it one click
// away, and the palette entry the article tells the reader to run.
//
// Honest limitation: the library is derived from the machine's chat history, so a
// cold runner renders the empty state. The duplicate/cluster behaviour is visible
// only on a machine with prompts in it; `promptConsolidator` and
// `promptAnalyzer` are guarded by their own unit suites, and the frames are
// reviewed by a human before the article is merged.

import { assertFrames, closeAll, focusView, openStage, run, showInPalette } from './support/scenario';
import { capture, settle } from './support/screenshot';

suite('discussion:prompt-library-duplicates', () => {
    test('opens the prompt library and its sidebar view', async () => {
        await openStage(['chatwizard.showPromptLibrary']);

        // 1 — the sidebar view: the entry point that keeps the library one click
        //     away while a chat is being written.
        await focusView('chatwizardPromptLibrary');
        await settle();
        const sidebar = await capture('01-prompt-library-sidebar');

        // 2 — the editor-tab panel, which is the surface the article's
        //     "duplicates collapsed, near-duplicates clustered" claim is about.
        await run('chatwizard.showPromptLibrary');
        await settle();
        const panel = await capture('02-prompt-library-panel');

        // 3 — the documented route, so the article's "try it" section is provable.
        await showInPalette('Chat Wizard: Show Prompt Library');
        const palette = await capture('03-command-palette');

        assertFrames([
            ['01-prompt-library-sidebar', sidebar],
            ['02-prompt-library-panel', panel],
            ['03-command-palette', palette],
        ]);

        await closeAll();
    });
});
