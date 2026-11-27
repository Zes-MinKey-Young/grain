/**
 * 组件样式注入。
 *
 * 编译产物不再 `import "<file>?grain-style.css"` 交给 Vite 提取，而是把
 * scoped CSS 当成字符串内联进 JS，运行时调这里插一个 `<style>`。
 *
 * ## 为什么
 *
 * **一、路由卸载能真的生效。**
 * Vite 的 preload 有个全局 `seen` 缓存：`<link>` 被 `remove()` 之后它仍认为
 * "已加载"，不会重新插 —— 第二次进同一页就丢样式。而这里**每次都查 DOM**
 * （和 Svelte 的 `append_styles` 一个路子），所以移除之后重新挂载能补回来。
 *
 * **二、样式和组件同生共死。**
 * 每个组件挂载时确保自己的 `<style>` 在，卸载时（如果需要）直接 `remove`。
 * 不用再操心"哪个 `<link>` 属于哪个页面"。
 *
 * **三、少几十个请求。**
 * 每个页面原来带一个 `_page-*.css`，现在并入 JS chunk（gzip 后基本持平）。
 *
 * ## 幂等
 *
 * 同一个 `id` 只会有一个 `<style>`。dev 下 HMR 会重复调用，内容变了就更新。
 */

/** `<style>` 上的标记属性，路由卸载时按它清理 */
export const STYLE_ATTRIBUTE = 'data-grain';

/**
 * 插入（或更新）一段 scoped 样式。
 *
 * @param id  scope id（`grain-xxxxxx`），同时用作 `<style>` 的标记
 * @param css 已经 scoped 过的 CSS 文本
 */
export function appendStyles(id: string, css: string): void {
    if (typeof document === 'undefined' || !css) return;

    const head = document.head;
    if (!head) return;

    const existing = head.querySelector<HTMLStyleElement>(`style[${STYLE_ATTRIBUTE}="${id}"]`);

    // 已经有了：dev 下内容可能变了（HMR），更新一下
    if (existing) {
        if (existing.textContent !== css) existing.textContent = css;

        return;
    }

    const style = document.createElement('style');

    style.setAttribute(STYLE_ATTRIBUTE, id);
    style.textContent = css;

    head.append(style);
}

/**
 * 移除所有注入的样式（测试 / 整页重置用）。
 *
 * 路由切换时**不该**调这个 —— 样式挂着不生效（scoped）也无害，而且移除后
 * 别的页面还要重新插。真要按页面清理，用 `removeStyles(ids)` 精确移除。
 */
export function removeAllStyles(): void {
    if (typeof document === 'undefined') return;

    for (const style of document.head?.querySelectorAll(`style[${STYLE_ATTRIBUTE}]`) ?? []) {
        style.remove();
    }
}

/** 按 scope id 移除样式（路由卸载时用） */
export function removeStyles(ids: readonly string[]): void {
    if (typeof document === 'undefined' || ids.length === 0) return;

    for (const id of ids) {
        document.head?.querySelector(`style[${STYLE_ATTRIBUTE}="${id}"]`)?.remove();
    }
}
