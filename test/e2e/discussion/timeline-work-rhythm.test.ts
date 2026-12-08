// test/e2e/discussion/timeline-work-rhythm.test.ts
//
// Phase 8 scenario — catalogue topic `see-when-work-happened`
//   "How do you see when you actually got work done?"
//
// What this proves: the Timeline is a view of its own, opened from the palette and
// from the "View…" menu, and it is where the article's four claims live — the
// activity heat map, the two-hour work bursts, the topic-drift ribbon and the
// streak counters.
//
// Honest limitation: the feed is built from the machine's sessions, so a cold
// runner renders an empty calendar. `timelineBuilder`/`timelineFeatures` are
// guarded by their own suites; the frames exist so a human can confirm the surface
// is where the article says it is.

import { assertFrames, closeAll, dismissPicker, fire, openStage, run, showInPalette } from './support/scenario';
import { capture, settle } from './support/screenshot';

suite('discussion:timeline-work-rhythm', () => {
    test('opens the timeline view and the menu that reaches it', async () => {
        await openStage(['chatwizard.showTimeline']);

        // 1 — the view itself: heat map, bursts, drift ribbon, streak counters.
        await run('chatwizard.showTimeline');
        await settle(1500);
        const view = await capture('01-timeline-view');

        // 2 — the "View…" menu, which lists the timeline next to the dashboards.
        fire('chatwizard.views');
        await settle();
        const menu = await capture('02-views-menu');
        await dismissPicker();

        // 3 — the documented route.
        await showInPalette('Chat Wizard: View…');
        const palette = await capture('03-command-palette');

        assertFrames([
            ['01-timeline-view', view],
            ['02-views-menu', menu],
            ['03-command-palette', palette],
        ]);

        await closeAll();
    });
});
