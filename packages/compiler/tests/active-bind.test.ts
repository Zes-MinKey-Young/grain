/// <reference types="bun" />
import { beforeAll, it, expect } from 'bun:test';
import { Window } from 'happy-dom';
import type { Document } from 'happy-dom';
import { join } from 'node:path';

import { compile } from '..';

/*
 * `bind:` 的 `active: true` 在**组件**上要生效。
 *
 * 场景：父级的 `get` 读的不是响应式变量（比如某个类实例上的普通字段），
 * 编译期算不出依赖，setter 跑完没有任何刷新调度 —— 子组件会停在旧状态。
 * 运行时原先只在原生元素的绑定路径处理 `active`，组件 props 那条路
 * (`wireProps`) 只认 `listen`，于是这个标记被忽略。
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

const build = async (source: string, name: string): Promise<string> => {
    await Bun.write(
        tmp(`${name}.ts`),
        compile(source, {
            runtimeModule: runtimePath,
            filename: `${name}.grain`,
        }).js,
    );

    return `./${name}.ts`;
};

const mount = async (page: string): Promise<Element> => {
    const js = compile(page, {
        runtimeModule: runtimePath,
        filename: 'page.grain',
    }).js;
    const file = tmp(`page-${Math.random().toString(36).slice(2)}.ts`);

    await Bun.write(file, js);

    const module = await import(file);
    const target = document.createElement('div');

    document.body.appendChild(target);
    module.default(target);

    return target;
};

/** 子组件：一个受控开关，`class` 完全由 `checked.get()` 决定 */
const CHILD = `<script>
    let { checked } = $props<{
        checked: { get: () => boolean; set: (v: boolean) => void };
    }>();
</script>

<button class="toggle {checked.get() ? 'on' : 'off'}" onclick={() => checked.set(!checked.get())}>x</button>`;

/** 父组件：源是**普通变量**，不是 `$state` —— 正是 `active` 要解决的场景 */
const parent = (active: boolean): string => `<script>
    import Toggle from './active-child.ts';

    // 故意用普通变量：编译期算不出谁依赖它
    let flag = false;

    function apply(value: boolean) {
        flag = value;
    }
</script>

<Toggle bind:checked={get: () => flag, set: (value: boolean) => {
    apply(value);
}${active ? ', active: true' : ''}} />`;

const classOf = (target: Element): string =>
    target.querySelector('button')?.getAttribute('class') ?? '';

it('active: true 时，get 读普通变量也能在点击后刷新', async () => {
    await build(CHILD, 'active-child');

    const target = await mount(parent(true));
    const button = target.querySelector('button') as HTMLElement;

    expect(classOf(target)).toContain('off');

    button.click();

    expect(classOf(target)).toContain('on');
});

it('没有 active 时不会刷新（对照组，说明是 active 起的作用）', async () => {
    await build(CHILD, 'active-child');

    const target = await mount(parent(false));
    const button = target.querySelector('button') as HTMLElement;

    expect(classOf(target)).toContain('off');

    button.click();

    // 父级没有响应式写入 → 子组件不会重渲染，仍是 off
    expect(classOf(target)).toContain('off');
});
