///
/// <reference types="bun" />
import { beforeAll, expect, it } from "bun:test";
import { Window } from "happy-dom";
import type { Document } from "happy-dom";
import { join } from "node:path";

import { compile } from "..";

/*
 * 内联 `$node` 与"先 `$node` 再 `bind:`"的**运行时**等价性。
 *
 * 两者产物形态不同（内联直接给绑定对象，先写的是变量 + get/set 包装），
 * 所以只能比行为：首次渲染拿到父级值、子组件写回能到父级、外部推送能刷新。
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

    function onInput(event: Event): void {
        value = (event.currentTarget as HTMLInputElement).value;
    }
</script>

<input class="child" value={value} oninput={onInput} />`;

const INLINE = `<script>
    import Child from "./InlineChild.ts";

    let total = $state("hello");

    function set(v: string): void {
        total = v;
    }
</script>

<Child bind:value={$node({
    get: () => total,
    set: (next: string) => set(next),
    listen: (update: () => void) => { void update; },
    unlisten: () => {},
})} />
<span class="total">{total}</span>`;

const HOISTED = `<script>
    import Child from "./InlineChild.ts";

    let total = $state("hello");

    function set(v: string): void {
        total = v;
    }

    const bound = $node({
        get: () => total,
        set: (next: string) => set(next),
        listen: (update: () => void) => { void update; },
        unlisten: () => {},
    });
</script>

<Child bind:value={bound} />
<span class="total">{total}</span>`;

/** 挂一份，返回读数的函数 */
async function mount(source: string, name: string) {
    const file = tmp(`${name}-${Math.random().toString(36).slice(2)}.ts`);

    await Bun.write(file, compile(source, { runtimeModule: runtimePath, filename: `${name}.grain` }).js);

    const module = await import(file);
    const host = document.createElement("div");

    document.body.appendChild(host);
    module.default(host);

    return {
        host,
        input: () => host.querySelector(".child") as HTMLInputElement,
        total: () => (host.querySelector(".total")?.textContent ?? "").trim(),
    };
}

it("内联 $node 与先 $node 再 bind: 行为一致", async () => {
    await Bun.write(
        tmp("InlineChild.ts"),
        compile(CHILD, { runtimeModule: runtimePath, filename: "InlineChild.grain" }).js,
    );

    const inlined = await mount(INLINE, "InlineParent");
    const hoisted = await mount(HOISTED, "HoistedParent");

    // 1. 首次渲染都能拿到父级的值
    expect(inlined.input().value).toBe("hello");
    expect(hoisted.input().value).toBe("hello");
    expect(inlined.total()).toBe("hello");

    // 2. 子组件写回，父级状态都要跟着变
    for (const view of [inlined, hoisted]) {
        const input = view.input();

        input.value = "world";

        const event = document.createEvent("Event");

        event.initEvent("input", true, false);
        input.dispatchEvent(event);
    }

    expect(inlined.total()).toBe("world");
    expect(hoisted.total()).toBe("world");
});
