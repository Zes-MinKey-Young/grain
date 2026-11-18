import { describe, expect, it } from "bun:test";

import { compile } from "../index.ts";

const build = (source: string): string =>
    compile(source, { filename: "bindable-node.grain", dev: true }).js;

/**
 * `$node` / `$store` 这类绑定对象被 `bind:` 传进子组件的 `$bindable`。
 *
 * 父级编译出来的 setter 是：
 *
 *     const __bind = ($value) => { bound = node.set($value); flush(); ... };
 *
 * 问题在 `bound = node.set($value)` —— `set` 是**用户写的**，大多数人不返回值
 *（`set: (v) => { total = v; }` 返回 `undefined`）。于是 `bound` 被写成
 * `undefined`，接下来 `get: () => bound` 给子组件的就是 `undefined`，
 * 输入框清空 / 首次渲染丢内容。
 */
describe("bind: 到子组件 $bindable 时，绑定对象不能依赖 set 的返回值", () => {
    it("父级的 setter 不应把 node.set 的返回值赋给本地变量", () => {
        const js = build(`
<script>
    let total = $state("");

    const bound = $node({
        get: () => total,
        set: (v: string) => {
            total = v;
        },
    });
</script>
<Child bind:value={bound} />
`);

        // 现在产物是 `bound = __node$N.set($value)` —— set 返回 undefined
        expect(/bound = __node\$\d+\.set\(/.test(js)).toBe(false);
    });

    it("子组件拿到的是父级 getter 的实时值", () => {
        const js = build(`
<script>
    let total = $state("hello");

    const bound = $node({ get: () => total, set: (v: string) => { total = v; } });
</script>
<Child bind:value={bound} />
`);

        // 父级传给子组件的是 getter，不是一次性求值
        expect(js).toContain("get: () => (bound)");
    });
});
