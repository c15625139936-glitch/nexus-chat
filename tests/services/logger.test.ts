// 结构化 logger 单元测试
// 覆盖：字段结构、级别分发、AsyncLocalStorage 并发隔离
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger, runWithRequestId, getRequestId } from '../../services/logger';

type ConsoleCapture = { level: 'info' | 'warn' | 'error'; line: string };

function captureConsole(): { logs: ConsoleCapture[]; restore: () => void } {
    const logs: ConsoleCapture[] = [];
    const raw = { info: console.info, warn: console.warn, error: console.error };
    const mk = (lv: 'info' | 'warn' | 'error') => (line: unknown) => logs.push({ level: lv, line: String(line) });
    console.info = mk('info');
    console.warn = mk('warn');
    console.error = mk('error');
    const restore = () => {
        console.info = raw.info;
        console.warn = raw.warn;
        console.error = raw.error;
    };
    return { logs, restore };
}

describe('services/logger', () => {
    beforeEach(() => {
        // 重置每个测试的 AsyncLocalStorage context
        // AsyncLocalStorage 本身是存储当前上下文的，测试间不需要手动重置，
        // 因为每个测试 runWithRequestId 都有自己的嵌套作用域。
    });

    describe('字段结构', () => {
        it('info 输出包含 level/ts/module/request_id/msg 和附加字段', () => {
            const { logs, restore } = captureConsole();
            runWithRequestId('req-abc', () => {
                const log = createLogger('services/messages');
                log.info('hello', { conversation_id: 'conv-1' });
            });
            restore();

            assert.equal(logs.length, 1);
            const parsed = JSON.parse(logs[0].line);
            assert.equal(parsed.level, 'info');
            assert.ok(typeof parsed.ts === 'string' && !isNaN(new Date(parsed.ts).getTime()), 'ts 必须是可解析的 ISO 字符串');
            assert.equal(parsed.module, 'services/messages');
            assert.equal(parsed.request_id, 'req-abc');
            assert.equal(parsed.msg, 'hello');
            assert.equal(parsed.conversation_id, 'conv-1');
        });

        it('附加字段可缺省', () => {
            const { logs, restore } = captureConsole();
            runWithRequestId('req-x', () => {
                const log = createLogger('m');
                log.info('only msg');
            });
            restore();
            const parsed = JSON.parse(logs[0].line);
            assert.equal(parsed.msg, 'only msg');
        });
    });

    describe('级别分发', () => {
        it('info → console.info, warn → console.warn, error → console.error', () => {
            const { logs, restore } = captureConsole();
            runWithRequestId('req', () => {
                const log = createLogger('m');
                log.info('i');
                log.warn('w');
                log.error('e');
            });
            restore();

            const levels = logs.map((l) => ({ level: l.level, msg: JSON.parse(l.line).msg }));
            assert.deepEqual(levels, [
                { level: 'info', msg: 'i' },
                { level: 'warn', msg: 'w' },
                { level: 'error', msg: 'e' },
            ]);
        });
    });

    describe('AsyncLocalStorage 隔离', () => {
        it('两个嵌套 runWithRequestId 上下文互相独立', async () => {
            const outer: unknown[] = [];
            const inner: unknown[] = [];

            const p1 = runWithRequestId('ctx-A', async () => {
                outer.push(getRequestId());
                // 这里嵌套一个 runWithRequestId，应当切换到 ctx-B
                await runWithRequestId('ctx-B', async () => {
                    inner.push(getRequestId());
                });
                // 回到外层，应当恢复 ctx-A
                outer.push(getRequestId());
            });

            const p2 = runWithRequestId('ctx-C', async () => {
                await Promise.resolve();
                // 此时 p1 的嵌套 runWithRequestId 应当不影响这里
                return getRequestId();
            });

            const [, c] = await Promise.all([p1, p2]);

            assert.deepEqual(outer, ['ctx-A', 'ctx-A']);
            assert.deepEqual(inner, ['ctx-B']);
            assert.equal(c, 'ctx-C');
        });

        it('未在 runWithRequestId 内调用时 request_id 为 null', () => {
            const { logs, restore } = captureConsole();
            const log = createLogger('m');
            log.info('no ctx');
            restore();
            const parsed = JSON.parse(logs[0].line);
            assert.equal(parsed.request_id, null);
            assert.equal(getRequestId(), null);
        });
    });
});
