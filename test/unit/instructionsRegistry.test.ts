// test/unit/instructionsRegistry.test.ts
//
// Phase 0 acceptance for the registry/manifest stores (P0-B):
//   - schema v1 round-trip, additive migration scaffolding with a written history,
//   - atomic writes: no partially written document is ever observable,
//   - a corrupt `registry.json` is recovered and reported, never silently lost,
//   - a document from a newer build is left untouched,
//   - two paths differing only by case/separator resolve to one key on Windows,
//   - export is deterministic, and reset/export are usable from a command later.

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
    JsonStore,
    JSON_STORE_SCHEMA_VERSION,
    nodeJsonStoreFs,
    type JsonStoreFs,
    type JsonStoreMigration,
} from '../../src/instructions/jsonStore';
import { instructionsPathKey, manifestPath, registryPath } from '../../src/instructions/paths';
import {
    REGISTRY_SCHEMA_HISTORY,
    RegistryStore,
    createEmptyRegistry,
    serialiseRegistry,
    type InstructionsRegistry,
} from '../../src/instructions/registry';
import {
    MANIFEST_SCHEMA_HISTORY,
    ManifestStore,
    createEmptyManifest,
    serialiseManifest,
    type InstructionsManifest,
} from '../../src/instructions/manifest';

const FIXTURES = path.join(__dirname, '..', 'fixtures', 'instructions');

function makeTempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'cw-instructions-'));
}

/** A store over an arbitrary JSON document, for the atomicity/migration tests. */
interface ProbeDocument {
    schemaVersion: number;
    value?: string;
    legacy?: string;
}

function makeProbeStore(
    dir: string,
    overrides: { fs?: JsonStoreFs; migrations?: JsonStoreMigration[]; report?: (m: string) => void } = {},
): JsonStore<ProbeDocument> {
    return new JsonStore<ProbeDocument>({
        filePath: path.join(dir, 'probe.json'),
        createEmpty: () => ({ schemaVersion: JSON_STORE_SCHEMA_VERSION }),
        migrations: overrides.migrations,
        report: overrides.report,
        fs: overrides.fs,
    });
}

/** Reads a fixture into a temp directory as the store's own file. */
function installFixture(dir: string, fixtureName: string, targetName: string): string {
    const storeDir = path.join(dir, 'instructions');
    fs.mkdirSync(storeDir, { recursive: true });
    const target = path.join(storeDir, targetName);
    fs.copyFileSync(path.join(FIXTURES, fixtureName), target);
    return target;
}

suite('instructionsRegistry — schema v1', () => {
    test('the stores live under <globalStorage>/instructions', () => {
        const storage = path.join('c:', 'storage');
        assert.ok(registryPath(storage).endsWith(path.join('instructions', 'registry.json')));
        assert.ok(manifestPath(storage).endsWith(path.join('instructions', 'manifest.json')));
    });

    test('the schema history is written down and starts at version 1', () => {
        assert.deepStrictEqual(REGISTRY_SCHEMA_HISTORY.map(entry => entry.version), [1]);
        assert.deepStrictEqual(MANIFEST_SCHEMA_HISTORY.map(entry => entry.version), [1]);
        assert.ok(REGISTRY_SCHEMA_HISTORY[0].description.length > 0);
        assert.ok(MANIFEST_SCHEMA_HISTORY[0].description.length > 0);
        assert.strictEqual(JSON_STORE_SCHEMA_VERSION, 1);
    });

    test('an empty registry is stamped with the current schema version', () => {
        const registry = createEmptyRegistry();
        assert.strictEqual(registry.schemaVersion, 1);
        assert.deepStrictEqual(registry.instructions, []);
        assert.deepStrictEqual(registry.evidence, []);
        assert.deepStrictEqual(registry.consent, {});
        assert.deepStrictEqual(registry.revisions, []);
    });

    test('a missing registry reads as empty without creating anything', async () => {
        const dir = makeTempDir();
        try {
            const store = new RegistryStore({ storageDir: dir });
            const { data, status } = await store.load();
            assert.strictEqual(status, 'missing');
            assert.strictEqual(data.schemaVersion, 1);
            assert.ok(!fs.existsSync(path.dirname(store.path)), 'reading must not create the directory');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('round-trip: save then load returns exactly what was written', async () => {
        const dir = makeTempDir();
        try {
            const store = new RegistryStore({ storageDir: dir });
            const registry = JSON.parse(
                fs.readFileSync(path.join(FIXTURES, 'registry.v1.json'), 'utf8'),
            ) as InstructionsRegistry;

            await store.save(registry);
            const { data, status } = await store.load();

            assert.strictEqual(status, 'loaded');
            assert.deepStrictEqual(data, registry);
            assert.strictEqual(data.schemaVersion, 1);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('a v1 fixture loads as v1 and keeps every field', async () => {
        const dir = makeTempDir();
        try {
            installFixture(dir, 'registry.v1.json', 'registry.json');
            const store = new RegistryStore({ storageDir: dir });
            const { data, status } = await store.load();
            assert.strictEqual(status, 'loaded');
            assert.strictEqual(data.instructions.length, 2);
            assert.strictEqual(data.instructions[0].wording, 'Always prefer small, reviewable commits.');
            assert.deepStrictEqual(data.instructions[0].conditions.appliesTo, ['**/*.ts']);
            assert.strictEqual(data.instructions[0].evidence[0].role, 'user');
            assert.strictEqual(data.consent.llmDiscovery?.provider, 'vscode');
            assert.strictEqual(data.revisions.length, 1);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('export is deterministic: insertion order does not change the bytes', () => {
        const registry = JSON.parse(
            fs.readFileSync(path.join(FIXTURES, 'registry.v1.json'), 'utf8'),
        ) as InstructionsRegistry;
        const shuffled: InstructionsRegistry = {
            ...registry,
            instructions: [...registry.instructions].reverse().map(instruction => ({
                ...instruction,
                evidence: [...instruction.evidence].reverse(),
                deployment: instruction.deployment ? [...instruction.deployment].reverse() : undefined,
            })),
            evidence: [...registry.evidence].reverse(),
            revisions: [...registry.revisions].reverse(),
        };
        assert.strictEqual(serialiseRegistry(registry), serialiseRegistry(shuffled));
    });

    test('export reads the stored document and is byte-identical to serialise()', async () => {
        const dir = makeTempDir();
        try {
            const store = new RegistryStore({ storageDir: dir });
            const registry = JSON.parse(
                fs.readFileSync(path.join(FIXTURES, 'registry.v1.json'), 'utf8'),
            ) as InstructionsRegistry;
            await store.save(registry);
            assert.strictEqual(await store.exportJson(), serialiseRegistry(registry));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('reset replaces the registry with an empty, versioned document', async () => {
        const dir = makeTempDir();
        try {
            const store = new RegistryStore({ storageDir: dir });
            const registry = JSON.parse(
                fs.readFileSync(path.join(FIXTURES, 'registry.v1.json'), 'utf8'),
            ) as InstructionsRegistry;
            await store.save(registry);

            const reset = await store.reset();
            assert.deepStrictEqual(reset, createEmptyRegistry());
            const { data } = await store.load();
            assert.deepStrictEqual(data, createEmptyRegistry());
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

/** The production seam with one operation broken, to inject a mid-write failure. */
function withBroken(operation: keyof JsonStoreFs, message: string): JsonStoreFs {
    return {
        ...nodeJsonStoreFs,
        [operation]: async () => { throw new Error(message); },
    } as JsonStoreFs;
}

suite('instructionsRegistry — recovery, migration and atomicity', () => {
    test('a corrupt document is backed up and reported, never silently overwritten', async () => {
        const dir = makeTempDir();
        try {
            const file = path.join(dir, 'probe.json');
            fs.writeFileSync(file, '{ this is not json', 'utf8');
            const reports: string[] = [];
            const store = makeProbeStore(dir, { report: message => reports.push(message) });

            const { data, status } = await store.read();

            assert.strictEqual(status, 'recovered');
            assert.strictEqual(data.schemaVersion, 1);
            assert.strictEqual(fs.readFileSync(file, 'utf8'), '{ this is not json', 'the file must not be rewritten');
            assert.strictEqual(fs.readFileSync(`${file}.bak`, 'utf8'), '{ this is not json');
            assert.ok(reports.join(' ').includes('probe.json.bak'), 'the report must name the backup');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('a JSON document that is not an object is treated as corrupt', async () => {
        const dir = makeTempDir();
        try {
            const file = path.join(dir, 'probe.json');
            for (const bad of ['[]', 'null', '"text"', '42']) {
                fs.writeFileSync(file, bad, 'utf8');
                const store = makeProbeStore(dir);
                const { status } = await store.read();
                assert.strictEqual(status, 'recovered', `expected recovery for ${bad}`);
                assert.ok(fs.existsSync(`${file}.bak`));
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('an invalid schemaVersion is recovered; a newer one is left untouched', async () => {
        const dir = makeTempDir();
        try {
            const file = path.join(dir, 'probe.json');

            fs.writeFileSync(file, JSON.stringify({ schemaVersion: '1' }), 'utf8');
            const invalid = await makeProbeStore(dir).read();
            assert.strictEqual(invalid.status, 'recovered');

            const newerPayload = JSON.stringify({ schemaVersion: 99, value: 'from the future' });
            fs.writeFileSync(file, newerPayload, 'utf8');
            const reports: string[] = [];
            const newer = await makeProbeStore(dir, { report: message => reports.push(message) }).read();
            assert.strictEqual(newer.status, 'newer');
            assert.strictEqual(fs.readFileSync(file, 'utf8'), newerPayload, 'a newer build owns that file');
            assert.ok(reports.join(' ').includes('newer Chat Wizard'));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('an unreadable file degrades to an empty document and is reported', async () => {
        const dir = makeTempDir();
        try {
            const file = path.join(dir, 'probe.json');
            fs.writeFileSync(file, '{}', 'utf8');
            const reports: string[] = [];
            const store = makeProbeStore(dir, {
                fs: {
                    ...nodeJsonStoreFs,
                    readFile: async () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); },
                },
                report: message => reports.push(message),
            });

            const { data, status } = await store.read();
            assert.strictEqual(status, 'recovered');
            assert.strictEqual(data.schemaVersion, 1);
            assert.ok(reports.join(' ').includes('could not be read'));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('a failed backup still recovers and says so', async () => {
        const dir = makeTempDir();
        try {
            const file = path.join(dir, 'probe.json');
            fs.writeFileSync(file, 'not json', 'utf8');
            const reports: string[] = [];
            const store = makeProbeStore(dir, {
                fs: withBroken('copyFile', 'EBUSY'),
                report: message => reports.push(message),
            });

            const { status } = await store.read();
            assert.strictEqual(status, 'recovered');
            assert.ok(reports.join(' ').includes('backup could not be written'));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('migration scaffolding upgrades an unversioned document additively', async () => {
        const dir = makeTempDir();
        try {
            const file = path.join(dir, 'probe.json');
            fs.writeFileSync(file, JSON.stringify({ legacy: 'keep me' }), 'utf8');
            const migrations: JsonStoreMigration[] = [{
                from: 0,
                description: 'probe migration',
                migrate: document => ({ ...document, value: 'migrated' }),
            }];
            const reports: string[] = [];
            const store = makeProbeStore(dir, { migrations, report: message => reports.push(message) });

            const { data, status } = await store.read();

            assert.strictEqual(status, 'migrated');
            assert.strictEqual(data.schemaVersion, 1);
            assert.strictEqual(data.value, 'migrated');
            assert.strictEqual(data.legacy, 'keep me', 'additive: unknown fields are preserved');
            assert.ok(reports.join(' ').includes('probe migration'));
            assert.ok(
                !fs.readFileSync(file, 'utf8').includes('schemaVersion'),
                'reading must not rewrite the document',
            );
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('a version with no registered migration is recovered, not guessed', async () => {
        const dir = makeTempDir();
        try {
            installFixture(dir, 'registry.v0.json', 'registry.json');
            const store = new RegistryStore({ storageDir: dir });
            const { status, data } = await store.load();
            assert.strictEqual(status, 'recovered');
            assert.deepStrictEqual(data, createEmptyRegistry());
            assert.ok(fs.existsSync(`${store.path}.bak`), 'the pre-version document must be kept');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('a write that fails between temp file and rename leaves the old document intact', async () => {
        const dir = makeTempDir();
        try {
            const store = makeProbeStore(dir);
            await store.write({ schemaVersion: 1, value: 'first' });
            const before = fs.readFileSync(store.path, 'utf8');

            const broken = makeProbeStore(dir, { fs: withBroken('rename', 'EPERM: rename failed') });
            await assert.rejects(() => broken.write({ schemaVersion: 1, value: 'second' }), /rename failed/);

            assert.strictEqual(fs.readFileSync(store.path, 'utf8'), before, 'no partial document may be observable');
            const leftovers = fs.readdirSync(dir).filter(name => name.endsWith('.tmp'));
            assert.deepStrictEqual(leftovers, [], 'the temp file must be cleaned up');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('concurrent writes end with one complete document', async () => {
        const dir = makeTempDir();
        try {
            const store = makeProbeStore(dir);
            await Promise.all([
                store.write({ schemaVersion: 1, value: 'a' }),
                store.write({ schemaVersion: 1, value: 'b' }),
                store.write({ schemaVersion: 1, value: 'c' }),
            ]);
            const parsed = JSON.parse(fs.readFileSync(store.path, 'utf8')) as ProbeDocument;
            assert.strictEqual(parsed.schemaVersion, 1);
            assert.ok(['a', 'b', 'c'].includes(parsed.value ?? ''));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

suite('instructionsManifest — ownership records', () => {
    test('two paths differing only by separator resolve to one key', () => {
        const base = path.join(os.tmpdir(), 'cw-path-identity');
        const native = path.join(base, 'instructions', 'X.md');
        const posix = native.replace(/\\/g, '/');
        assert.strictEqual(instructionsPathKey(native), instructionsPathKey(posix));
    });

    test('case differences resolve to one key on Windows only', () => {
        const base = path.join(os.tmpdir(), 'cw-path-identity');
        const native = path.join(base, 'instructions', 'ChatWizard.md');
        if (process.platform === 'win32') {
            assert.strictEqual(instructionsPathKey(native), instructionsPathKey(native.toLowerCase()));
            assert.strictEqual(instructionsPathKey(native), instructionsPathKey(native.toUpperCase()));
        } else {
            // POSIX filesystems may hold two files that differ only by case.
            assert.notStrictEqual(instructionsPathKey(native), instructionsPathKey(native.toUpperCase()));
        }
    });

    test('a missing manifest reads as empty and creates nothing', async () => {
        const dir = makeTempDir();
        try {
            const store = new ManifestStore({ storageDir: dir });
            const { data, status } = await store.load();
            assert.strictEqual(status, 'missing');
            assert.deepStrictEqual(data, createEmptyManifest());
            assert.ok(!fs.existsSync(path.dirname(store.path)));
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('recording a file writes schemaVersion 1 and the entry fields', async () => {
        const dir = makeTempDir();
        const filePath = path.join(dir, 'home', '.copilot', 'instructions', 'x.instructions.md');
        try {
            const store = new ManifestStore({
                storageDir: path.join(dir, 'globalStorage'),
                now: () => new Date('2026-02-03T04:05:06.000Z'),
            });
            const entry = await store.record({
                path: filePath,
                hash: 'abc123',
                revision: 1,
                origin: 'cw-created',
            });

            assert.strictEqual(entry.ownership, 'file');
            assert.strictEqual(entry.active, true);
            assert.deepStrictEqual(entry.instructionIds, []);
            assert.strictEqual(entry.updatedAt, '2026-02-03T04:05:06.000Z');
            assert.strictEqual(entry.key, instructionsPathKey(filePath));

            const onDisk = JSON.parse(fs.readFileSync(store.path, 'utf8')) as InstructionsManifest;
            assert.strictEqual(onDisk.schemaVersion, 1);
            assert.strictEqual(onDisk.deployments.length, 1);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('recording the same file twice upserts instead of duplicating', async () => {
        const dir = makeTempDir();
        const filePath = path.join(dir, 'home', 'chatwizard-global.instructions.md');
        try {
            const store = new ManifestStore({ storageDir: path.join(dir, 'globalStorage') });
            await store.record({ path: filePath, hash: 'first', revision: 1, origin: 'cw-created' });
            await store.record({ path: filePath, hash: 'second', revision: 2, origin: 'cw-created' });

            const variantPath = process.platform === 'win32'
                ? filePath.toUpperCase()
                : filePath.replace(/\\/g, '/');
            const found = await store.getEntry(variantPath);
            assert.ok(found, 'the entry must be found through a differently written path');
            assert.strictEqual(found!.hash, 'second');
            assert.strictEqual(found!.revision, 2);

            const { data } = await store.load();
            assert.strictEqual(data.deployments.length, 1, 'one file, one entry');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('remove and setActive operate on the identity key', async () => {
        const dir = makeTempDir();
        const filePath = path.join(dir, 'home', 'managed.md');
        try {
            const store = new ManifestStore({ storageDir: path.join(dir, 'globalStorage') });
            await store.record({ path: filePath, hash: 'h', revision: 1, origin: 'cw-adopted' });

            const deactivated = await store.setActive(filePath, false);
            assert.strictEqual(deactivated!.active, false);
            assert.strictEqual(deactivated!.origin, 'cw-adopted', 'provenance survives an update');

            assert.strictEqual(await store.remove(filePath), true);
            assert.strictEqual(await store.remove(filePath), false, 'removing twice is a no-op');
            assert.strictEqual(await store.getEntry(filePath), undefined);
            assert.strictEqual(await store.setActive(filePath, true), undefined);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('manifest export is deterministic and reset empties it', async () => {
        const dir = makeTempDir();
        try {
            const store = new ManifestStore({
                storageDir: path.join(dir, 'globalStorage'),
                now: () => new Date('2026-02-03T04:05:06.000Z'),
            });
            await store.record({ path: path.join(dir, 'b.md'), hash: 'b', revision: 1, origin: 'cw-created' });
            await store.record({ path: path.join(dir, 'a.md'), hash: 'a', revision: 1, origin: 'cw-created' });

            const exported = await store.exportJson();
            const parsed = JSON.parse(exported) as InstructionsManifest;
            assert.deepStrictEqual(
                parsed.deployments.map(entry => entry.path),
                [path.join(dir, 'a.md'), path.join(dir, 'b.md')],
                'entries are exported in a stable order',
            );
            assert.strictEqual(exported, serialiseManifest(parsed));

            const reset = await store.reset();
            assert.deepStrictEqual(reset, createEmptyManifest());
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
