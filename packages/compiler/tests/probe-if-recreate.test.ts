import { beforeAll, it, expect } from 'bun:test';

import { Window } from 'happy-dom';
import type { Document } from 'happy-dom';
import { join } from 'node:path';

import { compile } from '..';

let document: Document;

beforeAll(() => {
    const window = new Window({ url: 'http://localhost:3000' });

    document = window.document as unknown as Document;

    const body = document.querySelector('body')!;

    body.appendChild(document.createElement('div'));
});

const mount = (source: string) => {
    const output = compile(source, { filename: 'probe.grain', dev: true });

    const target = document.querySelector('body > div')!;
    const module = new Function(
        'document',
        'window',
        `${output.js.replace(/import\s*\{[^}]*\}\s*from\s*"@graints\/runtime";?/g, '')}
        return create({ target });`
    );
    const runtime = require(join(import.meta.dir, '../../runtime/index.ts'));

    return module(document, { document }, runtime);
};

/**
 * 移动端切 tab 没有动画的排查：切页时 `{#if}` 分支里的轨道元素
 * 是**被复用**还是**被重建**？
 *
 * 重建 → 新元素一出生就带着新 transform，transition 不会触发（正是症状）。
 */
it('probe: 切 tab 时轨道元素是否被重建', () => {
    const probe = compile(
        `<script>
    import { writable } from "@graints/runtime";
    const ready = writable(true);
    const tab = writable(0);
    let track;
    const readyNode = $node({ get: () => ready.get(), listen: (u) => ready.subscribe(u) });
    const tabNode = $node({ get: () => tab.get(), listen: (u) => tab.subscribe(u) });
    function next() { tab.set(tab.get() + 1); }
</script>
<div id="box">
    {#if readyNode}
        <div class="track" bind:this={track} style="transform: translateX({-tabNode * 100}%)">
            <div class="slide">a</div>
            <div class="slide">b</div>
            <div class="slide">c</div>
        </div>
    {/if}
</div>
<button id="next" onclick={next}>next</button>`,
        { filename: 'probe.grain', dev: true }
    );

    console.error('--- js ---');
    console.error(
        probe.js
            .split('\n')
            .filter((line) => /track|creFragment|update\$/.test(line))
            .slice(0, 10)
            .join('\n')
    );

    expect(probe.js.length).toBeGreaterThan(0);
});
