// src/utils/messageBlocks.ts
//
// Helpers shared by the reader, the exporters and the tests for messages that
// carry `blocks` (prose + reasoning + tool calls + notices) instead of a single
// flattened `content` string.

import { MessageBlock } from '../types/index';

/**
 * Plain-text rendering of a block list.
 *
 * Used for `data-raw` (copy-as-reference / quoting) and as the export fallback so
 * reasoning and tool activity are never silently dropped when a message has no
 * prose of its own — the exact failure mode of an aborted conversation.
 */
export function blocksToPlainText(blocks: MessageBlock[]): string {
    const parts: string[] = [];
    for (const block of blocks) {
        switch (block.kind) {
            case 'text':
                parts.push(block.text);
                break;
            case 'thinking':
                parts.push(`[Thinking]${block.title ? ` ${block.title}` : ''}\n${block.text}`);
                break;
            case 'tool':
                parts.push(`[Tool: ${block.toolId}] ${block.label}`);
                if (block.input) { parts.push(block.input); }
                if (block.result) { parts.push(block.result); }
                if (block.error) { parts.push(`Error: ${block.error}`); }
                break;
            case 'command': {
                const exit = block.exitCode === undefined ? '' : ` (exit ${block.exitCode})`;
                const context = [block.cwd, block.shell].filter((part): part is string => !!part).join(' · ');
                parts.push(`[Command: ${block.toolId ?? 'shell'}] ${block.commandText}${exit}`
                    + (context ? `\n${context}` : ''));
                if (block.output) { parts.push(block.output); }
                if (block.errorText) { parts.push(`Error: ${block.errorText}`); }
                break;
            }
            case 'fileEdit': {
                const stats = (block.addedLines === undefined && block.removedLines === undefined)
                    ? ''
                    : ` +${block.addedLines ?? 0} −${block.removedLines ?? 0}`;
                parts.push(`[${block.operation}] ${block.filePath}${stats}`
                    + (block.oldPath ? ` (from ${block.oldPath})` : ''));
                if (block.diffText) { parts.push(block.diffText); }
                break;
            }
            case 'notice':
                parts.push(`[${block.title ?? block.variant}] ${block.text}`);
                break;
        }
    }
    return parts.join('\n\n').trim();
}

/**
 * Human-readable duration for a chip label: `850ms`, `4.2s`, `1m 12s`.
 * Matches how chat UIs summarize "Thought for …".
 */
export function formatBlockDuration(durationMs: number): string {
    if (!Number.isFinite(durationMs) || durationMs < 0) { return ''; }
    if (durationMs < 1_000) { return `${Math.round(durationMs)}ms`; }
    if (durationMs < 60_000) {
        const seconds = durationMs / 1_000;
        return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
    }
    const minutes = Math.floor(durationMs / 60_000);
    const seconds = Math.round((durationMs % 60_000) / 1_000);
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

/** True when the message has at least one block with visible content. */
export function hasVisibleBlocks(blocks: MessageBlock[] | undefined): boolean {
    return !!blocks && blocks.some((block) => block.kind !== 'text' || block.text.trim() !== '');
}

/**
 * True when a message belongs in the reader.
 *
 * **Single rule** shared by the initial render and every re-render (`_rerender`
 * after a turn removal), so a chip-only assistant turn — prose absent, blocks
 * present — can never vanish from one path and survive in the other.
 */
export function isVisibleMessage(msg: {
    content: string;
    skipped?: boolean;
    removed?: boolean;
    blocks?: MessageBlock[];
}): boolean {
    if (msg.removed) { return false; }
    return msg.content.trim() !== '' || !!msg.skipped || hasVisibleBlocks(msg.blocks);
}

/**
 * Minimal session shape {@link sessionRenderSignature} reads.
 * Structural on purpose: the helper stays importable by tests and by callers
 * that only have a message list at hand.
 */
export interface RenderSignatureInput {
    messages: ReadonlyArray<{
        content?: string;
        skipped?: boolean;
        removed?: boolean;
        codeBlocks?: ReadonlyArray<unknown>;
        blocks?: MessageBlock[];
    }>;
}

/** Payload characters of a block that the reader prints, when it has any. */
function renderedTextLength(block: MessageBlock): number {
    switch (block.kind) {
        case 'text': return block.text.length;
        case 'thinking': return block.text.length + (block.title?.length ?? 0);
        case 'tool': return block.label.length + (block.result?.length ?? 0);
        case 'command': return block.commandText.length + (block.output?.length ?? 0);
        case 'fileEdit': return block.filePath.length;
        case 'notice': return block.text.length;
        default: return 0;
    }
}

/**
 * Fingerprint of everything the reader's rendered HTML depends on.
 *
 * The reader caches one HTML string per message, and that cache used to be keyed
 * on `session.updatedAt` alone. `updatedAt` comes from the *transcript's* own
 * timestamps, so it does not move when the **parser** gains information: the
 * block pass that filled `messages[].blocks` for already-cached chats, a changed
 * `chatwizard.maxBlockPayloadChars`, or a re-projection after the execution
 * pipeline cutover all leave it byte-identical. The reader therefore kept serving
 * the prose-only HTML it had rendered before the upgrade — reopening the chat
 * re-used the stale entry, and only a window reload cleared it.
 *
 * Counting messages, blocks, visible payload characters and the message flags is
 * O(messages + blocks) with no allocations of the payloads themselves, and it
 * changes exactly when the rendered output can change.
 */
export function sessionRenderSignature(session: RenderSignatureInput): string {
    const messages = session?.messages ?? [];
    let blocks = 0;
    let nonTextBlocks = 0;
    let chars = 0;
    let codeBlocks = 0;
    let skipped = 0;
    let removed = 0;

    for (const message of messages) {
        chars += message.content?.length ?? 0;
        codeBlocks += message.codeBlocks?.length ?? 0;
        if (message.skipped) { skipped++; }
        if (message.removed) { removed++; }
        for (const block of message.blocks ?? []) {
            blocks++;
            if (block.kind !== 'text') { nonTextBlocks++; }
            chars += renderedTextLength(block);
        }
    }

    return `m${messages.length}.b${blocks}.n${nonTextBlocks}.c${chars}.k${codeBlocks}.s${skipped}.r${removed}`;
}

/**
 * How many blocks carry a payload shortened by ChatWizard's size caps.
 * Shown in the reader's header metadata so truncation is never silent.
 */
export function countTruncatedBlocks(messages: { blocks?: MessageBlock[] }[]): number {
    let count = 0;
    for (const msg of messages) {
        for (const block of msg.blocks ?? []) {
            if (block.kind !== 'text' && block.truncated) { count++; }
        }
    }
    return count;
}
