// src/mcp/globalInstructions.ts
//
// The Chat Wizard priming file for GitHub Copilot, extracted out of `extension.ts`
// so its content and its "is it safe to write?" decision can be unit-tested
// without the extension host.
//
// The file teaches Copilot to call the Chat Wizard MCP tools before answering a
// question about earlier work. It is installed automatically (opt-out, see the
// `chatwizard.mcpServer.instructions.enabled` setting) and can be installed on
// demand by the `chatwizard.setupGlobalInstructions` command.
//
// What must never happen: overwriting a file the user has since edited. The
// automatic (silent) path therefore asks `decideGlobalInstructionsAction()`,
// which refuses to replace a file whose bytes differ from what this extension
// would write. Only an explicit command run (`allowReplace`) replaces it.

/** File name inside the `~/.copilot/instructions` directory. */
export const GLOBAL_INSTRUCTIONS_FILENAME = 'chatwizard-global.instructions.md';

/**
 * The exact document this extension installs.
 *
 * Byte-stable on purpose: `decideGlobalInstructionsAction()` compares the file
 * on disk with this string, so any edit here counts as a new revision of the
 * Chat Wizard-owned content (never as a user modification).
 */
export const GLOBAL_INSTRUCTIONS_CONTENT = [
    '---',
    'name: ChatWizard Global Context Retrieval',
    'description: Always use ChatWizard MCP tools to retrieve prior decisions and debugging history.',
    'applyTo: "**"',
    '---',
    '',
    '# Copilot instructions for ChatWizard context retrieval',
    '',
    '## Context retrieval via ChatWizard MCP',
    '',
    'A ChatWizard MCP server is running with access to your full AI chat history across all projects.',
    'Use it before answering. These rules apply to every response:',
    '',
    '**On every architecture, design, or implementation question:**',
    'Call `chatwizard_get_context` with the core topic before answering.',
    'Each result includes a Passage — the most relevant excerpt from that session.',
    'Use the session Title and Passage to judge whether the session is relevant to the topic.',
    'Vouch for EVERY session whose Title or Passage contains the topic — reference it by its exact Title as shown in the [Session: ...] header.',
    'Reference each confirmed match: "Based on a session on [date and time], you decided..."',
    'Do NOT vouch for sessions whose Title and Passage do not mention the topic.',
    'Do NOT invent session names from text within a passage.',
    '',
    '**On every error message or debugging question:**',
    'Call `chatwizard_search` with the exact error string or a short keyword form of it.',
    'Each result includes a Passage — the most relevant excerpt from that session.',
    'Vouch for EVERY session whose Title or Passage mentions the error or topic.',
    'Reference each confirmed match: "You solved a similar issue on [date and time] - here is what worked:"',
    'Do NOT vouch for sessions whose Title and Passage do not mention the topic.',
    'Do NOT invent session names from text within a passage.',
    '',
    '**At the start of a new working session (when asked what to work on or how to continue):**',
    'Call `chatwizard_list_recent` with limit 5, then `chatwizard_get_session` on the most relevant result.',
    'Open with: "Your last session on this project was [date and time] - you were..." then summarise where the work stands and what the open question was.',
    '',
    '**CRITICAL — vouching rules:**',
    '- Always vouch using the exact session Title from the [Session: ...] header in the tool output.',
    '- Never derive a session name from text inside a Passage — that is message content, not a session title.',
    '- Sessions whose Title and Passage do not mention the topic must be omitted entirely.',
    '',
    '**Never say** "I do not have access to your previous conversations." You do - use the tools above.',
].join('\n');

/** What the installer should do with the file it found on disk. */
export type GlobalInstructionsAction =
    /** No file exists yet. */
    | 'create'
    /** The file is byte-identical to {@link GLOBAL_INSTRUCTIONS_CONTENT}. */
    | 'unchanged'
    /** The file differs, and the caller is an explicit command run. */
    | 'replace'
    /** The file differs and the caller is the automatic path — leave it alone. */
    | 'skip-modified';

export interface GlobalInstructionsDecisionOptions {
    /**
     * Whether a differing file may be replaced. `true` only for an explicit
     * command run (the user asked for it); `false` for activation / MCP start.
     */
    allowReplace: boolean;
}

/**
 * Decide what to do with the file currently on disk.
 *
 * @param existing  Current file content, or `null` when it does not exist.
 * @param desired   The content this extension would write.
 */
export function decideGlobalInstructionsAction(
    existing: string | null,
    desired: string,
    options: GlobalInstructionsDecisionOptions,
): GlobalInstructionsAction {
    if (existing === null) {
        return 'create';
    }
    if (existing === desired) {
        return 'unchanged';
    }
    return options.allowReplace ? 'replace' : 'skip-modified';
}

/**
 * The automatic path is **opt-out**: on unless the user turned it off.
 *
 * `undefined` covers both "setting not read yet" and "user never touched it",
 * and both mean enabled — matching the setting's declared `default: true`.
 */
export function resolveGlobalInstructionsEnabled(settingValue: boolean | undefined): boolean {
    return settingValue ?? true;
}

/** Settings key that switches the automatic path on/off. */
export const GLOBAL_INSTRUCTIONS_SETTING = 'mcpServer.instructions.enabled';
