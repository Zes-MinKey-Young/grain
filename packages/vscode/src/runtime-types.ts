/**
 * `@graints/runtime` 的声明。
 *
 * 组件里 `import { writable } from '@graints/runtime'` 时，语言服务得知道它是什么——
 * 但用户项目不一定装了这个包（本仓库的示例就没装）。所以在 host 里直接喂这份声明。
 *
 * 只要是对外的那几个 API：改了 runtime 的公开接口，这里也要跟着改。
 */
export const RUNTIME_TYPES = `
export interface Writable<T> {
    /** 当前值 */
    get(): T;
    /** 写新值，返回最终值；值没变就不通知 */
    set(next: T): T;
    /**
     * 订阅：立刻用当前值调一次，之后值变了再调。返回退订函数。
     */
    subscribe(listener: (value: T) => void): () => void;
}

export function writable<T>(initial: T): Writable<T>;

/** 一个带外部订阅的渲染函数 */
export interface Bound {
    (): unknown;
    listen?: (update: () => void) => void;
}

/** 单向绑定（属性值 / 模板插值用） */
export function creBound(
    render?: (() => unknown) | null,
    listen?: (update: (value?: unknown) => void) => void
): Bound;

/** 一次容器改动：元组，第一个元素是种类（见 CHANGE_* 常量） */
export type ContainerChange =
    | [0, unknown[]]
    | [1]
    | [2]
    | [3, unknown[]]
    | [4, number, number, unknown[]]
    | [5]
    | [6]
    | [7]
    | [8];

export const CHANGE_PUSH = 0;
export const CHANGE_POP = 1;
export const CHANGE_SHIFT = 2;
export const CHANGE_UNSHIFT = 3;
export const CHANGE_SPLICE = 4;
export const CHANGE_SET = 5;
export const CHANGE_DELETE = 6;
export const CHANGE_CLEAR = 7;
export const CHANGE_UNKNOWN = 8;

/**
 * 自己会通知改动的容器。用在"编译器看不全所有改动"的场景 —— 容器被传出去、
 * 在回调里改、或者改它的代码不在这个组件里。
 */
export interface ReactiveContainer {
    subscribe(listener: (change: ContainerChange) => void): () => void;
}

/** 会通知改动的数组 */
export function reactiveArray<T>(initial?: T[]): T[] & ReactiveContainer;

/** 会通知改动的 Map */
export function reactiveMap<K, V>(initial?: Map<K, V>): Map<K, V> & ReactiveContainer;

/** 会通知改动的 Set */
export function reactiveSet<T>(initial?: Set<T>): Set<T> & ReactiveContainer;

/**
 * 响应式循环的检测点。dev 下由编译器埋进每个刷新函数；
 * 短时间内被叫太多次就抛。产物代码才会用到，手写组件时不用管它。
 *
 * 第一个参数是**刷新函数本身**（按实例隔离），第二个是组件文件名。
 */
export function guard(refresh: (...args: never[]) => unknown, context?: string): void;

/** 一条路由：path 里的 :id 会变成 route.params.id */
export interface RouteDef {
    path: string;
    component: unknown;
}

/** 当前路由。params 是 :xxx 段解出来的参数 */
export interface Route {
    path: string;
    pattern: string;
    params: Record<string, string>;
    base: string;
    fullPath: string;
}

export const route: Writable<Route>;

export interface Router {
    start(): void;
    navigate(to: string, options?: { replace?: boolean }): void;
}

export function createRouter(options: {
    routes: RouteDef[];
    target: Element;
    base?: string;
}): Router;

/** 跳转（相对 base 的路径） */
export function navigate(to: string, options?: { replace?: boolean }): void;

/** 给普通 `<a>` 挂上客户端跳转，不刷新整页 */
export function link(anchor: Element, router: Router): void;
`;

/** 语言服务里认这个模块名 */
export function isRuntimeFile(file: string): boolean {
    return /@graints[\\/]runtime([\\/]|$)/.test(file);
}

/** 模块解析会先要 package.json */
export function runtimePackageJson(): string {
    return JSON.stringify({
        name: '@graints/runtime',
        version: '0.0.0',
        types: 'index.d.ts',
        main: 'index.js'
    });
}

/** 这份声明挂进 program 时用的文件名（内容是全局的，不是模块） */
export const RUNTIME_DECL_FILE = '__graints_runtime.d.ts';

/**
 * 同一份东西的 `declare module` 版本。
 *
 * 光靠 host 里拦截模块解析不够稳（解析失败时它连问都不问），所以再挂一个全局声明文件
 * 进 program——`import { writable } from '@graints/runtime'` 就一定有类型。
 */
export const RUNTIME_MODULE_TEXT = `declare module '@graints/runtime' {
${RUNTIME_TYPES}
}
`;
