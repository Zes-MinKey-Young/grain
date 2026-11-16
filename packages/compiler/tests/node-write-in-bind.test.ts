/// <reference types="bun" />
import { beforeAll, it, expect } from 'bun:test';
import { Window } from 'happy-dom';
import type { Document } from 'happy-dom';
import { join } from 'node:path';

import { compile } from '..';

/*
 * `bind:` 的 setter 里写 `$node` 变量必须走 setter。
 *
 * `nodeWrites()` 只遍历 `<script>` 里的语句；模板里 `bind:` 的 setter
 * (`__bind$N`) 走的是 `guardChanges`，那边原来只加刷新、不做改写 ——
 * 产物里只剩 `node = v` 这种普通赋值，`$node` 的 `set` 从来没被调用。
 *
 * 后果：像 `set: (v) => { applyXxx(v); }` 这种「写节点 → 触发副作用」的
 * 写法整个失效，而且不报错。
 */

const runtimePath = join(import.meta.dir, '..', '..', 'runtime', 'index.ts');
const tmp = (...parts: string[]) =>
    join(import.meta.dir, '..', '..', '..', '.tmp', ...parts);

/**
 * 用**原生 input** 做绑定目标，不 `import` 子组件。
 *
 * 带 `import` 时 `$node` 声明和 `pendingBinds` 的编辑区间会重叠（另一个
 * 既有 bug，产物被切碎），和本条要验的东西无关。
 */
const PAGE = `<script>
    let seen = $state('');

    function report(v: string) {
        seen = v;
    }

    const node = $node({
        get: () => seen,
        set: (v: string) => {
            report(v);

            return v;
        },
        active: true,
    });
</script>

<span class="seen">{seen}</span>
<input class="field" bind:value={node} />`;

let document: Document;

beforeAll(() => {
    const window = new Window();

    document = window.document as unknown as Document;

    const globals = globalThis as unknown as Record<string, unknown>;

    globals.document = document;
    globals.Node = window.Node;
    globals.window = window;
});

it('bind: 的 setter 里写 $node 变量会走 setter', () => {
    const js = compile(PAGE, {
        runtimeModule: runtimePath,
        filename: 'page.grain',
    }).js;

    // 产物里必须出现 `__node$N.set(...)`，而不是只剩裸赋值
    expect(/__node\$\d+\.set\(/.test(js)).toBe(true);
});

it('原生元素写值能穿透到 $node 的 set', async () => {
    const js = compile(PAGE, {
        runtimeModule: runtimePath,
        filename: 'page.grain',
    }).js;
    const file = tmp(`page-${Math.random().toString(36).slice(2)}.ts`);

    await Bun.write(file, js);

    const module = await import(file);
    const target = document.createElement('div');

    document.body.appendChild(target);
    module.default(target);

    const seen = () =>
        (target.querySelector('.seen')?.textContent ?? '').trim();

    expect(seen()).toBe('');

    const input = target.querySelector('.field') as HTMLInputElement;

    input.value = 'hi';

    // happy-dom 的 Event 和 Node 全局的不是同一个类，得让 document 自己造
    const ev = document.createEvent('Event');

    ev.initEvent('input', true, false);
    input.dispatchEvent(ev);

    // 走完 `__bind$` → `__node$N.set('hi')` → `report('hi')` → `seen = 'hi'`
    expect(seen()).toBe('hi');
});
