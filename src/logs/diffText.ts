/**
 * src/logs/diffText.ts
 *
 * Pure text/diff helpers shared by the **source parsers** (which materialize
 * `fileEdit` blocks) and by the **projector** (which turns those blocks into
 * `DiffEvent`s).
 *
 * Historically each Commands-view adapter carried its own copy of this logic
 * (`copilotLogAdapter.countPatchLines`, `clineLogAdapter.buildSearchReplaceDiff`,
 * `aiderLogAdapter.diffBlockFilePath`, …). One pipeline means one copy: a
 * parser stores the raw edit payload on the block, and this module turns it
 * into a renderable unified diff.
 *
 * No file-system or VS Code dependency — safe to import anywhere.
 */

/** A single edit of a VS Code `textEditGroup` payload. */
interface CopilotTextEdit {
    range?: {
        startLineNumber?: number;
        startColumn?: number;
        endLineNumber?: number;
        endColumn?: number;
    };
    text?: string;
}

/** Flatten a `textEditGroup` `edits` payload into one list of edits. */
function flattenEdits(edits: unknown): CopilotTextEdit[] {
    if (!Array.isArray(edits)) { return []; }
    const flat: CopilotTextEdit[] = [];
    for (const group of edits) {
        const groupEdits = Array.isArray(group) ? group : [group];
        for (const edit of groupEdits) {
            if (edit && typeof edit === 'object') { flat.push(edit as CopilotTextEdit); }
        }
    }
    return flat;
}

/**
 * Approximate added/removed line counts of a `textEditGroup` payload.
 * `removed` = number of source lines each edit spans; `added` = number of
 * lines in each replacement text.
 */
export function countEditLines(edits: unknown): { added: number; removed: number } {
    let added = 0;
    let removed = 0;
    for (const edit of flattenEdits(edits)) {
        const startLine = edit.range?.startLineNumber ?? 0;
        const endLine = edit.range?.endLineNumber ?? startLine;
        removed += Math.max(0, endLine - startLine + 1);
        if (typeof edit.text === 'string') {
            added += edit.text.split('\n').length;
        }
    }
    return { added, removed };
}

/**
 * Build a lightweight unified diff from a `textEditGroup`-shaped payload.
 *
 * VS Code Copilot only stores the replacement text (the pre-image is not
 * captured), so this is intentionally a *summarized* patch: one `@@` hunk per
 * edit with the replacement lines rendered as `+`. The Diff Explorer renders
 * this in a markdown viewer rather than handing it to a strict `git apply`.
 */
export function buildEditsDiffText(filePath: string, edits: unknown): string {
    // Strip leading slashes so absolute paths render `--- a/src/a.ts`.
    const rel = (filePath ?? '').replace(/^[/\\]+/, '');
    const lines: string[] = [`--- a/${rel}`, `+++ b/${rel}`, '@@ modified by assistant @@'];

    const flat = flattenEdits(edits);
    if (flat.length === 0) {
        lines.push('+<no inline edit payload captured>');
        return lines.join('\n');
    }
    for (const edit of flat) {
        const startLine = edit.range?.startLineNumber ?? 1;
        const endLine = edit.range?.endLineNumber ?? startLine;
        lines.push(`@@ -L${startLine},L${endLine} @@`);
        if (typeof edit.text === 'string') {
            for (const line of edit.text.split('\n')) { lines.push(`+${line}`); }
        } else {
            lines.push('+<empty replacement>');
        }
    }
    return lines.join('\n');
}

/**
 * Unified diff text for a `fileEdit` block.
 *
 * The block is the single record of an edit, so every consumer that wants to
 * *show* the change (the projector's `DiffEvent`, the Markdown and HTML exports)
 * derives it the same way: a literal patch when the tool logged one, otherwise a
 * diff built from the raw `textEditGroup`-shaped `edits`.
 *
 * Returns `undefined` when the block carries no renderable change (a create /
 * delete / mkdir has no pre-image to diff).
 */
export function fileEditDiffText(block: {
    filePath: string;
    diffText?: string;
    edits?: Array<{ startLine?: number; endLine?: number; text?: string }>;
}): string | undefined {
    if (block.diffText && block.diffText.trim().length > 0) { return block.diffText; }
    if (!Array.isArray(block.edits) || block.edits.length === 0) { return undefined; }
    return buildEditsDiffText(block.filePath, [block.edits.map((edit) => ({
        range: {
            startLineNumber: edit.startLine,
            endLineNumber: edit.endLine,
        },
        text: edit.text,
    }))]);
}

/**
 * Count `+`/`-` lines in a free-form patch text — for any tool that hands us a
 * literal patch/diff argument. A best-effort approximation of change size.
 */
export function countPatchLines(patchText: string | undefined): { added: number; removed: number } {
    if (!patchText) { return { added: 0, removed: 0 }; }
    let added = 0;
    let removed = 0;
    for (const line of patchText.split('\n')) {
        if (line.startsWith('+') && !line.startsWith('+++')) { added++; }
        else if (line.startsWith('-') && !line.startsWith('---')) { removed++; }
    }
    return { added, removed };
}


/**
 * Cline's search/replace block:
 *
 *   ------- SEARCH
 *   <old>
 *   =======
 *   <new>
 *   +++++++ REPLACE
 */
const SEARCH_REPLACE_RE = /^\s*-------\s*SEARCH\s*\r?\n([\s\S]*?)\r?\n?\s*=======\s*\r?\n([\s\S]*?)\r?\n?\s*\+{3,}\s*REPLACE\s*$/;

/** Split a Cline search/replace block into its two halves (`undefined` when absent). */
export function parseSearchReplaceBlock(content: string): { search: string; replace: string } | undefined {
    const match = SEARCH_REPLACE_RE.exec(content ?? '');
    return match ? { search: match[1], replace: match[2] } : undefined;
}

/** Build a small unified-diff text from search/replace halves. */
export function buildSearchReplaceDiff(filePath: string, search: string, replace: string): string {
    const searchLines = (search + '\n').split('\n');
    // Drop a single trailing empty element introduced by the joined newline.
    if (searchLines[searchLines.length - 1] === '') { searchLines.pop(); }
    const replaceLines = (replace + '\n').split('\n');
    if (replaceLines[replaceLines.length - 1] === '') { replaceLines.pop(); }

    const lines: string[] = [];
    lines.push(`--- a/${filePath}`);
    lines.push(`+++ b/${filePath}`);
    lines.push(`@@ -${searchLines.length} +${replaceLines.length} @@`);
    for (const line of searchLines) { lines.push(`-${line}`); }
    for (const line of replaceLines) { lines.push(`+${line}`); }
    return lines.join('\n');
}

/** Coarse +/- line counts for a search/replace edit. */
export function countSearchReplaceLines(search: string, replace: string): { added: number; removed: number } {
    const removed = search.split('\n').filter((line) => line.trim().length > 0).length;
    const added = replace.split('\n').filter((line) => line.trim().length > 0).length;
    return { added, removed };
}

/**
 * File path a patch block applies to.
 *
 * Understands the three header families ChatWizard's sources actually write:
 *
 *   - unified diff — `--- a/<path>` / `+++ b/<path>` (git's `a/`/`b/` prefix and
 *     any trailing timestamp stripped);
 *   - `diff --git a/<path> b/<path>`;
 *   - the **`*** Begin Patch`** format Copilot's agent host (and Codex) use, whose
 *     per-file headers are `*** Add File: <path>`, `*** Update File: <path>`,
 *     `*** Delete File: <path>` and `*** Move to: <path>`.
 *
 * Returning the path instead of `undefined` matters for the Diff Explorer: an
 * `apply_patch` call carrying only patch text has no `path` argument, so every
 * such change used to be grouped under `(unknown)` — 4 of them in one Selling
 * chat, with the real file named in the patch header.
 *
 * Returns `undefined` when the block has no recognisable header.
 */
export function diffBlockFilePath(diffText: string): string | undefined {
    for (const rawLine of (diffText ?? '').split('\n')) {
        const line = rawLine.trimEnd();

        // `*** Add File: src/a.ts` / `*** Update File:` / `*** Delete File:` /
        // `*** Move to:` (Copilot agent host, Codex).
        const marker = /^\*{3}\s+(?:Add File|Update File|Delete File|Move to|Rename to)\s*:\s*(.+)$/.exec(line.trim());
        if (marker) {
            const value = marker[1].trim();
            if (value.length > 0 && value !== '/dev/null') { return value; }
        }

        // `diff --git a/src/a.ts b/src/a.ts` — the *old* path is the one the
        // change is attributed to (a rename keeps resolving to the file it came from).
        if (line.startsWith('diff --git ')) {
            const match = /^diff --git\s+[ab]\/(.+?)\s+[ab]\/(.+)$/.exec(line.trim());
            if (match) { return match[1].trim(); }
        }

        for (const prefix of ['+++ ', '--- ']) {
            if (!line.startsWith(prefix)) { continue; }
            let value = line.slice(prefix.length);
            const tab = value.indexOf('\t');
            if (tab >= 0) { value = value.slice(0, tab); }
            const match = /^[ab]\/(.+)$/.exec(value.trim());
            const filePath = (match ? match[1] : value.trim()).trim();
            if (filePath.length > 0 && filePath !== '/dev/null') { return filePath; }
        }
    }
    return undefined;
}

/**
 * Diff text a `fileEdit` block stands for, when it carries a raw edit payload.
 * Returns `undefined` when nothing can be rendered.
 */
export function fileEditBlockDiffText(filePath: string, edits: unknown): string | undefined {
    if (!Array.isArray(edits) || edits.length === 0) { return undefined; }
    const text = buildEditsDiffText(filePath, edits);
    return text.trim().length > 0 ? text : undefined;
}
