import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

import { parseRoot, stripBom, type ParseOptions } from './parser.ts';
import type { RootStage } from './types.ts';

/**
 * 影子文件后缀。
 *
 *     apps/desktop/src/Foo.grain
 *  -> apps/desktop/.grain-shadow/src/Foo.grain.ts
 */
// `Foo.grain` -> `Foo.grain.ts`：`inside` 里已经带着 `.grain`，这里只加 `.ts`
export const SHADOW_SUFFIX = '.ts';

/** 影子目录名（放在包根下，镜像 `src/` 之后的相对路径） */
export const SHADOW_DIR = '.grain-shadow';

/**
 * 影子目录里的占位 `tsconfig.json`。
 *
 * 影子文件被主 `tsconfig.json` 排除（`include` 只有 `src`），VS Code 会认为
 * 它们「不属于任何项目」，于是**向上找**最近的配置 —— 在 KPA 的父目录
 * `D:\zes\VSCode` 那里有个 `jsconfig.json`，那个目录有六十多万个文件，
 * 内置 TS 扩展就会一直弹「排除大文件夹以启用 project-wide 语言服务」。
 *
 * 放一个空项目在这里（没有输入文件）就能把「最近的配置」钉死在包内：VS Code
 * 不再向上找，也不检查这些影子 —— 检查走 `bun run typecheck:grain`。
 */
export const SHADOW_TSCONFIG_TEXT = `${JSON.stringify({ files: [] }, null, 4)}\n`;

/**
 * 一个 `.grain` 对应的影子文件路径。
 *
 * ## 为什么不在同目录
 *
 * 同目录最省事（相对 import 天然对齐），但会把源码目录搞得很脏 —— 一个组件
 * 旁边永远躺着一个 `.d.ts` 似的文件。
 *
 * ## 为什么放 `<包根>/.grain-shadow/src/...`
 *
 * 镜像 `src/` 之后的相对结构，再用 tsconfig 的
 *
 *     "rootDirs": ["src", ".grain-shadow/src"]
 *
 * 把两个目录当成同一个\"虚拟根\"。这样影子里的 `./store` / `../utils`
 * 会在 `src/` 和 `.grain-shadow/src/` 里**都**找一遍，照样解析回真实源码。
 * （这条路子已验证：tsc 能正确报出影子文件里的类型错误。）
 *
 * `#/*` 这类别名由 tsconfig 的 `paths` 负责，和放哪儿无关。
 *
 * @param realPath 源 `.grain` 的绝对路径
 * @returns 影子文件的绝对路径；不在 `src/` 下时退化成同目录
 */
export function shadowPathFor(realPath: string): string {
    const parts = realPath.split(/[\\/]/);
    const srcIndex = parts.lastIndexOf('src');

    if (srcIndex < 0) {
        // 不在 `src/` 下（很少见）：没法和 rootDirs 配合，就放同目录
        return `${realPath}${SHADOW_SUFFIX}`;
    }

    const root = parts.slice(0, srcIndex).join(sep);
    const inside = parts.slice(srcIndex + 1).join(sep);

    return join(root, SHADOW_DIR, 'src', `${inside}${SHADOW_SUFFIX}`);
}

/** 影子文件对应的包根（放 `.grain-shadow` 的那一层）；没有 `src/` 时返回源目录 */
export function packageRootOf(realPath: string): string {
    const parts = realPath.split(/[\\/]/);
    const srcIndex = parts.lastIndexOf('src');

    return srcIndex < 0
        ? dirname(realPath)
        : parts.slice(0, srcIndex).join(sep);
}

/** 影子目录的根（`--clean` 和 gitignore 用） */
export function shadowDirOf(realPath: string): string {
    return join(packageRootOf(realPath), SHADOW_DIR);
}

/**
 * 确保包里有 `.grain-shadow/`，并放好占位 `tsconfig.json`。
 *
 * @returns `.grain-shadow` 的绝对路径（调用方自己 mkdir 子目录）
 */
export function ensureShadowDir(packageRoot: string): string {
    const dir = join(packageRoot, SHADOW_DIR);

    mkdirSync(join(dir, 'src'), { recursive: true });

    const tsconfig = join(dir, 'tsconfig.json');

    if (!existsSync(tsconfig)) {
        writeFileSync(tsconfig, SHADOW_TSCONFIG_TEXT, 'utf8');
    }

    return dir;
}

/** 供 log / 报错用：影子相对于包根的短路径 */
export function shadowRelative(realPath: string): string {
    return relative(packageRootOf(realPath), shadowPathFor(realPath));
}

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
