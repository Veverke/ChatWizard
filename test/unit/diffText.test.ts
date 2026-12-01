/**
 * test/unit/diffText.test.ts
 *
 * Pure diff helpers shared by the parsers (which materialize `fileEdit` blocks)
 * and the projector (which turns those blocks into `DiffEvent`s).
 *
 * The header families matter: the Diff Explorer groups change rows **by file**,
 * so a patch whose file cannot be resolved lands under `(unknown)` and the file
 * it really touched disappears from the tree.
 */

import * as assert from 'assert';
import {
    buildSearchReplaceDiff,
    countPatchLines,
    countSearchReplaceLines,
    diffBlockFilePath,
    fileEditDiffText,
    parseSearchReplaceBlock,
} from '../../src/logs/diffText';

suite('diffText — diffBlockFilePath', () => {
    test('reads the ---/+++ header and strips the a/ b/ prefix', () => {
        assert.strictEqual(
            diffBlockFilePath('--- a/src/app.ts\t2026-01-01 10:00:00\n+++ b/src/app.ts\n@@ -1 +1 @@\n-a\n+b'),
            'src/app.ts'
        );
    });

    test('reads the diff --git header (old path)', () => {
        assert.strictEqual(
            diffBlockFilePath('diff --git a/src/old.ts b/src/new.ts\nindex 111..222 100644'),
            'src/old.ts'
        );
    });

    test('reads the *** Begin Patch markers Copilot’s agent host and Codex write', () => {
        const patch = [
            '*** Begin Patch',
            '*** Add File: docs/notes.md',
            '+# Notes',
            '*** End Patch',
        ].join('\n');
        assert.strictEqual(diffBlockFilePath(patch), 'docs/notes.md');

        assert.strictEqual(diffBlockFilePath('*** Update File: src/a.ts\n@@\n-old\n+new'), 'src/a.ts');
        assert.strictEqual(diffBlockFilePath('*** Move to: src/moved.ts'), 'src/moved.ts');
    });

    test('a create diff resolves the new path (the --- side is /dev/null)', () => {
        assert.strictEqual(
            diffBlockFilePath('--- /dev/null\n+++ b/src/created.ts\n@@ -0,0 +1 @@\n+x'),
            'src/created.ts'
        );
    });

    test('unrecognisable text has no path', () => {
        assert.strictEqual(diffBlockFilePath('just some prose'), undefined);
        assert.strictEqual(diffBlockFilePath(''), undefined);
    });
});

suite('diffText — line stats and rendered diffs', () => {
    test('countPatchLines ignores the ---/+++ headers', () => {
        assert.deepStrictEqual(
            countPatchLines('--- a/a.ts\n+++ b/a.ts\n@@\n-gone\n+kept\n+also kept'),
            { added: 2, removed: 1 }
        );
    });

    test('a search/replace pair renders as a unified diff', () => {
        assert.deepStrictEqual(countSearchReplaceLines('a\nb', 'a\nb\nc'), { added: 3, removed: 2 });

        const text = buildSearchReplaceDiff('src/a.ts', 'const x = 1;', 'const x = 2;');
        assert.ok(text.startsWith('--- a/src/a.ts\n+++ b/src/a.ts'), text);
        assert.ok(text.includes('-const x = 1;'), text);
        assert.ok(text.includes('+const x = 2;'), text);
    });

    test('a Cline ------- SEARCH block is split into its halves', () => {
        const block = ['------- SEARCH', 'old line', '=======', 'new line', '+++++++ REPLACE'].join('\n');
        assert.deepStrictEqual(parseSearchReplaceBlock(block), { search: 'old line', replace: 'new line' });
    });

    test('fileEditDiffText prefers the logged patch, else builds one from edits', () => {
        assert.strictEqual(
            fileEditDiffText({ filePath: 'a.ts', diffText: '*** Update File: a.ts' }),
            '*** Update File: a.ts'
        );

        const fromEdits = fileEditDiffText({
            filePath: 'src/a.ts',
            edits: [{ startLine: 3, endLine: 4, text: 'replacement' }],
        });
        assert.ok(fromEdits && fromEdits.includes('+replacement'), String(fromEdits));

        assert.strictEqual(fileEditDiffText({ filePath: 'a.ts' }), undefined, 'a create has no pre-image');
    });
});
