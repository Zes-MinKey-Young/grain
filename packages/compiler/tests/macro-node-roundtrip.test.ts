///
/// <reference types="bun" />
import { beforeAll, expect, it } from "bun:test";
import { Window } from "happy-dom";
import type { Document } from "happy-dom";
import { join } from "node:path";

import { compile } from "..";

/*
 * KPA 谱面信息面板的真实形状：`$node` 的参数是 **`<script macro>` 生成的**
 *（`$chartBinding("name")` 展开成 `get: ..., set: (value) => commit(...)`）。
 *
 * 这一层单独测，因为宏展开是走 `readNode` 的「省花括号」分支，和手写字面量
 * 不是同一条路。上一轮的 `textfield-roundtrip` 用的是手写 `$node({...})`。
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

    let text = $state("");
    let focused = $state(false);

    function onFocus(): void {
        focused = true;
        text = value;
    }

    function onInput(event: Event): void {
        text = (event.currentTarget as HTMLInputElement).value;
    }

    function commit(): void {
        focused = false;

        const next = text.trim();

        if (next.length > 0 && next !== value) value = next;
    }
</script>

<input
    class="field"
    value={focused ? text : value}
    onfocus={onFocus}
    oninput={onInput}
    onblur={commit}
/>`;

/** `$chartBinding` 的等价物：宏返回 `get` / `set` 两段代码 */
const PARENT = `<script macro>
    function $fieldBinding(prop: string) {
        return [
            "get", ":", \`() => record.\${prop} ?? ""\`, ",",
            "set", ":", \`(value: string) => commit("\${prop}", value)\`,
        ];
    }
</script>

<script>
    import Child from "./MacroFieldChild.ts";

    let record = $state({ name: "Aqua", level: "0" });
    let calls = $state(0);

    function commit(prop: string, next: string): void {
        record = { ...record, [prop]: next };
        calls += 1;
    }

    const nameNode = $node($fieldBinding("name"));
</script>

<Child bind:value={nameNode} />
<span class="name">{record.name}</span>
<span class="calls">{calls}</span>`;

function fire(element: Element, type: string): void {
    const event = document.createEvent("Event");

    event.initEvent(type, true, false);
    element.dispatchEvent(event);
}

it("宏生成的 $node 也能被子组件写回", async () => {
    await Bun.write(
        tmp("MacroFieldChild.ts"),
        compile(CHILD, { runtimeModule: runtimePath, filename: "MacroFieldChild.grain" }).js,
    );

    const file = tmp(`MacroField-${Math.random().toString(36).slice(2)}.ts`);

    await Bun.write(
        file,
        compile(PARENT, { runtimeModule: runtimePath, filename: "MacroField.grain" }).js,
    );

    const module = await import(file);
    const host = document.createElement("div");

    document.body.appendChild(host);
    module.default(host);

    const text = (selector: string) =>
        (host.querySelector(selector)?.textContent ?? "").trim();
    const field = host.querySelector(".field") as HTMLInputElement;

    expect(field.value).toBe("Aqua");

    fire(field, "focus");
    field.value = "Aqua2";
    fire(field, "input");
    fire(field, "blur");

    expect(text(".calls")).toBe("1");
    expect(text(".name")).toBe("Aqua2");
});
