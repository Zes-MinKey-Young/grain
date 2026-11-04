/// <reference types="bun" />
import { beforeAll, it, expect } from 'bun:test';
import { Window } from 'happy-dom';
import type { Document } from 'happy-dom';
import { join } from 'node:path';

import { compile } from '..';

/**
 * 事件面板「表达式 ↔ 缓动求值器」来回切换的回归用例。
 *
 * 结构要和真实面板一致：
 *   · 外层 `{#if}/{:else}` 决定求值器种类
 *   · else 分支里再嵌一层 `{#if}` 决定缓动种类
 *   · 缓动分支里放组件，组件在 `onmount` 里往自己的容器挂 canvas
 *
 * 反复切换（不是只切一次）之后，上一支的 DOM 必须被清干净。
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
    const js = compile(source, {
        runtimeModule: runtimePath,
        filename: `${name}.grain`
    }).js;
    const file = tmp(`${name}.ts`);

    await Bun.write(file, js);

    return file;
};

const norm = (path: string): string => path.replace(/\\/g, '/');

it('{:else} 里有 {#for}（带 key）时，切分支后列表行也要消失', async () => {
    const page = await build(
        `<script>
    let flag = $state(false);
    const items = ["a", "b", "c"];
</script>

<button class="toggle" onclick={() => (flag = !flag)}>t</button>

<div class="host">
    {#if flag}
        <div class="expr">expr</div>
    {:else}
        {#for item of items with key = item}
            <div class="row">{item}</div>
        {/for}
        <div class="after">after</div>
    {/if}
</div>`,
        'eval-for-page'
    );

    const module = await import(page);
    const target = document.createElement('div');

    document.body.appendChild(target);
    module.default(target);

    expect(target.querySelectorAll('.row').length).toBe(3);

    (target.querySelector('.toggle') as HTMLElement).dispatchEvent(
        new window.MouseEvent('click', { bubbles: true })
    );

    expect(target.querySelector('.expr')).toBeTruthy();
    // 列表行不在分支 fragment 的 `nodes` 快照里，不显式 dispose 就会留下来
    expect(target.querySelectorAll('.row').length).toBe(0);
    expect(target.querySelector('.after')).toBeNull();

    // 切回来：分支复活时，没 dispose 的旧列表会把保留的行再 sync 一遍
    (target.querySelector('.toggle') as HTMLElement).dispatchEvent(
        new window.MouseEvent('click', { bubbles: true })
    );

    expect(target.querySelector('.expr')).toBeNull();
    expect(target.querySelectorAll('.row').length).toBe(3);
});

it('组件把节点挂成分支的兄弟节点时，切分支也要一起清掉', async () => {
    const siblingComp = await build(
        `<div class="self" bind:this={box}></div>

<script onmount>
    if (box && box.parentNode) {
        const extra = document.createElement("canvas");
        extra.className = "sibling-extra";
        box.parentNode.appendChild(extra);
    }
</script>`,
        'eval-sibling'
    );

    const page = await build(
        `<script>
    import SiblingComp from "${norm(siblingComp)}";

    let flag = $state(false);
</script>

<button class="toggle" onclick={() => (flag = !flag)}>t</button>

<div class="host">
    {#if flag}
        <div class="expr">expr</div>
    {:else}
        <SiblingComp />
    {/if}
</div>`,
        'eval-sibling-page'
    );

    const module = await import(page);
    const target = document.createElement('div');

    document.body.appendChild(target);
    module.default(target);

    expect(target.querySelector('.sibling-extra')).toBeTruthy();

    (target.querySelector('.toggle') as HTMLElement).dispatchEvent(
        new window.MouseEvent('click', { bubbles: true })
    );

    expect(target.querySelector('.expr')).toBeTruthy();
    expect(target.querySelector('.self')).toBeNull();
    expect(target.querySelector('.sibling-extra')).toBeNull();
});

it('{:else} 里放带 bind: 对象属性的组件，切分支后它也不能复活', async () => {
    // 类似 Segmented：`bind:value={ get, set }` 会生成 props 更新器
    const picker = await build(
        `<script>
    let { value } = $props<{
        value: { get: () => number; set: (v: number) => void };
    }>();
</script>

<div class="picker" onclick={() => value.set(1)}>{value.get()}</div>`,
        'eval-picker'
    );

    const page = await build(
        `<script>
    import Picker from "${norm(picker)}";

    let evalKind = $state("eased");
    let picked = $state(0);
</script>

<button class="toggle" onclick={() => {
    evalKind = evalKind === "eased" ? "expression" : "eased";
}}>t</button>

<div class="eval" onchange={() => {}}>
    {#if evalKind === "expression"}
        <div class="expr">expr</div>
    {:else}
        <Picker bind:value={ get: () => picked, set: (v) => (picked = v) } />
    {/if}
</div>`,
        'eval-picker-page'
    );

    const module = await import(page);
    const target = document.createElement('div');

    document.body.appendChild(target);
    module.default(target);

    const toggle = target.querySelector('.toggle') as HTMLElement;
    const click = () =>
        toggle.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

    expect(target.querySelector('.picker')).toBeTruthy();

    click();
    expect(target.querySelector('.picker')).toBeNull();

    click();
    expect(target.querySelectorAll('.picker').length).toBe(1);

    click();
    expect(target.querySelector('.picker')).toBeNull();
});

it('表达式 / 缓动求值器反复切换，旧分支的节点都被移除', async () => {
    // 贝塞尔编辑器那样的组件：onmount 时往容器里挂 canvas
    const canvasComp = await build(
        `<div class="bezier" bind:this={box}></div>

<script onmount>
    if (box) {
        const canvas = document.createElement("canvas");
        canvas.className = "bezier-canvas";
        box.appendChild(canvas);
    }
</script>`,
        'eval-canvas'
    );

    // 普通缓动那一支的组件
    const boxComp = await build(
        `<div class="easing-box">preset</div>`,
        'eval-box'
    );

    const page = await build(
        `<script>
    import CanvasComp from "${norm(canvasComp)}";
    import BoxComp from "${norm(boxComp)}";

    let evalKind = $state("eased");
    let easingKind = $state("bezier");
</script>

<button class="toggle" onclick={() => {
    evalKind = evalKind === "eased" ? "expression" : "eased";
}}>t</button>

<div class="eval">
    {#if evalKind === "expression"}
        <label class="expr"><input class="expr-input" /></label>
    {:else}
        <div class="eased-head">缓动</div>

        {#if easingKind === "bezier"}
            <CanvasComp />
        {:else}
            <BoxComp />
        {/if}
    {/if}
</div>`,
        'eval-page'
    );

    const module = await import(page);
    const target = document.createElement('div');

    document.body.appendChild(target);
    module.default(target);

    const toggle = target.querySelector('.toggle') as HTMLElement;
    const click = () =>
        toggle.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

    // 初始：缓动分支
    expect(target.querySelector('.eased-head')).toBeTruthy();
    expect(target.querySelector('.bezier')).toBeTruthy();
    expect(target.querySelector('.bezier-canvas')).toBeTruthy();

    // 第一次：切到表达式
    click();
    expect(target.querySelector('.expr-input')).toBeTruthy();
    expect(target.querySelector('.eased-head')).toBeNull();
    expect(target.querySelector('.bezier')).toBeNull();
    expect(target.querySelector('.bezier-canvas')).toBeNull();

    // 第二次：切回缓动（分支被缓存复用）
    click();
    expect(target.querySelector('.eased-head')).toBeTruthy();
    expect(target.querySelector('.expr-input')).toBeNull();

    // 第三次：再切到表达式，旧分支必须**再次**被清掉
    click();
    expect(target.querySelector('.expr-input')).toBeTruthy();
    expect(target.querySelector('.eased-head')).toBeNull();
    expect(target.querySelector('.bezier')).toBeNull();
    expect(target.querySelector('.bezier-canvas')).toBeNull();

    // 而且表达式输入框不能重复出现
    expect(target.querySelectorAll('.expr-input').length).toBe(1);
});
