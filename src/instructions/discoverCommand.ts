// src/instructions/discoverCommand.ts
//
// `chatwizard.instructions.discover` — "Discover AI Instructions" (Phase 2 / P2-B
// consent gate + the progress/cancel UX).
//
// Plumbing, like `inspectCommand.ts`: the scan, the state, the model seam and the
// safety lint are host-free and unit-tested, so this file only
//
//   1. reads the two discovery settings and the configured provider,
//   2. runs discovery inside `window.withProgress` with a real cancellation token
//      (honoured between sessions and between model batches),
//   3. asks the consent question *before* the first potentially metered request,
//      naming how many turns and which provider, and records the answer in
//      `registry.json`,
//   4. prints the report — including "heuristics only" and the measured time and
//      peak retained-body count, which is the phase's kill-signal evidence.
//
// It writes `registry.json` and `scan-state.json` under
// `<globalStorage>/instructions/` and nothing else.

import * as vscode from 'vscode';

import type { SessionIndex } from '../index/sessionIndex';
import { BUILT_IN_ADAPTERS } from './adapters/index';
import { runDiscovery, type DiscoveryConsentRequest, type DiscoveryRunResult } from './discovery';
import {
    createRegistryDiscoverySink,
    DiscoveryStateStore,
} from './discoveryState';
import { ingestExistingInstructions } from './ingest';
import { createVsCodeInstructionFs, resolveUserHome } from './inspectCommand';
import { RegistryStore, type DiscoveryConsent, type InstructionsRegistry } from './registry';
import { createSessionIndexSource } from './sessionIndexSource';

/** The command id (also declared in `package.json` and the palette data). */
export const DISCOVER_COMMAND_ID = 'chatwizard.instructions.discover';

/** Where the scan reports, kept apart from the read-only effective-set channel. */
export const DISCOVER_CHANNEL_NAME = 'Chat Wizard: Instructions — Discovery';

/** Settings and state the command needs. */
export interface DiscoveryCommandDeps {
    /** `context.globalStorageUri.fsPath`. */
    storageDir: string;
    /** The live session index. */
    index: SessionIndex;
}

/**
 * Arguments the command accepts, so the scan can be driven non-interactively
 * (tests, key bindings, a future review panel) through the same code path.
 */
export interface DiscoverCommandArgs {
    /** Overrides `chatwizard.instructions.discovery.useLlm` for this run. */
    useLlm?: boolean;
    /** Overrides `chatwizard.instructions.discovery.sinceDays` for this run. */
    sinceDays?: number;
    /** Restricts the scan to these session ids. */
    sessionIds?: string[];
}

/** Reads one boolean setting with the documented default. */
function readBoolean(config: vscode.WorkspaceConfiguration, key: string, fallback: boolean): boolean {
    const value = config.get<boolean>(key);
    return typeof value === 'boolean' ? value : fallback;
}

/** Reads one numeric setting with the documented default. */
function readNumber(config: vscode.WorkspaceConfiguration, key: string, fallback: number): number {
    const value = config.get<number>(key);
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/**
 * The consent question, asked once, before the first request.
 *
 * It names the two facts the user needs to answer it — how many turns and which
 * provider — and the safe answer is one click away, because discovery works
 * without a model (principle P9).
 */
async function askForConsent(request: DiscoveryConsentRequest): Promise<DiscoveryConsent> {
    const SEND = 'Send turns to the model';
    const choice = await vscode.window.showInformationMessage(
        `Chat Wizard: extracting instructions with a model sends ${request.turns} of your chat `
        + `turn(s) to ${request.provider}. Without a model, discovery still runs with heuristics only.`,
        { modal: true },
        SEND,
        'Use heuristics only',
    );
    const date = new Date().toISOString();
    if (choice !== SEND) { return { granted: false, date }; }
    return { granted: true, date, provider: request.provider, model: request.model };
}

/** The consent already recorded in the registry, if any. */
function recordedConsentMode(registry: InstructionsRegistry): 'granted' | 'denied' | 'unknown' {
    const recorded = registry.consent?.llmDiscovery;
    if (!recorded) { return 'unknown'; }
    return recorded.granted ? 'granted' : 'denied';
}


/** The report the command prints. Deterministic apart from the measured figures. */
export function renderDiscoveryReport(
    result: DiscoveryRunResult,
    registryPath: string,
    statePath: string,
): string {
    const lines: string[] = [];
    lines.push('Chat Wizard — AI instruction discovery (Phase 2)');
    lines.push(`sessions: ${result.sessionsScanned} scanned, ${result.sessionsSkipped} skipped (unchanged)`);
    if (result.sessionsStale.length > 0) {
        lines.push(`stale sources: ${result.sessionsStale.length} (evidence flagged, no rule dropped)`);
    }
    if (result.sessionsFailed.length > 0) {
        lines.push(`unreadable: ${result.sessionsFailed.length} (see the notes below)`);
    }
    lines.push(`user turns read: ${result.messagesScanned}`);
    lines.push(`extraction: ${result.llm.mode}`
        + (result.llm.enabled ? ` — ${result.llm.provider ?? 'provider unknown'}` : ''));
    if (result.llm.mode === 'llm') {
        lines.push(`model requests: ${result.llm.requests}`
            + ` (${result.llm.accepted} accepted, ${result.llm.rejected} rejected)`);
    }
    lines.push(`peak retained session bodies: ${result.peakRetainedBodies} (streaming contract: ≤ 1)`);
    lines.push(`duration: ${(result.durationMs / 1000).toFixed(2)} s`);
    lines.push('');
    lines.push(`candidates: ${result.candidates.length}`
        + ` (${result.newCandidateIds.length} new, ${result.updatedCandidateIds.length} updated)`);
    for (const candidate of result.candidates) {
        const flags: string[] = [candidate.confidence.evidenceType, candidate.scope];
        if (candidate.status === 'already-present') { flags.push('already-present'); }
        if (candidate.requiresExplicitConfirmation) { flags.push('needs explicit confirmation'); }
        if (candidate.partialEvidence) { flags.push('partial evidence'); }
        lines.push(`- ${candidate.id} [${flags.join(' / ')}] confidence ${candidate.confidence.value.toFixed(2)}`);
        lines.push(`  ${candidate.wording}`);
        if (candidate.suppressedBy) {
            lines.push(`  already in: ${candidate.suppressedBy.files.join(', ') || '(unknown file)'}`
                + ` (${candidate.suppressedBy.match})`);
        }
        lines.push(`  evidence: ${candidate.evidence.length} quote(s) from `
            + `${candidate.evidenceSessions ?? 0} session(s); rule ${candidate.endorsementRule ?? 'n/a'}`);
    }
    lines.push('');
    lines.push(`registry: ${registryPath}`);
    lines.push(`scan state: ${statePath}`);
    for (const note of result.notes) { lines.push(`note: ${note}`); }
    return lines.join('\n');
}


/**
 * Runs one discovery pass and returns its result.
 *
 * Exported so a test can drive it directly; the command wrapper below only adds
 * the progress notification.
 */
export async function runInstructionsDiscovery(
    channel: vscode.OutputChannel,
    deps: DiscoveryCommandDeps,
    args: DiscoverCommandArgs = {},
): Promise<DiscoveryRunResult> {
    const config = vscode.workspace.getConfiguration('chatwizard');
    const useLlm = args.useLlm ?? readBoolean(config, 'instructions.discovery.useLlm', true);
    const sinceDays = args.sinceDays ?? readNumber(config, 'instructions.discovery.sinceDays', 0);
    const provider = config.get<string>('llmProvider') ?? 'auto';

    const report = (message: string): void => { channel.appendLine(`[Chat Wizard] ${message}`); };
    const registry = new RegistryStore({ storageDir: deps.storageDir, report });
    const state = new DiscoveryStateStore({ storageDir: deps.storageDir, report });
    const sink = createRegistryDiscoverySink({ registry, state });

    // Phase 1's read-only ingest supplies what the user already wrote, so a
    // candidate that duplicates an existing rule is proposed as `already-present`
    // instead of asking the same question twice.
    const ingest = await ingestExistingInstructions({
        root: {
            workspaceRoot: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
            userHome: resolveUserHome(),
        },
        adapters: BUILT_IN_ADAPTERS,
        fs: createVsCodeInstructionFs(),
    });

    const loaded = await registry.load();
    const loadedState = await state.load();
    const priorCandidates = loaded.data.instructions.filter(
        instruction => instruction.origin === 'discovered',
    );

    const result = await vscode.window.withProgress(
        {
            location: vscode.ProgressLocation.Notification,
            title: 'Chat Wizard: discovering AI instructions',
            cancellable: true,
        },
        async (progress, token) => {
            let lastReported = 0;
            return runDiscovery({
                source: createSessionIndexSource(deps.index, { sessionIds: args.sessionIds }),
                sink,
                priorCandidates,
                state: loadedState.data,
                existing: ingest.suppression,
                sinceDays,
                llm: {
                    enabled: useLlm,
                    consent: recordedConsentMode(loaded.data),
                    requestConsent: askForConsent,
                    provider,
                },
                signal: token,
                onProgress: update => {
                    const done = update.total === 0 ? 100 : Math.round((update.index / update.total) * 100);
                    const increment = Math.max(0, done - lastReported);
                    lastReported = done;
                    progress.report({
                        increment,
                        message: `${update.phase === 'llm' ? 'asking a model' : 'scanning'} `
                            + `${update.index}/${update.total} — ${update.candidates} candidate(s) so far`,
                    });
                },
            });
        },
    );

    if (result.consent) {
        const current = await registry.load();
        await registry.save({
            ...current.data,
            consent: { ...current.data.consent, llmDiscovery: result.consent },
        });
    }

    const text = renderDiscoveryReport(result, registry.path, state.path);
    channel.clear();
    channel.appendLine(text);
    channel.show(true);
    return result;
}

/** Registers the command and its output channel. */
export function registerInstructionsDiscoverCommand(
    context: vscode.ExtensionContext,
    index: SessionIndex,
): void {
    const channel = vscode.window.createOutputChannel(DISCOVER_CHANNEL_NAME);
    context.subscriptions.push(channel);
    const deps: DiscoveryCommandDeps = { storageDir: context.globalStorageUri.fsPath, index };

    context.subscriptions.push(
        vscode.commands.registerCommand(DISCOVER_COMMAND_ID, async (args?: DiscoverCommandArgs) => {
            try {
                return await runInstructionsDiscovery(channel, deps, args ?? {});
            } catch (error) {
                const detail = error instanceof Error ? error.message : String(error);
                channel.appendLine(`[Chat Wizard] Could not discover AI instructions: ${detail}`);
                void vscode.window.showErrorMessage(
                    `Chat Wizard: could not discover instructions - ${detail}`,
                );
                return undefined;
            }
        }),
    );
}

