import { defineConfig } from '@vscode/test-cli';

// VSCODE_VERSION is set by the CI matrix (stable | insiders).
// Locally it defaults to 'stable'.
const version = process.env['VSCODE_VERSION'] ?? 'stable';

// `host-tests.mjs --shards N` gives every concurrent run its own profile; the
// runner refuses to start while another instance claims the same user-data dir.
// `@vscode/test-electron` only adds its default `--user-data-dir` when the args
// do not already contain one, so this is the supported override point.
const userDataDir = process.env['CW_TEST_USER_DATA_DIR'];
const launchArgs = userDataDir ? [`--user-data-dir=${userDataDir}`] : undefined;

export default defineConfig({
    tests: [
        {
            label: 'e2e',
            version,
            files: ['out/test/e2e/*.test.js', 'out/test/e2e/mcp/**/*.test.js'],
            launchArgs,
            mocha: {
                ui: 'tdd',
                color: true,
                timeout: 10000,
            },
        },
        {
            label: 'unit',
            version,
            files: ['out/test/unit/*.test.js'],
            launchArgs,
            mocha: {
                ui: 'tdd',
                color: true,
                timeout: 10000,
            },
        },
        // The tests whose require graph reaches `vscode`. They are spread over
        // `test/unit` and `test/e2e`, so no glob selects just them; the list is
        // computed by `scripts/host-tests.mjs` (which passes it through `--run`).
        // Run directly, this label is the integration folder — the host-only
        // suites that existed before the tier split.
        {
            label: 'host',
            version,
            files: ['out/test/e2e/integration/**/*.test.js'],
            launchArgs,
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
