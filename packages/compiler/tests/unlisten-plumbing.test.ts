/// <reference types="bun" />
import { it, expect } from 'bun:test';

import { compile } from '..';

/**
 * `unlisten` 的三条通路都要能通到产物里：
 *   1. 单向属性 / 模板插值 → `creBound(render, listen, unlisten)`
 *   2. `bind:` 的对象形式（传给的子组件）→ 绑定对象里的 `unlisten` 字段
 *   3. `$node({ get, listen, unlisten })` → 产物里的同名成员
 *
 * 运行时的语义（重新订阅前、卸载时各执行一次）在
 * `packages/runtime/unlisten.test.ts` 里覆盖。
 */

const build = (source: string): string =>
    compile(source, { filename: 'unlisten.grain' }).js;

it('单向属性的绑定值把 unlisten 透传给 creBound', () => {
    const js = build(`<script>
    let label = $state("a");
</script>

<div title={ get: () => label, listen: (update) => { bus.on(update); }, unlisten: () => { bus.off(); } }></div>`);

    // 这条通路是位置参数：`creBound(render, listen, unlisten)`，没有键名
    expect(js).toContain('creBound(');
    expect(js).toContain('bus.off');
    expect(js).toMatch(/creBound\([\s\S]*?, [\s\S]*?, /);
});

it('bind: 的对象形式保留 unlisten', () => {
    const js = build(`<script>
    import Child from "./child.grain";

    let value = $state(0);
</script>

<Child bind:value={
    get: () => value,
    set: (v: number) => (value = v),
    listen: (update) => { bus.on(update); },
    unlisten: () => { bus.off(); }
} />`);

    expect(js).toContain('unlisten:');
});

it('$node 的 unlisten 会出现在产物里', () => {
    const js = build(`<script>
    const bound = $node({
        get: () => 1,
        listen: (update) => { bus.on(update); },
        unlisten: () => { bus.off(); }
    });
</script>

<div></div>`);

    expect(js).toContain('unlisten:');
});

it('不写 unlisten 时产物里不出现这个字段', () => {
    const js = build(`<script>
    let label = $state("a");
</script>

<div title={ get: () => label, listen: (update) => { bus.on(update); } }></div>`);

    expect(js).not.toContain('unlisten');
});
