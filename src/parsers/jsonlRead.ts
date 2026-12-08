/**
 * src/parsers/jsonlRead.ts
 *
 * The rules every append-only transcript parser needs (Claude Code
 * `*.jsonl`, legacy Copilot `chatSessions/*.jsonl`, Copilot agent-host
 * `events.jsonl`) but that each of them used to re-invent:
 *
 *   `readJsonlHead()`        read at most N bytes, keeping whole lines only.
 *   `isUnfinishedTailLine()` recognise the line a writer is still appending.
 *
 * and, for continuing a transcript that only ever grows (audit HP‑5):
 *
 *   `lineBoundaryBytes()`          how much of a read ends on a line boundary.
 *   `jsonlTailStateFor()`          anchor a whole-file parse, for a later tail read.
 *   `readJsonlAppendOnlyTail()`    read just the bytes appended since that anchor,
 *                                  or refuse (→ full re-parse) when the file was
 *                                  truncated or rewritten in place.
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

// ── Append-only continuation (audit HP‑5) ────────────────────────────────────
//
// A live chat *appends* to its transcript on every turn. Re-reading and
// re-parsing the whole file each time is what made the extension slower the
// longer a chat ran, so an append-only source can instead remember the byte
// offset it consumed and read only what came after it.
//
// That is only sound while the file really is the same file, unchanged, with
// more bytes on the end. Two cheap checks prove it, and both are done in the
// same single `open` a parse already pays for:
//
//   1. The **head fingerprint** — an FNV‑1a hash of the first 4 KB — must match.
//      A transcript truncated or rewritten in place (`/compact` rewriting a log,
//      an editor saving a hand-edited file, a copy over the original) changes the
//      head, so the caller falls back to a full re-parse.
//   2. The byte **before** the offset must be `\n`. Every append starts with the
//      line terminator that ended the previous one, so an offset that no longer
//      sits on a boundary means the content moved under us.
//
// If either check fails — or the file is shorter than the anchor — the answer is
// "no tail"; nothing is ever parsed from a prefix the caller did not read.

/** Bytes of a transcript head hashed as the "this prefix was not rewritten" proof. */
export const JSONL_HEAD_FINGERPRINT_BYTES = 4096;

/** `\n` — the only line separator a JSONL writer emits. */
const LF_STRING = '\n';

/** Where a transcript parse stopped, plus the proof needed to continue from there. */
export interface JsonlTailState {
    /**
     * Byte offset the previous parse consumed up to (exclusive). Always a line
     * boundary: a half-written last line is left for the next read.
     */
    offset: number;
    /** Bytes of the file head hashed as the fingerprint (`0` = nothing hashed). */
    headBytes: number;
    /** FNV‑1a hash of those `headBytes` bytes. */
    headHash: number;
}

/** The bytes appended since a `JsonlTailState`, together with the state that follows them. */
export interface JsonlTailRead {
    /**
     * The transcript bytes after the anchor. Whole lines only — a half-written
     * last line is *returned* (the parser tolerates it via
     * `isUnfinishedTailLine`) but `state.offset` stays before it, so the next
     * read sees the completed line.
     */
    raw: string;
    /** Anchor describing the file as it was read — hand it to the next parse. */
    state: JsonlTailState;
}

/**
 * Byte length of the longest prefix of `raw` that ends on a line boundary.
 *
 * Returns `0` for content with no complete line, which is the "cannot anchor
 * anything yet" answer: the next parse must read the file from the start.
 *
 * Measured in **bytes**, not characters, because the offset is a file position:
 * a transcript full of emoji/accents would otherwise drift by one byte per
 * multi-byte character and the next read would start mid-line.
 *
 * @param raw File content (or a tail of it) as decoded text.
 */
export function lineBoundaryBytes(raw: string): number {
    const lastBreak = raw.lastIndexOf(LF_STRING);
    if (lastBreak < 0) { return 0; }
    const trailing = raw.slice(lastBreak + 1);
    return Buffer.byteLength(raw, 'utf8') - Buffer.byteLength(trailing, 'utf8');
}

/** FNV‑1a (32-bit) over a byte range. Cheap, allocation-free and stable. */
function hashBytes(buffer: Buffer, length: number = buffer.length): number {
    let hash = 0x811c9dc5;
    for (let i = 0; i < length; i++) {
        hash ^= buffer[i];
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash >>> 0;
}

/** Reads the first `headBytes` bytes of an open file into a buffer. */
function readHead(fd: number, headBytes: number): Buffer | undefined {
    if (headBytes <= 0) { return undefined; }
    const head = Buffer.alloc(headBytes);
    try {
        const read = fs.readSync(fd, head, 0, headBytes, 0);
        return read === headBytes ? head : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Builds the anchor for a **whole-file** parse of `filePath` that consumed
 * `offset` bytes.
 *
 * Returns `undefined` when there is nothing to anchor on (no complete line yet)
 * or when the head cannot be read — the caller then simply has no tail state,
 * and the next parse of that file is a normal full parse.
 *
 * @param filePath Absolute path of the transcript.
 * @param offset   Byte offset the parse consumed (see `lineBoundaryBytes()`).
 */
export function jsonlTailStateFor(filePath: string, offset: number): JsonlTailState | undefined {
    if (offset <= 0) { return undefined; }

    let fd: number | undefined;
    try {
        fd = fs.openSync(filePath, 'r');
        const headBytes = Math.min(JSONL_HEAD_FINGERPRINT_BYTES, offset);
        const head = readHead(fd, headBytes);
        if (!head) { return undefined; }
        return { offset, headBytes, headHash: hashBytes(head, headBytes) };
    } catch {
        return undefined;
    } finally {
        if (fd !== undefined) {
            try { fs.closeSync(fd); } catch { /* ignore a failed close */ }
        }
    }
}

/**
 * Reads every byte appended after `state.offset`, or `undefined` when the file
 * is no longer an append-only continuation of that state (truncated, rewritten
 * in place, moved off a line boundary, or unreadable).
 *
 * `undefined` is never an error: the caller re-parses the file from the start,
 * which is exactly what it did before this optimisation existed.
 *
 * @param filePath Absolute path of the transcript.
 * @param state    Anchor returned by the previous parse (`jsonlTailStateFor()` or
 *                 the `state` of an earlier `readJsonlAppendOnlyTail()`).
 */
export function readJsonlAppendOnlyTail(
    filePath: string,
    state: JsonlTailState
): JsonlTailRead | undefined {
    if (state.offset <= 0) { return undefined; }

    let fd: number | undefined;
    try {
        fd = fs.openSync(filePath, 'r');
        const size = fs.fstatSync(fd).size;
        // Truncated (or replaced by a shorter file) → the anchor no longer describes it.
        if (size < state.offset) { return undefined; }

        // 1. The prefix must be byte-identical.
        if (state.headBytes > 0) {
            const head = readHead(fd, state.headBytes);
            if (!head || hashBytes(head, state.headBytes) !== state.headHash) { return undefined; }
        }

        // 2. The anchor must still sit on a line boundary.
        const boundary = Buffer.alloc(1);
        if (fs.readSync(fd, boundary, 0, 1, state.offset - 1) !== 1 || boundary[0] !== LF) {
            return undefined;
        }

        // 3. Read the appended bytes.
        const length = size - state.offset;
        const buffer = Buffer.alloc(length);
        let read = 0;
        while (read < length) {
            const chunk = fs.readSync(fd, buffer, read, length - read, state.offset + read);
            if (chunk <= 0) { break; }
            read += chunk;
        }
        const raw = buffer.subarray(0, read).toString('utf8');

        // Only whole lines are consumed. A half-written last line is handed to the
        // parser (which knows it is allowed to be incomplete) but stays *after* the
        // new offset, so the next change re-reads it once it is complete.
        const consumed = state.offset + lineBoundaryBytes(raw);
        if (consumed <= 0) { return undefined; }

        // Re-hash the head only when the fingerprint window grew (a transcript that
        // has just passed 4 KB); otherwise the proof we verified above still holds.
        const headBytes = Math.min(JSONL_HEAD_FINGERPRINT_BYTES, consumed);
        let headHash = state.headHash;
        if (headBytes !== state.headBytes) {
            const head = readHead(fd, headBytes);
            if (!head) { return undefined; }
            headHash = hashBytes(head, headBytes);
        }

        return { raw, state: { offset: consumed, headBytes, headHash } };
    } catch {
        return undefined;
    } finally {
        if (fd !== undefined) {
            try { fs.closeSync(fd); } catch { /* ignore a failed close */ }
        }
    }
}
