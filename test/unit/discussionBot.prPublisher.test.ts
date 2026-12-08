/**
 * test/unit/discussionBot.prPublisher.test.ts
 *
 * Phase 5 — the human approval gate.
 *
 * The properties worth pinning are the ones a reviewer's trust rests on:
 *
 *   1. the PR body is byte-identical for identical inputs (that is what makes
 *      "update the existing PR" a no-op diff rather than churn of the body);
 *   2. `commitAndPush` refuses to touch a tree it does not own, and stages only
 *      its own files when it does;
 *   3. a rerun finds its own PR and updates it instead of opening a second one;
 *   4. every outcome maps to the exit code the workflow expects.
 *
 * Both seams (`git`, `fetch`) are injected, so nothing here spawns a process,
 * opens a socket or needs a checkout — which is exactly the boundary the engine's
 * Stage 2 extraction rests on.
 */

import * as assert from 'assert';
import { buildDefaultConfig } from '../../src/discussionBot/config';
import { emptyRegistry } from '../../src/discussionBot/registry';
import {
    AUTH_HINT,
    COMMIT_MESSAGE_PREFIX,
    DRAFT_LABELS,
    GITHUB_API_BASE,
    GitHubRestError,
    PR_BRANCH_PREFIX,
    PR_EXIT_CODES,
    PR_TITLE_PREFIX,
    buildPrBody,
    commitAndPush,
    createOrUpdatePr,
    describeScenarioVerdict,
    exitCodeForOutcome,
    findOpenPr,
    formatGitCommand,
    isNeutralOutcome,
    parseStatusPaths,
    prBranchName,
    prCommitMessage,
    prTitle,
    unrelatedChanges,
} from '../../src/discussionBot/prPublisher';
import type {
    GitRunner,
    PrBodyInput,
    PrOutcome,
    RestFetch,
    RestRequestInit,
    RestResponseLike,
} from '../../src/discussionBot/prPublisher';
import { VALIDATION_RULES } from '../../src/discussionBot/articleValidator';
import type { ValidationIssue } from '../../src/discussionBot/articleValidator';
import type {
    DiscussionBotConfig,
    PublishedEntry,
    Registry,
    ScoredTopic,
    ScenarioResult,
} from '../../src/discussionBot/types';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ARTICLE_FILE = 'content/discussions/2026-12-14-recover-design-decisions.md';

const SHOTS: string[] = [
    'content/discussions/2026-12-14-recover-design-decisions/01-query.png',
    'content/discussions/2026-12-14-recover-design-decisions/02-results.png',
];

function topic(overrides: Partial<ScoredTopic> = {}): ScoredTopic {
    return {
        topicId: 'recover-design-decisions',
        title: 'How do you recover a design decision you made six months ago?',
        feature: 'search',
        useCase: 'reverse-engineering',
        problem: 'The reasoning behind a decision lives in a conversation you cannot search.',
        alternative: 'Grep through each tool.',
        painPoints: ['History is scoped per tool.'],
        capabilities: ['Semantic search across every tool.'],
        outcomes: ['Answers in seconds.'],
        scores: { seo: 9, marketing: 10, novelty: 8, userValue: 10 },
        scenario: 'search-semantic-topic',
        source: 'catalog',
        featureDescription: 'Two search modes.',
        warnings: [],
        score: 9.35,
        breakdown: [
            { term: 'seo', value: 3.15, source: 'config', note: 'score 9 x weight 0.35' },
            { term: 'novelty', value: 1.2, source: 'config', note: 'score 8 x weight 0.15' },
        ],
        ...overrides,
    };
}

function config(overrides: Partial<DiscussionBotConfig> = {}): DiscussionBotConfig {
    return { ...buildDefaultConfig(true), ...overrides };
}

function published(topicId = 'recover-design-decisions'): PublishedEntry {
    return {
        topicId,
        discussionNumber: 42,
        discussionId: 'D_42',
        url: 'https://github.com/veverke/chatwizard/discussions/42',
        title: 'How do you recover a design decision you made six months ago?',
        feature: 'search',
        useCase: 'reverse-engineering',
        publishedAt: '2026-12-01',
        sourceSha: 'abcdef0',
    };
}

function registry(overrides: Partial<Registry> = {}): Registry {
    return { ...emptyRegistry(), ...overrides };
}

function bodyInput(overrides: Partial<PrBodyInput> = {}): PrBodyInput {
    return {
        topic: topic(),
        articleFile: ARTICLE_FILE,
        screenshots: SHOTS,
        generatedAt: '2026-12-14',
        registry: registry(),
        config: config(),
        ...overrides,
    };
}

function scenario(
    status: ScenarioResult['status'],
    overrides: Partial<ScenarioResult> = {},
): ScenarioResult {
    return {
        id: 'search-semantic-topic',
        status,
        durationMs: 42_000,
        screenshots: SHOTS,
        ...overrides,
    };
}

function issue(severity: ValidationIssue['severity']): ValidationIssue {
    return { rule: VALIDATION_RULES.marketing, severity, message: 'hype wording: "revolutionary"' };
}


interface GitCall {
    args: readonly string[];
    cwd: string;
}

type GitAnswer = { code?: number; stdout?: string; stderr?: string };

/** A recorder that answers git the way a test says it should. */
function fakeGit(answers: (args: readonly string[]) => GitAnswer = () => ({})): {
    run: GitRunner;
    calls: GitCall[];
} {
    const calls: GitCall[] = [];
    const run: GitRunner = (args, options) => {
        calls.push({ args: [...args], cwd: options.cwd });
        const answer = answers(args);
        return {
            code: answer.code ?? 0,
            stdout: answer.stdout ?? '',
            stderr: answer.stderr ?? '',
        };
    };
    return { run, calls };
}

interface RestCall {
    url: string;
    method: string;
    headers: Record<string, string>;
    body?: string;
}

type RestAnswer = { status?: number; body?: string };

/** A recorder that answers `fetch` the way a test says it should. */
function fakeFetch(answers: (call: RestCall) => RestAnswer = () => ({})): {
    fetch: RestFetch;
    calls: RestCall[];
} {
    const calls: RestCall[] = [];
    const fetchImpl: RestFetch = async (
        url: string,
        init: RestRequestInit,
    ): Promise<RestResponseLike> => {
        const call: RestCall = {
            url,
            method: init.method,
            headers: init.headers,
            ...(init.body === undefined ? {} : { body: init.body }),
        };
        calls.push(call);
        const answer = answers(call);
        const status = answer.status ?? 200;
        const text = answer.body ?? '';
        return { ok: status >= 200 && status < 300, status, text: async () => text };
    };
    return { fetch: fetchImpl, calls };
}

/** A git that behaves like a clean checkout with the draft on disk. */
function cleanGit(branchExists = false): (args: readonly string[]) => GitAnswer {
    return (args) => {
        const joined = args.join(' ');
        if (joined === 'status --porcelain --untracked-files=all') { return { stdout: '' }; }
        if (joined.startsWith('rev-parse --verify --quiet refs/heads/')) {
            return branchExists ? { stdout: 'abc1234' } : { code: 1 };
        }
        if (joined.startsWith('status --porcelain -- ')) {
            return { stdout: `A  ${ARTICLE_FILE}` };
        }
        return {};
    };
}

// ---------------------------------------------------------------------------
// Names and exit codes
// ---------------------------------------------------------------------------

suite('discussionBot prPublisher — names', () => {
    test('the branch is namespaced, dated and slugged', () => {
        assert.strictEqual(
            prBranchName(topic(), '2026-12-14'),
            `${PR_BRANCH_PREFIX}/2026-12-14-recover-design-decisions`,
        );
    });

    test('a topicId with awkward characters still produces a usable branch', () => {
        assert.strictEqual(
            prBranchName({ topicId: 'Recover: Design / Decisions!' }, '2026-12-14'),
            `${PR_BRANCH_PREFIX}/2026-12-14-recover-design-decisions`,
        );
    });

    test('the title is prefixed with the fixed PR marker and keeps the question', () => {
        assert.strictEqual(
            prTitle(topic()),
            `${PR_TITLE_PREFIX}How do you recover a design decision you made six months ago?`,
        );
    });

    test('the commit message names the topicId so git log can be grepped', () => {
        assert.strictEqual(
            prCommitMessage(topic()),
            `${COMMIT_MESSAGE_PREFIX}recover-design-decisions`,
        );
    });
});

suite('discussionBot prPublisher — exit codes', () => {
    test('every outcome maps to the documented code', () => {
        assert.strictEqual(exitCodeForOutcome('pushed'), 0);
        assert.strictEqual(exitCodeForOutcome('error'), PR_EXIT_CODES.error);
        assert.strictEqual(exitCodeForOutcome('invalid'), PR_EXIT_CODES.invalid);
        assert.strictEqual(exitCodeForOutcome('gate-blocked'), PR_EXIT_CODES.gateBlocked);
        assert.strictEqual(exitCodeForOutcome('nothing'), PR_EXIT_CODES.nothingToPublish);
    });

    test('the five outcomes are the five codes the workflow knows', () => {
        const codes = (['pushed', 'error', 'invalid', 'gate-blocked', 'nothing'] as PrOutcome[])
            .map(exitCodeForOutcome);
        assert.deepStrictEqual(codes, [0, 1, 2, 3, 4]);
    });

    test('only a blocked gate and an empty calendar are neutral', () => {
        assert.strictEqual(isNeutralOutcome('gate-blocked'), true);
        assert.strictEqual(isNeutralOutcome('nothing'), true);
        for (const outcome of ['pushed', 'invalid', 'error'] as PrOutcome[]) {
            assert.strictEqual(isNeutralOutcome(outcome), false, outcome);
        }
    });
});


// ---------------------------------------------------------------------------
// The E2E verdict paragraph
// ---------------------------------------------------------------------------

suite('discussionBot prPublisher — scenario verdict', () => {
    test('a passed run names the duration and the frames', () => {
        const text = describeScenarioVerdict(scenario('passed'));
        assert.ok(text.includes('`PASSED`'));
        assert.ok(text.includes('42000 ms'));
        assert.ok(text.includes('2 frames'));
    });

    test('one frame is singular', () => {
        assert.ok(describeScenarioVerdict(scenario('passed', { screenshots: [SHOTS[0]] }))
            .includes('1 frame.'));
    });

    test('a missing spec is stated as a block, with the gate reason', () => {
        const text = describeScenarioVerdict(scenario('missing', {
            error: 'no scenario spec at test/e2e/discussion/x.test.ts',
            screenshots: [],
        }));
        assert.ok(text.includes('`MISSING`'));
        assert.ok(text.includes('no scenario spec at test/e2e/discussion/x.test.ts'));
        assert.ok(text.includes('Publication is blocked'));
    });

    test('a failing scenario is a block too', () => {
        const text = describeScenarioVerdict(scenario('failed', { error: 'exited with code 1' }));
        assert.ok(text.includes('`FAILED`'));
        assert.ok(text.includes('exited with code 1'));
        assert.ok(text.includes('Publication is blocked'));
    });

    test('a verdict without a reason still renders a sentence', () => {
        assert.ok(describeScenarioVerdict(scenario('missing', { error: undefined }))
            .includes('the scenario spec does not exist'));
        assert.ok(describeScenarioVerdict(scenario('failed', { error: undefined }))
            .includes('the scenario exited non-zero'));
    });

    test('a run without a gate verdict says so instead of pretending', () => {
        const text = describeScenarioVerdict(undefined);
        assert.ok(text.includes('did not run'));
        assert.ok(text.includes('Re-run'));
    });
});

// ---------------------------------------------------------------------------
// The PR body
// ---------------------------------------------------------------------------

suite('discussionBot prPublisher — PR body', () => {
    test('identical inputs produce a byte-identical body', () => {
        assert.strictEqual(buildPrBody(bodyInput()), buildPrBody(bodyInput()));
    });

    test('the body carries every section a reviewer needs, in order', () => {
        const body = buildPrBody(bodyInput({ scenario: scenario('passed') }));
        const headings = [
            '## Generated discussion draft',
            '### E2E verdict',
            '### Why this topic',
            '### Article validation',
            '### Screenshots',
            '### Registry',
            '### Reviewer checklist',
        ];

        let cursor = -1;
        for (const heading of headings) {
            const at = body.indexOf(heading);
            assert.ok(at > cursor, `${heading} is missing or out of order`);
            cursor = at;
        }
    });

    test('the facts table names the topic, the article and the frame count', () => {
        const body = buildPrBody(bodyInput());
        assert.ok(body.includes('`recover-design-decisions`'));
        assert.ok(body.includes(`\`${ARTICLE_FILE}\``));
        assert.ok(body.includes('`search-semantic-topic`'));
        assert.ok(body.includes('| frames | 2 |'));
        assert.ok(body.includes('`General`'));
    });

    test('the score table lists every term with its source and note', () => {
        const body = buildPrBody(bodyInput());
        assert.ok(body.includes('| `seo` | +3.150 | config | score 9 x weight 0.35 |'));
        assert.ok(body.includes('| `novelty` | +1.200 | config |'));
        assert.ok(body.includes('**Score: 9.350**'));
    });

    test('a penalty renders with its sign, so the arithmetic is readable', () => {
        const scored = topic({
            score: -990.65,
            breakdown: [{ term: 'already-published', value: -1000, source: 'registry' }],
        });
        const body = buildPrBody(bodyInput({ topic: scored }));
        assert.ok(body.includes('| `already-published` | -1000.000 | registry |'));
    });

    test('a topic without a breakdown says so instead of rendering an empty table', () => {
        const body = buildPrBody(bodyInput({ topic: topic({ breakdown: [] }) }));
        assert.ok(body.includes('No scoring terms were recorded'));
    });

    test('table cells cannot break the table', () => {
        const scored = topic({
            breakdown: [{ term: 'seo', value: 1, source: 'config', note: 'a|b\nc' }],
        });
        const body = buildPrBody(bodyInput({ topic: scored }));
        assert.ok(body.includes('a\\|b c'));
    });

    test('no issues renders the validator\'s own "no issues" block', () => {
        assert.ok(buildPrBody(bodyInput()).includes('No issues'));
    });

    test('warnings are listed with their rule and severity', () => {
        const body = buildPrBody(bodyInput({ issues: [issue('warning')] }));
        assert.ok(body.includes('1 warning'));
        assert.ok(body.includes(`\`${VALIDATION_RULES.marketing}\``));
    });
});


suite('discussionBot prPublisher — PR body details', () => {
    test('the screenshots are numbered in article order', () => {
        const body = buildPrBody(bodyInput());
        assert.ok(body.includes(`| 1 | \`${SHOTS[0]}\` |`));
        assert.ok(body.includes(`| 2 | \`${SHOTS[1]}\` |`));
    });

    test('a draft without frames explains itself rather than showing a hole', () => {
        const body = buildPrBody(bodyInput({ screenshots: [] }));
        assert.ok(body.includes('This draft has no frames'));
        assert.ok(body.includes('| frames | 0 |'));
    });

    test('an LLM reason is quoted when there is one, and absent when there is not', () => {
        const withReason = buildPrBody(bodyInput({
            generator: 'llm',
            llmReason: 'the endpoint answered 503',
        }));
        assert.ok(withReason.includes('not** polished by an LLM: the endpoint answered 503'));
        assert.ok(withReason.includes('`llm`'));
        assert.ok(!buildPrBody(bodyInput()).includes('polished by an LLM'));
    });

    test('the registry line confirms the topic is new', () => {
        const body = buildPrBody(bodyInput({
            registry: registry({ published: [published('another-topic')] }),
        }));
        assert.ok(body.includes('holds 1 published discussion;'));
        assert.ok(body.includes('`recover-design-decisions` is not among them'));
    });

    test('a duplicate topic is flagged as a duplicate, loudly', () => {
        const body = buildPrBody(bodyInput({ registry: registry({ published: [published()] }) }));
        assert.ok(body.includes('already records `recover-design-decisions` as discussion #42'));
        assert.ok(body.includes('must not be merged'));
    });

    test('an empty scenario id renders as "(none)"', () => {
        const body = buildPrBody(bodyInput({ topic: topic({ scenario: '' }) }));
        assert.ok(body.includes('`(none)`'));
    });

    test('an unknown generator falls back to the template label', () => {
        const body = buildPrBody(bodyInput({ generator: undefined }));
        assert.ok(body.includes('| generator | `template` |'));
    });
});

// ---------------------------------------------------------------------------
// git status parsing
// ---------------------------------------------------------------------------

suite('discussionBot prPublisher — git status', () => {
    test('modified, staged and untracked paths are all read', () => {
        assert.deepStrictEqual(
            parseStatusPaths(' M src/a.ts\nA  out/b.js\n?? content/discussions/x.md\n'),
            ['src/a.ts', 'out/b.js', 'content/discussions/x.md'],
        );
    });

    test('a rename keeps the new name, because that is what is on disk', () => {
        assert.deepStrictEqual(parseStatusPaths('R  old/a.ts -> new/a.ts\n'), ['new/a.ts']);
    });

    test('a quoted path is unquoted and unescaped', () => {
        assert.deepStrictEqual(parseStatusPaths(' M "a b/c\\"d.ts"\n'), ['a b/c"d.ts']);
    });

    test('backslashes become POSIX separators', () => {
        assert.deepStrictEqual(parseStatusPaths(' M content\\discussions\\x.md\n'), [
            'content/discussions/x.md',
        ]);
    });

    test('blank and truncated lines are ignored', () => {
        assert.deepStrictEqual(parseStatusPaths('\n\n M\n M a.ts\n'), ['a.ts']);
    });

    test('a wholly untracked directory keeps its trailing slash', () => {
        assert.deepStrictEqual(parseStatusPaths('?? content/discussions/new/\n'), [
            'content/discussions/new/',
        ]);
    });
});

suite('discussionBot prPublisher — ownership', () => {
    test('an exact file match is owned', () => {
        assert.deepStrictEqual(unrelatedChanges(['a.md'], ['a.md']), []);
    });

    test('a path this run does not own is reported', () => {
        assert.deepStrictEqual(unrelatedChanges(['a.md', 'b.md'], ['a.md']), ['b.md']);
    });

    test('a directory entry owns everything below it', () => {
        assert.deepStrictEqual(
            unrelatedChanges(['content/discussions/x/01-a.png'], ['content/discussions/x/']),
            [],
        );
    });

    test('an empty owned entry owns nothing', () => {
        assert.deepStrictEqual(unrelatedChanges(['a.md'], ['', './']), ['a.md']);
    });

    test('both sides are normalised before comparing', () => {
        assert.deepStrictEqual(unrelatedChanges(['./a.md'], ['a.md']), []);
        assert.deepStrictEqual(unrelatedChanges(['dir\\a.md'], ['dir/a.md']), []);
    });
});

suite('discussionBot prPublisher — git command lines', () => {
    test('a plain command reads like a shell line', () => {
        assert.strictEqual(formatGitCommand(['checkout', 'main']), 'git checkout main');
    });

    test('an argument with a space is quoted, so the log line can be copied', () => {
        assert.strictEqual(
            formatGitCommand(['commit', '-m', 'docs(discussions): draft x']),
            'git commit -m "docs(discussions): draft x"',
        );
    });
});


// ---------------------------------------------------------------------------
// commitAndPush
// ---------------------------------------------------------------------------

/** Options for a run in a clean checkout whose draft is on disk. */
function commitOptions(
    run: GitRunner,
    overrides: Partial<Parameters<typeof commitAndPush>[0]> = {},
): Parameters<typeof commitAndPush>[0] {
    return {
        run,
        cwd: '/repo',
        branch: 'discussion-bot/2026-12-14-recover-design-decisions',
        files: [ARTICLE_FILE, ...SHOTS],
        message: prCommitMessage(topic()),
        ...overrides,
    };
}

suite('discussionBot prPublisher — commitAndPush', () => {
    test('a fresh branch is created, the run\'s files are staged, committed and pushed', () => {
        const git = fakeGit(cleanGit(false));
        const outcome = commitAndPush(commitOptions(git.run));

        assert.strictEqual(outcome.ok, true);
        assert.strictEqual(outcome.committed, true);
        assert.strictEqual(outcome.pushed, true);
        assert.deepStrictEqual(outcome.commands, [
            'git status --porcelain --untracked-files=all',
            'git rev-parse --verify --quiet refs/heads/discussion-bot/2026-12-14-recover-design-decisions',
            'git checkout -b discussion-bot/2026-12-14-recover-design-decisions',
            `git add -- ${ARTICLE_FILE} ${SHOTS[0]} ${SHOTS[1]}`,
            `git status --porcelain -- ${ARTICLE_FILE} ${SHOTS[0]} ${SHOTS[1]}`,
            'git commit --no-verify -m "docs(discussions): draft recover-design-decisions"',
            'git push --no-verify --force-with-lease origin discussion-bot/2026-12-14-recover-design-decisions',
        ]);
    });

    test('an existing branch is checked out, never recreated', () => {
        const git = fakeGit(cleanGit(true));
        const outcome = commitAndPush(commitOptions(git.run));

        assert.strictEqual(outcome.ok, true);
        assert.ok(outcome.commands.includes(
            'git checkout discussion-bot/2026-12-14-recover-design-decisions',
        ));
        assert.ok(!outcome.commands.some((command) => command.includes('checkout -b')));
    });

    test('every command runs in the repository root', () => {
        const git = fakeGit(cleanGit());
        commitAndPush(commitOptions(git.run));
        assert.ok(git.calls.every((call) => call.cwd === '/repo'));
    });

    test('a dirty tree stops the run before the branch is touched', () => {
        const dirty = (args: readonly string[]): GitAnswer =>
            args.join(' ') === 'status --porcelain --untracked-files=all'
                ? { stdout: ' M src/analytics/llmClient.ts\n' }
                : cleanGit()(args);

        const git = fakeGit(dirty);
        const outcome = commitAndPush(commitOptions(git.run));

        assert.strictEqual(outcome.ok, false);
        assert.strictEqual(outcome.committed, false);
        assert.deepStrictEqual(outcome.commands, ['git status --porcelain --untracked-files=all']);
        assert.ok(outcome.reason?.includes('src/analytics/llmClient.ts'));
        assert.ok(outcome.reason?.includes('does not own'));
    });

    test('a tolerated path may be dirty without blocking', () => {
        const withRegistry = (args: readonly string[]): GitAnswer => {
            const joined = args.join(' ');
            if (joined === 'status --porcelain --untracked-files=all') {
                return { stdout: ' M discussion-registry.json\n' };
            }
            return cleanGit()(args);
        };

        const outcome = commitAndPush(commitOptions(fakeGit(withRegistry).run, {
            tolerated: ['discussion-registry.json'],
        }));

        assert.strictEqual(outcome.ok, true);
    });

    test('a tolerated path is never staged', () => {
        const git = fakeGit(cleanGit());
        commitAndPush(commitOptions(git.run, { tolerated: ['discussion-registry.json'] }));
        const add = git.calls.find((call) => call.args[0] === 'add');
        assert.ok(add !== undefined);
        assert.ok(!add.args.includes('discussion-registry.json'));
    });

    test('nothing staged means the branch already carries this draft', () => {
        const upToDate = (args: readonly string[]): GitAnswer => {
            const joined = args.join(' ');
            if (joined.startsWith('status --porcelain -- ')) { return { stdout: '' }; }
            return cleanGit(false)(args);
        };

        const git = fakeGit(upToDate);
        const outcome = commitAndPush(commitOptions(git.run));

        assert.strictEqual(outcome.ok, true);
        assert.strictEqual(outcome.committed, false);
        assert.strictEqual(outcome.pushed, false);
        assert.ok(outcome.note?.includes('already carries'));
        assert.ok(!outcome.commands.some((command) => command.startsWith('git push')));
    });

    test('an empty file list is refused outright', () => {
        const git = fakeGit(cleanGit());
        const outcome = commitAndPush(commitOptions(git.run, { files: [] }));

        assert.strictEqual(outcome.ok, false);
        assert.ok(outcome.reason?.includes('nothing to commit'));
        assert.deepStrictEqual(git.calls, []);
    });

    test('a custom remote is honoured', () => {
        const git = fakeGit(cleanGit());
        commitAndPush(commitOptions(git.run, { remote: 'upstream' }));
        assert.ok(git.calls.some((call) => call.args.join(' ').includes('upstream')));
    });
});


suite('discussionBot prPublisher — commitAndPush failures', () => {
    test('a failing git status stops the run and quotes git', () => {
        const git = fakeGit(() => ({ code: 128, stderr: 'fatal: not a git repository\n' }));
        const outcome = commitAndPush(commitOptions(git.run));

        assert.deepStrictEqual(outcome.commands, ['git status --porcelain --untracked-files=all']);
        assert.ok(outcome.reason?.includes('fatal: not a git repository'));
    });

    test('a failing checkout reports why', () => {
        const git = fakeGit((args) => (args[0] === 'checkout'
            ? { code: 1, stderr: 'error: Your local changes would be overwritten' }
            : cleanGit(false)(args)));
        const outcome = commitAndPush(commitOptions(git.run));

        assert.strictEqual(outcome.ok, false);
        assert.ok(outcome.reason?.includes('cannot switch to'));
        assert.ok(outcome.reason?.includes('local changes'));
    });

    test('a failing checkout without stderr still produces a reason', () => {
        const git = fakeGit((args) => (args[0] === 'checkout'
            ? { code: 2 }
            : cleanGit(false)(args)));
        assert.ok(commitAndPush(commitOptions(git.run)).reason?.includes('exit 2'));
    });

    test('a failing rev-parse is not an error: the branch is simply new', () => {
        const git = fakeGit((args) => (args[0] === 'rev-parse'
            ? { code: 128, stderr: 'fatal: Needed a single revision' }
            : cleanGit(false)(args)));
        const outcome = commitAndPush(commitOptions(git.run));

        assert.strictEqual(outcome.ok, true);
        assert.ok(outcome.commands.some((command) => command.includes('checkout -b')));
    });

    test('a failing add reports why', () => {
        const git = fakeGit((args) => (args[0] === 'add'
            ? { code: 128, stderr: "fatal: pathspec 'x' did not match any files" }
            : cleanGit(false)(args)));
        const outcome = commitAndPush(commitOptions(git.run));

        assert.ok(outcome.reason?.includes('git add failed'));
        assert.ok(outcome.reason?.includes('pathspec'));
    });

    test('a failing staged-status check reports why', () => {
        const git = fakeGit((args) => (args.join(' ').startsWith('status --porcelain -- ')
            ? { code: 1, stderr: 'boom' }
            : cleanGit(false)(args)));
        assert.ok(commitAndPush(commitOptions(git.run)).reason?.includes('boom'));
    });

    test('a failing commit reports why', () => {
        const git = fakeGit((args) => (args[0] === 'commit'
            ? { code: 1, stderr: 'nothing added to commit' }
            : cleanGit(false)(args)));
        const outcome = commitAndPush(commitOptions(git.run));

        assert.strictEqual(outcome.committed, false);
        assert.strictEqual(outcome.pushed, false);
        assert.ok(outcome.reason?.includes('git commit failed'));
    });

    test('a failing push reports why and does not claim success', () => {
        const git = fakeGit((args) => (args[0] === 'push'
            ? { code: 1, stderr: '! [rejected] (stale info)' }
            : cleanGit(false)(args)));
        const outcome = commitAndPush(commitOptions(git.run));

        assert.strictEqual(outcome.ok, false);
        assert.strictEqual(outcome.committed, true);
        assert.strictEqual(outcome.pushed, false);
        assert.ok(outcome.reason?.includes('git push failed'));
        assert.ok(outcome.reason?.includes('stale info'));
    });

    test('a failure without a file list reports the first failure, not a crash', () => {
        const outcome = commitAndPush(commitOptions(
            () => ({ code: 1, stdout: '', stderr: '' }),
            { files: [] },
        ));
        assert.strictEqual(outcome.ok, false);
        assert.strictEqual(typeof outcome.reason, 'string');
    });
});


// ---------------------------------------------------------------------------
// findOpenPr
// ---------------------------------------------------------------------------

const BRANCH = 'discussion-bot/2026-12-14-recover-design-decisions';

suite('discussionBot prPublisher — findOpenPr', () => {
    test('an existing PR number is returned, so a rerun updates instead of duplicating', async () => {
        const rest = fakeFetch(() => ({
            body: JSON.stringify([{ number: 7, html_url: 'https://github.com/o/r/pull/7' }]),
        }));

        const found = await findOpenPr({ ...TARGET, fetch: rest.fetch, branch: BRANCH });

        assert.deepStrictEqual(found, { number: 7, url: 'https://github.com/o/r/pull/7' });
    });

    test('the query names the owner, the branch and the state', async () => {
        const rest = fakeFetch(() => ({ body: '[]' }));
        await findOpenPr({ ...TARGET, fetch: rest.fetch, branch: BRANCH });

        const expected = `${GITHUB_API_BASE}/repos/veverke/chatwizard/pulls`
            + `?head=${encodeURIComponent(`veverke:${BRANCH}`)}&state=open`;
        assert.strictEqual(rest.calls[0].url, expected);
        assert.strictEqual(rest.calls[0].method, 'GET');
        assert.strictEqual(rest.calls[0].body, undefined);
    });

    test('the token travels in the Authorization header and never in the URL', async () => {
        const rest = fakeFetch(() => ({ body: '[]' }));
        await findOpenPr({ ...TARGET, fetch: rest.fetch, branch: BRANCH });

        assert.strictEqual(rest.calls[0].headers.Authorization, `Bearer ${TARGET.token}`);
        assert.strictEqual(rest.calls[0].headers['User-Agent'], 'chatwizard-discussion-bot');
        assert.ok(!rest.calls[0].url.includes(TARGET.token));
    });

    test('no open PR is undefined, not an error', async () => {
        const rest = fakeFetch(() => ({ body: '[]' }));
        assert.strictEqual(
            await findOpenPr({ ...TARGET, fetch: rest.fetch, branch: BRANCH }),
            undefined,
        );
    });

    test('an empty body is treated as "no PR"', async () => {
        const rest = fakeFetch(() => ({ body: '' }));
        assert.strictEqual(
            await findOpenPr({ ...TARGET, fetch: rest.fetch, branch: BRANCH }),
            undefined,
        );
    });

    test('a payload that is not a list is "no PR"', async () => {
        const rest = fakeFetch(() => ({ body: '{"message":"nope"}' }));
        assert.strictEqual(
            await findOpenPr({ ...TARGET, fetch: rest.fetch, branch: BRANCH }),
            undefined,
        );
    });

    test('a list without a number is a hard error: the caller must not guess', async () => {
        const rest = fakeFetch(() => ({ body: '[{"html_url":"x"}]' }));
        await assert.rejects(
            () => findOpenPr({ ...TARGET, fetch: rest.fetch, branch: BRANCH }),
            (error: Error) => error instanceof GitHubRestError && error.message.includes('number'),
        );
    });

    test('a custom API base is honoured (unit tests never reach the network)', async () => {
        const rest = fakeFetch(() => ({ body: '[]' }));
        await findOpenPr({
            ...TARGET,
            fetch: rest.fetch,
            branch: BRANCH,
            apiBase: 'https://example.test/api/',
        });
        assert.ok(rest.calls[0].url.startsWith(
            'https://example.test/api/repos/veverke/chatwizard/pulls',
        ));
    });
});


suite('discussionBot prPublisher — findOpenPr errors', () => {
    test('a 401 names the token and its scopes, because that is the first failure everyone meets', async () => {
        const rest = fakeFetch(() => ({ status: 401, body: '{"message":"Bad credentials"}' }));

        await assert.rejects(
            () => findOpenPr({ ...TARGET, fetch: rest.fetch, branch: BRANCH }),
            (error: Error) => {
                assert.ok(error instanceof GitHubRestError);
                assert.strictEqual((error as GitHubRestError).status, 401);
                assert.ok(error.message.includes('Bad credentials'));
                assert.ok(error.message.includes(AUTH_HINT));
                assert.ok(!error.message.includes(TARGET.token));
                return true;
            },
        );
    });

    test('a 403 mentions the scopes too', async () => {
        const rest = fakeFetch(() => ({ status: 403, body: '{"message":"Resource not accessible"}' }));
        await assert.rejects(
            () => findOpenPr({ ...TARGET, fetch: rest.fetch, branch: BRANCH }),
            (error: Error) => error.message.includes('Resource not accessible')
                && error.message.includes(AUTH_HINT),
        );
    });

    test('a non-auth error is reported without the scope hint', async () => {
        const body = '{"message":"Validation Failed","errors":[{"message":"No commits between main and x"}]}';
        const rest = fakeFetch(() => ({ status: 422, body }));

        await assert.rejects(
            () => findOpenPr({ ...TARGET, fetch: rest.fetch, branch: BRANCH }),
            (error: Error) => error.message.includes('Validation Failed')
                && error.message.includes('No commits between main and x')
                && !error.message.includes(AUTH_HINT),
        );
    });

    test('a non-JSON error body is still surfaced', async () => {
        const rest = fakeFetch(() => ({ status: 500, body: 'upstream is down' }));
        await assert.rejects(
            () => findOpenPr({ ...TARGET, fetch: rest.fetch, branch: BRANCH }),
            (error: Error) => error.message.includes('upstream is down'),
        );
    });

    test('an error body that is JSON without a message falls back to the raw text', async () => {
        const rest = fakeFetch(() => ({ status: 500, body: '{"errors":[]}' }));
        await assert.rejects(
            () => findOpenPr({ ...TARGET, fetch: rest.fetch, branch: BRANCH }),
            (error: Error) => error.message.includes('{"errors":[]}'),
        );
    });

    test('a transport failure becomes a typed error, never a raw throw', async () => {
        const fetchImpl: RestFetch = () => Promise.reject(new Error('getaddrinfo ENOTFOUND'));
        await assert.rejects(
            () => findOpenPr({ ...TARGET, fetch: fetchImpl, branch: BRANCH }),
            (error: Error) => error instanceof GitHubRestError
                && error.message.includes('getaddrinfo ENOTFOUND'),
        );
    });

    test('a 2xx that is not JSON is an error, not an empty result', async () => {
        const rest = fakeFetch(() => ({ body: 'not json' }));
        await assert.rejects(
            () => findOpenPr({ ...TARGET, fetch: rest.fetch, branch: BRANCH }),
            (error: Error) => error instanceof GitHubRestError
                && error.message.includes('did not answer with JSON'),
        );
    });
});


// ---------------------------------------------------------------------------
// createOrUpdatePr
// ---------------------------------------------------------------------------

/** Options for a PR in a repository whose token and target are known. */
function prOptions(
    fetch: RestFetch,
    overrides: Partial<Parameters<typeof createOrUpdatePr>[0]> = {},
): Parameters<typeof createOrUpdatePr>[0] {
    return {
        ...TARGET,
        fetch,
        branch: BRANCH,
        base: 'main',
        title: prTitle(topic()),
        body: 'body',
        approvalMode: 'pull-request',
        ...overrides,
    };
}

suite('discussionBot prPublisher — createOrUpdatePr', () => {
    test('approval.mode "none" opens nothing at all', async () => {
        const rest = fakeFetch(() => ({ body: '{}' }));
        const outcome = await createOrUpdatePr(prOptions(rest.fetch, { approvalMode: 'none' }));

        assert.strictEqual(outcome.status, 'skipped');
        assert.strictEqual(outcome.number, 0);
        assert.ok(outcome.reason?.includes('approval.mode'));
        assert.deepStrictEqual(rest.calls, []);
    });

    test('no existing PR means a POST, with head and base', async () => {
        const rest = fakeFetch(() => ({
            body: JSON.stringify({ number: 7, html_url: 'https://github.com/o/r/pull/7' }),
        }));

        const outcome = await createOrUpdatePr(prOptions(rest.fetch));

        assert.strictEqual(outcome.status, 'created');
        assert.strictEqual(outcome.number, 7);
        assert.strictEqual(outcome.url, 'https://github.com/o/r/pull/7');
        assert.strictEqual(rest.calls[0].method, 'POST');
        assert.strictEqual(rest.calls[0].url, `${GITHUB_API_BASE}/repos/veverke/chatwizard/pulls`);
        assert.deepStrictEqual(JSON.parse(rest.calls[0].body ?? '{}'), {
            title: prTitle(topic()),
            body: 'body',
            head: BRANCH,
            base: 'main',
        });
    });

    test('an existing PR means a PATCH that only touches title and body', async () => {
        const rest = fakeFetch(() => ({ body: '{"number":7}' }));

        const outcome = await createOrUpdatePr(prOptions(rest.fetch, {
            existing: { number: 7 },
        }));

        assert.strictEqual(outcome.status, 'updated');
        assert.strictEqual(outcome.number, 7);
        assert.strictEqual(outcome.url, undefined);
        assert.strictEqual(rest.calls[0].method, 'PATCH');
        assert.strictEqual(
            rest.calls[0].url,
            `${GITHUB_API_BASE}/repos/veverke/chatwizard/pulls/7`,
        );
        assert.deepStrictEqual(JSON.parse(rest.calls[0].body ?? '{}'), {
            title: prTitle(topic()),
            body: 'body',
        });
    });

    test('the draft labels are applied through the issues endpoint', async () => {
        const rest = fakeFetch(() => ({ body: '{"number":7}' }));
        await createOrUpdatePr(prOptions(rest.fetch));

        const labelCall = rest.calls[1];
        assert.strictEqual(labelCall.method, 'POST');
        assert.strictEqual(
            labelCall.url,
            `${GITHUB_API_BASE}/repos/veverke/chatwizard/issues/7/labels`,
        );
        assert.deepStrictEqual(JSON.parse(labelCall.body ?? '{}'), { labels: [...DRAFT_LABELS] });
    });

    test('a custom label set replaces the defaults', async () => {
        const rest = fakeFetch(() => ({ body: '{"number":7}' }));
        await createOrUpdatePr(prOptions(rest.fetch, { labels: ['draft'] }));
        assert.deepStrictEqual(JSON.parse(rest.calls[1].body ?? '{}'), { labels: ['draft'] });
    });

    test('no labels means no label call', async () => {
        const rest = fakeFetch(() => ({ body: '{"number":7}' }));
        await createOrUpdatePr(prOptions(rest.fetch, { labels: [] }));
        assert.strictEqual(rest.calls.length, 1);
    });

    test('a failed label is a warning, not a failed PR', async () => {
        const rest = fakeFetch((call) => (call.url.endsWith('/labels')
            ? { status: 404, body: '{"message":"Not Found"}' }
            : { body: '{"number":7}' }));

        const outcome = await createOrUpdatePr(prOptions(rest.fetch));

        assert.strictEqual(outcome.status, 'created');
        assert.strictEqual(outcome.number, 7);
        assert.strictEqual(outcome.warnings.length, 1);
        assert.ok(outcome.warnings[0].includes('could not be labelled'));
        assert.ok(outcome.warnings[0].includes('Not Found'));
    });

    test('a created PR without a number is an error, never PR #0', async () => {
        const rest = fakeFetch(() => ({ body: '{}' }));
        await assert.rejects(
            () => createOrUpdatePr(prOptions(rest.fetch)),
            (error: Error) => error instanceof GitHubRestError
                && error.message.includes('without a number'),
        );
    });

    test('an updated PR falls back to the number we asked about', async () => {
        const rest = fakeFetch(() => ({ body: '{}' }));
        const outcome = await createOrUpdatePr(prOptions(rest.fetch, { existing: { number: 9 } }));
        assert.strictEqual(outcome.number, 9);
    });

    test('a rejected PR creation surfaces the API message', async () => {
        const rest = fakeFetch(() => ({ status: 422, body: '{"message":"Validation Failed"}' }));
        await assert.rejects(
            () => createOrUpdatePr(prOptions(rest.fetch)),
            (error: Error) => error.message.includes('Validation Failed'),
        );
    });
});

const TARGET = { token: 'ghp_test', owner: 'veverke', repo: 'chatwizard' } as const;
