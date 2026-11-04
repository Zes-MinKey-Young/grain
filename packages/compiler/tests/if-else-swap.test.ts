/// <reference types="bun" />
import { beforeAll, it, expect } from 'bun:test';
import { Window } from 'happy-dom';
import type { Document } from 'happy-dom';
import { join } from 'node:path';

import { compile } from '..';

/**
 * `{#if}` / `{:else}` 互换时，**上一个分支的节点必须被移除**。
 *
 * 移动端事件面板踩到的：求值器从「缓动」切到「表达式」，
 * 表达式输入框出来了，但缓动那一支（组件 / canvas）还留在 DOM 里。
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

/** 产物里 import 用正斜杠，Windows 反斜杠会被当转义 */
const norm = (path: string): string => path.replace(/\\/g, '/');

it('{:else} 里再嵌一层 {#if}，切换外层时内层节点也要清掉', async () => {
    const page = await build(
        `<script>
    let kind = $state("a");
</script>

<button class="toggle" onclick={() => (kind = "b")}>t</button>

{#if kind === "b"}
    <div class="expr">expr</div>
{:else}
    <div class="eased">eased</div>

    {#if kind === "a"}
        <div class="inner-a">inner a</div>
    {:else}
        <div class="inner-x">inner x</div>
    {/if}
{/if}`,
        'swap-nested'
    );

    const module = await import(page);
    const target = document.createElement('div');

    document.body.appendChild(target);
    module.default(target);

    expect(target.querySelector('.eased')).toBeTruthy();
    expect(target.querySelector('.inner-a')).toBeTruthy();

    (target.querySelector('.toggle') as HTMLElement).dispatchEvent(
        new window.MouseEvent('click', { bubbles: true })
    );

    expect(target.querySelector('.expr')).toBeTruthy();
    // 外层切走之后，内层的节点也必须消失
    expect(target.querySelector('.eased')).toBeNull();
    expect(target.querySelector('.inner-a')).toBeNull();
});

it('{:else} 里放组件，切换后组件节点也要消失', async () => {
    const comp = await build(
        `<div class="comp"><canvas></canvas></div>`,
        'swap-comp'
    );

    const page = await build(
        `<script>
    import Comp from "${norm(comp)}";

    let flag = $state(false);
</script>

<button class="toggle" onclick={() => (flag = !flag)}>t</button>

{#if flag}
    <div class="expr">expr</div>
{:else}
    <Comp />
{/if}`,
        'swap-comp-page'
    );

    const module = await import(page);
    const target = document.createElement('div');

    document.body.appendChild(target);
    module.default(target);

    expect(target.querySelector('.comp')).toBeTruthy();

    (target.querySelector('.toggle') as HTMLElement).dispatchEvent(
        new window.MouseEvent('click', { bubbles: true })
    );

    expect(target.querySelector('.expr')).toBeTruthy();
    expect(target.querySelector('.comp')).toBeNull();
});

it('组件在 onmount 里再挂节点，切分支后也要一并消失', async () => {
    const comp = await build(
        `<div class="comp" bind:this={box}></div>

<script onmount>
    if (box) {
        const extra = document.createElement("div");
        extra.className = "late";
        box.appendChild(extra);
    }
</script>`,
        'swap-late'
    );

    const page = await build(
        `<script>
    import Comp from "${norm(comp)}";

    let flag = $state(false);
</script>

<button class="toggle" onclick={() => (flag = !flag)}>t</button>

{#if flag}
    <div class="expr">expr</div>
{:else}
    <Comp />
{/if}`,
        'swap-late-page'
    );

    const module = await import(page);
    const target = document.createElement("div");

    document.body.appendChild(target);
    module.default(target);

    expect(target.querySelector(".late")).toBeTruthy();

    (target.querySelector(".toggle") as HTMLElement).dispatchEvent(
        new window.MouseEvent("click", { bubbles: true })
    );

    expect(target.querySelector(".expr")).toBeTruthy();
    expect(target.querySelector(".comp")).toBeNull();
    expect(target.querySelector(".late")).toBeNull();
});

it('{#if}/{:else} 互换时旧分支被移除', async () => {
    const childA = await build(
        `<div class="a">A</div>`,
        'swap-a'
    );
    const childB = await build(
        `<div class="b">B</div>`,
        'swap-b'
    );

    const page = await build(
        `<script>
    import A from "${norm(childA)}";
    import B from "${norm(childB)}";

    let flag = $state(true);
</script>

<button class="toggle" onclick={() => (flag = !flag)}>t</button>

{#if flag}
    <A />
{:else}
    <B />
{/if}`,
        'swap-page'
    );

    const module = await import(page);
    const target = document.createElement('div');

    document.body.appendChild(target);
    module.default(target);

    expect(target.querySelector('.a')).toBeTruthy();
    expect(target.querySelector('.b')).toBeNull();

    (target.querySelector('.toggle') as HTMLElement).dispatchEvent(
        new window.MouseEvent('click', { bubbles: true })
    );

    expect(target.querySelector('.b')).toBeTruthy();
    // 关键：A 必须被移除
    expect(target.querySelector('.a')).toBeNull();
});
