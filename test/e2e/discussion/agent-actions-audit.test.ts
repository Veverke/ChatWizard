// test/e2e/discussion/agent-actions-audit.test.ts
//
// Phase 8 scenario — catalogue topic `audit-what-the-agent-ran`
//   "What did the agent actually run on your machine?"
//
// What this proves: the three surfaces the article describes exist and are one
// click apart — Terminal Commands (every command with its exit code), LLM Tool
// Calls (`toolName [target]`), and the Unified Timeline that interleaves commands,
// file operations, diffs, tool calls and errors in the order they happened.
//
// Honest limitation: these lists are projected from the agent transcripts on the
// machine, so a cold runner renders empty sections. The projection itself is
// guarded by `projectSessionToEvents`, `logFilters` and the `logs*` suites.

import { assertFrames, closeAll, openStage, run, showInPalette } from './support/scenario';
import { capture, settle } from './support/screenshot';

suite('discussion:agent-actions-audit', () => {
    test('opens the command log, the tool calls and the unified timeline', async () => {
        await openStage([
            'chatwizard.showExecutedCommands',
            'chatwizard.showToolCalls',
            'chatwizard.showUnifiedTimeline',
        ]);

        // 1 — the commands an agent ran, with exit codes and run-in-terminal.
        await run('chatwizard.showExecutedCommands');
        await settle(1200);
        const commands = await capture('01-terminal-commands');

        // 2 — the tool calls, labelled instead of dumped as raw JSON.
        await run('chatwizard.showToolCalls');
        await settle(1200);
        const toolCalls = await capture('02-tool-calls');

        // 3 — everything interleaved, which is the view the article quotes.
        await run('chatwizard.showUnifiedTimeline');
        await settle(1200);
        const timeline = await capture('03-unified-timeline');

        assertFrames([
            ['01-terminal-commands', commands],
            ['02-tool-calls', toolCalls],
            ['03-unified-timeline', timeline],
        ]);

        await showInPalette('Chat Wizard: Show Unified Timeline');
        await closeAll();
    });
});
