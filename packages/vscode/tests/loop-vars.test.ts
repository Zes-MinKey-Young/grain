/// <reference types="bun" />

import { it, expect } from 'bun:test';

import { analyze } from '../src/analysis.js';

/**
 * `{#for}` 在虚拟文件里是**真循环**：
 *
 * ```
 * {#for item of items}   →   for (const item of items) {
 * {/for}                 →   }
 * ```
 *
 * 所以循环变量由 TS 自己推断（不用再补 `declare const x: ...`），
 * F2 rename 也能从 `{#for}` 那儿触发。
 */

it('main branch becomes a real for-of', () => {
    const source = `<script>
    let items = $state<Array<{ id: number }>>([]);
</script>

{#for item of items}
    <p>{item.id}</p>
{/for}`;

    const virtual = analyze(source, 'App.grain').virtualText();

    expect(virtual).toContain('for (const item of items)');
    // 没有残留的循环头标记，也没有补丁声明
    expect(virtual).not.toContain('{#for');
    expect(virtual).not.toContain('declare const item');
});

it('if/else branch also becomes a real for-of', () => {
    // 之前的坑：`collectLoopNames` 漏了 IfBlock 的 alternates
    const source = `<script>
    let errors = $state<Array<{ message: string }>>([]);
</script>

{#if errors.length === 0}
    <p>none</p>
{:else}
    {#for error of errors}
        <p>{error.message}</p>
    {/for}
{/if}`;

    const virtual = analyze(source, 'App.grain').virtualText();

    expect(virtual).toContain('for (const error of errors)');
});

it('else-if branch also becomes a real for-of', () => {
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

    expect(virtual).toContain('for (const note of notes)');
});

it('destructuring stays destructuring', () => {
    // 以前要退回 `declare let id: any`；现在是真循环，TS 原生支持解构
    const source = `<script>
    let pairs = $state<Array<[number, string]>>([]);
</script>

{#for [id, name] of pairs}
    <p>{id}{name}</p>
{/for}`;

    const virtual = analyze(source, 'App.grain').virtualText();

    expect(virtual).toContain('for (const [id, name] of pairs)');
});

it('complex iterables stay in the loop header', () => {
    const source = `<script>
    let items = $state<number[]>([]);
</script>

{#for item of items.filter((x) => x > 0)}
    <p>{item}</p>
{/for}`;

    const virtual = analyze(source, 'App.grain').virtualText();

    expect(virtual).toContain('for (const item of items.filter((x) => x > 0))');
    // 不能重复铺成 `for (...) (items.filter(...));`
    expect(virtual.match(/items\.filter/g)?.length).toBe(1);
});

it('the for header binding has a name (prepareRename needs it)', () => {
    const source = `<script>
    let songs = $state([{ name: 'a' }]);
</script>

{#for song of songs}
    <p>{song.name}</p>
{/for}`;

    const analysis = analyze(source, 'App.grain');

    // 光标落在 `{#for ` 后面那个 song 上
    const at = source.indexOf('{#for ') + '{#for '.length;

    // `prepareRename` 第一步就是取名字，取不到会抛 `Cannot rename here`
    expect(analysis.nameAt(at)).toBe('song');

    // 右侧那个 `songs` 仍然走 expression 那条路
    expect(analysis.nameAt(source.indexOf('of songs') + 'of '.length)).toBe('songs');
});

it('prepareRename succeeds on the for header', () => {
    // 用户报的原症状：块体内按 F2 正常，循环头上按 F2 报 `Cannot rename here`
    const source = `<script>
    let songs = $state([{ name: 'a' }]);
</script>

{#for song of songs}
    <p>{song.name}</p>
{/for}`;

    const analysis = analyze(source, 'App.grain');
    const at = source.indexOf('{#for ') + '{#for '.length;

    // `prepareRename` 的三个条件，缺一就会抛 `Cannot rename here`
    expect(analysis.nameAt(at)).toBe('song');

    const found = analysis.rename(at);

    expect(found.some((entry) => at >= entry.start && at <= entry.end)).toBe(true);
});

it('renaming from the for header reaches the body', () => {
    const source = `<script>
    let songs = $state([{ name: 'a' }]);
</script>

{#for song of songs}
    <p>{song.name}</p>
{/for}`;

    const analysis = analyze(source, 'App.grain');

    // 光标落在 `{#for song` 里那个 song 上
    const at = source.indexOf('{#for ') + '{#for '.length;
    const spans = analysis.rename(at);

    // 至少要覆盖循环头那一处和块体里那处
    expect(spans.length).toBeGreaterThanOrEqual(2);

    const texts = spans.map((span) => source.slice(span.start, span.end));

    expect(texts.every((text) => text === 'song')).toBe(true);
});

it('the loop variable resolves without a patch declaration', () => {
    const source = `<script>
    let songs = $state([{ name: 'a' }]);
</script>

{#for song of songs}
    <p>{song.name}</p>
{/for}`;

    const analysis = analyze(source, 'App.grain');

    // 源码里 `song` 那一处的类型：应该已经能推出来（不是 any）
    const at = source.indexOf('song.name') + 'song.'.length;
    const info = analysis.quickInfo(at);

    expect(info?.text).toContain('name');
    expect(info?.text).toContain('string');
});
