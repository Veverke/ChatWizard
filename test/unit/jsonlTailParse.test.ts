/**
 * test/unit/jsonlTailParse.test.ts
 *
 * The append-only continuation rules behind audit HP‑5 (a live JSONL transcript
 * is re-parsed on every debounced append; only the appended bytes actually have
 * to be read):
 *
 *   - `lineBoundaryBytes()` — how much of a read may be anchored, in *bytes*.
 *   - `jsonlTailStateFor()` — the anchor a whole-file parse hands to the next one.
 *   - `readJsonlAppendOnlyTail()` — the appended bytes, or `undefined` whenever
 *     the file could have been truncated/rewritten and a full re-parse is the
 *     only safe answer.
 *
 * The last rule is the one that must never be wrong: a false "append" would
 * silently build a conversation out of a prefix nobody read.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeTempDir } from '../helpers/fsCleanup';
import {
    JSONL_HEAD_FINGERPRINT_BYTES,
    jsonlTailStateFor,
    lineBoundaryBytes,
    readJsonlAppendOnlyTail,
} from '../../src/parsers/jsonlRead';

/** Creates an isolated temp dir (cleaned up by the caller). */
function tmpDir(): string {
    const dir = path.join(os.tmpdir(), `cw-jsonl-tail-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

function write(filePath: string, content: string): void {
    fs.writeFileSync(filePath, content, 'utf8');
}

function append(filePath: string, content: string): void {
    fs.appendFileSync(filePath, content, 'utf8');
}

suite('jsonlRead — lineBoundaryBytes', () => {
    test('counts everything up to and including the last newline', () => {
        assert.strictEqual(lineBoundaryBytes('{"a":1}\n{"b":2}\n'), 16);
    });

    test('excludes a half-written last line', () => {
        assert.strictEqual(lineBoundaryBytes('{"a":1}\n{"b":'), 8);
    });

    test('is 0 when there is no complete line', () => {
        assert.strictEqual(lineBoundaryBytes('{"a":'), 0);
        assert.strictEqual(lineBoundaryBytes(''), 0);
    });

    test('measures bytes, not characters — an accented line still anchors exactly', () => {
        const raw = '{"t":"héllo"}\n{"t":"wörld"}\n';
        const offset = lineBoundaryBytes(raw);

        assert.strictEqual(offset, Buffer.byteLength(raw, 'utf8'));
        assert.notStrictEqual(offset, raw.length);
    });

    test('a multi-byte character right before the newline does not shift the anchor', () => {
        const raw = '{"t":"🎉"}\npartial';
        const offset = lineBoundaryBytes(raw);

        assert.strictEqual(Buffer.from(raw, 'utf8').subarray(0, offset).toString('utf8'), '{"t":"🎉"}\n');
    });
});

suite('jsonlRead — anchor + append-only tail', () => {
    let dir: string;

    setup(() => { dir = tmpDir(); });
    teardown(() => { removeTempDir(dir); });

    test('reads only the bytes appended after the anchor', () => {
        const file = path.join(dir, 'session.jsonl');
        write(file, '{"n":1}\n');
        const anchor = jsonlTailStateFor(file, lineBoundaryBytes('{"n":1}\n'));
        assert.ok(anchor);

        append(file, '{"n":2}\n');
        const tail = readJsonlAppendOnlyTail(file, anchor!);

        assert.ok(tail);
        assert.strictEqual(tail!.raw, '{"n":2}\n');
    });

    test('the returned state continues the chain (three appends, three tails)', () => {
        const file = path.join(dir, 'session.jsonl');
        write(file, '{"n":1}\n');
        let state = jsonlTailStateFor(file, lineBoundaryBytes('{"n":1}\n'));
        assert.ok(state);

        const seen: string[] = [];
        for (const line of ['{"n":2}\n', '{"n":3}\n', '{"n":4}\n']) {
            append(file, line);
            const tail = readJsonlAppendOnlyTail(file, state!);
            assert.ok(tail, `append of ${line.trim()} must be readable as a tail`);
            seen.push(tail!.raw);
            state = tail!.state;
        }

        assert.deepStrictEqual(seen, ['{"n":2}\n', '{"n":3}\n', '{"n":4}\n']);
        // The final anchor covers the whole file.
        assert.strictEqual(state!.offset, Buffer.byteLength('{"n":1}\n{"n":2}\n{"n":3}\n{"n":4}\n'));
    });

    test('no new bytes → empty tail, anchor unchanged', () => {
        const file = path.join(dir, 'session.jsonl');
        write(file, '{"n":1}\n');
        const anchor = jsonlTailStateFor(file, lineBoundaryBytes('{"n":1}\n'))!;

        const tail = readJsonlAppendOnlyTail(file, anchor);

        assert.ok(tail);
        assert.strictEqual(tail!.raw, '');
        assert.strictEqual(tail!.state.offset, anchor.offset);
    });

    test('a half-written last line is returned but NOT consumed by the anchor', () => {
        const file = path.join(dir, 'session.jsonl');
        write(file, '{"n":1}\n');
        const anchor = jsonlTailStateFor(file, lineBoundaryBytes('{"n":1}\n'))!;

        append(file, '{"n":2}\n{"n":3":');
        const first = readJsonlAppendOnlyTail(file, anchor);
        assert.ok(first);
        // The partial line is handed to the parser (which knows it may be incomplete)…
        assert.strictEqual(first!.raw, '{"n":2}\n{"n":3":');
        // …but the anchor stays before it, so the completed line is read next time.
        assert.strictEqual(first!.state.offset, Buffer.byteLength('{"n":1}\n{"n":2}\n'));

        append(file, '4}\n');
        const second = readJsonlAppendOnlyTail(file, first!.state);
        assert.ok(second);
        assert.strictEqual(second!.raw, '{"n":3":4}\n');
    });

    test('refuses a truncated file', () => {
        const file = path.join(dir, 'session.jsonl');
        write(file, '{"n":1}\n{"n":2}\n');
        const anchor = jsonlTailStateFor(file, lineBoundaryBytes('{"n":1}\n{"n":2}\n'))!;

        write(file, '{"n":1}\n');

        assert.strictEqual(readJsonlAppendOnlyTail(file, anchor), undefined);
    });

    test('refuses a file rewritten in place (head changed, file longer)', () => {
        const file = path.join(dir, 'session.jsonl');
        write(file, '{"n":1}\n');
        const anchor = jsonlTailStateFor(file, lineBoundaryBytes('{"n":1}\n'))!;

        write(file, '{"n":9}\n{"n":10}\n');

        assert.strictEqual(readJsonlAppendOnlyTail(file, anchor), undefined);
    });

    test('refuses a file whose anchor no longer sits on a line boundary', () => {
        const file = path.join(dir, 'session.jsonl');
        // A transcript longer than the fingerprint window, so only rule 2 can see
        // the rewrite that keeps the first 4 KB identical.
        const long = '{"pad":"' + 'x'.repeat(JSONL_HEAD_FINGERPRINT_BYTES * 2) + '"}\n';
        write(file, long + '{"n":1}\n');
        const anchor = jsonlTailStateFor(file, lineBoundaryBytes(long + '{"n":1}\n'))!;
        assert.strictEqual(anchor.headBytes, JSONL_HEAD_FINGERPRINT_BYTES);

        // Same head, but the byte the anchor points just past is now a 'Z'.
        write(file, long.slice(0, -1) + 'Z' + 'x\n');

        assert.strictEqual(readJsonlAppendOnlyTail(file, anchor), undefined);
    });

    test('refuses a file that no longer exists', () => {
        const file = path.join(dir, 'session.jsonl');
        write(file, '{"n":1}\n');
        const anchor = jsonlTailStateFor(file, lineBoundaryBytes('{"n":1}\n'))!;

        fs.rmSync(file);

        assert.strictEqual(readJsonlAppendOnlyTail(file, anchor), undefined);
    });

    test('refuses an anchor built from content with no complete line', () => {
        const file = path.join(dir, 'session.jsonl');
        write(file, '{"n":1');

        assert.strictEqual(jsonlTailStateFor(file, lineBoundaryBytes('{"n":1')), undefined);
        // offset 0 is never a usable anchor, whatever the caller passes.
        assert.strictEqual(readJsonlAppendOnlyTail(file, { offset: 0, headBytes: 0, headHash: 0 }), undefined);
    });

    test('a transcript that grows past the fingerprint window keeps verifying', () => {
        const file = path.join(dir, 'session.jsonl');
        // Start small: the anchor hashes the whole file, not the 4 KB window.
        write(file, '{"n":1}\n');
        const small = jsonlTailStateFor(file, lineBoundaryBytes('{"n":1}\n'))!;
        assert.ok(small.headBytes < JSONL_HEAD_FINGERPRINT_BYTES);

        append(file, `{"pad":"${'y'.repeat(JSONL_HEAD_FINGERPRINT_BYTES)}"}\n`);
        const grown = readJsonlAppendOnlyTail(file, small);
        assert.ok(grown, 'a file that crosses the window must still be readable as a tail');
        // The new anchor hashes the full window…
        assert.strictEqual(grown!.state.headBytes, JSONL_HEAD_FINGERPRINT_BYTES);

        // …and still accepts a further append.
        append(file, '{"n":2}\n');
        const next = readJsonlAppendOnlyTail(file, grown!.state);
        assert.strictEqual(next?.raw, '{"n":2}\n');
    });

    test('jsonlTailStateFor is deterministic for the same file', () => {
        const file = path.join(dir, 'session.jsonl');
        const content = '{"n":1}\n{"n":2}\n';
        write(file, content);

        const a = jsonlTailStateFor(file, lineBoundaryBytes(content))!;
        const b = jsonlTailStateFor(file, lineBoundaryBytes(content))!;

        assert.deepStrictEqual(a, b);
    });
});
