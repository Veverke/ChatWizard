# Discussions automation

A short guide for contributors. The deep reference — every module, every exit code,
the scoring formula — is [`scripts/discussions/README.md`](../../scripts/discussions/README.md).

Chat Wizard announces itself on [GitHub Discussions](../../discussions) through a
pipeline that lives in this repository:

1. **Discovery** (weekly cron) ranks a curated catalog of *problem-driven* topics and
   records the ranking in [`discussion-registry.json`](../../discussion-registry.json).
2. **Generation** (manual) proves the chosen topic by running one real extension-host
   E2E scenario, photographs that scenario, and drafts an article from the product's own
   documentation. It opens **one pull request** and stops there.
3. **Publication** (on merge) turns the merged article into a Discussion and records it
   in the registry. Nothing is published from the generation step.
4. **Analytics** (weekly cron) records what each published Discussion did and nudges the
   next ranking. View counts are not collected — no GitHub API exposes them.

Everything the pipeline publishes lives in `content/discussions/`: one
`<date>-<topic>.md` next to a folder of the same stem holding its screenshots.

## The rules that are not negotiable

| Rule | Why |
|---|---|
| **A human merges; the merge is the approval.** | The PR *is* the review step. There is no auto-publish path. |
| **No green scenario, no article.** | A feature that cannot be demonstrated in a real window is not announced. `publishing.requireE2ETest` is `true`. |
| **Screenshots come from an executed scenario.** | Never mock-ups, never generated imagery. |
| **Zero cost by default.** | With no `DISCUSSION_BOT_LLM_*` variable set the run makes **no** outbound request — enforced by a metered transport, not by a promise. |
| **Sources are read-only.** | The pipeline never writes to `README.md`, `docs/**` or `CHANGELOG.md`. |

## What a contributor can do

**Propose a topic.** Add an entry to `topics.catalog` in
[`.github/discussion-bot.yml`](../../.github/discussion-bot.yml): a *problem* phrased as a
question, one use case per topic, never a feature name. Then write the scenario it names —
`test/e2e/discussion/<scenario>.test.ts` — because an entry whose spec is missing is
filtered out of selection and never publishes.

**Write a scenario.** Scenarios are ordinary `@vscode/test-electron` tests that drive the
real UI and call `capture('01-…')` while the UI is in the wanted state. They live outside
`.vscode-test.mjs` on purpose: they need a display and tens of seconds, so `npm test`
never runs one. Keep a scenario under 90 seconds, give its suite the name
`discussion:<scenario-id>` (that string is the gate's `--grep` target), write three
frames named `01-`, `02-`, `03-`, and say in a comment what the scenario cannot show.

`test/unit/discussionBot.catalog.test.ts` keeps the catalog, the specs and the
documentation in agreement: every catalog scenario needs a spec, every spec needs a
catalog entry, and every catalog `feature` must exist in the sources.

**Review a draft.** The PR body carries the topic's score breakdown, the E2E verdict, the
validator's rule list and the frames. Look at the frames: the gate cannot tell "no
results" from "no history", so the human review is what catches an empty screen.

## Running it locally

```powershell
npm ci --ignore-scripts
npm run build                                  # scenarios are compiled, not interpreted

npm run discussions:discover -- --dry-run      # rank the catalog, write nothing
npm run discussions:verify -- --scenario search-semantic-topic --verbose
npm run discussions:generate -- --topic recover-design-decisions --dry-run
```

`npm run discussions:verify` needs **no other VS Code instance** running: `vscode-test`
refuses to start while one is. The CI runner is Linux, where that constraint does not
exist.

## The three setup steps only a maintainer can do

1. **Enable Discussions** in the repository settings (Settings → General → Features →
   Discussions). No API can do it, and `createDiscussion` fails without it.
2. **Make sure `publishing.category` exists.** It is `General`, which ships with every
   repository that enables Discussions. A name the repository does not have fails the
   publish job with the real category names listed.
3. **Set the `DISCUSSION_BOT_TOKEN` secret** — a fine-grained personal access token with
   **Contents: read/write**, **Pull requests: read/write** and **Discussions: read/write**.
   `GITHUB_TOKEN` cannot create a Discussion. The token **expires**: when a publish job
   starts failing with 401/403, check its expiry date first.

## When a run is red, and when it is not

| Workflow | A red run means |
|---|---|
| `discussion-discovery` | A real defect (config, analyzer). It needs no secret and makes no GraphQL call. |
| `discussion-generate (non-failing)` | Only `exit 1` (credentials, crash) and `exit 2` (invalid draft) are red. `exit 3` (the gate blocked) and `exit 4` (nothing to publish) are **neutral** — an unready feature is a normal outcome. |
| `discussion-publish` | The merged article fails a structural rule, or the token is missing/expired. |
| `discussion-analytics` | The collection failed; the registry is a week stale. |

The engine itself lives in `src/discussionBot/**` and never ships: it is not imported by
`src/extension.ts`, so `dist/extension.js` and the VSIX are byte-identical with and
without it.

## How the pipeline is tested

Two suites, two jobs, deliberately not merged:

- **`test/e2e/discussion/**` are demonstrations.** Each one drives the real workbench,
  photographs three frames and exists so an article can show a feature working. They need
  a display, take tens of seconds, and a human reviews the frames before a PR merges.
- **`npm run e2e:discussions` is the regression guard.** It runs the real CLIs as separate
  processes through all eight phases against a throw-away git repository and a local fake
  GitHub — no display, no PAT, no network, ~2 minutes — and CI runs it on every PR. If a
  phase stops doing what this document promises, that suite is what says so.

A contributor changing the engine or a CLI should run `npm run e2e:discussions` before
opening a PR; `scripts/discussions/README.md` documents what each phase's scenarios cover.

