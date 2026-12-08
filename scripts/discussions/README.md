# `scripts/discussions` — GitHub Discussions automation

The engine turns this repository's documentation and its extension-host E2E suite
into a periodic, human-approved content pipeline: pick a high-value
**problem-driven** topic that has never been published, prove it by executing a
real E2E scenario, capture screenshots from that scenario, open a PR with the
draft and — only after a human merges it — publish the Discussion and record it
in `discussion-registry.json`.

Design: `github-discussion-generator.md`. Build plan:
`work-plan-github-discussions-generator.md`.

## What runs where

| Command | Runs | Purpose |
|---|---|---|
| `npm run discussions:inspect` | local | print the feature inventory the analyzer extracted (Phase 1) |
| `npm run discussions:discover` | weekly cron (`.github/workflows/discussion-discovery.yml`) | rank catalog topics, merge into `registry.topics` (Phase 2) |
| `npm run discussions:generate` | local / manual workflow (Phase 4) | draft article + screenshots, `--dry-run` until Phase 5 |
| `npm run discussions:pr` | manual or scheduled workflow (`.github/workflows/discussion-generate.yml`) | full cycle → branch + PR (Phase 5) |
| `npm run discussions:publish` | on merge to `main` (`.github/workflows/discussion-publish.yml`) | merged article → GitHub Discussion (Phase 6) |
| `npm run discussions:analytics` | weekly cron (`.github/workflows/discussion-analytics.yml`) | refresh `registry.performance` (Phase 7) |

**Status:** phase 1 of 8. The contracts (`types`, `config`, `markdown`,
`registry`), the Documentation Analyzer (`docAnalyzer`) and the `inspect` CLI
exist. Each npm script above is added by the phase that ships its CLI, so
`discover`, `generate`, `pr`, `publish` and `analytics` do not exist yet.

Nothing in the pipeline ever writes to `README.md`, `docs/**` or
`CHANGELOG.md`: sources are read-only by design. Generated articles and their
PNGs live under `content/discussions/` (not git-ignored — they are meant to be
committed).

## What the analyzer extracts (phase 1)

`npm run discussions:inspect` prints the `FeatureInventory` — the factual
substrate every article is generated from. It reads only the `sources` listed in
`.github/discussion-bot.yml` and is a pure function of their contents, so two
runs over the same files produce a byte-identical inventory.

| Source | Signal | Rule |
|---|---|---|
| `docs/user-guide.md` | the `##` sections | one `Feature` per `##`; `id` = slug of the heading |
| `docs/architecture.md`, `docs/intent.md` | `##` / `###` headings | `sectionRefs` on an existing feature; never a new feature |
| `README.md` | `- **Label** — sentence` bullets under *What you get* / *Feature tour* | merges by label, otherwise creates a feature |
| `CHANGELOG.md` | `### <area> — <what changed>` blocks | `sectionRefs`, matched on the block's area only |
| all | fenced code blocks | counted, never copied (phase 4's `E_SOURCE_PASTE` uses the count) |

```powershell
npm run discussions:inspect               # JSON inventory on stdout
npm run discussions:inspect -- --summary  # one line per feature
npm run discussions:inspect -- --root ../other-repo
```

Warnings (a configured source that does not exist, say) go to **stderr** so the
JSON stays pipeable, and they never fail the run. Denied headings —
`Known Limitations`, `Feedback`, `Table of Contents`, `Troubleshooting` — are
dropped by the analyzer itself, so they cannot reach an article through any code
path. A `##` line inside a fenced code block is not a heading.


## The shape of one cycle

```text
discover (weekly cron)  →  candidate + score        → registry.topics
generate (manual / after discover, Linux runner)
                        →  E2E gate → screenshots   → article.md + *.png
                        →  branch + PR              → human review
merge to main           →  publish workflow         → Discussion + registry.published
weekly cron             →  analytics workflow       → registry.performance
```

## Secrets and permissions

| Secret | Used by | Scopes |
|---|---|---|
| `DISCUSSION_BOT_TOKEN` | generate, publish, analytics | fine-grained PAT with **Discussions: read/write**, **Contents: read/write**, **Pull requests: read/write** |

`GITHUB_TOKEN` **cannot create Discussions** — it has no `discussions`
permission. Using it instead of the PAT is the single most likely reason a first
implementation fails with a 403, which is why the publish job guards for it
before it calls GraphQL. The token expires: when a publish job suddenly fails,
check the secret's expiry date first.

Optional, and never required:

| Variable | Effect |
|---|---|
| `DISCUSSION_BOT_LLM_BASE_URL` | OpenAI-compatible endpoint used to *polish* the draft |
| `DISCUSSION_BOT_LLM_API_KEY` | its API key |
| `DISCUSSION_BOT_LLM_MODEL` | its model name |

With none of the three set, generation is fully deterministic, offline and free
(`generator: template` in the frontmatter). With all three set, the LLM may only
rephrase — it may not change headings, images or structure.

## Running a full cycle locally

```powershell
# 1. prerequisites: Node 20, npm ci, and a compiled test tree
npm ci --ignore-scripts
npm run build

# 2. does this repository opt in? (enabled: false => every command is a no-op)
Get-Content .github/discussion-bot.yml

# 3. rank the catalog without touching the registry            (Phase 2)
npx tsx scripts/discussions/discover.ts --dry-run

# 4. draft an article plus its screenshots, no git, no PR       (Phase 4)
npx tsx scripts/discussions/generate.ts --topic recover-design-decisions --dry-run

# 5. the whole cycle against a scratch fork, PR included        (Phase 5)
$env:DISCUSSION_BOT_TOKEN = '<pat>'
npx tsx scripts/discussions/pr.ts --topic recover-design-decisions

# 6. what a merged article becomes                              (Phase 6)
npx tsx scripts/discussions/publish.ts --file content/discussions/<date>-<topic>.md --dry-run
```

Exit codes for `generate` / `pr`: `0` success, `1` unexpected error,
`2` validation errors, `3` E2E gate blocked, `4` nothing to publish. Codes `3`
and `4` are **neutral** in CI — an unready feature is a normal outcome, not a
failure, so the weekly schedule never spams red builds.

### Screenshots

There is no Playwright and no web UI in this repository: "E2E" means
`@vscode/test-electron` driving a real VS Code window. Screenshots are therefore
OS-level grabs of that window while the scenario holds the UI in the wanted
state:

* `linux` → `import -window root` (ImageMagick) under `xvfb-run`
* `darwin` → `screencapture -x -o`
* `win32` → PowerShell `System.Windows.Forms` + `System.Drawing`

Scenarios live in `test/e2e/discussion/` and are deliberately **not** part of
`.vscode-test.mjs`: they need a display, take tens of seconds and are not
hermetic. They run only through the gate, using a generated config file.

## The config is the only per-repository file

`.github/discussion-bot.yml` (schema version 1) holds the sources, the schedule,
the scoring weights, the approval mode, the publishing target and the curated
topic catalog. Everything else is engine. Two rules keep that true:

1. Only `scenarioGate.ts` and `screenCapture.ts` may reference
   `process.platform`, `spawn` or a repository-specific path — the boundary the
   future extraction to `packages/discussion-engine/` rests on.
2. A schema change is a migration, reviewed as such. `version: 1` is stamped and
   validated; an unknown version is an error, not a silent reinterpretation.

## Extraction later, not now

This folder and `src/discussionBot/` stay inside ChatWizard until the roadmap's
Stage 2 criteria are met: **20–30 published discussions**, a few months of real
use, **and** at least one other repository wanting it. The extraction is then
`git mv src/discussionBot packages/discussion-engine/src`, keeping
`.github/discussion-bot.yml`, `content/discussions/` and
`discussion-registry.json` behind — those are per-repository by definition.

Recording friction from a run against a second repository is the first piece of
evidence that gate asks for; add it to the "Friction log" below.

## Friction log

_Populated in Phase 8 with observations from the first real cycle and the
second-repository run._
