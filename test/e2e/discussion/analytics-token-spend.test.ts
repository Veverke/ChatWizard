// test/e2e/discussion/analytics-token-spend.test.ts
//
// Phase 8 scenario — catalogue topic `which-project-burns-tokens`
//   "Which project is actually burning your AI tokens?"
//
// What this proves: the analytics surface that attributes spend per project,
// per model and per day exists and opens from the palette — the editor-tab
// dashboard (totals, per-project cards, longest sessions) and the Model Usage
// view (per-model and per-workspace split), plus the documented route.
//
// Honest limitation: every number comes from the machine's own history, so a cold
// runner renders zeros. The article's claim ("before the invoice arrives") is about
// the shape of the reporting, which the frames do show; the arithmetic is guarded
// by `analyticsEngine`/`modelUsageEngine` and their suites, not by this scenario.

import { assertFrames, closeAll, focusView, openStage, run, showInPalette } from './support/scenario';
import { capture, settle } from './support/screenshot';

suite('discussion:analytics-token-spend', () => {
    test('opens the analytics dashboard and the model-usage view', async () => {
        await openStage(['chatwizard.showAnalytics']);

        // 1 — the dashboard tab: totals, daily activity, top projects, longest
        //     sessions over any range.
        await run('chatwizard.showAnalytics');
        await settle(1500);
        const dashboard = await capture('01-analytics-dashboard');

        // 2 — Model Usage: the same index split per model and per source, which is
        //     the view that answers "which project", not just "which model".
        await focusView('chatwizardModelUsage');
        await settle(1500);
        const modelUsage = await capture('02-model-usage');

        // 3 — the documented route.
        await showInPalette('Chat Wizard: Show Analytics Dashboard');
        const palette = await capture('03-command-palette');

        assertFrames([
            ['01-analytics-dashboard', dashboard],
            ['02-model-usage', modelUsage],
            ['03-command-palette', palette],
        ]);

        await closeAll();
    });
});
