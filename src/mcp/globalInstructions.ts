// src/mcp/globalInstructions.ts
//
// The Chat Wizard priming file for GitHub Copilot, extracted out of `extension.ts`
// so its content, its "is it safe to write?" decision and the write itself can be
// unit-tested without the extension host.
//
// The file teaches Copilot to call the Chat Wizard MCP tools before answering a
// question about earlier work. It is installed automatically (opt-out, see the
// `chatwizard.mcpServer.instructions.enabled` setting) and can be installed on
// demand by the `chatwizard.setupGlobalInstructions` command.
//
// What must never happen: overwriting a file the user has since edited. 1.9.0
// rewrote it on every activation, silently discarding those edits. The decision
// now consults the *ownership record* (the manifest) instead of comparing with the
// current constant only, so "unchanged", "ours but outdated" and "someone else
// touched it" are three different answers:
//
//   create                     no file yet            → write, record revision 1
//   unchanged                  disk == desired        → nothing (record ownership if unrecorded)
//   adopt                      disk == a known Chat Wizard revision, unrecorded
//                                                     → record ownership, do NOT write
//   update-cw-revision         disk == recorded hash, desired differs
//                                                     → the automatic path MAY write, revision +1
//   skip-external-modification disk hash ≠ recorded hash
//                                                     → the automatic path never writes
//   replace-approved           an explicit command run
//                                                     → always may write, revision +1
//
// `extension.ts` keeps only the read/write plumbing (a `vscode.workspace.fs`
// adapter and the `ManifestStore`); the domain knowledge lives here.

import { sha256Hex } from '../instructions/hash';
import { ManifestEntry, ManifestEntryInput, ManifestOrigin } from '../instructions/manifest';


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

/**
 * Content hashes of every priming-file revision a Chat Wizard release has
 * shipped, oldest first.
 *
 * Append the *previous* `sha256Hex(GLOBAL_INSTRUCTIONS_CONTENT)` here **before**
 * changing the content. The list is how `adopt` recognises "this is our file, we
 * just have no record of it any more" (an install upgraded from an older build, a
 * user who deleted `manifest.json`) without matching the current wording — which
 * would misclassify every one of those files as a user modification.
 */
const HISTORICAL_CONTENT_HASHES: readonly string[] = [];

/** `sha256` of the content this build writes. */
export const CURRENT_CONTENT_HASH = sha256Hex(GLOBAL_INSTRUCTIONS_CONTENT);

/** Every content hash considered "written by Chat Wizard, not by the user". */
export const KNOWN_CW_CONTENT_HASHES: readonly string[] = [
    ...HISTORICAL_CONTENT_HASHES,
    CURRENT_CONTENT_HASH,
];

/** What the installer should do with the file it found on disk. */
export type GlobalInstructionsAction =
    /** No file exists yet. */
    | 'create'
    /** The file is byte-identical to {@link GLOBAL_INSTRUCTIONS_CONTENT}. */
    | 'unchanged'
    /** The file is byte-identical to a known Chat Wizard revision but unrecorded. */
    | 'adopt'
    /** The file is exactly what Chat Wizard last recorded, and the content moved on. */
    | 'update-cw-revision'
    /** The file differs from the recorded hash — someone else changed it. */
    | 'skip-external-modification'
    /** The file differs, and an explicit command run asked for it to be replaced. */
    | 'replace-approved';

/** The ownership record as the decision needs it (a {@link ManifestEntry} fits). */
export interface GlobalInstructionsOwnership {
    /** `sha256` of the bytes Chat Wizard last wrote or adopted. */
    hash: string;
    /** Revision recorded for that write. */
    revision: number;
}

export interface GlobalInstructionsDecisionOptions {
    /**
     * Whether a file whose hash does not match the record may be replaced.
     * `true` only for an explicit command run (the user asked for it); `false`
     * for activation / MCP start.
     */
    allowReplace: boolean;
    /** The manifest entry for this path, or `null`/`undefined` when unrecorded. */
    ownership?: GlobalInstructionsOwnership | null;
    /** Overridable for tests; defaults to {@link KNOWN_CW_CONTENT_HASHES}. */
    knownContentHashes?: readonly string[];
}

/**
 * Decide what to do with the file currently on disk.
 *
 * Evaluated in this order (see the module header): absent → identical →
 * unrecorded-but-ours → ours-and-outdated → foreign;
 * `replace-approved` only for an explicit run.
 *
 * The automatic path can therefore write in exactly two cases: there is no file
 * ({@link GlobalInstructionsAction create}), or the bytes on disk are exactly the
 * bytes Chat Wizard recorded ({@link GlobalInstructionsAction update-cw-revision}).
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

    const existingHash = sha256Hex(existing);
    const ownership = options.ownership ?? null;
    const known = options.knownContentHashes ?? KNOWN_CW_CONTENT_HASHES;

    if (!ownership && known.includes(existingHash)) {
        return 'adopt';
    }
    if (ownership && ownership.hash === existingHash) {
        return 'update-cw-revision';
    }
    return options.allowReplace ? 'replace-approved' : 'skip-external-modification';
}

/** Settings key that switches the automatic path on/off. */
export const GLOBAL_INSTRUCTIONS_SETTING = 'mcpServer.instructions.enabled';

/** Settings key of the MCP server itself (decision D3). */
export const MCP_SERVER_SETTING = 'mcpServer.enabled';

/**
 * The automatic path is **opt-out**: on unless the user turned it off.
 *
 * `undefined` covers both "setting not read yet" and "user never touched it",
 * and both mean enabled — matching the setting's declared `default: true`.
 */
export function resolveGlobalInstructionsEnabled(settingValue: boolean | undefined): boolean {
    return settingValue ?? true;
}

/**
 * The MCP server is **opt-in**, matching its declared `default: false`.
 *
 * Decision D3: the automatic priming path additionally requires this, because a
 * file that tells Copilot to call MCP tools while the server is switched off is
 * worse than no file at all.
 */
export function resolveMcpServerEnabled(settingValue: boolean | undefined): boolean {
    return settingValue ?? false;
}

/** What one installation run did. */
export type GlobalInstructionsOutcome =
    | GlobalInstructionsAction
    /** The automatic path is switched off (`chatwizard.mcpServer.instructions.enabled`). */
    | 'skipped-automatic-off'
    /** The automatic path is gated by decision D3 (`chatwizard.mcpServer.enabled`). */
    | 'skipped-mcp-off'
    /** The file exists but could not be read, so the automatic path may not replace it. */
    | 'skip-unreadable'
    /** The file could not be written; nothing was recorded. */
    | 'write-failed'
    /** The file was written but ownership could not be recorded. */
    | 'record-failed';

/** The two settings that decide whether the automatic path may run. */
export interface GlobalInstructionsSettings {
    /** `chatwizard.mcpServer.instructions.enabled`, resolved (opt-out). */
    automaticEnabled: boolean;
    /** `chatwizard.mcpServer.enabled`, resolved (opt-in, D3). */
    mcpEnabled: boolean;
}

/**
 * The only filesystem operations the writer needs.
 *
 * Injected so the whole flow — gate, decision, write, record — can be driven from
 * a test that asserts *every* write (including "there was none") instead of
 * trusting that it found the last `writeFile` call.
 */
export interface GlobalInstructionsFileSystem {
    /**
     * Current UTF-8 content, or `null` when the file does not exist.
     *
     * Must reject — not resolve `null` — when the file exists but cannot be read
     * (permissions, a directory in the way, an I/O error). Resolving `null` would
     * make "I could not look" indistinguishable from "there is nothing there" and
     * the automatic path would overwrite a file it never read.
     */
    readFile(filePath: string): Promise<string | null>;
    /** Writes UTF-8 content, creating parent directories as needed. */
    writeFile(filePath: string, content: string): Promise<void>;
}

/** The slice of `ManifestStore` the writer uses (structurally satisfied by it). */
export interface PrimingManifest {
    getEntry(filePath: string): Promise<ManifestEntry | undefined>;
    record(input: ManifestEntryInput): Promise<ManifestEntry>;
}

export interface ApplyGlobalInstructionsOptions {
    /** Absolute path of `~/.copilot/instructions/chatwizard-global.instructions.md`. */
    filePath: string;
    fileSystem: GlobalInstructionsFileSystem;
    manifest: PrimingManifest;
    settings: GlobalInstructionsSettings;
    /** `true` for an explicit command run, `false` for activation / MCP start. */
    explicit: boolean;
    /** Defaults to {@link GLOBAL_INSTRUCTIONS_CONTENT}. */
    desired?: string;
    /** Overridable for tests; defaults to {@link KNOWN_CW_CONTENT_HASHES}. */
    knownContentHashes?: readonly string[];
}

export interface GlobalInstructionsResult {
    outcome: GlobalInstructionsOutcome;
    /** One line for the output channel; already worded, never built by the caller. */
    message: string;
    /** True when this run wrote the priming file. */
    wroteFile: boolean;
    /** True when this run created/updated the manifest entry. */
    recordedOwnership: boolean;
    /** Set when the explicit command ran while the MCP server is off (D3). */
    warning?: string;
    /** Set for `write-failed` / `record-failed`. */
    error?: string;
    /** The stored manifest entry, when one exists after this run. */
    entry?: ManifestEntry;
}

/** Warning attached to an explicit run while the MCP server is switched off (D3). */
export const MCP_OFF_WARNING =
    'The Chat Wizard MCP server is off (chatwizard.mcpServer.enabled = false), so this file ' +
    'tells Copilot to call tools that are not running. Run "Chat Wizard: Start MCP Server" to enable them.';

interface RecordRequest {
    hash: string;
    revision: number;
    origin: ManifestOrigin;
    outcome: GlobalInstructionsOutcome;
    message: string;
    wroteFile: boolean;
    warning?: string;
}

/**
 * Writes ownership (and nothing else) into the manifest.
 *
 * Kept separate so every write path ends in exactly one `record()` call, and so a
 * failure to record is reported as such instead of looking like a successful
 * install — "a write without a record" is the defect this phase exists to end.
 */
async function recordOwnership(
    options: ApplyGlobalInstructionsOptions,
    request: RecordRequest,
): Promise<GlobalInstructionsResult> {
    try {
        const entry = await options.manifest.record({
            path: options.filePath,
            ownership: 'file',
            hash: request.hash,
            revision: request.revision,
            origin: request.origin,
            active: true,
            instructionIds: [],
        });
        return {
            outcome: request.outcome,
            message: request.message,
            wroteFile: request.wroteFile,
            recordedOwnership: true,
            warning: request.warning,
            entry,
        };
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return {
            outcome: 'record-failed',
            message: `could not record ownership of ${options.filePath}: ${detail}`,
            wroteFile: request.wroteFile,
            recordedOwnership: false,
            warning: request.warning,
            error: detail,
        };
    }
}

/** Writes `desired`, then records the ownership entry. */
async function writeAndRecord(
    options: ApplyGlobalInstructionsOptions,
    request: RecordRequest & { desired: string },
): Promise<GlobalInstructionsResult> {
    try {
        await options.fileSystem.writeFile(options.filePath, request.desired);
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return {
            outcome: 'write-failed',
            message: `could not write ${options.filePath}: ${detail}`,
            wroteFile: false,
            recordedOwnership: false,
            warning: request.warning,
            error: detail,
        };
    }
    return recordOwnership(options, request);
}

/**
 * Installs (or deliberately does not install) the priming file.
 *
 * This is the whole automatic path: the settings gate (D2/D3), the decision, the
 * write and the ownership record. `extension.ts` supplies a filesystem adapter and
 * a {@link PrimingManifest} and prints the returned message — it holds no copy of
 * the content and no copy of these rules.
 *
 * Guarantees encoded here, each asserted by a test:
 *   - with the automatic path off, or with the MCP server off, nothing is written
 *     and nothing is recorded;
 *   - the automatic path never writes when the bytes on disk are not the bytes the
 *     manifest recorded (a user edit survives every activation);
 *   - no write happens without a manifest entry naming that file afterwards;
 *   - the explicit command always may write, and says so when MCP is off;
 *   - a file that exists but cannot be read is never replaced by the automatic
 *     path ("could not look" is not "nothing is there").
 */
export async function applyGlobalInstructions(
    options: ApplyGlobalInstructionsOptions,
): Promise<GlobalInstructionsResult> {
    const desired = options.desired ?? GLOBAL_INSTRUCTIONS_CONTENT;
    const { settings } = options;

    if (!options.explicit) {
        if (!settings.automaticEnabled) {
            return {
                outcome: 'skipped-automatic-off',
                message: 'Global instructions: automatic setup is off ' +
                    `(chatwizard.${GLOBAL_INSTRUCTIONS_SETTING} = false).`,
                wroteFile: false,
                recordedOwnership: false,
            };
        }
        if (!settings.mcpEnabled) {
            return {
                outcome: 'skipped-mcp-off',
                message: 'Global instructions: automatic setup skipped because the Chat Wizard MCP ' +
                    `server is off (chatwizard.${MCP_SERVER_SETTING} = false); a priming file would ` +
                    'tell Copilot to call tools that are not running.',
                wroteFile: false,
                recordedOwnership: false,
            };
        }
    }

    const desiredHash = sha256Hex(desired);
    const warning = options.explicit && !settings.mcpEnabled ? MCP_OFF_WARNING : undefined;
    const ownership = (await options.manifest.getEntry(options.filePath)) ?? null;
    const nextRevision = (ownership?.revision ?? 0) + 1;
    const origin: ManifestOrigin = ownership?.origin ?? 'cw-created';

    let existing: string | null;
    try {
        existing = await options.fileSystem.readFile(options.filePath);
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (!options.explicit) {
            // "Could not look" is not "nothing is there". The file may belong to
            // someone else, or be ours with a transient permission problem; either
            // way the automatic path must not replace bytes it never read.
            return {
                outcome: 'skip-unreadable',
                message: `Global instructions left untouched: ${options.filePath} could not be read ` +
                    `(${detail}). Run "Chat Wizard: Set Up Global Copilot Instructions" to replace it deliberately.`,
                wroteFile: false,
                recordedOwnership: false,
                warning,
                error: detail,
            };
        }
        // An explicit run asked for the file, so write it — and record why the old
        // bytes were not inspected.
        return writeAndRecord(options, {
            desired,
            hash: desiredHash,
            revision: nextRevision,
            origin,
            outcome: 'replace-approved',
            message: 'Global instructions replaced on request, although the previous content could not ' +
                `be read (${detail}) (revision ${nextRevision}): ${options.filePath}`,
            wroteFile: true,
            warning,
        });
    }

    const action = decideGlobalInstructionsAction(existing, desired, {
        allowReplace: options.explicit,
        ownership,
        knownContentHashes: options.knownContentHashes,
    });
    const existingHash = existing === null ? null : sha256Hex(existing);

    switch (action) {
        case 'unchanged':
            if (ownership) {
                return {
                    outcome: 'unchanged',
                    message: `Global instructions already present: ${options.filePath}`,
                    wroteFile: false,
                    recordedOwnership: false,
                    warning,
                    entry: ownership,
                };
            }
            // Byte-identical to what we would write, but nobody recorded it (a
            // deleted manifest, an install upgraded from an older build). Record
            // ownership; do not touch the file.
            return recordOwnership(options, {
                hash: desiredHash,
                revision: 1,
                origin: 'cw-adopted',
                outcome: 'adopt',
                message: 'Global instructions already present; ownership adopted (revision 1), ' +
                    `no bytes written: ${options.filePath}`,
                wroteFile: false,
                warning,
            });

        case 'adopt':
            return recordOwnership(options, {
                hash: existingHash ?? desiredHash,
                revision: 1,
                origin: 'cw-adopted',
                outcome: 'adopt',
                message: 'Global instructions match a Chat Wizard revision; ownership adopted ' +
                    `(revision 1), no bytes written: ${options.filePath}`,
                wroteFile: false,
                warning,
            });

        case 'skip-external-modification':
            return {
                outcome: 'skip-external-modification',
                message: 'Global instructions left unchanged (modified outside Chat Wizard): ' +
                    `${options.filePath}. The manifest still holds the hash Chat Wizard wrote; run ` +
                    '"Chat Wizard: Set Up Global Copilot Instructions" to review or replace it.',
                wroteFile: false,
                recordedOwnership: false,
                warning,
            };

        case 'create':
            return writeAndRecord(options, {
                desired,
                hash: desiredHash,
                revision: 1,
                origin: 'cw-created',
                outcome: 'create',
                message: `Global instructions created (revision 1): ${options.filePath}`,
                wroteFile: true,
                warning,
            });

        case 'update-cw-revision':
            return writeAndRecord(options, {
                desired,
                hash: desiredHash,
                revision: nextRevision,
                origin,
                outcome: 'update-cw-revision',
                message: 'Global instructions updated to the current Chat Wizard revision ' +
                    `(revision ${nextRevision}): ${options.filePath}`,
                wroteFile: true,
                warning,
            });

        case 'replace-approved':
            return writeAndRecord(options, {
                desired,
                hash: desiredHash,
                revision: nextRevision,
                origin,
                outcome: 'replace-approved',
                message: `Global instructions replaced on request (revision ${nextRevision}): ` +
                    `${options.filePath}`,
                wroteFile: true,
                warning,
            });
    }
}



