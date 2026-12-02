/**
 * test/unit/copilotAgentHostDb.test.ts
 *
 * GitHub Copilot chat **titles** as VS Code stores them: in its own agent-host
 * database (`<userData>/globalStorage/agent-host.db`, `chats_v2`), *not* in the
 * session directory. Renaming a chat writes only that database — `events.jsonl`
 * and `workspace.yaml` keep the original first prompt and `user_named: false` —
 * so this is the only way a rename can reach the Sessions view.
 *
 * Everything runs against temp directories/databases so real user data is never
 * read or written.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Database = require('better-sqlite3') as typeof import('better-sqlite3');
import {
    getCopilotAgentHostDbPaths,
    getCopilotAgentHostTitle,
    primeCopilotAgentHostTitlesAsync,
    readCopilotAgentHostChatTitlesAsync,
    resetCopilotAgentHostTitleCache,
    setCopilotAgentHostDbPathsOverride,
} from '../../src/readers/copilotAgentHostDb';
import { parseCopilotAgentSession } from '../../src/parsers/copilotAgent';

const SESSION_ID = 'cc796560-cf8f-4b5d-92ff-326553423434';
const OTHER_SESSION_ID = '8f7d713c-0669-467c-9df2-a83038b76821';

interface ChatRow {
    sessionId?: string;
    summary?: string | null;
    titleSource?: string;
    order?: number;
    archived?: number;
    tombstoned?: number;
    /** Raw `provider_data` override (for the "no sdkSessionId" case). */
    providerData?: string | null;
}

/**
 * Creates a minimal `agent-host.db` with the subset of `chats_v2` this reader
 * touches. Column names mirror the real schema so a rename of them shows up as
 * a test failure rather than a silent miss.
 */
function createAgentHostDb(dbPath: string, rows: ChatRow[]): void {
    // Rewritten wholesale, so a test can model "the same database, one rename
    // later" by calling this again.
    fs.rmSync(dbPath, { force: true });
    fs.rmSync(`${dbPath}-wal`, { force: true });
    fs.rmSync(`${dbPath}-shm`, { force: true });
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    // The real agent-host database runs in WAL mode (that is why a rename is
    // visible in `agent-host.db-wal` long before a checkpoint).
    db.pragma('journal_mode = WAL');
    db.exec(`
        CREATE TABLE chats_v2 (
            chat_uri TEXT,
            owner_session_uri TEXT,
            chat_order INTEGER DEFAULT 0,
            provider_data TEXT,
            metadata TEXT,
            archived INTEGER DEFAULT 0,
            tombstoned INTEGER DEFAULT 0
        )
    `);
    const insert = db.prepare(
        'INSERT INTO chats_v2 (chat_uri, owner_session_uri, chat_order, provider_data, metadata, archived, tombstoned) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    for (const row of rows) {
        const provider = row.providerData !== undefined
            ? row.providerData
            : JSON.stringify({ sdkSessionId: row.sessionId, model: { id: 'auto' } });
        const metadata = row.summary === undefined || row.summary === null
            ? JSON.stringify({ data: { titleSource: row.titleSource ?? 'auto' }, metadataVersion: 1 })
            : JSON.stringify({ data: { summary: row.summary, titleSource: row.titleSource ?? 'auto' }, metadataVersion: 1 });
        insert.run(
            `ahp-chat://default/${row.sessionId ?? 'x'}`,
            `copilotcli:/${row.sessionId ?? 'x'}`,
            row.order ?? 0,
            provider,
            metadata,
            row.archived ?? 0,
            row.tombstoned ?? 0
        );
    }
    db.close();
}

function tmpDir(): string {
    const dir = path.join(os.tmpdir(), `cw-agent-host-db-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

/** `<root>/<id>/{events.jsonl,workspace.yaml}` — the agent-host layout. */
function writeSession(root: string, sessionId: string, title: string, cwd: string): string {
    const dir = path.join(root, sessionId);
    fs.mkdirSync(dir, { recursive: true });
    const events = [
        { type: 'session.start', data: { sessionId, selectedModel: 'gpt-6-luna', context: { cwd } }, id: 'e1', timestamp: '2026-12-01T10:22:47.277Z' },
        { type: 'user.message', data: { content: title }, id: 'e2', timestamp: '2026-12-01T10:22:49.000Z' },
        { type: 'assistant.message', data: { content: 'ok' }, id: 'e3', timestamp: '2026-12-01T10:22:55.000Z' },
    ];
    fs.writeFileSync(path.join(dir, 'events.jsonl'), events.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    fs.writeFileSync(
        path.join(dir, 'workspace.yaml'),
        [
            `id: ${sessionId}`,
            `cwd: ${cwd}`,
            `name: ${title}`,
            'user_named: false',
            'created_at: 2026-12-01T10:22:47.277Z',
            'updated_at: 2026-12-01T10:22:55.526Z',
            '',
        ].join('\n'),
        'utf8'
    );
    return dir;
}

suite('Copilot agent-host database — chat titles', () => {
    let root: string;
    let dbPath: string;

    setup(() => {
        root = tmpDir();
        dbPath = path.join(root, 'globalStorage', 'agent-host.db');
        resetCopilotAgentHostTitleCache();
    });

    teardown(() => {
        setCopilotAgentHostDbPathsOverride(null);
        resetCopilotAgentHostTitleCache();
        fs.rmSync(root, { recursive: true, force: true });
    });

    test('maps sdkSessionId → the title the Copilot chat list shows', async () => {
        createAgentHostDb(dbPath, [
            { sessionId: SESSION_ID, summary: 'Copilot Fusion test', titleSource: 'auto' },
            { sessionId: OTHER_SESSION_ID, summary: 'this is another test RENAMED', titleSource: 'user' },
        ]);

        const snapshot = await readCopilotAgentHostChatTitlesAsync([dbPath]);

        assert.deepStrictEqual(snapshot.errors, []);
        assert.deepStrictEqual(snapshot.dbPaths, [dbPath]);
        assert.strictEqual(snapshot.titles.get(SESSION_ID), 'Copilot Fusion test');
        assert.strictEqual(snapshot.titles.get(OTHER_SESSION_ID), 'this is another test RENAMED');
    });

    test('titleSource is not used to filter: an "auto" row can still be a rename', async () => {
        // Renaming in the chat list records `auto` on current builds — the
        // summary is the only trustworthy signal.
        createAgentHostDb(dbPath, [{ sessionId: SESSION_ID, summary: 'Copilot Fusion test', titleSource: 'auto' }]);

        const snapshot = await readCopilotAgentHostChatTitlesAsync([dbPath]);

        assert.strictEqual(snapshot.titles.get(SESSION_ID), 'Copilot Fusion test');
    });

    test('ignores tombstoned chats, rows without a summary and rows without an sdkSessionId', async () => {
        createAgentHostDb(dbPath, [
            { sessionId: SESSION_ID, summary: 'deleted chat', tombstoned: 1 },
            { sessionId: OTHER_SESSION_ID, summary: null },
            { sessionId: 'a-chat-without-sdk-id', providerData: '{"model":{"id":"auto"}}', summary: 'no sdk id' },
            { sessionId: 'case-with-provider-null', providerData: null, summary: 'provider null' },
            { sessionId: 'a-real-one', summary: 'keep me' },
        ]);

        const snapshot = await readCopilotAgentHostChatTitlesAsync([dbPath]);

        assert.deepStrictEqual([...snapshot.titles.entries()], [['a-real-one', 'keep me']]);
    });

    test('the default chat row wins when one session owns several chats', async () => {
        createAgentHostDb(dbPath, [
            { sessionId: SESSION_ID, summary: 'child chat', order: 1 },
            { sessionId: SESSION_ID, summary: 'main chat', order: 0 },
        ]);

        const snapshot = await readCopilotAgentHostChatTitlesAsync([dbPath]);

        assert.strictEqual(snapshot.titles.get(SESSION_ID), 'main chat');
    });

    test('a missing database is not an error', async () => {
        const snapshot = await readCopilotAgentHostChatTitlesAsync([path.join(root, 'nope', 'agent-host.db')]);

        assert.deepStrictEqual(snapshot.errors, []);
        assert.deepStrictEqual(snapshot.dbPaths, []);
        assert.strictEqual(snapshot.titles.size, 0);
    });

    test('a file that is not SQLite is reported, not thrown', async () => {
        fs.mkdirSync(path.dirname(dbPath), { recursive: true });
        fs.writeFileSync(dbPath, 'definitely not a database', 'utf8');

        const snapshot = await readCopilotAgentHostChatTitlesAsync([dbPath]);

        assert.strictEqual(snapshot.titles.size, 0);
        assert.strictEqual(snapshot.errors.length, 1, snapshot.errors.join('; '));
        assert.ok(snapshot.errors[0].includes(dbPath), snapshot.errors[0]);
    });
});



suite('Copilot agent-host database — the parsed title follows a rename', () => {
    let root: string;
    let dbPath: string;

    setup(() => {
        root = tmpDir();
        dbPath = path.join(root, 'globalStorage', 'agent-host.db');
        resetCopilotAgentHostTitleCache();
    });

    teardown(() => {
        setCopilotAgentHostDbPathsOverride(null);
        resetCopilotAgentHostTitleCache();
        fs.rmSync(root, { recursive: true, force: true });
    });

    test('the agent-host title beats the first prompt in workspace.yaml', async () => {
        writeSession(root, SESSION_ID, 'this is a test in copilot fusion', root);
        createAgentHostDb(dbPath, [{ sessionId: SESSION_ID, summary: 'Copilot Fusion test' }]);
        await primeCopilotAgentHostTitlesAsync([dbPath]);

        const { session } = parseCopilotAgentSession(path.join(root, SESSION_ID));

        assert.strictEqual(session.title, 'Copilot Fusion test');
    });

    test('a rename in the database alone changes the title — session files stay byte-identical', async () => {
        const sessionDir = writeSession(root, SESSION_ID, 'this is another test', root);
        createAgentHostDb(dbPath, [{ sessionId: SESSION_ID, summary: 'this is another test' }]);
        await primeCopilotAgentHostTitlesAsync([dbPath]);

        const eventsBefore = fs.readFileSync(path.join(sessionDir, 'events.jsonl'), 'utf8');
        const yamlBefore = fs.readFileSync(path.join(sessionDir, 'workspace.yaml'), 'utf8');
        assert.strictEqual(parseCopilotAgentSession(sessionDir).session.title, 'this is another test');

        // The user renames the chat: only `chats_v2.metadata` changes.
        createAgentHostDb(dbPath, [{ sessionId: SESSION_ID, summary: 'this is another test RENAMED', titleSource: 'user' }]);
        await primeCopilotAgentHostTitlesAsync([dbPath]);

        assert.strictEqual(parseCopilotAgentSession(sessionDir).session.title, 'this is another test RENAMED');
        assert.strictEqual(fs.readFileSync(path.join(sessionDir, 'events.jsonl'), 'utf8'), eventsBefore);
        assert.strictEqual(fs.readFileSync(path.join(sessionDir, 'workspace.yaml'), 'utf8'), yamlBefore);
        assert.ok(yamlBefore.includes('user_named: false'), 'Copilot leaves user_named untouched');
    });

    test('falls back to workspace.yaml when the database knows nothing about the chat', async () => {
        writeSession(root, SESSION_ID, 'older build had no database', root);
        createAgentHostDb(dbPath, [{ sessionId: 'some-other-chat', summary: 'unrelated' }]);
        await primeCopilotAgentHostTitlesAsync([dbPath]);

        const { session } = parseCopilotAgentSession(path.join(root, SESSION_ID));

        assert.strictEqual(session.title, 'older build had no database');
    });

    test('prime re-reads when the database changed and reuses the snapshot otherwise', async () => {
        createAgentHostDb(dbPath, [{ sessionId: SESSION_ID, summary: 'original prompt' }]);

        const first = await primeCopilotAgentHostTitlesAsync([dbPath]);
        assert.strictEqual(first.titles.get(SESSION_ID), 'original prompt');

        const cached = await primeCopilotAgentHostTitlesAsync([dbPath]);
        assert.strictEqual(cached, first, 'unchanged files must not be re-read');

        createAgentHostDb(dbPath, [{ sessionId: SESSION_ID, summary: 'renamed in the chat list' }]);

        const renamed = await primeCopilotAgentHostTitlesAsync([dbPath]);
        assert.notStrictEqual(renamed, first);
        assert.strictEqual(renamed.titles.get(SESSION_ID), 'renamed in the chat list');
    });

    test('a rename that is still only in the WAL is visible', async () => {
        createAgentHostDb(dbPath, [{ sessionId: SESSION_ID, summary: 'before rename' }]);

        // Keep a writer open, so the UPDATE stays in `agent-host.db-wal` — the
        // state a rename is actually in for minutes after the user hits Enter.
        const writer = new Database(dbPath);
        try {
            writer.prepare('UPDATE chats_v2 SET metadata = ? WHERE chat_order = 0').run(
                JSON.stringify({ data: { summary: 'renamed while the WAL holds it', titleSource: 'user' }, metadataVersion: 1 })
            );
            // The UPDATE stays in `agent-host.db-wal` — the state a rename is
            // actually in for minutes after the user hits Enter.
            assert.ok(fs.existsSync(`${dbPath}-wal`), 'WAL file expected');

            const snapshot = await primeCopilotAgentHostTitlesAsync([dbPath]);

            assert.deepStrictEqual(snapshot.errors, []);
            assert.strictEqual(snapshot.titles.get(SESSION_ID), 'renamed while the WAL holds it');
        } finally {
            writer.close();
        }
    });

    test('the path override keeps discovery off the machine\'s real database', () => {
        setCopilotAgentHostDbPathsOverride([dbPath]);
        assert.deepStrictEqual(getCopilotAgentHostDbPaths(), [dbPath]);

        setCopilotAgentHostDbPathsOverride(null);
        const discovered = getCopilotAgentHostDbPaths();
        assert.ok(discovered.every(p => p.endsWith(path.join('globalStorage', 'agent-host.db'))), discovered.join('; '));
    });
});
