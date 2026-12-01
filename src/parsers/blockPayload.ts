/**
 * src/parsers/blockPayload.ts
 *
 * The one place that decides how big a persisted block payload may get.
 *
 * Design §6.3: caps are applied **at parse time, before anything is persisted**,
 * so the SQLite cache stays proportional to the transcript (one Cline chat holds
 * 1.26 MB of tool output) and the reader stays responsive. One knob —
 * `chatwizard.maxBlockPayloadChars` — with the other caps derived from it, so a
 * user has one number to reason about.
 *
 * Truncation keeps the **head and the tail**: errors and summaries usually live
 * at one end of a long output. Every truncated payload sets `truncated: true` on
 * its block, which the reader surfaces in its header (`⚠ Truncated: N payloads`)
 * — truncation is never silent (D9).
 */

/**
 * Default cap for a single block payload, mirroring the
 * `chatwizard.maxBlockPayloadChars` setting default. Parsers receive the
 * configured value; this is the fallback for unit tests and callers that pass
 * no options.
 */
export const DEFAULT_MAX_BLOCK_PAYLOAD_CHARS = 8_000;

/** Minimum accepted cap — a smaller value falls back to the default. */
export const MIN_BLOCK_PAYLOAD_CHARS = 500;

/** Optional limits accepted by the block builders. */
export interface BlockPayloadLimits {
    /** Max characters kept per tool/reasoning/command payload (head + tail). */
    maxBlockPayloadChars?: number;
}

/** Resolve the effective cap from caller options. */
export function payloadCap(limits?: BlockPayloadLimits): number {
    const configured = limits?.maxBlockPayloadChars;
    return typeof configured === 'number'
        && Number.isFinite(configured)
        && configured >= MIN_BLOCK_PAYLOAD_CHARS
        ? Math.floor(configured)
        : DEFAULT_MAX_BLOCK_PAYLOAD_CHARS;
}

/**
 * Shorten `text` to `limit` chars, keeping the head **and** the tail (errors and
 * summaries usually live at one end). Reports whether it cut anything so the
 * caller can flag the block as truncated.
 */
export function truncatePayload(text: string, limit: number): { text: string; truncated: boolean } {
    if (text.length <= limit) { return { text, truncated: false }; }
    const tail = Math.min(1_000, Math.floor(limit / 4));
    const head = limit - tail;
    return {
        text: `${text.slice(0, head)}\n… (truncated)\n${text.slice(-tail)}`,
        truncated: true,
    };
}

/** `truncatePayload` with the cap resolved from caller options. */
export function capPayload(
    text: string | undefined,
    limits?: BlockPayloadLimits,
    /** Fraction of the cap this payload may use (½ for command output, §6.3). */
    fraction = 1
): { text?: string; truncated: boolean } {
    if (typeof text !== 'string' || text.length === 0) { return { truncated: false }; }
    const limit = Math.max(MIN_BLOCK_PAYLOAD_CHARS, Math.floor(payloadCap(limits) * fraction));
    const capped = truncatePayload(text, limit);
    return { text: capped.text, truncated: capped.truncated };
}

/** Maximum raw edit groups kept on one `fileEdit` block (§6.3). */
export const MAX_EDITS_PER_BLOCK = 400;

/** Multiplier of the payload cap allowed for one message's total block JSON. */
export const MESSAGE_BLOCK_BUDGET_FACTOR = 32;

/** Keys whose string value is a payload the budget may shorten. */
const PAYLOAD_KEYS = ['input', 'result', 'error', 'output', 'errorText', 'text', 'diffText'] as const;

/**
 * Keep one message's block list within the payload budget (design §6.3).
 *
 * A single Cline message can hold dozens of tool calls, and the specimen chat
 * carried 1.26 MB of tool output: per-payload caps alone do not bound a message.
 * Two rules apply, both marking what they cut so the reader can say
 * `⚠ Truncated: N payloads` instead of pretending the parse was complete:
 *
 *   1. a `fileEdit` keeps at most `MAX_EDITS_PER_BLOCK` raw edit groups (oldest
 *      dropped, the remainder noted in `detail`-style text);
 *   2. if the whole block array still exceeds `MESSAGE_BLOCK_BUDGET_FACTOR × cap`
 *      chars of JSON, the largest payload strings are halved until it fits, and
 *      an omitted-blocks notice is appended when even that is not enough.
 */
export function capMessageBlocks<T>(blocks: T[], limits?: BlockPayloadLimits): T[] {
    for (const block of blocks) {
        const typed = block as unknown as { kind?: string; edits?: unknown[] };
        if (typed.kind !== 'fileEdit' || !Array.isArray(typed.edits)) { continue; }
        if (typed.edits.length <= MAX_EDITS_PER_BLOCK) { continue; }
        // Keep the most recent groups: the tail is closer to the file's final state.
        const dropped = typed.edits.length - MAX_EDITS_PER_BLOCK;
        typed.edits = typed.edits.slice(-MAX_EDITS_PER_BLOCK);
        (typed as unknown as { truncated?: boolean }).truncated = true;
        (typed as unknown as { omittedEditGroups?: number }).omittedEditGroups = dropped;
    }

    const budget = payloadCap(limits) * MESSAGE_BLOCK_BUDGET_FACTOR;
    const sizeOf = (): number => {
        try { return JSON.stringify(blocks).length; } catch { return budget; }
    };
    if (sizeOf() <= budget) { return blocks; }

    // Shorten the largest payload strings first, one round at a time, so a single
    // 1 MB result is capped before a dozen 20 KB arguments are touched.
    for (let round = 0; round < 4 && sizeOf() > budget; round++) {
        let target: { host: Record<string, unknown>; key: string } | undefined;
        let largest = 0;
        for (const block of blocks) {
            const host = block as unknown as Record<string, unknown>;
            for (const key of PAYLOAD_KEYS) {
                const value = host[key];
                if (typeof value === 'string' && value.length > largest && value.length > 1_000) {
                    largest = value.length;
                    target = { host, key };
                }
            }
        }
        if (!target) { break; }
        const value = target.host[target.key] as string;
        const halved = truncatePayload(value, Math.max(1_000, Math.floor(value.length / 2)));
        target.host[target.key] = halved.text;
        target.host['truncated'] = true;
    }

    if (sizeOf() <= budget) { return blocks; }

    // Still over budget: drop blocks from the end and say so, rather than shipping
    // a message the reader cannot render. The notice also carries `truncated`, so
    // the reader's `⚠ Truncated: N payloads` header counts it.
    if (blocks.length === 0) { return blocks; }
    const originalLength = blocks.length;
    while (blocks.length > 1 && sizeOf() > budget) {
        blocks.pop();
    }
    const omitted = originalLength - blocks.length;
    blocks.push({
        kind: 'notice',
        variant: 'other',
        title: 'Payload limit',
        text: `… ${omitted} more payload${omitted === 1 ? '' : 's'} omitted to keep this message within `
            + `chatwizard.maxBlockPayloadChars × ${MESSAGE_BLOCK_BUDGET_FACTOR}.`,
        truncated: true,
    } as unknown as T);
    return blocks;
}
