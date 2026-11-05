/// <reference types="bun" />
import { beforeAll, it, expect } from 'bun:test';
import { Window } from 'happy-dom';
import type { Document } from 'happy-dom';
import { join } from 'node:path';

import { compile } from '..';

/**
 * `{#if}` 关掉之后再打开，分支里的组件必须**重建**（内部 `$state` 归零）。
 *
 * 以前这里是"复用"：条件变假时 `__which < 0` 直接 `return []` 早退，teardown 没跑，
 * `__prevWhich` 还停在旧编号上、缓存项也没丢。于是
 *
 *   · 组件 / 订阅 / `{#for}` 列表全都不 dispose —— 关掉底部面板后整棵树回收不掉
 *   · 下次条件成立时 `__which === __prevWhich`，直接拿旧实例（状态是上次的）
 *
 * 现在的语义和 Svelte 一致：切走销毁，切回来重建；想留着状态就用 `grain:keepalive`。
 */

const runtimePath = join(import.meta.dir, '..', '..', 'runtime', 'index.ts');
const tmp = (...parts: string[]) =>
    join(import.meta.dir, '..', '..', '..', '.tmp', ...parts);

let document: Document;
let window: Window;

beforeAll(() => {
    window = new Window();
    document = window.document as unknown as Document;

    const globals = globalThis as unknown as Record<string, unknown>;

    globals.document = document;
    globals.Node = window.Node;
    globals.window = window;
});

const build = async (source: string, name: string): Promise<string> => {
    const js = compile(source, { runtimeModule: runtimePath, filename: `${name}.grain` }).js;
    const file = tmp(`${name}.ts`);

    await Bun.write(file, js);

    return file;
};

it('{#if} 关掉再打开，组件是新建的（内部状态重置）', async () => {
    const childPath = await build(
        `<script>
    let count = $state(0);
</script>

<button class="inc" onclick={() => (count += 1)}>{count}</button>`,
        'rebuild-child',
    );

    const parentPath = await build(
        `<script>
    import Child from "${childPath.replace(/\\/g, '/')}";

    let open = $state(true);
</script>

<button class="toggle" onclick={() => (open = !open)}>t</button>
{#if open}
    <Child />
{/if}`,
        'rebuild-parent',
    );

    const module = await import(parentPath);
    const target = document.createElement('div');

    document.body.appendChild(target);
    module.default(target);

    const inc = target.querySelector('.inc') as HTMLElement;
    const toggle = target.querySelector('.toggle') as HTMLElement;

    inc.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    inc.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

    expect(target.querySelector('.inc')).toBeTruthy();

    // 关掉分支
    toggle.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

    // 分支内容应该已经从 DOM 上摘掉了
    expect(target.querySelector('.inc')).toBeFalsy();

    // 再打开
    toggle.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

    const again = target.querySelector('.inc') as HTMLElement;

    // 关键断言：内部计数归零 —— 说明是新建的实例，不是复用
    expect(again.textContent).toBe('0');
});
