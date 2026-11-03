/// <reference types="bun" />
import { beforeAll, it, expect } from 'bun:test';
import { Window } from 'happy-dom';
import type { Document } from 'happy-dom';
import { join } from 'node:path';

import { compile } from '..';

/**
 * `{#if}` 里的 `{#for}` 不该在**无关状态**变化时消失。
 *
 * 真实翻车场景（底部面板）：`{#if sheetKind === "note"}` 里有
 * 类型按钮（`{#for}`）和 `{#if timeSingle}` 的时间输入；点右上角 switch
 * 改 `timeSingle` 之后，类型按钮整排不见了。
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
    const js = compile(page, { runtimeModule: runtimePath, filename: 'sheet.grain' }).js;
    const file = tmp(`sheet-${Math.random().toString(36).slice(2)}.ts`);

    await Bun.write(file, js);

    const module = await import(file);
    const target = document.createElement('div');

    document.body.appendChild(target);
    module.default(target);

    return target;
};

it('改兄弟 if 的条件不会让 for 那排消失', async () => {
    const target = await mount(`<script>
    let note = $state(true);
    let single = $state(false);
    const options = ["A", "B", "C"];
</script>

{#if note}
    <div class="segmented">
        {#for option of options with key = option}
            <button class="seg">{option}</button>
        {/for}
    </div>

    {#if single}
        <input class="one" />
    {:else}
        <div class="triple">
            <input class="a" /><input class="b" /><input class="c" />
        </div>
    {/if}

    <button class="toggle" onclick={() => (single = !single)}>t</button>
{/if}`);

    expect(target.querySelectorAll('.seg').length).toBe(3);
    expect(target.querySelectorAll('.triple input').length).toBe(3);

    (target.querySelector('.toggle') as HTMLElement).dispatchEvent(
        new window.MouseEvent('click', { bubbles: true }),
    );

    // 切到单框：类型按钮必须还在
    expect(target.querySelectorAll('.seg').length).toBe(3);
    expect(target.querySelector('.one')).not.toBeNull();

    (target.querySelector('.toggle') as HTMLElement).dispatchEvent(
        new window.MouseEvent('click', { bubbles: true }),
    );

    expect(target.querySelectorAll('.seg').length).toBe(3);
    expect(target.querySelectorAll('.triple input').length).toBe(3);
});
