/**
 * scripts/e2e/support/scratchRepo.ts
 *
 * A throw-away repository the scenarios run against: real documentation, a real
 * config, real scenario specs, a real `git init` and a real bare remote to push to.
 *
 * Two properties matter more than anything else here:
 *
 * 1. **Nothing is ChatWizard-specific.** The fixture is a fictional product with two
 *    features, so the suite proves the engine's "only `.github/discussion-bot.yml`
 *    is per-repository" claim instead of restating it.
 * 2. **Every article field is long enough to clear `E_LENGTH`.** The validator's
 *    400-word floor is a content rule (a thin catalog entry makes a thin article),
 *    so the fixture's bullets are prose, not labels.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Registry } from '../../../src/discussionBot/types';
import { git, gitOk, makePng } from './harness';
import type { CommandResult } from './harness';

/** `owner/repo` the fixture pretends to be. */
export const FIXTURE_REPOSITORY = 'veverke/widgetworks';

/** One catalog entry the fixture writes. */
export interface FixtureTopic {
    topicId: string;
    title: string;
    feature: 'widget-sync' | 'widget-reports';
    useCase: string;
    scenario: string;
    scores: { seo: number; marketing: number; novelty: number; userValue: number };
    /** Drop two bullets from every list — enough to fail `E_LENGTH`. */
    thin?: boolean;
}

/**
 * The catalog, in the order the fixture writes it.
 *
 * Scored so the ranking is unambiguous: `widget-sync-offline` is first, and after it
 * is published `widget-sync-conflicts` takes over. `widget-sync-backlog` and
 * `widget-report-backlog` exist to stay *unpublished* — they are what the analytics
 * learning step nudges.
 */
export const FIXTURE_TOPICS: readonly FixtureTopic[] = [
    {
        topicId: 'widget-sync-offline',
        title: 'How do you keep working when the sync server is offline?',
        feature: 'widget-sync',
        useCase: 'offline-work',
        scenario: 'widget-sync-offline',
        scores: { seo: 9, marketing: 9, novelty: 8, userValue: 10 },
    },
    {
        topicId: 'widget-sync-conflicts',
        title: 'How do you resolve two people editing the same widget?',
        feature: 'widget-sync',
        useCase: 'conflict-resolution',
        scenario: 'widget-sync-conflicts',
        scores: { seo: 8, marketing: 7, novelty: 7, userValue: 9 },
    },
    {
        topicId: 'widget-sync-backlog',
        title: 'How do you find the widgets nobody has touched in a year?',
        feature: 'widget-sync',
        useCase: 'backlog-triage',
        scenario: 'widget-sync-backlog',
        scores: { seo: 6, marketing: 6, novelty: 6, userValue: 6 },
    },
    {
        topicId: 'widget-report-export',
        title: 'How do you get a report out of the tool and into a slide deck?',
        feature: 'widget-reports',
        useCase: 'reporting',
        scenario: 'widget-report-export',
        scores: { seo: 7, marketing: 7, novelty: 7, userValue: 7 },
    },
    {
        topicId: 'widget-report-share',
        title: 'How do you share a report without exporting your whole account?',
        feature: 'widget-reports',
        useCase: 'sharing',
        scenario: 'widget-report-share',
        scores: { seo: 6, marketing: 6, novelty: 6, userValue: 7 },
    },
    {
        topicId: 'widget-report-backlog',
        title: 'How do you spot a report nobody has opened in months?',
        feature: 'widget-reports',
        useCase: 'report-hygiene',
        scenario: 'widget-report-backlog',
        scores: { seo: 5, marketing: 5, novelty: 6, userValue: 6 },
    },
    {
        // No spec on disk: the gate must block this one, and discovery must rank it
        // last with the `-250` missing-scenario penalty.
        topicId: 'widget-undemonstrable',
        title: 'How do you archive a widget without losing its history?',
        feature: 'widget-sync',
        useCase: 'archiving',
        scenario: 'widget-archiving',
        scores: { seo: 9, marketing: 9, novelty: 9, userValue: 9 },
    },
];

/** The scenario ids that do have a spec on disk. */
export function demonstrableScenarios(): string[] {
    return FIXTURE_TOPICS
        .map((topic) => topic.scenario)
        .filter((scenario) => scenario !== 'widget-archiving');
}

// ── The documents ────────────────────────────────────────────────────────────

/** The primary document: one `##` section per feature, verb-first bullets inside. */
const USER_GUIDE = `# WidgetWorks user guide

WidgetWorks keeps a workshop's widgets in sync between the people who build them.

## Widget Sync

Sync sends every accepted change to the other members of a workshop, and applies the
changes they send back. It works offline, resolving conflicts when the connection
returns.

- Find widgets that changed while you were offline
- Compare two versions of the same widget side by side
- Recover a widget whose last change was rejected
- Track which member has the newest copy of a widget

## Widget Reports

Reports summarise a workshop: how many widgets exist, how often they change, and which
ones nobody has touched for a season.

- Export a report as a slide deck or a spreadsheet
- Share a single report with somebody outside the workshop
- Track which reports are opened and which are forgotten
- Compare this season's report with the one before it

## Known Limitations

WidgetWorks does not sync attachments larger than 25 MB.
`;

/** The changelog: `### <area> — <what changed>` blocks, as the analyzer expects. */
const CHANGELOG = `# Changelog

## [Unreleased]

### Widget Sync — offline queue survives a restart

The queue of changes made while the server was unreachable is written to disk, so a
crash no longer loses an afternoon of work.

### Widget Reports — a report can be shared by link

Sharing a report no longer requires exporting the whole account.
`;

/** The config, parameterised by what a scenario wants to change. */
function renderConfig(options: {
    enabled: boolean;
    requireE2ETest: boolean;
    sources: string[];
    thin?: boolean;
}): string {
    const sources = options.sources.map((source) => `  - ${source}`).join('\n');
    const topics = options.thin === true
        ? FIXTURE_TOPICS.map((topic): FixtureTopic => ({ ...topic, thin: true }))
        : FIXTURE_TOPICS;
    return `# .github/discussion-bot.yml — the fixture's only configuration file.
version: 1
enabled: ${options.enabled ? 'true' : 'false'}

sources:
${sources}

schedule:
  cron: "0 10 * * 1"

approval:
  mode: pull-request

publishing:
  category: General
  requireE2ETest: ${options.requireE2ETest ? 'true' : 'false'}
  defaultBranch: main

screenshots:
  enabled: true
  viewport:
    width: 1600
    height: 1000

tracking:
  file: discussion-registry.json

topics:
  strategy: prioritize-unpublished
  weights:
    seo: 0.35
    userValue: 0.3
    marketing: 0.2
    novelty: 0.15

  catalog:
${renderCatalog(topics)}
`;
}

/** Four (or, for a deliberately thin entry, one) rich bullets per list. */
function bullets(topic: FixtureTopic, kind: 'pain' | 'capability' | 'outcome'): string {
    const count = topic.thin === true ? 1 : kind === 'outcome' ? 3 : 4;
    const lines: string[] = [];
    for (let index = 1; index <= count; index++) {
        const subject = kind === 'pain'
            ? `The ${topic.useCase.replace(/-/g, ' ')} workflow breaks at step ${index} because`
                + ' the tool never records what the previous step decided, so the next person'
                + ' to open the widget has to reconstruct the reasoning from scratch'
            : kind === 'capability'
                ? `WidgetWorks keeps a durable record of every ${topic.useCase.replace(/-/g, ' ')}`
                    + ` step ${index}, so the state of a widget can be read back instead of being`
                    + ' guessed at, and the record travels with the widget when it moves'
                : `Answering the ${topic.useCase.replace(/-/g, ' ')} question for step ${index}`
                    + ' takes seconds instead of an afternoon of reading old conversations';
        lines.push(`        - ${subject}.`);
    }
    return lines.join('\n');
}

/** The catalog half of the config. */
function renderCatalog(topics: readonly FixtureTopic[]): string {
    return topics.map((topic) => {
        // A thin entry is one whose author filled the shape in and stopped: a single
        // sentence per field. That is what `E_LENGTH` exists to refuse.
        const problem = topic.thin === true
            ? '        Nobody wrote down why the widget looks the way it does.'
            : `        A workshop runs on decisions that were made in a conversation nobody wrote down,
        and the widget that resulted is the only evidence left of them. By the time
        somebody needs to change it, the ${topic.useCase.replace(/-/g, ' ')} context that
        justified the design is gone.`;
        const alternative = topic.thin === true
            ? '        Ask around.'
            : `        Read the changelog, ask around, or copy the widget under a new name and hope the
        old one can be deleted later without anybody noticing what depended on it.`;

        return `    - topicId: ${topic.topicId}
      title: "${topic.title}"
      feature: ${topic.feature}
      useCase: ${topic.useCase}
      problem: >
${problem}
      alternative: >
${alternative}
      painPoints:
${bullets(topic, 'pain')}
      capabilities:
${bullets(topic, 'capability')}
      outcomes:
${bullets(topic, 'outcome')}
      scores: { seo: ${topic.scores.seo}, marketing: ${topic.scores.marketing}, novelty: ${topic.scores.novelty}, userValue: ${topic.scores.userValue} }
      scenario: ${topic.scenario}`;
    }).join('\n\n');
}

// ── The repository ───────────────────────────────────────────────────────────

/** Everything a scenario needs to drive, inspect and clean up one fixture. */
export interface ScratchRepo {
    /** Absolute path of the working tree. */
    dir: string;
    /** Absolute path of the bare remote the bot pushes to. */
    remote: string;
    configFile: string;
    registryFile: string;
    git(args: readonly string[]): CommandResult;
    gitOk(args: readonly string[]): string;
    write(relative: string, contents: string | Buffer): void;
    read(relative: string): string;
    readRegistry(): Registry;
    /** Writes a real PNG into the working tree (a stand-in for a captured frame). */
    writePng(relative: string): string;
    /** Adds a scenario spec: the `.ts` the analyzer reads and the `.js` the gate runs. */
    addSpec(scenarioId: string): void;
    removeSpec(scenarioId: string): void;
    /** Rewrites `enabled:` — the documented kill switch. */
    setEnabled(enabled: boolean): void;
    /** Replaces the whole config file with a scenario's own text. */
    writeConfig(text: string): void;
    /** The config this fixture would write, before any scenario edits it. */
    configText(options?: {
        enabled?: boolean;
        requireE2ETest?: boolean;
        sources?: string[];
        thin?: boolean;
    }): string;
    commitAll(message: string): void;
    /** Removes the whole temporary tree, remote included. */
    cleanup(): void;
}

/** Where a scenario spec has to sit for `scenarioGate` to find it. */
const SPEC_DIR = path.join('test', 'e2e', 'discussion');
const COMPILED_DIR = path.join('out', 'test', 'e2e', 'discussion');

/**
 * Creates the fixture: files, `git init -b main`, one commit, and a bare remote with
 * that commit pushed, because the PR step pushes for real.
 */
export function createScratchRepo(options: { enabled?: boolean } = {}): ScratchRepo {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-e2e-'));
    const dir = path.join(root, 'work');
    const remote = path.join(root, 'remote.git');
    const configFile = path.join(dir, '.github', 'discussion-bot.yml');
    const registryFile = path.join(dir, 'discussion-registry.json');

    const write = (relative: string, contents: string | Buffer): void => {
        const target = path.join(dir, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, contents);
    };

    const repo: ScratchRepo = {
        dir,
        remote,
        configFile,
        registryFile,
        git: (args) => git(dir, args),
        gitOk: (args) => gitOk(dir, args),
        write,
        read: (relative) => fs.readFileSync(path.join(dir, relative), 'utf8'),
        readRegistry: () => JSON.parse(
            fs.readFileSync(registryFile, 'utf8'),
        ) as Registry,
        writePng: (relative) => {
            const target = path.join(dir, relative);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, makePng());
            return target;
        },
        addSpec: (scenarioId) => {
            write(path.join(SPEC_DIR, `${scenarioId}.test.ts`),
                `// The fixture's spec for "${scenarioId}".\n`
                + `// Only its existence matters here: this suite never boots VS Code.\n`
                + `export {};\n`);
            write(path.join(COMPILED_DIR, `${scenarioId}.test.js`), '// compiled stub\n');
        },
        removeSpec: (scenarioId) => {
            fs.rmSync(path.join(dir, SPEC_DIR, `${scenarioId}.test.ts`), { force: true });
            fs.rmSync(path.join(dir, COMPILED_DIR, `${scenarioId}.test.js`), { force: true });
        },
        setEnabled: (enabled) => {
            const text = fs.readFileSync(configFile, 'utf8')
                .replace(/^enabled: (true|false)$/m, `enabled: ${enabled ? 'true' : 'false'}`);
            fs.writeFileSync(configFile, text, 'utf8');
        },
        writeConfig: (text) => write(path.join('.github', 'discussion-bot.yml'), text),
        configText: (config = {}) => renderConfig({
            enabled: config.enabled ?? options.enabled ?? true,
            requireE2ETest: config.requireE2ETest ?? true,
            sources: config.sources ?? ['docs/user-guide.md', 'CHANGELOG.md'],
            ...(config.thin === undefined ? {} : { thin: config.thin }),
        }),
        commitAll: (message) => {
            repo.gitOk(['add', '--all']);
            repo.gitOk(['commit', '--no-verify', '-m', message]);
        },
        cleanup: () => { fs.rmSync(root, { recursive: true, force: true }); },
    };

    fs.mkdirSync(dir, { recursive: true });
    write('docs/user-guide.md', USER_GUIDE);
    write('CHANGELOG.md', CHANGELOG);
    // `out/` is build output on both sides: the real repository ignores it, so the
    // fixture does too — otherwise the bot's own "never sweep up a dirty tree" guard
    // would refuse every run that captured a screenshot.
    write('.gitignore', 'out/\nnode_modules/\n*.vsix\n');
    write(path.join('.github', 'discussion-bot.yml'), repo.configText());
    for (const scenario of demonstrableScenarios()) { repo.addSpec(scenario); }

    repo.gitOk(['init', '-b', 'main']);
    repo.gitOk(['config', 'user.name', 'WidgetWorks Bot']);
    repo.gitOk(['config', 'user.email', 'bot@widgetworks.example']);
    // Line endings are a property of the fixture: without this a Windows checkout
    // would rewrite every file and the "dirty tree" scenario would fire at random.
    repo.gitOk(['config', 'core.autocrlf', 'false']);
    repo.gitOk(['config', 'core.safecrlf', 'false']);
    repo.gitOk(['init', '--bare', remote]);
    repo.gitOk(['remote', 'add', 'origin', remote]);
    repo.commitAll('chore: the fixture');
    repo.gitOk(['push', '-u', 'origin', 'main']);

    return repo;
}
