/// <reference types="bun" />
import { it, expect } from 'bun:test';

import { creBound } from './index.ts';

/**
 * `unlisten` 是配套 `listen` 的清理函数。
 *
 * 执行时机（和运行时约定一致）：
 *   1. **重新订阅之前** —— `listen` 会被调用多次（分支复用、槽位重挂），
 *      每次都要先把上一次挂的东西摘干净；
 *   2. **`dispose()` 时** —— 组件真被销毁。
 */
it('重新 listen 之前先执行 unlisten', () => {
    let subscribes = 0;
    let cleanups = 0;
    let active = 0;

    const bound = creBound(
        null,
        () => {
            subscribes += 1;
            active += 1;

            return () => {
                active -= 1;
            };
        },
        () => {
            cleanups += 1;
        }
    );

    bound.listen?.(() => {});
    bound.listen?.(() => {});

    expect(subscribes).toBe(2);
    expect(cleanups).toBe(1); // 第二次订阅前清了一次
    expect(active).toBe(1);
});

it('dispose 会执行 unlisten', () => {
    let cleanups = 0;

    const bound = creBound(null, () => () => {}, () => {
        cleanups += 1;
    });

    bound.listen?.(() => {});

    bound.dispose?.();

    expect(cleanups).toBe(1);
});

it('没有 listen 时 unlisten 也能正常存在（不报错）', () => {
    let cleanups = 0;

    const bound = creBound(null, undefined, () => {
        cleanups += 1;
    });

    // 没有源：listen 直接返回，不会触发清理
    bound.listen?.(() => {});
    expect(cleanups).toBe(0);

    bound.dispose?.();
    expect(cleanups).toBe(1);
});

it('unlisten 抛错不会打断卸载流程', () => {
    const bound = creBound(null, () => () => {}, () => {
        throw new Error('boom');
    });

    bound.listen?.(() => {});

    expect(() => bound.dispose?.()).not.toThrow();
});
