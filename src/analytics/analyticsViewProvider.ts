// src/analytics/analyticsViewProvider.ts

import * as vscode from 'vscode';
import { SessionIndex } from '../index/sessionIndex';
import { AnalyticsPanel } from './analyticsPanel';
import { AnalyticsService, analyticsServiceFor } from './analyticsService';

/**
 * Provides the Analytics Dashboard as a sidebar WebviewView tab in the Chat Wizard panel.
 */
export class AnalyticsViewProvider implements vscode.WebviewViewProvider {
    static readonly viewType = 'chatwizardAnalytics';

    private _view?: vscode.WebviewView;
    private _refreshTimer: ReturnType<typeof setTimeout> | null = null;
    /** Shared aggregate (audit HP‑4) — the same instance the editor tab reads. */
    private readonly _analytics: AnalyticsService;

    constructor(private readonly _index: SessionIndex, service?: AnalyticsService) {
        this._analytics = service ?? analyticsServiceFor(_index);
    }

    resolveWebviewView(
        webviewView: vscode.WebviewView,
        _context: vscode.WebviewViewResolveContext,
        _token: vscode.CancellationToken
    ): void {
        this._view = webviewView;

        webviewView.webview.options = { enableScripts: true };

        // Set shell HTML once — never reassigned
        webviewView.webview.html = AnalyticsPanel.getShellHtml();

        // When the webview signals ready, send the initial data
        webviewView.webview.onDidReceiveMessage((msg: { type?: string; command?: string; sessionId?: string }) => {
            if (msg.type === 'ready') { this._sendData(); }
            else if (msg.command === 'openSession' && msg.sessionId) {
                void vscode.commands.executeCommand('chatwizard.openSession', { id: msg.sessionId });
            }
        });

        webviewView.onDidChangeVisibility(() => {
            if (webviewView.visible) { this._sendData(); }
        });
    }

    /** Re-render the view when the session index changes. Debounced 5 s. No-op if not visible. */
    refresh(): void {
        if (!this._view?.visible) { return; }
        if (this._refreshTimer) { clearTimeout(this._refreshTimer); }
        this._refreshTimer = setTimeout(() => {
            this._refreshTimer = null;
            if (this._view?.visible) { this._sendData(); }
        }, 5000);
    }

    private _sendData(): void {
        if (!this._view) { return; }
        setImmediate(() => {
            if (this._view?.visible) {
                void this._view.webview.postMessage({
                    type: 'update',
                    data: AnalyticsPanel.build(this._index, this._analytics),
                });
            }
        });
    }
}
