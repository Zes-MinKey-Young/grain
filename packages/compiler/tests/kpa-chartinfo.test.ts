///
/// <reference types="bun" />
import { beforeAll, expect, it } from "bun:test";
import { Window } from "happy-dom";
import type { Document } from "happy-dom";
import { join } from "node:path";
import fs from "node:fs";

import { compile } from "..";

/*
 * 端到端复刻 KPA 谱面信息面板：
 *
 *   组件：**真实的** `apps/desktop/src/components/TextField.grain`
 *   父级：`ChartInfoSheet` 的 script 逻辑（`$chartBinding` 宏 + `commitChartField`
 *         的守卫 + `currentChart()` getter）
 *
 * 前面的测试都是拿简化版 Child 测的，这里换成真组件，把「组件本体」这个变量
 * 也排除掉。
 */

const runtimePath = join(import.meta.dir, "..", "..", "runtime", "index.ts");
const tmp = (...parts: string[]) =>
    join(import.meta.dir, "..", "..", "..", ".tmp", ...parts);

const KPA = "D:/zes/VSCode/kipphi-apparatus/apps/desktop/src";
/** 两端共用的基础组件（已经从各 app 的 components 目录搬到这里） */
const KPA_UI = "D:/zes/VSCode/kipphi-apparatus/packages/ui/src";

let document: Document;

beforeAll(() => {
    const window = new Window();

    document = window.document as unknown as Document;

    const globals = globalThis as unknown as Record<string, unknown>;

    globals.document = document;
    globals.Node = window.Node;
    globals.window = window;
});

/* 和 `ChartInfoSheet` 一个形状：宏生成 `$node`，setter 里带守卫 */
const PARENT = `<script macro>
    function $chartBinding(prop: string) {
        return [
            "get", ":", \`() => currentChart()?.\${prop} ?? ""\`, ",",
            "set", ":", \`(value: string) => commitChartField("\${prop}", value)\`, ",",
            "listen", ":", \`(update: () => void) => listenChartOps("\${prop}", update)\`, ",",
            "unlisten", ":", \`() => unlistenChartOps("\${prop}")\`,
        ];
    }
</script>

<script>
    import TextField from "./KpaTextField.ts";

    let chart = $state({
        name: "Aqua",
        level: "0",
        composer: "",
        charter: "",
        illustrator: "",
        offset: 0,
    });

    let committed = $state(0);

    const currentChart = () => chart;

    function commitChartField(prop: string, raw: string): void {
        const value = raw.trim();
        const target = currentChart();

        if (!target || value.length === 0) return;
        if ((target as unknown as Record<string, unknown>)[prop] === value) return;

        chart = { ...target, [prop]: value };
        committed += 1;
    }

    function listenChartOps(prop: string, update: () => void): void {
        void prop;
        void update;
    }

    function unlistenChartOps(prop: string): void {
        void prop;
    }

    const nameNode = $node($chartBinding("name"));
</script>

<TextField bind:value={nameNode} />
<span class="name">{chart.name}</span>
<span class="committed">{committed}</span>`;

function fire(element: Element, type: string): void {
    const event = document.createEvent("Event");

    event.initEvent(type, true, false);
    element.dispatchEvent(event);
}

it("真实 TextField 改动会写进 chart", async () => {
    // 真的 KPA 组件，原样编译
    await Bun.write(
        tmp("KpaTextField.ts"),
        compile(fs.readFileSync(join(KPA_UI, "TextField.grain"), "utf8"), {
            runtimeModule: runtimePath,
            filename: "TextField.grain",
        }).js,
    );

    const file = tmp(`KpaChartInfo-${Math.random().toString(36).slice(2)}.ts`);

    await Bun.write(
        file,
        compile(PARENT, { runtimeModule: runtimePath, filename: "KpaChartInfo.grain" }).js,
    );

    const module = await import(file);
    const host = document.createElement("div");

    document.body.appendChild(host);
    module.default(host);

    const text = (selector: string) =>
        (host.querySelector(selector)?.textContent ?? "").trim();
    const field = host.querySelector("input") as HTMLInputElement;

    // 1. 首次渲染读到 chart.name
    expect(field.value).toBe("Aqua");

    // 2. 聚焦 → 输入 → 失焦
    fire(field, "focus");
    field.value = "Aqua2";
    fire(field, "input");
    fire(field, "blur");

    // 3. 写进 chart
    expect(text(".committed")).toBe("1");
    expect(text(".name")).toBe("Aqua2");
});
