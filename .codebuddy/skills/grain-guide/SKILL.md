---
name: grain-guide
description: 编写、审阅、调试 Grain 代码时使用。Grain 是编译期响应式的单文件组件框架（.grain 文件，$state / $node / $props / $bindable / $borrow 符文）。当任务涉及 .grain 文件、Grain 项目搭建、响应式不刷新、借用（borrow）规则、level 级别、{#for} / {#if} / bind: / $node / store / 宏时，加载本技能。
---

# Grain 编程指南

## 核心心智模型

**Grain 在编译期解决一切响应式问题** —— 没有 Proxy、没有运行时依赖图、没有 `$.get`。三条推论必须先建立，否则会写出一堆"看起来对、就是不刷新"的代码：

1. **`$state(x)` 编译成 `let x = x`** —— 它只是一个编译期标记。变量本身、里面装的容器（`Map` 仍是 `Map`、`Set` 仍是 `Set`）类型都不变，`instanceof` 和结构类型判断不受影响
2. **依赖是编译期算出来的**（按"片段"粒度：每个插值、每个属性、每一行），写入之后由编译器追加刷新调用。**不写它就不刷** —— 没有兜底的全量渲染
3. **正因为没有运行时载体，把值传给普通函数就丢响应性**。这是 `$borrow` 存在的唯一理由

写代码时的判断顺序：**这个变量是不是 `$state` 声明的 → 值在里面的层级够不够 → 写入有没有经过一次会失效的取出**。

## 先看这五条，能避开绝大多数坑

### 1. `$state` 不改变类型 —— 不要试图包装容器

```grain
let scores = $state(new Map([['ada', 1]]));   // 产物就是 new Map(...)
```

容器方法（`set` / `add` / `delete` / `clear` / `push` / `splice` / `sort` …）由编译期追踪，改写成 `{#for}` 列表自己的 `setKey` / `removeKey` / `clear` / `push` / `splice`。**不要**给 `$state` 里的东西套代理、也不要手写 `subscribe` 去"修"不刷新。

### 2. level 决定"里面动算不算数"

| level | 追踪 | 默认给谁 |
|---|---|---|
| `0` | 只追踪这个变量被整个重赋值 | 对象、原始值 |
| `1` | 连内部变化一起（`obj.a = 2`） | 数组、`Map`、`Set` |
| `2` | 同 1，且允许从中取出一项（借用） | 需显式写 |

`let obj = $state({ a: 1 }); obj.a = 2;` —— **不刷新**，因为对象默认 level 0。要 `$state({ a: 1 }, 1)`。

---

## 使用流程

### 写新组件

1. 单文件三段：`<script>`（TS）、模板、`<style>`（自动作用域）
2. 所有需要驱动 UI 的变量用 `$state(...)` 声明；原始值/对象不写第二个参数，数组/Map/Set 也不用（默认 1）
3. 事件用**原生属性名**：`onclick={fn}`，**不是** `on:click`
4. 派生值用 `$node`（没有 `$derived`）
5. 组件：`import Child from './Child.grain'`，模板里 `<Child label={name} />`，子组件用 `$props<{...}>()` 接

### 排查"不刷新"

按这个顺序定位，能覆盖 95% 的情况：

| 症状 | 检查 |
|---|---|
| 改了对象属性没反应 | 那个变量 level 是 0？加 `, 1` |
| 传给函数之后就不刷了 | 函数参数要写 `$borrow(level)`，见 `references/reactivity.md` |
| 取出成 `const` 之后写它不刷 | 借用失效了（中间有 `sort` / `splice` / 整体重赋值）？或者不是 `const` 声明 |
| 容器方法不刷 | 方法名在追踪名单里吗；`{#for}` 有没有 key（两项解构会自动认） |
| 完全没反应、也无报错 | 变量不是 `$state` 声明的；或者写入在失效点之后 |

编译器给出 `warnings` / `errors` 时**先读它**：契约违反（`$borrow` 级别不够、传了非响应式路径）是 error，借用越界写是 warning。

### 验证

- 编辑器里响应式变量有黄色下划线（含 `$borrow` 参数）；消失说明借用已失效
- `pnpm typecheck` —— 模板表达式也参与 TS 检查
- `pnpm dev` 手点按钮；`pnpm build` 确认产物

## 参考文件

按需加载，别一次全读：

- **`references/syntax.md`** —— 完整语法：script/模板、`{#if}`/`{#for}`（key、解构、`{:else}`）、`bind:` 四种形状、`bind:this`、`<script onmount>`、组件与 props、`<style>`、路由（`grain:routes` + `base`）、多页模式（`pages: true`）、项目结构
- **`references/reactivity.md`** —— 响应式细节：level 语义、借用规则全表（哪些操作会失效、位置敏感性）、`$borrow` 的产物形状与契约、编译器实际生成的代码样例
- **`references/ecosystem.md`** —— `$node`（派生值的四种形状）、store（`writable` / `$store()`）、宏（`<script macro>` 的命名、可用位置、导入限制）

## 不要做的事

- 不要为了"让响应式工作"去改运行时、套代理、手写订阅。Grain 的解法永远在编译期或 level 声明上
- 不要在 `.grain` 里用 `on:click` / `{#each}` / `$derived` / `$effect` —— 那是 Svelte 语法（迁移见 `svelte-to-grain` 技能）
- 不要把 `$borrow` 当成"传引用"：它要求调用点给出一条响应式路径，给不出就是编译错误
- 不要手写 `with key` 去修 `{#for [k, v] of map}` —— 两项解构自动取第一项当 key
