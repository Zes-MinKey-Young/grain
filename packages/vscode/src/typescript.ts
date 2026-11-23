// 注意：TypeScript 只能惰性加载。
// 扩展激活时同步 require('typescript') 会拖慢扩展宿主，直接触发 10 秒启动超时。
import type * as TS from 'typescript';

import { log } from './log.js';
import {
    srcToVirt,
    virtToSrc,
    type Mapping,
    type Marker,
    type VirtualFile
} from './mapping.js';
import {
    isRuntimeFile,
    RUNTIME_DECL_FILE,
    RUNTIME_MODULE_TEXT,
    RUNTIME_TYPES,
    runtimePackageJson
} from './runtime-types.js';

import type { Script } from '../../compiler/index.js';

type TypeScript = typeof TS;

let typescript: TypeScript | null = null;

function getTs(): TypeScript {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return (typescript ??= require('typescript') as TypeScript);
}

/**
 * grain 内置的东西，得给 TS 一个声明它才认识。
 * 改动时同步 `examples/grain.d.ts` —— 那边是 tsc 用来检查项目的。
 */
const GRAIN_TYPES = 'grain-runtime.d.ts';
const GRAIN_TYPE_SOURCE = `/**
 * Reactive state. Compiled down to a plain variable; functions that write to it
 * get the matching update calls appended.
 *
 * \`level\` is a **budget**, and borrowing out of it spends one:
 *
 * | level | tracks | may borrow out |
 * |---|---|---|
 * | \`0\` | reassigning the variable itself | — |
 * | \`1\` | its contents as a whole (one row changes -> whole block re-runs) | — |
 * | \`2\` | same as \`1\` | yes, one level |
 *
 * Arrays / \`Map\` / \`Set\` default to \`1\`. Pass \`2\` when you take an item out into a
 * local and write to it -- that turns on the borrow rules for it.
 *
 * What you borrowed is **one level down** (\`const row = items[2]\` is \`1\`), so it
 * cannot be borrowed from again. That matters because a second-level reference no
 * longer points at a row of the \`{#for}\` -- treating it as a borrow would generate
 * refresh calls aimed at the wrong place.
 *
 * @example
 * \`\`\`ts
 * let count = $state(0);
 *
 * function bump() {
 *     count += 1;      // writes to it get the refresh calls appended
 * }
 * \`\`\`
 *
 * @example
 * \`\`\`ts
 * let items = $state([{ name: 'a' }, { name: 'b' }], 2);
 *
 * function rename() {
 *     const second = items[1];    // borrow
 *     second.name = 'B';          // only that row refreshes
 * }
 * \`\`\`
 */
declare function $state<T>(initial: T, level?: number): T;

/**
 * Declares a parameter as **borrowed**: this function only accepts a reactive path
 * with at least \`level\` (see \`$state\`), and writes to the parameter keep refreshing
 * after the value is handed over.
 *
 * Only valid as a parameter default -- the compiler strips it and threads a hidden
 * reporter through instead (that is what makes \`update(items[2])\` keep working).
 *
 * \`\`\`ts
 * function rename(item: Todo = $borrow(2)) {
 *     item.title = 'done';     // refreshes that row
 * }
 *
 * rename(items[2]);
 * \`\`\`
 */
declare function $borrow(level?: number): any;

/**
 * Reads \`expression\` **without** making it a dependency of whatever surrounds it.
 *
 * A rune, so it can sit anywhere an expression can -- a template interpolation, the
 * \`get\` of a \`$node\`, an \`{#if}\` test -- mixed with other expressions:
 *
 * \`\`\`grain
 * <p>{$untrack(count) + '/' + total}</p>
 * \`\`\`
 *
 * Only the \`$untrack(...)\` part stops being tracked; \`total\` still is.
 *
 * It disappears from the output (like every rune) -- the emitted code is just the
 * expression. Wrapping something that is **not** reactive does nothing, and the
 * compiler says so.
 */
declare function $untrack<T>(expression: T): T;

/**
 * Component props — the type parameter is the props type.
 *
 * @example
 * \`\`\`ts
 * let { label, children } = $props<{
 *     label: string;
 *     children?: () => unknown
 * }>();
 * \`\`\`
 */
declare function $props<T extends Record<string, unknown> = Record<string, unknown>>(): T;

/**
 * A prop that supports two-way binding. When the parent writes \`bind:name={x}\`,
 * assigning to it in the child writes back to the parent's \`x\`.
 * The parameter is the fallback used when the parent passes nothing and binds nothing.
 *
 * @example
 * \`\`\`ts
 * let { value = $bindable(0) } = $props();
 * \`\`\`
 */
declare function $bindable<T>(fallback?: T): T;

/**
 * A derived value in \`<script>\`.
 *
 * The argument is a **binding value** — grain syntax, not a TypeScript object — so \`set\`
 * decides the direction, and \`get\` may be omitted when \`listen\` supplies the value.
 * Purely compile-time: no object survives into the output.
 *
 * @example one-way (read-only)
 * \`\`\`ts
 * let count = $state(0);
 * const doubled = $node({ get: () => count * 2 });
 * \`\`\`
 *
 * @example short form — the same thing
 * \`\`\`ts
 * const tripled = $node(count * 3);
 * \`\`\`
 *
 * @example two-way
 * \`\`\`ts
 * const shown = $node({ get: () => name.get(), set: (v) => name.set(v) });
 * \`\`\`
 *
 * @example no \`get\` — the value comes from \`listen\`
 * \`\`\`ts
 * const pushed = $node({ listen: (update) => name.subscribe(update) });
 * \`\`\`
 *
 * @example derived from a store — \`listen\` triggers the recompute
 * \`\`\`ts
 * const upper = $node({
 *     get: () => name.get().toUpperCase(),
 *     listen: (update) => name.subscribe(update)
 * });
 * \`\`\`
 */
declare function $node<T>(value: {
    get: () => T;
    set?: (value: T) => unknown;
    listen?: (update: (value?: any) => void) => void;
    active?: boolean;
}): T;
declare function $node(value: {
    get?: undefined;
    listen: (update: (value?: any) => void) => void;
    set?: (value: any) => any;
    active?: boolean;
}): any;
declare function $node<T>(value: T): T;

/**
 * 虚拟文件里「一个 HTML 元素」的表示（只给类型检查用，运行时不存在）。
 *
 * 元素类型从 HTMLElementTagNameMap 拿 —— onclick 这类从 GlobalEventHandlers
 * 继承来的属性自带精确签名，所以 onclick 的回调里那个 e 会推断成 MouseEvent，
 * disabled 写错（比如传字符串）也会被拦下。
 *
 * props 的第二部分是兜底：class / style / 自定义属性不在元素接口上
 * （DOM 里叫 className），不能因此报错。
 *
 * 第三个参数收 bind:xxx —— 类型直接取自元素自己的那个属性
 * （input 的 value 是 string，input 的 checked 是 boolean）。
 */
declare function __grainElement<K extends string>(
    tag: K,
    props?: K extends keyof HTMLElementTagNameMap
        ? Partial<HTMLElementTagNameMap[K]> & Record<string, unknown>
        : Record<string, unknown>,
    bind?: Record<string, unknown>
): void;

/**
 * Built-in macro: connects a cross-module \`writable\` to a binding — two-way.
 * Only usable as the value of \`bind:\`.
 *
 * @example on a \`bind:\` attribute — shown as a comment, since this is template syntax
 * \`\`\`ts
 * // <input bind:value={$store(name)} />
 * \`\`\`
 */
declare function $store<T>(store: {
    subscribe(listener: (value: T) => void): unknown;
    set(next: T): T;
}): void;

/**
 * Built-in macro: read-only — emits only the \`listen\` part, so the value is pushed onto
 * the element and nothing flows back. Only usable on a plain attribute or in a template
 * interpolation.
 *
 * @example on an attribute and in an interpolation — template syntax, so as a comment
 * \`\`\`ts
 * // <p>value is {$read(name)}</p>
 * // <span title={$read(name)}></span>
 * \`\`\`
 */
declare function $read<T>(store: {
    subscribe(listener: (value: T) => void): unknown;
    set?(next: T): T;
}): void;

/** What a compiled component looks like from the outside */
interface GrainComponent {
    /** Mounts into the target element (top-level usage) */
    (target: Element): unknown;
    /** Kept for HMR re-mounting */
    target?: Element;
    /** Called by the parent component to create a child instance */
    create(props?: Record<string, unknown>, children?: (() => unknown) | null): unknown;
}

/**
 * Only used when TS cannot resolve an imported component by itself — for example when the
 * \`.grain\` file is not open in the editor and nothing maps it to a type. Once it can be
 * resolved, this ambient declaration no longer applies.
 */
declare module '*.grain' {
    const component: GrainComponent;
    export default component;
}

declare module '*?grain-ast' {
    /** \`App.grain?grain-ast\` returns the parse result (Root) of that component */
    const root: unknown;
    export default root;
}
`;

/**
 * 追加在每个虚拟文件末尾：让它**一定是模块**，并且有一个默认导出。
 *
 * 组件 A 里 `import B from './B.grain'` 时，如果 B 也在编辑器里开着，
 * TS 会解析到 B 的虚拟文件 `B.grain.ts`；那个文件里可能一句 import / export 都没有，
 * 于是报 "File ... is not a module"（而且是它盖掉了 `declare module "*.grain"`）。
 * 放在末尾是为了不影响任何已有偏移。
 */
export const VIRTUAL_EXPORT = `declare const __grain_component: GrainComponent;
export default __grain_component;`;

/**
 * 磁盘上的 `.grain` -> 虚拟 `.ts` 内容。
 *
 * 由 analysis 那边注入（只有它知道怎么把 SFC 铺成虚拟文件），这里只是
 * 在语言服务问起一个**还没在编辑器里打开过**的文件时临时补上 ——
 * tsconfig 的 `paths` 指向的文件经常是没打开过的，不补就解析不到。
 */
let virtualProvider: ((grainFile: string) => string | null | undefined) | null = null;

export function setVirtualProvider(provider: typeof virtualProvider): void {
    virtualProvider = provider;
}

let options: TS.CompilerOptions | null = null;
/** 当前生效的 tsconfig 路径（按它判断要不要重建语言服务） */
let tsconfigPath: string | null = null;
/** tsconfig.json 里的编译选项 */
let overrides: TS.CompilerOptions | null = null;

function getOptions(): TS.CompilerOptions {
    const ts = getTs();

    if (options) return options;

    const merged: TS.CompilerOptions = {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        // 组件里直接写 DOM 是常态（`document`、`EventTarget`、`localStorage`…）
        lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        allowJs: false,
        ...(overrides ?? {})
    };

    // 这几项由插件自己决定，tsconfig 改不了
    merged.noEmit = true;
    merged.allowJs = false;

    return (options ??= merged);
}

/**
 * 读 tsconfig.json（会顺着 `extends` 找下去），拿来当编译选项。
 * 这样项目里配的 `lib` / `target` / `strict` 都能生效。
 */
function readTsconfig(path: string): TS.CompilerOptions | null {
    const ts = getTs();

    const host: TS.ParseConfigFileHost = {
        useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
        readDirectory: (root, extensions, excludes, includes, depth) =>
            ts.sys.readDirectory(root, extensions, excludes, includes, depth),
        fileExists: (file) => ts.sys.fileExists(file),
        readFile: (file) => ts.sys.readFile(file),
        getCurrentDirectory: () => ts.sys.getCurrentDirectory(),
        onUnRecoverableConfigFileDiagnostic: () => {}
    };

    return ts.getParsedCommandLineOfConfigFile(path, {}, host)?.options ?? null;
}

/**
 * 切换到离当前文件最近的那个 tsconfig.json。
 *
 * 按**路径**比较，所以同一个目录下反复分析不会重建语言服务；
 * 换到别的目录（配置不同）才重建。传 null 表示没有 tsconfig，用插件自带的一套。
 */
export function useTsconfig(path: string | null): void {
    if (path === tsconfigPath) return;

    tsconfigPath = path;
    overrides = path ? readTsconfig(path) : null;
    options = null;

    typescriptService.reset();
}

/** tsconfig 改过了，下次重新读一遍 */
export function forgetTsconfig(): void {
    tsconfigPath = null;
}

/**
 * 把 SFC 变成虚拟 `.ts`：script 之外全部替换成等长空白（换行保留）。
 *
 * 这样虚拟文件里的 offset 就是 SFC 里的 offset，TS 报出来的位置不需要换算。
 * `<script module>` 和 `<script>` 都放回原位，合成一个文件，两边的变量互相可见。
 */
/** 铺虚拟文件只需要这几个字段——解析失败时兜底扫出来的 script 也给得出 */
export interface VirtualScript {
    contentStart: number;
    contentEnd: number;
    raw: string;
}

/** 模板里的一个表达式（`{x}` / `onclick={...}`），铺进虚拟文件用 */
export interface VirtualExpression {
    contentStart: number;
    contentEnd: number;
    raw: string;
    /** 铺进去时加在前面的缩进（按模板深度，取源文件的缩进写法） */
    indent?: string;
    /** 来自哪个属性（见 `ExpressionRegion.attribute`） */
    attribute?: string;
    /** 不加 `( ... );` 包装（元素属性值已经是对象字面量的一部分） */
    bare?: boolean;
}

export function buildVirtual(
    source: string,
    scripts: VirtualScript[],
    expressions: VirtualExpression[],
    /** 结构代码（`{#for}` → `for (const x of y) {`） */
    markers: Marker[] = [],
    /** 追加在文件末尾的声明（宏之类） */
    tail = ''
): VirtualFile {
    /*
     * 拼接，而不是「等长铺开」。
     *
     * 只保留**能参与语义分析的东西**：`<script>` 原样、模板表达式包成
     * `( ... );`、`{#for}` 变成真循环。HTML 标签整个丢掉 —— 它们对类型检查
     * 没有贡献，留着只是占位置。
     *
     * 长度因此和源码对不上，位置靠 `mappings` 换算。
     */
    interface Piece {
        srcStart: number;
        srcEnd: number;
        raw: string;
        /** 模板表达式要包成语句；script / 保留原文的 marker 不用 */
        statement: boolean;
        /** 生成文本（不来自源码、没有映射）；为空表示用 `raw` */
        generated: string | null;
        /** 模板表达式的缩进 */
        indent?: string;
        /** 不加 `( ... );` 包装 */
        bare?: boolean;
    }

    const pieces: Piece[] = [];

    for (const script of scripts) {
        if (!script) continue;

        pieces.push({
            srcStart: script.contentStart,
            srcEnd: script.contentEnd,
            raw: script.raw,
            statement: false,
            generated: null
        });
    }

    /*
     * 被 marker 覆盖的表达式不再单独铺 —— `{#for x of list}` 的 `list` 会被
     * `collectExpressions` 单独收一条，而 marker 里已经把 `x of list` 整段
     * 原样输出了，重复铺会变成 `for (const x of list)(list);`。
     */
    const covered = (offset: number): boolean =>
        markers.some((marker) => offset >= marker.start && offset < marker.end);

    for (const expression of expressions) {
        if (covered(expression.contentStart)) continue;

        pieces.push({
            srcStart: expression.contentStart,
            srcEnd: expression.contentEnd,
            raw: expression.raw,
            statement: true,
            generated: null,
            indent: expression.indent,
            bare: expression.bare ?? false
        });
    }

    for (const marker of markers) {
        pieces.push({
            srcStart: marker.start,
            srcEnd: marker.end,
            // `keepSource` 的那段要原样输出并参与映射
            raw: source.slice(marker.start, marker.end),
            statement: false,
            generated: marker.keepSource ? null : marker.text
        });
    }

    // 三类片段在源码里是交错的，按出现顺序排
    pieces.sort((a, b) => a.srcStart - b.srcStart);

    const parts: string[] = [];
    const mappings: Mapping[] = [];

    let cursor = 0;

    const emit = (text: string): void => {
        parts.push(text);
        cursor += text.length;
    };

    for (const piece of pieces) {
        /*
         * 段之间**不加换行**。
         *
         * 加换行会把 `for (const ` 和它后面那段 `song of songs` 拆开（`for (const`\n
         * `song of songs` 里 `const` 后面直接换行，语法就断了）。不加也安全：
         * 语句段自带分号（`(x);`），生成段以 `{` / `}` 结尾，直接接下一段不会
         * 被解析成调用。
         */
        if (piece.generated !== null) {
            // 纯生成代码：不对应任何源码位置，不记映射
            emit(piece.generated);

            continue;
        }

        // 模板里的表达式按所在深度缩进，和结构代码对齐（`bare` 的紧跟属性名，不缩进）
        if (piece.statement && piece.indent && !piece.bare) emit(piece.indent);

        // `bare` 的那批已经是对象字面量的一部分（`{ onclick: 值 }`），不包装
        const wrap = piece.statement && !piece.bare;

        if (wrap) emit('(');

        /*
         * 映射只覆盖**用户写的那段**，不含外面补的括号 / 分号 —— 否则
         * 括号上的诊断会映射到源码里相邻字符上，位置看起来"差一个"。
         */
        const start = cursor;

        emit(piece.raw);

        // 分号必须有：`(...)` 紧跟下一个 `(...)` 时会被解析成**调用**
        if (wrap) emit(');');

        mappings.push({
            virtStart: start,
            virtEnd: start + piece.raw.length,
            srcStart: piece.srcStart,
            srcEnd: piece.srcEnd
        });
    }

    if (tail) {
        emit('\n');

        const start = cursor;

        emit(tail);

        // 末尾声明没有对应的源码位置：挂到源码末尾
        mappings.push({
            virtStart: start,
            virtEnd: cursor,
            srcStart: source.length,
            srcEnd: source.length
        });
    }

    return { text: parts.join(''), mappings };
}

/**
 * TypeScript 内部会把路径规范化成「正斜杠 + 小写盘符」。
 * 我们不照做的话，TS 拿 `d:/a/b.ts` 来要快照，Map 里存的是 `d:\a\b.ts`，查不到，
 * 就会退化成读磁盘，然后报 `Could not find source file`。
 */
function normalize(file: string): string {
    return file.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_match, drive) => `${drive.toLowerCase()}:`);
}

export function virtualName(filename: string): string {
    return normalize(`${filename}.ts`);
}

/**
 * 虚拟文件 -> 真实文件。
 *
 * `import Child from './Child.grain'` 跳定义时，TS 给的目标是 `Child.grain.ts`
 * （我们喂给它的虚拟文件），那个文件在磁盘上并不存在；
 * 偏移跟原文件一一对应，所以去掉 `.ts` 就能直接跳到真正的 `.grain`。
 */
export function realName(file: string): string {
    return file.endsWith('.grain.ts') ? file.slice(0, -'.ts'.length) : file;
}

/** 一处定义：`file` 为 null 表示就在当前文档里（偏移是原 SFC 的） */
export interface Definition {
    file: string | null;
    start: number;
    end: number;
}

/** script 里的一补全候选项 */
export interface CompletionEntry {
    name: string;
    /** `ts.ScriptElementKind` 的字符串值（`class` / `function` / `var` …） */
    kind: string;
    sortText: string;
    /** TS 给的插入文本，可能是 `foo($0)` 这种带占位符的 */
    insertText?: string;
    /**
     * 用来跟输入比对 / 决定替换范围的文本。
     *
     * 名字不代表实际输入时（比如 `a-b` 要写成 `["a-b"]`）TS 会给一个不一样的值；
     * 不给的话 VS Code 拿 label 去比，这类候选就永远匹配不上。
     */
    filterText?: string;
    /** 类型文本，如 `(x: number) => number` */
    detail?: string;
    documentation?: string;
}

/** 补全项的详情：签名和文档 */
export interface CompletionDetail {
    detail?: string;
    documentation?: string;
}

/** 一处语义分类：这个位置上的东西是类名 / 接口 / 参数 … */
export interface SemanticSpan {
    start: number;
    length: number;
    /** 语义 token 类型名（`class` / `interface` / `type` …） */
    type: string;
    /** 语义 token 修饰符 */
    modifiers: string[];
}

/** 跟 providers 里 legend 的顺序一致 */
const TOKEN_NAMES = [
    'class', 'enum', 'interface', 'namespace', 'typeParameter', 'type',
    'parameter', 'variable', 'enumMember', 'property', 'function', 'method'
];

/** 修饰符按位：declaration / static / async / readonly / defaultLibrary / local */
const TOKEN_MODIFIER_NAMES = [
    'declaration', 'static', 'async', 'readonly', 'defaultLibrary', 'local'
];

export interface QuickInfo {
    /** 例如 `let count: number` */
    text: string;
    documentation: string;
}

export interface SemanticProblem {
    start: number;
    end: number;
    message: string;
}

/**
 * TypeScript 语言服务。整个插件共用一个实例，文档更新时刷新对应的虚拟文件。
 *
 * 语言服务本身也是第一次用到才创建——创建它要加载 `lib.es2022.d.ts`，开销不小。
 */
class TypeScriptService {
    private contents = new Map<string, string>();

    /**
     * 额外的 program 根（虚拟文件名）。
     *
     * `contents` 里只有**打开过**的文件；跨文件的「查找引用」需要整个项目都
     * 在 program 里，否则 `store.ts` 上问一句只能得到打开过的那几个 `.grain`。
     *
     * 这里只放**文件名**，内容仍然走 `lazyVirtual` 按需铺 —— 省内存。
     */
    private extraRoots = new Set<string>();

    /**
     * 虚拟文件的位置映射。
     *
     * 只有虚拟文件有 —— 真实 `.ts` 的偏移不需要换算。`toSource()` 查不到就
     * 原样返回，所以真实文件走这条路径也没有额外开销。
     */
    private mappings = new Map<string, Mapping[]>();
    private versions = new Map<string, number>();
    /** 没打开过的 .grain 临时编出来的虚拟文件，按修改时间决定要不要重编 */
    private lazy = new Map<string, { text: string; mtime: number }>();
    private service: TS.LanguageService | null = null;

    constructor() {
        this.contents.set(GRAIN_TYPES, GRAIN_TYPE_SOURCE);
        this.versions.set(GRAIN_TYPES, 1);
    }

    /**
     * 一个 `Foo.grain.ts`（我们给语言服务的虚拟文件名）对应的 SFC 在磁盘上，
     * 但编辑器没打开过它 —— 现场编一份出来。
     *
     * tsconfig 里 `paths` 指向的文件基本都是这种情况，不补就直接
     * "Cannot find module"。
     */
    private lazyVirtual(file: string): string | undefined {
        if (!file.endsWith('.grain.ts') || this.contents.has(file) || !virtualProvider) return undefined;

        const grain = file.slice(0, -'.ts'.length);
        if (!getTs().sys.fileExists(grain)) return undefined;

        const mtime = Math.floor((getTs().sys.getModifiedTime?.(grain)?.getTime() ?? 0) / 1000);
        const cached = this.lazy.get(file);

        if (cached && cached.mtime === mtime) return cached.text;

        const text = virtualProvider(grain);
        if (text === null || text === undefined) return undefined;

        this.lazy.set(file, { text, mtime });

        return text;
    }

    private host(): TS.LanguageServiceHost {
        const ts = getTs();
        const contents = this.contents;
        const versions = this.versions;
        const roots = this.extraRoots;

        return {
            // 末尾那份是 `@graints/runtime` 的全局声明（项目不一定装了这个包）
            getScriptFileNames: () => [
                ...contents.keys(),
                ...roots,
                RUNTIME_DECL_FILE
            ],
            getScriptVersion: (file) => {
                const own = versions.get(file);
                if (own !== undefined) return String(own);

                // 临时编出来的那些：按磁盘上的修改时间当版本号，改了才会重新编
                const mtime = ts.sys.getModifiedTime?.(file.slice(0, -'.ts'.length))?.getTime();

                return mtime ? String(Math.floor(mtime / 1000)) : '1';
            },
            getScriptSnapshot: (file) => {
                if (file === RUNTIME_DECL_FILE) return ts.ScriptSnapshot.fromString(RUNTIME_MODULE_TEXT);

                const content = contents.get(file) ?? this.lazyVirtual(file);

                if (content !== undefined) return ts.ScriptSnapshot.fromString(content);

                // 装了 `@graints/runtime` 就用它自己的声明；没装才用内置那份
                if (ts.sys.fileExists(file)) {
                    return ts.ScriptSnapshot.fromString(ts.sys.readFile(file) ?? '');
                }

                if (isRuntimeFile(file)) {
                    return ts.ScriptSnapshot.fromString(
                        file.endsWith('.json') ? runtimePackageJson() : RUNTIME_TYPES
                    );
                }

                return undefined;
            },
            getCurrentDirectory: () => ts.sys.getCurrentDirectory(),
            getCompilationSettings: () => getOptions(),
            getDefaultLibFileName: (settings) => ts.getDefaultLibFilePath(settings),
            // 装了 `@graints/runtime` 就用它自己的声明，`isRuntimeFile` 那条是没装时的兜底
            fileExists: (file) =>
                contents.has(file) ||
                this.lazyVirtual(file) !== undefined ||
                ts.sys.fileExists(file) ||
                isRuntimeFile(file),
            readFile: (file) =>
                (contents.get(file) ??
                    this.lazyVirtual(file) ??
                    ts.sys.readFile(file) ??
                    (isRuntimeFile(file)
                        ? file.endsWith('.json')
                            ? runtimePackageJson()
                            : RUNTIME_TYPES
                        : null)) ??
                undefined,
            readDirectory: (...args) => ts.sys.readDirectory(...args),
            directoryExists: (dir) => ts.sys.directoryExists(dir),
            getDirectories: (dir) => ts.sys.getDirectories(dir)
        };
    }

    private get(): TS.LanguageService {
        return (this.service ??= getTs().createLanguageService(this.host()));
    }

    /**
     * 解析一个 import 说明符，按当前编译选项来 —— 所以 tsconfig 的 `paths` 也认。
     *
     * 宿主要用我们自己的（认得虚拟文件），否则 `./Foo.grain` 解析不到 `Foo.grain.ts`。
     * 返回的是虚拟文件路径，要真实文件的话用 `realName()` 转一下。
     */
    resolveModule(specifier: string, from: string): string | null {
        const resolved = getTs().resolveModuleName(specifier, from, getOptions(), this.host());

        return resolved.resolvedModule?.resolvedFileName ?? null;
    }

    /** 丢掉已建好的语言服务，下次用到时按新配置重建 */
    reset(): void {
        this.service = null;
        log('language service reset');
    }

    /** script 里的补全，交给 TS 语言服务 */
    completions(file: string, offset: number): CompletionEntry[] {
        const info = this.get().getCompletionsAtPosition(file, this.toVirtual(file, offset), {
            includeCompletionsForModuleExports: true,
            includeCompletionsWithInsertText: true
        });

        log('ts completions', file, offset, '->', info ? `${info.entries.length} entries` : 'undefined');

        if (!info) return [];

        return info.entries.map((entry) => ({
            name: entry.name,
            kind: String(entry.kind),
            sortText: entry.sortText ?? entry.name,
            insertText: entry.insertText,
            filterText: entry.filterText
        }));
    }

    /**
     * `x.` 这种"刚敲下点号"的补全。
     *
     * `getCompletionsAtPosition` 在语法不完整的地方会直接返回 undefined（`Math.` 后面空着时），
     * 所以自己来：拿点号左边的表达式问类型，再把成员枚举出来。
     */
    memberCompletions(file: string, offset: number): CompletionEntry[] {
        const ts = getTs();
        // 先换算到虚拟文件，再往前找那个点号
        const dot = this.toVirtual(file, offset) - 1;

        const program = this.get().getProgram();
        const sourceFile = program?.getSourceFile(file);

        // 无条件先打一条：早退的话，日志里能直接看出"虚拟文件里点号位置不是 ."
        // （多半是虚拟文件比文档旧，偏移对不上）
        log(
            'memberCompletions',
            'dot', dot,
            'char', sourceFile ? JSON.stringify(sourceFile.text[dot] ?? '') : 'no virtual file'
        );

        if (!program || !sourceFile || sourceFile.text[dot] !== '.') return [];

        // 点号左边那个表达式：结束位置正好落在点号上的最内层节点
        let target: TS.Node | undefined;

        const visit = (node: TS.Node): void => {
            if (node.getEnd() === dot && node.getStart(sourceFile) < dot) target = node;
            node.forEachChild(visit);
        };

        visit(sourceFile);

        log('memberCompletions left', target ? `"${target.getText(sourceFile)}"` : 'not found');

        if (!target) return [];

        const checker = program.getTypeChecker();
        const type = checker.getApparentType(checker.getTypeAtLocation(target));
        const properties = type.getProperties();

        // `Symbol.toStringTag` 这类符号属性在 TS 里叫 `__@toStringTag@N`，
        // 拼不出合法成员表达式，不该进候选
        const visible = properties.filter((symbol) => !symbol.getName().startsWith('__'));

        log(
            'memberCompletions type',
            checker.typeToString(type),
            'members',
            visible.length,
            'of',
            properties.length
        );

        return visible.map((symbol, index) => {
            const flags = symbol.getFlags();
            let kind = 'var';

            if (flags & ts.SymbolFlags.Method) kind = 'method';
            else if (flags & ts.SymbolFlags.Function) kind = 'function';
            else if (flags & ts.SymbolFlags.Property) kind = 'property';
            else if (flags & ts.SymbolFlags.Class) kind = 'class';
            else if (flags & ts.SymbolFlags.Interface) kind = 'interface';
            else if (flags & ts.SymbolFlags.Enum) kind = 'enum';
            else if (flags & ts.SymbolFlags.Module) kind = 'module';

            return {
                name: symbol.getName(),
                kind,
                // 排在 TS 给的那些前面
                sortText: `0${String(index).padStart(4, '0')}`,
                filterText: symbol.getName(),
                detail: checker.typeToString(checker.getTypeOfSymbolAtLocation(symbol, target!))
            };
        });
    }

    /** 补全项的签名和文档（VS Code 选中某一项时才来要） */
    completionDetail(file: string, offset: number, name: string): CompletionDetail | null {
        const details = this.get().getCompletionEntryDetails(file, this.toVirtual(file, offset), name, undefined, undefined, undefined, undefined);
        if (!details) return null;

        const detail = details.displayParts?.map((part) => part.text).join('') ?? '';
        const documentation = details.documentation?.map((part) => part.text).join('') ?? '';

        return { detail: detail || undefined, documentation: documentation || undefined };
    }

    /**
     * 语义分类：哪些位置是类名、接口、类型别名、参数 …
     *
     * 虚拟文件和原文件偏移一一对应，所以结果可以直接用。
     * 模板区域在虚拟文件里是空白，拿不到分类 —— 那边交给 TextMate。
     */
    /**
     * 语义分类（高亮 token）。
     *
     * 范围用**虚拟文件**的长度问，结果再按映射表换回源码 —— 虚拟文件不再是
     * 源码的等长镜像，这两步都不能省。
     */
    classifications(file: string): SemanticSpan[] {
        const ts = getTs();
        const service = this.get();
        const key = normalize(file);
        const table = this.mappings.get(key);
        const length = this.contents.get(key)?.length ?? 0;

        const { spans } = service.getEncodedSemanticClassifications(
            key,
            { start: 0, length },
            ts.SemanticClassificationFormat.TwentyTwenty
        );

        const result: SemanticSpan[] = [];

        for (let i = 0; i + 2 < spans.length; i += 3) {
            // 编码是 `type | (modifier << 8)`：高 8 位是类型（从 1 起），低 8 位是修饰符位掩码
            const encoded = spans[i + 2];
            const type = TOKEN_NAMES[(encoded >> 8) - 1];
            if (!type) continue;

            const bits = encoded & 0xff;
            const modifiers = TOKEN_MODIFIER_NAMES.filter((_, index) => bits & (1 << index));

            const virtStart = spans[i];
            const virtEnd = virtStart + spans[i + 1];
            const start = table ? virtToSrc(table, virtStart) : virtStart;
            const end = table ? Math.max(start, virtToSrc(table, virtEnd)) : virtEnd;

            result.push({ start, length: end - start, type, modifiers });
        }

        return result;
    }

    /** 提前把语言服务建好（在编辑 .grain 时后台调用，避免第一次 hover 卡一下） */
    warmup(): void {
        try {
            this.get();
            log('language service ready');
        } catch (error) {
            console.error('[grain] failed to start the language service', error);
        }
    }

    update(file: string, content: string, mappings?: Mapping[]): void {
        const key = normalize(file);
        if (this.contents.get(key) === content) return;

        this.contents.set(key, content);
        this.versions.set(key, (this.versions.get(key) ?? 1) + 1);

        /*
         * 映射表只对「虚拟文件」有意义：真实 `.ts` 不需要换算。
         * 没传就清掉上一次的，免得用了过期的表。
         */
        if (mappings) this.mappings.set(key, mappings);
        else this.mappings.delete(key);
    }

    /** 虚拟文件偏移 → 源码偏移（真实文件原样返回） */
    toSource(file: string, offset: number): number {
        const table = this.mappings.get(normalize(file));

        return table ? virtToSrc(table, offset) : offset;
    }

    /** 源码偏移 → 虚拟文件偏移（真实文件原样返回） */
    toVirtual(file: string, offset: number): number {
        const table = this.mappings.get(normalize(file));

        return table ? srcToVirt(table, offset) : offset;
    }

    /**
     * 把一批「虚拟文件里的位置」换回源码。
     *
     * 所有对外接口（definition / references / rename / semanticProblems）都走
     * 这一步 —— 调用方拿到的一律是**源码偏移**，不需要知道映射存在。
     */
    private spansToSource<T extends { start: number; end: number }>(
        file: string,
        list: T[]
    ): T[] {
        const table = this.mappings.get(normalize(file));

        if (!table) return list;

        return list.map((entry) => {
            const start = virtToSrc(table, entry.start);

            return { ...entry, start, end: Math.max(start, virtToSrc(table, entry.end)) };
        });
    }

    remove(file: string): void {
        const key = normalize(file);

        this.contents.delete(key);
        this.versions.delete(key);
        this.mappings.delete(key);
    }

    quickInfo(file: string, offset: number): QuickInfo | null {
        const key = normalize(file);
        const info = this.get().getQuickInfoAtPosition(key, this.toVirtual(file, offset));
        log('quickInfo', key, offset, '->', info ? 'hit' : 'miss');

        if (!info) return null;

        return {
            text: (info.displayParts ?? []).map((part) => part.text).join(''),
            documentation: (info.documentation ?? []).map((part) => part.text).join('')
        };
    }

    /**
     * 跳转定义。
     *
     * 虚拟文件里既有 script，也有模板表达式、if / for 条件，所以参数、局部变量、
     * `HTMLElement` 这类库里的类型，TS 都能自己找到（库里的会给出别的文件的区间）。
     */
    definition(file: string, offset: number): Array<{ file: string | null; start: number; end: number }> {
        const key = normalize(file);
        const found =
            this.get().getDefinitionAtPosition(key, this.toVirtual(file, offset)) ?? [];

        return found.map((entry) => {
            const target = normalize(entry.fileName);
            /*
             * 位置要按**目标文件**的映射表换算 —— 跳到别的 `.grain` 时，
             * 那是另一张表。
             */
            const table = this.mappings.get(target);
            const start = table ? virtToSrc(table, entry.textSpan.start) : entry.textSpan.start;
            const end = table
                ? Math.max(
                      start,
                      virtToSrc(table, entry.textSpan.start + entry.textSpan.length)
                  )
                : entry.textSpan.start + entry.textSpan.length;

            return {
                // 跳到别的 .grain 时给真实文件，不是它那份虚拟文件
                file: target === key ? null : realName(target),
                start,
                end
            };
        });
    }

    /**
     * 重命名的所有位置。
     *
     * 注意结果里可能包含我们补在虚拟文件末尾的声明（`declare let x`），
     * 那个偏移超出源码长度，由 analysis 那边过滤掉。
     */
    renameLocations(file: string, offset: number): Array<{ start: number; end: number }> {
        const key = normalize(file);
        const found = this.get().findRenameLocations(
            key,
            this.toVirtual(file, offset),
            false,
            false,
            { providePrefixAndSuffixTextForRename: false }
        );

        return this.spansToSource(
            file,
            (found ?? [])
                .filter((location) => normalize(location.fileName) === key)
                .map((location) => ({
                    start: location.textSpan.start,
                    end: location.textSpan.start + location.textSpan.length
                }))
        );
    }

    /**
     * 找引用（TS 会把声明本身也算一条）。
     *
     * 虚拟文件里除了 script，还有模板里的表达式（`{x}`、`onclick={...}`、`bind:value={...}`）
     * 和 if / for 的条件，所以一处问下去全都能找到。偏移跟原文件一一对应，不用换算。
     */
    references(file: string, offset: number): Array<{ start: number; end: number }> {
        const key = normalize(file);
        const found = this.get().getReferencesAtPosition(key, this.toVirtual(file, offset)) ?? [];

        return this.spansToSource(
            file,
            found
                .filter((reference) => normalize(reference.fileName) === key)
                .map((reference) => ({
                    start: reference.textSpan.start,
                    end: reference.textSpan.start + reference.textSpan.length
                }))
        );
    }

    /**
     * 跨文件引用（**不过滤**）。
     *
     * `references()` 只留同一文件 —— 那是给 `.grain` 内部找引用 / 重命名用的。
     * 这里要的是"从 `store.ts` 出发，把整个项目里用到它的地方都捞出来"，
     * 所以保留所有文件。
     *
     * 返回的 `file` 可能是 `.grain` 的**虚拟文件**（`Foo.grain.ts`），调用方用
     * `realName()` 转回真实路径，再用虚拟文件的偏移直接定位 `.grain` —— 两者
     * 一一对应，不用换算。
     */
    crossFileReferences(
        file: string,
        offset: number
    ): Array<{ file: string; start: number; end: number }> {
        const key = normalize(file);
        const found = this.get().getReferencesAtPosition(key, offset) ?? [];

        return found.map((reference) => ({
            file: normalize(reference.fileName),
            start: reference.textSpan.start,
            end: reference.textSpan.start + reference.textSpan.length
        }));
    }

    /**
     * 把一批 `.grain` 登记成 program 根。
     *
     * 内容**不预先铺开**（`lazyVirtual` 按需生成），只登记虚拟文件名 —— 省内存。
     * 会重建语言服务，所以只在第一次需要跨文件引用时调一次。
     *
     * @returns 是否真的加了新的（false = 之前就全在了，没重建）
     */
    addRoots(realFiles: string[]): boolean {
        let added = false;

        for (const file of realFiles) {
            const key = virtualName(file);

            if (this.extraRoots.has(key)) continue;

            this.extraRoots.add(key);
            added = true;
        }

        if (added) this.reset();

        return added;
    }

    semanticProblems(file: string): SemanticProblem[] {
        const ts = getTs();
        const key = normalize(file);

        const problems = this.spansToSource(
            file,
            this.get()
                .getSemanticDiagnostics(key)
                .filter((diagnostic) => normalize(diagnostic.file?.fileName ?? '') === key)
                .map((diagnostic) => {
                    const start = diagnostic.start ?? 0;
                    const message = ts.flattenDiagnosticMessageText(
                        diagnostic.messageText,
                        '\n'
                    );

                    return { start, end: start + (diagnostic.length ?? 1), message };
                })
        );

        log('semantic', file, '->', problems.length, 'problems');

        return problems;
    }
}

export const typescriptService = new TypeScriptService();
