// src/instructions/adapters/types.ts
//
// The adapter contract (Phase 1 / P1-A), frozen before any adapter implementation
// so the Copilot, Claude and Codex adapters and the resolver develop against one
// shape.
//
// Three rules shape everything below:
//
//   1. An adapter states only what its documentation states. Whatever it cannot
//      settle is recorded as `unknown` — an honest `unknown` is worth more than a
//      wrong `enabled` (work plan §5.3).
//   2. An adapter never performs file I/O itself and never imports `vscode`: file
//      access arrives as an injected {@link InstructionFs}, so the same code runs
//      against a temp directory tree in a unit test and against
//      `vscode.workspace.fs` in the extension host.
//   3. `client → harness → formats`, never "assistants in a single chain": the
//      harness decides instruction support, the language model does not
//      (work plan §5.4, decision D5).

import type { InstructionConditions, InstructionScope } from '../registry';

/**
 * One documentation page a format's rules were read from.
 *
 * Recorded per format, with the date it was read, because the instruction
 * surfaces churn: a claim without a citation is a rumour (work plan §5.4/§11).
 */
export interface SourcesChecked {
    /** ISO date (`YYYY-MM-DD`) the page was read. */
    date: string;
    /** Absolute URL of the page. */
    url: string;
}

/**
 * What we can honestly say about a file being part of a harness's context.
 *
 * - `loaded` — proven to be in a specific agent execution. Never claimed in
 *   Phase 1: a plain model call cannot be introspected.
 * - `enabled-unverified` — present at a documented, harness-native location.
 * - `unknown` — the documentation does not settle it, or the state depends on
 *   runtime facts this adapter cannot observe.
 */
export type VerificationState = 'loaded' | 'enabled-unverified' | 'unknown';

/** The strongest state an adapter may claim for a file it merely found. */
export type AdapterVerification = Exclude<VerificationState, 'loaded'>;

/** `user` = personal, machine-wide; `workspace` = the open folder; `project` = a nested folder on a discovery chain. */
export type FileScope = 'user' | 'workspace' | 'project';

/** How deep the harness reads a directory. */
export type RecursionBehaviour = 'none' | 'recursive' | 'unknown';

/** A harness/editor setting that gates a format. Recorded, never read as truth. */
export interface HarnessGate {
    /** Verbatim setting id, so a reader can look it up. */
    setting: string;
    /** Which harness the setting belongs to. */
    harness: string;
    /** What the setting does, in one sentence. */
    note: string;
}

/**
 * Everything an adapter knows about *how* one format is loaded.
 *
 * `documented` is the part the sources settle; `unverified` is the part they do
 * not, and it is what justifies an `unknown` verification state later.
 */
export interface LoadingSemantics {
    /** The format this describes. */
    formatId: string;
    /** The location as the documentation states it, relative to the scope root. */
    location: string;
    /** Which scope the location belongs to. */
    scope: FileScope;
    /** Whether subdirectories of the location are read. */
    recursion: RecursionBehaviour;
    /** Frontmatter field names this format honours, verbatim. */
    frontmatter: readonly string[];
    /** Harness settings that gate the format. */
    gatedBy: readonly HarnessGate[];
    /** What the sources settle, in the source's own terms. */
    documented: string;
    /** What they do not settle — the reason a state can be `unknown`. */
    unverified?: string;
    /** The strongest state this format can support. */
    verification: AdapterVerification;
}

/** A frontmatter field that carries a glob condition (`applyTo`, `paths`, …). */
export interface ConditionField {
    /** Verbatim frontmatter key. */
    field: string;
    /** The only kind Phase 1 understands: a list of globs relative to the scope root. */
    kind: 'globs';
}

/** One instruction file format an adapter knows. */
export interface InstructionFileFormat {
    /** Stable id, e.g. `copilot-project-instructions`. */
    id: string;
    /** Path pattern relative to the scope root; `**` means "any depth". */
    pattern: string;
    /** How the harness loads it, and how sure we are. */
    loading: LoadingSemantics;
    /** Frontmatter fields to turn into {@link InstructionConditions}. */
    conditionFields: readonly ConditionField[];
    /** Documentation pages this format was verified against. */
    sourcesChecked: readonly SourcesChecked[];
}

/** Where an adapter looks: the workspace folder, the home directory, the environment. */
export interface AdapterRoot {
    /** Absolute path of the workspace folder, when one is open. */
    workspaceRoot?: string;
    /**
     * Absolute path of the directory a discovery chain ends at (the harness's
     * "current working directory"). Defaults to `workspaceRoot`.
     */
    workingDirectory?: string;
    /** Absolute path of the user's home directory. */
    userHome?: string;
    /** Environment, injected so `CODEX_HOME` can be pointed at a fixture. */
    env?: Readonly<Record<string, string | undefined>>;
}

/** The two scopes a discovery pass runs over. */
export type DiscoveredScope = 'workspace' | 'user';

/** One directory entry, as much as the adapters need. */
export interface FsEntry {
    name: string;
    isDirectory: boolean;
}

/**
 * The filesystem seam.
 *
 * Deliberately read-only and four methods wide: Phase 1 has no write path at
 * all, and an interface that cannot write is a stronger guarantee than a code
 * review promise.
 */
export interface InstructionFs {
    /** Reads a file as UTF-8 text. Rejects when the file does not exist. */
    readFile(filePath: string): Promise<string>;
    /** Lists a directory (unsorted; callers sort). Rejects when it does not exist. */
    readDirectory(dirPath: string): Promise<readonly FsEntry[]>;
    /** True when the path exists and is a regular file. */
    isFile(filePath: string): Promise<boolean>;
    /** True when the path exists and is a directory. */
    isDirectory(dirPath: string): Promise<boolean>;
}

/** A file an adapter found at a documented location. */
export interface DiscoveredFile {
    /** Absolute path. */
    file: string;
    /** The adapter that claimed it. */
    adapterId: string;
    /** The harness that loads it. */
    harness: string;
    /** The format it matched. */
    formatId: string;
    /** Registry scope: user files are `global`, workspace files `workspace`, chained files `project`. */
    scope: Exclude<InstructionScope, 'file' | 'task'>;
    /** How strongly the adapter can vouch for it being loaded. */
    verification: AdapterVerification;
    /** Why the state is what it is, in one sentence. Never empty for `unknown`. */
    note?: string;
    /**
     * Position in a discovery chain, `0` = closest to the working directory.
     * Absent when the format is a single location rather than a chain.
     */
    order?: number;
    /** The format's loading semantics. */
    loading: LoadingSemantics;
    /** The format's citations. */
    sourcesChecked: readonly SourcesChecked[];
}

/**
 * A location that looks like an instruction file but is not one, and why.
 *
 * This is what keeps the resolver from silently ignoring a file the user
 * believes is loaded: a rejection is a statement, not an absence.
 */
export interface RejectedLocation {
    file: string;
    adapterId: string;
    harness: string;
    /** Which format the user probably mistook it for. */
    guessedFormat?: string;
    /** Why it is not a documented instruction file. */
    reason: string;
}

/** Everything one adapter found in one scope. */
export interface DetectResult {
    adapterId: string;
    /** Absolute paths that could not be read, with the reason. */
    unreadable: RejectedLocation[];
    files: DiscoveredFile[];
    rejected: RejectedLocation[];
}

/** The contract every harness adapter implements. */
export interface InstructionAdapter {
    /** Stable id (`copilot`, `claude`, `codex`, …). */
    readonly id: string;
    /** The client the harness runs in (`vscode`). */
    readonly client: string;
    /** The harness whose loading rules this adapter encodes. */
    readonly harness: string;
    /** Human label for the UI. */
    readonly label: string;
    /** The formats it can recognise. */
    readonly formats: readonly InstructionFileFormat[];
    /** Citations covering the adapter as a whole. */
    readonly sourcesChecked: readonly SourcesChecked[];
    /**
     * Facts inside this harness that Phase 1 does not inspect, stated so the
     * report cannot imply more coverage than it has.
     */
    readonly notInspected: readonly string[];
    /**
     * Finds the files of this harness in one scope.
     *
     * `detect(root, scope)` per the frozen contract; the filesystem is the third
     * argument because no adapter may reach for a real disk on its own.
     */
    detect(root: AdapterRoot, scope: DiscoveredScope, fs: InstructionFs): Promise<DetectResult>;
}

