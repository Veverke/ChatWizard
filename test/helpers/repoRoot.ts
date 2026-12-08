/**
 * test/helpers/repoRoot.ts
 *
 * The repository root, for the handful of suites that have to read the repository's
 * own configuration rather than a fixture.
 *
 * `tsc` compiles `test/**` into `out/test/**`, so the layout above a compiled test
 * file is a build detail. Walking up to a marker file is cheaper than hard-coding
 * `..` segments and failing obscurely the day the output moves.
 */

import * as fs from 'fs';
import * as path from 'path';

/** Marker file every per-repository test looks for. */
export const REPOSITORY_MARKER = path.join('.github', 'discussion-bot.yml');

/** Highest number of parent folders walked before giving up. */
const MAX_UPWARD_STEPS = 6;

/**
 * The directory containing {@link REPOSITORY_MARKER}, starting at `startDir`.
 *
 * @param startDir Folder to start from; defaults to the calling module's directory.
 */
export function repositoryRoot(startDir: string = __dirname): string {
    let current = startDir;
    for (let step = 0; step < MAX_UPWARD_STEPS; step++) {
        if (fs.existsSync(path.join(current, REPOSITORY_MARKER))) { return current; }
        const parent = path.dirname(current);
        if (parent === current) { break; }
        current = parent;
    }
    throw new Error(
        `could not find ${REPOSITORY_MARKER} above ${startDir}: this suite has to run inside the repository`,
    );
}
