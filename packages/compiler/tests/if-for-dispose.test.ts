/// <reference types="bun" />
import { beforeAll, it, expect } from 'bun:test';
import { Window } from 'happy-dom';
import type { Document } from 'happy-dom';
import { join } from 'node:path';

import { compile } from '..';

/*
 * `{#if}` 分支里直接写带组件的 `{#for}`。
 *
 * `{#for}` 的循环体被生成成一个 `render$X(iter)` 函数，组件更新器定义在它
 * **内部**；而分支的 `dispose` 在 `render` 外面。以前 `dispose` 会把所有见过的
 * 更新器都列出来，于是切分支时抛 `update$N is not defined`。
 *
 * 修法：行内建的组件不进分支的清理列表（它们的更新器只在这里可见），改由
 * `creList` 的项自己 `dispose`。
 */

const runtimePath = join(import.meta.dir, '..', '..', 'runtime', 'index.ts');
const tmp = (...parts: string[]) =>
    join(import.meta.dir, '..', '..', '..', '.tmp', ...parts);

let document: Document;

beforeAll(() => {
    const window = new Window();

    document = window.document as unknown as Document;

    const globals = globalThis as unknown as Record<string, unknown>;

    globals.document = document;
    globals.Node = window.Node;
    globals.window = window;
});

const build = async (source: string, name: string): Promise<void> => {
    await Bun.write(
        tmp(`${name}.ts`),
        compile(source, {
            runtimeModule: runtimePath,
            filename: `${name}.grain`,
        }).js,
    );
};

const PAGE = `<script>
    import Row from './if-for-row.ts';

    let open = $state(true);
    let items = $state([1, 2, 3]);
</script>

<button class="toggle" onclick={() => open = !open}>toggle</button>

{#if open}
    {#for item of items with key = item}
        <Row target={item} />
    {/for}
{/if}`;

it('if 分支里的 for 不会把行内 update 泄漏到 dispose', () => {
    const js = compile(PAGE, {
        runtimeModule: runtimePath,
        filename: 'page.grain',
    }).js;

    /*
     * 分支的 `dispose` 长这样：
     *   dispose: () => { __list$10?.dispose?.(); __ifSubs$3.forEach(...); ... }
     *
     * 里面**不能**出现 `update$N` —— 那是 `render$X` 的局部变量。
     * 行自己的 `dispose` 里出现是正常的（它在 render 作用域内）。
     */
    const lines = js.split('\n');

    const branchDispose = lines.find(
        (line) => line.includes('dispose: () => {') && line.includes('__ifSubs$')
    );

    expect(branchDispose).toBeDefined();
    expect(branchDispose ?? '').not.toMatch(/update\$\d+/);

    // 项的 dispose 里应该有行内组件
    const rowDispose = lines.find(
        (line) => line.includes('dispose: () => {') && line.includes('?.dispose?.();')
    );

    expect(rowDispose).toBeDefined();
});

it('切换 if 不会抛 update$N is not defined', async () => {
    await build(
        `<script>
    let { target } = $props<{ target: number }>();
</script>

<span class="row">{target}</span>`,
        'if-for-row',
    );

    const js = compile(PAGE, {
        runtimeModule: runtimePath,
        filename: 'page.grain',
    }).js;
    const file = tmp(`page-${Math.random().toString(36).slice(2)}.ts`);

    await Bun.write(file, js);

    const module = await import(file);
    const host = document.createElement('div');

    document.body.appendChild(host);
    module.default(host);

    const rows = () => host.querySelectorAll('.row').length;

    expect(rows()).toBe(3);

    const toggle = host.querySelector('.toggle') as HTMLElement;

    expect(() => toggle.click()).not.toThrow();

    expect(rows()).toBe(0);
});
