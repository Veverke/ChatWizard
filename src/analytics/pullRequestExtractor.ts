// src/analytics/pullRequestExtractor.ts
//
// Identifies pull requests referenced in a chat session — the source of the
// reader's `PRs` entity type.
//
// Two kinds of reference are recognised:
//
//   1. **Full PR URLs** on the supported platforms:
//        - GitHub / GitHub Enterprise  `/<owner>/<repo>/pull/<n>`
//        - GitLab                      `/<group>/<repo>/-/merge_requests/<n>`
//        - Bitbucket                   `/<owner>/<repo>/pull-requests/<n>`
//        - Azure DevOps                `/<org>/<project>/_git/<repo>/pullrequest/<n>`
//   2. **Bare mentions** — `PR #123`, `PR#123`, `PR 123`, `pull request #123`.
//      A bare mention only carries a number, so it is resolved against the
//      session's repository (`PullRequestRepoHint`) or, when that is unknown,
//      against the repository of a full PR URL found in the same conversation.
//      Without either the mention is still listed (the reader can jump to it),
//      but it carries no URL and therefore no platform link.
//
// Everything here is pure — no I/O, no `vscode` — so it runs inside the regex
// entity pass and is fully unit-testable.

import type { PullRequestEntity } from '../types/index';

/** Maximum number of pull requests reported for one session. */
export const MAX_PULL_REQUESTS = 30;

/** Platform assumed when a bare `PR #123` is resolved against a host-less repository hint. */
export const DEFAULT_PULL_REQUEST_HOST = 'github.com';

/** Repository a bare `PR #123` mention belongs to. */
export interface PullRequestRepoHint {
    /** Platform host (`github.com`, `gitlab.example.com`, …); defaults to GitHub. */
    host?: string;
    /** `owner/repo` (GitLab: `group/subgroup/repo`; Azure: `project/repo`). */
    repo: string;
}

// ─── Patterns ─────────────────────────────────────────────────────────────────

/** Absolute http(s) URL; sentence punctuation is trimmed afterwards. */
const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/gi;

/** `scheme://host` plus the (query/fragment-free) path. */
const URL_PARTS_RE = /^(https?):\/\/([^/?#]+)(\/[^?#]*)?/i;

/** Bare `PR #123` / `pull request #123` mentions. */
const BARE_PR_RE = /\b(?:PRs?|pull\s+requests?)[\s:#]*(\d{1,7})\b/gi;

/** Trailing characters that end a sentence rather than a URL. */
const URL_TRAILING_RE = /[.,;:!?'"*_\]}]+$/;

/** `git@github.com:owner/repo.git` — scp-style remotes. */
const SCP_REMOTE_RE = /^[^@/]+@([^:/]+):(.+)$/;

/** A PR/MR number segment — digits only, no version tails. */
const PR_NUMBER_RE = /^\d{1,7}$/;

// ─── URL helpers ──────────────────────────────────────────────────────────────

/**
 * Trims sentence punctuation and unbalanced closing parens off a URL —
 * `see https://github.com/o/r/pull/1.` keeps the dot outside the link, while
 * `https://en.wikipedia.org/wiki/Foo_(bar)` keeps its parens.
 */
function trimUrl(raw: string): string {
    let url = raw.replace(URL_TRAILING_RE, '');

    while (/\)$/.test(url)) {
        const opens = (url.match(/\(/g) ?? []).length;
        const closes = (url.match(/\)/g) ?? []).length;
        if (closes <= opens) { break; }
        url = url.slice(0, -1).replace(URL_TRAILING_RE, '');
    }

    return url;
}

/** `user@host:8443` → `host` (lower-cased) — what a platform host really is. */
function bareHost(hostPart: string): string {
    return hostPart
        .replace(/^.*@/, '')
        .replace(/:\d+$/, '')
        .toLowerCase();
}

/** Turns a path into `a/b/c`, dropping empty segments, `.`/`..` and a `.git` tail. */
function cleanRepoPath(rawPath: string): string | undefined {
    const segments = rawPath
        .replace(/\\/g, '/')
        .split('/')
        .map(segment => segment.trim())
        .filter(segment => segment !== '' && segment !== '.' && segment !== '..');

    const last = segments[segments.length - 1];
    if (last !== undefined && /\.git$/i.test(last)) {
        const trimmed = last.replace(/\.git$/i, '');
        if (trimmed === '') { segments.pop(); } else { segments[segments.length - 1] = trimmed; }
    }

    return segments.length > 0 ? segments.join('/') : undefined;
}

/** Reads a PR-number segment, rejecting anything that is not plain digits. */
function readNumber(segment: string | undefined): number | undefined {
    if (!segment || !PR_NUMBER_RE.test(segment)) { return undefined; }
    const value = Number(segment);
    return Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Recognises a pull-request URL and splits it into platform facts.
 *
 * Returns `undefined` for every other URL (an issue, a wiki page, a commit …),
 * so non-PR links never leak into the entity list. The returned `url` is
 * canonicalised to the PR itself — trailing `/files`, `?diff=split` or
 * `#issuecomment-1` suffixes are dropped.
 */
export function parsePullRequestUrl(raw: string): PullRequestEntity | undefined {
    // `(` / `[` / `<` never start a URL — they are the prose around it.
    const trimmed = trimUrl(raw.replace(/^[([<]+/, ''));
    const parts = URL_PARTS_RE.exec(trimmed);
    if (!parts) { return undefined; }

    const scheme = parts[1].toLowerCase();
    const hostPart = parts[2];
    const host = bareHost(hostPart);
    const segments = (parts[3] ?? '').split('/').filter(Boolean);

    /** Canonical URL up to (and including) the number segment. */
    const urlAt = (numberIdx: number): string =>
        `${scheme}://${hostPart}/${segments.slice(0, numberIdx + 1).join('/')}`;

    // GitHub / GitHub Enterprise — /<owner>/<repo>/pull/<n>
    const pullIdx = segments.indexOf('pull');
    if (pullIdx >= 2) {
        const number = readNumber(segments[pullIdx + 1]);
        if (number !== undefined) {
            return {
                number,
                host,
                repo: `${segments[pullIdx - 2]}/${segments[pullIdx - 1]}`,
                url: urlAt(pullIdx + 1),
            };
        }
    }

    // GitLab — /<group…>/<repo>/-/merge_requests/<n>
    const mergeIdx = segments.indexOf('merge_requests');
    if (mergeIdx >= 1) {
        const number = readNumber(segments[mergeIdx + 1]);
        const repoSegments = segments.slice(0, mergeIdx).filter(segment => segment !== '-');
        if (number !== undefined && repoSegments.length > 0) {
            return { number, host, repo: repoSegments.join('/'), url: urlAt(mergeIdx + 1) };
        }
    }

    // Bitbucket — /<owner>/<repo>/pull-requests/<n>
    const bitbucketIdx = segments.indexOf('pull-requests');
    if (bitbucketIdx >= 2) {
        const number = readNumber(segments[bitbucketIdx + 1]);
        if (number !== undefined) {
            return {
                number,
                host,
                repo: `${segments[bitbucketIdx - 2]}/${segments[bitbucketIdx - 1]}`,
                url: urlAt(bitbucketIdx + 1),
            };
        }
    }

    // Azure DevOps — /<org>/<project>/_git/<repo>/pullrequest/<n>
    const azureIdx = segments.indexOf('pullrequest');
    if (azureIdx >= 1) {
        const number = readNumber(segments[azureIdx + 1]);
        if (number !== undefined) {
            const gitIdx = segments.lastIndexOf('_git', azureIdx);
            const repoSegments = gitIdx >= 0
                ? segments.slice(gitIdx + 1, azureIdx)
                : segments.slice(azureIdx - 1, azureIdx);
            const project = gitIdx > 0 ? segments[gitIdx - 1] : undefined;
            const repo = repoSegments.length > 0
                ? (project ? `${project}/${repoSegments.join('/')}` : repoSegments.join('/'))
                : undefined;
            return { number, host, repo, url: urlAt(azureIdx + 1) };
        }
    }

    return undefined;
}

// ─── Repository hint ──────────────────────────────────────────────────────────

/**
 * Reads the repository a bare `PR #123` belongs to.
 *
 * Accepts what session metadata actually carries:
 *   - `owner/repo`                       (Chronicle's `repository` column)
 *   - `https://github.com/owner/repo.git`
 *   - `git@github.com:owner/repo.git`
 *
 * A hint without a host is platform-agnostic; `buildPullRequestUrl` then
 * assumes GitHub, the platform with the overwhelming majority of PRs.
 */
export function parseRepoHint(value?: string | null): PullRequestRepoHint | undefined {
    if (typeof value !== 'string') { return undefined; }
    const raw = value.trim();
    if (raw === '') { return undefined; }

    if (!raw.includes('://')) {
        const scp = SCP_REMOTE_RE.exec(raw);
        if (scp) {
            const repo = cleanRepoPath(scp[2]);
            return repo ? { host: scp[1].toLowerCase(), repo } : undefined;
        }
    }

    const parts = URL_PARTS_RE.exec(raw);
    if (parts) {
        const repo = cleanRepoPath(parts[3] ?? '');
        return repo ? { host: bareHost(parts[2]), repo } : undefined;
    }

    const repo = cleanRepoPath(raw);
    return repo ? { repo } : undefined;
}

/**
 * Builds the canonical PR URL for a repository on its platform.
 *
 * Returns `undefined` when the URL cannot be known — an Azure DevOps hint only
 * carries `project/repo`, while its PR URLs also need the organisation, and a
 * made-up URL that 404s is worse than no link.
 */
export function buildPullRequestUrl(
    hint: PullRequestRepoHint | undefined,
    number: number,
): string | undefined {
    if (!hint?.repo || !Number.isFinite(number) || number <= 0) { return undefined; }

    const host = (hint.host ?? DEFAULT_PULL_REQUEST_HOST).toLowerCase();

    if (host.includes('gitlab')) {
        return `https://${host}/${hint.repo}/-/merge_requests/${number}`;
    }
    if (host.includes('bitbucket')) {
        return `https://${host}/${hint.repo}/pull-requests/${number}`;
    }
    if (host === 'dev.azure.com' || host.endsWith('.visualstudio.com')) {
        return undefined;
    }
    return `https://${host}/${hint.repo}/pull/${number}`;
}

// ─── Extractor ────────────────────────────────────────────────────────────────

/**
 * Extracts every pull request referenced in `text`.
 *
 * Full URLs win over bare mentions: a chat that says “opened PR #12 —
 * https://github.com/o/r/pull/12” yields one entity, with the URL attached.
 * Results are sorted by number so the dropdown is stable across runs.
 */
export function extractPullRequests(
    text: string,
    repoHint?: PullRequestRepoHint,
): PullRequestEntity[] {
    if (typeof text !== 'string' || text === '') { return []; }

    const results: PullRequestEntity[] = [];
    const seenKeys = new Set<string>();
    const seenNumbers = new Set<number>();

    const add = (pullRequest: PullRequestEntity): void => {
        const key = `${pullRequest.number}@${(pullRequest.repo ?? '').toLowerCase()}`;
        if (seenKeys.has(key)) { return; }
        seenKeys.add(key);
        seenNumbers.add(pullRequest.number);
        results.push(pullRequest);
    };

    // 1. Full URLs — they carry the platform and the repository.
    const urlRe = new RegExp(URL_RE.source, URL_RE.flags);
    let match: RegExpExecArray | null;
    while ((match = urlRe.exec(text)) !== null && results.length < MAX_PULL_REQUESTS) {
        const parsed = parsePullRequestUrl(match[0]);
        if (parsed) { add(parsed); }
    }

    // 2. Bare mentions — resolved against the session repository, or against the
    //    repository of a PR URL seen above (same conversation, same repo).
    const firstWithRepo = results.find(pullRequest => pullRequest.repo);
    const hint: PullRequestRepoHint | undefined = repoHint?.repo
        ? repoHint
        : firstWithRepo?.repo
            ? { host: firstWithRepo.host, repo: firstWithRepo.repo }
            : undefined;

    const bareRe = new RegExp(BARE_PR_RE.source, BARE_PR_RE.flags);
    while ((match = bareRe.exec(text)) !== null && results.length < MAX_PULL_REQUESTS) {
        const number = Number(match[1]);
        if (!Number.isFinite(number) || number <= 0) { continue; }
        // A full URL for the same number is the better record — keep that one.
        if (seenNumbers.has(number)) { continue; }

        const url = hint ? buildPullRequestUrl(hint, number) : undefined;
        add({
            number,
            repo: hint?.repo,
            host: url ? (hint?.host ?? DEFAULT_PULL_REQUEST_HOST).toLowerCase() : undefined,
            url,
        });
    }

    return results
        .sort((a, b) => a.number - b.number || (a.repo ?? '').localeCompare(b.repo ?? ''))
        .slice(0, MAX_PULL_REQUESTS);
}

