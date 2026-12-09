/**
 * test/unit/discussionBot.extractionSeam.test.ts
 *
 * Phase 8 — proves the two-adapter seam really is the whole host dependency.
 *
 * The roadmap refuses to extract the engine until real use has shown which half is
 * portable, and this phase may not extract anything. What it *can* prove is the
 * claim the extraction rests on: **replace `ScenarioRunner` and the entire
 * generate → validate → PR path runs green with no display, no spawn, no
 * `@vscode/test-electron` and no `process.platform`** — a regression test that the
 * boundary has not leaked.
 *
 * `FakeScenarioRunner` below is that replacement, written the way Stage 2 would
 * write a Playwright or Go runner: it satisfies `ScenarioRunner` and produces
 * fixture PNGs instead of driving a browser. If the engine ever reaches past the
 * seam — calls the gate directly, reads a repository path, needs an editor — this
 * suite stops compiling or stops passing, which is the cheapest possible alarm.
 *
 * The path exercised here is the real one: the real catalog entry, the real
 * documentation inventory, the real asset collector (PNG header included), the real
 * generator, the real validator and the real PR-body renderer. Only the two host
 * adapters are substituted, and only the git transport is a recorder.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    ARTICLE_CONTENT_DIR,
    articleStem,
    generateArticle,
    renderArticle,
} from '../../src/discussionBot/articleGenerator';
import { formatIssues, hasErrors, validate } from '../../src/discussionBot/articleValidator';
import { loadConfig } from '../../src/discussionBot/config';
import { analyzeSources, readSources } from '../../src/discussionBot/docAnalyzer';
import { buildPrBody, commitAndPush, prBranchName, prCommitMessage } from '../../src/discussionBot/prPublisher';
import { emptyRegistry } from '../../src/discussionBot/registry';
import { SCENARIO_SPEC_DIR } from '../../src/discussionBot/scenarioGate';
import { PNG_SIGNATURE, collect, copyToArticleDir } from '../../src/discussionBot/screenshotCollector';
import { buildCandidates, scoreCandidates } from '../../src/discussionBot/topicSelector';
import { removeTempDir } from '../helpers/fsCleanup';
import { repositoryRoot } from '../helpers/repoRoot';
import type { GitRunner } from '../../src/discussionBot/prPublisher';
import type {
    ScenarioMapping,
    ScenarioResult,
    ScenarioRunOptions,
    ScenarioRunner,
    ScoredTopic,
} from '../../src/discussionBot/types';

// ---------------------------------------------------------------------------
// The fake adapter — the point of the whole file
// ---------------------------------------------------------------------------

/** The topic the seam test drives; it is a real catalog entry on purpose. */
const TOPIC_ID = 'recover-design-decisions';

/** The frames the fake runner "captures". */
const FRAMES = ['01-query.png', '02-results.png', '03-session.png'] as const;

/** A structurally valid PNG header; the pixel data is irrelevant to the collector. */
function pngHeader(width: number, height: number): Buffer {
    const buffer = Buffer.alloc(64, 0);
    Buffer.from(PNG_SIGNATURE).copy(buffer, 0);
    buffer.writeUInt32BE(13, 8);
    buffer.write('IHDR', 12, 'ascii');
    buffer.writeUInt32BE(width, 16);
    buffer.writeUInt32BE(height, 20);
    return buffer;
}

/**
 * A `ScenarioRunner` that writes fixture PNGs.
 *
 * Twenty-five lines, and every one of them is about *this* host (where the frames
 * go), not about the pipeline — which is the whole argument for extracting the
 * engine plus two interfaces rather than "the engine".
 */
class FakeScenarioRunner implements ScenarioRunner {
    constructor(private readonly width = 1600, private readonly height = 1000) {}

    async run(mapping: ScenarioMapping, options: ScenarioRunOptions): Promise<ScenarioResult> {
        assert.ok(mapping.id !== '', 'a runner is always handed a mapping with an id');
        const dir = options.screenshotDir;
        assert.ok(dir !== undefined, 'the gate always tells a runner where the frames go');
        fs.mkdirSync(dir, { recursive: true });

        const screenshots = FRAMES.map((name) => {
            const file = path.join(dir, name);
            fs.writeFileSync(file, pngHeader(this.width, this.height));
            return file;
        });

        return { id: mapping.id, status: 'passed', durationMs: 42, screenshots };
    }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const tempDirs: string[] = [];

function tempDir(label: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cw-seam-${label}-`));
    tempDirs.push(dir);
    return dir;
}

suiteTeardown(() => {
    for (const dir of tempDirs) { removeTempDir(dir); }
});

/** `yyyy-mm-dd`, fixed so two runs of this suite are identical. */
const GENERATED_AT = '2026-12-08';

/**
 * The real catalog entry, scored by the real engine against the real inventory.
 *
 * Deliberately not a hand-built stub: the point of the suite is that the *real*
 * pipeline runs behind the fake adapters, so a change that makes the engine expect
 * an editor fails here.
 */
function scoredTopic(): {
    topic: ScoredTopic;
    config: ReturnType<typeof loadConfig>;
    inventory: ReturnType<typeof analyzeSources>;
} {
    const root = repositoryRoot();
    const config = loadConfig(root);
    const inventory = analyzeSources(readSources(root, config.sources).files);
    const registry = emptyRegistry();
    const candidates = buildCandidates(config, inventory, registry);
    const scored = scoreCandidates(candidates, registry, [], config, { scenarioStatuses: {} });
    const topic = scored.find((entry) => entry.topicId === TOPIC_ID);
    assert.ok(topic !== undefined, `the catalog must still contain "${TOPIC_ID}"`);
    return { topic, config, inventory };
}

// ---------------------------------------------------------------------------
// The path
// ---------------------------------------------------------------------------

suite('discussionBot extraction seam', () => {
    test('generate → validate → PR runs green with a fake ScenarioRunner', async () => {
        const { topic, config, inventory } = scoredTopic();
        const root = tempDir('root');
        const shotsDir = path.join(root, 'out', 'cw-shots');
        const stem = articleStem(topic, GENERATED_AT);

        // 1 — the fake adapter stands in for the gate. Nothing here knows VS Code.
        const scenario = await new FakeScenarioRunner().run(
            { id: topic.scenario, spec: `${SCENARIO_SPEC_DIR}/${topic.scenario}.test.ts`, testName: '' },
            { rootDir: root, screenshotDir: shotsDir },
        );
        assert.strictEqual(scenario.status, 'passed');
        assert.strictEqual(scenario.screenshots.length, FRAMES.length);

        // 2 — the real collector reads what the fake runner wrote: a real PNG header,
        //     wide enough for the ≥ 800 px rule.
        const assets = collect(shotsDir);
        assert.strictEqual(assets.length, FRAMES.length, 'the collector refused a fixture frame');
        assert.deepStrictEqual(assets.map((asset) => asset.name), [...FRAMES].sort());

        // 3 — the real layout: `content/discussions/<stem>/01-…png` beside the `.md`.
        const assetDir = path.join(root, ...ARTICLE_CONTENT_DIR.split('/'), stem);
        const screenshots = copyToArticleDir(assets, assetDir, root);
        assert.strictEqual(screenshots.length, FRAMES.length);
        assert.ok(
            screenshots.every((file) => file.startsWith(`${ARTICLE_CONTENT_DIR}/${stem}/`)),
            `the frames must be addressed relative to the repository: ${screenshots.join(', ')}`,
        );

        // 4 — the real generator, the real validator. `assetRoot` is what turns the
        //     frontmatter's paths back into files on disk.
        const article = generateArticle({
            topic,
            inventory,
            breakdown: topic.breakdown,
            screenshots,
            category: config.publishing.category,
            generatedAt: GENERATED_AT,
        });
        const issues = validate(article, {
            inventory,
            screenshots: { enabled: true },
            assetRoot: root,
        });
        assert.strictEqual(hasErrors(issues), false, formatIssues(issues));

        const articleFile = `${ARTICLE_CONTENT_DIR}/${stem}.md`;
        const articlePath = path.join(root, ...articleFile.split('/'));
        fs.mkdirSync(path.dirname(articlePath), { recursive: true });
        fs.writeFileSync(articlePath, renderArticle(article), 'utf8');
        assert.ok(fs.existsSync(articlePath), 'the draft must be on disk');

        // 5 — the real PR body, with the fake runner's verdict in it.
        const body = buildPrBody({
            topic,
            articleFile,
            screenshots,
            generatedAt: GENERATED_AT,
            generator: article.frontmatter.generator,
            scenario,
            issues,
            registry: emptyRegistry(),
            config,
        });
        assert.ok(body.includes('`PASSED`'), 'the PR body must carry the gate verdict');
        assert.ok(body.includes('3 frames'), 'the PR body must count the frames');
        assert.ok(!body.includes('`MISSING`'), 'a passed scenario must not read as missing');

        // 6 — the real commit/push orchestration over a recorded git transport.
        const commands: string[] = [];
        const git: GitRunner = (args) => {
            const joined = args.join(' ');
            commands.push(joined);
            if (joined.startsWith('status --porcelain --untracked-files=all')) {
                return { code: 0, stdout: '', stderr: '' };
            }
            if (joined.startsWith('rev-parse')) {
                return { code: 1, stdout: '', stderr: '' };
            }
            if (joined.startsWith('status --porcelain --')) {
                return { code: 0, stdout: `A  ${articleFile}`, stderr: '' };
            }
            return { code: 0, stdout: '', stderr: '' };
        };

        const outcome = commitAndPush({
            run: git,
            cwd: root,
            branch: prBranchName(topic, GENERATED_AT),
            files: [articleFile, ...screenshots],
            message: prCommitMessage(topic),
            tolerated: [config.tracking.file],
        });

        assert.strictEqual(outcome.ok, true, outcome.reason);
        assert.strictEqual(outcome.pushed, true);
        assert.ok(
            commands.some((command) => command.startsWith(`checkout -b ${outcome.branch}`)),
            `a fresh branch must be created: ${commands.join(' | ')}`,
        );
        assert.ok(
            commands.some((command) => command.startsWith('add --')),
            'the draft and its frames must be staged, and nothing else',
        );
    });

    test('the same path without a frame is refused, in the engine', () => {
        const { topic, config, inventory } = scoredTopic();
        const root = tempDir('empty');

        // A runner that captured nothing: the collector returns an empty list and the
        // validator refuses the article. The gate's hardest rule ("no proof, no
        // publication") lives in the engine, not in the host adapter — which is why
        // swapping the adapter cannot weaken it.
        assert.deepStrictEqual(collect(path.join(root, 'nowhere')), []);

        const article = generateArticle({
            topic,
            inventory,
            breakdown: topic.breakdown,
            screenshots: [],
            category: config.publishing.category,
            generatedAt: GENERATED_AT,
        });
        const issues = validate(article, {
            inventory,
            screenshots: { enabled: true },
            assetRoot: root,
        });

        assert.strictEqual(hasErrors(issues), true, 'an article with no proof must not validate');
        assert.ok(
            issues.some((issue) => issue.rule === 'E_NO_SCREENSHOT'),
            `expected E_NO_SCREENSHOT, got ${issues.map((issue) => issue.rule).join(', ')}`,
        );
    });
});
