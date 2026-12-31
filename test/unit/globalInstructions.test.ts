// test/unit/globalInstructions.test.ts
//
// Guards the Chat Wizard priming file for GitHub Copilot and the write path that
// installs it:
//   - its content is stable and complete (the four MCP tools it teaches),
//   - the automatic path is opt-OUT and additionally gated on the MCP server (D3),
//   - the decision table covers every (disk, manifest, desired, explicit)
//     combination, including `adopt` and `update-cw-revision`,
//   - a file the user edited is never replaced by the automatic path — the defect
//     this phase exists to end ("user edit survives reactivation"),
//   - no write ever happens without a manifest entry recording its hash/revision,
//   - a file that exists but cannot be read is never replaced automatically
//     ("could not look" is not "nothing is there"),
//   - the settings are really declared with their documented defaults.
//
// The flows run against a real `ManifestStore` in a temp directory, so
// store → decision → write is exercised end to end rather than mocked.

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
    CURRENT_CONTENT_HASH,
    GLOBAL_INSTRUCTIONS_CONTENT,
    GLOBAL_INSTRUCTIONS_FILENAME,
    GLOBAL_INSTRUCTIONS_SETTING,
    KNOWN_CW_CONTENT_HASHES,
    MCP_OFF_WARNING,
    MCP_SERVER_SETTING,
    applyGlobalInstructions,
    decideGlobalInstructionsAction,
    resolveGlobalInstructionsEnabled,
    resolveMcpServerEnabled,
    type GlobalInstructionsFileSystem,
    type GlobalInstructionsSettings,
    type PrimingManifest,
} from '../../src/mcp/globalInstructions';
import { sha256Hex } from '../../src/instructions/hash';
import { ManifestStore } from '../../src/instructions/manifest';

const USER_EDIT = '# my own instructions\n\n- always write tests first\n';
/** A hypothetical older Chat Wizard revision, used to prove the `adopt` row. */
const OLD_CW_REVISION = '# Copilot instructions\n\n- call chatwizard_get_context\n';
const OLD_REVISION_HASH = sha256Hex(OLD_CW_REVISION);

const AUTOMATIC_ON: GlobalInstructionsSettings = { automaticEnabled: true, mcpEnabled: true };

/** In-memory filesystem seam: every write is recorded, including "none". */
class MemoryFileSystem implements GlobalInstructionsFileSystem {
    readonly writes: Array<{ filePath: string; content: string }> = [];
    constructor(public content: string | null) {}

    async readFile(): Promise<string | null> {
        return this.content;
    }

    async writeFile(filePath: string, content: string): Promise<void> {
        this.writes.push({ filePath, content });
        this.content = content;
    }
}

/** Filesystem that refuses every write, to prove the failure path records nothing. */
class FailingFileSystem extends MemoryFileSystem {
    async writeFile(): Promise<void> {
        throw new Error('EACCES: permission denied');
    }
}

/**
 * Filesystem whose read rejects: the file is there, but cannot be inspected.
 *
 * Distinct from `content === null`, which means "no file yet" — the writer must
 * never confuse the two, or it overwrites bytes it never read.
 */
class UnreadableFileSystem extends MemoryFileSystem {
    async readFile(): Promise<string | null> {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    }
}

interface Harness {
    dir: string;
    filePath: string;
    fileSystem: MemoryFileSystem;
    manifest: ManifestStore;
}

function makeHarness(existing: string | null): Harness {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-priming-'));
    return {
        dir,
        filePath: path.join(dir, '.copilot', 'instructions', GLOBAL_INSTRUCTIONS_FILENAME),
        fileSystem: new MemoryFileSystem(existing),
        manifest: new ManifestStore({
            storageDir: path.join(dir, 'globalStorage'),
            now: () => new Date('2026-01-01T00:00:00.000Z'),
        }),
    };
}

function cleanUp(harness: Harness): void {
    fs.rmSync(harness.dir, { recursive: true, force: true });
}

suite('globalInstructions — content and settings', () => {
    test('content carries the frontmatter Copilot needs to load it', () => {
        const lines = GLOBAL_INSTRUCTIONS_CONTENT.split('\n');
        assert.strictEqual(lines[0], '---');
        assert.strictEqual(lines[4], '---');
        assert.ok(GLOBAL_INSTRUCTIONS_CONTENT.includes('applyTo: "**"'), 'must apply to every file');
        assert.ok(GLOBAL_INSTRUCTIONS_CONTENT.includes('name: '), 'must declare a name');
        assert.ok(GLOBAL_INSTRUCTIONS_CONTENT.includes('description: '), 'must declare a description');
    });

    test('content names every MCP tool it tells the model to call', () => {
        for (const tool of [
            'chatwizard_get_context',
            'chatwizard_search',
            'chatwizard_list_recent',
            'chatwizard_get_session',
        ]) {
            assert.ok(GLOBAL_INSTRUCTIONS_CONTENT.includes(tool), `missing ${tool}`);
        }
    });

    test('content uses LF only (a CRLF rewrite would look like a user edit)', () => {
        assert.ok(!GLOBAL_INSTRUCTIONS_CONTENT.includes('\r'), 'content must not contain CR');
        assert.ok(GLOBAL_INSTRUCTIONS_CONTENT.endsWith('use the tools above.'), 'stable tail');
    });

    test('file name is the Chat Wizard-owned one inside ~/.copilot/instructions', () => {
        assert.strictEqual(GLOBAL_INSTRUCTIONS_FILENAME, 'chatwizard-global.instructions.md');
    });

    test('the current content hash is one of the known Chat Wizard revisions', () => {
        assert.strictEqual(CURRENT_CONTENT_HASH, sha256Hex(GLOBAL_INSTRUCTIONS_CONTENT));
        assert.ok(
            KNOWN_CW_CONTENT_HASHES.includes(CURRENT_CONTENT_HASH),
            'a build must always recognise the content it writes',
        );
    });

    test('a missing instructions setting means the automatic path is ENABLED (opt-out)', () => {
        assert.strictEqual(resolveGlobalInstructionsEnabled(undefined), true);
    });

    test('a missing MCP setting means the MCP server is DISABLED (opt-in, D3)', () => {
        assert.strictEqual(resolveMcpServerEnabled(undefined), false);
    });

    test('explicit true/false are honoured for both settings', () => {
        assert.strictEqual(resolveGlobalInstructionsEnabled(true), true);
        assert.strictEqual(resolveGlobalInstructionsEnabled(false), false);
        assert.strictEqual(resolveMcpServerEnabled(true), true);
        assert.strictEqual(resolveMcpServerEnabled(false), false);
    });

    test('the settings are declared in package.json with their documented defaults', () => {
        const pkgPath = path.join(__dirname, '..', '..', '..', 'package.json');
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
            contributes: {
                configuration:
                    | { properties?: Record<string, { type?: string; default?: unknown }> }
                    | Array<{ properties?: Record<string, { type?: string; default?: unknown }> }>;
            };
        };
        // `contributes.configuration` is an array of titled sections in this manifest.
        const sections = Array.isArray(pkg.contributes.configuration)
            ? pkg.contributes.configuration
            : [pkg.contributes.configuration];
        const properties = Object.assign({}, ...sections.map(s => s.properties ?? {})) as Record<
            string,
            { type?: string; default?: unknown }
        >;

        const instructions = properties[`chatwizard.${GLOBAL_INSTRUCTIONS_SETTING}`];
        assert.ok(instructions, `chatwizard.${GLOBAL_INSTRUCTIONS_SETTING} is not declared in package.json`);
        assert.strictEqual(instructions.type, 'boolean');
        assert.strictEqual(instructions.default, true, 'the setting must default to true (opt-out)');

        const mcp = properties[`chatwizard.${MCP_SERVER_SETTING}`];
        assert.ok(mcp, `chatwizard.${MCP_SERVER_SETTING} is not declared in package.json`);
        assert.strictEqual(mcp.default, false, 'the MCP server must stay opt-in (D3 depends on it)');
    });
});

suite('globalInstructions — decision table', () => {
    /** Auto runs with no record of the file. */
    const automatic = { allowReplace: false };

    test('row: no file → create (recorded or not, automatic or explicit)', () => {
        for (const allowReplace of [false, true]) {
            for (const ownership of [null, { hash: OLD_REVISION_HASH, revision: 4 }]) {
                assert.strictEqual(
                    decideGlobalInstructionsAction(null, GLOBAL_INSTRUCTIONS_CONTENT, { allowReplace, ownership }),
                    'create',
                );
            }
        }
    });

    test('row: disk == desired → unchanged, even for an explicit run', () => {
        for (const allowReplace of [false, true]) {
            for (const ownership of [null, { hash: OLD_REVISION_HASH, revision: 4 }]) {
                assert.strictEqual(
                    decideGlobalInstructionsAction(
                        GLOBAL_INSTRUCTIONS_CONTENT,
                        GLOBAL_INSTRUCTIONS_CONTENT,
                        { allowReplace, ownership },
                    ),
                    'unchanged',
                );
            }
        }
    });

    test('row: unrecorded file that is a known Chat Wizard revision → adopt', () => {
        for (const allowReplace of [false, true]) {
            assert.strictEqual(
                decideGlobalInstructionsAction(OLD_CW_REVISION, GLOBAL_INSTRUCTIONS_CONTENT, {
                    allowReplace,
                    ownership: null,
                    knownContentHashes: [OLD_REVISION_HASH, CURRENT_CONTENT_HASH],
                }),
                'adopt',
            );
        }
    });

    test('row: disk == recorded hash and desired differs → update-cw-revision', () => {
        for (const allowReplace of [false, true]) {
            assert.strictEqual(
                decideGlobalInstructionsAction(OLD_CW_REVISION, GLOBAL_INSTRUCTIONS_CONTENT, {
                    allowReplace,
                    ownership: { hash: OLD_REVISION_HASH, revision: 3 },
                }),
                'update-cw-revision',
            );
        }
    });

    test('row: disk hash ≠ recorded hash → skip-external-modification when automatic', () => {
        assert.strictEqual(
            decideGlobalInstructionsAction(USER_EDIT, GLOBAL_INSTRUCTIONS_CONTENT, {
                allowReplace: false,
                ownership: { hash: OLD_REVISION_HASH, revision: 3 },
            }),
            'skip-external-modification',
        );
    });

    test('row: disk hash ≠ recorded hash → replace-approved when explicit', () => {
        assert.strictEqual(
            decideGlobalInstructionsAction(USER_EDIT, GLOBAL_INSTRUCTIONS_CONTENT, {
                allowReplace: true,
                ownership: { hash: OLD_REVISION_HASH, revision: 3 },
            }),
            'replace-approved',
        );
    });

    test('row: unrecorded file that is NOT a known revision → skip / replace-approved', () => {
        assert.strictEqual(
            decideGlobalInstructionsAction(USER_EDIT, GLOBAL_INSTRUCTIONS_CONTENT, automatic),
            'skip-external-modification',
        );
        assert.strictEqual(
            decideGlobalInstructionsAction(USER_EDIT, GLOBAL_INSTRUCTIONS_CONTENT, { allowReplace: true }),
            'replace-approved',
        );
    });

    test('a one-byte difference, an empty file and a CRLF copy are all user edits', () => {
        for (const edited of ['', '\n', GLOBAL_INSTRUCTIONS_CONTENT + '\n', GLOBAL_INSTRUCTIONS_CONTENT.replace(/\n/g, '\r\n')]) {
            assert.strictEqual(
                decideGlobalInstructionsAction(edited, GLOBAL_INSTRUCTIONS_CONTENT, automatic),
                'skip-external-modification',
                `expected an external modification for ${JSON.stringify(edited.slice(0, 20))}`,
            );
        }
    });

    test('a file edited back to a known revision is still a modification when recorded', () => {
        // Conservative on purpose: once ownership is recorded, only the recorded
        // hash authorises an automatic write.
        assert.strictEqual(
            decideGlobalInstructionsAction(OLD_CW_REVISION, GLOBAL_INSTRUCTIONS_CONTENT, {
                allowReplace: false,
                ownership: { hash: sha256Hex(USER_EDIT), revision: 7 },
            }),
            'skip-external-modification',
        );
    });

    test('the automatic path can never write when the disk hash differs from the record', () => {
        const recorded = sha256Hex(OLD_CW_REVISION);
        const diskStates: Array<string | null> = [
            null,
            GLOBAL_INSTRUCTIONS_CONTENT,
            USER_EDIT,
            '',
            GLOBAL_INSTRUCTIONS_CONTENT + '\n',
            OLD_CW_REVISION,
        ];
        for (const disk of diskStates) {
            for (const ownership of [null, { hash: recorded, revision: 3 }]) {
                const action = decideGlobalInstructionsAction(disk, GLOBAL_INSTRUCTIONS_CONTENT, {
                    allowReplace: false,
                    ownership,
                    knownContentHashes: [OLD_REVISION_HASH, CURRENT_CONTENT_HASH],
                });
                const writes = action === 'create' || action === 'update-cw-revision';
                if (!writes) { continue; }
                const allowed = disk === null
                    ? ownership === null || ownership.hash === recorded
                    : hashOf(disk) === recorded;
                assert.ok(allowed, `action ${action} would write over ${String(disk).slice(0, 12)}`);
            }
        }
    });
});

function hashOf(text: string): string {
    return sha256Hex(text);
}

suite('globalInstructions — installation flows', () => {
    test('automatic path OFF: nothing is written and nothing is recorded', async () => {
        const harness = makeHarness(null);
        try {
            const result = await applyGlobalInstructions({
                filePath: harness.filePath,
                fileSystem: harness.fileSystem,
                manifest: harness.manifest,
                settings: { automaticEnabled: false, mcpEnabled: true },
                explicit: false,
            });
            assert.strictEqual(result.outcome, 'skipped-automatic-off');
            assert.strictEqual(result.wroteFile, false);
            assert.strictEqual(harness.fileSystem.writes.length, 0);
            assert.ok(!fs.existsSync(harness.manifest.path), 'the manifest must not even be created');
        } finally {
            cleanUp(harness);
        }
    });

    test('D3: automatic path with the MCP server OFF writes nothing', async () => {
        const harness = makeHarness(null);
        try {
            const result = await applyGlobalInstructions({
                filePath: harness.filePath,
                fileSystem: harness.fileSystem,
                manifest: harness.manifest,
                settings: { automaticEnabled: true, mcpEnabled: false },
                explicit: false,
            });
            assert.strictEqual(result.outcome, 'skipped-mcp-off');
            assert.strictEqual(harness.fileSystem.writes.length, 0);
            assert.ok(!fs.existsSync(harness.manifest.path));
        } finally {
            cleanUp(harness);
        }
    });

    test('the explicit command writes even with both settings off, and warns about MCP', async () => {
        const harness = makeHarness(null);
        try {
            const result = await applyGlobalInstructions({
                filePath: harness.filePath,
                fileSystem: harness.fileSystem,
                manifest: harness.manifest,
                settings: { automaticEnabled: false, mcpEnabled: false },
                explicit: true,
            });
            assert.strictEqual(result.outcome, 'create');
            assert.strictEqual(result.wroteFile, true);
            assert.strictEqual(result.warning, MCP_OFF_WARNING);
            assert.strictEqual(harness.fileSystem.content, GLOBAL_INSTRUCTIONS_CONTENT);
        } finally {
            cleanUp(harness);
        }
    });

    test('create records the hash, revision 1 and origin cw-created', async () => {
        const harness = makeHarness(null);
        try {
            const result = await applyGlobalInstructions({
                filePath: harness.filePath,
                fileSystem: harness.fileSystem,
                manifest: harness.manifest,
                settings: AUTOMATIC_ON,
                explicit: false,
            });
            assert.strictEqual(result.outcome, 'create');
            assert.strictEqual(result.recordedOwnership, true);
            assert.strictEqual(harness.fileSystem.content, GLOBAL_INSTRUCTIONS_CONTENT);

            const entry = await harness.manifest.getEntry(harness.filePath);
            assert.ok(entry, 'no manifest entry was recorded');
            assert.strictEqual(entry!.hash, sha256Hex(GLOBAL_INSTRUCTIONS_CONTENT));
            assert.strictEqual(entry!.revision, 1);
            assert.strictEqual(entry!.origin, 'cw-created');
            assert.strictEqual(entry!.active, true);
            assert.strictEqual(entry!.path, harness.filePath);
        } finally {
            cleanUp(harness);
        }
    });

    test('regression "user edit survives reactivation": the automatic path never overwrites it', async () => {
        const harness = makeHarness(null);
        try {
            // 1. Chat Wizard installs the file and records it.
            await applyGlobalInstructions({
                filePath: harness.filePath,
                fileSystem: harness.fileSystem,
                manifest: harness.manifest,
                settings: AUTOMATIC_ON,
                explicit: false,
            });
            // 2. The user edits it.
            harness.fileSystem.content = USER_EDIT;
            const recordedHash = (await harness.manifest.getEntry(harness.filePath))!.hash;

            // 3. Every later activation (automatic path) leaves it alone.
            const result = await applyGlobalInstructions({
                filePath: harness.filePath,
                fileSystem: harness.fileSystem,
                manifest: harness.manifest,
                settings: AUTOMATIC_ON,
                explicit: false,
            });

            assert.strictEqual(result.outcome, 'skip-external-modification');
            assert.strictEqual(result.wroteFile, false);
            assert.strictEqual(harness.fileSystem.writes.length, 1, 'the edit must not be rewritten');
            assert.strictEqual(harness.fileSystem.content, USER_EDIT);
            assert.ok(result.message.includes(harness.filePath), 'the message must name the file');
            assert.strictEqual(
                (await harness.manifest.getEntry(harness.filePath))!.hash,
                recordedHash,
                'the manifest must still hold the pre-edit hash',
            );
        } finally {
            cleanUp(harness);
        }
    });

    test('the explicit command replaces a user-edited file and bumps the revision', async () => {
        const harness = makeHarness(null);
        try {
            await applyGlobalInstructions({
                filePath: harness.filePath,
                fileSystem: harness.fileSystem,
                manifest: harness.manifest,
                settings: AUTOMATIC_ON,
                explicit: false,
            });
            harness.fileSystem.content = USER_EDIT;

            const result = await applyGlobalInstructions({
                filePath: harness.filePath,
                fileSystem: harness.fileSystem,
                manifest: harness.manifest,
                settings: AUTOMATIC_ON,
                explicit: true,
            });

            assert.strictEqual(result.outcome, 'replace-approved');
            assert.strictEqual(harness.fileSystem.content, GLOBAL_INSTRUCTIONS_CONTENT);
            const entry = await harness.manifest.getEntry(harness.filePath);
            assert.strictEqual(entry!.revision, 2);
            assert.strictEqual(entry!.hash, sha256Hex(GLOBAL_INSTRUCTIONS_CONTENT));
            assert.strictEqual(entry!.origin, 'cw-created', 'provenance must survive a revision');
        } finally {
            cleanUp(harness);
        }
    });

    test('a recorded, unchanged file is left alone without touching the manifest', async () => {
        const harness = makeHarness(null);
        try {
            await applyGlobalInstructions({
                filePath: harness.filePath,
                fileSystem: harness.fileSystem,
                manifest: harness.manifest,
                settings: AUTOMATIC_ON,
                explicit: false,
            });
            const manifestBefore = fs.readFileSync(harness.manifest.path, 'utf8');

            const result = await applyGlobalInstructions({
                filePath: harness.filePath,
                fileSystem: harness.fileSystem,
                manifest: harness.manifest,
                settings: AUTOMATIC_ON,
                explicit: false,
            });

            assert.strictEqual(result.outcome, 'unchanged');
            assert.strictEqual(result.recordedOwnership, false);
            assert.strictEqual(harness.fileSystem.writes.length, 1);
            assert.strictEqual(fs.readFileSync(harness.manifest.path, 'utf8'), manifestBefore);
        } finally {
            cleanUp(harness);
        }
    });

    test('a byte-identical but unrecorded file is adopted, not rewritten', async () => {
        const harness = makeHarness(GLOBAL_INSTRUCTIONS_CONTENT);
        try {
            const result = await applyGlobalInstructions({
                filePath: harness.filePath,
                fileSystem: harness.fileSystem,
                manifest: harness.manifest,
                settings: AUTOMATIC_ON,
                explicit: false,
            });
            assert.strictEqual(result.outcome, 'adopt');
            assert.strictEqual(result.wroteFile, false);
            assert.strictEqual(harness.fileSystem.writes.length, 0);
            const entry = await harness.manifest.getEntry(harness.filePath);
            assert.strictEqual(entry!.origin, 'cw-adopted');
            assert.strictEqual(entry!.revision, 1);
            assert.strictEqual(entry!.hash, sha256Hex(GLOBAL_INSTRUCTIONS_CONTENT));
        } finally {
            cleanUp(harness);
        }
    });

    test('an unrecorded file matching an older Chat Wizard revision is adopted as-is', async () => {
        const harness = makeHarness(OLD_CW_REVISION);
        try {
            const result = await applyGlobalInstructions({
                filePath: harness.filePath,
                fileSystem: harness.fileSystem,
                manifest: harness.manifest,
                settings: AUTOMATIC_ON,
                explicit: false,
                knownContentHashes: [OLD_REVISION_HASH, CURRENT_CONTENT_HASH],
            });
            assert.strictEqual(result.outcome, 'adopt');
            assert.strictEqual(harness.fileSystem.writes.length, 0);
            assert.strictEqual(harness.fileSystem.content, OLD_CW_REVISION, 'the older bytes must survive');
            const entry = await harness.manifest.getEntry(harness.filePath);
            assert.strictEqual(entry!.hash, OLD_REVISION_HASH, 'the adopted hash is the one on disk');
        } finally {
            cleanUp(harness);
        }
    });

    test('an outdated but unmodified file is updated to the current revision', async () => {
        const harness = makeHarness(OLD_CW_REVISION);
        try {
            await harness.manifest.record({
                path: harness.filePath,
                hash: OLD_REVISION_HASH,
                revision: 3,
                origin: 'cw-adopted',
            });

            const result = await applyGlobalInstructions({
                filePath: harness.filePath,
                fileSystem: harness.fileSystem,
                manifest: harness.manifest,
                settings: AUTOMATIC_ON,
                explicit: false,
            });

            assert.strictEqual(result.outcome, 'update-cw-revision');
            assert.strictEqual(result.wroteFile, true);
            assert.strictEqual(harness.fileSystem.content, GLOBAL_INSTRUCTIONS_CONTENT);
            const entry = await harness.manifest.getEntry(harness.filePath);
            assert.strictEqual(entry!.revision, 4, 'the revision must increment');
            assert.strictEqual(entry!.hash, CURRENT_CONTENT_HASH);
            assert.strictEqual(entry!.origin, 'cw-adopted', 'adoption provenance must survive');
        } finally {
            cleanUp(harness);
        }
    });

    test('a failed write records nothing and names the path', async () => {
        const harness = makeHarness(null);
        const failing = new FailingFileSystem(null);
        try {
            const result = await applyGlobalInstructions({
                filePath: harness.filePath,
                fileSystem: failing,
                manifest: harness.manifest,
                settings: AUTOMATIC_ON,
                explicit: false,
            });
            assert.strictEqual(result.outcome, 'write-failed');
            assert.strictEqual(result.wroteFile, false);
            assert.strictEqual(result.recordedOwnership, false);
            assert.ok(result.message.includes(harness.filePath), 'the message must name the offending path');
            assert.ok(!fs.existsSync(harness.manifest.path), 'a failed write must not create a manifest entry');
        } finally {
            cleanUp(harness);
        }
    });

    test('a write that cannot be recorded is reported, not hidden', async () => {
        const harness = makeHarness(null);
        const failingManifest: PrimingManifest = {
            getEntry: async () => undefined,
            record: async () => { throw new Error('disk full'); },
        };
        try {
            const result = await applyGlobalInstructions({
                filePath: harness.filePath,
                fileSystem: harness.fileSystem,
                manifest: failingManifest,
                settings: AUTOMATIC_ON,
                explicit: false,
            });
            assert.strictEqual(result.outcome, 'record-failed');
            assert.strictEqual(result.wroteFile, true);
            assert.strictEqual(result.recordedOwnership, false);
            assert.ok(result.message.includes(harness.filePath));
            assert.ok(result.message.includes('disk full'));
        } finally {
            cleanUp(harness);
        }
    });

    test('an unreadable file is never replaced by the automatic path', async () => {
        const harness = makeHarness(null);
        const unreadable = new UnreadableFileSystem(null);
        try {
            const result = await applyGlobalInstructions({
                filePath: harness.filePath,
                fileSystem: unreadable,
                manifest: harness.manifest,
                settings: AUTOMATIC_ON,
                explicit: false,
            });

            assert.strictEqual(result.outcome, 'skip-unreadable');
            assert.strictEqual(result.wroteFile, false);
            assert.strictEqual(result.recordedOwnership, false);
            assert.strictEqual(unreadable.writes.length, 0, 'a file we could not read must not be overwritten');
            assert.ok(result.message.includes(harness.filePath), 'the message must name the file');
            assert.ok(result.message.includes('EACCES'), 'the message must say why it was left alone');
            assert.ok(!fs.existsSync(harness.manifest.path), 'nothing may be recorded for a file left alone');
        } finally {
            cleanUp(harness);
        }
    });

    test('the explicit command still replaces a file it cannot read, and bumps the revision', async () => {
        const harness = makeHarness(null);
        const unreadable = new UnreadableFileSystem(null);
        try {
            await harness.manifest.record({
                path: harness.filePath,
                hash: CURRENT_CONTENT_HASH,
                revision: 2,
                origin: 'cw-created',
            });

            const result = await applyGlobalInstructions({
                filePath: harness.filePath,
                fileSystem: unreadable,
                manifest: harness.manifest,
                settings: AUTOMATIC_ON,
                explicit: true,
            });

            assert.strictEqual(result.outcome, 'replace-approved');
            assert.strictEqual(result.wroteFile, true);
            assert.strictEqual(unreadable.writes.length, 1);
            assert.strictEqual(unreadable.content, GLOBAL_INSTRUCTIONS_CONTENT);
            assert.ok(result.message.includes('could not be read'), 'the message must say why');
            assert.strictEqual(
                (await harness.manifest.getEntry(harness.filePath))!.revision,
                3,
                'the revision must increment',
            );
        } finally {
            cleanUp(harness);
        }
    });
});
