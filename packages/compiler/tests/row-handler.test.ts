import { it, expect } from 'bun:test';

import { compile } from '..';

/**
 * `{#for}` 里的内联事件处理器，定义要填回 `render$X` 里的 `/*@row:N*\/` 占位符。
 *
 * 以前只填一次，而 `{:else}` 分支里的 `{#for}` 语句是**之后**才并进
 * `this.statements` 的 —— 占位符那时还不存在，定义被丢掉，产物里留下
 * `onclick: __handler$N` 却没有 `const __handler$N`，运行时
 * `ReferenceError: __handler$N is not defined`。
 */
it('fills row handlers that live in an {:else} branch', () => {
    const js = compile(
        `<script>
    let mode = $state(0);
    let groups = $state([{ name: 'a' }]);

    function toggle(name) {
        mode = name.length;
    }
</script>
{#if mode === -1}
    <p>none</p>
{:else if mode === -2}
    <p>other</p>
{:else}
    {#for group of groups with key = group}
        <div onclick={() => toggle(group.name)}>{group.name}</div>
    {/for}
{/if}`,
        { filename: 'RowHandler.grain' }
    ).js;

    const used = [...js.matchAll(/__handler\$(\d+)/g)].map((match) => match[1]);
    const defined = new Set([...js.matchAll(/const __handler\$(\d+)/g)].map((match) => match[1]));

    expect(used.length).toBeGreaterThan(0);

    for (const name of used) {
        expect(defined.has(name)).toBe(true);
    }
});
