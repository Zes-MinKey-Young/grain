import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { preprocessCSS, type Plugin, type ResolvedConfig } from 'vite';

import {
    compile,
    ensureShadowDir,
    generateShadow,
    nearestTsconfig,
    packageRootOf,
    parse,
    readPaths,
    resolveAlias,
    shadowPathFor,
    type CompileOptions,
    type CompileResult,
    type PathConfig,
    type Root
} from '../compiler/index.ts';

/**
 * 组件里的 `<style>` 通过虚拟模块交给 Vite 的 CSS 管线：
 * 编译产物会 `import "<file>?grain-style.css"`，由 `load` 钩子返回 CSS 文本。
 */
const STYLE_QUERY = 'grain-style.css';

/** `App.grain?grain-ast` -> 解析结果，用来在页面上查看 AST */
const AST_QUERY = 'grain-ast';

/**
 * 插件自己的产物文件。
 *
 * Vite 只在启动时加载一次插件，之后改 `dist` 它不知道（它仅监听配置文件的依赖，
 * 而且排除 `node_modules`，我们正是从那儿拿插件）。所以 dev 下盯着这两个文件，
 * 一变就重启 —— 改完编译器不用再手动重启 `tauri dev`。
 */
const PLUGIN_DIST = dirname(realpathSync(fileURLToPath(import.meta.url)));
const SELF_DIST = [resolve(PLUGIN_DIST, 'index.js'), resolve(PLUGIN_DIST, '..', 'compiler', 'index.js')];

/**
 * `App.grain?grain-source` -> 组件原始源码，**用 `text/html` 回**。
 *
 * sourcemap 的 `sources` 指这儿：DevTools 按响应的 MIME 选高亮模式，`.grain` 这种
 * 未知扩展名会被当成纯文本（没有高亮、还按 JS 解析出一堆红线）。
 */
const SOURCE_QUERY = 'grain-source';

/** 组件里的那个 `<style ...>` 块 */
const STYLE_BLOCK = /<style\b([^>]*)>([\s\S]*?)<\/style>/;

/** `<style lang="less">` 里的 `lang` */
const LANG_ATTRIBUTE = /\blang\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'>]+))/i;

/** `<style>` 里的 `@import "x.css";` */
const REGEX_IMPORT = /@import\s+(?:url\(\s*)?["']([^"')]+)["']\s*\)?\s*;/;

/**
 * 把 `@import "x.css"` 换成文件内容。
 *
 * **为什么必须内联**：grain 的 scoping 只处理 `<style>` 里的**规则**，`@import`
 * 是 at-rule，被整条跳过。于是 `formPage.css` 里的
 *
 *     main { padding-top: 5em; }
 *
 * 这种裸选择器进不了 scope，一加载就全局生效 —— SPA 路由切走之后样式表还留在
 * `<head>` 里，别的页面的 `<main>` 就白吃一个 5em（表现为「多出来一个 padding」）。
 *
 * 内联进来之后它就是普通规则，会被 scope 成 `main.grain-xxx`，只作用于自己。
 *
 * 只处理相对 / 绝对路径；裸包名（`@import "normalize.css"`）留给 Vite 自己解析。
 *
 * @returns 内联后的 CSS；没有 `@import` 时返回 null
 */
const inlineImports = (css: string, fromDir: string, deps: string[]): string | null => {
    let current = css;
    let changed = false;

    // 嵌套 import 也展开；深度兜底防循环
    for (let depth = 0; depth < 8; depth += 1) {
        const match = REGEX_IMPORT.exec(current);

        if (!match) break;

        const specifier = match[1];

        // 裸包名交给 Vite
        if (!specifier.startsWith('.') && !specifier.startsWith('/')) break;

        const target = resolve(fromDir, specifier);

        let content: string;

        try {
            content = readFileSync(target, 'utf8');
        } catch {
            break;
        }

        deps.push(target);
        current = current.replace(match[0], content);
        changed = true;
    }

    return changed ? current : null;
};

/**
 * `grain:routes` -> 路由表。
 *
 * 目录即路由：`src/routes` 下每个 **`+page.grain`** 是一个页面，跟 SvelteKit 一个路子。
 *
 * ```
 * src/routes/+page.grain                ->  /
 * src/routes/about/+page.grain          ->  /about
 * src/routes/posts/[id]/+page.grain     ->  /posts/:id
 * src/routes/posts/[...all]/+page.grain ->  兜底（其余都归它）
 * ```
 *
 * 认 `+page.grain` 而不是"任意 .grain"：目录里还可能放共用的子组件，那样它们会被误
 * 当成路由。布局（`+layout.grain`）**没有** —— 外壳自己写一个组件。
 *
 * 页面是懒加载的（`() => import(...)`），构建时 Vite 会自动切块。
 */
const ROUTES_ID = 'grain:routes';

/**
 * `resolveId` 交出去的 id。
 *
 * 加 `\0` 前缀是 Vite 对虚拟模块的约定：dev 下如果不加，vite 会拿 `grain:routes`
 * 当普通 URL 去匹配，匹配不上就落到 SPA fallback —— 于是 `/grain:routes` 返回的是
 * index.html，路由表是空的（build 下 rollup 直接用返回值，所以那边看不出来）。
 */
const RESOLVED_ROUTES_ID = `\0${ROUTES_ID}`;

/** `src/routes` 的默认位置（相对项目根） */
const ROUTES_DIR = 'src/routes';

/**
 * 页面文件名。目录里其它 `.grain`（共用的子组件之类）不当路由。
 */
const PAGE_FILE = '+page.grain';

/**
 * 把文件路径翻译成路由模式。
 *
 * `+page.grain` 前面那段目录就是路径：`posts/[id]/+page.grain` -> `/posts/:id`。
 * `[id]` -> `:id`，`[...all]` -> `:all*`（剩下的都归它，排序时压到最后）。
 */
function routePattern(root: string, file: string): string {
    const relative = file.slice(root.length).replace(/\\/g, '/').replace(/^\/+/, '');

    // 去掉文件名，剩下的目录层级就是路径
    const directory = relative.slice(0, relative.length - PAGE_FILE.length).replace(/\/+$/, '');
    const segments = directory === '' ? [] : directory.split('/');

    const mapped = segments.map((segment) => {
        if (!segment.startsWith('[') || !segment.endsWith(']')) return segment;

        const name = segment.slice(1, -1).replace(/^\.\.\./, '');

        return segment.startsWith('[...') ? `:${name}*` : `:${name}`;
    });

    return `/${mapped.join('/')}`;
}

/** 目录扫一遍，生成 `grain:routes` 的模块代码 */
function routesModule(root: string): string {
    const dir = resolve(root, ROUTES_DIR);

    let files: string[] = [];

    try {
        files = readdirSync(dir, { recursive: true, encoding: 'utf8' })
            // Windows 上 recursive readdir 给的是 `\` 分隔，先归一化再比
            .map((name) => name.replace(/\\/g, '/'))
            .filter((name) => name === PAGE_FILE || name.endsWith(`/${PAGE_FILE}`))
            .sort();
    } catch {
        // 没有 src/routes 这个目录：给个空表，别让构建挂掉
        return 'export default [];';
    }

    const routes = files.map((name) => {
        const file = resolve(dir, name);
        const pattern = routePattern(dir, file);

        // 兜底段（`[...all]`）放最后，其余按路径排
        return { pattern, file, catchAll: pattern.includes(':*') };
    });

    routes.sort((a, b) => {
        if (a.catchAll !== b.catchAll) return a.catchAll ? 1 : -1;

        return a.pattern.localeCompare(b.pattern);
    });

    const lines = routes.map(
        ({ pattern, file }) =>
            `  { path: ${JSON.stringify(pattern)}, page: () => import(${JSON.stringify(file)}) },`
    );

    return `export default [\n${lines.join('\n')}\n];\n`;
}

/** AST 里有 loc / range 之外的引用关系，序列化时截断一下避免炸掉 */
function toJson(root: Root): string {
    const seen = new WeakSet<object>();

    return JSON.stringify(
        root,
        (_key, value) => {
            if (typeof value === 'object' && value !== null) {
                if (seen.has(value)) return '[Circular]';
                seen.add(value);
            }

            return value;
        },
        2
    );
}

/**
 * 组件级 HMR。
 *
 * 优先换掉这个组件自己的实例（`hotReplace`）—— 只重建它那一段 DOM，
 * 父组件、兄弟节点和父组件的状态都留着。
 *
 * 换不掉、但自己是页面根组件（有 `mount.target`）时，清空挂载点重新挂。
 *
 * **两者都不成立就什么都不做**。这里以前是 `invalidate()`，那会把更新冒泡给
 * 所有 importers：改一个深层组件，父组件、祖父组件全被刷一遍（dev 日志里
 * "hmr update" 一次列出十几个文件就是这个），每个都 `replaceChildren` 重建，
 * 于是 `#cover` 那种 `initialized ? 'none' : ''` 的 LOADING 遮罩层叠了好几层。
 *
 * 没有活着的实例，说明页面上现在就没有它 —— 下次挂载自然会用新模块，
 * 不需要惊动任何人。
 */
const hmrSnippet = (runtime: string) => `
import { hotReplace as __grain_hotReplace, disposeOrphans as __grain_disposeOrphans } from ${JSON.stringify(runtime)};

if (import.meta.hot) {
  import.meta.hot.accept((mod) => {
    if (!mod) return;

    // ① 换掉这个组件活着的实例
    if (mod.create && __grain_hotReplace(create, mod.create) > 0) return;

    // ② 没有实例、但它是页面根：清空挂载点重新挂
    const target = mount.target;
    if (target && mod.default) {
      // 重建前先摘掉整棵旧子树，否则 components 表里会一直留着它们
      __grain_disposeOrphans();

      target.replaceChildren();
      mod.default(target);
    }

    // ③ 其余情况（子组件当前没挂载）什么都不做
  });
}
`;

/** 多页模式生成的那个入口脚本 */
const PAGE_ENTRY_FILE = '__grain-page.ts';

export interface PagesOptions {
    /** HTML 模板（相对项目根），默认 `app.html` */
    template?: string;
    /** 挂载点选择器，默认 `#app` */
    mount?: string;
}

export interface GrainPluginOptions {
    /** 需要处理的文件后缀，默认 `['.grain']` */
    extensions?: string[];
    /** 透传给编译器的选项（比如 `runtimeModule`） */
    compiler?: CompileOptions;
    /**
     * 多页（MPA）模式：每条**静态**路由生成一个真实的 HTML 入口
     *
     * 默认是 SPA（一个 `index.html` + `grain:routes` + 前端路由）。开了这个就不一样了：
     * `src/routes/record/+page.grain` 会变成 `<root>/record/index.html`，
     * 每张页面自带入口脚本、自己 mount 自己，**不再经过路由**。
     *
     * ```
     * src/routes/+page.grain          ->  index.html
     * src/routes/record/+page.grain   ->  record/index.html
     * ```
     *
     * 好处是静态托管（GitHub Pages 之类）不需要「404 回退到 index.html」那套把戏，
     * 每条路由都是真文件、状态码都是 200，刷新和分享链接直接可用。
     *
     * 代价：页面之间是真跳转（整页刷新），站内不再有前端路由。动态段（`[id]`）
     * 没法预渲染，会被跳过并给出提示。
     *
     * 模板默认读项目根的 `app.html`（和 SvelteKit 一个名字），里面的 module 脚本会被
     * 换成该路由的入口。
     *
     * 注意：页面地址会多一层（`/record/`），`public/` 里的东西不能再写 `./x.png` ——
     * 那会解析成 `/record/x.png`。一律用 `import.meta.env.BASE_URL + 'x.png'`。
     */
    pages?: boolean | PagesOptions;
}

/**
 * 扫出所有能预渲染的静态路由
 *
 * 动态段（`[id]`）和兜底段（`[...all]`）没参数没法生成，跳过。
 */
export function staticPages(root: string): { pattern: string; file: string }[] {
    const dir = resolve(root, ROUTES_DIR);

    let names: string[] = [];

    try {
        names = readdirSync(dir, { recursive: true, encoding: 'utf8' })
            .map((name) => name.replace(/\\/g, '/'))
            .filter((name) => name === PAGE_FILE || name.endsWith(`/${PAGE_FILE}`))
            .sort();
    } catch {
        return [];
    }

    return names
        .map((name) => {
            const file = resolve(dir, name);

            return { pattern: routePattern(dir, file), file };
        })
        .filter(({ pattern }) => {
            if (!pattern.includes(':')) return true;

            console.warn(`[grain] 多页模式跳过动态路由 ${pattern}（没有参数，生成不出来）`);

            return false;
        });
}

/** 每个页面自己的入口脚本：把那个 `+page.grain` 挂上去，不经过路由 */
function pageEntrySource(file: string, mount: string): string {
    return `// 由 @graints/vite-plugin 生成，别手改
import mount from ${JSON.stringify(file.replace(/\\/g, '/'))};

const target = document.querySelector(${JSON.stringify(mount)}) as HTMLElement | null;

if (target) mount(target);
`;
}

/** 模板里挖掉原来的 module 脚本，换成这一页的入口 */
export function pageHtml(template: string, entry: string): string {
    const script = `<script type="module" src="${entry}"></script>`;
    const stripped = template.replace(/[ \t]*<script[^>]*type=["']module["'][^>]*>\s*<\/script>\s*/gi, '');

    return /<\/body>/i.test(stripped)
        ? stripped.replace(/<\/body>/i, `        ${script}\n    </body>`)
        : `${stripped}\n${script}\n`;
}

/**
 * 生成多页入口，返回给 rollup 的 `input`
 *
 * 产物直接写在项目里（`index.html`、`record/index.html`），所以 vite 的 dev / preview
 * 都能按「目录里有 index.html」这条规则直接命中，不用额外写中间件。
 */
export function writePages(root: string, options: PagesOptions, explicit = true): Record<string, string> {
    const templatePath = resolve(root, options.template ?? 'app.html');
    const mount = options.mount ?? '#app';

    let template: string;

    try {
        template = readFileSync(templatePath, 'utf8');
    } catch {
        if (explicit) throw new Error(`[grain] 找不到多页模板 ${templatePath}`);

        throw new Error(
            '[grain] 多页模式需要一个 HTML 模板：把原来的 index.html 改名成 app.html '
            + '（里面的 module 脚本会被各页面的入口替换）'
        );
    }

    const entries: Record<string, string> = {};

    for (const { pattern, file } of staticPages(root)) {
        const segments = pattern === '/' ? [] : pattern.slice(1).split('/');
        const htmlPath = resolve(root, ...segments, 'index.html');

        if (htmlPath === templatePath) {
            throw new Error(
                `[grain] 模板不能是被覆盖的那个文件（${templatePath}）：`
                + '把 index.html 改名成 app.html 再开多页模式'
            );
        }

        const entryPath = resolve(root, ...segments, PAGE_ENTRY_FILE);
        // 必须用**根相对**地址：dev 下 `/record`（不带尾斜杠）会被 vite 回退到
        // `record/index.html`，但浏览器地址仍是 `/record`，`./__grain-page.ts`
        // 会解析成根目录那个 —— 页面就挂错了
        const entryUrl = `/${[...segments, PAGE_ENTRY_FILE].join('/')}`;

        mkdirSync(dirname(htmlPath), { recursive: true });
        writeFileSync(entryPath, pageEntrySource(file, mount), 'utf8');
        writeFileSync(htmlPath, pageHtml(template, entryUrl), 'utf8');

        entries[segments.length === 0 ? 'index' : segments.join('/')] = htmlPath;
    }

    return entries;
}

export default function grain(options: GrainPluginOptions = {}): Plugin {
    const extensions = options.extensions ?? ['.grain'];
    const compilerOptions = options.compiler ?? {};
    const runtime = compilerOptions.runtimeModule ?? '@graints/runtime';

    // transform（JS）和 load（CSS）会各编译一次同一个文件，按内容缓存掉
    const cache = new Map<string, CompileResult>();
    let isDev = false;
    /** 已经在 configResolved 里拿到的配置（`preprocessCSS` 要它） */
    let resolvedConfig: ResolvedConfig | null = null;
    /** `<style lang="less">` 预处理时引入的文件（`@import` 的），HMR 要盯着 */
    const styleDeps = new Map<string, string[]>();
    /** tsconfig 的 `paths`；Vite 自己那套认不了 `.grain`，这里补上 */
    let paths: PathConfig | null = null;
    /** 项目根：`grain:routes` 要扫它下面的 `src/routes` */
    let projectRoot: string | null = null;

    const isGrain = (file: string) => extensions.some((extension) => file.endsWith(extension));

    /**
     * dev 下 Vite 会往 id 上加 `?import`、`&import` 之类，虚拟模块 query 不一定在第一段
     * （实际见过 `App.grain?import&grain-ast`），所以按段拆开判断
     */
    const splitId = (id: string): { file: string; queries: string[] } => {
        const [file, rawQuery] = id.split('?');

        return { file, queries: rawQuery ? rawQuery.split('&') : [] };
    };

    /**
     * `<style lang="less">` / `lang="scss"`：交给 Vite 自己的 CSS 预处理管线，
     * 拿到普通 CSS 之后再把 `lang` 去掉 —— 后面照常按组件样式做 scope。
     *
     * 之所以在这儿做而不是编译器里：编译器要同步、也不该背 less/sass 的依赖；
     * 而 Vite 已经知道项目装了哪个预处理器、`@import` 的别名该怎么解析。
     *
     * @returns 改写后的源码 + 预处理器引入的文件；没有 `lang` 时返回 null
     */
    const preprocessStyle = async (
        code: string,
        file: string
    ): Promise<{ code: string; deps: string[] } | null> => {
        const block = STYLE_BLOCK.exec(code);
        if (!block) return null;

        const attributes = block[1] ?? '';
        const lang = LANG_ATTRIBUTE.exec(attributes);
        const name = lang?.[1] ?? lang?.[2] ?? lang?.[3];

        let css = block[2] ?? '';
        let nextAttributes = attributes;
        const deps: string[] = [];

        // ① `lang="less"` / `lang="scss"`：先过 Vite 的预处理器；`lang="css"` 本来就是 CSS
        if (name && name !== 'css') {
            if (!resolvedConfig) return null;

            // 拿扩展名告诉 Vite 用哪个预处理器（它在 id 上看后缀，不看 query）
            const result = await preprocessCSS(css, `${file}.${name}`, resolvedConfig);

            css = result.code;
            deps.push(...(result.deps ?? []));
            nextAttributes = attributes.replace(LANG_ATTRIBUTE, '');
        }

        // ② `@import "x.css"`：内联进来，让它跟着组件一起被 scope
        const inlined = inlineImports(css, dirname(file), deps);

        if (inlined !== null) css = inlined;
        // 两件事都没做，源码原样返回
        else if (nextAttributes === attributes) return null;

        return {
            code: code.replace(block[0], `<style${nextAttributes}>${css}</style>`),
            deps
        };
    };

    /**
     * 已经报过的（`文件 + 消息`）—— dev 下每次 HMR 都会重新编译同一个文件，
     * 不去重的话控制台会被同一条刷满。
     */
    const reported = new Set<string>();

    /** 偏移 -> 行列（1 起算），用于把提示定位到源码 */
    const locate = (code: string, offset: number): string => {
        let line = 1;
        let column = 1;

        for (let i = 0; i < offset && i < code.length; i += 1) {
            if (code[i] === '\n') {
                line += 1;
                column = 1;
            } else {
                column += 1;
            }
        }

        return `${line}:${column}`;
    };

    /**
     * 编译提示：产物照样能跑，但必须让人看见。
     *
     * `CompileResult` 里一直有 `warnings`（借用规则、props 形状检查），
     * 这里之前只是把它存进缓存就完事了 —— 等于白报。
     */
    const reportWarnings = (
        file: string,
        code: string,
        warnings: CompileResult['warnings']
    ): void => {
        for (const warning of warnings) {
            const key = `${file}\n${warning.message}`;

            if (reported.has(key)) continue;

            reported.add(key);
            console.warn(`[grain] ${file}:${locate(code, warning.start)} ${warning.message}`);
        }
    };

    /** 编译错误（`$borrow` 契约那些）：产物生成了，但构建那边该失败 */
    const reportErrors = (
        file: string,
        code: string,
        errors: CompileResult['errors']
    ): void => {
        for (const error of errors) {
            const key = `${file}\n${error.message}`;

            if (reported.has(key)) continue;

            reported.add(key);
            console.error(`[grain] ${file}:${locate(code, error.start)} ${error.message}`);
        }
    };

    /**
     * 已经写过的影子内容 —— HMR 每帧都会重编同一个文件，内容没变就别碰磁盘。
     */
    const shadowWritten = new Map<string, string>();

    /**
     * 给 `tsc` / `eslint` / IDE 写一份影子 `.ts`（只含 `<script>`，行号对齐）。
     *
     * 失败不影响编译：影子是**辅助**，它的作用是让外部工具也能管 `.grain`，
     * 写不出来最多是少一层检查，不该让 dev server 挂掉。
     */
    const writeShadow = (file: string, code: string): void => {
        try {
            const shadow = generateShadow(code, { filename: file });

            if (shadow === null) return;
            if (shadowWritten.get(file) === shadow) return;

            shadowWritten.set(file, shadow);

            const target = shadowPathFor(file);

            // 顺带放好占位的 `tsconfig.json`，别让 VS Code 向上找到别的项目
            ensureShadowDir(packageRootOf(file));
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, shadow, 'utf8');
        } catch {
            // 忽略
        }
    };

    const compileFile = async (file: string, code: string): Promise<CompileResult> => {
        const key = `${file}\n${code}`;
        const cached = cache.get(key);
        if (cached) return cached;

        const preprocessed = await preprocessStyle(code, file);

        if (preprocessed) styleDeps.set(file, preprocessed.deps);

        // dev 下编译器会往刷新函数埋循环检测点
        const result = compile(preprocessed?.code ?? code, { ...compilerOptions, filename: file, dev: isDev });
        cache.set(key, result);

        reportWarnings(file, code, result.warnings);
        reportErrors(file, code, result.errors);

        // dev 下顺手写影子 `.ts`：给 tsc / eslint / IDE 接管
        if (isDev) writeShadow(file, code);

        return result;
    };

    return {
        name: 'grain',
        enforce: 'pre',

        // Vite 认 tsconfig 的 `paths`，但默认是关的（resolve.tsconfigPaths）。
        // 项目里 alias 很常用，这里替用户打开；自己设过就听他的
        config(config) {
            /*
             * 文件写入不是原子的：编辑器 / agent 保存时先 truncate 再写入。
             * Vite 的文件监听可能在中途触发并读到空内容，接着把空编译结果缓存住，
             * 之后 F5 一直 304 都是空的。
             *
             * `awaitWriteFinish` 让 watcher 等文件大小稳定后再发 change 事件，
             * 从源头避开「写到一半被读走」；用户自己配过就不覆盖。
             */
            const existingWatch =
                config.server?.watch && !Array.isArray(config.server.watch)
                    ? config.server.watch
                    : {};
            const watch = {
                ...existingWatch,
                ...(existingWatch.awaitWriteFinish
                    ? {}
                    : {
                          awaitWriteFinish: {
                              stabilityThreshold: 120,
                              pollInterval: 30
                          }
                      })
            };

            const base = {
                resolve: {
                    ...config.resolve,
                    tsconfigPaths: config.resolve?.tsconfigPaths ?? true
                },
                server: {
                    watch
                }
            };

            if (!options.pages) return base;

            // 多页：按路由生成入口，并接管 rollup 的 input
            const root = resolve(config.root ?? process.cwd());
            const input = writePages(
                root,
                options.pages === true ? {} : options.pages,
                options.pages !== true
            );

            return {
                ...base,
                build: {
                    ...config.build,
                    rollupOptions: {
                        ...config.build?.rollupOptions,
                        input
                    }
                }
            };
        },

        configResolved(config) {
            isDev = config.command === 'serve';
            resolvedConfig = config;

            projectRoot = config.root;

            const tsconfig = nearestTsconfig(config.root);

            paths = tsconfig ? readPaths(tsconfig) : null;
        },

        /**
         * 多页模式下把 `/record` 重定向到 `/record/`
         *
         * 目录页的 HTML 里入口是根相对地址，但浏览器地址停在 `/record` 时
         * 相对解析会跑偏；而且 vite 的目录回退在这种情况下会吐根目录的
         * `index.html`，页面就挂错了。静态托管（GitHub Pages）本来也是这么做的。
         */
        configureServer(server) {
            // 插件是 Vite 启动时加载一次的，之后改 dist 它不知道。
            // 盯着自己那两个产物文件，变了就重启 dev server ——
            // 否则每次改编译器都得手动重启（Vite 只监听配置文件的依赖，且排除 node_modules）
            server.watcher.add(SELF_DIST);

            server.watcher.on('change', (file: string) => {
                if (!SELF_DIST.includes(file)) return;

                server.config.logger.info(`[grain] 编译器产物变了，重启 dev server (${file})`);
                void server.restart();
            });

            const devRoot = server.config.root;

            // DevTools 里点开 sourcemap 指向的 `.grain` 时，浏览器会来取这个地址。
            // 用 `text/html` 回它 —— 组件本来就是"HTML 外壳 + script/style"，
            // Chrome 按 MIME 选高亮模式；`text/plain` 的话整片没有语法高亮、还会
            // 被当成 JS 解析出一堆红色波浪线
            server.middlewares.use((req, res, next) => {
                const url = req.url ?? '';
                const at = url.indexOf(`?${SOURCE_QUERY}`);

                if (at === -1) return next();

                const path = decodeURIComponent(url.slice(0, at));
                const file = path.startsWith('/@fs/')
                    ? path.slice('/@fs/'.length)
                    : resolve(devRoot, path.replace(/^\//, ''));

                if (!isGrain(file) || !existsSync(file)) return next();

                res.setHeader('Content-Type', 'text/html; charset=utf-8');
                res.setHeader('Cache-Control', 'no-cache');
                res.end(readFileSync(file, 'utf8'));
            });

            if (!options.pages) return;

            const root = server.config.root;
            const base = server.config.base;

            server.middlewares.use((req, res, next) => {
                const raw = (req.url ?? '').split('?')[0];

                if (!raw.startsWith(base) || raw.endsWith('/') || extname(raw)) return next();
                if (!existsSync(resolve(root, raw.slice(base.length), 'index.html'))) return next();

                res.statusCode = 302;
                res.setHeader('Location', `${raw}/`);
                res.end();
            });
        },

        /** `vite preview` 也要一样的重定向，不然本地看预览会挂错页 */
        configurePreviewServer(server) {
            if (!options.pages) return;

            const base = server.config.base;

            server.middlewares.use((req, res, next) => {
                const raw = (req.url ?? '').split('?')[0];

                if (!raw.startsWith(base) || raw.endsWith('/') || extname(raw)) return next();
                if (!existsSync(resolve(server.config.build.outDir, raw.slice(base.length), 'index.html'))) {
                    return next();
                }

                res.statusCode = 301;
                res.setHeader('Location', `${raw}/`);
                res.end();
            });
        },

        // 虚拟模块
        async load(id) {
            // `grain:routes` -> 目录即路由的表（项目根在 configResolved 时就定下来了）
            if (id === RESOLVED_ROUTES_ID) return routesModule(projectRoot ?? process.cwd());

            const { file, queries } = splitId(id);
            if (!isGrain(file)) return null;

            if (queries.includes(STYLE_QUERY)) {
                // `<file>?grain-style.css` -> 组件样式（交给 Vite 当普通 CSS 处理）
                const result = await compileFile(file, readFileSync(file, 'utf8'));

                for (const dep of styleDeps.get(file) ?? []) this.addWatchFile(dep);

                return result.css;
            }

            if (queries.includes(AST_QUERY)) {
                // `<file>?grain-ast` -> 解析结果
                return `export default ${toJson(parse(readFileSync(file, 'utf8'), { filename: file }))};`;
            }

            return null;
        },

        resolveId(id, importer) {
            // 虚拟模块：不要 Vite 去文件系统里找。交出去的是带 `\0` 的那个 id ——
            // dev 下浏览器最终请求的是改写后的地址，不这么做 import 会原样留着
            // `grain:routes`，请求它只会吃到 SPA fallback 的 index.html
            if (id === ROUTES_ID) return RESOLVED_ROUTES_ID;

            const { file, queries } = splitId(id);

            // 虚拟模块不需要 Vite 去文件系统里找
            if (queries.includes(AST_QUERY) && isGrain(file)) {
                return importer && id.startsWith('.')
                    ? `${resolve(dirname(importer), file)}?${AST_QUERY}`
                    : id;
            }

            // tsconfig 的 `paths`：`@/Foo.grain` 这种，Vite 的内置支持到不了未知扩展名
            return resolveAlias(id, paths);
        },

        // `<file>.grain` -> JS 模块。
        // dev 下 Vite 会给非 JS 后缀的 import 加上 `?import` 之类的 query，所以只排掉自己的虚拟模块
        async transform(code, id) {
            const { file, queries } = splitId(id);

            if (
                queries.includes(STYLE_QUERY) ||
                queries.includes(AST_QUERY) ||
                queries.includes(SOURCE_QUERY) ||
                !isGrain(file)
            ) {
                return null;
            }

            let source = code;

            if (isDev && source.trim() === '') {
                /*
                 * 第二层兜底：即使 watcher 还是撞上了写入中途，也绝不把空源码
                 * 编译成“空组件”塞进模块图缓存。
                 *
                 * 先直接从磁盘重读并稍等重试；如果文件确实还空着就抛错，
                 * 页面会显示错误而不是静默空白，等文件写完后下一次请求恢复。
                 */
                for (let attempt = 0; attempt < 2; attempt += 1) {
                    try {
                        source = readFileSync(file, 'utf8');
                    } catch {
                        source = '';
                    }

                    if (source.trim() !== '') break;

                    await new Promise((resolve) => setTimeout(resolve, 50));
                }

                if (source.trim() === '') {
                    throw new Error(
                        `[grain] ${file} 内容为空：文件可能还在写入中，写完后刷新页面即可`
                    );
                }
            }

            const { js, css, scopeId, map } = await compileFile(file, source);

            /*
             * 样式**内联进 JS**，不再 `import "?grain-style.css"` 交给 Vite 提取。
             *
             * 之前每个页面/组件会多一个 `_page-xxxx.css`，由 Vite 的 preload
             * 动态插 `<link>`。问题在于 Vite 那套有个全局 `seen` 缓存：节点被
             * `remove()` 之后它仍认为"已加载"，不会重新插 —— 路由切走再切回来
             * 就丢样式，所以**卸载根本没法做**。
             *
             * 改成注入 `<style>` 之后：运行时每次都查 DOM（幂等），移除后重新
             * 挂载能补回来；少几十个请求；样式和组件同生共死。
             *
             * 拼接位置在**末尾**：前面那行 `import` 会加上一行，放中间会让
             * sourcemap 的行号整体错位。
             */
            const inject =
                css && scopeId
                    ? `\n__grain_append_styles(${JSON.stringify(scopeId)}, ${JSON.stringify(css)});` +
                      `\nimport { appendStyles as __grain_append_styles } from ${JSON.stringify(runtime)};`
                    : '';

            return {
                code: js + inject + (isDev ? hmrSnippet(runtime) : ''),
                // 行级映射，DevTools 里才看得到原始的 `.grain`。
                // 源码地址走 `?grain-source`：那边是 `text/html`，Chrome 才会按 HTML 高亮
                map: map && isDev ? { ...map, sources: [`${file}?${SOURCE_QUERY}`] } : map
            };
        }
    };
}
