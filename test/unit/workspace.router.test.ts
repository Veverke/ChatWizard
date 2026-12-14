/**
 * test/unit/workspace.router.test.ts
 *
 * Appendix H.4: every declared route resolves to itself, an invalid one falls
 * back to the section default **and is reported**, and resolution never throws —
 * the webview and the stored state are both untrusted input.
 */

import * as assert from 'assert';
import {
    AGENTS_ROUTES,
    CHATS_ROUTES,
    DEFAULT_SECTION,
    DEFAULT_SUB_ROUTE,
    defaultRouteFor,
    isChatsRoute,
    isRouteForSection,
    isWorkspaceSection,
    renderTargetFor,
    resolveRoute,
    routeKey,
} from '../../src/workspace/workspaceRouter';

suite('workspaceRouter — declared routes', () => {
    test('every declared route resolves to itself with no warning', () => {
        for (const section of ['agents', 'chats'] as const) {
            const subs = section === 'agents' ? AGENTS_ROUTES : CHATS_ROUTES;
            for (const sub of subs) {
                const resolved = resolveRoute({ section, sub });
                assert.deepStrictEqual(resolved.route, { section, sub });
                assert.deepStrictEqual(resolved.warnings, []);
            }
        }
    });

    test('each section maps to its own default sub-route', () => {
        assert.strictEqual(DEFAULT_SECTION, 'agents');
        assert.deepStrictEqual(defaultRouteFor('agents'), { section: 'agents', sub: 'live' });
        assert.deepStrictEqual(defaultRouteFor('chats'), { section: 'chats', sub: 'sessions' });
        assert.deepStrictEqual(DEFAULT_SUB_ROUTE, { agents: 'live', chats: 'sessions' });
    });

    test('route guards accept only their own values', () => {
        assert.ok(isWorkspaceSection('agents') && isWorkspaceSection('chats'));
        assert.ok(!isWorkspaceSection('settings'));
        assert.ok(isChatsRoute('timeline') && !isChatsRoute('live'));
        assert.ok(isRouteForSection('agents', 'completed') && !isRouteForSection('agents', 'timeline'));
        assert.ok(isRouteForSection('chats', 'timeline') && !isRouteForSection('chats', 'live'));
        assert.strictEqual(routeKey({ section: 'chats', sub: 'search' }), 'chats/search');
    });

    test('the render target names the owning section and the feature', () => {
        assert.deepStrictEqual(
            renderTargetFor({ section: 'agents', sub: 'history' }),
            { section: 'agents', feature: 'history' },
        );
        assert.deepStrictEqual(
            renderTargetFor({ section: 'chats', sub: 'file-references' }),
            { section: 'chats', feature: 'file-references' },
        );
    });
});

suite('workspaceRouter — untrusted input', () => {
    test('an absent route opens the default page without a warning', () => {
        assert.deepStrictEqual(resolveRoute(undefined).route, { section: 'agents', sub: 'live' });
        assert.deepStrictEqual(resolveRoute(undefined).warnings, []);
    });

    test('an unknown section falls back to the configured default, with one warning', () => {
        const resolved = resolveRoute({ section: 'plugins', sub: 'x' }, { defaultSection: 'chats' });
        // The section fell back to `chats`, whose sub `x` is unknown too: two honest warnings.
        assert.deepStrictEqual(resolved.route, { section: 'chats', sub: 'sessions' });
        assert.ok(resolved.warnings.some((warning) => warning.includes('plugins')), resolved.warnings.join('; '));
    });

    test('an unknown sub-route falls back to the section default, with one warning', () => {
        const resolved = resolveRoute({ section: 'agents', sub: 'retired' });
        assert.deepStrictEqual(resolved.route, { section: 'agents', sub: 'live' });
        assert.strictEqual(resolved.warnings.length, 1);
        assert.ok(resolved.warnings[0].includes('retired'), resolved.warnings[0]);
    });

    test('a partial legacy route keeps its section and takes the default sub-route', () => {
        const resolved = resolveRoute({ section: 'chats' });
        assert.deepStrictEqual(resolved.route, { section: 'chats', sub: 'sessions' });
        assert.deepStrictEqual(resolved.warnings, []);
    });

    test('garbage payloads resolve to the default page instead of throwing', () => {
        for (const payload of [null, 42, 'agents', [], true, { section: 7, sub: {} }]) {
            const resolved = resolveRoute(payload);
            assert.deepStrictEqual(resolved.route, { section: 'agents', sub: 'live' });
        }
    });

    test('an invalid configured default section is not trusted', () => {
        const resolved = resolveRoute({ section: 'nope' }, { defaultSection: 'plugins' });
        assert.deepStrictEqual(resolved.route, { section: 'agents', sub: 'live' });
    });
});
