/**
 * test/unit/discussionBot.config.test.ts
 *
 * Phase 0 — the configuration loader.
 *
 * Pins the two rules the whole pipeline depends on:
 *   1. a repository that has not opted in is a *no-op* (`enabled: false`, no throw);
 *   2. a config that is present but wrong fails with the **dotted path** of the
 *      offending field, so a typo is never silently defaulted away.
 *
 * The last suite validates the committed `.github/discussion-bot.yml`, which is
 * what keeps the real catalog honest as later phases extend it.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    BotDisabledError,
    CONFIG_RELATIVE_PATH,
    ConfigError,
    DEFAULT_BRANCH,
    DEFAULT_CATEGORY,
    DEFAULT_SCHEDULE_CRON,
    DEFAULT_SOURCES,
    DEFAULT_TOPIC_SCORE,
    DEFAULT_TOPIC_WEIGHTS,
    DEFAULT_VIEWPORT,
    assertEnabled,
    buildDefaultConfig,
    loadConfig,
    parseConfig,
    resolveConfigPath,
} from '../../src/discussionBot/config';
import { DEFAULT_REGISTRY_FILE } from '../../src/discussionBot/registry';
import { removeTempDir } from '../helpers/fsCleanup';

// out/test/unit → repository root
const REPO_ROOT = path.resolve(__dirname, '../../..');

/** Asserts a `ConfigError` with the expected dotted path and message fragments. */
function expectConfigError(
    run: () => unknown,
    expectedPath: string,
    ...messageParts: string[]
): void {
    assert.throws(run, (error: unknown) => {
        assert.ok(error instanceof ConfigError, `expected a ConfigError, got ${String(error)}`);
        assert.strictEqual(error.configPath, expectedPath);
        for (const part of messageParts) {
            assert.ok(
                error.message.includes(part),
                `message "${error.message}" should mention "${part}"`,
            );
        }
        return true;
    });
}

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

suite('discussionBot config — defaults', () => {
    test('a repository without a config file is disabled, not broken', () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-bot-config-'));
        try {
            const config = loadConfig(root);
            assert.strictEqual(config.enabled, false);
            assert.strictEqual(config.version, 1);
            assert.deepStrictEqual(config.sources, [...DEFAULT_SOURCES]);
            assert.strictEqual(config.schedule.cron, DEFAULT_SCHEDULE_CRON);
            assert.deepStrictEqual(config.topics.weights, DEFAULT_TOPIC_WEIGHTS);
            assert.deepStrictEqual(config.topics.catalog, []);
            assert.strictEqual(config.approval.mode, 'pull-request');
            assert.strictEqual(config.publishing.category, DEFAULT_CATEGORY);
            assert.strictEqual(config.publishing.requireE2ETest, true);
            assert.strictEqual(config.publishing.defaultBranch, DEFAULT_BRANCH);
            assert.strictEqual(config.screenshots.enabled, true);
            assert.deepStrictEqual(config.screenshots.viewport, { ...DEFAULT_VIEWPORT });
            assert.strictEqual(config.tracking.file, DEFAULT_REGISTRY_FILE);
        } finally {
            removeTempDir(root);
        }
    });

    test('presence of the file is the opt-in, so enabled defaults to true', () => {
        assert.strictEqual(parseConfig('sources:\n  - README.md\n').enabled, true);
        assert.strictEqual(parseConfig('enabled: false').enabled, false);
    });

    test('every documented default is applied to a minimal file', () => {
        assert.deepStrictEqual(parseConfig('version: 1\n'), buildDefaultConfig(true));
    });

    test('unknown keys are ignored, not rejected', () => {
        const config = parseConfig([
            'version: 1',
            'enabled: false',
            'futureSection:',
            '  nested: true',
            'topics:',
            '  catalog: []',
        ].join('\n'));
        assert.strictEqual(config.enabled, false);
    });

    test('each call returns independent arrays and objects', () => {
        const first = buildDefaultConfig(true);
        first.sources.push('docs/other.md');
        first.topics.catalog.push({
            topicId: 'x',
            title: 'x',
            feature: 'x',
            useCase: 'x',
            problem: '',
            alternative: '',
            painPoints: [],
            capabilities: [],
            outcomes: [],
            scores: { seo: 1, userValue: 1, marketing: 1, novelty: 1 },
            scenario: 'x',
        });
        first.topics.weights.seo = 99;
        first.screenshots.viewport.width = 1;

        const second = buildDefaultConfig(true);
        assert.deepStrictEqual(second.sources, [...DEFAULT_SOURCES]);
        assert.deepStrictEqual(second.topics.catalog, []);
        assert.strictEqual(second.topics.weights.seo, DEFAULT_TOPIC_WEIGHTS.seo);
        assert.strictEqual(second.screenshots.viewport.width, DEFAULT_VIEWPORT.width);
    });

    test('resolveConfigPath points at .github/discussion-bot.yml', () => {
        const resolved = resolveConfigPath(path.join('repo', 'root'));
        assert.strictEqual(resolved, path.join('repo', 'root', CONFIG_RELATIVE_PATH));
        assert.ok(resolved.endsWith(path.join('.github', 'discussion-bot.yml')));
    });
});

// ---------------------------------------------------------------------------
// Validation — every message names the dotted path and the offending value
// ---------------------------------------------------------------------------

interface InvalidCase {
    name: string;
    yaml: string;
    path: string;
    mentions: string[];
}

const INVALID_CASES: InvalidCase[] = [
    {
        name: 'a section that is not a mapping (publishing: "General")',
        yaml: 'publishing: "General"',
        path: 'publishing.category',
        mentions: ['publishing.category', '"General"'],
    },
    {
        name: 'a null section',
        yaml: 'publishing: null',
        path: 'publishing.category',
        mentions: ['publishing.category', 'null'],
    },
    {
        name: 'a list where a section belongs',
        yaml: 'screenshots: []',
        path: 'screenshots.enabled',
        mentions: ['screenshots.enabled', 'a list'],
    },
    {
        name: 'a mapping where a string list belongs',
        yaml: 'sources: {}',
        path: 'sources',
        mentions: ['sources', 'a mapping'],
    },
    {
        name: 'a bare string instead of a list',
        yaml: 'sources: README.md',
        path: 'sources',
        mentions: ['sources', 'a list of strings'],
    },
    {
        name: 'an empty entry inside a string list',
        yaml: 'sources:\n  - README.md\n  - ""',
        path: 'sources[1]',
        mentions: ['sources[1]', 'non-empty string'],
    },
    {
        name: 'an unsupported schema version',
        yaml: 'version: 2',
        path: 'version',
        mentions: ['version', 'only version 1'],
    },
    {
        name: 'a fractional schema version',
        yaml: 'version: 1.5',
        path: 'version',
        mentions: ['version', 'whole number'],
    },
    {
        name: 'a boolean written as a string',
        yaml: 'enabled: "yes"',
        path: 'enabled',
        mentions: ['enabled', 'true or false'],
    },
    {
        name: 'an unknown topic strategy',
        yaml: 'topics:\n  strategy: random',
        path: 'topics.strategy',
        mentions: ['topics.strategy', 'prioritize-unpublished'],
    },
    {
        name: 'a weight outside 0..1',
        yaml: 'topics:\n  weights:\n    seo: 2',
        path: 'topics.weights.seo',
        mentions: ['topics.weights.seo', 'at most 1'],
    },
    {
        name: 'a non-boolean requireE2ETest',
        yaml: 'publishing:\n  requireE2ETest: "true"',
        path: 'publishing.requireE2ETest',
        mentions: ['publishing.requireE2ETest'],
    },
    {
        name: 'an empty publishing category',
        yaml: 'publishing:\n  category: ""',
        path: 'publishing.category',
        mentions: ['publishing.category', 'non-empty string'],
    },
    {
        name: 'an unknown approval mode',
        yaml: 'approval:\n  mode: email',
        path: 'approval.mode',
        mentions: ['approval.mode', 'pull-request, none'],
    },
    {
        name: 'a zero viewport width',
        yaml: 'screenshots:\n  viewport:\n    width: 0',
        path: 'screenshots.viewport.width',
        mentions: ['screenshots.viewport.width', 'at least 1'],
    },
    {
        name: 'a fractional viewport height',
        yaml: 'screenshots:\n  viewport:\n    height: 2.5',
        path: 'screenshots.viewport.height',
        mentions: ['screenshots.viewport.height', 'whole number'],
    },
    {
        name: 'a quoted viewport width',
        yaml: 'screenshots:\n  viewport:\n    width: "800"',
        path: 'screenshots.viewport.width',
        mentions: ['screenshots.viewport.width', 'expected a number'],
    },
    {
        name: 'an empty tracking file',
        yaml: 'tracking:\n  file: ""',
        path: 'tracking.file',
        mentions: ['tracking.file'],
    },
    {
        name: 'a numeric cron',
        yaml: 'schedule:\n  cron: 5',
        path: 'schedule.cron',
        mentions: ['schedule.cron'],
    },
    {
        name: 'a catalog that is not a list',
        yaml: 'topics:\n  catalog: nope',
        path: 'topics.catalog',
        mentions: ['topics.catalog', 'expected a list'],
    },
    {
        name: 'a catalog entry that is not a mapping',
        yaml: 'topics:\n  catalog:\n    - just-a-string',
        path: 'topics.catalog[0]',
        mentions: ['topics.catalog[0]', 'catalog entry'],
    },
    {
        name: 'a catalog entry without a title',
        yaml: 'topics:\n  catalog:\n    - topicId: x\n      feature: search\n      useCase: y\n      scenario: z',
        path: 'topics.catalog[0].title',
        mentions: ['topics.catalog[0].title', 'required', 'nothing'],
    },
    {
        name: 'a catalog score above 10',
        yaml: 'topics:\n  catalog:\n    - topicId: x\n      title: t\n      feature: f\n      useCase: u\n      scenario: s\n      scores: { seo: 11 }',
        path: 'topics.catalog[0].scores.seo',
        mentions: ['topics.catalog[0].scores.seo', 'at most 10'],
    },
    {
        name: 'a duplicated topicId',
        yaml: [
            'topics:',
            '  catalog:',
            '    - { topicId: same, title: a, feature: f, useCase: u, scenario: s }',
            '    - { topicId: same, title: b, feature: f, useCase: u, scenario: s }',
        ].join('\n'),
        path: 'topics.catalog[1].topicId',
        mentions: ['duplicate topicId', 'topics.catalog[0]'],
    },
];

suite('discussionBot config — validation', () => {
    for (const testCase of INVALID_CASES) {
        test(`rejects ${testCase.name}`, () => {
            expectConfigError(() => parseConfig(testCase.yaml), testCase.path, ...testCase.mentions);
        });
    }

    test('rejects an empty file', () => {
        expectConfigError(() => parseConfig(''), '(root)', 'empty');
    });

    test('rejects a document that is not a mapping', () => {
        expectConfigError(() => parseConfig('- a\n- b\n'), '(root)', 'a list');
    });

    test('rejects invalid YAML', () => {
        expectConfigError(() => parseConfig('foo: [bar\n'), '(root)', 'not valid YAML');
    });

    test('the error carries the offending value, not just its path', () => {
        try {
            parseConfig('publishing:\n  category: 42\n');
            assert.fail('expected a ConfigError');
        } catch (error) {
            assert.ok(error instanceof ConfigError);
            assert.strictEqual(error.value, 42);
        }
    });
});

// ---------------------------------------------------------------------------
// Catalog entries — a half-written entry loads; the Phase 4 validator is what
// refuses to publish placeholders, not this loader.
// ---------------------------------------------------------------------------

suite('discussionBot config — catalog entries', () => {
    const MINIMAL_ENTRY = [
        'topics:',
        '  catalog:',
        '    - topicId: minimal',
        '      title: "How do you do the thing?"',
        '      feature: search',
        '      useCase: reverse-engineering',
        '      scenario: some-scenario',
    ].join('\n');

    test('applies defaults to the optional fields', () => {
        const [entry] = parseConfig(MINIMAL_ENTRY).topics.catalog;
        assert.strictEqual(entry.problem, '');
        assert.strictEqual(entry.alternative, '');
        assert.deepStrictEqual(entry.painPoints, []);
        assert.deepStrictEqual(entry.capabilities, []);
        assert.deepStrictEqual(entry.outcomes, []);
        assert.deepStrictEqual(entry.scores, {
            seo: DEFAULT_TOPIC_SCORE,
            userValue: DEFAULT_TOPIC_SCORE,
            marketing: DEFAULT_TOPIC_SCORE,
            novelty: DEFAULT_TOPIC_SCORE,
        });
    });

    test('keeps every field that is supplied', () => {
        const [entry] = parseConfig([
            'topics:',
            '  catalog:',
            '    - topicId: full',
            '      title: "How do you keep it?"',
            '      feature: search',
            '      useCase: reverse-engineering',
            '      problem: the problem',
            '      alternative: the alternative',
            '      painPoints: [one, two]',
            '      capabilities: [cap]',
            '      outcomes: [out]',
            '      scores: { seo: 9, marketing: 10, novelty: 8, userValue: 10 }',
            '      scenario: some-scenario',
        ].join('\n')).topics.catalog;

        assert.deepStrictEqual(entry, {
            topicId: 'full',
            title: 'How do you keep it?',
            feature: 'search',
            useCase: 'reverse-engineering',
            problem: 'the problem',
            alternative: 'the alternative',
            painPoints: ['one', 'two'],
            capabilities: ['cap'],
            outcomes: ['out'],
            scores: { seo: 9, marketing: 10, novelty: 8, userValue: 10 },
            scenario: 'some-scenario',
        });
    });

    test('trims surrounding whitespace on strings and list entries', () => {
        const [entry] = parseConfig([
            'topics:',
            '  catalog:',
            '    - topicId: "  spaced  "',
            '      title: "  How do you do it?  "',
            '      feature: search',
            '      useCase: reverse-engineering',
            '      scenario: some-scenario',
            '      painPoints: ["  padded  "]',
        ].join('\n')).topics.catalog;

        assert.strictEqual(entry.topicId, 'spaced');
        assert.strictEqual(entry.title, 'How do you do it?');
        assert.deepStrictEqual(entry.painPoints, ['padded']);
    });

    test('a partial score block defaults the metrics it omits', () => {
        const [entry] = parseConfig([
            'topics:',
            '  catalog:',
            '    - topicId: x',
            '      title: t',
            '      feature: f',
            '      useCase: u',
            '      scenario: s',
            '      scores: { seo: 10 }',
        ].join('\n')).topics.catalog;

        assert.deepStrictEqual(entry.scores, {
            seo: 10,
            userValue: DEFAULT_TOPIC_SCORE,
            marketing: DEFAULT_TOPIC_SCORE,
            novelty: DEFAULT_TOPIC_SCORE,
        });
    });
});

// ---------------------------------------------------------------------------
// loadConfig — file-level behaviour
// ---------------------------------------------------------------------------

suite('discussionBot config — loadConfig', () => {
    let root: string;

    setup(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-bot-load-'));
        fs.mkdirSync(path.join(root, '.github'), { recursive: true });
    });

    teardown(() => {
        removeTempDir(root);
    });

    test('reads and validates the repository file', () => {
        fs.writeFileSync(
            path.join(root, CONFIG_RELATIVE_PATH),
            'version: 1\nenabled: true\nsources:\n  - README.md\n  - docs/user-guide.md\n',
            'utf8',
        );
        const config = loadConfig(root);
        assert.strictEqual(config.enabled, true);
        assert.deepStrictEqual(config.sources, ['README.md', 'docs/user-guide.md']);
    });

    test('prefixes validation errors with the file path', () => {
        fs.writeFileSync(path.join(root, CONFIG_RELATIVE_PATH), 'publishing: "General"\n', 'utf8');
        try {
            loadConfig(root);
            assert.fail('expected a ConfigError');
        } catch (error) {
            assert.ok(error instanceof ConfigError);
            assert.ok(
                error.message.includes(CONFIG_RELATIVE_PATH),
                `message "${error.message}" should name the config file`,
            );
            assert.strictEqual(error.configPath, 'publishing.category');
        }
    });

    test('an unreadable file is an error, not a silent disable', () => {
        // A directory where the config should be: present, but not readable.
        fs.mkdirSync(path.join(root, CONFIG_RELATIVE_PATH), { recursive: true });
        expectConfigError(() => loadConfig(root), CONFIG_RELATIVE_PATH, CONFIG_RELATIVE_PATH);
    });
});

// ---------------------------------------------------------------------------
// assertEnabled — the guard every CLI calls first
// ---------------------------------------------------------------------------

suite('discussionBot config — assertEnabled', () => {
    test('throws a BotDisabledError when the repository has opted out', () => {
        assert.throws(
            () => assertEnabled(buildDefaultConfig(false)),
            (error: unknown) => {
                assert.ok(error instanceof BotDisabledError);
                assert.ok(error.message.includes('.github/discussion-bot.yml'));
                assert.ok(error.message.includes('Nothing to do'));
                return true;
            },
        );
    });

    test('is silent when the repository is enabled', () => {
        assert.doesNotThrow(() => assertEnabled(buildDefaultConfig(true)));
    });
});

// ---------------------------------------------------------------------------
// The committed configuration
// ---------------------------------------------------------------------------

suite('discussionBot config — the committed .github/discussion-bot.yml', () => {
    const config = loadConfig(REPO_ROOT);

    test('opts this repository in with the roadmap defaults', () => {
        assert.strictEqual(config.enabled, true);
        assert.strictEqual(config.version, 1);
        assert.strictEqual(config.approval.mode, 'pull-request');
        assert.strictEqual(config.publishing.requireE2ETest, true);
        assert.strictEqual(config.tracking.file, 'discussion-registry.json');
        assert.strictEqual(config.screenshots.enabled, true);
        assert.ok(config.sources.includes('README.md'));
        assert.ok(config.sources.includes('docs/user-guide.md'));
        assert.ok(config.sources.includes('CHANGELOG.md'));
    });

    test('carries a seeded, problem-driven catalog', () => {
        assert.ok(
            config.topics.catalog.length >= 12,
            `expected at least 12 catalog entries, found ${config.topics.catalog.length}`,
        );

        const ids = new Set(config.topics.catalog.map((topic) => topic.topicId));
        assert.strictEqual(ids.size, config.topics.catalog.length, 'topicIds must be unique');

        for (const topic of config.topics.catalog) {
            assert.ok(topic.title.endsWith('?'), `${topic.topicId}: the title must be a question`);
            assert.ok(topic.problem.length > 0, `${topic.topicId}: needs a problem statement`);
            assert.ok(topic.alternative.length > 0, `${topic.topicId}: needs an alternative`);
            assert.ok(topic.painPoints.length > 0, `${topic.topicId}: needs pain points`);
            assert.ok(topic.capabilities.length > 0, `${topic.topicId}: needs capabilities`);
            assert.ok(topic.outcomes.length > 0, `${topic.topicId}: needs outcomes`);
            assert.ok(topic.scenario.length > 0, `${topic.topicId}: must name an E2E scenario`);
            for (const score of Object.values(topic.scores)) {
                assert.ok(score >= 0 && score <= 10, `${topic.topicId}: score ${score} out of 0..10`);
            }
        }
    });

    test('weights sum to 1 so a score reads out of 10', () => {
        const sum = Object.values(config.topics.weights).reduce((total, weight) => total + weight, 0);
        assert.ok(Math.abs(sum - 1) < 1e-9, `weights sum to ${sum}, expected 1`);
    });
});
