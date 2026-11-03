/// <reference types="bun" />
import { it, expect } from 'bun:test';

import { creBound } from './index.ts';

/**
 * `bind:` 的 `listen` 可能被调用多次（分支复用、槽位重挂）。
 * 每次重新 listen 之前必须退订上一次，否则事件总线上会堆一串重复回调。
 */
it('重复 listen 会先退订上一次', () => {
    let active = 0;
    let calls = 0;

    const bound = creBound(null, (update) => {
        active += 1;
        calls += 1;

        return () => {
            active -= 1;
        };
    });

    bound.listen?.(() => {});
    bound.listen?.(() => {});
    bound.listen?.(() => {});

    expect(calls).toBe(3);
    expect(active).toBe(1); // 只有最后一次还挂着
});

it('listen 没有返回值时不会报错', () => {
    let calls = 0;

    const bound = creBound(null, () => {
        calls += 1;
    });

    bound.listen?.(() => {});
    bound.listen?.(() => {});

    expect(calls).toBe(2);
});
