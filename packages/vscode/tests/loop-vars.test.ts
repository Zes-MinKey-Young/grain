/// <reference types="bun" />

import { it, expect } from 'bun:test';

import { analyze } from '../src/analysis.js';

/**
 * `{#for}` 的循环变量要被收集并**带上类型**。
 *
 * 虚拟文件里模板区域是空白，循环体里的 `{item.id}` 得靠末尾补的
 * `declare const item: ...` 才能解析 —— 收不到就报 `Cannot find name`，
 * 类型给成 `any` 就丢掉了成员补全和类型检查。
 */

it('collects loop vars from the main branch', () => {
    const source = `<script>
    let items = $state<Array<{ id: number }>>([]);
</script>

{#for item of items}
    <p>{item.id}</p>
{/for}`;

    const virtual = analyze(source, 'App.grain').virtualText();

    expect(virtual).toContain('declare const item: (typeof items)[number];');
});

it('collects loop vars from an if/else branch', () => {
    // 之前的坑：`collectLoopNames` 只递归 children / fallback，漏了
    // IfBlock 的 alternates —— `{:else}` 里的 `{#for}` 完全收不到
    const source = `<script>
    let errors = $state<Array<{ message: string; fixed: boolean }>>([]);
</script>

{#if errors.length === 0}
    <p>none</p>
{:else}
    {#for error of errors}
        <p>{error.message}</p>
    {/for}
{/if}`;

    const virtual = analyze(source, 'App.grain').virtualText();

    expect(virtual).toContain(
        'declare const error: (typeof errors)[number];',
    );
});

it('collects loop vars from an else-if branch', () => {
    const source = `<script>
    let notes = $state<Array<{ id: number }>>([]);
</script>

{#if notes.length === 0}
    <p>none</p>
{:else if notes.length > 0}
    {#for note of notes}
        <p>{note.id}</p>
    {/for}
{/if}`;

    const virtual = analyze(source, 'App.grain').virtualText();

    expect(virtual).toContain('declare const note: (typeof notes)[number];');
});

it('falls back to any for destructuring', () => {
    // `[a, b] of pairs` 里每个变量是元素的一部分，不能统一写 `(typeof pairs)[number]`
    const source = `<script>
    let pairs = $state<Array<[number, string]>>([]);
</script>

{#for [id, name] of pairs}
    <p>{id}{name}</p>
{/for}`;

    const virtual = analyze(source, 'App.grain').virtualText();

    expect(virtual).toContain('declare let id: any;');
    expect(virtual).toContain('declare let name: any;');
});

it('falls back to any for complex iterables', () => {
    const source = `<script>
    let items = $state<number[]>([]);
</script>

{#for item of items.filter((x) => x > 0)}
    <p>{item}</p>
{/for}`;

    const virtual = analyze(source, 'App.grain').virtualText();

    expect(virtual).toContain('declare let item: any;');
});
