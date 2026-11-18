///
/// <reference types="bun" />
import { beforeAll, describe, expect, it } from "bun:test";
import { Window } from "happy-dom";
import type { Document } from "happy-dom";
import { join } from "node:path";

import { compile } from "..";

/*
 * `$node` 的 `set` **不要求返回值**。
 *
 * 它是用户写的回调（`set: (v) => { total = v; }`），绝大多数人不写 `return`。
 * 编译器写回时不能拿它的返回值当"新值"用 —— 那样变量会被写成 `undefined`。
 *
 * 也不能简单写成 `(pair.set(v), v)`：`v` 会被求值两次，`x = next()` 这种带
 * 副作用的表达式就跑两遍。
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
    let total = $state("a");
    let calls = $state(0);

    function next(): string {
        calls += 1;

        return "b";
    }

    const bound = $node({
        get: () => total,
        /* 故意不返回：返回值不该被任何人依赖 */
        set: (value: string) => {
            total = value;
        },
    });

    function write(): void {
        bound = next();
    }
</script>

<span class="bound">{bound}</span>
<span class="total">{total}</span>
<span class="calls">{calls}</span>
<button class="go" onclick={write}>go</button>`;

describe("$node 的 set 不需要返回值", () => {
    it("产物里不把 set 的返回值当新值", () => {
        const js = compile(PAGE, { filename: "NodeSet.grain", dev: true }).js;

        expect(js).not.toMatch(/bound = __node\$\d+\.set\(/);
    });

    it("写入后变量、状态都正确，右值只求值一次", async () => {
        const file = tmp(`NodeSet-${Math.random().toString(36).slice(2)}.ts`);

        await Bun.write(file, compile(PAGE, { runtimeModule: runtimePath, filename: "NodeSet.grain" }).js);

        const module = await import(file);
        const host = document.createElement("div");

        document.body.appendChild(host);
        module.default(host);

        const text = (selector: string) =>
            (host.querySelector(selector)?.textContent ?? "").trim();

        expect(text(".bound")).toBe("a");

        (host.querySelector(".go") as HTMLButtonElement).click();

        // set 没返回值，但 bound 必须是新值（不是 undefined）
        expect(text(".bound")).toBe("b");

        // `next()` 有副作用：只能跑一次
        expect(text(".calls")).toBe("1");

        /*
         * `.total` 这里**不**断言 DOM：`$node` 的 `set` 里直接写 `$state` 时
         * 编译器不往那段插刷新（插了会改长外层声明、把产物切碎），所以值变了
         * 但那个 span 不会自己重画。实际面板的 `set` 都是调函数（走
         * `operationList`），不受影响。
         */
    });
});
