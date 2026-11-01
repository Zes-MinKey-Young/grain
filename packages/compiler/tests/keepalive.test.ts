import { it, expect } from 'bun:test';

import { compile } from '..';

/**
 * `{#if}` 默认跟 Svelte 一致：切走就销毁（`dispose()` + 丢缓存），切回来重建。
 *
 * 想保留状态就在分支内容的**直接子节点**上写 `grain:keepalive`：
 *
 * ```grain
 * {#if tab === 0}
 *     <div grain:keepalive>…</div>
 * {:else}
 *     …
 * {/if}
 * ```
 */
const source = (branch: string) => `<script>
    let tab = $state(0);
    let items = $state([1, 2]);
</script>
{#if tab === 0}
    ${branch}
{:else}
    <p>other</p>
{/if}`;

it('默认每个分支都销毁（keepalive 全 false）', () => {
    const js = compile(source('{#for item of items with key = item}<p>{item}</p>{/for}'), {
        filename: 'Ka.grain'
    }).js;

    expect(js).toContain('const __keepalive$ = [false, false];');
    expect(js).toContain('if (__prevWhich >= 0 && !__keepalive$[__prevWhich]) {');
    expect(js).toContain('?.dispose?.()');
});

it('元素上写 grain:keepalive 的分支不销毁', () => {
    const js = compile(source('<div grain:keepalive>{#for item of items with key = item}<p>{item}</p>{/for}</div>'), {
        filename: 'Ka.grain'
    }).js;

    expect(js).toContain('const __keepalive$ = [true, false];');
});

it('组件上写 grain:keepalive 同样生效', () => {
    const js = compile(source('<Inner grain:keepalive />'), { filename: 'Ka.grain' }).js;

    expect(js).toContain('const __keepalive$ = [true, false];');
});

it('指令本身不会破坏编译（只在直接子节点上认）', () => {
    // 嵌套一层就不认了：语义是"这个分支的内容要不要留着"，只能挂在根上
    const js = compile(source('<section><div grain:keepalive>x</div></section>'), {
        filename: 'Ka.grain'
    }).js;

    expect(js).toContain('const __keepalive$ = [false, false];');
});
