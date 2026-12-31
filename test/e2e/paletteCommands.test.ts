// test/suite/paletteCommands.test.ts
//
// Unit tests for the command-palette category mapping.
//
// Verifies that:
//   1. All palette-accessible leaf commands are covered in exactly one category.
//   2. No command ID is duplicated across categories.
//   3. Every category command ID matches the registered set.
//   4. The data structure is internally consistent (non-empty, valid shapes).
//
// These tests are purely data-driven — no VS Code extension host needed.

import * as assert from 'assert';
import { PALETTE_CATEGORIES, PaletteCategory } from '../../src/commands/paletteCommandsData';

// ---------------------------------------------------------------------------
// Authoritative list of leaf commands that MUST appear in the mapping.
// Update this whenever a new user-facing palette command is added or removed.
// ---------------------------------------------------------------------------
const EXPECTED_LEAF_COMMANDS: ReadonlySet<string> = new Set([
    // Views
    'chatwizard.showCodeBlocks',
    'chatwizard.showPromptLibrary',
    'chatwizard.showAnalytics',
    'chatwizard.showTimeline',
    // Search
    'chatwizard.search',
    'chatwizard.searchAnnotations',
    'chatwizard.semanticSearch',
    // Organise
    'chatwizard.filterSessions',
    'chatwizard.filterByEntity',
    'chatwizard.selectFolderFilter',
    'chatwizard.clearFolderFilter',
    'chatwizard.configureSortOrder',
    'chatwizard.filterCodeBlocks',
    // Session
    'chatwizard.setSessionStatus',
    'chatwizard.filterByStatus',
    'chatwizard.addBookmark',
    'chatwizard.removeBookmark',
    'chatwizard.addTag',
    'chatwizard.removeTag',
    'chatwizard.clearTags',
    'chatwizard.tagActiveSession',
    'chatwizard.regenerateTitle',
    'chatwizard.regenerateAllTitles',
    'chatwizard.regenerateSummary',
    'chatwizard.pinSession',
    'chatwizard.unpinSession',
    'chatwizard.groupSessions',
    'chatwizard.injectAsContext',
    'chatwizard.revealSessionInExplorer',
    'chatwizard.addAnnotation',
    'chatwizard.generateDigest',
    'chatwizard.combineChats',
    // Export
    'chatwizard.exportAll',
    'chatwizard.exportSelected',
    'chatwizard.exportExcerpt',
    'chatwizard.exportSession',
    'chatwizard.exportFromTreeSelection',
    'chatwizard.exportFolder',
    'chatwizard.exportToObsidian',
    'chatwizard.exportToNotion',
    'chatwizard.forgetNotionApiKey',
    // Folder & Archive
    'chatwizard.createFolder',
    'chatwizard.createSubfolder',
    'chatwizard.renameFolder',
    'chatwizard.deleteFolder',
    'chatwizard.moveSessionToFolder',
    'chatwizard.archiveSession',
    'chatwizard.deleteArchivedSession',
    'chatwizard.showArchiveStats',
    // Workspace / Settings
    'chatwizard.manageWatchedWorkspaces',
    'chatwizard.rescan',
    'chatwizard.startMcpServer',
    'chatwizard.stopMcpServer',
    'chatwizard.copyMcpConfig',
    'chatwizard.rotateMcpToken',
    'chatwizard.setupGlobalInstructions',
    // Instructions manager (Phase 1): the read-only effective-set report.
    'chatwizard.instructions.inspect',
    // Instructions manager (Phase 2): streaming discovery from the history.
    'chatwizard.instructions.discover',
    'chatwizard.connectCopilot',
    'chatwizard.showFileHistory',
    'chatwizard.checkForUpdates',
]);

// Authoritative set of top-level category command IDs contributed to the palette.
const EXPECTED_CATEGORY_IDS: ReadonlySet<string> = new Set([
    'chatwizard.views',
    'chatwizard.searchMenu',
    'chatwizard.organise',
    'chatwizard.session',
    'chatwizard.export',
    'chatwizard.folder',
    'chatwizard.workspace',
]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function collectAllLeafIds(cats: readonly PaletteCategory[]): string[] {
    return cats.flatMap(c => c.items.map(i => i.commandId));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

suite('paletteCommands — data structure', () => {

    test('PALETTE_CATEGORIES is a non-empty array', () => {
        assert.ok(Array.isArray(PALETTE_CATEGORIES));
        assert.ok(PALETTE_CATEGORIES.length > 0, 'Expected at least one category');
    });

    test('each category has non-empty commandId, title, icon, and items', () => {
        for (const cat of PALETTE_CATEGORIES) {
            assert.ok(cat.commandId.trim(), `Category missing commandId: ${JSON.stringify(cat)}`);
            assert.ok(cat.title.trim(),     `Category "${cat.commandId}" has empty title`);
            assert.ok(cat.icon.trim(),      `Category "${cat.commandId}" has empty icon`);
            assert.ok(Array.isArray(cat.items) && cat.items.length > 0,
                `Category "${cat.commandId}" has no items`);
        }
    });

    test('each item has non-empty commandId, label, and icon', () => {
        for (const cat of PALETTE_CATEGORIES) {
            for (const item of cat.items) {
                assert.ok(item.commandId.trim(),
                    `Item in category "${cat.commandId}" has empty commandId`);
                assert.ok(item.label.trim(),
                    `Item "${item.commandId}" in "${cat.commandId}" has empty label`);
                assert.ok(item.icon.trim(),
                    `Item "${item.commandId}" in "${cat.commandId}" has empty icon`);
            }
        }
    });

    // The instructions setup command keeps its 1.4.0 ID (decision D12): users may
    // have it bound to a key, and three inventories enumerate it. It must stay
    // reachable from exactly one palette category so the list cannot drift.

    test('the instructions setup command is reachable from exactly one palette category', () => {
        const occurrences = PALETTE_CATEGORIES.flatMap(cat =>
            cat.items
                .filter(item => item.commandId === 'chatwizard.setupGlobalInstructions')
                .map(() => cat.commandId),
        );
        assert.strictEqual(
            occurrences.length,
            1,
            `expected chatwizard.setupGlobalInstructions in exactly one category, found ${occurrences.length}`,
        );
    });

});

suite('paletteCommands — no duplicates', () => {

    test('no leaf command ID appears in more than one category', () => {
        const seen = new Set<string>();
        for (const cat of PALETTE_CATEGORIES) {
            for (const item of cat.items) {
                assert.ok(!seen.has(item.commandId),
                    `Duplicate leaf command "${item.commandId}" found in palette map`);
                seen.add(item.commandId);
            }
        }
    });

    test('no category commandId is duplicated', () => {
        const ids = PALETTE_CATEGORIES.map(c => c.commandId);
        const unique = new Set(ids);
        assert.strictEqual(unique.size, ids.length,
            `Duplicate category commandId detected: ${ids.join(', ')}`);
    });

});

suite('paletteCommands — completeness', () => {

    test('every expected leaf command is mapped to a category', () => {
        const mapped = new Set(collectAllLeafIds(PALETTE_CATEGORIES));
        for (const expected of EXPECTED_LEAF_COMMANDS) {
            assert.ok(mapped.has(expected),
                `Expected command "${expected}" is not mapped to any palette category`);
        }
    });

    test('no undeclared leaf command is present in the mapping', () => {
        for (const id of collectAllLeafIds(PALETTE_CATEGORIES)) {
            assert.ok(EXPECTED_LEAF_COMMANDS.has(id),
                `Unexpected command "${id}" found in palette map — ` +
                `add it to EXPECTED_LEAF_COMMANDS or remove it from PALETTE_CATEGORIES`);
        }
    });

    test('every expected category command ID is present', () => {
        const actual = new Set(PALETTE_CATEGORIES.map(c => c.commandId));
        for (const expected of EXPECTED_CATEGORY_IDS) {
            assert.ok(actual.has(expected),
                `Expected category command "${expected}" not found in PALETTE_CATEGORIES`);
        }
    });

    test('no undeclared category command ID is present', () => {
        for (const cat of PALETTE_CATEGORIES) {
            assert.ok(EXPECTED_CATEGORY_IDS.has(cat.commandId),
                `Unexpected category "${cat.commandId}" found — ` +
                `add it to EXPECTED_CATEGORY_IDS or remove it from PALETTE_CATEGORIES`);
        }
    });

    test('total leaf count matches EXPECTED_LEAF_COMMANDS size', () => {
        const allLeafs = collectAllLeafIds(PALETTE_CATEGORIES);
        assert.strictEqual(
            allLeafs.length,
            EXPECTED_LEAF_COMMANDS.size,
            `Leaf count mismatch: mapping has ${allLeafs.length}, expected ${EXPECTED_LEAF_COMMANDS.size}`
        );
    });

});
