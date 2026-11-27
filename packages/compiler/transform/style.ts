import {
    generate,
    parse,
    type CssNode,
    type List,
    type PseudoClassSelector,
    type Selector,
    type TypeSelector
} from 'css-tree';

import type { Stylesheet } from '../types.js';

const REGEX_KEYFRAMES = /^(-(webkit|moz|o)-)?keyframes$/;

/** 样式相关的提示。形状和借用警告一样，编辑器那条线一起显示 */
export interface StyleWarning {
    start: number;
    end: number;
    message: string;
}

/**
 * scope id：`grain-<hash>`，同时用作元素上的类名和选择器后缀。
 *
 * 取自文件名 + 源码内容，内容不变则 id 不变（SSR / 客户端一致），
 * 也不依赖 `crypto`，浏览器里一样能算。
 *
 * **输入必须规范化**，否则同一个组件会算出两个 id：
 *
 * - `transform` 拿到的 id 来自 Vite，是**正斜杠**（`D:/a/b/Navigator.grain`）
 * - `load` 拿到的 id 走了 `resolveAlias`，Windows 上是**反斜杠**
 *
 * 两者各算一次 → JS 里是 `grain-1x4w96w`、CSS 里是 `grain-1h6iw68` —— 样式
 * 全对不上。dev 下 CSS 是内联注入、跟 JS 同源，所以看不出来；build 时 CSS
 * 被提取成独立文件，才炸。
 *
 * 换行同理：某些工具会把 CRLF 折成 LF。
 */
export function createScopeId(source: string, filename?: string): string {
    let hash = 5381;

    const normalizedPath = (filename ?? '').replace(/\\/g, '/').toLowerCase();
    const normalizedSource = source.replace(/\r\n?/g, '\n');
    const input = `${normalizedPath}\n${normalizedSource}`;

    for (let i = 0; i < input.length; i += 1) {
        hash = (hash * 33 + input.charCodeAt(i)) | 0;
    }

    return `grain-${(hash >>> 0).toString(36)}`;
}

/** `<style global>` 整块都不做 scope */
export function isGlobal(stylesheet: Stylesheet): boolean {
    return stylesheet.attributes['global'] === true;
}

/**
 * 给组件样式加 scope：
 * - 每个选择器的最后一段加上 `.grain-hash`
 * - `@keyframes` 的名字带上 hash，引用处（`animation` / `animation-name`）同步改
 */
export function scopeStylesheet(stylesheet: Stylesheet, scopeId: string, warnings: StyleWarning[] = []): string {
    const hash = scopeId.replace(/^grain-/, '');
    const keyframes = collectKeyframes(stylesheet.content.children, hash);
    const warned = new Set<string>();

    walk(stylesheet.content.children, (node, insideKeyframes) => {
        if (node.type === 'Declaration') {
            if (node.property === 'animation' || node.property === 'animation-name') {
                renameAnimation(node.value, keyframes);
            }
        } else if (node.type === 'Rule' && !insideKeyframes && node.prelude.type === 'SelectorList') {
            for (const selector of node.prelude.children.toArray()) {
                if (selector.type !== 'Selector') continue;

                const root = matchesNothing(selector);

                if (root && !warned.has(root)) {
                    warned.add(root);

                    const offset = selector.loc?.start.offset ?? 0;

                    warnings.push({
                        start: offset,
                        end: offset,
                        message:
                            `\`${root}\` matches nothing in a scoped style — it becomes \`${root}.${scopeId}\`, ` +
                            `and no element carries that class. Use \`:global(${root})\``
                    });
                }

                addScope(selector, scopeId);
            }
        }
    });

    // generate 出来是紧凑的，按 `}` 断个行方便看
    return `${generate(stylesheet.content).replace(/\}/g, '}\n').replace(/\n{2,}/g, '\n').trim()}\n`;
}

/** `@keyframes` 里的 `from` / `to` / `50%` 不是元素选择器，不能加 scope */
function walk(
    list: List<CssNode>,
    visit: (node: CssNode, insideKeyframes: boolean) => void,
    insideKeyframes = false
): void {
    for (const node of list.toArray()) {
        visit(node, insideKeyframes);

        if (node.type === 'Rule') {
            walk(node.block.children, visit, insideKeyframes);
        } else if (node.type === 'Atrule' && node.block) {
            walk(node.block.children, visit, insideKeyframes || REGEX_KEYFRAMES.test(node.name));
        }
    }
}

/** `@keyframes name` -> `@keyframes name-hash`，记下新旧名字 */
function collectKeyframes(list: List<CssNode>, hash: string): Map<string, string> {
    const renamed = new Map<string, string>();

    walk(list, (node) => {
        if (node.type !== 'Atrule' || !REGEX_KEYFRAMES.test(node.name)) return;

        const prelude = node.prelude;
        if (!prelude || prelude.type !== 'AtrulePrelude') return;

        const identifier = prelude.children.toArray().find((child) => child.type === 'Identifier');
        if (!identifier || identifier.type !== 'Identifier') return;

        const next = `${identifier.name}-${hash}`;
        renamed.set(identifier.name, next);
        identifier.name = next;
    });

    return renamed;
}

function renameAnimation(value: CssNode, renamed: Map<string, string>): void {
    if (value.type !== 'Value') return;

    for (const child of value.children.toArray()) {
        if (child.type !== 'Identifier') continue;

        const next = renamed.get(child.name);
        if (next) child.name = next;
    }
}

/** scoped 样式里"加完 scope 类就永远匹配不上"的选择器：`html` / `body` / `:root` */
const ROOT_SELECTORS = new Set(['html', 'body']);

/**
 * 选择器的最后一段（scope 类就加在那儿）是不是根元素。
 *
 * `html .box` 没问题——类加在 `.box` 上；要警告的是 `html` / `body` / `:root` 自己
 * 当最后一段的情况：`:root.grain-x` 没有任何元素能匹配，`<style>` 里定义的 CSS 变量
 * 会整片失效（这个坑踩过一次）。
 */
function matchesNothing(selector: { children: List<CssNode> }): string | null {
    const items = selector.children.toArray();

    let start = 0;

    for (let index = items.length - 1; index >= 0; index -= 1) {
        if (items[index]!.type === 'Combinator') {
            start = index + 1;
            break;
        }
    }

    for (const item of items.slice(start)) {
        // `:root` 不在这里：`addScope` 现在直接跳过它，不存在"匹配不到"的问题
        if (item.type === 'TypeSelector' && ROOT_SELECTORS.has(item.name)) return item.name;
    }

    return null;
}

/**
 * 在最后一段复合选择器上加 `.scope`。
 *
 * `.a > .b:hover` -> `.a > .b.grain-hash:hover`
 * `*` 直接换成 scope 类，避免产生 `*.grain-hash`
 *
 * `:global(...)` 里的那段不参与 scope：先把伪类拆成节点，再看"目标元素"那一段
 * 是不是整段都在 `:global` 里 —— 是就不加 scope，只把 `:global(...)` 脱掉。
 */
function addScope(selector: { type: 'Selector'; children: List<CssNode> }, scopeId: string): void {
    const { items, global: fromGlobal } = expandGlobals(selector);
    if (items.length === 0) return;

    /*
     * 含 `:root` 的选择器**不加 scope**。
     *
     * `:root` 就是 `<html>`，而 `<html>` 上不会有 scope 类 —— 加了就变成
     * `:root.grain-xxx`，永远匹配不到，里面的 CSS 变量整片失效（踩过一次：
     * 布局塌成 0 高，只能靠 `:global(:root)` 绕）。
     *
     * Svelte 把这类选择器标成 `is_global_like` 直接不加类
     * （`compiler/phases/2-analyze/css/css-analyze.js:176`）。含 `:has()` 的除外
     * —— `:root.y:has(.x)` 里的 `.x` 仍然该 scope，Svelte 也是这么判的。
     */
    const hasRoot = items.some(
        (item) => item.type === 'PseudoClassSelector' && item.name === 'root'
    );

    if (hasRoot) {
        const hasHas = items.some(
            (item) => item.type === 'PseudoClassSelector' && item.name === 'has'
        );

        if (!hasHas) return;
    }

    // 最后一个组合器之后才是"目标元素"那一段
    let start = 0;
    for (let i = items.length - 1; i >= 0; i -= 1) {
        if (items[i].type === 'Combinator') {
            start = i + 1;
            break;
        }
    }

    // 目标元素整段都来自 `:global(...)`：不 scope
    let allGlobal = items.length > start;
    for (let i = start; i < items.length; i += 1) {
        if (!fromGlobal[i]) {
            allGlobal = false;
            break;
        }
    }

    if (allGlobal) {
        selector.children.fromArray(items);

        return;
    }

    // 伪类 / 伪元素放在 scope 类后面
    let index = items.length;
    for (let i = items.length - 1; i >= start; i -= 1) {
        const item = items[i];
        if (item.type === 'PseudoClassSelector' || item.type === 'PseudoElementSelector') continue;

        index = i + 1;
        break;
    }

    if (index < start) index = start;

    const classSelector = { type: 'ClassSelector', name: scopeId } as CssNode;
    const previous = items[index - 1];

    if (previous && previous.type === 'TypeSelector' && (previous as TypeSelector).name === '*') {
        items.splice(index - 1, 1, classSelector);
    } else {
        items.splice(index, 0, classSelector);
    }

    selector.children.fromArray(items);
}

/**
 * 把选择器里的 `:global(...)` 拆开，并记下每个节点是不是来自它。
 *
 * css-tree 不认识 `:global`，参数会被塞成一个 `Raw`（`.a .b` 这种整串），
 * 所以这里再按选择器的语法解析一遍，才能把组合器拆对。
 */
function expandGlobals(selector: { children: List<CssNode> }): { items: CssNode[]; global: boolean[] } {
    const items: CssNode[] = [];
    const global: boolean[] = [];

    for (const item of selector.children.toArray()) {
        if (item.type !== 'PseudoClassSelector' || item.name !== 'global') {
            items.push(item);
            global.push(false);
            continue;
        }

        const inner = globalInner(item);

        // 没有参数（`.a :global`）或者解析失败：当普通伪类处理
        if (inner.length === 0) {
            items.push(item);
            global.push(false);
            continue;
        }

        items.push(...inner);
        for (let index = 0; index < inner.length; index += 1) global.push(true);
    }

    return { items, global };
}

/** `:global(...)` 的参数 -> 选择器节点 */
function globalInner(pseudo: PseudoClassSelector): CssNode[] {
    const children = pseudo.children as List<CssNode> | null;
    if (!children) return [];

    const first = children.toArray()[0];
    if (!first) return [];

    // 正常是 Raw（css-tree 不认识这个伪类）；万一哪天认识了，直接用解析好的节点
    if (first.type !== 'Raw') return children.toArray();

    try {
        const parsed = parse(first.value, { context: 'selector' }) as Selector;

        return parsed.children.toArray();
    } catch {
        return [];
    }
}
