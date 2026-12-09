// test/e2e/discussion/mcp-server-context.test.ts
//
// Phase 8 scenario — catalogue topic `give-assistant-your-history`
//   "How do you stop re-explaining your codebase to every new AI chat?"
//
// What this proves: the MCP server actually starts, the ready-to-paste client
// configuration is produced, and the settings that scope it are where the article
// says they are. This is the only scenario that starts a real server, which is why
// it stops it again before it finishes: a scenario must not leave a listener behind
// for the next one in the same window.
//
// Honest limitation: the frames show the extension's side of the contract (status,
// token-bearing config, settings). An MCP *client* (Claude Desktop, Cursor,
// Continue) cannot be driven from the extension host, so the "assistant answers
// from your history" half is proven by `test/e2e/mcp/**` and reviewed by eye.

import { assertFrames, closeAll, openSettings, openStage, run } from './support/scenario';
import { capture, settle } from './support/screenshot';

suite('discussion:mcp-server-context', () => {
    test('starts the MCP server and produces a client configuration', async () => {
        await openStage(['chatwizard.startMcpServer', 'chatwizard.copyMcpConfig', 'chatwizard.stopMcpServer']);

        try {
            // 1 — the server is running: status-bar item plus the notification that
            //     names the loopback port.
            await run('chatwizard.startMcpServer');
            await settle(1200);
            const running = await capture('01-server-running');

            // 2 — the configuration a client needs, copied to the clipboard with the
            //     bearer token already in it.
            await run('chatwizard.copyMcpConfig');
            await settle();
            const config = await capture('02-client-config-copied');

            // 3 — the settings that keep the server loopback-only and opt-in.
            await openSettings('MCP server');
            await settle(1200);
            const settings = await capture('03-mcp-settings');

            assertFrames([
                ['01-server-running', running],
                ['02-client-config-copied', config],
                ['03-mcp-settings', settings],
            ]);
        } finally {
            // A scenario must hand the machine back as it found it.
            await run('chatwizard.stopMcpServer');
            await closeAll();
        }
    });
});
