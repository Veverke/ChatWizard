# Testing

How the suite is organised, why it is organised that way, and the two commands
that should be in your edit-test loop.

```bash
npm run test:changed    # what your working tree can affect, no extension host (1–5 s)
npm run test:one -- --grep AgentRegistry   # one suite in the fast tier (< 1 s after boot)
npm run test:fast       # every test that needs no extension host (~35 s)
npm run test:host:one -- sessionTreeTimestamp   # one host-tier file, one boot
npm run test:host       # the tests that do need it, in one host boot
npm run test:host:shards # the same, over 3 concurrent hosts (the host tier is CPU-bound)
npm run test:all        # fast tier + host tier, on demand
npm test                # the whole suite inside one extension host (CI coverage gate)
```

---

## 1. Where the time actually went

Measured on 2026-12-14, Windows 11, Node 26.13.1, VS Code 1.150.0, warm
`node_modules` and a warm `.vscode-test` download:

| Step | Cost | When it was paid |
| --- | --- | --- |
| `tsc -p ./` (full compile) | 21.5 s – 25 s | every `npm test`, every `test:integration`, every `test:coverage` |
| `eslint src/**/*.ts` | 7.2 s | every `npm test` (`pretest`) |
| copy test fixtures | 1 s | every `npm test` |
| `rebuild:native` | 0.3 s when the marker matches, 11 s when it must recompile | every `npm test` |
| one `vscode-test` launch — boot before test #1 | ~9 s | per label, per command |
| `npm test` | boots the host **twice** (`unit` then `e2e`) | every run |
| `unit` label alone | **did not finish within 5 minutes** (twice) | every run |

Two structural problems sat behind those numbers:

1. **Everything ran inside VS Code.** The `unit` label is also a `vscode-test`
   label, so a pure `assert.strictEqual` on a string paid for an Electron window,
   the extension's `onStartupFinished` activation (chat-history scan + watchers),
   and a JSON-RPC hop to report the result.
2. **`test:integration` did not select anything.** It passed
   `--files "out/test/e2e/integration/**/*.test.js"` — and `@vscode/test-cli`
   has no `--files` option (see `out/cli/args.mjs`; `--run` is the one that
   replaces `files`). Yargs ignored the unknown flag, so the step ran the
   *entire* suite, twice (once per label), on every CI leg.

Only **36 of 289** test files import `vscode` directly. Many more reach it
transitively — 105 in total, of which 104 are the host tier and one is the perf
suite — because a handful of low-level modules import it for convenience.
`src/utils/logger.ts` on its own drags **18** test files into the extension host.

## 2. The two tiers

`scripts/lib/testTiers.mjs` walks the *compiled* require graph of every test file
and asks one question: does anything on the way reach `require('vscode')`?

| Tier | Files | Runner | Why |
| --- | --- | --- | --- |
| node | 202 | Mocha, `--parallel`, in Electron-as-Node | no host API involved |
| host | 90 | `vscode-test`, one launch (`--shards N` for N launches) | needs `vscode`, tree views, webviews, the command registry |
| separate | 1 | `npm run test:perf` | `perfHotPaths` cannot share a run (see §7) |

> **14 Dec 2026 — second pass.** Decoupling `src/utils/logger.ts` from `vscode`
> (the host bindings are now injected by `src/utils/vscodeLogger.ts` at
> `activate()`) moved **15 suites** from the host tier to the fast tier:
> **105 → 90 host files, 187 → 202 node files**, with no test changes required —
> the tier split follows the require graph by design. `npm run test:fast` stays
> ~35 s for the larger node tier.

Classification is derived from the code, never from a list, so the split cannot
drift: the day a "pure" module starts importing `vscode`, its tests move to the
host tier by themselves.

```bash
npm run test:fast:list   # print the split, and the module that drags each host-tier test in
```

`--list` names the culprit module (`← out/src/utils/logger.js requires 'vscode'`),
which is what makes the follow-up refactors measurable rather than guesswork.

### Measured effect

| Command | Before | After |
| --- | --- | --- |
| unit tier alone | > 5 min (never completed) | **32–43 s** for 184 files / 3,438 tests, 8 workers |
| compile on every run | 21.5 s | **3.5 s** (incremental `tsc`) |
| `test:integration` | silently ran the full suite | runs the 12 integration files |
| pre-push hook | full coverage run | `test:fast` (40 s); host tier + coverage in CI |
| host tier, one boot | (was two boots: `unit` + `e2e`) | 104 files in one boot — still >15 min on this machine, because the time is CPU in the tests, not the boot (§6.1) |

`npm test` keeps running all three labels: it exists for the coverage gate, not
for the edit-test loop.


## 3. Why the fast tier runs on the VS Code binary

`better-sqlite3` is compiled for **Electron's** ABI (`npm run rebuild:native`),
because that is the runtime the host tier needs. Plain `node` therefore cannot
load it — `Error: The module … was compiled against a different Node.js version
using NODE_MODULE_VERSION 148`.

Swapping the binary per tier looked obvious and is a trap: `npm rebuild
better-sqlite3` needs node-gyp's full MSVC + Python preflight, which is exactly
what `scripts/rebuild-native.js` exists to provide, and it downloads Electron
headers, which a TLS-inspecting proxy rejects (`unable to get local issuer
certificate` — the same rebuild then succeeds only with
`NODE_TLS_REJECT_UNAUTHORIZED=0`). Two ABIs in one `node_modules` is not
possible either: `bindings` resolves `build/Release/better_sqlite3.node` first.

The VS Code executable is already downloaded and already the right ABI. Started
with `ELECTRON_RUN_AS_NODE=1` it *is* Node:

```bash
ELECTRON_RUN_AS_NODE=1 .vscode-test/vscode-*/Code.exe node_modules/mocha/bin/mocha.js …
```

Measured on one test file: **0.79 s** versus **~9 s** for the same file through
`vscode-test`. `scripts/lib/vscodeExecutable.mjs` finds the download (or fetches
it into the same `.vscode-test` cache), and `scripts/fast-tests.mjs` sets the
variable, so nobody has to remember it.

## 4. The inner loop

| Situation | Command | Cost |
| --- | --- | --- |
| edited one module | `npm run test:changed` | 1–5 s of tests |
| edited a few modules (uncommitted) | `npm run test:changed` | proportional |
| edited a few modules (vs a branch) | `node scripts/fast-tests.mjs --changed main` | proportional |
| before asking for review | `npm run test:fast` | ~40 s |
| touched `vscode` wiring / views | `npm run test:host` | one boot + 104 files (minutes — see §6) |
| verifying the Agents workspace UI (work plan Phase 4/5 manual steps) | `npm run verify:agent-ui` | ~20 s plus `tsc`; needs Chrome or Edge |
| touching everything | `npm run test:all` | fast tier + host tier |

`test:changed` maps `git diff` + untracked files onto the require graph: a test
runs when its own source changed **or** when any module it loads changed. It
never returns tests for a change in a file no test reaches, which is the usual
reason "run the affected tests" tools are useless.

Anything after `--` is forwarded to Mocha, so `npm run test:fast -- --grep cache`
or `--reporter dot` work without a flag of their own.

`npm run verify:agent-ui` is the one non-Mocha check: it loads the **production**
workspace document (the shipped markup, `WORKSPACE_SCRIPT` and dashboard CSS, driven by
the real `AgentDashboardView` over the demo source) in headless Chrome or Edge and
asserts what only a browser engine can answer — layout, computed theme colours,
`:focus-visible`, arrow-key traversal, hit-testing and native tooltips. It writes a
Markdown/JSON report plus screenshots; `npm run verify:agent-ui:evidence` additionally
dumps the live DOM beside each screenshot into `.verify-out/` (git-ignored). It is
evidence for the work plan's manual UI steps and a fast way to see a rendering
regression — it is **not** a replacement for the host tier or for a human pass in a real
window (see work plan §9 item 34).

## 5. CI

The workflow is split in two so that the expensive work happens once:

| Job | Where | What |
| --- | --- | --- |
| `static` | ubuntu | compile, lint, strict typecheck, the Discussions pipeline (~2 min, no VS Code) |
| `build-and-test`, ubuntu/stable | ubuntu | full suite **with the coverage gate**, perf hot paths, MCP smoke |
| `build-and-test`, other legs | ubuntu/insiders + macOS + Windows | bundle + `test:fast` + `test:host` |

What changed and why:

* **`lint` and the Discussions pipeline left the matrix.** They were repeated on
  3 OS × 2 VS Code versions for no extra signal — five duplicate copies of the
  same result.
* **`insiders` only runs on Ubuntu.** It exists to catch VS Code API drift, and
  drift shows up on one OS.
* **The coverage run is one leg.** It is the slowest step and produces a number,
  not per-OS behaviour. The other legs no longer pay for coverage
  instrumentation, which alone multiplies the suite's cost.
* **The VS Code download is cached** (`.vscode-test/vscode-*`, ~100 MB per OS,
  previously re-downloaded on every run). `user-data` is deliberately *not*
  cached: a test run must not inherit another run's extension state.
* **Superseded runs are cancelled** (`concurrency` with
  `cancel-in-progress: true`) instead of finishing a matrix for an obsolete
  commit.
* **`test:integration` now means something** (`vscode-test --label host`).

## 6. Follow-ups, in order of payoff

**Done on 14 Dec 2026:**

1. ~~**Shard the host tier.**~~ `node scripts/host-tests.mjs --shards N` runs N
   extension hosts concurrently, each with its own `--user-data-dir`
   (`CW_TEST_USER_DATA_DIR`, honoured by `.vscode-test.mjs`). Round-robin slices
   keep heavy suites apart; child output is prefixed `[i/N]`. `npm run
   test:host:shards` is the 3-way form. A 2-shard smoke run of two suites
   completed in **15.4 s wall-clock** with both hosts running concurrently — the
   tier's cost is CPU, so the wall-clock scales with cores rather than with the
   number of boots.
2. ~~**Decouple `src/utils/logger.ts` from `vscode`.**~~ Done: the logger takes
   an injected channel factory + level provider (`setLoggerHostBindings`),
   `src/utils/vscodeLogger.ts` wires them in `activate()`, and resolution is
   lazy per write so module-scope `createLogger()` calls still reach the real
   output channel. **15 suites moved tier** (105 → 90 host); `test/unit/logger.test.ts`
   pins the contract.

**Remaining, in order of payoff:**

3. **`src/readers/copilotWorkspace.ts` (4 files) and `test/unit/mockLmApi.ts`
   (4 files)** — the same pattern; a test helper should not need the host.
4. **`src/watcher/fileWatcher.ts` + `workspaceScope.ts` (6 files)** — the
   watcher's `vscode.workspace` use can sit behind the existing scope interfaces.
5. **Merge coverage across tiers** — `c8` already understands
   `NODE_V8_COVERAGE`; running the fast tier with it and merging into
   `coverage/` would let the coverage gate stop paying for a full in-host run.
6. **Audit the slowest tests** — `npm run test:fast -- --reporter spec` prints
   per-test durations; anything above ~1 s in the node tier is usually a
   `setTimeout` that should be a fake timer (`sinon` is already a dependency).
7. **Gate the model-download tests** behind `CHATWIZARD_SLOW_TESTS` — the
   comment in `scripts/detect-flaky.mjs` has wanted this for a while; they are
   network-dependent and slow, and they belong to a nightly job, not a PR.

## 7. Pitfalls

* **A killed test run leaves an extension host behind.** The next
  `vscode-test` fails with *"Running extension tests from the command line is
  currently only supported if no other instance of Code is running"*. Only the
  `.vscode-test` copies are stale; the developer's own editor must not be
  touched:

  ```powershell
  Get-Process Code | Where-Object { $_.Path -like '*\.vscode-test\*' } | Stop-Process -Force
  ```

* **`--parallel` needs isolation, and the suite has it.** Every server binds
  `listen(0, '127.0.0.1')` and every temp directory has a random suffix, so
  workers do not collide. A new test that writes to a fixed path will pass
  serially and fail under `--parallel` — that is the test's bug, not the
  runner's; `npm run test:fast -- --serial` proves it.
* **`perfHotPaths.e2e.test.ts` must not run under coverage.** It records a CPU
  profile in the same isolate V8 is collecting block coverage for, which
  corrupts both. It stays in the `e2e` label, skips itself under
  `NODE_V8_COVERAGE`, and CI runs it separately (`npm run test:perf`).
  `SEPARATE_SUITES` in `scripts/lib/testTiers.mjs` keeps it out of `test:host`
  too: it has its own timing budgets, which fail on a runner that is executing
  103 other suites concurrently.
* **The classification is conservative.** A `require('vscode')` inside a
  function that never runs still puts the test in the host tier. That is the
  right trade-off: a wrongly-classified fast test fails loudly, a wrongly
  classified host test just costs a boot.
