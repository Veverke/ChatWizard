/**
 * test/unit/cacheMessageBlocks.test.ts
 *
 * Cache round-trip for `Message.blocks` (schema v4) and the in-place
 * `messages.blocks` column migration that keeps user data on upgrade, plus the
 * v5 bump that re-parses chats whose blocks were cut by the old block budget.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import BetterSqlite3 from 'better-sqlite3';
import { CacheManager } from '../../src/cache/cacheManager';
import { CACHE_SCHEMA_VERSION } from '../../src/cache/schemaVersion';
import { Session, MessageBlock } from '../../src/types/index';

const BLOCKS: MessageBlock[] = [
    { kind: 'thinking', text: 'plan the modules', title: 'Laid out the module graph', durationMs: 4200 },
    { kind: 'tool', toolId: 'copilot_createFile', label: 'Created container.ts', status: 'ok' },
    { kind: 'notice', variant: 'error', title: 'Request failed (failed)', text: 'Timed out reading request body.' },
];

function makeSession(id: string, blocks?: MessageBlock[]): Session {
    return {
        id,
        source: 'copilot',
        title: 'Blocks session',
        messages: [
            { id: `${id}-m1`, role: 'user', content: 'implement phase 1', codeBlocks: [] },
            {
                id: `${id}-m2`,
                role: 'assistant',
                content: '',
                codeBlocks: [],
                blocks,
            },
        ],
        workspaceId: 'ws1',
        workspacePath: '/ws1',
        filePath: `/ws1/${id}.jsonl`,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
    };
}

function tmpDir(): string {
    const dir = path.join(os.tmpdir(), `cw-cache-blocks-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

suite('CacheManager — message blocks (schema v4)', () => {
    let cache: CacheManager;
    let dir: string;

    setup(() => {
        dir = tmpDir();
        cache = new CacheManager(dir);
        cache.open();
    });

    teardown(() => {
        try { cache.close(); } catch { /* ignore */ }
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    test('persists and reloads blocks in order', () => {
        cache.upsertSession(makeSession('s1', BLOCKS));
        const loaded = cache.getOriginalSession('s1');
        assert.ok(loaded, 'session should be cached');
        const assistant = loaded!.messages[1];
        assert.deepStrictEqual(assistant.blocks, BLOCKS);
        assert.strictEqual(assistant.content, '');
    });

    test('messages without blocks keep `blocks` undefined', () => {
        cache.upsertSession(makeSession('s2'));
        const loaded = cache.getOriginalSession('s2');
        assert.strictEqual(loaded!.messages[1].blocks, undefined);
    });

    test('malformed blocks payload degrades to prose instead of throwing', () => {
        cache.upsertSession(makeSession('s3', BLOCKS));
        cache.close();

        const raw = new BetterSqlite3(path.join(dir, 'chatwizard-cache.db'));
        raw.prepare('UPDATE messages SET blocks = ? WHERE id = ?').run('{not json', 's3-m2');
        raw.close();

        const reopened = new CacheManager(dir);
        reopened.open();
        try {
            const loaded = reopened.getOriginalSession('s3');
            assert.ok(loaded);
            assert.strictEqual(loaded!.messages[1].blocks, undefined);
        } finally {
            reopened.close();
        }
    });

    test('upgrades a v3 database in place (column added, user tags kept)', () => {
        cache.close();
        fs.rmSync(path.join(dir, 'chatwizard-cache.db'), { force: true });

        // Simulate an older cache: v3 schema without `messages.blocks`, plus a tag.
        const old = new BetterSqlite3(path.join(dir, 'chatwizard-cache.db'));
        old.exec(`
            CREATE TABLE sessions (
                id TEXT PRIMARY KEY, source TEXT, workspace_id TEXT, workspace_path TEXT,
                title TEXT, model TEXT, file_path TEXT, file_size_bytes INTEGER,
                created_at TEXT, updated_at TEXT, parse_errors TEXT, source_notes TEXT,
                is_compacted INTEGER DEFAULT 0, compaction_summary TEXT, sub_source TEXT,
                archived INTEGER DEFAULT 0, user_archived INTEGER DEFAULT 0
            );
            CREATE TABLE messages (
                id TEXT PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, timestamp TEXT,
                message_index INTEGER, skipped INTEGER DEFAULT 0, interrupted INTEGER DEFAULT 0
            );
            CREATE TABLE tags (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, label TEXT, created_at TEXT);
            CREATE TABLE parse_state (file_path TEXT PRIMARY KEY, source TEXT, last_mtime REAL, last_size INTEGER, last_offset INTEGER);
            PRAGMA user_version = 3;
        `);
        old.prepare('INSERT INTO tags (session_id, label, created_at) VALUES (?, ?, ?)')
            .run('s9', 'keep-me', '2026-01-01T00:00:00.000Z');
        old.prepare('INSERT INTO parse_state (file_path, source, last_mtime, last_size, last_offset) VALUES (?, ?, ?, ?, ?)')
            .run('/ws1/s1.jsonl', 'copilot', 1, 10, 0);
        old.close();

        const upgraded = new CacheManager(dir);
        upgraded.open();
        try {
            // Opening must succeed and migrate without touching user data.
            const raw = new BetterSqlite3(path.join(dir, 'chatwizard-cache.db'));
            const names = (raw.prepare('PRAGMA table_info(messages)').all() as { name: string }[])
                .map((column) => column.name);
            const version = raw.pragma('user_version', { simple: true }) as number;
            const tags = raw.prepare('SELECT label FROM tags').all() as { label: string }[];
            const parseState = raw.prepare('SELECT COUNT(*) AS cnt FROM parse_state').get() as { cnt: number };
            raw.close();

            assert.ok(names.includes('blocks'), 'blocks column must be added');
            assert.strictEqual(version, CACHE_SCHEMA_VERSION);
            assert.deepStrictEqual(tags.map((tag) => tag.label), ['keep-me']);
            // Parse state is cleared so existing sessions are re-parsed once and
            // gain their reasoning / tool blocks.
            assert.strictEqual(parseState.cnt, 0);
        } finally {
            upgraded.close();
        }
    });

    test('upgrading from v4 clears parse state so previously-capped chats are re-parsed', () => {
        cache.close();

        // A v4 cache already has `messages.blocks`, but its rows may hold a
        // *poorer* parse: the old per-message budget dropped trailing chips
        // ("… 111 more payloads omitted"). A bump must re-parse those chats even
        // though their source file never changed — otherwise the missing
        // reasoning / edit chips survive the upgrade forever.
        const raw = new BetterSqlite3(path.join(dir, 'chatwizard-cache.db'));
        raw.pragma('user_version = 4');
        raw.prepare(`INSERT INTO sessions (id, source, workspace_id, title, file_path, created_at, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?)`)
            .run('s7', 'copilot', 'ws1', 'Capped chat', '/ws1/s7.jsonl', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
        raw.prepare('INSERT INTO tags (session_id, label, created_at) VALUES (?, ?, ?)')
            .run('s7', 'keep-me', '2026-01-01T00:00:00.000Z');
        raw.prepare('INSERT INTO parse_state (file_path, source, last_mtime, last_size, last_offset) VALUES (?, ?, ?, ?, ?)')
            .run('/ws1/s7.jsonl', 'copilot', 1, 10, 10);
        raw.close();

        const upgraded = new CacheManager(dir);
        upgraded.open();
        try {
            const check = new BetterSqlite3(path.join(dir, 'chatwizard-cache.db'));
            const version = check.pragma('user_version', { simple: true }) as number;
            const parseState = check.prepare('SELECT COUNT(*) AS cnt FROM parse_state').get() as { cnt: number };
            const tags = check.prepare('SELECT label FROM tags').all() as { label: string }[];
            check.close();

            assert.strictEqual(version, CACHE_SCHEMA_VERSION);
            assert.strictEqual(parseState.cnt, 0, 'every chat must be re-parsed once after the bump');
            assert.deepStrictEqual(tags.map((tag) => tag.label), ['keep-me'], 'user data survives');
        } finally {
            upgraded.close();
        }
    });

    test('upgrading from v5 re-parses once so agent-host calls become commands and edits', () => {
        cache.close();

        // A v5 cache holds blocks parsed *before* the tool vocabulary learned the
        // Copilot agent host's names (`powershell`, `edit`, `create`,
        // `apply_patch`): those calls were stored as generic `tool` blocks, which
        // project to a `toolCall` event only — Terminal Commands and the Diff
        // Explorer read 0 for the workspace. Only a re-parse can fix the stored
        // blocks, so the bump must clear `parse_state`.
        const raw = new BetterSqlite3(path.join(dir, 'chatwizard-cache.db'));
        raw.pragma('user_version = 5');
        raw.prepare(`INSERT INTO sessions (id, source, workspace_id, title, file_path, created_at, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?)`)
            .run('s8', 'copilot', 'ws1', 'Agent host chat', '/ws1/s8.jsonl', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
        raw.prepare('INSERT INTO tags (session_id, label, created_at) VALUES (?, ?, ?)')
            .run('s8', 'keep-me', '2026-01-01T00:00:00.000Z');
        raw.prepare('INSERT INTO parse_state (file_path, source, last_mtime, last_size, last_offset) VALUES (?, ?, ?, ?, ?)')
            .run('/ws1/s8.jsonl', 'copilot', 1, 10, 10);
        raw.close();

        const upgraded = new CacheManager(dir);
        upgraded.open();
        try {
            const check = new BetterSqlite3(path.join(dir, 'chatwizard-cache.db'));
            const version = check.pragma('user_version', { simple: true }) as number;
            const parseState = check.prepare('SELECT COUNT(*) AS cnt FROM parse_state').get() as { cnt: number };
            const tags = check.prepare('SELECT label FROM tags').all() as { label: string }[];
            check.close();

            assert.strictEqual(version, CACHE_SCHEMA_VERSION);
            assert.strictEqual(parseState.cnt, 0, 'every chat must be re-parsed once after the bump');
            assert.deepStrictEqual(tags.map((tag) => tag.label), ['keep-me'], 'user data survives');
        } finally {
            upgraded.close();
        }
    });
});
