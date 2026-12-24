// test/unit/globalInstructions.test.ts
//
// Guards the Chat Wizard priming file for GitHub Copilot:
//   - its content is stable and complete (the four MCP tools it teaches),
//   - the automatic path is opt-OUT (a missing setting means enabled),
//   - a file the user edited is never replaced by the automatic path,
//   - the setting is really declared with `default: true`.

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

import {
    GLOBAL_INSTRUCTIONS_CONTENT,
    GLOBAL_INSTRUCTIONS_FILENAME,
    GLOBAL_INSTRUCTIONS_SETTING,
    decideGlobalInstructionsAction,
    resolveGlobalInstructionsEnabled,
} from '../../src/mcp/globalInstructions';

const MODIFIED_BY_USER = '# my own instructions\n\n- always write tests first\n';

suite('globalInstructions', () => {
    // ── Content ─────────────────────────────────────────────────────────────

    test('content carries the frontmatter Copilot needs to load it', () => {
        const lines = GLOBAL_INSTRUCTIONS_CONTENT.split('\n');
        assert.strictEqual(lines[0], '---');
        assert.strictEqual(lines[4], '---');
        assert.ok(GLOBAL_INSTRUCTIONS_CONTENT.includes('applyTo: "**"'), 'must apply to every file');
        assert.ok(GLOBAL_INSTRUCTIONS_CONTENT.includes('name: '), 'must declare a name');
        assert.ok(GLOBAL_INSTRUCTIONS_CONTENT.includes('description: '), 'must declare a description');
    });

    test('content names every MCP tool it tells the model to call', () => {
        for (const tool of [
            'chatwizard_get_context',
            'chatwizard_search',
            'chatwizard_list_recent',
            'chatwizard_get_session',
        ]) {
            assert.ok(GLOBAL_INSTRUCTIONS_CONTENT.includes(tool), `missing ${tool}`);
        }
    });

    test('content uses LF only (a CRLF rewrite would look like a user edit)', () => {
        assert.ok(!GLOBAL_INSTRUCTIONS_CONTENT.includes('\r'), 'content must not contain CR');
        assert.ok(GLOBAL_INSTRUCTIONS_CONTENT.endsWith('use the tools above.'), 'stable tail');
    });

    test('file name is the Chat Wizard-owned one inside ~/.copilot/instructions', () => {
        assert.strictEqual(GLOBAL_INSTRUCTIONS_FILENAME, 'chatwizard-global.instructions.md');
    });

    // ── Opt-out default ─────────────────────────────────────────────────────

    test('a missing setting means the automatic path is ENABLED (opt-out)', () => {
        assert.strictEqual(resolveGlobalInstructionsEnabled(undefined), true);
    });

    test('explicit true/false are honoured', () => {
        assert.strictEqual(resolveGlobalInstructionsEnabled(true), true);
        assert.strictEqual(resolveGlobalInstructionsEnabled(false), false);
    });

    test('the setting is declared in package.json with default true', () => {
        const pkgPath = path.join(__dirname, '..', '..', '..', 'package.json');
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
            contributes: {
                configuration:
                    | { properties?: Record<string, { type?: string; default?: unknown }> }
                    | Array<{ properties?: Record<string, { type?: string; default?: unknown }> }>;
            };
        };
        // `contributes.configuration` is an array of titled sections in this manifest.
        const sections = Array.isArray(pkg.contributes.configuration)
            ? pkg.contributes.configuration
            : [pkg.contributes.configuration];
        const properties = Object.assign({}, ...sections.map(s => s.properties ?? {})) as Record<
            string,
            { type?: string; default?: unknown }
        >;

        const key = `chatwizard.${GLOBAL_INSTRUCTIONS_SETTING}`;
        const entry = properties[key];
        assert.ok(entry, `${key} is not declared in package.json`);
        assert.strictEqual(entry.type, 'boolean');
        assert.strictEqual(entry.default, true, 'the setting must default to true (opt-out)');
    });

    // ── Write decision ──────────────────────────────────────────────────────

    test('absent file is created', () => {
        assert.strictEqual(
            decideGlobalInstructionsAction(null, GLOBAL_INSTRUCTIONS_CONTENT, { allowReplace: false }),
            'create',
        );
    });

    test('identical file is left alone', () => {
        assert.strictEqual(
            decideGlobalInstructionsAction(GLOBAL_INSTRUCTIONS_CONTENT, GLOBAL_INSTRUCTIONS_CONTENT, { allowReplace: false }),
            'unchanged',
        );
        assert.strictEqual(
            decideGlobalInstructionsAction(GLOBAL_INSTRUCTIONS_CONTENT, GLOBAL_INSTRUCTIONS_CONTENT, { allowReplace: true }),
            'unchanged',
        );
    });

    test('automatic path never replaces a file the user edited', () => {
        assert.strictEqual(
            decideGlobalInstructionsAction(MODIFIED_BY_USER, GLOBAL_INSTRUCTIONS_CONTENT, { allowReplace: false }),
            'skip-modified',
        );
    });

    test('a one-byte difference also counts as a user edit', () => {
        const oneNewlineAway = GLOBAL_INSTRUCTIONS_CONTENT + '\n';
        assert.strictEqual(
            decideGlobalInstructionsAction(oneNewlineAway, GLOBAL_INSTRUCTIONS_CONTENT, { allowReplace: false }),
            'skip-modified',
        );
    });

    test('an explicit command run may replace a modified file', () => {
        assert.strictEqual(
            decideGlobalInstructionsAction(MODIFIED_BY_USER, GLOBAL_INSTRUCTIONS_CONTENT, { allowReplace: true }),
            'replace',
        );
    });

    test('an empty file (as some editors leave behind) is treated as modified', () => {
        assert.strictEqual(
            decideGlobalInstructionsAction('', GLOBAL_INSTRUCTIONS_CONTENT, { allowReplace: false }),
            'skip-modified',
        );
    });
});
