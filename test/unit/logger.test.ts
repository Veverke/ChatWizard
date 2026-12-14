/**
 * test/unit/logger.test.ts
 *
 * Unit tests for logger.ts — pure utility functions and createLogger.
 * Tests avoid VS Code API where possible; createLogger tests mock the channel.
 */

import * as assert from 'assert';
import { OutputChannelLike, setLoggerHostBindings, withTimeout, getSharedChannel } from '../../src/utils/logger';

suite('logger', () => {
    suite('withTimeout', () => {
        test('resolves when inner promise resolves before timeout', async () => {
            const result = await withTimeout(Promise.resolve('ok'), 1000);
            assert.strictEqual(result, 'ok');
        });

        test('rejects when inner promise rejects before timeout', async () => {
            await assert.rejects(
                withTimeout(Promise.reject(new Error('fail')), 1000),
                /fail/
            );
        });

        test('rejects when timeout elapses before inner promise resolves', async function () {
            this.timeout(5000);
            const slow = new Promise<string>(() => { /* never settles */ });
            await assert.rejects(
                withTimeout(slow, 50, 'slow-op'),
                /Timed out after 50ms: slow-op/
            );
        });
    });

    suite('getSharedChannel', () => {
        test('returns an output channel', () => {
            const channel = getSharedChannel();
            assert.ok(channel);
            // Calling twice returns same channel
            assert.strictEqual(getSharedChannel(), channel);
        });
    });

    suite('createLogger', () => {
        test('creates a logger with default level INFO', () => {
            // Import createLogger inside test so VS Code API is available
            const { createLogger } = require('../../src/utils/logger');
            const log = createLogger('Chat Wizard Test');
            assert.ok(log);
            assert.strictEqual(typeof log.debug, 'function');
            assert.strictEqual(typeof log.info, 'function');
            assert.strictEqual(typeof log.warn, 'function');
            assert.strictEqual(typeof log.error, 'function');
        });

        test('withContext returns a BoundLogger', () => {
            const { createLogger } = require('../../src/utils/logger');
            const log = createLogger('Chat Wizard Test');
            const bound = log.withContext('SubComponent');
            assert.ok(bound);
            assert.strictEqual(typeof bound.debug, 'function');
            assert.strictEqual(typeof bound.info, 'function');
        });

        test('setLevel changes minimum level', () => {
            const { createLogger } = require('../../src/utils/logger');
            const log = createLogger('Chat Wizard Test');
            log.setLevel('DEBUG');
            // After setting DEBUG, all levels should work
            log.debug('test', 'debug msg');
            log.info('test', 'info msg');
            log.warn('test', 'warn msg');
            log.error('test', 'error msg');
            // No assertion needed — just verify no crash
        });

        test('nested withContext chains contexts', () => {
            const { createLogger } = require('../../src/utils/logger');
            const log = createLogger('Chat Wizard Test');
            const a = log.withContext('A');
            const b = a.withContext('B');
            b.info('deep message');
            // Both contexts A > B are present in output
        });

        test('getChannel returns the underlying channel', () => {
            const { createLogger } = require('../../src/utils/logger');
            const log = createLogger('Chat Wizard Test');
            const ch = log.getChannel();
            assert.ok(ch);
            assert.strictEqual(typeof ch.appendLine, 'function');
        });

        test('info with format args invokes sprintf path', () => {
            const { createLogger } = require('../../src/utils/logger');
            const log = createLogger('Chat Wizard Test');
            // %s, %d, %f, %j, %% should all work without throwing
            log.info('fmt', 'string %s', 'hello');
            log.info('fmt', 'number %d', 42);
            log.info('fmt', 'float %f', 3.14);
            log.info('fmt', 'json %j', { a: 1 });
            log.info('fmt', 'percent %%');
            // No assertion — just verify no crash and sprintf path is exercised
        });

        test('warn with format args exercises sprintf', () => {
            const { createLogger } = require('../../src/utils/logger');
            const log = createLogger('Chat Wizard Test');
            log.warn('fmt', 'warning: %s', 'something');
        });

        test('error with format args exercises sprintf', () => {
            const { createLogger } = require('../../src/utils/logger');
            const log = createLogger('Chat Wizard Test');
            log.error('fmt', 'error: %s', 'fail');
        });

        test('debug with format args exercises sprintf', () => {
            const { createLogger } = require('../../src/utils/logger');
            const log = createLogger('Chat Wizard Test');
            log.setLevel('DEBUG');
            log.debug('fmt', 'debug: %s', 'verbose');
        });

        test('bound logger with format args exercises sprintf', () => {
            const { createLogger } = require('../../src/utils/logger');
            const log = createLogger('Chat Wizard Test');
            const bound = log.withContext('Sub');
            bound.setLevel('DEBUG');
            bound.info('info %s', 'arg');
            bound.debug('debug %d', 1);
            bound.warn('warn %j', { x: 1 });
            bound.error('error %f', 2.5);
        });

        test('bound logger getChannel returns the underlying channel', () => {
            const { createLogger } = require('../../src/utils/logger');
            const log = createLogger('Chat Wizard Test');
            const bound = log.withContext('Sub');
            const ch = bound.getChannel();
            assert.ok(ch);
            assert.strictEqual(typeof ch.appendLine, 'function');
        });
    });
});

/*
 * The logger must stay VS Code-free: it decides whether ~18 suites run in the
 * 40 s fast tier or in the extension host (docs/testing.md §6, follow-up 2).
 * These suites pin the lazy-binding contract that makes that split safe.
 */

/** An in-memory channel that records what a logger wrote. */
class RecordingChannel implements OutputChannelLike {
    readonly name: string;
    readonly lines: string[] = [];
    disposed = false;

    constructor(name = 'test') {
        this.name = name;
    }

    append(value: string): void { this.lines.push(value); }
    appendLine(value: string): void { this.lines.push(value); }
    replace(value: string): void { this.lines.length = 0; this.lines.push(value); }
    clear(): void { this.lines.length = 0; }
    show(): void { /* nothing */ }
    hide(): void { /* nothing */ }
    dispose(): void { this.disposed = true; }
}

suite('logger — host bindings are lazy', () => {
    teardown(() => setLoggerHostBindings(undefined));

    test('a logger created at module scope writes to the channel bound later', () => {
        const { createLogger } = require('../../src/utils/logger');
        // Module-scope loggers are created at import time, before activate().
        const early = createLogger();
        const installed = new RecordingChannel('installed');
        setLoggerHostBindings({ channelFactory: () => installed });

        early.info('Late', 'after activate');

        assert.deepStrictEqual(installed.lines.map((line) => line.endsWith('after activate')), [true]);
    });

    test('getSharedChannel() returns the factory channel once bound', () => {
        const installed = new RecordingChannel('shared');
        setLoggerHostBindings({ channelFactory: () => installed });

        assert.strictEqual(getSharedChannel(), installed);
    });

    test('a provider decides the level until a logger overrides it', () => {
        const { createLogger } = require('../../src/utils/logger');
        let level: 'DEBUG' | 'INFO' = 'INFO';
        setLoggerHostBindings({ levelProvider: () => level });
        const channel = new RecordingChannel();
        const logger = createLogger(channel).withContext('Level');

        logger.debug('filtered');
        level = 'DEBUG';
        logger.debug('visible');
        logger.setLevel('ERROR');
        logger.debug('overridden');

        assert.strictEqual(channel.lines.length, 1);
        assert.ok(channel.lines[0].endsWith('visible'));
    });

    test('a throwing provider falls back to INFO instead of throwing', () => {
        const { createLogger } = require('../../src/utils/logger');
        setLoggerHostBindings({ levelProvider: () => { throw new Error('settings broken'); } });
        const channel = new RecordingChannel();
        const logger = createLogger(channel);

        assert.doesNotThrow(() => logger.info('still works'));
        assert.strictEqual(channel.lines.length, 1);
    });

    test('formatting: %j, %% and unknown specifiers', () => {
        const { createLogger } = require('../../src/utils/logger');
        const channel = new RecordingChannel();
        createLogger(channel).info('fmt', 'obj=%j pct=%% unknown=%q', { a: 1 });

        assert.ok(channel.lines[0].includes('obj={"a":1} pct=% unknown=%q'));
    });
});
