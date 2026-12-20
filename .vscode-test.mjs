import { mkdirSync, rmSync } from 'fs';
import { join } from 'path';
import { defineConfig } from '@vscode/test-cli';

// VSCODE_VERSION is set by the CI matrix (stable | insiders).
// Locally it defaults to 'stable'.
const version = process.env['VSCODE_VERSION'] ?? 'stable';

const testHome = join(process.cwd(), '.vscode-test', 'test-home');

// ── Hermetic home ────────────────────────────────────────────────────────────
//
// The test host inherits the developer's real home directories, so on
// activation the extension under test indexes every chat source on the machine
// (`~/.claude`, the Copilot agent host, Cursor/Windsurf storage, agent logs, …)
// and shares the cross-IDE SQLite cache with the running IDE — hundreds of MB
// on an active machine. That keeps the extension host blocked for 15 s+ at a
// time (VS Code logs "Extension host (LocalProcess pid: …) is unresponsive"),
// so a `suiteSetup` settings write misses even a 20 s acknowledgement budget
// and the e2e suites flake. A CI runner has an empty home, which is why the
// same suites are green there.
//
// Pointing HOME/USERPROFILE/APPDATA/LOCALAPPDATA at an empty folder inside
// `.vscode-test/` gives the host the same empty-machine view as CI: every
// default path ChatWizard (and the bundled Copilot extensions) resolve comes
// back empty, while explicit paths — VS Code's own `--user-data-dir` and
// `--extensions-dir` — stay exactly where they are.
const testEnv = {
    HOME: testHome,
    USERPROFILE: testHome,
    APPDATA: join(testHome, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(testHome, 'AppData', 'Local'),
    XDG_DATA_HOME: join(testHome, '.local', 'share'),
    XDG_CONFIG_HOME: join(testHome, '.config'),
    COPILOT_HOME: join(testHome, '.copilot'),
};
for (const dir of Object.values(testEnv)) { mkdirSync(dir, { recursive: true }); }

// ── Pristine extension state ─────────────────────────────────────────────────
//
// `context.globalStorageUri` is *not* under HOME: it lives in the test profile
// (`.vscode-test/user-data`). The extension keeps a mirror of previously seen
// chats there (`archive/`, ~100 MB of real conversations once the extension has
// run in this profile) and restores it on every activation — with an empty home
// every archived chat looks orphaned, so the whole archive is re-parsed and
// re-indexed in one burst that blocks the host for seconds and fills the SQLite
// caches. It is derived state: delete it so each run starts like CI.
try {
    rmSync(join(process.cwd(), '.vscode-test', 'user-data', 'User', 'globalStorage', 'veverke.chatwizard'), {
        recursive: true,
        force: true,
    });
} catch { /* profile may not exist yet — nothing to clear */ }

export default defineConfig({
    tests: [
        {
            label: 'e2e',
            version,
            env: testEnv,
            files: ['out/test/e2e/*.test.js', 'out/test/e2e/mcp/**/*.test.js'],
            mocha: {
                ui: 'tdd',
                color: true,
                timeout: 10000,
            },
        },
        {
            label: 'unit',
            version,
            env: testEnv,
            files: ['out/test/unit/*.test.js'],
            mocha: {
                ui: 'tdd',
                color: true,
                timeout: 10000,
            },
        },
    ],
    coverage: {
        exclude: [
            '**/dist/**',
            '**/watcher/fileWatcher.ts',
            '**/mcp/chatParticipant.ts',
            '**/timeline/timelineViewProvider.ts',
            '**/watcher/configPaths.ts',
            '**/mcp/tools/getContextTool.ts',
            '**/mcp/mcpServer.ts',
            '**/parsers/cursor.ts',
            '**/parsers/copilot.ts',
            '**/parsers/antigravity.ts',
            '**/readers/copilotWorkspace.ts',
        ],
    },
});
