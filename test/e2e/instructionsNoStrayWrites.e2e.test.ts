// test/e2e/instructionsNoStrayWrites.e2e.test.ts
//
// Phase 0 / P0-D: the write-safety promise, asserted against a real extension host
// and a hermetic HOME.
//
// Encoded here:
//   - a cold activation with the MCP server disabled (the default) writes NOTHING
//     (decision D3), which is also the "activation writes nothing" baseline;
//   - the explicit command writes the priming file and records its hash/revision in
//     the manifest — no CW write without a record;
//   - a second run is idempotent, a hand-edited file is replaced only on request,
//     and a wiped manifest is re-recorded without rewriting the file;
//   - every created/modified path in the whole HOME tree is inside the Chat
//     Wizard-owned set, and the failure message names any offending path.
//
// BLOCKED (documented, not skipped silently): macOS does not redirect HOME (see
// `.vscode-test.mjs`), so the file-level assertions are skipped there — writing in
// the real `~/.copilot` is exactly what this suite exists to prevent. Re-running an
// activation inside a live host is not possible either; the automatic path is
// driven directly by `test/unit/globalInstructions.test.ts`.

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import {
    GLOBAL_INSTRUCTIONS_CONTENT,
    GLOBAL_INSTRUCTIONS_FILENAME,
    GLOBAL_INSTRUCTIONS_SETTING,
    MCP_SERVER_SETTING,
} from '../../src/mcp/globalInstructions';
import { sha256Hex } from '../../src/instructions/hash';
import { instructionsPathKey } from '../../src/instructions/paths';
import type { InstructionsManifest } from '../../src/instructions/manifest';
import { getDefaultSharedCacheDir } from '../../src/utils/sharedCachePath';

const EXTENSION_ID = 'Veverke.chatwizard';
const COMMAND_ID = 'chatwizard.setupGlobalInstructions';

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const TEST_HOME_ROOT = path.join(REPO_ROOT, '.vscode-test');

const homeDir = process.env.USERPROFILE ?? process.env.HOME ?? '';
const globalStorageDir = process.env.CW_TEST_GLOBAL_STORAGE ?? '';

/** True when a path is inside `root` (case-insensitive on Windows). */
function isInside(candidate: string, root: string): boolean {
    const normalise = (value: string): string => {
        const resolved = path.resolve(value).replace(/\\/g, '/');
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    const target = normalise(candidate);
    const base = normalise(root);
    return target === base || target.startsWith(`${base}/`);
}

/** Only assert file-level behaviour when HOME is the harness's scratch folder. */
const HOME_IS_HERMETIC = homeDir !== '' && isInside(homeDir, TEST_HOME_ROOT);
const STORE_DIR = globalStorageDir !== '' ? path.join(globalStorageDir, 'instructions') : '';

const PRIMING_PATH = homeDir !== ''
    ? path.join(homeDir, '.copilot', 'instructions', GLOBAL_INSTRUCTIONS_FILENAME)
    : '';
const MANIFEST_PATH = STORE_DIR !== '' ? path.join(STORE_DIR, 'manifest.json') : '';

/**
 * Paths a run may create or touch, and nothing else.
 *
 * Three entries, each deliberate:
 *   - {@link PRIMING_PATH} — the only file this feature writes in the user's home,
 *     and the only one this suite is about;
 *   - {@link STORE_DIR} — the ownership/registry documents, inside the extension's
 *     own global storage (not the home tree, but asserted for completeness);
 *   - Chat Wizard's shared cache directory (`%LOCALAPPDATA%\ChatWizard`,
 *     `~/Library/Application Support/ChatWizard`, `$XDG_DATA_HOME/chatwizard`).
 *     Activation opens the SQLite cache and the event log there and SQLite creates
 *     `-shm`/`-wal` sidecars. That is the extension's own storage — exactly what
 *     the privacy section promises — and it has nothing to do with this feature.
 *
 * Anything else under the hermetic home (`~/.claude`, `~/.cursor`, another
 * `instructions` folder, a stray `<home>/*.md`) is a failure, and the message
 * names it.
 */
const ALLOWED_WRITES: readonly string[] = [
    PRIMING_PATH,
    STORE_DIR,
    getDefaultSharedCacheDir(),
].filter(allowed => allowed.length > 0);

/** Content hash of every file under `root` (absolute path → sha256). */
function snapshotTree(root: string): Map<string, string> {
    const snapshot = new Map<string, string>();
    const walk = (dir: string): void => {
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full);
            } else if (entry.isFile()) {
                try {
                    snapshot.set(instructionsPathKey(full), sha256Hex(fs.readFileSync(full, 'utf8')));
                } catch {
                    snapshot.set(instructionsPathKey(full), '<unreadable>');
                }
            }
        }
    };
    walk(root);
    return snapshot;
}

/** Paths that appeared or changed between two snapshots. */
function createdOrModified(before: Map<string, string>, after: Map<string, string>): string[] {
    const changed: string[] = [];
    for (const [filePath, hash] of after) {
        if (before.get(filePath) !== hash) { changed.push(filePath); }
    }
    return changed.sort();
}

/** The shared `~/.copilot` tree, which other Copilot components also write into. */
const COPILOT_HOME_DIR = homeDir !== '' ? path.join(homeDir, '.copilot') : '';
/** The one folder inside it that this feature owns. */
const PRIMING_DIR = homeDir !== '' ? path.join(homeDir, '.copilot', 'instructions') : '';

/**
 * Absolute paths changed by the run that are outside the Chat Wizard-owned set.
 *
 * The scope is deliberate. Under `~/.copilot` the host's own GitHub Copilot
 * components keep their chats, logs, session state and plugins, and they write
 * there while this host runs; only the `instructions` folder inside it is ours, so
 * everything else in that tree is out of scope rather than allow-listed by name
 * (a name list would break the moment Copilot adds a folder).
 *
 * Every path outside `~/.copilot` stays in scope, so a write into `~/.claude`,
 * `~/.cursor` or the home root still fails the suite.
 */
function strayWrites(before: Map<string, string>, after: Map<string, string>): string[] {
    return createdOrModified(before, after).filter(changed => {
        if (ALLOWED_WRITES.some(allowed => isInside(changed, allowed))) { return false; }
        const otherCopilotTooling = isInside(changed, COPILOT_HOME_DIR) && !isInside(changed, PRIMING_DIR);
        return !otherCopilotTooling;
    });
}

function readManifest(): InstructionsManifest {
    return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as InstructionsManifest;
}

function deletePrimingArtifacts(): void {
    fs.rmSync(PRIMING_PATH, { force: true });
    fs.rmSync(STORE_DIR, { recursive: true, force: true });
}

async function runSetupCommand(): Promise<void> {
    await vscode.commands.executeCommand(COMMAND_ID);
}

/** Baseline of the whole hermetic home, taken before this suite changes anything. */
const BASELINE = HOME_IS_HERMETIC ? snapshotTree(homeDir) : new Map<string, string>();

suite('instructionsNoStrayWrites', function () {
    this.timeout(20_000);

    suiteSetup(async () => {
        const extension = vscode.extensions.getExtension(EXTENSION_ID);
        assert.ok(extension, `extension "${EXTENSION_ID}" is not installed in the test host`);
        if (!extension!.isActive) {
            await extension!.activate();
        }
        assert.ok(extension!.isActive, 'the extension did not activate');
    });

    suiteTeardown(() => {
        // Leave the shared test profile as it was, so later runs start clean.
        deletePrimingArtifacts();
    });

    test('a cold activation with the MCP server off wrote nothing at all (D3)', function () {
        if (!HOME_IS_HERMETIC) {
            // BLOCKED: HOME is the developer's real profile on macOS.
            this.skip();
            return;
        }
        const config = vscode.workspace.getConfiguration('chatwizard');
        const mcpEnabled = config.get<boolean>(MCP_SERVER_SETTING) ?? false;
        const automatic = config.get<boolean>(GLOBAL_INSTRUCTIONS_SETTING) ?? true;

        assert.strictEqual(
            mcpEnabled,
            false,
            'this profile has chatwizard.mcpServer.enabled = true, so the D3 assertion cannot run; '
            + 'reset the test profile (.vscode-test/user-data) and re-run',
        );
        assert.strictEqual(automatic, true, 'the automatic path defaults to on; the gate under test is MCP');
        assert.ok(
            !fs.existsSync(PRIMING_PATH),
            `activation wrote ${PRIMING_PATH} although the MCP server is disabled`,
        );
        assert.ok(
            !fs.existsSync(MANIFEST_PATH),
            `activation wrote ${MANIFEST_PATH} although nothing was installed`,
        );
    });

    test('the explicit command writes the priming file and records its ownership', async function () {
        if (!HOME_IS_HERMETIC) { this.skip(); return; }
        deletePrimingArtifacts();
        const before = snapshotTree(homeDir);

        await runSetupCommand();

        assert.ok(fs.existsSync(PRIMING_PATH), 'the explicit command did not create the priming file');
        assert.strictEqual(
            fs.readFileSync(PRIMING_PATH, 'utf8'),
            GLOBAL_INSTRUCTIONS_CONTENT,
            'the installed bytes must be exactly the constant (byte-identical to 1.9.0)',
        );

        // No stray writes, and the message names any offender.
        const strays = strayWrites(before, snapshotTree(homeDir));
        assert.deepStrictEqual(strays, [], `writes outside the Chat Wizard-owned set: ${strays.join(', ')}`);

        // No write without a record.
        assert.ok(fs.existsSync(MANIFEST_PATH), 'the priming file was written without a manifest entry');
        const manifest = readManifest();
        assert.strictEqual(manifest.schemaVersion, 1);
        const entry = manifest.deployments.find(deployment => deployment.key === instructionsPathKey(PRIMING_PATH));
        assert.ok(entry, 'the manifest does not own the priming file it just wrote');
        assert.strictEqual(entry!.hash, sha256Hex(GLOBAL_INSTRUCTIONS_CONTENT));
        assert.strictEqual(entry!.revision, 1);
        assert.strictEqual(entry!.active, true);
        assert.strictEqual(entry!.origin, 'cw-created');

        // The store holds documents only — never a half-written temp file.
        const leftovers = fs.readdirSync(STORE_DIR).filter(name => name.endsWith('.tmp'));
        assert.deepStrictEqual(leftovers, [], 'a temp file survived the atomic write');
    });

    test('a second explicit run is idempotent (no rewrite, no revision bump)', async function () {
        if (!HOME_IS_HERMETIC) { this.skip(); return; }
        const before = fs.statSync(PRIMING_PATH).mtimeMs;

        await runSetupCommand();

        assert.strictEqual(
            fs.statSync(PRIMING_PATH).mtimeMs,
            before,
            'the file was rewritten although it was unchanged',
        );
        const entry = readManifest().deployments.find(d => d.key === instructionsPathKey(PRIMING_PATH));
        assert.strictEqual(entry!.revision, 1, 'an unchanged file must not consume a revision');
    });

    test('a hand-edited file is replaced only by an explicit run, and the revision increments', async function () {
        if (!HOME_IS_HERMETIC) { this.skip(); return; }
        fs.appendFileSync(PRIMING_PATH, '\n- my own extra rule\n', 'utf8');
        const editedHash = sha256Hex(fs.readFileSync(PRIMING_PATH, 'utf8'));

        await runSetupCommand();

        assert.strictEqual(
            fs.readFileSync(PRIMING_PATH, 'utf8'),
            GLOBAL_INSTRUCTIONS_CONTENT,
            'the explicit command must replace the edited file',
        );
        const entry = readManifest().deployments.find(d => d.key === instructionsPathKey(PRIMING_PATH));
        assert.strictEqual(entry!.revision, 2, 'replacing an edited file must increment the revision');
        assert.strictEqual(entry!.hash, sha256Hex(GLOBAL_INSTRUCTIONS_CONTENT));
        assert.notStrictEqual(entry!.hash, editedHash, 'the record must be the new bytes, not the edit');
    });

    test('deleting the manifest keeps the file and re-records ownership (adopt)', async function () {
        if (!HOME_IS_HERMETIC) { this.skip(); return; }
        const before = fs.statSync(PRIMING_PATH).mtimeMs;
        fs.rmSync(MANIFEST_PATH, { force: true });

        await runSetupCommand();

        assert.strictEqual(fs.statSync(PRIMING_PATH).mtimeMs, before, 'adoption must not rewrite the file');
        assert.strictEqual(fs.readFileSync(PRIMING_PATH, 'utf8'), GLOBAL_INSTRUCTIONS_CONTENT);
        const entry = readManifest().deployments.find(d => d.key === instructionsPathKey(PRIMING_PATH));
        assert.ok(entry, 'ownership was not re-recorded');
        assert.strictEqual(entry!.origin, 'cw-adopted');
        assert.strictEqual(entry!.revision, 1);
        assert.strictEqual(entry!.hash, sha256Hex(GLOBAL_INSTRUCTIONS_CONTENT));
    });

    test('nothing outside the Chat Wizard-owned set was written during this suite', function () {
        if (!HOME_IS_HERMETIC) { this.skip(); return; }
        const strays = strayWrites(BASELINE, snapshotTree(homeDir));
        assert.deepStrictEqual(strays, [], `unexpected writes in the test home: ${strays.join(', ')}`);
    });

    test('~/.copilot/instructions holds the priming file and nothing else', function () {
        if (!HOME_IS_HERMETIC) { this.skip(); return; }
        const otherEntries = fs.existsSync(PRIMING_DIR)
            ? fs.readdirSync(PRIMING_DIR).filter(name => name !== GLOBAL_INSTRUCTIONS_FILENAME)
            : [];
        assert.deepStrictEqual(
            otherEntries,
            [],
            `the shared instructions folder may only contain ${GLOBAL_INSTRUCTIONS_FILENAME}`,
        );
    });
});
