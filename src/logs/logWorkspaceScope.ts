/**
 * src/logs/logWorkspaceScope.ts
 *
 * One definition of "this event belongs to that workspace root".
 *
 * The Commands view is scoped to the open workspace(s) — a structural scope,
 * not a user filter (see `src/logs/logFilters.ts`). Until this module existed
 * the scope only lived as a *post-query* predicate: every section pulled the
 * newest N rows of the whole store and then dropped the rows belonging to the
 * other repositories. A busy neighbouring workspace therefore ate the row
 * budget and the active workspace looked almost empty (the Diff Explorer
 * showing a few hundred changes from the last hour while a whole day of edits
 * was missing, because another repo had produced the newest rows).
 *
 * The two halves below must agree:
 *
 *   - `workspacePathInScope` — authoritative predicate (in-memory store +
 *     `matchesWorkspaceScope`, applied again as a safety net after a query);
 *   - `workspaceScopeClause` — its SQL translation, so the store's row cap
 *     applies to the *scoped* set instead of the whole store.
 *
 * The SQL side is deliberately a superset (SQLite's `LIKE` is case-insensitive
 * for ASCII, and both path separators are accepted); the predicate then trims
 * whatever the SQL matched too generously, so no event of the active workspace
 * is ever hidden by the pre-filter.
 */

import * as path from 'path';

/** Windows paths are compared case-insensitively, POSIX paths are not. */
const CASE_INSENSITIVE = process.platform === 'win32';

/**
 * Normalize a workspace path for prefix comparison: one separator flavour,
 * no trailing separator and (on Windows) lower-cased.
 */
export function normalizeWorkspacePath(workspacePath: string): string {
    const normalized = path.normalize((workspacePath ?? '').replace(/[\\/]/g, path.sep));
    // `C:\src\_\ChatWizard\` and `C:\src\_\ChatWizard` are the same root: a
    // trailing separator would make every prefix test fail.
    const trimmed = normalized.replace(/[\\/]+$/, '');
    const canonical = trimmed.length > 0 ? trimmed : normalized;
    return CASE_INSENSITIVE ? canonical.toLowerCase() : canonical;
}

/**
 * Whether an event's workspace path belongs to one of the given roots.
 *
 * Semantics (shared with `matchesWorkspaceScope`):
 *   - no roots → no restriction at all;
 *   - an event without a workspace cannot be attributed → kept (hiding it
 *     would silently drop unsessioned rows that may well belong to the root);
 *   - otherwise the event path must equal a root or sit below it.
 */
export function workspacePathInScope(
    workspacePath: string | undefined,
    workspacePaths: readonly string[] | undefined
): boolean {
    if (!workspacePaths || workspacePaths.length === 0) { return true; }
    if (!workspacePath || workspacePath.length === 0) { return true; }

    const normalized = normalizeWorkspacePath(workspacePath);
    return workspacePaths.some((root) => {
        const normalizedRoot = normalizeWorkspacePath(root);
        if (normalizedRoot.length === 0) { return false; }
        return normalized === normalizedRoot
            || normalized.startsWith(`${normalizedRoot}${path.sep}`);
    });
}

/** Escape the LIKE metacharacters (`\`, `%`, `_`) for an `ESCAPE '\'` pattern. */
function escapeLike(literal: string): string {
    return literal.replace(/[\\%_]/g, (match) => `\\${match}`);
}

/**
 * Store-level counterpart of `workspaceScopeClause` — the in-memory translation
 * of the SQL pre-filter.
 *
 * SQLite matches the scope with `LIKE`, which folds ASCII case and accepts
 * either separator, so the clause is a deliberate **superset** of
 * `workspacePathInScope`; the panels trim the extra rows afterwards with
 * `matchesWorkspaceScope`. The in-memory store used the trimming predicate
 * directly, so the two backends answered the same query differently as soon as
 * a path was stored in another spelling: on POSIX `c:\src\x` (lower-case drive)
 * survived in the SQLite store and was dropped by the fallback, which makes the
 * Commands view depend on whether `better-sqlite3` could be loaded.
 *
 * Same rules as the clause: no scope → no restriction, an unattributable event
 * is kept, otherwise the path must equal a root or sit below it.
 */
export function workspacePathSpellingInScope(
    workspacePath: string | undefined,
    workspacePaths: readonly string[] | undefined
): boolean {
    if (!workspacePaths || workspacePaths.length === 0) { return true; }
    if (!workspacePath || workspacePath.length === 0) { return true; }

    // ASCII-only folding, exactly like SQLite's `LIKE` (it does not fold `İ`→`i`).
    const fold = (value: string): string => value.replace(/[A-Z]/g, (c) => c.toLowerCase());
    const normalized = fold(normalizeWorkspacePath(workspacePath));
    return workspacePaths.some((root) => {
        const normalizedRoot = fold(normalizeWorkspacePath(root));
        if (normalizedRoot.length === 0) { return false; }
        return normalized === normalizedRoot
            || normalized.startsWith(`${normalizedRoot}${path.sep}`);
    });
}

/**
 * The same root in both separator flavours (`c:\src\x` and `c:/src/x`), with
 * the separator each spelling needs for its "below this root" prefix test.
 *
 * Both are emitted unconditionally — see the note in `workspaceScopeClause`.
 */
function separatorVariants(root: string): Array<{ text: string; separator: string }> {
    const variants: Array<{ text: string; separator: string }> = [];
    const seen = new Set<string>();
    for (const variant of [
        { text: root.replace(/\//g, '\\'), separator: '\\' },
        { text: root.replace(/\\/g, '/'), separator: '/' },
    ]) {
        if (variant.text.length === 0 || seen.has(variant.text)) { continue; }
        seen.add(variant.text);
        variants.push(variant);
    }
    return variants;
}

/**
 * SQL translation of `workspacePathInScope` for the `agent_events` table.
 *
 * Returns `undefined` when no scope is set (callers then skip the clause).
 * Each root contributes an exact match plus a "below this root" prefix match,
 * in both separator flavours, because the store keeps paths exactly as the
 * agent tool wrote them (`c:\src\selling`, `C:\src\selling`, `c:/src/selling`
 * are all in the wild).
 *
 * Emitting both flavours matters because `normalizeWorkspacePath` folds the
 * separators to the *host's* `path.sep` first: on macOS/Linux a Windows-spelled
 * root arrives here already as `c:/src/selling`, so an "add the other flavour
 * only when it differs from the normalised one" rule never produced the
 * backslash patterns. The clause then matched no row for a store written on
 * Windows while the trimming predicate kept those rows — the SQLite store and
 * the in-memory fallback disagreed, and the Commands view came up empty.
 */
export function workspaceScopeClause(
    workspacePaths: readonly string[] | undefined,
    column = 'workspace_path'
): { clause: string; params: string[] } | undefined {
    if (!workspacePaths || workspacePaths.length === 0) { return undefined; }

    const roots: string[] = [];
    const seen = new Set<string>();
    for (const root of workspacePaths) {
        const normalized = normalizeWorkspacePath(root);
        if (normalized.length === 0 || seen.has(normalized)) { continue; }
        seen.add(normalized);
        roots.push(normalized);
    }
    if (roots.length === 0) { return undefined; }

    // Unattributable rows are kept, exactly like the predicate does.
    const tests: string[] = [`${column} IS NULL`, `${column} = ''`];
    const params: string[] = [];

    for (const root of roots) {
        for (const variant of separatorVariants(root)) {
            tests.push(`${column} LIKE ? ESCAPE '\\'`);
            params.push(escapeLike(variant.text));
            tests.push(`${column} LIKE ? ESCAPE '\\'`);
            params.push(`${escapeLike(variant.text)}${escapeLike(variant.separator)}%`);
        }
    }

    return { clause: `(${tests.join(' OR ')})`, params };
}
