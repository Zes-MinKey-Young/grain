import { it, expect } from 'bun:test';

import { compile } from '..';

/**
 * 编译器生成的 `create()` 参数以前叫 `props` / `children`，跟用户脚本顶层的同名
 * 变量会在同一个作用域里重复声明，产物直接 `SyntaxError`。
 *
 * 现在统一加 `__` 前缀（`__props` / `__children` / `__at`），用户想叫什么都行。
 */
it('用户脚本可以声明 children / props / at', () => {
    const js = compile(
        `<script>
    let children = 1;
    let props = 2;
    let at = 3;
    let total = $state(children + props + at);
</script>
<p>{total}</p>`,
        { filename: 'Reserved.grain' }
    ).js;

    // 生成的是带前缀的参数名
    expect(js).toContain('function create(__props = {}, __children = null, __at) {');

    // 用户自己的声明原样保留
    expect(js).toContain('let children = 1;');
    expect(js).toContain('let props = 2;');
    expect(js).toContain('let at = 3;');
});

it('$props() 仍然映射到 __props', () => {
    const js = compile(
        `<script>
    let { value = 0 } = $props();
</script>
<p>{value}</p>`,
        { filename: 'P.grain' }
    ).js;

    // 解构用的是 __props，而不是裸 props
    expect(js).toMatch(/=\s*__props\b/);
});
