/// <reference types="bun" />
import { beforeAll, it, expect } from 'bun:test';
import { Window } from 'happy-dom';
import type { Document } from 'happy-dom';
import { join } from 'node:path';

import { compile } from '..';

/**
 * 传给组件的绑定值带 `listen` 时，通知要能驱动子组件重算。
 *
 * 之前只有**元素属性 / 插值**上的绑定值会被 `listen` 驱动，组件 props 这条路径
 * 没人调用 `listen` —— 于是"操作执行了、开关不变"。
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

it('组件的绑定值收到 listen 通知后会重算', async () => {
    const childPath = await build(
        `<script>
    let { checked } = $props<{ checked: { get: () => boolean; set: (v: boolean) => void } }>();
</script>

<button class="sw">{checked.get() ? "ON" : "OFF"}</button>`,
        'listen-child',
    );

    const parentPath = await build(
        `<script>
    import Child from "${childPath.replace(/\\/g, '/')}";

    // 外部真相：一个普通对象，改了它之后手动触发 notify（模拟 operationList）
    const source = { value: false, notify: () => {} };

    // 脚本里声明的变量是**每个实例**一份，测试里拿不到，挂到 globals 上观察
    (globalThis as any).__listenSource = source;
</script>

<Child bind:checked={ get: () => source.value, set: (v: boolean) => (source.value = v), listen: (u) => { source.notify = u; } } />`,
        'listen-parent',
    );

    const module = await import(parentPath);
    const target = document.createElement('div');

    document.body.appendChild(target);
    module.default(target);

    const sw = target.querySelector('.sw')!;

    expect(sw.textContent).toBe('OFF');

    // 模拟 operationList 发出 needsupdate
    const source = (globalThis as any).__listenSource;

    // 运行时应该已经调用过 `listen`，把 notify 换成了"重算"回调
    expect(typeof source.notify).toBe('function');

    source.value = true;
    source.notify();

    expect(sw.textContent).toBe('ON');
});
