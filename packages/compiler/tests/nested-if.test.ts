/// <reference types="bun" />
import { beforeAll, it, expect } from 'bun:test';
import { Window } from 'happy-dom';
import type { Document } from 'happy-dom';
import { join } from 'node:path';

import { compile } from '..';

/**
 * `{#if}` 里再套 `{#if}` 时，内层必须跟着自己的条件刷新。
 *
 * 真实翻车场景（移动端播放器的全屏锁定按钮）：
 *
 * ```grain
 * {#if fullscreen}
 *     <button>
 *         {#if locked}<锁图标/>{:else}<开锁图标/>{/if}
 *     </button>
 * {/if}
 * ```
 *
 * 点一下按钮 `locked` 变成 true，外层按钮的 class 刷新了（其它控件消失），
 * 但内层分支没重算 —— 图标还停在"开锁"，要等按钮 class 再变一次
 * （按住解锁时 `unlocking` 变化）才顺手刷新。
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
    const js = compile(page, { runtimeModule: runtimePath, filename: 'nested-if.grain' }).js;
    const file = tmp(`nested-if-${Math.random().toString(36).slice(2)}.ts`);

    await Bun.write(file, js);

    const module = await import(file);
    const target = document.createElement('div');

    document.body.appendChild(target);
    module.default(target);

    return target;
};

const click = (node: Element) =>
    node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

it('外层分支是后来才建的，内层仍然跟着刷新', async () => {
    const target = await mount(`<script>
    let fullscreen = $state(false);
    let locked = $state(false);

    function enter() {
        fullscreen = true;
    }

    function lock() {
        locked = !locked;
    }
</script>

<button class="enter" onclick={enter}>enter</button>

{#if fullscreen}
    <button class="btn" onpointerdown={lock}>
        {#if locked}
            <span class="on">locked</span>
        {:else}
            <span class="off">open</span>
        {/if}
    </button>
{/if}`);

    click(target.querySelector('.enter')!);

    const button = target.querySelector('.btn');

    expect(button).not.toBeNull();
    expect(target.querySelector('.off')).not.toBeNull();

    button!.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true }));

    expect(target.querySelector('.on')).not.toBeNull();
    expect(target.querySelector('.off')).toBeNull();
});

it('内层 {#if} 跟着自己的条件切换（外层由另一个状态控制）', async () => {
    const target = await mount(`<script>
    let fullscreen = $state(true);
    let locked = $state(false);

    function lock() {
        locked = !locked;
    }
</script>

{#if fullscreen}
    <button class="btn {locked ? "locked" : ""}" onpointerdown={lock}>
        {#if locked}
            <span class="on">locked</span>
        {:else}
            <span class="off">open</span>
        {/if}
    </button>
{/if}`);

    const button = target.querySelector('.btn')!;

    expect(target.querySelector('.off')).not.toBeNull();

    // 真实场景用的是 pointerdown（不是 click）
    button.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true }));

    expect(button.className).toContain('locked');
    expect(target.querySelector('.on')).not.toBeNull();
    expect(target.querySelector('.off')).toBeNull();
});

it('内层 {#if} 在外层已展开时跟着自己的条件切换', async () => {
    const target = await mount(`<script>
    let open = $state(true);
    let locked = $state(false);

    function toggle() {
        locked = !locked;
    }
</script>

{#if open}
    <button class="btn" onclick={toggle}>
        {#if locked}
            <span class="on">locked</span>
        {:else}
            <span class="off">open</span>
        {/if}
    </button>
{/if}`);

    const button = target.querySelector('.btn');

    expect(button).not.toBeNull();
    expect(target.querySelector('.off')).not.toBeNull();
    expect(target.querySelector('.on')).toBeNull();

    click(button!);

    // 外层不变、只有内层条件变 —— 这里必须换过来
    expect(target.querySelector('.on')).not.toBeNull();
    expect(target.querySelector('.off')).toBeNull();
});
