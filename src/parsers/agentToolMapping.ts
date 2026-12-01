/**
 * src/parsers/agentToolMapping.ts
 *
 * Shared tool vocabulary for every source that describes a tool call as
 * `name` + `arguments`:
 *
 *   - Cline 4.x / Roo Code — `tool_use` / `tool_result` content parts;
 *   - Copilot agent host   — `tool.execution_start` / `tool.execution_complete`;
 *   - Windsurf             — structured `toolCalls` in a Cascade message;
 *   - Antigravity          — `tool_calls` in an `overview.txt` step.
 *
 * Keeping the vocabulary in one place means the parsers agree on what counts
 * as a command, a file operation, a diff or a plain tool call — so they all
 * produce the same `command` / `fileEdit` / `tool` blocks, and the Commands
 * view inherits the agreement for free (it projects blocks, it never
 * re-classifies tool names).
 */

import { diffBlockFilePath } from '../logs/diffText';

/** What a tool invocation means for the watch-logs schema. */
export type AgentToolKind = 'command' | 'fileOp' | 'diff' | 'tool';

/** Normalize a tool name for lookups (`Run_Commands` → `run_commands`). */
export function normalizeToolName(name: string | undefined): string {
    return (name ?? '').trim().toLowerCase();
}

/**
 * Tools that execute a shell command.
 *
 * Two vocabularies live here because two Copilot artifacts do:
 *
 *   - the VS Code chat transcript (`run_in_terminal`, `execute_command`, …), and
 *   - the **agent host** (`~/.copilot/session-state/<id>/events.jsonl`), whose
 *     tool set is named after the shell it drives: `powershell` on Windows,
 *     `bash` / `sh` / `zsh` elsewhere.
 *
 * Missing the agent-host names is not cosmetic: an unclassified tool becomes a
 * generic `tool` block, which projects to a `toolCall` event and **no**
 * `command` event — so Terminal Commands reads 0 for every agent-host session
 * while the Unified Timeline still lists the calls (measured on this machine:
 * 1 216 `powershell` calls in one Selling chat, 0 command events).
 */
const COMMAND_TOOLS = new Set([
    'run_commands',
    'run_command',
    'execute_command',
    'executecommand',
    'run_in_terminal',
    'runinterminal',
    'terminal',
    'shell',
    'bash',
    'sh',
    'zsh',
    'pwsh',
    'powershell',
    'run_terminal_cmd',
    'runterminalcmd',
    'execute_terminal_command',
    'run_terminal_command',
    'run_powershell',
    'run_shell_command',
    'shell_command',
    'execute_shell_command',
]);

export type AgentFileOperation = 'create' | 'delete' | 'move' | 'rename' | 'mkdir' | 'patch';

/** Tools that mutate the file system without an explicit patch payload. */
const FILE_OP_TOOLS: Readonly<Record<string, AgentFileOperation>> = {
    // Copilot agent host (`~/.copilot/session-state/<id>/events.jsonl`) names its
    // editor tools after the verbs a model uses: `create { path, file_text }`
    // and `edit { path, old_str, new_str }`. Both were landing as generic `tool`
    // blocks, so a Selling chat with 567 `edit` + 136 `create` calls produced
    // zero file operations and zero diffs (i.e. an empty Diff Explorer).
    create: 'create',
    edit: 'patch',
    write_to_file: 'patch',
    writefile: 'patch',
    create_new_file: 'create',
    createnewfile: 'create',
    new_file: 'create',
    create_file: 'create',
    createfile: 'create',
    insert_edit_into_file: 'patch',
    replace_string_in_file: 'patch',
    edit_file: 'patch',
    editfile: 'patch',
    editor: 'patch',
    delete_file: 'delete',
    deletefile: 'delete',
    remove_file: 'delete',
    move_file: 'move',
    movefile: 'move',
    rename_file: 'rename',
    renamefile: 'rename',
    mkdir: 'mkdir',
    make_directory: 'mkdir',
    create_directory: 'mkdir',
    createdirectory: 'mkdir',
    // Copilot Chat ≥ 0.7x persists these ids for its own edit tools.
    copilot_createfile: 'create',
    copilot_createdirectory: 'mkdir',
    copilot_deletefile: 'delete',
    copilot_replacestring: 'patch',
    copilot_multireplacestring: 'patch',
    copilot_insertedit: 'patch',
};

/** Tools whose arguments carry an explicit unified diff / patch payload. */
const DIFF_TOOLS = new Set([
    'apply_patch',
    'applypatch',
    'apply_diff',
    'applydiff',
    'patch_tool',
    'patchtool',
]);

/** Classify a tool invocation. Unknown tools are plain tool calls. */
export function classifyAgentTool(name: string | undefined): AgentToolKind {
    const key = normalizeToolName(name);
    if (COMMAND_TOOLS.has(key)) { return 'command'; }
    if (DIFF_TOOLS.has(key)) { return 'diff'; }
    if (FILE_OP_TOOLS[key] !== undefined) { return 'fileOp'; }
    return 'tool';
}

/** File-operation kind for a tool name (`create`, `patch`, …). */
export function fileOperationOf(name: string | undefined): AgentFileOperation {
    return FILE_OP_TOOLS[normalizeToolName(name)] ?? 'patch';
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : undefined;
}

function firstString(...values: unknown[]): string | undefined {
    for (const value of values) {
        if (typeof value === 'string' && value.trim().length > 0) { return value; }
    }
    return undefined;
}

/**
 * Extract the shell command(s) from a tool invocation's arguments.
 * Handles `command`, `commandLine`, `commandString`, `commands: string[]`.
 */
export function extractCommands(input: unknown): string[] {
    const args = asRecord(input);
    if (!args) { return []; }

    const single = firstString(args['command'], args['commandLine'], args['commandString'], args['cmd']);
    if (single) { return [single]; }

    const list = args['commands'];
    if (Array.isArray(list)) {
        return list.filter((c): c is string => typeof c === 'string' && c.trim().length > 0);
    }
    return [];
}

/** Extract the affected file path from a tool invocation's arguments. */
export function extractFilePath(input: unknown): string | undefined {
    const args = asRecord(input);
    if (!args) { return undefined; }
    return firstString(
        args['path'],
        args['filePath'],
        args['file_path'],
        args['absolute_path'],
        args['AbsolutePath'],
        args['target_file'],
        args['file'],
        args['fileName'],
    );
}

/**
 * File path a file-mutating tool invocation targets.
 *
 * Prefers an explicit path argument (`create { path, file_text }`,
 * `edit { path, old_str, new_str }`, `write_to_file { path }`). A patch-only
 * call carries the target inside the patch text instead — Copilot's agent host
 * `apply_patch` passes `*** Begin Patch` as the whole argument — so the patch
 * header is the fallback. Without it every such change is grouped under
 * `(unknown)` in the Diff Explorer, hiding the file the patch names.
 */
export function extractFileEditPath(input: unknown): string | undefined {
    const explicit = extractFilePath(input);
    if (explicit) { return explicit; }
    const patch = extractPatch(input);
    return patch ? diffBlockFilePath(patch) : undefined;
}

/** Extract the working directory a command ran in, when logged. */
export function extractCwd(input: unknown): string | undefined {
    const args = asRecord(input);
    if (!args) { return undefined; }
    return firstString(
        args['cwd'],
        args['workingDirectory'],
        args['working_directory'],
        args['workdir'],
        args['directory'],
    );
}

/** Extract the shell that ran a command, when logged. */
export function extractShell(input: unknown): string | undefined {
    const args = asRecord(input);
    if (!args) { return undefined; }
    return firstString(args['shell'], args['shellType']);
}

/** Extract a unified diff / patch payload from a tool invocation's arguments. */
export function extractPatch(input: unknown): string | undefined {
    // Some tools (e.g. Copilot's `apply_patch`) pass the patch itself as the
    // raw argument string rather than as a `{ patch }` object.
    if (typeof input === 'string') { return firstString(input); }
    const args = asRecord(input);
    if (!args) { return undefined; }
    return firstString(args['diff'], args['patch'], args['input'], args['contents'], args['content']);
}

/** Extract a search/replace pair (Cline/Roo `editor` style edits). */
export function extractSearchReplace(input: unknown): { search: string; replace: string } | undefined {
    const args = asRecord(input);
    if (!args) { return undefined; }
    const search = firstString(args['old_text'], args['old_str'], args['oldString'], args['search'], args['find']);
    const replace = firstString(args['new_text'], args['new_str'], args['newString'], args['replace'], args['replacement']);
    if (search === undefined && replace === undefined) { return undefined; }
    return { search: search ?? '', replace: replace ?? '' };
}

/**
 * Extract a whole-file `content` payload (create/write tools).
 *
 * `file_text` is the Copilot agent-host spelling (`create { path, file_text }`);
 * the rest are the VS Code chat / Cline / Windsurf spellings.
 */
export function extractContent(input: unknown): string | undefined {
    const args = asRecord(input);
    if (!args) { return undefined; }
    return firstString(
        args['content'],
        args['contents'],
        args['file_text'],
        args['text'],
        args['new_text'],
    );
}

/** Cap a captured output string (keeps stored payloads small). */
export function capOutput(text: string | undefined, max: number): string | undefined {
    if (typeof text !== 'string') { return undefined; }
    const trimmed = text.trim();
    if (trimmed.length === 0) { return undefined; }
    return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

/** Coerce an arbitrary tool-result payload into a printable summary string. */
export function resultToText(result: unknown): string | undefined {
    if (result === undefined || result === null) { return undefined; }
    if (typeof result === 'string') { return result; }
    if (Array.isArray(result)) {
        const parts = result
            .map((entry) => {
                const rec = asRecord(entry);
                if (!rec) { return typeof entry === 'string' ? entry : ''; }
                return firstString(rec['result'], rec['output'], rec['content'], rec['text'], rec['stdout']) ?? '';
            })
            .filter((part) => part.trim().length > 0);
        return parts.length > 0 ? parts.join('\n') : undefined;
    }
    const rec = asRecord(result);
    if (!rec) { return undefined; }
    const direct = firstString(rec['result'], rec['output'], rec['content'], rec['text'], rec['stdout']);
    if (direct) { return direct; }
    try { return JSON.stringify(result); } catch { return undefined; }
}

