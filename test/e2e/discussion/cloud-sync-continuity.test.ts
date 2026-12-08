// test/e2e/discussion/cloud-sync-continuity.test.ts
//
// Phase 8 scenario — catalogue topic `keep-history-across-machines`
//   "How do you keep your AI history when you switch machines?"
//
// What this proves: backup is **opt-in and configured**, not a service you are
// enrolled in. The settings page shows the switch, the destination type and the
// shared-cache folder the article describes; the Settings menu shows where the rest
// of the workspace options live.
//
// Honest limitation: a real backup needs a GitHub token and a second machine, so
// the sync itself is not driven here — a scenario that wrote to someone's Gist
// would be indefensible. `cloudSyncManager` and its suite cover the encryption and
// upload paths.

import { assertFrames, closeAll, dismissPicker, fire, openSettings, openStage, showInPalette } from './support/scenario';
import { capture, settle } from './support/screenshot';

suite('discussion:cloud-sync-continuity', () => {
    test('shows the opt-in cloud-sync settings and the workspace menu', async () => {
        await openStage(['chatwizard.workspace']);

        // 1 — the switch that has to be turned on deliberately: nothing syncs by
        //     default, and nothing syncs to a server the reader does not own.
        await openSettings('cloud sync');
        await settle(1500);
        const settings = await capture('01-cloud-sync-settings');

        // 2 — the Settings menu, where the watched-workspace and cache options live
        //     next to it.
        fire('chatwizard.workspace');
        await settle();
        const menu = await capture('02-settings-menu');
        await dismissPicker();

        // 3 — the documented route.
        await showInPalette('Chat Wizard: Settings…');
        const palette = await capture('03-command-palette');

        assertFrames([
            ['01-cloud-sync-settings', settings],
            ['02-settings-menu', menu],
            ['03-command-palette', palette],
        ]);

        await closeAll();
    });
});
