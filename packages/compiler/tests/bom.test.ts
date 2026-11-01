import { it, expect } from 'bun:test';

import { compile, parse } from '..';

/**
 * 编辑器保存时很爱在文件开头塞一个 BOM（`\uFEFF`）。
 *
 * 以前它会被当成模板里的一段文本，编译出来就是一个 `<span>&#xFEFF;</span>`，
 * 在 flex 布局里凭空顶出一行 —— 现在编译器入口直接丢掉。
 */
it('源码开头的 BOM 不会进入产物', () => {
    const js = compile('\uFEFF<div class="box">hi</div>', { filename: 'Bom.grain', dev: true }).js;

    expect(js.includes('\uFEFF')).toBe(false);
    expect(js.includes('hi')).toBe(true);
});

it('位置信息统一按"去掉 BOM 之后"的源码算', () => {
    const source = '\uFEFF<p>{"hello"}</p>';
    const root = parse(source);
    const first = root.template.children[0];

    // 剥掉 BOM 之后 `<p>` 就在 0；`compile()` 生成阶段用的也是同一份源码，
    // 所以 range 切片不会错位（这是这个用例真正要守的东西）
    expect(root.template.children.length).toBe(1);
    expect(first.start).toBe(0);
});
