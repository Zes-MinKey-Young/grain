///
/// <reference types="bun" />
import { beforeAll, expect, it } from "bun:test";
import { Window } from "happy-dom";
import type { Document } from "happy-dom";
import { join } from "node:path";

import { compile } from "..";

/*
 * 复刻 KPA 谱面信息那条链路：
 *
 *   父：`const node = $node({ get, set: (v) => commit(v) })`，`commit` 里改状态
 *   子：`TextField` 的形状 —— `$bindable` + 聚焦草稿 + 失焦写回
 *
 * 重点是**失焦才写回**这条：输入过程中只动草稿，`blur` 时才 `value = next`。
 * 那一步必须走到 `__binding$value.set()`，再穿到父级的 `$node.set`。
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

/** 和 `TextField` 一样的形状 */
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

const PARENT = `<script>
    import Child from "./FieldChild.ts";

    let total = $state("Aqua");
    let calls = $state(0);

    function commit(next: string): void {
        total = next;
        calls += 1;
    }

    const bound = $node({
        get: () => total,
        set: (next: string) => commit(next),
    });
</script>

<Child bind:value={bound} />
<span class="total">{total}</span>
<span class="calls">{calls}</span>`;

async function mount() {
    await Bun.write(
        tmp("FieldChild.ts"),
        compile(CHILD, { runtimeModule: runtimePath, filename: "FieldChild.grain" }).js,
    );

    const file = tmp(`FieldParent-${Math.random().toString(36).slice(2)}.ts`);

    await Bun.write(
        file,
        compile(PARENT, { runtimeModule: runtimePath, filename: "FieldParent.grain" }).js,
    );

    const module = await import(file);
    const host = document.createElement("div");

    document.body.appendChild(host);
    module.default(host);

    const text = (selector: string) =>
        (host.querySelector(selector)?.textContent ?? "").trim();

    return {
        text,
        field: host.querySelector(".field") as HTMLInputElement,
    };
}

/** happy-dom 只认它自己 document 造的事件 */
function fire(element: Element, type: string): void {
    const event = document.createEvent("Event");

    event.initEvent(type, true, false);
    element.dispatchEvent(event);
}

it("输入框失焦写回会穿到父级的 $node.set", async () => {
    const view = await mount();

    // 首次渲染拿到父级的值
    expect(view.field.value).toBe("Aqua");

    const field = view.field;

    // 聚焦 → 输入 → 失焦（真实顺序）
    fire(field, "focus");
    field.value = "Aqua2";
    fire(field, "input");

    // 输入过程中只动草稿，父级还没变
    expect(view.text(".calls")).toBe("0");

    fire(field, "blur");

    expect(view.text(".calls")).toBe("1");
    expect(view.text(".total")).toBe("Aqua2");
    expect(field.value).toBe("Aqua2");
});
