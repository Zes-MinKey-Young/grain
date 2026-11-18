import { describe, expect, it } from "bun:test";

import { compile } from "..";

const build = (body: string) =>
    compile(
        `<script>
    let { value = $bindable("") } = $props<{ value?: string }>();
</script>

${body}`,
        { filename: "template-write.grain", dev: true },
    ).js;

/*
 * 模板表达式里对 `$bindable` 变量的赋值，和 `<script>` 里一样要写回父级。
 *
 *     <input oninput={(event) => { value = event.target.value }} />
 *     // -> (__binding$value.external
 *     //     ? __binding$value.set(event.target.value)
 *     //     : (value = event.target.value, __refresh$value()))
 *
 * 之前只有 `<script>` 里的写入会被改写（`bindableWrites` 只扫 script 的
 * 语句），模板里的箭头函数原样发射 —— 子组件内部改 `value` 只动本地变量，
 * 父级永远收不到。
 */
describe("模板里的 $bindable 写入要写回父级", () => {
    it("箭头函数块体", () => {
        const js = build(
            `<input oninput={(event) => { value = (event.target as HTMLInputElement).value; }} />`,
        );

        expect(js).toContain("__binding$value.set(event.target.value)");
        expect(js).not.toContain("{ value = event.target.value; }");
    });

    it("箭头函数表达式体", () => {
        const js = build(
            `<input oninput={(event) => value = (event.target as HTMLInputElement).value} />`,
        );

        expect(js).toContain("__binding$value.set(event.target.value)");
    });

    it("非受控那一路仍然写本地变量并刷新", () => {
        const js = build(`<button onclick={() => { value = "x"; }}>go</button>`);

        expect(js).toContain("__binding$value.external");
        expect(js).toContain('value = "x"');
        expect(js).toContain("__refresh$");
    });

    it("$state 变量不受影响", () => {
        const js = compile(
            `<script>
    let text = $state("");
</script>

<input oninput={(event) => { text = (event.target as HTMLInputElement).value; }} />`,
            { filename: "state-write.grain", dev: true },
        ).js;

        expect(js).not.toContain("__binding");
        expect(js).toContain("text = event.target.value");
    });
});
