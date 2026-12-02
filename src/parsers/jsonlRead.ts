/**
 * src/parsers/jsonlRead.ts
 *
 * The two rules every append-only transcript parser needs (Claude Code
 * `*.jsonl`, legacy Copilot `chatSessions/*.jsonl`, Copilot agent-host
 * `events.jsonl`) but that each of them used to re-invent:
 *
 *   `readJsonlHead()`        read at most N bytes, keeping whole lines only.
 *   `isUnfinishedTailLine()` recognise the line a writer is still appending.
 *
 * WHY the tail rule matters: a JSONL transcript is parsed *live* — every
 * 500 ms debounce after a file change, i.e. while the agent is still writing.
 * The last line is then frequently half-written, so `JSON.parse` fails on it.
 * Reporting that as a parse error turns a healthy chat into a chat that logs
 * `Line N: invalid JSON` on every write, and (now that parsers attach their
 * errors to the session) into a permanent ⚠ badge on a transcript that is
 * perfectly fine one second later. A line that *is* terminated by a newline
 * and still does not parse is genuine corruption and is reported as before.
 */

import * as fs from 'fs';

/** 0x0A — the only line separator a JSONL writer emits. */
const LF = 0x0A;

/**
 * Reads at most `maxBytes` from the start of `filePath` and returns whole
 * lines only — a trailing half-written line is dropped.
 *
 * Used when a transcript outgrows the parse budget: a long Copilot agent
 * session logs every tool call, so `events.jsonl` can reach tens of MB.
 * Truncating at a line boundary keeps the *head* of the conversation readable,
 * which lets the caller keep the chat in the index and say "later turns are
 * omitted" instead of dropping the chat entirely (a dropped chat is invisible
 * in the Sessions view — the only trace is a warning in the output channel).
 *
 * @param filePath Absolute path of the transcript.
 * @param maxBytes Byte budget for the read.
 */
export function readJsonlHead(filePath: string, maxBytes: number): string {
    let fd: number | undefined;
    try {
        fd = fs.openSync(filePath, 'r');
        const buffer = Buffer.alloc(maxBytes);
        const read = fs.readSync(fd, buffer, 0, maxBytes, 0);
        const head = buffer.subarray(0, read);
        const lastBreak = head.lastIndexOf(LF);
        // No newline at all within the budget → the first line alone is bigger
        // than the budget; there is no complete line to return.
        return head.subarray(0, lastBreak < 0 ? 0 : lastBreak + 1).toString('utf8');
    } finally {
        if (fd !== undefined) {
            try { fs.closeSync(fd); } catch { /* ignore a failed close */ }
        }
    }
}

/**
 * True when `lineIndex` is the file's last line **and** the file does not end
 * with a newline — i.e. the writer is still appending that line.
 *
 * Such a line is not a parse failure: it completes on the next write and the
 * live re-parse picks it up. Anything else (a terminated line, or any earlier
 * line) that fails to parse is reported by the caller as before.
 *
 * @param raw       The whole file content the `lines` were split from.
 * @param lines     `raw.split('\n')`.
 * @param lineIndex Zero-based index of the line that failed to parse.
 */
export function isUnfinishedTailLine(
    raw: string,
    lines: readonly string[],
    lineIndex: number
): boolean {
    return lineIndex === lines.length - 1 && !raw.endsWith('\n');
}
