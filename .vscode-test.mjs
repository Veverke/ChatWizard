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
// ── macOS: no HOME redirect ──────────────────────────────────────────────────
//
// On macOS the test host is the real `Visual Studio Code.app` binary, and the
// frameworks it links (Keychain, CFPreferences, LaunchServices) resolve against
// NSHomeDirectory(), i.e. HOME. Pointing that at a scratch folder inside the
// repo wedges the app during startup: on the 1.8.3 release run the macOS host
// went silent right after `[AccountPolicyGate] apply: …`, spawned the extension
// host, and then never sent it its init message — `vscode-test` waited 25 min
// with no output until the job was cancelled (twice). GitHub's macOS runners
// already start with an empty home, so the redirect buys nothing there, and the
// local runs it was added for happen on Windows. Keep it for every other
// platform.
const hermeticHome = process.platform === 'darwin' ? undefined : testHome;

const testEnv = hermeticHome ? {
    HOME: hermeticHome,
    USERPROFILE: hermeticHome,
    APPDATA: join(hermeticHome, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(hermeticHome, 'AppData', 'Local'),
    XDG_DATA_HOME: join(hermeticHome, '.local', 'share'),
    XDG_CONFIG_HOME: join(hermeticHome, '.config'),
    COPILOT_HOME: join(hermeticHome, '.copilot'),
} : undefined;
for (const dir of Object.values(testEnv ?? {})) { mkdirSync(dir, { recursive: true }); }

// ── Test-only environment ────────────────────────────────────────────────────
//
// `context.globalStorageUri` lives in the test profile (`.vscode-test/user-data`),
// not under HOME, and no extension API exposes it. The instructions suite asserts
// that every write lands inside the Chat Wizard-owned set, so it needs to know
// where that set is: pass the path in rather than reverse-engineering it.
const globalStorageDir = join(process.cwd(), '.vscode-test', 'user-data', 'User', 'globalStorage', 'veverke.chatwizard');

// ── Clean priming file ───────────────────────────────────────────────────────
//
// A previous local run may have left `~/.copilot/instructions/chatwizard-global
// .instructions.md` behind in the test home. The activation test asserts that a
// cold activation writes *nothing* while the MCP server is disabled (decision D3),
// which is only observable from a clean slate. This clears the hermetic test home
// only — never a developer's real `~/.copilot`.
try {
    rmSync(join(testHome, '.copilot', 'instructions', 'chatwizard-global.instructions.md'), { force: true });
} catch { /* test home may not exist yet — nothing to clear */ }

// Spread into each test config only when the hermetic home is in use, so macOS
// inherits the runner's own environment unchanged. The CW_TEST_* variable is not
// a home redirect, so it is always passed.
const envEntry = { env: { ...(testEnv ?? {}), CW_TEST_GLOBAL_STORAGE: globalStorageDir } };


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
            ...envEntry,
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
            ...envEntry,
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
            '**/update/marketplaceUpdateHost.ts',
        ],
    },
});
