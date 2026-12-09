// test/e2e/discussion/knowledge-base-cluster.test.ts
//
// Phase 8 scenario — catalogue topic `turn-history-into-a-knowledge-base`
//   "How do you turn a year of AI chats into a knowledge base?"
//
// What this proves: the knowledge base is a view of its own — a browsable structure
// over history that already exists, reachable from the activity bar and from the
// "View…" menu the article documents.
//
// Honest limitation: clustering runs over the machine's history (and is
// deliberately cheap before an LLM is asked for anything), so a cold runner shows
// the empty state. `kbEngine`/`kbClusterer` are guarded by their own suites; the
// frames are what a human reviews before the article is merged.

import { assertFrames, closeAll, dismissPicker, fire, focusView, openStage, showInPalette } from './support/scenario';
import { capture, settle } from './support/screenshot';

suite('discussion:knowledge-base-cluster', () => {
    test('opens the knowledge-base view and the menu that reaches it', async () => {
        await openStage(['chatwizard.views']);

        // 1 — the view itself: topics, their sessions, and the way back in.
        await focusView('chatwizardKnowledgeBase');
        await settle(1500);
        const view = await capture('01-knowledge-base-view');

        // 2 — the "View…" menu, which is how a reader who does not know the
        //     activity bar gets there.
        fire('chatwizard.views');
        await settle();
        const menu = await capture('02-views-menu');
        await dismissPicker();

        // 3 — the documented route.
        await showInPalette('Chat Wizard: View…');
        const palette = await capture('03-command-palette');

        assertFrames([
            ['01-knowledge-base-view', view],
            ['02-views-menu', menu],
            ['03-command-palette', palette],
        ]);

        await closeAll();
    });
});
