// src/discussionBot/config.ts
//
// Loader and validator for `.github/discussion-bot.yml` — the only
// per-repository file in the whole pipeline.
//
// Two rules drive the design:
//
// 1. A repository that has not opted in must be a *no-op*, not a crash, so a
//    missing config file yields `{ enabled: false }`.
// 2. A config that *is* present must fail loudly and precisely, naming the
//    dotted path of the offending field — a silent default is how a typo in
//    `publishing.category` becomes a mystery 403 in the publish job.
//
// Pure apart from `loadConfig`, which reads exactly one file.

import * as fs from 'fs';
import * as path from 'path';
import { load as parseYaml } from 'js-yaml';
import { DEFAULT_REGISTRY_FILE } from './registry';
import type {
    DiscussionBotConfig,
    TopicCatalogEntry,
    TopicScores,
    TopicWeights,
} from './types';

/** Repository-relative location of the configuration file. */
export const CONFIG_RELATIVE_PATH = '.github/discussion-bot.yml';

/**
 * Scoring weights. They sum to 1 so a topic's total can be read as "out of 10",
 * and they live in config (`topics.weights`) so a policy change is a reviewable
 * diff rather than a code change.
 */
export const DEFAULT_TOPIC_WEIGHTS: TopicWeights = {
    seo: 0.35,
    userValue: 0.3,
    marketing: 0.2,
    novelty: 0.15,
};

/** Default documentation sources, used when `sources` is omitted. */
export const DEFAULT_SOURCES: readonly string[] = ['README.md'];

/** Default discovery cron: Mondays at 10:00 UTC. */
export const DEFAULT_SCHEDULE_CRON = '0 10 * * 1';

/** Default Discussion category. */
export const DEFAULT_CATEGORY = 'General';

/** Default branch the published image URLs resolve against. */
export const DEFAULT_BRANCH = 'main';

/** Default capture geometry — the same size the Linux gate asks Xvfb for. */
export const DEFAULT_VIEWPORT = { width: 1600, height: 1000 } as const;

/** Score assumed for a catalog entry that does not rate a metric itself. */
export const DEFAULT_TOPIC_SCORE = 5;

/** The only strategy v1 implements, per the roadmap. */
export const TOPIC_STRATEGIES = ['prioritize-unpublished'] as const;

/** The two approval modes; `none` is a documented escape hatch. */
export const APPROVAL_MODES = ['pull-request', 'none'] as const;

/** Path placeholder used in messages about the document as a whole. */
const ROOT_PATH = '(root)';

/** Scores and weights are both bounded; scores out of 10, weights as fractions. */
const SCORE_RANGE = { min: 0, max: 10 } as const;
const WEIGHT_RANGE = { min: 0, max: 1 } as const;

/**
 * A configuration problem, always carrying the dotted path of the offending
 * field (`publishing.category`) and the value that failed.
 */
export class ConfigError extends Error {
    constructor(
        message: string,
        /** Dotted path of the offending field, or `(root)` for the document. */
        readonly configPath: string,
        /** The value that failed validation, when there is one. */
        readonly value?: unknown,
    ) {
        super(message);
        this.name = 'ConfigError';
    }
}

/**
 * Thrown by `assertEnabled` when the repository has opted out.
 *
 * Every CLI catches this and exits `0`: an opted-out repository is a normal
 * outcome, not a failure.
 */
export class BotDisabledError extends Error {
    constructor(
        message = 'GitHub Discussions automation is disabled: '
            + '.github/discussion-bot.yml is missing or has "enabled: false". Nothing to do.',
    ) {
        super(message);
        this.name = 'BotDisabledError';
    }
}

// ── Validation helpers ───────────────────────────────────────────────────────

function joinPath(parentPath: string, key: string): string {
    return parentPath ? `${parentPath}.${key}` : key;
}

function isMapping(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Human description of a value, for the "found …" half of an error message. */
function describeValue(value: unknown): string {
    if (value === undefined) { return 'nothing'; }
    if (value === null) { return 'null'; }
    if (Array.isArray(value)) { return 'a list'; }
    if (typeof value === 'object') { return 'a mapping'; }
    return JSON.stringify(value);
}

function fail(configPath: string, detail: string, value?: unknown): never {
    throw new ConfigError(`${configPath}: ${detail} (found ${describeValue(value)})`, configPath, value);
}

/**
 * Reads a nested section, tolerating an absent section but never a wrong type.
 *
 * `firstField` is the path reported when the section itself is malformed — so
 * `publishing: "General"` blames `publishing.category`, which is the field the
 * reader was actually after.
 */
function readMapping(
    values: Record<string, unknown>,
    parentPath: string,
    key: string,
    firstField: string,
): Record<string, unknown> {
    const dotted = joinPath(parentPath, key);
    const value = values[key];
    if (value === undefined) { return {}; }
    if (!isMapping(value)) {
        return fail(joinPath(dotted, firstField), `expected "${dotted}" to be a mapping`, value);
    }
    return value;
}

function readString(
    values: Record<string, unknown>,
    parentPath: string,
    key: string,
    fallback?: string,
): string {
    const dotted = joinPath(parentPath, key);
    const value = values[key];
    if (value === undefined) {
        if (fallback === undefined) { return fail(dotted, 'is required', value); }
        return fallback;
    }
    if (typeof value !== 'string' || value.trim() === '') {
        return fail(dotted, 'expected a non-empty string', value);
    }
    return value.trim();
}

function readBoolean(
    values: Record<string, unknown>,
    parentPath: string,
    key: string,
    fallback: boolean,
): boolean {
    const dotted = joinPath(parentPath, key);
    const value = values[key];
    if (value === undefined) { return fallback; }
    if (typeof value !== 'boolean') {
        return fail(dotted, 'expected true or false', value);
    }
    return value;
}

interface NumberRange {
    min?: number;
    max?: number;
    integer?: boolean;
}

function readNumber(
    values: Record<string, unknown>,
    parentPath: string,
    key: string,
    fallback: number,
    range: NumberRange = {},
): number {
    const dotted = joinPath(parentPath, key);
    const value = values[key];
    if (value === undefined) { return fallback; }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return fail(dotted, 'expected a number', value);
    }
    if (range.integer && !Number.isInteger(value)) {
        return fail(dotted, 'expected a whole number', value);
    }
    if (range.min !== undefined && value < range.min) {
        return fail(dotted, `expected a number of at least ${range.min}`, value);
    }
    if (range.max !== undefined && value > range.max) {
        return fail(dotted, `expected a number of at most ${range.max}`, value);
    }
    return value;
}

function readStringList(
    values: Record<string, unknown>,
    parentPath: string,
    key: string,
    fallback: readonly string[],
): string[] {
    const dotted = joinPath(parentPath, key);
    const value = values[key];
    if (value === undefined) { return [...fallback]; }
    if (!Array.isArray(value)) {
        return fail(dotted, 'expected a list of strings', value);
    }
    return value.map((entry, index) => {
        if (typeof entry !== 'string' || entry.trim() === '') {
            return fail(`${dotted}[${index}]`, 'expected a non-empty string', entry);
        }
        return entry.trim();
    });
}

function readObjectList(
    values: Record<string, unknown>,
    parentPath: string,
    key: string,
): unknown[] {
    const dotted = joinPath(parentPath, key);
    const value = values[key];
    if (value === undefined) { return []; }
    if (!Array.isArray(value)) {
        return fail(dotted, 'expected a list', value);
    }
    return value;
}

function readEnum<T extends string>(
    values: Record<string, unknown>,
    parentPath: string,
    key: string,
    allowed: readonly T[],
    fallback: T,
): T {
    const dotted = joinPath(parentPath, key);
    const value = values[key];
    if (value === undefined) { return fallback; }
    if (typeof value !== 'string' || !allowed.includes(value as T)) {
        return fail(dotted, `expected one of: ${allowed.join(', ')}`, value);
    }
    return value as T;
}

// ── Document-level parsing ───────────────────────────────────────────────────

/**
 * Parses and validates configuration text.
 *
 * Pure: the same text always produces the same config, so it is the function
 * every unit test drives. Defaults are applied per field; unknown keys are
 * ignored on purpose (a config written for a newer build stays loadable).
 *
 * @throws {ConfigError} naming the dotted path of the first invalid field.
 */
export function parseConfig(text: string): DiscussionBotConfig {
    let raw: unknown;
    try {
        raw = parseYaml(text);
    } catch (error) {
        throw new ConfigError(
            `${ROOT_PATH}: not valid YAML: ${(error as Error).message}`,
            ROOT_PATH,
        );
    }

    if (raw === null || raw === undefined) {
        throw new ConfigError(
            `${ROOT_PATH}: the file is empty; expected a YAML mapping`,
            ROOT_PATH,
            raw,
        );
    }
    if (!isMapping(raw)) {
        throw new ConfigError(
            `${ROOT_PATH}: expected a YAML mapping (found ${describeValue(raw)})`,
            ROOT_PATH,
            raw,
        );
    }

    const version = readNumber(raw, '', 'version', 1, { integer: true });
    if (version !== 1) {
        fail('version', 'only version 1 of the config schema is supported', version);
    }

    // Presence of the file *is* the opt-in, so an absent `enabled` key means
    // enabled; `loadConfig` is what returns a disabled config, for a missing file.
    const enabled = readBoolean(raw, '', 'enabled', true);
    const sources = readStringList(raw, '', 'sources', DEFAULT_SOURCES);

    const scheduleValues = readMapping(raw, '', 'schedule', 'cron');
    const cron = readString(scheduleValues, 'schedule', 'cron', DEFAULT_SCHEDULE_CRON);

    const approvalValues = readMapping(raw, '', 'approval', 'mode');
    const approvalMode = readEnum(approvalValues, 'approval', 'mode', APPROVAL_MODES, 'pull-request');

    const publishingValues = readMapping(raw, '', 'publishing', 'category');
    const category = readString(publishingValues, 'publishing', 'category', DEFAULT_CATEGORY);
    const requireE2ETest = readBoolean(publishingValues, 'publishing', 'requireE2ETest', true);
    const defaultBranch = readString(publishingValues, 'publishing', 'defaultBranch', DEFAULT_BRANCH);

    const screenshotValues = readMapping(raw, '', 'screenshots', 'enabled');
    const screenshotsEnabled = readBoolean(screenshotValues, 'screenshots', 'enabled', true);
    const viewportValues = readMapping(screenshotValues, 'screenshots', 'viewport', 'width');
    const viewport = {
        width: readNumber(viewportValues, 'screenshots.viewport', 'width', DEFAULT_VIEWPORT.width, {
            min: 1,
            integer: true,
        }),
        height: readNumber(viewportValues, 'screenshots.viewport', 'height', DEFAULT_VIEWPORT.height, {
            min: 1,
            integer: true,
        }),
    };

    const trackingValues = readMapping(raw, '', 'tracking', 'file');
    const registryFile = readString(trackingValues, 'tracking', 'file', DEFAULT_REGISTRY_FILE);

    return {
        version: 1,
        enabled,
        sources,
        schedule: { cron },
        topics: parseTopics(raw),
        approval: { mode: approvalMode },
        publishing: { category, requireE2ETest, defaultBranch },
        screenshots: { enabled: screenshotsEnabled, viewport },
        tracking: { file: registryFile },
    };
}

/** `topics` section: strategy, weights and the curated catalog. */
function parseTopics(raw: Record<string, unknown>): DiscussionBotConfig['topics'] {
    const path = 'topics';
    const values = readMapping(raw, '', path, 'strategy');
    const strategy = readEnum(values, path, 'strategy', TOPIC_STRATEGIES, 'prioritize-unpublished');

    const weightsValues = readMapping(values, path, 'weights', 'seo');
    const weightsPath = joinPath(path, 'weights');
    const weights: TopicWeights = {
        seo: readNumber(weightsValues, weightsPath, 'seo', DEFAULT_TOPIC_WEIGHTS.seo, WEIGHT_RANGE),
        userValue: readNumber(weightsValues, weightsPath, 'userValue', DEFAULT_TOPIC_WEIGHTS.userValue, WEIGHT_RANGE),
        marketing: readNumber(weightsValues, weightsPath, 'marketing', DEFAULT_TOPIC_WEIGHTS.marketing, WEIGHT_RANGE),
        novelty: readNumber(weightsValues, weightsPath, 'novelty', DEFAULT_TOPIC_WEIGHTS.novelty, WEIGHT_RANGE),
    };

    const seen = new Map<string, number>();
    const catalog = readObjectList(values, path, 'catalog').map((entry, index) => {
        const entryPath = `${path}.catalog[${index}]`;
        const parsed = parseCatalogEntry(entry, entryPath);
        const previous = seen.get(parsed.topicId);
        if (previous !== undefined) {
            fail(
                `${entryPath}.topicId`,
                `duplicate topicId "${parsed.topicId}" (already used by topics.catalog[${previous}])`,
                parsed.topicId,
            );
        }
        seen.set(parsed.topicId, index);
        return parsed;
    });

    return { strategy, weights, catalog };
}

/**
 * One catalog entry.
 *
 * The free-text fields default to empty strings/arrays and the scores to
 * `DEFAULT_TOPIC_SCORE`: a half-written entry must still load, and the Phase 4
 * validator — not this loader — is what refuses to publish placeholders.
 */
function parseCatalogEntry(value: unknown, entryPath: string): TopicCatalogEntry {
    if (!isMapping(value)) {
        return fail(entryPath, 'expected a catalog entry mapping', value);
    }

    const scoreValues = readMapping(value, entryPath, 'scores', 'seo');
    const scorePath = joinPath(entryPath, 'scores');
    const scores: TopicScores = {
        seo: readNumber(scoreValues, scorePath, 'seo', DEFAULT_TOPIC_SCORE, SCORE_RANGE),
        userValue: readNumber(scoreValues, scorePath, 'userValue', DEFAULT_TOPIC_SCORE, SCORE_RANGE),
        marketing: readNumber(scoreValues, scorePath, 'marketing', DEFAULT_TOPIC_SCORE, SCORE_RANGE),
        novelty: readNumber(scoreValues, scorePath, 'novelty', DEFAULT_TOPIC_SCORE, SCORE_RANGE),
    };

    return {
        topicId: readString(value, entryPath, 'topicId'),
        title: readString(value, entryPath, 'title'),
        feature: readString(value, entryPath, 'feature'),
        useCase: readString(value, entryPath, 'useCase'),
        problem: readString(value, entryPath, 'problem', ''),
        alternative: readString(value, entryPath, 'alternative', ''),
        painPoints: readStringList(value, entryPath, 'painPoints', []),
        capabilities: readStringList(value, entryPath, 'capabilities', []),
        outcomes: readStringList(value, entryPath, 'outcomes', []),
        scores,
        scenario: readString(value, entryPath, 'scenario'),
    };
}

// ── Loading ──────────────────────────────────────────────────────────────────

/** Absolute path of the configuration file for a repository root. */
export function resolveConfigPath(rootDir: string): string {
    return path.join(rootDir, CONFIG_RELATIVE_PATH);
}

/**
 * A configuration with every default applied.
 *
 * Built fresh on each call so a caller mutating one config can never leak into
 * the next (`sources` and `catalog` are arrays).
 */
export function buildDefaultConfig(enabled: boolean): DiscussionBotConfig {
    return {
        version: 1,
        enabled,
        sources: [...DEFAULT_SOURCES],
        schedule: { cron: DEFAULT_SCHEDULE_CRON },
        topics: {
            strategy: 'prioritize-unpublished',
            weights: { ...DEFAULT_TOPIC_WEIGHTS },
            catalog: [],
        },
        approval: { mode: 'pull-request' },
        publishing: { category: DEFAULT_CATEGORY, requireE2ETest: true, defaultBranch: DEFAULT_BRANCH },
        screenshots: { enabled: true, viewport: { ...DEFAULT_VIEWPORT } },
        tracking: { file: DEFAULT_REGISTRY_FILE },
    };
}

/**
 * Reads and validates `<rootDir>/.github/discussion-bot.yml`.
 *
 * A missing file is **not** an error: a repository that has not opted in gets
 * `{ enabled: false }` so every CLI becomes a no-op instead of a red build. Any
 * other read failure, and any validation failure, throws — and the message is
 * prefixed with the file path, because a dotted path alone does not tell you
 * which repository the config came from.
 */
export function loadConfig(rootDir: string): DiscussionBotConfig {
    const configPath = resolveConfigPath(rootDir);

    let text: string;
    try {
        text = fs.readFileSync(configPath, 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return buildDefaultConfig(false);
        }
        throw new ConfigError(
            `${CONFIG_RELATIVE_PATH}: cannot be read: ${(error as Error).message}`,
            CONFIG_RELATIVE_PATH,
        );
    }

    try {
        return parseConfig(text);
    } catch (error) {
        if (error instanceof ConfigError) {
            throw new ConfigError(
                `${CONFIG_RELATIVE_PATH}: ${error.message}`,
                error.configPath,
                error.value,
            );
        }
        throw error;
    }
}

/**
 * Guard every CLI calls before doing any work.
 *
 * @throws {BotDisabledError} when `enabled` is false, so the CLI can exit `0`
 *         with a clear message rather than pretending something happened.
 */
export function assertEnabled(config: DiscussionBotConfig): void {
    if (!config.enabled) {
        throw new BotDisabledError();
    }
}
