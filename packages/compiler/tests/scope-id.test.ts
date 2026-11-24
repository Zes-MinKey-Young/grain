/// <reference types="bun" />

import { it, expect } from 'bun:test';

import { createScopeId } from '../transform/style.ts';

/**
 * scope id 必须**只由「文件身份 + 源码内容」决定**。
 *
 * 它同时写成两处的字面量：
 *
 * - `transform` 产出的 JS 给元素加 `class="grain-xxx"`（Vite 传正斜杠路径）
 * - `load` 产出的 CSS 给选择器加 `.grain-xxx`（Windows 上走 `resolveAlias`，
 *   拿到反斜杠路径）
 *
 * 两次是**独立编译**，只要输入有一点不同就会算出两个 id —— JS 用 A、CSS 用 B，
 * 样式全对不上（表现为"打包后顶栏散架、dev 正常"）。
 */

const SOURCE = `<script>
    let count = 0;
</script>

<nav class="bar">{count}</nav>

<style>
    .bar { display: flex; }
</style>`;

it('path separators do not change the scope', () => {
    const forward = createScopeId(SOURCE, 'D:/repo/apps/desktop/src/Navigator.grain');
    const backward = createScopeId(SOURCE, 'D:\\repo\\apps\\desktop\\src\\Navigator.grain');

    expect(forward).toBe(backward);
});

it('line endings do not change the scope', () => {
    const crlf = createScopeId(SOURCE.replace(/\n/g, '\r\n'), 'D:/a/Navigator.grain');
    const lf = createScopeId(SOURCE, 'D:/a/Navigator.grain');

    expect(crlf).toBe(lf);
});

it('path case does not change the scope', () => {
    const upper = createScopeId(SOURCE, 'D:/A/Navigator.grain');
    const lower = createScopeId(SOURCE, 'D:/a/navigator.grain');

    expect(upper).toBe(lower);
});

it('different components still get different scopes', () => {
    const a = createScopeId(SOURCE, 'D:/a/One.grain');
    const b = createScopeId(SOURCE, 'D:/a/Two.grain');

    expect(a).not.toBe(b);
});

it('different content still gets different scopes', () => {
    const a = createScopeId(SOURCE, 'D:/a/One.grain');
    const b = createScopeId(SOURCE + '\n<!-- x -->', 'D:/a/One.grain');

    expect(a).not.toBe(b);
});

it('the same input always gives the same scope', () => {
    expect(createScopeId(SOURCE, 'D:/a/One.grain')).toBe(
        createScopeId(SOURCE, 'D:/a/One.grain')
    );
});
