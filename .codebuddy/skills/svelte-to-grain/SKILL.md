---
name: svelte-to-grain
description: 把 Svelte 4/5 组件或项目迁移到 Grain 时使用。提供逐项构造对照（$derived 改为 $node、$effect 无对应需重设计、each 块改为 for 块、snippet 改为 children）、静默失效清单（on:click / class: / transition: 指令、slot 元素、svelte 命名空间标签都不会报错但会变成死属性）、store 改造与验证步骤。当任务涉及把 .svelte 改写成 .grain、评估迁移成本、或排查迁完不工作时加载。
---

# Svelte → Grain 迁移

## 前提：表面像，底下完全不同

Svelte 5 和 Grain 有一批**同名**语法（`$state` / `$props` / `$bindable` / `bind:` / `{#if}`），但：

| | Svelte | Grain |
|---|---|---|
| 响应式载体 | 运行时 Proxy（`$state` 返回 Proxy） | **没有**，`$state(x)` 编译成 `let x = x` |
| 依赖收集 | 运行时读时收集 | **编译期**按片段分析 |
| 深层响应 | 自动（`obj.a.b = 1` 就行） | 要显式 level，且只到容器一层 |
| 传递响应性 | 传哪儿都还在 | 传给普通函数就丢（要 `$borrow`） |

所以迁移的**真正工作量不是换语法**，而是把"运行时会自动追踪的依赖"改成"编译期能看见的依赖"。先接受这一点，再动手。

## 第 0 步：先摸清有什么，别急着改

```bash
# 有没有 Svelte
ls src/**/*.svelte

# 静默失效的残留（这些 Grain 不会报错，必须手工清）
rg -n 'on:[a-z]+|class:|use:|style:|transition:|in:|out:|animate:|<slot|<svelte:'

# 会报错的（改到就编译不过，反而安全）
rg -n '\{#each|\{#await|\{#key|#snippet|@render|@const|@debug|@html'

# 没有对应的符文（typecheck 会抓，但先知道量级）
rg -n '\$effect|\$derived|\$inspect|\$host'
```

按结果把组件分成三类，**分别处理**：

1. **能机械迁** —— 只有 `$state` 标量、`{#if}`、`{#for}`、`bind:value`、事件
2. **要动结构** —— 用了 `snippet` / `<slot>` / 组件透传
3. **要重设计** —— 重度 `$effect`、动画、SvelteKit 的 `+page.svelte` + `load`

第三类先单独列出来，不要混在批量迁移里 —— 它们的时间成本是前两类的几倍。

## 第 1 步：机械替换

只换记号，不改行为：

| Svelte | Grain |
|---|---|
| `<script>` / `<script context="module">` | `<script>`（Grain 没有 module script，跨模块状态用 store） |
| `on:click={fn}`（v4） | `onclick={fn}` |
| `onclick={fn}`（v5） | `onclick={fn}`（相同） |
| `{#each xs as x}` | `{#for x of xs}` |
| `{#each xs as x (x.id)}` | `{#for x of xs with key = x.id}` |
| `{#each xs as x, i}` | `{#for [i, x] of xs.entries()}`（两项解构自动拿 `i` 当 key） |
| `{:else}`（each 内） | `{:else}`（`{#for}` 内，相同） |
| `{#if}` / `{:else if}` / `{:else}` | 相同 |
| `bind:value` / `bind:this` | 相同 |
| `onMount(fn)` | `<script onmount>` 块 |
| `$props()` / `$bindable()` | `$props<T>()` / `$bindable()` |
| `<Comp />` | 相同（`import Comp from './Comp.grain'`） |

`{#for}` 的循环头**没有括号**：`{#for x of xs}`，不是 `{#for (x of xs)}`。

## 第 2 步：响应式手术（最容易错的三处）

### ① `$derived` → `$node`

```grain
// Svelte
let doubled = $derived(count * 2);
let total = $derived.by(() => items.reduce((a, b) => a + b.price, 0));

// Grain
const doubled = $node(count * 2);
const total = $node({ get: () => items.reduce((a, b) => a + b.price, 0) });
```

需要写回（双向）时给 `$node` 加 `set`；只是"变了就重算"，`get` 一个就够。

### ② `$effect` 没有对应 —— 必须重设计

Grain 没有"依赖变了就跑这个函数"的机制。`$effect` 会被**原样留在产物里**（`$effect(...)` 未定义 → 运行时 ReferenceError，整个组件挂不上），所以不能视而不见。

按 `$effect` 原来干什么分四类改：

| 原来在 `$effect` 里做 | 改成 |
|---|---|
| 挂载时初始化（`onMount` 的等价物） | `<script onmount>` |
| 同步到 DOM / 第三方库 | `<script onmount>` 里挂，之后在**写那个变量的函数里**顺手调 |
| 从 A 推导出 B（`$effect(() => { b = f(a) })`） | 改成 `$node` 派生（别存两份状态） |
| 监听外部源（事件、store、定时器） | 绑定值的 `listen:`，或 `onmount` 里自己订阅 |

关键判据：**`$effect` 里的"读"能不能变成编译期依赖**。能 → `$node`；不能（外部源）→ `listen` / `onmount`；剩下的是"副作用"，必须挪到触发它的那次写入旁边。

### ③ 深层响应：给对象加 level

```grain
// Svelte：代理，直接改就行
let user = $state({ name: 'x', tags: [] });
user.name = 'y';

// Grain：对象默认 level 0，改内部不刷
let user = $state({ name: 'x', tags: [] }, 1);
user.name = 'y';
```

数组 / `Map` / `Set` 默认就是 `1`，不用加。对象、类实例要加。

## 第 3 步：组件与插槽

Svelte 的 `<slot>` / snippet 在 Grain 里统一成 **children prop**：

```grain
<!-- Svelte：父 -->
<Card><p>hi</p></Card>

<!-- Svelte：子 -->
<div class="card"><slot /></div>
```

```grain
<!-- Grain：父（不变） -->
<Card><p>hi</p></Card>

<!-- Grain：子 -->
<script>
    let { children } = $props<{ children?: () => unknown }>();
</script>

<div class="card">{children}</div>
```

**带参数的 snippet 没有对应** —— Grain 的 children 是零参的。要传参就把那段 UI 变成独立组件，用 props 传。

## 第 4 步：store

```ts
// Svelte
import { writable } from 'svelte/store';
export const counter = writable(0);
```

```ts
// Grain
import { writable } from '@graints/runtime';
export const counter = writable(0);
```

模板里的 `$counter` 自动订阅**没有**，换成内置宏：

```grain
<input bind:value={$store(counter)} />   <!-- 双向 -->
<p>value is {$read(counter)}</p>         <!-- 只读 -->
```

**`{counter.get()}` 是错的** —— 只求值一次，之后永不更新。

## 第 5 步：验证（不能只靠"编译通过"）

按顺序，前两步挡不住第三类问题：

1. `pnpm typecheck` —— 抓未声明符文（`$derived` / `$effect` / `$inspect` / `$host`）
2. 再跑一遍第 0 步的 grep，确认静默残留清零
3. `pnpm dev` **逐个组件点一遍** —— 死属性（`on:click`）和未知元素（`<slot>`、`<svelte:head>`）在静态检查里完全干净，只有点下去才知道没反应

## 静默失效清单（本技能最重要的一张表）

这些写法 Grain **不报错**，只是变成普通属性或未知元素 —— 不 grep 就会带到线上：

| 写法 | Grain 的处理 | 症状 |
|---|---|---|
| `on:click={fn}` | 变成名为 `on:click` 的属性 | 点击没反应 |
| `class:active={x}` | 变成名为 `class:active` 的属性 | 样式不切换 |
| `style:color={c}` | 同上 | 样式不生效 |
| `use:act` | 同上 | 指令不执行 |
| `transition:fade` / `in:` / `out:` | 同上（值变 `true`） | 无动画，元素直接出现 |
| `<slot />` | 生成真的 `<slot>` 元素 | 插槽内容不渲染 |
| `<svelte:window>` / `<svelte:head>` / `<svelte:body>` / `<svelte:element>` / `<svelte:component>` | 生成同名未知元素 | 全局监听 / `<title>` 全失效 |

反过来，这些**会**报错，改到才安全：`{#each}`、`{#await}`、`{#key}`、`{#snippet}`、`{@render}`、`{@const}`、`{@debug}`、`{@html}`、`animate:flip`。

## 参考文件

- **`references/construct-map.md`** —— 逐项对照（含 before/after 代码），Svelte 4 旧语法也在内
- **`references/semantics.md`** —— 语义差异细讲：为什么 `$effect` 必须重设计、`$node` 与 `$derived` 的求值时机差别、借用（borrow）在迁移里什么时候会冒出来
