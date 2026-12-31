// src/instructions/adapters/copilot.ts
//
// GitHub Copilot harness adapter (Phase 1 / P1-A).
//
// Every location and every rule below was read from the current documentation on
// the date recorded in `CHECKED`; nothing here is inferred from behaviour we
// merely observed. Where the documentation leaves a question open (precedence
// between `AGENTS.md` and `.github/copilot-instructions.md`, the recursion
// boundary of nested `AGENTS.md`), the file it affects is reported `unknown`
// with that question as the reason instead of being counted as loaded.
//
// The deprecated Local harness is deliberately absent: its `chat.use*` switches
// gate *its own* discovery, not the Copilot harness's, and it is scheduled for
// removal in February 2027 (decision D5).

import * as path from 'path';

import { listFiles, relativeDisplayPath, tryReadDirectory } from './fs';
import {
    discovered,
    emptyDetectResult,
    rejection,
    scanRuleDirectory,
    type AdapterIdentity,
} from './helpers';
import type {
    AdapterRoot,
    DetectResult,
    DiscoveredFile,
    DiscoveredScope,
    InstructionAdapter,
    InstructionFileFormat,
    InstructionFs,
    RejectedLocation,
    SourcesChecked,
} from './types';

/** The pages every claim below was verified against. */
const CHECKED: readonly SourcesChecked[] = [
    {
        date: '2026-12-31',
        url: 'https://code.visualstudio.com/docs/agents/reference/custom-instructions-reference',
    },
    {
        date: '2026-12-31',
        url: 'https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-custom-instructions',
    },
];

/** `applyTo` is the only applicability field Copilot honours; it accepts a comma-separated glob list. */
const APPLY_TO_FIELDS = [{ field: 'applyTo', kind: 'globs' as const }];

const PROJECT_INSTRUCTIONS: InstructionFileFormat = {
    id: 'copilot-project-instructions',
    pattern: '.github/copilot-instructions.md',
    loading: {
        formatId: 'copilot-project-instructions',
        location: '.github/copilot-instructions.md',
        scope: 'workspace',
        recursion: 'none',
        frontmatter: [],
        gatedBy: [],
        documented:
            'Project instructions for the Copilot harness: ".github/copilot-instructions.md or AGENTS.md". '
            + 'No frontmatter is documented for this format.',
        unverified:
            'The documentation says "or", so it does not state whether this file and AGENTS.md are both '
            + 'loaded when both exist.',
        verification: 'enabled-unverified',
    },
    conditionFields: [],
    sourcesChecked: CHECKED,
};

const AGENTS_MD: InstructionFileFormat = {
    id: 'copilot-agents-md',
    pattern: 'AGENTS.md',
    loading: {
        formatId: 'copilot-agents-md',
        location: 'AGENTS.md',
        scope: 'workspace',
        recursion: 'unknown',
        frontmatter: [],
        gatedBy: [],
        documented:
            'AGENTS.md is the cross-agent project instruction format the Copilot harness lists as the '
            + 'alternative to .github/copilot-instructions.md.',
        unverified:
            'Precedence when both files exist, and the recursion boundary for nested AGENTS.md files, are '
            + 'not stated.',
        verification: 'enabled-unverified',
    },
    conditionFields: [],
    sourcesChecked: CHECKED,
};

const FILE_INSTRUCTIONS: InstructionFileFormat = {
    id: 'copilot-file-instructions',
    pattern: '.github/instructions/**/*.instructions.md',
    loading: {
        formatId: 'copilot-file-instructions',
        location: '.github/instructions/**/*.instructions.md',
        scope: 'workspace',
        recursion: 'recursive',
        frontmatter: ['applyTo', 'excludeAgent'],
        gatedBy: [],
        documented:
            'Targeted instructions: ".github/instructions/**/*.instructions.md"; the file name must end with '
            + '".instructions.md"; "the editor searches instruction directories recursively, so '
            + '.github/instructions can contain subfolders". Frontmatter carries "applyTo" (comma-separated '
            + 'globs) and, optionally, "excludeAgent" ("code-review" or "cloud-agent").',
        verification: 'enabled-unverified',
    },
    conditionFields: APPLY_TO_FIELDS,
    sourcesChecked: CHECKED,
};

const USER_INSTRUCTIONS: InstructionFileFormat = {
    id: 'copilot-user-instructions',
    pattern: '~/.copilot/copilot-instructions.md',
    loading: {
        formatId: 'copilot-user-instructions',
        location: '~/.copilot/copilot-instructions.md',
        scope: 'user',
        recursion: 'none',
        frontmatter: [],
        gatedBy: [],
        documented:
            'User instructions: "~/.copilot/copilot-instructions.md for general guidance". Harness user '
            + 'folders are separate from VS Code profile storage and do not roam through Settings Sync.',
        verification: 'enabled-unverified',
    },
    conditionFields: [],
    sourcesChecked: CHECKED,
};

const USER_FILE_INSTRUCTIONS: InstructionFileFormat = {
    id: 'copilot-user-file-instructions',
    pattern: '~/.copilot/instructions/**/*.instructions.md',
    loading: {
        formatId: 'copilot-user-file-instructions',
        location: '~/.copilot/instructions/**/*.instructions.md',
        scope: 'user',
        recursion: 'recursive',
        frontmatter: ['applyTo', 'excludeAgent'],
        gatedBy: [],
        documented:
            'User instructions: "~/.copilot/instructions/**/*.instructions.md for modular instructions".',
        unverified: 'The documentation does not state whether user-scope instructions honour applyTo.',
        verification: 'enabled-unverified',
    },
    conditionFields: APPLY_TO_FIELDS,
    sourcesChecked: CHECKED,
};


/** One accepted discovery. */
function accepted(
    file: string,
    format: InstructionFileFormat,
    scope: DiscoveredFile['scope'],
    verification: DiscoveredFile['verification'],
    note: string | undefined,
    order?: number,
): DiscoveredFile {
    return discovered(IDENTITY, file, format, scope, verification, note, order);
}

/** One rejection, with the reason the user needs. */
function refuse(
    file: string,
    reason: string,
    guessedFormat?: string,
): RejectedLocation {
    return rejection(IDENTITY, file, reason, guessedFormat);
}

/**
 * `.github/instructions` (and its user-scope twin): every `*.instructions.md` is
 * a rule file and every other name is reported as a rejection — the file name
 * rule is the whole contract for this format.
 */
async function scanInstructionDirectory(
    fs: InstructionFs,
    dir: string,
    format: InstructionFileFormat,
    scope: DiscoveredFile['scope'],
    result: DetectResult,
): Promise<void> {
    await scanRuleDirectory(IDENTITY, fs, dir, format, scope, {
        recursive: format.loading.recursion === 'recursive',
        accepts: name => name.toLowerCase().endsWith('.instructions.md'),
        rejectReason: () => 'the file name must end with ".instructions.md"; other names in this folder are not read',
    }, result);
}

/**
 * Nested `AGENTS.md` files.
 *
 * The Copilot reference lists "nested `AGENTS.md` files" as targeted
 * instructions without stating the recursion boundary or the activation
 * condition, so every one of these is reported `unknown` rather than counted.
 */
async function scanNestedAgents(
    fs: InstructionFs,
    workspaceRoot: string,
    result: DetectResult,
): Promise<void> {
    const listing = await listFiles(fs, workspaceRoot, {
        recursive: true,
        maxDepth: 3,
        maxFiles: 500,
        matches: name => name === 'AGENTS.md',
    });
    if (listing.truncated) {
        result.rejected.push(refuse(
            workspaceRoot,
            'the workspace holds more nested AGENTS.md files than this report reads; results are truncated',
        ));
    }
    for (const file of listing.files) {
        if (path.resolve(file) === path.resolve(path.join(workspaceRoot, 'AGENTS.md'))) { continue; }
        const relative = relativeDisplayPath(workspaceRoot, file);
        if (relative.startsWith('.git/') || relative.includes('/node_modules/')) { continue; }
        result.files.push(accepted(
            file,
            AGENTS_MD,
            'project',
            'unknown',
            'documented as a "nested AGENTS.md file"; the sources do not state the recursion boundary or '
            + 'the activation condition, so its load state is unknown',
            0,
        ));
    }
}

/** How this adapter identifies every record it emits. */
const IDENTITY: AdapterIdentity = { id: 'copilot', harness: 'copilot' };

/** An empty result with this adapter's id. */
function emptyResult(): DetectResult {
    return emptyDetectResult(IDENTITY.id);
}

/**
 * Locations that look like instruction files and are not.
 *
 * Each one is here because a user could reasonably believe it is loaded — which
 * is exactly when silence would be harmful (work plan §5.3: an exclusion must
 * always come with a reason).
 */
async function collectWorkspaceRejections(
    fs: InstructionFs,
    workspaceRoot: string,
    result: DetectResult,
): Promise<void> {
    const probes: Array<{ relative: string; reason: string; guessedFormat?: string }> = [
        {
            relative: '.github/copilot/instructions.md',
            reason: 'not a documented location: the project file is ".github/copilot-instructions.md" and '
                + 'modular instructions live in ".github/instructions/**/*.instructions.md"',
            guessedFormat: PROJECT_INSTRUCTIONS.id,
        },
        {
            relative: 'copilot-instructions.md',
            reason: 'the project instruction file must live in ".github/", not at the repository root',
            guessedFormat: PROJECT_INSTRUCTIONS.id,
        },
        {
            relative: '.github/copilot-instructions.txt',
            reason: 'the project instruction file must be named "copilot-instructions.md"',
            guessedFormat: PROJECT_INSTRUCTIONS.id,
        },
        {
            relative: '.github/instructions.md',
            reason: 'modular instructions live in ".github/instructions/*.instructions.md", not in a single '
                + 'file beside the folder',
            guessedFormat: FILE_INSTRUCTIONS.id,
        },
    ];
    for (const probe of probes) {
        const file = path.join(workspaceRoot, probe.relative);
        if (await fs.isFile(file)) {
            result.rejected.push(refuse(file, probe.reason, probe.guessedFormat));
        }
    }

    // A `.copilot` folder inside the workspace is not user scope: the harness
    // reads the one under the home directory.
    const workspaceCopilot = path.join(workspaceRoot, '.copilot', 'instructions');
    const entries = await tryReadDirectory(fs, workspaceCopilot);
    for (const entry of entries ?? []) {
        if (entry.isDirectory) { continue; }
        result.rejected.push(refuse(
            path.join(workspaceCopilot, entry.name),
            '".copilot/instructions" is a user-scope location under the home directory; a copy inside the '
            + 'workspace is not read',
            USER_FILE_INSTRUCTIONS.id,
        ));
    }
}

/** Workspace scope: the project file, the AGENTS.md alternative, `.github/instructions`, nested AGENTS.md. */
async function detectWorkspace(root: AdapterRoot, fs: InstructionFs): Promise<DetectResult> {
    const result = emptyResult();
    const workspaceRoot = root.workspaceRoot;
    if (!workspaceRoot) { return result; }

    const projectFile = path.join(workspaceRoot, '.github', 'copilot-instructions.md');
    const agentsFile = path.join(workspaceRoot, 'AGENTS.md');
    const hasProject = await fs.isFile(projectFile);
    const hasAgents = await fs.isFile(agentsFile);

    if (hasProject) {
        result.files.push(accepted(
            projectFile,
            PROJECT_INSTRUCTIONS,
            'workspace',
            'enabled-unverified',
            'documented project instructions file for this harness',
        ));
    }
    if (hasAgents) {
        result.files.push(accepted(
            agentsFile,
            AGENTS_MD,
            'workspace',
            hasProject ? 'unknown' : 'enabled-unverified',
            hasProject
                ? 'documented as the alternative to ".github/copilot-instructions.md", which also exists: the '
                    + 'sources say "or" and do not state which of the two loads'
                : 'documented project instructions file (the AGENTS.md form)',
        ));
    }

    await scanInstructionDirectory(
        fs,
        path.join(workspaceRoot, '.github', 'instructions'),
        FILE_INSTRUCTIONS,
        'workspace',
        result,
    );
    await scanNestedAgents(fs, workspaceRoot, result);
    await collectWorkspaceRejections(fs, workspaceRoot, result);
    return result;
}

/** User scope: `~/.copilot/copilot-instructions.md` and `~/.copilot/instructions/**`. */
async function detectUser(root: AdapterRoot, fs: InstructionFs): Promise<DetectResult> {
    const result = emptyResult();
    const userHome = root.userHome;
    if (!userHome) { return result; }

    const general = path.join(userHome, '.copilot', 'copilot-instructions.md');
    if (await fs.isFile(general)) {
        result.files.push(accepted(
            general,
            USER_INSTRUCTIONS,
            'global',
            'enabled-unverified',
            'documented user-scope instructions file',
        ));
    }

    await scanInstructionDirectory(
        fs,
        path.join(userHome, '.copilot', 'instructions'),
        USER_FILE_INSTRUCTIONS,
        'global',
        result,
    );

    const probes: Array<{ relative: string; reason: string }> = [
        {
            relative: '.copilot/instructions.md',
            reason: 'documented as a folder of modular instructions (".copilot/instructions/**/*.instructions.md"); '
                + 'a single file beside the folder is not read',
        },
        {
            relative: '.github/copilot-instructions.md',
            reason: '"copilot-instructions.md" belongs to the workspace, in ".github/"; the user-scope file is '
                + '".copilot/copilot-instructions.md"',
        },
    ];
    for (const probe of probes) {
        const file = path.join(userHome, probe.relative);
        if (await fs.isFile(file)) {
            result.rejected.push(refuse(file, probe.reason));
        }
    }
    return result;
}

/** The Copilot harness adapter. */
export const copilotAdapter: InstructionAdapter = {
    id: 'copilot',
    client: 'vscode',
    harness: 'copilot',
    label: 'GitHub Copilot',
    formats: [
        PROJECT_INSTRUCTIONS,
        AGENTS_MD,
        FILE_INSTRUCTIONS,
        USER_INSTRUCTIONS,
        USER_FILE_INSTRUCTIONS,
    ],
    sourcesChecked: CHECKED,
    notInspected: [
        'Organization instructions are managed on GitHub rather than in a repository file; their availability '
        + 'depends on the client, so they are not read here.',
        'Editor settings that add *additional* instruction search locations are not read: they add locations, '
        + 'they do not govern the native folders, and they never decide that a native file is inactive.',
    ],
    detect: async (root, scope, fs) => (
        scope === 'workspace' ? detectWorkspace(root, fs) : detectUser(root, fs)
    ),
};



