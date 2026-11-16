/// <reference types="bun" />
import { beforeAll, it, expect } from 'bun:test';
import { Window } from 'happy-dom';
import type { Document } from 'happy-dom';
import { join } from 'node:path';

import { compile } from '..';

/*
 * `<input type="number">` 的 `bind:value` 要回传 **number**。
 *
 * DOM 的 `value` 永远是字符串，直接回传的话父级拿到 `"5"` —— 做算术就成了
 * 字符串拼接（`"5" + 1 = "51"`），而且要自己 `Number()`。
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

const PAGE = `<script>
    let value = $state(0);
</script>

<span class="out">{typeof value}:{value}</span>
<input class="field" type="number" bind:value={value} />`;

it('type=number 的 bind:value 回传 number', async () => {
    const js = compile(PAGE, {
        runtimeModule: runtimePath,
        filename: 'page.grain',
    }).js;
    const file = tmp(`page-${Math.random().toString(36).slice(2)}.ts`);

    await Bun.write(file, js);

    const module = await import(file);
    const host = document.createElement('div');

    document.body.appendChild(host);
    module.default(host);

    const out = () => (host.querySelector('.out')?.textContent ?? '').trim();
    const input = host.querySelector('.field') as HTMLInputElement;

    expect(out()).toBe('number:0');

    input.value = '42';

    const ev = document.createEvent('Event');

    ev.initEvent('input', true, false);
    input.dispatchEvent(ev);

    // 字符串的话会显示 `string:42`
    expect(out()).toBe('number:42');
});
