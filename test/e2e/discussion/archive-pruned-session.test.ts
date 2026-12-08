// test/e2e/discussion/archive-pruned-session.test.ts
//
// Phase 8 scenario — catalogue topic `recover-a-pruned-session`
//   "What happens to your AI history when the tool prunes it?"
//
// What this proves: the archive is a real, addressable surface — the statistics
// command the article quotes, the folder/archive menu it lives behind, and the
// per-session archive action. Those three are the whole retention story: what is
// copied, where it is capped, and how it is invoked.
//
// Honest limitation: the archive is populated from the machine's own history, so a
// cold runner reports `0 session(s)`. That is the empty-state answer, not a broken
// feature, and the collector cannot tell the two apart — which is one more reason
// the PR is reviewed by a human. `sessionArchive` keeps its own suite.

import { assertFrames, closeAll, dismissPicker, fire, openStage, run, showInPalette } from './support/scenario';
import { capture, settle } from './support/screenshot';

suite('discussion:archive-pruned-session', () => {
    test('shows the archive statistics and the actions that fill it', async () => {
        await openStage(['chatwizard.showArchiveStats', 'chatwizard.archiveSession']);

        // 1 — how much history is actually held, in one notification.
        await run('chatwizard.showArchiveStats');
        await settle();
        const stats = await capture('01-archive-stats');

        // 2 — the menu the archive actions live in.
        fire('chatwizard.folder');
        await settle();
        const menu = await capture('02-folder-archive-menu');
        await dismissPicker();

        // 3 — the documented route for archiving one session.
        await showInPalette('Chat Wizard: Archive Session');
        const palette = await capture('03-command-palette');

        assertFrames([
            ['01-archive-stats', stats],
            ['02-folder-archive-menu', menu],
            ['03-command-palette', palette],
        ]);

        await closeAll();
    });
});
