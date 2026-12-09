# Releasing Chat Wizard

*Who cuts a release, in what order, and what every release has to carry.*

Chat Wizard ships through `.github/workflows/release.yml`, triggered by a `v*.*.*` tag. The workflow does the building and the publishing; what it cannot do is write the notes, so this document records the parts a human owns.

---

## The flow

| Step | What happens |
|---|---|
| **1. Version** | Bump `package.json#version` and add a `## [x.y.z] - YYYY-MM-DD` entry to `CHANGELOG.md`, then open a fresh `## [Unreleased]` above it. The entry lists what a *user* can see — see *What the entry is not*. |
| **2. Tag** | `git tag vX.Y.Z && git push origin vX.Y.Z` — or run the workflow by hand with `workflow_dispatch` and the same version. |
| **3. Verify** | `verify-version` fails the run unless the tag (or the dispatch input) matches `package.json`. |
| **4. Insiders smoke test** | `test-insiders` runs the integration suite against VS Code Insiders, so a proposed-API regression is caught before a single VSIX is built. |
| **5. Build** | One VSIX per platform, each on its own runner (`win32-x64`, `linux-x64`, `darwin-arm64`) — `better-sqlite3`'s native binary has to be compiled for the platform it ships to. |
| **6. Publish** | `publish` pushes every VSIX to the VS Code Marketplace and to Open VSX. |

`npm run validate:release` runs as part of `vscode:prepublish`, so packaging bugs (a missing transitive dependency, a proposed API used without declaring it) fail here rather than in a user's extension host.

---

## What the release notes are

Two audiences read the same text, and both read it out of `CHANGELOG.md`:

- **The Marketplace** renders the `CHANGELOG.md` section for the published version as that version's *Changelog* tab.
- **A GitHub Release body** is copied from the same entry.

So the entry is not a commit log — it is the release notes, written for the person who already installed the extension.

---

## What the entry is not

The changelog is read by people who already installed the extension, so it lists only what they can see or feel: features, fixes, behaviour and performance changes. Work that ships to no user — an internal automation pipeline, a build script, a test harness, a sponsorship call-to-action — is not listed there; it lives in its pull request and in `git log`, which is the durable record of it.

---

## Sponsorship footer — required, verbatim, at the bottom of the release body

Every GitHub Release body ends with this footer, so the users most engaged with the project (the ones reading what changed) can find out how to support it without visiting the repository. Copy it exactly:

```md
---

❤️ **Support Chat Wizard**

If Chat Wizard helps you search, understand and reuse AI-assisted development knowledge, consider supporting ongoing development.

[GitHub Sponsors](https://github.com/sponsors/veverke)
```

The footer closes the body — do not follow it with a horizontal rule, or the two merge into one blurred block. `test/unit/sponsorshipVisibility.test.ts` asserts this block is defined here exactly once **and** that `CHANGELOG.md` names no sponsor at all, so the two surfaces cannot drift towards each other: the changelog stays a product log, and the ask lives in the release body.

The Marketplace needs no separate step — it renders the changelog entry, which is exactly why the footer stays out of it.

---

## Where sponsorship is surfaced

Four entry points — three of them files a human edits — which is exactly why one test guards them instead of relying on memory.

| Surface | Where | Who sees it |
|---|---|---|
| Repository **Sponsor** button | `.github/FUNDING.yml` | Anyone on the repository page — GitHub renders the button itself |
| Sponsor badge | `README.md`, in the badge row under the title | Every visitor, above the fold; also the Marketplace listing |
| **❤️ Support Chat Wizard** section | `README.md`, between *Contributing* and *License* | Readers who reached the end of the page — and the table of contents links to it |
| Sponsorship footer | GitHub Release body (template above) | Users who read a release's notes on GitHub |
