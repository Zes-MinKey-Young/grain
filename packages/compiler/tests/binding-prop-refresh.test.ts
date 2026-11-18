///
/// <reference types="bun" />
import { beforeAll, expect, it } from "bun:test";
import { Window } from "happy-dom";
import type { Document } from "happy-dom";
import { join } from "node:path";

import { compile } from "..";

/*
 * 子组件通过**绑定值 prop**（`{ get, set }`）读值，父级的源变了要能刷新。
 *
 * `TextField` 就是这么写的：
 *
 *     <input value={focused ? text : value.get()} />
 *
 * 如果编译器没把 `value` 这条 prop 的 `listen` 接到这个 getter 上，
 * 输入框只在创建时读一次 —— 之后父级数据到了也不会更新，表现就是
 * 「输入框一直空着，点一下才出现」（点一下走的是 `focused`/`text` 分支）。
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
    let { value } = $props<{ value: { get: () => string; set: (v: string) => void } }>();

    let focused = $state(false);
    let text = $state("");
</script>

<input class="inner" value={focused ? text : value.get()} />`;

const PARENT = `<script>
    import Child from "./PropChild.ts";

    let source = $state("");

    const bound = $node({
        get: () => source,
        set: (v: string) => {
            source = v;
        },
        listen: (update: () => void) => {
            (globalThis as any).__notify = update;
        },
    });

    function fill(): void {
        source = "loaded";
        (globalThis as any).__notify?.();
    }
</script>

<Child bind:value={bound} />
<button class="fill" onclick={fill}>fill</button>`;

it("父级源变化后，子组件里 value.get() 的渲染要跟着刷新", async () => {
    await Bun.write(tmp("PropChild.ts"), compile(CHILD, { runtimeModule: runtimePath, filename: "Child.grain" }).js);

    const file = tmp(`BindingProp-${Math.random().toString(36).slice(2)}.ts`);

    await Bun.write(file, compile(PARENT, { runtimeModule: runtimePath, filename: "BindingProp.grain" }).js);

    const module = await import(file);
    const host = document.createElement("div");

    document.body.appendChild(host);
    module.default(host);

    const inner = host.querySelector(".inner") as HTMLInputElement;
    const fill = host.querySelector(".fill") as HTMLButtonElement;

    expect(inner.value).toBe("");

    fill.click();

    expect(inner.value).toBe("loaded");
});
