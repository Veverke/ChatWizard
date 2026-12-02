/**
 * test/unit/jsonlRead.test.ts
 *
 * The two rules every append-only JSONL transcript parser shares:
 *   - `readJsonlHead()` — a bounded read that only ever returns whole lines.
 *   - `isUnfinishedTailLine()` — the unterminated last line belongs to the
 *     writer, not to the reader; treating it as corruption is what made a
 *     healthy, actively-streamed chat log a parse error on every write.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isUnfinishedTailLine, readJsonlHead } from '../../src/parsers/jsonlRead';

function tmpFile(name: string, content: string): string {
    const dir = path.join(os.tmpdir(), `cw-jsonl-read-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    fs.writeFileSync(file, content, 'utf8');
    return file;
}

suite('jsonlRead — readJsonlHead', () => {
    test('returns whole lines only, dropping the half-written tail', () => {
        const file = tmpFile('events.jsonl', '{"a":1}\n{"b":2}\n{"c":');

        const head = readJsonlHead(file, 64 * 1024);

        assert.strictEqual(head, '{"a":1}\n{"b":2}\n');
    });

    test('stops at the byte budget, on a line boundary', () => {
        const file = tmpFile('events.jsonl', '{"a":1}\n{"b":2}\n{"c":3}\n');

        // Budget cuts inside the second line: only the first one survives.
        const head = readJsonlHead(file, 10);

        assert.strictEqual(head, '{"a":1}\n');
    });

    test('yields nothing when no complete line fits the budget', () => {
        const file = tmpFile('events.jsonl', '{"a":"aaaaaaaaaaaaaaaaaaaa"}\n');

        assert.strictEqual(readJsonlHead(file, 5), '');
    });

    test('an empty file yields an empty string', () => {
        const file = tmpFile('events.jsonl', '');

        assert.strictEqual(readJsonlHead(file, 1024), '');
    });
});

suite('jsonlRead — isUnfinishedTailLine', () => {
    test('true for the last line when the file does not end with a newline', () => {
        const raw = '{"a":1}\n{"b":';
        assert.strictEqual(isUnfinishedTailLine(raw, raw.split('\n'), 1), true);
    });

    test('false when the file ends with a newline — every line is complete', () => {
        const raw = '{"a":1}\n{"b":2}\n';
        assert.strictEqual(isUnfinishedTailLine(raw, raw.split('\n'), 2), false);
    });

    test('false for an earlier unterminated-looking line', () => {
        const raw = '{"a":1}\n{bad}\n{"c":3}';
        assert.strictEqual(isUnfinishedTailLine(raw, raw.split('\n'), 1), false);
    });
});
