///
/// <reference types="bun" />
import { beforeAll, expect, it } from "bun:test";
import { Window } from "happy-dom";
import type { Document } from "happy-dom";
import { join } from "node:path";

import { compile } from "..";

/*
 * `$node` 绑到子组件的 `$bindable` —— 运行时行为。
 *
 * 只测产物字符串不够：父级 setter / listen 的接线对不对，得真挂一次才知道。
 * 覆盖三条：
 *   1. 子组件首次渲染显示父级当前值；
 *   2. 子组件写回 → 父级 `set` 被调用、状态跟着变；
 *   3. 父级值变化后，子组件拿到的还是最新值。
 */

const runtimePath = join(import.meta.dir, "..", "..", "runtime", "index.ts");
const tmp = (...parts: string[]) =>
    join(import.meta.dir, "..", "..", "..", ".tmp", ...parts);

let document: Document;

beforeAll(() => {
    const window = new Window();

    document = window.document as unknown as Document;

    const globals = globalThis as unknown as Record<string, unknown>;

    globals.document = document;
    globals.Node = window.Node;
    globals.window = window;
});

const CHILD = `<script>
    let { value = $bindable("") } = $props<{ value?: string }>();
</script>

<input class="child" value={value} bind:value={value} />`;

/*
 * `set` 用**表达式体**。
 *
 * 单行花括号体（`set: (v) => { total = v; }`）会踩到编译器的另一个 bug：
 * 产物里多出一句 `tal;`、`create` 提前闭合、模板跑到模块顶层。
 * 见文件末尾的 skip 用例。真实代码（宏生成的 `set: (value) => commit(...)`）
 * 用的就是表达式体。
 */
const PARENT = `<script>
    import Child from "./Child.ts";

    let total = $state("hello");
    let sets = $state<string[]>([]);

    function remember(v: string): string {
        total = v;
        sets.push(v);

        return v;
    }

    const bound = $node({
        get: () => total,
        set: (v: string) => remember(v),
    });
</script>

<Child bind:value={bound} />
<span class="total">{total}</span>
<span class="sets">{sets.join(",")}</span>
<span class="bound">{bound}</span>`;

it("子组件首次渲染就拿到父级的值，写回能触发 set", async () => {
    // 固定文件名：父级源码里 import 的是 `./Child.ts`，名字必须对得上
    await Bun.write(
        tmp("Child.ts"),
        compile(CHILD, { runtimeModule: runtimePath, filename: "Child.grain" }).js,
    );

    const parentFile = tmp(`Parent-${Math.random().toString(36).slice(2)}.ts`);

    await Bun.write(
        parentFile,
        compile(PARENT, { runtimeModule: runtimePath, filename: "Parent.grain" }).js,
    );

    const module = await import(parentFile);
    const host = document.createElement("div");

    document.body.appendChild(host);
    module.default(host);

    const text = (selector: string) =>
        (host.querySelector(selector)?.textContent ?? "").trim();
    const child = host.querySelector(".child") as HTMLInputElement;

    // 1. 首次渲染
    expect(child.value).toBe("hello");
    expect(text(".total")).toBe("hello");
    expect(text(".bound")).toBe("hello");

    // 2. 子组件写回
    child.value = "world";

    const input = document.createEvent("Event");

    input.initEvent("input", true, false);
    child.dispatchEvent(input);

    expect(text(".sets")).toContain("world");
    expect(text(".total")).toBe("world");
    expect(text(".bound")).toBe("world");
});

/*
 * 已知 bug：`$node` 的 `set` 写成**单行花括号体**时产物被切碎。
 *
 *     set: (v) => { total = v; }
 *
 * 产物：
 *     const __node$1 = { get: () => total, set: (v) => { total = v; } };
 *     let bound = __node$1.get();
 *     tal;                              ← 垃圾
 *     total = v;                        ← 被当成实例脚本的语句追踪
 *     if (total !== __prev$0) { ... }
 *     }                                 ← create 提前闭合
 *     ...模板跑到模块顶层...
 *
 * 表达式体和多行花括号体都正常。修好后把 skip 去掉。
 */
it.skip("单行花括号体的 set 不应切碎产物", () => {
    const js = compile(
        `<script>
    let total = $state("hello");
    const bound = $node({ get: () => total, set: (v: string) => { total = v; } });
</script>

<span>{bound}</span>`,
        { filename: "T.grain", dev: true },
    ).js;

    expect(js).not.toContain("tal;");
    expect(js).toContain("export function create");
});
