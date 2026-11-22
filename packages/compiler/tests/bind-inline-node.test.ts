import { describe, expect, it } from "bun:test";

import { compile } from "..";

/*
 * 把绑定对象**内联**写在模板里，效果应该和"先在 `<script>` 里 `$node` 出来、
 * 再 `bind:` 引用"完全一样：
 *
 *     <Child bind:value={$node({ get, set, listen, unlisten, active })} />
 *     ≡
 *     <script>const n = $node({ ... });</script>
 *     <Child bind:value={n} />
 *
 * 这里逐个形状过一遍：`get` / `set` / `listen` / `unlisten` / `active` 各有
 * 有无，`get` 和 `listen` 至少给一个（`$node` 自己的要求）。
 */

interface Shape {
    get: boolean;
    set: boolean;
    listen: boolean;
    unlisten: boolean;
    active: boolean;
}

function shapes(): Shape[] {
    const list: Shape[] = [];

    for (const get of [true, false]) {
        for (const set of [true, false]) {
            for (const listen of [true, false]) {
                for (const unlisten of [true, false]) {
                    for (const active of [true, false]) {
                        if (!get && !listen) continue;

                        list.push({ get, set, listen, unlisten, active });
                    }
                }
            }
        }
    }

    return list;
}

/** 一个形状对应的 `$node` 成员源码 */
function members(shape: Shape): string {
    const parts: string[] = [];

    if (shape.get) parts.push('get: () => "v"');
    if (shape.set) parts.push("set: (value: string) => value");
    if (shape.listen) parts.push("listen: (update: () => void) => { void update; }");
    if (shape.unlisten) parts.push("unlisten: () => {}");
    if (shape.active) parts.push("active: true");

    return parts.join(", ");
}

const label = (shape: Shape): string =>
    ["get", "set", "listen", "unlisten", "active"]
        .filter((key) => shape[key as keyof Shape])
        .join("+") || "空";

const inline = (shape: Shape): string => `<script>
    import Child from "./Child.grain";
</script>

<Child bind:value={$node({ ${members(shape)} })} />`;

const hoisted = (shape: Shape): string => `<script>
    import Child from "./Child.grain";

    ${shape.set ? "let" : "const"} bound = $node({ ${members(shape)} });
</script>

<Child bind:value={bound} />`;

describe("bind: 内联 $node 与先 $node 再 bind 等价", () => {
    for (const shape of shapes()) {
        it(`形状 ${label(shape)}`, () => {
            // 两种写法都要能编译
            const inlined = compile(inline(shape), {
                filename: "Inline.grain",
                dev: true,
            }).js;

            const hoist = compile(hoisted(shape), {
                filename: "Hoist.grain",
                dev: true,
            }).js;

            // 内联那条不能把 `$node(` 原样漏进产物（运行时没有这个名字）
            expect(inlined).not.toContain("$node(");

            // 逐个成员核对：形状里有，产物里就得有
            if (shape.get) expect(inlined).toContain("get:");
            if (shape.set) expect(inlined).toContain("set:");
            if (shape.listen) expect(inlined).toContain("listen:");
            if (shape.unlisten) expect(inlined).toContain("unlisten:");
            if (shape.active) expect(inlined).toContain("active: true");

            // 先写再 bind 的版本同样不该漏 `$node(`
            expect(hoist).not.toContain("$node(");
        });
    }
});
