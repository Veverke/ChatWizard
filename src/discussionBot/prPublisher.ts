// src/discussionBot/prPublisher.ts
//
// Phase 5 — the human approval gate.
//
// The generator never touches the default branch. This module turns a validated
// draft into (a) a branch carrying exactly the files the run owns and (b) a pull
// request that describes itself: what was generated, the E2E verdict that proved
// it, the score that justified it, the validator's output, the frames, and the
// checklist a reviewer works through. Merging that PR is the approval — there is
// no other approval mechanism in the pipeline.
//
// Three properties are the whole design:
//
// 1. **Deterministic.** `buildPrBody` is a pure function of its arguments, so a
//    rerun over the same inputs produces a byte-identical body — which is what
//    lets `createOrUpdatePr` *update* an existing PR instead of opening a second
//    one, and what makes the PR diff readable.
// 2. **Idempotent.** `findOpenPr` is checked before anything is created, and
//    `commitAndPush` reports "nothing to commit" instead of failing when the
//    branch already carries the draft. Running the cycle twice updates, never
//    duplicates.
// 3. **Never sweeps up a human's dirty tree.** `commitAndPush` refuses to run
//    when `git status` shows a path this run does not own.
//
// ── Folder rule ──────────────────────────────────────────────────────────────
// This module stays a pure function of its arguments: `git` and `fetch` both
// arrive as seams and are implemented by the CLI (`scripts/discussions/pr.ts`)
// and by unit tests. No `spawn`, no `process.platform`, no repository path here —
// see the header of `types.ts`. That is what keeps
// `git mv src/discussionBot packages/discussion-engine/src` a folder move.

import { formatIssues } from './articleValidator';
import type { ValidationIssue } from './articleValidator';
import { toPosixPath } from './docAnalyzer';
import { slugify } from './markdown';
import { isPublished } from './registry';
import type {
    ArticleGeneratorKind,
    DiscussionBotConfig,
    Registry,
    ScoredTopic,
    ScenarioResult,
} from './types';

// ── Conventions ──────────────────────────────────────────────────────────────

/** Branch namespace every draft lives under: `discussion-bot/<date>-<topicId>`. */
export const PR_BRANCH_PREFIX = 'discussion-bot';

/** Prefix of the PR title; the rest is the article's problem-shaped H1. */
export const PR_TITLE_PREFIX = 'Generated Discussion: ';

/** Commit message prefix; the suffix is the `topicId`. */
export const COMMIT_MESSAGE_PREFIX = 'docs(discussions): draft ';

/** Labels applied to a draft PR. Both are created by hand once, per repository. */
export const DRAFT_LABELS: readonly string[] = ['discussion-draft', 'automated'];

/** Remote the draft branch is pushed to. The workflow's clone provides it. */
export const DEFAULT_REMOTE = 'origin';

/** GitHub REST API root; overridable so unit tests never reach the network. */
export const GITHUB_API_BASE = 'https://api.github.com';

/** The PAT environment variable. **`GITHUB_TOKEN` cannot create Discussions.** */
export const TOKEN_ENV = 'DISCUSSION_BOT_TOKEN';

/** `owner/repo`, which GitHub Actions sets for every job. */
export const REPOSITORY_ENV = 'GITHUB_REPOSITORY';

/**
 * Exit codes shared with `generate.ts` (work plan, Phase 5).
 *
 * `0` success, `1` unexpected error, `2` validation errors, `3` the E2E gate
 * blocked publication, `4` nothing to publish. The workflow maps `3` and `4` to a
 * **neutral** conclusion: an unready feature is a normal outcome, not a failure.
 */
export const PR_EXIT_CODES = {
    ok: 0,
    error: 1,
    invalid: 2,
    gateBlocked: 3,
    nothingToPublish: 4,
} as const;

/** The five ways one cycle can end. */
export type PrOutcome = 'pushed' | 'nothing' | 'gate-blocked' | 'invalid' | 'error';

/** The exit code one outcome maps to. Exhaustive, so a new outcome cannot be forgotten. */
export function exitCodeForOutcome(outcome: PrOutcome): number {
    switch (outcome) {
        case 'pushed':
            return PR_EXIT_CODES.ok;
        case 'invalid':
            return PR_EXIT_CODES.invalid;
        case 'gate-blocked':
            return PR_EXIT_CODES.gateBlocked;
        case 'nothing':
            return PR_EXIT_CODES.nothingToPublish;
        case 'error':
            return PR_EXIT_CODES.error;
    }
}

/** True when the outcome is a normal "not now" rather than a broken pipeline. */
export function isNeutralOutcome(outcome: PrOutcome): boolean {
    return outcome === 'gate-blocked' || outcome === 'nothing';
}

// ── Names ────────────────────────────────────────────────────────────────────

/** `discussion-bot/<yyyy-mm-dd>-<topicId>`: one branch per draft, per day. */
export function prBranchName(topic: { topicId: string }, date: string): string {
    return `${PR_BRANCH_PREFIX}/${date}-${slugify(topic.topicId)}`;
}

/** `Generated Discussion: <the article's H1>` — the PR title is the article title. */
export function prTitle(topic: { title: string }): string {
    return `${PR_TITLE_PREFIX}${topic.title}`;
}

/** `docs(discussions): draft <topicId>` — greppable in `git log --oneline`. */
export function prCommitMessage(topic: { topicId: string }): string {
    return `${COMMIT_MESSAGE_PREFIX}${topic.topicId}`;
}


// ── The PR body ──────────────────────────────────────────────────────────────

/** Everything {@link buildPrBody} renders; all of it is already computed. */
export interface PrBodyInput {
    /** The chosen topic, with its score and the terms that produced it. */
    topic: ScoredTopic;
    /** Repository-relative article path (`content/discussions/<stem>.md`). */
    articleFile: string;
    /** Repository-relative PNG paths, in article order. */
    screenshots: readonly string[];
    /** `yyyy-mm-dd` the article was generated for. */
    generatedAt: string;
    /** Which provider wrote the body; `template` unless an LLM rephrased it. */
    generator?: ArticleGeneratorKind;
    /** Why a configured LLM was not used, when that is the case. */
    llmReason?: string;
    /** The gate's verdict for `topic.scenario`; `undefined` when it did not run. */
    scenario?: ScenarioResult;
    /** Validator output; empty or absent renders "no issues". */
    issues?: readonly ValidationIssue[];
    /** The pipeline's durable memory; shown so dedup is verifiable in the PR. */
    registry: Registry;
    config: DiscussionBotConfig;
}

/** Table cells cannot contain a pipe or a newline. */
function cell(text: string): string {
    return text.replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');
}

/** A signed, fixed-precision score term, so two runs render identically. */
function signed(value: number): string {
    const rendered = value.toFixed(3);
    return value >= 0 ? `+${rendered}` : rendered;
}

/** `1 frame` / `3 frames`. */
function plural(count: number, noun: string): string {
    return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/**
 * Ends a sentence, so a gate reason (which carries no trailing punctuation of its
 * own) can be joined to the next one without producing `… may not be published
 * Publication is blocked`.
 */
function sentence(text: string): string {
    const trimmed = text.trim();
    return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/**
 * The E2E verdict as one paragraph.
 *
 * The verdict word is always in the same place — `PASSED` / `MISSING` / `FAILED` —
 * so the body can be skimmed; the sentence after it says what that means for the
 * merge.
 */
export function describeScenarioVerdict(result: ScenarioResult | undefined): string {
    if (result === undefined) {
        return 'The gate did not run for this draft, so the frames come from an earlier capture.'
            + ' Re-run `discussions:pr` before merging.';
    }

    if (result.status === 'passed') {
        return `\`PASSED\` in ${result.durationMs} ms — ${plural(result.screenshots.length, 'frame')}.`
            + ' The screenshots in this draft were captured during that run, in a real editor window.';
    }

    if (result.status === 'missing') {
        return `**\`MISSING\`** — ${sentence(result.error ?? 'the scenario spec does not exist')}`
            + ' Publication is blocked: a feature that cannot be demonstrated is not announced.';
    }

    return `**\`FAILED\`** — ${sentence(result.error ?? 'the scenario exited non-zero')}`
        + ' Publication is blocked: a documented feature that does not work is a documentation bug,'
        + ' not a marketing opportunity.';
}

/** The score table: every term, its source and the note that explains it. */
function scoreTable(topic: ScoredTopic): string[] {
    if (topic.breakdown.length === 0) {
        return ['_No scoring terms were recorded for this topic._'];
    }

    return [
        '| Term | Value | Source | Note |',
        '| --- | --- | --- | --- |',
        ...topic.breakdown.map((entry) =>
            `| \`${cell(entry.term)}\` | ${signed(entry.value)} | ${cell(entry.source ?? 'config')}`
                + ` | ${cell(entry.note ?? '')} |`),
        '',
        `**Score: ${topic.score.toFixed(3)}** — the sum of the terms above. A published topic, a title`
            + ' already on GitHub and a missing scenario each appear above as a negative term.',
    ];
}

/** The screenshot list, numbered in article order. */
function screenshotList(screenshots: readonly string[]): string[] {
    if (screenshots.length === 0) {
        return ['_This draft has no frames: `screenshots.enabled` is false, or the capture produced'
            + ' nothing usable._'];
    }

    return [
        '| # | File |',
        '| --- | --- |',
        ...screenshots.map((path, index) => `| ${index + 1} | \`${cell(path)}\` |`),
    ];
}

/** The checklist a reviewer ticks before merging. Merging *is* the approval. */
function checklist(): string[] {
    return [
        '- [ ] the screenshots show the current UI, not an older build',
        '- [ ] the problem statement is accurate for this product',
        '- [ ] no unverifiable claims (numbers, benchmarks, customer names)',
        '- [ ] nothing compares the product with a named competitor',
        '- [ ] merging this PR publishes the Discussion — it is the approval gate',
    ];
}

/**
 * Renders the whole PR body.
 *
 * Deterministic by construction: fixed section order, fixed table columns, no
 * clock, no environment, no filesystem. Two runs over the same inputs produce a
 * byte-identical body, which is what makes "update the existing PR" a no-op diff
 * when nothing changed — and what the unit tests pin.
 */
export function buildPrBody(input: PrBodyInput): string {
    const { topic } = input;
    const published = isPublished(topic.topicId, input.registry);
    const generator = input.generator ?? 'template';

    const facts: [string, string][] = [
        ['topic', `\`${topic.topicId}\``],
        ['feature', `\`${topic.feature}\``],
        ['use case', `\`${topic.useCase}\``],
        ['scenario', `\`${topic.scenario === '' ? '(none)' : topic.scenario}\``],
        ['generated', `\`${input.generatedAt}\``],
        ['generator', `\`${generator}\``],
        ['category', `\`${input.config.publishing.category}\``],
        ['article', `\`${input.articleFile}\``],
        ['frames', String(input.screenshots.length)],
    ];

    const factsTable = [
        '| Field | Value |',
        '| --- | --- |',
        ...facts.map(([field, value]) => `| ${field} | ${cell(value)} |`),
    ];

    // A configured-but-unusable LLM is worth explaining in the PR, not only in
    // the frontmatter: it changes how much of the prose a human actually wrote.
    const llmNote = input.llmReason === undefined
        ? []
        : ['', `> The article was **not** polished by an LLM: ${input.llmReason}`];

    const registryLine = published === undefined
        ? `\`${input.config.tracking.file}\` holds `
            + `${plural(input.registry.published.length, 'published discussion')};`
            + ` \`${topic.topicId}\` is not among them.`
        : `\`${input.config.tracking.file}\` already records \`${topic.topicId}\` as discussion`
            + ` #${published.discussionNumber} — this draft is a duplicate and must not be merged.`;

    return [
        '## Generated discussion draft',
        '',
        `**${topic.title}**`,
        '',
        ...factsTable,
        ...llmNote,
        '',
        '### E2E verdict',
        '',
        describeScenarioVerdict(input.scenario),
        '',
        '### Why this topic',
        '',
        ...scoreTable(topic),
        '',
        formatIssues(input.issues ?? []),
        '',
        '### Screenshots',
        '',
        ...screenshotList(input.screenshots),
        '',
        '### Registry',
        '',
        registryLine,
        '',
        '### Reviewer checklist',
        '',
        ...checklist(),
        '',
    ].join('\n');
}


// ── Git: branch, commit, push ────────────────────────────────────────────────

/**
 * What one `git` invocation produced — a subset of `spawnSync`'s result.
 *
 * `scripts/discussions/pr.ts` implements this with `spawnSync`; a unit test
 * implements it with a recorder. Nothing here knows whether git exists.
 */
export type GitRunner = (
    args: readonly string[],
    options: { cwd: string },
) => { code: number; stdout: string; stderr: string };

/** Options for {@link commitAndPush}. */
export interface CommitAndPushOptions {
    /** The git seam. */
    run: GitRunner;
    /** Repository root every command runs in. */
    cwd: string;
    /** Branch to create or update (`prBranchName`). */
    branch: string;
    /** Repository-relative POSIX paths this run owns and stages. */
    files: readonly string[];
    /** Commit message (`prCommitMessage`). */
    message: string;
    /** Remote to push to; default {@link DEFAULT_REMOTE}. */
    remote?: string;
    /**
     * Paths that may be dirty without belonging to this commit — the registry,
     * typically, because a discovery run may have rewritten it. They are tolerated
     * but never staged: the bot commits only what it generated.
     */
    tolerated?: readonly string[];
}

/** What {@link commitAndPush} did. */
export interface CommitOutcome {
    ok: boolean;
    /** True when a commit was created. */
    committed: boolean;
    /** True when the branch was pushed. */
    pushed: boolean;
    branch: string;
    /** Why the run stopped; present only when `ok` is false. */
    reason?: string;
    /** Informational note on a successful run (\"nothing to commit\"). */
    note?: string;
    /** Every git argv that ran, for the CLI log and the job summary. */
    commands: string[];
}

/** POSIX separators and no leading `./`, so ownership compares like with like. */
function normalizePath(filePath: string): string {
    return toPosixPath(filePath.trim()).replace(/^\.?\/+/, '');
}

/** Git quotes a path containing specials, and escapes `"` and `\` inside it. */
function unquotePath(pathText: string): string {
    if (pathText.length < 2 || !pathText.startsWith('"') || !pathText.endsWith('"')) {
        return pathText;
    }
    return pathText.slice(1, -1).replace(/\\(.)/g, '$1');
}

/**
 * The paths named by `git status --porcelain` output.
 *
 * Handles the three shapes the bot can meet: a normal `XY <path>` line, an
 * untracked `?? <path>` line, and a rename (`R  old -> new`), where the *new*
 * name is the one on disk. A path with a trailing slash (a wholly untracked
 * directory) keeps it, so ownership by prefix still works.
 */
export function parseStatusPaths(porcelain: string): string[] {
    const paths: string[] = [];

    for (const line of porcelain.split(/\r?\n/)) {
        if (line.trim() === '' || line.length < 4) { continue; }
        // `XY ` is two status columns and a space; the path starts at index 3.
        let rest = line.slice(3);
        const arrow = rest.lastIndexOf(' -> ');
        if (arrow !== -1) { rest = rest.slice(arrow + 4); }
        const normalized = normalizePath(unquotePath(rest.trim()));
        if (normalized !== '') { paths.push(normalized); }
    }

    return paths;
}

/**
 * Which changed paths this run does not own.
 *
 * The bot must never sweep up a human's dirty tree, so the check is the *first*
 * thing `commitAndPush` does. A path is owned when it is one of `owned` or lives
 * inside a directory given explicitly as `owned` (a trailing `/`), which is what
 * makes an article's asset folder one entry rather than one entry per PNG.
 */
export function unrelatedChanges(changed: readonly string[], owned: readonly string[]): string[] {
    const files = new Set<string>();
    const directories: string[] = [];

    for (const entry of owned.map(normalizePath)) {
        if (entry === '') { continue; }
        if (entry.endsWith('/')) { directories.push(entry); } else { files.add(entry); }
    }

    return changed
        .map(normalizePath)
        .filter((path) => !files.has(path))
        .filter((path) => !directories.some((directory) => path.startsWith(directory)));
}

/** The first non-empty line of git's output, flattened for a one-line reason. */
function firstLine(text: string): string {
    const line = text.split(/\r?\n/).map((entry) => entry.trim()).find((entry) => entry !== '');
    return line ?? '';
}

/** A reason that names a few offenders instead of all of them. */
function summarise(items: readonly string[], limit = 5): string {
    const shown = items.slice(0, limit).join(', ');
    const rest = items.length - limit;
    return rest > 0 ? `${shown} and ${rest} more` : shown;
}

/** `git checkout -b x` — a log line a human can copy and run. */
export function formatGitCommand(args: readonly string[]): string {
    return ['git', ...args]
        .map((argument) => (/[\s"]/.test(argument) ? JSON.stringify(argument) : argument))
        .join(' ');
}


/**
 * Creates or updates the draft branch, stages exactly the files this run owns,
 * commits and pushes.
 *
 * The order is the safety property:
 *
 * 1. `git status --porcelain` first, and refuse when the tree holds anything this
 *    run does not own — the bot must never sweep up a human's work in progress.
 * 2. Only then does it touch the branch, staging only `files`.
 * 3. `push --force-with-lease` because a rerun of the same day's draft must
 *    replace its own branch, not fight it; the lease keeps that from clobbering
 *    somebody else's commit.
 *
 * Both `commit` and `push` pass `--no-verify`: the pipeline's own gates (the
 * validator, the E2E gate, CI) are what validate this branch, and a developer's
 * pre-push hook would run the entire coverage suite on a bot commit.
 *
 * Never throws for an expected outcome — a dirty tree, a failed git command and
 * a nothing-to-commit rerun are all *results*, because the CLI maps them to exit
 * codes and a job summary.
 */
export function commitAndPush(options: CommitAndPushOptions): CommitOutcome {
    const remote = options.remote ?? DEFAULT_REMOTE;
    const owned = options.files.map(normalizePath).filter((file) => file !== '');
    const commands: string[] = [];

    const git = (args: readonly string[]): { code: number; stdout: string; stderr: string } => {
        commands.push(formatGitCommand(args));
        return options.run(args, { cwd: options.cwd });
    };

    const failed = (reason: string, state: { committed?: boolean } = {}): CommitOutcome => ({
        ok: false,
        committed: state.committed ?? false,
        // A run that never reached the push cannot claim the branch is up to date.
        pushed: false,
        branch: options.branch,
        reason,
        commands,
    });

    if (owned.length === 0) {
        return failed('there is nothing to commit: the run produced no file');
    }

    // ── 1. Never sweep up a human's dirty tree ───────────────────────────────
    // `--untracked-files=all` matters: without it git collapses a wholly
    // untracked directory into one `?? content/` line, and the ownership check
    // would then be comparing a directory against file paths — which on the first
    // run of a new repository blocks the run it was supposed to allow.
    const status = git(['status', '--porcelain', '--untracked-files=all']);
    if (status.code !== 0) {
        return failed(`git status failed: ${firstLine(status.stderr) || `exit ${status.code}`}`);
    }

    const stray = unrelatedChanges(
        parseStatusPaths(status.stdout),
        [...owned, ...(options.tolerated ?? [])],
    );
    if (stray.length > 0) {
        return failed(
            `the working tree has changes this run does not own: ${summarise(stray)}`
                + ' — commit or stash them first, the bot never stages somebody else\'s work',
        );
    }

    // ── 2. On the draft branch ───────────────────────────────────────────────
    const exists = git(['rev-parse', '--verify', '--quiet', `refs/heads/${options.branch}`]);
    const checkout = exists.code === 0
        ? git(['checkout', options.branch])
        : git(['checkout', '-b', options.branch]);
    if (checkout.code !== 0) {
        return failed(
            `cannot switch to ${options.branch}: ${firstLine(checkout.stderr) || `exit ${checkout.code}`}`,
        );
    }

    // ── 3. Stage exactly this run's files ────────────────────────────────────
    const add = git(['add', '--', ...owned]);
    if (add.code !== 0) {
        return failed(`git add failed: ${firstLine(add.stderr) || `exit ${add.code}`}`);
    }

    // ── 4. Nothing staged ⇒ the branch already carries this draft ────────────
    const staged = git(['status', '--porcelain', '--', ...owned]);
    if (staged.code !== 0) {
        return failed(`git status failed: ${firstLine(staged.stderr) || `exit ${staged.code}`}`);
    }
    if (staged.stdout.trim() === '') {
        return {
            ok: true,
            committed: false,
            pushed: false,
            branch: options.branch,
            note: 'the branch already carries this exact draft; nothing to commit',
            commands,
        };
    }

    // ── 5. Commit ────────────────────────────────────────────────────────────
    const commit = git(['commit', '--no-verify', '-m', options.message]);
    if (commit.code !== 0) {
        return failed(`git commit failed: ${firstLine(commit.stderr) || `exit ${commit.code}`}`);
    }

    // ── 6. Push ──────────────────────────────────────────────────────────────
    const push = git(['push', '--no-verify', '--force-with-lease', remote, options.branch]);
    if (push.code !== 0) {
        // The commit exists locally, so the outcome says so: a rerun only has to
        // repeat the push, and the log should not imply the work was lost.
        return failed(
            `git push failed: ${firstLine(push.stderr) || `exit ${push.code}`}`,
            { committed: true },
        );
    }

    return { ok: true, committed: true, pushed: true, branch: options.branch, commands };
}


// ── GitHub REST: the PR itself ────────────────────────────────────────────────

/** The subset of a `fetch` response this module reads. */
export interface RestResponseLike {
    ok: boolean;
    status: number;
    text(): Promise<string>;
}

/**
 * A request this module sends.
 *
 * `body` is **optional**, unlike the LLM transport's: `fetch` rejects a `GET`
 * that carries one, and most of what a PR needs is a `GET`.
 */
export interface RestRequestInit {
    method: string;
    headers: Record<string, string>;
    body?: string;
}

/**
 * A minimal `fetch`, injectable so no unit test touches the network and the
 * engine keeps its "zero dependencies" rule. Structurally satisfied by the
 * runtime's `fetch`, which the CLI passes in.
 */
export type RestFetch = (url: string, init: RestRequestInit) => Promise<RestResponseLike>;

/** What the REST helpers need to know about where to look. */
export interface RestTarget {
    fetch: RestFetch;
    token: string;
    owner: string;
    repo: string;
    /** API root; default {@link GITHUB_API_BASE}. */
    apiBase?: string;
}

/** A GitHub REST failure. The message never contains the token. */
export class GitHubRestError extends Error {
    constructor(
        message: string,
        /** HTTP status, when the failure came from the transport. */
        readonly status?: number,
    ) {
        super(message);
        this.name = 'GitHubRestError';
    }
}

/**
 * What a 401/403 most likely means here, said out loud.
 *
 * The single most common failure of a first implementation is using
 * `GITHUB_TOKEN` (which has no `discussions` permission) or a PAT with the wrong
 * scopes, and getting a bare 403 back. Naming the variable and the scopes turns a
 * mystery into a fix.
 */
export const AUTH_HINT = `${TOKEN_ENV} is missing, expired or lacks the required scopes`
    + ' (Contents: read/write, Pull requests: read/write, Discussions: read/write)';

/** The `message` field of a GitHub error body, or the raw body when it is not JSON. */
function githubMessage(text: string): string {
    try {
        const parsed = JSON.parse(text) as { message?: unknown; errors?: unknown };
        const parts: string[] = [];
        if (typeof parsed.message === 'string' && parsed.message !== '') { parts.push(parsed.message); }
        if (Array.isArray(parsed.errors)) {
            for (const entry of parsed.errors) {
                if (typeof entry === 'string') { parts.push(entry); }
                else if (typeof entry === 'object' && entry !== null) {
                    const message = (entry as { message?: unknown }).message;
                    if (typeof message === 'string') { parts.push(message); }
                }
            }
        }
        if (parts.length > 0) { return parts.join('; '); }
    } catch { /* not JSON: fall through to the raw body */ }
    return text.trim().slice(0, 300);
}

/** One `fetch` round trip: JSON out, a typed error for anything non-2xx. */
async function requestJson(
    target: RestTarget,
    method: string,
    path: string,
    body?: unknown,
): Promise<unknown> {
    const apiBase = (target.apiBase ?? GITHUB_API_BASE).replace(/\/+$/, '');
    const url = `${apiBase}${path}`;
    const headers: Record<string, string> = {
        Authorization: `Bearer ${target.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'chatwizard-discussion-bot',
    };
    if (body !== undefined) { headers['Content-Type'] = 'application/json'; }

    let response: RestResponseLike;
    let text: string;
    try {
        response = await target.fetch(url, {
            method,
            headers,
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        text = await response.text();
    } catch (error) {
        throw new GitHubRestError(`${method} ${path} could not be sent: ${(error as Error).message}`);
    }

    if (!response.ok) {
        const detail = githubMessage(text);
        const hint = response.status === 401 || response.status === 403 ? ` — ${AUTH_HINT}` : '';
        throw new GitHubRestError(
            `${method} ${path} answered ${response.status}: ${detail}${hint}`,
            response.status,
        );
    }

    if (text.trim() === '') { return undefined; }
    try {
        return JSON.parse(text);
    } catch {
        throw new GitHubRestError(`${method} ${path} did not answer with JSON`, response.status);
    }
}


/** An open pull request; only the number and URL are ever needed. */
export interface PullRequestRef {
    number: number;
    /** `html_url`, when the API returned one. */
    url?: string;
}

/** Options for {@link findOpenPr}. */
export interface FindOpenPrOptions extends RestTarget {
    /** Head branch name, without the `owner:` namespace (same-repository PR). */
    branch: string;
}

/**
 * The open PR for a branch, or `undefined` when there is none.
 *
 * This is the idempotency guard: a second run of the same draft finds its own PR
 * and updates it instead of opening a sibling. The `head` filter needs the
 * `owner:` namespace even for a same-repository branch, which is why the owner
 * appears in the query string as well as in the path.
 */
export async function findOpenPr(options: FindOpenPrOptions): Promise<PullRequestRef | undefined> {
    const head = encodeURIComponent(`${options.owner}:${options.branch}`);
    const path = `/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}`
        + `/pulls?head=${head}&state=open`;
    const payload = await requestJson(options, 'GET', path);

    if (!Array.isArray(payload) || payload.length === 0) { return undefined; }

    const first = payload[0] as { number?: unknown; html_url?: unknown };
    if (typeof first.number !== 'number') {
        throw new GitHubRestError('the pull-request list did not contain a "number"');
    }
    return {
        number: first.number,
        ...(typeof first.html_url === 'string' ? { url: first.html_url } : {}),
    };
}

/** The three things {@link createOrUpdatePr} can do. */
export type PullRequestStatus = 'created' | 'updated' | 'skipped';

/** Options for {@link createOrUpdatePr}. */
export interface CreateOrUpdatePrOptions extends RestTarget {
    /** Head branch (`prBranchName`). */
    branch: string;
    /** Base branch — `publishing.defaultBranch`. */
    base: string;
    title: string;
    body: string;
    /**
     * `approval.mode`. With `none` the draft is pushed and *no* PR is opened, which
     * is the documented escape hatch — and the reason `none` can never be the
     * default: without a PR, nobody approves anything.
     */
    approvalMode: 'pull-request' | 'none';
    /** The open PR found by {@link findOpenPr}, when there is one. */
    existing?: PullRequestRef;
    /** Labels to apply; default {@link DRAFT_LABELS}. */
    labels?: readonly string[];
}

/** What {@link createOrUpdatePr} did, and anything it could not do. */
export interface PullRequestOutcome {
    status: PullRequestStatus;
    /** PR number; `0` when the PR was skipped. */
    number: number;
    url?: string;
    /** Why nothing was created (`approval.mode: none`). */
    reason?: string;
    /** Non-fatal problems — a failed label, typically. A label is not worth a red build. */
    warnings: string[];
}

/**
 * Opens the draft PR, or updates the one an earlier run opened.
 *
 * Only the title and the body are updated: the head and base cannot change
 * without rewriting history, and a reviewer's edits to the body are exactly what
 * the next run is supposed to replace.
 *
 * Labels are applied through the issues endpoint (the pull-request create call
 * takes none) and a labelling failure is a warning, not an error: a PR without a
 * label is still reviewable, and the label is a convenience for the human
 * filtering the list.
 */
export async function createOrUpdatePr(
    options: CreateOrUpdatePrOptions,
): Promise<PullRequestOutcome> {
    const warnings: string[] = [];

    if (options.approvalMode === 'none') {
        return {
            status: 'skipped',
            number: 0,
            reason: 'approval.mode is "none", so the draft branch was pushed without a pull request',
            warnings,
        };
    }

    const ownerPath = `/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}`;

    let payload: unknown;
    let status: PullRequestStatus;
    if (options.existing === undefined) {
        payload = await requestJson(options, 'POST', `${ownerPath}/pulls`, {
            title: options.title,
            body: options.body,
            head: options.branch,
            base: options.base,
        });
        status = 'created';
    } else {
        payload = await requestJson(options, 'PATCH', `${ownerPath}/pulls/${options.existing.number}`, {
            title: options.title,
            body: options.body,
        });
        status = 'updated';
    }

    const result = payload as { number?: unknown; html_url?: unknown } | undefined;
    const number = typeof result?.number === 'number' ? result.number : options.existing?.number ?? 0;
    if (number === 0) {
        throw new GitHubRestError(`the ${status} pull request came back without a number`);
    }

    const labels = [...(options.labels ?? DRAFT_LABELS)];
    if (labels.length > 0) {
        try {
            await requestJson(options, 'POST', `${ownerPath}/issues/${number}/labels`, { labels });
        } catch (error) {
            warnings.push(`the pull request was ${status} but could not be labelled: ${(error as Error).message}`);
        }
    }

    return {
        status,
        number,
        ...(typeof result?.html_url === 'string' ? { url: result.html_url } : {}),
        warnings,
    };
}

