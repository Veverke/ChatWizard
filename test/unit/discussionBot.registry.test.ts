/**
 * test/unit/discussionBot.registry.test.ts
 *
 * Phase 0 — the registry store.
 *
 * The registry is the pipeline's only durable memory, so these tests pin the
 * three behaviours that keep it trustworthy: a missing file is empty (never an
 * error), a corrupt or future-versioned file is an error (never a silent reset),
 * and a save is atomic (a failed replace leaves the original untouched).
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    DEFAULT_REGISTRY_FILE,
    REGISTRY_VERSION,
    RegistryError,
    emptyRegistry,
    isPublished,
    loadRegistry,
    saveRegistry,
} from '../../src/discussionBot/registry';
import type { PublishedEntry, Registry, TopicCandidate } from '../../src/discussionBot/types';
import { removeTempDir } from '../helpers/fsCleanup';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function candidate(topicId: string): TopicCandidate {
    return {
        topicId,
        title: `How do you ${topicId}?`,
        feature: 'search',
        useCase: 'reverse-engineering',
        problem: '',
        alternative: '',
        painPoints: [],
        capabilities: [],
        outcomes: [],
        scores: { seo: 1, userValue: 1, marketing: 1, novelty: 1 },
        scenario: 'some-scenario',
        source: 'catalog',
        featureDescription: '',
        warnings: [],
    };
}

function publishedEntry(topicId: string, discussionNumber = 123): PublishedEntry {
    return {
        topicId,
        discussionNumber,
        discussionId: `D_${discussionNumber}`,
        url: `https://github.com/veverke/chatwizard/discussions/${discussionNumber}`,
        title: `How do you ${topicId}?`,
        feature: 'search',
        useCase: 'reverse-engineering',
        publishedAt: '2026-12-14',
        sourceSha: 'abcdef0',
    };
}

function sampleRegistry(): Registry {
    return {
        version: 1,
        topics: [candidate('recover-design-decisions')],
        published: [publishedEntry('recover-design-decisions')],
        performance: {
            123: [{
                collectedAt: '2026-12-20T10:00:00.000Z',
                comments: 4,
                reactions: 7,
                upvotes: 5,
                isAnswered: true,
                category: 'General',
            }],
        },
    };
}

// ---------------------------------------------------------------------------
// Empty and missing
// ---------------------------------------------------------------------------

suite('discussionBot registry — empty and missing', () => {
    test('emptyRegistry has the v1 shape and no history', () => {
        assert.deepStrictEqual(emptyRegistry(), {
            version: 1,
            topics: [],
            published: [],
            performance: {},
        });
        assert.strictEqual(REGISTRY_VERSION, 1);
        assert.strictEqual(DEFAULT_REGISTRY_FILE, 'discussion-registry.json');
    });

    test('a missing file loads as an empty registry', () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-bot-registry-'));
        try {
            const registry = loadRegistry(path.join(root, 'does-not-exist.json'));
            assert.deepStrictEqual(registry, emptyRegistry());
        } finally {
            removeTempDir(root);
        }
    });

    test('a TOML/BOM-prefixed file still parses', () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-bot-registry-'));
        try {
            const registryPath = path.join(root, 'registry.json');
            fs.writeFileSync(registryPath, '\uFEFF{"version":1,"published":[]}', 'utf8');
            assert.strictEqual(loadRegistry(registryPath).published.length, 0);
        } finally {
            removeTempDir(root);
        }
    });
});

// ---------------------------------------------------------------------------
// Round-trip and atomic save
// ---------------------------------------------------------------------------

suite('discussionBot registry — save and load', () => {
    let root: string;
    let registryPath: string;

    setup(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-bot-save-'));
        registryPath = path.join(root, DEFAULT_REGISTRY_FILE);
    });

    teardown(() => {
        removeTempDir(root);
    });

    test('round-trips every field', () => {
        const registry = sampleRegistry();
        saveRegistry(registryPath, registry);
        assert.deepStrictEqual(loadRegistry(registryPath), registry);
    });

    test('leaves no temporary file behind', () => {
        saveRegistry(registryPath, sampleRegistry());
        assert.deepStrictEqual(fs.readdirSync(root), [DEFAULT_REGISTRY_FILE]);
        assert.strictEqual(fs.existsSync(`${registryPath}.tmp`), false);
    });

    test('creates the parent directory when it is missing', () => {
        const nested = path.join(root, 'content', 'nested', 'registry.json');
        saveRegistry(nested, sampleRegistry());
        assert.strictEqual(loadRegistry(nested).published.length, 1);
    });

    test('writes human-readable JSON with a trailing newline', () => {
        saveRegistry(registryPath, emptyRegistry());
        const text = fs.readFileSync(registryPath, 'utf8');
        assert.ok(text.endsWith('\n'));
        assert.ok(text.includes('\n  "version": 1'));
    });

    test('a failed replace keeps the original file and removes the temporary one', () => {
        fs.writeFileSync(registryPath, '{"original":true}\n', 'utf8');

        assert.throws(
            () => saveRegistry(registryPath, sampleRegistry(), {
                rename: () => { throw new Error('EPERM: resource locked'); },
            }),
            (error: unknown) => {
                assert.ok(error instanceof RegistryError);
                assert.ok(error.message.includes('cannot be replaced'));
                assert.ok(error.message.includes('resource locked'));
                return true;
            },
        );

        assert.strictEqual(fs.readFileSync(registryPath, 'utf8'), '{"original":true}\n');
        assert.strictEqual(fs.existsSync(`${registryPath}.tmp`), false);
    });

    test('never records a view count, because GitHub exposes none', () => {
        saveRegistry(registryPath, sampleRegistry());
        const text = fs.readFileSync(registryPath, 'utf8');
        assert.ok(!text.includes('"views"'), 'the registry must not carry a views field');
    });
});

// ---------------------------------------------------------------------------
// Corrupt or unexpected content is an error, never a reset
// ---------------------------------------------------------------------------

suite('discussionBot registry — corruption', () => {
    let root: string;

    setup(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-bot-corrupt-'));
    });

    teardown(() => {
        removeTempDir(root);
    });

    function write(text: string): string {
        const registryPath = path.join(root, 'registry.json');
        fs.writeFileSync(registryPath, text, 'utf8');
        return registryPath;
    }

    function expectRegistryError(text: string, ...messageParts: string[]): void {
        const registryPath = write(text);
        assert.throws(
            () => loadRegistry(registryPath),
            (error: unknown) => {
                assert.ok(error instanceof RegistryError, `expected a RegistryError, got ${String(error)}`);
                for (const part of messageParts) {
                    assert.ok(
                        error.message.includes(part),
                        `message "${error.message}" should mention "${part}"`,
                    );
                }
                return true;
            },
        );
    }

    test('invalid JSON is reported, not swallowed', () => {
        expectRegistryError('{ "version": 1, ', 'not valid JSON');
    });

    test('a top-level list is rejected', () => {
        expectRegistryError('[]', 'JSON object');
    });

    test('a file that exists but cannot be read is an error', () => {
        // A directory in the registry's place: present, but not readable as a file.
        const directoryPath = path.join(root, 'registry-dir.json');
        fs.mkdirSync(directoryPath, { recursive: true });
        assert.throws(
            () => loadRegistry(directoryPath),
            (error: unknown) => {
                assert.ok(error instanceof RegistryError);
                assert.ok(error.message.includes('cannot be read'));
                return true;
            },
        );
    });

    test('an unsupported version is rejected', () => {
        expectRegistryError('{"version":2}', 'unsupported registry version 2');
    });

    test('a non-list topics section is rejected', () => {
        expectRegistryError('{"version":1,"topics":{}}', '"topics" must be a list');
    });

    test('a non-object performance section is rejected', () => {
        expectRegistryError('{"version":1,"performance":[]}', '"performance" must be an object');
    });

    test('an absent version is treated as version 1', () => {
        assert.strictEqual(loadRegistry(write('{"published":[]}')).version, 1);
    });

    test('missing sections default to empty', () => {
        assert.deepStrictEqual(loadRegistry(write('{}')), emptyRegistry());
    });
});

// ---------------------------------------------------------------------------
// Dedup query
// ---------------------------------------------------------------------------

suite('discussionBot registry — isPublished', () => {
    test('finds a published topic by id', () => {
        const entry = publishedEntry('recover-design-decisions');
        const registry: Registry = { ...emptyRegistry(), published: [entry] };
        assert.deepStrictEqual(isPublished('recover-design-decisions', registry), entry);
    });

    test('returns undefined for an unpublished topic', () => {
        const registry: Registry = { ...emptyRegistry(), published: [publishedEntry('other')] };
        assert.strictEqual(isPublished('recover-design-decisions', registry), undefined);
    });

    test('matches on topicId only, so a reworded title still dedups', () => {
        const entry = publishedEntry('recover-design-decisions');
        const registry: Registry = {
            ...emptyRegistry(),
            published: [{ ...entry, title: 'A different title after review' }],
        };
        assert.strictEqual(
            isPublished('recover-design-decisions', registry)?.title,
            'A different title after review',
        );
    });
});
