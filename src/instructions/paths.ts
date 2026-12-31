// src/instructions/paths.ts
//
// Where the instructions feature keeps its own state, and how a managed file is
// identified.
//
// Host-free on purpose: `extension.ts` passes `context.globalStorageUri.fsPath`
// in, so the same code runs under plain Node for the golden/fixture tests and
// never has to know about `vscode.Uri`.

import * as path from 'path';

import { normalisePath } from '../utils/pathNormaliser';

/** Directory inside global storage that holds every instructions artefact. */
export const INSTRUCTIONS_DIR_NAME = 'instructions';

/** Approved wording, evidence and consent. */
export const REGISTRY_FILENAME = 'registry.json';

/** Which files Chat Wizard owns, and the hash/revision it wrote. */
export const MANIFEST_FILENAME = 'manifest.json';

/**
 * Per-session scan fingerprints, statuses and the resume checkpoint (Phase 2).
 *
 * Separate from the registry on purpose: discovery can abandon a scan at any
 * point without touching approved wording, and a corrupt checkpoint costs a
 * re-scan, not a lost rule.
 */
export const SCAN_STATE_FILENAME = 'scan-state.json';

/** The directory the stores live in: `<globalStorage>/instructions`. */
export function instructionsDir(storageDir: string): string {
    return path.join(storageDir, INSTRUCTIONS_DIR_NAME);
}

/** `registry.json` inside {@link instructionsDir}. */
export function registryPath(storageDir: string): string {
    return path.join(instructionsDir(storageDir), REGISTRY_FILENAME);
}

/** `manifest.json` inside {@link instructionsDir}. */
export function manifestPath(storageDir: string): string {
    return path.join(instructionsDir(storageDir), MANIFEST_FILENAME);
}

/** `scan-state.json` inside {@link instructionsDir}. */
export function scanStatePath(storageDir: string): string {
    return path.join(instructionsDir(storageDir), SCAN_STATE_FILENAME);
}

/**
 * Identity key for a file Chat Wizard manages or deploys.
 *
 * A naive string compare produces phantom "external edit" conflicts on Windows:
 * `C:\Users\me\.copilot\instructions\x.md` and
 * `c:/users/me/.copilot/instructions/X.MD` are the same file there. The key is
 * therefore `normalisePath()` (separators, `.`/`..`, drive-letter case) plus a
 * lowercase fold on Windows only — on POSIX two files may legitimately differ
 * by case, and folding would merge them.
 *
 * Always compare keys, never raw paths.
 */
export function instructionsPathKey(filePath: string): string {
    const normalised = normalisePath(filePath);
    return process.platform === 'win32' ? normalised.toLowerCase() : normalised;
}
