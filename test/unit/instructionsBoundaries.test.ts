// test/unit/instructionsBoundaries.test.ts
//
// Phase 0 / P0-D: the self-containment boundary, enforced as a test rather than a
// review note (work-plan principle P12).
//
// Two things may never appear in the instructions feature or in the priming
// writer:
//   1. an import of the Knowledge Base or the auto-classification feature —
//      "decoupled" is a property of the module graph, not of the docs;
//   2. any dependency on the deprecated Local harness (its profile store, or one
//      of its `chat.use*` switches), which is scheduled for removal.
//
// The scanner is self-tested against an intentionally bad fixture, so a broken
// glob or a regex typo cannot make this suite pass silently.

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

interface Violation {
    file: string;
    line: number;
    detail: string;
}

/** Import targets that would couple the feature to the KB/classification code. */
const FORBIDDEN_IMPORT = /(^|[/\\._-])(kb|classification)/i;

/**
 * Strings that mean "this reads the deprecated Local harness".
 *
 * Written as data rather than inline literals so the boundary list lives in one
 * place and can be extended per phase.
 */
const FORBIDDEN_REFERENCES: readonly string[] = [
    'local-harness',
    'chat.useAgentsMdFile',
    'chat.useNestedAgentsMdFiles',
    'chat.useClaudeMdFile',
    'chat.includeApplyingInstructions',
    'chat.includeReferencedInstructions',
    'chat.useCustomizationsInParentRepositories',
];

/** Import specifier forms: `from '…'`, `require('…')`, `import('…')`. */
const IMPORT_SPECIFIER = /(?:from\s+|require\(\s*|import\(\s*)['"]([^'"]+)['"]/g;

/**
 * Scans one source file's text for boundary violations.
 *
 * Pure (text in, violations out) so the self-test can feed it a hostile fixture.
 */
function scanSource(fileName: string, source: string): Violation[] {
    const violations: Violation[] = [];
    const lines = source.split(/\r?\n/);
    lines.forEach((text, index) => {
        for (const match of text.matchAll(IMPORT_SPECIFIER)) {
            if (FORBIDDEN_IMPORT.test(match[1])) {
                violations.push({ file: fileName, line: index + 1, detail: `imports '${match[1]}'` });
            }
        }
        for (const reference of FORBIDDEN_REFERENCES) {
            if (text.includes(reference)) {
                violations.push({ file: fileName, line: index + 1, detail: `references '${reference}'` });
            }
        }
    });
    return violations;
}

/** Every `.ts` file under `dir`; an absent directory yields an empty list. */
function listTypeScriptFiles(dir: string): string[] {
    if (!fs.existsSync(dir)) { return []; }
    const found: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            found.push(...listTypeScriptFiles(full));
        } else if (entry.name.endsWith('.ts')) {
            found.push(full);
        }
    }
    return found;
}

/** Repository root, derived from the compiled test location (`out/test/unit`). */
const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const INSTRUCTIONS_DIR = path.join(REPO_ROOT, 'src', 'instructions');
const PRIMING_WRITER = path.join(REPO_ROOT, 'src', 'mcp', 'globalInstructions.ts');

function formatViolations(violations: readonly Violation[]): string {
    return violations.map(v => `${v.file}:${v.line} ${v.detail}`).join('\n');
}

suite('instructionsBoundaries', () => {
    test('self-test: the scanner CAN fail on an intentionally bad fixture', () => {
        const bad = [
            "import { KbStore } from '../../analytics/kbStore';",
            "const store = require('../analytics/classificationStore');",
            "const setting = 'chat.useAgentsMdFile';",
            '// reads the local-harness profile store',
        ].join('\n');

        const violations = scanSource('fixture.bad.ts', bad);

        assert.ok(violations.length >= 4, `expected the scanner to flag the fixture, got ${violations.length}`);
        assert.ok(violations.every(v => v.file === 'fixture.bad.ts'));
        assert.ok(violations.some(v => v.detail.includes('kbStore')));
        assert.ok(violations.some(v => v.detail.includes('classificationStore')));
        assert.ok(violations.some(v => v.detail.includes('chat.useAgentsMdFile')));
        assert.ok(violations.some(v => v.detail.includes('local-harness')));
    });

    test('self-test: ordinary code and legitimate imports produce no violations', () => {
        const clean = [
            "import * as path from 'path';",
            "import { normalisePath } from '../utils/pathNormaliser';",
            "import { JsonStore } from './jsonStore';",
            "const heading = '# instructions';",
        ].join('\n');
        assert.deepStrictEqual(scanSource('fixture.good.ts', clean), []);
    });

    test('the scanned set is real (the Phase 0 modules exist)', () => {
        const files = listTypeScriptFiles(INSTRUCTIONS_DIR);
        assert.ok(files.length >= 5, `expected the src/instructions modules, found ${files.length}`);
        for (const required of ['hash.ts', 'paths.ts', 'jsonStore.ts', 'registry.ts', 'manifest.ts']) {
            assert.ok(
                files.some(file => path.basename(file) === required),
                `${required} is missing from src/instructions`,
            );
        }
        assert.ok(fs.existsSync(PRIMING_WRITER), 'the priming writer must exist');
    });

    test('src/instructions/** imports nothing from the KB or the classifier', () => {
        const violations = listTypeScriptFiles(INSTRUCTIONS_DIR).flatMap(file =>
            scanSource(path.relative(REPO_ROOT, file), fs.readFileSync(file, 'utf8')),
        );
        assert.deepStrictEqual(violations, [], `forbidden coupling:\n${formatViolations(violations)}`);
    });

    test('the priming writer imports nothing from the KB, the classifier or the Local harness', () => {
        const violations = scanSource(
            path.relative(REPO_ROOT, PRIMING_WRITER),
            fs.readFileSync(PRIMING_WRITER, 'utf8'),
        );
        assert.deepStrictEqual(violations, [], `forbidden coupling:\n${formatViolations(violations)}`);
    });
});
