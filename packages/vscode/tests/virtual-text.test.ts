/// <reference types="bun" />
import { it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';

import { analyze } from '../src/analysis.js';

/**
 * 虚拟文件**不再**和源码等长 —— 它只保留能参与语义分析的东西（`<script>`
 * 原文 + 模板表达式），HTML 标签整个丢掉。
 *
 * 位置因此要靠 `mappings` 换算，下面的用例盯的就是这件事。
 */

it('tags are dropped from the virtual file', () => {
    const source = readFileSync('D:/zes/VSCode/Player/frontend/src/App.grain', 'utf8');
    const virtual = analyze(source, 'App.grain').virtualText();

    // 标签不再占位：虚拟文件里一个都找不到
    for (const tag of ['</script>', '<style>', '<div']) {
        expect(virtual.includes(tag)).toBe(false);
    }
});

it('script bodies survive and map back to source offsets', () => {
    const source = `<script>
    let count = $state(0);
</script>
<p>{count}</p>`;

    const virtual = analyze(source, 'App.grain').virtualText();

    // 内容还在
    const body = 'let count = $state(0);';

    expect(virtual.includes(body)).toBe(true);

    /*
     * 但位置变了（前面的 `<script>` 被丢掉），所以用 quickInfo 验证映射：
     * 源码里 `count` 那一处的类型应该能问到。
     */
    const at = source.indexOf(body) + body.indexOf('count');
    const info = analyze(source, 'App.grain').quickInfo(at);

    expect(info?.text.replace(/\s+/g, ' ')).toContain('count: number');
});

it('a derived local that lost its reactivity is not underlined any more', () => {
    // 借用失效（同一个函数里重写了根变量）之后它就不再指根上那条路径了 —— 别画下划线。
    // 声明那一处还留着：它是"这个变量在这儿、本来是响应式的"的标注
    const source = `<script>
    let arr = $state([{ name: 'a' }, { name: 'b' }], 2);

    function drop() {
        const second = arr[1];

        arr = [arr[0]];
        second.name = 'B';
    }
</script>
<p>{arr[0].name}</p>`;

    const found = analyze(source, 'App.grain').stateReferences();
    const marks = found.map((r) => source.slice(r.start, r.end));
    const seconds = found.filter((r) => source.slice(r.start, r.end) === 'second');

    // `second` 只剩声明那处（`nameRange` 指向名字，不含 `const `）；`arr` 照旧标着
    expect(seconds).toHaveLength(1);
    expect(seconds[0].start).toBe(source.indexOf('const second') + 'const '.length);
    expect(marks).toContain('arr');
});

it('borrowing is positional: still reactive before the root is touched', () => {
    // 失效发生在那条语句**之后** —— 在那之前的引用仍然是响应式的
    const source = `<script>
    let arr = $state([{ name: 'a' }, { name: 'b' }], 2);

    function use() {
        const second = arr[1];

        second.name = 'B';
        arr = [arr[0]];
        second.name = 'C';
    }
</script>
<p>{arr[0].name}</p>`;

    const found = analyze(source, 'App.grain').stateReferences();
    const seconds = found.filter((r) => source.slice(r.start, r.end) === 'second');

    const before = source.indexOf("second.name = 'B'");
    const after = source.indexOf("second.name = 'C'");

    // 声明 + 失效前那次；失效后那次不标
    expect(seconds.map((r) => r.start)).toEqual([
        source.indexOf('const second') + 'const '.length,
        before
    ]);
    expect(seconds.every((r) => r.start !== after)).toBe(true);
});
