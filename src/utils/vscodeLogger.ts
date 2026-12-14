/**
 * src/utils/vscodeLogger.ts
 *
 * The **only** place where the logger touches the VS Code API.
 *
 * `src/utils/logger.ts` used to import `vscode` for two things — creating the
 * output channel and reading `chatwizard.logLevel` — which dragged every module
 * that logs (and 18 test suites) into the extension-host tier. The bindings are
 * installed here, once, at the top of `activate()`; everything else stays plain
 * TypeScript and runs in the fast tier (`docs/testing.md` §6, follow-up 2).
 */

import * as vscode from 'vscode';
import { LogLevel, setLoggerHostBindings } from './logger';

const SHARED_CHANNEL_NAME = 'Chat Wizard';

/** Cached so a log line does not re-read the configuration on every write. */
let _level: LogLevel = 'INFO';

/**
 * Wire the output-channel factory and the log-level provider.
 *
 * Must be called before the first log line — `activate()` is the only caller,
 * and it runs before anything else logs. Module-scope loggers are fine: the
 * logger resolves the channel lazily on each write.
 */
export function configureVSCodeLogging(context: vscode.ExtensionContext): void {
    const readLevel = (): LogLevel => vscode.workspace
        .getConfiguration('chatwizard')
        .get<LogLevel>('logLevel', 'INFO');

    _level = readLevel();
    setLoggerHostBindings({
        channelFactory: (name) => vscode.window.createOutputChannel(name.length > 0 ? name : SHARED_CHANNEL_NAME),
        levelProvider: () => _level,
    });

    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration('chatwizard.logLevel')) {
                _level = readLevel();
            }
        })
    );
}
