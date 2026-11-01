# 语义差异：为什么不能照着改

## 一句话

Svelte 的响应式是**运行时**的（`$state` 返回 Proxy，谁读了就记下来），Grain 的是**编译期**的（依赖在编译时静态算出来，写入之后由编译器追加刷新）。

由此推出的唯一判据：**这个依赖，编译器在编译时看得见吗？**

看得见 → 直接能用。
看不见 → 必须显式表达（level、`listen`、`$borrow`、`onmount`）。

## `$derived` 与 `$node` 的差别

**相同**：都是"依赖变了就重算"。
**不同**：Grain 的重算时机是**写入之后立刻**（push），不是"读的时候才校验"（pull）。

```grain
const doubled = $node(count * 2);
```

产物大致是：`count` 的写入点追加一次 `doubled` 的重新求值 + 刷新。这意味着：

- 不要在 `$node` 的 `get` 里做重活 —— 它按**写入**驱动，不是按需
- 依赖是编译期算的：`$node` 里如果读的是 **store**，编译器看不见这条边 → 必须补 `listen`：

```grain
const upper = $node({
    get: () => name.get().toUpperCase(),
    listen: (update) => name.subscribe(update)   // 没有这句就永不重算
});
```

Svelte 里读 store 是自动的（`$` 前缀），Grain 里是显式的。

## `$effect` 为什么没有对应

`$effect` 的本质是"运行时知道谁依赖谁"。Grain 没有这个运行时，所以不存在一个通用的"依赖变了就跑我"。

按用途拆：

### ① 挂载时做一次

```svelte
<!-- Svelte -->
onMount(() => { el.focus(); });
```

```grain
<script onmount>
    box.focus();      // bind:this 拿到的元素，此时已在文档里
</script>
```

### ② 状态变了同步到 DOM / 第三方库

```svelte
$effect(() => { chart.setData(data); });
```

```grain
<script>
    let data = $state([], 1);

    function update(next) {
        data = next;
        chart.setData(data);      // 挪到写它的地方，写在赋值之后
    }
</script>
```

在 Grain 里"写在谁后面"是显式的 —— 这是代价，也是它没有运行时开销的原因。

### ③ 从 A 推导 B（别存两份状态）

```svelte
$effect(() => { total = items.reduce((a, b) => a + b, 0); });
```

```grain
const total = $node({ get: () => items.reduce((a, b) => a + b, 0) });
```

凡是从已有状态**算出来**的，都不该用 `$state` + `$effect`，而应该 `$node`。Svelte 里这么写在数据上也是错的方向，迁移时正好纠正。

### ④ 监听外部源

```grain
<script onmount>
    const off = someStore.subscribe((v) => { value = v; });
    // 需要的话自己保存 off，后面手动取消
</script>
```

或者在绑定值里用 `listen:`（属性 / 插值都行，单向）。

## 深层响应：Proxy vs level

Svelte 的 `$state({ a: { b: 1 } })` 是**递归**代理，`obj.a.b = 1` 在任何层级都能触发。Grain 只到**容器一层**：

```grain
let obj = $state({ a: { b: 1 } }, 1);
obj.a.b = 1;        // ✗ 不刷（a 是普通对象，没有 level）
obj.a = { b: 1 };   // ✓ 刷（换掉 a 这一层）
```

三种处理方式，按代价从低到高：

1. **拍平**：`let a = $state({ b: 1 }, 1)` 单独拿出来。迁移时最常走这条
2. **整体替换**：`obj.a = { ...obj.a, b: 1 }` —— 保持不可变更新
3. **重新设计**：如果数据真的是树，Grain 更适合"一处一棵树 + 只改被 `{#for}` 遍历的那一维"

对象默认 level 0 这件事，是迁移里**第一号**静默失效来源：编译通过、类型正确、点了没反应。

## 借用（borrow）什么时候会在迁移里冒出来

Svelte 里随便把一项取出来改：

```svelte
<script>
    let items = $state([{ name: 'a' }]);
    function rename() {
        const row = items[0];
        row.name = 'b';           // 代理，照刷
    }
</script>
```

Grain 里这条要求更多：

```grain
let items = $state([{ name: 'a' }], 2);   // 1. 要 level 2 才允许借出

function rename() {
    const row = items[0];                  // 2. 必须 const
    row.name = 'b';                        //    这时才刷
}
```

再加两条约束（详见 `grain-guide` 的 `references/reactivity.md`）：

- 中间如果有 `sort` / `splice` / `unshift` / 整体重赋值 → 借用已失效，之后的写入不刷
- 把 `row` 传给别的函数（非 `$borrow` 参数）→ 那边写它不刷，且有 warning

所以迁移时看到 `const x = arr[i]` 的写法，先确认：**level 够不够、中间有没有挪动容器、有没有传出去**。

## 传给函数：Svelte 不断，Grain 断

```svelte
<!-- Svelte：row 还是代理，函数里改也刷 -->
function touch(item) { item.name = 'x'; }
touch(items[0]);
```

```grain
function touch(item = $borrow(2)) {   // 声明"我接受借来的"
    item.name = 'x';
}

touch(items[0]);                      // 调用点自动接上刷新
```

要点：

- 函数的**参数**要写 `$borrow(level)`，否则那边写它不刷（还会 get 一条 warning）
- 调用点必须给出一条**响应式路径**（`items[0]`、`map.get(k)`、`const` 借出的变量），给不出是编译错误
- 二进制兼容性上的代价：产物里函数多一个隐藏参数，`item` 仍是普通对象

迁移时这类"工具函数改对象"的写法很多，**逐个判断**：接收方是不是也要保持响应性。不要一律加 `$borrow` —— 纯函数的目的是算值，不是写回。

## 刷新粒度上的一处差别

- Svelte：一个 `$effect` / `$derived` 是一条依赖边，重跑整个函数
- Grain：刷新单位是**片段**（一个插值、一个属性）。改 `arr[2].name` 只会重跑那一行里读 `name` 的那个插值

大多数情况下 Grain 更细，但有一个反向的坑：**行里读了下标**（`{#for [i, x] of xs.entries()}`）时，`push` / `splice` 会让后面所有行的下标变化，那些片段就要重跑。Svelte 里 `{#each ... as x, i}` 也一样，只是 Svelte 更倾向于整块重渲染，你可能没注意过成本。

## 写在嵌套函数里的赋值

Svelte 不关心你在哪儿写。Grain 里嵌套函数 / 回调里的写入**也会**被算进去（已验证 `outer` 里嵌 `inner`、`forEach` 回调两种），但刷新是挂在**包住它的那个顶层函数**末尾的。

所以：

- 效果正确
- 粒度是外层函数 —— 如果你依赖"内层写完立刻刷"来做 DOM 测量（读 `offsetHeight` 之类），要改成显式在写入之后做
