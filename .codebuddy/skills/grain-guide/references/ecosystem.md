# `$node` / store / 宏

## `$node`：`<script>` 里的派生值

没有 `$derived`。派生用 `$node`，参数是**绑定值**（跟属性、插值同一套语法，只是长得像 TS 对象）：

```grain
<script>
    let count = $state(0);

    const doubled = $node({ get: () => count * 2 });                            // 单向
    const tripled = $node(count * 3);                                           // 简写，单向
    const shown   = $node({ get: () => name.get(), set: (v) => name.set(v) });   // 双向
    const pushed  = $node({ listen: (update) => name.subscribe(update) });        // 值来自 listen
</script>
```

- **`set` 决定方向**。有它，`shown = x` 走 setter；没有它，写这个变量是编译错误 —— 单向就是单向
- **`get` 可省**。省了则值来自 `listen`（`subscribe` 会立刻用当前值回调一次）
- **`active` 必须写成 `active: true`**，这样整个参数仍是合法 TS
- **纯编译期**：没有对象进产物，出来的是一个 getter/setter 对 + 重算并刷新的函数

`listen` 有两种角色，取决于有没有 `get`：

- **有 `get`**：只负责**触发**重算。源是 store 时必须这么写 —— 编译器看不见那层依赖
- **没有 `get`**：它就是**值本身**，`update(newValue)` 交上来什么就是什么

## store：跨模块的状态

`$state` 是编译期的，跨模块（两个组件各自 import 同一模块）编译期互相看不见 → 共享状态需要一点运行时：

```ts
// counter.ts
import { writable } from '@graints/runtime';

export const counter = writable(0);
```

```grain
<script>
    import { counter } from './counter';
</script>

<input bind:value={$store(counter)} />
```

`$store` 是**内置宏**（不用 `<script macro>`、不用 import），展开成：

```js
{ listen: (update) => counter.subscribe(update), set: (v) => counter.set(v) }
```

- `subscribe` 会立刻用当前值回调，所以不需要 `get` —— 值由监听方提供
- `set` 返回写入的值；写入相同的值不通知任何人
- `subscribe` 返回取消订阅函数
- `$store` 是保留名，不能自己定义同名宏

### 显示 store 的值：用 `$read`

```grain
<p>value is {$read(counter)}</p>
<span title={$read(counter)}></span>
```

**`{counter.get()}` 是错的写法** —— 它在模板里会被当普通表达式求值一次，然后**永远不再重跑**：刷新是编译期接的、只针对 `$state`，而 store 通过 `subscribe` 通知。

`$read` 是 `$store` 的只读版，只发 `listen` 那部分。长写等价：

```grain
<span title={ get: () => counter.get(), listen: (update) => counter.subscribe(update) }></span>
```

### 绑定值也能用在普通属性和插值上

`bind:` 不是 `get` / `set` / `listen` 的专属场地。**普通属性**和**模板插值**也能写成绑定值，此时是**单向**的（值推给元素，不回流）。绑定值必须占据整个值位置，不能混进文本里。

## 宏：`<script macro>`

编译期展开成别的语法。宏函数名**带 `$` 前缀**，返回要拼进去的代码（字符串，或 token 数组）：

```grain
<script macro>
    import { flip as $flip } from './macros';

    // 一个受控输入：读变量、写回变量
    function $field(name: string) {
        return ['get', ':', `() => ${name}`, ',', 'set', ':', `(v) => ${name} = v`];
    }
</script>
```

```grain
<input bind:value={$field('name')} />
```

### 命名

宏名跟符文一样是 `$` 前缀，但**不能覆盖符文**（两者在不同阶段处理）：

| | 符文（`$state` / `$props` / `$bindable` / `$node` / `$borrow`） | 宏 |
|---|---|---|
| 何时 | 语言的一部分，编译器自己处理 | 先跑，纯编译期 |
| 做什么 | `$state` 变成读写对，`$props()` 变成 props 参数 | 展开成别的语法 |
| 在哪 | `<script>` | `bind:`、属性值、`<script>` |

所以 `function $state()` 是错误，宏名没 `$` 也是错误。

**内置宏**：`$store`、`$read`（都是保留名，不用定义、不用 import）。其余 `$xxx` 都由用户在 `<script macro>` 里定义。

### 能用在哪

- **`bind:`** —— 当作绑定值读
- **属性值** —— 当作属性值读；结果里没有 `{` 或引号时按单个表达式处理（`onclick` 上的 `() => count++` 会变成处理器）
- **`<script>` 内** —— 展开成一个表达式

### `<script macro>` 里的 import

只能**相对路径**（`node_modules` 的包不保证构建时可加载），且本地名必须用 `$` 重命名：

```grain
<script macro>
    import { flip as $flip } from './macros';   // ok
    import { flip } from './macros';            // error: 本地名要带 $
    import { flip as $flip } from 'lodash';     // error: 不是相对路径
</script>
```

命名空间导入同理被拒。`<script macro>` 也不能 `export` —— 它根本进不了产物。
