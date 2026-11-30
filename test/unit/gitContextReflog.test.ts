/**
 * test/unit/gitContextReflog.test.ts
 *
 * Branch attribution for chats that carry **no** branch of their own (Cline,
 * Roo, Claude, …): the branch is reconstructed from the repository's HEAD
 * reflog at the moment the chat last ran, instead of guessing today's HEAD.
 *
 * `parseReflogCheckouts` / `resolveBranchAtTime` are pure so the timeline logic
 * is tested without spawning git.
 */

import * as assert from 'assert';
import { parseReflogCheckouts, resolveBranchAtTime } from '../../src/utils/gitContextReader';

const SEP = '\u001f';

/** Epoch seconds for an ISO instant — what `git reflog --date=unix` prints. */
function unix(iso: string): number {
    return Math.floor(Date.parse(iso) / 1000);
}

/** One `git reflog --date=unix --format=%gd%x1f%gs` line. */
function line(iso: string, subject: string): string {
    return `HEAD@{${unix(iso)}}${SEP}${subject}`;
}

/** Newest-first, exactly as git prints it. */
const REFLOG = [
    line('2026-11-30T15:16:37Z', 'commit: export at folder level + bugs'),
    line('2026-11-30T13:08:17Z', 'checkout: moving from filter-by-folder to export-at-folder-level'),
    line('2026-11-30T12:01:07Z', 'commit: reveal in explore + metadata header'),
    line('2026-11-30T10:44:36Z', 'commit: filter by folder'),
    line('2026-11-30T07:42:36Z', 'checkout: moving from master to filter-by-folder'),
    line('2026-11-29T22:09:54Z', 'checkout: moving from telemetry-sdk to master'),
    line('2026-11-28T23:44:02Z', 'commit: remove one-timer scripts'),
    line('2026-11-28T23:43:38Z', 'checkout: moving from master to telemetry-sdk'),
].join('\n');

suite('git branch history — parseReflogCheckouts', () => {

    test('keeps only the checkouts, oldest first', () => {
        const entries = parseReflogCheckouts(REFLOG);

        assert.deepStrictEqual(
            entries.filter(e => e.branch).map(e => e.branch),
            ['telemetry-sdk', 'master', 'filter-by-folder', 'export-at-folder-level'],
            'commit entries do not move HEAD to another branch',
        );
        const times = entries.map(e => e.timestampMs);
        assert.deepStrictEqual(times, [...times].sort((a, b) => a - b), 'chronological order');
    });

    test('a commit entry carries no branch', () => {
        const entries = parseReflogCheckouts(REFLOG);
        const commit = entries.find(e => e.timestampMs === unix('2026-11-28T23:44:02Z') * 1000);

        assert.ok(commit);
        assert.strictEqual(commit?.branch, undefined);
    });

    test('survives CRLF line endings and junk lines', () => {
        const output = `${REFLOG.replace(/\n/g, '\r\n')}\r\nnot a reflog line\r\n`;

        assert.strictEqual(parseReflogCheckouts(output).length, 8);
        assert.deepStrictEqual(parseReflogCheckouts(''), []);
    });

    test('handles branch names with slashes', () => {
        const output = line('2026-11-01T10:00:00Z', 'checkout: moving from main to feature/xlr-51005');

        assert.deepStrictEqual(parseReflogCheckouts(output).map(e => e.branch), ['feature/xlr-51005']);
    });
});

suite('git branch history — resolveBranchAtTime', () => {

    test('a chat from the middle of a branch shows that branch, not today\'s HEAD', () => {
        assert.strictEqual(
            resolveBranchAtTime(REFLOG, '2026-11-30T14:00:00Z'),
            'export-at-folder-level',
        );
        assert.strictEqual(
            resolveBranchAtTime(REFLOG, '2026-11-30T09:00:00Z'),
            'filter-by-folder',
            'before the checkout to export-at-folder-level',
        );
        assert.strictEqual(
            resolveBranchAtTime(REFLOG, '2026-11-29T23:00:00Z'),
            'master',
        );
        assert.strictEqual(
            resolveBranchAtTime(REFLOG, '2026-11-28T23:44:02Z'),
            'telemetry-sdk',
        );
    });

    test('returns undefined before the first checkout the reflog knows', () => {
        assert.strictEqual(resolveBranchAtTime(REFLOG, '2026-01-01T00:00:00Z'), undefined);
    });

    test('returns undefined for a missing or unparseable timestamp', () => {
        assert.strictEqual(resolveBranchAtTime(REFLOG, undefined), undefined);
        assert.strictEqual(resolveBranchAtTime(REFLOG, 'not-a-date'), undefined);
        assert.strictEqual(resolveBranchAtTime(REFLOG, ''), undefined);
    });

    test('an empty reflog (fresh clone) yields no branch', () => {
        assert.strictEqual(resolveBranchAtTime('', '2026-11-30T14:00:00Z'), undefined);
    });
});
