/// <reference types="bun" />
import { beforeAll, it, expect } from 'bun:test';
import { Window } from 'happy-dom';
import type { Document } from 'happy-dom';
import { join } from 'node:path';

import { compile } from '..';

/**
 * 条件块里的多个 `{#for}`：后面那些行的**事件处理器定义不能丢**。
 *
 * `wrapperStatements()` 只给当时已经生成的 `{#for}` 分组；`{#if}` 分支里的
 * 循环是稍后才生成的，所以那份快照里没有它们 —— 占位符 `/*@row:N*\/` 会被
 * 替换成空串，产物里留下悬空的 `__handler$N`（点了 `ReferenceError`）。
 *
 * 结构要凑齐这几样才复现：外层条件 + 内层条件 + 带 `bind:value` 的 `select`
 * + 带 `onclick` 的循环 + 末尾一个没有事件的循环。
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
    globals.HTMLElement = window.HTMLElement;
});

const build = async (source: string, name: string): Promise<string> => {
    const js = compile(source, {
        runtimeModule: runtimePath,
        filename: `${name}.grain`
    }).js;
    const file = tmp(`${name}.ts`);

    await Bun.write(file, js);

    return file;
};

it('条件块里的多个循环：处理器定义不丢，点击能改到 state', async () => {
    const page = await build(
        `<script>
    let show = $state(true);
    let group = $state(true);
    let picked = $state("");
    let chosen = $state("");

    const macros = ["1", "2"];
    const tails = ["3"];
    const linked = ["x", "y"];

    function pick(value: string): void {
        picked = value;
    }
</script>

{#if show}
    <div class="macro">
        {#if group}
            <label class="field">
                <span>值宏</span>
                <select bind:value={chosen}>
                    <option value="">none</option>
                    {#for macro of macros}
                        <option value={macro}>{macro}</option>
                    {/for}
                </select>
            </label>
        {/if}

        {#if group}
            <div class="chips">
                {#for item of linked}
                    <button class="chip" onclick={() => pick(item)}>
                        {item}
                    </button>
                {/for}
            </div>
        {/if}

        {#for tail of tails}
            <span class="tail">{tail}</span>
        {/for}

        <p class="picked">{picked}</p>
    </div>
{/if}`,
        'row-handler-page'
    );

    // 产物里不能有残留占位符，也不能有引用了却没定义的 handler
    const js = await Bun.file(page).text();

    expect(js.includes('@row:')).toBe(false);

    const handlers = [...new Set(js.match(/__handler\$\d+/g) ?? [])];

    for (const handler of handlers) {
        expect(js.includes(`const ${handler} =`)).toBe(true);
    }

    const module = await import(page);
    const target = document.createElement('div');

    document.body.appendChild(target);
    module.default(target);

    const chips = [...target.querySelectorAll('.chip')] as HTMLElement[];

    expect(chips.length).toBe(2);

    // 处理器真的能改到 state 并刷新
    chips[1].dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

    expect(target.querySelector('.picked')?.textContent).toBe('y');

    // 后面那个没有事件的循环也正常渲染
    expect(target.querySelectorAll('.tail').length).toBe(1);
});
