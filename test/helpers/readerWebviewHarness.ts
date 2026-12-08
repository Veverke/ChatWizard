// test/helpers/readerWebviewHarness.ts
//
// Runs the **real** session-reader `<script>` from the reader shell HTML against
// a tiny, purpose-built DOM, so an end-to-end test can drive the reader the way
// a user does — toggle multi-turn selection, tick turns, click "Copy + Paste" /
// "Remove" — and then hand the messages the script posts to the real extension
// host (clipboard, chat DB, re-render).
//
// Why a shim instead of jsdom: this repository ships no DOM library, and the
// reader only needs elements, classes, attributes, event bubbles and
// `#messages-container` markup parsing. Everything the script does *logically*
// (selection state, button gating, posted messages, `Esc` handling) is the real
// code — only the DOM primitives are local.
//
// The message elements are built by reading the HTML the real
// `renderMessage()`/`renderChunk()` produced, so a renderer change that drops
// `data-msg-idx`, `cw-turn-check` or `cw-copy-turn-btn` makes the harness build
// turns without them and the assertions fail — the guard covers both sides.

export interface FakeClassList {
    add(...classes: string[]): void;
    remove(...classes: string[]): void;
    contains(cls: string): boolean;
    toggle(cls: string, force?: boolean): boolean;
    readonly value: string;
}

export interface FakeElement {
    tagName: string;
    id: string;
    className: string;
    classList: FakeClassList;
    style: Record<string, unknown>;
    disabled: boolean;
    checked: boolean;
    value: string;
    textContent: string;
    innerHTML: string;
    readonly firstChild: FakeElement | null;
    readonly children: FakeElement[];
    parent: FakeElement | null;
    dataset: Record<string, string | null>;
    setAttribute(name: string, value: string): void;
    getAttribute(name: string): string | null;
    hasAttribute(name: string): boolean;
    removeAttribute(name: string): void;
    appendChild(child: FakeElement): FakeElement;
    insertBefore(child: FakeElement): FakeElement;
    removeChild(child: FakeElement): FakeElement;
    remove(): void;
    addEventListener(type: string, handler: (event: FakeEvent) => void): void;
    click(): void;
    matches(selector: string): boolean;
    closest(selector: string): FakeElement | null;
    querySelector(selector: string): FakeElement | null;
    querySelectorAll(selector: string): FakeElement[];
}

export interface FakeEvent {
    type: string;
    target: FakeElement;
    key?: string;
    clientX: number;
    clientY: number;
    preventDefault(): void;
    stopPropagation(): void;
}

class ClassList implements FakeClassList {
    private readonly classes = new Set<string>();
    add(...names: string[]): void { names.forEach(n => { if (n) { this.classes.add(n); } }); }
    remove(...names: string[]): void { names.forEach(n => this.classes.delete(n)); }
    contains(cls: string): boolean { return this.classes.has(cls); }
    toggle(cls: string, force?: boolean): boolean {
        const want = force === undefined ? !this.classes.has(cls) : !!force;
        if (want) { this.classes.add(cls); } else { this.classes.delete(cls); }
        return want;
    }
    reset(value: string): void {
        this.classes.clear();
        String(value).split(/\s+/).filter(Boolean).forEach(c => this.classes.add(c));
    }
    get value(): string { return [...this.classes].join(' '); }
}

/** `data-msg-idx` → `dataset.msgIdx`, exactly like the browser. */
function toDataAttribute(key: string): string {
    return 'data-' + key.replace(/[A-Z]/g, m => '-' + m.toLowerCase());
}

class FakeDocument {
    readonly body: Element;
    readonly documentElement: Element;
    private readonly byId = new Map<string, Element>();
    private readonly listeners = new Map<string, Array<(event: FakeEvent) => void>>();
    private registered: Element[] = [];
    private renderedTurns: Element[] = [];

    constructor(shellHtml: string) {
        this.body = new Element(this, 'body');
        this.documentElement = new Element(this, 'html');
        this.parseShell(shellHtml);
    }

    /**
     * Creates one element per `id="…"` in the shipped shell markup, keeping the
     * attributes the reader's script reads back (`disabled`, `class`, `type`), so
     * "the bulk actions start disabled" is asserted against the real page.
     */
    private parseShell(html: string): void {
        const tag = /<([a-zA-Z]+)\b([^>]*\bid="([^"]+)"[^>]*)>/g;
        let match: RegExpExecArray | null;
        while ((match = tag.exec(html)) !== null) {
            const [, name, attributes, id] = match;
            const el = new Element(this, name);
            el.setAttribute('id', id);
            if (/\bdisabled\b/.test(attributes)) { el.disabled = true; }
            const cls = /class="([^"]+)"/.exec(attributes);
            if (cls) { el.className = cls[1]; }
            const type = /type="([^"]+)"/.exec(attributes);
            if (type) { el.setAttribute('type', type[1]); }
            this.byId.set(id, el);
            this.registered.push(el);
        }
    }

    /**
     * `#messages-container` is the only markup the reader builds from HTML, so it
     * is the only element parsed: one stub turn per `div.message`, carrying the
     * classes/attributes/controls the real renderer emitted inside that turn.
     */
    parseInto(root: Element, html: string): void {
        if (root.getAttribute('id') !== 'messages-container') { return; }
        root.children = [];

        // A re-render replaces the turns: forget the previous ones so a query
        // never finds a turn that is no longer in the document.
        for (const old of this.renderedTurns) {
            const at = this.registered.indexOf(old);
            if (at >= 0) { this.registered.splice(at, 1); }
        }
        this.renderedTurns = [];

        const chunks = String(html)
            .split(/(?=<div class="message )/)
            .filter(chunk => chunk.startsWith('<div class="message '));

        for (const chunk of chunks) {
            const head = /^<div class="([^"]*)"[^>]*data-msg-idx="(\d+)"/.exec(chunk);
            if (!head) { continue; }   // placeholders (`cw-role-response`) are not turns

            const turn = new Element(this, 'div');
            turn.className = head[1];
            turn.setAttribute('data-msg-idx', head[2]);

            const header = turn.appendChild(new Element(this, 'div'));
            header.className = 'message-header';

            if (chunk.includes('class="cw-turn-check"')) {
                const box = header.appendChild(new Element(this, 'input'));
                box.className = 'cw-turn-check';
                box.setAttribute('type', 'checkbox');
                const idx = /class="cw-turn-check" data-msg-orig-idx="(\d+)"/.exec(chunk);
                if (idx) { box.setAttribute('data-msg-orig-idx', idx[1]); }
            }

            const label = header.appendChild(new Element(this, 'span'));
            label.className = 'role-label';
            const labelText = /<span class="role-label">([^<]*)<\/span>/.exec(chunk);
            label.textContent = labelText ? labelText[1] : '';

            const buttons = ['cw-copy-ref-btn', 'cw-copy-turn-btn', 'cw-remove-btn',
                'cw-bookmark-btn', 'cw-annotation-btn'];
            for (const name of buttons) {
                if (!chunk.includes(`class="${name}"`)) { continue; }
                const button = header.appendChild(new Element(this, 'button'));
                button.className = name;
                const idx = new RegExp(`class="${name}" data-msg-orig-idx="(\\d+)"`).exec(chunk);
                if (idx) { button.setAttribute('data-msg-orig-idx', idx[1]); }
                const refLabel = /class="cw-copy-ref-btn" data-turn="([^"]*)"/.exec(chunk);
                if (name === 'cw-copy-ref-btn' && refLabel) {
                    button.setAttribute('data-turn', refLabel[1]);
                }
            }

            const body = turn.appendChild(new Element(this, 'div'));
            body.className = 'message-body';
            const raw = /class="message-body" data-raw="([^"]*)"/.exec(chunk);
            if (raw) { body.setAttribute('data-raw', raw[1]); }

            this.registered.push(turn);
            this.renderedTurns.push(turn);
            root.appendChild(turn);
        }
    }

    getElementById(id: string): Element {
        if (!this.byId.has(id)) {
            const el = new Element(this, 'div');
            el.setAttribute('id', id);
            this.byId.set(id, el);
            this.registered.push(el);
        }
        return this.byId.get(id)!;
    }

    createElement(tag: string): Element { return new Element(this, tag); }
    createTextNode(text: string): Element {
        const node = new Element(this, '#text');
        node.textContent = text;
        return node;
    }
    createDocumentFragment(): Element { return new Element(this, '#fragment'); }
    createTreeWalker(): { nextNode(): null } { return { nextNode: () => null }; }

    querySelector(selector: string): Element | null {
        return this.querySelectorAll(selector)[0] || null;
    }
    querySelectorAll(selector: string): Element[] {
        const found: Element[] = [];
        const seen = new Set<Element>();
        const push = (el: Element | null): void => {
            if (el && !seen.has(el) && el.matches(selector)) { seen.add(el); found.push(el); }
        };
        const walk = (node: Element): void => {
            for (const child of node.children) { push(child); walk(child); }
        };
        walk(this.body);
        for (const el of this.registered) { push(el); walk(el); }
        for (const el of this.byId.values()) { push(el); walk(el); }
        return found;
    }

    addEventListener(type: string, handler: (event: FakeEvent) => void): void {
        if (!this.listeners.has(type)) { this.listeners.set(type, []); }
        this.listeners.get(type)!.push(handler);
    }

    /** Dispatches an event that bubbles from `target` up to the document. */
    dispatch(type: string, target: Element, extra: Partial<FakeEvent> = {}): void {
        const event: FakeEvent = Object.assign({
            type,
            target,
            key: undefined as string | undefined,
            clientX: 0,
            clientY: 0,
            preventDefault(): void { /* no-op */ },
            stopPropagation(): void { /* no-op */ },
        }, extra);

        let node: Element | null = target;
        while (node) {
            for (const handler of node.listenersFor(type)) { handler(event); }
            node = node.parent;
        }
        for (const handler of this.listeners.get(type) || []) { handler(event); }
    }
}

class Element implements FakeElement {
    ownerDocument: FakeDocument;
    tagName: string;
    classList = new ClassList();
    readonly attributes = new Map<string, string>();
    children: Element[] = [];
    parent: Element | null = null;
    style: Record<string, unknown> & { setProperty(name: string, value: string): void };
    disabled = false;
    checked = false;
    value = '';
    private text = '';
    private markup = '';
    private readonly listeners = new Map<string, Array<(event: FakeEvent) => void>>();
    readonly dataset: Record<string, string | null>;

    constructor(doc: FakeDocument, tagName: string) {
        this.ownerDocument = doc;
        this.tagName = (tagName || 'div').toUpperCase();
        this.style = Object.assign(Object.create(null), { setProperty() { /* no-op */ } });
        this.dataset = new Proxy({} as Record<string, string | null>, {
            get: (_t, key) => this.getAttribute(toDataAttribute(String(key))),
            set: (_t, key, value2) => { this.setAttribute(toDataAttribute(String(key)), String(value2)); return true; },
        });
    }

    get id(): string { return this.getAttribute('id') || ''; }
    get className(): string { return this.classList.value; }
    set className(value: string) { this.classList.reset(value); }
    get firstChild(): Element | null { return this.children[0] || null; }
    get textContent(): string { return this.text; }
    set textContent(value: string) { this.text = String(value); }
    get innerHTML(): string { return this.markup; }
    set innerHTML(value: string) {
        this.markup = String(value);
        this.ownerDocument.parseInto(this, this.markup);
    }

    setAttribute(name: string, value: string): void { this.attributes.set(name, String(value)); }
    getAttribute(name: string): string | null {
        return this.attributes.has(name) ? this.attributes.get(name)! : null;
    }
    hasAttribute(name: string): boolean { return this.attributes.has(name); }
    removeAttribute(name: string): void { this.attributes.delete(name); }

    appendChild(child: Element): Element {
        child.parent = this;
        this.children.push(child);
        return child;
    }
    insertBefore(child: Element): Element {
        child.parent = this;
        this.children.unshift(child);
        return child;
    }
    removeChild(child: Element): Element {
        this.children = this.children.filter(c => c !== child);
        return child;
    }
    remove(): void { if (this.parent) { this.parent.removeChild(this); } }

    addEventListener(type: string, handler: (event: FakeEvent) => void): void {
        if (!this.listeners.has(type)) { this.listeners.set(type, []); }
        this.listeners.get(type)!.push(handler);
    }
    listenersFor(type: string): Array<(event: FakeEvent) => void> {
        return this.listeners.get(type) || [];
    }
    click(): void { this.ownerDocument.dispatch('click', this); }

    /** Comma-separated simple selectors: `.class`, `[attr]`, `[attr="v"]`, `tag`. */
    matches(selector: string): boolean {
        return String(selector).split(',').map(s => s.trim()).filter(Boolean).some(part => {
            if (part.startsWith('.')) { return this.classList.contains(part.slice(1)); }
            const attr = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(part);
            if (attr) {
                const value = this.getAttribute(attr[1]);
                return attr[2] === undefined ? value !== null : value === attr[2];
            }
            return this.tagName === part.toUpperCase();
        });
    }
    closest(selector: string): Element | null {
        let node: Element | null = this;
        while (node) {
            if (node.matches(selector)) { return node; }
            node = node.parent;
        }
        return null;
    }
    querySelector(selector: string): Element | null {
        return this.querySelectorAll(selector)[0] || null;
    }
    querySelectorAll(selector: string): Element[] {
        const found: Element[] = [];
        const walk = (node: Element): void => {
            for (const child of node.children) {
                if (child.matches(selector)) { found.push(child); }
                walk(child);
            }
        };
        walk(this);
        return found;
    }
    getBoundingClientRect() {
        return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
    }
    focus(): void { /* no-op */ }
    blur(): void { /* no-op */ }
}

// ── Public harness ────────────────────────────────────────────────────────────

export interface ReaderWebviewHarness {
    /** The DOM the reader script is running against. */
    document: FakeDocument;
    /** Everything the script posted to the extension host, in order. */
    posted: unknown[];
    /** Sends a host → webview message through the script's own `message` listener. */
    receive(payload: unknown): void;
    /** An element of the shipped shell markup (toolbar buttons, container, …). */
    el(id: string): FakeElement;
    /** The turns currently in `#messages-container`, in reading order. */
    turns(): FakeElement[];
}

/**
 * Boots the reader shell's inline script (the real one from `_getShellHtml()`)
 * against a minimal DOM and returns the handle an end-to-end test drives.
 *
 * `onPost` receives every message the page posts to the extension host, in
 * order — the test bridges it back into the panel's real `onDidReceiveMessage`
 * handler, which is what makes the round trip real.
 *
 * Throws when the script does not boot: the reader wraps its body in
 * `try/catch` and reports `{ type: 'iife-error' }`, which is exactly what a bad
 * splice (TypeScript syntax, a typo) produces — the page would silently keep its
 * skeleton, so the test must not treat that as a pass.
 */
export function bootReaderWebview(
    shellHtml: string,
    onPost?: (message: unknown) => void
): ReaderWebviewHarness {
    const start = shellHtml.indexOf('<script>');
    const end = shellHtml.lastIndexOf('</script>');
    if (start < 0 || end <= start) { throw new Error('the reader shell has no inline script'); }
    const script = shellHtml.slice(start + '<script>'.length, end);

    const document = new FakeDocument(shellHtml);
    const posted: unknown[] = [];
    const messageHandlers: Array<(event: { data: unknown }) => void> = [];

    const windowStub = {
        document,
        getSelection: () => ({ toString: () => '', removeAllRanges(): void { /* no-op */ }, rangeCount: 0 }),
        scrollTo(): void { /* no-op */ },
        scrollY: 0,
        innerWidth: 1200,
        innerHeight: 900,
        addEventListener(type: string, handler: (event: { data: unknown }) => void): void {
            if (type === 'message') { messageHandlers.push(handler); }
        },
        requestAnimationFrame: (callback: () => void) => callback(),
        cwShowToast(): void { /* no-op */ },
    };
    const acquireVsCodeApi = () => ({
        postMessage: (message: unknown) => {
            posted.push(message);
            onPost?.(message);
        },
        getState: () => undefined,
        setState: () => undefined,
    });

    // eslint-disable-next-line no-new-func
    new Function('window', 'document', 'acquireVsCodeApi', `"use strict";${script}`)(
        windowStub, document, acquireVsCodeApi
    );

    const failure = posted.find(m => (m as { type?: string })?.type === 'iife-error');
    if (failure) {
        throw new Error(`the reader script failed to boot: ${(failure as { message?: string }).message}`);
    }

    return {
        document,
        posted,
        receive(payload: unknown): void {
            for (const handler of messageHandlers) { handler({ data: payload }); }
        },
        el: (id: string) => document.getElementById(id),
        turns: () => document.querySelectorAll('.message'),
    };
}

