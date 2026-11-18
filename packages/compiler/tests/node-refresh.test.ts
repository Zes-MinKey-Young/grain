///
/// <reference types="bun" />
import { beforeAll, expect, it } from "bun:test";
import { Window } from "happy-dom";
import type { Document } from "happy-dom";
import { join } from "node:path";

import { compile } from "..";

/*
 * `$node` 的值变了，用到它的 DOM 属性 / 插值必须重新求值。
 *
 * 这是 `TextField` 那类组件的生命线：
 *
 *     <input value={value.get()} />
 *
 * `value` 的变化靠 `$node` 的 `listen` 推 —— 如果编译器没把这条订阅接到
 * 这个 getter 上，输入框只在创建时读一次，之后永远是旧值（或者创建时那个
 * 空值）。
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

const PAGE = `<script>
    let source = $state("");
    let tick = 0;

    const bound = $node({
        get: () => source,
        set: (v: string) => {
            source = v;
        },
        /* 订阅一个外部事件源；测试里手动 dispatch */
        listen: (update: () => void) => {
            (globalThis as any).__notify = update;
        },
    });

    function fill(): void {
        source = "loaded";
        (globalThis as any).__notify?.();
        tick += 1;
    }
</script>

<input class="direct" value={bound} />
<span class="out">{bound}</span>
<button class="fill" onclick={fill}>fill</button>`;

it("$node 的值变化后，value={bound} 与 value={bound.get()} 都要重新求值", async () => {
    const file = tmp(`NodeRefresh-${Math.random().toString(36).slice(2)}.ts`);

    await Bun.write(file, compile(PAGE, { runtimeModule: runtimePath, filename: "NodeRefresh.grain" }).js);

    const module = await import(file);
    const host = document.createElement("div");

    document.body.appendChild(host);
    module.default(host);

    const direct = host.querySelector(".direct") as HTMLInputElement;
    const out = () => (host.querySelector(".out")?.textContent ?? "").trim();
    const fill = host.querySelector(".fill") as HTMLButtonElement;

    // 初始为空
    expect(direct.value).toBe("");
    expect(out()).toBe("");

    // 触发一次外部更新
    fill.click();

    expect(direct.value).toBe("loaded");
    expect(out()).toBe("loaded");
});
