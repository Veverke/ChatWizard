/**
 * test/unit/sessionRecency.test.ts
 *
 * **"When was this chat last active?" — one answer for every surface** (issue
 * #112: "Chat with recent activity do not sort first in Date group view").
 *
 * The date sort used to compare `updatedAt` as a raw string and ignored
 * `createdAt` entirely, so:
 *  - a stamp carrying a timezone offset could sort *before* a UTC stamp that was
 *    chronologically later;
 *  - two chats sharing a last-turn stamp (seconds resolution, a `new Date(0)`
 *    fallback, a restored batch) kept whatever order the index handed over, so a
 *    chat used a minute ago could sit below an older one;
 *  - an unparsable stamp fell into a date bucket literally labelled
 *    `undefined NaN`.
 *
 * These tests pin the shared rule: activity = `updatedAt` (falling back to
 * `createdAt` only when that stamp is missing/unparsable), order = activity
 * descending, tie = newer `createdAt`, then id.
 */

import * as assert from 'assert';
import {
    compareSessionRecency,
    parseSessionTime,
    sessionActivityIso,
    sessionActivityTime,
    sessionCreatedTime,
} from '../../src/utils/sessionRecency';

interface Recency {
    id: string;
    createdAt: string;
    updatedAt: string;
}

function recency(id: string, createdAt: string, updatedAt: string): Recency {
    return { id, createdAt, updatedAt };
}

/** Ids in the order the comparator draws them (newest activity first). */
function orderOf(...items: Recency[]): string[] {
    return [...items].sort(compareSessionRecency).map(s => s.id);
}

suite('sessionRecency — one definition of "last activity"', () => {
    suite('parseSessionTime', () => {
        test('parses the ISO shapes the parsers emit', () => {
            assert.strictEqual(parseSessionTime('2026-12-22T10:00:00.000Z'), Date.UTC(2026, 11, 22, 10));
            assert.strictEqual(parseSessionTime('2026-12-22T10:00:00Z'), Date.UTC(2026, 11, 22, 10));
            assert.strictEqual(parseSessionTime('2026-12-22T12:00:00+02:00'), Date.UTC(2026, 11, 22, 10));
        });

        test('returns undefined for missing and unparsable values', () => {
            assert.strictEqual(parseSessionTime(undefined), undefined);
            assert.strictEqual(parseSessionTime(''), undefined);
            assert.strictEqual(parseSessionTime('not a date'), undefined);
        });
    });

    suite('sessionActivityTime / sessionActivityIso', () => {
        test('activity is updatedAt when it is the later stamp', () => {
            const s = recency('a', '2026-12-01T09:00:00.000Z', '2026-12-20T18:30:00.000Z');
            assert.strictEqual(sessionActivityTime(s), Date.UTC(2026, 11, 20, 18, 30));
            assert.strictEqual(sessionActivityIso(s), '2026-12-20T18:30:00.000Z');
        });

        test('a creation stamp is only a fallback, never a competitor', () => {
            // Several parsers write `new Date()` as a creation fallback (the
            // moment the chat was indexed). Taking the later of the two would
            // make this old chat look like it was used just now.
            const staleActivity = recency('a', '2026-12-20T18:30:00.000Z', '2026-08-01T09:00:00.000Z');
            assert.strictEqual(sessionActivityTime(staleActivity), Date.UTC(2026, 7, 1, 9));
            assert.strictEqual(sessionActivityIso(staleActivity), '2026-08-01T09:00:00.000Z');
        });

        test('an unusable updatedAt falls back to createdAt instead of NaN', () => {
            const broken = recency('a', '2026-12-20T18:30:00.000Z', '');
            assert.strictEqual(sessionActivityTime(broken), Date.UTC(2026, 11, 20, 18, 30));
            assert.strictEqual(sessionActivityIso(broken), '2026-12-20T18:30:00.000Z');
        });

        test('both stamps unusable reads as the oldest possible', () => {
            const broken = recency('a', '', 'not a date');
            assert.strictEqual(sessionActivityTime(broken), 0);
            assert.strictEqual(sessionCreatedTime(broken), 0);
            assert.strictEqual(sessionActivityIso(broken), 'not a date');
        });
    });

    suite('compareSessionRecency', () => {
        test('orders by activity, newest first', () => {
            const older = recency('older', '2026-12-01T09:00:00.000Z', '2026-12-02T09:00:00.000Z');
            const newer = recency('newer', '2026-12-01T09:00:00.000Z', '2026-12-21T09:00:00.000Z');

            assert.deepStrictEqual(orderOf(older, newer), ['newer', 'older']);
        });

        test('a chat active today sorts first even when it was created months ago', () => {
            const resumed = recency('resumed', '2026-08-01T09:00:00.000Z', '2026-12-22T09:00:00.000Z');
            const brandNew = recency('brand-new', '2026-12-20T09:00:00.000Z', '2026-12-20T09:00:00.000Z');

            assert.deepStrictEqual(orderOf(brandNew, resumed), ['resumed', 'brand-new']);
        });

        test('equal activity falls back to the newer creation date', () => {
            const createdEarlier = recency('created-earlier', '2026-12-20T09:00:00.000Z', '2026-12-22T09:00:00.000Z');
            const createdLater = recency('created-later', '2026-12-22T08:00:00.000Z', '2026-12-22T09:00:00.000Z');

            assert.deepStrictEqual(orderOf(createdEarlier, createdLater), ['created-later', 'created-earlier'],
                'same last turn: the chat that was started later is the more recent one');
        });

        test('an exact tie is broken by id, so the order is stable across refreshes', () => {
            const a = recency('b-session', '2026-12-22T09:00:00.000Z', '2026-12-22T09:00:00.000Z');
            const b = recency('a-session', '2026-12-22T09:00:00.000Z', '2026-12-22T09:00:00.000Z');

            assert.deepStrictEqual(orderOf(a, b), ['a-session', 'b-session']);
            assert.deepStrictEqual(orderOf(b, a), ['a-session', 'b-session'],
                'the order must not depend on insertion order');
        });

        test('compares instants, not strings: an offset stamp is placed by its UTC time', () => {
            // 11:00+02:00 IS 09:00Z, i.e. *earlier* than 10:00Z — although the raw
            // strings say the opposite ("…11:00:00+02:00" > "…10:00:00.000Z").
            const offset = recency('offset', '2026-12-22T00:00:00.000Z', '2026-12-22T11:00:00+02:00');
            const utc = recency('utc', '2026-12-22T00:00:00.000Z', '2026-12-22T10:00:00.000Z');

            assert.deepStrictEqual(orderOf(offset, utc), ['utc', 'offset']);
        });
    });
});
