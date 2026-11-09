/// <reference types="bun" />
import { beforeAll, expect, it } from 'bun:test';
import { Window } from 'happy-dom';
import type { Document } from 'happy-dom';
import { join } from 'node:path';

import { compile } from '..';

/**
 * `{#for}` 的源数组调用**只读**方法时，回调不能被 `mutationCalls` 提取出去。
 *
 * `mutationCalls` 之前先算 `args`（对每个参数调 `reuse()`）再判断方法名：
 * `items.filter((x) => ...)` 里 `items` 是某个列表的源，于是走进来，回调被打包成
 * `const __value$N = ...` 插到语句外面，原位置只剩 `items.filter()` ——
 * 轻则语义错（全删），重则产物语法错误（`Illegal return statement`）。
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

it('keyed for 的源数组调 filter 时，回调留在原地且行为正确', async () => {
    const js = compile(
        `<script>
    let items = $state<Array<{ id: number }>>([{ id: 1 }, { id: 2 }, { id: 3 }]);

    function remove(id: number): void {
        items = items.filter((item) => item.id !== id);
    }
</script>

{#for item of items with key = item.id}
    <p class="row">{item.id}</p>
{/for}

<button class="remove" onclick={() => remove(1)}>x</button>`,
        { runtimeModule: runtimePath, filename: 'readonly-method.grain' }
    ).js;

    // 回调必须还在 `filter(` 里面（之前被提到语句外面）
    expect(js).toContain('items.filter((item) => item.id !== id)');
    expect(js.includes('__value$')).toBe(false);

    const file = tmp('readonly-method.ts');

    await Bun.write(file, js);

    const module = await import(file);
    const target = document.createElement('div');

    document.body.appendChild(target);
    module.default(target);

    expect(target.querySelectorAll('.row').length).toBe(3);

    (target.querySelector('.remove') as HTMLElement).dispatchEvent(
        new window.MouseEvent('click', { bubbles: true })
    );

    // 真的删掉了 id = 1 那行，而不是把整个数组清空
    const ids = [...target.querySelectorAll('.row')].map(
        (row) => row.textContent
    );

    expect(ids).toEqual(['2', '3']);
});
