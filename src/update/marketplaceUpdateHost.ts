// src/update/marketplaceUpdateHost.ts
//
// The `vscode` half of the update notifier: the Marketplace query, the
// notification buttons, and the two commands the buttons drive. The decision
// table itself lives in `extensionUpdateNotifier.ts` (no `vscode` import there),
// so what is left here is deliberately thin.

import * as vscode from 'vscode';
import { ExtensionUpdateNotifier, UpdateNotifierHost, UpdateStateStore } from './extensionUpdateNotifier';

/** The id the Marketplace, the gallery query and `installExtension` all use. */
export const EXTENSION_MARKETPLACE_ID = 'Veverke.chatwizard';

const MARKETPLACE_ITEM_URL = `https://marketplace.visualstudio.com/items?itemName=${EXTENSION_MARKETPLACE_ID}`;

/**
 * Installs (or updates) the published build by id. This is the only way an
 * extension can install one: it works for a pinned/VSIX install too, which is
 * exactly the case VS Code's own auto-update refuses to touch.
 */
const INSTALL_EXTENSION_COMMAND = 'workbench.extensions.installExtension';
const RELOAD_WINDOW_COMMAND = 'workbench.action.reloadWindow';

/**
 * Build a notifier wired to the real editor.
 *
 * @param log Output-channel writer — the notifier explains every decision
 *            (rate-limited, skipped, installing, failed) through it.
 */
export function createExtensionUpdateNotifier(
    context: vscode.ExtensionContext,
    log: (message: string) => void,
): ExtensionUpdateNotifier {
    const installedVersion = String(context.extension.packageJSON.version ?? '0.0.0');

    const state: UpdateStateStore = {
        get: <T>(key: string): T | undefined => context.globalState.get<T>(key),
        update: async (key: string, value: unknown): Promise<void> => {
            await context.globalState.update(key, value);
        },
    };

    const host: UpdateNotifierHost = {
        fetchLatestVersion: () => fetchLatestMarketplaceVersion(EXTENSION_MARKETPLACE_ID),
        showInformationMessage: async (message: string, ...actions: string[]) =>
            vscode.window.showInformationMessage(message, ...actions),
        showWarningMessage: async (message: string, ...actions: string[]) =>
            vscode.window.showWarningMessage(message, ...actions),
        installLatestVersion: async (): Promise<void> => {
            await vscode.commands.executeCommand(INSTALL_EXTENSION_COMMAND, EXTENSION_MARKETPLACE_ID);
        },
        reloadWindow: async (): Promise<void> => {
            await vscode.commands.executeCommand(RELOAD_WINDOW_COMMAND);
        },
        openMarketplace: async (): Promise<void> => {
            await vscode.env.openExternal(vscode.Uri.parse(MARKETPLACE_ITEM_URL));
        },
        log,
    };

    return new ExtensionUpdateNotifier(host, state, installedVersion, {
        isEnabled: () => vscode.workspace.getConfiguration('chatwizard').get<boolean>('updateCheck.enabled', true),
    });
}

/** Queries the VS Code Marketplace REST API and returns the latest published version string. */
export async function fetchLatestMarketplaceVersion(extensionId: string): Promise<string | undefined> {
    const https = await import('https');
    const body = JSON.stringify({
        filters: [{ criteria: [{ filterType: 7, value: extensionId }] }],
        flags: 512,
    });

    return new Promise<string | undefined>((resolve) => {
        const req = https.request(
            {
                hostname: 'marketplace.visualstudio.com',
                path: '/_apis/public/gallery/extensionquery',
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Accept': 'application/json;api-version=3.0-preview.1',
                    'User-Agent': 'vscode-chatwizard-update-check',
                    'Content-Length': Buffer.byteLength(body),
                },
            },
            (res) => {
                let data = '';
                res.on('data', (chunk: string) => { data += chunk; });
                res.on('end', () => {
                    try {
                        const json = JSON.parse(data) as {
                            results?: Array<{
                                extensions?: Array<{
                                    versions?: Array<{ version: string }>;
                                }>;
                            }>;
                        };
                        const version = json.results?.[0]?.extensions?.[0]?.versions?.[0]?.version;
                        resolve(typeof version === 'string' ? version : undefined);
                    } catch {
                        resolve(undefined);
                    }
                });
            }
        );
        req.on('error', () => resolve(undefined));
        req.setTimeout(8000, () => { req.destroy(); resolve(undefined); });
        req.write(body);
        req.end();
    });
}
