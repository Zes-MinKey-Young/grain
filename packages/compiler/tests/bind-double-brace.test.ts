/// <reference types="bun" />

import { it, expect } from 'bun:test';

import { compile } from '../index.ts';

/**
 * `bind:` 的值**本身**就是 `{ get, set }` 绑定对象，不用再套一层花括号。
 *
 * 写成 `bind:value={{ get, set }}` 时，绑定值的内容会被当作成员表切分，
 * 内层那个对象字面量让切分错乱 —— 过去是**静默**产出垃圾：
 *
 *     "value": { external: true, get: () => (get, set, v = n) =>  }
 *                                              ↑ set 丢了
 *
 * 编译期一声不响，运行时才炸。现在直接报错。
 */

const component = (attribute: string): string => `<script>
    import Child from "./Child.grain";
    let v = 0;
</script>

<Child ${attribute} />`;

const run = (attribute: string): string =>
    compile(component(attribute), { filename: 'T.grain', dev: false }).js;

it('单层花括号是成员表，正常编译', () => {
    const js = run('bind:value={ get: () => v, set: (n) => { v = n; } }');

    expect(js).toContain('"value": { external: true');
    expect(js).toContain('set: __bind$');
});

it('双层花括号报错', () => {
    expect(() => run('bind:value={{ get: () => v, set: (n) => { v = n; } }}')).toThrow(
        /不用再套一层花括号/
    );
});

it('双层花括号（换行写法）同样报错', () => {
    const attribute = `bind:value={{
        get: () => v,
        set: (n) => { v = n; }
    }}`;

    expect(() => run(attribute)).toThrow(/不用再套一层花括号/);
});

it('变量形式仍然是合法的', () => {
    // `bind:value={某个绑定对象变量}`
    const js = compile(
        `<script>
    import Child from "./Child.grain";
    const bound = $node({ get: () => 1 });
</script>

<Child bind:value={bound} />`,
        { filename: 'T.grain', dev: false }
    ).js;

    expect(js).toContain('"value"');
});

it('内联 $node({ ... }) 仍然是合法的', () => {
    const js = run('bind:value={$node({ get: () => v, set: (n) => { v = n; } })}');

    expect(js).toContain('"value": { external: true');
    expect(js).not.toContain('$node(');
});
