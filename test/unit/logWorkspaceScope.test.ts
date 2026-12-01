/**
 * test/unit/logWorkspaceScope.test.ts
 *
 * The workspace scope is what keeps the Commands view on the open repository —
 * and what keeps its row budget on *that* repository. These tests pin the
 * predicate (`workspacePathInScope`) and the SQL translation it must agree with
 * (`workspaceScopeClause`), including the path spellings that actually show up
 * in the store (`c:\src\x`, `C:\src\x`, `c:/src/x`).
 */

import * as assert from 'assert';
import * as path from 'path';
import {
    normalizeWorkspacePath,
    workspacePathInScope,
    workspaceScopeClause,
} from '../../src/logs/logWorkspaceScope';

const WINDOWS = process.platform === 'win32';
const root = path.join('C:', 'Repos', 'Mine', 'ChatWizard');

suite('logWorkspaceScope — path normalisation', () => {
    test('a trailing separator is dropped so a root equals its own path', () => {
        assert.strictEqual(normalizeWorkspacePath(`${root}${path.sep}`), normalizeWorkspacePath(root));
    });

    test('either separator flavour normalises to the same key', () => {
        assert.strictEqual(
            normalizeWorkspacePath(root.replace(/\\/g, '/')),
            normalizeWorkspacePath(root)
        );
    });

    test('casing follows the host file system', () => {
        assert.strictEqual(
            normalizeWorkspacePath(root.toUpperCase()) === normalizeWorkspacePath(root.toLowerCase()),
            WINDOWS,
            'Windows compares case-insensitively, POSIX does not'
        );
    });
});

suite('logWorkspaceScope — predicate', () => {
    test('no scope means no restriction', () => {
        assert.strictEqual(workspacePathInScope(root, undefined), true);
        assert.strictEqual(workspacePathInScope(root, []), true);
    });

    test('unattributable events are kept', () => {
        assert.strictEqual(workspacePathInScope(undefined, [root]), true);
        assert.strictEqual(workspacePathInScope('', [root]), true);
    });

    test('the root itself and anything below it is in scope', () => {
        assert.strictEqual(workspacePathInScope(root, [root]), true);
        assert.strictEqual(workspacePathInScope(path.join(root, 'src', 'logs'), [root]), true);
    });

    test('a sibling with a shared prefix is out of scope', () => {
        assert.strictEqual(workspacePathInScope(`${root}-legacy`, [root]), false);
        assert.strictEqual(workspacePathInScope(path.join('C:', 'Repos', 'Other'), [root]), false);
    });

    test('the root may be given with a trailing separator', () => {
        assert.strictEqual(workspacePathInScope(path.join(root, 'docs'), [`${root}${path.sep}`]), true);
    });

    test('one of several roots is enough', () => {
        const other = path.join('C:', 'Repos', 'Mine', 'analytics');
        assert.strictEqual(workspacePathInScope(other, [root, other]), true);
    });
});

suite('logWorkspaceScope — SQL clause', () => {
    test('no scope produces no clause', () => {
        assert.strictEqual(workspaceScopeClause(undefined), undefined);
        assert.strictEqual(workspaceScopeClause([]), undefined);
    });

    test('unattributable rows stay selectable', () => {
        const scope = workspaceScopeClause([root]);
        assert.ok(scope);
        assert.match(scope.clause, /workspace_path IS NULL/);
        assert.match(scope.clause, /workspace_path = ''/);
    });

    test('each root is matched exactly and as a prefix', () => {
        const scope = workspaceScopeClause([root]);
        assert.ok(scope);

        // The clause matches what `normalizeWorkspacePath` produces, in both
        // separator flavours, so `c:\x`, `C:\x` and `c:/x` all resolve. The
        // patterns are LIKE literals, so metacharacters are escaped.
        const escape = (literal: string): string => literal.replace(/[\\%_]/g, (m) => `\\${m}`);
        const normalized = normalizeWorkspacePath(root);
        const expected = [
            escape(normalized),
            `${escape(normalized)}${escape(path.sep)}%`,
        ];
        const forward = normalized.replace(/\\/g, '/');
        if (forward !== normalized) {
            expected.push(escape(forward), `${escape(forward)}/%`);
        }

        assert.deepStrictEqual(scope.params, expected);
        assert.match(scope.clause, /LIKE \? ESCAPE '\\'/);
    });

    test('duplicate roots collapse so the query does not grow', () => {
        const withSeparator = `${root}${path.sep}`;
        const duplicate = root.replace(/\\/g, '/');
        const scope = workspaceScopeClause([root, withSeparator, duplicate]);
        assert.ok(scope);

        const unique = workspaceScopeClause([root]);
        assert.ok(unique);
        assert.deepStrictEqual(scope.params, unique.params);
    });

    test('LIKE metacharacters in a root are escaped', () => {
        const underscored = path.join('C:', 'my_folder', 'app');
        const scope = workspaceScopeClause([underscored]);
        assert.ok(scope);

        const exact = scope.params[0];
        assert.ok(exact.includes('_'), 'the path is kept verbatim…');
        assert.ok(exact.includes('\\_'), '…with the wildcard escaped');
        assert.match(
            exact,
            /^(?:[^\\%_]|\\[\\%_])*$/,
            'every metacharacter carries the escape character'
        );
    });
});
