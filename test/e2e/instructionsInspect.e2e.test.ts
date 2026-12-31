// test/e2e/instructionsInspect.e2e.test.ts
//
// Phase 1 / P1-E, asserted against a real extension host:
//
//   - `chatwizard.instructions.inspect` is registered (and listed in the palette),
//   - it produces the same report the resolver produces, opens it in its dedicated
//     output channel, and returns the JSON,
//   - `saveJsonTo` is respected and is the *only* path it writes,
//   - two runs over the same workspace produce byte-identical JSON,
//   - an `unknown` harness reports files but claims no applicability.
//
// The workspace is a throw-away tree under the OS temp directory; the user scope
// is whatever the hermetic test home holds, so nothing here depends on the
// developer's real profile.

import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { INSPECT_CHANNEL_NAME, INSPECT_COMMAND_ID, runInstructionsInspect } from '../../src/instructions/inspectCommand';
import type { InspectReport } from '../../src/instructions/report';

const EXTENSION_ID = 'Veverke.chatwizard';
const PROJECT_RULE = 'Always run the full test suite before opening a pull request.';
const SCOPED_RULE = 'Every new pure function gets a unit test.';

/** A `vscode.OutputChannel` that records instead of drawing. */
interface RecordingChannel {
    channel: vscode.OutputChannel;
    lines: string[];
    wasShown(): boolean;
    wasCleared(): boolean;
}

function recordingChannel(): RecordingChannel {
    const lines: string[] = [];
    let shown = false;
    let cleared = false;
    const fake = {
        name: INSPECT_CHANNEL_NAME,
        append: (value: string) => { lines.push(value); },
        appendLine: (value: string) => { lines.push(value); },
        replace: (value: string) => { lines.length = 0; lines.push(value); },
        clear: () => { lines.length = 0; cleared = true; },
        show: () => { shown = true; },
        hide: () => undefined,
        dispose: () => undefined,
    };
    return {
        channel: fake as unknown as vscode.OutputChannel,
        lines,
        wasShown: () => shown,
        wasCleared: () => cleared,
    };
}

/** Content hash of every file under `root`, keyed by normalised path. */
function snapshotTree(root: string): Map<string, string> {
    const snapshot = new Map<string, string>();
    const walk = (dir: string): void => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) { walk(full); continue; }
            snapshot.set(
                full.replace(/\\/g, '/').toLowerCase(),
                crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'),
            );
        }
    };
    walk(root);
    return snapshot;
}

/** Paths created or modified between two snapshots. */
function changedPaths(before: Map<string, string>, after: Map<string, string>): string[] {
    const changed: string[] = [];
    for (const [filePath, hash] of after) {
        if (before.get(filePath) !== hash) { changed.push(filePath); }
    }
    return changed.sort();
}


suite('instructionsInspect (e2e)', function () {
    this.timeout(30_000);

    let tempRoot = '';
    let workspace = '';
    let projectFile = '';
    let scopedFile = '';

    suiteSetup(async () => {
        const extension = vscode.extensions.getExtension(EXTENSION_ID);
        assert.ok(extension, `extension "${EXTENSION_ID}" is not installed in the test host`);
        if (!extension!.isActive) { await extension!.activate(); }
        assert.ok(extension!.isActive, 'the extension did not activate');
    });

    setup(() => {
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-inspect-e2e-'));
        workspace = path.join(tempRoot, 'ws');
        projectFile = path.join(workspace, '.github', 'copilot-instructions.md');
        scopedFile = path.join(workspace, '.github', 'instructions', 'scoped.instructions.md');

        fs.mkdirSync(path.dirname(scopedFile), { recursive: true });
        fs.writeFileSync(projectFile, `# Project\n\n${PROJECT_RULE}\n`, 'utf8');
        fs.writeFileSync(
            scopedFile,
            `---\napplyTo: "src/**/*.ts"\n---\n\n# Scoped\n\n- ${SCOPED_RULE}\n`,
            'utf8',
        );
    });

    teardown(() => {
        if (tempRoot.length > 0) { fs.rmSync(tempRoot, { recursive: true, force: true }); }
    });

    test('the command is registered and listed for the palette', async () => {
        const commands = await vscode.commands.getCommands(true);
        assert.ok(commands.includes(INSPECT_COMMAND_ID), `${INSPECT_COMMAND_ID} is not registered`);
    });

    test('the run reports the documented files, and writes only where the user chose', async () => {
        const exportPath = path.join(tempRoot, 'report.json');
        const before = snapshotTree(tempRoot);

        const json = await vscode.commands.executeCommand(INSPECT_COMMAND_ID, {
            harness: 'copilot',
            workspaceRoot: workspace,
            saveJsonTo: exportPath,
        }) as string;

        assert.ok(typeof json === 'string' && json.length > 0, 'the command must return the report JSON');
        const report = JSON.parse(json) as InspectReport;
        assert.strictEqual(report.harness, 'copilot');
        assert.strictEqual(report.harnessKnown, true);
        assert.strictEqual(report.workspaceRoot, workspace.replace(/\\/g, '/'));

        // Both workspace files are reported, and both rules apply (the second one
        // unconditionally, because no file context was selected).
        const files = report.files.map(file => file.file);
        assert.ok(files.includes('.github/copilot-instructions.md'), `project file missing: ${files.join(', ')}`);
        assert.ok(files.includes('.github/instructions/scoped.instructions.md'), 'scoped file missing');
        assert.ok(
            report.entries.some(entry => entry.wording.includes(PROJECT_RULE) && entry.included),
            'the project rule must be applicable',
        );
        const scoped = report.entries.find(entry => entry.wording.includes(SCOPED_RULE));
        assert.ok(scoped, 'the scoped rule must be reported');
        assert.strictEqual(scoped!.included, false);
        assert.match(scoped!.reason, /no file context/);

        // The export exists and holds exactly what the command returned…
        assert.ok(fs.existsSync(exportPath), 'the report was not saved to the chosen path');
        assert.strictEqual(fs.readFileSync(exportPath, 'utf8'), json);
        // …and it is the only file the run created.
        const changed = changedPaths(before, snapshotTree(tempRoot));
        assert.deepStrictEqual(
            changed,
            [exportPath.replace(/\\/g, '/').toLowerCase()],
            `unexpected writes: ${changed.join(', ')}`,
        );
    });

    test('a file context decides the conditional rule', async () => {
        const exportPath = path.join(tempRoot, 'report-context.json');
        const json = await vscode.commands.executeCommand(INSPECT_COMMAND_ID, {
            harness: 'copilot',
            workspaceRoot: workspace,
            relativePath: 'src/app.ts',
            saveJsonTo: exportPath,
        }) as string;

        const report = JSON.parse(json) as InspectReport;
        assert.strictEqual(report.contextPath, 'src/app.ts');
        const scoped = report.entries.find(entry => entry.wording.includes(SCOPED_RULE));
        assert.ok(scoped, 'the scoped rule must be reported');
        assert.strictEqual(scoped!.included, true);
        assert.match(scoped!.reason, /^conditional: applyTo /);
    });

    test('two runs over the same workspace produce byte-identical JSON', async () => {
        const first = path.join(tempRoot, 'run1.json');
        const second = path.join(tempRoot, 'run2.json');
        const args = { harness: 'copilot', workspaceRoot: workspace };

        const jsonA = await vscode.commands.executeCommand(INSPECT_COMMAND_ID, { ...args, saveJsonTo: first }) as string;
        const jsonB = await vscode.commands.executeCommand(INSPECT_COMMAND_ID, { ...args, saveJsonTo: second }) as string;

        assert.strictEqual(jsonB, jsonA, 'the same workspace must yield the same report');
        assert.strictEqual(fs.readFileSync(second, 'utf8'), fs.readFileSync(first, 'utf8'));
    });

    test('the report text is what the dedicated output channel receives', async () => {
        const recorder = recordingChannel();
        const json = await runInstructionsInspect(recorder.channel, {
            harness: 'claude',
            workspaceRoot: workspace,
            saveJsonTo: path.join(tempRoot, 'channel.json'),
        });

        const text = recorder.lines.join('\n');
        assert.ok(recorder.wasCleared(), 'the channel must be cleared before a new report');
        assert.ok(recorder.wasShown(), 'the channel must be revealed');
        assert.match(text, /^harness: claude$/m);
        assert.match(text, /^APPLICABLE \(\d+\)$/m);
        assert.match(text, /^SOURCES CHECKED$/m);
        assert.ok(text.includes('.github/copilot-instructions.md'), 'the channel text must name the workspace file');
        assert.strictEqual((JSON.parse(json) as InspectReport).harness, 'claude');
    });

    test('an unknown harness reports the files but claims no applicability', async () => {
        const exportPath = path.join(tempRoot, 'unknown.json');
        const json = await vscode.commands.executeCommand(INSPECT_COMMAND_ID, {
            harness: 'unknown',
            workspaceRoot: workspace,
            saveJsonTo: exportPath,
        }) as string;

        const report = JSON.parse(json) as InspectReport;
        assert.strictEqual(report.harnessKnown, false);
        assert.deepStrictEqual(report.sets.applicable, []);
        assert.deepStrictEqual(report.sets.loaded, []);
        assert.ok(report.entries.length > 0, 'the rules are still available, just not applicable');
        for (const entry of report.entries) {
            assert.match(entry.reason, /no harness was selected/);
        }
    });
});
