/**
 * test/unit/clineTruncation.test.ts
 *
 * A Cline chat whose transcript is past the parser's read budget.
 *
 * The regression: the parsers *skipped* a transcript over 50 MB (or an array
 * over 50 000 turns) and reported it as the parse error
 * `… exceeds 50 MB size limit … — skipped`. The chat then had no messages, so
 * it was dropped by every collector as "empty" — it never appeared in Sessions,
 * and there was nothing to press "Load all messages" on. The user asked for
 * exactly that button: a per-chat, manual re-read that ignores the budget.
 *
 * What is pinned here:
 *   1. a capped parse reports `Session.truncated` and **no** parse errors, for
 *      both budgets (bytes and turns);
 *   2. `fullRead` lifts both, so the turns the budget hid come back;
 *   3. `canReparseInFull` / `reparseSessionInFull` are wired for both Cline
 *      layouts (legacy `tasks/<id>/` and 4.x `sessions/<id>/`);
 *   4. after re-publishing the full session the chat is no longer flagged —
 *      neither ✂ (`isTruncated`) nor ⚠ (`hasParseErrors`).
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseClineTask, parseClineV4Session } from '../../src/parsers/cline';
import { canReparseInFull, reparseSessionInFull } from '../../src/parsers/fullReparse';
import { isIndexableSession } from '../../src/parsers/sessionAcceptance';
import { toSummary } from '../../src/index/sessionIndex';
import type { Session } from '../../src/types/index';

const MAX_ARRAY_LENGTH = 50_000;
const OVER_BYTES = 51 * 1024 * 1024;

function tmpDir(): string {
    const dir = path.join(os.tmpdir(), `cw-cline-cap-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

/** A v4 message entry with a given text, as Cline writes them. */
function v4Message(text: string, ts: number): Record<string, unknown> {
    return { ts, role: 'user', content: [{ type: 'text', text }] };
}

/** A legacy `api_conversation_history.json` entry. */
function apiEntry(text: string): Record<string, unknown> {
    return { role: 'user', content: [{ type: 'text', text }] };
}

/** `<root>/<id>/<id>.json` (+ transcript) — the 4.x layout. */
function writeV4(root: string, id: string, messages: Record<string, unknown>[]): string {
    const dir = path.join(root, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
        path.join(dir, `${id}.json`),
        JSON.stringify({
            version: 1,
            session_id: id,
            started_at: '2026-11-11T17:49:46.484Z',
            ended_at: '2026-11-11T18:48:21.384Z',
            cwd: 'c:\\src\\demo',
            workspace_root: 'c:\\src\\demo',
            metadata: { title: 'Capped Cline 4.x chat', modelId: 'cline-pass/deepseek' },
        }),
        'utf8'
    );
    fs.writeFileSync(
        path.join(dir, `${id}.messages.json`),
        JSON.stringify({ version: 1, sessionId: id, messages }),
        'utf8'
    );
    return dir;
}

/** `<root>/<id>/api_conversation_history.json` (+ ui_messages.json) — legacy. */
function writeLegacy(root: string, id: string, entries: Record<string, unknown>[]): string {
    const dir = path.join(root, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'api_conversation_history.json'), JSON.stringify(entries), 'utf8');
    fs.writeFileSync(
        path.join(dir, 'ui_messages.json'),
        JSON.stringify([
            { ts: Date.parse('2026-11-11T17:49:46.484Z'), say: 'task', text: 'Legacy capped task', cwd: 'c:\\src\\demo' },
            { ts: Date.parse('2026-11-11T18:48:21.384Z'), say: 'completion_result', text: 'done' },
        ]),
        'utf8'
    );
    return dir;
}

suite('Cline – a transcript past the read budget is capped, not skipped', () => {
    let root: string;

    setup(() => { root = tmpDir(); });
    teardown(() => {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    test('an over-budget transcript file is reported as a cap, with no parse errors', async function () {
        this.timeout(60_000);
        const id = '1796234813843_capby';
        const dir = writeV4(root, id, []);
        const big = path.join(dir, `${id}.messages.json`);
        fs.writeFileSync(big, JSON.stringify({
            version: 1,
            sessionId: id,
            messages: [
                v4Message('first turn', Date.parse('2026-11-11T17:50:00.000Z')),
                v4Message('x'.repeat(OVER_BYTES), Date.parse('2026-11-11T17:51:00.000Z')),
            ],
        }), 'utf8');

        const result = await parseClineV4Session(dir);

        assert.deepStrictEqual(result.errors, [], 'a cap is not a parse error');
        assert.deepStrictEqual(result.session.truncated, {
            limit: 'bytes',
            kept: 0,
            totalBytes: fs.statSync(big).size,
            fileName: `${id}.messages.json`,
        });
        assert.strictEqual(result.session.messages.length, 0);
        // The chat is still a chat: title and timestamps come from the metadata
        // file, so it is listed (badged ✂) instead of vanishing.
        assert.strictEqual(result.session.title, 'Capped Cline 4.x chat');
        assert.notStrictEqual(result.session.createdAt, new Date(0).toISOString());
        assert.strictEqual(isIndexableSession(result.session), true, 'a capped chat must still be listed');
        assert.strictEqual(toSummary(result.session).isTruncated, true);
        assert.strictEqual(toSummary(result.session).hasParseErrors, undefined);
    });

    test('fullRead lifts the byte budget and reads the hidden turns', async function () {
        this.timeout(60_000);
        const id = '1796234813844_capfull';
        const dir = writeV4(root, id, []);
        fs.writeFileSync(
            path.join(dir, `${id}.messages.json`),
            JSON.stringify({
                version: 1,
                sessionId: id,
                messages: [
                    v4Message('first turn', Date.parse('2026-11-11T17:50:00.000Z')),
                    v4Message('x'.repeat(OVER_BYTES), Date.parse('2026-11-11T17:51:00.000Z')),
                ],
            }),
            'utf8'
        );

        const result = await parseClineV4Session(dir, undefined, 'cline', { fullRead: true });

        assert.deepStrictEqual(result.errors, []);
        assert.strictEqual(result.session.truncated, undefined, 'nothing was capped');
        assert.strictEqual(result.session.messages.length, 2, 'both turns are read');
    });

    test('an over-long message array is a cap too, and fullRead keeps every turn', async function () {
        // The extension host also hosts the extension itself, which is indexing
        // the test profile's history while this runs — the parse is ~0.3 s, the
        // timeout is only generous enough to survive that contention.
        this.timeout(180_000);
        const id = '1796234813845_many';
        const messages = Array.from(
            { length: MAX_ARRAY_LENGTH + 3 },
            (_, i) => v4Message(`turn ${i}`, Date.parse('2026-11-11T17:50:00.000Z') + i)
        );
        const dir = writeV4(root, id, messages);

        const capped = await parseClineV4Session(dir);
        assert.deepStrictEqual(capped.errors, []);
        assert.strictEqual(capped.session.truncated?.limit, 'events');
        assert.strictEqual(capped.session.truncated?.kept, MAX_ARRAY_LENGTH);
        assert.strictEqual(capped.session.messages.length, MAX_ARRAY_LENGTH);

        const full = await parseClineV4Session(dir, undefined, 'cline', { fullRead: true });
        assert.strictEqual(full.session.truncated, undefined);
        assert.strictEqual(full.session.messages.length, MAX_ARRAY_LENGTH + 3);
    });

    test('the legacy task layout behaves the same, and keeps its ui_messages metadata', async function () {
        this.timeout(60_000);
        const id = '1796234813846_legacy';
        const dir = writeLegacy(root, id, []);
        const history = path.join(dir, 'api_conversation_history.json');

suite('Cline – the reader can re-read a capped chat in full', () => {
    let root: string;

    setup(() => { root = tmpDir(); });
    teardown(() => {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    test('canReparseInFull recognises both Cline layouts', async () => {
        const v4Dir = writeV4(root, '1796234813847_v4ok', [v4Message('hi', Date.parse('2026-11-11T17:50:00.000Z'))]);
        const legacyDir = writeLegacy(root, '1796234813848_legok', [apiEntry('hi')]);

        const v4 = (await parseClineV4Session(v4Dir)).session;
        const legacy = (await parseClineTask(legacyDir)).session;

        assert.strictEqual(canReparseInFull(v4), true);
        assert.strictEqual(canReparseInFull(legacy), true);
        assert.strictEqual(canReparseInFull({ ...legacy, source: 'roocode' }), true, 'Roo Code shares the layout');
        assert.strictEqual(canReparseInFull({ ...legacy, source: 'copilot' }), false);
        assert.strictEqual(canReparseInFull({ ...legacy, filePath: path.join(root, 'missing') }), false);
        assert.strictEqual(
            canReparseInFull({ ...legacy, source: 'claude', filePath: path.join(root, 'x.jsonl') }),
            false
        );
    });

    test('re-reading a capped chat returns every turn, with clean flags', async function () {
        this.timeout(60_000);
        const id = '1796234813849_capre';
        const dir = writeV4(root, id, []);
        fs.writeFileSync(
            path.join(dir, `${id}.messages.json`),
            JSON.stringify({
                version: 1,
                sessionId: id,
                messages: [
                    v4Message('the first thing I asked', Date.parse('2026-11-11T17:50:00.000Z')),
                    {
                        ts: Date.parse('2026-11-11T17:55:00.000Z'),
                        role: 'assistant',
                        content: [{ type: 'text', text: 'x'.repeat(OVER_BYTES) }],
                    },
                    v4Message('S.O.L.I.D, long after the budget', Date.parse('2026-11-11T18:00:00.000Z')),
                ],
            }),
            'utf8'
        );

        const capped: Session = (await parseClineV4Session(dir)).session;
        assert.strictEqual(toSummary(capped).isTruncated, true, 'the chat starts out capped');

        const complete = await reparseSessionInFull(capped);
        assert.ok(complete, 'the transcript must be re-readable in full');
        assert.strictEqual(complete!.truncated, undefined, 'no cap is left over');
        assert.strictEqual(complete!.parseErrors, undefined, 'and no ⚠ either');
        assert.ok(
            complete!.messages.some(m => m.content.includes('S.O.L.I.D')),
            'the turn written past the budget has to come back'
        );

        // What the Sessions tree and the reader see once it is re-published.
        const summary = toSummary(complete!);
        assert.strictEqual(summary.isTruncated, undefined, 'the ✂ badge is gone');
        assert.strictEqual(summary.hasParseErrors, undefined, 'the ⚠ badge is gone');
        assert.ok(summary.messageCount >= 2, 'the recovered turns are counted');
    });

    test('a source that is not capped-and-re-readable is left alone', async () => {
        const missing = await reparseSessionInFull({
            id: 'x', title: 'x', source: 'copilot', workspaceId: 'w',
            messages: [], filePath: path.join(root, 'nope.json'),
            createdAt: '2026-11-11T17:50:00.000Z', updatedAt: '2026-11-11T17:50:00.000Z',
        });
        assert.strictEqual(missing, undefined);
    });
});

        fs.writeFileSync(history, JSON.stringify([
            apiEntry('first turn'),
            apiEntry('x'.repeat(OVER_BYTES)),
        ]), 'utf8');

        const capped = await parseClineTask(dir);
        assert.deepStrictEqual(capped.errors, []);
        assert.deepStrictEqual(capped.session.truncated, {
            limit: 'bytes',
            kept: 0,
            totalBytes: fs.statSync(history).size,
            fileName: 'api_conversation_history.json',
        });
        assert.strictEqual(capped.session.messages.length, 0);
        assert.strictEqual(capped.session.title, 'Legacy capped task');
        assert.strictEqual(capped.session.workspacePath, 'c:\\src\\demo');

        const full = await parseClineTask(dir, undefined, 'cline', { fullRead: true });
        assert.strictEqual(full.session.truncated, undefined);
        assert.strictEqual(full.session.messages.length, 2);
    });
});

