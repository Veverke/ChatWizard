// src/instructions/inspectCommand.ts
//
// `chatwizard.instructions.inspect` — "Inspect Effective Instructions"
// (Phase 1 / P1-E). The only module of this feature that touches `vscode`.
//
// It is plumbing, on purpose: the harness archetypes, the resolver and the report
// are host-free and unit-tested, so this file only
//
//   1. adapts `vscode.workspace.fs` to the read-only `InstructionFs` seam (which
//      also makes the command work in remote/SSH windows, where a local `fs`
//      call would read the wrong disk),
//   2. reads the two budget settings,
//   3. prints the report to a dedicated output channel and offers **Save JSON**.
//
// It writes nothing except the export the user chooses, and it logs no
// instruction text to telemetry (it uses no telemetry at all).

import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { BUILT_IN_ADAPTERS, listHarnesses, UNKNOWN_HARNESS } from './adapters/index';
import type { FsEntry, InstructionFs } from './adapters/types';
import {
    DEFAULT_BLOCK_TOKENS,
    DEFAULT_WARN_TOKENS,
    resolveEffectiveSet,
} from './effectiveSet';
import { buildInspectReport, renderInspectReportText, serialiseInspectReport } from './report';

/** The command id (also declared in `package.json` and the palette data). */
export const INSPECT_COMMAND_ID = 'chatwizard.instructions.inspect';

/** The dedicated output channel, so the report never mixes with the main log. */
export const INSPECT_CHANNEL_NAME = 'Chat Wizard: Instructions';

/**
 * Arguments the command accepts.
 *
 * They exist so the report can be produced non-interactively (tests, key
 * bindings, a future Explorer pane) without a second code path: the same function
 * serves the palette and the automation.
 */
export interface InspectCommandArgs {
    /** Harness id (`copilot`, `claude`, `codex`, …) or `unknown`. */
    harness?: string;
    /** Workspace folder to inspect; defaults to the first open folder. */
    workspaceRoot?: string;
    /** File context for glob conditions, relative to the workspace. */
    relativePath?: string;
    /** File context for glob conditions, as an absolute path. */
    filePath?: string;
    /** Write the JSON report here instead of offering a Save dialog. */
    saveJsonTo?: string;
}

/** `vscode.workspace.fs` behind the read-only seam. */
export function createVsCodeInstructionFs(): InstructionFs {
    return {
        readFile: async (filePath) => {
            const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(filePath));
            return Buffer.from(bytes).toString('utf8');
        },
        readDirectory: async (dirPath): Promise<FsEntry[]> => {
            const entries = await vscode.workspace.fs.readDirectory(vscode.Uri.file(dirPath));
            return entries.map(([name, type]) => ({
                name,
                isDirectory: (type & vscode.FileType.Directory) !== 0,
            }));
        },
        isFile: async (filePath) => {
            try {
                const stat = await vscode.workspace.fs.stat(vscode.Uri.file(filePath));
                return (stat.type & vscode.FileType.File) !== 0;
            } catch {
                return false;
            }
        },
        isDirectory: async (dirPath) => {
            try {
                const stat = await vscode.workspace.fs.stat(vscode.Uri.file(dirPath));
                return (stat.type & vscode.FileType.Directory) !== 0;
            } catch {
                return false;
            }
        },
    };
}

/** The home directory the harnesses read user scope from. */
export function resolveUserHome(): string | undefined {
    const fromEnv = process.env.USERPROFILE ?? process.env.HOME;
    if (fromEnv && fromEnv.trim().length > 0) { return fromEnv; }
    try {
        return os.homedir();
    } catch {
        return undefined;
    }
}

/** Asks which harness the user means, defaulting to the honest "cannot tell". */
async function pickHarness(): Promise<string | undefined> {
    const choices = listHarnesses().map(choice => ({
        label: choice.label,
        description: choice.id === UNKNOWN_HARNESS ? 'reports the files but claims no applicability' : choice.id,
        id: choice.id,
    }));
    const picked = await vscode.window.showQuickPick(choices, {
        title: 'Chat Wizard - Inspect Effective Instructions',
        placeHolder: 'Which agent harness is running? The harness decides which files load.',
    });
    return picked?.id;
}

/** Reads one of the two budget settings, falling back to the documented default. */
function readBudget(config: vscode.WorkspaceConfiguration): { warnTokens: number; blockTokens: number } {
    const warn = config.get<number>('instructions.budget.warnTokens');
    const block = config.get<number>('instructions.budget.blockTokens');
    return {
        warnTokens: typeof warn === 'number' ? warn : DEFAULT_WARN_TOKENS,
        blockTokens: typeof block === 'number' ? block : DEFAULT_BLOCK_TOKENS,
    };
}

/**
 * Runs the inspection and returns the JSON report.
 *
 * Exported so a test can call it directly; the command wrapper below only adds
 * the interactive harness picker.
 */
export async function runInstructionsInspect(
    channel: vscode.OutputChannel,
    args: InspectCommandArgs = {},
): Promise<string> {
    const harness = args.harness ?? (await pickHarness());
    if (harness === undefined) {
        // The user cancelled the picker; say so instead of reporting silently.
        channel.appendLine('[Chat Wizard] Effective instructions report cancelled: no harness selected.');
        return '';
    }

    const workspaceRoot = args.workspaceRoot
        ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const userHome = resolveUserHome();
    const config = vscode.workspace.getConfiguration('chatwizard');
    const budget = readBudget(config);

    const result = await resolveEffectiveSet({
        harness,
        workspaceRoot,
        userHome,
        context: (args.relativePath || args.filePath)
            ? { relativePath: args.relativePath, filePath: args.filePath }
            : undefined,
        budget: {
            warnTokens: budget.warnTokens,
            blockTokens: budget.blockTokens,
        },
        adapters: BUILT_IN_ADAPTERS,
        fs: createVsCodeInstructionFs(),
    });

    const report = buildInspectReport(result, { adapters: BUILT_IN_ADAPTERS, userHome });
    const json = serialiseInspectReport(report);

    channel.clear();
    channel.appendLine(renderInspectReportText(report));
    channel.show(true);

    if (args.saveJsonTo) {
        const target = vscode.Uri.file(args.saveJsonTo);
        await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(args.saveJsonTo)));
        await vscode.workspace.fs.writeFile(target, Buffer.from(json, 'utf8'));
        channel.appendLine(`[Chat Wizard] Report saved to ${args.saveJsonTo}`);
        return json;
    }

    const SAVE = 'Save JSON…';
    const choice = await vscode.window.showInformationMessage(
        `Chat Wizard: ${report.sets.applicable.length} of ${report.sets.available.length} instruction(s) `
        + `apply to ${harness}; report written to the "${INSPECT_CHANNEL_NAME}" output channel.`,
        SAVE,
    );
    if (choice === SAVE) {
        const target = await vscode.window.showSaveDialog({
            title: 'Save effective instructions report',
            saveLabel: 'Save JSON',
            defaultUri: vscode.Uri.file(
                path.join(workspaceRoot ?? os.homedir(), `chatwizard-instructions-${harness}.json`),
            ),
            filters: { JSON: ['json'] },
        });
        if (target) {
            // The only write this command can perform, and only where the user chose.
            await vscode.workspace.fs.writeFile(target, Buffer.from(json, 'utf8'));
            channel.appendLine(`[Chat Wizard] Report saved to ${target.fsPath}`);
        }
    }
    return json;
}

/** Registers the command and its output channel. */
export function registerInstructionsInspectCommand(context: vscode.ExtensionContext): void {
    const channel = vscode.window.createOutputChannel(INSPECT_CHANNEL_NAME);
    context.subscriptions.push(channel);
    context.subscriptions.push(
        vscode.commands.registerCommand(INSPECT_COMMAND_ID, async (args?: InspectCommandArgs) => {
            try {
                return await runInstructionsInspect(channel, args ?? {});
            } catch (error) {
                const detail = error instanceof Error ? error.message : String(error);
                channel.appendLine(`[Chat Wizard] Could not inspect effective instructions: ${detail}`);
                void vscode.window.showErrorMessage(`Chat Wizard: could not inspect instructions - ${detail}`);
                return '';
            }
        }),
    );
}

