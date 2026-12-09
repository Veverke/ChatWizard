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
// Two things a first version of this spec got wrong, both worth keeping visible:
//
// 1. **`startMcpServer` and `copyMcpConfig` ask questions.** The first shows a modal
//    consent dialog when no token exists yet; the second shows a QuickPick. Awaiting
//    either hangs until mocha's timeout, so the picker is *fired* (see `fire()` in
//    `./support/scenario`) and the run never waits for an answer.
// 2. **A cold profile has no bearer token, and a modal cannot be answered from the
//    extension host.** The gate runs on a fresh runner, so the consent dialog sat in
//    front of every frame and the server never started. The scenario therefore seeds
//    the token that the consent flow would have written, and then asks the server
//    itself (`GET /health` on 127.0.0.1) whether it is really listening — a frame
//    named "server running" must never be captured from a server that failed to
//    start. Reading the `chatwizard.mcpServer.enabled` value back is *not* used for
//    that: the write is applied in the main process and reaches the extension host a
//    tick later, so an immediate read sees the old value.
//
// Honest limitation: the frames show the extension's side of the contract (status,
// token-bearing config, settings). An MCP *client* (Claude Desktop, Cursor,
// Continue) cannot be driven from the extension host, so the "assistant answers
// from your history" half is proven by `test/e2e/mcp/**` and reviewed by eye.

import * as assert from 'assert';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import * as vscode from 'vscode';
import { assertFrames, closeAll, dismissPicker, fire, openSettings, openStage, run } from './support/scenario';
import { capture, settle } from './support/screenshot';

/** `out/test/e2e/discussion` → the repository root (four levels up). */
const REPO_ROOT = path.resolve(__dirname, '../../../..');

/**
 * Where the extension keeps its bearer token: `context.globalStorageUri`, which
 * VS Code resolves to `<user-data-dir>/User/globalStorage/<publisher>.<name>`.
 * `@vscode/test-cli` puts that user data directory at `.vscode-test/user-data`
 * under the repository root, for the gate and for a hand-run alike.
 */
const MCP_TOKEN_FILE = path.join(
    REPO_ROOT, '.vscode-test', 'user-data', 'User', 'globalStorage', 'veverke.chatwizard', 'mcp-token.txt',
);

/** A 32-byte hex token — the exact shape `McpAuthManager` generates and accepts. */
const SCENARIO_TOKEN = '5eed0f7e5eed0f7e5eed0f7e5eed0f7e5eed0f7e5eed0f7e5eed0f7e5eed0f7e';

/** The opt-in switch: activation auto-starts the listener when it is already true. */
const ENABLED_SETTING = 'mcpServer.enabled';

/** Reads/writes that one setting in the global (user) scope the command uses. */
function chatwizardConfig(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration('chatwizard');
}

/**
 * `GET /health` on the loopback listener, resolved with its status code.
 *
 * A screenshot cannot prove a socket exists, and reading `mcpServer.enabled` back
 * is racy: the value the extension writes is applied in the main process and only
 * reaches the extension host a tick later, so an immediate read returns the old
 * value and the scenario fails for the wrong reason. `/health` is the server's own
 * unauthenticated endpoint (`mcpServer.ts`), so a 200 is the real thing: a listener
 * on 127.0.0.1 that belongs to the extension.
 */
function probeHealth(port: number, timeoutMs = 5000): Promise<number> {
    return new Promise<number>((resolve, reject) => {
        const request = http.get(
            { host: '127.0.0.1', port, path: '/health', timeout: timeoutMs },
            (response) => {
                response.resume();
                resolve(response.statusCode ?? 0);
            },
        );
        request.on('timeout', () => {
            request.destroy(new Error(`127.0.0.1:${port} did not answer within ${timeoutMs} ms`));
        });
        request.on('error', reject);
    });
}

suite('discussion:mcp-server-context', () => {
    test('starts the MCP server and produces a client configuration', async () => {
        // 0 — start from "opt-in and off". Activation auto-starts the listener when
        //     this setting is already true, and a window that came up that way would
        //     make the frame below prove nothing.
        await chatwizardConfig().update(ENABLED_SETTING, false, vscode.ConfigurationTarget.Global);

        await openStage(['chatwizard.startMcpServer', 'chatwizard.copyMcpConfig', 'chatwizard.stopMcpServer']);

        // The token the first-run consent dialog would have generated. Seeded before
        // the command runs, so the dialog never appears and the server has something
        // to authenticate with (without it, `copyMcpConfig` produces no snippet).
        fs.mkdirSync(path.dirname(MCP_TOKEN_FILE), { recursive: true });
        fs.writeFileSync(MCP_TOKEN_FILE, SCENARIO_TOKEN, { encoding: 'utf8', mode: 0o600 });

        try {
            // 1 — the server is running: status-bar item plus the notification that
            //     names the loopback port.
            await run('chatwizard.startMcpServer');
            await settle(1200);
            const running = await capture('01-server-running');

            assert.strictEqual(
                await probeHealth(chatwizardConfig().get<number>('mcpServer.port') ?? 6789),
                200,
                'a frame named "server running" may only be captured once the extension'
                    + ' really listens on 127.0.0.1 — GET /health must answer 200'
                    + ` (the bearer token is expected at ${MCP_TOKEN_FILE}; without it`
                    + ' "Start MCP Server" stops at the consent dialog instead of starting)',
            );

            // 2 — the configuration a client needs: the picker names the tools the
            //     article promises (Copilot, Claude Desktop, Cursor, Continue).
            //     Fired, not awaited: the handler does not resolve until answered.
            fire('chatwizard.copyMcpConfig');
            await settle(1200);
            const config = await capture('02-client-config-picker');
            await dismissPicker();

            // 3 — the settings that keep the server loopback-only and opt-in.
            await openSettings('MCP server');
            await settle(1200);
            const settings = await capture('03-mcp-settings');

            assertFrames([
                ['01-server-running', running],
                ['02-client-config-picker', config],
                ['03-mcp-settings', settings],
            ]);
        } finally {
            // A scenario must hand the machine back as it found it — the listener
            // *and* the setting that would restart it in the next window.
            await run('chatwizard.stopMcpServer');
            await chatwizardConfig().update(ENABLED_SETTING, false, vscode.ConfigurationTarget.Global);
            await closeAll();
        }
    });
});
