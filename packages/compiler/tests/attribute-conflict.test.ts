import { describe, expect, it } from "bun:test";

import { compile } from "..";

const run = (source: string) => () =>
    compile(source, { filename: "attr.grain", dev: true });

/**
 * 同一个元素上同一个属性只能有一个入口。
 *
 * 三条都要拦：
 *   · `a="1" a="2"`      —— 字面重复
 *   · `bind:a` 两次      —— 同一个绑定重复
 *   · `a` + `bind:a`     —— **最容易漏的一条**：两个名字长得不一样，
 *     运行时 `bind:` 的 getter 会盖掉普通属性，普通那条白写。而它往往
 *     正是"想显示的值"，于是表现为「输入框一直空、点一下才出来」。
 */
describe("属性冲突", () => {
    it("同一属性写两次要报错", () => {
        expect(run(`<div a="1" a="2"></div>`)).toThrow(/Duplicate attribute/);
    });

    it("同一个 bind: 写两次要报错", () => {
        expect(
            run(`<script>let x = $state(0);</script>\n<div bind:a={x} bind:a={x}></div>`),
        ).toThrow(/Duplicate attribute/);
    });

    it("普通属性与同名 bind: 冲突要报错（bind 在前）", () => {
        expect(
            run(`<script>let x = $state(0);</script>\n<div bind:a={x} a="1"></div>`),
        ).toThrow(/conflicts with `bind:a`/);
    });

    it("普通属性与同名 bind: 冲突要报错（普通在前）", () => {
        expect(
            run(`<script>let x = $state(0);</script>\n<div a="1" bind:a={x}></div>`),
        ).toThrow(/would shadow it/);
    });

    it("不同名的不受影响", () => {
        expect(
            run(`<script>let x = $state(0);</script>\n<div title="t" bind:a={x}></div>`),
        ).not.toThrow();
    });
});
