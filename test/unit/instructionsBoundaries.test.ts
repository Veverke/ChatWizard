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
import * as childProcess from 'child_process';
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
        for (const required of [
            'hash.ts', 'paths.ts', 'jsonStore.ts', 'registry.ts', 'manifest.ts',
            // Phase 2
            'discovery.ts', 'discoveryState.ts', 'discoveryText.ts', 'llm.ts', 'llmPrompt.ts',
            'sessionIndexSource.ts',
        ]) {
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

// ── Phase 1 additions: the read-only core stays read-only, and host-free ──────

/**
 * The only modules of the feature allowed to touch `vscode` (the command wiring).
 *
 * Phase 2 added the discovery command, so the boundary is now a *named list*
 * rather than a single file: the adapters, the scanner, the state store, the LLM
 * seam and the safety lint must still run under plain Node.
 */
const HOST_MODULES: readonly string[] = ['inspectCommand.ts', 'discoverCommand.ts'];

/** Modules that read the filesystem and must therefore never write to it. */
const READ_ONLY_MODULES: readonly string[] = [
    'ingest.ts',
    'effectiveSet.ts',
    'report.ts',
    'ruleSpans.ts',
    'frontmatter.ts',
    'globMatch.ts',
    'ruleKey.ts',
    'formatterStub.ts',
    'textLines.ts',
    // Phase 3: the renderer and the validator are pure functions of their input.
    'formatter.ts',
    'validator.ts',
    'adjudication.ts',
    path.join('adapters', 'types.ts'),
    path.join('adapters', 'fs.ts'),
    path.join('adapters', 'helpers.ts'),
    path.join('adapters', 'index.ts'),
    path.join('adapters', 'copilot.ts'),
    path.join('adapters', 'claude.ts'),
    path.join('adapters', 'codex.ts'),
];

suite('instructionsBoundaries — host-free, read-only core', () => {
    /** Source text of one module of the feature. */
    function readModule(relative: string): string {
        const full = path.join(INSTRUCTIONS_DIR, relative);
        assert.ok(fs.existsSync(full), `expected ${relative} to exist`);
        return fs.readFileSync(full, 'utf8');
    }

    test('only the command-wiring modules import `vscode`', () => {
        const importers = listTypeScriptFiles(INSTRUCTIONS_DIR)
            .filter(file => /from\s+'vscode'|require\(\s*'vscode'\s*\)/.test(fs.readFileSync(file, 'utf8')))
            .map(file => path.basename(file))
            .sort();
        assert.deepStrictEqual(
            importers,
            [...HOST_MODULES].sort(),
            'the adapters, scanner, state store and resolver must run under plain Node, as the fixture tests assume',
        );
    });

    test('no read-only module can write: the seam has no write method and nobody reaches around it', () => {
        const writeCall = /\bwriteFile\b|\bappendFile\b|\bcreateWriteStream\b|\bmkdir\b|\brmSync\b|\bunlink\b/;
        for (const module of new Set(READ_ONLY_MODULES)) {
            const source = readModule(module);
            assert.ok(
                !writeCall.test(source),
                `${module} must not write: Path 1 has no write path at all`,
            );
        }
    });

    test('the read-only modules declare the seam rather than importing `fs` for writes', () => {
        const fsImporters = READ_ONLY_MODULES
            .filter(module => /from\s+'fs'/.test(readModule(module)))
            .map(module => path.basename(module));
        // Only the production seam implementation may import `fs`, and only to read.
        assert.deepStrictEqual(fsImporters, ['fs.ts']);
    });
});


// ── Phase 2 additions: streaming, no embeddings, one cross-feature import ─────

/** Modules that scan chat history and must therefore stay dependency-free. */
const DISCOVERY_MODULES: readonly string[] = [
    'discovery.ts',
    'discoveryText.ts',
    'discoveryState.ts',
    'discoverySource.ts',
    'llm.ts',
    'llmPrompt.ts',
    'sessionIndexSource.ts',
];

suite('instructionsBoundaries — discovery has no memory or feature shortcuts', () => {
    function sourceOf(relative: string): string {
        const full = path.join(INSTRUCTIONS_DIR, relative);
        assert.ok(fs.existsSync(full), `expected ${relative} to exist`);
        return fs.readFileSync(full, 'utf8');
    }

    test('the scan does not call `getAllPrompts()` (it caches every prompt body)', () => {
        // A *call*, not a mention: the modules document why they avoid it.
        const offenders = listTypeScriptFiles(INSTRUCTIONS_DIR)
            .filter(file => /\.getAllPrompts\s*\(/.test(fs.readFileSync(file, 'utf8')))
            .map(file => path.relative(REPO_ROOT, file));
        assert.deepStrictEqual(
            offenders,
            [],
            'discovery must hydrate one body at a time, not materialise the corpus',
        );
    });

    test('no module of the feature depends on an embeddings model', () => {
        const offenders = listTypeScriptFiles(INSTRUCTIONS_DIR)
            .filter(file => fs.readFileSync(file, 'utf8').includes('@xenova/transformers'))
            .map(file => path.relative(REPO_ROOT, file));
        assert.deepStrictEqual(
            offenders,
            [],
            'semantic grouping is Phase 3 work with a deterministic fallback; discovery may not assume an embedding model',
        );
    });

    test('no discovery module reaches for the filesystem or the host directly', () => {
        for (const module of DISCOVERY_MODULES) {
            const source = sourceOf(module);
            assert.ok(!/from\s+'fs'/.test(source), `${module} must write through JsonStore, never fs`);
            assert.ok(!/from\s+'vscode'/.test(source), `${module} must stay host-free`);
        }
    });

    test('the transport is loaded lazily, so a heuristics-only scan needs no host', () => {
        const source = sourceOf('discovery.ts');
        // A static value import would pull `analytics/freeModel` → `vscode` into
        // every heuristics-only run (and into the precision study, which executes
        // under plain Node).
        assert.ok(
            !/import\s+(?!type\b)[^;']*from\s+'\.\/llm(?:\.js)?'/.test(source),
            'discovery.ts must not import the transport at module load: use `import type` or a dynamic import',
        );
        assert.ok(
            /import\(\s*'\.\/llm(?:\.js)?'\s*\)/.test(source),
            'discovery.ts must load the transport dynamically, once, when the model stage is allowed',
        );
        // The pure half stays free of the analytics feature on purpose. Check the
        // import specifiers, not the prose that explains the split.
        assert.ok(
            !/from\s+'[^']*analytics\//.test(sourceOf('llmPrompt.ts')),
            'llmPrompt.ts must stay free of the analytics feature, so it loads under plain Node',
        );
    });

    test('only the documented cross-feature imports exist', () => {
        /** The complete allow-list: target → the modules permitted to import it. */
        const allowed: Record<string, readonly string[]> = {
            'analytics/freeModel': ['llm.ts'],
            'index/sessionIndex': ['sessionIndexSource.ts', 'discoverCommand.ts'],
        };
        const srcDir = path.join(REPO_ROOT, 'src');
        const violations: string[] = [];
        for (const file of listTypeScriptFiles(INSTRUCTIONS_DIR)) {
            const relative = path.relative(INSTRUCTIONS_DIR, file).replace(/\\/g, '/');
            const source = fs.readFileSync(file, 'utf8');
            for (const match of source.matchAll(/from\s+'(\.\.[^']+)'/g)) {
                const resolved = path.resolve(path.dirname(file), match[1]);
                // Imports inside the feature are its own business.
                if (!path.relative(INSTRUCTIONS_DIR, resolved).startsWith('..')) { continue; }
                const target = path.relative(srcDir, resolved).replace(/\\/g, '/');
                // Shared infrastructure — types and utilities — is not a feature.
                if (/^(types|utils)(\/|$)/.test(target)) { continue; }
                if (!(allowed[target] ?? []).includes(relative)) {
                    violations.push(`${relative} imports ${match[1]}`);
                }
            }
        }
        assert.deepStrictEqual(
            violations,
            [],
            `undeclared cross-feature import(s):\n${violations.join('\n')}`,
        );
        assert.ok(/analytics\/freeModel/.test(sourceOf('llm.ts')));
    });
});


// ── Phase 3 additions: validator and formatter are separate, pure and host-free ─

/**
 * The Phase 3 modules, named so the assertions below cannot silently stop applying
 * to one of them.
 */
const PHASE3_MODULES: readonly string[] = ['validator.ts', 'formatter.ts', 'adjudication.ts'];

suite('instructionsBoundaries — validator and formatter', () => {
    function sourceOf(relative: string): string {
        const full = path.join(INSTRUCTIONS_DIR, relative);
        assert.ok(fs.existsSync(full), `expected ${relative} to exist`);
        return fs.readFileSync(full, 'utf8');
    }

    test('neither the validator nor the formatter imports `vscode` or the other tokenizer', () => {
        for (const module of PHASE3_MODULES) {
            const source = sourceOf(module);
            assert.ok(!/from\s+'vscode'|require\(\s*'vscode'\s*\)/.test(source), `${module} must stay host-free`);
            assert.ok(
                !source.includes('analytics/tokenCounter'),
                `${module} must use src/utils/tokenizer.ts — one estimator, one label`,
            );
        }
    });

    test('validator ≠ formatter: neither reaches into the other', () => {
        const validator = sourceOf('validator.ts');
        const formatter = sourceOf('formatter.ts');
        // The validator measures the text the pipeline hands it; it never renders.
        assert.ok(
            !/\brenderInstructions\b|\brenderPreview\b|\bparseRendered\b/.test(validator),
            'validator.ts must not call the renderer: the pipeline composes them',
        );
        // The renderer never validates, and cannot change a finding or a rule.
        assert.ok(
            !/\brunDeterministicChecks\b|\bvalidateInstructions\b|\bbudgetFindings\b|\bevaluateBudget\b/.test(formatter),
            'formatter.ts must not call the validator',
        );
        // One byte counter for the feature, and it lives in the renderer.
        assert.ok(validator.includes('utf8Bytes'), 'the validator reuses the renderer\'s byte counter');
    });

    test('the two modules actually load and run in a plain Node process', () => {
        // The compiled output, not the sources: this is the same code the extension
        // loads, and a `vscode` import anywhere in the graph would make `require`
        // throw `Cannot find module 'vscode'`.
        const formatterPath = path.join(REPO_ROOT, 'out', 'src', 'instructions', 'formatter.js');
        const validatorPath = path.join(REPO_ROOT, 'out', 'src', 'instructions', 'validator.js');
        assert.ok(fs.existsSync(formatterPath), 'expected the compiled formatter (run `npm run build`)');
        assert.ok(fs.existsSync(validatorPath), 'expected the compiled validator (run `npm run build`)');

        const script = [
            `const formatter = require(${JSON.stringify(formatterPath)});`,
            `const validator = require(${JSON.stringify(validatorPath)});`,
            "const formatted = formatter.renderInstructions({",
            "  rules: [{ instructionId: 'a', wording: 'Always write tests.', category: 'testing' }],",
            "  target: 'copilot',",
            '});',
            "if (!formatted.markdown.includes('- Always write tests.')) { throw new Error('render failed'); }",
            'validator.validateInstructions({',
            "  rules: [{ instructionId: 'a', wording: 'Always write tests.' }],",
            '  budget: validator.evaluateBudget({ rendered: formatted.markdown, rules: [] }),',
            '}).then(report => {',
            '  if (report.adjudication.status !== "unavailable") { throw new Error("expected no model"); }',
            '  process.stdout.write("phase3-ok");',
            '});',
        ].join('\n');

        const output = childProcess.execFileSync(process.execPath, ['-e', script], {
            encoding: 'utf8',
            timeout: 30_000,
            windowsHide: true,
        });
        assert.strictEqual(output.trim(), 'phase3-ok');
    });
});

