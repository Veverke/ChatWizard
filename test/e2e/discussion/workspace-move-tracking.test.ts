// test/e2e/discussion/workspace-move-tracking.test.ts
//
// Phase 8 scenario — catalogue topic `move-a-project-without-losing-history`
//   "What happens to your AI history when you rename a project folder?"
//
// What this proves: both halves of the story are addressable — the watched-workspace
// picker that scopes which folders are indexed (and is where a folder a source tool
// still reports under an old path becomes visible), and the explicit "link previous
// location" command that resolves a rename by hand when the automatic match is
// ambiguous.
//
// Honest limitation: linking is a decision about *this* machine's folders, so a cold
// runner has one candidate at most and the second frame is the "no other workspace
// folders are known" answer. `workspaceLinks`/`workspaceLinker` keep their own
// suites; the frames let a human confirm the commands the article names are real.

import { assertFrames, closeAll, dismissPicker, fire, focusView, openStage, showInPalette } from './support/scenario';
import { capture, settle } from './support/screenshot';

suite('discussion:workspace-move-tracking', () => {
    test('shows the watched-workspace picker and the link-previous-location command', async () => {
        await openStage(['chatwizard.manageWatchedWorkspaces', 'chatwizard.linkPreviousLocation']);

        // 1 — every discovered workspace with its path, size and session count: the
        //     place an old path (or an empty leftover folder) is noticed.
        fire('chatwizard.manageWatchedWorkspaces');
        await settle(1200);
        const watched = await capture('01-watched-workspaces');
        await dismissPicker();

        // 2 — the explicit relink: pick the folder the chats were recorded under.
        fire('chatwizard.linkPreviousLocation');
        await settle(1200);
        const relink = await capture('02-link-previous-location');

        // 3 — the branches the history lands in once the link is accepted, so the
        //     article can show what "the history followed the folder" looks like.
        await dismissPicker();
        await focusView('chatwizardSessions');
        await settle();
        const sessions = await capture('03-sessions-after-link');

        assertFrames([
            ['01-watched-workspaces', watched],
            ['02-link-previous-location', relink],
            ['03-sessions-after-link', sessions],
        ]);

        await showInPalette('Chat Wizard: Link Previous Location…');
        await closeAll();
    });
});
