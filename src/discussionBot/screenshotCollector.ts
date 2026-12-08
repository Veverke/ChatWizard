// src/discussionBot/screenshotCollector.ts
//
// Phase 3 — turns the PNGs a scenario captured into article assets.
//
// Three jobs, all of them pure enough to unit-test with no display:
//
//   1. **Validate** what the scenario produced (`collect`). A screenshot is the
//      article's proof, so a 320-px-wide thumbnail or a 9 MB frame is rejected
//      here instead of being committed and published.
//   2. **Copy** the accepted frames next to the article (`copyToArticleDir`), so
//      `content/discussions/<stem>/` holds exactly what the article shows and can
//      be pruned later without touching the `.md`.
//   3. **Address** them at publish time (`buildRawUrl`). A GitHub Discussion
//      cannot reference a repository-local file, so the published body needs
//      absolute `raw.githubusercontent.com` URLs.
//
// The PNG header is parsed by hand (signature + `IHDR`, 24 bytes) rather than
// adding an image library: the engine must not grow a runtime dependency, and the
// width is the only thing the size rule needs.

import * as fs from 'fs';
import * as path from 'path';
import { toPosixPath } from './docAnalyzer';

// ── Rules ────────────────────────────────────────────────────────────────────

/** Minimum accepted width. Xvfb's 640×480 default is why this rule exists. */
export const MIN_SCREENSHOT_WIDTH = 800;

/** Maximum accepted file size; keeps a clone from growing by tens of megabytes. */
export const MAX_SCREENSHOT_BYTES = 2 * 1024 * 1024;

/** Everything a PNG starts with. */
export const PNG_SIGNATURE: readonly number[] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Signature (8) + chunk length (4) + chunk type (4) + width (4) + height (4). */
const PNG_HEADER_BYTES = 24;

/** Raised when an asset cannot be turned into an article reference. */
export class ScreenshotError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ScreenshotError';
    }
}

// ── Types ────────────────────────────────────────────────────────────────────

/** One accepted screenshot. */
export interface ScreenshotAsset {
    /** File name, e.g. `01-query-typed.png`. */
    name: string;
    /** Absolute path of the captured file. */
    path: string;
    width: number;
    height: number;
    bytes: number;
}

/** Why a file was refused; reported so a silent "no screenshots" cannot happen. */
export interface ScreenshotRejection {
    name: string;
    path: string;
    reason: string;
}

/** Options for {@link collect}. */
export interface CollectOptions {
    /** Called for every refused file, so the caller can log or fail loudly. */
    onReject?: (rejection: ScreenshotRejection) => void;
    /** Minimum width, default {@link MIN_SCREENSHOT_WIDTH}. */
    minWidth?: number;
    /** Maximum size, default {@link MAX_SCREENSHOT_BYTES}. */
    maxBytes?: number;
}

// ── PNG header ───────────────────────────────────────────────────────────────

/**
 * Reads width and height out of a PNG's `IHDR` chunk.
 *
 * Returns `undefined` for anything that is not a well-formed PNG header, which is
 * what lets `collect` reject a truncated or mislabelled file instead of trusting
 * the extension. The CRC is not verified: it is not what makes a frame usable,
 * and the width check that follows is the rule that actually matters.
 */
export function readPngSize(buffer: Buffer): { width: number; height: number } | undefined {
    if (buffer.length < PNG_HEADER_BYTES) { return undefined; }
    for (let index = 0; index < PNG_SIGNATURE.length; index++) {
        if (buffer[index] !== PNG_SIGNATURE[index]) { return undefined; }
    }
    // The IHDR chunk is always first, always 13 bytes long.
    if (buffer.readUInt32BE(8) !== 13) { return undefined; }
    if (buffer.toString('ascii', 12, 16) !== 'IHDR') { return undefined; }

    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    if (width === 0 || height === 0) { return undefined; }
    return { width, height };
}

// ── Collecting ───────────────────────────────────────────────────────────────

/** Ascending file name — zero-padded names (`01`, `02`, `10`) keep article order. */
function compareNames(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Reads a screenshot directory into sorted, validated assets.
 *
 * A missing directory is an empty list, not an error (the gate reports the
 * missing capture); a file that fails a rule is reported through `onReject` and
 * left out. Non-PNG files are ignored entirely — a directory may contain
 * `.DS_Store` or a scenario's log.
 */
export function collect(dir: string, options: CollectOptions = {}): ScreenshotAsset[] {
    const minWidth = options.minWidth ?? MIN_SCREENSHOT_WIDTH;
    const maxBytes = options.maxBytes ?? MAX_SCREENSHOT_BYTES;

    let names: string[];
    try {
        names = fs.readdirSync(dir);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return []; }
        throw error;
    }

    const assets: ScreenshotAsset[] = [];
    const reject = (name: string, filePath: string, reason: string): void => {
        options.onReject?.({ name, path: filePath, reason });
    };

    const pngs = names.filter((entry) => entry.toLowerCase().endsWith('.png')).sort(compareNames);

    for (const name of pngs) {
        const filePath = path.join(dir, name);
        const bytes = fs.statSync(filePath).size;

        if (bytes === 0) {
            reject(name, filePath, 'the file is empty');
            continue;
        }
        if (bytes > maxBytes) {
            reject(name, filePath, `${bytes} bytes exceeds the ${maxBytes}-byte limit`);
            continue;
        }

        const size = readPngSize(fs.readFileSync(filePath));
        if (size === undefined) {
            reject(name, filePath, 'not a valid PNG (the IHDR header could not be read)');
            continue;
        }
        if (size.width < minWidth) {
            reject(name, filePath, `${size.width} px wide is below the ${minWidth} px minimum`);
            continue;
        }

        assets.push({ name, path: filePath, width: size.width, height: size.height, bytes });
    }

    return assets;
}

// ── Publishing the assets next to the article ────────────────────────────────

/**
 * Copies every asset into `targetDir` and returns the repository-relative POSIX
 * paths the article frontmatter records.
 *
 * `relativeTo` is the repository root and is required rather than inferred: this
 * module may not read a global "current directory", which is the same rule that
 * keeps every other module a pure function of its arguments.
 *
 * Overwrites in place, so a rerun of the same topic is idempotent.
 */
export function copyToArticleDir(
    assets: readonly ScreenshotAsset[],
    targetDir: string,
    relativeTo: string,
): string[] {
    fs.mkdirSync(targetDir, { recursive: true });

    return assets.map((asset) => {
        const destination = path.join(targetDir, asset.name);
        fs.copyFileSync(asset.path, destination);
        return toPosixPath(path.relative(relativeTo, destination));
    });
}

// ── Addressing the assets at publish time ────────────────────────────────────

/** Where a published image has to live for a Discussion to render it. */
export interface RawUrlTarget {
    owner: string;
    repo: string;
    /** Branch the merged article and its assets are on. */
    branch: string;
}

/**
 * The absolute URL a published Discussion must use.
 *
 * Images are served from the default branch because that is where the merged
 * article lives (work plan, Open Design Question #6). A leading `./` or `/` is
 * stripped so the URL never contains `//`; an empty path is an error, because a
 * broken image link is worse than a failed publish.
 */
export function buildRawUrl(repoRelativePath: string, target: RawUrlTarget): string {
    const cleaned = toPosixPath(repoRelativePath).trim().replace(/^\.?\/+/, '');
    if (cleaned === '') {
        throw new ScreenshotError('buildRawUrl needs a repository-relative path, but got an empty one');
    }
    return `https://raw.githubusercontent.com/${target.owner}/${target.repo}/${target.branch}/${cleaned}`;
}
