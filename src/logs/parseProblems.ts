/**
 * src/logs/parseProblems.ts
 *
 * The one place that decides **how a non-fatal parse problem is described** —
 * in the *Chat Wizard* output channel, on the Sessions tree and in the reader.
 *
 * Why this exists: the channel used to answer a capped Copilot agent session
 * with
 *
 *     [warn] Copilot agent session parse errors in …: events.jsonl exceeds 50 MB …
 *
 * which is wrong twice over. Nothing was mis-parsed — the remaining bytes were
 * never read — and the line is a `[warn]` while its text says "errors", so
 * "is this a failure?" has two contradictory answers. A *capped* transcript and
 * a *damaged* transcript are different states with different remedies, so they
 * now get different lines, and a capped one is a first-class session fact
 * (`Session.truncated`) instead of a string in `parseErrors`.
 *
 * The `[warn]` level stays for both: neither stops the chat from being indexed,
 * and both are things the user is expected to notice (⚠ / ✂ in Sessions). The
 * level is about *urgency*, the wording is about *what happened* — the two now
 * agree.
 */

import { SessionTruncation } from '../types/index';

/** `1.5 KB` / `48.0 MB` / `1.2 GB` — the size spelling used by every message here. */
export function formatByteSize(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes < 0) { return `${bytes} bytes`; }
    const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    // Whole bytes read better without a decimal point ("512 bytes", not "512.0").
    return unit === 0 ? `${value} bytes` : `${value.toFixed(1)} ${units[unit]}`;
}

/** Thousands separators, so `50000` reads as `50 000` in a log line. */
function formatCount(value: number): string {
    return value.toLocaleString('en-US').replace(/,/g, ' ');
}

/**
 * One sentence describing a capped transcript, used verbatim by the log, the
 * Sessions tooltip and the reader banner.
 *
 * @param fileName  Transcript file name (`events.jsonl`), when known.
 * @param truncation What the parser recorded on the session.
 */
export function describeTruncation(fileName: string, truncation: SessionTruncation): string {
    const what = truncation.fileName || fileName || 'the transcript';
    if (truncation.limit === 'bytes') {
        const total = truncation.totalBytes !== undefined
            ? formatByteSize(truncation.totalBytes)
            : 'a larger size';
        // `kept === 0` is a file the parser refused to open at all (the JSON
        // shapes a Cline session uses cannot be read from a prefix) — saying
        // "only the first 0 bytes were read" would read like a bug.
        if (truncation.kept <= 0) {
            return `${what} is ${total} — over the parser's read budget, so none of it was read`;
        }
        return `${what} is ${total} — only the first ${formatByteSize(truncation.kept)} were read, later turns are missing`;
    }
    return `${what} holds more than ${formatCount(truncation.kept)} events — ` +
        `only the first ${formatCount(truncation.kept)} were replayed, later turns are missing`;
}

/** Everything `parseProblemLogLines()` needs to describe one parse pass. */
export interface ParseProblemLogInput {
    /** Source label as it appears in the channel, e.g. `Copilot agent`, `Cline 4.x`. */
    source: string;
    /** Session directory or transcript path the problems belong to. */
    where: string;
    /** Non-fatal parse errors (bad lines, unreadable payloads, …). */
    errors: readonly string[];
    /**
     * Set when the parser stopped at its read budget. The *only* case that gets
     * a "capped" line, so the word "errors" never describes a truncation.
     */
    truncation?: { fileName?: string; truncation: SessionTruncation };
    /**
     * True when the problems cost the session entirely (the chat is not in the
     * index), e.g. an unreadable source file. Omits the "non-fatal" reassurance,
     * which would otherwise be a lie.
     */
    fatal?: boolean;
}

/**
 * The output-channel lines for one parse pass — zero, one or two strings.
 *
 * Kept separate from the channel so the wording is testable: the regression
 * this guards is a `[warn]` line that talks about "parse errors" for a chat
 * that parsed perfectly well.
 */
export function parseProblemLogLines(input: ParseProblemLogInput): string[] {
    const lines: string[] = [];

    if (input.truncation) {
        const description = describeTruncation(
            input.truncation.fileName ?? '',
            input.truncation.truncation
        );
        lines.push(
            `[warn] ${input.source} session capped in ${input.where}: ${description} — ` +
            'the chat is indexed from what was read and flagged ✂ in Sessions; ' +
            'open it and press "Load all messages" to read the whole transcript'
        );
    }

    if (input.errors.length > 0) {
        const consequence = input.fatal
            ? 'the session could not be indexed'
            : 'non-fatal, the chat is still indexed and flagged ⚠ in Sessions';
        lines.push(
            `[warn] ${input.source} parse errors in ${input.where} (${consequence}): ` +
            input.errors.join('; ')
        );
    }

    return lines;
}
