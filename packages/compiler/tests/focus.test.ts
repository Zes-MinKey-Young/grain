/// <reference types="bun" />
import { beforeAll, it, expect } from 'bun:test';
import { Window } from 'happy-dom';
import type { Document } from 'happy-dom';
import { join } from 'node:path';

import { compile } from '..';

/**
 * `{#if}` 里的输入框打字不能失焦。
 *
 * 真实翻车场景（首页「新建谱面」对话框）：
 *
 * ```grain
 * {#if askingTitle}
 *     <input bind:value={draftTitle} />
 * {/if}
 * ```
 *
 * `bind:value` 的 setter 会刷新它所在的那一层 slot（这里是 `{#if}`），
 * 而 slot 刷新原来会 `removeChild` + `insertBefore` 一遍 —— 节点没变也照做，
 * 等于把输入框从文档里摘下来再挂回去，于是**每敲一个字符焦点就丢**。
 */

const runtimePath = join(import.meta.dir, '..', '..', 'runtime', 'index.ts');
const tmp = (...parts: string[]) => join(import.meta.dir, '..', '..', '..', '.tmp', ...parts);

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

const mount = async (page: string): Promise<Element> => {
    const js = compile(page, { runtimeModule: runtimePath, filename: 'focus.grain' }).js;
    const file = tmp(`focus-${Math.random().toString(36).slice(2)}.ts`);

    await Bun.write(file, js);

    const module = await import(file);
    const target = document.createElement('div');

    document.body.appendChild(target);
    module.default(target);

    return target;
};

const type = (input: HTMLInputElement, value: string) => {
    input.value = value;
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
};

it('{#if} 里 bind:value 的输入框打字不失焦', async () => {
    const target = await mount(`<script>
    let open = $state(true);
    let text = $state("");
</script>

{#if open}
    <input class="field" bind:value={text} />
{/if}`);

    const input = target.querySelector('input') as HTMLInputElement;

    expect(input).not.toBeNull();

    input.focus();
    expect(document.activeElement).toBe(input);

    type(input, 'a');

    // 值进去了、而且焦点还在同一个元素上
    expect(input.value).toBe('a');
    expect(document.activeElement).toBe(input);

    type(input, 'ab');
    expect(input.value).toBe('ab');
    expect(document.activeElement).toBe(input);
});

it('对话框外面还有别的 slot 在刷新时，输入框仍然不失焦', async () => {
    const target = await mount(`<script>
    let open = $state(true);
    let text = $state("");
    let counter = $state(0);
</script>

<p class="counter">{counter}</p>

{#if open}
    <input class="field" bind:value={text} />
{/if}

<button class="bump" onclick={() => (counter += 1)}>+</button>`);

    const input = target.querySelector('input') as HTMLInputElement;

    input.focus();
    type(input, 'x');

    (target.querySelector('.bump') as HTMLElement).dispatchEvent(
        new window.MouseEvent('click', { bubbles: true }),
    );

    expect(target.querySelector('.counter')?.textContent).toBe('1');
    expect(input.value).toBe('x');
    expect(document.activeElement).toBe(input);
});
