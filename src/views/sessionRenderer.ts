// src/views/sessionRenderer.ts
//
// Pure rendering helpers for the session webview panel.
// No VS Code dependency — safe to import in unit tests.

import { Message, MessageBlock } from '../types/index';
import { blocksToPlainText, formatBlockDuration, hasVisibleBlocks } from '../utils/messageBlocks';

export interface VisibleMessage {
    msg:     Message;
    origIdx: number;
    /**
     * Feature 51 — true when the message that follows this one in the original
     * conversation was removed by the user. Used to suppress the "Response not
     * available" placeholder: the reply exists, it was hidden on purpose.
     */
    nextRemoved?: boolean;
}

/**
 * The plain text a turn is copied as.
 *
 * `content` when the turn has prose of its own, otherwise the plain-text
 * rendering of its chips: an aborted run carries its reasoning / tool trail only
 * in `blocks`, and copying nothing at all was the old failure mode. This is the
 * single source of truth for `data-raw` (copy-as-reference / quoting), the
 * copy + paste buttons and the export fallback.
 */
export function messageRawText(msg: Message): string {
    return msg.content.trim() !== '' || !hasVisibleBlocks(msg.blocks)
        ? msg.content
        : blocksToPlainText(msg.blocks as MessageBlock[]);
}

/**
 * The stable `P3` / `R2` label of the visible message at `visibleIdx`.
 *
 * Labels count **visible** turns (removed ones are skipped), exactly like
 * `renderMessage` and `renderChunk` do — the same vocabulary the
 * `/referMessage` chat command expects.
 */
export function turnLabelAt(visibleMessages: VisibleMessage[], visibleIdx: number): string {
    let pCount = 0, rCount = 0;
    for (let i = 0; i <= visibleIdx && i < visibleMessages.length; i++) {
        if (visibleMessages[i].msg.role === 'user') { pCount++; }
        else { rCount++; }
    }
    return visibleMessages[visibleIdx]?.msg.role === 'user' ? `P${pCount}` : `R${rCount}`;
}

// ── Pre-compiled regex constants (module-level, compiled once) ────────────────
// Whole-text passes
const RE_CONTROL        = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;
const RE_NON_ASCII      = /[^\x00-\x7F]/gu;
const RE_FENCE          = /```([^\n`]*)\n([\s\S]*?)```/g;
const RE_INLINE_CODE    = /`([^`]+)`/g;
const RE_PLACEHOLDER_CB = /^\x00CB(\d+)\x00$/;
const RE_PLACEHOLDER_CB_G = /\x00CB(\d+)\x00/g;
const RE_PLACEHOLDER_IC_G = /\x00IC(\d+)\x00/g;
// HTML entity escaping
const RE_AMP  = /&/g;
const RE_LT   = /</g;
const RE_GT   = />/g;
const RE_QUOT = /"/g;
const RE_APOS = /'/g;
// Line-level patterns
const RE_INDENT     = /^    /;
const RE_HEADING    = /^(#{1,6})\s+(.+)$/;
const RE_HR         = /^([-*_])\1\1+\s*$/;
const RE_BLOCKQUOTE = /^&gt;\s?(.*)$/;
const RE_TABLE_ROW  = /^\|/;
const RE_TABLE_SEP  = /^\|[\s|:-]+\|$/;
const RE_UL         = /^[-*+]\s+(.+)$/;
const RE_OL         = /^\d+\.\s+(.+)$/;
// Inline formatting patterns
const RE_BOLD_ITALIC = /\*\*\*(.+?)\*\*\*/g;
const RE_BOLD        = /\*\*(.+?)\*\*/g;
const RE_ITALIC      = /\*(.+?)\*/g;
const RE_STRIKE      = /~~(.+?)~~/g;
const RE_LINK        = /\[([^\]]+)\]\(([^)]+)\)/g;
// Auto-link patterns (Feature 52 — bare URLs typed/pasted into a message)
const RE_BARE_URL    = /\b(?:https?:\/\/|www\.)[^\s<>"'`]+/gi;
// Angle-bracket autolinks — matched on the already-escaped text, so the
// brackets are `&lt;` / `&gt;`. `.*?` keeps `&amp;` query separators intact.
const RE_ANGLED_URL  = /&lt;((?:https?:\/\/|www\.).*?)&gt;/gi;
const RE_URL_TRAILING = /[.,;:!?'"]+$/;
const RE_URL_CLOSE_PAREN = /\)$/;
const RE_ANCHOR_PLACEHOLDER_G = /\x00LA(\d+)\x00/g;
const RE_WWW_PREFIX = /^www\./i;
// escapeHtml patterns
const RE_ESC_CONTROL = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

// ── MessageRenderer class ─────────────────────────────────────────────────────

/**
 * Stateless renderer class — thin wrapper around the module-level functions.
 * Useful for unit testing and benchmarking via `new MessageRenderer()` or
 * `MessageRenderer.markdownToHtml()`.
 */
export class MessageRenderer {
    /** Convert Markdown to HTML using the single-pass line scanner. */
    static markdownToHtml(markdown: string): string {
        return markdownToHtml(markdown);
    }

    static renderMessage(
        msg: Message,
        origIdx: number,
        visibleIdx: number,
        visibleMessages: VisibleMessage[],
        assistantLabel: string,
        fadeIdx: number | undefined,
        turnLabel?: string
    ): string {
        return renderMessage(msg, origIdx, visibleIdx, visibleMessages, assistantLabel, fadeIdx, turnLabel);
    }

    static renderChunk(
        visibleMessages: VisibleMessage[],
        renderedMessages: (string | null)[],
        start: number,
        end: number,
        assistantLabel: string,
        withFade: boolean
    ): string {
        return renderChunk(
            visibleMessages, renderedMessages, start, end, assistantLabel, withFade
        );
    }
}

/**
 * Render messages[start..end) into an HTML string, using/populating the
 * `renderedMessages` cache array.
 *
 * When `withFade` is true the first 16 messages in the chunk receive
 * CSS fade-in styles (`--cw-i`) rendered fresh (without affecting the cache
 * entries which always store the style-free version).
 *
 * Executions are rendered **inside** each response as block chips
 * (`renderBlockChip`) — a command, a tool call and a file edit each get their
 * own collapsed chip, straight from `Message.blocks`. There is deliberately no
 * per-response summary chip: it duplicated what the turn already shows and had
 * to be correlated separately from the blocks it summarized.
 */
export function renderChunk(
    visibleMessages:  VisibleMessage[],
    renderedMessages: (string | null)[],
    start:     number,
    end:       number,
    assistantLabel: string,
    withFade:  boolean
): string {
    const parts: string[] = [];

    // Pre-compute P/R turn labels for all messages in this chunk (single O(n) pass).
    let pCount = 0, rCount = 0;
    for (let i = 0; i < start; i++) {
        if (visibleMessages[i].msg.role === 'user') { pCount++; } else { rCount++; }
    }
    const chunkTurnLabels: string[] = [];
    for (let i = start; i < end; i++) {
        const role = visibleMessages[i].msg.role;
        chunkTurnLabels.push(role === 'user' ? `P${++pCount}` : `R${++rCount}`);
    }

    for (let i = start; i < end; i++) {
        const { msg, origIdx } = visibleMessages[i];
        const fadeIdx = withFade ? (i - start) : undefined;
        const turnLabel = chunkTurnLabels[i - start];

        if (fadeIdx !== undefined && fadeIdx < 16) {
            // First 16 of initial render: include fade style, render fresh
            parts.push(renderMessage(msg, origIdx, i, visibleMessages, assistantLabel, fadeIdx, turnLabel));
            // Also populate cache with the non-faded version if missing
            if (renderedMessages[i] === null) {
                renderedMessages[i] = renderMessage(
                    msg, origIdx, i, visibleMessages, assistantLabel, undefined, turnLabel
                );
            }
        } else {
            if (renderedMessages[i] === null) {
                renderedMessages[i] = renderMessage(
                    msg, origIdx, i, visibleMessages, assistantLabel, undefined, turnLabel
                );
            }
            parts.push(renderedMessages[i]!);
        }
    }
    return parts.join('\n');
}

// ── Message content blocks (reasoning / tools / notices) ──────────────────────
//
// Sources persist far more than prose. Chips mirror how GitHub Copilot and Cline
// render that data: a one-line summary, **collapsed by default**, expanded on
// click. `<details>` gives us that behaviour without any webview scripting.

/** Unicode markers for chip summaries (no icon-font dependency). */
const BLOCK_ICONS: Record<string, string> = {
    thinking: '&#128161;',    // 💡
    tool: '&#9881;',          // ⚙
    command: '&#9881;',       // ⚙ — a shell command the agent ran
    fileEdit: '&#9998;',      // ✎ — a file mutation
    confirmation: '&#10067;', // ❔
    progress: '&#8230;',      // …
    mcp: '&#128268;',         // 🔌
    error: '&#9888;',         // ⚠
    limit: '&#9209;',         // ⏹
    reference: '&#128279;',   // 🔗
    terminal: '&#9000;',      // ⌨ — terminal notification
    other: '&#8226;',         // •
};

// Copilot's past-tense tool labels embed markdown file links with an empty label:
// `Created [](file:///c%3A/src/app/container.ts)` → `Created container.ts`.
const RE_EMPTY_LINK = /\[\]\(([^)]+)\)/g;
const RE_FILE_SCHEME = /^file:\/\/\/?/;

/** Replace `[](file:///…)` tool-label links with the bare file name. */
export function humanizeToolLabel(label: string): string {
    return label.replace(RE_EMPTY_LINK, (_match, uri: string) => {
        let decoded = uri;
        try {
            decoded = decodeURIComponent(uri);
        } catch {
            // Keep the raw URI when it is not valid percent-encoding.
        }
        decoded = decoded.replace(RE_FILE_SCHEME, '');
        const base = decoded.split(/[\\/]/).pop();
        return base && base.length > 0 ? base : decoded;
    });
}

/** Build a collapsed chip shell. `extraClass` adds the per-variant styling hook. */
function renderChip(
    extraClass: string,
    icon: string,
    titleHtml: string,
    detailHtml: string,
    bodyHtml: string
): string {
    return `<details class="cw-block-chip ${extraClass}">
  <summary class="cw-block-chip-summary"><span class="cw-block-chip-icon">${icon}</span><span class="cw-block-chip-title">${titleHtml}</span>${detailHtml}</summary>
  <div class="cw-block-chip-body">${bodyHtml}</div>
</details>`;
}

/** Chip summary detail span (secondary, dimmed text). */
function chipDetail(text: string): string {
    return `<span class="cw-block-chip-detail">${escapeHtml(text)}</span>`;
}

/** First non-empty line of a text, capped for a one-line chip summary. */
function chipTitle(text: string, max = 120): string {
    const line = (text ?? '').split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? '';
    return line.length > max ? `${line.slice(0, max)}…` : line;
}

/** Base name of a path (`c:\src\a\merge.ts` → `merge.ts`). */
function baseName(filePath: string): string {
    const parts = filePath.split(/[\\/]/);
    return parts[parts.length - 1] || filePath;
}

/** `+12 −3` line stats, when the source logged them. */
function lineStats(added: number | undefined, removed: number | undefined): string {
    if (added === undefined && removed === undefined) { return ''; }
    return `+${added ?? 0} \u2212${removed ?? 0}`;
}

/** Verb a `fileEdit` chip shows. */
const FILE_EDIT_VERBS: Record<string, string> = {
    create: 'Created',
    delete: 'Deleted',
    move: 'Moved',
    rename: 'Renamed',
    mkdir: 'Created folder',
    patch: 'Updated',
};

/** One non-prose block → one collapsed chip. */
function renderBlockChip(
    block: Exclude<MessageBlock, { kind: 'text' }>
): string {
    if (block.kind === 'thinking') {
        const duration = block.durationMs !== undefined ? formatBlockDuration(block.durationMs) : '';
        const title = duration ? `Thought for ${duration}` : 'Thought';
        const detail = block.title ? chipDetail(block.title) : '';
        const body = block.text ? markdownToHtml(block.text) : '';
        return renderChip('cw-block-chip-thinking', BLOCK_ICONS.thinking, escapeHtml(title), detail, body);
    }

    if (block.kind === 'tool') {
        const statusClass = block.status === 'error' ? ' cw-block-chip-error'
            : block.status === 'running' ? ' cw-block-chip-running'
            : '';
        const title = escapeHtml(humanizeToolLabel(block.label));
        const detail = chipDetail(block.toolId);
        let body = '';
        if (block.input) {
            body += `<div class="cw-block-label">Arguments</div><pre class="cw-block-pre">${escapeHtml(block.input)}</pre>`;
        }
        if (block.result) {
            body += `<div class="cw-block-label">Result</div><pre class="cw-block-pre">${escapeHtml(block.result)}</pre>`;
        }
        if (block.error) {
            body += `<div class="cw-block-label">Error</div><pre class="cw-block-pre cw-block-pre-error">${escapeHtml(block.error)}</pre>`;
        }
        return renderChip(`cw-block-chip-tool${statusClass}`, BLOCK_ICONS.tool, title, detail, body);
    }

    if (block.kind === 'command') {
        const failed = block.exitCode !== undefined && block.exitCode !== 0;
        const title = `<code>${escapeHtml(chipTitle(block.commandText))}</code>`;
        const exitLabel = block.exitCode === undefined
            ? (block.errorText ? 'failed' : '')
            : `exit ${block.exitCode}`;
        let body = `<div class="cw-block-label">Command</div><pre class="cw-block-pre">${escapeHtml(block.commandText)}</pre>`;
        const context = [block.cwd, block.shell].filter((part): part is string => !!part).join(' · ');
        if (context) {
            body += `<div class="cw-block-label">Context</div><pre class="cw-block-pre">${escapeHtml(context)}</pre>`;
        }
        if (block.output) {
            body += `<div class="cw-block-label">Output</div><pre class="cw-block-pre">${escapeHtml(block.output)}</pre>`;
        }
        if (block.errorText) {
            body += `<div class="cw-block-label">Error</div><pre class="cw-block-pre cw-block-pre-error">${escapeHtml(block.errorText)}</pre>`;
        }
        return renderChip(
            `cw-block-chip-command${failed ? ' cw-block-chip-error' : ''}`,
            BLOCK_ICONS.command,
            title,
            exitLabel ? chipDetail(exitLabel) : '',
            body
        );
    }

    if (block.kind === 'fileEdit') {
        const verb = FILE_EDIT_VERBS[block.operation] ?? 'Updated';
        const title = escapeHtml(`${verb} ${baseName(block.filePath)}`);
        const stats = [lineStats(block.addedLines, block.removedLines),
            block.omittedEditGroups ? `+${block.omittedEditGroups} edits omitted` : '']
            .filter((part) => part.length > 0)
            .join(' · ');
        let body = `<div class="cw-block-label">File</div><pre class="cw-block-pre">${escapeHtml(block.filePath)}</pre>`;
        if (block.oldPath) {
            body += `<div class="cw-block-label">From</div><pre class="cw-block-pre">${escapeHtml(block.oldPath)}</pre>`;
        }
        if (block.toolId) {
            body += `<div class="cw-block-label">Tool</div><pre class="cw-block-pre">${escapeHtml(block.toolId)}</pre>`;
        }
        return renderChip(
            `cw-block-chip-file-edit cw-block-chip-${block.operation}`,
            BLOCK_ICONS.fileEdit,
            title,
            stats ? chipDetail(stats) : '',
            body
        );
    }

    // notice
    const icon = BLOCK_ICONS[block.variant] ?? BLOCK_ICONS.other;
    const title = block.title ? escapeHtml(block.title) : escapeHtml(block.variant);
    const isError = block.variant === 'error';
    const body = `<div class="cw-block-notice">${escapeHtml(block.text).replace(/\r?\n/g, '<br>')}</div>`;
    return renderChip(
        `cw-block-chip-notice cw-block-chip-${block.variant}${isError ? ' cw-block-chip-error' : ''}`,
        icon,
        title,
        '',
        body
    );
}

/**
 * Render an ordered block list to HTML.
 *
 * Consecutive `text` blocks form a single Markdown run (sources stream prose in
 * arbitrary chunks, so rendering each chunk separately would break fences and
 * lists). Everything else becomes a collapsed chip.
 */
export function renderMessageBlocks(blocks: MessageBlock[]): string {
    const parts: string[] = [];
    let textRun: string[] = [];

    const flushText = (): void => {
        if (textRun.length === 0) { return; }
        const markdown = textRun.join('\n').trim();
        textRun = [];
        if (markdown.length === 0) { return; }
        parts.push(`<div class="cw-block-text">${markdownToHtml(markdown)}</div>`);
    };

    for (const block of blocks) {
        if (block.kind === 'text') {
            textRun.push(block.text);
            continue;
        }
        flushText();
        parts.push(renderBlockChip(block));
    }
    flushText();

    return parts.join('\n');
}

/**
 * Render a single message to an HTML string.
 * `fadeIdx` < 16 injects a `--cw-i` CSS variable for the entry-animation.
 * `fadeIdx` undefined or ≥ 16 produces no animation style.
 */
export function renderMessage(
    msg:            Message,
    origIdx:        number,
    visibleIdx:     number,
    visibleMessages: VisibleMessage[],
    assistantLabel: string,
    fadeIdx:        number | undefined,
    turnLabel?:     string   // pre-computed by renderChunk; derived here when absent
): string {
    const roleClass = msg.role === 'user' ? 'user' : 'assistant';
    const label     = msg.role === 'user' ? 'You' : assistantLabel;
    const timestamp = msg.timestamp
        ? `<span class="timestamp">${escapeHtml(new Date(msg.timestamp).toLocaleString())}</span>`
        : '';
    const fadeStyle = (fadeIdx !== undefined && fadeIdx < 16) ? ` style="--cw-i:${fadeIdx}"` : '';

    // Use pre-computed turn label when provided (avoids O(n) loop per message).
    if (turnLabel === undefined) {
        turnLabel = turnLabelAt(visibleMessages, visibleIdx);
    }

    // Skipped-line placeholder: show a notice instead of normal message content.
    if (msg.skipped) {
        const sizeKb  = msg.skippedLineLength !== undefined ? Math.round(msg.skippedLineLength / 1024) : '?';
        const limitKb = msg.skippedLineLimit  !== undefined ? Math.round(msg.skippedLineLimit  / 1024) : '?';
        return `<div class="message ${roleClass} cw-fade-item"${fadeStyle} data-msg-idx="${origIdx}" id="cw-msg-${turnLabel}">
  <div class="message-header">
    <span class="role-label">${label}</span><span class="cw-turn-label">${turnLabel}</span>${timestamp}
  </div>
  <div class="message-body skipped-notice">&#9888; Message not shown &mdash; source line is ${sizeKb}&nbsp;KB, exceeding the ${limitKb}&nbsp;KB limit. Raise <code>chatwizard.maxLineLengthChars</code> in settings to include it.</div>
</div>`;
    }

    // Prefer the ordered block list (prose + reasoning/tool/notice chips) when the
    // source persisted one; fall back to the flattened content otherwise.
    const useBlocks = hasVisibleBlocks(msg.blocks);
    const renderedContent = useBlocks
        ? renderMessageBlocks(msg.blocks as MessageBlock[])
        : markdownToHtml(msg.content);
    // `data-raw` feeds "copy as reference"/quoting: when the turn has no prose of
    // its own (aborted runs), fall back to the plain-text rendering of its chips so
    // the reasoning and tool trail travel with the copy.
    const rawForCopy = messageRawText(msg);

    const bookmarkBtn = `<button class="cw-bookmark-btn" data-msg-orig-idx="${origIdx}" title="Bookmark this message">&#9733;</button>`;
    const annotationBtn = `<button class="cw-annotation-btn" data-msg-orig-idx="${origIdx}" title="Add note">&#128221;</button>`;
    // Feature 51 — remove this turn from the conversation (also reachable from
    // the turn's context menu). Revealed when the turn is selected / hovered.
    const removeBtn = `<button class="cw-remove-btn" data-msg-orig-idx="${origIdx}" title="Remove this turn from the conversation" aria-label="Remove this turn">&#8856;</button>`;
    // Copy + paste — puts the whole turn (not a reference stub) on the clipboard,
    // so a single turn can be pasted into another chat or editor.
    const copyTurnBtn = `<button class="cw-copy-turn-btn" data-msg-orig-idx="${origIdx}" title="Copy this turn to the clipboard &mdash; copy + paste (${turnLabel})" aria-label="Copy this turn">&#128203;</button>`;
    // Multi-turn selection: only shown while the toolbar's "Select turns" toggle
    // is on (see `.cw-multi-select` in the reader shell CSS).
    const multiSelBox = `<input type="checkbox" class="cw-turn-check" data-msg-orig-idx="${origIdx}" title="Select this turn (${turnLabel})" aria-label="Select turn ${turnLabel}" />`;
    let html = `<div class="message ${roleClass} cw-fade-item"${fadeStyle} data-msg-idx="${origIdx}" id="cw-msg-${turnLabel}">
  <div class="message-header">
    ${multiSelBox}<span class="role-label">${label}</span><span class="cw-turn-label">${turnLabel}</span>${timestamp}${bookmarkBtn}${annotationBtn}<button class="cw-copy-ref-btn" data-turn="${turnLabel}" title="Copy as reference (${turnLabel})">&#10697;</button>${copyTurnBtn}${removeBtn}
  </div>
  <div class="message-body" data-raw="${escapeHtml(rawForCopy)}">${renderedContent}</div>
</div>`;

    // Response placeholder after each user message that has no following assistant reply.
    // Two cases:
    //   • session has NO assistant messages → user-prompts-only source (Cursor aiService);
    //     show a subtle "not stored locally" notice so the UI isn't a bare wall of prompts.
    //   • session has some assistant messages but this one is unanswered → aborted/cancelled.
    const nextEntry = visibleMessages[visibleIdx + 1];
    const hasAssistant = visibleMessages.some(vm => vm.msg.role === 'assistant');
    // Feature 51 — when the AI reply that used to follow this prompt was removed
    // by the user, stay silent instead of claiming it is "cancelled or incomplete".
    const replyRemoved = visibleMessages[visibleIdx]?.nextRemoved === true;
    if (msg.role === 'user' && !replyRemoved && (!nextEntry || nextEntry.msg.role === 'user')) {
        if (hasAssistant) {
            const noticeText = msg.interrupted
                ? '&#9888; Superseded &mdash; a new prompt arrived while AI was processing this one'
                : '&#9888; Response not available &mdash; cancelled or incomplete';
            html += `\n<div class="message assistant cw-role-response aborted">
  <div class="message-header"><span class="role-label">${assistantLabel}</span></div>
  <div class="message-body aborted-notice">${noticeText}</div>
</div>`;
        } else {
            html += `\n<div class="message assistant cw-role-response aborted">
  <div class="message-header"><span class="role-label">${assistantLabel}</span></div>
  <div class="message-body aborted-notice" style="opacity:0.55">&#8505; Response not stored locally for this source</div>
</div>`;
        }
    }
    return html;
}

// ── HTML helpers ──────────────────────────────────────────────────────────────

export function escapeHtml(text: string): string {
    return text
        .replace(RE_ESC_CONTROL, '')
        .replace(RE_AMP,  '&amp;')
        .replace(RE_LT,   '&lt;')
        .replace(RE_GT,   '&gt;')
        .replace(RE_QUOT, '&quot;')
        .replace(RE_APOS, '&#39;')
        .replace(RE_NON_ASCII, c => `&#${c.codePointAt(0)};`);
}

/** Bold / italic / strikethrough — inline formatting that is not a link. */
function applyEmphasis(text: string): string {
    return text
        .replace(RE_BOLD_ITALIC, '<strong><em>$1</em></strong>')
        .replace(RE_BOLD,        '<strong>$1</strong>')
        .replace(RE_ITALIC,      '<em>$1</em>')
        .replace(RE_STRIKE,      '<del>$1</del>');
}

/**
 * Strips sentence punctuation that trails a bare URL instead of belonging to
 * it — `see http://example.com.` keeps the dot outside the link.
 *
 * A closing paren is kept only when it balances an opening one, so
 * `(http://example.com)` drops the paren while
 * `http://en.wikipedia.org/wiki/Foo_(bar)` keeps it.
 */
function trimUrlTrailing(url: string): string {
    let trimmed = url.replace(RE_URL_TRAILING, '');

    while (RE_URL_CLOSE_PAREN.test(trimmed)) {
        const opens  = (trimmed.match(/\(/g) ?? []).length;
        const closes = (trimmed.match(/\)/g) ?? []).length;
        if (closes <= opens) { break; }
        trimmed = trimmed.slice(0, -1).replace(RE_URL_TRAILING, '');
    }

    return trimmed;
}

/** Adds the scheme a scheme-less `www.` URL needs to be navigable. */
function toHref(url: string): string {
    return RE_WWW_PREFIX.test(url) ? `https://${url}` : url;
}

/**
 * Turns bare URLs typed into a message (`http://…`, `https://…`, `www.…`)
 * into anchors so they are clickable instead of printed as plain text.
 *
 * `www.` URLs get an explicit `https://` scheme — otherwise the reader host
 * would treat them as a relative navigation.
 */
function linkifyBareUrls(text: string): string {
    return text.replace(RE_BARE_URL, (match: string) => {
        const url = trimUrlTrailing(match);
        if (url === '') { return match; }

        const trailing = match.slice(url.length);
        return `<a href="${toHref(url)}">${url}</a>${trailing}`;
    });
}

function applyInline(text: string): string {
    // 1. Protect markdown links first: their URL must not be auto-linked a
    //    second time (which would nest anchors), and their label keeps its
    //    emphasis formatting.
    const anchors: { label: string; url: string; literalLabel?: boolean }[] = [];
    let out = text.replace(RE_LINK, (_m, label: string, url: string) => {
        anchors.push({ label, url });
        return `\x00LA${anchors.length - 1}\x00`;
    });

    // 2. Angle-bracket autolinks (`<https://…>`, escaped by now): the brackets
    //    are markup, not part of the address, so consume them and link the URI
    //    itself instead of leaving `&lt;` / `&gt;` glued to the anchor.
    out = out.replace(RE_ANGLED_URL, (_m, url: string) => {
        anchors.push({ label: url, url: toHref(url), literalLabel: true });
        return `\x00LA${anchors.length - 1}\x00`;
    });

    // 3. Emphasis first so `**http://…**` links inside the emphasis, then
    //    auto-link any bare URL that is left.
    out = linkifyBareUrls(applyEmphasis(out));

    // 4. Restore the protected anchors — markdown labels keep their emphasis
    //    formatting, angle-bracket labels are emitted verbatim.
    return out.replace(RE_ANCHOR_PLACEHOLDER_G, (_m, idx: string) => {
        const anchor = anchors[+idx];
        const label = anchor.literalLabel ? anchor.label : applyEmphasis(anchor.label);
        return `<a href="${anchor.url}">${label}</a>`;
    });
}

export function markdownToHtml(markdown: string): string {
    // Strip non-printable control characters (keep \t \n \r)
    markdown = markdown.replace(RE_CONTROL, '');

    const codeBlocks: string[] = [];
    let text = markdown.replace(RE_FENCE, (_m, lang, code) => {
        const esc = code.replace(RE_AMP, '&amp;').replace(RE_LT, '&lt;').replace(RE_GT, '&gt;');
        const attr = lang.trim() ? ` class="language-${lang.trim()}"` : '';
        const fenceIdx = codeBlocks.length;
        codeBlocks.push(`<pre data-fence-idx="${fenceIdx}"><code${attr}>${esc}</code></pre>`);
        return `\x00CB${codeBlocks.length - 1}\x00`;
    });

    text = text.replace(RE_AMP, '&amp;').replace(RE_LT, '&lt;').replace(RE_GT, '&gt;');
    // Encode non-ASCII as HTML entities (after AMP escaping to avoid double-encoding)
    text = text.replace(RE_NON_ASCII, c => `&#${c.codePointAt(0)};`);

    const inlineCodes: string[] = [];
    text = text.replace(RE_INLINE_CODE, (_m, code) => {
        inlineCodes.push(`<code>${code}</code>`);
        return `\x00IC${inlineCodes.length - 1}\x00`;
    });

    const lines = text.split('\n');
    const out: string[] = [];
    let inUl = false, inOl = false, inTable = false;
    let columnAligns: string[] = [];
    let paragraphLines: string[] = [];

    const closeList  = (): void => {
        if (inUl) { out.push('</ul>'); inUl = false; }
        if (inOl) { out.push('</ol>'); inOl = false; }
    };
    const closeTable = (): void => {
        if (inTable) { out.push('</tbody></table></div>'); inTable = false; columnAligns = []; }
    };
    const alignAttr = (colIdx: number): string => {
        const a = columnAligns[colIdx] ?? '';
        return a ? ` style="text-align:${a}"` : '';
    };
    const flushParagraph = (): void => {
        if (paragraphLines.length > 0) {
            out.push(`<p>${paragraphLines.join('<br>')}</p>`);
            paragraphLines = [];
        }
    };

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

        const cbMatch = line.trim().match(RE_PLACEHOLDER_CB);
        if (cbMatch) { flushParagraph(); closeList(); closeTable(); out.push(codeBlocks[+cbMatch[1]]); continue; }

        if (RE_INDENT.test(line) && !inUl && !inOl) {
            flushParagraph(); closeList(); closeTable();
            const indentedLines: string[] = [line.slice(4)];
            while (i + 1 < lines.length && RE_INDENT.test(lines[i + 1])) {
                i++; indentedLines.push(lines[i].slice(4));
            }
            const esc = indentedLines.join('\n').replace(RE_AMP, '&amp;').replace(RE_LT, '&lt;').replace(RE_GT, '&gt;');
            out.push(`<pre><code>${esc}</code></pre>`);
            continue;
        }

        const hMatch = line.match(RE_HEADING);
        if (hMatch) {
            flushParagraph(); closeList(); closeTable();
            const lvl = hMatch[1].length;
            out.push(`<h${lvl}>${applyInline(hMatch[2])}</h${lvl}>`);
            continue;
        }

        if (RE_HR.test(line)) { flushParagraph(); closeList(); closeTable(); out.push('<hr>'); continue; }

        const bqMatch = line.match(RE_BLOCKQUOTE);
        if (bqMatch) {
            flushParagraph(); closeList(); closeTable();
            out.push(`<blockquote><p>${applyInline(bqMatch[1])}</p></blockquote>`);
            continue;
        }

        if (RE_TABLE_ROW.test(line.trim()) && line.trim().endsWith('|')) {
            const nextLine = lines[i + 1] ?? '';
            const isSeparator = RE_TABLE_SEP.test(nextLine.trim());
            if (isSeparator && !inTable) {
                flushParagraph(); closeList();
                const headerCells = line.trim().slice(1, -1).split('|').map(c => c.trim());
                const sepCells    = nextLine.trim().slice(1, -1).split('|').map(c => c.trim());
                columnAligns = sepCells.map(c => {
                    if (c.startsWith(':') && c.endsWith(':')) { return 'center'; }
                    if (c.endsWith(':')) { return 'right'; }
                    if (c.startsWith(':')) { return 'left'; }
                    return '';
                });
                out.push('<div class="table-wrap"><table><thead><tr>');
                for (let ci = 0; ci < headerCells.length; ci++) {
                    out.push(`<th${alignAttr(ci)}>${applyInline(headerCells[ci])}</th>`);
                }
                out.push('</tr></thead><tbody>');
                inTable = true; i++; continue;
            }
            if (RE_TABLE_SEP.test(line.trim())) { continue; }
            if (inTable || (!isSeparator && RE_TABLE_ROW.test(line.trim()))) {
                if (!inTable) { flushParagraph(); closeList(); out.push('<div class="table-wrap"><table><tbody>'); inTable = true; }
                const cells = line.trim().slice(1, -1).split('|').map(c => c.trim());
                out.push('<tr>');
                for (let ci = 0; ci < cells.length; ci++) {
                    out.push(`<td${alignAttr(ci)}>${applyInline(cells[ci])}</td>`);
                }
                out.push('</tr>');
                continue;
            }
        } else if (inTable) {
            closeTable();
        }

        const ulMatch = line.match(RE_UL);
        if (ulMatch) {
            flushParagraph(); closeTable();
            if (inOl) { out.push('</ol>'); inOl = false; }
            if (!inUl) { out.push('<ul>'); inUl = true; }
            out.push(`<li>${applyInline(ulMatch[1])}</li>`);
            continue;
        }

        const olMatch = line.match(RE_OL);
        if (olMatch) {
            flushParagraph(); closeTable();
            if (inUl) { out.push('</ul>'); inUl = false; }
            if (!inOl) { out.push('<ol>'); inOl = true; }
            out.push(`<li>${applyInline(olMatch[1])}</li>`);
            continue;
        }

        if (line.trim() === '') { flushParagraph(); closeList(); closeTable(); continue; }

        closeList(); closeTable();
        paragraphLines.push(applyInline(line));
    }
    flushParagraph(); closeList(); closeTable();

    let result = out.join('\n');
    result = result.replace(RE_PLACEHOLDER_IC_G, (_m, i) => inlineCodes[+i]);
    result = result.replace(RE_PLACEHOLDER_CB_G, (_m, i) => codeBlocks[+i]);
    return result;
}
