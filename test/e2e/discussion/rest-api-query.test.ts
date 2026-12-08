// test/e2e/discussion/rest-api-query.test.ts
//
// Phase 8 scenario — catalogue topic `query-history-from-a-script`
//   "How do you get your AI history into a script or a dashboard?"
//
// What this proves: the API is an opt-in setting the reader turns on, and the
// numbers it answers with come from the one local index the UI already reads — the
// claim the article makes ("the same index, so the numbers agree") is shown rather
// than asserted.
//
// Honest limitation: `chatwizard.restApi.enabled` is read **once, at activation**,
// so a running extension host cannot switch the listener on without a window
// reload that a test must not perform. The scenario therefore photographs the
// settings and the index behind the endpoints; the HTTP surface itself is guarded
// by `restApiServer` and the `chatwizard_api` suites.

import { assertFrames, closeAll, dismissPicker, fire, focusView, openSettings, openStage } from './support/scenario';
import { capture, settle } from './support/screenshot';

suite('discussion:rest-api-query', () => {
    test('shows the API settings and the single index the endpoints answer from', async () => {
        await openStage(['chatwizard.views']);

        // 1 — the three settings that make the API opt-in, loopback-only and
        //     documented: enabled, port, docs.
        await openSettings('REST API');
        await settle(1500);
        const settings = await capture('01-rest-api-settings');

        // 2 — the local index the endpoints read, so "the numbers agree" is visible.
        await focusView('chatwizardAnalytics');
        await settle(1500);
        const index = await capture('02-shared-index');

        // 3 — the "View…" menu, where the surfaces a script replaces are listed.
        fire('chatwizard.views');
        await settle();
        const menu = await capture('03-views-menu');

        assertFrames([
            ['01-rest-api-settings', settings],
            ['02-shared-index', index],
            ['03-views-menu', menu],
        ]);

        await dismissPicker();
        await closeAll();
    });
});
