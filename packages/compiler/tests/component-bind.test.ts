/// <reference types="bun" />
import { beforeAll, it, expect } from 'bun:test';
import { Window } from 'happy-dom';
import type { Document } from 'happy-dom';
import { join } from 'node:path';

import { compile } from '..';

/**
 * 组件 `bind:xxx` 的对象形式（只有一层括号）：
 *
 * ```grain
 * <Child bind:checked={ get: () => on, set: (v) => (on = v) } />
 * ```
 *
 * 验证：子组件能读到值；父级改状态后子组件 DOM 跟着变。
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

const build = async (source: string, name: string): Promise<string> => {
    const js = compile(source, { runtimeModule: runtimePath, filename: `${name}.grain` }).js;
    const file = tmp(`${name}.ts`);

    await Bun.write(file, js);

    return file;
};

it('bind: 对象形式跟随父级状态', async () => {
    const childPath = await build(
        `<script>
    let { checked } = $props<{ checked: { get: () => boolean; set: (v: boolean) => void } }>();
</script>

<button class="sw">{checked.get() ? "ON" : "OFF"}</button>`,
        'probe-child',
    );

    const parentPath = await build(
        `<script>
    import Child from "${childPath.replace(/\\/g, '/')}";

    let on = $state(false);

    function flip() {
        on = !on;
    }
</script>

<Child bind:checked={ get: () => on, set: (v: boolean) => (on = v) } />
<button class="flip" onclick={flip}>f</button>`,
        'probe-parent',
    );

    const module = await import(parentPath);
    const target = document.createElement('div');

    document.body.appendChild(target);
    module.default(target);

    const sw = target.querySelector('.sw')!;

    expect(sw.textContent).toBe('OFF');

    (target.querySelector('.flip') as HTMLElement).dispatchEvent(
        new window.MouseEvent('click', { bubbles: true }),
    );

    expect(sw.textContent).toBe('ON');
});
