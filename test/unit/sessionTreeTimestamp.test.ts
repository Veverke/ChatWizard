/**
 * test/unit/sessionTreeTimestamp.test.ts
 *
 * Tests the timestamp metadata the Sessions view prints on every chat row:
 * the **date and local time of the last chat turn** (`shortDateTime`) and the
 * freshness suffix in the tooltip (`lastTurnAge`).
 *
 * The reason the time is there at all: two chats regularly carry the same
 * title (`Untitled Session`, `Refactor auth flow`), and a day-only stamp leaves
 * the rows indistinguishable.
 */

import * as assert from 'assert';
import * as vscode from 'vscode';
import { SessionTreeItem, shortDateTime, lastTurnAge } from '../../src/views/sessionTreeProvider';
import type { SessionSummary } from '../../src/types/index';

/** "DD-Mon-YY HH:mm" of an instant, computed independently of the helper. */
function expectedStamp(iso: string): string {
    const d = new Date(iso);
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const day = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${day}-${months[d.getMonth()]}-${String(d.getFullYear()).slice(-2)} ${hh}:${mm}`;
}

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
    return {
        id: 's1',
        title: 'Untitled Session',
        source: 'copilot',
        workspaceId: 'ws',
        workspacePath: '/repos/chatwizard',
        filePath: '/repos/chatwizard/s1.jsonl',
        messageCount: 4,
        userMessageCount: 2,
        assistantMessageCount: 2,
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-05-16T14:32:00.000Z',
        ...overrides,
    };
}

function tooltipText(item: SessionTreeItem): string {
    if (item.tooltip instanceof vscode.MarkdownString) { return item.tooltip.value; }
    return typeof item.tooltip === 'string' ? item.tooltip : '';
}

suite('Sessions view — last-turn timestamp metadata', () => {
    suite('shortDateTime', () => {
        test('renders the local date and minute-precision time of a turn', () => {
            assert.strictEqual(shortDateTime('2024-05-16T14:32:00.000Z'), expectedStamp('2024-05-16T14:32:00.000Z'));
        });

        test('keeps the minute, not just the day, so same-day chats differ', () => {
            const a = shortDateTime('2024-05-16T14:32:00.000Z');
            const b = shortDateTime('2024-05-16T15:07:00.000Z');
            assert.notStrictEqual(a, b);
            assert.match(a, /^\d{2}-[A-Z][a-z]{2}-\d{2} \d{2}:\d{2}$/);
            assert.strictEqual(a.slice(0, 9), b.slice(0, 9), 'the day part stays identical');
            assert.notStrictEqual(a.slice(-5), b.slice(-5), 'the time part differs');
        });

        test('returns an empty string for a missing or invalid timestamp', () => {
            assert.strictEqual(shortDateTime(undefined), '');
            assert.strictEqual(shortDateTime(''), '');
            assert.strictEqual(shortDateTime('not-a-date'), '');
        });
    });

    suite('lastTurnAge', () => {
        const now = Date.parse('2024-05-16T12:00:00.000Z');

        test('describes a fresh turn as "just now"', () => {
            assert.strictEqual(lastTurnAge('2024-05-16T11:59:30.000Z', now), 'just now');
            // A future timestamp is clock skew, not a turn from the future.
            assert.strictEqual(lastTurnAge('2024-05-16T13:00:00.000Z', now), 'just now');
        });

        test('counts minutes, hours and days', () => {
            assert.strictEqual(lastTurnAge('2024-05-16T11:55:00.000Z', now), '5 min ago');
            assert.strictEqual(lastTurnAge('2024-05-16T09:00:00.000Z', now), '3 h ago');
            assert.strictEqual(lastTurnAge('2024-05-14T12:00:00.000Z', now), '2 d ago');
        });

        test('goes quiet after a week — the absolute date is the useful number then', () => {
            assert.strictEqual(lastTurnAge('2024-05-01T12:00:00.000Z', now), '');
        });

        test('returns an empty string for a missing or invalid timestamp', () => {
            assert.strictEqual(lastTurnAge(undefined, now), '');
            assert.strictEqual(lastTurnAge('garbage', now), '');
        });
    });

    suite('SessionTreeItem', () => {
        test('row description carries the last-turn timestamp between workspace and message count', () => {
            const summary = makeSummary({ fileSizeBytes: 2048 });
            const item = new SessionTreeItem(summary);

            assert.strictEqual(
                item.description,
                `chatwizard · ${expectedStamp(summary.updatedAt)} · 4 msgs · 2.0 KB`,
            );
        });

        test('two chats with the same title are told apart by their timestamp', () => {
            const first = new SessionTreeItem(makeSummary({ id: 'a', updatedAt: '2024-05-16T09:01:00.000Z' }));
            const second = new SessionTreeItem(makeSummary({ id: 'b', updatedAt: '2024-05-16T18:45:00.000Z' }));

            assert.strictEqual(first.label, second.label, 'the titles are identical');
            assert.notStrictEqual(first.description, second.description);
            assert.ok(String(first.description).includes(expectedStamp('2024-05-16T09:01:00.000Z')));
            assert.ok(String(second.description).includes(expectedStamp('2024-05-16T18:45:00.000Z')));
        });

        test('archived rows keep the prefix and still show the timestamp', () => {
            const summary = makeSummary({ userArchived: true });
            const desc = String(new SessionTreeItem(summary).description);

            assert.ok(desc.startsWith('🧊 archived (by you)  ·  '), desc);
            assert.ok(desc.includes(expectedStamp(summary.updatedAt)), desc);
        });

        test('tags stay appended after the size segment', () => {
            const summary = makeSummary({ fileSizeBytes: 1024 });
            const desc = String(new SessionTreeItem(summary, false, undefined, ['git', 'docs']).description);

            assert.match(desc, /^chatwizard · .+ · 4 msgs · 1\.0 KB {2}· {2}\S+ #git \S+ #docs$/, desc);
        });

        test('a session without a usable timestamp omits the segment instead of printing garbage', () => {
            const item = new SessionTreeItem(makeSummary({ updatedAt: 'not-a-date', fileSizeBytes: undefined }));

            assert.strictEqual(item.description, 'chatwizard · 4 msgs');
        });

        test('tooltip labels the timestamp as the last turn', () => {
            const summary = makeSummary();
            const text = tooltipText(new SessionTreeItem(summary));

            assert.ok(text.includes(`**Last turn:** ${expectedStamp(summary.updatedAt)}`), text);
        });

        test('tooltip adds how fresh a recent last turn is', () => {
            const fiveMinutesAgo = new Date(Date.now() - 5 * 60_000).toISOString();
            const text = tooltipText(new SessionTreeItem(makeSummary({ updatedAt: fiveMinutesAgo })));

            assert.ok(text.includes(`**Last turn:** ${expectedStamp(fiveMinutesAgo)} · 5 min ago`), text);
        });
    });
});
