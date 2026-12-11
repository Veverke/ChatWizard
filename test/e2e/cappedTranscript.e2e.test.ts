/**
 * test/e2e/cappedTranscript.e2e.test.ts
 *
 * A Copilot agent transcript that outgrew the parser's 50 MB read budget, end
 * to end and over the **real** components: parser → SQLite cache → SessionIndex
 * → Sessions tree → reader.
 *
 * The defect this suite exists for: the cap was reported as a *parse error*, the
 * chat was indexed from its head only, and nothing the user could look at said
 * so — the phrase "later turns are omitted" lived in the output channel alone.
 *
 * What is pinned here:
 *   1. a capped parse records `Session.truncated` (not a parse error), and the
 *      index/cache carry it — including across a cold restart;
 *   2. the Sessions tree badges that chat with the cap marker and explains the
 *      way out;
 *   3. `reparseSessionInFull()` really reads past the cap (the tail turn the
 *      capped parse cannot see), and re-publishing it clears the badge;
 *   4. the reader's "Load all messages" does exactly that on one click — the
 *      recovered turns arrive in the webview, in order.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { CacheManager } from '../../src/cache/cacheManager';
import { SessionIndex } from '../../src/index/sessionIndex';
import { parseCopilotAgentSession } from '../../src/parsers/copilotAgent';
import { canReparseInFull, reparseSessionInFull } from '../../src/parsers/fullReparse';
import {
    SessionParseWarningDecorationProvider,
    SessionTreeItem,
    TRUNCATED_SESSION_SCHEME,
} from '../../src/views/sessionTreeProvider';
import { SessionWebviewPanel } from '../../src/views/sessionWebviewPanel';
import type { Session } from '../../src/types/index';

const SESSION_ID = '0d550a99-3210-43b0-9299-83dbdf1c32db';
const LATE_TURN = 'troubleshoot this failed job long after the transcript outgrew the budget';
const EARLY_TURN = 'troubleshoot this failed job';

/** Writes `<root>/<id>/events.jsonl` just past the 50 MB parse budget. */
function writeOversizedSession(root: string): string {
    const dir = path.join(root, SESSION_ID);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
        path.join(dir, 'workspace.yaml'),
        `id: ${SESSION_ID}\ncwd: C:\\src\\devops\nname: Troubleshoot failed deployment validation\n`,
        'utf8'
    );

    const eventsFile = path.join(dir, 'events.jsonl');
    const fd = fs.openSync(eventsFile, 'w');
    try {
        const head = [
            { type: 'session.start', data: { selectedModel: 'auto', context: { cwd: 'C:\\src\\devops' } }, timestamp: '2026-11-24T11:35:26.080Z' },
            { type: 'user.message', data: { content: EARLY_TURN }, timestamp: '2026-11-24T11:35:26.080Z' },
            { type: 'assistant.message', data: { content: 'Looking at the run now.' }, timestamp: '2026-11-24T11:35:29.770Z' },
        ];
        fs.writeSync(fd, head.map(e => JSON.stringify(e)).join('\n') + '\n');

        // An agent session logs a tool event per call, so the transcript grows
        // past the budget on its own; 1 MB filler events reproduce that shape.
        const filler = JSON.stringify({
            type: 'tool.execution_complete',
            data: { toolCallId: 'filler', result: { content: 'x'.repeat(1024 * 1024) } },
            timestamp: '2026-11-24T11:36:00.000Z',
        }) + '\n';
        const chunk = Buffer.from(filler, 'utf8');
        for (let written = 0; written <= 50 * 1024 * 1024; written += chunk.length) {
            fs.writeSync(fd, chunk);
        }

        // Written past the cap: only a `fullRead` parse can reach this turn.
        fs.writeSync(fd, JSON.stringify({
            type: 'user.message',
            data: { content: LATE_TURN },
            timestamp: '2026-11-24T11:50:00.000Z',
        }) + '\n');
    } finally {
        fs.closeSync(fd);
    }

    return eventsFile;
}

suite('Capped Copilot agent transcript — end to end', () => {
    let root: string;
    let eventsFile: string;
    let capped: Session;
    let cache: CacheManager;
    let index: SessionIndex;

    suiteSetup(function () {
        this.timeout(120_000);

        root = path.join(os.tmpdir(), `cw-capped-e2e-${Date.now()}`);
        fs.mkdirSync(root, { recursive: true });
        eventsFile = writeOversizedSession(root);

        // The parse the watcher performs on every startup / append.
        const result = parseCopilotAgentSession(path.dirname(eventsFile));
        assert.deepStrictEqual(result.errors, [], 'a cap is not a parse error');
        assert.ok(result.session.truncated, 'the cap has to be recorded on the session');
        capped = result.session;

        cache = new CacheManager(path.join(root, 'cache'));
        cache.open();

        index = new SessionIndex();
        cache.upsertSession(capped);
        index.upsert(capped);
    });

    suiteTeardown(() => {
        try { cache?.close(); } catch { /* ignore */ }
        try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
        (SessionWebviewPanel as any)._reparseFull = undefined;
        SessionWebviewPanel._panelState.delete(SESSION_ID);
        SessionWebviewPanel._renderCache.clear();
    });

    test('the capped parse keeps the head and records the cap, without an error', () => {
        assert.ok(capped.messages.some(m => m.content === EARLY_TURN), 'the head is indexed');
        assert.ok(!capped.messages.some(m => m.content === LATE_TURN), 'the tail is not');
        assert.strictEqual(capped.parseErrors, undefined);
        assert.strictEqual(capped.truncated?.limit, 'bytes');
        assert.ok((capped.truncated?.totalBytes ?? 0) > 50 * 1024 * 1024);
    });

    test('the Sessions view badges it with the cap marker instead of a parse warning', () => {
        const summary = index.getAllSummaries().find(s => s.id === SESSION_ID);
        assert.ok(summary, 'the chat stays in the index');
        assert.strictEqual(summary!.isTruncated, true);
        assert.strictEqual(summary!.hasParseErrors, undefined);

        const item = new SessionTreeItem(summary!);
        // The ✂ is the decoration badge; the row icon stays the chat's source.
        assert.strictEqual((item.iconPath as vscode.ThemeIcon).id, 'github');
        assert.strictEqual(item.resourceUri?.scheme, TRUNCATED_SESSION_SCHEME);

        const decoration = new SessionParseWarningDecorationProvider()
            .provideFileDecoration(item.resourceUri!);
        assert.strictEqual(decoration?.badge, '✂');
    });

    test('a cold start restores the chat as a capped chat', async () => {
        const restoredIndex = new SessionIndex();
        await cache.loadAll(restoredIndex);

        const summary = restoredIndex.getAllSummaries().find(s => s.id === SESSION_ID);
        assert.strictEqual(summary?.isTruncated, true, 'the cap must survive a restart');
        assert.deepStrictEqual(restoredIndex.get(SESSION_ID)?.truncated, capped.truncated);
    });

    test('the reader can re-read the whole transcript, and the badge goes away', async () => {
        assert.strictEqual(canReparseInFull(capped), true);

        const complete = await reparseSessionInFull(capped);
        assert.ok(complete, 'the transcript must be re-readable in full');
        assert.strictEqual(complete!.truncated, undefined);
        assert.ok(complete!.messages.some(m => m.content === LATE_TURN),
            'the turn past the 50 MB cap has to come back');

        // Re-publishing is what the reader does through `index.upsert()`.
        cache.upsertSession(complete!);
        index.upsert(complete!);

        const summary = index.getAllSummaries().find(s => s.id === SESSION_ID);
        assert.strictEqual(summary?.isTruncated, undefined, 'the cap marker must be dropped');
        assert.strictEqual(cache.getSession(SESSION_ID)?.truncated, undefined,
            'the cache must stop reporting a cap too');
    });

    test('"Load all messages" on a capped chat recovers the turns the cap hid', async () => {
        // A fresh capped chat, exactly as the reader would open it before any
        // full read has happened.
        const freshlyCapped = parseCopilotAgentSession(path.dirname(eventsFile)).session;
        assert.ok(freshlyCapped.truncated);

        const posted: Array<Record<string, any>> = [];
        const visibleMessages = SessionWebviewPanel._visibleMessagesOf(freshlyCapped);
        (SessionWebviewPanel as any)._panelState.set(SESSION_ID, {
            session: freshlyCapped,
            visibleMessages,
            renderedMessages: new Array(visibleMessages.length).fill(null),
            renderSignature: '',
            windowStart: 0,
            windowEnd: visibleMessages.length,
            streamVersion: 1,
            assistantLabel: 'Copilot',
            panel: { webview: { postMessage: (m: Record<string, any>) => { posted.push(m); return true; } } },
        });

        let reparseCount = 0;
        (SessionWebviewPanel as any)._reparseFull = async (session: Session) => {
            reparseCount++;
            const complete = await reparseSessionInFull(session);
            if (complete) { index.upsert(complete); }
            return complete;
        };

        await SessionWebviewPanel._loadAllMessages(SESSION_ID);

        assert.strictEqual(reparseCount, 1, 'one click, one full read');
        const done = posted.filter(m => m.type === 'loadAllDone');
        assert.strictEqual(done.length, 1);
        assert.strictEqual(done[0].hasMore, false);

        const rendered = posted
            .filter(m => m.type === 'render' || m.type === 'appendChunk')
            .map(m => String(m.messagesHtml)).join('');
        assert.ok(rendered.includes('troubleshoot this failed job long after'),
            'the recovered turn must reach the reader');
        assert.strictEqual(
            SessionWebviewPanel._panelState.get(SESSION_ID)?.session.truncated,
            undefined
        );
    });
});
