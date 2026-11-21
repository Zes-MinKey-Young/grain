import { parseRoot, stripBom, type ParseOptions } from './parser.ts';
import type { RootStage } from './types.ts';

/**
 * 影子文件后缀。
 *
 *     Foo.grain  ->  Foo.grain.shadow.ts
 *
 * 放在**同目录**：`.grain` 里的 `./store` / `../x` 这些相对 import 才能按同样的
 * 基准解析；`#/*` 这类别名由 tsconfig 的 `paths` 负责。
 */
export const SHADOW_SUFFIX = '.grain.shadow.ts';

/**
 * 生成给 `tsc` / `eslint` / IDE 用的影子 TypeScript 文件内容。
 *
 * ## 只覆盖 `<script>`
 *
 * 模板表达式**不放进来**：那里的作用域来自 `{#for}` / `{#if}` 的块变量，
 * 平铺进一个函数里会造出一堆假错误。目标是把「漏 import」「类型不对」这类
 * 在 `<script>` 里高发的问题交给 TSC，模板那边由编译器自己的作用域检查管。
 *
 * ## 行号严格对齐
 *
 * 第 N 行就是 `.grain` 的第 N 行 —— `<script>` 之前补空行，之后不写任何东西。
 * 这样 `tsc` 报 `Foo.grain.shadow.ts:42:7` 时，直接看 `Foo.grain:42:7` 就行，
 * 不需要 sourcemap，也不需要「跳过去发现是影子文件」。
 *
 * 因此**不加文件头注释**（会整体下移一行）。
 *
 * @returns 影子文件内容；没有 `<script>` 时返回 `null`（不必生成）
 */
export function generateShadow(
    source: string,
    options: ParseOptions = {},
): string | null {
    const code = stripBom(source);

    let root: RootStage;

    try {
        root = parseRoot(code, options);
    } catch {
        // 连解析都过不去，说明源文件本身坏了 —— 留给编译流程报错
        return null;
    }

    const script = root.script;

    if (!script) return null;

    const content = code.slice(script.contentStart, script.contentEnd);

    if (content.trim() === '') return null;

    /*
     * `<script>` 内容从第几行开始（1 起）。
     *
     * `contentStart` 指向 `>` 之后，通常紧跟着一个换行 —— 用前缀里的换行数
     * 就得到内容首行。
     */
    const lines = code.slice(0, script.contentStart).split('\n').length;

    const out: string[] = [];

    // 前面的行用空行占位：第 N 行必须还是第 N 行
    for (let index = 1; index < lines; index += 1) out.push('');

    out.push(...content.split('\n'));

    /*
     * 宏声明。
     *
     * `<script macro>` 里定义的 `$chartBinding(...)` 这类函数是 grain 自己的
     * 语法，TSC 不认识 —— 组件里用了它们就会被报 `Cannot find name`。
     * 这里按名字补一条宽泛的 `declare function`，让影子只报**真问题**。
     *
     * 放在所有有效代码之后：不影响前面的行号对齐。
     */
    const macros = new Set<string>();

    for (const match of code.matchAll(/function\s+(\$[A-Za-z_$][\w$]*)\s*\(/g)) {
        macros.add(match[1]!);
    }

    if (macros.size > 0) {
        out.push('');
        out.push('/* grain 宏：签名宽泛，只为了别报 Cannot find name */');

        for (const name of macros) {
            out.push(`declare function ${name}(...args: any[]): any;`);
        }
    }

    /*
     * 末尾补一句 `export {}`，把这个文件变成**模块**。
     *
     * 没有 import / export 的文件是「脚本」，`let { onclick } = ...` 会落到
     * 全局作用域 —— 几十个影子文件互相 `Cannot redeclare block-scoped
     * variable 'onclick'`。放最后一行不影响前面任何行号。
     *
     * 少数影子文件本来就有 import（模块），多这句也无害（重复的 `export {}`
     * 不报错）。
     */
    out.push('');
    out.push('export {};');

    return out.join('\n');
}
