# Review — `work-plan-sdk-analytics.md` (Automatrics)

_Review date: 28 Nov 2026 · Plan under review: [work-plan-sdk-analytics.md](./work-plan-sdk-analytics.md) (created May 2026)_

---

## 0. Verdict (read this first)

**The thesis survives; roughly 60% of the execution plan does not.**

- ✅ **Still true:** there is no turnkey, VS Code-native analytics SDK. `@vscode/extension-telemetry`
  (v1.5.2, ~163k downloads/week) is still Azure-Monitor-only, still has no auto-capture, no
  derived metrics, and no pluggable backend. The product gap is real.
- ⚠️ **Now much smaller than planned:** VS Code's own `TelemetryLogger` API already does most of
  what Phase 1 budgets as custom work (env capture, PII scrubbing, opt-out gating, debug echo UI,
  unhandled-error capture, flush-on-dispose). Building a hand-rolled `ExtensionAnalytics` on raw
  events duplicates the platform and *weakens* the privacy story.
- ❌ **Now obsolete:** the bespoke CLI transformer (Phase 2) and the "Automatrics" UX-shell
  extension (Phase 4). In Nov 2026 an agent does that codemod better than a 2k-line `ts-morph`
  program, and the author already has a real analytics extension built in a sibling repo
  (`c:\src\_\vscode-extension-analytics`, v1.0.4, packaged `.vsix`, live GitHub Pages dashboard).
  A second extension that only shells out to a CLI is duplicate product surface.
- ❌ **Now factually wrong:** the PostHog rationale. Self-hosting is *officially unsupported*, and
  PostHog moved server ingestion to **capture v1** (Oct 2026); `posthog-node` is 1.7 MB unpacked
  with heavy optional peers. "Wrap `posthog-node`" is no longer the right transport.

**Recommendation:** keep the plan's skeleton (naming, privacy posture, SDK + config + backend
layers), replace Phases 1–4 with the revised v2 in §6: a thin `TelemetrySender`-based SDK, a
≤400 LOC `init` command, a codemod **plus an agent skill**, a dependency-free PostHog v1 transport,
and integration into the *existing* dashboard extension instead of a new one.

---

## 1. Keep / change / drop

| Plan item | Verdict | Why | Replacement |
|---|---|---|---|
| §1.2 auto-capture tables (env + platform) | 🔁 **Change** | `common.*` properties are injected free by `TelemetryLogger` | Depend on `TelemetryLogger`; add only VS Code *extension-lifecycle* metrics it does not provide |
| §1.3 auto-events (`activated`, `first_activated`, `session.started`) | ✅ **Keep** | No platform equivalent; genuinely useful | Same, emitted through `logger.logUsage()` |
| §1.5 `wrapCommand()` (duration, success, errorType) | ✅ **Keep** | `onDidExecuteCommand` was withdrawn in 2019 (#78091) and never re-proposed — no zero-touch hook exists | Same; also wrap `vscode.lm.registerTool` handlers (see §3.9) |
| §1.6 local storage in `globalState` | 🔁 **Change** | `globalState` is a SQLite KV with coalesced async writes; a 500-event array + daily map is write churn and can be lost on crash | JSONL file under `context.globalStorageUri` + periodic compaction (CW's `telemetryRecorder.ts` already proves the pattern) |
| §1.7 telemetry guard (custom code) | ❌ **Drop** | `TelemetryLogger` refuses to call the sender when usage/error telemetry is off, and fires `onDidChangeEnableStates` | Use `logger.isUsageEnabled` / `isErrorsEnabled`; never call the sender directly |
| §1.8 `debug` output channel | ❌ **Drop** | VS Code writes every logged event to the hidden **"Extension Telemetry"** output channel itself (`extHostTelemetry.ts`) | Zero code; document where to look |
| Privacy §"never capture" list | ✅ **Keep** | Best part of the plan | Keep verbatim, and lean on `cleanData()` too |
| Privacy §`enabled` precedence | ❌ **Bug** | `options.enabled ?? setting ?? isTelemetryEnabled` implies the extension setting can override `isTelemetryEnabled`. Docs: "If `isTelemetryEnabled` reports false, even if your setting is enabled, telemetry must not be sent." | `enabled = isTelemetryEnabled && (setting ?? true) && (options.enabled ?? true)` — logical AND, never an override |
| Privacy §generated setting JSON | ❌ **Bug** | Docs require custom telemetry settings be tagged `telemetry` + `usesOnlineServices` so users can filter them in Settings UI | add `"tags": ["telemetry", "usesOnlineServices"]` |
| Phase 2 CLI transformer (`ts-morph`, 12 deliverables) | ❌ **Drop most** | An agent does this transformation for free; `update`/`status`/`todo.md` rot immediately | `init` (config + package.json + `telemetry.json`) ≈ 300 LOC, one-shot codemod, an **agent skill** for semantic `track()` |
| Phase 3 `PostHogTransport` wrapping `posthog-node` | 🔁 **Change** | v6.2.0 = 1.72 MB unpacked, `engines: node ^20.20 \|\| >=22.22`, optional peers `@opentelemetry/api`, `rxjs`, `react-email/render`. Capture endpoint moved to v1 | ~150 LOC dependency-free transport: global `fetch` + `zlib`, `Authorization: Bearer`, per-event results, retry |
| Phase 3 "self-hostable → no vendor lock-in" | ❌ **False now** | PostHog: "self-hosted deployments are officially unsupported"; hobby deploy is BETA, no tagged releases | Say "data-portable" (OTLP export + our own JSONL) instead of "self-hostable" |
| Phase 4 Automatrics extension (UX shell, *no dashboard*) | ❌ **Drop** | The sibling repo already has an activity-bar webview dashboard + `refreshData` + install/rating/GitHub stats; a second extension that only shells out to a CLI is strictly worse | Add an "Instrumentation" section to the existing dashboard extension |
| Phase 5 publish SDK + CLI to npm + Marketplace | ✅ **Keep, re-scoped** | Market entry is the point | Publish the SDK only (`automatrics`); the extension is already published |
| Known platform limitations (uninstall, marketplace totals) | ✅ **Keep** | Still exactly right in 2026 | Optionally: install totals *are* retrievable from public registry APIs (the dashboard does it) — phrase as "not from inside the extension" |


---

## 2. What changed in the ecosystem since May 2026

| Area | May 2026 assumption | Nov 2026 reality (verified) |
|---|---|---|
| VS Code runtime | "Target node18+" | **VS Code 1.148** (25 Nov 2026), bundled **Electron 43.8.10** ⇒ modern Node (22+). Node 18 is EOL. Keep `engines.vscode` low for adoption, but stop targeting Node 18 |
| Platform API | none referenced | `env.createTelemetryLogger(sender, options)` is the sanctioned custom-backend path (docs: authors who don't use Application Insights "can utilize their own custom solution… still required that extension authors respect the user's choice by utilizing `isTelemetryEnabled` and `onDidChangeTelemetryEnabled`") |
| Transparency | not mentioned | Extensions may ship **`telemetry.json`**; `code --telemetry` dumps it for users. Free trust feature the SDK should generate |
| `onDidExecuteCommand` | "no public hook" | Still not finalized — microsoft/vscode#78091 closed Aug 2019 after the proposed API was *removed* (perf + argument-leak concerns). The plan's core assumption holds |
| TypeScript | 5.x era | `typescript@latest` = **7.0.2** (native compiler; `unstable/ast` entrypoints). `ts-morph@28` pins **TS ~6.0.2** and ships 1.5 MB |
| PostHog | "~1M events/mo free, self-hostable, wrap posthog-node" | Free tier still 1M events/mo but **1 project, 1-year retention**; error tracking 100K exceptions; new **capture v1** API (`/i/v1/analytics/events`, Bearer auth, per-event results, gzip/deflate/br/zstd); legacy `/i/v0/e` + `/batch` "will be retired"; **self-hosting officially unsupported** |
| Privacy-first alternatives | not evaluated | **Aptabase** (20k events/mo free, EU/US residency, self-hostable, but *no user identifiers* ⇒ no DAU/retention by design). Good "maximum privacy" backend, not a default |
| AI/agents in VS Code | not in plan | Docs now list **Chat Participants (Deprecated)**; current surfaces are **Language Model Tools**, **MCP integration**, **Agent Host Protocol 1.1.0**. AI extensions are exactly where "did anyone use my feature?" is unknown ⇒ new instrumentation target |
| Prior art / naming | "no package name decided" | npm `vscode-extension-analytics` **exists since 2019** (0.0.4, abandoned fork of extension-telemetry, "customisable transports" — literally this idea). `vsce-analytics` is free but reads like Microsoft's `@vscode/vsce`. **`automatrics` is free** |
| Existing product | plan assumes greenfield | `c:\src\_\vscode-extension-analytics` is live (collector + GH Pages + VS Code webview: marketplace & Open VSX installs, velocity, acceleration, projections, release impact). That repo is the natural home for the "developer UX" layer |

---

## 3. Specific findings — plan text vs. reality

### 3.1 `TelemetryLogger` makes ~half of Phase 1 unnecessary

`extHostTelemetry.ts` → `ExtHostTelemetryLogger` already:

- mixes in `common.*` (`common.extname`, `common.extversion`, `common.vscodemachineid`,
  `common.vscodesessionid`, `common.vscodeversion`, `common.vscodecommithash`, `common.os`,
  `common.platformversion`, `common.product`, `common.uikind`, `common.remotename`,
  `common.nodeArch`);
- runs **`cleanData()`** on every payload — anonymises file paths and redacts secret-looking values
  *line by line* (so a stack trace is not wiped wholesale);
- gates on usage/error enablement and exposes `onDidChangeEnableStates`;
- writes every event to the **"Extension Telemetry"** output channel (the "echo UI");
- captures unhandled extension-host errors (`ignoreUnhandledErrors: false`);
- calls `sender.flush?.()` on dispose.

⇒ The SDK becomes a **`TelemetrySender`**: batching, queueing, transport, retry, pseudonymisation.
A 3-file package, not `core/ + capture/ + storage/ + tracking/ + transport/ + debug/ + types/ + utils/`.

### 3.2 The `enabled` precedence in the privacy section violates VS Code policy

Plan: `options.enabled ?? perExtensionSetting ?? vscode.env.isTelemetryEnabled` ("all three are
checked; any `false` wins" — the prose and the `??` form contradict each other, and `??` does not
mean "any false wins"). Correct: `isTelemetryEnabled` is a **hard gate**; the per-extension setting
and `options.enabled` may only restrict further. Also missing from the generated `package.json`
snippet: `"tags": ["telemetry", "usesOnlineServices"]`.

### 3.3 `globalState` is the wrong store (answers Open Question #3)

`globalState` is a SQLite key/value store with coalesced async flushes; keeping a growing event
array there rewrites the whole array per event and risks losing the tail on crash. Use
`context.globalStorageUri` + append-only JSONL with size/age rotation — CW already ships exactly
this in `src/telemetry/telemetryRecorder.ts` (1 MB / 30-day caps, errors swallowed, never throws).
Aggregates and `dailyActivity` can stay in `globalState`: tiny and bounded.

### 3.4 PostHog transport: three separate problems

1. **`posthog-node` is a poor fit inside an extension** — 1.72 MB unpacked, engine floor
   `^20.20 || >=22.22` (breaks adopters on older VS Code), optional peers that bundlers try to
   resolve (`@opentelemetry/api`, `rxjs`, `react-email/render`).
2. **Endpoint migration:** capture v1 is `POST https://us.i.posthog.com/i/v1/analytics/events`
   with `Authorization: Bearer <project_token>`, `Content-Encoding: gzip|deflate|br|zstd`, body
   `{ created_at, batch: [{ event, uuid (v7), distinct_id, timestamp, options, properties }] }`,
   and a **per-event result map** so only failed events are retried. `$ai_*` events go to
   `/i/v1/ai/events`. Legacy `/i/v0/e` and `/batch` still work but are slated for retirement;
   self-hosted instances older than commit `1d6f4d0` (21 Oct 2026) 404 on v1.
3. **"No vendor lock-in via self-hosting" is no longer true** — claim *data portability* instead,
   and ship an OTLP/HTTP transport so Grafana Cloud / Honeycomb / BetterStack / Datadog work
   without a rewrite.

### 3.5 `machineId` is a cross-extension identifier — pseudonymise it in the SDK

`vscode.env.machineId` / `common.vscodemachineid` is stable per machine and **identical for every
extension**. Sending it raw as PostHog `distinct_id` joins every instrumented extension into one
person profile (and lets any other vendor using the same value join too). Send
`sha256(machineId + "|" + extensionId)[:32]` — stable per extension, useless cross-vendor. Put it
in the SDK (not the transport) so every backend inherits it.

### 3.6 `ts-morph` in a TypeScript 7 world

`ts-morph@28` pins TypeScript `~6.0.2`; `typescript@latest` is the **native 7.0.2** compiler with
`unstable/ast` entrypoints. A CLI that loads the TS compiler API must pin its own copy (fine for a
dev-time tool, 1.5 MB), but "use the project's TypeScript" will break on TS 7 projects. Any
read-only analysis is better done with TS 7 `unstable/ast` or `oxc-parser`; keep `ts-morph` only
where you actually rewrite code. The revised plan avoids most of this surface.

### 3.7 The transformer's core deliverable is now a prompt

Phase 2's value was "wrap every `registerCommand` call and inject `init()`". Any coding agent
(Copilot agent mode, Claude Code, Cline — three of which this very extension analyses) does that
reliably, and can *also* insert the semantic `track()` calls the plan defers to humans
(`automatrics.todo.md`, which rots into a stale checklist immediately). What agents cannot do on
their own is enforce *your* event taxonomy, config schema and backend wiring — that is exactly what
`automatrics init` should guarantee deterministically.

### 3.8 Phase 4 is duplicate product surface

`Veverke.vscode-extension-analytics` already provides: activity-bar container, webview dashboard,
`refreshData`, marketplace/Open VSX/GitHub stats, projections, release impact, competitor compare.
A separate "Automatrics" extension whose only feature is running `npx vsce-analytics init` is a
worse UX than one extension that shows install trends **and** says "this workspace is not
instrumented — run setup". Merge, don't twin.

### 3.9 New, high-value instrumentation target the plan lacks

VS Code's AI surface is now the growth area and its usage is invisible to authors:

- `vscode.lm.registerTool(...)` handlers → same treatment as commands (tool name, duration,
  success, errorType);
- MCP tools the extension contributes (invocation counts, error rates);
- Chat Participants are **deprecated** — do not invest there.

`analytics.wrapTool()` is ~20 LOC and is the most differentiated thing the SDK can offer in 2027
(PostHog even has a free "AI Observability" bucket: 100k events/mo).

### 3.10 Testing plan needs the real host

§1.10/§2.7 assume everything is testable with mocks. With `TelemetryLogger` as the substrate, the
interesting behaviour (gating, common props, PII cleaning, echo UI, flush ordering) lives *inside*
VS Code. Keep pure unit tests for transport/aggregates/pseudonymisation, but acceptance tests must
run in `@vscode/test-electron` — CW already has that harness (`.vscode-test.mjs`, and 1.147/1.148
archives are cached in `.vscode-test\`).

---

## 4. Where the plan remains exactly right

1. **The gap:** no VS Code-aware, turnkey, opinionated analytics SDK. Still true.
2. **Local-first default, no backend required.** Still the best adoption lever.
3. **The "never collect" list** (code, prompts, credentials, paths, command args, error text).
   Keep it as the SDK's public contract *and* as an automated test; `cleanData()` gives a second layer.
4. **Lifecycle metrics nobody else computes:** `activationCount`, `firstActivatedAt`,
   `daysSinceLastActivation`, `isFirstEverActivation`, `currentStreak`.
5. **`wrapCommand()` shape:** `commandId`, `durationMs`, `success`, `errorType` (constructor name only).
6. **Known platform limitations** (no uninstall hook; `deactivate()` fires on every shutdown;
   registry totals only from public APIs) — all still accurate.
7. **Dev-time transformation, not runtime injection** — still true; `onDidExecuteCommand` is still
   not public.
8. **No cross-user dashboard inside the SDK** — PostHog/OTLP/Aptabase own that.

---

## 5. Answers to the plan's Open Questions (all decidable now)

| # | Question | Decision | Evidence |
|---|---|---|---|
| 1 | Package name | **`automatrics`** (free on npm), CLI as `bin` of the same package. Avoid `vsce-*` (reads as Microsoft's `@vscode/vsce`); `vscode-extension-analytics` was taken in 2019 | `registry.npmjs.org/automatrics` → 404; `vscode-extension-analytics` → 0.0.4 since 2019 |
| 2 | Track command arguments | **No.** Ever | Privacy contract; `onDidExecuteCommand` was withdrawn for exactly this leak risk |
| 3 | `globalState` vs file storage | **File** (`globalStorageUri` JSONL) for events; `globalState` only for tiny aggregates | §3.3 |
| 4 | Own Output channel vs host's | **Neither** — use `TelemetryLogger`'s built-in "Extension Telemetry" echo channel; add a private channel only for local-only mode (`automatrics show`) | §3.1 |
| 5 | Self-hosted vs cloud PostHog | **Cloud** for CW. Self-hosting is officially unsupported by PostHog; keep the promise as *portability* (OTLP + JSONL export) | posthog.com/docs/self-host |
| 6 | TS only or TS+JS | **Both** — but this is now a codemod concern, not a product feature | §3.7 |
| 7 | Variable handler references | Moot: agents/codemod handle `registerCommand(id, handler)`, `const handler = async () => …`, `.bind()` etc. | §3.7 |

---

## 6. Revised plan v2 (recommended)

**Effort: ~4–6 focused weeks solo, shippable in 3 increments.** Everything below is additive to the
existing dashboard repo; the SDK lives beside it (`packages/sdk`, `packages/cli`) so versioning and
docs stay together.

### v2-Phase A — SDK core as a `TelemetrySender` (≈1 week)

```
automatrics/
├── package.json          # engines.vscode ^1.85, zero runtime deps, ESM+CJS via tsup
├── src/
│   ├── index.ts          # init(context, options) → Automatrics
│   ├── sender.ts         # implements vscode.TelemetrySender (queue, flush, retry)
│   ├── transport/
│   │   ├── types.ts      # Transport { name; send(batch): Promise<PerEventResult[]> }
│   │   ├── posthogV1.ts  # fetch + gzip, Bearer, per-event results (§3.4)
│   │   ├── otlp.ts       # OTLP/HTTP JSON, endpoint + headers
│   │   └── file.ts       # local-only JSONL sink (default when no backend configured)
│   ├── local.ts          # JSONL ring buffer + aggregates + dailyActivity
│   ├── lifecycle.ts      # activationCount, firstActivatedAt, streaks
│   ├── wrap.ts           # wrapCommand(), wrapTool()
│   ├── pseudonym.ts      # sha256(machineId|extensionId)
│   └── telemetryJson.ts  # generates/updates telemetry.json
└── test/                 # vitest unit + @vscode/test-electron e2e
```

Deliverables:

- [ ] `init()` creates `vscode.env.createTelemetryLogger(sender, { ignoreUnhandledErrors: false,
      additionalCommonProperties: { automatricsExtId: … } })`; never throws, never blocks activation.
- [ ] Auto-events `extension.activated`, `extension.first_activated`, `extension.deactivated` with
      lifecycle props only — everything environmental comes from `common.*`.
- [ ] `wrapCommand()` / `wrapTool()`: `durationMs`, `success`, `errorType`; arguments never captured.
- [ ] Local JSONL store with 1 MB / 30-day rotation (reuse CW's proven logic), `getLocalStats()`.
- [ ] `telemetry.json` written on `init` — declarative list of every event and property the SDK can
      ever send, so `code --telemetry` shows it to users.
- [ ] Hard gate: `isTelemetryEnabled && extensionSetting !== false && options.enabled !== false`.
- [ ] Unit tests (transport/pseudonym/local) + e2e in real VS Code (gating, echo channel, flush on dispose).

### v2-Phase B — `automatrics init` + codemod + agent skill (≈1 week)

- [ ] `npx automatrics init` (< 400 LOC):
  - validate the project (`engines.vscode`, `contributes.commands`);
  - add the `automatrics` dependency; write `automatrics.config.json`;
  - add `enableTelemetry` setting **with** `tags: ["telemetry","usesOnlineServices"]`;
  - write `telemetry.json`; print the README disclosure block;
  - `--dry-run` prints a diff and writes nothing (this replaces `status`).
- [ ] `npx automatrics codemod` — one idempotent pass (`ts-morph`, pinned) that injects `init()` at
      the top of `activate()` and wraps `registerCommand` / `lm.registerTool` handlers. Skips
      already-wrapped nodes; exits non-zero and lists unprovable files for the agent to finish.
- [ ] `automatrics skill` — writes `.github/instructions/automatrics.instructions.md` (plus optional
      `CLAUDE.md` / `.cursor/rules` snippet) describing *how to add semantic `track()` calls*, the
      naming rules, forbidden properties and the privacy contract. This replaces `automatrics.todo.md`
      and `automatrics update`.
- [ ] Explicit non-goals: no `update`, no `status`, no todo generator, no VS Code UX shell.

### v2-Phase C — Backend + dashboard integration (≈1 week)

- [ ] `PostHogV1Transport` (dependency-free) + `OtlpTransport` + `FileTransport`; `posthog-node` is
      **not** a dependency.
- [ ] Offline queue drained on next activation; per-event retry driven by the v1 `results` map.
- [ ] CW pilot: replace the `TelemetryRecorder` wiring with `automatrics.init()` behind
      `chatwizard.enableTelemetry`; keep local-only as the default until a PostHog key exists.
- [ ] Dashboard repo: an "Instrumentation" card in the existing webview — detects
      `automatrics.config.json` / `telemetry.json` in the workspace and offers "Set up analytics"
      (runs the CLI, streams output into the existing log view). **No second extension.**
- [ ] Publish `automatrics@0.1.0`; README with a 5-minute PostHog guide and a migration table from
      `@vscode/extension-telemetry` (`sendTelemetryEvent` → `logUsage`, reporter → sender).

### Optional Phase D — differentiator (only if A–C show traction)

- [ ] `wrapTool()` metrics in the dashboard ("tools never called", p95 duration).
- [ ] `$ai_*` events (token/cost/latency) for extensions that call LLMs — nobody in the VS Code
      ecosystem has this today, and PostHog's AI Observability bucket is free up to 100k events/mo.
- [ ] `automatrics-mcp` server exposing `get_extension_stats`, `list_instrumented_events`,
      `suggest_events` so agents can answer "how is my extension doing?" in chat.

---

## 7. Concrete sketches (what the SDK actually looks like)

**Sender — the entire platform-integration surface:**

```ts
import * as vscode from 'vscode';

export class AutomatricsSender implements vscode.TelemetrySender {
  constructor(
    private readonly queue: EventQueue,      // batching + offline retry
    private readonly distinctId: string,     // pseudonym(machineId, extensionId)
    private readonly ext: { id: string; version: string },
  ) {}

  sendEventData(eventName: string, data?: Record<string, unknown>): void {
    this.queue.push({
      event: eventName,
      distinct_id: this.distinctId,
      timestamp: new Date().toISOString(),
      properties: { ...data, ext_id: this.ext.id, ext_version: this.ext.version },
    });
  }

  sendErrorData(error: Error, data?: Record<string, unknown>): void {
    // VS Code has already run cleanData() over name / message / stack.
    this.queue.push({
      event: 'extension.error',
      distinct_id: this.distinctId,
      timestamp: new Date().toISOString(),
      // privacy default: type only — no message, no stack
      properties: { ...data, error_type: error.name, ext_id: this.ext.id },
    });
  }

  async flush(): Promise<void> { await this.queue.drain(); }
}
```

**Pseudonymisation (must live in the SDK, not the transport):**

```ts
import { createHash } from 'crypto';
export const pseudonym = (machineId: string, extensionId: string): string =>
  createHash('sha256').update(`${machineId}|${extensionId}`).digest('hex').slice(0, 32);
```

**PostHog capture-v1 batch (dependency-free transport):**

```ts
// POST https://us.i.posthog.com/i/v1/analytics/events
const body = {
  created_at: new Date().toISOString(),
  batch: events.map(e => ({
    uuid: uuidv7(),                              // retry per uuid on partial failure
    event: e.event,
    distinct_id: e.distinct_id,
    timestamp: e.timestamp,
    options: { process_person_profile: false },  // anonymous, cheaper, privacy-friendly
    properties: e.properties,
  })),
};
await fetch(url, {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${projectToken}`,
    'Content-Type': 'application/json',
    'Content-Encoding': 'gzip',
    'User-Agent': `automatrics/${version}`,
    'PostHog-Sdk-Info': `automatrics/${version}`,
    'PostHog-Request-Id': crypto.randomUUID(),
    'PostHog-Attempt': String(attempt),
  },
  body: zlib.gzipSync(Buffer.from(JSON.stringify(body))),
});
// retry only uuids whose result !== 'ok'; an empty 200 means "drop, do not retry"
```

**Generated telemetry setting (fixes the two bugs in §3.2):**

```json
"chatwizard.enableTelemetry": {
  "type": "boolean",
  "default": true,
  "tags": ["telemetry", "usesOnlineServices"],
  "description": "Send anonymous usage events to help improve ChatWizard. No code, prompts, file paths or command arguments are ever collected."
}
```

**`telemetry.json`** — VS Code shows it in `code --telemetry`; treat it as the machine-readable twin
of the README disclosure: event names, property names and their classification
(`SystemMetaData` / `EndUserPseudonymizedInformation` / `isMeasurement`). _Action item: confirm the
exact schema against a first-party extension that ships one before writing the generator._

---

## 8. Risks & mitigations (new since May 2026)

| Risk | Impact | Mitigation |
|---|---|---|
| PostHog retires legacy endpoints / evolves v1 | SDK breaks silently | Pin to capture v1 + per-event results; recorded-fixture contract tests; OTLP transport as escape hatch |
| Any SDK dependency bloats the extension | Adopters reject it | Zero runtime dependencies; `fetch` + `zlib` only |
| VS Code changes `TelemetryLogger` (e.g. new cleaning rules) | Behaviour drift | e2e test in real VS Code; the SDK is only a sender, so drift is bounded |
| `ts-morph` breakage on TS 7 projects | Codemod fails | Pin the compiler inside the CLI; treat failure as "hand off to the agent" (non-zero exit + file list) |
| Toolchain rot (TS 7 native compiler, ESM-only) | Package unusable for some adopters | Ship dual ESM+CJS via `tsup`; test against `esbuild`, `webpack`, `tsc` outputs |
| High telemetry opt-out (enterprise, privacy-conscious) | Low signal | Local-first mode, one-time dismissible opt-in, always report "active users", never extrapolate |
| Solo-dev bandwidth (CW + dashboard + SDK) | Nothing ships | 3-week MVP with explicit kill criteria (§9); no Phase 4/5 before traction |

---

## 9. Success criteria & kill criteria (make this explicit)

**Ship v0.1 when:** CW sends real events to PostHog, `code --telemetry` shows `telemetry.json`, and a
second extension (the dashboard itself) is instrumented end-to-end in under 10 minutes.

**Then measure for 8 weeks:**

| Signal | Target | Meaning |
|---|---|---|
| External installs of `automatrics` | ≥ 25 | The gap is real, not imagined |
| Extensions still using it after 30 days | ≥ 60% | Retention beats curiosity |
| Issues/PRs from strangers | ≥ 2 | Onboarding works |
| CW's own DAU/retention data used in a decision | ≥ 1 | The pilot delivered value |

**Kill or park if:** < 10 external installs after 8 weeks, or no third-party issue/PR. In that case keep
the dashboard (it has a real audience and ~zero marginal cost) and publish the SDK only as "the thing
CW uses" — a far cheaper story than a three-layer platform.

---

## 10. Suggested next 5 actions (ordered)

1. Update `work-plan-sdk-analytics.md` in place: mark Phases 2 and 4 as superseded, fix the two
   privacy bugs (§3.2), and link to this review. _(A status banner has already been added there.)_
2. Reserve the npm name `automatrics` (publish a 0.0.1 placeholder) before someone else does.
3. Build v2-Phase A only — sender + local store + pseudonym + `telemetry.json`; wire it into CW
   behind the existing `chatwizard.enableTelemetry` flag.
4. Add `PostHogV1Transport` with recorded-fixture contract tests (no PostHog account needed for those).
5. Only then: `automatrics init` + codemod + skill, and the "Instrumentation" card in the dashboard
   extension. Everything else waits until §9's first row is met.

---

## 11. Sources checked (28 Nov 2026)

- VS Code release notes 1.148 (25 Nov 2026) — https://code.visualstudio.com/updates
- Telemetry extension-author guide (`isTelemetryEnabled` rules, custom setting tags, `telemetry.json`) — https://code.visualstudio.com/api/extension-guides/telemetry
- `@vscode/extension-telemetry` v1.5.2 (API, `common.*` list, 162,754 downloads/week) — npm registry + GitHub README
- `vsce-analytics` (404), `automatrics` (404), `vscode-extension-analytics` (0.0.4, 2019) — npm registry
- PostHog pricing, capture API, capture v1, self-host docs — posthog.com
- `posthog-node@6.2.0` size/engines/peers — npm registry
- `typescript@7.0.2`, `ts-morph@28.0.0` — npm registry
- Aptabase pricing & privacy model — aptabase.com
- VS Code sources: `extHostTelemetry.ts` (gating, cleaning, echo channel, flush), `telemetryUtils.ts` (`cleanData`, redaction), `commonProperties.ts` (`common.machineId`), issue #78091 (`onDidExecuteCommand` withdrawn)
