/**
 * scripts/e2e-discussions.ts
 *
 * The end-to-end suite for the GitHub Discussions pipeline: one scenario per phase,
 * each one driving the **real CLIs as separate processes** against a real throw-away
 * repository, a real `git` remote and a real local HTTP GitHub.
 *
 * Why this exists, and why it is not the demo specs: `test/e2e/discussion/**` are
 * *demonstrations* — they exist to photograph a feature for an article, run inside
 * VS Code, and are reviewed by eye. This suite is a **regression guard**: it fails
 * the build when a phase stops doing what the work plan promised, and it demands
 * neither a display, nor a PAT, nor a network.
 *
 * What is real here, and what is not:
 *
 * | Real | Replaced |
 * |---|---|
 * | every CLI, in its own process, with its own exit codes | `@vscode/test-cli` (`CW_VSCODE_TEST_CLI` → a stub that writes real PNGs) |
 * | `git` — branches, commits, `--force-with-lease`, a dirty-tree check | GitHub itself (`GITHUB_GRAPHQL_URL` / `GITHUB_API_URL` → a local fake) |
 * | the whole engine, the config, the registry, the frontmatter | the Discussions/REST *state*, which the fake owns |
 *
 * Usage: `npm run e2e:discussions` (CI runs it on every PR, on every platform).
 * Exit code: `0` every scenario passed, `1` at least one did not.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { startFakeGitHub } from './e2e/support/fakeGitHub';
import type { FakeGitHub } from './e2e/support/fakeGitHub';
import { createFakeGate } from './e2e/support/fakeGate';
import type { FakeGate, GateMode } from './e2e/support/fakeGate';
import {
    REPO_ROOT,
    check,
    contains,
    equal,
    exitCode,
    heading,
    notContains,
    report,
    runCli,
    step,
} from './e2e/support/harness';
import type { CommandResult } from './e2e/support/harness';
import { FIXTURE_REPOSITORY, createScratchRepo } from './e2e/support/scratchRepo';
import type { ScratchRepo } from './e2e/support/scratchRepo';

/** The PAT every scenario pretends to hold; the fake only checks that it is sent. */
const TOKEN = 'ghp_e2e_fixture_token';

/** A fixed date, so file names, branches and registry entries are stable. */
const DATE = '2026-12-14';

/** Where the gate drops its frames, relative to the fixture root. */
const SHOTS = 'out/cw-shots';

/** The environment every CLI run needs: which repository, and where GitHub is. */
function cliEnv(fake: FakeGitHub, extra: Record<string, string | undefined> = {}): Record<string, string> {
    const env: Record<string, string> = {
        GITHUB_REPOSITORY: FIXTURE_REPOSITORY,
        DISCUSSION_BOT_TOKEN: TOKEN,
        GITHUB_GRAPHQL_URL: fake.graphqlUrl,
        GITHUB_API_URL: fake.apiBase,
    };
    for (const [key, value] of Object.entries(extra)) {
        if (value !== undefined) { env[key] = value; }
    }
    return env;
}

/** Runs one of the pipeline CLIs against the fixture. */
async function cli(
    repo: ScratchRepo,
    fake: FakeGitHub,
    script: string,
    args: readonly string[],
    extra: Record<string, string | undefined> = {},
): Promise<CommandResult> {
    return runCli(`discussions/${script}.ts`, ['--root', repo.dir, ...args], cliEnv(fake, extra));
}

/** Runs one of the pipeline CLIs with an **unset** environment variable. */
async function cliWithout(
    repo: ScratchRepo,
    fake: FakeGitHub,
    script: string,
    args: readonly string[],
    unset: readonly string[],
): Promise<CommandResult> {
    const overrides: Record<string, string | undefined> = cliEnv(fake);
    for (const key of unset) { overrides[key] = undefined; }
    return runCli(`discussions/${script}.ts`, ['--root', repo.dir, ...args], overrides);
}

/** The article path (repository-relative) for a topic on the fixture's date. */
function articlePath(topicId: string): string {
    return `content/discussions/${DATE}-${topicId}.md`;
}

/**
 * The stand-in for `@vscode/test-cli`, created once.
 *
 * It lives outside every fixture on purpose: a stray untracked directory inside the
 * working tree would trip the bot's own "never sweep up a dirty tree" guard, and
 * that guard is one of the things this suite exists to protect.
 */
let GATE: FakeGate;

/** Points the gate at the stub, in one of its three behaviours. */
function gateEnv(mode: GateMode = 'pass'): Record<string, string> {
    return GATE.env(mode);
}

/** Every file under a directory, POSIX-relative to it; `[]` when it is absent. */
function listFiles(dir: string): string[] {
    if (!fs.existsSync(dir)) { return []; }
    return fs.readdirSync(dir, { recursive: true })
        .map((entry) => String(entry).replace(/\\/g, '/'))
        .filter((entry) => !entry.endsWith('/'));
}

/** The `##` headings of an article, in document order. */
function headings(article: string): string[] {
    return article.split(/\r?\n/)
        .filter((line) => line.startsWith('## '))
        .map((line) => line.slice(3).trim());
}

/** The seven sections the article contract fixes, in order. */
const SECTIONS = [
    'The situation',
    'What people do today',
    'Where it breaks down',
    // ⚠️ The product name is an `generateArticle` input the CLIs never supply, so it
    // is the default one even in a fixture that is *not* ChatWizard. Recorded as a
    // finding in `scripts/discussions/README.md` (friction log): Stage 2 makes
    // `product.name` configuration. Asserted here so the day it becomes configurable
    // this scenario fails loudly and gets updated, instead of the leak persisting
    // unnoticed.
    'How Chat Wizard changes that',
    'What it saves you',
    'Seeing it work',
    'Try it',
];

// ── Phase 0 — contracts, config schema, registry ─────────────────────────────

/** `enabled: false` is the documented kill switch, and it must be total. */
async function phaseZero(fake: FakeGitHub): Promise<void> {
    heading('Phase 0 — contracts: the config, the registry, the kill switch');

    await step('a repository that has not opted in does nothing at all', async () => {
        const repo = createScratchRepo({ enabled: false });
        try {
            for (const script of ['inspect', 'discover', 'generate', 'publish']) {
                const result = await cli(repo, fake, script, []);
                exitCode(`${script} on an opted-out repository`, result, 0);
                contains(`${script} says why nothing happened`, result.stdout,
                    'GitHub Discussions automation is disabled');
            }
            check(!fs.existsSync(repo.registryFile),
                'a disabled bot must not write a registry');
            equal('no GitHub traffic', fake.graphqlCalls.length, 0);
        } finally {
            repo.cleanup();
        }
    });

    await step('a malformed config is rejected by dotted path, not by luck', async () => {
        const repo = createScratchRepo();
        try {
            repo.writeConfig('version: 1\nenabled: true\npublishing: "General"\n');
            const result = await cli(repo, fake, 'inspect', []);
            exitCode('inspect with a broken config', result, 1);
            contains('the error names the offending key', result.stderr, 'publishing.category');
        } finally {
            repo.cleanup();
        }
    });
}

// ── Phase 1 — the documentation analyzer ─────────────────────────────────────

/** The inventory is the factual substrate of every article: it must be honest. */
async function phaseOne(fake: FakeGitHub): Promise<void> {
    heading('Phase 1 — documentation analyzer: the inventory and its sources');

    await step('inspect derives features from the docs and never rewrites them', async () => {
        const repo = createScratchRepo();
        try {
            const before = repo.read('docs/user-guide.md');
            const result = await cli(repo, fake, 'inspect', []);
            exitCode('inspect', result, 0);

            const inventory = JSON.parse(result.stdout) as {
                features: { id: string; name: string; sectionRefs: string[]; useCases: string[] }[];
            };
            const ids = inventory.features.map((feature) => feature.id);
            check(ids.includes('widget-sync'), `expected a "widget-sync" feature, got ${ids.join(', ')}`);
            check(ids.includes('widget-reports'), `expected a "widget-reports" feature, got ${ids.join(', ')}`);
            check(!ids.some((id) => id.includes('limitations')),
                'the deny-listed "Known Limitations" section must never become article material');

            const sync = inventory.features.find((feature) => feature.id === 'widget-sync');
            check(sync !== undefined && sync.useCases.length > 0,
                'the featured section must yield verb-first use cases');
            check(sync !== undefined && sync.sectionRefs.some((ref) => ref.startsWith('CHANGELOG.md')),
                'a shipped change must be citable as a CHANGELOG section reference');

            equal('the sources are read-only', repo.read('docs/user-guide.md'), before);
        } finally {
            repo.cleanup();
        }
    });

    await step('a configured source that does not exist warns instead of crashing', async () => {
        const repo = createScratchRepo();
        try {
            repo.writeConfig(repo.configText({ sources: ['docs/user-guide.md', 'docs/absent.md'] }));
            const result = await cli(repo, fake, 'inspect', []);
            exitCode('inspect with a missing source', result, 0);
            contains('the warning names the file', result.stderr, 'docs/absent.md');
        } finally {
            repo.cleanup();
        }
    });
}

// ── Phase 2 — the topic selection engine ─────────────────────────────────────

/** Ranking is deterministic, explainable, and blocks what cannot be demonstrated. */
async function phaseTwo(fake: FakeGitHub): Promise<void> {
    heading('Phase 2 — topic selection: scoring, blocking, idempotence');

    await step('discover ranks the catalog, blocks the undemonstrable topic, and repeats itself', async () => {
        const repo = createScratchRepo();
        try {
            const first = await cli(repo, fake, 'discover', []);
            exitCode('discover', first, 0);
            contains('the highest-value demonstrable topic wins', first.stdout,
                'next: widget-sync-offline');
            const written = fs.readFileSync(repo.registryFile, 'utf8');
            const registry = repo.readRegistry();
            const catalog = registry.topics.filter((topic) => topic.source === 'catalog');
            check(catalog.length >= 7,
                `expected the whole catalog in the registry, got ${String(catalog.length)} entries`);
            check(registry.published.length === 0,
                'nothing is published yet, so nothing may be recorded as published');

            const why = await cli(repo, fake, 'discover', ['--why', 'widget-undemonstrable', '--dry-run']);
            exitCode('discover --why', why, 0);
            contains('the missing-scenario penalty is explained', why.stdout, 'missing');

            const again = await cli(repo, fake, 'discover', []);
            exitCode('second discover', again, 0);
            contains('an unchanged ranking says so', again.stdout, 'unchanged');
            equal('two runs over unchanged inputs are byte-identical',
                fs.readFileSync(repo.registryFile, 'utf8'), written);
        } finally {
            repo.cleanup();
        }
    });

    await step('a topic whose scenario cannot be demonstrated is blocked when forced', async () => {
        const repo = createScratchRepo();
        try {
            // `--topic` beats selection, so this is the gate's own refusal rather than
            // the ranking's. `requireE2ETest: true` makes it fatal (exit 3).
            const result = await cli(repo, fake, 'pr', ['--topic', 'widget-undemonstrable', '--dry-run',
                '--date', DATE, '--shots', SHOTS, '--no-llm'], gateEnv());
            exitCode('pr forced onto an undemonstrable topic', result, 3);
            contains('the verdict is missing', result.stdout, 'gate:');
            contains('nothing was committed', result.stdout, 'nothing was committed');
            check(!fs.existsSync(path.join(repo.dir, 'content', 'discussions')),
                'a blocked run must not write an article');
        } finally {
            repo.cleanup();
        }
    });
}

// ── Phase 3 — the E2E validation gate ────────────────────────────────────────

/** Three verdicts, three outcomes: only `passed` may reach a pull request. */
async function phaseThree(fake: FakeGitHub): Promise<void> {
    heading('Phase 3 — the E2E gate: missing, failed, passed');

    await step('a scenario with no spec on disk is `missing` and spawns nothing', async () => {
        const repo = createScratchRepo();
        try {
            GATE.reset();
            const result = await cli(repo, fake, 'verify', ['--scenario', 'widget-archiving'], gateEnv());
            exitCode('verify a scenario nobody wrote', result, 3);
            contains('the verdict is MISSING', result.stdout, 'MISSING');
            contains('the reason names the spec file', result.stdout, 'widget-archiving.test.ts');
            check(!GATE.ran(), 'the gate must not launch a test host for a spec that is absent');
        } finally {
            repo.cleanup();
        }
    });

    await step('a spec that is not compiled is `failed`, and says how to fix it', async () => {
        const repo = createScratchRepo();
        try {
            repo.removeSpec('widget-sync-offline');
            // Put the source back without its compiled twin: the build is what is missing.
            repo.write(path.join('test', 'e2e', 'discussion', 'widget-sync-offline.test.ts'),
                'export {};\n');
            const result = await cli(repo, fake, 'verify', ['--scenario', 'widget-sync-offline'], gateEnv());
            exitCode('verify an uncompiled scenario', result, 3);
            contains('the verdict is FAILED', result.stdout, 'FAILED');
            contains('the fix is named', result.stdout, 'npm run build');
        } finally {
            repo.cleanup();
        }
    });

    await step('a passing scenario captures frames and hands the host a valid config', async () => {
        const repo = createScratchRepo();
        try {
            GATE.reset();
            const result = await cli(repo, fake, 'verify',
                ['--scenario', 'widget-sync-offline', '--shots', SHOTS], gateEnv('pass'));
            exitCode('verify a passing scenario', result, 0);
            contains('the verdict is PASSED', result.stdout, 'PASSED');

            const shots = listFiles(path.join(repo.dir, ...SHOTS.split('/')));
            equal('frames were captured', shots.sort(), ['01-query.png', '02-results.png', '03-session.png']);

            const config = GATE.capturedConfig() ?? '';
            check(config !== '', 'the gate must hand the host a generated config');
            contains('the config loads the scenario spec', config,
                'out/test/e2e/discussion/widget-sync-offline.test.js');
            contains('the config greps the suite name', config, 'discussion:widget-sync-offline');
            contains('the config points at the repository under test', config,
                repo.dir.replace(/\\/g, '/'));
            contains('the config carries the screenshot directory', config, 'CW_SCREENSHOT_DIR');
            check(!fs.existsSync(path.join(repo.dir, 'out', 'test', 'e2e', 'discussion', '.cw-gate.mjs')),
                'the generated config must be deleted after the run');
        } finally {
            repo.cleanup();
        }
    });

    await step('a failing scenario blocks and carries the host\'s own stderr tail', async () => {
        const repo = createScratchRepo();
        try {
            const result = await cli(repo, fake, 'verify', ['--scenario', 'widget-sync-offline'], gateEnv('fail'));
            exitCode('verify a failing scenario', result, 3);
            contains('the verdict is FAILED', result.stdout, 'FAILED');
            contains('the reason quotes the failure', result.stdout, 'never appeared');
        } finally {
            repo.cleanup();
        }
    });

    await step('exit 0 without a frame is still blocked: no proof, no publication', async () => {
        const repo = createScratchRepo();
        try {
            const result = await cli(repo, fake, 'verify',
                ['--scenario', 'widget-sync-offline', '--shots', SHOTS], gateEnv('nopng'));
            exitCode('verify a run that captured nothing', result, 3);
            contains('the verdict is FAILED', result.stdout, 'FAILED');
            contains('the reason is the missing frame', result.stdout, 'no screenshots');
        } finally {
            repo.cleanup();
        }
    });
}

// ── Phase 4 — the content generator and the article contract ─────────────────

/** Writes the frames a previous `verify` would have left behind. */
function writeFrames(repo: ScratchRepo): void {
    repo.writePng(`${SHOTS}/01-query.png`);
    repo.writePng(`${SHOTS}/02-results.png`);
}

/** Problem first, feature last, and nothing else leaves the generator. */
async function phaseFour(fake: FakeGitHub): Promise<void> {
    heading('Phase 4 — generation: the article contract and the validator');

    await step('generate writes a problem-first article around the captured frames', async () => {
        const repo = createScratchRepo();
        try {
            writeFrames(repo);
            const result = await cli(repo, fake, 'generate',
                ['--topic', 'widget-sync-offline', '--shots', SHOTS, '--date', DATE, '--no-llm']);
            exitCode('generate', result, 0);
            contains('the free path is measured, not assumed', result.stdout, 'cost guard');

            const article = repo.read(articlePath('widget-sync-offline'));
            equal('the seven sections appear in order', headings(article), SECTIONS);

            const title = article.split(/\r?\n/).find((line) => line.startsWith('# ')) ?? '';
            check(title.endsWith('?'), `the H1 must be a question, got "${title}"`);
            notContains('the H1 is not the feature name', title.toLowerCase(), 'widget sync');

            contains('the images point at the publish-time base', article, '{{RAW_BASE}}');
            contains('the frontmatter records the generator', article, 'generator: template');
            contains('the frontmatter records the topic', article, 'topicId: widget-sync-offline');
            contains('the frontmatter records the scenario', article, 'scenario: widget-sync-offline');

            const assets = listFiles(path.join(repo.dir, 'content', 'discussions', `${DATE}-widget-sync-offline`));
            equal('the frames were copied next to the article', assets.sort(), ['01-query.png', '02-results.png']);
        } finally {
            repo.cleanup();
        }
    });

    await step('a catalog entry too thin to argue with is refused by E_LENGTH', async () => {
        const repo = createScratchRepo();
        try {
            repo.writeConfig(repo.configText({ thin: true }));
            const result = await cli(repo, fake, 'generate',
                ['--topic', 'widget-sync-offline', '--no-screenshots', '--date', DATE, '--no-llm']);
            exitCode('generate from a thin catalog', result, 2);
            contains('the length rule is what fired', result.stderr, 'E_LENGTH');
        } finally {
            repo.cleanup();
        }
    });

    await step('a run that captured no frame is refused by E_NO_SCREENSHOT', async () => {
        const repo = createScratchRepo();
        try {
            // `requireE2ETest: false` is the documented escape hatch: the gate's verdict
            // stops blocking, so the article's own proof requirement has to.
            repo.writeConfig(repo.configText({ requireE2ETest: false }));
            const result = await cli(repo, fake, 'pr',
                ['--topic', 'widget-sync-offline', '--dry-run', '--date', DATE,
                    '--shots', SHOTS, '--no-llm'], gateEnv('nopng'));
            exitCode('pr with a gate that captured nothing', result, 2);
            contains('the screenshot rule is what fired', result.stderr, 'E_NO_SCREENSHOT');
        } finally {
            repo.cleanup();
        }
    });

    await step('an unreachable LLM is a warning, never a red build', async () => {
        const repo = createScratchRepo();
        try {
            writeFrames(repo);
            // Port 1 refuses immediately, so this is the "model is down" case without a
            // minute-long connect timeout.
            const result = await cli(repo, fake, 'generate',
                ['--topic', 'widget-sync-offline', '--shots', SHOTS, '--date', DATE],
                {
                    DISCUSSION_BOT_LLM_BASE_URL: 'http://127.0.0.1:1/v1',
                    DISCUSSION_BOT_LLM_API_KEY: 'sk-e2e',
                    DISCUSSION_BOT_LLM_MODEL: 'e2e-model',
                });
            exitCode('generate with a dead LLM endpoint', result, 0);

            const article = repo.read(articlePath('widget-sync-offline'));
            equal('the article still meets the contract', headings(article), SECTIONS);
            contains('the fallback is recorded for the reviewer', article, 'generator: template');
        } finally {
            repo.cleanup();
        }
    });
}

// ── Phases 5 and 6 — the pull request, then the publication ──────────────────

/** Generates, commits on `main` and publishes one article — the seeding primitive. */
async function publishTopic(repo: ScratchRepo, fake: FakeGitHub, topicId: string): Promise<void> {
    writeFrames(repo);
    const generated = await cli(repo, fake, 'generate',
        ['--topic', topicId, '--shots', SHOTS, '--date', DATE, '--no-llm']);
    exitCode(`generate ${topicId}`, generated, 0);
    repo.commitAll(`docs(discussions): draft ${topicId}`);

    const published = await cli(repo, fake, 'publish', ['--file', articlePath(topicId), '--date', DATE]);
    exitCode(`publish ${topicId}`, published, 0);
    repo.commitAll(`chore(discussions): record ${topicId}`);
}

/** The branch the bot opens for a topic on the fixture's date. */
function branchFor(topicId: string): string {
    return `discussion-bot/${DATE}-${topicId}`;
}

/** One cycle from the CLI to the remote, and the merge that publishes it. */
async function phasesFiveAndSix(fake: FakeGitHub): Promise<void> {
    heading('Phase 5 — the pull request: one branch, one PR, no duplicates');
    const repo = createScratchRepo();

    try {
        await step('one cycle pushes one branch and opens one pull request', async () => {
            const before = fake.pulls.length;
            const result = await cli(repo, fake, 'pr',
                ['--topic', 'widget-sync-offline', '--date', DATE, '--shots', SHOTS, '--no-llm'],
                gateEnv('pass'));
            exitCode('pr', result, 0);
            contains('the PR is created', result.stdout, 'pull request created: #1');

            const heads = repo.gitOk(['ls-remote', '--heads', 'origin']);
            contains('the branch reached the remote', heads, `refs/heads/${branchFor('widget-sync-offline')}`);
            equal('the commit message is the bot\'s own',
                repo.gitOk(['log', '-1', '--format=%s', branchFor('widget-sync-offline')]).trim(),
                'docs(discussions): draft widget-sync-offline');
            contains('the article is on the branch',
                repo.gitOk(['show', '--name-only', '--format=', branchFor('widget-sync-offline')]),
                articlePath('widget-sync-offline'));

            equal('exactly one pull request', fake.pulls.length, before + 1);
            const pull = fake.pulls[fake.pulls.length - 1];
            check(pull !== undefined, 'the fake must have a pull request to inspect');
            equal('the PR title', pull.title,
                'Generated Discussion: How do you keep working when the sync server is offline?');
            equal('the PR targets the default branch', pull.base, 'main');
            contains('the body carries the E2E verdict', pull.body, '### E2E verdict');
            contains('the body carries the score breakdown', pull.body, '### Why this topic');
            contains('the body carries the frame list', pull.body, '### Screenshots');
            contains('the body carries the reviewer checklist', pull.body, '### Reviewer checklist');

            const labels = fake.restCalls.filter((call) => call.path.includes('/labels'));
            equal('the draft is labelled', labels.length, 1);
            contains('the label is the documented one', JSON.stringify(labels[0]?.body ?? {}), 'discussion-draft');
            check(fake.restCalls.every((call) => call.authorization === `Bearer ${TOKEN}`),
                'every REST call must carry the PAT');
        });

        await step('a rerun updates the same pull request instead of opening a second', async () => {
            const pulls = fake.pulls.length;
            const result = await cli(repo, fake, 'pr',
                ['--topic', 'widget-sync-offline', '--date', DATE, '--shots', SHOTS, '--no-llm'],
                gateEnv('pass'));
            exitCode('second pr', result, 0);
            contains('the existing PR is found', result.stdout, 'found open PR #1');
            equal('no second pull request', fake.pulls.length, pulls);
            check(fake.restCalls.some((call) => call.method === 'PATCH' && call.path.includes('/pulls/1')),
                'a rerun must PATCH the existing pull request');
        });

        await step('a dirty tree is never swept up by the bot', async () => {
            // An unrelated edit is exactly what the ownership check exists for.
            repo.write('docs/user-guide.md', `${repo.read('docs/user-guide.md')}\nA stray line.\n`);
            const result = await cli(repo, fake, 'pr',
                ['--topic', 'widget-sync-offline', '--date', DATE, '--shots', SHOTS, '--no-llm'],
                gateEnv('pass'));
            exitCode('pr on a dirty tree', result, 1);
            contains('the refusal names what it will not touch', result.stderr, 'does not own');
            repo.gitOk(['checkout', '--', 'docs/user-guide.md']);
        });

        await step('a blocked gate leaves the remote untouched', async () => {
            const result = await cli(repo, fake, 'pr',
                ['--topic', 'widget-undemonstrable', '--date', DATE, '--shots', SHOTS, '--no-llm'],
                gateEnv('pass'));
            exitCode('pr onto an undemonstrable topic', result, 3);
            notContains('no branch was pushed',
                repo.gitOk(['ls-remote', '--heads', 'origin']), 'widget-undemonstrable');
        });

        heading('Phase 6 — publication: the merge is the approval');

        await step('merging publishes once, with absolute image URLs and a registry entry', async () => {
            const created = fake.created.length;
            // The human's action, simulated with real git: merge the draft into main.
            repo.gitOk(['checkout', 'main']);
            repo.gitOk(['merge', '--no-ff', '-m', 'Merge pull request #1 from discussion-bot',
                branchFor('widget-sync-offline')]);

            const result = await cli(repo, fake, 'publish', ['--date', DATE]);
            exitCode('publish after the merge', result, 0);
            equal('exactly one discussion', fake.created.length, created + 1);

            const discussion = fake.created[fake.created.length - 1];
            check(discussion !== undefined, 'the fake must have a discussion to inspect');
            contains('the images are absolute', discussion.body,
                `https://raw.githubusercontent.com/${FIXTURE_REPOSITORY}/main/`
                    + `content/discussions/${DATE}-widget-sync-offline/01-query.png`);
            notContains('no template token survives', discussion.body, '{{RAW_BASE}}');
            equal('the configured category is used', discussion.categoryId, 'DIC_kwDOGeneral');
            check(fake.graphqlCalls.some((call) => call.authorization === `Bearer ${TOKEN}`),
                'GraphQL calls must carry the PAT');

            const registry = repo.readRegistry();
            const entry = registry.published
                .find((published) => published.topicId === 'widget-sync-offline');
            check(entry !== undefined, 'the registry must record the publication');
            equal('the discussion number is recorded', entry?.discussionNumber, 101);
            check(!registry.topics.some((topic) => topic.topicId === 'widget-sync-offline'),
                'a published topic must not linger as a candidate');

            // The publish workflow commits the registry back; do the same so the next
            // scenario reads the state a merged-and-published repository is in.
            repo.commitAll('chore(discussions): record the published discussion');
        });

        await step('publishing the same article again creates nothing', async () => {
            const created = fake.created.length;
            const result = await cli(repo, fake, 'publish',
                ['--file', articlePath('widget-sync-offline'), '--date', DATE]);
            exitCode('second publish', result, 0);
            contains('the run says so', result.stdout, 'already published');
            equal('no second discussion', fake.created.length, created);
        });

        await step('a merged article that no longer validates is refused', async () => {
            const created = fake.created.length;
            writeFrames(repo);
            const generated = await cli(repo, fake, 'generate',
                ['--topic', 'widget-sync-conflicts', '--shots', SHOTS, '--date', DATE, '--no-llm']);
            exitCode('generate the second article', generated, 0);

            // A human edit during review, of exactly the kind the final gate exists for.
            repo.write(articlePath('widget-sync-conflicts'),
                `${repo.read(articlePath('widget-sync-conflicts'))}\nTODO: tighten this paragraph.\n`);

            const result = await cli(repo, fake, 'publish',
                ['--file', articlePath('widget-sync-conflicts'), '--date', DATE]);
            exitCode('publish an invalid article', result, 2);
            contains('the rule that fired is named', result.stderr, 'E_PLACEHOLDER');
            equal('nothing was created', fake.created.length, created);
        });

        await step('a missing token fails before a single request is sent', async () => {
            const calls = fake.graphqlCalls.length;
            const result = await cliWithout(repo, fake, 'publish',
                ['--file', articlePath('widget-sync-offline'), '--date', DATE],
                ['DISCUSSION_BOT_TOKEN']);
            exitCode('publish without a token', result, 1);
            contains('the error names the secret', result.stderr, 'DISCUSSION_BOT_TOKEN');
            equal('no request was sent', fake.graphqlCalls.length, calls);
        });
    } finally {
        repo.cleanup();
    }
}

// ── Phase 7 — analytics, and the loop closing ────────────────────────────────

/** Engagement has to travel back into the ranking, or the "learning" is decoration. */
async function phaseSeven(fake: FakeGitHub): Promise<void> {
    heading('Phase 7 — analytics: what the discussions did, and what it changes');
    const repo = createScratchRepo();

    try {
        await step('engagement is collected for every publication, with no invented views', async () => {
            for (const topicId of ['widget-sync-offline', 'widget-sync-conflicts',
                'widget-report-export', 'widget-report-share']) {
                await publishTopic(repo, fake, topicId);
            }

            // The weekly discovery job is what fills `registry.topics`; the learning step
            // can only nudge topics that are already candidates, so this ordering is the
            // real cadence: publish, then discover, then collect.
            const discovered = await cli(repo, fake, 'discover', []);
            exitCode('discover after the publications', discovered, 0);

            const registry = repo.readRegistry();
            equal('four publications are recorded', registry.published.length, 4);
            check(registry.topics.some((topic) => topic.topicId === 'widget-sync-backlog'),
                'the unpublished topics must be candidates before they can be nudged');

            // What GitHub would report: the sync articles were useful, the report ones were not.
            for (const entry of registry.published) {
                const node = fake.discussions.find((item) => item.number === entry.discussionNumber);
                if (node === undefined) {
                    throw new Error(`the fake has no discussion #${String(entry.discussionNumber)}`);
                }
                const strong = entry.feature === 'widget-sync';
                node.comments = { totalCount: strong ? 6 : 0 };
                node.reactions = { totalCount: strong ? 5 : 0 };
                node.upvoteCount = strong ? 4 : 0;
                node.isAnswered = strong;
            }

            const created = fake.created.length;
            const result = await cli(repo, fake, 'analytics', ['--collected-at', '2026-12-15T10:00:00Z']);
            exitCode('analytics', result, 0);
            equal('collecting publishes nothing', fake.created.length, created);

            const after = repo.readRegistry();
            equal('every discussion keeps a sample', Object.keys(after.performance).length, 4);
            notContains('no view count is invented', JSON.stringify(after), '"views"');
        });

        await step('the family that engaged is promoted, the one that did not is demoted', async () => {
            const registry = repo.readRegistry();
            const promoted = registry.topics.find((topic) => topic.topicId === 'widget-sync-backlog');
            equal('an unpublished topic in the strong family is promoted',
                promoted?.analytics?.noveltyAdjustment, 1);
            const demoted = registry.topics.find((topic) => topic.topicId === 'widget-report-backlog');
            equal('an unpublished topic in the weak family is demoted',
                demoted?.analytics?.noveltyAdjustment, -1);

            const why = await cli(repo, fake, 'discover', ['--why', 'widget-sync-backlog', '--dry-run']);
            exitCode('discover --why', why, 0);
            contains('the ranking scores the adjustment, with its source', why.stdout, 'analytics');
        });

        await step('a published topic is never drafted a second time', async () => {
            const result = await cli(repo, fake, 'pr',
                ['--topic', 'widget-sync-offline', '--dry-run', '--date', DATE,
                    '--shots', SHOTS, '--no-llm'], gateEnv('pass'));
            exitCode('pr on a published topic', result, 4);
            contains('the run says why', result.stdout, 'already published');
        });
    } finally {
        repo.cleanup();
    }
}

// ── Phase 8 — the CI surface ─────────────────────────────────────────────────

/** The parts of a workflow document these assertions read. */
interface WorkflowDoc {
    name?: unknown;
    on?: {
        schedule?: { cron?: unknown }[];
        push?: { branches?: unknown; paths?: unknown };
        workflow_dispatch?: unknown;
    };
    permissions?: Record<string, unknown>;
    jobs?: Record<string, { steps?: { name?: unknown; run?: unknown }[] }>;
}

/** One workflow, parsed: its text for the reference checks, its document for the rest. */
function readWorkflow(file: string): { text: string; doc: WorkflowDoc } {
    const text = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', file), 'utf8');
    return { text, doc: (yaml.load(text) ?? {}) as WorkflowDoc };
}

/** Every `npx tsx scripts/discussions/<cli>.ts` a workflow body mentions. */
function referencedClis(text: string): string[] {
    const found = new Set<string>();
    for (const match of text.matchAll(/scripts\/discussions\/([a-z-]+)\.ts/g)) {
        if (match[1] !== undefined) { found.add(match[1]); }
    }
    return [...found];
}

/** The workflow surface is configuration too, and it drifts just as quietly. */
async function phaseEight(): Promise<void> {
    heading('Phase 8 — the CI surface: triggers, crons, guards');

    await step('the four workflows keep the triggers the plan promised', async () => {
        const config = yaml.load(
            fs.readFileSync(path.join(REPO_ROOT, '.github', 'discussion-bot.yml'), 'utf8'),
        ) as { schedule: { cron: string }; publishing: { defaultBranch: string } };
        check(typeof config.publishing.defaultBranch === 'string'
            && config.publishing.defaultBranch !== '',
        'the config must name the branch the pipeline publishes from');

        const discovery = readWorkflow('discussion-discovery.yml');
        equal('the discovery job is named', discovery.doc.name, 'Discussion Discovery');
        const discoveryCron = discovery.doc.on?.schedule?.[0]?.cron;
        equal('discovery mirrors schedule.cron from the config', discoveryCron, config.schedule.cron);

        const analytics = readWorkflow('discussion-analytics.yml');
        equal('the analytics job is named', analytics.doc.name, 'discussion-analytics');
        equal('analytics runs the day after discovery', analytics.doc.on?.schedule?.[0]?.cron, '0 10 * * 2');

        const publish = readWorkflow('discussion-publish.yml');
        equal('the publish job is named', publish.doc.name, 'discussion-publish');
        // The one hand-synced pair that fails *silently* when it drifts: the workflow
        // would never fire, and every image URL the publisher writes would 404.
        equal('publication watches the branch the config calls the default',
            publish.doc.on?.push?.branches, [config.publishing.defaultBranch]);
        equal('publication watches exactly one glob',
            publish.doc.on?.push?.paths, ['content/discussions/**.md']);

        const generate = readWorkflow('discussion-generate.yml');
        check(typeof generate.doc.name === 'string' && generate.doc.name.includes('non-failing'),
            'the generator must say in its name that a blocked gate is not a failure');
        equal('generation stays manual', typeof generate.doc.on?.workflow_dispatch, 'object');
    });

    await step('every workflow is write-scoped, token-guarded and points at a CLI that exists', async () => {
        const files = ['discussion-discovery.yml', 'discussion-generate.yml',
            'discussion-publish.yml', 'discussion-analytics.yml'];
        const scripts = new Set(fs.readdirSync(path.join(REPO_ROOT, 'scripts', 'discussions'))
            .filter((name) => name.endsWith('.ts'))
            .map((name) => name.replace(/\.ts$/, '')));

        for (const file of files) {
            const { text, doc } = readWorkflow(file);
            equal(`${file} may commit the registry`, doc.permissions?.['contents'], 'write');

            for (const cliName of referencedClis(text)) {
                check(scripts.has(cliName),
                    `${file} runs scripts/discussions/${cliName}.ts, which does not exist`);
            }
            check(referencedClis(text).length > 0, `${file} must run one of the pipeline CLIs`);

            if (file === 'discussion-discovery.yml') {
                // The one job that must stay green needs no PAT: it reads the docs,
                // scores the catalog and commits one JSON file.
                notContains('discovery needs no discussions token', text,
                    'secrets.DISCUSSION_BOT_TOKEN');
                continue;
            }

            // Everything that touches GitHub Discussions needs the PAT, and the job has
            // to say so *before* it calls GraphQL — that step is the runbook's anchor.
            contains(`${file} reads the PAT`, text, 'secrets.DISCUSSION_BOT_TOKEN');
            contains(`${file} guards the credential first`, text, 'name: Check the Discussions token');
        }
    });
}

// ── Entry point ──────────────────────────────────────────────────────────────

/** `--phase=3` (or `--phase=3,4`) runs a subset, which is how a phase is debugged. */
const ONLY = (process.argv.slice(2).find((arg) => arg.startsWith('--phase=')) ?? '')
    .replace('--phase=', '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');

/** Whether a phase should run under the current `--phase` filter. */
function wanted(phase: string): boolean {
    return ONLY.length === 0 || ONLY.includes(phase);
}

async function main(): Promise<number> {
    console.log('ChatWizard — GitHub Discussions pipeline, end-to-end suite');
    console.log(`  repository: ${REPO_ROOT}`);

    const gateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-e2e-gate-'));
    GATE = createFakeGate(gateDir);
    const fake = await startFakeGitHub();

    try {
        if (wanted('0')) { await phaseZero(fake); }
        if (wanted('1')) { await phaseOne(fake); }
        if (wanted('2')) { await phaseTwo(fake); }
        if (wanted('3')) { await phaseThree(fake); }
        if (wanted('4')) { await phaseFour(fake); }
        if (wanted('5')) { await phasesFiveAndSix(fake); }
        if (wanted('7')) { await phaseSeven(fake); }
        if (wanted('8')) { await phaseEight(); }
    } finally {
        await fake.close();
        fs.rmSync(gateDir, { recursive: true, force: true });
    }

    return report('GitHub Discussions pipeline (end-to-end)');
}

// A silent exit is the worst possible failure mode in a regression guard: make
// every unexpected throw say what it was and where.
process.on('uncaughtException', (error: Error) => {
    console.error(`[e2e] uncaught exception: ${error.stack ?? error.message}`);
    process.exit(1);
});
process.on('unhandledRejection', (reason: unknown) => {
    const detail = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
    console.error(`[e2e] unhandled rejection: ${detail}`);
    process.exit(1);
});

main()
    .then((code) => {
        process.exitCode = code;
    })
    .catch((error: unknown) => {
        console.error(`[e2e] ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
    });

