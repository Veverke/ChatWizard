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
    MessageNoticeBlock,
    MessageThinkingBlock,
    MessageToolBlock,
} from '../types/index';
/** A raw Copilot response part — shape is loose: only `kind` is guaranteed. */
export interface RawResponsePart {
    kind?: string;
    value?: unknown;
    [key: string]: unknown;
}

/** Cap on pretty-printed tool arguments kept per block, when the caller passes no limit. */
const MAX_INPUT_CHARS = 8_000;

/**
 * Default cap for a single block payload. Mirrors the `chatwizard.maxBlockPayloadChars`
 * setting default; parsers receive the configured value, this is the fallback used by
 * unit tests and by any caller that does not pass options.
 */
export const DEFAULT_MAX_BLOCK_PAYLOAD_CHARS = MAX_INPUT_CHARS;

/** Optional limits accepted by the block builders. */
export interface BlockPayloadLimits {
    /** Max characters kept per tool/reasoning payload (head + tail). */
    maxBlockPayloadChars?: number;
}

/** Resolve the effective cap from caller options. */
function payloadCap(limits?: BlockPayloadLimits): number {
    const configured = limits?.maxBlockPayloadChars;
    return typeof configured === 'number' && Number.isFinite(configured) && configured >= 500
        ? Math.floor(configured)
        : DEFAULT_MAX_BLOCK_PAYLOAD_CHARS;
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
 * Shorten `text` to `limit` chars, keeping the head **and** the tail (errors and
 * summaries usually live at one end). Reports whether it cut anything so the
 * caller can flag the block as truncated.
 */
function truncate(text: string, limit: number): { text: string; truncated: boolean } {
    if (text.length <= limit) { return { text, truncated: false }; }
    const tail = Math.min(1_000, Math.floor(limit / 4));
    const head = limit - tail;
    return {
        text: `${text.slice(0, head)}\n… (truncated)\n${text.slice(-tail)}`,
        truncated: true,
    };
}

/**
 * `kind:"toolInvocationSerialized"` → a tool block.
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
 * **Single source of truth.** Both the session parser (`parsers/copilot.ts`) and
 * the Commands-view log adapter (`logs/adapters/copilotLogAdapter.ts`) must agree
 * on this: the adapter stamps `LogEvent.messageIndex` with the reader's message
 * numbering, and the reader attaches its per-turn "Commands" chip by that index.
 * While the two implementations drifted, a turn that reasoned and called tools
 * without prose existed in the reader but not in the log numbering — every later
 * event pointed at the wrong turn.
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


