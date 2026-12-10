/**
 * test/unit/parseProblems.test.ts
 *
 * Guards the wording of the two non-fatal parse outcomes, because the defect
 * this covers was *only* a wording defect:
 *
 *     [warn] Copilot agent session parse errors in …: events.jsonl exceeds 50 MB …
 *
 * said "errors" for a transcript that parsed perfectly — the rest was simply
 * never read — and left "is this a failure?" with two answers, because the
 * level said warning and the text said error.
 *
 * So: a capped transcript and a damaged one are different lines now, only the
 * capped one is "capped", only the damaged one is "parse errors", and the
 * damaged one states that it is non-fatal (which is what a `[warn]` level is
 * claiming, and what the ⚠ badge in the Sessions view means).
 */

import * as assert from 'assert';
import {
    describeTruncation,
    formatByteSize,
    parseProblemLogLines,
} from '../../src/logs/parseProblems';
import type { SessionTruncation } from '../../src/types/index';

const BYTES_CAP: SessionTruncation = { limit: 'bytes', kept: 50 * 1024 * 1024, totalBytes: 173_510_741 };
const EVENTS_CAP: SessionTruncation = { limit: 'events', kept: 50_000, totalBytes: 3 * 1024 * 1024 };

const WHERE = 'C:\\Users\\me\\.copilot\\session-state\\0d550a99-3210-43b0-9299-83dbdf1c32db';

suite('parse problems — the one vocabulary for non-fatal parse outcomes', () => {
    suite('formatByteSize', () => {
        test('bytes read as whole numbers, larger sizes keep one decimal', () => {
            assert.strictEqual(formatByteSize(512), '512 bytes');
            assert.strictEqual(formatByteSize(1536), '1.5 KB');
            assert.strictEqual(formatByteSize(50 * 1024 * 1024), '50.0 MB');
            assert.strictEqual(formatByteSize(173_510_741), '165.5 MB');
        });

        test('a nonsensical size is still printable', () => {
            assert.strictEqual(formatByteSize(Number.NaN), 'NaN bytes');
            assert.strictEqual(formatByteSize(-1), '-1 bytes');
        });
    });

    suite('describeTruncation', () => {
        test('a byte cap names the file, its size and what was read', () => {
            const text = describeTruncation('events.jsonl', BYTES_CAP);
            assert.match(text, /events\.jsonl is 165\.5 MB/);
            assert.match(text, /only the first 50\.0 MB were read/);
            assert.match(text, /later turns are missing/);
        });

        test('an event cap names the budget instead of a size', () => {
            const text = describeTruncation('events.jsonl', EVENTS_CAP);
            assert.match(text, /holds more than 50 000 events/);
            assert.match(text, /only the first 50 000 were replayed/);
            assert.match(text, /later turns are missing/);
        });

        test('a missing file name still produces a usable sentence', () => {
            assert.match(describeTruncation('', BYTES_CAP), /^the transcript is /);
        });

        test('a transcript nobody read says so, instead of "the first 0 bytes"', () => {
            // Cline's JSON transcripts cannot be read from a prefix, so the
            // parser skips the file outright. "only the first 0 bytes were read"
            // would read like a bug in the sentence, not like a cap.
            const text = describeTruncation('', {
                limit: 'bytes',
                kept: 0,
                totalBytes: 61 * 1024 * 1024,
                fileName: '1796234813843_ip7vz.messages.json',
            });
            assert.match(text, /^1796234813843_ip7vz\.messages\.json is 61\.0 MB/);
            assert.match(text, /none of it was read/);
            assert.ok(!/first 0 bytes/.test(text));
        });

        test('the cap names its own file when the session path is a directory', () => {
            // A Cline session's `filePath` is the session *directory*; the cap
            // has to name `<id>.messages.json` or every surface would describe
            // the folder as megabytes of transcript.
            const text = describeTruncation('1796234813843_ip7vz', {
                limit: 'bytes',
                kept: 50 * 1024 * 1024,
                totalBytes: 61 * 1024 * 1024,
                fileName: '1796234813843_ip7vz.messages.json',
            });
            assert.match(text, /^1796234813843_ip7vz\.messages\.json is 61\.0 MB/);
        });
    });

    suite('parseProblemLogLines', () => {
        test('a capped transcript is a warning about a cap, never about errors', () => {
            const lines = parseProblemLogLines({
                source: 'Copilot agent',
                where: WHERE,
                errors: [],
                truncation: { fileName: 'events.jsonl', truncation: BYTES_CAP },
            });

            assert.strictEqual(lines.length, 1, 'no second, error-shaped line');
            const [line] = lines;
            assert.ok(line.startsWith('[warn] Copilot agent session capped in '), line);
            assert.ok(!/parse errors/i.test(line), `a cap must not claim parse errors: ${line}`);
            // The reader, the tree badge and this line must agree on the remedy.
            assert.match(line, /flagged ✂ in Sessions/);
            assert.match(line, /Load all messages/);
            assert.match(line, /later turns are missing/);
        });

        test('a damaged line is a non-fatal parse error and says so', () => {
            const lines = parseProblemLogLines({
                source: 'Copilot agent',
                where: WHERE,
                errors: ['Line 12: invalid JSON'],
            });

            assert.strictEqual(lines.length, 1);
            const [line] = lines;
            assert.ok(line.startsWith('[warn] Copilot agent parse errors in '), line);
            assert.match(line, /non-fatal, the chat is still indexed and flagged ⚠ in Sessions/);
            assert.match(line, /Line 12: invalid JSON/);
            assert.ok(!/capped/i.test(line), `an error must not claim a cap: ${line}`);
        });

        test('a fatal problem does not promise the chat is indexed', () => {
            const [line] = parseProblemLogLines({
                source: 'Copilot agent',
                where: WHERE,
                errors: ['Failed to read events.jsonl: ENOENT'],
                fatal: true,
            });

            assert.match(line, /the session could not be indexed/);
            assert.ok(!/non-fatal/.test(line), line);
        });

        test('a chat that is both capped and damaged gets both lines, once each', () => {
            const lines = parseProblemLogLines({
                source: 'Copilot agent',
                where: WHERE,
                errors: ['Line 3: invalid JSON'],
                truncation: { fileName: 'events.jsonl', truncation: EVENTS_CAP },
            });

            assert.strictEqual(lines.length, 2);
            assert.ok(lines[0].includes('session capped in'), lines[0]);
            assert.ok(lines[1].includes('parse errors in'), lines[1]);
        });

        test('a clean parse writes nothing at all', () => {
            assert.deepStrictEqual(
                parseProblemLogLines({ source: 'Copilot agent', where: WHERE, errors: [] }),
                []
            );
        });
    });
});
