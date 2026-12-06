/**
 * 客户端路由。
 *
 * 一个 SPA 的无预渲染路由。路由表是**编译期生成**的（`grain:routes`，插件扫 `src/routes`
 * 得到），这里只做三件运行时的活：
 *
 * - **匹配**：`/post/:id` 这种带参数的模式，匹配上就把参数挑出来
 * - **渲染**：清空容器，把页面挂上去。页面之间不复用 —— 那是列表（{#for}）的活
 * - **导航**：`navigate()` 改 history 并渲染；浏览器前进 / 后退走 `popstate`
 *
 * 刻意**不**从 `./index.js` 导入 `writable`：index 会 re-export 这里的东西，反过来 import
 * 就成环了（ESM 求值顺序是本文件先，那时 index 还没跑完）。路由状态用一个形状相同的极简
 * 订阅（见 `tiny`），模板里 `{$read(route)}` 照样能用。
 */
import type { Writable } from './index.js';

/**
 * 一个极简的可订阅值 —— 形状跟 `writable` 一样，所以能直接喂给 `$read` / `$store`。
 */
function tiny<T>(initial: T): Writable<T> {
    let value = initial;

    const listeners = new Set<(next: T) => void>();

    return {
        get: () => value,

        set(next: T): T {
            if (next === value) return value;

            value = next;

            for (const listener of [...listeners]) listener(value);

            return value;
        },

        subscribe(listener: (next: T) => void): () => void {
            listeners.add(listener);

            listener(value);

            return () => {
                listeners.delete(listener);
            };
        }
    } as Writable<T>;
}

/** 一个页面：编译产物里的默认导出 */
export type Page = (target: Element) => void;

/** 一条路由。 `path` 用 `/post/:id` 这种写法 */
export interface RouteDef {
    path: string;
    /** 同步给组件，或者给个 `() => import('./x.grain')` 让它懒加载 */
    page: Page | (() => Page | Promise<Page>);
}

/** 当前所在的路由 */
export interface Route {
    /** 相对 base 的路径，如 `/post/7`（`navigate()` 接受的也是这种） */
    path: string;
    /** 匹配上的模式，如 `/post/:id` */
    pattern: string;
    /** `:id` 这类段取出来的值 */
    params: Record<string, string>;
    /** 路由所在的 base，如 `/` 或 `/kipphi-player/` */
    base: string;
    /** 浏览器里的真实路径（`base + path`），不带查询串和 hash */
    fullPath: string;
}

export interface Router {
    /** 当前路由（响应式） */
    route: Writable<Route>;
    /** 跳到一个**相对 base** 的路径 */
    navigate(to: string, options?: { replace?: boolean }): void;
    /** 装上监听（拦截站内链接、响应前进后退） */
    start(): void;
    /** 撤掉监听，卸载路由 */
    stop(): void;
}

/** 把模式编译成正则：`/post/:id` -> `^/post/([^/]+)$` */
function compile(pattern: string): { regex: RegExp; keys: string[] } {
    const keys: string[] = [];
    const source = pattern
        .split('/')
        .map((segment) => {
            if (!segment.startsWith(':')) return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

            keys.push(segment.slice(1));

            return '([^/]+)';
        })
        .join('/');

    return { regex: new RegExp(`^${source}$`), keys };
}

/** 找到第一条匹配的路径 */
function match(routes: RouteDef[], path: string): { def: RouteDef; params: Record<string, string> } | null {
    for (const def of routes) {
        const { regex, keys } = compile(def.path);
        const found = regex.exec(path);

        if (!found) continue;

        const params: Record<string, string> = {};

        keys.forEach((key, at) => {
            params[key] = decodeURIComponent(found[at + 1]);
        });

        return { def, params };
    }

    return null;
}

/** 去掉查询串和 hash，只留路径；补上开头的 `/` 并保证不以 `/` 结尾（根除外） */
export function normalize(path: string): string {
    const clean = path.split('?')[0].split('#')[0];

    if (!clean.startsWith('/')) return `/${clean}`;

    return clean.length > 1 ? clean.replace(/\/+$/, '') : clean;
}

/**
 * 归一化 base：一定是 `/xxx/` 这种「前后都有斜杠」的形状，根就是 `/`。
 *
 * 相对 base（`./` / `app/`）没法用于 `pushState`，退回根目录。
 */
export function normalizeBase(base: string | undefined): string {
    if (!base) return '/';

    const clean = base.split('?')[0].split('#')[0];

    if (!clean.startsWith('/')) return '/';

    return clean.length > 1 ? `${clean.replace(/\/+$/, '')}/` : '/';
}

/** 拿掉路径开头的 base：`/app/post/7` -> `/post/7`（base 是 `/app/`） */
export function stripBase(path: string, base: string): string {
    if (base === '/') return normalize(path);

    const root = base.slice(0, -1);

    if (path === root || path.startsWith(base)) return normalize(`/${path.slice(base.length)}`);

    return normalize(path);
}

/** 反过来：`/post/7` -> `/app/post/7`（base 是 `/app/`） */
export function joinBase(path: string, base: string): string {
    return base === '/' ? normalize(path) : `${base.slice(0, -1)}${normalize(path)}`;
}

/**
 * 建一个路由。
 *
 * @param options.routes 路由表（顺序敏感：前面的先匹配）
 * @param options.target 页面挂在哪
 * @param options.fallback 404 页。不给就画一个内置提示（路径 + 一句说明），
 *   不会再出现"点进去一片白"这种分不清是 404 还是崩了的情况
 */
/**
 * 最近 `start()` 过的那个路由器。
 *
 * 一个页面一般只有一个，所以 `navigate()` 可以直接用，不用把 router 到处传。
 */
let current: Router | null = null;

/**
 * 往 `#app` 里画一段提示（404 / 加载失败共用）。
 *
 * 没有 DOM 环境（测试、SSR）时退回纯 `textContent` —— 不至于因为
 * `document.createElement` 不在就直接抛。
 */
function renderNotice(target: Element, title: string, detail: string, color: string): void {
    const text = `${title}\n\n${detail}`;

    target.textContent = '';

    const canPaint =
        typeof document !== 'undefined' &&
        typeof document.createElement === 'function' &&
        typeof (target as Element).append === 'function';

    if (!canPaint) {
        target.textContent = text;

        return;
    }

    const box = document.createElement('pre');

    box.style.cssText = [
        'margin: 0',
        'padding: 1.5em',
        'box-sizing: border-box',
        'overflow: auto',
        `color: ${color}`,
        'background: #fff',
        'font: 13px/1.6 Consolas, monospace',
        'white-space: pre-wrap'
    ].join(';');

    box.textContent = text;
    target.append(box);
}

/**
 * 没有匹配的路由。
 *
 * 原来什么都不做 —— `#app` 被清空，用户看到一片白，还以为程序挂了。
 * 应用想要自己的 404 页面就传 `fallback`，这里只做兜底。
 */
function showNotFound(target: Element, path: string, base: string): void {
    renderNotice(
        target,
        '404 — 没有这个页面',
        `路径: ${joinBase(path, base)}\n\n如果这是从站内链接点过来的，多半是那个 href 写错了。`,
        '#666'
    );
}

/**
 * 页面加载失败时把错误摊到页面上。
 *
 * 生产构建里 `render` 抛错本来只会留个空白的 `#app` —— 用户看到"白屏"，
 * 控制台里的信息也没人会去开。这里直接把错误画出来，截图就能定位。
 */
function showLoadError(target: Element, path: string, error: unknown): void {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    const stack = error instanceof Error ? (error.stack ?? '') : '';

    renderNotice(target, '页面加载失败', `路径: ${path}\n错误: ${message}\n\n${stack}`, '#c33');
}

/** 跳到某个路径（用当前路由器） */
export function navigate(to: string, options?: { replace?: boolean }): void {
    current?.navigate(to, options);
}

/** 当前路由（响应式）；还没 start 时是个占位 */
export const route = tiny<Route>({
    path: '/',
    pattern: '',
    params: {},
    base: '/',
    fullPath: '/'
});

export function createRouter(options: {
    routes: RouteDef[];
    target: Element;
    fallback?: Page;
    /**
     * 站点部署在子路径下时给的 base，如 `/kipphi-player/`（vite 的 `base`，
     * 也就是 `import.meta.env.BASE_URL`）。缺省 `/`。
     *
     * 路由表里的 `path`、`navigate()` 的参数、`route.path` 都是**相对 base** 的；
     * 浏览器地址栏里那个完整路径在 `route.fullPath` 上。
     */
    base?: string;
}): Router {
    const { routes, target, fallback } = options;
    const base = normalizeBase(options.base);

    // 用的是模块级那个 `route` —— 组件 import 到的就是同一个
    const here = typeof location === 'undefined' ? '/' : location.pathname;

    route.set({ path: stripBase(here, base), pattern: '', params: {}, base, fullPath: normalize(here) });

    let mounted: (() => void) | null = null;

    /**
     * 每次 render 的序号。
     *
     * 连续跳两次时，两个 `render` 会并发跑（各自 `await` 模块加载）。没有这个
     * 序号的话，先发起的那个可能后完成，把后发起的内容覆盖掉。
     */
    let renderToken = 0;

    /**
     * 卸载上一个页面。
     *
     * `dispose` 是编译产物给的清理函数，里面可能访问已经失效的节点 / 监听器，
     * 抛错很正常。它一抛就得让整个导航中断 —— 而 DOM 已经清过，结果就是
     * 用户看到的"点导航过去一片白，F5 才正常"（F5 时 `mounted` 是 null，
     * 压根走不到这句）。
     */
    const unmountPrevious = (): void => {
        const dispose = mounted;

        mounted = null;

        if (!dispose) return;

        try {
            /*
             * 优先用页面的 `.dispose()`。
             *
             * 外壳是**可调用**的，但那个通道是「更新」（`apply` 陷阱 → `invoke`），
             * 直接 `dispose()` 只会再渲染一次，什么也不会释放。真正的清理
             * （`<script onmount>` 返回的函数）挂在 `.dispose()` 上。
             *
             * 老产物里没有这个方法，退回直接调用，行为不变。
             */
            const target = dispose as unknown as { dispose?: () => void };

            if (typeof target.dispose === 'function') target.dispose();
            else dispose();
        } catch (error) {
            console.error('[router] 上一个页面卸载时抛错', error);
        }
    };

    const render = async (path: string): Promise<void> => {
        const token = ++renderToken;
        const found = match(routes, path);

        route.set({
            path,
            pattern: found?.def.path ?? '',
            params: found?.params ?? {},
            base,
            fullPath: joinBase(path, base)
        });

        if (!found) {
            unmountPrevious();

            target.textContent = '';

            // 应用配了自己的 404 就用它，否则给个兜底提示
            if (fallback) fallback(target);
            else showNotFound(target, path, base);

            return;
        }

        try {
            const given = found.def.page;
            // 同步组件直接用；`() => import(...)` 这种先取出来 —— 它拿到的是**模块命名空间**，
            // 页面在 `.default` 上
            const loaded =
                typeof given === 'function' &&
                !('prototype' in given && (given as { prototype?: unknown }).prototype)
                    ? await (given as () => Page | Promise<Page>)()
                    : given;

            // 加载期间又跳走了：这次的结果丢掉，别去动 DOM
            if (token !== renderToken) return;

            const page = (
                typeof loaded === 'function' ? loaded : (loaded as { default?: Page }).default
            ) as Page | undefined;

            if (!page) return;

            /*
             * 模块**拿到了**才动 DOM。
             *
             * 原来是先 `target.textContent = ''` 再 await —— 模块加载或挂载抛错时
             * 页面已经是空的，表现就是「点导航过去一片白」。现在加载失败时旧页面
             * 还在，至少能看见东西 + 下面那句错误提示。
             */
            unmountPrevious();

            target.textContent = '';

            // 页面组件的 `<script>` 里可能有顶层 `await`（`create.async`），那 `mount`
            // 返回的是 Promise — 等它建好再继续
            const result = await (page(target) as unknown);

            // 编译产物的 mount 返回一个 dispose（有的话）
            if (typeof result === 'function') mounted = result as () => void;
        } catch (error) {
            if (token !== renderToken) return;

            console.error('[router] 页面加载失败', path, error);
            showLoadError(target, path, error);
        }
    };

    const navigate = (to: string, options?: { replace?: boolean }): void => {
        const path = stripBase(to, base);

        if (typeof history !== 'undefined') {
            if (options?.replace) history.replaceState({}, '', joinBase(path, base));
            else history.pushState({}, '', joinBase(path, base));
        }

        void render(path);
    };

    /** 站内链接：拦下来走 navigate，别整页刷新 */
    const onClick = (raw: Event): void => {
        const event = raw as MouseEvent;

        if (event.defaultPrevented || event.button !== 0) return;
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

        const anchor = (event.target as Element | null)?.closest?.('a');

        if (!anchor) return;

        const href = anchor.getAttribute('href');

        // 空、带 target、下载的都放过
        if (!href || anchor.hasAttribute('target') || anchor.hasAttribute('download')) return;

        /*
         * 先解析成**绝对路径**再交给 navigate。
         *
         * `href="./import"` 这种相对写法很常见（主页那几个 nav-button 就是），
         * 原样传进去 `navigate('./import')` 的话 `match(routes, './import')`
         * 匹配不上 —— `found` 是 undefined，DOM 清空之后就没人挂载，表现是
         * 「点进去一片白，F5 才正常」（F5 时 `location.pathname` 是绝对的
         * `/import`，能匹配上）。
         *
         * 外链和有 hash 的页内锚点也走这条路：`origin` 不同就直接放过，
         * 让浏览器整页跳。
         */
        let resolved: URL | null = null;

        try {
            resolved = typeof location === 'undefined' ? null : new URL(href, location.href);
        } catch {
            return;
        }

        if (!resolved) return;
        if (typeof location === 'undefined') return;
        if (resolved.origin !== location.origin) return;

        // 只有 hash 变化（`#foo`）交给浏览器，别整页重渲染
        if (resolved.pathname === location.pathname && resolved.search === location.search) return;

        event.preventDefault();

        navigate(`${resolved.pathname}${resolved.search}${resolved.hash}`);
    };

    const onPop = (): void => {
        void render(stripBase(location.pathname, base));
    };

    const start = (): void => {
        current = self;

        document.addEventListener('click', onClick);

        if (typeof window !== 'undefined') window.addEventListener('popstate', onPop);

        void render(route.get().path);
    };

    const stop = (): void => {
        if (current === self) current = null;

        document.removeEventListener('click', onClick);

        if (typeof window !== 'undefined') window.removeEventListener('popstate', onPop);

        mounted?.();
        mounted = null;
    };

    const self: Router = { route, navigate, start, stop };

    return self;
}

/**
 * 一个 `<a>`，站内跳转走路由而不是整页刷新。
 *
 * 用法：`<a use:link href="/about">` —— 不过 grain 现在没有 `use:`，所以直接给个普通的
 * `<a href="/about">` 就行：路由 `start()` 之后会在 document 上拦截所有站内链接。
 * 这个函数留给想手动接管某几个链接的场景。
 */
export function link(anchor: Element, router: Router): void {
    anchor.addEventListener('click', (event) => {
        event.preventDefault();

        const href = anchor.getAttribute('href');

        if (href) router.navigate(href);
    });
}
