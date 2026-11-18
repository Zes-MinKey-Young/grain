import { describe, expect, it } from "bun:test";

import { compile } from "..";

const build = (source: string) =>
    compile(source, { filename: "props-shape.grain", dev: true });

/**
 * `$props<{ x: { get, set } }>()` —— 属性被声明成"绑定对象"。
 *
 * 组件属性应该走 `$bindable`：普通值 + 父级 `bind:`。声明成 `{ get, set }`
 * 等于要求调用方手搓绑定对象，`$bindable` 那套自动刷新 / 写回全被绕过；
 * 而调用方通常只写 `bind:value={x}`，拿到的绑定对象**没有 listen**，
 * 值能读一次、之后不动（表现：输入框一直空、点一下才出来）。
 */
describe("props 形状：{ get, set } 要给提示", () => {
    it("字面量 { get, set } 会产出一条警告", () => {
        const { warnings } = build(`
<script>
    let { value } = $props<{ value: { get: () => string; set: (v: string) => void } }>();
</script>

<div>{value}</div>
`);

        const hits = warnings.filter((item) => item.message.includes("$bindable"));

        expect(hits).toHaveLength(1);
        expect(hits[0]!.message).toContain("`value`");
    });

    it("$bindable 不报", () => {
        const { warnings } = build(`
<script>
    let { value = $bindable("") } = $props<{ value?: string }>();
</script>

<div>{value}</div>
`);

        expect(warnings.filter((item) => item.message.includes("$bindable"))).toHaveLength(0);
    });

    it("只有 get 的只读访问器不报", () => {
        const { warnings } = build(`
<script>
    let { reader } = $props<{ reader: { get: () => string } }>();
</script>

<div>{reader}</div>
`);

        expect(warnings.filter((item) => item.message.includes("$bindable"))).toHaveLength(0);
    });

    it("普通类型不报", () => {
        const { warnings } = build(`
<script>
    let { label, count } = $props<{ label: string; count?: number }>();
</script>

<div>{label}{count}</div>
`);

        expect(warnings.filter((item) => item.message.includes("$bindable"))).toHaveLength(0);
    });
});
