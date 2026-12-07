// test/e2e/fileHistoryCodeLens.test.ts
//
// Regression guard for issue #110 ("Extension causes high cpu load"): the CPU
// profile showed FileHistoryCodeLensProvider.provideCodeLenses ->
// sessionMentionsFile -> normalisePath -> fs.realpathSync firing once per
// sidecar path. provideCodeLenses is registered for EVERY file
// ({ scheme: 'file' }), so per-path disk I/O here blocks the extension host.
// This suite fails if that I/O creeps back in.

import * as assert from 'assert';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { FileHistoryCodeLensProvider } from '../../src/ui/fileHistoryCodeLens';
import { SessionIndex } from '../../src/index/sessionIndex';
import { SidecarMetadataStore } from '../../src/index/sidecarMetadataStore';
import { Session, SessionMetadata, ExtractedEntities } from '../../src/types/index';
import { normalisePath } from '../../src/utils/pathNormaliser';
import { removeTempDir } from '../helpers/fsCleanup';

// Real fs singleton — sinon must patch THIS object so the production
// `fs.realpathSync` calls (through tsc's __importStar getters) are observed.
const realFs: any = require('fs');

function makeSession(overrides: Partial<Session> & Pick<Session, 'id'>): Session {
    return {
        title: 'Test Session',
        source: 'copilot',
        workspaceId: 'ws',
        workspacePath: '/home/user/project',
        messages: [],
        filePath: `/tmp/${overrides.id}.jsonl`,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        ...overrides,
    };
}

function entities(filePaths: string[]): ExtractedEntities {
    return { filePaths, functionNames: [], errors: [], decisions: [] };
}

function asDoc(uri: vscode.Uri): vscode.TextDocument {
    return { isUntitled: false, uri } as unknown as vscode.TextDocument;
}

suite('FileHistoryCodeLensProvider — regression #110 (no per-path fs.realpathSync)', () => {
    let tmpDir: string;
    let openedFile: string;
    let spy: sinon.SinonSpy;
    let prevSetting: boolean | undefined;

    setup(async () => {
        tmpDir = realFs.mkdtempSync(path.join(os.tmpdir(), 'cw-110-lens-'));
        openedFile = path.join(tmpDir, 'opened.ts');
        realFs.writeFileSync(openedFile, 'export const x = 1;\n');
        const cfg = vscode.workspace.getConfiguration('chatwizard');
        prevSetting = cfg.get<boolean>('codeLens.enabled');
        try { await cfg.update('codeLens.enabled', true, vscode.ConfigurationTarget.Global); } catch { /* default is true */ }
        spy = sinon.spy(realFs, 'realpathSync');
    });

    teardown(async () => {
        try { spy.restore(); } catch { /* noop */ }
        const cfg = vscode.workspace.getConfiguration('chatwizard');
        try { await cfg.update('codeLens.enabled', prevSetting ?? true, vscode.ConfigurationTarget.Global); } catch { /* noop */ }
        removeTempDir(tmpDir);
    });

    function buildIndex(sessions: number, pathsPerSession: number): SessionIndex {
        const index = new SessionIndex();
        const cache = new Map<string, SessionMetadata>();
        for (let i = 0; i < sessions; i++) {
            const id = `s${i}`;
            index.upsert(makeSession({ id }));
            const filePaths: string[] = [];
            for (let j = 0; j < pathsPerSession; j++) {
                const f = path.join(tmpDir, `s${i}_f${j}.ts`);
                realFs.writeFileSync(f, 'x');
                filePaths.push(f);
            }
            cache.set(id, { sessionId: id, entities: entities(filePaths) });
        }
        index.setSidecarStore(new SidecarMetadataStore(tmpDir), cache);
        return index;
    }

    test('canary: normalisePath does call fs.realpathSync (guard is wired)', () => {
        const before = spy.callCount;
        normalisePath(openedFile);
        assert.ok(spy.callCount > before, 'sinon must observe fs.realpathSync');
    });

    test('realpathSync calls per pass do not scale with #sessions x #paths', () => {
        const small = new FileHistoryCodeLensProvider(buildIndex(2, 5));    // 10 paths
        const large = new FileHistoryCodeLensProvider(buildIndex(40, 15));  // 600 paths

        const c = spy.callCount; normalisePath(openedFile);
        assert.ok(spy.callCount > c, 'spy must be live before measuring');

        spy.resetHistory();
        const smallLenses = small.provideCodeLenses(asDoc(vscode.Uri.file(openedFile)));
        const smallCalls = spy.callCount;

        spy.resetHistory();
        const largeLenses = large.provideCodeLenses(asDoc(vscode.Uri.file(openedFile)));
        const largeCalls = spy.callCount;

        assert.ok(Array.isArray(smallLenses) && Array.isArray(largeLenses));
        assert.ok(smallCalls <= 1, `expected <=1 realpathSync for the small index, got ${smallCalls}`);
        assert.strictEqual(largeCalls, smallCalls,
            `realpathSync must not grow with input: small=${smallCalls}, large=${largeCalls} (600 paths)`);
        assert.ok(largeCalls < 40 * 15, 'must be well below one call per sidecar path');
    });

    test('emits one lens when a session mentions the file, none when it does not', () => {
        const index = new SessionIndex();
        const cache = new Map<string, SessionMetadata>();
        const target = path.join(tmpDir, 'target.ts');
        index.upsert(makeSession({ id: 'm1' }));
        cache.set('m1', { sessionId: 'm1', entities: entities([path.join(tmpDir, 'other.ts'), target]) });
        index.setSidecarStore(new SidecarMetadataStore(tmpDir), cache);
        const provider = new FileHistoryCodeLensProvider(index);

        const lenses = provider.provideCodeLenses(asDoc(vscode.Uri.file(target)));
        assert.strictEqual(lenses.length, 1);
        assert.strictEqual(lenses[0].command?.command, 'chatwizard.showFileHistory');

        const none = provider.provideCodeLenses(asDoc(vscode.Uri.file(path.join(tmpDir, 'absent.ts'))));
        assert.strictEqual(none.length, 0);
    });
});
