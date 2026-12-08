// test/e2e/discussion/export-share-session.test.ts
//
// Phase 8 scenario — catalogue topic `share-a-session-with-a-teammate`
//   "How do you hand a useful AI session to a teammate without screenshots?"
//
// What this proves: the export entry point the article tells the reader to use is
// there, and it is a menu over formats rather than one hard-coded action — Markdown,
// Obsidian, Notion, self-contained HTML, excerpts — with the Sessions panel behind
// it.
//
// Honest limitation: every exporter ends in a **native save dialog**, and the
// extension host cannot type into one. The menu is photographed, the file it would
// write is not; `markdownSerializer`, `sessionHtmlExporter`, `obsidianExporter` and
// `notionExporter` are guarded by their own suites, and the frames are reviewed
// by a human before the article is merged.

import { assertFrames, closeAll, dismissPicker, fire, focusView, openStage, showInPalette } from './support/scenario';
import { capture, settle } from './support/screenshot';

suite('discussion:export-share-session', () => {
    test('opens the export menu and the panel it exports from', async () => {
        await openStage(['chatwizard.export']);

        // 1 — the format menu. Fired, not awaited: the handler does not resolve
        //     until the reader answers it.
        fire('chatwizard.export');
        await settle();
        const menu = await capture('01-export-menu');
        await dismissPicker();

        // 2 — where a session is picked from: the same export actions are on the
        //     session context menu.
        await focusView('chatwizardSessions');
        await settle();
        const sessions = await capture('02-sessions-panel');

        // 3 — the single-session route the article quotes.
        await showInPalette('Chat Wizard: Export Session to Markdown');
        const palette = await capture('03-command-palette');

        assertFrames([
            ['01-export-menu', menu],
            ['02-sessions-panel', sessions],
            ['03-command-palette', palette],
        ]);

        await closeAll();
    });
});
