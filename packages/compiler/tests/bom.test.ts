import { it, expect } from 'bun:test';

import { compile, compileRoot, parse, stripBom } from '..';

/**
 * 编辑器保存时很爱在文件开头塞一个 BOM（`\uFEFF`）。
 *
 * 以前它会被当成模板里的一段文本，编译出来就是一个 `<span>&#xFEFF;</span>`，
 * 在 flex 布局里凭空顶出一行；而且它会让所有 range 整体偏移 1，
 * 生成阶段按 range 切片就会切歪。
 *
 * 处理放在**编译器入口**（`parse` / `compile` / `compileRoot` 都剥），
 * 因为这几种调用方式在仓库里都在用，只堵一处等于没堵。
 */

const BOM = '\uFEFF';

it('stripBom：只剥开头那一个', () => {
    expect(stripBom(`${BOM}<p>a</p>`)).toBe('<p>a</p>');
    expect(stripBom('<p>a</p>')).toBe('<p>a</p>');
    // 中间的不动（它不是 BOM，是内容）
    expect(stripBom(`<p>a${BOM}b</p>`)).toBe(`<p>a${BOM}b</p>`);
    expect(stripBom('')).toBe('');
});

it('产物里不会出现 BOM', () => {
    const js = compile(`${BOM}<div class="box">hi</div>`, { filename: 'Bom.grain', dev: true }).js;

    expect(js.includes(BOM)).toBe(false);
    expect(js.includes('hi')).toBe(true);
});

it('BOM 不会变成模板里的一个空文本节点', () => {
    const clean = parse('<p>a</p>');
    const withBom = parse(`${BOM}<p>a</p>`);

    // 有 BOM 的那份不能多出一个文本节点
    expect(withBom.template.children.length).toBe(clean.template.children.length);
    expect(withBom.template.children.length).toBe(1);
});

it('位置信息统一按"去掉 BOM 之后"的源码算', () => {
    const root = parse(`${BOM}<p>{"hello"}</p>`);
    const first = root.template.children[0];

    // 剥掉 BOM 之后 `<p>` 就在 0；`compile()` 生成阶段用的也是同一份源码，
    // 所以 range 切片不会错位（这是这个用例真正要守的东西）
    expect(first.start).toBe(0);
});

it('BOM + 模板表达式：切出来的还是那个表达式', () => {
    const js = compile(`${BOM}<p>{name}</p>`, { filename: 'Bom.grain', dev: true }).js;

    // 切片偏 1 的话这里会变成 `name}` / `{name` 之类
    expect(js).toContain('name');
    expect(js).not.toContain('name}');
});

it('BOM + <script>：脚本内容原样保留', () => {
    const js = compile(
        `${BOM}<script>
    let count = $state(0);
</script>
<button onclick={() => count++}>{count}</button>`,
        { filename: 'Bom.grain', dev: true }
    ).js;

    expect(js).toContain('let count = 0;');
    expect(js).not.toContain(BOM);
});

it('BOM + 块结构：{#if} 照常生成', () => {
    const js = compile(`${BOM}<script>let tab = $state(0);</script>{#if tab === 0}<p>a</p>{:else}<p>b</p>{/if}`, {
        filename: 'Bom.grain',
        dev: true
    }).js;

    expect(js).toContain('__ifBranch$');
});

it('BOM + CRLF（Windows 上最常见的组合）', () => {
    const source = `${BOM}<script>\r\n    let name = $state('x');\r\n</script>\r\n<p>{name}</p>`;
    const js = compile(source, { filename: 'Bom.grain', dev: true }).js;

    expect(js).not.toContain(BOM);
    expect(js).toContain('let name = ');
});

it('compileRoot 传原始（带 BOM）源码也不偏移', () => {
    const source = `${BOM}<p>{value}</p>`;
    const root = parse(source);

    // 刻意把**未剥 BOM** 的原串交给 compileRoot：调用方可能一份解析、一份生成
    const js = compileRoot(root, source, {}).js;

    expect(js).not.toContain(BOM);
    expect(js).toContain('value');
});

it('多个 BOM 只剥开头连续的那些', () => {
    const js = compile(`${BOM}${BOM}<p>a</p>`, { filename: 'Bom.grain', dev: true }).js;

    expect(js).not.toContain(BOM);
});
