/**
 * test/unit/agents.acknowledgementStore.test.ts
 *
 * Phase 2 — persisted "I have seen this failure" state (R21).
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    ACKNOWLEDGEMENT_FILE_NAME,
    AgentAcknowledgementStore,
} from '../../src/agents/agentAcknowledgementStore';

function tmpDir(): string {
    const dir = path.join(os.tmpdir(), `cw-agent-acks-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

/** A clock that advances one minute per call, so "oldest" is deterministic. */
function tickingClock(startMs = Date.parse('2026-12-13T12:00:00.000Z')) {
    let current = startMs;
    return () => {
        const value = new Date(current);
        current += 60_000;
        return value;
    };
}

suite('AgentAcknowledgementStore — acknowledgements survive restarts', () => {
    let dir: string;
    const logs: string[] = [];

    setup(() => {
        dir = tmpDir();
        logs.length = 0;
    });

    teardown(() => {
        try { fs.rmSync(dir, { recursive: true }); } catch { /* ignore */ }
    });

    function open(overrides: { maxIds?: number; now?: () => Date } = {}): AgentAcknowledgementStore {
        return new AgentAcknowledgementStore({
            storageDir: dir,
            log: (line) => logs.push(line),
            ...overrides,
        });
    }

    test('acknowledge / unacknowledge round-trip', () => {
        const store = open();
        assert.strictEqual(store.isAcknowledged('exec-1'), false);

        store.acknowledge('exec-1');
        assert.strictEqual(store.isAcknowledged('exec-1'), true);
        assert.deepStrictEqual(store.acknowledgedIds(), ['exec-1']);

        store.unacknowledge('exec-1');
        assert.strictEqual(store.isAcknowledged('exec-1'), false);
        assert.deepStrictEqual(store.acknowledgedIds(), []);
    });

    test('ids survive a new instance on the same directory', () => {
        const first = open();
        first.acknowledge('exec-1');
        first.acknowledge('exec-2');
        first.dispose();

        const second = open();
        assert.strictEqual(second.isAcknowledged('exec-1'), true);
        assert.strictEqual(second.isAcknowledged('exec-2'), true);
        assert.deepStrictEqual(second.acknowledgedIds().sort(), ['exec-1', 'exec-2']);
    });

    test('the file uses the documented { version, acknowledgedAt } shape', () => {
        const store = open({ now: () => new Date('2026-12-13T12:00:00.000Z') });
        store.acknowledge('exec-1');

        const raw = JSON.parse(fs.readFileSync(path.join(dir, ACKNOWLEDGEMENT_FILE_NAME), 'utf-8')) as {
            version: number;
            acknowledgedAt: Record<string, string>;
        };
        assert.strictEqual(raw.version, 1);
        assert.deepStrictEqual(raw.acknowledgedAt, { 'exec-1': '2026-12-13T12:00:00.000Z' });
        assert.deepStrictEqual(fs.readdirSync(dir), [ACKNOWLEDGEMENT_FILE_NAME], 'no .tmp file is left behind');
    });

    test('pruneTo drops ids whose execution no longer exists and reports the count', () => {
        const store = open();
        store.acknowledge('alive');
        store.acknowledge('deleted');

        assert.strictEqual(store.pruneTo(new Set(['alive'])), 1);
        assert.deepStrictEqual(store.acknowledgedIds(), ['alive']);
        assert.strictEqual(store.pruneTo(new Set(['alive'])), 0);

        const reopened = open();
        assert.deepStrictEqual(reopened.acknowledgedIds(), ['alive'], 'the prune is persisted');
    });

    test('the bound drops the oldest acknowledgements first', () => {
        const store = open({ maxIds: 2, now: tickingClock() });
        store.acknowledge('first');
        store.acknowledge('second');
        store.acknowledge('third');

        assert.deepStrictEqual(store.acknowledgedIds().sort(), ['second', 'third']);
        assert.strictEqual(open().isAcknowledged('first'), false, 'the eviction is persisted');
    });

    test('re-acknowledging refreshes the timestamp without duplicating the id', () => {
        const clock = tickingClock();
        const store = open({ now: clock });
        store.acknowledge('exec-1');
        const firstStamp = store.acknowledgedIds().length;
        store.acknowledge('exec-1');

        assert.strictEqual(firstStamp, 1);
        assert.deepStrictEqual(store.acknowledgedIds(), ['exec-1']);

        const raw = JSON.parse(fs.readFileSync(path.join(dir, ACKNOWLEDGEMENT_FILE_NAME), 'utf-8')) as {
            acknowledgedAt: Record<string, string>;
        };
        assert.notStrictEqual(
            raw.acknowledgedAt['exec-1'],
            '2026-12-13T12:00:00.000Z',
            'the newest acknowledgement time wins'
        );
    });

    test('unacknowledging an unknown id is a no-op', () => {
        const store = open();
        assert.doesNotThrow(() => store.unacknowledge('never-seen'));
        assert.deepStrictEqual(store.acknowledgedIds(), []);
        assert.ok(!fs.existsSync(path.join(dir, ACKNOWLEDGEMENT_FILE_NAME)), 'nothing was written');
    });

    test('a corrupt file reads as an empty set, logs once and can be repaired', () => {
        fs.writeFileSync(path.join(dir, ACKNOWLEDGEMENT_FILE_NAME), '{ not json', 'utf-8');
        const store = open();

        assert.strictEqual(store.isAcknowledged('anything'), false);
        assert.deepStrictEqual(store.acknowledgedIds(), []);
        assert.strictEqual(logs.filter((line) => line.includes('unreadable')).length, 1);

        store.acknowledge('repaired');
        assert.strictEqual(open().isAcknowledged('repaired'), true);
    });

    test('a file with the wrong shape reads as empty instead of crashing', () => {
        fs.writeFileSync(path.join(dir, ACKNOWLEDGEMENT_FILE_NAME), '[]', 'utf-8');
        const store = open();
        assert.deepStrictEqual(store.acknowledgedIds(), []);
        assert.ok(logs.some((line) => line.includes('acknowledgedAt')));
    });

    test('a missing directory is created on the first write', () => {
        const nested = path.join(dir, 'deep', 'nested');
        const store = new AgentAcknowledgementStore({ storageDir: nested, log: (line) => logs.push(line) });
        store.acknowledge('exec-1');
        assert.ok(fs.existsSync(path.join(nested, ACKNOWLEDGEMENT_FILE_NAME)));
    });

    test('an unwritable location is logged once and never thrown', () => {
        const filePath = path.join(dir, 'not-a-directory');
        fs.writeFileSync(filePath, 'x', 'utf-8');
        const store = new AgentAcknowledgementStore({
            storageDir: filePath,
            log: (line) => logs.push(line),
        });

        assert.doesNotThrow(() => {
            store.acknowledge('can-not-persist');
            store.unacknowledge('can-not-persist');
        });
        assert.strictEqual(store.isAcknowledged('can-not-persist'), false, 'the in-memory set still reflects the call');
        assert.strictEqual(logs.filter((line) => line.includes('non-fatal')).length, 1);
    });

    test('empty ids are ignored', () => {
        const store = open();
        store.acknowledge('');
        store.unacknowledge('');
        assert.strictEqual(store.isAcknowledged(''), false);
        assert.deepStrictEqual(store.acknowledgedIds(), []);
    });

    test('dispose() stops further reads and writes', () => {
        const store = open();
        store.acknowledge('before');
        store.dispose();
        assert.strictEqual(store.isAcknowledged('before'), false);
        store.acknowledge('after');
        assert.deepStrictEqual(open().acknowledgedIds(), ['before'], 'nothing was written after dispose');
    });
});

