/**
 * scripts/discussions/publish.ts
 *
 * Phase 6 CLI — the step that runs *after* a human merges the draft.
 *
 * One merged article in, one GitHub Discussion out, and the registry updated so
 * the same article can never produce a second one. By default the article list is
 * whatever `content/discussions/*.md` the merge touched, which is exactly what the
 * publish workflow needs on a `push` to the default branch.
 *
 * This is where the engine stops being pure again: `git` through `spawnSync`, the
 * token and `GITHUB_REPOSITORY` from the environment, the runtime's `fetch`, the
 * checkout root. `src/discussionBot/publisher.ts` receives all of it as parameters
 * and stays a pure function of its arguments (the folder rule in `types.ts`).
 *
 * Usage:
 *   npx tsx scripts/discussions/publish.ts                     # the touched articles
 *   npx tsx scripts/discussions/publish.ts --dry-run           # render, create nothing
 *   npx tsx scripts/discussions/publish.ts --offline           # no network at all
 *   npx tsx scripts/discussions/publish.ts --file content/discussions/x.md --repo o/r
 *
 * Environment:
 *   DISCUSSION_BOT_TOKEN   a PAT with Discussions read/write. **`GITHUB_TOKEN`
 *                          cannot create Discussions.**
 *   GITHUB_REPOSITORY      `owner/repo`; Actions sets it for every job. Locally the
 *                          value is read from `git config remote.origin.url`.
 *
 * Exit codes: `0` published, already published or validated; `1` unexpected error;
 * `2` the merged article fails the structural contract. Only `2` is a red build —
 * "already published" is the normal outcome of a rerun.
 */

import { spawnSync } from 'child_process';
import * as path from 'path';
import { ARTICLE_CONTENT_DIR, formatArticleDate } from '../../src/discussionBot/articleGenerator';
import { formatIssues } from '../../src/discussionBot/articleValidator';
import { BotDisabledError, ConfigError, assertEnabled, loadConfig } from '../../src/discussionBot/config';
import { analyzeSources, readSources, toPosixPath } from '../../src/discussionBot/docAnalyzer';
import { GitHubError, createClient } from '../../src/discussionBot/githubClient';
import type { GitHubClient, GraphQLFetch } from '../../src/discussionBot/githubClient';
import { REPOSITORY_ENV, TOKEN_ENV } from '../../src/discussionBot/prPublisher';
import {
    PUBLISH_EXIT_CODES as EXIT,
    describePublishOutcome,
    exitCodeForStatus,
    publishArticle,
} from '../../src/discussionBot/publisher';
import type { PublishMode, PublishOutcome } from '../../src/discussionBot/publisher';
import { loadRegistry, saveRegistry } from '../../src/discussionBot/registry';

interface PublishOptions {
    rootDir: string;
    /** Articles to publish; empty means "whatever the last commit touched". */
    files: string[];
    /** `publish`, `dry-run` or `offline`. */
    mode: PublishMode;
    /** `yyyy-mm-dd`, the registry's `publishedAt`. */
    date: string;
    /** Commit recorded as the article's source; defaults to `git rev-parse HEAD`. */
    sha?: string;
    /** `owner/repo` override for a local run against another repository. */
    repository?: { owner: string; repo: string };
}

/** `yyyy-mm-dd`, the only date format the registry accepts. */
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const USAGE = [
    'Usage: tsx scripts/discussions/publish.ts [--file <path>]... [--dry-run] [--offline]',
    '         [--date <yyyy-mm-dd>] [--sha <sha>] [--repo <owner/repo>] [--root <dir>]',
    '',
    '  --file <path>     publish this article (repeatable; default: the .md files the',
    '                    last commit touched under content/discussions/)',
    '  --dry-run         check GitHub for a duplicate, create nothing, print the body',
    '  --offline         make no network call at all: substitute and validate only',
    '  --date <date>     publishedAt recorded in the registry (default: today, UTC)',
    '  --sha <sha>       commit recorded as the article source (default: HEAD)',
    '  --repo <o/r>      owner/repo to publish into (default: GITHUB_REPOSITORY, then',
    '                    the origin remote)',
    '  --root <dir>      repository to publish from (default: the current directory)',
].join('\n');

function parseArgs(argv: readonly string[]): PublishOptions {
    const options: PublishOptions = {
        rootDir: process.cwd(),
        files: [],
        mode: 'publish',
        date: formatArticleDate(new Date()),
    };

    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index];
        const next = (what: string): string => {
            const value = argv[index + 1];
            if (value === undefined) { throw new Error(`${arg} needs ${what}\n\n${USAGE}`); }
            index++;
            return value;
        };

        if (arg === '--dry-run') {
            options.mode = 'dry-run';
        } else if (arg === '--offline') {
            options.mode = 'offline';
        } else if (arg === '--root') {
            options.rootDir = path.resolve(next('a directory'));
        } else if (arg === '--file') {
            options.files.push(next('a path'));
        } else if (arg === '--sha') {
            options.sha = next('a commit');
        } else if (arg === '--repo') {
            const value = next('an owner/repo pair');
            const [owner, repo] = value.split('/');
            if (owner === undefined || repo === undefined || owner === '' || repo === '') {
                throw new Error(`--repo expects owner/repo, got "${value}"\n\n${USAGE}`);
            }
            options.repository = { owner, repo };
        } else if (arg === '--date') {
            const value = next('a yyyy-mm-dd date');
            if (!DATE_PATTERN.test(value)) {
                throw new Error(`--date expects yyyy-mm-dd, got "${value}"\n\n${USAGE}`);
            }
            options.date = value;
        } else {
            throw new Error(`unknown argument "${arg}"\n\n${USAGE}`);
        }
    }

    return options;
}


// ── The host seams ───────────────────────────────────────────────────────────

/** One `git` invocation; no shell, so a path with spaces survives. */
function git(
    rootDir: string,
    args: readonly string[],
): { code: number; stdout: string; stderr: string } {
    const result = spawnSync('git', [...args], { cwd: rootDir, encoding: 'utf8' });
    return {
        code: result.status ?? 1,
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? (result.error === undefined ? '' : result.error.message),
    };
}

/**
 * The articles the last commit touched.
 *
 * `--diff-filter=AM` because a merge that only deletes an article is not a
 * publication, and `--` scopes the diff to the content directory so an unrelated
 * change to a Markdown file elsewhere never reaches the publisher.
 */
function touchedArticles(rootDir: string): string[] {
    const diff = git(rootDir, [
        'diff',
        '--name-only',
        '--diff-filter=AM',
        'HEAD^',
        'HEAD',
        '--',
        ARTICLE_CONTENT_DIR,
    ]);
    if (diff.code !== 0) {
        throw new Error('cannot list the articles the last commit touched:'
            + ` ${diff.stderr.trim() || `git exited ${diff.code}`}`
            + ' — pass --file <path> to name the article yourself');
    }

    return diff.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== '' && line.endsWith('.md'))
        .map(toPosixPath);
}

/** The commit the merge landed on. */
function headSha(rootDir: string): string {
    const rev = git(rootDir, ['rev-parse', 'HEAD']);
    const sha = rev.stdout.trim();
    if (rev.code !== 0 || sha === '') {
        throw new Error(`cannot read HEAD: ${rev.stderr.trim() || `git exited ${rev.code}`}`
            + ' — pass --sha <commit> to name it yourself');
    }
    return sha;
}

/** `owner/repo` out of a GitHub remote URL, in either the SSH or the HTTPS form. */
function parseGitHubSlug(remoteUrl: string): { owner: string; repo: string } | undefined {
    const match = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?$/.exec(remoteUrl.trim());
    if (match === null) { return undefined; }
    const [, owner, repo] = match;
    return owner === undefined || repo === undefined || owner === '' || repo === ''
        ? undefined
        : { owner, repo };
}

/** `GITHUB_REPOSITORY`, then the origin remote — so a local run needs no exports. */
function resolveRepository(
    rootDir: string,
): { target?: { owner: string; repo: string }; notes: string[] } {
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
function globalFetch(): GraphQLFetch {
    const candidate = (globalThis as { fetch?: unknown }).fetch;
    if (typeof candidate !== 'function') {
        throw new Error('this runtime has no "fetch"; the publish step needs Node 18 or newer');
    }
    return candidate as unknown as GraphQLFetch;
}


/**
 * The client an offline run gets: every method refuses.
 *
 * `publishArticle` takes a client unconditionally, and an offline run must never
 * reach the network — so the failure mode is a loud exception rather than a silent
 * request if a future edit ever makes the offline path call out.
 */
function offlineClient(repository: string): GitHubClient {
    const offline = (): never => {
        throw new GitHubError('offline mode made no request; nothing should have reached GitHub');
    };
    return {
        repository,
        graphql: offline,
        getRepoAndCategory: offline,
        listDiscussionTitles: offline,
        createDiscussion: offline,
    };
}

// ── The publish ──────────────────────────────────────────────────────────────

/** One line per issue, so a terminal shows the same list the validator produced. */
function reportIssues(outcome: PublishOutcome): void {
    for (const issue of outcome.issues) {
        const severity = issue.severity === 'error' ? 'error  ' : 'warning';
        console.error(`[publish] ${severity} ${issue.rule}: ${issue.message}`);
    }
}

async function main(): Promise<number> {
    const options = parseArgs(process.argv.slice(2));
    const config = loadConfig(options.rootDir);
    assertEnabled(config);

    const files = options.files.length > 0 ? options.files : touchedArticles(options.rootDir);
    if (files.length === 0) {
        console.log(`[publish] no article was touched under ${ARTICLE_CONTENT_DIR}:`
            + ' nothing to publish');
        return EXIT.ok;
    }

    const resolved = resolveRepository(options.rootDir);
    const repository = options.repository ?? resolved.target;
    if (repository === undefined) {
        console.error(`[publish] cannot tell which repository to publish into: ${REPOSITORY_ENV} is`
            + ' not set and the origin remote is not a GitHub URL. Pass --repo <owner/repo>');
        return EXIT.error;
    }

    const token = (process.env[TOKEN_ENV] ?? '').trim();
    let mode: PublishMode = options.mode;
    if (mode !== 'offline' && token === '') {
        if (mode === 'publish') {
            console.error(`[publish] cannot publish: ${TOKEN_ENV} is not set. It has to be a`
                + ' personal access token with Discussions: read/write — GITHUB_TOKEN cannot'
                + ' create Discussions. Use --dry-run or --offline to check the article without it.');
            return EXIT.error;
        }
        console.log(`[publish] ${TOKEN_ENV} is not set: skipping the GitHub duplicate check`
            + ' (offline)');
        mode = 'offline';
    }

    const client = mode === 'offline'
        ? offlineClient(`${repository.owner}/${repository.repo}`)
        : createClient({
            token,
            owner: repository.owner,
            repo: repository.repo,
            fetchImpl: globalFetch(),
        });

    const registryPath = path.join(options.rootDir, config.tracking.file);
    const registry = loadRegistry(registryPath);
    const before = JSON.stringify(registry);

    const read = readSources(options.rootDir, config.sources);
    const inventory = analyzeSources(read.files);
    for (const warning of [...read.warnings, ...inventory.warnings]) {
        console.error(`[publish] warning: ${warning.source}: ${warning.message}`);
    }

    const sourceSha = options.sha ?? headSha(options.rootDir);
    let current = registry;
    let exitCode: number = EXIT.ok;

    for (const file of files) {
        const outcome = await publishArticle({
            articlePath: path.resolve(options.rootDir, file),
            config,
            client,
            registry: current,
            repository: { owner: repository.owner, repo: repository.repo },
            publishedAt: options.date,
            sourceSha,
            inventory,
            screenshots: { enabled: config.screenshots.enabled },
            assetRoot: options.rootDir,
            mode,
        });
        current = outcome.registry;
        exitCode = Math.max(exitCode, exitCodeForStatus(outcome.status));

        console.log(`[publish] ${file}: ${describePublishOutcome(outcome)}`);
        reportIssues(outcome);
        if (outcome.status === 'invalid') {
            console.log(`\n${formatIssues(outcome.issues)}`);
        }
        if (mode !== 'publish') {
            console.log(`\n${outcome.body}`);
        }
    }

    const registryFile = toPosixPath(config.tracking.file);
    if (JSON.stringify(current) === before) {
        console.log(`[publish] ${registryFile}: unchanged`);
    } else if (mode === 'publish') {
        saveRegistry(registryPath, current);
        console.log(`[publish] ${registryFile}: updated (${current.published.length} published)`);
    } else {
        console.log(`[publish] ${registryFile}: would be updated, but ${mode} writes nothing`);
    }

    return exitCode;
}

main()
    .then((code) => {
        process.exitCode = code;
    })
    .catch((error: unknown) => {
        if (error instanceof BotDisabledError) {
            // An opted-out repository is a normal outcome, not a failure.
            console.log(error.message);
            process.exitCode = EXIT.ok;
            return;
        }
        if (error instanceof ConfigError || error instanceof GitHubError) {
            console.error(`[publish] ${error.message}`);
            process.exitCode = EXIT.error;
            return;
        }
        console.error(`[publish] ${(error as Error).message}`);
        process.exitCode = EXIT.error;
    });

