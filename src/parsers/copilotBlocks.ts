// src/parsers/copilotBlocks.ts
//
// Pure converters from VS Code Copilot Chat response parts to ChatWizard
// `MessageBlock`s.
//
// The session JSONL stores an ordered `response: ResponsePart[]` per request.
// Historically ChatWizard only kept the parts that carry prose
// (`{ value: string }` with no `kind`) and discarded everything else, which is
// exactly the data that explains what the agent did:
//
//   kind:"thinking"                  → reasoning text + generated title
//   kind:"toolInvocationSerialized"  → tool id, arguments, result, error
//   kind:"confirmation"              → "Continue to iterate?" prompts
//   kind:"progressTaskSerialized"    → "Recovered from a request error"
//   kind:"mcpServersStarting"        → MCP bootstrap notices
//
// plus the request-level `result` object:
//
//   result.errorDetails.message      → "Request Failed: 408 … user_request_timeout"
//   result.metadata.maxToolCallsExceeded → agent loop limit reached
//
// `kind:"codeblockUri"` / `kind:"undoStop"` are structural markers with no
// user-visible payload and stay out of the block list on purpose.

import {
    MessageCommandBlock,
    MessageFileEditBlock,
    MessageFileEditOperation,
    MessageNoticeBlock,
    MessageThinkingBlock,
    MessageToolBlock,
    MessageToolStatus,
} from '../types/index';
import {
    classifyAgentTool,
    extractCwd,
    extractFileEditPath,
    extractPatch,
    extractShell,
    fileOperationOf,
} from './agentToolMapping';
import { countEditLines, countPatchLines, diffBlockFilePath } from '../logs/diffText';
import {
    BlockPayloadLimits,
    DEFAULT_MAX_BLOCK_PAYLOAD_CHARS,
    payloadCap,
    truncatePayload as truncate,
} from './blockPayload';

/** Re-exported so existing callers/tests keep importing the cap from here. */
export { DEFAULT_MAX_BLOCK_PAYLOAD_CHARS };
export type { BlockPayloadLimits };

/** A raw Copilot response part — shape is loose: only `kind` is guaranteed. */
export interface RawResponsePart {
    kind?: string;
    value?: unknown;
    [key: string]: unknown;
}

function asNonEmptyString(value: unknown): string | undefined {
    if (typeof value !== 'string') { return undefined; }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

/** VS Code wraps UI strings in a `MarkdownString`-ish `{ value }` object. */
function uiString(value: unknown): string | undefined {
    if (typeof value === 'string') { return asNonEmptyString(value); }
    if (value && typeof value === 'object') {
        return asNonEmptyString((value as { value?: unknown }).value);
    }
    return undefined;
}

function epochToIso(value: unknown): string | undefined {
    return typeof value === 'number' && Number.isFinite(value)
        ? new Date(value).toISOString()
        : undefined;
}

/** Extract the rendered text of an error-ish field (`string`, `{ message }`, `{ value }`). */
function errorText(value: unknown): string | undefined {
    if (typeof value === 'string') { return asNonEmptyString(value); }
    if (value && typeof value === 'object') {
        const obj = value as { message?: unknown; value?: unknown; text?: unknown };
        return asNonEmptyString(obj.message)
            ?? asNonEmptyString(obj.value)
            ?? asNonEmptyString(obj.text);
    }
    return undefined;
}

/** `kind:"thinking"` → a reasoning block (the "Thought for 22s" chip). */
export function thinkingPartToBlock(part: RawResponsePart): MessageThinkingBlock | undefined {
    const text = asNonEmptyString(part.value) ?? '';
    const title = asNonEmptyString(part.generatedTitle);
    if (!text && !title) { return undefined; }

    const block: MessageThinkingBlock = { kind: 'thinking', text };
    if (title) { block.title = title; }
    const startedAt = epochToIso(part.reasoningStartedAt);
    if (startedAt) { block.startedAt = startedAt; }
    if (typeof part.reasoningDurationMs === 'number' && Number.isFinite(part.reasoningDurationMs)) {
        block.durationMs = part.reasoningDurationMs;
    }
    return block;
}

/** Render `toolSpecificData` (todo lists, terminal commands) as readable text. */
export function describeToolSpecificData(data: unknown): string | undefined {
    if (!data || typeof data !== 'object') { return undefined; }
    const typed = data as Record<string, unknown>;
    const dataKind = typed['kind'];

    if (dataKind === 'todoList' && Array.isArray(typed['todoList'])) {
        const lines = (typed['todoList'] as unknown[])
            .map((entry) => {
                if (!entry || typeof entry !== 'object') { return undefined; }
                const todo = entry as { title?: unknown; status?: unknown };
                const title = asNonEmptyString(todo.title);
                if (!title) { return undefined; }
                const status = typeof todo.status === 'string' ? todo.status : '';
                const marker = status === 'completed' ? '[x]'
                    : status === 'in-progress' ? '[~]'
                    : '[ ]';
                return `${marker} ${title}`;
            })
            .filter((line): line is string => line !== undefined);
        if (lines.length > 0) { return lines.join('\n'); }
        return undefined;
    }

    if (dataKind === 'terminal') {
        const commandLine = typed['commandLine'];
        if (commandLine && typeof commandLine === 'object') {
            const line = commandLine as { original?: unknown; toolEdited?: unknown };
            const command = asNonEmptyString(line.original) ?? asNonEmptyString(line.toolEdited);
            if (command) { return command; }
        }
        return undefined;
    }

    return undefined;
}


/**
 * `kind:"toolInvocationSerialized"` → a generic tool block.
 *
 * The part carries a JSON string in `value` (`{ tool: 'run_in_terminal',
 * arguments: { … } }`) plus UI metadata: `invocationMessage` (present
 * continuous), `pastTenseMessage` (what the chip shows once finished),
 * `toolSpecificData`, `resultDetails`, `resultError`, `isComplete`.
 */
export function toolPartToBlock(
    part: RawResponsePart,
    limits?: BlockPayloadLimits
): MessageToolBlock | undefined {
    let call: { tool?: unknown; name?: unknown; arguments?: unknown } | undefined;
    if (typeof part.value === 'string') {
        try {
            const parsed = JSON.parse(part.value) as unknown;
            if (parsed && typeof parsed === 'object') {
                call = parsed as { tool?: unknown; name?: unknown; arguments?: unknown };
            }
        } catch {
            // Malformed payload: keep the label/status the UI metadata still provides.
            call = undefined;
        }
    }

    const toolId = asNonEmptyString(part.toolId)
        ?? asNonEmptyString(call?.tool)
        ?? asNonEmptyString(call?.name);
    const invocationLabel = uiString(part.invocationMessage);
    const pastTense = uiString(part.pastTenseMessage);
    const label = pastTense ?? invocationLabel ?? toolId;
    if (!toolId && !label) { return undefined; }

    const block: MessageToolBlock = {
        kind: 'tool',
        toolId: toolId ?? '(unknown tool)',
        label: label ?? '(unknown tool)',
    };
    if (invocationLabel) { block.invocationLabel = invocationLabel; }

    const args = call?.arguments;
    if (args && typeof args === 'object' && !Array.isArray(args)) {
        let pretty: string;
        try {
            pretty = JSON.stringify(args, null, 2);
        } catch {
            pretty = String(args);
        }
        if (pretty && pretty !== '{}') {
            const capped = truncate(pretty, payloadCap(limits));
            block.input = capped.text;
            if (capped.truncated) { block.truncated = true; }
        }
    }

    const result = describeToolSpecificData(part.toolSpecificData)
        ?? uiString(part.summary)
        ?? errorText(part.resultDetails);
    if (result) { block.result = result; }

    const error = errorText(part.resultError);
    if (error) { block.error = error; }

    if (error) {
        block.status = 'error';
    } else if (part.isComplete === false) {
        block.status = 'running';
    } else if (part.isComplete === true) {
        block.status = 'ok';
    }

    const icon = part.icon && typeof part.icon === 'object'
        ? asNonEmptyString((part.icon as { id?: unknown }).id)
        : undefined;
    if (icon) { block.icon = icon; }

    const startedAt = epochToIso(part.startedAt);
    if (startedAt) { block.startedAt = startedAt; }
    const completedAt = epochToIso(part.completedAt);
    if (completedAt) { block.completedAt = completedAt; }

    if (part.isAttachedToThinking === true) { block.attachedToThinking = true; }

    return block;
}


/** `kind:"confirmation"` → the "Continue to iterate?" notice. */
export function confirmationPartToBlock(part: RawResponsePart): MessageNoticeBlock | undefined {
    const text = uiString(part.message);
    const title = asNonEmptyString(part.title);
    if (!text && !title) { return undefined; }
    const block: MessageNoticeBlock = {
        kind: 'notice',
        variant: 'confirmation',
        text: text ?? title ?? '',
    };
    if (title) { block.title = title; }
    return block;
}

/** `kind:"progressTaskSerialized"` → the progress notice ("Recovered from a request error"). */
export function progressPartToBlock(part: RawResponsePart): MessageNoticeBlock | undefined {
    const text = uiString(part.content);
    if (!text) { return undefined; }
    return { kind: 'notice', variant: 'progress', text };
}

/** `kind:"mcpServersStarting"` → MCP bootstrap notice. */
export function mcpPartToBlock(part: RawResponsePart): MessageNoticeBlock | undefined {
    const ids = Array.isArray(part.didStartServerIds)
        ? (part.didStartServerIds as unknown[]).filter((id): id is string => typeof id === 'string')
        : [];
    const text = ids.length > 0
        ? `Starting MCP servers: ${ids.join(', ')}`
        : 'Starting MCP servers';
    return { kind: 'notice', variant: 'mcp', text };
}

/**
 * Request-level payload the response parts cannot express:
 * the real network/upstream failure and the agent-loop limit.
 */
export function requestResultToNotices(result: unknown): MessageNoticeBlock[] {
    if (!result || typeof result !== 'object') { return []; }
    const typed = result as { errorDetails?: unknown; metadata?: unknown };
    const notices: MessageNoticeBlock[] = [];

    const errorDetails = typed.errorDetails;
    if (errorDetails && typeof errorDetails === 'object') {
        const details = errorDetails as { code?: unknown; message?: unknown };
        const text = asNonEmptyString(details.message);
        if (text) {
            const code = asNonEmptyString(details.code);
            notices.push({
                kind: 'notice',
                variant: 'error',
                title: code ? `Request failed (${code})` : 'Request failed',
                text,
            });
        }
    }

    const metadata = typed.metadata;
    if (metadata && typeof metadata === 'object'
        && (metadata as { maxToolCallsExceeded?: unknown }).maxToolCallsExceeded === true) {
        notices.push({
            kind: 'notice',
            variant: 'limit',
            title: 'Agent stopped',
            text: 'The agent reached its tool-call limit (see `chat.agent.maxRequests`).',
        });
    }

    return notices;
}

/**
 * Plain-text rendering of a block list — used for `data-raw` (copy-as-reference)
 * and as the export fallback so reasoning/tool activity is never dropped.
 * Re-exported from `utils/messageBlocks` (single implementation).
 */
export { blocksToPlainText } from '../utils/messageBlocks';

/**
 * Request-level `contentReferences` → one notice listing the context the prompt
 * carried (attached files, instruction files, symbols). Explains why the model
 * "already knew" something; previously discarded along with the rest.
 */
export function requestReferencesToBlock(request: { contentReferences?: unknown }): MessageNoticeBlock | undefined {
    const refs = request.contentReferences;
    if (!Array.isArray(refs) || refs.length === 0) { return undefined; }

    const names: string[] = [];
    for (const ref of refs) {
        if (!ref || typeof ref !== 'object') { continue; }
        const inner = (ref as { reference?: unknown }).reference;
        const target = inner && typeof inner === 'object' ? inner as Record<string, unknown> : undefined;
        if (!target) { continue; }
        const explicitName = asNonEmptyString(target['name']);
        const fsPath = asNonEmptyString(target['fsPath']) ?? asNonEmptyString(target['path']);
        const baseName = fsPath ? fsPath.split(/[\\/]/).pop() : undefined;
        const label = explicitName ?? baseName;
        if (label && !names.includes(label)) { names.push(label); }
    }

    if (names.length === 0) { return undefined; }
    return {
        kind: 'notice',
        variant: 'reference',
        title: `Context attached (${names.length})`,
        text: names.join('\n'),
    };
}


/**
 * Extract the code a `textEditGroup` part stands for (inline edit → fenced code).
 *
 * Shared by the session parser (which splices it into the prose) and by
 * {@link turnProducesMessage} so both agree that the turn is renderable.
 */
export function textEditGroupContent(
    part: RawResponsePart
): { lang: string; content: string } | undefined {
    const editsRaw = Array.isArray(part['edits']) ? part['edits'] as unknown[] : [];
    const edits = editsRaw.flatMap((group) => (Array.isArray(group) ? group : [group])) as Array<Record<string, unknown>>;
    const content = edits
        .map((edit) => (typeof edit['text'] === 'string' ? edit['text'] : ''))
        .join('')
        .trim();
    if (!content) { return undefined; }

    const uriObj = part['uri'] as Record<string, unknown> | undefined;
    const fsPath = (uriObj?.['fsPath'] as string | undefined) ?? (uriObj?.['path'] as string | undefined) ?? '';
    const ext = fsPath.split('.').pop()?.toLowerCase() ?? '';
    const LANG: Record<string, string> = {
        ts: 'typescript', js: 'javascript', tsx: 'typescript',
        jsx: 'javascript', py: 'python', rs: 'rust', go: 'go',
        java: 'java', cs: 'csharp', cpp: 'cpp', c: 'c',
        md: 'markdown', json: 'json', yaml: 'yaml', yml: 'yaml',
        html: 'html', css: 'css', sh: 'bash', ps1: 'powershell',
        mjs: 'javascript', cjs: 'javascript',
    };
    return { lang: LANG[ext] ?? ext, content };
}

/**
 * Decide whether a Copilot turn produces an assistant message in the reader.
 *
 * **Single source of truth.** The session parser (`parsers/copilot.ts`) decides
 * with it whether a turn becomes a `messages[]` entry, and the message index it
 * assigns is exactly what `logs/projectSessionToEvents.ts` stamps on every
 * `LogEvent` (which the reader uses to attach its per-turn "Commands" chip).
 * While two implementations drifted, a turn that reasoned and called tools
 * without prose existed in the reader but not in the log numbering — every
 * later event pointed at the wrong turn.
 */
export function turnProducesMessage(
    parts: unknown[],
    result?: unknown,
    contentReferences?: unknown,
    limits?: BlockPayloadLimits
): boolean {
    if (requestResultToNotices(result).length > 0) { return true; }
    if (requestReferencesToBlock({ contentReferences })) { return true; }

    for (const raw of parts) {
        if (!raw || typeof raw !== 'object') { continue; }
        const part = raw as RawResponsePart;

        // Prose: a value string with no `kind`.
        if (part.kind === undefined) {
            if (typeof part.value === 'string' && part.value.trim().length > 0) { return true; }
            continue;
        }

        switch (part.kind) {
            case 'thinking':
                if (thinkingPartToBlock(part)) { return true; }
                break;
            case 'toolInvocationSerialized':
                if (toolPartToBlock(part, limits)) { return true; }
                break;
            case 'confirmation':
                if (confirmationPartToBlock(part)) { return true; }
                break;
            case 'progressTaskSerialized':
                if (progressPartToBlock(part)) { return true; }
                break;
            case 'mcpServersStarting':
                return true;
            case 'textEditGroup':
                if (textEditGroupContent(part)) { return true; }
                break;
            default:
                // undoStop / codeblockUri / inlineReference: no message of their own.
                break;
        }
    }

    return false;
}


// ---------------------------------------------------------------------------
// Tool invocations → command / fileEdit blocks
// ---------------------------------------------------------------------------
//
// A Copilot tool invocation is persisted in two on-disk generations, both of
// which must be understood:
//
//   legacy:  { kind, value: '{"tool":"run_in_terminal","arguments":{…}}' }
//   current: { kind, toolId, invocationMessage, pastTenseMessage,
//              toolSpecificData, resultError, isComplete, … }   ← no `value`
//
// Reading only `value` silently dropped every tool call of every session
// written by current Copilot builds. This module is the one place that reads
// both, so the reader and the Commands view can never disagree again.

/** `[](file:///c%3A/src/a.ts)` links embedded in a tool's UI message. */
const RE_EMPTY_FILE_LINK = /\[\]\((file:[^)]+)\)/g;
/** `file:///…` keys of a message's `uris` map. */
const RE_FILE_SCHEME = /^file:\/\//i;
/** UUID-shaped terminal/session correlation id (matches `[Terminal <uuid> …]`). */
const RE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Decode a `file://` URI into a filesystem path. */
export function fileUriToPath(uri: string): string | undefined {
    let decoded = uri;
    try {
        decoded = decodeURIComponent(uri);
    } catch {
        // Keep the raw form when it is not valid percent-encoding.
    }
    const withoutScheme = decoded.replace(RE_FILE_SCHEME, '');
    if (withoutScheme.length === 0) { return undefined; }
    // `/c:/src/a.ts` → `c:/src/a.ts`
    return /^\/[a-zA-Z]:/.test(withoutScheme) ? withoutScheme.slice(1) : withoutScheme;
}

/** Collect file paths from a UI message's `uris` map and its inline links. */
export function filePathsFromUiMessage(message: unknown): string[] {
    if (!message || typeof message !== 'object') { return []; }
    const paths: string[] = [];

    const uris = (message as { uris?: unknown }).uris;
    if (uris && typeof uris === 'object') {
        for (const key of Object.keys(uris as Record<string, unknown>)) {
            if (RE_FILE_SCHEME.test(key)) {
                const path = fileUriToPath(key);
                if (path && !paths.includes(path)) { paths.push(path); }
            }
        }
    }

    const text = uiString(message);
    if (text) {
        RE_EMPTY_FILE_LINK.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = RE_EMPTY_FILE_LINK.exec(text)) !== null) {
            const path = fileUriToPath(match[1]);
            if (path && !paths.includes(path)) { paths.push(path); }
        }
    }

    return paths;
}

/**
 * True when a legacy `value` payload exists but is not a JSON object, i.e. the
 * record is malformed and the caller should report a parse error for it.
 */
export function hasInvalidInvocationPayload(part: RawResponsePart): boolean {
    if (typeof part.value !== 'string') { return false; }
    try {
        const parsed = JSON.parse(part.value) as unknown;
        return !(parsed !== null && typeof parsed === 'object');
    } catch {
        return true;
    }
}


/** Normalized view of a `toolInvocationSerialized` response part. */
export interface CopilotToolInvocation {
    /** Tool id (`run_in_terminal`, `copilot_createFile`, `manage_todo_list`, …). */
    toolName: string;
    /** Arguments — from the legacy `value` JSON, or synthesized from `toolSpecificData`. */
    args: Record<string, unknown>;
    /** File paths the invocation touched (current format carries them only in UI messages). */
    filePaths: string[];
    /** Command text carried by `toolSpecificData.kind === 'terminal'`. */
    commandText?: string;
    /** Terminal id the later `[Terminal … notification]` turn refers to. */
    correlationId?: string;
    /** Chip label (past tense when the tool finished). */
    label: string;
    /** Present-continuous label the tool showed while running, when logged. */
    invocationLabel?: string;
    /** Failure text, when the call failed. */
    error?: string;
    /** Terminal state of the call, when known. */
    status?: MessageToolStatus;
    /** ISO timestamp the call started, when logged. */
    startedAt?: string;
    /** ISO timestamp the call completed, when logged. */
    completedAt?: string;
    /** Icon id the source tool used (codicon name), when logged. */
    icon?: string;
    /** True when the source tool attached the call to the preceding thinking block. */
    attachedToThinking?: boolean;
    /** What the invocation means: command, file mutation, patch, or plain tool. */
    kind: 'command' | 'fileOp' | 'diff' | 'tool';
}

/**
 * Normalize one `toolInvocationSerialized` response part.
 * Returns `undefined` when the part carries no usable signal at all.
 */
export function parseCopilotToolInvocation(part: RawResponsePart): CopilotToolInvocation | undefined {
    let call: { tool?: unknown; name?: unknown; arguments?: unknown } | undefined;
    if (typeof part.value === 'string') {
        try {
            const parsed = JSON.parse(part.value) as unknown;
            if (parsed && typeof parsed === 'object') {
                call = parsed as { tool?: unknown; name?: unknown; arguments?: unknown };
            }
        } catch {
            call = undefined;
        }
    }

    const toolId = asNonEmptyString(part.toolId)
        ?? asNonEmptyString(call?.tool)
        ?? asNonEmptyString(call?.name);
    const invocationLabel = uiString(part.invocationMessage);
    const pastTense = uiString(part.pastTenseMessage);
    const label = pastTense ?? invocationLabel ?? toolId;
    if (!toolId && !label) { return undefined; }

    const args: Record<string, unknown> = (
        call?.arguments !== undefined && typeof call.arguments === 'object' && !Array.isArray(call.arguments)
    ) ? { ...(call.arguments as Record<string, unknown>) } : {};

    let commandText: string | undefined;
    let correlationId: string | undefined;

    const specific = part.toolSpecificData;
    if (specific && typeof specific === 'object') {
        const data = specific as Record<string, unknown>;
        if (data['kind'] === 'terminal') {
            const commandLine = data['commandLine'];
            if (commandLine && typeof commandLine === 'object') {
                const line = commandLine as { original?: unknown; toolEdited?: unknown };
                const command = asNonEmptyString(line.original) ?? asNonEmptyString(line.toolEdited);
                if (command) {
                    commandText = command;
                    if (typeof args['command'] !== 'string') { args['command'] = command; }
                }
            }
            const terminalSessionId = data['terminalToolSessionId'];
            if (typeof terminalSessionId === 'string' && RE_UUID.test(terminalSessionId)) {
                correlationId = terminalSessionId;
            }
        } else if (data['kind'] === 'todoList' && Array.isArray(data['todoList']) && args['todos'] === undefined) {
            args['todos'] = data['todoList'];
        }
    }

    const filePaths = [
        ...filePathsFromUiMessage(part.invocationMessage),
        ...filePathsFromUiMessage(part.pastTenseMessage),
    ].filter((path, index, all) => all.indexOf(path) === index);

    const hasValidLegacyPayload = typeof part.value === 'string' && call !== undefined;
    const hasSignal = toolId !== undefined
        || hasValidLegacyPayload
        || Object.keys(args).length > 0
        || filePaths.length > 0;
    if (!hasSignal) { return undefined; }

    const error = errorText(part.resultError);
    const resolvedToolName = toolId ?? '(unknown tool)';
    let kind = classifyAgentTool(resolvedToolName);
    // A terminal invocation is a command even when its tool id is unknown.
    if (commandText) { kind = 'command'; }

    const invocation: CopilotToolInvocation = {
        toolName: resolvedToolName,
        args,
        filePaths,
        label: label ?? '(unknown tool)',
        kind,
    };
    if (commandText) { invocation.commandText = commandText; }
    if (correlationId) { invocation.correlationId = correlationId; }
    if (invocationLabel) { invocation.invocationLabel = invocationLabel; }
    if (error) {
        invocation.error = error;
        invocation.status = 'error';
    } else if (part.isComplete === false) {
        invocation.status = 'running';
    } else if (part.isComplete === true) {
        invocation.status = 'ok';
    }

    const iconObj = part.icon && typeof part.icon === 'object'
        ? part.icon as Record<string, unknown>
        : undefined;
    const icon = asNonEmptyString(iconObj?.['id']);
    if (icon) { invocation.icon = icon; }

    const startedAt = epochToIso(part.startedAt);
    if (startedAt) { invocation.startedAt = startedAt; }
    const completedAt = epochToIso(part.completedAt);
    if (completedAt) { invocation.completedAt = completedAt; }

    if (part.isAttachedToThinking === true) { invocation.attachedToThinking = true; }

    return invocation;
}


/** `MessageToolBlock` for a tool call that is neither a command nor a file mutation. */
export function toolBlockFromInvocation(
    invocation: CopilotToolInvocation,
    limits?: BlockPayloadLimits
): MessageToolBlock {
    const block: MessageToolBlock = {
        kind: 'tool',
        toolId: invocation.toolName,
        label: invocation.label,
    };
    if (invocation.invocationLabel) { block.invocationLabel = invocation.invocationLabel; }
    if (Object.keys(invocation.args).length > 0) {
        let pretty: string;
        try {
            pretty = JSON.stringify(invocation.args, null, 2);
        } catch {
            pretty = String(invocation.args);
        }
        if (pretty && pretty !== '{}') {
            const capped = truncate(pretty, payloadCap(limits));
            block.input = capped.text;
            if (capped.truncated) { block.truncated = true; }
        }
    }
    if (invocation.error) { block.error = invocation.error; }
    if (invocation.status) { block.status = invocation.status; }
    if (invocation.icon) { block.icon = invocation.icon; }
    if (invocation.startedAt) { block.startedAt = invocation.startedAt; }
    if (invocation.completedAt) { block.completedAt = invocation.completedAt; }
    if (invocation.attachedToThinking) { block.attachedToThinking = true; }
    return block;
}

/** Command text of an invocation, from any of the shapes Copilot persists. */
function invocationCommandText(invocation: CopilotToolInvocation): string | undefined {
    if (invocation.commandText) { return invocation.commandText; }
    for (const key of ['command', 'commandText', 'cmd', 'script', 'shellCommand']) {
        const candidate = invocation.args[key];
        if (typeof candidate === 'string' && candidate.trim().length > 0) {
            const text = candidate.trim();
            const extra = invocation.args['args'];
            if (Array.isArray(extra)) {
                const parts = extra.filter((p): p is string => typeof p === 'string' && p.trim().length > 0);
                if (parts.length > 0) { return [text, ...parts].join(' '); }
            }
            return text;
        }
    }
    return undefined;
}

/**
 * `command` block for a shell-invoking tool call.
 * Returns `undefined` when no command text can be recovered.
 */
export function commandBlockFromInvocation(
    invocation: CopilotToolInvocation,
    limits?: BlockPayloadLimits
): MessageCommandBlock | undefined {
    const commandText = invocationCommandText(invocation);
    if (!commandText) { return undefined; }

    const block: MessageCommandBlock = { kind: 'command', commandText, toolId: invocation.toolName };
    const cwd = extractCwd(invocation.args);
    if (cwd) { block.cwd = cwd; }
    const shell = extractShell(invocation.args);
    if (shell) { block.shell = shell; }
    if (invocation.startedAt) { block.startedAt = invocation.startedAt; }
    if (invocation.completedAt) { block.completedAt = invocation.completedAt; }

    // Some tools log the captured output in their arguments; keep it capped at
    // half the block budget (§6.3 — command output gets `1/2 ×` the knob).
    const output = asNonEmptyString(invocation.args['output']);
    if (output) {
        const capped = truncate(output, Math.max(500, Math.floor(payloadCap(limits) / 2)));
        block.output = capped.text;
        if (capped.truncated) { block.truncated = true; }
    }
    if (invocation.error) { block.errorText = invocation.error; }
    return block;
}

/** File path an invocation mutated, preferring arguments over UI-message URIs. */
function invocationFilePath(invocation: CopilotToolInvocation): string | undefined {
    return extractFileEditPath(invocation.args)
        ?? invocation.filePaths[invocation.filePaths.length - 1];
}

/** Previous path of a move/rename invocation, when logged. */
function invocationOldPath(invocation: CopilotToolInvocation): string | undefined {
    const explicit = asNonEmptyString(invocation.args['oldPath'])
        ?? asNonEmptyString(invocation.args['previousPath'])
        ?? asNonEmptyString(invocation.args['sourcePath']);
    if (explicit) { return explicit; }
    return invocation.filePaths.length > 1 ? invocation.filePaths[0] : undefined;
}

/**
 * `fileEdit` block for a file-mutating / patch tool call.
 * Returns `undefined` when no target path can be recovered.
 */
export function fileEditBlockFromInvocation(
    invocation: CopilotToolInvocation
): MessageFileEditBlock | undefined {
    const filePath = invocationFilePath(invocation);
    if (!filePath) { return undefined; }

    const operation: MessageFileEditOperation = invocation.kind === 'fileOp'
        ? (fileOperationOf(invocation.toolName) as MessageFileEditOperation)
        : 'patch';
    const block: MessageFileEditBlock = {
        kind: 'fileEdit',
        operation,
        filePath,
        toolId: invocation.toolName,
    };
    if (operation === 'move' || operation === 'rename') {
        const oldPath = invocationOldPath(invocation);
        if (oldPath) { block.oldPath = oldPath; }
    }
    // A patch tool that hands over its patch text (Copilot agent mode's
    // `apply_patch`, Cline's `apply_diff`) carries the change itself. Without
    // this the block is a `patch` file operation with no diff — and the Diff
    // Explorer deliberately hides `patch` operations that already have a diff
    // event, so the change would be invisible there. The payload must actually
    // look like a patch: a whole-file `content` argument is not a diff.
    const payload = operation === 'patch' ? extractPatch(invocation.args) : undefined;
    if (payload && diffBlockFilePath(payload) !== undefined) {
        block.diffText = payload;
        const counts = countPatchLines(payload);
        block.addedLines = counts.added;
        block.removedLines = counts.removed;
    }
    return block;
}


/**
 * `fileEdit` block for a `textEditGroup` response part: the raw `edits` are
 * kept so a unified diff can still be rendered (Diff Explorer), while the
 * fenced code stays in the prose for content parity.
 */
export function fileEditBlockFromEditGroup(
    part: RawResponsePart,
    operation: MessageFileEditOperation = 'patch'
): MessageFileEditBlock | undefined {
    const uriObj = part['uri'] as Record<string, unknown> | undefined;
    const filePath = asNonEmptyString(uriObj?.['fsPath']) ?? asNonEmptyString(uriObj?.['path']);
    if (!filePath) { return undefined; }

    const block: MessageFileEditBlock = { kind: 'fileEdit', operation, filePath };

    const rawEdits = part['edits'];
    if (Array.isArray(rawEdits)) {
        const edits: Array<{ startLine?: number; endLine?: number; text?: string }> = [];
        for (const group of rawEdits) {
            const groupEdits = Array.isArray(group) ? group : [group];
            for (const edit of groupEdits) {
                if (!edit || typeof edit !== 'object') { continue; }
                const typed = edit as {
                    range?: { startLineNumber?: number; endLineNumber?: number };
                    text?: unknown;
                };
                const entry: { startLine?: number; endLine?: number; text?: string } = {};
                if (typeof typed.range?.startLineNumber === 'number') {
                    entry.startLine = typed.range.startLineNumber;
                }
                if (typeof typed.range?.endLineNumber === 'number') {
                    entry.endLine = typed.range.endLineNumber;
                }
                if (typeof typed.text === 'string') { entry.text = typed.text; }
                edits.push(entry);
            }
        }
        if (edits.length > 0) {
            block.edits = edits;
            const counts = countEditLines(rawEdits);
            block.addedLines = counts.added;
            block.removedLines = counts.removed;
        }
    }

    return block;
}

/** Operation a `textEditGroup`'s `value.action` describes (`created`, `moved`, …). */
export function editGroupOperation(value: unknown): MessageFileEditOperation {
    const action = typeof value === 'object' && value !== null
        ? (value as { action?: unknown }).action
        : undefined;
    if (typeof action === 'string') {
        const normalized = action.trim().toLowerCase();
        if (normalized === 'created' || normalized === 'create' || normalized === 'new') { return 'create'; }
        if (normalized === 'deleted' || normalized === 'delete' || normalized === 'removed') { return 'delete'; }
        if (normalized === 'moved' || normalized === 'move') { return 'move'; }
        if (normalized === 'renamed' || normalized === 'rename') { return 'rename'; }
        if (normalized === 'mkdir' || normalized === 'createdirectory' || normalized === 'create_directory') { return 'mkdir'; }
    }
    return 'patch';
}


// ---------------------------------------------------------------------------
// Terminal notifications — the only place Copilot records an exit code
// ---------------------------------------------------------------------------

export type TerminalNotificationState = 'completed' | 'failed' | 'running' | 'unknown';

export interface ParsedTerminalNotification {
    /** Terminal uuid referenced by the notification. */
    terminalId: string;
    state: TerminalNotificationState;
    /** Numeric process exit code, when the body carries one. */
    exitCode?: number;
}

/**
 * Parses a Copilot "terminal notification" user-turn message such as
 *
 *   [Terminal 7b3a4f9e-…-ef0123456789 notification: command completed with exit code 0]
 *
 * Returns undefined for text that is not a terminal notification.
 */
export function parseTerminalNotification(text: string | undefined): ParsedTerminalNotification | undefined {
    if (!text) { return undefined; }
    const match = /^\[Terminal\s+([0-9a-fA-F-]+)\s+notification:\s*(.+?)\s*\]$/i.exec(text.trim());
    if (!match) { return undefined; }

    const body = match[2] ?? '';
    const exitMatch = /\bexit code\s+(-?\d+)\b/i.exec(body);
    const exitCode = exitMatch ? Number(exitMatch[1]) : undefined;

    let state: TerminalNotificationState;
    // A nonzero exit code is the authoritative "failed" signal, even when the
    // body says "command completed with exit code N".
    if (exitCode !== undefined && exitCode !== 0) {
        state = 'failed';
    } else if (/command completed/i.test(body) || /command finished/i.test(body)) {
        state = 'completed';
    } else if (/command failed/i.test(body)) {
        state = 'failed';
    } else if (/command started/i.test(body) || /still running/i.test(body) || /command running/i.test(body)) {
        state = 'running';
    } else {
        state = 'unknown';
    }

    return { terminalId: match[1], state, exitCode };
}

/**
 * True when a turn's message is a terminal notification — housekeeping rather
 * than a real user prompt. Those turns produce no user message, but they *do*
 * carry the exit code of the command they refer to.
 */
export function isTerminalNotification(text: string | undefined): boolean {
    return /^\[Terminal\s+[0-9a-fA-F-]+\s+notification:/i.test(text ?? '');
}

/** `notice` block for a terminal notification that matched no command. */
export function terminalNotificationToBlock(notification: ParsedTerminalNotification): MessageNoticeBlock {
    const exit = notification.exitCode !== undefined ? ` (exit code ${notification.exitCode})` : '';
    return {
        kind: 'notice',
        variant: 'terminal',
        title: 'Terminal',
        text: `Command ${notification.state}${exit} — [Terminal ${notification.terminalId}].`,
    };
}

