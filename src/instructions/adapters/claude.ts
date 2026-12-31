// src/instructions/adapters/claude.ts
//
// Anthropic Claude harness adapter (Phase 1 / P1-B).
//
// Documented facts used here (all read on the date in `CHECKED`):
//
//   - Project instructions: `./CLAUDE.md` or `./.claude/CLAUDE.md`;
//     "CLAUDE.md and CLAUDE.local.md files in the directory hierarchy above the
//     working directory are loaded at launch. Files in subdirectories load on
//     demand."
//   - Local instructions: `./CLAUDE.local.md`.
//   - User instructions: `~/.claude/CLAUDE.md`, plus "user-level rules" in
//     `~/.claude/rules`.
//   - Rules: "Place markdown files in your project's `.claude/rules/`
//     directory… All `.md` files are discovered recursively"; "Rules without
//     `paths` frontmatter are loaded at launch with the same priority as
//     `.claude/CLAUDE.md`".
//   - Rule frontmatter: "`paths` is the only field Claude Code reads from a rule",
//     "a YAML list or a comma-separated string", and "Claude Code removes the
//     frontmatter before loading the rule into context".
//
// What the documentation does not settle is recorded as `unknown` with the open
// question as the reason — notably `AGENTS.md`, which is only read *in place of*
// CLAUDE.md and only when no CLAUDE.md/CLAUDE.local.md exists in the working
// directory or above it.

import * as path from 'path';

import { listFiles, relativeDisplayPath } from './fs';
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
    InstructionAdapter,
    InstructionFileFormat,
    InstructionFs,
    RejectedLocation,
    SourcesChecked,
} from './types';

const CHECKED: readonly SourcesChecked[] = [
    { date: '2026-12-31', url: 'https://code.claude.com/docs/en/memory' },
    {
        date: '2026-12-31',
        url: 'https://code.visualstudio.com/docs/agents/reference/custom-instructions-reference',
    },
];

/** How this adapter identifies every record it emits. */
const IDENTITY: AdapterIdentity = { id: 'claude', harness: 'claude' };

/** `paths` is the only rule frontmatter field Claude Code reads. */
const PATHS_FIELDS = [{ field: 'paths', kind: 'globs' as const }];

const PROJECT_MEMORY: InstructionFileFormat = {
    id: 'claude-project-memory',
    pattern: 'CLAUDE.md',
    loading: {
        formatId: 'claude-project-memory',
        location: 'CLAUDE.md',
        scope: 'workspace',
        recursion: 'none',
        frontmatter: [],
        gatedBy: [],
        documented:
            'Project instructions: "./CLAUDE.md or ./.claude/CLAUDE.md"; loaded at launch for every session '
            + 'that starts at or below this directory.',
        verification: 'enabled-unverified',
    },
    conditionFields: [],
    sourcesChecked: CHECKED,
};

const PROJECT_MEMORY_DOTDIR: InstructionFileFormat = {
    id: 'claude-project-memory-dotdir',
    pattern: '.claude/CLAUDE.md',
    loading: {
        formatId: 'claude-project-memory-dotdir',
        location: '.claude/CLAUDE.md',
        scope: 'workspace',
        recursion: 'none',
        frontmatter: [],
        gatedBy: [],
        documented: 'Project instructions may also live at "./.claude/CLAUDE.md".',
        unverified: 'The documentation does not state what happens when both CLAUDE.md forms exist.',
        verification: 'enabled-unverified',
    },
    conditionFields: [],
    sourcesChecked: CHECKED,
};

const LOCAL_MEMORY: InstructionFileFormat = {
    id: 'claude-local-memory',
    pattern: 'CLAUDE.local.md',
    loading: {
        formatId: 'claude-local-memory',
        location: 'CLAUDE.local.md',
        scope: 'workspace',
        recursion: 'none',
        frontmatter: [],
        gatedBy: [],
        documented:
            'Local instructions: "./CLAUDE.local.md" — personal, project-specific preferences, normally '
            + 'listed in .gitignore; loaded at launch like the project memory file.',
        verification: 'enabled-unverified',
    },
    conditionFields: [],
    sourcesChecked: CHECKED,
};

const PROJECT_RULES: InstructionFileFormat = {
    id: 'claude-project-rules',
    pattern: '.claude/rules/**/*.md',
    loading: {
        formatId: 'claude-project-rules',
        location: '.claude/rules/**/*.md',
        scope: 'workspace',
        recursion: 'recursive',
        frontmatter: ['paths'],
        gatedBy: [],
        documented:
            'Modular rules: markdown files in `.claude/rules/`; "All `.md` files are discovered recursively, '
            + 'so you can organize rules into subdirectories"; rules without `paths` frontmatter load at '
            + 'launch, path-scoped rules load on demand when a matching file is read or edited.',
        unverified:
            'A subdirectory\'s `.claude/rules/` files load on demand rather than at launch, so a rule in a '
            + 'nested folder is not necessarily in every session.',
        verification: 'enabled-unverified',
    },
    conditionFields: PATHS_FIELDS,
    sourcesChecked: CHECKED,
};

const USER_MEMORY: InstructionFileFormat = {
    id: 'claude-user-memory',
    pattern: '~/.claude/CLAUDE.md',
    loading: {
        formatId: 'claude-user-memory',
        location: '~/.claude/CLAUDE.md',
        scope: 'user',
        recursion: 'none',
        frontmatter: [],
        gatedBy: [],
        documented: 'User instructions: "~/.claude/CLAUDE.md" — personal preferences for all projects.',
        unverified:
            'If `CLAUDE_CONFIG_DIR` is set, the user memory file is the one in that directory instead.',
        verification: 'enabled-unverified',
    },
    conditionFields: [],
    sourcesChecked: CHECKED,
};

const USER_RULES: InstructionFileFormat = {
    id: 'claude-user-rules',
    pattern: '~/.claude/rules/**/*.md',
    loading: {
        formatId: 'claude-user-rules',
        location: '~/.claude/rules/**/*.md',
        scope: 'user',
        recursion: 'recursive',
        frontmatter: ['paths'],
        gatedBy: [],
        documented:
            'User-level rules live in `~/.claude/rules`; a user rule\'s `paths` patterns are relative to '
            + '"the session\'s primary working directory".',
        unverified:
            'The base directory of a user rule\'s `paths` is the session\'s working directory, which a static '
            + 'report cannot know.',
        verification: 'enabled-unverified',
    },
    conditionFields: PATHS_FIELDS,
    sourcesChecked: CHECKED,
};

const AGENTS_MD: InstructionFileFormat = {
    id: 'claude-agents-md',
    pattern: 'AGENTS.md',
    loading: {
        formatId: 'claude-agents-md',
        location: 'AGENTS.md',
        scope: 'workspace',
        recursion: 'unknown',
        frontmatter: [],
        gatedBy: [],
        documented:
            'Claude "can also read a repository\'s AGENTS.md files in place of CLAUDE.md", but "by default '
            + 'Claude reads AGENTS.md only when you have no CLAUDE.md or CLAUDE.local.md in your working '
            + 'directory or above it".',
        unverified:
            'Whether AGENTS.md is used depends on the working directory and on the project-instructions '
            + 'preference, neither of which this report can observe.',
        verification: 'unknown',
    },
    conditionFields: [],
    sourcesChecked: CHECKED,
};

/** True when `file` sits directly in `dir` (one level, no subdirectory). */
function isDirectChild(dir: string, file: string): boolean {
    const relative = relativeDisplayPath(dir, file);
    return relative.length > 0 && !relative.includes('/');
}

/**
 * `.claude/rules` scan: a file directly in the folder loads at launch, one in a
 * nested folder loads on demand — documented, and therefore a different state.
 */
async function scanRules(
    fs: InstructionFs,
    dir: string,
    format: InstructionFileFormat,
    scope: DiscoveredFile['scope'],
    result: DetectResult,
): Promise<void> {
    await scanRuleDirectory(IDENTITY, fs, dir, format, scope, {
        recursive: true,
        maxDepth: 8,
        accepts: name => name.toLowerCase().endsWith('.md'),
        rejectReason: name => `rule files must be markdown ("*.md"); "${name}" is not read`,
        classify: file => (isDirectChild(dir, file)
            ? {
                verification: 'enabled-unverified',
                note: 'documented rule file in .claude/rules; loads at launch unless it carries `paths`',
            }
            : {
                verification: 'unknown',
                note: 'a subdirectory\'s .claude/rules files load on demand, so it is not in every session',
            }),
    }, result);
}

/**
 * Nested `CLAUDE.md` files ("Files in subdirectories load on demand").
 *
 * Reported, never counted: the file is only in context once Claude works inside
 * that folder.
 */
async function scanNestedMemory(
    fs: InstructionFs,
    workspaceRoot: string,
    result: DetectResult,
): Promise<void> {
    const listing = await listFiles(fs, workspaceRoot, {
        recursive: true,
        maxDepth: 3,
        maxFiles: 500,
        matches: name => name === 'CLAUDE.md' || name === 'CLAUDE.local.md',
    });
    if (listing.truncated) {
        result.rejected.push(rejection(
            IDENTITY,
            workspaceRoot,
            'the workspace holds more nested CLAUDE.md files than this report reads; results are truncated',
        ));
    }
    for (const file of listing.files) {
        const relative = relativeDisplayPath(workspaceRoot, file);
        if (!relative.includes('/')) { continue; }
        if (relative.startsWith('.git/') || relative.includes('/node_modules/')) { continue; }
        const format = path.basename(file) === 'CLAUDE.local.md' ? LOCAL_MEMORY : PROJECT_MEMORY;
        result.files.push(discovered(
            IDENTITY,
            file,
            format,
            'project',
            'unknown',
            'a subdirectory CLAUDE.md loads on demand, so it is not in every session',
        ));
    }
}

/** Workspace scope: project memory, local memory, `.claude/rules`, `AGENTS.md`. */
async function detectWorkspace(root: AdapterRoot, fs: InstructionFs): Promise<DetectResult> {
    const result = emptyDetectResult(IDENTITY.id);
    const workspaceRoot = root.workspaceRoot;
    if (!workspaceRoot) { return result; }

    const projectMemory = path.join(workspaceRoot, 'CLAUDE.md');
    const dotdirMemory = path.join(workspaceRoot, '.claude', 'CLAUDE.md');
    const localMemory = path.join(workspaceRoot, 'CLAUDE.local.md');
    const agentsFile = path.join(workspaceRoot, 'AGENTS.md');

    if (await fs.isFile(projectMemory)) {
        result.files.push(discovered(
            IDENTITY,
            projectMemory,
            PROJECT_MEMORY,
            'workspace',
            'enabled-unverified',
            'documented project instructions file, loaded at launch',
        ));
    }
    if (await fs.isFile(dotdirMemory)) {
        result.files.push(discovered(
            IDENTITY,
            dotdirMemory,
            PROJECT_MEMORY_DOTDIR,
            'workspace',
            'enabled-unverified',
            'documented alternative location for the project memory file',
        ));
    }
    if (await fs.isFile(localMemory)) {
        result.files.push(discovered(
            IDENTITY,
            localMemory,
            LOCAL_MEMORY,
            'workspace',
            'enabled-unverified',
            'documented local (personal, project-specific) instructions file',
        ));
    }

    if (await fs.isFile(agentsFile)) {
        const shadowed = await fs.isFile(projectMemory) || await fs.isFile(localMemory);
        result.files.push(discovered(
            IDENTITY,
            agentsFile,
            AGENTS_MD,
            'workspace',
            'unknown',
            shadowed
                ? 'a CLAUDE.md or CLAUDE.local.md exists in this folder, so AGENTS.md is not read unless the '
                    + 'project-instructions preference selects agents'
                : 'AGENTS.md is read only when no CLAUDE.md or CLAUDE.local.md exists in the working directory '
                    + 'or above it, and the folders above this workspace are not inspected',
        ));
    }

    await scanRules(fs, path.join(workspaceRoot, '.claude', 'rules'), PROJECT_RULES, 'workspace', result);
    await scanNestedMemory(fs, workspaceRoot, result);

    const probes = [
        {
            relative: '.claude/instructions.md',
            reason: 'modular instructions live in ".claude/rules/*.md"; a single ".claude/instructions.md" is not '
                + 'a documented location',
        },
        {
            relative: '.claude/rules.md',
            reason: 'rules are a folder of markdown files (".claude/rules/*.md"), not a single file beside it',
        },
        {
            relative: '.claude/CLAUDE.txt',
            reason: 'the project memory file must be named "CLAUDE.md"',
        },
    ];
    for (const probe of probes) {
        const file = path.join(workspaceRoot, probe.relative);
        if (await fs.isFile(file)) {
            result.rejected.push(rejection(IDENTITY, file, probe.reason));
        }
    }
    return result;
}

/** User scope: `~/.claude/CLAUDE.md` and `~/.claude/rules/**`. */
async function detectUser(root: AdapterRoot, fs: InstructionFs): Promise<DetectResult> {
    const result = emptyDetectResult(IDENTITY.id);
    const userHome = root.userHome;
    if (!userHome) { return result; }

    const userMemory = path.join(userHome, '.claude', 'CLAUDE.md');
    if (await fs.isFile(userMemory)) {
        result.files.push(discovered(
            IDENTITY,
            userMemory,
            USER_MEMORY,
            'global',
            'enabled-unverified',
            'documented user-scope memory file',
        ));
    }
    await scanRules(fs, path.join(userHome, '.claude', 'rules'), USER_RULES, 'global', result);

    for (const relative of ['.claude/rules.md', '.claude/instructions.md']) {
        const file = path.join(userHome, relative);
        if (await fs.isFile(file)) {
            result.rejected.push(rejection(
                IDENTITY,
                file,
                'user-level rules are markdown files in "~/.claude/rules"; this path is not documented',
            ));
        }
    }
    return result;
}

/** The Claude harness adapter. */
export const claudeAdapter: InstructionAdapter = {
    id: 'claude',
    client: 'vscode',
    harness: 'claude',
    label: 'Anthropic Claude',
    formats: [
        PROJECT_MEMORY,
        PROJECT_MEMORY_DOTDIR,
        LOCAL_MEMORY,
        PROJECT_RULES,
        USER_MEMORY,
        USER_RULES,
        AGENTS_MD,
    ],
    sourcesChecked: CHECKED,
    notInspected: [
        'Managed policy instructions are organization-wide files outside the workspace and the home directory '
        + '(for example "C:\\Program Files\\ClaudeCode\\CLAUDE.md" on Windows); they are not read here.',
        'A CLAUDE_CONFIG_DIR that relocates the user memory file is not resolved: only "~/.claude" is inspected.',
    ],
    detect: async (root, scope, fs) => (
        scope === 'workspace' ? detectWorkspace(root, fs) : detectUser(root, fs)
    ),
};


