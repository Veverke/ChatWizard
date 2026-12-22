/**
 * src/parsers/copilotAgent.ts
 *
 * GitHub Copilot "agent host" sessions (VS Code 1.146+ / Copilot Chat 1.0+).
 *
 * Newer VS Code moved Copilot chat history out of
 * `workspaceStorage/<hash>/chatSessions/*.jsonl` into the Copilot home:
 *
 *   <COPILOT_HOME || ~/.copilot>/session-state/<sessionId>/
 *     workspace.yaml    ← title (`name`), cwd, git branch, created/updated
 *     events.jsonl      ← the transcript (one JSON event per line)
 *
 * `events.jsonl` event kinds this parser renders:
 *   - `session.start`         → model (`data.selectedModel`) + cwd/git context
 *   - `user.message`          → user turn (`data.content`)
 *   - `assistant.turn_start`  → timing only: the turn's start, which dates the
 *                               reasoning chip (`Thought for Ns`)
 *   - `assistant.message`     → the assistant turn: its reasoning
 *                               (`data.reasoningText` / `data.reasoningBlocks`)
 *                               as a `thinking` chip, then `data.content` as
 *                               prose, then one chip per `data.toolRequests`
 *                               entry. A turn with neither prose nor a tool call
 *                               — an interrupted model — still surfaces through
 *                               its reasoning chip.
 *   - `tool.execution_start` / `tool.execution_complete` → the tool chips and
 *                               their outcome (exit code, output, error)
 *   - `session.compaction_*`, `abort`, `session.warning`, `session.model_change`,
 *                             `subagent.started` / `subagent.completed` → one
 *                             `notice` chip each, at the point it happened (see
 *                             `sessionNotice`)
 *
 * The model's own "brain work" is the `thinking` chip: without it an agent chat
 * reads as a bare answer ("I'll start by checking prior context and the existing
 * docs.") with no trace of *why* the next command was chosen — the exact part of
 * an aborted conversation that is worth resuming from. The same reasoning drives
 * two more carriers the parser keeps: every tool chip is titled with the model's
 * own wording (`intentionSummary` / `toolTitle`) instead of the raw tool id, and
 * the session breadcrumbs above explain the context the model was actually
 * working with (a compaction summary it wrote itself, images the request shed, a
 * subagent it delegated to).
 *
 * `model.*` / `session.usage*` events are host telemetry (token counts, the
 * hidden classifier calls, timing) and carry no chat content, so they are not
 * rendered.
 */

import * as fs from 'fs';
import * as path from 'path';
import {
    CodeBlock,
    Message,
    MessageBlock,
    MessageCommandBlock,
    MessageFileEditBlock,
    MessageNoticeBlock,
    MessageThinkingBlock,
    MessageToolBlock,
    ParseResult,
    Session,
    SessionTruncation,
} from '../types/index';
import { extractCodeBlocks } from './copilot';
import {
    capOutput,
    classifyAgentTool,
    extractCommands,
    extractContent,
    extractCwd,
    extractFileEditPath,
    extractPatch,
    extractSearchReplace,
    extractShell,
    fileOperationOf,
    resultToText,
} from './agentToolMapping';
import {
    buildSearchReplaceDiff,
    countPatchLines,
    countSearchReplaceLines,
} from '../logs/diffText';
import { capMessageBlocks, capPayload } from './blockPayload';
import { isUnfinishedTailLine, readJsonlHead } from './jsonlRead';
import { getCopilotAgentHostTitle } from '../readers/copilotAgentHostDb';
import { formatBlockDuration } from '../utils/messageBlocks';

/** Cap on the stdout/stderr summary attached to a command block. */
const MAX_OUTPUT_CHARS = 4_000;

/** Maximum transcript size (bytes) read in one go. */
export const COPILOT_AGENT_MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MB

/** Maximum number of events replayed from one transcript. */
export const COPILOT_AGENT_MAX_EVENTS = 50_000;

const MAX_FILE_BYTES = COPILOT_AGENT_MAX_FILE_BYTES;
const MAX_EVENTS = COPILOT_AGENT_MAX_EVENTS;

/** Maximum characters kept in a title derived from the first user turn. */
const MAX_TITLE_CHARS = 120;

/**
 * Workspace id for agent-host sessions.
 *
 * Copilot chats in `~/.copilot/session-state` are global (not tied to a VS Code
 * workspace hash), so they get a stable synthetic id. `CacheManager.loadAll`
 * treats it as a global workspace id, and the workspace-path scope filter does
 * not narrow it (each session carries its own `cwd`).
 */
export const COPILOT_AGENT_WORKSPACE_ID = 'copilot-agent';

/** Shape of one `events.jsonl` line (only the fields we read). */
export interface CopilotAgentEvent {
    type?: string;
    data?: Record<string, unknown>;
    id?: string;
    timestamp?: string;
    parentId?: string | null;
}

/** Parsed YAML block-scalar header (`|`, `|-`, `|+`, `>`, `>-`, `>+`, optional indent indicator). */
interface BlockScalarHeader {
    /** `>` (folded) instead of `|` (literal). */
    folded: boolean;
    /** `-` strips trailing newlines, `+` keeps them, `''` clips to one. */
    chomp: '' | '-' | '+';
    /** Explicit indentation indicator (`|2`), 0 when absent. */
    indentIndicator: number;
}

/**
 * Recognizes a block-scalar header, e.g. `|-` in `name: |-`.
 * Returns `null` for ordinary scalars.
 */
function parseBlockScalarHeader(value: string): BlockScalarHeader | null {
    if (value.length === 0 || (value[0] !== '|' && value[0] !== '>')) { return null; }
    if (value.length > 3) { return null; }

    let chomp: '' | '-' | '+' = '';
    let indentIndicator = 0;
    for (const ch of value.slice(1)) {
        if (ch === '-' || ch === '+') {
            if (chomp !== '') { return null; }
            chomp = ch;
        } else if (ch >= '1' && ch <= '9') {
            if (indentIndicator !== 0) { return null; }
            indentIndicator = Number(ch);
        } else {
            return null;
        }
    }
    return { folded: value[0] === '>', chomp, indentIndicator };
}

/** Number of leading whitespace characters (YAML indentation). */
function indentationOf(line: string): number {
    return line.length - line.trimStart().length;
}

/** Folds the lines of a `>`-style block scalar (single breaks → spaces, blank lines → newlines). */
function foldBlockLines(lines: string[]): string {
    let folded = '';
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (i === 0) {
            folded = line;
        } else if (line === '' || lines[i - 1] === '') {
            folded += `\n${line}`;
        } else {
            folded += ` ${line}`;
        }
    }
    return folded;
}

/**
 * Reads the indented body of a block scalar starting after its header line.
 *
 * @returns the scalar text (chomped per the header) and the index of the first
 *          line that is no longer part of the scalar.
 */
function readBlockScalar(
    lines: string[],
    startIndex: number,
    header: BlockScalarHeader
): { text: string; nextIndex: number } {
    let blockIndent = header.indentIndicator;
    if (blockIndent === 0) {
        // Derive the indentation from the first non-empty line. A sibling key at
        // column 0 means the block is empty (e.g. `name: |-` followed by `cwd:`).
        let probe = startIndex;
        while (probe < lines.length && lines[probe].trim().length === 0) { probe++; }
        const detected = probe < lines.length ? indentationOf(lines[probe]) : 0;
        if (detected === 0) {
            return { text: '', nextIndex: startIndex };
        }
        blockIndent = detected;
    }

    const body: string[] = [];
    let index = startIndex;
    for (; index < lines.length; index++) {
        const line = lines[index];
        if (line.trim().length === 0) {
            body.push('');
            continue;
        }
        if (indentationOf(line) < blockIndent) { break; }
        body.push(line.slice(blockIndent));
    }

    // Trailing blank lines are chomping markers, not content.
    while (body.length > 0 && body[body.length - 1].trim() === '') { body.pop(); }

    let text = header.folded ? foldBlockLines(body) : body.join('\n');
    if (text.length > 0 && header.chomp !== '-') {
        text += '\n'; // clip (`''`) / keep (`+`) — one trailing break is enough here
    }
    return { text, nextIndex: index };
}

/** Expands the escape sequences YAML allows inside a double-quoted scalar. */
function unescapeDoubleQuoted(value: string): string {
    return value.replace(/\\(x[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|[\s\S])/g, (match, esc: string) => {
        switch (esc[0]) {
            case '0': return '\0';
            case 'a': return '\x07';
            case 'b': return '\b';
            case 't': return '\t';
            case 'n': return '\n';
            case 'v': return '\v';
            case 'f': return '\f';
            case 'r': return '\r';
            case 'e': return '\x1b';
            case ' ': return ' ';
            case '"': return '"';
            case '/': return '/';
            case '\\': return '\\';
            case 'N': return '\u0085';
            case '_': return '\u00a0';
            case 'L': return '\u2028';
            case 'P': return '\u2029';
            case 'x':
            case 'u':
            case 'U': {
                const codePoint = parseInt(esc.slice(1), 16);
                return Number.isFinite(codePoint) && codePoint >= 0 && codePoint <= 0x10FFFF
                    ? String.fromCodePoint(codePoint)
                    : match;
            }
            default: return match;
        }
    });
}

/** Removes the quoting of a single-line YAML scalar and unescapes it. */
function unquoteYamlScalar(value: string): string {
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
        return unescapeDoubleQuoted(value.slice(1, -1));
    }
    if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
        return value.slice(1, -1).replace(/''/g, "'");
    }
    return value;
}

/**
 * Parse the small YAML dialect Copilot writes to `workspace.yaml`
 * (flat `key: value` pairs, optional single/double quotes, `|`/`>` block
 * scalars).
 *
 * Block scalars matter for the title: Copilot writes `name: |-` followed by an
 * indented multi-line prompt for auto-titled chats (child chats inherited from
 * a parent session, for example), and newer builds instead use a double-quoted
 * scalar with `\r\n` escapes. Both must resolve to the chat's title rather than
 * to the literal `|-` marker or to the raw escape text.
 *
 * Deliberately not a general YAML parser: the file only ever holds scalars,
 * and pulling in a YAML dependency for this would be overkill.
 */
export function parseCopilotAgentWorkspaceYaml(raw: string): Record<string, string> {
    const result: Record<string, string> = {};
    const lines = raw.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (trimmed.length === 0 || trimmed.startsWith('#')) { continue; }
        const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
        if (!match) { continue; }

        const key = match[1];
        const inline = match[2].trim();
        const header = parseBlockScalarHeader(inline);
        if (header) {
            const { text, nextIndex } = readBlockScalar(lines, i + 1, header);
            result[key] = text;
            i = nextIndex - 1;
            continue;
        }
        result[key] = unquoteYamlScalar(inline);
    }
    return result;
}

/** Strip the `<current_datetime>…</current_datetime>` wrapper Copilot prepends. */
export function stripCopilotAgentPreamble(text: string): string {
    return text.replace(/<current_datetime>[\s\S]*?<\/current_datetime>/gi, '').trim();
}

/** First non-empty line of a text, capped at MAX_TITLE_CHARS. */
function firstLine(text: string): string {
    const line = text.split('\n').map(l => l.trim()).find(l => l.length > 0) ?? '';
    return line.length > MAX_TITLE_CHARS ? `${line.slice(0, MAX_TITLE_CHARS)}…` : line;
}

/**
 * The newest of the given ISO timestamps, ignoring missing/unparsable values.
 *
 * Used for the session's activity stamp: Copilot records it in more than one
 * place (the `workspace.yaml` metadata and every `events.jsonl` event) and they
 * disagree on a live chat, so "last activity" is the **maximum** fact known
 * about the session, not whichever carrier happens to be read first. The
 * original string is returned so a caller keeps the producer's exact format.
 */
function latestIso(...candidates: Array<string | undefined>): string | undefined {
    let best: string | undefined;
    let bestMs = Number.NEGATIVE_INFINITY;
    for (const candidate of candidates) {
        if (!candidate) { continue; }
        const ms = Date.parse(candidate);
        if (Number.isNaN(ms) || ms <= bestMs) { continue; }
        best = candidate;
        bestMs = ms;
    }
    return best;
}

/**
 * Reads the raw `workspace.yaml` metadata of an agent-host session.
 *
 * Returns an empty object when the file is missing or unreadable — a chat
 * started seconds ago may only have its transcript.
 *
 * @param sessionDir Absolute path of `…/session-state/<sessionId>`.
 */
export function readCopilotAgentWorkspaceMeta(sessionDir: string): Record<string, string> {
    try {
        return parseCopilotAgentWorkspaceYaml(
            fs.readFileSync(path.join(sessionDir, 'workspace.yaml'), 'utf8')
        );
    } catch {
        return {};
    }
}

/**
 * The chat title carried by `workspace.yaml`, or `undefined` when it has none.
 *
 * Copilot writes the *first prompt* here (`name`) and only rewrites it on older
 * builds, so this is the second-ranked carrier: the VS Code agent-host database
 * is where a rename actually lands today (see `copilotAgentSourceTitle`).
 * Exported so the live/warm-start title refresh uses the exact rule this parser
 * applies and cannot drift from it.
 */
export function copilotAgentTitleFromMeta(meta: Record<string, string>): string | undefined {
    const title = firstLine(meta['name'] ?? '');
    return title.length > 0 ? title : undefined;
}

/**
 * The title a Copilot agent-host session is *shown with*, without parsing the
 * transcript.
 *
 * Two carriers, in priority order:
 *
 *   1. the VS Code agent-host database (`globalStorage/agent-host.db`) — the
 *      title the Copilot chat list shows, and **the only place a rename lands**:
 *      renaming a chat rewrites neither `workspace.yaml` nor `events.jsonl`;
 *   2. `workspace.yaml`'s `name` — the first prompt; authoritative only on
 *      builds that predate the agent-host database (or when the database has no
 *      row for this chat yet).
 *
 * `undefined` means "the transcript decides" — the caller falls back to the
 * first user message, which is what a chat without either carrier shows.
 *
 * Both the parser and the watcher's title refresh go through this function, so
 * the two can never disagree (a disagreement shows up as a phantom rename).
 */
export function copilotAgentSourceTitle(
    sessionId: string,
    meta: Record<string, string>
): string | undefined {
    const hostTitle = getCopilotAgentHostTitle(sessionId);
    if (hostTitle) {
        const normalized = firstLine(hostTitle);
        if (normalized.length > 0) { return normalized; }
    }
    return copilotAgentTitleFromMeta(meta);
}

/**
 * `copilotAgentSourceTitle` for a session directory: reads the ~300-byte
 * `workspace.yaml` and consults the (already primed) agent-host title cache.
 *
 * @param sessionDir Absolute path of `…/session-state/<sessionId>`.
 */
export function readCopilotAgentSourceTitle(sessionDir: string): string | undefined {
    return copilotAgentSourceTitle(
        path.basename(sessionDir),
        readCopilotAgentWorkspaceMeta(sessionDir)
    );
}

/**
 * Normalizes a `content` value: Copilot writes a plain string today, but a
 * future/other producer may send the multimodal `[{type:'text', text}]` array
 * shape (as Cline 4.x does) — accept both.
 */
function contentToText(value: unknown): string {
    if (typeof value === 'string') { return value; }
    if (!Array.isArray(value)) { return ''; }
    return value
        .filter((part): part is { type?: string; text?: string } => !!part && typeof part === 'object')
        .filter(part => part.type === 'text' && typeof part.text === 'string')
        .map(part => part.text as string)
        .join('');
}

/**
 * Reasoning of one `assistant.message` — the text the Copilot chat shows when
 * its "Thinking" / "Finished" chip is expanded.
 *
 * Two carriers, in priority order:
 *
 *   1. `reasoningText` — the flattened summary Copilot renders verbatim (measured
 *      on a real transcript: *"I'm treating this as a diagram request, and since
 *      the instructions call for ChatWizard MCP tools on architecture questions…"*).
 *   2. `reasoningBlocks.blocks[].thinking` — the same reasoning in provider shape
 *      (`{ provider: 'anthropic-messages', blocks: [{ type: 'thinking', thinking,
 *      signature }] }`), used when a provider logs blocks with no flat summary.
 *
 * `reasoningOpaque` is deliberately ignored: it is the encrypted/signature blob,
 * not readable text.
 *
 * Returns `''` when the turn logged no reasoning — a plain continuation turn has
 * none, and an empty chip must not be invented.
 */
export function extractCopilotAgentReasoning(data: Record<string, unknown>): string {
    const summary = contentToText(data['reasoningText']).trim();
    if (summary.length > 0) { return summary; }

    const payload = data['reasoningBlocks'];
    if (!payload || typeof payload !== 'object') { return ''; }
    const blocks = (payload as { blocks?: unknown }).blocks;
    if (!Array.isArray(blocks)) { return ''; }

    return blocks
        .filter((block): block is { type?: string; thinking?: string } => !!block && typeof block === 'object')
        .filter((block) => block.type === 'thinking' && typeof block.thinking === 'string')
        .map((block) => (block.thinking as string).trim())
        .filter((text) => text.length > 0)
        .join('\n\n');
}

/**
 * The `thinking` chip for one assistant turn's reasoning.
 *
 * `durationMs` spans the turn's `assistant.turn_start` → the `assistant.message`
 * that carries the reasoning, which is the model's time-to-first-token: measured
 * on an agent-host transcript, 4 253 ms against the usage record's
 * `timeToFirstTokenMs` of 4 056 ms. That is the same span VS Code labels
 * "Thought for Ns", so the chip shows a duration instead of a bare "Thought"
 * whenever both events are present (a `fullRead` of a transcript whose head was
 * cut may have the message without its turn start — then it stays undated).
 */
function thinkingBlockFromReasoning(
    reasoning: string,
    turnStartedAt: string | undefined,
    timestamp: string | undefined
): MessageThinkingBlock {
    const block: MessageThinkingBlock = { kind: 'thinking', text: reasoning };
    if (!turnStartedAt) { return block; }

    block.startedAt = turnStartedAt;
    if (timestamp) {
        const elapsed = Date.parse(timestamp) - Date.parse(turnStartedAt);
        if (Number.isFinite(elapsed) && elapsed > 0) { block.durationMs = elapsed; }
    }
    return block;
}

/**
 * The model's own wording for one tool call, as the Copilot chat shows it.
 *
 * `events.jsonl` logs both on 696 of 702 calls (measured), and the parser kept
 * neither — every chip fell back to the raw tool id (`⚙ view`), losing the one
 * line that says *what the model was trying to do*.
 */
export interface AgentInvocationHints {
    /** Present-participle label the tool showed while running (`Running command`). */
    toolTitle?: string;
    /** One-line description of the call in the model's words (`List devops repos`). */
    intentionSummary?: string;
}

/** Trimmed string from an event/payload field, or `undefined` when it is not one. */
function trimmedText(value: unknown): string | undefined {
    if (typeof value !== 'string') { return undefined; }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

/** Clamp a chip label to one readable line. */
function chipLabel(text: string): string {
    return text.length > MAX_TITLE_CHARS ? `${text.slice(0, MAX_TITLE_CHARS)}…` : text;
}

/**
 * Chip title for a generic tool call: the model's intention, then its
 * present-participle label, then the tool id.
 *
 * The order matters — `intentionSummary` is the only one that says *why*
 * (`List devops repos`, a glob pattern, `view the file at …`), while `toolTitle`
 * is the verb-only label the UI showed while the call ran.
 */
function toolLabelFor(toolName: string, hints?: AgentInvocationHints): string {
    const intent = trimmedText(hints?.intentionSummary);
    const title = trimmedText(hints?.toolTitle);
    return chipLabel(intent ?? title ?? toolName);
}

/**
 * Blocks for one agent-host tool invocation.
 *
 * `events.jsonl` names tools the same way Cline 4.x does (`run_in_terminal`,
 * `create_file`, …), so the shared vocabulary decides the block kind — exactly
 * once, for both the reader and the Commands view.
 */
function blocksFromInvocation(
    toolName: string,
    input: unknown,
    cwd?: string,
    hints?: AgentInvocationHints
): MessageBlock[] {
    const kind = classifyAgentTool(toolName);
    const blocks: MessageBlock[] = [];

    if (kind === 'command') {
        const commandCwd = extractCwd(input) ?? cwd;
        const shell = extractShell(input);
        for (const commandText of extractCommands(input)) {
            const block: MessageCommandBlock = { kind: 'command', commandText, toolId: toolName };
            if (commandCwd) { block.cwd = commandCwd; }
            if (shell) { block.shell = shell; }
            blocks.push(block);
        }
        return blocks;
    }

    if (kind === 'fileOp' || kind === 'diff') {
        // A patch-only call (`apply_patch` with `*** Begin Patch` as its whole
        // argument) names its target inside the patch, not in an argument.
        const filePath = extractFileEditPath(input) ?? '(unknown)';
        const operation = kind === 'diff' ? 'patch' : fileOperationOf(toolName);
        const block: MessageFileEditBlock = {
            kind: 'fileEdit',
            operation,
            filePath,
            toolId: toolName,
        };
        const payload = extractPatch(input);
        if (payload) {
            block.diffText = payload;
            const counts = countPatchLines(payload);
            block.addedLines = counts.added;
            block.removedLines = counts.removed;
        } else {
            const searchReplace = extractSearchReplace(input);
            if (searchReplace && (searchReplace.search.length > 0 || searchReplace.replace.length > 0)) {
                block.diffText = buildSearchReplaceDiff(filePath, searchReplace.search, searchReplace.replace);
                const counts = countSearchReplaceLines(searchReplace.search, searchReplace.replace);
                block.addedLines = counts.added;
                block.removedLines = counts.removed;
            }
        }
        // A whole-file create has no pre-image to diff, but its size is worth
        // showing on the chip (`✎ Created notes.md +42`).
        if (operation === 'create' && block.addedLines === undefined) {
            const content = extractContent(input);
            if (content) {
                block.addedLines = content.split('\n').length;
                block.removedLines = 0;
            }
        }
        blocks.push(block);
        return blocks;
    }

    const args = input !== null && typeof input === 'object' && !Array.isArray(input)
        ? input as Record<string, unknown>
        : undefined;
    let pretty: string | undefined;
    try {
        pretty = args ? JSON.stringify(args, null, 2) : undefined;
    } catch {
        pretty = undefined;
    }
    const capped = capPayload(pretty);
    const block: MessageToolBlock = { kind: 'tool', toolId: toolName, label: toolLabelFor(toolName, hints) };
    const invocationLabel = trimmedText(hints?.toolTitle);
    if (invocationLabel) { block.invocationLabel = chipLabel(invocationLabel); }
    if (capped.text) {
        block.input = capped.text;
        if (capped.truncated) { block.truncated = true; }
    }
    blocks.push(block);
    return blocks;
}

/** Attach a `tool.execution_complete` outcome to the blocks it produced. */
function applyCompletion(blocks: MessageBlock[], success: boolean | undefined, output: string | undefined): void {
    const commands = blocks.filter((block): block is MessageCommandBlock => block.kind === 'command');
    for (const command of commands) {
        if (success !== undefined) { command.exitCode = success ? 0 : 1; }
        if (output) {
            if (success === false) { command.errorText = command.errorText ?? output; }
            else { command.output = command.output ?? output; }
        }
    }
    if (commands.length > 0) { return; }
    for (const block of blocks) {
        if (block.kind !== 'tool') { continue; }
        if (success !== undefined) { block.status = success ? 'ok' : 'error'; }
        if (output) {
            if (success === false) { block.error = block.error ?? output; }
            else { block.result = block.result ?? output; }
        }
    }
}

/** A finite number from an event payload, `undefined` for anything else. */
function numberOf(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** `703695` → `703,695`: token counts read as quantities, not digit soup. */
function formatCount(value: number): string {
    return Math.round(value).toLocaleString('en-US');
}

/** Join the parts that exist, so an absent field never prints `undefined`. */
function joinFacts(parts: Array<string | undefined>, separator = ' · '): string {
    return parts.filter((part): part is string => !!part && part.length > 0).join(separator);
}

/**
 * The session-level breadcrumbs a chat reader can explain with a chip.
 *
 * An agent transcript records far more than turns and tool calls: the model
 * summarising its own conversation once the context fills up
 * (`session.compaction_*` — measured here at 703 695 → 36 002 tokens, 780 of 792
 * messages replaced by an 18 KB `<overview>`/`<history>` summary the model
 * wrote), a stop button (`abort`), images a request had to shed
 * (`session.warning`), a delegated subagent (`subagent.*`) and a model or
 * reasoning-effort switch (`session.model_change`). Each answers a question the
 * visible chat raises and cannot answer: *why does this answer reference things
 * I never said? why did it stop here? why did it forget my screenshots?* So each
 * becomes a collapsed `notice` chip where it happened.
 *
 * Deliberately excluded — this is a reader, not a debugger:
 *   - `system.message` — the 45 KB system prompt; not a chat event, and it would
 *     swamp the per-message block budget;
 *   - `hook.start` / `hook.end` — 1 178 hook invocations per session, plumbing;
 *   - `model.*` — the hidden classifier calls (`gpt-5.4-nano`) and their own
 *     `reasoning_text`;
 *   - `session.usage_record` / `usage_checkpoint` / `shutdown` — token
 *     accounting, which already has its own views;
 *   - `external_tool.*` — a round-trip mirror of calls already rendered;
 *   - `session.binary_asset` — attached images (base64). Content, not a
 *     breadcrumb: it needs asset extraction, not a chip.
 */
function sessionNotice(type: string, data: Record<string, unknown>): MessageNoticeBlock | undefined {
    switch (type) {
        case 'abort': {
            const reason = trimmedText(data['reason'])?.replace(/_/g, ' ');
            return {
                kind: 'notice',
                variant: 'other',
                title: 'Stopped',
                text: reason ? `The run was stopped (${reason}).` : 'The run was stopped.',
            };
        }

        case 'session.warning': {
            const message = trimmedText(data['message']);
            if (!message) { return undefined; }
            const warningType = trimmedText(data['warningType'])?.replace(/_/g, ' ');
            return {
                kind: 'notice',
                variant: 'other',
                title: warningType ? `Warning — ${warningType}` : 'Warning',
                text: message,
            };
        }

        case 'session.compaction_start': {
            const model = trimmedText(data['model']);
            const current = numberOf(data['currentTokens']);
            const limit = numberOf(data['tokenLimit']);
            const trigger = trimmedText(data['trigger']);
            const system = numberOf(data['systemTokens']);
            const toolDefs = numberOf(data['toolDefinitionsTokens']);
            const conversation = numberOf(data['conversationTokens']);
            const breakdown = joinFacts([
                system !== undefined ? `system ${formatCount(system)}` : undefined,
                toolDefs !== undefined ? `tool definitions ${formatCount(toolDefs)}` : undefined,
                conversation !== undefined ? `conversation ${formatCount(conversation)}` : undefined,
            ]);
            const usage = current !== undefined && limit !== undefined
                ? `${formatCount(current)} of ${formatCount(limit)} tokens in context`
                : undefined;
            const text = joinFacts([
                model ? `Summarizing the conversation with ${model}.` : 'Summarizing the conversation.',
                breakdown,
                usage,
                trigger ? `Trigger: ${trigger}.` : undefined,
            ], '\n');
            return { kind: 'notice', variant: 'limit', title: 'Context compaction started', text };
        }

        case 'session.compaction_complete': {
            const summary = trimmedText(data['summaryContent']) ?? '';
            const before = numberOf(data['preCompactionTokens']);
            const after = numberOf(data['postCompactionTokens']);
            const removed = numberOf(data['tokensRemoved']);
            const messagesRemoved = numberOf(data['messagesRemoved']);
            const totalMessages = numberOf(data['preCompactionMessagesLength']);
            const progress = data['summarizerProgress'];
            const durationMs = progress && typeof progress === 'object'
                ? numberOf((progress as Record<string, unknown>)['durationMs'])
                : undefined;
            const success = data['success'] !== false;

            const tokens = before !== undefined && after !== undefined
                ? `${formatCount(before)} → ${formatCount(after)} tokens`
                    + (removed !== undefined ? ` (${formatCount(removed)} removed)` : '')
                : undefined;
            const messages = messagesRemoved !== undefined && totalMessages !== undefined
                ? `${formatCount(messagesRemoved)} of ${formatCount(totalMessages)} messages summarized`
                : undefined;
            const head = joinFacts([
                tokens,
                messages,
                durationMs !== undefined ? `in ${formatBlockDuration(durationMs)}` : undefined,
            ]);
            const text = [head, summary].filter((part) => part.length > 0).join('\n\n');
            if (!text) { return undefined; }
            return {
                kind: 'notice',
                variant: success ? 'limit' : 'error',
                title: success ? 'Context compacted' : 'Context compaction failed',
                text,
            };
        }

        case 'session.model_change': {
            const previousModel = trimmedText(data['previousModel']);
            const newModel = trimmedText(data['newModel']);
            const previousEffort = trimmedText(data['previousReasoningEffort']);
            const effort = trimmedText(data['reasoningEffort']);
            // Most `session.model_change` events restate the current model (24 in
            // the measured chat, every one a no-op) — only a real switch deserves
            // a chip.
            const modelLine = previousModel && newModel && previousModel !== newModel
                ? `${previousModel} → ${newModel}`
                : '';
            const effortLine = previousEffort && effort && previousEffort !== effort
                ? `reasoning effort ${previousEffort} → ${effort}`
                : '';
            if (!modelLine && !effortLine) { return undefined; }
            return {
                kind: 'notice',
                variant: 'other',
                title: 'Model changed',
                text: joinFacts([
                    modelLine,
                    effortLine || (modelLine && effort ? `reasoning effort ${effort}` : ''),
                ], '\n'),
            };
        }

        case 'subagent.started': {
            const name = trimmedText(data['agentDisplayName']) ?? trimmedText(data['agentName']);
            const text = joinFacts([
                trimmedText(data['agentDescription']),
                joinFacts([
                    trimmedText(data['model']),
                    trimmedText(data['agentType']),
                    trimmedText(data['executionMode']),
                ]),
            ], '\n\n') || 'Delegated to a subagent.';
            return {
                kind: 'notice',
                variant: 'other',
                title: name ? `Subagent started — ${name}` : 'Subagent started',
                text,
            };
        }

        case 'subagent.completed': {
            const name = trimmedText(data['agentDisplayName']) ?? trimmedText(data['agentName']);
            const toolCalls = numberOf(data['totalToolCalls']);
            const tokens = numberOf(data['totalTokens']);
            const durationMs = numberOf(data['durationMs']);
            const text = joinFacts([
                toolCalls !== undefined ? `${formatCount(toolCalls)} tool calls` : undefined,
                tokens !== undefined ? `${formatCount(tokens)} tokens` : undefined,
                durationMs !== undefined ? `in ${formatBlockDuration(durationMs)}` : undefined,
            ]);
            if (!text) { return undefined; }
            return {
                kind: 'notice',
                variant: 'other',
                title: name ? `Subagent finished — ${name}` : 'Subagent finished',
                text,
            };
        }

        default:
            return undefined;
    }
}

/**
 * Options for `parseCopilotAgentSession`.
 */
export interface CopilotAgentParseOptions {
    /**
     * Read the transcript **without** the byte / event budget.
     *
     * The budget keeps a routine 170 MB agent transcript from costing the
     * extension host a full replay on every startup, at the price of indexing
     * only its head (the chat is then flagged ✂). This flag is set by exactly
     * one caller: the reader's "Load all messages" on a session already known
     * to be capped — the moment a user explicitly asks for the whole
     * conversation, and the only moment where paying for it is what they want.
     */
    fullRead?: boolean;
}

/**
 * Reads a Copilot agent-host session directory and returns a `ParseResult`.



 *
 * @param sessionDir  Absolute path of `…/session-state/<sessionId>`.
 * @param workspaceId Optional workspace id (defaults to the session's cwd).
 * @param options     `fullRead: true` lifts the read budget (see above).
 */
export function parseCopilotAgentSession(
    sessionDir: string,
    workspaceId?: string,
    options?: CopilotAgentParseOptions
): ParseResult {
    const errors: string[] = [];
    const fullRead = options?.fullRead === true;
    /** Set when the transcript outgrew the budget: the chat is a *prefix* of it. */
    let truncated: SessionTruncation | undefined;
    const sessionId = path.basename(sessionDir);
    const eventsFile = path.join(sessionDir, 'events.jsonl');

    // ── workspace.yaml (optional) ────────────────────────────────────────────
    // Absent for a session started seconds ago; never fatal. This is also the
    // only place a chat *rename* is recorded (see `copilotAgentTitleFromMeta`).
    const meta: Record<string, string> = readCopilotAgentWorkspaceMeta(sessionDir);

    const emptySession = (): Session => {
        const createdAt = meta['created_at'] ?? new Date(0).toISOString();
        return {
            id: sessionId,
            title: 'Untitled Session',
            source: 'copilot',
            workspaceId: workspaceId ?? COPILOT_AGENT_WORKSPACE_ID,
            workspacePath: meta['cwd'] || meta['git_root'] || undefined,
            messages: [],
            filePath: eventsFile,
            createdAt,
            // Same rule as the full parse below: never before creation.
            updatedAt: latestIso(meta['updated_at'], createdAt) ?? createdAt,
        };
    };

    // ── events.jsonl (required) ──────────────────────────────────────────────
    let raw: string;
    let fileSizeBytes: number | undefined;
    try {
        const stat = fs.statSync(eventsFile);
        fileSizeBytes = stat.size;
        if (stat.size > MAX_FILE_BYTES && !fullRead) {
            // A long agent session logs every tool event, so this transcript
            // routinely outgrows the parse budget. Reading its *head* keeps the
            // chat in the index — the truncation is recorded on the session
            // (`truncated`), so the reader shows a ✂ banner and the Sessions
            // view badges the row, instead of the chat vanishing from the index
            // (which is all a skipped parse used to do).
            raw = readJsonlHead(eventsFile, MAX_FILE_BYTES);
            truncated = { limit: 'bytes', kept: MAX_FILE_BYTES, totalBytes: stat.size };
        } else {
            raw = fs.readFileSync(eventsFile, 'utf8');
        }
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`Failed to read events.jsonl: ${msg}`);
        return { session: emptySession(), errors };
    }

    const messages: Message[] = [];
    let model: string | undefined;
    let cwd: string | undefined;
    let firstTs: string | undefined;
    let lastTs: string | undefined;

    /** `toolCallId` → the blocks that invocation produced (for the completion). */
    const blocksByCallId = new Map<string, MessageBlock[]>();
    /** The assistant message currently receiving tool activity. */
    let currentAssistant: Message | undefined;
    /** ISO timestamp of the current turn's `assistant.turn_start` (reasoning timing). */
    let turnStartedAt: string | undefined;

    const ensureAssistant = (timestamp: string | undefined): Message => {
        if (currentAssistant) { return currentAssistant; }
        const messageIndex = messages.length;
        const message: Message = {
            id: `${sessionId}-${messageIndex}`,
            role: 'assistant',
            content: '',
            blocks: [],
            codeBlocks: [] as CodeBlock[],
            timestamp,
        };
        messages.push(message);
        currentAssistant = message;
        return message;
    };

    const appendBlocks = (produced: MessageBlock[], timestamp: string | undefined): void => {
        if (produced.length === 0) { return; }
        const target = ensureAssistant(timestamp);
        target.blocks = [...(target.blocks ?? []), ...produced];
    };

    const lines = raw.split('\n');
    const eventBudget = fullRead ? Number.POSITIVE_INFINITY : MAX_EVENTS;
    for (let i = 0; i < lines.length && i < eventBudget; i++) {
        const line = lines[i].trim();
        if (line.length === 0) { continue; }

        let event: CopilotAgentEvent;
        try {
            event = JSON.parse(line) as CopilotAgentEvent;
        } catch {
            // The last line of an append-only transcript is the one the writer
            // is still appending — this parser runs on every file change, so a
            // half-written line is expected, not a parse failure.
            if (!isUnfinishedTailLine(raw, lines, i)) {
                errors.push(`Line ${i + 1}: invalid JSON`);
            }
            continue;
        }
        if (!event || typeof event !== 'object') { continue; }

        if (typeof event.timestamp === 'string' && event.timestamp.length > 0) {
            if (!firstTs) { firstTs = event.timestamp; }
            lastTs = event.timestamp;
        }

        const data = event.data ?? {};
        switch (event.type) {
            case 'session.start': {
                if (typeof data['selectedModel'] === 'string' && !model) {
                    model = data['selectedModel'];
                }
                const context = data['context'];
                if (context && typeof context === 'object') {
                    const ctx = context as Record<string, unknown>;
                    if (typeof ctx['cwd'] === 'string' && !cwd) { cwd = ctx['cwd']; }
                }
                break;
            }
            case 'assistant.turn_start': {
                // A turn boundary is not a chat turn: only its timing is kept, so
                // the reasoning chip of the message that follows can be dated.
                if (typeof event.timestamp === 'string' && event.timestamp.length > 0) {
                    turnStartedAt = event.timestamp;
                }
                break;
            }
            case 'user.message': {
                const content = stripCopilotAgentPreamble(contentToText(data['content']));
                if (!content) { break; }
                // A real prompt closes the previous assistant turn: later tool
                // activity belongs to the reply that follows this prompt.
                currentAssistant = undefined;
                const messageIndex = messages.length;
                messages.push({
                    id: `${sessionId}-${messageIndex}`,
                    role: 'user',
                    content,
                    codeBlocks: [] as CodeBlock[],
                    timestamp: event.timestamp,
                });
                break;
            }
            case 'assistant.message': {
                const content = contentToText(data['content']).trim();
                const requests = Array.isArray(data['toolRequests'])
                    ? data['toolRequests'] as Array<Record<string, unknown>>
                    : [];

                const blocks: MessageBlock[] = [];
                // Reasoning is the first thing the model produced in this turn, so
                // its chip leads: before the prose it introduces and before the
                // tool calls it decided on. It stays out of `content` — reasoning
                // is never part of a message's text (the renderer, the Markdown
                // serializer and the Commands projection all rely on that).
                const reasoning = extractCopilotAgentReasoning(data);
                if (reasoning) {
                    blocks.push(thinkingBlockFromReasoning(reasoning, turnStartedAt, event.timestamp));
                }
                if (content) { blocks.push({ kind: 'text', text: content }); }
                for (const request of requests) {
                    const toolName = typeof request['name'] === 'string' ? request['name'] : '';
                    if (!toolName) { continue; }
                    const produced = blocksFromInvocation(
                        toolName,
                        request['arguments'],
                        meta['cwd'] || meta['git_root'] || cwd,
                        {
                            toolTitle: trimmedText(request['toolTitle']),
                            intentionSummary: trimmedText(request['intentionSummary']),
                        }
                    );
                    blocks.push(...produced);
                    const callId = typeof request['toolCallId'] === 'string' ? request['toolCallId'] : undefined;
                    if (callId) { blocksByCallId.set(callId, produced); }
                }

                // Tool-only and reasoning-only turns carry no prose, but they exist
                // and the Commands view numbers messages by this array — so they are
                // kept. The reasoning-only case is the aborted model: its chip is
                // the only record of what it had worked out before it stopped.
                if (blocks.length === 0) { break; }
                const messageIndex = messages.length;
                const message: Message = {
                    id: `${sessionId}-${messageIndex}`,
                    role: 'assistant',
                    content,
                    blocks: capMessageBlocks(blocks),
                    codeBlocks: extractCodeBlocks(content, sessionId, messageIndex),
                    timestamp: event.timestamp,
                };
                messages.push(message);
                currentAssistant = message;
                break;
            }
            case 'tool.execution_start': {
                const toolName = typeof data['toolName'] === 'string' ? data['toolName'] : '';
                if (!toolName) { break; }
                const produced = blocksFromInvocation(
                    toolName,
                    data['arguments'],
                    meta['cwd'] || meta['git_root'] || cwd,
                    { toolTitle: trimmedText(data['toolTitle']) }
                );
                const callId = typeof data['toolCallId'] === 'string' ? data['toolCallId'] : undefined;
                if (callId) {
                    if (blocksByCallId.has(callId)) { break; }
                    blocksByCallId.set(callId, produced);
                }
                appendBlocks(produced, event.timestamp);
                break;
            }
            case 'tool.execution_complete': {
                const callId = typeof data['toolCallId'] === 'string' ? data['toolCallId'] : undefined;
                const produced = callId ? blocksByCallId.get(callId) : undefined;
                if (produced) {
                    const success = typeof data['success'] === 'boolean' ? data['success'] : undefined;
                    const output = capOutput(resultToText(data['result']), MAX_OUTPUT_CHARS);
                    applyCompletion(produced, success, output);
                }
                break;
            }
            case 'abort':
            case 'session.warning':
            case 'session.compaction_start':
            case 'session.compaction_complete':
            case 'session.model_change':
            case 'subagent.started':
            case 'subagent.completed': {
                // Session breadcrumbs ride the assistant turn in progress (and open
                // a chip-only message when there is none), so they land in the chat
                // exactly where they happened.
                const notice = sessionNotice(event.type, data);
                if (notice) { appendBlocks([notice], event.timestamp); }
                break;
            }
            default:
                break;
        }
    }

    if (!fullRead && lines.length > MAX_EVENTS) {
        // The event budget is a second, independent cap: it can only bite when
        // the whole file was read, and it means the same thing as the byte cap —
        // this chat is a *prefix* of the conversation, not a damaged copy of it.
        // A `fullRead` parse replays every event on purpose, so the overrun is
        // its expected outcome rather than something to report.
        truncated = truncated ?? { limit: 'events', kept: MAX_EVENTS, totalBytes: fileSizeBytes };
    }

    const workspacePath = meta['cwd'] || meta['git_root'] || cwd;
    const firstUser = messages.find(m => m.role === 'user')?.content ?? '';
    // Title rule, in one place (see `copilotAgentSourceTitle`): the title the
    // Copilot chat list shows (agent-host DB — the only carrier a *rename*
    // updates), else `workspace.yaml`'s `name` (possibly a whole multi-line
    // prompt — block scalar or escaped \r\n — of which only the first line is
    // the title; never surface the raw `|-` marker), else the first user turn.
    const title = copilotAgentSourceTitle(sessionId, meta) ?? (firstLine(firstUser) || 'Untitled Session');

    let createdAt = meta['created_at'] || firstTs;
    // `updated_at` is the chat's last **activity**, not "when Copilot last
    // rewrote `workspace.yaml`". That file stops being refreshed while the
    // session goes on — measured on real agent sessions it can lag the
    // transcript by weeks — so treating it as authoritative pinned a chat that
    // was used minutes ago to the day it started: the Sessions view sorted it
    // (and bucketed it, e.g. "Last Month") as an old chat, which is issue #112.
    // The newest fact wins: the metadata rewrite, the last timestamped event,
    // or the last timestamped message.
    const lastMessageTs = [...messages].reverse().find(m => typeof m.timestamp === 'string' && m.timestamp.length > 0)?.timestamp;
    let updatedAt = latestIso(meta['updated_at'], lastTs, lastMessageTs);
    if (!createdAt || !updatedAt) {
        // A transcript with no timestamps at all still has a write time. `mtime`
        // is only ever a *fallback*: a bulk touch (a backup tool, a checkout, a
        // restore) moves it past the conversation, so it must never outrank a
        // real event stamp.
        try {
            const mtime = fs.statSync(eventsFile).mtime.toISOString();
            if (!createdAt) { createdAt = mtime; }
            if (!updatedAt) { updatedAt = mtime; }
        } catch {
            // ignore — epoch fallback below
        }
    }
    // Creation is the floor: a producer with a skewed clock must not make a chat
    // look like it ended before it began.
    updatedAt = latestIso(updatedAt, createdAt);

    return {
        session: {
            id: sessionId,
            title,
            source: 'copilot',
            workspaceId: workspaceId ?? COPILOT_AGENT_WORKSPACE_ID,
            workspacePath,
            model,
            messages,
            filePath: eventsFile,
            fileSizeBytes,
            createdAt: createdAt ?? new Date(0).toISOString(),
            updatedAt: updatedAt ?? new Date(0).toISOString(),
            // Non-fatal problems (malformed lines) belong on the
            // session: the Sessions view renders them as a ⚠ badge + banner and
            // the cache persists them, so a damaged transcript stays visible
            // after a restart instead of only in the output channel.
            ...(errors.length > 0 ? { parseErrors: errors } : {}),
            // A capped transcript is a *different* fact: nothing failed to
            // parse, the rest was never read. Kept apart so the ✂ badge, the
            // reader banner and "Load all messages" (which re-reads the whole
            // file) can be driven by it without claiming an error.
            ...(truncated ? { truncated } : {}),
        },
        errors,
    };
}
