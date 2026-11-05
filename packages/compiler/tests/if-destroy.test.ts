/// <reference types="bun" />
import { beforeAll, it, expect } from 'bun:test';
import { Window } from 'happy-dom';
import type { Document } from 'happy-dom';
import { join } from 'node:path';

import { compile } from '..';

/**
 * `{#if}` 换分支时的**销毁**语义。
 *
 * 之前只 dispose 了分支里的 `{#for}` 列表，组件 shell 还活着：
 *   · props 上的 `listen` 不退订 → 旧实例一直挂在事件总线上
 *   · 切回来又建一个新实例 → 订阅数翻倍（"第二次出现两个"就是这么来的）
 *
 * 现在分支 `dispose` 会连组件和嵌套块一起销毁。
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

/** 一个会在 `listen` 里记账的组件：订阅数就是"活着的实例数" */
const buildProbe = async (name: string): Promise<string> =>
    build(
        `<div class="probe">{value.get()}</div>

<script>
    let { value } = $props<{
        value: { get: () => string; listen?: (update: () => void) => unknown };
    }>();
</script>`,
        name
    );

it('切走分支时组件的 listen 被退订，切回来不重复订阅', async () => {
    const probe = await buildProbe('destroy-probe');

    const page = await build(
        `<script>
    import Probe from "${norm(probe)}";

    let flag = $state(true);

    const counter = { active: 0 };
    (globalThis as any).__destroyCounter = counter;

    const value = {
        get: () => "x",
        listen: () => {
            counter.active += 1;
            return () => { counter.active -= 1; };
        }
    };
</script>

<button class="toggle" onclick={() => (flag = !flag)}>t</button>

{#if flag}
    <Probe value={value} />
{:else}
    <div class="other">other</div>
{/if}`,
        'destroy-page'
    );

    const module = await import(page);
    const target = document.createElement('div');

    document.body.appendChild(target);
    module.default(target);

    const counter = (globalThis as any).__destroyCounter as { active: number };
    const toggle = () =>
        (target.querySelector('.toggle') as HTMLElement).dispatchEvent(
            new window.MouseEvent('click', { bubbles: true })
        );

    expect(counter.active).toBe(1);

    // 切走：分支销毁，订阅必须退掉
    toggle();
    expect(target.querySelector('.probe') === null).toBe(true);
    expect(counter.active).toBe(0);

    // 切回来：新建一份，订阅数回到 1（不是 2）
    toggle();
    expect(target.querySelector('.probe')).toBeTruthy();
    expect(counter.active).toBe(1);

    // 再来一轮，仍然只有一份
    toggle();
    expect(counter.active).toBe(0);
    toggle();
    expect(counter.active).toBe(1);
});

it('外层分支切走时，嵌套分支里的组件也被销毁', async () => {
    const probe = await buildProbe('destroy-probe-nested');

    const page = await build(
        `<script>
    import Probe from "${norm(probe)}";

    let outer = $state(true);
    let inner = $state(true);

    const counter = { active: 0 };
    (globalThis as any).__destroyCounterNested = counter;

    const value = {
        get: () => "x",
        listen: () => {
            counter.active += 1;
            return () => { counter.active -= 1; };
        }
    };
</script>

<button class="outer" onclick={() => (outer = !outer)}>o</button>

{#if outer}
    {#if inner}
        <Probe value={value} />
    {:else}
        <div class="inner-other">x</div>
    {/if}
{:else}
    <div class="outer-other">x</div>
{/if}`,
        'destroy-nested-page'
    );

    const module = await import(page);
    const target = document.createElement('div');

    document.body.appendChild(target);
    module.default(target);

    const counter = (globalThis as any).__destroyCounterNested as {
        active: number;
    };

    expect(counter.active).toBe(1);

    // 切外层：内层分支（含组件）必须一起销毁
    (target.querySelector('.outer') as HTMLElement).dispatchEvent(
        new window.MouseEvent('click', { bubbles: true })
    );

    expect(target.querySelector('.outer-other')).toBeTruthy();
    expect(target.querySelector('.probe') === null).toBe(true);
    expect(counter.active).toBe(0);
});
