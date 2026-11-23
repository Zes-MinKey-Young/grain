/// <reference types="bun" />

import { it, expect } from 'bun:test';

import { compile } from '../index.ts';

/**
 * `$node` 的声明方式必须和「有没有 `set`」对上：
 *
 * - 有 `set` → 绑定会写回来（产物里就是 `x = next`），`const` 是运行时错误
 * - 没有 `set` → 一次都不写，`let` 只会误导
 *
 * 判断基于**宏展开后**的 binding，所以 `$node($someMacro())` 这种也能认准。
 */

const run = (script: string): string =>
    compile(`<script>\n${script}\n</script>\n\n<p>x</p>`, {
        filename: 'Probe.grain',
        dev: false
    }).js;

it('$node with set must be let', () => {
    expect(() =>
        run('const a = $node({ get: () => 1, set: (v: number) => { void v; } });')
    ).toThrow(/with `set` writes the value back — declare it with `let`/);
});

it('$node with set is fine as let', () => {
    expect(() =>
        run('let a = $node({ get: () => 1, set: (v: number) => { void v; } });')
    ).not.toThrow();
});

it('$node without set must be const', () => {
    expect(() => run('let a = $node({ get: () => 1 });')).toThrow(
        /without `set` never writes back — declare it with `const`/
    );
});

it('$node without set is fine as const', () => {
    expect(() => run('const a = $node({ get: () => 1 });')).not.toThrow();
});

it('a plain expression $node is const too', () => {
    expect(() => run('let a = $node(1 + 1);')).toThrow(/declare it with `const`/);
    expect(() => run('const a = $node(1 + 1);')).not.toThrow();
});

/**
 * `export const x = $node(...)` 外面包了一层 `ExportNamedDeclaration`。
 *
 * 早先 `findNodes` 只比 `statement.type === 'VariableDeclaration'`，这类声明
 * 整条被漏掉 —— 规则看着生效，实际上 `export const` + `set` 能溜过去。
 */
it('export const with set is caught too', () => {
    expect(() =>
        run('export const a = $node({ get: () => 1, set: (v: number) => { void v; } });')
    ).toThrow(/declare it with `let`/);
});

it('export let without set is caught too', () => {
    expect(() => run('export let a = $node({ get: () => 1 });')).toThrow(
        /declare it with `const`/
    );
});

it('export const without set is fine', () => {
    expect(() =>
        run('export const a = $node({ get: () => 1 });')
    ).not.toThrow();
});

it('a macro that expands to set counts as having set', () => {
    const source = `<script macro>
    function $binding(prop: string) {
        return [
            "get", ":", \`() => record.\${prop} ?? ""\`,
            ",", "set", ":", \`(value: string) => { record = { ...record, [prop]: value }; }\`
        ];
    }
</script>

<script>
    let record = $state({ name: "" });

    const bad = $node($binding("name"));
</script>

<p>{record.name}</p>`;

    expect(() =>
        compile(source, { filename: 'Macro.grain', dev: false })
    ).toThrow(/declare it with `let`/);
});
