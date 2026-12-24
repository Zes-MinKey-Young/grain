/// <reference path="./globals.d.ts" />
/**
 * Grain 运行时。
 *
 * 编译期已经把依赖关系分析完了，运行时只做三件事：
 * 1. `creEle` / `creFragment` 建 DOM
 * 2. 动态内容（函数）注册成一个个"片段"，按编号放好
 * 3. `update(n)` 重新求值第 n 号片段 —— 编译器生成的事件包装里直接写死了编号，
 *    运行时不需要再做任何依赖追踪
 */

/// <reference path="./globals.d.ts" />

/**
 * `creEle` / `creFragment` 的返回值：既是更新调度器，也带着根节点。
 *
 * 子组件额外挂一个 `setProps` —— 父组件靠它推新 props，
 * 不用重新 `create()`（重建会把子组件自己的 state 丢掉）。
 */
export interface Updater {
    (...indices: number[]): void;
    el: Node;
    setProps?: (props: Props, children?: (() => unknown) | null) => void;
}

/**
 * `Foo.create(props, children)` 返回的外壳。
 *
 * 内层实例可以被整个换掉（HMR 就这么做），外壳不变 ——
 * 父组件持有的引用、它在父组件 `nested` 里的位置都不受影响。
 */
export interface ComponentShell extends Updater {
    __grain: ComponentMeta;
}

interface ComponentMeta {
    create: (props?: unknown, children?: unknown) => Updater;
    /** 最近一次的 props / children，重建时原样传回去 */
    props: unknown;
    children: unknown;
    /** 真正落进 DOM 的节点；组件根是 fragment，appendChild 之后它自己就空了 */
    nodes: Node[];
    /** 内层实例 */
    current: Updater;
    /** `<script onmount>` 的 `return` 交回来的清理函数（见 `registerCleanup`） */
    cleanups?: (() => void)[];
}

export interface Binding<T = unknown> {
    get(): T;
    /**
     * 写入，并把**最终值**返回——父组件可能在 setter 里改写过。
     * 非受控时就是写进去的那个值。
     */
    set(value: T): T;
    /**
     * 这个绑定是不是来自父组件的 `bind:`。
     * true = 听外面的（父改了值，子组件跟着变）；false = 里面自己搞（父传的只当初始值）
     */
    external?: boolean;
    /**
     * 挂载时跑一次，拿到一个 `update` 回调。
     * 用在"非响应式但有事件总线"的源上：外部事件来了调一下 `update()`，getter 就重新求值。
     */
    listen?: (update: () => void) => void;
    /**
     * setter 跑完之后主动跑一次 getter。
     * 源不是响应式变量时才需要标记它 —— 编译期算不出谁依赖它，只能整棵子树刷新。
     */
    active?: boolean;
}

/**
 * 跨模块共享的可写状态。
 *
 * `$state` 只在编译期可见——两个组件各自 import 同一个模块时，编译器看不到它们
 * 之间的依赖，所以跨模块的追踪交回给运行时：值变了就通知订阅者。
 *
 * 配合内置宏 `$store` 使用（它生成订阅代码），手写 `bind:value` 也能直接用。
 */
export interface Writable<T> {
    /** 当前值 */
    get(): T;
    /** 写新值，返回**最终值**；值没变就不通知 */
    set(next: T): T;
    /**
     * 订阅：立刻用当前值调一次，之后值变了再调。返回退订函数。
     *
     * 立刻调这一次是刻意的：绑定因此拿到初始值，不需要另外的 getter。
     */
    subscribe(listener: (value: T) => void): () => void;
}

/** `for` 块里的一项：节点，加一个"换成新值"的更新函数 */
export interface ListEntry {
    nodes: Node[];
    /**
     * 复用这一项时调用：把循环变量重新绑到新值上，再刷依赖它的片段。
     *
     * `force` 为真时**整行重跑** —— "值没变就只刷下标"的快速路径会漏掉行里
     * 读外层变量的绑定（外层一变，那些绑定就永远停在旧值）。
     */
    update(next: unknown, index: number, force?: boolean): void;
    /**
     * 这一项里某个属性被改了（`items[i].prop = v`）：只刷读了它的那些片段。
     *
     * 编译器按属性名分组生成；没给的属性名就什么都不做（那一行没读它）。
     */
    updatePath?(prop: string): void;
    /**
     * 这一项被移出列表时调用。
     *
     * 行里建的组件更新器是 `render$X` 的局部变量，外层 `{#if}` 分支的清理
     * 够不到 —— 不在这里销毁就永远留着（还挂在事件总线上）。
     */
    dispose?(): void;
}

/**
 * 内部记的一项：比 `ListEntry` 多了两项
 *
 * - `key`：`with key = ...` 算出来的身份
 * - `item`：这一项**当前**是什么值。比对时值没变就不用调 `update` —— 否则光换个
 *   顺序也会把每项的片段重跑一遍（行里写了 `Math.random()` 的话，数字就跳了）
 */
type Entry = ListEntry & {
    key?: unknown;
    item?: unknown;
    /**
     * 这一项在 `entries` / `values` 里的位置。
     *
     * 存下来是为了让 `setKey` 能 O(1) 改到 `values[at]` —— 不用每次都 `findIndex`。
     * 结构变了（push / splice / unshift）之后由 `reindex()` 重算。
     */
    at: number;
};

export interface ListOptions {
    /**
     * 被移除的项按 key 留起来（节点一并保留），同一个 key 回来时直接复用。
     *
     * 由编译器在 for 的行内容上看到 `grain:keepalive` 时打开。
     */
    keepalive?: boolean;
    /** 建一项。第一次调用后，同样的项靠 `update` 复用，不再重建 */
    render(item: unknown, index: number): ListEntry;
    /** `with key = ...` 给出来的键；没有就按位置复用 */
    key?: (item: unknown, index: number) => unknown;
    /**
     * 项本身怎么从「键 + 值」拼出来。
     *
     * `{#for [k, v] of map}` 的项是 `[k, v]`，而 `map.set(k, v)` 只给了键和值 ——
     * 要更新那一项，得先把它拼回项的形状。`{#for k of set}` 那种不需要（值就是项）。
     */
    entry?: (key: unknown, value: unknown) => unknown;
    /**
     * 项**带下标**（`{#for [i, x] of items.entries()}`）。
     *
     * 这种列表追加时只拿到值，项得用 `entry` 拼出来（`[下标, 值]`），下标就是当前长度。
     */
    indexed?: boolean;
    /**
     * 交换时按**值**重排（行跟着值走，只刷下标）。
     *
     * 只影响这一个列表自己的 DOM —— 交换数组元素那件事是用户代码做的，所以同一个
     * 数组喂几个 `for` 都不相干。
     */
    swapByValue?: boolean;
    /** 列表为空时渲染的分支 */
    fallback?: () => Node[];
    /**
     * 重新取一次列表。
     *
     * 有它，父级刷新这一段（`list()`）就是"重新取 + 比对"；没有的话只能靠编译器
     * 在写入点自己调 `sync` / `push`。
     */
    source?: () => Iterable<unknown>;
}

/**
 * `for` 块产出的那一段。
 *
 * 它是有 `el` 的 updater（父级只挂载一次，之后调 `update`），`el` 是一个锚点注释，
 * 真实节点插在它前面 —— 所以更新时可以只动变化的那几项，已有的 DOM 留着复用。
 */
export interface List extends Updater {
    el: Node;
    /** 落在这段里的节点（含末尾的锚点），父级搬动 / 移除时用 */
    nodes: Node[];
    /**
     * 按 key（或位置）比对，只更新变化的项。数组 / Map / Set / `entries()` 都行。
     *
     * `force` 为真时每一项都重跑一遍 —— 用于"整个变量被重新赋值"（`items = [...]`）：
     * 那种写法在语义上就是换了个数组，全量刷才对得上。
     */
    sync(items: Iterable<unknown>, force?: boolean): void;
    /** `push(...)`：追加，已有的不动 */
    push(...added: unknown[]): void;
    /** `shift()`：去掉第一项 */
    shift(): void;
    /** `unshift(...)`：插到最前面 */
    unshift(...added: unknown[]): void;
    /** `splice(at, remove, ...added)` */
    splice(at: number, remove: number, ...added: unknown[]): void;
    /** `items[i] = v`：只换那一项（复用它的 DOM），不碰其余的 */
    setAt(index: number, value: unknown): void;
    /**
     * `items[i].prop = v`：只刷那一行里**读了 `prop`** 的片段。
     *
     * 整项没换（还是同一个对象引用），所以按值比对的 `sync` 会跳过它 —— 但它的某个
     * 属性确实变了，读那个属性的片段得重算。整行重跑的话，行里其它部分（比如
     * `Math.random()`）也会被重算一遍。
     */
    /**
     * 只刷某一项的某个属性。
     *
     * `index` 是下标（数组）或者 key（Map）—— 两种都行，见 ListImpl 里的实现。
     */
    setPath(index: unknown, prop: string): void;
    /**
     * 一次改多个位置 —— 解构赋值用（`[a[0], a[1]] = [a[1], a[0]]`）。
     *
     * 为什么必须是批量的：那种赋值是**同时**写入所有目标。拆成多个 `setAt` 的话，
     * 第二个会读到第一个已经覆盖掉的值，而且中途会出现同一个值占着两个位置的状态。
     */
    setRows(pairs: Array<[number, unknown]>): void;
    /**
     * `map.set(k, v)` / `set.add(v)`：键有了就只换那一项，没有就追加。
     *
     * 需要 `{#for ... with key = ...}` —— 没有键就说不清是哪一项。
     */
    setKey(key: unknown, value: unknown): void;
    /** `map.delete(k)` / `set.delete(v)`：删掉那一项，后面的内容跟着换 */
    removeKey(key: unknown): void;
    /** `map.clear()` / `set.clear()`：清空（空列表分支会重新出现） */
    clear(): void;
    /** 响应式容器发来的一次改动：按它动，说不清就整块比对 */
    apply(change: ContainerChange): void;
}

/**
 * 一个 `for` 块产出的那一段。
 *
 * 方法都在这个类的原型上，实例的字段只有状态（锚点、当前项、当前值）—— 之前是每建一个
 * `for` 就造七个闭包，现在一个都不用。
 */
class ListImpl {
    el!: Node;
    /** 当前存活的项，顺序跟列表一致 */
    entries: Entry[] = [];
    /**
     * `with key = ...` 出来的键 -> 那一项。
     *
     * 编译期看到 `map.set(k, v)` / `map.delete(k)` 会生成 `setKey(k, v)` / `removeKey(k)`
     * ——这就是那句"for 里要产生值到块的映射"：有了它，一次改动直接落到那一行，
     * 不用遍历整个列表去找。
     *
     * 只能用 `!` 声明、在 `init` 里赋值：实例是 `Object.setPrototypeOf` 造的（不是
     * `new`），类字段的初始化器根本不会执行
     */
    private byKey!: Map<unknown, Entry>;
    /** 空列表分支的节点（列表非空时要撤掉） */
    empty: Node[] = [];
    /** 当前列表的值：容器方法改完，靠它把剩下的项重新绑一遍 */
    values: unknown[] = [];

    private options!: ListOptions;

    /** keepalive：移除但没销毁的项，按 key 存着等回来 */
    private retained!: Map<unknown, Entry>;

    /**
     * 已经死掉的列表。
     *
     * `{#if}` 分支被切走时，分支里的 `{#for}` 列表要跟着报废：它的节点已经不在
     * 文档里了，继续 `sync` 只会往真空里塞、或者在分支复活时重复插入。
     */
    disposed = false;

    /**
     * 初始化（不用 constructor，是因为载体是个函数——要能被 `update$0(0)` 直接调用，
     * 而 class 的构造器没法用在函数身上）
     */
    init(options: ListOptions): void {
        this.options = options;
        this.el = document.createComment('');
        this.entries = [];
        this.empty = [];
        this.values = [];
        this.byKey = new Map();
        // 类字段的初始化器不会执行（实例是 Object.setPrototypeOf 造的），只能在这儿给
        this.disposed = false;
        this.retained = new Map();
    }

    /**
     * 报废：把行节点摘掉，之后所有改动都不再落地。
     *
     * `{#if}` 分支切换时必须调 —— 分支里的 `{#for}` 生成的是独立的列表对象，
     * 分支的 fragment 只记录自己建的那几个节点，列表插进来的行不在其中。
     * 不 dispose 的话分支复活时列表会把自己那份旧行再 `sync` 一遍。
     */
    dispose(): void {
        if (this.disposed) return;

        this.disposed = true;

        for (const entry of this.entries) this.drop(entry);

        this.drop(this.empty);

        for (const kept of this.retained.values()) this.drop(kept);

        this.entries = [];
        this.empty = [];
        this.values = [];
        this.byKey.clear();
        this.retained.clear();

        this.el.parentNode?.removeChild(this.el);
    }

    /** 作为 updater 被父级调用时：重新取一次列表再比对（没有 source 就什么都不做） */
    /**
     * 作为 updater 被父级调用：整块刷新。
     *
     * 走到这儿说明依赖变了（`items = [...]` 或读了这个变量的表达式变了），语义上就是
     * 全量刷 —— 所以传 `force`，每一项都重跑一遍。
     */
    invoke(): void {
        if (this.disposed) return;
        if (this.options.source) this.sync(this.options.source(), true);
    }

    /** 落在这段里的节点（含末尾的锚点），父级搬动 / 移除时用 */
    get nodes(): Node[] {
        return [...this.entries.flatMap((entry) => entry.nodes), ...this.empty, this.el];
    }

    private place(nodes: Node[], before: Node | null): void {
        for (const node of nodes) this.el.parentNode?.insertBefore(node, before ?? this.el);
    }

    /**
     * 移除一项。
     *
     * 传 `Entry` 时顺带调它的 `dispose` —— 行里建的组件更新器是 `render$X`
     * 的局部变量，外层 `{#if}` 分支的清理够不到，只能由列表自己销毁
     *（否则切布局时那些组件永远留着、还挂在事件总线上）。
     */
    private drop(target: Node[] | Entry): void {
        if (!Array.isArray(target)) target.dispose?.();

        const nodes: Node[] = Array.isArray(target) ? target : target.nodes;

        for (const node of nodes) node.parentNode?.removeChild(node);
    }

    /** 结构变了之后重算各项的位置（`setKey` 靠 `entry.at` 直接改 `values`） */
    private reindex(from = 0): void {
        for (let i = from; i < this.entries.length; i += 1) this.entries[i].at = i;
    }

    private add(item: unknown, index: number, before: Node | null): Entry {
        const entry = this.options.render(item, index) as Entry;

        entry.key = this.options.key?.(item, index);
        // 记住这一项当前是什么值：下次比对时值没变就不用重跑它的片段
        entry.item = item;
        entry.at = index;

        // 有 key 的才登记：`#for` 没写 `with key` 的话 key 是 undefined，登记了会互相覆盖
        if (this.options.key) this.byKey.set(entry.key, entry);

        this.place(entry.nodes, before);

        return entry;
    }

    /** 复用一个被 keepalive 留着的项：重绑值、刷新片段、放回原位 */
    private reuse(entry: Entry, item: unknown, index: number): Entry {
        entry.update(item, index, false);
        entry.item = item;
        entry.at = index;

        if (this.options.key) this.byKey.set(entry.key, entry);

        this.place(entry.nodes, null);

        return entry;
    }

    private setEmpty(on: boolean): void {
        if (on && this.empty.length === 0 && this.options.fallback) {
            // 过一遍 toNodes：fallback 里可能有静态文本（字符串），那不是节点
            this.empty = toNodes(this.options.fallback());

            this.place(this.empty, null);
        } else if (!on && this.empty.length > 0) {
            this.drop(this.empty);

            this.empty = [];
        }
    }

    /** 从 `at` 起把项重绑到 `values` 上 —— 值或位置变了的那些才需要 */
    private rebindFrom(at: number): void {
        for (let i = at; i < this.entries.length; i += 1) {
            const entry = this.entries[i];

            if (entry.item === this.values[i]) continue;

            entry.update(this.values[i], i);
            entry.item = this.values[i];
        }
    }

    sync(items: Iterable<unknown> | null | undefined, force = false): void {
        if (this.disposed) return;
        // `force`：整块刷新（外层依赖变了 / 变量被重新赋值）—— 每行都要**整行**重跑，
        // 不能走"值没变就只刷下标"的快速路径（那条只刷新读了下标的片段，
        // 行里读外层变量的绑定会被跳过）
        // `{#for x of null}` 当空列表处理（Svelte 也是这个语义）。
        //
        // 这不只是防手滑：编译器会把 for 的 `sync` 发在 create 顶层，即使这个 for 包在
        // `{#if cond}` 里、cond 为假也照样跑一次 —— 那么 `{#if children}{#for c of children}`
        // 在 children 为 null 时就会 `Array.from(null)` 崩掉。
        //
        // 只在这里展开一次：`entries()` 这类迭代器是一次性的，展开两遍第二遍就是空的
        const next = items ? Array.from(items) : [];

        this.values = next;

        this.setEmpty(next.length === 0);

        if (this.options.key) {
            // keyed：按 key 匹配，能对上就复用。索引直接用现成的 `byKey`，
            // 边比边把它重建一遍（复用的项位置可能变了）
            const oldByKey = this.byKey;

            this.byKey = new Map<unknown, Entry>();

            const kept: Entry[] = [];

            for (let i = 0; i < next.length; i += 1) {
                const key = this.options.key(next[i], i);
                const found = oldByKey.get(key);

                if (found) {
                    oldByKey.delete(key);
                    // 值没变就不用重跑片段 —— 换顺序时几乎总是这种情况。
                    // 整个变量被重新赋值时（`force`）例外：那种语义就是全量刷。
                    // 项带下标时总是要调 update：下标变了，由它自己决定刷哪一块
                    // （值没换就只刷读了下标的那些片段）
                    if (force || found.item !== next[i]) {
                        found.update(next[i], i, force);
                    }

                    found.item = next[i];
                    found.at = i;
                    this.byKey.set(key, found);
                    kept.push(found);
                } else {
                    const cached = this.options.keepalive ? this.retained.get(key) : undefined;

                    if (cached) {
                        this.retained.delete(key);
                        kept.push(this.reuse(cached, next[i], i));
                    } else {
                        kept.push(this.add(next[i], i, null));
                    }
                }
            }

            // 没对上的旧项：keepalive 的话把节点摘下存着（下次同 key 复用），否则删掉
            for (const [key, stale] of oldByKey) {
                this.drop(stale);

                if (this.options.keepalive) this.retained.set(key, stale);
            }

            this.entries = kept;

            this.reorderIfNeeded();
        } else {
            // 没有 key：按位置复用，多出来的追加 / 删掉
            for (let i = 0; i < next.length; i += 1) {
                if (i < this.entries.length) {
                    const entry = this.entries[i];

                    if (force || entry.item !== next[i]) entry.update(next[i], i);

                    entry.item = next[i];
                } else {
                    this.entries.push(this.add(next[i], i, null));
                }
            }

            while (this.entries.length > next.length) this.drop(this.entries.pop()!);
        }
    }

    push(...added: unknown[]): void {
        if (this.disposed) return;
        this.setEmpty(false);

        // 已有的项一点没动，所以只需要建新的
        for (const item of added) {
            // 项带下标时（`entries()`）只拿到值，项要拼出来，下标就是当前长度
            const entry = this.options.indexed ? this.itemFor(this.values.length, item) : item;

            this.values.push(entry);

            this.entries.push(this.add(entry, this.entries.length, null));
        }
    }

    shift(): void {
        if (this.disposed) return;
        if (this.entries.length === 0) return;

        this.drop(this.entries[0]);

        this.entries = this.entries.slice(1);
        this.values = this.values.slice(1);

        // 后面的项都往前挪了一位：内容跟着换
        this.rebindFrom(0);
    }

    unshift(...added: unknown[]): void {
        if (this.disposed) return;
        this.setEmpty(false);

        const created = added.map((item, at) =>
            this.add(item, at, this.entries[0]?.nodes[0] ?? this.el)
        );

        this.entries = [...created, ...this.entries];
        this.values = [...added, ...this.values];

        // 旧项都往后挪了
        this.reindex(added.length);
        this.rebindFrom(added.length);
    }

    splice(at: number, remove: number, ...added: unknown[]): void {
        if (this.disposed) return;
        const from = Math.max(0, at);

        for (const entry of this.entries.slice(from, from + remove)) this.drop(entry);

        const created = added.map((item, offset) =>
            this.add(item, from + offset, this.entries[from + remove]?.nodes[0] ?? this.el)
        );

        this.entries = [
            ...this.entries.slice(0, from),
            ...created,
            ...this.entries.slice(from + remove)
        ];
        this.values.splice(from, remove, ...added);

        this.reindex(from);
        this.rebindFrom(from);
    }

    /**
     * 顺序不对就按当前 entries 的顺序重排 —— 移动节点，不重建。
     *
     * 交换、splice 之后 DOM 的先后可能跟 entries 不一致，这时候才动；顺序没乱就一下
     * 都不碰。
     */
    private reorderIfNeeded(): void {
        for (let i = 0; i < this.entries.length - 1; i += 1) {
            const last = this.entries[i].nodes[this.entries[i].nodes.length - 1];
            const next = this.entries[i + 1].nodes[0];

            if (!last || last.nextSibling !== next) {
                for (const entry of this.entries) this.place(entry.nodes, null);

                return;
            }
        }
    }

    /**
     * 一次改多个位置（解构赋值）。
     *
     * 值先全部写进 `values` 再动 DOM —— 顺序执行的话，后面那个会读到前面覆盖掉的值。
     */
    setRows(pairs: Array<[number, unknown]>): void {
        if (this.disposed) return;
        if (pairs.length === 0) return;

        // 项带下标时（`entries()`）值是拼出来的：`[at, value]`，不能拿裸值去 update，
        // 否则循环变量会被绑到值本身（`let [i, item] = { id: 2 }`）
        const items = pairs.map(([at, value]) => [at, this.itemFor(at, value)] as [number, unknown]);

        for (const [at, item] of items) {
            if (Number.isInteger(at) && at >= 0 && at < this.values.length) this.values[at] = item;
        }





        // 项带下标（`entries()`）：行跟着**值**走。
        //
        // 按位置刷的话，交换会让每一行都变成"值也换了"，于是整行重跑；而行的身份
        // 其实是值 —— 下标只是位置。所以这里按值把已有的行重新排一遍，值没换的行
        // 只更新下标（由编译器生成的 update 判断），最后调一次 DOM 顺序。
        if (this.options.swapByValue) {
            const byValue = new Map<unknown, Entry>();

            for (const entry of this.entries) {
                byValue.set((entry.item as [number, unknown])?.[1], entry);
            }

            const kept: Entry[] = [];

            for (let i = 0; i < this.values.length; i += 1) {
                const item = this.values[i];
                const found = byValue.get((item as [number, unknown])[1]);

                if (found) {
                    found.update(item, i);
                    found.item = item;

                    kept.push(found);
                } else {
                    kept.push(this.add(item, i, null));
                }
            }

            for (const stale of this.entries) {
                if (!kept.includes(stale)) this.drop(stale);
            }

            this.entries = kept;

            this.reorderIfNeeded();

            return;
        }

        // 有 key 时，只要有一项的身份变了，就地更新就不成立 —— 交给整体比对
        if (this.options.key) {
            for (const [at, item] of items) {
                const entry = this.entries[at];

                if (!entry || entry.key !== this.options.key(item, at)) {
                    this.sync(this.values);

                    return;
                }
            }
        }

        for (const [at, item] of items) {
            const entry = this.entries[at];

            if (!entry) continue;

            entry.update(item, at);
            entry.item = item;
        }

        // 交换之后 DOM 的先后要跟着换
        this.reorderIfNeeded();
    }

    /**
     * `items[i].prop = v`：只刷那一行里读了 `prop` 的片段。
     *
     * 整项没换（还是同一个对象引用），按值比对的 `sync` 会跳过它 —— 所以这里直接
     * 问那一行要一个"属性级"的更新。没实现 `updatePath` 的行（老产物）就退回整行刷。
     */
    /**
     * 只刷某一项的某个属性（`items[i].prop = x` / `map.get(k).prop = x`）。
     *
     * `index` 可能是数字下标（数组），也可能是 Map 的 key（字符串之类）—— 所以先按
     * key 找（`byKey`），找不着再当数字下标用。以前只认数字，`'b'` 会被 `Number()`
     * 转成 NaN、直接 return，于是 Map 上这么写**静默不刷新**。
     */
    setPath(index: unknown, prop: string): void {
        if (this.disposed) return;
        const entry = this.byKey.has(index) ? this.byKey.get(index) : this.entries[Number(index)];

        if (!entry) return;

        if (entry.updatePath) entry.updatePath(prop);
        else entry.update(entry.item, entry.at);
    }

    /** `items[i] = v`：只换那一项（复用它的 DOM），不碰其余的 */
    setAt(index: number, value: unknown): void {
        if (this.disposed) return;
        const at = Number(index);

        if (!Number.isInteger(at) || at < 0 || at >= this.entries.length) return;

        // 项带下标时（`entries()`）同样要拼成 `[at, value]`
        const item = this.itemFor(at, value);

        this.values[at] = item;

        // 有 key 且这一项的身份变了：它不再对应这个位置，只能重新比对
        if (this.options.key) {
            const key = this.options.key(item, at);

            if (this.entries[at].key !== key) {
                this.sync(this.values);

                return;
            }
        }

        this.entries[at].update(item, at);
        this.entries[at].item = item;
    }

    /**
     * 项本身：`{#for [k, v] of map}` 要把键和值拼成 `[k, v]`，别的形状就是值本身。
     */
    private itemFor(key: unknown, value: unknown): unknown {
        return this.options.entry ? this.options.entry(key, value) : value;
    }

    /** `map.set(k, v)` / `set.add(v)`：键有了就只换那一项，没有就追加 */
    setKey(key: unknown, value: unknown): void {
        if (this.disposed) return;
        // 没有键就说不清是哪一项。编译器不会给这种 for 生成调用，这里只是兜底
        if (!this.options.key) return;

        const item = this.itemFor(key, value);
        const found = this.byKey.get(key);

        // 新键：跟 push 一样是追加
        if (!found) {
            this.push(item);

            return;
        }

        const at = found.at;

        this.values[at] = item;

        found.update(item, at);
        found.item = item;
    }

    /** `map.delete(k)` / `set.delete(v)`：删掉那一项，后面的内容跟着换 */
    removeKey(key: unknown): void {
        if (this.disposed) return;
        const found = this.byKey.get(key);

        if (!found) return;

        const at = found.at;

        this.drop(found);
        this.byKey.delete(key);

        this.entries = [...this.entries.slice(0, at), ...this.entries.slice(at + 1)];
        this.values.splice(at, 1);

        // 后面的项往前挪了一格
        this.reindex(at);
        this.rebindFrom(at);
        this.setEmpty(this.entries.length === 0);
    }

    /** `map.clear()` / `set.clear()`：清空（空列表分支会重新出现） */
    clear(): void {
        if (this.disposed) return;
        for (const entry of this.entries) this.drop(entry);

        this.entries = [];
        this.values = [];
        this.byKey.clear();

        this.setEmpty(true);
    }

    /** 响应式容器发来的一次改动：按它动，说不清就整块比对 */
    apply(change: ContainerChange): void {
        if (this.disposed) return;
        switch (change[0]) {
            case CHANGE_PUSH:
                this.push(...change[1]);
                break;

            case CHANGE_POP: {
                const last = this.entries.pop();

                if (last) this.drop(last);

                this.values.pop();
                break;
            }

            case CHANGE_SHIFT:
                this.shift();
                break;

            case CHANGE_UNSHIFT:
                this.unshift(...change[1]);
                break;

            case CHANGE_SPLICE:
                this.splice(change[1], change[2], ...change[3]);
                break;

            case CHANGE_SET:
                // Map/Set 改一项：只动那一行。以前落到 default（全量重取 + 比对）
                this.setKey(change[1], change[2]);
                break;

            case CHANGE_DELETE:
                this.removeKey(change[1]);
                break;

            case CHANGE_CLEAR:
                this.clear();
                break;

            default:
                // 说不清的那些：重新取一次再比对
                if (this.options.source) {
                    const source = this.options.source();

                    this.values = source ? Array.from(source) : [];
                    this.sync(this.values);
                }
        }
    }
}

/**
 * 所有列表共用这一个 handler —— 所以实例上不用挂任何闭包。
 *
 * `get` 不传 receiver 是刻意的：传了 Proxy 的话，`size` 这类 getter 会报
 * "called on incompatible receiver"。
 */
const LIST_HANDLER: ProxyHandler<ListImpl> = {
    apply: (target) => target.invoke(),
    get: (target, key) => Reflect.get(target, key),
    has: (target, key) => Reflect.has(target, key)
};

export function creList(options: ListOptions): List {
    // 载体是个空函数（这样它能被调用），原型指向 ListImpl —— 于是方法走原型，
    // 实例上只有状态，一个闭包都不用建
    const self = function () {} as unknown as ListImpl;

    Object.setPrototypeOf(self, ListImpl.prototype);

    self.init(options);

    return new Proxy(self, LIST_HANDLER) as unknown as List;
}

/**
 * 一次容器改动的种类。
 *
 * 用整数而不是字符串：改动是热路径（每次 push / splice 都要比一次），
 * 整数比较比字符串快，也省掉字符串常量的分配。
 */
export const CHANGE_PUSH = 0;
export const CHANGE_POP = 1;
export const CHANGE_SHIFT = 2;
export const CHANGE_UNSHIFT = 3;
export const CHANGE_SPLICE = 4;
export const CHANGE_SET = 5;
export const CHANGE_DELETE = 6;
export const CHANGE_CLEAR = 7;
/** 说不清动了哪几行 —— 兜底，整块比对 */
export const CHANGE_UNKNOWN = 8;

/**
 * 一次容器改动：元组，第一个元素是种类（见上面那些常量）。
 *
 * 用元组而不是对象，是因为它每次改动都要新建一个 —— 数组比对象轻。
 */
export type ContainerChange =
    | [typeof CHANGE_PUSH, unknown[]]
    | [typeof CHANGE_POP]
    | [typeof CHANGE_SHIFT]
    | [typeof CHANGE_UNSHIFT, unknown[]]
    | [typeof CHANGE_SPLICE, number, number, unknown[]]
    /** Map/Set 改一项：`set(k, v)` / `add(v)` 的 key 和 value */
    | [typeof CHANGE_SET, unknown, unknown]
    /** Map/Set 删一项：key */
    | [typeof CHANGE_DELETE, unknown]
    | [typeof CHANGE_CLEAR]
    | [typeof CHANGE_UNKNOWN];

export interface ReactiveContainer {
    /** 订阅改动；返回退订函数 */
    subscribe(listener: (change: ContainerChange) => void): () => void;
}

const ARRAY_METHODS: Record<string, (args: unknown[]) => ContainerChange> = {
    push: (args) => [CHANGE_PUSH, args],
    pop: () => [CHANGE_POP],
    shift: () => [CHANGE_SHIFT],
    unshift: (args) => [CHANGE_UNSHIFT, args],
    splice: (args) => [CHANGE_SPLICE, Number(args[0] ?? 0), Number(args[1] ?? 0), args.slice(2)]
};

/**
 * Map / Set 的改动。
 *
 * `set` / `add` 要把 key 和 value 一起发出去 —— 收的人（List.apply）靠它们定位到
 * 具体那一行，否则只能"重新取一次再比对"，那就是全量刷新。
 *
 * Set 的 `add(v)` / `delete(v)`：它既是 key 也是 value，所以两处都填 v。
 */
const MAP_METHODS: Record<string, (args: unknown[]) => ContainerChange> = {
    set: (args) => [CHANGE_SET, args[0], args[1]],
    add: (args) => [CHANGE_SET, args[0], args[0]],
    delete: (args) => [CHANGE_DELETE, args[0]],
    clear: () => [CHANGE_CLEAR]
};

/**
 * 会改数组的、但说不清动了哪几行的方法。
 *
 * 只有它们（和上面那些精确的）才通知 —— 迭代、取值这类只读操作不能通知，
 * 否则 `Array.from(store)` 会触发 sync，sync 里又迭代，就无限递归了。
 */
const ARRAY_UNTARGETED = new Set(['sort', 'reverse', 'fill', 'copyWithin']);

/**
 * 包一个容器：改动照样生效，但会顺带告诉订阅者动了什么。
 *
 * 用在"编译器没法静态看清所有改动"的场景 —— 容器被传出去、在回调里改、或者
 * 改它的代码压根不在这个组件里。看得清的时候用 `$state([])` 就够（编译期直接生成
 * `list.push(...)`，连这层都不需要）。
 */
/** `describe` 返回 null 表示"这不改动内容，不用通知" */
function wrap<T extends object>(
    target: T,
    describe: (key: string, args: unknown[]) => ContainerChange | null
): T & ReactiveContainer {
    const listeners = new Set<(change: ContainerChange) => void>();

    const emit = (change: ContainerChange): void => {
        for (const listener of [...listeners]) listener(change);
    };

    return new Proxy(target, {
        get(current, key, receiver) {
            // 改了元素内部（`items[0].name = ...`）容器看不见 —— 手动喊一声，整块比对
            if (key === 'touch') {
                return () => emit([CHANGE_UNKNOWN]);
            }

            if (key === 'subscribe') {
                return (listener: (change: ContainerChange) => void) => {
                    listeners.add(listener);

                    return () => {
                        listeners.delete(listener);
                    };
                };
            }

            // 不传 receiver：`size` 这类 getter 拿到 Proxy 会报
            // "called on incompatible receiver"。方法那边下面用 apply 绑回 target 了
            const value = Reflect.get(current, key) as unknown;

            if (typeof value !== 'function') return value;

            return (...args: unknown[]) => {
                const out = (value as (...rest: unknown[]) => unknown).apply(current, args);
                const change = describe(String(key), args);

                if (change) emit(change);

                return out;
            };
        },

        set(current, key, value) {
            const ok = Reflect.set(current, key, value);

            // 索引赋值之类的：说不清影响哪些行，整块比对
            emit([CHANGE_UNKNOWN]);

            return ok;
        }
    }) as T & ReactiveContainer;
}

/** 会通知改动的数组 */
export function reactiveArray<T>(initial: T[] = []): T[] & ReactiveContainer {
    return wrap(initial, (key, args) => {
        const precise = ARRAY_METHODS[key];

        if (precise) return precise(args);

        return ARRAY_UNTARGETED.has(key) ? [CHANGE_UNKNOWN] : null;
    });
}

/** 会通知改动的 Map（给 entries 数组也行） */
export function reactiveMap<K, V>(
    initial: Iterable<readonly [K, V]> = []
): Map<K, V> & ReactiveContainer {
    // `args` 要往下传：`set(k, v)` 的 key/value 得跟着改动一起发出去
    return wrap(new Map(initial), (key, args) => MAP_METHODS[key]?.(args) ?? null);
}

/** 会通知改动的 Set（给数组也行） */
export function reactiveSet<T>(initial: Iterable<T> = []): Set<T> & ReactiveContainer {
    return wrap(new Set(initial), (key, args) => MAP_METHODS[key]?.(args) ?? null);
}

/**
 * 响应式循环的检测点。
 *
 * 开发模式下编译器会把它埋进每个刷新函数：这里记的是"某个刷新函数在
 * `GUARD_WINDOW_MS` 内被叫了多少次"，超过 `GUARD_LIMIT` 就抛。
 *
 * 编译期只能发现静态看得出来的环（`$node` 互相依赖那种）。运行时的环——
 * store 通知、条件分支——只有跑起来才知道，所以留这一层兜底。
 */
const GUARD_WINDOW_MS = 10;
const GUARD_LIMIT = 100;

/**
 * 按**函数引用**计数 —— 也就是按实例隔离。
 *
 * `__refresh$28` 这个名字在组件的每个实例里都一样，拿名字当键的话，N 个实例在同一帧
 * 各跑一次就凑够 100 次，被误判成环（树形判定线一次 sync 能建几十个实例）。
 * 刷新函数是 `create()` 里生成的，每个实例各一份，所以键只能用函数本身 ——
 * 这也是为什么这里**不接受字符串**：字符串天然无法区分实例。
 */
const guardByFunction = new WeakMap<
    object,
    { start: number; count: number; origin?: string }
>();

export function guard(refresh: (...args: never[]) => unknown, context?: string): void {
    const at = guardByFunction.get(refresh);

    const now = Date.now();

    if (!at || now - at.start > GUARD_WINDOW_MS) {
        // 记下这一轮的**第一次**调用栈：环真正被点燃的那一下通常就在这几帧里
        //（`setProps` / `sync` / `renderSlot` …），比反复刷新的那一段有用得多
        guardByFunction.set(refresh, { start: now, count: 1, origin: new Error().stack ?? '' });

        return;
    }

    at.count += 1;

    if (at.count < GUARD_LIMIT) return;

    // 抛之前重置：下一轮从零开始，不然第一次触发之后就永远卡着
    guardByFunction.delete(refresh);

    const name = refresh.name || '__refresh';

    // 附上这一轮的起点（第一次调用的栈顶几帧），比反复刷新的那一段有用
    const origin = (at.origin ?? '')
        .split('\n')
        .slice(2, 6)
        .map((line) => line.trim())
        .join('\n');

    throw new Error(
        `${context ? `${context} 的 ` : ''}\`${name}\` ran ${GUARD_LIMIT} times within ` +
            `${GUARD_WINDOW_MS}ms — this is almost always a reactive loop: ` +
            `a value that keeps triggering its own update.${origin ? `\n起点：\n${origin}` : ''}`
    );
}

/**
 * 一个带外部订阅的渲染函数。
 *
 * 属性值和文本插值都可以是它：`listen` 决定什么时候重跑（store 的通知走这里），
 * 编译期不需要知道依赖是什么。
 */
export interface Bound {
    (): unknown;
    listen?: (update: () => void) => void;
    /** 重新订阅之前 / 卸载时执行的清理（和 `listen` 配套） */
    unlisten?: () => void;
}

/**
 * 单向绑定（属性值 / 文本插值用）：只往元素上推，不往回写。
 *
 * - 给了 `render`：值由它算（比如 `() => name.get()`）
 * - 没给 `render`：值由 listener 推 —— `update(新值)` 存下来当当前值
 *   （跟 `bind:` 里"没有 getter 的绑定"一个道理）
 */
/** 单向绑定的实现：方法在原型上，每个绑定只建一个空函数当载体 */
class BoundImpl {
    private current: unknown;
    private render: (() => unknown) | null = null;
    private source:
        | ((update: (value?: unknown) => void) => unknown)
        | null = null;
    /** `listen` 返回的取消订阅函数（重新 listen 前先调它，避免重复订阅） */
    private unsubscribe: (() => void) | null = null;

    /** 绑定值里写的 `unlisten`（和 `listen` 配套的清理函数） */
    private cleanup: (() => void) | null = null;

    init(
        render?: (() => unknown) | null,
        listen?: (update: (value?: unknown) => void) => unknown,
        unlisten?: (() => void) | null
    ): void {
        this.render = render ?? null;
        this.source = listen ?? null;
        this.cleanup = unlisten ?? null;
        this.current = undefined;
    }

    /** 已经订阅过（用来区分"第一次 listen"和"重新 listen"） */
    private subscribed = false;

    /** 退订 + 执行 `unlisten`（顺序：先把订阅摘掉，再跑用户自己的清理） */
    private teardown(): void {
        this.subscribed = false;

        if (this.unsubscribe) {
            this.unsubscribe();
            this.unsubscribe = null;
        }

        if (!this.cleanup) return;

        try {
            this.cleanup();
        } catch {
            // 清理函数自己抛错不该阻断卸载流程
        }
    }

    /** 取值：给了 render 就由它算，否则用 listener 推来的那个值 */
    invoke(): unknown {
        return this.render ? this.render() : this.current;
    }

    /**
     * 外部源驱动的单向绑定：什么时候重跑由它决定。
     *
     * `listen` **可能被调用多次**（分支复用时槽位会重挂），所以先退订上一次。
     * 约定：`listen` 返回一个函数就当作取消订阅（`store.subscribe` 就是这个形状）。
     * 没有返回值的（比如直接 `addEventListener`）由调用方自己保证幂等。
     */
    listen(update: () => void): void {
        if (!this.source) return;

        // 先清上一次：订阅器 + 用户写的 `unlisten`。第一次订阅时没有"上一次"，跳过
        if (this.subscribed) this.teardown();

        this.subscribed = true;

        const result = this.source((value) => {
            if (value !== undefined) this.current = value;

            update();
        });

        this.unsubscribe =
            typeof result === 'function' ? (result as () => void) : null;
    }

    /** 显式退订（组件真被销毁时由运行时调用） */
    dispose(): void {
        this.teardown();
    }
}

const BOUND_HANDLER: ProxyHandler<BoundImpl> = {
    apply: (target) => target.invoke(),
    get: (target, key) => Reflect.get(target, key),
    has: (target, key) => Reflect.has(target, key)
};

export function creBound(
    render?: (() => unknown) | null,
    listen?: (update: (value?: unknown) => void) => void,
    unlisten?: (() => void) | null
): Bound {
    const self = function () {} as unknown as BoundImpl;

    Object.setPrototypeOf(self, BoundImpl.prototype);

    self.init(render, listen, unlisten);

    return new Proxy(self, BOUND_HANDLER) as unknown as Bound;
}

/** 方法在原型上，不在每个 store 上新建三个闭包 */
class WritableImpl<T> implements Writable<T> {
    private listeners = new Set<(value: T) => void>();
    private current: T;

    constructor(initial: T) {
        this.current = initial;
    }

    get(): T {
        return this.current;
    }

    set(next: T): T {
        if (next === this.current) return this.current;

        this.current = next;

        for (const listener of [...this.listeners]) listener(this.current);

        return this.current;
    }

    subscribe(listener: (value: T) => void): () => void {
        this.listeners.add(listener);
        listener(this.current);

        return () => {
            this.listeners.delete(listener);
        };
    }
}

export function writable<T>(initial: T): Writable<T> {
    return new WritableImpl(initial);
}

type Props = Record<string, unknown>;

/**
 * 插入点：建好节点就插进去 —— 节点一创建就在文档里（top-down 挂载）。
 * 不传就还是装进 DocumentFragment、由调用方整体插（旧行为，逐步淘汰）。
 *
 * 两种形态：
 *
 * - `{ parent, before }` —— 容器和参照节点都已知（根组件：容器就是挂载目标）
 * - `{ parent, index }` —— 子元素用的：`index` 是"插在父的第几个内容节点前面"，
 *   `-1` 是末尾。父的内容节点映射在 `UpdaterImpl.anchors` 里，运行时才解得出来，
 *   所以这里只能传序号
 */
export type Mount =
    | { parent: Node; before: Node | null; index?: never }
    | { parent: Updater; index: number; before?: never };

/** 从 `Mount` 里解出容器和参照节点 */
function resolveMount(at: Mount | undefined, self?: UpdaterImpl): { parent: Node; before: Node | null } | null {
    if (!at) return null;

    // 子元素形态：序号 -> 父的第 N 个内容节点
    if (typeof at.index === 'number') {
        const owner = (at.parent as unknown as UpdaterImpl) ?? null;
        const host = owner?.host ?? owner?.el ?? null;

        if (!host) return null;

        // 父是组件根（fragment）：它的孩子都插在同一个参照节点之前。
        // fragment 没有自己的元素，`anchors` 里也不会有东西 —— 不认这个的话，
        // 组件的根元素会一路 append 到末尾（跑到后面的兄弟后面去）
        //
        // 但静态孩子是后发射的（编译器给 `{ parent, index }`），不能直接插在
        // `insertBefore` 前面：组件根里的动态 `{#if}` 孩子已经在 `creFragment`
        // 阶段先插到那里了，再插同一个参照点会落到它们**后面**（根级 `{#if}`
        // 跑到标题前面就是这么来的）。先按 `index` 找后面第一个已有锚点的
        // 兄弟，找不到才退回调用方给的插入点。
        const anchors = owner?.anchors ?? [];

        let before: Node | null = null;

        for (let position = at.index; position < anchors.length; position += 1) {
            const node = anchors[position];

            if (node) {
                before = node;

                break;
            }
        }

        if (!before && owner?.insertBefore) before = owner.insertBefore;

        return { parent: host, before };
    }

    return { parent: at.parent as Node, before: at.before ?? null };
}

/**
 * 子组件的工厂：产物里每个 `<Child />` 都生成这么一个。
 *
 * 为什么不是直接调 `Child.create(props, children)`：那样子组件会在父元素建好**之前**
 * 就建完，内容落在父的 fragment 里 —— 子组件的 onmount 也就跟着在文档外跑。延迟到
 * 插入点确定时再调，它就直接建在目标位置。
 *
 * `grain` 标记用来跟"动态片段"区分 —— 两边都是没带 `.el` 的函数。
 */
export interface ComponentFactory {
    (at: Mount): Updater;
    grain: true;
}

const FRAGMENT_NODE = 11;
const TEXT_NODE = 3;

/** 活着的组件外壳，`hotReplace` 遍历它找要重建的实例 */
const components = new Set<ComponentShell>();

/**
 * 正在创建的组件交上来的清理函数。
 *
 * 不需要作用域栈：`component()` 总是在**该实例的** `<script onmount>` 之后立刻
 * 被调用（产物里 `return component(...)` 是 `create` 的最后一句），所以谁注册的
 * 就由谁的 `component()` 取走。子组件的注册在它自己的 `create` 里就被取走了，
 * 不会串到父组件。
 */
let pendingCleanups: (() => void)[] | null = null;

/**
 * 登记一个清理函数，在这个组件被销毁时调用。
 *
 * 用法是让 `<script onmount>` **返回**它：
 *
 * ```grain
 * <script onmount>
 *     const timer = setInterval(tick, 1000);
 *
 *     return () => clearInterval(timer);
 * </script>
 * ```
 *
 * 编译器会把那个 `return` 换成对本函数的调用，所以它等价于
 * `registerCleanup(() => clearInterval(timer))`。
 *
 * 不在组件创建期间调用（比如在模块顶层）时什么也不做 —— 与其挂到一个不相关的
 * 组件上，不如安静地忽略。
 */
export function registerCleanup(cleanup: unknown): void {
    if (typeof cleanup !== 'function') return;

    (pendingCleanups ??= []).push(cleanup as () => void);
}

/**
 * 跑掉一个组件登记的清理函数（幂等：跑完就清空）。
 *
 * 某个清理抛错不该挡住其它清理，所以逐个 try。
 */
function runCleanups(shell: { __grain: ComponentMeta }): void {
    const list = shell.__grain.cleanups;

    if (!list || list.length === 0) return;

    shell.__grain.cleanups = [];

    for (const cleanup of list) {
        try {
            cleanup();
        } catch (error) {
            console.error('[grain] 组件清理函数抛错', error);
        }
    }
}

interface Slot {
    /** 属性更新器没有锚点——它不改 DOM，只是把新 props 推给子组件 */
    anchor: Comment | null;
    render: () => unknown;
    nodes: Node[];
    /** 为 true 时 render() 的返回值不用管，调一次就行 */
    props?: boolean;
}

/** 属性更新器：父组件用它把新 props 推给已经创建好的子组件 */
export interface PropsUpdater {
    (): void;
    props: true;
}

/**
 * 把片段的返回值统一成 DOM 节点数组。
 *
 * 布尔值不渲染（if 块不成立时返回 null / false 就是这个意思）。
 * DocumentFragment 要展开成它的子节点——挂进 DOM 之后 fragment 本身不在文档里，
 * 记录 fragment 的话重渲染时删不掉旧节点。
 */
function toNodes(value: unknown): Node[] {
    if (value === null || value === undefined || value === false || value === true) return [];

    if (value instanceof Node) {
        return (value as Node & { nodeType: number }).nodeType === FRAGMENT_NODE
            ? [...value.childNodes]
            : [value];
    }

    if (Array.isArray(value)) return value.flatMap(toNodes);

    // 子组件的 `<script>` 里写了顶层 `await`，`create()` 就会返回 Promise。
    // 只有页面根（router 那边 `await`）撑得住这种组件，塞进父组件的孩子列表里
    // 只会变成一段 "[object Promise]" 文本 —— 与其让人对着这种鬼东西查半天，直接报错
    if (typeof (value as { then?: unknown }).then === 'function') {
        throw new Error(
            'A component with a top-level `await` in `<script>` returns a Promise; it can only be used as a page root, not as a child component'
        );
    }

    if (typeof value === 'function') {
        const updater = value as Partial<Updater>;
        // 递归：Updater 的 el 可能是 fragment，要展开
        if (updater.el) return toNodes(updater.el);
        return toNodes((value as () => unknown)());
    }

    return [document.createTextNode(String(value))];
}

/** 控件回写用哪个事件：checked 和 select 用 change，其余用 input */
function eventFor(el: Element, name: string): string {
    if (name === 'checked') return 'change';
    if (name === 'value' && el.tagName === 'SELECT') return 'change';

    return 'input';
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * 这些标签必须用 `createElementNS` 建。
 *
 * `document.createElement('g')` 造出来的是 `HTMLUnknownElement`：文档树看着没问题、
 * 属性也都在，但浏览器根本不当它是 SVG，结果就是——图标整个不渲染。`svg` 本身
 * 还好（它有 HTML 特例），里面的 `g` / `path` / `circle` 全中招。
 */
const SVG_TAGS = new Set([
    'svg',
    'g',
    'path',
    'circle',
    'ellipse',
    'line',
    'polyline',
    'polygon',
    'rect',
    'text',
    'tspan',
    'textPath',
    'use',
    'defs',
    'symbol',
    'marker',
    'mask',
    'pattern',
    'clipPath',
    'linearGradient',
    'radialGradient',
    'stop',
    'filter',
    'foreignObject',
    'image',
    'animate',
    'animateTransform',
    'feBlend',
    'feColorMatrix',
    'feGaussianBlur',
    'feOffset',
    'feMerge',
    'feMergeNode'
]);

/**
 * 建元素：SVG 的用命名空间版本，其余照旧。
 *
 * 判断两次：父节点已经是 SVG 命名空间就跟着用（`<filter>` 里的冷门标签也能覆盖），
 * 否则看标签本身在不在那份常用表里（`<svg>` 自己就是这种情况）。
 */
function createElementFor(tag: string, parent: Node | null): Element {
    // `namespaceURI` 在 `Element` 上，`Node` 的声明里没有
    const namespace = (parent as Element | null)?.namespaceURI ?? null;

    if (namespace === SVG_NS) return document.createElementNS(SVG_NS, tag);

    return SVG_TAGS.has(tag) ? document.createElementNS(SVG_NS, tag) : document.createElement(tag);
}

function readProp(el: Element, name: string): unknown {
    /*
     * `<input type="number">` 的 `value` 始终是字符串，直接回传给 `bind:value`
     * 会让 `node = Number(raw)` 那类代码拿到 `"5"`。
     *
     * 这里按控件类型给出**原生类型**：number → number（空值 `NaN`）。
     */
    if (name === 'value' && el.tagName === 'INPUT') {
        const input = el as HTMLInputElement;

        // 不用 `instanceof HTMLInputElement`：Node 里（测试 / SSR）没有那个全局类
        if (
            (input.type === 'number' || input.type === 'range') &&
            typeof input.valueAsNumber === 'number'
        ) {
            return input.valueAsNumber;
        }
    }

    return name in el ? (el as unknown as Record<string, unknown>)[name] : el.getAttribute(name);
}

function applyProp(el: Element, key: string, value: unknown): void {
    if (value === null || value === undefined || value === false) {
        el.removeAttribute(key);

        return;
    }

    // SVG 元素上的 `width` / `height` 这些是**只读**的 `SVGAnimatedLength`，
    // 走属性赋值会抛 "has only a getter"（`<svg width="200">` 直接炸整个建树）。
    // SVG 一律当属性写。
    const isSvg = (el as { namespaceURI?: string | null }).namespaceURI === SVG_NS;

    if (key === 'class' || isSvg || !(key in el)) {
        el.setAttribute(key, String(value));

        return;
    }

    (el as unknown as Record<string, unknown>)[key] = value;
}

function renderSlot(slot: Slot): void {
    // 属性更新器：只跑一次，不动 DOM
    if (slot.props) {
        slot.render();
        return;
    }

    // 自管理的块（`{#for ...}`）：节点归它自己管，调它一下让它重新比对就行 ——
    // 走下面那条路会把它的节点删掉再插一遍，等于重建
    if ((slot.render as Partial<List>).nodes) {
        (slot.render as Updater)();
        return;
    }

    const nodes = toNodes(slot.render());

    /**
     * 纯文本内容原地改 `nodeValue`，别换节点。
     *
     * `toNodes(fn)` 每渲染一次就造一个**新的**文本节点。换掉之后，上一级（比如
     * `{#if}` 的分支）记着的还是旧那个 —— 它切分支时按记录去删，删的是旧节点，
     * 新节点留在 DOM 里（首页切到列表后"还没有谱面"那句还挂着）。
     */
    if (slot.nodes.length === 1 && nodes.length === 1) {
        const previous = slot.nodes[0]!;
        const next = nodes[0]!;

        if (previous.nodeType === TEXT_NODE && next.nodeType === TEXT_NODE) {
            if (previous.nodeValue !== next.nodeValue) previous.nodeValue = next.nodeValue;

            return;
        }
    }

    /**
     * 节点完全没变（`{#if}` 的分支没换，只是外层 slot 被顺带刷了一次）：什么都不用做。
     *
     * 以前这里会 `removeChild` + `insertBefore` 一遍 —— 等于把整棵子树从文档里摘下来
     * 再挂回去，**输入框会因此失焦**：在 `{#if}` 里的对话框打字，每敲一个字符
     * 焦点就跑掉（`bind:value` 会触发一次外层 slot 刷新）。
     */
    if (
        nodes.length === slot.nodes.length &&
        nodes.every((node, index) => node === slot.nodes[index])
    ) {
        return;
    }

    for (const node of slot.nodes) node.parentNode?.removeChild(node);
    slot.nodes = nodes;

    const parent = slot.anchor?.parentNode;
    if (!parent) return;

    for (const node of nodes) parent.insertBefore(node, slot.anchor);
}

/**
 * @param tag 为 `null` 时创建 fragment（用于组件根）
 */
/**
 * 元素 / 组件根的更新器。
 *
 * 刷新逻辑（`invoke`）在原型上，每个元素只建一个空函数当载体 —— 之前每个元素都要
 * 造一个 `update` 闭包（以及它捕获的那三个数组），这是页面里最密的一处分配。
 */
class UpdaterImpl {
    el!: Node;
    /**
     * children 的插入目标。
     *
     * 元素就是它自己；组件根（fragment）没有自己的元素，插到调用方给的位置上。
     * 不给 `at` 时两者相同（都装进一个 DocumentFragment），也就是旧行为。
     */
    host!: Node;
    /**
     * 组件根（fragment）的 children 要插到**哪个节点之前**。
     *
     * 元素有自己的 `el`，可以 `insertBefore(el, spot.before)` 一步到位；fragment 没有
     * 元素，只能把 children 一个个插进去 —— 那就得记住同一个参照节点，否则它们会
     * 一路 append 到末尾，跑到后面的兄弟后面去（footer 里组件甩到进度条右边就是这个）。
     */
    insertBefore: Node | null = null;
    /** children 里的动态片段，按 children 下标编号 */
    slots: Array<Slot | null> = [];
    /** 属性里的动态片段，接着往下编号 */
    propSlots: Array<() => void> = [];
    /** 嵌套的子元素，用于无参全量刷新时的递归 */
    nested: Updater[] = [];
    /**
     * children 里每一项的"参照节点" —— 子元素靠它定位插在哪。
     *
     * 只记文本节点和插值的锚点（子元素自己不进来）：
     * - 文本是静态的，刷新时不动
     * - 插值用它的锚点 comment，不用内容节点 —— 内容节点每次刷新都会换掉
     */
    anchors: Array<Node | undefined> = [];

    init(tag: string | null, props: Props, children: unknown[], at?: Mount): void {
        // 先解插入点：建元素时要知道父节点是不是 SVG（`<filter>` 里那些冷门标签
        // 靠白名单覆盖不全，父节点是 SVG 命名空间就跟着用）
        const spot = resolveMount(at, this);

        this.el =
            tag === null
                ? document.createDocumentFragment()
                : createElementFor(tag, spot?.parent ?? null);

        // 给了插入点就立刻插进去：建树完成时它已经在文档里了（onmount 因此不用是个钩子）
        if (spot && tag !== null) spot.parent.insertBefore(this.el, spot.before);

        // 组件根没有自己的元素，children 直接插到调用方指定的位置
        this.host = spot && tag === null ? spot.parent : this.el;
        this.insertBefore = spot && tag === null ? spot.before : null;
        this.slots = new Array(children.length).fill(null);
        this.propSlots = [];
        this.nested = [];
        this.anchors = new Array(children.length).fill(undefined);

        // 子元素形态：把自己登记到父，父做无参全量刷新时才递归得到
        if (at && typeof at.index === 'number') {
            const owner = at.parent as unknown as UpdaterImpl;

            // 推**可调用**的包装：`nested` 遍历时是 `child()`，而 `this` 是
            // `UpdaterImpl` 实例（不是那个 Proxy），直接推进去会在调用时抛
            // TypeError，级联刷新就断在半路 —— 表现出来是"外层属性变了、
            // 里面内容一动不动"（PopupOption 弹窗高亮不跟随就是这么来的）
            const self = this as unknown as UpdaterImpl;

            owner?.nested.push((() => self.invoke()) as unknown as Updater);
        }

        this.buildProps(props);
        this.buildChildren(children);
    }

    /**
     * 刷新：带编号就只刷那几个片段，不带编号就是整棵子树
     * （`bind` + `active` 这类编译期算不出依赖的场景走无参）
     */
    invoke(...indices: number[]): void {
        if (indices.length === 0) {
            for (const slot of this.slots) if (slot) renderSlot(slot);
            for (const run of this.propSlots) run();
            for (const child of this.nested) child();

            return;
        }

        for (const index of indices) {
            if (index < this.slots.length) {
                const slot = this.slots[index];

                if (slot) renderSlot(slot);
            } else {
                this.propSlots[index - this.slots.length]?.();
            }
        }
    }

    private buildProps(props: Props): void {
        const element = this.el as Element;

        for (const [key, value] of Object.entries(props)) {
            if (key.startsWith('bind:')) {
                const name = key.slice('bind:'.length);
                // 过一遍 toBinding：`bind:value={ set, listen }` 这种没有 getter 的绑定
                // 要由它补上一个"值由 listener 提供"的 getter
                const binding = toBinding(value);

                // 注册成属性片段，`invoke()` 全量刷新时会重新跑 getter
                const apply = () => applyProp(element, name, binding.get());

                this.propSlots.push(apply);
                apply();

                // 外部事件源的钩子：挂载时跑一次，它自己决定什么时候叫刷新
                binding.listen?.(apply);

                element.addEventListener(eventFor(element, name), () => {
                    binding.set(readProp(element, name));

                    // 源不是响应式变量，编译期没写死任何刷新调用，只能这里主动全量刷一次
                    if (binding.active) this.invoke();
                });
            } else if (key === 'this' && typeof value === 'function') {
                // `bind:this`：元素建好就把元素交出去（变量赋值 / 回调都由编译器生成）
                (value as (element: Element) => void)(element);
            } else if (key.startsWith('on') && typeof value === 'function') {
                element.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
            } else if (typeof value === 'function') {
                const render = value as Bound;
                const apply = () => applyProp(element, key, render());

                this.propSlots.push(apply);
                apply();

                // 外部源驱动的单向属性：`title={$read(store)}` —— 由 listen 决定什么时候重跑
                render.listen?.(apply);
            } else {
                applyProp(element, key, value);
            }
        }
    }

    /**
     * 登记一个"按槽位调用"的更新器。
     *
     * 延迟挂载的子组件（父建好之后才 `create` 的）不在父的 children 数组里，
     * 父建树时自然注册不到它的 props 更新器 —— 编译器会补一句
     * `update$parent.slot(index + 1, props$N)`。
     */
    slot(index: number, render: () => unknown): void {
        this.slots[index] = { anchor: null, render, nodes: [], props: true };
    }

    /** 插一个节点：组件根要插在调用方给的参照节点之前，其余追加到末尾 */
    private place(node: Node): void {
        if (this.insertBefore) this.host.insertBefore(node, this.insertBefore);
        else this.host.appendChild(node);
    }

    private buildChildren(children: unknown[]): void {
        const host = this.host;

        children.forEach((child, index) => {
            // `null` 是编译器留的占位：这个孩子自己带着插入位置发射（见 children()），
            // 这里跳过，但下标要保留 —— 后面兄弟的 index 靠它对齐
            if (child === null || child === undefined) return;

            if (typeof child === 'function') {
                // 属性更新器：占一个片段编号，但不产生 DOM
                if ((child as Partial<PropsUpdater>).props === true) {
                    this.slots[index] = {
                        anchor: null,
                        render: child as () => unknown,
                        nodes: [],
                        props: true
                    };

                    return;
                }

                // 子组件工厂：此时插入点已经确定，调它 —— 内容直接建在 host 里
                if ((child as Partial<ComponentFactory>).grain === true) {
                    const before = host.childNodes.length;
                    const made = (child as ComponentFactory)({ parent: host, before: null });

                    this.nested.push(made);

                    // 记下它落进去的节点，HMR 换实例时才知道要替换哪一段
                    const meta = (made as Partial<ComponentShell>).__grain;

                    if (meta) meta.nodes = [...host.childNodes].slice(before);

                    return;
                }

                // 嵌套元素（creEle 的返回值）直接挂上去，不算动态片段
                const childEl = (child as Partial<Updater>).el;

                if (childEl) {
                    // 块（`{#for ...}` 之类）自己管节点：它的行节点攒在 `nodes` 里
                    //（那个 getter 给的是"行节点 + 空列表分支 + 末尾锚点"），整段搬进来。
                    //
                    // 不能只插那个锚点 —— 行节点是 `place()` 时插到锚点前面的，而
                    // `place()` 依赖锚点已经在 DOM 里（`el.parentNode`），那要等这一步做完
                    const managed = (child as Partial<List>).nodes;
                    const placed = managed ? [...managed] : [childEl];

                    for (const node of placed) this.place(node);

                    // 这一项的参照节点：后面进来的元素要靠它定位插在哪。
                    // 用**第一个**节点（"插在这一项前面"的意思）—— 块可能有好几个节点
                    this.anchors[index] = placed[0] as Node | undefined;

                    this.nested.push(child as Updater);

                    // 自管理的块（`{#for ...}`）：也登记成片段，精确刷新才叫得到它。
                    // renderSlot 认得它，只会调一下让它自己比对，不会去重建
                    if (managed) {
                        this.slots[index] = { anchor: null, render: child as () => unknown, nodes: [] };
                    }

                    // 记下真正落进去的节点，HMR 换实例时才知道要替换哪一段
                    const meta = (child as Partial<ComponentShell>).__grain;

                    if (meta) meta.nodes = placed as Node[];

                    return;
                }

                const anchor = document.createComment('');

                this.place(anchor);

                const render = child as Bound;
                const slot: Slot = { anchor, render, nodes: [] };

                this.slots[index] = slot;

                renderSlot(slot);

                /**
                 * 参照节点用**这一格内容的第一个节点**，不是那个注释锚点。
                 *
                 * 后来插入的兄弟（尤其是延迟发射的元素）会 `insertBefore(node, 参照)`。
                 * 拿注释当参照的话，内容早就插在注释前面了，新来的就会落到内容**后面**
                 *（分组布局里 header 掉到行下面就是这么来的）。
                 */
                this.anchors[index] = (slot.nodes[0] as Node | undefined) ?? anchor;

                // 模板插值也可以是单向绑定：`{$read(store)}`
                render.listen?.(() => renderSlot(slot));
            } else {
                let last: Node | undefined;

                for (const node of toNodes(child)) {
                    this.place(node);

                    last = node;
                }

                // 文本是静态的：拿它当参照安全
                this.anchors[index] = last;
            }
        });
    }
}

export {
    createRouter,
    link,
    navigate,
    normalize,
    route
} from './router.js';

export type {
    Page,
    Route,
    RouteDef,
    Router
} from './router.js';

export {
    appendStyles,
    removeAllStyles,
    removeStyles,
    STYLE_ATTRIBUTE
} from './styles.js';

const UPDATER_HANDLER: ProxyHandler<UpdaterImpl> = {
    apply: (target, _this, args) => target.invoke(...(args as number[])),
    get: (target, key) => Reflect.get(target, key),
    has: (target, key) => Reflect.has(target, key)
};

function create(tag: string | null, props: Props, children: unknown[], at?: Mount): Updater {
    // 载体是个空函数（这样 `update$0(0)` 能直接调），原型指向 UpdaterImpl
    const self = function () {} as unknown as UpdaterImpl;

    Object.setPrototypeOf(self, UpdaterImpl.prototype);

    self.init(tag, props, children, at);

    return new Proxy(self, UPDATER_HANDLER) as unknown as Updater;
}

/**
 * 建一个元素。
 *
 * `at` 给了插入点：元素一创建就插进去（top-down 挂载，建树完成时已在文档里）。
 * 不给就装进调用方后续统一插的 DocumentFragment（旧行为）。
 */
export function creEle(tag: string, props?: Props, children?: unknown[], at?: Mount): Updater {
    return create(tag, props ?? {}, children ?? [], at);
}

/** 组件根：不产生真实元素，内容直接挂到挂载点上 */
export function creFragment(children?: unknown[], at?: Mount): Updater {
    return create(null, {}, children ?? [], at);
}

/**
 * 插槽里的 `{expr}`。
 *
 * 普通位置上的 `{expr}` 是父元素的一个片段，靠父元素的 `update(n)` 刷新；
 * 插槽里的没有父元素可挂（节点要插到子组件里），所以给它一个自己的文本节点，
 * 父组件拿到的返回值可以直接调用来刷新它。
 */
export function creText(value: () => unknown): Updater {
    const node = document.createTextNode('');

    const update = () => {
        const next = value();

        node.data = next === null || next === undefined || next === false || next === true ? '' : String(next);
    };

    update();
    update.el = node;

    return update as Updater;
}

/**
 * 组件实例的外壳。
 *
 * 编译产物里 `create()` 最后一行是 `return component(update$0, create, props, children)`。
 * 外壳是稳定的，内层实例可以随时换 —— HMR 就靠这个做到"只换一个组件"。
 */
/**
 * 组件外壳：HMR 换实例时只换里面，父组件持有的引用不动。
 *
 * 方法在原型上，每个组件实例只建一个空函数当载体。
 */
/** 已经给哪些绑定值接过 `listen`（父级每次 flush 都会重建对象，避免重复订阅） */
const wiredProps = new WeakSet<object>();

class ShellImpl {
    current!: Updater;
    meta!: ComponentMeta;

    /*
     * 已经接过 `listen` 的绑定值（父级 flush 时会重建对象，这里去重）。
     *
     * 放模块级、不放类字段：这个"实例"是 `function(){}` + `setPrototypeOf` 造的，
     * 类字段的初始化器根本不会跑（`this.wired` 会是 undefined）。
     */

    /**
     * 给 props 里的**外部绑定值**（`external: true` 且带 `listen`）接线。
     *
     * 之前只有元素属性 / 插值上的绑定值会被 `listen` 驱动，组件 props 这条路径
     * **从来没人调用 `listen`** —— 于是父级照样能推（编译期的 props 刷新），
     * 但绑定值自己的通知（比如 `operationList` 的 `needsupdate`）到不了子组件，
     * 表现就是"操作执行了、界面不动"。
     *
     * 这里把通知接到 `setProps(同一个 props)`：props 对象没变，但子组件的
     * 模板会重跑一遍，`get()` 重新取值 —— 值仍然来自绑定值本身（唯一真相）。
     */
    /**
     * 每个 prop 当前的绑定对象 + 它的退订函数。
     *
     * 父级每次 flush 都会**重建**绑定对象，所以不能只靠 `wiredProps` 去重：
     * 换了对象就得把旧的退掉，否则事件总线上越堆越多（组件被 `{#if}` 切走
     * 之后更是永远不退）。`dispose()` 时统一清空。
     */
    wires!: Map<string, { value: object; off: () => void }>;

    private wireProps(): void {
        const props = this.meta.props as Record<string, unknown> | null;

        if (!props || typeof props !== 'object') return;

        const seen = new Set<string>();

        for (const key of Object.keys(props)) {
            const value = props[key] as
                | {
                      get?: unknown;
                      set?: unknown;
                      listen?: unknown;
                      active?: unknown;
                      __activeWrapped?: boolean;
                  }
                | null;

            if (!value || typeof value !== 'object') continue;
            if (typeof value.get !== 'function') continue;

            /*
             * `active: true`：父级的 `get` 读的**不是**响应式变量时（比如某个
             * 类实例上的普通字段），编译期算不出谁依赖它，所以 setter 跑完
             * 没有任何刷新 —— 组件停在旧状态。
             *
             * 这里把 `set` 包一层：写完再 `setProps` 一遍（同一个 props 对象）。
             * 子组件的 `setProps` 检测到 props 里有带 `get` 的对象就会重跑
             * 模板，`get()` 因此重新取值 —— 界面跟上。
             *
             * 只包一次：父级每次 flush 会重建绑定对象，但同一个对象不会 wire
             * 两回；`__activeWrapped` 再兜一层，防重复包裹。
             */
            if (
                value.active === true &&
                typeof value.set === 'function' &&
                !value.__activeWrapped
            ) {
                const originalSet = value.set as (next: unknown) => unknown;

                value.__activeWrapped = true;
                value.set = (next: unknown) => {
                    const result = originalSet(next);

                    this.setProps(this.meta.props as Props);

                    return result;
                };
            }

            if (typeof value.listen !== 'function') continue;

            seen.add(key);

            const prev = this.wires.get(key);

            // 同一个对象：已经订过，不重复订
            if (prev && prev.value === value) continue;

            // 换对象了：先退订旧的
            if (prev) prev.off();

            const off = (value.listen as (update: () => void) => unknown)(
                () => {
                    this.setProps(this.meta.props as Props);
                }
            );

            this.wires.set(key, {
                value,
                off: typeof off === 'function' ? (off as () => void) : () => {}
            });
        }

        // 已经不存在的 prop（比如切到另一种分支的 props 集合）：退掉
        for (const [key, entry] of [...this.wires]) {
            if (seen.has(key)) continue;

            entry.off();
            this.wires.delete(key);
        }
    }

    /**
     * 销毁：退订所有 props 的 `listen`，再让内部实例自己清理。
     *
     * `{#if}` 换分支时运行时会调这个 —— 不销毁的话旧分支的组件会一直在
     * 事件总线上被通知，命令式挂的 DOM（canvas 之类）也永远留着。
     */
    dispose(): void {
        for (const [, entry] of this.wires) {
            try {
                entry.off();
            } catch {
                // 退订失败不影响其它清理
            }
        }

        this.wires.clear();

        /*
         * `<script onmount>` 交回来的清理函数（定时器、objectURL、全局监听…）。
         *
         * 放在最后：先把内部实例收掉，再跑用户自己的清理 —— 用户那段可能还会
         * 读自己的组件状态。
         */
        runCleanups(this as unknown as { __grain: ComponentMeta });

        (this.current as unknown as { dispose?: () => void })?.dispose?.();
    }

    init(
        instance: Updater,
        create: (props?: unknown, children?: unknown) => Updater,
        props: unknown,
        children: unknown
    ): void {
        this.current = instance;

        // 类字段初始化器不会跑（实例是 function(){} + setPrototypeOf 造的），
        // 必须在 init 里建
        this.wires = new Map();

        const self = this;

        // `current` 用访问器：HMR 换实例走的是它。
        // 访问器里的 `this` 是这个 meta 对象，所以要靠 self 指回外壳
        this.meta = {
            create,
            props,
            children,
            nodes: [],
            get current() {
                return self.current;
            },
            set current(next: Updater) {
                self.current = next;
            }
        };
    }

    invoke(...indices: number[]): void {
        this.current(...indices);
    }

    get el(): Node | undefined {
        return this.current.el;
    }

    get __grain(): ComponentMeta {
        return this.meta;
    }

    setProps(nextProps: Props, nextChildren?: unknown): void {
        this.meta.props = nextProps ?? {};
        this.meta.children = nextChildren ?? null;

        this.current.setProps?.(nextProps, nextChildren as (() => unknown) | null);

        // 每次推到新 props 都要重新接线（父级 flush 时会重建绑定值对象）
        this.wireProps();
    }

}

const SHELL_HANDLER: ProxyHandler<ShellImpl> = {
    apply: (target, _this, args) => target.invoke(...(args as number[])),
    get: (target, key) => Reflect.get(target, key),
    has: (target, key) => Reflect.has(target, key)
};

export function component(
    instance: Updater,
    create: (props?: unknown, children?: unknown) => Updater,
    props: unknown,
    children: unknown
): Updater {
    /*
     * 外壳本身可调用，但那是**更新通道**（`apply` 陷阱 → `invoke`）。
     * 销毁走的是 `.dispose()`，见 `ShellImpl.prototype.dispose`。
     */
    const self = function () {} as unknown as ShellImpl;

    Object.setPrototypeOf(self, ShellImpl.prototype);

    self.init(instance, create, props, children);

    // `create` 刚跑完（`onmount` 在里面），把它交上来的清理函数认领过来
    self.__grain.cleanups = pendingCleanups ?? [];

    pendingCleanups = null;

    // 首次挂载也要给 props 里的绑定值接线（之后每次 setProps 会再走一遍）
    (self as unknown as { wireProps?: () => void }).wireProps?.();

    // onmount 不再是钩子：产物里它是一段普通代码，建完树直接跑（见 generate 的
    // `<script onmount>` 处理）—— 那时内容已经在目标位置了，跟 `<script>` 同一作用域
    const shell = new Proxy(self, SHELL_HANDLER) as unknown as ComponentShell;

    components.add(shell);

    return shell as unknown as Updater;
}

/**
 * HMR：用新的 `create` 重建这个组件的所有实例。
 *
 * 只替换组件自己那一段 DOM —— 父组件、兄弟节点、以及父组件的状态都不动。
 *
 * @returns 换掉的实例数；0 表示这个组件现在没有活着的实例（比如它自己就是根组件），
 *          调用方该退回重新挂载。
 */
/**
 * 清掉所有**脱离 DOM** 的组件外壳。
 *
 * 页面根重建时（`hmrSnippet` 里的 `target.replaceChildren()`），整棵子树的
 * 组件实例都会从 DOM 上脱落，但 `components` 这个模块级 Set 还攥着它们。
 * 每个 shell 持有自己的 `nodes` / `props` / `current`（整棵子组件树），
 * 不清理的话每 HMR 一次就泄漏一整套 —— 连续改几十次就是几个 GiB。
 */
export function disposeOrphans(): void {
    for (const shell of [...components]) {
        if (!shell.__grain.nodes[0]?.parentNode) {
            // 脱离 DOM 的实例顺手把清理函数跑掉，否则定时器 / 监听器会留着
            runCleanups(shell);
            components.delete(shell);
        }
    }
}

export function hotReplace(
    oldCreate: (props?: unknown, children?: unknown) => Updater,
    nextCreate: (props?: unknown, children?: unknown) => Updater
): number {
    // 异步组件（`<script>` 里有顶层 `await`，打了 `create.async`）在这是拿不到节点的 ——
    // `nextCreate()` 返回的是 Promise。返回 0 让调用方退回"清空挂载点重新挂"
    if ((nextCreate as { async?: boolean }).async) return 0;

    // 先把孤儿摘掉：下面那句 `continue` 会跳过 create 对不上的 shell，
    // 而页面根重建之后整棵子树都在那一批里
    disposeOrphans();

    let replaced = 0;

    for (const shell of [...components]) {
        const meta = shell.__grain;

        /*
         * 先做一次**全量**清理：脱离 DOM 的实例直接从表里摘掉。
         *
         * 这里不看 `create` 引用。页面根重建（`hmrSnippet` 里的
         * `target.replaceChildren()`）会把整棵子树的 DOM 清掉，那些 shell
         * 的 create 跟本次的 `oldCreate` 对不上 —— 原来那句 `continue` 会
         * 把它们**跳过**，于是永远留在 `components` 这个模块级 Set 里。
         *
         * 每个 shell 攥着自己的 `nodes` / `props` / `current`（整棵子组件树），
         * 一次 HMR 泄漏一整套 `charts/[id]`，改几十次就是几个 GiB。
         */
        const parent = meta.nodes[0]?.parentNode;

        if (!parent) {
            components.delete(shell);
            continue;
        }

        if (meta.create !== oldCreate) continue;

        const fresh = nextCreate(meta.props, meta.children);

        // 临时插一个标记，新节点才能落在原来的位置
        const marker = document.createComment('');

        parent.insertBefore(marker, meta.nodes[0]);
        for (const node of meta.nodes) parent.removeChild(node);

        const nodes = [...fresh.el.childNodes];
        for (const node of nodes) parent.insertBefore(node, marker);

        parent.removeChild(marker);

        meta.nodes = nodes;
        meta.current = fresh;
        // 记下新的 create，下一次 HMR 才匹配得上
        meta.create = nextCreate;

        // onmount 不再是钩子：产物里是一段普通代码，重建时随 create 一起跑
        replaced += 1;
    }

    return replaced;
}

function isBinding(value: unknown): value is Binding {
    if (typeof value !== 'object' || value === null) return false;

    const candidate = value as Partial<Binding>;

    if (typeof candidate.set !== 'function') return false;

    // 值要么有个 getter，要么由 listener 通过 `update(新值)` 喂进来
    return typeof candidate.get === 'function' || typeof candidate.listen === 'function';
}

/**
 * `$bindable` 声明的 prop 在子组件里的落地形式。
 *
 * 父组件用了 `bind:x` 时传进来的就是绑定本身，直接用它——子组件写入就会写回父组件的变量。
 * 父组件只是普通传值时，退化成一个本地读写对，子组件自己玩。
 *
 * 父那边如果**没有 getter 但有 listener**（`bind:value={ set, listen }`），
 * 值由 listener 提供：它调 `update(新值)`，这里把新值存下来当 getter 的结果。
 */
export function toBinding<T>(value: unknown, fallback?: T): Binding<T> {
    if (isBinding(value)) {
        // 用 Partial 看它：没有 getter 的绑定（值由 listener 提供）也是合法的
        const binding = value as Partial<Binding<T>>;

        if (binding.get) return binding as Binding<T>;

        // 没有 getter：拿 listen 喂进来的值当当前值
        let current = fallback as T;
        const listen: ((update: () => void) => void) | undefined = binding.listen;
        const write: ((next: T) => T) | undefined = binding.set;

        /**
         * **先同步取一次当前值**。
         *
         * 订阅（`writable.subscribe`）在注册时就会立刻回调一次，所以这里挂一下再摘掉
         * 就能拿到值。不这么做的话，组件主体里读到的还是 `fallback` ——
         * `PopupOption` 那句"值不在选项里就写回 options[0]"于是把外部值改回去了
         *（点事件后次侧栏闪一下又弹回判定线列表，点第二回才正常）。
         */
        if (listen) {
            // 订阅的返回值是"取消订阅"（有的实现返回 void，所以要判类型）
            const subscribe = listen as unknown as (update: (value?: unknown) => void) => unknown;
            const stop = subscribe((next?: unknown) => {
                if (next !== undefined) current = next as T;
            });

            if (typeof stop === 'function') (stop as () => void)();
        }

        return {
            external: binding.external ?? true,
            get: () => current,
            set: (next: T) => (current = write ? write(next) : next),
            // 包一层：listener 给的 `update(新值)` 先存下来，再让元素重跑 getter
            listen: listen
                ? (update: () => void) =>
                      listen((next?: unknown) => {
                          if (next !== undefined) current = next as T;

                          update();
                      })
                : undefined,
            active: binding.active
        };
    }

    let current = (value === undefined ? fallback : value) as T;

    return {
        external: false,
        get: () => current,
        set: (next: T) => (current = next)
    };
}
