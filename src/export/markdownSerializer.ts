// src/export/markdownSerializer.ts

import { Session, MessageBlock } from '../types/index';
import { friendlySourceName } from '../ui/sourceUi';
import { formatBlockDuration, hasVisibleBlocks } from '../utils/messageBlocks';
import { fileEditDiffText } from '../logs/diffText';

/** Truncate text to at most maxLen chars, appending '…' if cut. */
function truncate(text: string, maxLen: number): string {
    return text.length <= maxLen ? text : text.slice(0, maxLen) + '…';
}

// SEC-9: safe URL schemes in exported Markdown links
const RE_SAFE_EXPORT_URL = /^https?:\/\/|^ftp:\/\/|^#|^\/[^/]|^\.\.?\//i;
const RE_MD_LINK = /\[([^\]]*)\]\(([^)]+)\)/g;

/**
 * SEC-9: Strip Markdown link URLs that use an unsafe scheme.
 * Replaces `[text](javascript:...)` with `[text]` to prevent XSS if the
 * exported Markdown is rendered by a browser or Markdown preview.
 * http(s), ftp, anchor (#), and relative paths are preserved unchanged.
 */
function sanitizeForExport(text: string): string {
    return text.replace(RE_MD_LINK, (_match, linkText, url) => {
        return RE_SAFE_EXPORT_URL.test(url.trim())
            ? `[${linkText}](${url})`
            : `[${linkText}]`;
    });
}

// SEC-9: Export file preamble so renderers and users understand what the file is.
const EXPORT_HEADER = '<!-- Chat Wizard export — AI-generated content. ' +
    'Render in a trusted environment only. -->\n\n';

/**
 * Fence-wrapper that stays intact when the payload itself contains backticks.
 */
function fenced(text: string, lang = ''): string {
    const fence = text.includes('```') ? '````' : '```';
    return `${fence}${lang}\n${text}\n${fence}`;
}

/** First non-empty line of a text, capped for a one-line `<summary>`. */
function oneLineOf(text: string, max = 120): string {
    const line = (text ?? '').split('\n').map((part) => part.trim()).find((part) => part.length > 0) ?? '';
    return line.length > max ? `${line.slice(0, max)}…` : line;
}

/** Base name of a path (`c:\src\a\merge.ts` → `merge.ts`). */
function baseNameOf(filePath: string): string {
    const parts = (filePath ?? '').split(/[\\/]/);
    return parts[parts.length - 1] || filePath;
}

/** Verb a `fileEdit` block shows in its `<summary>`. */
const FILE_EDIT_VERB: Record<string, string> = {
    create: 'Created',
    delete: 'Deleted',
    move: 'Moved',
    rename: 'Renamed',
    mkdir: 'Created folder',
    patch: 'Updated',
};

/** Glyph per notice variant (matches the reader's chips). */
const NOTICE_ICON: Record<string, string> = {
    error: '⚠',
    limit: '⏹',
    terminal: '⌨',
    confirmation: '❔',
    progress: '…',
    mcp: '🔌',
    reference: '🔗',
};

/**
 * Serialize an assistant turn's ordered blocks to Markdown.
 *
 * Reasoning and tool activity become collapsed `<details>` blocks, so an exported
 * conversation can be pasted straight into a new chat ("continue from where you
 * stopped") without losing what the agent already worked out. Exported for tests.
 */
export function serializeBlocksToMarkdown(blocks: MessageBlock[], sanitize = true): string {
    const clean = (text: string): string => (sanitize ? sanitizeForExport(text) : text);
    const out: string[] = [];
    let textRun: string[] = [];

    const flushText = (): void => {
        if (textRun.length === 0) { return; }
        const markdown = textRun.join('\n').trim();
        textRun = [];
        if (markdown.length > 0) { out.push(clean(markdown)); }
    };

    for (const block of blocks) {
        if (block.kind === 'text') {
            textRun.push(block.text);
            continue;
        }
        flushText();

        if (block.kind === 'thinking') {
            const duration = block.durationMs !== undefined ? formatBlockDuration(block.durationMs) : '';
            const summary = ['💭', duration ? `Thought for ${duration}` : 'Thought', block.title]
                .filter((part): part is string => !!part && part.length > 0)
                .join(' — ');
            const body = block.text ? clean(block.text) : '_(no reasoning text captured)_';
            out.push(`<details><summary>${summary}</summary>\n\n${body}\n\n</details>`);
            continue;
        }

        if (block.kind === 'tool') {
            const body: string[] = [`**Tool:** \`${block.toolId}\``];
            if (block.input) { body.push(`**Arguments**\n\n${fenced(clean(block.input), 'json')}`); }
            if (block.result) { body.push(`**Result**\n\n${fenced(clean(block.result))}`); }
            if (block.error) { body.push(`**Error**\n\n${fenced(clean(block.error))}`); }
            out.push(`<details><summary>⚙ ${block.label} — \`${block.toolId}\`</summary>\n\n${body.join('\n\n')}\n\n</details>`);
            continue;
        }

        if (block.kind === 'command') {
            // SEC-9: command text and captured output are AI-produced content and
            // go through the same sanitiser as prose.
            const exit = block.exitCode === undefined ? '' : ` — exit ${block.exitCode}`;
            // SEC-9: the command text is AI-produced, so it goes through the same
            // sanitizer as prose (it can end up in a `<summary>` of a shared file).
            const summary = `⚙ Ran \`${clean(oneLineOf(block.commandText))}\`${exit}`;
            const body: string[] = [];
            const context = [block.cwd, block.shell].filter((part): part is string => !!part).join(' · ');
            if (context) { body.push(`**Context** — ${clean(context)}`); }
            if (block.output) { body.push(`**Output**\n\n${fenced(clean(block.output))}`); }
            if (block.errorText) { body.push(`**Error**\n\n${fenced(clean(block.errorText))}`); }
            out.push(`<details><summary>${summary}</summary>\n\n${body.join('\n\n')}\n\n</details>`);
            continue;
        }

        if (block.kind === 'fileEdit') {
            const verb = FILE_EDIT_VERB[block.operation] ?? 'Updated';
            const stats = (block.addedLines === undefined && block.removedLines === undefined)
                ? ''
                : ` +${block.addedLines ?? 0} −${block.removedLines ?? 0}`;
            const body: string[] = [`**File:** \`${block.filePath}\``];
            if (block.oldPath) { body.push(`**From:** \`${block.oldPath}\``); }
            if (block.toolId) { body.push(`**Tool:** \`${block.toolId}\``); }
            // The block is the record: a literal patch, or one built from the raw
            // edits (`fileEditDiffText`), so the export never drops the change.
            const diffText = fileEditDiffText(block);
            if (diffText) { body.push(fenced(clean(diffText), 'diff')); }
            out.push(
                `<details><summary>✎ ${verb} ${baseNameOf(block.filePath)}${stats}</summary>\n\n`
                + `${body.join('\n\n')}\n\n</details>`
            );
            continue;
        }

        const label = block.title ?? block.variant;
        out.push(`> ${NOTICE_ICON[block.variant] ?? '⚠'} **${label}** — ${clean(block.text).replace(/\r?\n/g, ' ')}`);
    }

    flushText();
    return out.join('\n\n');
}

/** Serialize a single session to a Markdown string.
 *
 * @param sanitize When true (default), unsafe Markdown link URLs are stripped. SEC-9.
 */
export function serializeSession(session: Session, sanitize = true): string {
    const lines: string[] = [];
    lines.push(`# ${session.title || 'Untitled Session'}`);
    lines.push('');
    lines.push(`- **Source:** ${friendlySourceName(session.source)}`);
    if (session.model) { lines.push(`- **Model:** ${session.model}`); }
    lines.push(`- **Updated:** ${session.updatedAt.slice(0, 16).replace('T', ' ')}`);
    lines.push('');

    // Turns with chips but no prose (aborted runs) must survive the export.
    const visible = session.messages.filter(
        m => m.content.trim() !== '' || hasVisibleBlocks(m.blocks)
    );
    let first = true;
    for (const msg of visible) {
        // SEC-9: sanitize message content to strip unsafe Markdown links
        const content = sanitize ? sanitizeForExport(msg.content) : msg.content;
        const blocksMarkdown = hasVisibleBlocks(msg.blocks)
            ? serializeBlocksToMarkdown(msg.blocks as MessageBlock[], sanitize)
            : '';
        if (msg.role === 'user') {
            const firstLine = content.split('\n')[0].trim();
            const heading = truncate(firstLine || 'Prompt', 120);
            lines.push('---');
            lines.push('');
            if (first) { first = false; }
            lines.push(`## ${heading}`);
            lines.push('');
            lines.push(content);
            lines.push('');
        } else {
            lines.push('### Response');
            lines.push('');
            const body = [content, blocksMarkdown].filter(part => part.trim() !== '').join('\n\n');
            lines.push(body);
            lines.push('');
        }
    }

    return lines.join('\n');
}

/** Serialize multiple sessions to a single combined Markdown string with TOC.
 *
 * @param sanitize When true (default), unsafe Markdown link URLs are stripped. SEC-9.
 */
export function serializeSessions(sessions: Session[], _mode: 'combined', sanitize = true): string {
    const parts: string[] = [];
    // SEC-9: preamble warns renderers that content is AI-generated
    parts.push(EXPORT_HEADER);
    parts.push('# Chat Wizard Export');
    parts.push('');
    parts.push('## Table of Contents');
    parts.push('');
    for (let i = 0; i < sessions.length; i++) {
        const title = sessions[i].title || 'Untitled Session';
        const anchor = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
        parts.push(`${i + 1}. [${title}](#${anchor})`);
    }
    parts.push('');
    parts.push('---');
    parts.push('');

    for (const session of sessions) {
        parts.push(serializeSession(session, sanitize));
    }

    return parts.join('\n');
}

// ---------------------------------------------------------------------------
// Folder export (a whole folder of chats in one document)
// ---------------------------------------------------------------------------

/**
 * Rule written **between** the chats of a folder export.
 *
 * Longer than the `---` a session already uses between its own turns, so the
 * boundary between two exported chats is visible at a glance (and cannot be
 * confused with a YAML front-matter / Markdown horizontal rule inside a chat).
 */
export const FOLDER_EXPORT_SEPARATOR = '---------------------------------------';

/**
 * Serialize every chat of a session folder as **one** Markdown document.
 *
 * The result is a short header naming the folder and how many chats it holds,
 * followed by each chat in the given order and separated by
 * {@link FOLDER_EXPORT_SEPARATOR}. Chats keep their own `#` title heading, so
 * the document stays navigable in any Markdown viewer.
 *
 * @param folderName Full folder path (`"Git/Branching"`); omit for a plain list.
 * @param sanitize   When true (default), unsafe Markdown link URLs are stripped. SEC-9.
 */
export function serializeFolderExport(
    sessions: Session[],
    folderName?: string,
    sanitize = true,
): string {
    const parts: string[] = [];
    // SEC-9: preamble warns renderers that content is AI-generated
    parts.push(EXPORT_HEADER);
    parts.push(folderName ? `# 📁 ${folderName}` : '# Chat Wizard Export');
    parts.push('');
    parts.push(`- **Chats:** ${sessions.length}`);
    if (folderName) { parts.push(`- **Folder:** ${folderName}`); }
    parts.push(`- **Exported:** ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`);
    parts.push('');

    const bodies = sessions.map(session => serializeSession(session, sanitize).trimEnd());
    parts.push(bodies.join(`\n\n${FOLDER_EXPORT_SEPARATOR}\n\n`));
    parts.push('');
    parts.push(FOLDER_EXPORT_SEPARATOR);
    parts.push('');

    return parts.join('\n');
}

