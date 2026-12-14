/**
 * src/utils/logger.ts
 *
 * Centralised diagnostic logger for Chat Wizard.
 *
 * **This module deliberately has no `vscode` import.** It used to create the
 * output channel itself, which put every module that logs â€” and therefore 18
 * test suites â€” into the extension-host tier (`docs/testing.md` Â§6,
 * follow-up 2). The host-specific pieces (the channel factory and the
 * `chatwizard.logLevel` reader) are injected by `src/utils/vscodeLogger.ts` at
 * activation time; until then, and in plain-Node tests, a no-op channel is used.
 *
 * Resolution is **lazy per write**, not captured at creation: modules call
 * `createLogger()` at import time (before `activate()` runs), so a logger must
 * pick up the real channel as soon as it is installed.
 */

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

const LOG_ICONS: Record<LogLevel, string> = {
    DEBUG: 'ðŸ”',
    INFO: 'â„¹ï¸',
    WARN: 'âš ï¸',
    ERROR: 'ðŸš«',
};

const LOG_PRIORITY: Record<LogLevel, number> = {
    DEBUG: 0,
    INFO: 1,
    WARN: 2,
    ERROR: 3,
};

/**
 * The slice of `vscode.OutputChannel` the logger uses.
 *
 * Structurally identical to VS Code's interface, so a real `OutputChannel` is
 * assignable in both directions without importing `vscode`.
 */
export interface OutputChannelLike {
    readonly name: string;
    append(value: string): void;
    appendLine(value: string): void;
    replace(value: string): void;
    clear(): void;
    /** Mirrors both `OutputChannel.show` overloads (`preserveFocus` or `column, preserveFocus`). */
    show(columnOrPreserveFocus?: number | boolean, preserveFocus?: boolean): void;
    hide(): void;
    dispose(): void;
}

/** Creates (or returns) the host's output channel. Wired by `vscodeLogger`. */
export type OutputChannelFactory = (name: string) => OutputChannelLike;

/** The effective `chatwizard.logLevel`. Wired by `vscodeLogger`. */
export type LogLevelProvider = () => LogLevel;

/** The host bindings `vscodeLogger` installs at activation. */
export interface LoggerHostBindings {
    channelFactory?: OutputChannelFactory;
    levelProvider?: LogLevelProvider;
}

const SHARED_CHANNEL_NAME = 'Chat Wizard';

let _bindings: LoggerHostBindings = {};
const _channels = new Map<string, OutputChannelLike>();

/**
 * Install/clear the VS Code bindings. Called once from `configureVSCodeLogging()`;
 * clearing is what the node-tier tests use to isolate themselves.
 */
export function setLoggerHostBindings(bindings: LoggerHostBindings | undefined): void {
    _bindings = bindings ?? {};
    _channels.clear();
}

/** A channel that swallows writes: correct, cheap, and never needs a host. */
class NoopOutputChannel implements OutputChannelLike {
    readonly name: string;
    readonly lines: string[] = [];

    constructor(name: string) {
        this.name = name;
    }

    append(value: string): void {
        this.lines.push(value);
        if (this.lines.length > 200) { this.lines.shift(); }
    }

    appendLine(value: string): void { this.append(value); }
    replace(value: string): void { this.lines.length = 0; this.append(value); }
    clear(): void { this.lines.length = 0; }
    show(_columnOrPreserveFocus?: number | boolean, _preserveFocus?: boolean): void { /* no host */ }
    hide(): void { /* no host */ }
    dispose(): void { this.lines.length = 0; }
}

/** The channel for `name`, created through the host factory when one is bound. */
function channelFor(name: string): OutputChannelLike {
    const existing = _channels.get(name);
    if (existing) { return existing; }
    const created = _bindings.channelFactory ? _bindings.channelFactory(name) : new NoopOutputChannel(name);
    _channels.set(name, created);
    return created;
}

/**
 * Get the shared "Chat Wizard" output channel.
 * Lets legacy code (e.g. watcher fallbacks) reuse the same channel so all
 * Chat Wizard logs land in one Output entry.
 */
export function getSharedChannel(): OutputChannelLike {
    return channelFor(SHARED_CHANNEL_NAME);
}

export interface Logger {
    debug(ctx: string, msg: string, ...args: unknown[]): void;
    info(ctx: string, msg: string, ...args: unknown[]): void;
    warn(ctx: string, msg: string, ...args: unknown[]): void;
    error(ctx: string, msg: string, ...args: unknown[]): void;
    /** Create a child logger that prefixes every message with a fixed context. */
    withContext(ctx: string): BoundLogger;
    /** Get the underlying output channel (for passing to legacy code). */
    getChannel(): OutputChannelLike;
    /** Set the minimum log level shown. */
    setLevel(level: LogLevel): void;
}

/**
 * A logger that already has a fixed context baked in.
 * Methods only need the message (and optional format args).
 */
export interface BoundLogger {
    debug(msg: string, ...args: unknown[]): void;
    info(msg: string, ...args: unknown[]): void;
    warn(msg: string, ...args: unknown[]): void;
    error(msg: string, ...args: unknown[]): void;
    /** Create a further-nested logger. */
    withContext(ctx: string): BoundLogger;
    /** Get the underlying output channel. */
    getChannel(): OutputChannelLike;
    /** Set the minimum log level shown. */
    setLevel(level: LogLevel): void;
}

/** The provider's level, tolerating a broken provider. */
function levelNow(): LogLevel {
    try {
        return _bindings.levelProvider?.() ?? 'INFO';
    } catch {
        return 'INFO';
    }
}

/**
 * Create a Logger that writes structured messages to an output channel.
 * If `channelOrName` is a channel it is reused; if it is a name, a channel with
 * that name is resolved through the host factory; with no argument the shared
 * "Chat Wizard" channel is used.
 *
 * Usage:
 *   const log = createLogger();              // uses shared channel
 *   const log = createLogger(channel);       // reuses an existing channel
 *   log.info('Startup', 'Activation began');
 *   log.withContext('Semantic').debug('Queue started');
 */
export function createLogger(channelOrName?: OutputChannelLike | string): Logger {
    const explicitChannel = typeof channelOrName === 'object' && channelOrName !== null ? channelOrName : undefined;
    const channelName = typeof channelOrName === 'string' ? channelOrName : SHARED_CHANNEL_NAME;
    const resolveChannel = (): OutputChannelLike => explicitChannel ?? channelFor(channelName);
    /** Per-logger override; otherwise the host provider decides (§ `setLevel`). */
    let explicitLevel: LogLevel | undefined;

    function fmt(level: LogLevel, ctx: string, msg: string): string {
        const ts = new Date().toISOString().replace('T', ' ').replace('Z', '');
        const icon = LOG_ICONS[level];
        return `[${ts}] ${icon} [${level}] [${ctx}] ${msg}`;
    }

    function setMinLevel(level: LogLevel): void {
        explicitLevel = level;
    }

    function write(level: LogLevel, ctx: string, msg: string, ...args: unknown[]): void {
        const minLevel = explicitLevel ?? levelNow();
        if (LOG_PRIORITY[level] < LOG_PRIORITY[minLevel]) { return; }
        resolveChannel().appendLine(fmt(level, ctx, args.length > 0 ? sprintf(msg, ...args) : msg));
    }

    const logger: Logger = {
        debug(ctx, msg, ...args) { write('DEBUG', ctx, msg, ...args); },
        info(ctx, msg, ...args) { write('INFO', ctx, msg, ...args); },
        warn(ctx, msg, ...args) { write('WARN', ctx, msg, ...args); },
        error(ctx, msg, ...args) { write('ERROR', ctx, msg, ...args); },

        withContext(fixedCtx: string): BoundLogger {
            return {
                debug(msg, ...args) { write('DEBUG', fixedCtx, msg, ...args); },
                info(msg, ...args) { write('INFO', fixedCtx, msg, ...args); },
                warn(msg, ...args) { write('WARN', fixedCtx, msg, ...args); },
                error(msg, ...args) { write('ERROR', fixedCtx, msg, ...args); },
                getChannel: resolveChannel,
                withContext: (nested: string) => logger.withContext(`${fixedCtx} > ${nested}`),
                setLevel: setMinLevel,
            };
        },

        getChannel: resolveChannel,
        setLevel: setMinLevel,
    };

    return logger;
}

/**
 * Minimal sprintf â€” replaces %s, %d, %f, %j, %% in a format string.
 * If the msg contains no format specifiers, returns it unchanged.
 */
function sprintf(msg: string, ...args: unknown[]): string {
    if (args.length === 0) { return msg; }
    let i = 0;
    return msg.replace(/%[sdfj%]/g, (match) => {
        if (match === '%%') { return '%'; }
        if (i >= args.length) { return match; }
        const val = args[i++];
        switch (match) {
            case '%s': return String(val);
            case '%d': return String(Math.trunc(Number(val)));
            case '%f': return String(Number(val));
            case '%j': return JSON.stringify(val);
            default: return match;
        }
    });
}

/**
 * Decorates a Promise with a timeout that rejects after `ms` milliseconds.
 */
export function withTimeout<T>(promise: Promise<T>, ms: number, label = 'operation'): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error(`Timed out after ${ms}ms: ${label}`));
        }, ms);
        promise.then(
            (v) => { clearTimeout(timer); resolve(v); },
            (e) => { clearTimeout(timer); reject(e); },
        );
    });
}

