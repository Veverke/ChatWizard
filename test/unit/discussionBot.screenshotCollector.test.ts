/**
 * test/unit/discussionBot.screenshotCollector.test.ts
 *
 * Phase 3 — the PNG asset collector.
 *
 * A screenshot is the article's only proof, so the rules pinned here are the ones
 * that keep an unprovable article from shipping:
 *
 *   1. the header is parsed by hand and a file that is not a PNG (or is truncated)
 *      is refused rather than trusted because of its extension;
 *   2. a frame narrower than 800 px is refused — `xvfb-run`'s 640×480 default is
 *      the failure mode this rule exists for;
 *   3. name order is byte order, so `01`, `02`, `10` stay in article order.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    MAX_SCREENSHOT_BYTES,
    MIN_SCREENSHOT_WIDTH,
    PNG_SIGNATURE,
    ScreenshotError,
    buildRawUrl,
    collect,
    copyToArticleDir,
    readPngSize,
} from '../../src/discussionBot/screenshotCollector';
import type { ScreenshotRejection } from '../../src/discussionBot/screenshotCollector';
import { removeTempDir } from '../helpers/fsCleanup';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const tempDirs: string[] = [];

function tempDir(label: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cw-shots-${label}-`));
    tempDirs.push(dir);
    return dir;
}

suiteTeardown(() => {
    for (const dir of tempDirs) { removeTempDir(dir); }
});

/**
 * A minimal but structurally valid PNG header.
 *
 * The collector reads the signature and the `IHDR` chunk only; the pixel data (and
 * the chunk CRC) are irrelevant to every rule it enforces, so the fixture stops
 * after the header.
 */
function pngHeader(width: number, height: number, padding = 16): Buffer {
    const buffer = Buffer.alloc(24 + padding, 0);
    Buffer.from(PNG_SIGNATURE).copy(buffer, 0);
    buffer.writeUInt32BE(13, 8);
    buffer.write('IHDR', 12, 'ascii');
    buffer.writeUInt32BE(width, 16);
    buffer.writeUInt32BE(height, 20);
    return buffer;
}

function writePng(dir: string, name: string, width = 1600, height = 1000): string {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, pngHeader(width, height));
    return file;
}

// ---------------------------------------------------------------------------
// readPngSize
// ---------------------------------------------------------------------------

suite('discussionBot/screenshotCollector — readPngSize', () => {
    test('reads the dimensions of a real header', () => {
        assert.deepStrictEqual(readPngSize(pngHeader(1600, 1000)), { width: 1600, height: 1000 });
    });

    test('refuses a truncated header', () => {
        assert.strictEqual(readPngSize(pngHeader(1600, 1000).subarray(0, 20)), undefined);
    });

    test('refuses a file that is not a PNG', () => {
        const notPng = Buffer.from('this is not a png, whatever the extension says');

        assert.strictEqual(readPngSize(notPng), undefined);
        assert.strictEqual(readPngSize(Buffer.alloc(0)), undefined);
    });

    test('refuses a header whose first chunk is not IHDR', () => {
        const buffer = pngHeader(1600, 1000);
        buffer.write('IDAT', 12, 'ascii');

        assert.strictEqual(readPngSize(buffer), undefined);
    });

    test('refuses a zero-sized image', () => {
        assert.strictEqual(readPngSize(pngHeader(0, 1000)), undefined);
        assert.strictEqual(readPngSize(pngHeader(1600, 0)), undefined);
    });
});

// ---------------------------------------------------------------------------
// collect
// ---------------------------------------------------------------------------

suite('discussionBot/screenshotCollector — collect', () => {
    test('accepts a wide PNG and reports its geometry', () => {
        const dir = tempDir('accept');
        writePng(dir, '01-query.png', 1600, 1000);

        const assets = collect(dir);

        assert.strictEqual(assets.length, 1);
        assert.strictEqual(assets[0].name, '01-query.png');
        assert.strictEqual(assets[0].width, 1600);
        assert.strictEqual(assets[0].height, 1000);
        assert.ok(assets[0].bytes > 0);
        assert.strictEqual(assets[0].path, path.join(dir, '01-query.png'));
    });

    test('sorts by name, so 01, 02, 10 is article order', () => {
        const dir = tempDir('order');
        for (const name of ['10-third.png', '02-second.png', '01-first.png']) { writePng(dir, name); }

        assert.deepStrictEqual(
            collect(dir).map((asset) => asset.name),
            ['01-first.png', '02-second.png', '10-third.png'],
        );
    });

    test('ignores files that are not PNGs', () => {
        const dir = tempDir('mixed');
        writePng(dir, '01-query.png');
        fs.writeFileSync(path.join(dir, 'scenario.log'), 'log\n');
        fs.writeFileSync(path.join(dir, '.DS_Store'), 'junk');

        assert.deepStrictEqual(collect(dir).map((asset) => asset.name), ['01-query.png']);
    });

    test('a missing directory is an empty list', () => {
        assert.deepStrictEqual(collect(path.join(os.tmpdir(), 'cw-shots-does-not-exist')), []);
    });

    test('refuses a frame narrower than the minimum, and says why', () => {
        const dir = tempDir('narrow');
        writePng(dir, '01-tiny.png', MIN_SCREENSHOT_WIDTH - 140, 480);
        const rejections: ScreenshotRejection[] = [];

        const assets = collect(dir, { onReject: (rejection) => rejections.push(rejection) });

        assert.deepStrictEqual(assets, []);
        assert.strictEqual(rejections.length, 1);
        assert.ok(rejections[0].reason.includes(`${MIN_SCREENSHOT_WIDTH} px`), rejections[0].reason);
    });

    test('accepts exactly the minimum width', () => {
        const dir = tempDir('minimum');
        writePng(dir, '01-exact.png', MIN_SCREENSHOT_WIDTH, 600);

        assert.strictEqual(collect(dir).length, 1);
    });

    test('refuses an oversized file before reading it', () => {
        const dir = tempDir('oversized');
        writePng(dir, '01-huge.png');
        const rejections: ScreenshotRejection[] = [];

        // A limit of 10 bytes keeps the test fast and still exercises the branch.
        const assets = collect(dir, { maxBytes: 10, onReject: (rejection) => rejections.push(rejection) });

        assert.deepStrictEqual(assets, []);
        assert.ok(rejections[0].reason.includes('10-byte limit'), rejections[0].reason);
    });

    test('refuses an empty file', () => {
        const dir = tempDir('empty');
        fs.writeFileSync(path.join(dir, '01-empty.png'), '');
        const rejections: ScreenshotRejection[] = [];

        assert.deepStrictEqual(collect(dir, { onReject: (rejection) => rejections.push(rejection) }), []);
        assert.ok(rejections[0].reason.includes('empty'), rejections[0].reason);
    });

    test('refuses a mislabelled file', () => {
        const dir = tempDir('mislabelled');
        fs.writeFileSync(path.join(dir, '01-fake.png'), 'not a png at all, just text');
        const rejections: ScreenshotRejection[] = [];

        assert.deepStrictEqual(collect(dir, { onReject: (rejection) => rejections.push(rejection) }), []);
        assert.ok(rejections[0].reason.includes('not a valid PNG'), rejections[0].reason);
    });

    test('the default size limit is the documented 2 MB', () => {
        assert.strictEqual(MAX_SCREENSHOT_BYTES, 2 * 1024 * 1024);
    });
});

// ---------------------------------------------------------------------------
// copyToArticleDir
// ---------------------------------------------------------------------------

suite('discussionBot/screenshotCollector — copyToArticleDir', () => {
    test('copies the assets and returns repository-relative POSIX paths', () => {
        const root = tempDir('copy');
        const shots = path.join(root, 'shots');
        writePng(shots, '01-query.png');
        writePng(shots, '02-results.png');
        const assets = collect(shots);

        const target = path.join(root, 'content', 'discussions', '2026-12-14-recover-design-decisions');
        const relative = copyToArticleDir(assets, target, root);

        assert.deepStrictEqual(relative, [
            'content/discussions/2026-12-14-recover-design-decisions/01-query.png',
            'content/discussions/2026-12-14-recover-design-decisions/02-results.png',
        ]);
        for (const file of relative) {
            assert.ok(fs.existsSync(path.join(root, ...file.split('/'))), `${file} must exist`);
        }
    });

    test('overwrites in place, so a rerun is idempotent', () => {
        const root = tempDir('copy-again');
        const shots = path.join(root, 'shots');
        writePng(shots, '01-query.png');
        const target = path.join(root, 'article');

        copyToArticleDir(collect(shots), target, root);
        const second = copyToArticleDir(collect(shots), target, root);

        assert.strictEqual(second.length, 1);
        assert.strictEqual(fs.readdirSync(target).length, 1);
    });

    test('an empty asset list creates nothing to copy', () => {
        const root = tempDir('copy-empty');

        assert.deepStrictEqual(copyToArticleDir([], path.join(root, 'article'), root), []);
    });
});

// ---------------------------------------------------------------------------
// buildRawUrl
// ---------------------------------------------------------------------------

suite('discussionBot/screenshotCollector — buildRawUrl', () => {
    const target = { owner: 'Veverke', repo: 'ChatWizard', branch: 'main' };

    test('builds the raw.githubusercontent.com form', () => {
        assert.strictEqual(
            buildRawUrl('content/discussions/x/01-a.png', target),
            'https://raw.githubusercontent.com/Veverke/ChatWizard/main/content/discussions/x/01-a.png',
        );
    });

    test('normalises Windows separators and leading ./ or /', () => {
        for (const input of ['content\\discussions\\x\\01-a.png', './content/discussions/x/01-a.png', '/content/discussions/x/01-a.png']) {
            assert.strictEqual(
                buildRawUrl(input, target),
                'https://raw.githubusercontent.com/Veverke/ChatWizard/main/content/discussions/x/01-a.png',
                input,
            );
        }
    });

    test('an empty path is an error, not a broken image link', () => {
        assert.throws(() => buildRawUrl('   ', target), ScreenshotError);
        assert.throws(() => buildRawUrl('./', target), ScreenshotError);
    });
});
