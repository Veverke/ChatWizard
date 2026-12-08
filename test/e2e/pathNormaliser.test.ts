// test/e2e/pathNormaliser.test.ts
import * as assert from 'assert';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import { normalisePath, cheapNormalisePath, isSamePath, sessionTouchesFile, sessionMentionsFile } from '../../src/utils/pathNormaliser';
import { removeTempDir } from '../helpers/fsCleanup';

// The real fs module singleton. sinon must patch THIS object (not the
// __importStar copy) so the production code's `fs.realpathSync` calls are
// observed -- tsc compiles `import * as fs from 'fs'` into live getters that
// delegate to `require('fs')`.
const realFs: any = require('fs');

suite('pathNormaliser', () => {

    suite('normalisePath', () => {

        test('converts backslashes to forward slashes', () => {
            const result = normalisePath('C:\\Users\\test\\file.ts');
            assert.ok(!result.includes('\\'));
        });

        test('lowercases the drive letter on Windows paths', () => {
            if (process.platform !== 'win32') { return; }   // drive letters only exist on Windows
            const result = normalisePath(__filename);
            // normalisePath lowercases the drive letter (e.g. C:/ → c:/) but not the rest
            assert.match(result, /^[a-z]:\//, 'Drive letter should be normalised to lowercase');
        });

    });

    suite('isSamePath', () => {

        test('same path returns true', () => {
            assert.strictEqual(isSamePath(__filename, __filename), true);
        });

        test('different paths return false', () => {
            assert.strictEqual(isSamePath('/foo/a.ts', '/foo/b.ts'), false);
        });

    });

    suite('sessionTouchesFile', () => {

        test('returns true when file is in importantFiles', () => {
            const result = sessionTouchesFile(
                [normalisePath('/some/file.ts')],
                normalisePath('/some/file.ts'),
            );
            assert.strictEqual(result, true);
        });

        test('returns false when file is not present', () => {
            const result = sessionTouchesFile(
                [normalisePath('/some/other.ts')],
                normalisePath('/some/file.ts'),
            );
            assert.strictEqual(result, false);
        });

        test('returns false for empty list', () => {
            assert.strictEqual(sessionTouchesFile([], normalisePath('/foo.ts')), false);
        });

    });

    suite('sessionMentionsFile', () => {

        test('returns true on exact match', () => {
            const norm = normalisePath('/project/src/index.ts');
            assert.strictEqual(sessionMentionsFile([norm], norm), true);
        });

        test('returns true on suffix match for relative path', () => {
            const abs = normalisePath('/project/docs/intent.md');
            assert.strictEqual(sessionMentionsFile(['docs/intent.md'], abs), true);
        });

        test('returns true on basename match', () => {
            const abs = normalisePath('/project/docs/intent.md');
            assert.strictEqual(sessionMentionsFile(['intent.md'], abs), true);
        });

        test('returns false when no match', () => {
            const abs = normalisePath('/project/src/foo.ts');
            assert.strictEqual(sessionMentionsFile(['bar.ts', 'baz.ts'], abs), false);
        });

        test('returns false for undefined paths', () => {
            assert.strictEqual(sessionMentionsFile(undefined, normalisePath('/foo.ts')), false);
        });

    });

});

// ---------------------------------------------------------------------------
// Regression for issue #110 — "Extension causes high cpu load".
//
// The attached CPU profile showed:
//   provideCodeLenses -> sessionMentionsFile -> normalisePath -> fs.realpathSync
// firing once per candidate path inside the file-history hot loops. The bulk
// matchers must stay pure string comparisons (cheapNormalisePath); only the
// single normalisePath() of the opened file may touch the disk.
// ---------------------------------------------------------------------------
suite('pathNormaliser — regression #110 (no fs.realpathSync in hot loops)', () => {

    let spy: sinon.SinonSpy;
    let tmpDir: string;

    setup(() => {
        tmpDir = realFs.mkdtempSync(path.join(os.tmpdir(), 'cw-110-norm-'));
        spy = sinon.spy(realFs, 'realpathSync');
    });

    teardown(() => {
        try { spy.restore(); } catch { /* already restored */ }
        removeTempDir(tmpDir);
    });

    test('instrumentation canary: normalisePath DOES call fs.realpathSync', () => {
        const file = path.join(tmpDir, 'canary.ts');
        realFs.writeFileSync(file, 'x');
        const before = spy.callCount;
        normalisePath(file);
        assert.ok(spy.callCount > before,
            'sinon must observe fs.realpathSync, otherwise this guard would be blind to regressions');
    });

    test('sessionMentionsFile performs zero fs.realpathSync calls over many real paths', () => {
        // 200 real, existing files that do NOT match, then a matching "needle"
        // placed LAST so ".some()" must scan every candidate.
        const paths: string[] = [];
        for (let i = 0; i < 200; i++) {
            const f = path.join(tmpDir, `f${i}.ts`);
            realFs.writeFileSync(f, 'x');
            paths.push(f);
        }
        const needle = path.join(tmpDir, 'needle.txt');
        realFs.writeFileSync(needle, 'x');
        const query = normalisePath(needle);          // single allowed realpathSync
        paths.push(needle);

        spy.resetHistory();
        const matched = sessionMentionsFile(paths, query);
        assert.strictEqual(matched, true, 'needle should be found');
        assert.strictEqual(spy.callCount, 0,
            `sessionMentionsFile must not call fs.realpathSync (got ${spy.callCount} for ${paths.length} paths)`);
    });

    test('sessionTouchesFile performs zero fs.realpathSync calls', () => {
        const a = path.join(tmpDir, 'a.ts');
        realFs.writeFileSync(a, 'x');
        const query = normalisePath(a);
        spy.resetHistory();
        sessionTouchesFile([a, path.join(tmpDir, 'b.ts')], query);
        assert.strictEqual(spy.callCount, 0, 'sessionTouchesFile must not call fs.realpathSync');
    });

    test('exact match still works for a real absolute path (correctness kept)', () => {
        const file = path.join(tmpDir, 'real.ts');
        realFs.writeFileSync(file, 'x');
        assert.strictEqual(sessionMentionsFile([file], normalisePath(file)), true);
        assert.strictEqual(sessionMentionsFile([file], cheapNormalisePath(file)), true);
    });

});
