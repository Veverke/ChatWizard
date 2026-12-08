/**
 * test/unit/discussionBot.catalog.test.ts
 *
 * Phase 8 — the catalog, the scenario specs and the documentation must agree.
 *
 * Phase 8's first task ("populate the catalog with one topic per publishable
 * feature family, every entry naming a scenario that exists") is a *content*
 * invariant, not a code one, so nothing else in the suite would notice it breaking:
 * a catalog entry that names a scenario nobody wrote still ranks, is filtered out of
 * selection and quietly never publishes — a topic that silently never ships. This
 * suite makes that impossible:
 *
 *   1. every `scenario` in `.github/discussion-bot.yml` has a spec on disk;
 *   2. every spec is named after the scenario it demonstrates, and its mocha suite
 *      is the exact `--grep` target the gate builds (`discussion:<id>`) — a rename
 *      that leaves one of the two behind would make the gate run *nothing* and call
 *      it a failure;
 *   3. no spec is an orphan (a scenario nobody publishes is dead weight);
 *   4. every `feature` in the catalog exists in the documentation the analyzer
 *      reads, so an article cannot be generated from a heading that was renamed;
 *   5. every feature family the work plan names is covered by at least one topic.
 *
 * It reads the **real** repository files rather than fixtures on purpose: the thing
 * being guarded is the repository's own configuration.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { assertEnabled, loadConfig } from '../../src/discussionBot/config';
import { analyzeSources, readSources } from '../../src/discussionBot/docAnalyzer';
import {
    SCENARIO_SPEC_DIR,
    defaultTestName,
    missingScenarioStatuses,
} from '../../src/discussionBot/scenarioGate';
import { repositoryRoot } from '../helpers/repoRoot';
import type { DiscussionBotConfig } from '../../src/discussionBot/types';

// ---------------------------------------------------------------------------
// The repository under test
// ---------------------------------------------------------------------------

const ROOT = repositoryRoot();

/** The configuration every assertion below is about. */
const config: DiscussionBotConfig = loadConfig(ROOT);

/** Absolute path of the scenario folder. */
const SPEC_DIR = path.join(ROOT, ...SCENARIO_SPEC_DIR.split('/'));

/** Spec files under the scenario folder, excluding the `support/` helpers. */
function scenarioSpecFiles(): string[] {
    return fs.readdirSync(SPEC_DIR)
        .filter((name) => name.endsWith('.test.ts'))
        .sort();
}

/** The `suite('…')` name of a spec, as mocha sees it. */
function suiteName(file: string): string | undefined {
    const match = /^\s*suite\(\s*'([^']+)'/m.exec(fs.readFileSync(path.join(SPEC_DIR, file), 'utf8'));
    return match === null ? undefined : match[1];
}

// ---------------------------------------------------------------------------
// The families the work plan names
// ---------------------------------------------------------------------------

/**
 * Each work-plan family mapped to the inventory ids that satisfy it.
 *
 * The plan names families the way a reader thinks ("code-blocks", "mcp-server");
 * the analyzer names them the way the product's headings do
 * (`code-blocks-panel`, `mcp-server-ai-integrations`). One has no heading of its
 * own — the plan's `workspace-linking` ships under *Workspace management* — so the
 * mapping is spelled out here rather than guessed at test time.
 */
const FEATURE_FAMILIES: Readonly<Record<string, readonly string[]>> = {
    search: ['search', 'semantic-search', 'full-text-search'],
    'knowledge-base': ['knowledge-base'],
    'prompt-library': ['prompt-library'],
    'code-blocks': ['code-blocks-panel', 'code-blocks'],
    analytics: ['analytics-monitoring', 'analytics', 'model-usage'],
    'mcp-server': ['mcp-server-ai-integrations', 'mcp-server'],
    export: ['export-sharing', 'export'],
    timeline: ['timeline'],
    'session-lifecycle': ['session-lifecycle-management'],
    'workspace-linking': ['workspace-management', 'workspace-file-history'],
};

// ---------------------------------------------------------------------------
// The assertions
// ---------------------------------------------------------------------------

suite('discussionBot catalog', () => {
    test('the configuration is opted in and publishes into a named category', () => {
        assert.strictEqual(config.version, 1, 'the schema version is part of the contract');
        assertEnabled(config);
        assert.ok(config.publishing.category.trim() !== '', 'publishing.category must name a category');
        assert.ok(
            config.publishing.requireE2ETest,
            'a feature that cannot be demonstrated must not be published',
        );
    });

    test('every catalog entry names a scenario whose spec exists', () => {
        const catalog = config.topics.catalog;
        assert.ok(catalog.length > 0, 'the catalog must not be empty');

        for (const entry of catalog) {
            assert.ok(entry.scenario.trim() !== '', `${entry.topicId} must name a scenario`);
        }

        const missing = missingScenarioStatuses(ROOT, catalog.map((entry) => entry.scenario));
        assert.deepStrictEqual(
            missing,
            {},
            `every catalog scenario needs a spec under ${SCENARIO_SPEC_DIR}: `
                + `${Object.keys(missing).join(', ')} has none`,
        );
    });

    test('every spec is named after its scenario and greps as the gate expects', () => {
        const files = scenarioSpecFiles();
        assert.ok(files.length > 0, `no scenario specs under ${SCENARIO_SPEC_DIR}`);

        for (const file of files) {
            const scenarioId = file.replace(/\.test\.ts$/, '');
            const suite = suiteName(file);
            assert.ok(suite !== undefined, `${file} must declare a suite('…')`);
            assert.strictEqual(
                suite,
                defaultTestName(scenarioId),
                `${file}: the suite name is the gate's --grep target, so it must be `
                    + `"${defaultTestName(scenarioId)}"`,
            );
        }
    });

    test('no scenario spec is an orphan', () => {
        const used = new Set(config.topics.catalog.map((entry) => entry.scenario));
        const orphans = scenarioSpecFiles()
            .map((file) => file.replace(/\.test\.ts$/, ''))
            .filter((scenarioId) => !used.has(scenarioId));

        assert.deepStrictEqual(
            orphans,
            [],
            `these specs demonstrate a scenario no catalog entry references: ${orphans.join(', ')}`,
        );
    });

    test('every catalog feature exists in the documentation the analyzer reads', () => {
        const inventory = analyzeSources(readSources(ROOT, config.sources).files);
        const known = new Set(inventory.features.map((feature) => feature.id));

        for (const entry of config.topics.catalog) {
            assert.ok(
                known.has(entry.feature),
                `${entry.topicId} names the feature "${entry.feature}", which no source heading `
                    + 'produces — the article would be generated from an empty description',
            );
        }
    });

    test('every feature family in the work plan is covered by a topic', () => {
        const features = config.topics.catalog.map((entry) => entry.feature);

        for (const [family, featureIds] of Object.entries(FEATURE_FAMILIES)) {
            assert.ok(
                features.some((feature) => featureIds.includes(feature)),
                `the "${family}" family has no catalog entry (expected a topic on one of: `
                    + `${featureIds.join(', ')})`,
            );
        }
    });

    test('topic ids are unique', () => {
        const ids = config.topics.catalog.map((entry) => entry.topicId);
        assert.strictEqual(new Set(ids).size, ids.length, 'topicId is the registry key, so it must be unique');
    });
});
