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
| `npm run discussions:generate` | local (Phase 4) | draft article + screenshots only — never touches git |
| `npm run discussions:verify` | local | run the E2E gate for one or more scenarios and print the three verdicts (Phase 3) |
| `npm run discussions:pr` | manual or scheduled workflow (`.github/workflows/discussion-generate.yml`) | full cycle → branch + PR (Phase 5) |
| `npm run discussions:publish` | on merge to `master` (`.github/workflows/discussion-publish.yml`) | merged article → GitHub Discussion (Phase 6) |
| `npm run discussions:analytics` | weekly cron (`.github/workflows/discussion-analytics.yml`) | refresh `registry.performance` (Phase 7) |
| `npm run e2e:discussions` | **CI, every PR** (`ci.yml`) | the end-to-end regression guard: all eight phases, real CLIs, throw-away repository |

**Status:** phase 8 of 8 — the pipeline is complete and hardened. The contracts
(`types`, `config`, `markdown`, `registry`), the Documentation Analyzer
(`docAnalyzer`), the Topic Selection Engine (`topicSelector`), the E2E gate
(`scenarioGate`), the screen capture adapters (`screenCapture`), the PNG asset
collector (`screenshotCollector`), the article generator (`articleGenerator`), the
LLM providers (`llmProviders`), the article validator (`articleValidator`), the PR
publisher (`prPublisher`), the GraphQL client (`githubClient`), the Discussion
publisher (`publisher`) and the analytics collector (`analytics`) exist, together
with the `inspect`, `discover`, `verify`, `generate`, `pr`, `publish` and
`analytics` CLIs and all four workflows.

Phase 8 added the adoption half: the catalog grew to **15 problem-driven topics**
(one per publishable feature family) and every entry now names an E2E scenario that
exists in `test/e2e/discussion/**`; `test/unit/discussionBot.catalog.test.ts`
enforces that pairing in both directions. It also added the cost guard
(`meterFetch` + `costGuardReport`), the credential step and the failure-budget
documentation in the workflows, and the two unit suites that prove the extraction
seam (`discussionBot.extractionSeam.test.ts`) and the zero-cost default
(`discussionBot.costGuard.test.ts`).
Each npm script above is added by the phase that ships its CLI.

Nothing in the pipeline ever writes to `README.md`, `docs/**` or
`CHANGELOG.md`: sources are read-only by design. Generated articles and their
PNGs live under `content/discussions/` (not git-ignored — they are meant to be
committed).

`scripts/discussions/host.ts` holds the host seams more than one CLI needs — `git`
through `spawnSync`, the `owner/repo` slug out of `GITHUB_REPOSITORY` or the
origin remote, and the runtime's `fetch`. It is the scripts' counterpart to the
pure engine in `src/discussionBot/`, and the reason `publish` and `analytics`
cannot disagree about which repository they are working on.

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

The first column is matched on the **basename**, not the path: renaming
`docs/user-guide.md` to `manual/user-guide.md` keeps working, but a repository whose
primary document is called `DOCS.md` has no `primary` source at all — every other file
can then only annotate features that do not exist, and the inventory is empty. That
used to happen in complete silence; Phase 8 made it a warning that names
`user-guide.md` (see the friction log at the end of this file).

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

## What discovery ranks (phase 2)

`npm run discussions:discover` scores every catalog entry, prints the ranking and
merges it into `registry.topics`. Nothing is random:

```text
score = 0.35*seo + 0.30*userValue + 0.20*marketing + 0.15*novelty
        - 1000  already in registry.published     (hard block: never selected)
        -  500  title already on GitHub            (soft: deprioritised)
        -  250  scenario missing, requireE2ETest   (hard block: not demonstrable)
```

The weights are `topics.weights` in the config, so a policy change is a
reviewable diff. Ties break on `topicId`, which is what makes two runs over
unchanged inputs produce a byte-identical registry — and therefore an empty
`git status` (the weekly workflow commits only when the ranking actually moved).

```powershell
npm run discussions:discover                        # rank + write the registry
npm run discussions:discover -- --dry-run           # rank only
npm run discussions:discover -- --why recover-design-decisions   # every score term
npm run discussions:discover -- --top 5             # shorter table
npm run discussions:discover -- --root ../other-repo
```

`--why` prints each term with its source — `config`, `registry`, `github`,
`gate`, `analytics` — so a ranking can always be explained after the fact. The
chosen topic's `breakdown` is copied into the article frontmatter in phase 4, so
the reasoning survives in the published artefact.

Two things this CLI deliberately does **not** do:

1. **Select an analyzer proposal.** Use-case bullets from the user guide are
   written into `registry.topics` as `source: analyzer` stubs (with a warning
   listing what a human still has to fill in). They are visible in the diff and
   can never be published: `selectNext` refuses them, and so does the catalog
   rule that only curated entries score.
2. **Trust a scenario it has not run.** Discovery only checks whether
   `test/e2e/discussion/<scenario>.test.ts` exists; a spec that is absent is
   `missing` and blocks selection. The real verdict (`passed` / `failed`) comes
   from the gate when an article is generated.

Discovery needs no `DISCUSSION_BOT_TOKEN`: it reads documentation, scores the
catalog and writes one JSON file. Every catalog entry whose scenario spec does not
exist yet is `missing` and cannot be selected — the ranking prints
`next: none — …`, which is the honest answer, not a failure. Only
`search-semantic-topic` has a spec today (phase 3), and it ranks first because it
is the only topic that can actually be demonstrated.

## What the gate proves (phase 3)

`npm run discussions:verify` runs a scenario in a real VS Code window and returns
one of three verdicts. `missing` and `failed` both **block publication**; this is
the mechanism behind the design document's hardest rule:

```text
spec not on disk                              → missing   (blocks)
generated vscode-test config + spawn          → failed    (blocks)
exit 0 + ≥ 1 PNG (or every expected PNG)      → passed
```

```powershell
npm run discussions:verify                                  # every catalog scenario
npm run discussions:verify -- --scenario search-semantic-topic
npm run discussions:verify -- --scenario a --scenario b --verbose
npm run discussions:verify -- --shots out/cw-shots          # where the PNGs go
```

Exit codes: `0` everything passed (or the bot is disabled), `1` unexpected error,
`3` the gate blocked at least one scenario. In CI `3` is **neutral** — an unready
feature is a normal outcome, not a failure.

Three things are deliberate:

1. **A generated config, not a `.vscode-test.mjs` entry.** Scenarios need a
   display, take tens of seconds and are not hermetic, so `npm test` never runs
   one. The gate writes `out/test/e2e/discussion/.cw-gate.mjs` (with the explicit
   `extensionDevelopmentPath`, one `files` entry and `mocha.grep` for the suite),
   runs it, and deletes it in a `finally` block.
2. **`node <bin.mjs>`, not `npx vscode-test`.** Node refuses to spawn a `.cmd`
   shim without a shell (`spawn EINVAL`) and a shell would re-parse paths that
   contain spaces, so the CLI's JS entry is run with the current Node instead.
3. **Sequential runs only.** Two VS Code instances fighting over one display would
   corrupt every screenshot, so `verifyAll` is a loop.


## What generation produces (phase 4)

`npm run discussions:generate` turns (`topic`, `inventory`, `screenshots`) into a
complete article — **problem first, feature last** — and refuses to emit anything
that does not meet a fixed structural contract:

```text
# <the question, never the feature name>
## The situation                 ← 1. problem / use case
## What people do today          ← 2. the alternative without the product
## Where it breaks down          ← 3. pain points
## How Chat Wizard changes that  ← 4. capabilities (the only product mention)
## What it saves you             ← 5. outcome
## Seeing it work                ← 6. frames from the executed scenario
## Try it                        ← 7. call to action
```

```powershell
npm run discussions:generate -- --topic recover-design-decisions --dry-run
npm run discussions:generate -- --shots out/cw-shots     # frames captured by verify
npm run discussions:generate -- --no-screenshots         # structural draft only
npm run discussions:generate -- --date 2026-12-08 --no-llm --root ../other-repo
```

The `.md` and its asset folder share a stem, and images carry a literal
`{{RAW_BASE}}` token that the publisher substitutes later — the generator never
guesses the repository URL:

```text
content/discussions/
  2026-12-14-recover-design-decisions.md
  2026-12-14-recover-design-decisions/01-semantic-query.png …
```

Nothing is committed and nothing is pushed: that is what `discussions:pr` adds.
Exit codes: `0` success, `1` unexpected error, `2` validation errors, `3` gate
blocked, `4` nothing to publish.

## What one cycle does end to end (phase 5)

`npm run discussions:pr` is the whole pipeline in one command — selection, gate,
article, branch, pull request — and it is the only place the engine is allowed to
touch git:

```text
loadConfig → analyzeSources → loadRegistry → scoreCandidates → selectNext
           → verifyAll (E2E gate, screenshots)          → exit 3 if blocked
           → generateArticle → polish → validate        → exit 2 if invalid
           → write content/discussions/<stem>.md + <stem>/*.png
           → (--dry-run stops here, printing the PR body)
           → credentials check                          → exit 1 if missing
           → commitAndPush   (one branch, one commit)
           → findOpenPr → createOrUpdatePr              → one PR, created or updated
```

```powershell
npm run discussions:pr -- --topic recover-design-decisions --dry-run   # print the PR body
npm run discussions:pr -- --topic recover-design-decisions             # branch + PR
npm run discussions:pr -- --date 2026-12-14 --no-llm                   # deterministic rerun
npm run discussions:pr -- --no-screenshots                             # structural draft only
```

| Exit | Meaning | In CI |
|---|---|---|
| `0` | the branch and the PR are up to date | green |
| `1` | unexpected error (git, network, missing secret) | red |
| `2` | the draft failed the structural contract | red |
| `3` | the E2E gate blocked publication | **neutral** |
| `4` | nothing to publish | **neutral** |

Three rules make the PR trustworthy rather than merely generated:

1. **Nothing is pushed before the gates pass.** A blocked gate, an invalid draft
   or a missing `DISCUSSION_BOT_TOKEN` all stop the run *before* the first git
   command, so a half-made branch can never confuse a reviewer.
2. **The bot never stages a human's work.** `git status --porcelain
   --untracked-files=all` is the first thing it runs; anything outside the files
   this run produced (plus the tolerated `tracking.file`) aborts it with the list
   of paths it refused to touch.
3. **A rerun updates, never duplicates.** `findOpenPr` looks for an open PR on
   the same branch, the commit is skipped when the branch already carries the
   draft, and `push --force-with-lease` refuses to clobber somebody else's commit.

The PR body is deterministic — same inputs, same bytes — and contains exactly
what a reviewer needs to decide: the topic and its score breakdown, the E2E
verdict with the gate's own reason, the validator's rule list, the frames, the
registry state (so a duplicate is visible), and a five-line checklist. Merging it
is the approval; nothing else is.

### The rules a draft must pass (`articleValidator`)

| Rule | Blocks | What it catches |
|---|---|---|
| `E_HEADING_SET` | yes | the seven `##` headings, renamed, reordered, added or missing |
| `E_FEATURE_FIRST` | yes | a title that is or starts with a feature name (`# Entity Search`) |
| `E_PLACEHOLDER` | yes | `TODO`, `TBD`, `Lorem`, or an unsubstituted `{{…}}` token |
| `E_NO_SCREENSHOT` | yes | no frame at all while `screenshots.enabled` |
| `E_BROKEN_IMAGE` | yes | an image path that is not in the checkout |
| `E_LENGTH` | yes | a body outside 400–1200 words |
| `E_SOURCE_PASTE` | yes | a fenced block longer than 12 lines — this is prose |
| `E_UNSUBSTITUTED` | yes | `{{RAW_BASE}}` still present **at publish time** |
| `W_MARKETING` | no | `revolutionary`, `game-changer`, `10x`, `effortless` |
| `W_READABILITY` | no | a paragraph over 120 words |

A catalog field nobody filled in becomes a deterministic `TODO:` sentence rather
than a missing section, so a half-written catalog entry fails `E_PLACEHOLDER`
instead of shipping an article with a hole in the argument.

`validate()` is also the last gate before publication: phase 6 calls it with
`atPublish: true`, which turns the `{{RAW_BASE}}` token from expected into an
error.

### What the LLM may and may not do

With none of `DISCUSSION_BOT_LLM_*` set, generation is offline and deterministic
(`generator: template`). With all three set, the model is asked to **rephrase
only**: `polish()` runs after the skeleton has passed validation, then compares
the rewrite against the original. If a heading or an image changed, the rewrite is
discarded and the template article ships — and the reason lands in
`frontmatter.llm.unavailableReason` so a reviewer knows. A model outage is a
warning, never a red build.

## What publication does (phase 6)

Merging the PR is the approval, and it is the only trigger: `discussion-publish`
runs on `push` to `master` filtered to `content/discussions/**.md`, so the workflow
that creates Discussions cannot be reached any other way.

```text
content/discussions/<stem>.md (merged)
  → parse the frontmatter
  → substitute every {{RAW_BASE}} with
      https://raw.githubusercontent.com/<owner>/<repo>/<defaultBranch>   (the images)
  → validate(atPublish: true)              → exit 2 if the file no longer holds up
  → dedup 1: registry.published            → exit 0 "already published"
  → dedup 2: normalised title on GitHub    ┐
  → dedup 3: frontmatter.discussionNumber  ┴→ exit 0 "recorded" (no new Discussion)
  → getRepoAndCategory(publishing.category) → names the real categories on a typo
  → createDiscussion                       → one Discussion
  → registry.published += entry, registry.topics -= topic
  → the workflow commits the registry back
```

The three dedup checks are independent on purpose, and any one of them is enough:

| Check | Catches | Cost |
|---|---|---|
| `registry.published` | every rerun that ever completed | one file read, **no request** |
| `normalizeTitle` match on GitHub | the run that created the Discussion and died before committing the registry, and a hand-written duplicate | one paginated query |
| `frontmatter.discussionNumber` | a Discussion whose title was later reworded | nothing |

A hit on either of the last two is **recoverable**: the run records the existing
Discussion instead of creating a second one, which is what makes a partial failure
self-healing rather than merely idempotent. A dry run and an offline run
(`--offline`, no network at all) print the rendered body so the substituted image
URLs can be checked before anything is created.

| Exit | Meaning | In CI |
|---|---|---|
| `0` | published, already published, or validated | green |
| `1` | unexpected error (missing token, transport, bad category, no checkout) | red |
| `2` | the merged article fails the structural contract | red |

`--dry-run` without a token drops to offline instead of failing, so the article can
be checked on a laptop without a PAT.

## What analytics collects (phase 7)

`npm run discussions:analytics` is the only thing in the pipeline that moves
information *back*: it reads what each published Discussion actually did, then
lets that engagement nudge the novelty of the unpublished topics in the same
feature family. It runs on a Tuesday, a day after discovery, so the ranking
discovery commits on Monday is what the learning step edits.

```text
registry.published (numbers)
  → one paginated GraphQL query over repository.discussions(first: 100)
  → filter client-side to those numbers
  → { collectedAt, comments, reactions, upvotes, isAnswered, category } per discussion
  → registry.performance[number] += sample      (rolling window: the newest 8)
  → applyLearning → registry.topics[].analytics { noveltyAdjustment, breakdown }
  → the workflow commits the registry: chore(discussions): refresh performance
```

What GitHub does and does not expose is fixed, so it is written down rather than
rediscovered:

| Metric | Available | Source |
|---|---|---|
| Comments | ✅ | `discussion.comments { totalCount }` |
| Reactions | ✅ | `discussion.reactions { totalCount }` |
| Upvotes | ✅ | `discussion.upvoteCount` |
| Answered | ✅ | `discussion.isAnswered` |
| Category | ✅ | `discussion.category { name }` |
| **Views** | ❌ | **no GitHub API exposes Discussion view counts** — not GraphQL, not REST, not the repository traffic API |

The registry therefore has **no `views` field at all**, and a unit test asserts
that the serialised JSON never gains one. If view data is ever wanted, the
workable substitute is a link tracker in the article's call to action — recorded
as a future option, not implemented.

```powershell
npm run discussions:analytics                            # collect + learn
npm run discussions:analytics -- --dry-run                # print the deltas, write nothing
npm run discussions:analytics -- --repo veverke/ChatWizard
npm run discussions:analytics -- --collected-at 2026-12-08T10:00:00Z
```

| Exit | Meaning | In CI |
|---|---|---|
| `0` | collected, or nothing to collect (an empty `registry.published`) | green |
| `1` | missing/expired token, transport error, bad config | red |

Unlike `generate`/`pr` there is no neutral code here: a failed collection leaves
the registry a week stale, which is worth a red run.

### Engagement score and the learning rule

```text
engagementScore = 2*comments + 1.5*upvotes + 1*reactions + 5*(isAnswered)
```

Simple and monotonic on purpose, per sample — a comment costs a reader effort, an
upvote costs a click, and an answered Discussion is the outcome the pipeline
exists for. It is not a vanity dashboard; it decides one thing:

```text
for each feature family with >= 2 published discussions (with a sample)
    mean engagement > the repository median  → +1 novelty for its unpublished topics
    mean engagement < the repository median  → -1
    cumulative, capped at ±2, one step per collection
```

Four properties keep that honest:

1. **A family is the feature**, not the `(feature, useCase)` pair — a pair is
   unique per topic and publishing the same topic twice is forbidden, so grouping
   by the pair could never reach the two-entry threshold.
2. **The nudge lives in the registry, never in the catalog.** `.github/
   discussion-bot.yml` stays a human's file; `applyLearning` writes
   `topics[].analytics` and the ranking picks it up because discovery, generate
   and pr all call `buildCandidates(config, inventory, registry)`. The reason sits
   next to the number as a `source: 'analytics'` ledger entry, so the diff shows
   *why* a topic moved.
3. **It is applied at the novelty weight.** +2 novelty inside a 0.15 weight is
   worth +0.30 of score — a nudge between near-ties, not a rewrite of the calendar.
4. **It is reversible.** A family that falls back below the median walks down one
   step per collection, and a topic that returns to zero loses its `analytics` key
   entirely, so the undo is visible in the same diff.

A Discussion GitHub no longer returns is recorded as `{ collectedAt, missing:
true, … }` instead of being dropped: a deletion should be visible, not silent.

## The shape of one cycle

```text
discover (weekly cron)  →  candidate + score        → registry.topics
generate (manual / after discover, Linux runner)
                        →  E2E gate → screenshots   → article.md + *.png
                        →  branch + PR              → human review
merge to master         →  publish workflow         → Discussion + registry.published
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

Two host variables, also optional:

| Variable | Effect |
|---|---|
| `GITHUB_API_URL` / `GITHUB_GRAPHQL_URL` | where the REST and GraphQL calls go. GitHub Actions sets both, and on GitHub Enterprise Server they point at the appliance — honouring them is what makes the pipeline portable without a fork. Unset means `api.github.com`, i.e. no behaviour change. |
| `CW_VSCODE_TEST_CLI` | the `@vscode/test-cli` entry the gate launches. Only the end-to-end suite sets it (to a stub that writes real PNGs); production leaves it unset so the installed CLI runs. |

## Running a full cycle locally

```powershell
# 1. prerequisites: Node 20, npm ci, and a compiled test tree
npm ci --ignore-scripts
npm run build

# 2. does this repository opt in? (enabled: false => every command is a no-op)
Get-Content .github/discussion-bot.yml

# 3. rank the catalog without touching the registry            (Phase 2)
npx tsx scripts/discussions/discover.ts --dry-run

# 4. prove one topic with a real scenario + screenshots         (Phase 3)
npx tsx scripts/discussions/verify.ts --scenario search-semantic-topic --verbose

# 5. draft an article plus its screenshots, no git, no PR       (Phase 4)
npx tsx scripts/discussions/generate.ts --topic recover-design-decisions --dry-run

# 6. the whole cycle against a scratch fork, PR included        (Phase 5)
$env:DISCUSSION_BOT_TOKEN = '<pat>'
npx tsx scripts/discussions/pr.ts --topic recover-design-decisions

# 7. what a merged article becomes                              (Phase 6)
npx tsx scripts/discussions/publish.ts --file content/discussions/<date>-<topic>.md --dry-run

# 8. what the published discussions actually did                (Phase 7)
npx tsx scripts/discussions/analytics.ts --dry-run
```

Exit codes for `generate` / `pr`: `0` success, `1` unexpected error,
`2` validation errors, `3` E2E gate blocked, `4` nothing to publish. Codes `3`
and `4` are **neutral** in CI — an unready feature is a normal outcome, not a
failure, so the weekly schedule never spams red builds. `publish` uses `0`
(published / already published / validated), `1` (error) and `2` (invalid).
`analytics` uses `0` (collected, or nothing to collect) and `1` (any error).

### Screenshots

There is no Playwright and no web UI in this repository: "E2E" means
`@vscode/test-electron` driving a real VS Code window. Screenshots are therefore
OS-level grabs of that window while the scenario holds the UI in the wanted
state:

* `linux` → `import -window root` (ImageMagick), inside the Xvfb display the gate
  already created (`xvfb-run -a -s "-screen 0 1600x1000x24"`); the workflow
  installs `imagemagick`
* `darwin` → `screencapture -x -o`
* `win32` → PowerShell `System.Windows.Forms` + `System.Drawing`

A scenario calls `capture('01-semantic-query')` from
`test/e2e/discussion/support/screenshot.ts`, which settles the UI (800 ms plus a
focus reset, so no caret or tooltip lands in the frame) and then grabs the
screen. Without `CW_SCREENSHOT_DIR` it captures nothing and the spec stays
runnable by hand:

```powershell
npm run build
npx vscode-test --grep "discussion:search-semantic-topic"   # no captures, no gate
```

Scenarios live in `test/e2e/discussion/` and are deliberately **not** part of
`.vscode-test.mjs`: they need a display, take tens of seconds and are not
hermetic. They run only through the gate, using a generated config file.

What the collector then enforces (`src/discussionBot/screenshotCollector.ts`):

| Rule | Why |
|---|---|
| must be a real PNG (signature + `IHDR`, 24 bytes parsed by hand) | a mislabelled or truncated file must not become "proof" |
| ≥ 800 px wide | `xvfb-run`'s 640×480 default produces unusable frames |
| ≤ 2 MB per image | a clone must not grow by tens of megabytes |
| `01-…`, `02-…` naming | article order is filename order |

Two known limits, recorded rather than hidden:

1. A cold CI runner has no chat history, so a semantic-search frame can show the
   empty state. The gate cannot tell "no results" from "no data" — which is one
   more reason a human merges the PR.
2. VS Code exposes no API for typing into a QuickPick, so the query in
   `search-semantic-topic` is typed with the best-effort `type` command.

Running the gate locally needs **no other VS Code instance**: `vscode-test` refuses
to start while one is running (`Running extension tests from the command line is
currently only supported if no other instance of Code is running`). The CI job
runs on Linux, where that constraint does not exist.

## Hardening: cost guard, failure budget, cadence (phase 8)

### Zero cost by default is measured

The rule is that the default path produces a publishable draft with **no LLM, no API
key and no outbound call beyond GitHub**. Generation itself is pure; the LLM is the
only network path, so the transport handed to `resolveProvider` is instrumented:

```ts
const meter = meteredRuntimeFetch();                    // scripts/discussions/host.ts
const resolution = resolveProvider({ disabled: options.noLlm, fetchImpl: meter.fetch });
…
const guard = costGuardReport({ usedLlm: resolution.usedLlm, calls: meter.calls() });
if (!guard.ok) { return EXIT.error; }                   // exit 1, nothing pushed
```

`generate` and `pr` both do this, and both print the number
(`cost guard: zero-cost path: 0 outbound request(s)`). `test/unit/discussionBot.costGuard.test.ts`
also replaces `globalThis.fetch` with a throwing stub and proves that generating and
validating a real article never reaches it — and configures an LLM to prove the
counter reads exactly `1`, so it cannot be vacuously zero.

### Who fails, and who stays green

| Workflow | Needs `DISCUSSION_BOT_TOKEN` | Red on | Neutral on |
|---|---|---|---|
| `discussion-discovery` | **no** | anything (a broken config or analyzer is a real defect) | — |
| `discussion-generate (non-failing)` | yes, for the push and the PR | `exit 1`, `exit 2`, anything unexpected | **`exit 3`** (the gate blocked) and **`exit 4`** (nothing to publish) |
| `discussion-publish` | yes, always | `exit 2` (an invalid merged article), `exit 1` | — |
| `discussion-analytics` | yes | anything (a stale registry is worth a red run) | — |

The workflow name of the generator says it: an unready feature is a normal outcome, so
the weekly run does not spam red builds. Discovery is the opposite — it needs no secret
and makes no GraphQL call, so anything red there is code.

### Secret rotation

`DISCUSSION_BOT_TOKEN` is a personal access token and it expires. Each job that needs
it starts with a **Check the Discussions token** step that fails with the secret's name
and its three scopes, and writes the same sentence to `$GITHUB_STEP_SUMMARY` — so an
expiry is diagnosable from the run page alone, without reading a log or guessing which
token is meant.

### Cadence

Only discovery is scheduled (`0 10 * * 1`, mirroring `schedule.cron` in the config —
GitHub Actions cannot read the YAML, so the two are kept in sync by hand). Generation
stays `workflow_dispatch` until ~6 articles have been published and reviewed. That
review is about trust in the automation; the roadmap's extraction gate (20–30
discussions) is a separate and much later decision.

## The end-to-end suite: the regression guard (one scenario per phase)

`npm run e2e:discussions` (`scripts/e2e-discussions.ts`) is the guard that a *unit*
test cannot be: it runs the **real CLIs, as separate processes**, the way the workflows
do, against a throw-away repository with a real `git` remote and a real local HTTP
GitHub. 28 scenarios cover all eight phases:

| Phase | What it drives, and what it must refuse |
|---|---|
| 0 | `enabled: false` makes all four jobs no-ops with exit `0` and no registry; a malformed config names the dotted key |
| 1 | `inspect` derives features from the docs, drops the deny-listed sections, caches CHANGELOG refs, and never rewrites a source |
| 2 | `discover` ranks, blocks the undemonstrable topic, explains a score with `--why`, and is byte-identical on a rerun |
| 3 | the gate's three verdicts, the generated config the host is handed, the deleted temp config, and "no frame ⇒ no pass" |
| 4 | the seven-section article, `E_LENGTH` on a thin catalog entry, `E_NO_SCREENSHOT` on a frame-less run, template fallback when the model is down |
| 5 | one branch, one commit, **one** PR; a rerun PATCHes it; a dirty tree is refused; a blocked gate pushes nothing |
| 6 | merging publishes exactly once, with absolute image URLs; a rerun creates nothing; an edited merge is refused; a missing PAT sends no request |
| 7 | engagement is collected (never a view count), the strong family is promoted and the weak one demoted, a published topic is never redrafted |
| 8 | the four workflows keep their triggers, their crons (mirroring `schedule.cron`), their write scope and the credential guard |

What is real and what is replaced:

| Real | Replaced |
|---|---|
| every CLI and its exit codes, in its own process | `@vscode/test-cli` → a stub launcher (`CW_VSCODE_TEST_CLI`) that writes real PNGs |
| `git` — branch, commit, `--force-with-lease`, the dirty-tree check | GitHub itself → a local fake (`GITHUB_API_URL` / `GITHUB_GRAPHQL_URL`) |
| the engine, config, registry, frontmatter, article files | the Discussions/REST *state*, which the fake owns |

```powershell
npm run e2e:discussions                # all 28 (~2 minutes; CI runs this)
npx tsx scripts/e2e-discussions.ts --phase=5      # one phase, while debugging
npx tsx scripts/e2e-discussions.ts --phase=3,4    # a few
```

`test/e2e/discussion/**` deliberately stays what it is: a set of **demonstrations** that
photograph a feature for an article, inside VS Code, reviewed by eye. Mixing the two jobs
in one spec would mean a regression guard nobody can run without a display, or a demo
nobody can trust. The two suites therefore share no code and no fixtures.

### Two findings from writing it

- **`spawnSync` deadlocks a fake that lives in the same process.** The runner's first
  version blocked the event loop that had to answer the child's HTTP request, so phase 5
  hung until killed. `runCli` spawns asynchronously; the rule is now written down in
  `scripts/e2e/support/harness.ts`.
- **The article names the product from an input nobody supplies.** `generateArticle`
  takes `productName`, and `generate.ts`/`pr.ts` pass nothing, so the default
  (`Chat Wizard`) reaches a repository whose product is called something else. The suite
  asserts the current heading verbatim, with a comment: the day `product.name` becomes
  configuration, that assertion fails and gets updated — rather than the leak going
  unnoticed for another release. Stage 2's job, recorded here like the `docAnalyzer`
  basename finding.

## The config is the only per-repository file

`.github/discussion-bot.yml` (schema version 1) holds the sources, the schedule,
the scoring weights, the approval mode, the publishing target and the curated
topic catalog. Everything else is engine. Two rules keep that true:

1. Only `scenarioGate.ts` and `screenCapture.ts` may reference
   `process.platform`, `spawn` or a repository-specific path — the boundary the
   future extraction to `packages/discussion-engine/` rests on.
2. A schema change is a migration, reviewed as such. `version: 1` is stamped and
   validated; an unknown version is an error, not a silent reinterpretation.

### The portability map, re-scored by what the build actually taught us

The work plan drew this map as *expected* verdicts. Phase 8 was supposed to re-score it
after ~6 published articles; **zero articles have been published**, so that re-score is
still owed. What can be recorded now is what the code itself turned out to need — the
"observed (as built)" column — plus the honest note that only real use can settle the
ambiguous rows.

| Module | Expected | Observed (as built) | Evidence |
|---|---|---|---|
| `config`, `markdown`, `registry` | ✅ generic | ✅ generic | Every path is injected; `tracking.file` moved a second repository's registry to `meta/` with no code change. |
| `articleGenerator`, `articleValidator` | ✅ generic | ✅ generic | The product name comes from config; an article was generated for a fictional product in the second-repository run. |
| `llmProviders` | ✅ generic | ✅ generic | OpenAI-compatible HTTP behind an injected transport — which is also what makes the cost guard possible. |
| `githubClient`, `publisher`, `analytics` | ✅ generic | ✅ generic | GraphQL only; no repository knowledge. |
| `topicSelector` | ⚠️ mostly | ⚠️ mostly | Weights are config, but the novelty heuristics are taste. It ranked a one-entry catalog correctly. |
| `docAnalyzer` | ⚠️ mostly | ❌ **more host-shaped than expected** | Source **roles are keyed by basename** (`user-guide.md` / `README.md` / `CHANGELOG.md`). A second repository whose main document is `DOCS.md` produced an *empty* inventory, silently. See finding 1. |
| `prPublisher` | ⚠️ mostly | ⚠️ mostly | The git transport is injected; the label and commit conventions are still ChatWizard's. |
| `scenarioGate` | ❌ host-specific | ❌ host-specific, confirmed | A second repository has no `out/` build and no `@vscode/test-electron`; `pr` stopped at `exit 3` with *"the scenario spec is not compiled"*. The adapter boundary, working as designed. |
| `screenCapture` | ❌ host-specific | ❌ host-specific | Three per-OS commands; unchanged. |
| catalog + scenarios | ❌ per-repo input | ❌ per-repo input | 15 entries and 15 specs here; a second repository needs its own one of each. |

### The seam holds, and there is a test that says so

`test/unit/discussionBot.extractionSeam.test.ts` substitutes a **25-line
`FakeScenarioRunner`** for the gate and runs the real generate → validate → PR-body →
commit path green — no display, no `spawn`, no `@vscode/test-electron`, no VS Code. The
same suite then runs the path with no frames and asserts the engine's own
`E_NO_SCREENSHOT` refuses it, so replacing the adapter cannot weaken *"no proof, no
publication"*. If the engine ever reaches past the seam, that suite is the alarm.

### The recipe, when the gate is finally met

1. `git mv src/discussionBot packages/discussion-engine/src` (or
   `tools/github-discussion-engine/src`) and re-point the `scripts/discussions/**`
   imports at the package.
2. `.github/discussion-bot.yml` stays the repository's only configuration file; it is
   *not* published with the package.
3. Re-export `ScenarioRunner` and `ScreenCapture` from the package and implement them
   per host: a Playwright runner for a web repository, a `go test` runner for a Go one,
   `scenarioGate`/`screenCapture` for an extension. Nothing else needs replacing.
4. Leave `content/discussions/` and `discussion-registry.json` behind. They are
   per-repository by definition, so no published asset ever moves.
5. Move the analyzer's file roles into config while you are there: finding 1 below is
   the only reason `docAnalyzer` is not already a clean ✅.


## Extraction later, not now

This folder and `src/discussionBot/` stay inside ChatWizard until the roadmap's
Stage 2 criteria are met: **20–30 published discussions**, a few months of real
use, **and** at least one other repository wanting it. The extraction is then
`git mv src/discussionBot packages/discussion-engine/src`, keeping
`.github/discussion-bot.yml`, `content/discussions/` and
`discussion-registry.json` behind — those are per-repository by definition.

Recording friction from a run against a second repository is the first piece of
evidence that gate asks for, and Phase 8's run is in the log below.

## Friction log

_Populated in Phase 8 from the second-repository run: a scratch repository in
`%TEMP%\cw-second-repo` with its own `sources`, its own `tracking.file`
(`meta/discussion-registry.json`), one catalog entry for a fictional feature
(`widget-sync`) and one scenario spec (`widget-sync-offline`). No ChatWizard path
appears in any of its files._

1. **The analyzer's source roles are keyed by basename, and an unrecognised one fails
   silently.** With `sources: [DOCS.md, NEWS.md]` the inventory came back **empty** and
   nothing was reported: only `docs/user-guide.md` defines features, every other file
   merely annotates the ones that already exist, so there was nothing to annotate and
   nothing to say. Discovery then ranked a catalog against an empty inventory.
   **Half-fixed in this phase:** `analyzeSources` now warns, naming `user-guide.md` and
   what to do about it. Making the role configurable is a schema change (a migration),
   so it is left for Stage 2 — recorded here rather than guessed at.
   _Workaround today: name the primary document `user-guide.md` (any directory), or list
   it under that name._
2. **A catalog entry has to be rich enough to fill 400 words.** The fictional entry — 3
   pain points, 3 capabilities, 2 outcomes — produced a **384-word** article and was
   refused by `E_LENGTH`, which is the validator doing its job. Adding one capability
   and one outcome took it to ~430 words and the run exited `0`. The floor is a *content*
   rule, not a bug: a thin catalog entry makes a thin article.
3. **The gate is the adapter, and the adapter is genuinely per host.** `pr.ts` against
   the second repository stopped at `exit 3` with *"the scenario spec is not compiled
   (`…/out/test/e2e/discussion/widget-sync-offline.test.js` is missing); run `npm run
   build`"*. That is the neutral outcome by design, and it is also the concrete shape of
   Stage 2's work: a repository without `@vscode/test-electron` needs its own
   `ScenarioRunner`, and nothing else.
4. **Everything else moved with `--root`.** The registry landed in `meta/`, the article
   in `content/discussions/`, and the branch name, the score and the cost-guard line were
   all derived from that repository's own config. No ChatWizard path, product name or
   label leaked into the output.
5. **`--root` is a test hook, not a supported flag.** It exists because every CLI takes
   its root as an argument instead of reading a global. A real second *installation*
   would run the scripts from its own checkout and use `process.cwd()`. Worth knowing
   before someone builds a workflow around the flag.

