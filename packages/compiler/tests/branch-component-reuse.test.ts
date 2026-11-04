/// <reference types="bun" />
import { beforeAll, it, expect } from 'bun:test';
import { Window } from 'happy-dom';
import type { Document } from 'happy-dom';
import { join } from 'node:path';

import { compile } from '..';

/**
 * `{#if}` 里的组件**实例会被复用**：分支关掉再打开，拿到的是同一个组件，
 * 它内部 `$state` 的值还在。
 *
 * 这条不是"bug"，而是运行时对分支节点做缓存的结果。但它是很多线上问题的根源：
 *
 *   · 底部面板第二次打开只剩凸起 —— `SheetShell` 的 `closing` 还留着 true，
 *     `.closing` 的 `forwards` 动画把面板停在屏幕外；
 *   · 第二次点 `i` 打不开 —— 组件以为"已经打开过"，初始化逻辑没重跑。
 *
 * 所以用测试把它钉住：**组件不能假设自己每次挂载都是全新的**。
 * 真要做"每次重置"，得在关闭路径上主动复位（或者让分支不缓存）。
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

it('{#if} 关掉再打开，组件内部状态还在（实例被复用）', async () => {
    const childPath = await build(
        `<script>
    let count = $state(0);
</script>

<button class="inc" onclick={() => (count += 1)}>{count}</button>`,
        'reuse-child',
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
        'reuse-parent',
    );

    const module = await import(parentPath);
    const target = document.createElement('div');

    document.body.appendChild(target);
    module.default(target);

    const inc = target.querySelector('.inc') as HTMLElement;
    const toggle = target.querySelector('.toggle') as HTMLElement;

    inc.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    inc.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

    expect(document.querySelector('.inc')).toBeTruthy();

    // 关掉分支
    toggle.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

    // 再打开
    toggle.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

    const again = document.querySelector('.inc') as HTMLElement;

    // 关键断言：内部计数没有被重置 —— 说明用的是同一个实例
    expect(again.textContent).toBe('2');
});
