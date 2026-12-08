/**
 * scripts/discussions/host.ts
 *
 * The host seams the Discussions CLIs share, in one place.
 *
 * `src/discussionBot/**` is a pure function of its arguments, so everything that
 * needs the machine underneath lives in `scripts/`: `git` through `spawnSync`, the
 * repository slug out of the environment or the origin remote, and the runtime's
 * `fetch`. `publish.ts` (Phase 6) and `analytics.ts` (Phase 7) both need exactly
 * these three, and a second private copy of "which repository am I in?" is how the
 * two commands end up disagreeing about it.
 *
 * Nothing here is imported by a test or by the extension — the scripts are checked
 * by `tsconfig.scripts.json` and run with `tsx`, so this module never reaches
 * `dist/extension.js` or the coverage summary.
 */

import { spawnSync } from 'child_process';
import type { GraphQLFetch } from '../../src/discussionBot/githubClient';
import { meterFetch } from '../../src/discussionBot/llmProviders';
import { REPOSITORY_ENV } from '../../src/discussionBot/prPublisher';
import type { FetchLike, MeteredFetch } from '../../src/discussionBot/llmProviders';

/** One `git` invocation, for the callers that need the raw result. */
export interface GitResult {
    code: number;
    stdout: string;
    stderr: string;
}

/** One `git` invocation; no shell, so a path with spaces survives. */
export function git(rootDir: string, args: readonly string[]): GitResult {
    const result = spawnSync('git', [...args], { cwd: rootDir, encoding: 'utf8' });
    return {
        code: result.status ?? 1,
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? (result.error === undefined ? '' : result.error.message),
    };
}

/** `owner/repo` out of a GitHub remote URL, in either the SSH or the HTTPS form. */
export function parseGitHubSlug(remoteUrl: string): { owner: string; repo: string } | undefined {
    const match = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?$/.exec(remoteUrl.trim());
    if (match === null) { return undefined; }
    const [, owner, repo] = match;
    return owner === undefined || repo === undefined || owner === '' || repo === ''
        ? undefined
        : { owner, repo };
}

/** What {@link resolveRepository} found, and what it had to assume to find it. */
export interface RepositoryResolution {
    target?: { owner: string; repo: string };
    /** One line per assumption, printed by the caller so a local run is auditable. */
    notes: string[];
}

/** `GITHUB_REPOSITORY`, then the origin remote — so a local run needs no exports. */
export function resolveRepository(rootDir: string): RepositoryResolution {
    const notes: string[] = [];

    const [owner, repo] = (process.env[REPOSITORY_ENV] ?? '').trim().split('/');
    if (owner !== undefined && repo !== undefined && owner !== '' && repo !== '') {
        return { target: { owner, repo }, notes };
    }

    const remote = git(rootDir, ['config', '--get', 'remote.origin.url']);
    const parsed = remote.code === 0 ? parseGitHubSlug(remote.stdout) : undefined;
    if (parsed !== undefined) {
        notes.push(`using ${parsed.owner}/${parsed.repo} from the origin remote`);
        return { target: parsed, notes };
    }

    return { notes };
}

/** The runtime's `fetch`. Node 20 has one; anything older fails loudly here. */
export function globalFetch(): GraphQLFetch {
    const candidate = (globalThis as { fetch?: unknown }).fetch;
    if (typeof candidate !== 'function') {
        throw new Error('this runtime has no "fetch"; the discussions CLIs need Node 18 or newer');
    }
    return candidate as unknown as GraphQLFetch;
}

/**
 * The runtime's `fetch` behind a call counter — the transport the cost guard
 * measures.
 *
 * `generate.ts` and `pr.ts` hand this to `resolveProvider`, so "zero cost by
 * default" is a number the CLI can check rather than a promise in a document: with
 * no `DISCUSSION_BOT_LLM_*` variable set the count must stay at zero, and the run
 * fails when it does not. A runtime without `fetch` yields `null`, which the
 * provider reports as "unavailable" instead of crashing.
 */
export function meteredRuntimeFetch(): MeteredFetch {
    const candidate = (globalThis as { fetch?: unknown }).fetch;
    return meterFetch(typeof candidate === 'function' ? (candidate as unknown as FetchLike) : null);
}
