/**
 * test/e2e/incrementalJsonlParse.e2e.test.ts
 *
 * Audit HP‑5 — **the watcher must not re-parse the whole transcript on every
 * append.**
 *
 * A live chat appends a JSON line (or a few) per turn, and every debounced
 * change re-read *and re-parsed the entire file*: the longer the conversation,
 * the slower each append and each of the surfaces behind it. The fix reads only
 * the bytes that were added, by carrying the previous parse forward as a resume
 * anchor (`parseClaudeSession(…, resume)` + `readJsonlAppendOnlyTail()`).
 *
 * The property that has to hold is exactness: *an incremental parse must produce
 * the same session a from-scratch parse of the same file produces* — a chat that
 * silently loses or renumbers a turn is far worse than a slow one. Every suite
 * below therefore compares against a real full parse, driving the **real**
 * `ChatWizardWatcher` (its public `collectClaudeSessionsAsync()` entry point, the
 * same `parseFile()` the live file watcher calls), the **real** Claude parser and
 * a **real** `CacheManager` over a real `chatwizard-cache.db`.
 *
 * The fallbacks are guarded just as hard: a truncated file, an in-place rewrite,
 * a half-written line and an anchor that was never created must all end in a
 * correct session, never in a prefix nobody read.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeTempDir } from '../helpers/fsCleanup';
import { ChatWizardWatcher } from '../../src/watcher/fileWatcher';
import { WorkspaceScopeManager, ExtensionContextLike } from '../../src/watcher/workspaceScope';
import { SessionIndex } from '../../src/index/sessionIndex';
import { parseClaudeSession } from '../../src/parsers/claude';
import { CacheManager } from '../../src/cache/cacheManager';
import type { Session } from '../../src/types/index';

// ── Helpers ─────────────────────────────────────────────────────────────────

function tmpDir(prefix: string): string {
    const dir = path.join(os.tmpdir(), `cw-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

/** A watcher wired exactly like the extension wires it, but with a captured channel. */
function makeWatcher(): { watcher: ChatWizardWatcher; lines: string[] } {
    const index = new SessionIndex();
    const lines: string[] = [];
    const channel = { appendLine: (msg: string) => lines.push(msg) };
    const store = new Map<string, unknown>();
    const context: ExtensionContextLike = {
        globalState: {
            get<T>(key: string): T | undefined { return store.get(key) as T | undefined; },
            update(key: string, value: unknown): Thenable<void> {
                store.set(key, value);
                return Promise.resolve();
            },
        },
    };
    const watcher = new ChatWizardWatcher(
        index,
        channel as unknown as import('vscode').OutputChannel,
        new WorkspaceScopeManager(context)
    );
    return { watcher, lines };
}

/** `{ type: 'summary' }` — the line Claude Code writes for a compacted chat. */
function summaryLine(summary: string, timestamp: string): string {
    return JSON.stringify({ type: 'summary', summary, leafUuid: 'leaf-1', timestamp });
}

function userLine(sessionId: string, index: number, text: string, timestamp: string, cwd?: string): string {
    return JSON.stringify({
        type: 'human',
        uuid: `u-${index}`,
        sessionId,
        cwd,
        timestamp,
        message: { role: 'user', content: [{ type: 'text', text }] },
    });
}

function assistantLine(sessionId: string, index: number, text: string, timestamp: string, model?: string): string {
    return JSON.stringify({
        type: 'assistant',
        uuid: `a-${index}`,
        sessionId,
        timestamp,
        message: { role: 'assistant', model, content: [{ type: 'text', text }] },
    });
}

function appendLines(filePath: string, lines: string[]): void {
    fs.appendFileSync(filePath, lines.map(l => `${l}\n`).join(''), 'utf8');
}

function writeLines(filePath: string, lines: string[]): void {
    fs.writeFileSync(filePath, lines.map(l => `${l}\n`).join(''), 'utf8');
}

/** The session a from-scratch parse of `filePath` produces — the reference answer. */
function fullParse(filePath: string): Session {
    return parseClaudeSession(filePath).session;
}

function tailParsedLines(lines: string[]): string[] {
    return lines.filter(l => l.includes('tail-parsed'));
}

// ── Incremental ≡ full ──────────────────────────────────────────────────────

suite('E2E: HP‑5 — an incremental parse equals a full parse', function () {
    // File-system heavy (temp transcripts, real parsers): the 10 s default is too
    // tight on a loaded CI/agent machine.
    this.timeout(60_000);
    let dir: string;
    let baseDir: string;
    let projectDir: string;
    let filePath: string;
    const sessionId = 'session-tail-1';

    setup(() => {
        dir = tmpDir('hp5');
        baseDir = path.join(dir, 'projects');
        projectDir = path.join(baseDir, 'project-A');
        fs.mkdirSync(projectDir, { recursive: true });
        filePath = path.join(projectDir, `${sessionId}.jsonl`);
        writeLines(filePath, [
            summaryLine('Refactor the watcher', '2026-03-01T10:00:00.000Z'),
            userLine(sessionId, 0, 'Refactor the watcher', '2026-03-01T10:00:01.000Z', '/home/user/project'),
            assistantLine(sessionId, 1, 'Sure — here is the plan.', '2026-03-01T10:00:02.000Z', 'claude-sonnet-4-6'),
        ]);
    });

    teardown(() => { removeTempDir(dir); });

    test('six appends: every step matches a full parse, and only the tail is read', async () => {
        const { watcher, lines } = makeWatcher();

        const first = await watcher.collectClaudeSessionsAsync(undefined, undefined, baseDir);
        assert.strictEqual(first.length, 1);
        assert.strictEqual(tailParsedLines(lines).length, 0, 'the first parse of a file cannot be a tail parse');

        for (let turn = 1; turn <= 6; turn++) {
            appendLines(filePath, [
                userLine(sessionId, turn * 2, `question ${turn}`, `2026-03-01T10:0${turn}:00.000Z`),
                assistantLine(sessionId, turn * 2 + 1, `answer ${turn}`, `2026-03-01T10:0${turn}:30.000Z`),
            ]);

            const sessions = await watcher.collectClaudeSessionsAsync(undefined, undefined, baseDir);
            assert.strictEqual(sessions.length, 1);
            const incremental = sessions[0];

            // The regression guard: identical in every field a surface reads.
            assert.deepStrictEqual(incremental, fullParse(filePath), `turn ${turn} drifted from a full parse`);
            assert.strictEqual(incremental.messages.length, 2 + turn * 2);
            assert.strictEqual(incremental.title, 'Refactor the watcher');
        }

        assert.strictEqual(tailParsedLines(lines).length, 6, 'every append must have been a tail parse');
    });

    test('re-parsing an unchanged file is a no-op that keeps the same session', async () => {
        const { watcher } = makeWatcher();
        const first = (await watcher.collectClaudeSessionsAsync(undefined, undefined, baseDir))[0];

        // A duplicate watcher event (VS Code's watcher + the native fast one) with
        // nothing new on disk must not corrupt the conversation.
        const second = (await watcher.collectClaudeSessionsAsync(undefined, undefined, baseDir))[0];

        assert.deepStrictEqual(second, first);
        assert.deepStrictEqual(second, fullParse(filePath));
    });

    test('code blocks keep the absolute message index across appends', async () => {
        const { watcher } = makeWatcher();
        await watcher.collectClaudeSessionsAsync(undefined, undefined, baseDir);

        appendLines(filePath, [
            userLine(sessionId, 2, 'show me the code', '2026-03-01T10:01:00.000Z'),
            assistantLine(
                sessionId,
                3,
                'Here:\n\n```ts\nconst x = 1;\n```\n\nand:\n\n```ts\nconst y = 2;\n```',
                '2026-03-01T10:01:30.000Z'
            ),
        ]);
        const incremental = (await watcher.collectClaudeSessionsAsync(undefined, undefined, baseDir))[0];

        assert.deepStrictEqual(incremental, fullParse(filePath));

        const last = incremental.messages[incremental.messages.length - 1];
        assert.strictEqual(last.role, 'assistant');
        assert.strictEqual(last.codeBlocks.length, 2);
        // Messages 0/1 are the seeded turn, 2 the appended question, 3 this answer.
        assert.deepStrictEqual(last.codeBlocks.map(b => b.messageIndex), [3, 3]);
        assert.deepStrictEqual(last.codeBlocks.map(b => b.blockIndexInMessage), [0, 1]);
        assert.deepStrictEqual(last.codeBlocks.map(b => b.content), ['const x = 1;', 'const y = 2;']);
    });

    test('a compaction summary appended later retitles the chat', async () => {
        const { watcher } = makeWatcher();
        await watcher.collectClaudeSessionsAsync(undefined, undefined, baseDir);

        appendLines(filePath, [
            summaryLine('Compacted: batch the tail reads', '2026-03-01T11:00:00.000Z'),
            userLine(sessionId, 2, 'continue after compaction', '2026-03-01T11:00:01.000Z'),
        ]);
        const incremental = (await watcher.collectClaudeSessionsAsync(undefined, undefined, baseDir))[0];

        assert.strictEqual(incremental.title, 'Compacted: batch the tail reads');
        assert.strictEqual(incremental.isCompacted, true);
        assert.strictEqual(incremental.compactionSummary, 'Compacted: batch the tail reads');
        assert.deepStrictEqual(incremental, fullParse(filePath));
    });

    test('a half-written line is not lost — it appears once it is complete', async () => {
        const { watcher } = makeWatcher();
        await watcher.collectClaudeSessionsAsync(undefined, undefined, baseDir);

        // The writer is mid-append: no trailing newline yet.
        const partial = userLine(sessionId, 2, 'a prompt still being written', '2026-03-01T10:05:00.000Z');
        fs.appendFileSync(filePath, partial.slice(0, 40), 'utf8');

        const midway = (await watcher.collectClaudeSessionsAsync(undefined, undefined, baseDir))[0];
        assert.deepStrictEqual(midway, fullParse(filePath), 'a partial line must not corrupt the session');
        assert.strictEqual(midway.messages.length, 2);

        // …and the rest of the line lands.
        fs.appendFileSync(filePath, `${partial.slice(40)}\n`, 'utf8');

        const complete = (await watcher.collectClaudeSessionsAsync(undefined, undefined, baseDir))[0];
        assert.deepStrictEqual(complete, fullParse(filePath));
        assert.strictEqual(complete.messages.length, 3);
        assert.strictEqual(complete.messages[2].content, 'a prompt still being written');
    });
});

// ── The fallbacks: never parse a prefix nobody read ─────────────────────────

suite('E2E: HP‑5 — fallbacks keep the answer correct', function () {
    this.timeout(60_000);
    let dir: string;
    let baseDir: string;
    let projectDir: string;
    let filePath: string;
    const sessionId = 'session-rewrite';

    setup(() => {
        dir = tmpDir('hp5-fallback');
        baseDir = path.join(dir, 'projects');
        projectDir = path.join(baseDir, 'project-B');
        fs.mkdirSync(projectDir, { recursive: true });
        filePath = path.join(projectDir, `${sessionId}.jsonl`);
        writeLines(filePath, [
            userLine(sessionId, 0, 'first prompt', '2026-03-02T09:00:00.000Z'),
            assistantLine(sessionId, 1, 'first answer', '2026-03-02T09:00:10.000Z'),
            userLine(sessionId, 2, 'second prompt', '2026-03-02T09:01:00.000Z'),
            assistantLine(sessionId, 3, 'second answer', '2026-03-02T09:01:10.000Z'),
        ]);
    });

    teardown(() => { removeTempDir(dir); });

    test('a truncated transcript is re-read from the start', async () => {
        const { watcher, lines } = makeWatcher();
        await watcher.collectClaudeSessionsAsync(undefined, undefined, baseDir);
        const tailCount = tailParsedLines(lines).length;

        // The file shrank (a rewrite that dropped turns) — the anchor no longer fits.
        writeLines(filePath, [
            userLine(sessionId, 0, 'rewritten prompt', '2026-03-03T09:00:00.000Z'),
        ]);
        const session = (await watcher.collectClaudeSessionsAsync(undefined, undefined, baseDir))[0];

        assert.deepStrictEqual(session, fullParse(filePath));
        assert.strictEqual(session.messages.length, 1);
        assert.strictEqual(session.messages[0].content, 'rewritten prompt');
        assert.strictEqual(tailParsedLines(lines).length, tailCount, 'a truncated file must not be tail-parsed');
    });

    test('a transcript rewritten in place (same or longer) is re-read from the start', async () => {
        const { watcher, lines } = makeWatcher();
        await watcher.collectClaudeSessionsAsync(undefined, undefined, baseDir);
        const tailCount = tailParsedLines(lines).length;

        // Different head, more bytes: growth alone must not be mistaken for an append.
        writeLines(filePath, [
            userLine(sessionId, 0, 'brand new prompt', '2026-03-03T10:00:00.000Z'),
            assistantLine(sessionId, 1, 'brand new answer', '2026-03-03T10:00:10.000Z'),
            userLine(sessionId, 2, 'and another', '2026-03-03T10:01:00.000Z'),
            assistantLine(sessionId, 3, 'and another answer', '2026-03-03T10:01:10.000Z'),
            userLine(sessionId, 4, 'one more', '2026-03-03T10:02:00.000Z'),
        ]);
        const session = (await watcher.collectClaudeSessionsAsync(undefined, undefined, baseDir))[0];

        assert.deepStrictEqual(session, fullParse(filePath));
        assert.strictEqual(session.messages.length, 5);
        assert.strictEqual(session.messages[0].content, 'brand new prompt');
        assert.strictEqual(tailParsedLines(lines).length, tailCount, 'a rewritten file must not be tail-parsed');
    });

    test('a file recreated at the same path starts over', async () => {
        const { watcher } = makeWatcher();
        await watcher.collectClaudeSessionsAsync(undefined, undefined, baseDir);

        fs.rmSync(filePath);
        writeLines(filePath, [
            userLine(sessionId, 0, 'recreated prompt', '2026-03-04T09:00:00.000Z'),
        ]);
        const session = (await watcher.collectClaudeSessionsAsync(undefined, undefined, baseDir))[0];

        assert.deepStrictEqual(session, fullParse(filePath));
        assert.strictEqual(session.messages.length, 1);
    });

    test('an empty file yields no session at all (and keeps no anchor)', async () => {
        const { watcher } = makeWatcher();
        await watcher.collectClaudeSessionsAsync(undefined, undefined, baseDir);

        fs.writeFileSync(filePath, '', 'utf8');
        const sessions = await watcher.collectClaudeSessionsAsync(undefined, undefined, baseDir);

        assert.deepStrictEqual(sessions, []);

        // Once it grows a real turn it is parsed correctly again.
        writeLines(filePath, [
            userLine(sessionId, 0, 'after the empty state', '2026-03-05T09:00:00.000Z'),
        ]);
        const recovered = (await watcher.collectClaudeSessionsAsync(undefined, undefined, baseDir))[0];

        assert.deepStrictEqual(recovered, fullParse(filePath));
        assert.strictEqual(recovered.messages[0].content, 'after the empty state');
    });
});

// ── Oversized lines: the collapsed notice must not multiply ─────────────────

suite('E2E: HP‑5 — skipped oversized lines survive a tail parse', function () {
    this.timeout(60_000);
    let dir: string;
    let filePath: string;
    const sessionId = 'session-oversized';
    // Every JSONL line here is a few hundred chars; only the padded assistant turn
    // exceeds the limit, so exactly one placeholder is produced.
    const limit = 600;

    setup(() => {
        dir = tmpDir('hp5-oversized');
        filePath = path.join(dir, `${sessionId}.jsonl`);
        writeLines(filePath, [
            userLine(sessionId, 0, 'short prompt', '2026-03-06T09:00:00.000Z'),
            // Way over the limit → the parser replaces it with a placeholder.
            assistantLine(sessionId, 1, 'x'.repeat(limit * 4), '2026-03-06T09:00:10.000Z'),
            userLine(sessionId, 2, 'another short prompt', '2026-03-06T09:01:00.000Z'),
        ]);
    });

    teardown(() => { removeTempDir(dir); });

    test('one placeholder, one collapsed notice — before and after an append', () => {
        const first = parseClaudeSession(filePath, limit);
        assert.strictEqual(first.tailParsed, false);
        assert.ok(first.anchor, 'a parsed transcript must hand back an anchor');
        assert.strictEqual(first.session.messages.filter(m => m.skipped).length, 1);
        assert.deepStrictEqual(
            first.session.parseErrors?.filter(e => e.includes('message(s) were not shown')).length,
            1
        );

        appendLines(filePath, [
            assistantLine(sessionId, 3, 'short answer', '2026-03-06T09:02:00.000Z'),
        ]);
        const second = parseClaudeSession(filePath, limit, {
            previous: first.session,
            state: first.anchor!,
        });

        assert.strictEqual(second.tailParsed, true);
        // The head's placeholder is still the only one, and the collapsed notice is
        // recounted rather than appended a second time.
        assert.strictEqual(second.session.messages.filter(m => m.skipped).length, 1);
        assert.deepStrictEqual(
            second.session.parseErrors?.filter(e => e.includes('message(s) were not shown')).length,
            1
        );
        assert.deepStrictEqual(second.session, parseClaudeSession(filePath, limit).session);
    });
});

// ── The persist path + the anchor cap ───────────────────────────────────────

suite('E2E: HP‑5 — a tail-parsed session persists and restores intact', function () {
    // A real SQLite cache file is created, written and read back here.
    this.timeout(60_000);
    let dir: string;
    let storeDir: string;
    let baseDir: string;
    let filePath: string;
    let cache: CacheManager;
    const sessionId = 'session-cached';

    setup(() => {
        dir = tmpDir('hp5-cache');
        baseDir = path.join(dir, 'projects');
        const projectDir = path.join(baseDir, 'project-C');
        fs.mkdirSync(projectDir, { recursive: true });
        filePath = path.join(projectDir, `${sessionId}.jsonl`);
        writeLines(filePath, [
            userLine(sessionId, 0, 'cached prompt', '2026-03-07T09:00:00.000Z'),
            assistantLine(sessionId, 1, 'cached answer', '2026-03-07T09:00:10.000Z'),
        ]);
        storeDir = path.join(dir, 'cache');
        cache = new CacheManager(storeDir);
        cache.open();
    });

    teardown(() => {
        try { cache.close(); } catch { /* ignore */ }
        removeTempDir(dir);
    });

    test('messages, code blocks and title survive the SQLite round-trip', async () => {
        const { watcher } = makeWatcher();
        await watcher.collectClaudeSessionsAsync(undefined, undefined, baseDir);

        appendLines(filePath, [
            userLine(sessionId, 2, 'next prompt', '2026-03-07T09:01:00.000Z'),
            assistantLine(sessionId, 3, 'with code\n\n```ts\nconst z = 3;\n```', '2026-03-07T09:01:10.000Z'),
        ]);
        const incremental = (await watcher.collectClaudeSessionsAsync(undefined, undefined, baseDir))[0];
        assert.deepStrictEqual(incremental, fullParse(filePath));

        cache.upsertSession(incremental);
        const restored = cache.getSession(sessionId);

        assert.ok(restored, 'the session must come back from the cache');
        assert.strictEqual(restored!.title, incremental.title);
        assert.deepStrictEqual(
            restored!.messages.map(m => ({ role: m.role, content: m.content })),
            incremental.messages.map(m => ({ role: m.role, content: m.content }))
        );
        assert.deepStrictEqual(
            restored!.messages[3].codeBlocks.map(b => ({ messageIndex: b.messageIndex, content: b.content })),
            [{ messageIndex: 3, content: 'const z = 3;' }]
        );
    });
});

suite('E2E: HP‑5 — many live transcripts stay correct (bounded anchors)', function () {
    this.timeout(60_000);
    let dir: string;
    let baseDir: string;

    setup(() => {
        dir = tmpDir('hp5-many');
        baseDir = path.join(dir, 'projects');
    });

    teardown(() => { removeTempDir(dir); });

    test('more transcripts than the anchor cap: each still matches a full parse', async () => {
        const files: string[] = [];
        for (let i = 0; i < 11; i++) {
            const projectDir = path.join(baseDir, `project-${i}`);
            fs.mkdirSync(projectDir, { recursive: true });
            const filePath = path.join(projectDir, `session-${i}.jsonl`);
            writeLines(filePath, [
                userLine(`session-${i}`, 0, `prompt ${i}`, '2026-03-08T09:00:00.000Z'),
                assistantLine(`session-${i}`, 1, `answer ${i}`, '2026-03-08T09:00:10.000Z'),
            ]);
            files.push(filePath);
        }

        const { watcher } = makeWatcher();
        const firstPass = await watcher.collectClaudeSessionsAsync(undefined, undefined, baseDir);
        assert.strictEqual(firstPass.length, files.length);

        // Anchor the first file again, then append to *all* of them: the oldest
        // anchors are evicted, which must only cost a full parse — never a message.
        for (const file of files) {
            const id = path.basename(file, '.jsonl');
            appendLines(file, [
                userLine(id, 2, `follow-up ${id}`, '2026-03-08T09:10:00.000Z'),
            ]);
        }
        const secondPass = await watcher.collectClaudeSessionsAsync(undefined, undefined, baseDir);
        assert.strictEqual(secondPass.length, files.length);

        for (const file of files) {
            const id = path.basename(file, '.jsonl');
            const session = secondPass.find(s => s.id === id);
            assert.ok(session, `session ${id} must be returned`);
            assert.deepStrictEqual(session, fullParse(file), `session ${id} drifted after an anchor eviction`);
        }
    });
});
