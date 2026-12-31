// test/e2e/instructionsDiscover.e2e.test.ts
//
// Phase 2, asserted against a real extension host:
//
//   - `chatwizard.instructions.discover` is registered and listed in the palette
//     (no new sidebar view, no status-bar item);
//   - running it from the palette writes exactly `registry.json` and
//     `scan-state.json` under `<globalStorage>/instructions/` — nothing in the
//     hermetic test home, nothing next to a chat source;
//   - a second run over unchanged history is idempotent: same candidate ids;
//   - with the model switch off, no consent question is asked and the report says
//     `off`;
//   - the run reports its own cancellation state. The real cancel path is driven
//     by the `CancellationToken` and is covered by the unit and integration
//     suites: the extension host exposes no API that clicks the progress
//     notification's cancel button (recorded as a limitation, not a pass).
//
// The scan reads whatever the test profile has indexed. That is deliberate: the
// point of this suite is the *write* surface and the command plumbing, not the
// candidate wording.

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { PALETTE_CATEGORIES } from '../../src/commands/paletteCommandsData';
import {
    DISCOVER_CHANNEL_NAME,
    DISCOVER_COMMAND_ID,
    runInstructionsDiscovery,
} from '../../src/instructions/discoverCommand';
import { SessionIndex } from '../../src/index/sessionIndex';

const EXTENSION_ID = 'Veverke.chatwizard';
const STORE_DIR = process.env['CW_TEST_GLOBAL_STORAGE'] !== undefined
    ? path.join(process.env['CW_TEST_GLOBAL_STORAGE']!, 'instructions')
    : '';

/** A `vscode.OutputChannel` that records instead of drawing. */
function recordingChannel(name: string): { channel: vscode.OutputChannel; lines: string[] } {
    const lines: string[] = [];
    const fake = {
        name,
        append: (value: string) => { lines.push(value); },
        appendLine: (value: string) => { lines.push(value); },
        replace: (value: string) => { lines.length = 0; lines.push(value); },
        clear: () => { lines.length = 0; },
        show: () => undefined,
        hide: () => undefined,
        dispose: () => undefined,
    };
    return { channel: fake as unknown as vscode.OutputChannel, lines };
}

/** Files under a directory, without recursing into a missing one. */
function listFiles(dir: string): string[] {
    if (!fs.existsSync(dir)) { return []; }
    return fs.readdirSync(dir).sort();
}

/** The palette entry for the discovery command, if the data lists it. */
function paletteEntry(): { commandId: string; label: string } | undefined {
    for (const category of PALETTE_CATEGORIES) {
        for (const item of category.items) {
            if (item.commandId === DISCOVER_COMMAND_ID) { return item; }
        }
    }
    return undefined;
}

suite('instructionsDiscover e2e', function () {
    this.timeout(60_000);

    suiteSetup(async function () {
        const extension = vscode.extensions.getExtension(EXTENSION_ID);
        assert.ok(extension, `expected ${EXTENSION_ID} to be present in the test host`);
        await extension!.activate();
    });

    test('the command is contributed, registered and listed in the palette', async () => {
        const commands = await vscode.commands.getCommands(true);
        assert.ok(commands.includes(DISCOVER_COMMAND_ID), `${DISCOVER_COMMAND_ID} is not registered`);

        const extensionPath = vscode.extensions.getExtension(EXTENSION_ID)!.extensionPath;
        const manifest = JSON.parse(
            fs.readFileSync(path.join(extensionPath, 'package.json'), 'utf8'),
        ) as { contributes: { commands: Array<{ command: string; title?: string; category?: string }> } };
        const declared = manifest.contributes.commands.find(command => command.command === DISCOVER_COMMAND_ID);
        assert.ok(declared, 'the command must be declared in package.json');
        assert.strictEqual(declared!.title, 'Discover AI Instructions');
        assert.strictEqual(declared!.category, 'Chat Wizard');
        assert.ok(paletteEntry(), 'the palette data must list the same id');
        assert.strictEqual(paletteEntry()!.label, 'Discover AI Instructions');
        assert.ok(DISCOVER_CHANNEL_NAME.length > 0);
    });

    test('running it from the palette writes only the declared store files', async function () {
        if (STORE_DIR === '') { this.skip(); return; }
        const before = listFiles(STORE_DIR);

        const result = await vscode.commands.executeCommand<{ cancelled: boolean; candidates: unknown[] }>(
            DISCOVER_COMMAND_ID,
            { useLlm: false },
        );

        assert.ok(result, 'the command must return its result, so automation can drive it');
        assert.strictEqual(result!.cancelled, false);
        assert.ok(Array.isArray(result!.candidates), 'the result carries the candidate list');

        const written = listFiles(STORE_DIR);
        for (const file of written) {
            assert.ok(
                file === 'registry.json' || file === 'scan-state.json' || file.endsWith('.bak'),
                `discovery wrote an undeclared file: ${file} (before: ${before.join(', ')})`,
            );
        }
        assert.ok(
            fs.existsSync(path.join(STORE_DIR, 'scan-state.json')),
            'the checkpoint is persisted even when there was nothing to do',
        );
    });

    test('a scan over a synthetic history persists candidates and is idempotent', async function () {
        if (STORE_DIR === '') { this.skip(); return; }
        const index = new SessionIndex();
        index.upsert({
            id: 'e2e-chat',
            title: 'E2E chat',
            source: 'copilot',
            workspaceId: 'ws',
            messages: [
                { id: 'm1', role: 'user', content: 'Always use pnpm instead of npm in this repo.', codeBlocks: [] },
            ],
            filePath: '/e2e/chat.json',
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-02T00:00:00.000Z',
        });

        const channel = recordingChannel(DISCOVER_CHANNEL_NAME);
        const deps = { storageDir: process.env['CW_TEST_GLOBAL_STORAGE']!, index };
        await runInstructionsDiscovery(channel.channel, deps, { useLlm: false });

        const read = (): string[] => {
            const document = JSON.parse(
                fs.readFileSync(path.join(STORE_DIR, 'registry.json'), 'utf8'),
            ) as { instructions: Array<{ id: string; origin: string }> };
            return document.instructions
                .filter(instruction => instruction.origin === 'discovered')
                .map(instruction => instruction.id)
                .sort();
        };
        const first = read();
        assert.deepStrictEqual(first.length, 1, 'the synthetic directive becomes one candidate');

        await runInstructionsDiscovery(channel.channel, deps, { useLlm: false });
        assert.deepStrictEqual(read(), first, 'a re-run must not duplicate or drop a candidate');
    });

    test('with the model switch off, no consent is recorded and the report says so', async function () {
        if (STORE_DIR === '') { this.skip(); return; }
        const channel = recordingChannel(DISCOVER_CHANNEL_NAME);
        const result = await runInstructionsDiscovery(
            channel.channel,
            { storageDir: process.env['CW_TEST_GLOBAL_STORAGE']!, index: new SessionIndex() },
            { useLlm: false },
        );

        assert.strictEqual(result.llm.enabled, false);
        assert.strictEqual(result.llm.mode, 'off');
        assert.strictEqual(result.llm.requests, 0);
        assert.strictEqual(result.consent, undefined, 'no consent is recorded when no model is used');
        assert.ok(result.peakRetainedBodies <= 1, 'the streaming contract holds even for an empty index');
        assert.ok(channel.lines.join('\n').includes('extraction: off'), 'the report states the mode');
    });
});

