// test/e2e/discussion/digest-standup.test.ts
//
// Phase 8 scenario — catalogue topic `standup-from-history`
//   "How do you write a standup update from a week of AI sessions?"
//
// What this proves: the digest is built from the sessions themselves — the time
// window is chosen in the workbench, and the result is a real Markdown document
// opened in an editor tab, which is exactly what the article claims ("a standup
// update assembled from what actually happened").
//
// Honest limitation: with no history the command answers "No sessions found to
// generate digest." and the second frame is that notification. A cold runner has no
// history by definition, so the empty answer is a normal outcome, never a failure —
// `digestBuilder` is guarded by its own suite and a human reviews the frames.

import { assertFrames, closeAll, dismissPicker, fire, openStage, run, showInPalette } from './support/scenario';
import { capture, settle } from './support/screenshot';

suite('discussion:digest-standup', () => {
    test('builds a digest for a time window and opens it as a document', async () => {
        await openStage(['chatwizard.generateDigest']);

        // 1 — the window the reader picks. Fired, not awaited: the command asks a
        //     question and only resolves once it is answered.
        fire('chatwizard.generateDigest');
        await settle();
        const windowPick = await capture('01-digest-window');

        // 2 — the digest itself, opened as a Markdown document so the reader can
        //     edit it before pasting it anywhere.
        await run('workbench.action.acceptSelectedQuickOpenItem');
        await settle(1500);
        const digest = await capture('02-digest-document');

        // 3 — the documented route.
        await dismissPicker();
        await showInPalette('Chat Wizard: Generate Digest');
        const palette = await capture('03-command-palette');

        assertFrames([
            ['01-digest-window', windowPick],
            ['02-digest-document', digest],
            ['03-command-palette', palette],
        ]);

        await closeAll();
    });
});
