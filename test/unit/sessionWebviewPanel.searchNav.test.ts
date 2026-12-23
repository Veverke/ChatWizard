// test/unit/sessionWebviewPanel.searchNav.test.ts
//
// Regression tests for navigating between search hits in the session reader.
//
// Reported regressions:
//   - moving to the next/previous hit did not bring its text into view (or did
//     so only after a visible delay): the active hit used
//     `scrollIntoView({ behavior: 'smooth' })`, and every rapid Enter pressed a
//     new animation that cancelled the previous one;
//   - the reader jumped even when the hit was already on screen;
//   - hits inside a filtered-out turn, a collapsed block chip or a clipped
//     payload box were counted but scrolling to them showed nothing.
//
// The reader is a single inline script shipped from `_getShellHtml()`, so these
// assertions run against the very script the webview executes.

import * as assert from 'assert';
import { SessionWebviewPanel } from '../../src/views/sessionWebviewPanel';

function shellHtml(): string {
    return (SessionWebviewPanel as any)._getShellHtml() as string;
}

/** The embedded source of `function name(…)` up to the start of `nextName`. */
function fnBody(html: string, name: string, nextName: string): string {
    const at = html.indexOf('function ' + name + '(');
    assert.ok(at > -1, `${name} is present`);
    const end = html.indexOf('function ' + nextName + '(', at);
    assert.ok(end > at, `${nextName} follows ${name}`);
    return html.slice(at, end);
}

suite('Session reader – search navigation', () => {
    const html = shellHtml();

    test('activating a hit jumps to it instantly instead of animating', () => {
        const body = fnBody(html, 'setActive', 'runSearch');
        assert.ok(!body.includes('scrollIntoView'), 'no smooth scroll: the next Enter press would cancel it');
        assert.ok(/cwScrollTo\(mk\)/.test(body),
            'the active hit is moved into view through the instant window.scrollTo helper');
    });

    test('a hit that is already on screen does not move the chat', () => {
        const body = fnBody(html, 'setActive', 'runSearch');
        assert.ok(/if \(!cwIsVisible\(mk, true\)\)/.test(body),
            'scrolling is skipped while the matched text is inside the visible area');
        assert.ok(/cwRevealMatch\(mk\)/.test(body),
            'a hit inside a collapsed/clipped container is revealed before scrolling');
    });

    test('navigation only re-styles the previous and the next hit', () => {
        const body = fnBody(html, 'setActive', 'runSearch');
        assert.ok(!body.includes('cwMarks.forEach'),
            'no class churn over every hit — that is what made long result sets lag');
        assert.ok(/_activeMark\.classList\.remove\('cw-active'\)/.test(body),
            'the previously active hit is deactivated');
        assert.ok(/mk\.classList\.add\('cw-active'\)/.test(body), 'the new hit is activated');
    });

    test('message-level hits follow the same visibility rule', () => {
        const body = fnBody(html, 'setActiveMsg', 'walkBody');
        assert.ok(/if \(!cwIsVisible\(el\)\) \{ cwScrollTo\(el\); \}/.test(body),
            'an on-screen turn is left where it is');
        assert.ok(!body.includes('cwMsgMarks.forEach'),
            'no class churn over every matching turn');
    });

    test('visibility honours the sticky toolbar and clipped payload boxes', () => {
        const body = fnBody(html, 'cwIsVisible', 'cwRevealMatch');
        assert.ok(/offsetHeight/.test(body), 'the sticky toolbar height is subtracted from the viewport');
        assert.ok(/elementFromPoint/.test(body),
            'a hit scrolled out of an overflow box is not mistaken for visible');
    });

    test('a hit inside a collapsed block chip is opened before scrolling', () => {
        const body = fnBody(html, 'cwRevealMatch', 'cwScrollTo');
        assert.ok(/tagName === 'DETAILS'/.test(body), 'collapsed <details> chips above the hit are opened');
        assert.ok(/scrollTop \+=/.test(body), 'clipped payload boxes are scrolled to the hit');
    });

    test('turns hidden by the role filter are not counted as hits', () => {
        const body = fnBody(html, 'runSearch', 'navSearch');
        assert.strictEqual(
            (body.match(/if \(!cwIsRendered\(body\)\) \{ return; \}/g) || []).length,
            2,
            'both search stages skip turns that are not rendered'
        );

        const at = html.indexOf("filterPromptsEl.addEventListener('change'");
        assert.ok(at > -1, 'the role filter is wired');
        const handler = html.slice(at, at + 500);
        assert.ok(/if \(srchInput\.value\) \{ runSearch\(srchInput\.value, _entitySearchMode\); \}/.test(handler),
            'changing the filter re-runs the active search so the counter matches what is on screen');
    });
});
