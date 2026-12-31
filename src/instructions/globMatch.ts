// src/instructions/globMatch.ts
//
// Glob matching for `applyTo` (Copilot) and `paths` (Claude) conditions.
//
// The harnesses document gitignore-style globs over `/`-separated relative
// paths, including `**` for "any number of folders". This module implements
// exactly that subset — no more, so a pattern we cannot honour is reported as
// "does not match" instead of being guessed at:
//
//   *      any characters within one path segment
//   **     any number of segments (`**/` also matches zero segments)
//   ?      exactly one character within a segment
//   [abc]  one character from the set (`[!abc]` / `[^abc]` negates)
//   {a,b}  alternatives, expanded before matching
//
// The matcher is pure, deterministic and format-agnostic: it knows nothing about
// instruction files.

export interface GlobMatchOptions {
    /**
     * Compare case-sensitively. Defaults to `true` so results do not depend on
     * the machine running the test; callers on a case-insensitive filesystem
     * pass `false` explicitly.
     */
    caseSensitive?: boolean;
}

/** Upper bound on brace expansion, so `{a,b}{a,b}…` cannot blow up. */
const MAX_BRACE_EXPANSIONS = 64;

/** Expands one level of `{a,b}` alternatives; returns the pattern unchanged when there are none. */
function expandBracesOnce(pattern: string): string[] {
    const open = pattern.indexOf('{');
    if (open === -1) { return [pattern]; }
    let depth = 0;
    let close = -1;
    for (let i = open; i < pattern.length; i++) {
        const char = pattern[i];
        if (char === '{') { depth++; }
        if (char === '}') {
            depth--;
            if (depth === 0) { close = i; break; }
        }
    }
    if (close === -1) { return [pattern]; }
    const prefix = pattern.slice(0, open);
    const suffix = pattern.slice(close + 1);
    const body = pattern.slice(open + 1, close);
    // Split on top-level commas only, so a nested `{a,{b,c}}` stays coherent.
    const alternatives: string[] = [];
    let current = '';
    let nested = 0;
    for (const char of body) {
        if (char === '{') { nested++; }
        if (char === '}') { nested--; }
        if (char === ',' && nested === 0) {
            alternatives.push(current);
            current = '';
            continue;
        }
        current += char;
    }
    alternatives.push(current);
    return alternatives.map(alternative => `${prefix}${alternative}${suffix}`);
}

/** Every pattern a brace expression expands to (bounded). */
export function expandBraces(pattern: string): string[] {
    let current: string[] = [pattern];
    for (let round = 0; round < 8; round++) {
        const next: string[] = [];
        let changed = false;
        for (const candidate of current) {
            const expanded = expandBracesOnce(candidate);
            if (expanded.length > 1 || expanded[0] !== candidate) { changed = true; }
            next.push(...expanded);
            if (next.length > MAX_BRACE_EXPANSIONS) { return next.slice(0, MAX_BRACE_EXPANSIONS); }
        }
        current = next;
        if (!changed) { break; }
    }
    return current;
}

/** Regex source for one glob, with `**` handled as a path-segment wildcard. */
function globToRegExpSource(pattern: string): string {
    let source = '';
    for (let i = 0; i < pattern.length; i++) {
        const char = pattern[i];
        if (char === '*') {
            const isDoubleStar = pattern[i + 1] === '*';
            if (isDoubleStar) {
                // `**/` consumes zero or more complete segments; a bare `**`
                // consumes anything, separators included.
                if (pattern[i + 2] === '/') {
                    source += '(?:[^/]+/)*';
                    i += 2;
                } else {
                    source += '.*';
                    i += 1;
                }
                continue;
            }
            source += '[^/]*';
            continue;
        }
        if (char === '?') {
            source += '[^/]';
            continue;
        }
        if (char === '[') {
            const close = pattern.indexOf(']', i + 1);
            if (close === -1) {
                source += '\\[';
                continue;
            }
            let body = pattern.slice(i + 1, close);
            if (body.startsWith('!')) { body = `^${body.slice(1)}`; }
            source += `[${body.replace(/\\/g, '\\\\')}]`;
            i = close;
            continue;
        }
        source += char.replace(/[.+^${}()|\\\]]/g, '\\$&');
    }
    return source;
}


/** `\`-and-`.`-free, `/`-separated form of a path or pattern. */
export function normaliseGlobPath(value: string): string {
    let normalised = value.replace(/\\/g, '/').trim();
    while (normalised.startsWith('./')) { normalised = normalised.slice(2); }
    // A leading `/` in a documented glob means "relative to the base directory",
    // which is what the caller already passes, so it adds no anchoring here.
    normalised = normalised.replace(/^\/+/, '');
    return normalised.replace(/\/{2,}/g, '/');
}

const regexCache = new Map<string, RegExp>();

function regexFor(pattern: string, caseSensitive: boolean): RegExp {
    const key = `${caseSensitive ? 's' : 'i'}:${pattern}`;
    const cached = regexCache.get(key);
    if (cached) { return cached; }
    const compiled = new RegExp(`^${globToRegExpSource(pattern)}$`, caseSensitive ? '' : 'i');
    if (regexCache.size > 500) { regexCache.clear(); }
    regexCache.set(key, compiled);
    return compiled;
}

/** True when `candidate` matches `pattern`. An empty pattern matches nothing. */
export function matchesGlob(
    pattern: string,
    candidate: string,
    options: GlobMatchOptions = {},
): boolean {
    const caseSensitive = options.caseSensitive ?? true;
    const candidatePath = normaliseGlobPath(candidate);
    if (candidatePath === '') { return false; }
    for (const expanded of expandBraces(normaliseGlobPath(pattern))) {
        if (expanded === '') { continue; }
        if (regexFor(expanded, caseSensitive).test(candidatePath)) { return true; }
    }
    return false;
}

/** True when any pattern matches; an empty list matches nothing (not "everything"). */
export function matchesAnyGlob(
    patterns: readonly string[],
    candidate: string,
    options: GlobMatchOptions = {},
): boolean {
    return patterns.some(pattern => matchesGlob(pattern, candidate, options));
}

/** The documented forms of a glob that matches every path. */
const MATCH_ALL_PATTERNS: ReadonlySet<string> = new Set(['**', '**/*']);

/**
 * True when one of `patterns` is documented to match every file.
 *
 * This exists for exactly one honest case: no file context was selected, so a
 * glob cannot be evaluated — unless the glob means "everything", in which case the
 * answer does not depend on the context. Only the documented whole-tree forms
 * count, so an unusual pattern stays "cannot be evaluated" instead of being
 * assumed to match.
 */
export function matchesEveryPath(patterns: readonly string[]): boolean {
    return patterns.some(pattern => MATCH_ALL_PATTERNS.has(normaliseGlobPath(pattern)));
}

