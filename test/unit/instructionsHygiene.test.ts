// test/unit/instructionsHygiene.test.ts
//
// Phase 0 / P0-C: settings, advice and documentation hygiene, as guards.
//
//   1. `chatwizard.llmProvider` is declared (it was read but undiscoverable).
//   2. The stale `chat.instructionsFilesLocations` warning is gone from `src/`:
//      that setting is documented as *additional* locations, it does not govern
//      `~/.copilot/instructions`, so warning about it could only mislead.
//   3. The privacy paragraphs no longer contradict what the extension does: local
//      by default, with model calls only where the user asks for them.
//   4. The legacy `chatwizard.setupGlobalInstructions` command ID survives (D12).

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

const REPO_ROOT = path.join(__dirname, '..', '..', '..');

interface ConfigurationEntry {
    type?: string;
    default?: unknown;
    enum?: unknown[];
}

function readPackageJson(): {
    contributes: {
        configuration:
            | { properties?: Record<string, ConfigurationEntry> }
            | Array<{ properties?: Record<string, ConfigurationEntry> }>;
        commands: Array<{ command: string; title?: string; category?: string }>;
    };
} {
    return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
}

function configurationProperties(): Record<string, ConfigurationEntry> {
    const { configuration } = readPackageJson().contributes;
    const sections = Array.isArray(configuration) ? configuration : [configuration];
    return Object.assign({}, ...sections.map(section => section.properties ?? {})) as Record<
        string,
        ConfigurationEntry
    >;
}

/** Every TypeScript source file under `dir`. */
function listSourceFiles(dir: string): string[] {
    const found: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            found.push(...listSourceFiles(full));
        } else if (entry.name.endsWith('.ts')) {
            found.push(full);
        }
    }
    return found;
}

suite('instructionsHygiene — settings and advice', () => {
    test('chatwizard.llmProvider is declared, discoverable and matches what the client reads', () => {
        const entry = configurationProperties()['chatwizard.llmProvider'];
        assert.ok(entry, 'chatwizard.llmProvider is not declared in package.json');
        assert.strictEqual(entry.type, 'string');
        assert.deepStrictEqual(entry.enum, ['auto', 'vscode', 'cursor']);
        assert.strictEqual(entry.default, 'auto');

        const client = fs.readFileSync(path.join(REPO_ROOT, 'src', 'analytics', 'llmClient.ts'), 'utf8');
        assert.ok(
            client.includes("'llmProvider'"),
            'the declared setting must be the key the LLM client actually reads',
        );
    });

    test('no chat.instructionsFilesLocations advice is left in the source', () => {
        const offenders = listSourceFiles(path.join(REPO_ROOT, 'src'))
            .filter(file => fs.readFileSync(file, 'utf8').includes('chat.instructionsFilesLocations'))
            .map(file => path.relative(REPO_ROOT, file));
        assert.deepStrictEqual(
            offenders,
            [],
            'that setting is an *additional* location, not the governor of ~/.copilot/instructions',
        );
    });

    test('the automatic priming path is gated on the MCP server setting (D3)', () => {
        const writer = fs.readFileSync(
            path.join(REPO_ROOT, 'src', 'mcp', 'globalInstructions.ts'),
            'utf8',
        );
        assert.ok(writer.includes("MCP_SERVER_SETTING = 'mcpServer.enabled'"), 'the gate key must be declared');
        assert.ok(
            writer.includes('skipped-mcp-off'),
            'the writer must have an explicit "MCP is off, so do not install" outcome',
        );
    });
});

suite('instructionsHygiene — privacy wording', () => {
    const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
    const intent = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'intent.md'), 'utf8');

    test('README carries a privacy section that names the model calls', () => {
        assert.ok(readme.includes('## Privacy & how it works'), 'the README privacy section is missing');
        const section = readme.slice(
            readme.indexOf('## Privacy & how it works'),
            readme.indexOf('## Known limitations'),
        );
        assert.ok(section.includes('Model calls'), 'the section must name the outbound model calls');
        assert.ok(section.includes('chatwizard.llmProvider'), 'the section must point at the provider setting');
        assert.ok(section.includes('~/.copilot/instructions'), 'the section must disclose the one file it writes');
    });

    test('docs/intent.md has a privacy section instead of an absolute no-transmission claim', () => {
        assert.ok(intent.includes('## Privacy'), 'docs/intent.md needs an explicit privacy section');
        const forbidden = [
            'no data leaves the machine',
            'js-tiktoken',
            '@anthropic-ai/tokenizer',
            'tokenizer vocab files already present on disk',
        ];
        for (const claim of forbidden) {
            assert.ok(
                !intent.includes(claim),
                `docs/intent.md still makes the stale claim: "${claim}"`,
            );
        }
        assert.ok(intent.includes('chatwizard.llmProvider'), 'the privacy section must name the provider setting');
    });

    test('neither document claims that nothing ever leaves the machine', () => {
        for (const [name, text] of [['README.md', readme], ['docs/intent.md', intent]] as const) {
            assert.ok(
                !/no data (ever )?leaves the machine/i.test(text),
                `${name} still promises that no data leaves the machine`,
            );
        }
    });
});

suite('instructionsHygiene — command inventory', () => {
    test('the legacy setup command ID is still declared and still reachable from the palette', () => {
        const commands = readPackageJson().contributes.commands ?? [];
        const declared = commands.find(command => command.command === 'chatwizard.setupGlobalInstructions');
        assert.ok(declared, 'chatwizard.setupGlobalInstructions is no longer declared in package.json');

        const palette = fs.readFileSync(
            path.join(REPO_ROOT, 'src', 'commands', 'paletteCommandsData.ts'),
            'utf8',
        );
        assert.ok(
            palette.includes("'chatwizard.setupGlobalInstructions'"),
            'chatwizard.setupGlobalInstructions is no longer reachable from the palette',
        );
    });
});
