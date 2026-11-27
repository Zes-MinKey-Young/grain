/// <reference types="bun" />
import { it, expect } from 'bun:test';

import { compile } from '..';

/**
 * scope 会给选择器最后一段加类，于是 `html` / `body` 自己当最后一段时会变成
 * `html.grain-xxx` —— 没有任何元素带那个类，整条规则永不匹配。这种情况给提示。
 *
 * `:root` **不在此列**：它代表 `<html>`，加了类等于自废，所以 `addScope` 直接
 * 跳过它（和 Svelte 的 `is_global_like` 一致）。
 */

const warnings = (style: string) =>
    compile(`<style>${style}</style><p>x</p>`, { filename: 'A.grain' }).warnings;

const css = (style: string) =>
    compile(`<style>${style}</style><p>x</p>`, { filename: 'A.grain' }).css;

it(':root is left unscoped', () => {
    const result = compile('<style>:root { --a: 1px }</style><p>x</p>', {
        filename: 'A.grain'
    });

    // 加了 scop 类就匹配不到 `<html>`，CSS 变量会整片失效
    expect(result.css).toContain(':root{--a:1px}');
    expect(result.css).not.toContain('grain-');
    expect(result.warnings.length).toBe(0);
});

it(':root:not(.y) is unscoped too', () => {
    const result = compile('<style>:root:not(.y) { --a: 1px }</style><p>x</p>', {
        filename: 'A.grain'
    });

    expect(result.css).toContain(':root:not(.y)');
    expect(result.warnings.length).toBe(0);
});

it('a scoped rule next to :root still gets the class', () => {
    const result = compile('<style>:root { --a: 1px } .box { color: red }</style><p>x</p>', {
        filename: 'A.grain'
    });

    expect(result.css).toContain(':root{--a:1px}');
    expect(result.css).toMatch(/\.box\.grain-[a-z0-9]+\{color:red\}/);
});

it('warns about html / body too', () => {
    expect(warnings('body { color: red }').length).toBe(1);
    expect(warnings('html { color: red }').length).toBe(1);
});

it('stays quiet for :global(...)', () => {
    expect(warnings(':global(:root) { --a: 1px }').length).toBe(0);
    expect(warnings(':global(body) { color: red }').length).toBe(0);
});

it('stays quiet when the root selector is not the target compound', () => {
    // 类加在 `.box` 上，`html` 只是祖先 —— 规则照样能匹配
    expect(warnings('html .box { color: red }').length).toBe(0);
});

it('reports the position inside the style block', () => {
    const source = '<style>\n  body { color: red }\n</style>\n<p>x</p>';
    const found = compile(source, { filename: 'A.grain' }).warnings;

    expect(found.length).toBe(1);
    expect(source.slice(found[0]!.start).startsWith('body')).toBe(true);
});
