// src/instructions/adapters/codex.ts
//
// OpenAI Codex harness adapter (Phase 1 / P1-B).
//
// Documented facts used here, read on the date in `CHECKED`:
//
//   - Global scope: "In your Codex home directory (defaults to `~/.codex`, unless
//     you set `CODEX_HOME`), Codex reads `AGENTS.override.md` if it exists.
//     Otherwise, Codex reads `AGENTS.md`. Codex uses only the first non-empty
//     file at this level."
//   - Project scope: "Starting at the project root (typically the Git root), Codex
//     walks down to your current working directory. If Codex cannot find a project
//     root, it only checks the current directory. In each directory along the
//     path, it checks for `AGENTS.override.md`, then `AGENTS.md` … Codex includes
//     at most one file per directory."
//   - Merge order: "Codex concatenates files from the root down … Files closer to
//     your current directory override earlier guidance because they appear later
//     in the combined prompt."
//   - Empty files are skipped, and the chain stops at `project_doc_max_bytes`
//     (32 KiB by default).
//
// The path chain is the part most likely to be misreported, so it is modelled
// explicitly: one file per directory, `order` counting from the working directory
// (`0` = nearest, the winner in a conflict), and a note whenever the project root
// could not be determined.

import * as path from 'path';

import { findRepositoryRoot, isInsidePath, listFiles, readTextIfPresent, relativeDisplayPath } from './fs';
import { discovered, emptyDetectResult, rejection, type AdapterIdentity } from './helpers';
import type {
    AdapterRoot,
    DetectResult,
    DiscoveredFile,
    InstructionAdapter,
    InstructionFileFormat,
    InstructionFs,
    SourcesChecked,
} from './types';

const CHECKED: readonly SourcesChecked[] = [
    { date: '2026-12-31', url: 'https://developers.openai.com/codex/guides/agents-md' },
    { date: '2026-12-31', url: 'https://agents.md/' },
];

/** How this adapter identifies every record it emits. */
const IDENTITY: AdapterIdentity = { id: 'codex', harness: 'codex' };

/** The documented per-directory file names, in the order Codex checks them. */
const OVERRIDE_NAME = 'AGENTS.override.md';
const AGENTS_NAME = 'AGENTS.md';

const GLOBAL_AGENTS: InstructionFileFormat = {
    id: 'codex-global-agents',
    pattern: '$CODEX_HOME/AGENTS.md',
    loading: {
        formatId: 'codex-global-agents',
        location: '$CODEX_HOME/AGENTS.md (CODEX_HOME defaults to ~/.codex)',
        scope: 'user',
        recursion: 'none',
        frontmatter: [],
        gatedBy: [],
        documented:
            'Global guidance: in the Codex home directory (default `~/.codex`, or `CODEX_HOME`), Codex reads '
            + '"AGENTS.override.md if it exists. Otherwise, Codex reads AGENTS.md" — and "uses only the first '
            + 'non-empty file at this level".',
        verification: 'enabled-unverified',
    },
    conditionFields: [],
    sourcesChecked: CHECKED,
};

const GLOBAL_OVERRIDE: InstructionFileFormat = {
    id: 'codex-global-override',
    pattern: '$CODEX_HOME/AGENTS.override.md',
    loading: {
        formatId: 'codex-global-override',
        location: '$CODEX_HOME/AGENTS.override.md',
        scope: 'user',
        recursion: 'none',
        frontmatter: [],
        gatedBy: [],
        documented: 'The global override Codex reads instead of `AGENTS.md` when it exists and is not empty.',
        verification: 'enabled-unverified',
    },
    conditionFields: [],
    sourcesChecked: CHECKED,
};

const PROJECT_AGENTS: InstructionFileFormat = {
    id: 'codex-project-agents',
    pattern: '**/AGENTS.md',
    loading: {
        formatId: 'codex-project-agents',
        location: 'AGENTS.md in every directory from the project root down to the working directory',
        scope: 'workspace',
        recursion: 'recursive',
        frontmatter: [],
        gatedBy: [],
        documented:
            'Project guidance: Codex walks from the project root (typically the Git root) down to the current '
            + 'working directory, includes at most one file per directory (AGENTS.override.md, then AGENTS.md), '
            + 'concatenates them from the root down, and lets the file closest to the working directory '
            + 'override earlier guidance.',
        unverified:
            'The working directory is a runtime state. This report assumes it is the workspace folder; when '
            + 'Codex is started deeper in the tree, fewer of these files load and files below it load instead.',
        verification: 'enabled-unverified',
    },
    conditionFields: [],
    sourcesChecked: CHECKED,
};

const PROJECT_OVERRIDE: InstructionFileFormat = {
    id: 'codex-project-override',
    pattern: '**/AGENTS.override.md',
    loading: {
        formatId: 'codex-project-override',
        location: 'AGENTS.override.md in a directory on the path to the working directory',
        scope: 'workspace',
        recursion: 'recursive',
        frontmatter: [],
        gatedBy: [],
        documented: 'In each directory on the path, Codex checks `AGENTS.override.md` before `AGENTS.md`.',
        unverified: 'As for AGENTS.md, the working directory decides which of these files are on the path.',
        verification: 'enabled-unverified',
    },
    conditionFields: [],
    sourcesChecked: CHECKED,
};

/**
 * The Codex home directory.
 *
 * `CODEX_HOME` wins, resolved against the home directory when relative, and
 * `~/.codex` is the documented default. Injectable so a test never has to read a
 * developer's real Codex profile.
 */
export function resolveCodexHome(root: AdapterRoot): string | undefined {
    const configured = root.env?.CODEX_HOME;
    if (configured && configured.trim().length > 0) {
        return path.isAbsolute(configured)
            ? configured
            : (root.userHome ? path.resolve(root.userHome, configured) : path.resolve(configured));
    }
    return root.userHome ? path.join(root.userHome, '.codex') : undefined;
}

/** What one directory on a Codex chain contributes. */
interface DirectoryPick {
    /** The one file Codex reads in this directory, if any. */
    file?: string;
    /** Files that exist but are not read, with the documented reason. */
    skipped: Array<{ file: string; reason: string }>;
}

/**
 * Applies Codex's per-directory rule: "it checks for `AGENTS.override.md`, then
 * `AGENTS.md` … Codex includes at most one file per directory", and "Codex skips
 * empty files".
 */
async function pickForDirectory(
    fs: InstructionFs,
    dir: string,
    candidates: readonly string[],
): Promise<DirectoryPick> {
    const pick: DirectoryPick = { skipped: [] };
    let winnerIndex = -1;
    for (let i = 0; i < candidates.length; i++) {
        const file = path.join(dir, candidates[i]);
        const text = await readTextIfPresent(fs, file);
        if (text === null) { continue; }
        if (text.trim() === '') {
            pick.skipped.push({ file, reason: 'empty; Codex skips empty instruction files' });
            continue;
        }
        if (winnerIndex === -1) {
            winnerIndex = i;
            pick.file = file;
            continue;
        }
        pick.skipped.push({
            file,
            reason: 'another file in the same directory wins; Codex includes at most one file per directory',
        });
    }
    return pick;
}

/** The formats a file name maps to. */
function formatForName(file: string, isGlobal: boolean): InstructionFileFormat {
    const isOverride = path.basename(file) === OVERRIDE_NAME;
    if (isGlobal) { return isOverride ? GLOBAL_OVERRIDE : GLOBAL_AGENTS; }
    return isOverride ? PROJECT_OVERRIDE : PROJECT_AGENTS;
}

/** `AGENTS.md` files below the working directory: only loaded when Codex starts there. */
async function scanBelowWorkingDirectory(
    fs: InstructionFs,
    workingDirectory: string,
    result: DetectResult,
): Promise<void> {
    const listing = await listFiles(fs, workingDirectory, {
        recursive: true,
        maxDepth: 3,
        maxFiles: 200,
        matches: name => name === AGENTS_NAME || name === OVERRIDE_NAME,
    });
    for (const file of listing.files) {
        const relative = relativeDisplayPath(workingDirectory, file);
        if (!relative.includes('/')) { continue; }
        if (relative.startsWith('.git/') || relative.includes('/node_modules/')) { continue; }
        result.files.push(discovered(
            IDENTITY,
            file,
            formatForName(file, false),
            'project',
            'unknown',
            'below the assumed working directory: Codex reads it only when it is started inside that folder',
        ));
    }
}

/** User scope: `$CODEX_HOME` (default `~/.codex`). */
async function detectUser(root: AdapterRoot, fs: InstructionFs): Promise<DetectResult> {
    const result = emptyDetectResult(IDENTITY.id);
    const codexHome = resolveCodexHome(root);
    if (!codexHome) { return result; }

    const pick = await pickForDirectory(fs, codexHome, [OVERRIDE_NAME, AGENTS_NAME]);
    if (pick.file) {
        result.files.push(discovered(
            IDENTITY,
            pick.file,
            formatForName(pick.file, true),
            'global',
            'enabled-unverified',
            `Codex home directory: ${codexHome}`,
        ));
    }
    for (const skipped of pick.skipped) {
        result.rejected.push(rejection(IDENTITY, skipped.file, skipped.reason));
    }
    return result;
}

/**
 * Workspace scope: the chain from the project root down to the working directory.
 *
 * `order` is nearest-first (`0` = the file closest to the working directory), so
 * a reader can see which file wins when two disagree — Codex concatenates from
 * the root down, so the lowest `order` is last, hence strongest.
 */
async function detectWorkspace(root: AdapterRoot, fs: InstructionFs): Promise<DetectResult> {
    const result = emptyDetectResult(IDENTITY.id);
    const workspaceRoot = root.workspaceRoot;
    if (!workspaceRoot) { return result; }

    const workingDirectory = root.workingDirectory ?? workspaceRoot;
    const projectRoot = await findRepositoryRoot(fs, workingDirectory);
    const chainStart = projectRoot ?? workingDirectory;

    const chain: string[] = [];
    if (isInsidePath(workingDirectory, chainStart)) {
        chain.push(chainStart);
        let current = chainStart;
        const segments = path.relative(chainStart, workingDirectory).split(/[\\/]/).filter(Boolean);
        for (const segment of segments) {
            current = path.join(current, segment);
            chain.push(current);
        }
    } else {
        chain.push(workingDirectory);
    }

    const nearestIndex = chain.length - 1;
    for (let index = 0; index < chain.length; index++) {
        const dir = chain[index];
        const order = nearestIndex - index;
        const pick = await pickForDirectory(fs, dir, [OVERRIDE_NAME, AGENTS_NAME]);
        for (const skipped of pick.skipped) {
            result.rejected.push(rejection(IDENTITY, skipped.file, skipped.reason));
        }
        if (!pick.file) { continue; }

        const inWorkspace = isInsidePath(pick.file, workspaceRoot);
        const isWorkspaceRoot = path.resolve(dir) === path.resolve(workspaceRoot);
        const note = projectRoot === null
            ? 'no .git was found above the working directory, so Codex checks the working directory only'
            : (inWorkspace
                ? `on the path from the project root to the working directory (order ${order}, 0 = nearest)`
                : 'on the path from the project root to the working directory, outside the workspace folder');
        result.files.push(discovered(
            IDENTITY,
            pick.file,
            formatForName(pick.file, false),
            inWorkspace && isWorkspaceRoot ? 'workspace' : 'project',
            'enabled-unverified',
            note,
            order,
        ));
    }

    await scanBelowWorkingDirectory(fs, workingDirectory, result);
    return result;
}

/** The Codex harness adapter. */
export const codexAdapter: InstructionAdapter = {
    id: 'codex',
    client: 'vscode',
    harness: 'codex',
    label: 'OpenAI Codex',
    formats: [GLOBAL_OVERRIDE, GLOBAL_AGENTS, PROJECT_OVERRIDE, PROJECT_AGENTS],
    sourcesChecked: CHECKED,
    notInspected: [
        '`project_doc_fallback_filenames` and `project_doc_max_bytes` in the Codex configuration are not read: '
        + 'a fallback file name or a raised size limit changes which files load, so a file this report omits '
        + 'could still be included.',
        'The working directory is assumed to be the workspace folder; a session started deeper in the tree '
        + 'loads a different chain.',
    ],
    detect: async (root, scope, fs) => (
        scope === 'workspace' ? detectWorkspace(root, fs) : detectUser(root, fs)
    ),
};



