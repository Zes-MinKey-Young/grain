# Grain 响应式语义

## 编译模型

```grain
<script>
    let count = $state(0);
    const increment = () => count++;
</script>

<button onclick={increment}>count is {count}</button>
```

编译成：

```js
let count = 0;
const increment = () => {
    count++;
    update$0(1);          // 只刷第 1 个片段
};

const update$0 = creEle('button', { onclick: increment }, ['count is', () => count]);
```

要点：

- `$state` 完全消失，`count` 就是普通 `let`
- 每个插值 / 属性是一个**片段**，带自己的依赖集合
- 写入之后由编译器追加 `update$N(...)`，只刷依赖命中的片段
- **没有任何运行时依赖收集**；编译器没算出来的依赖，就是永远不刷

## 什么时候刷

刷新点只有这几种，编译器在这些位置插 `update$N(...)`：

| 位置 | 说明 |
|---|---|
| 一段代码跑完 | 一次刷新，不是每次赋值都刷 —— 纯同步的一段里看不到中间态 |
| `await` 之前 | async 函数在每个挂起点**前**先刷一次，长流程的中间态才画得出来 |
| 函数返回 | 最后再刷一次，兜住 `return` 之前的写入 |
| 内联回调末尾 | `onclick={() => ...}` 这类由它自己的包装刷，跟外层分开算 |

两条实用推论：

- 想让"准备中 / 3/10 完成"这种中间态显示出来，就让长操作经过 `await`（`await Promise.resolve()` 也算）
- 反过来，中间态不想让人看见（先清空再填值），就攒在普通局部变量里，最后一次写进 `$state`

## level：`$state(值, level)`

| level | 追踪什么 | 默认 |
|---|---|---|
| `0` | 变量本身被重赋值（`obj = {...}`） | 对象、原始值、类实例、函数 |
| `1` | 以上，**加上**内部变化（`obj.a = 2` / `arr[0].a = 1`） | 数组、`Map`、`Set` |
| `2` | 以上，**并且允许把一项取出来**（借用） | 需显式写 |

- 原始值只能是 `0` —— 它没有"内部"
- 级别是编译期决定，所以 level 0 更便宜：`obj.a = 2` 不安排任何东西
- `{#for}` 只追踪**数组 / `Map` / `Set`**，即使是 level 1 的对象也不行

```grain
let obj  = $state({ a: 1 });        // level 0：obj.a = 2 不刷
let deep = $state({ a: 1 }, 1);     // level 1：obj.a = 2 会刷
let items = $state([{ name: 'a' }], 2);   // level 2：还能借出一项
```

## 依赖是路径

`{arr[0].v}` 依赖的是 `arr[0].v` 而不是 `arr` —— 改 `arr[1].v` 不碰它。一次写入会刷它覆盖到的所有路径（写 `arr[2].name` 会刷读 `arr[2].name`、`arr[2]`、`arr` 的片段）。

下标是**动态的**（`arr[i]`）时静态判断不了，退回整个容器。

## 容器方法：编译期改写

`$state` 里的容器**不会**被包成代理。改的是调用本身：

| 写法 | 生成的精确调用 |
|---|---|
| `scores.set(k, v)` | `list.setKey(k, v)` |
| `scores.delete(k)` | `list.removeKey(k)` |
| `scores.clear()` | `list.clear()` |
| `picked.add(v)` | `list.setKey(v, v)` |
| `arr.push(x)` | `list.push(x)` |
| `arr.splice(i, n, ...)` | `list.splice(i, n, ...)` |
| `arr.sort()` / `reverse()` / `fill()` / `copyWithin()` | 整块刷新（顺序/内容整体变了） |

被追踪的方法名：`add` `clear` `copyWithin` `delete` `fill` `pop` `push` `reverse` `set` `shift` `sort` `splice` `unshift`。

`{#for}` 侧维护"键 → 那一行"的映射，所以 `setKey` 是一次查表，不遍历。

**同一个容器喂给多个 `{#for}` 时，每一份都会被刷**（生成的刷新回调逐个调用各自的列表）。

### 对 `Map` 用下标会报错

```grain
scores['b']          // ✗ `scores` is a Map — its entries are not properties.
                     //   Use `scores.get(key)` instead of the bracket form
```

因为 `scores['b']` 会被当成对象属性访问（`scores.b`），而 `Map` 的项不是属性 —— 产物会读到 `undefined`。数组的下标写法（`arr[0]`）不受影响。

## 借用：把一项取出来（数值下标 / 属性 / `Map.get`）

```grain
function modify() {
    const minkey = arr[2];            // 借用从这里开始
    minkey.language = 'Grain';        // 刷那一行（精确到属性）
    arr.sort();                       // 借用到此为止
    minkey.language = 'ECMAScript';   // 不再有响应性
}
```

`Map` 同理，只是取出形式不同：

```grain
const ysj = scores.get('RPE')!;      // key 原样喂给 setPath(key, prop)
ysj.language = 'ECMAScript';         // → __list?.setPath('RPE', "language")
```

### 规则

- **必须 `const` 声明**。`let` / `var` 不产生响应性，并给一条提示（`… is not \`const\` — use \`const x\``）
- **同根后一次取出让前一次失效**：`const a = arr[2]; const b = arr[0];` → `a` 到第二行起失效
- **位置敏感**：失效发生在"让它失效的那条语句**之后**"。在那之前的写入仍然响应式
- **根变量逃逸**也让它失效：`other = arr`（之后改 `other` 等于改 `arr`，编译期看不见）

### 哪些操作会让借用失效

| 会让借用失效 | 不会 |
|---|---|
| 整体重赋值 `arr = [...]` | `push`（只追加，已有项位置和引用都不变） |
| `splice` `sort` `shift` `pop` `unshift` `reverse` `fill` `copyWithin` `clear` | `Map.set` / `Set.add` / `delete`（只动那一项） |
| 根变量逃逸 `other = arr` | 路径写入 `arr[1].name = 'x'` |

这是两套不同的名单，别混：

- **`MUTATION_METHODS`**（决定"要不要刷新"）：所有原地改容器的方法
- **`DISPLACING_METHODS`**（决定"借用要不要断"）：只有会**移动或删除已有项**的那些

### 失效之后

写它不刷新，且**没有任何提示的对象是它本身** —— 提示落在"失效后还在写"这件事上：

```
`second` is no longer reactive here — it was borrowed from `arr`,
and that root was reassigned (or borrowed again) in between
```

把失效的借出值**传给 `$borrow` 参数**则是编译错误。

## `$borrow(level)`：参数借用声明

编译期框架里函数体不知道调用点的路径，所以把"刷新"从调用点传进去：

```grain
let rows = $state([{ title: 'a' }, { title: 'b' }], 2);

function rename(row = $borrow(2)) {
    row.title = 'done';
}

rename(rows[1]);
```

产物：

```js
const rename = function rename(row, __borrow) {
    row.title = 'done';
    __borrow?.("title");                     // 只报"改了哪条路径"
};

rename(rows[1], (p) => { __list$6?.setPath(1, p); __list$12?.setPath(1, p); });
```

- `row` 仍是**普通对象**（没有 Proxy，`instanceof` 不受影响）
- 嵌套路径照样支持：`row.meta.author = 'x'` → `__borrow?.("meta.author")` → `setPath(1, 'meta.author')`
- 实参三种形状都认：`arr[1]`、`map.get('a')`、派生变量（`const row = arr[1]`）
- 写参数本身（`row = {...}`）不算 —— 那是改局部变量

### 契约（编译期检查）

| 情况 | 结果 |
|---|---|
| 实参级别 < 声明级别 | **error**：`` `rename` requires level 2, but `arr` is level 1 — declare it as `$state(..., 2)` `` |
| 实参不是响应式路径（`rename({...})`） | **error**：`pass a reactive path such as \`items[2]\` or \`map.get(key)\`` |
| 实参是已失效的借用 | **error**：`` `minkey` is no longer reactive here — its borrow ended before this call `` |
| 传给**普通**函数（那个位置不是 `$borrow`） | **warning**：那边写它不刷。行内 `// grain-ignore` 可消 |
| 传给另一个 `$borrow` 位置 | 转发 `__borrow`，不重复绑定 |

### level 是预算，借一次减一

`$state(arr, 2)` 里 `const row = arr[2]` 的 `row` 是 level **1** —— 写它没问题，但 `const deep = row.inner` **不再是借用**（它不指向 `{#for}` 的任何一行，精确刷会瞄错地方）。

所以 level 2 只解锁**一层**。多层链（`map['a']['x']`）认得出、但会退回整块刷新（正确但不精确）。

## 一览：什么时候会不刷新

1. 变量不是 `$state` 声明的
2. 对象在 level 0 上改内部属性
3. 借出值已失效（中间有 `sort` / `splice` / 整体重赋值）
4. 借出值不是 `const`
5. 传给普通函数（没有 `$borrow`）之后在那边写
6. 对 `Map` 用下标（编译报错，不会静默）
