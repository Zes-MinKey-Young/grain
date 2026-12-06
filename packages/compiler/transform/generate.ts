// 这个包标了 `__esModule` 却没有 default 导出，所以只能具名导入：
// 默认导入在 CJS 下拿到的是 undefined（扩展就是 CJS 编译的）
import { simpleTraverse } from '../ast.js';
import type { TSESTree } from '../ast.js';

import type {
    AttributeValue,
    BindingValue,
    Element,
    Expression,
    ForBlock,
    IfBlock,
    NodeDecl,
    Root,
    Script,
    TemplateNode,
    TSProgram
} from '../types.js';
// npm 上的 typescript 是 CommonJS：ESM 里具名导入它，Node 认不出具名导出
// （打包工具会替我们转换，但发布出去的 dist 是直接被 Node 加载的）
import ts from 'typescript';

const { transpileModule, ModuleKind, ScriptTarget } = ts;

import { parseInline } from '../nodes.js';
import { ParseError } from '../errors.js';
import { applyEdits, type Edit } from '../utils.js';

import {
    analyzeScript,
    borrowCallErrors,
    borrowParamsOf,
    collectReads,
    collectWrites,
    intersects,
    untrackWarnings,
    type BorrowParam,
    type BorrowWarning,
    type FunctionLike,
    type ScriptAnalysis,
    type StateInfo
} from './analyze.js';

/**
 * 模板里所有 `{ ... }` 表达式（属性值、插值、块头、插槽绑定）。
 *
 * `analyzeScript` 只扫 `<script>` 本身，模板里的调用点（
 * `onclick={() => { changeLang(minkey, 'x') }}`）它看不到。这里补上。
 */
function templateExpressions(root: Root): Expression[] {
    const found: Expression[] = [];

    const visit = (node: unknown): void => {
        if (!node || typeof node !== 'object') return;

        const current = node as Record<string, unknown>;

        if (current.type === 'expression') {
            if (current.content) found.push(current as unknown as Expression);

            return;
        }

        // 只走已知的子节点字段 —— 别 `Object.values`，那会掉进 TS AST 里
        for (const key of ['children', 'fallback', 'branches', 'value', 'get', 'listen']) {
            const next = current[key];

            if (Array.isArray(next)) next.forEach(visit);
            else if (next && typeof next === 'object') visit(next);
        }

        // `attributes` 是 `{ onclick: {...} }` —— 表达式在**值**里，得逐项看
        const attributes = current.attributes;

        if (attributes && typeof attributes === 'object') {
            for (const value of Object.values(attributes as Record<string, unknown>)) {
                if (value && typeof value === 'object') visit(value);
            }
        }
    };

    for (const child of root.template.children) visit(child);

    return found;
}

/**
 * 函数体里写了借来参数的哪些路径（`item.a.b = v` -> `a.b`）。
 *
 * 只认"赋值 / 自增自减"，不认 `item.push(x)` 那种容器方法 —— 借来的东西通常是一项，
 * 上面不太会再有容器（真有的话退回整块刷新）。
 */
function borrowPaths(node: FunctionLike, borrows: BorrowParam[]): string[] {
    if (borrows.length === 0) return [];

    const names = new Set(borrows.map((item) => item.name));
    const found = new Set<string>();

    const pathOf = (target: TSESTree.Node): string | null => {
        let cursor: TSESTree.Node = target;
        const parts: string[] = [];

        while (cursor.type === 'MemberExpression') {
            if (!cursor.computed) {
                if (cursor.property.type !== 'Identifier') return null;

                parts.unshift(cursor.property.name);
            } else if (
                cursor.property.type === 'Literal' &&
                typeof cursor.property.value === 'string'
            ) {
                parts.unshift(cursor.property.value);
            } else {
                // `item[key]` 说不清是哪个属性
                return null;
            }

            cursor = cursor.object;
        }

        if (cursor.type !== 'Identifier' || !names.has(cursor.name)) return null;

        // `item = ...`（改局部变量本身）不算
        return parts.length === 0 ? null : parts.join('.');
    };

    simpleTraverse(node, {
        enter(child) {
            if (child.type !== 'AssignmentExpression' && child.type !== 'UpdateExpression') return;

            const target = child.type === 'AssignmentExpression' ? child.left : child.argument;
            const path = pathOf(target);

            if (path) found.add(path);
        }
    });

    return [...found];
}
import { createScopeId, isGlobal, scopeStylesheet, type StyleWarning } from './style.js';
import { createSourceMap, type Anchor, type SourceMap } from './sourcemap.js';

export interface CompileOptions {
    /** 运行时模块路径，默认 `@graints/runtime` */
    runtimeModule?: string;
    /** 文件名，参与 scope id 计算 */
    filename?: string;
    /**
     * 开发模式。
     *
     * 会往刷新函数里埋循环检测点（`guard`），循环了就在运行时抛 ——
     * 编译期抓不到的那些环（store 通知、条件分支）靠它兜底。产物会变大一点，
     * 所以只有 dev 下埋。
     */
    dev?: boolean;
}

/**
 * 一条编译提示的形状：位置 + 消息。
 *
 * 结构沿用 {@linkcode BorrowWarning}（借用规则最早用这个通道），后来 props
 * 形状检查也往这里加 —— 编辑器按 range 画波浪线，不需要知道来源。
 */
export type CompilerWarning = BorrowWarning;

export interface CompileResult {
    js: string;
    css: string;
    /**
     * 本组件的 scope id（`grain-xxxxxx`）；没有 `<style>` 或 `<style global>` 时为 null。
     *
     * 打包器用它给注入的 `<style>` 打标记，路由卸载时按它精确清理。
     */
    scopeId: string | null;
    /**
     * JS 的行级 sourcemap（映射回原始的 `.grain`）。
     *
     * 只映射"原样来自源码"的行（脚本体那些），生成出来的行留空 —— 浏览器会沿用
     * 上一段的映射。够 DevTools 显示原文件、断点落在正确的行上。
     */
    map: SourceMap | null;
    /**
     * 借用规则给出的提示（不是错误，产物照样能跑）。
     *
     * 现在有两类：派生局部变量过了有效期还在写、以及不是 `const` 声明的派生。
     * 编辑器那边读同一份（见 `packages/vscode`）。
     */
    warnings: BorrowWarning[];
    /**
     * 编译**错误**：`$borrow` 的契约被违反了。
     *
     * 两类：实参的级别不够（`$borrow(2)` 收到 level 1 的容器）、实参不是响应式路径
     * （`rename({ ... })`）。产物照样生成了，但构建那边该让它们失败。
     */
    errors: BorrowWarning[];
}

/** 一个动态片段：属于哪个元素的调度器、编号是多少、依赖哪些 state */
interface Slot {
    update: string;
    index: number;
    deps: Set<string>;
    /**
     * 片段在 `{#for}` 的行里。
     *
     * 那些 `update$N` 是 `render$X` 的局部变量 —— 行的 update / updatePath 里能用
     * （同一作用域），但**顶层函数够不到**。所以 `updateCalls` 得跳过它们，否则会生成
     * 一句 `update$19?.(5)`，运行时 ReferenceError（事件监听器里的异常被浏览器吞掉，
     * 表现就是"什么都不更新、也没有报错"）。
     *
     * 行内片段依赖外部 state 时，靠"刷整个 list"（list 会重跑每一行）覆盖。
     */
    inner?: boolean;
    /**
     * 所属的块槽位（`{#if}` / `{#for}` 那一格）。
     *
     * inner 槽位自己刷不了，但**不能就此丢掉这次刷新** —— 块重跑时它的 fragment
     * 会级联到里面所有东西。之前直接 `continue` 的后果：只有分支内部读某个变量时，
     * 块自己不被刷新，于是"外面的属性变了、里面的行一动不动"
     *（PopupOption 弹窗里的高亮不跟随就是这么来的）。
     */
    outer?: { update: string; index: number };
}

interface PendingWrapper {
    name: string;
    node: FunctionLike;
    writes: Set<string>;
    /**
     * 所在 `{#for}` 行的编号（不在行里就是 undefined）。
     *
     * 行里的处理器**必须定义在 `render$X` 内部** —— 它要访问循环变量
     * （`{#for item of items}` 里 onclick 用 `item`）。定义在顶层的话那个名字
     * 不在作用域里，运行时 ReferenceError。
     *
     * 定义内容仍要等到最后才算得出来（`updateCalls` 得等所有片段收集完），
     * 所以先在 `render$X` 里放个占位符，`wrapperStatements()` 再填回去。
     */
    row?: number;
    /**
     * 生成好的定义源码。
     *
     * 缓存起来是因为它**只能算一次**（`updateCalls` / `mutationCalls` / `guardChanges`
     * 都会改计数器、登记 edit），而 `wrapperStatements()` 之后 `this.wrappers`
     * 还会增长（`{#if}` 分支里的 `{#for}` 稍后才生成）—— 补填时要用同一份代码。
     */
    code?: string;
}

/** `render$X` 里给"行内事件处理器"留的位置，最后替换成真正的定义 */
const ROW_PLACEHOLDER = /\/\*@row:(\d+)\*\//;
/** 同一个 statements 元素里可能有多行、多个占位符，替换要全走一遍 */
const ROW_PLACEHOLDER_ALL = /\/\*@row:(\d+)\*\//g;

function rowPlaceholder(id: number): string {
    return `/*@row:${id}*/`;
}

function addAll(target: Set<string>, source: Set<string>): void {
    for (const value of source) target.add(value);
}

/** 收集一棵模板子树里出现过的所有 state 读取 */
function templateReads(node: TemplateNode): Set<string> {
    const names = new Set<string>();

    const visit = (current: TemplateNode): void => {
        // 单向绑定（模板插值 / 属性值）：读的是它的 get / 变量形式
        if (!('type' in current)) {
            const binding = current as BindingValue;
            const source = binding.get ?? binding.expression;

            if (source) addAll(names, collectReads(source.content));
            if (binding.listen) addAll(names, collectReads(binding.listen.content));

            return;
        }

        switch (current.type) {
            case 'expression':
                addAll(names, collectReads(current.content));
                break;

            case 'element':
                for (const value of Object.values(current.attributes)) {
                    for (const chunk of chunksOf(value)) {
                        if (typeof chunk !== 'string') addAll(names, collectReads(chunk.content));
                    }
                }
                current.children.forEach(visit);
                break;

            case 'IfBlock':
                addAll(names, collectReads(current.test.content));
                for (const alternate of current.alternates) {
                    if (alternate.test) addAll(names, collectReads(alternate.test.content));
                    alternate.children.forEach(visit);
                }
                current.children.forEach(visit);
                break;

            case 'ForBlock':
                addAll(names, collectReads(current.content.right));
                current.fallback?.children.forEach(visit);
                current.children.forEach(visit);
                break;
        }
    };

    visit(node);

    return names;
}

interface PropsInfo {
    /** `$props()` 调用本身的区间 */
    call: [number, number];

    /** 解构模式的区间 */
    id: [number, number] | null;
    /** 要保留的解构项（children 由 create 的参数提供，得剔掉） */
    keep: Array<[number, number]>;
    /** 解构出来的变量：局部变量名 + 它在 props 上的键名 */
    names: Array<{ name: string; key: string }>;
    /** 解构里出现过 `children`（它由 create 的第二个参数提供，得单独补一句） */
    hasChildren: boolean;
}

function isChildren(property: unknown): boolean {
    const node = property as { type?: string; key?: { type?: string; name?: string } };

    return node?.key?.type === 'Identifier' && node.key.name === 'children';
}

/** 找出 `$props()`：调用位置 + 解构模式 */
function findProps(script: Script | null): PropsInfo | null {
    if (!script) return null;

    for (const statement of script.content.body) {
        if (statement.type !== 'VariableDeclaration') continue;

        for (const declarator of statement.declarations) {
            const init = declarator.init;

            if (init?.type !== 'CallExpression') continue;
            if (init.callee.type !== 'Identifier' || init.callee.name !== '$props') continue;

            const info: PropsInfo = {
                call: init.range,
                id: null,
                keep: [],
                names: [],
                hasChildren: false
            };

            if (declarator.id.type === 'ObjectPattern') {
                const kept = declarator.id.properties.filter(
                    (property: TSESTree.Node) => !isChildren(property)
                );

                info.id = declarator.id.range;
                info.keep = kept.map((property: TSESTree.Node) => property.range);
                info.hasChildren = declarator.id.properties.some((property) =>
                    isChildren(property)
                );

                info.names = kept
                    .filter((property): property is TSESTree.Property => property.type === 'Property')
                    .map((property) => {
                        // `{ label: l = 1 }` 取 `l`，`{ label }` 取 `label`
                        const value = property.value;
                        const target = value.type === 'AssignmentPattern' ? value.left : value;
                        const name = target.type === 'Identifier' ? target.name : '';
                        const key =
                            property.key.type === 'Identifier' && !property.computed
                                ? property.key.name
                                : name;

                        return { name, key };
                    })
                    .filter((entry) => entry.name !== '');
            }

            return info;
        }
    }

    return null;
}

/** `let { value = $bindable(0) } = $props()` 里的 `value` */
interface BindableInfo {
    /** 子组件里的局部变量名 */
    name: string;
    /** props 上的键名（`{ value: v = $bindable() }` 时是 `value`） */
    prop: string;
    /** 兜底值源码；`$bindable()` 没给参数时为 `undefined` */
    fallback: string;
    /** 生成的读写对变量名 */
    binding: string;
    /** 这一项在解构里的区间（要从解构里剔掉） */
    property: [number, number];
    /** `let { ... } = $props()` 这条语句的结束位置，绑定声明插在它后面 */
    statementEnd: number;
}

/**
 * `<script>` 里有没有**顶层** `await`（函数体里的不算）。
 *
 * 有的话整个实例脚本得放进 async IIFE —— 「await 完再建模板」正是我们要的语义：
 * 数据先到，组件树后建。原来 SvelteKit 是靠 `+page.ts` 的 load 做到这一点的。
 */
function hasTopLevelAwait(block: Script | null): boolean {
    if (!block) return false;

    let found = false;

    simpleTraverse(block.content, {
        enter(node) {
            if (node.type === 'AwaitExpression') {
                found = true;

                return false;
            }

            // 函数体里的 await 由函数自己的 async 负责，跟这一层无关
            if (
                node.type === 'FunctionDeclaration' ||
                node.type === 'FunctionExpression' ||
                node.type === 'ArrowFunctionExpression'
            ) {
                return false;
            }

            return undefined;
        }
    });

    return found;
}

/**
 * `<script onmount>` 末尾是不是 `return () => {...}`（卸载时清理）。
 *
 * 只认**最后一个顶层语句**：写在前面的 `return` 本来就跑不到（它会把 `create`
 * 提前返回掉，连组件外壳都建不出来），所以不去猜它想干嘛。
 */
function onmountReturnsCleanup(content: TSProgram): boolean {
    const last = content.body[content.body.length - 1];

    return last?.type === 'ReturnStatement' && last.argument != null;
}

/** 找出 `$props()` 解构里用 `$bindable(...)` 声明的项 */
function findBindables(block: Script, source: string): BindableInfo[] {
    const found: BindableInfo[] = [];

    for (const statement of block.content.body) {
        if (statement.type !== 'VariableDeclaration') continue;

        for (const declarator of statement.declarations) {
            const init = declarator.init;

            if (init?.type !== 'CallExpression') continue;
            if (init.callee.type !== 'Identifier' || init.callee.name !== '$props') continue;
            if (declarator.id.type !== 'ObjectPattern') continue;

            for (const property of declarator.id.properties) {
                if (property.type !== 'Property') continue;
                if (property.value.type !== 'AssignmentPattern') continue;

                const right = property.value.right;

                if (right.type !== 'CallExpression') continue;
                if (right.callee.type !== 'Identifier' || right.callee.name !== '$bindable') continue;
                if (property.value.left.type !== 'Identifier') continue;

                const name = property.value.left.name;
                const key =
                    property.key.type === 'Identifier' && !property.computed ? property.key.name : name;
                const argument = right.arguments[0];

                found.push({
                    name,
                    prop: key,
                    fallback: argument ? source.slice(argument.range[0], argument.range[1]) : 'undefined',
                    binding: `__binding$${name}`,
                    property: property.range,
                    statementEnd: statement.range[1]
                });
            }
        }
    }

    return found;
}

/**
 * `$props<{ x: { get, set } }>()` —— 属性形状是"绑定对象"。
 *
 * 组件属性应该走 `$bindable`：普通值 + 父级 `bind:`，编译期替你接好两件事
 * （外部变化 → 刷新用到它的属性；`value = v` → 父级 set）。
 *
 * 把 `{ get, set }` 写进 props 类型就绕过了这一整套：调用方写
 * `bind:value={x}`，拿到的是一个"看着像绑定对象、但没有刷新通道"的东西 ——
 * 值能读一次，之后不动，表现是「输入框一直是空的 / 点一下才出来」。
 *
 * 只认**字面量**形状（`{ get, set }` 直接写在类型里）。类型别名引用看不到
 * 成员，这里不猜。
 */
function propsShapeWarnings(block: Script): CompilerWarning[] {
    const found: CompilerWarning[] = [];

    const keyName = (key: { type: string; name?: string; value?: unknown }): string =>
        key.type === 'Identifier' ? (key.name ?? '') : String(key.value ?? '');

    for (const statement of block.content.body) {
        if (statement.type !== 'VariableDeclaration') continue;

        for (const declarator of statement.declarations) {
            const init = declarator.init;

            if (init?.type !== 'CallExpression') continue;
            if (init.callee.type !== 'Identifier' || init.callee.name !== '$props') continue;

            const type = init.typeArguments?.params?.[0];

            if (!type || type.type !== 'TSTypeLiteral') continue;

            for (const member of type.members) {
                if (member.type !== 'TSPropertySignature') continue;

                const annotation = member.typeAnnotation?.typeAnnotation;

                if (!annotation || annotation.type !== 'TSTypeLiteral') continue;

                const keys = new Set(
                    annotation.members
                        .filter((item) => item.type === 'TSPropertySignature')
                        .map((item) => keyName(item.key as { type: string; name?: string; value?: unknown })),
                );

                // 只有 get 是只读访问器、只有 set 是只写 —— 都不算双向绑定对象
                if (!keys.has('get') || !keys.has('set')) continue;

                const name = keyName(member.key as { type: string; name?: string; value?: unknown });

                found.push({
                    start: member.range[0],
                    end: member.range[1],
                    message:
                        `prop \`${name}\` is typed as \`{ get, set }\` — ` +
                        `declare it with \`$bindable(...)\` instead: a plain value plus the parent's ` +
                        `\`bind:\` is what wires up refresh and write-back`
                });
            }
        }
    }

    return found;
}

/** `+=` -> `+`、`??=` -> `??`：把赋值运算符还原成二元运算符 */
function binaryOperator(operator: string): string {
    return operator.slice(0, -1);
}

/**
 * 能精确定位到"动了哪几行"的容器方法。
 *
 * `reverse` / `sort` / `fill` 之类的改动是全局的，没有"受影响的行"可言 —— 它们仍然
 * 走整块比对。
 */
const LIST_MUTATIONS = new Set(['push', 'pop', 'shift', 'unshift', 'splice']);

/**
 * Map / Set 上那些"按一个键就能定位到某一项"的方法。
 *
 * 数组的方法是按位置（`setAt(i, v)`），这两个是按键（`setKey(k, v)`）—— 所以只有写了
 * `with key = ...` 的 for 才认，否则说不清是哪一项，退回整块比对。
 */
const KEYED_MUTATIONS = new Set(['set', 'add', 'delete', 'clear']);

/** 这些工厂造出来的是"自己会通知改动"的容器 */
const REACTIVE_FACTORIES = new Set(['reactiveArray', 'reactiveMap', 'reactiveSet']);



/**
 * 找出用 `reactiveArray(...)` 之类声明的变量。
 *
 * 它们自己知道动了什么，所以 `for` 订阅它就行 —— 不用编译期去猜。
 */
function reactiveContainersIn(root: Root): Set<string> {
    const names = new Set<string>();

    for (const block of [root.script, root.module]) {
        if (!block) continue;

        for (const statement of block.content.body) {
            if (statement.type !== 'VariableDeclaration') continue;

            for (const item of statement.declarations) {
                const init = item.init;

                if (item.id.type !== 'Identifier') continue;
                if (init?.type !== 'CallExpression') continue;
                if (init.callee.type !== 'Identifier') continue;
                if (!REACTIVE_FACTORIES.has(init.callee.name)) continue;

                names.add(item.id.name);
            }
        }
    }

    return names;
}

/**
 * `for` 的源是不是"直接就是这个容器变量"。
 *
 * 只认 `items` —— 这样 `items.push(x)` 才能换成列表自己的 `push`。
 * `items.entries()` 也指向同一个容器，但它的每一项是 `[index, value]`：加一项会让
 * 后面所有项的索引都变，不是"追加一行"那么简单，所以它走整块比对。
 * 别的（`list.filter(...)`、`a.concat(b)`）一概不认。
 */
function sourceVariableOf(right: TSESTree.Expression): string | null {
    if (right.type === 'Identifier') return right.name;

    // `items.entries()` 也认：项是 `[下标, 值]`，而**追加 / 删末尾不动前面那些项的下标**
    // —— 所以 `push` / `pop` 依然能精确（`shift` / `unshift` / `splice` 会让所有下标
    // 变，那种走整块比对，见 mutationCalls 里的 forShifted）
    if (
        right.type === 'CallExpression' &&
        right.callee.type === 'MemberExpression' &&
        right.callee.property.type === 'Identifier' &&
        right.callee.property.name === 'entries' &&
        right.callee.object.type === 'Identifier'
    ) {
        return right.callee.object.name;
    }

    return null;
}

/**
 * 函数体里属于**这个函数自己**的 `await` 位置
 *
 * 返回的是「含 await 的那条语句」的起点，偏移相对 `node.body.range[0] + 1`
 * （也就是去掉外层花括号之后那段源码）。
 *
 * 嵌套函数里的 await 不算 —— 那是它们自己的钟，由它们自己的包装负责。
 */
function awaitFlushPoints(node: FunctionLike): number[] {
    const body = node.body;

    if (body.type !== 'BlockStatement') return [];

    const base = body.range[0] + 1;
    const points: number[] = [];

    for (const statement of body.body) {
        if (containsOwnAwait(statement)) points.push(Math.max(0, statement.range[0] - base));
    }

    return points;
}

/** 这条语句的执行路径上有没有 `await`（嵌套函数内部的不算） */
function containsOwnAwait(root: TSESTree.Node): boolean {
    let found = false;

    const walk = (node: unknown): void => {
        if (found || !node || typeof node !== 'object') return;

        const any = node as TSESTree.Node;

        if (typeof any.type !== 'string') return;
        if (any !== root && isFunctionLike(any)) return;

        if (any.type === 'AwaitExpression') {
            found = true;

            return;
        }
        for (const [key, value] of Object.entries(any)) {
            if (key === 'range' || key === 'loc' || key === 'parent') continue;

            if (Array.isArray(value)) value.forEach(walk);
            else if (value && typeof value === 'object') walk(value);
        }
    };

    walk(root);

    return found;
}

function isFunctionLike(node: TSESTree.Node): node is FunctionLike {
    return (
        node.type === 'ArrowFunctionExpression' ||
        node.type === 'FunctionExpression' ||
        node.type === 'FunctionDeclaration'
    );
}

/** `A && B && C` -> `['A', 'B', 'C']`（带括号的整体算一个条件） */
function splitAnd(node: TSESTree.Node, source: string): string[] {
    if (node.type === 'LogicalExpression' && node.operator === '&&') {
        return [...splitAnd(node.left, source), ...splitAnd(node.right, source)];
    }

    return [source.slice(node.range[0], node.range[1])];
}

/** 谓词合并出来的 if 树：一层是一个条件，叶子是要跑的槽位 */
interface ListenBranch {
    /** 走到这一步就该跑的槽位（没有更多条件了） */
    leaves: number[];
    /** 条件 -> 下一层 */
    branches: Map<string, ListenBranch>;
}

/**
 * 把一组槽位的条件链织成一棵树。
 *
 * `A && B` 和 `A && C` 共用 A 那一层，于是 A 只求一次：
 * `if (A) { if (B) { … } if (C) { … } }`
 */
function buildBranch(slots: Array<{ chain: string[] }>): ListenBranch {
    const root: ListenBranch = { leaves: [], branches: new Map() };

    slots.forEach((slot, index) => {
        let at = root;

        for (const condition of slot.chain) {
            let next = at.branches.get(condition);

            if (!next) {
                next = { leaves: [], branches: new Map() };
                at.branches.set(condition, next);
            }

            at = next;
        }

        at.leaves.push(index);
    });

    return root;
}

function emitBranch(node: ListenBranch, slots: string): string {
    const parts: string[] = [];

    for (const leaf of node.leaves) parts.push(`${slots}[${leaf}]?.();`);
    for (const [condition, child] of node.branches) {
        parts.push(`if (${condition}) { ${emitBranch(child, slots)} }`);
    }

    return parts.join(' ');
}

/** 绑定值没有 `type` 字段，表达式有 */
function isBindingValue(value: string | Expression | BindingValue): value is BindingValue {
    return typeof value === 'object' && value !== null && !('type' in value);
}

/**
 * 属性值里的文本 / 表达式片段。
 * 绑定值不算在里面 —— 它走 `bindingAttribute` 那条路。
 */
function chunksOf(value: AttributeValue | true): Array<string | Expression> {
    if (value === true || typeof value === 'string') return [];
    if (Array.isArray(value)) return value.filter((chunk) => !isBindingValue(chunk));
    if (isBindingValue(value)) return [];

    return [value];
}

/**
 * 去掉类型标注：`<script>` 里写的是 TS，产物必须是纯 JS。
 *
 * 作用于整个模块（含模板代码）而不是只转 script 片段——这样 TS 能看见
 * `B` 在模板代码里被用（`<B />` 会生成 `B.create(...)`），不会把 import 当成"只用于类型"删掉。
 */
function transpile(code: string, filename: string): string {
    const result = transpileModule(code, {
        fileName: `${filename}.ts`,
        compilerOptions: {
            target: ScriptTarget.ES2022,
            module: ModuleKind.ESNext,
            // 不改写 import / export 的写法，避免"看起来没用到"的 import 被删
            verbatimModuleSyntax: true,
            removeComments: false
        }
    });

    return result.outputText;
}

/** 首字母大写（`<Foo />`）或带点（`<Foo.Bar />`）的标签是子组件 */
function isComponentName(name: string): boolean {
    return /^[A-Z]/.test(name) || name.includes('.');
}

function escapeTemplate(text: string): string {
    return text.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
}

function isIdentifier(text: string): boolean {
    return /^[A-Za-z_$][\w$]*$/.test(text);
}

/** 子树里有没有用到这些变量 */
function mentions(node: TSESTree.Node, names: Set<string>): boolean {
    let found = false;

    simpleTraverse(node, {
        enter: (child) => {
            if (child.type === 'Identifier' && names.has(child.name)) found = true;
        }
    });

    return found;
}

/**
 * 这些变量在 `node` 里的写入是不是**全是赋值**。
 *
 * `x = v`、`x += v`、`x++` 用"新旧值比一比"就知道有没有变；
 * 但 `arr.push(v)` 改的是引用里面的内容，变量本身一直相等 ——
 * 有这种写法就别加比较，老老实实刷新，否则列表永远不会更新。
 */
/**
 * children 里的元素：不进 `children()` 的返回数组，等父建好再单独创建 ——
 * 那时候才知道插入位置（父的第 N 个内容节点前，`-1` 是末尾）。
 */
interface Deferred {
    node: Element;
    index: number;
    /** 是子组件：还要给它的 props 更新器留一格（见 `component()`） */
    props?: boolean;
}

/**
 * 把 `$untrack(...)` 从代码文本里剥掉，只留参数。
 *
 * 括号是**配对**找的，而且认字符串 / 模板字面量 —— 参数里出现括号（
 * `$untrack(Math.max(1, 2))`）、或者字符串里带括号（`$untrack(f('('))`）都不能数错。
 * 模板字面量里的 `${...}` 也递归处理：那里面照样可以写 `$untrack`。
 *
 * 没有 `$untrack` 时原样返回（绝大多数代码走这条，不花钱）。
 */
function stripUntrack(text: string): string {
    if (!text.includes('$untrack')) return text;

    let out = '';
    let at = 0;

    while (at < text.length) {
        const found = text.indexOf('$untrack', at);

        if (found < 0) {
            out += text.slice(at);

            break;
        }

        // 前面紧跟标识符字符的话是别的名字（`my$untrack`），不算
        if (found > 0 && /[\w$]/.test(text[found - 1])) {
            out += text.slice(at, found + '$untrack'.length);
            at = found + '$untrack'.length;

            continue;
        }

        out += text.slice(at, found);

        // `$untrack` 后面只允许空白，然后是 `(`
        let open = found + '$untrack'.length;

        while (open < text.length && /\s/.test(text[open])) open += 1;

        if (text[open] !== '(') {
            // 不是调用：原样留着
            out += text.slice(found, open);
            at = open;

            continue;
        }

        const close = matchingParen(text, open);

        if (close < 0) {
            // 没配上（源码不完整）：保守起见整个留下
            out += text.slice(found);

            break;
        }

        // 参数本体递归剥 —— `$untrack($untrack(x))` 也得干净
        out += stripUntrack(text.slice(open + 1, close));
        at = close + 1;
    }

    return out;
}

/** `text` 里 `open` 那个 `(` 对应的 `)`；认字符串和模板字面量，找不到返回 -1 */
function matchingParen(text: string, open: number): number {
    let depth = 0;
    let quote = '';

    for (let at = open; at < text.length; at += 1) {
        const char = text[at];

        if (quote) {
            if (char === '\\') {
                at += 1;
                continue;
            }

            if (char === quote) quote = '';

            continue;
        }

        if (char === "'" || char === '"' || char === '`') {
            quote = char;
            continue;
        }

        if (char === '(') {
            depth += 1;
            continue;
        }

        if (char === ')') {
            depth -= 1;

            if (depth === 0) return at;
        }
    }

    return -1;
}

/**
 * 把模板里所有表达式的 `raw` 剥掉 `$untrack(...)`。
 *
 * 这些原文是**直接发射**的（`() => (${node.raw})` 之类），不走 `slice()`，所以得
 * 单独处理。AST 不动 —— `content` 里仍然留着那个调用，依赖跳过和警告都靠它。
 *
 * 只走 Grain 自己的容器：TS AST 里的 `raw` 是字面量的原文（数据），碰了会改错东西。
 */
function stripUntrackRaw(root: Root): void {
    const visit = (node: unknown): void => {
        if (!node || typeof node !== 'object') return;

        const current = node as Record<string, unknown>;

        if (current.type === 'expression' && typeof current.raw === 'string') {
            current.raw = stripUntrack(current.raw);
        }

        for (const key of ['children', 'fallback', 'alternates', 'test', 'key', 'expression', 'get', 'set', 'listen']) {
            const value = current[key];

            if (Array.isArray(value)) value.forEach(visit);
            else if (value && typeof value === 'object') visit(value);
        }

        // 属性值：`{ onclick: ... }`，值可能是表达式、文本+表达式的数组、或绑定值
        const attributes = current.attributes;

        if (attributes && typeof attributes === 'object') {
            for (const value of Object.values(attributes as Record<string, unknown>)) {
                if (Array.isArray(value)) value.forEach(visit);
                else if (value && typeof value === 'object') visit(value);
            }
        }
    };

    root.template.children.forEach(visit);
}

/**
 * `<script>` 里的 `$untrack(...)` 调用：整个换成参数本体。
 *
 * 只记**最外层**那些 —— 嵌套的由 `stripUntrack` 在替换文本里递归剥掉，两条 edit
 * 也就不会重叠（`applyEdits` 要求区间不交叉）。
 *
 * 按 range 取源码的函数体走 `slice()`（那边也剥），但整段脚本是
 * `applyEdits(block.raw, ...)` 拼出来的，所以这一路必须显式补 edit。
 */
function untrackEdits(program: TSESTree.Node, source: string): Edit[] {
    const found: Edit[] = [];

    simpleTraverse(program, {
        enter(child) {
            if (
                child.type !== 'CallExpression' ||
                child.callee.type !== 'Identifier' ||
                child.callee.name !== '$untrack'
            ) {
                return;
            }

            const argument = child.arguments[0];

            found.push({
                start: child.range[0],
                end: child.range[1],
                // 没有参数（`$untrack()`）是用户写错，给个 `undefined` 至少不抛
                text: argument
                    ? stripUntrack(source.slice(argument.range[0], argument.range[1]))
                    : 'undefined'
            });

            // 嵌套的不用再记：替换文本里已经递归剥过了
            return false;
        }
    });

    return found;
}

/**
 * 这个函数里有没有**整体重赋值**（`arr = [...]`）。
 *
 * 只有它算：容器方法（`arr.push(x)` / `map.set(k, v)`）本身就被精确处理了
 * （`push` / `setKey`），整块比对省掉没问题。而整体重赋值**没有**精确处理这条路 ——
 * 它改变列表的长度和内容，只能靠整块比对。省掉就没人刷（实测
 * `arr[1].name = 'B'; arr = [...]` 里数组根本不更新）。
 *
 * 路径写入（`arr[1].name = 'B'`）也不算 —— 那是 `setPath` 的活。
 */
function hasBulkChange(node: TSESTree.Node, sources: ReadonlySet<string>): boolean {
    let found = false;

    simpleTraverse(node, {
        enter(child) {
            if (child.type !== 'AssignmentExpression' && child.type !== 'UpdateExpression') return;

            const target = child.type === 'AssignmentExpression' ? child.left : child.argument;

            // 目标**就是**变量本身（`arr`）才算；`arr[1].name` 是路径写入
            if (target.type === 'Identifier' && sources.has(target.name)) found = true;
        }
    });

    return found;
}

/**
 * 这个位置上，这个派生局部变量还算响应式吗。
 *
 * 借用是有**有效期**的（`analyzeBorrows` 算的）：过了失效点它就不再指向根上那条
 * 路径了，写它不该再刷那边。没有区间的（顶层 `$state`）一直算响应式。
 */
function borrowAlive(state: StateInfo, at: number): boolean {
    if (state.aliveTo === undefined) return true;

    return at >= (state.aliveFrom ?? 0) && at < state.aliveTo;
}

function writesAreAssignments(node: TSESTree.Node, names: Set<string>): boolean {
    if (names.size === 0) return false;

    let plain = true;

    simpleTraverse(node, {
        enter: (child) => {
            if (child.type === 'CallExpression') {
                const object = child.callee.type === 'MemberExpression' ? child.callee.object : null;

                if (object?.type === 'Identifier' && names.has(object.name)) plain = false;

                return;
            }

            if (child.type === 'AssignmentExpression') {
                // 给别的变量赋值无所谓；目标变量被赋成别的东西（obj.x、[a]）就算不了
                if (child.left.type === 'Identifier' && names.has(child.left.name)) return;
                if (mentions(child.left, names)) plain = false;

                return;
            }

            if (child.type === 'UpdateExpression') {
                if (child.argument.type === 'Identifier' && names.has(child.argument.name)) return;
                if (mentions(child.argument, names)) plain = false;
            }
        }
    });

    return plain;
}

/**
 * 语句列表：push 的时候顺手记下"这条语句对应源码哪个偏移"。
 *
 * 这么做而不是在几十个 push 点上各改一行 —— 那些点有的在 `capture()` 交换出来的
 * 临时数组上，改起来容易把 `{#for}` 的语句顺序搞乱。
 */
class StatementList extends Array<string> {
    static get [Symbol.species]() {
        return Array;
    }

    constructor(
        private readonly origin: () => number | null,
        private readonly sink: Anchor[]
    ) {
        super();
    }

    override push(...items: string[]): number {
        const offset = this.origin();

        if (offset !== null) {
            for (const item of items) this.sink.push({ text: item, offset });
        }

        return super.push(...items);
    }
}

class Generator {
    /** 收集所有语句的锚点（各个 `capture()` 出来的临时列表共用一份） */
    private anchorSink: Anchor[] = [];
    /**
     * 正在生成的模板节点在源码里的偏移。
     *
     * codegen 深度优先、按文档顺序走，"最近进入的那个节点"就是当前语句的来源；
     * `child()` 进出时保存/恢复，父节点自己的那几条语句仍然记在父节点上。
     */
    private currentOrigin: number | null = null;

    private statements: string[] = new StatementList(() => this.currentOrigin, this.anchorSink);
    /**
     * 正在生成的模板节点在源码里的偏移。
     *
     * codegen 是深度优先、按文档顺序走的，所以"最近进入的那个节点"就是当前语句的来源；
     * `child()` 进出时保存/恢复，父节点自己那几条语句仍然记在父节点上。
     */


    private slots: Slot[] = [];
    private wrappers: PendingWrapper[] = [];
    /**
     * `bind:` 的 setter。要等所有片段都收集完才知道刷新哪些，
     * 所以先记下"拿到 update 调用之后怎么渲染"。
     */
    private pendingBinds: Array<{
        name: string;
        /** `names` 是这次写入涉及到的响应式变量，用来生成"值没变就不刷新"的判断 */
        render: (updates: string, names: string[]) => string;
        writes: Set<string>;
    }> = [];
    /**
     * 简写 `listen(bus, "event", guard)` 按「总线 + 事件」分到一组。
     *
     * 同组的只挂**一次**监听：每个绑定把自己的 update 存进槽位数组
     * （运行时挂载时填），再由组里那一个 handler 按谓词决定叫谁。
     */
    private listenGroups: Array<{
        bus: string;
        event: string;
        slots: Array<{ chain: string[]; params: string[] }>;
    }> = [];
    private counter = 0;
    private wrapperCounter = 0;
    private prevCounter = 0;
    /** 当前 `{#if}` 分支里创建的组件 shell（切走时一起 dispose） */
    private branchShells: string[] | null = null;
    /** 当前分支里嵌套 `{#if}` 的清理函数要 push 到哪个数组（外层作用域的变量名） */
    private branchTearDowns: string | null = null;
    private rootName = 'update$0';
    /** `$bindable` 声明的双向绑定 prop */
    private bindables: BindableInfo[] = [];

    /** `$props<{ x: { get, set } }>()` 这类属性形状给出的提示 */
    private propsWarnings: CompilerWarning[] = [];
    /**
     * `$bindable` 变量的写入改写（SFC 绝对偏移）。
     * script 和事件包装都要用——包装是复制函数体，不改写的话子组件写不回父组件。
     */
    private bindableEdits: Edit[] = [];
    /**
     * `$props` 里 `$bindable` 的订阅（等模板建好再挂）。
     *
     * 绑定可能**没有 getter** —— `$store(x)` 就是（只有 set + listen），值靠 listen
     * 送进来。不接住的话本地变量永远停在 `$bindable` 的默认值，依赖它派生的 `$node`
     * 也就算不出东西（次侧栏切换按钮一直显示 "Select Option" 就是这么来的）。
     */
    private bindableListens: Array<{ binding: string; name: string }> = [];
    /** `componentAttribute()` 解析 `bind:` 时读到的变量（供父组件 props 更新器收集依赖） */
    private attrDeps: Set<string> | null = null;
    /** `bind:` setter 的刷新体（延后发射，见 `bindStatements()` 与 `run()`） */
    private bindFlushes: Array<{ flush: string; writes: Set<string> }> = [];
    /**
     * 落在顶层函数体内的"回调守卫"改写（见 `callbackEdits`）。
     *
     * 这些不能进全局 edit 列表：顶层函数那条 edit 会把整个声明替换掉，嵌套应用会把
     * 产物切坏。所以交给 `bodySource()` 拼进函数体里，每次 `callbackEdits(block)`
     * 开头清空。
     */
    private callbackBodyEdits: Edit[] = [];
    /**
     * 是否处在"每次重建都会重新创建"的上下文里（for 块、组件插槽）。
     * 这里面的片段不用注册——重建后旧节点就失效了，注册了只会产生无效的 update 调用。
     */
    private insideFragment = false;
    /** 正在生成插槽内容：这里的 `{expr}` 得有自己的文本节点，父组件才能刷新它 */
    private insideSlot = false;
    /** 用到了 creText */
    private needsText = false;
    /** 用到了 creBound（单向属性 / 模板插值的绑定） */
    private needsBound = false;
    /** 用到了 creList（`{#for ...}`） */
    private needsList = false;

    /**
     * 容器变量 -> 那个 `for` 产出的列表。
     *
     * 只有"of 后面直接跟着这个变量"（或它的 `entries()`）才登记 —— 改的就是这个
     * 容器，才能换成精确的 `push` / `splice` 调用。
     */
    private forSources = new Map<string, string[]>();
    /** 每个 for 在父级里的片段坐标：精确调用顶掉它之后，就别再让它 sync 一遍 */
    private forSlots = new Map<string, { update: string; index: number }>();

    /**
     * 当前正在生成的 `{#for}` 行编号（不在行里就是 null）。
     *
     * 行里的事件处理器要定义在 `render$X` 内部才能访问循环变量 —— 靠这个字段
     * 标记它们属于哪一行（见 `PendingWrapper.row`）。
     */
    private currentRow: number | null = null;

    /**
     * 当前正在生成的 `{#if}` 分支里创建的列表（`{#for}` 产出）。
     *
     * 分支被切走时要 dispose 掉它们：列表的节点是列表自己管的，分支的 fragment
     * 只记自己建的那几个，不 dispose 的话分支复活时旧行会被再插一遍。
     */
    private branchLists: string[] | null = null;

    /** 还没填回 `render$X` 的行内处理器定义（按行号）。见 `flushRowWrappers()` */
    private pendingRows = new Map<number, string[]>();
    /** 行编号自增用 */
    private rowCounter = 0;
    /** 哪些列表写了 `with key = ...`：只有它们能按键定位（Map / Set 的方法要靠这个） */
    private forKeyed = new Set<string>();
    /**
     * 哪些列表的项**带下标**（`{#for [i, x] of items.entries()}`）。
     *
     * 这种只有 `push` / `pop` 能精确 —— 别的会让所有项的下标都变。
     */
    private forShifted = new Set<string>();
    /** `reactiveArray(...)` 之类声明的变量：它们自己会通知改动 */
    private readonly reactiveContainers: Set<string>;
    /** `$props()` 解构出来的变量，生成 `setProps` 要用 */
    private propNames: Array<{ name: string; key: string }> = [];
    /**
     * `bind:this={x}` 里由它自己声明的变量名。
     *
     * 写标识符时不需要（也不该）在 `<script>` 里先声明；只有 `<script onmount>` 能看见。
     */
    private thisNames = new Set<string>();
    /** script / module 里声明过的名字（算一次就够） */
    private declared: Set<string> | null = null;
    /**
     * 已经自带刷新的顶层函数（写了 `$state` 的那些）。
     *
     * 刷新写在函数自己身上，而不是挂在调用处 —— 这样谁调用它都会刷新
     * （事件处理器、箭头函数、onmount、定时器……），也不用去改调用点的名字。
     */
    private wrappedFunctions = new Set<string>();
    /**
     * 已经被 `bodySource()` 拼进函数体里的 edit。
     *
     * 这些 edit 不能再交给全局的 `applyEdits` —— 它们跟"整段替换函数"是嵌套的，
     * 嵌套会让偏移失效，产物被切坏（实测出过 `}, e, { const: __next$3 = newValue }`）。
     */
    private innerEdits: Edit[] = [];
    /** `$bindable` 变量 -> 它的刷新函数名 */
    private refreshNames = new Map<string, string>();
    /** 待生成的刷新函数（要等片段收集完才知道刷哪些） */
    private pendingRefreshes: Array<{ name: string; deps: Set<string> }> = [];
    /** 刷新函数开头要跑的赋值（`$node` 的重算） */
    private refreshAssigns = new Map<string, string>();
    /** `$node`：源变量 -> 重算它的刷新函数 */
    private nodeTriggers: Array<{ refresh: string; deps: Set<string> }> = [];
    /** `$node` 的变量名 -> 读写对 / 刷新函数（写入改写要用） */
    private nodePairs = new Map<string, { pair: string; refresh: string; set: boolean }>();
    /** `$node` 变量 -> 它的 `get` 读了哪些变量（环检测用，也决定谁来触发重算） */
    private nodeDeps = new Map<string, Set<string>>();
    /** `$node` 变量 -> 声明语句的位置（环检测报错要指到那儿） */
    private nodeSpans = new Map<string, [number, number]>();
    /** `$node` 变量的写入改写（事件处理器复制函数体时也要应用） */
    private nodeWriteEdits: Edit[] = [];
    /** `$node` 的订阅：等元素建好再挂 */
    private nodeListens: Array<{ pair: string; refresh: string }> = [];
    /** 容器的精确调用（`list.push(...)`），紧跟在原调用之后插入 */
    private mutationEdits: Edit[] = [];


    constructor(
        private source: string,
        private root: Root,
        private runtime: string,
        private analysis: ScriptAnalysis | null,
        /** 组件级样式的类名；`<style global>` 或没有样式时为 null */
        private scopeId: string | null,
        private filename: string,
        /** 开发模式：往刷新函数里埋循环检测点 */
        private dev: boolean
    ) {
        this.reactiveContainers = reactiveContainersIn(root);
    }

    run(): CompileResult {
        // 先定下根调度器的名字：bindactive 的 setter 要在最后触发它的全量刷新
        const rootName = `update$${this.counter++}`;
        this.rootName = rootName;

        // `$untrack(...)` 是编译期标记，产物里不能留 —— 赶在模板生成**之前**剥：
        // 模板表达式的原文是直接发射的（`() => (${node.raw})`），晚一步那些字符串
        // 已经拼好了。按 range 取源码的那些走 `slice()`，那边也剥
        stripUntrackRaw(this.root);

        /*
         * 先扫一遍 `$bindable`（只填 `this.bindables`，不生成代码）。
         *
         * 模板里的绑定要用它判断「`bind:xxx={某个 $bindable 变量}`」该走
         * `__binding$x.set(v)` 还是普通赋值。放在 `fragment()` 之后的话，那时
         * 模板已经生成完了，判断永远是"不是 bindable"。
         *
         * 不能用 `script()` 顶替：它会连 `body` 一起生成，而 `body` 依赖下面
         * 才有的模板更新器。
         */
        if (this.root.script) {
            const props = findProps(this.root.script);

            this.bindables = props ? findBindables(this.root.script, this.source) : [];
        }

        this.fragment(this.root.template.children, rootName);

        // script 要先处理：`$bindable` 会决定要不要 import toBinding
        // 属性形状检查：`$props<{ x: { get, set } }>()` 不算错误，但会提示
        if (this.root.script) {
            this.propsWarnings = propsShapeWarnings(this.root.script);
        }

        const parts = this.root.script ? this.script(this.root.script) : { head: [], body: '' };

        // onmount 跟 script 走同一套处理（`$state` 展开、`$props()` 换成 props），
        // 但 `script()` 会重新赋值 `bindables` / `propNames` —— onmount 里没有
        // `$props()`，于是它们被清成空：
        //
        // - 用了 `$bindable` 却没 import `toBinding`（`EasingTypeTabs` 直接抛
        //   `ReferenceError: toBinding is not defined`）
        // - `setProps` 连有哪些 prop 都不知道 → 父组件推的值不生效
        //
        // 所以先存起来，处理完 onmount 再放回去
        const scriptBindables = this.bindables;
        const scriptPropNames = this.propNames;

        const onmount = this.root.onmount ? this.script(this.root.onmount) : null;

        this.bindables = scriptBindables;
        this.propNames = scriptPropNames;

        const imported = ['creEle', 'creFragment', 'component'];
        if (this.bindables.length > 0) imported.push('toBinding');
        if (this.needsText) imported.push('creText');
        if (this.needsBound) imported.push('creBound');
        if (this.needsList) imported.push('creList');
        // 直接判断，不能靠生成实例代码时置的标志 —— import 列表比那段拼得早
        if (this.root.onmount && onmountReturnsCleanup(this.root.onmount.content)) {
            imported.push('registerCleanup');
        }
        /*
         * dev 下**无条件** import `guard`。
         *
         * 之前写的是 `pendingRefreshes.length > 0`，但模板里那些 refresh 是
         * `fragment()` 处理绑定（`templateBindableEdits`）时才登记的，可能比
         * 这一行的判断更晚 —— 于是产物里 `__refresh$9` 用了 `guard` 却没 import
         *（`Segmented` 的 `onclick={() => value = ...}` 就这么炸了）。
         *
         * 多 import 一个函数没有代价，漏一个就是运行时 ReferenceError。
         */
        if (this.dev) imported.push('guard');

        const output: string[] = [`import { ${imported.join(', ')} } from ${JSON.stringify(this.runtime)};`];

        if (this.root.module) {
            output.push('', '/* <script module> */', this.moduleScript(this.root.module));
        }

        // import / export 留在模块顶层
        if (parts.head.length > 0) output.push('', ...parts.head);
        if (onmount && onmount.head.length > 0)
            output.push('', '/* <script onmount> 的 import */', ...onmount.head);

        // 实例代码：每个组件实例各跑一遍，所以放进 create()
        const instance: string[] = [];

        if (parts.body) {
            instance.push('/* <script> */', parts.body);
        }

        // 事件包装：原函数体 + 触发受影响的片段（README 里的 `increment_$1`）
        const wrappers = this.wrapperStatements();
        if (wrappers.length > 0) instance.push('', ...wrappers);

        // bind: 的 setter
        const binds = this.bindStatements();
        if (binds.length > 0) instance.push('', ...binds);

        // setter 的刷新体：到这里 `bindStatements()` 才把要刷的名字收齐，
        // 而槽位是在模板语句里登记的 —— 所以补在 `this.statements` 末尾（下面才插入）。
        if (this.bindFlushes.length > 0) {
            this.statements.push(
                '',
                ...this.bindFlushes.map(
                    (item) => `const ${item.flush} = () => { ${this.updateCalls(item.writes)} };`
                )
            );

            this.bindFlushes = [];
        }

        // $bindable 非受控时的刷新函数
        const refreshes = this.refreshStatements();
        if (refreshes.length > 0) instance.push('', ...refreshes);

        // `bind:this={x}` 声明的变量：放在这里，模板里的赋值才够得着
        if (this.thisNames.size > 0) {
            instance.push('', `/* bind:this 声明的变量 */`, `let ${[...this.thisNames].join(', ')};`);
        }

        // 槽位数组要在元素创建之前声明——元素创建时会往里填各自的 update
        const listenSlots = this.listenSlotDeclarations();
        if (listenSlots.length > 0) instance.push('', ...listenSlots);

        // 模板语句到此才算齐（分支里的 `{#for}` 是后合并进来的），补最后一次
        this.flushRowWrappers();

        instance.push('', '/* template */', ...this.statements);

        // `$node` 的订阅：元素建好之后才挂（刷新函数要用到它们）
        if (this.nodeListens.length > 0) {
            instance.push(
                '',
                ...this.nodeListens.map((item) => `${item.pair}.listen?.(${item.refresh});`)
            );
        }

        // `$bindable` 的订阅：外部源（store / 受控父组件）送值过来时更新本地变量，
        // 再刷依赖它的东西。同样得等元素建好（刷新调用要用到那些 updater）
        for (const item of this.bindableListens) {
            const calls = this.updateCalls(new Set([item.name]));

            instance.push(
                '',
                `${item.binding}.listen?.(() => { ${item.name} = ${item.binding}.get();${
                    calls ? ` ${calls}` : ''
                } });`
            );
        }

        // 监听本身等元素都建好再挂：同一总线 + 同一事件只挂一次，谓词合并成 if 树
        const listens = this.listenRegistrations();
        if (listens.length > 0) instance.push('', '/* 合并的事件监听 */', ...listens);

        // 静态看得出来的环：直接报错，别让它过编译
        this.checkReactiveCycles();

        // 属性修改触发器：得等所有片段都收集完，才知道 props 变了要刷哪些
        const setProps = this.propsStatements();
        if (setProps.length > 0) instance.push('', ...setProps);

        // 直接在这跑：内容建好时就已经在文档里了（top-down），不需要延迟。
        // 也正因为不是函数，它跟 `<script>` 是同一层作用域 —— 双向都能看见对方的变量
        if (onmount && onmount.body) {
            // onmount 里的顶层写 $state 也算数据流动 —— 挂载完立刻安排一次刷新。
            // （里面定义的**函数**本来就有刷新，走的是 wrapper 那条路）
            const writes = collectWrites(this.root.onmount!.content);
            const reactive = [...this.reactiveWrites(writes)];
            const updates = this.updateCalls(new Set(reactive));

            if (onmountReturnsCleanup(this.root.onmount!.content)) {
                /*
                 * `<script onmount>` 末尾 `return () => {...}` = 卸载时清理。
                 *
                 * 包一层箭头 IIFE 才拿得到那个返回值 —— 直接跑的话 `return`
                 * 会把 `create` 整个返回掉，连下面的 `component(...)` 都到不了。
                 *
                 * 作用域是安全的：`bind:this` 声明的变量在**外面**（`instance`
                 * 里更早的位置）声明，IIFE 里照样能看见、能赋值。
                 */
                // 一个组件只有一个 `<script onmount>`，不需要编号
                const cleanup = '__mountCleanup';

                instance.push(
                    '',
                    '/* <script onmount> */',
                    `const ${cleanup} = (() => {`,
                    onmount.body,
                    updates ? ` ${updates}` : '',
                    '})();',
                    // `undefined` 也照传：`registerCleanup` 会忽略非函数
                    `registerCleanup(${cleanup});`
                );
            } else {
                instance.push('', '/* <script onmount> */', onmount.body, updates ? ` ${updates}` : '');
            }
        }

        // 套一层稳定的外壳：HMR 换实例时只换里面，父组件持有的引用不动
        instance.push('', `return component(${rootName}, create, __props, __children);`);

        const indent = (line: string, spaces: number) => (line ? ' '.repeat(spaces) + line : '');
        // `<script>` 里写了顶层 `await`：`create` 直接声明成 async，返回 Promise。
        // 这样模板是"await 完之后"才建的，跟 SvelteKit 的 load 语义一样（数据先于组件树）
        const async = hasTopLevelAwait(this.root.script);

        // 建一个组件实例。父组件通过 `Foo.create(props, children)` 调用。
        // `at` 是插入点：给了就把内容直接建在它里面，建树完成时已经在文档里了
        output.push(
            '',
            // `__at` 而不是 `at`：用户代码里可能有叫 at 的变量（实测撞过 `let at = 0`）
            `export ${async ? 'async ' : ''}function create(__props = {}, __children = null, __at) {`,
            ...instance.map((line) => indent(line, 2)),
            '}'
        );

        if (async) {
            // 给 router（以及将来可能的 suspense）认的标志
            output.push('create.async = true;');
        }

        output.push(
            '',
            '/** 挂到页面上。`mount.target` 留给 HMR 重新挂载用 */',
            'export default function mount(target) {',
            '  mount.target = target;',
            // 把 target 当插入点传进去：内容直接建在它里面，建树完成时就已经挂载好了
            '  return create({}, null, { parent: target, before: null });',
            '}',
            'mount.create = create;'
        );

        const stylesheet = this.root.stylesheet;
        const styleWarnings: StyleWarning[] = [];
        const css = !stylesheet
            ? ''
            : this.scopeId
              ? scopeStylesheet(stylesheet, this.scopeId, styleWarnings)
              : stylesheet.raw;

        // 模板表达式里的 `$borrow` 调用点：`analyzeScript` 只看 `<script>`，这里补上
        //（`onclick={() => { changeLang(minkey, 'x') }}` 就是这种）。
        // `$untrack` 的"里面没有响应式东西"同理 —— 它也只可能出现在模板里
        if (this.analysis) {
            for (const expression of templateExpressions(this.root)) {
                if (!expression.content) continue;

                this.analysis.errors.push(
                    ...borrowCallErrors(
                        expression.content,
                        this.analysis.functions,
                        this.analysis.states,
                        this.analysis.windows,
                        this.source
                    )
                );

                this.analysis.warnings.push(
                    ...untrackWarnings(expression.content, this.analysis.states)
                );
            }
        }

        const raw = output.join('\n');
        const js = transpile(raw, this.filename);

        return {
            js,
            css,
            scopeId: this.scopeId,
            // 行级映射：DevTools 里才能看到原始的 `.grain` 行。
            // 锚点对着转译**前**的产物找（行数一致时更准：转译会改写类型标注等文本）
            map: createSourceMap(js, this.source, this.filename, this.anchors()),
            warnings: [
            ...(this.analysis?.warnings ?? []),
            ...styleWarnings,
            ...this.propsWarnings
        ],
            errors: this.analysis?.errors ?? []
        };
    }

    // ------------------------------------------------------------ module script

    /**
     * 处理 `<script module>`：跨实例共享、直接挂在模块顶层的那段代码。
     *
     * 跟实例脚本的区别是**没有组件实例**，所以 rune 的落地方式不一样：
     *
     * - `$state(x)` -> 普通变量（模块级没有片段可刷，`level` 也就没意义）
     * - `$node(...)` -> 一对 get/listen + 一个变量，**自己订阅自己更新**
     *   （源变了就重新取值；不涉及任何 `update$N`，因为这里没有片段）
     * - `$props()` / `$bindable()` -> 报错（模块级没有 props）
     *
     * import / export 本来就该留在这一层，所以整段原样保留，只替换上面那几处。
     */
    private moduleScript(block: Script): string {
        const edits: Edit[] = [];

        const nodes = this.root.nodes.filter(
            (node) => node.statement[0] >= block.contentStart && node.statement[1] <= block.contentEnd
        );

        // `$node(...)` 参数里的宏会被 readNode 展开后整个拼进语句替换里，
        // 这里不能再应用一遍（嵌套 edit 会切坏产物）
        const consumed = (item: Edit) =>
            nodes.some((node) => item.start >= node.statement[0] && item.end <= node.statement[1]);

        // 0. 宏展开（`$read` / `$store` / 用户宏）
        edits.push(
            ...this.root.replacements.filter(
                (item) =>
                    item.start >= block.contentStart &&
                    item.end <= block.contentEnd &&
                    !consumed(item)
            )
        );

        for (const statement of block.content.body) {
            // 1. `$state(...)` -> 初始值
            if (statement.type === 'VariableDeclaration') {
                for (const item of statement.declarations) {
                    const init = item.init;

                    if (init?.type !== 'CallExpression') continue;
                    if (init.callee.type !== 'Identifier' || init.callee.name !== '$state') continue;

                    const argument = init.arguments[0];

                    edits.push({
                        start: init.range[0],
                        end: init.range[1],
                        text: argument ? this.slice(argument.range).trim() : 'undefined'
                    });
                }
            }

            // 2. 模块级没有 props
            simpleTraverse(statement as unknown as TSESTree.Node, {
                enter: (node) => {
                    if (node.type !== 'CallExpression' || node.callee.type !== 'Identifier') return;

                    const name = node.callee.name;

                    if (name !== '$props' && name !== '$bindable') return;

                    throw new ParseError(
                        `\`${name}\` has nothing to bind to in <script module> — it belongs in <script>`,
                        node.range[0],
                        node.range[1]
                    );
                }
            });
        }

        // 3. `$node(...)` 声明：模块级自己订阅
        for (const node of nodes) {
            edits.push({
                start: node.statement[0],
                end: node.statement[1],
                text: this.moduleNodeCode(node)
            });
        }

        return stripUntrack(applyEdits(block.raw, edits, block.contentStart).trim());
    }

    /** 模块级 `$node`：读写对 + 变量 + 自订阅（没有片段可刷新） */
    private moduleNodeCode(node: NodeDecl): string {
        const pair = `__node$${this.counter++}`;
        const members = [
            node.get ? `get: ${node.get}` : '',
            node.set ? `set: ${node.set}` : '',
            node.listen ? `listen: ${node.listen}` : '',
            node.unlisten ? `unlisten: ${node.unlisten}` : ''
        ].filter(Boolean);

        const code = [`const ${pair} = { ${members.join(', ')} };`];

        code.push(node.get ? `let ${node.name} = ${pair}.get();` : `let ${node.name};`);

        if (node.listen) {
            const assign = node.get ? `${node.name} = ${pair}.get();` : `${node.name} = value;`;

            code.push(`${pair}.listen?.((value) => { ${assign} });`);
        }

        return code.join('\n');
    }

    // ------------------------------------------------------------ script

    /**
     * 处理实例脚本：
     * - `head`：import / export 必须留在模块顶层（不能塞进 create() 里）
     * - `body`：其余代码放进 create()，每个组件实例各跑一遍
     * - `$state(...)` 去掉包装，`$props()` 换成 props 参数
     */
    private script(block: Script): { head: string[]; body: string } {
        const edits: Edit[] = [];

        // 0. 宏展开：script 里的宏调用换成宏返回的源码
        edits.push(
            ...this.root.replacements.filter(
                (item) => item.start >= block.contentStart && item.end <= block.contentEnd
            )
        );

        // 1. import / export 留在模块顶层
        const hoisted = block.content.body.filter(
            (statement) => statement.type === 'ImportDeclaration' || statement.type.startsWith('Export')
        );

        const head = hoisted.map((statement) => this.slice(statement.range).trim());

        for (const statement of hoisted) {
            edits.push({ start: statement.range[0], end: statement.range[1], text: '' });
        }

        // 2. `$state(...)` -> 初始值
        for (const state of this.analysis?.states.values() ?? []) {
            // 派生局部变量（`const minkey = arr[2]`）没有 `$state(...)` 调用要替换，
            // 它只是"写它等于写根上那个"的登记
            if (state.fromPath) continue;

            // 原样放初始值：`$state` 只是编译期的标记，不该改变里面东西的类型
            //（Map 就是 Map，不该变成 Proxy 包着的 reactiveMap）。
            //
            // 容器的改动由**编译期**追踪：`scores.set(k, v)` 那类调用会被换成列表
            // 自己的 `setKey(k, v)` / `removeKey(k)` / `clear()`（见 mutationCalls）。
            edits.push({ start: state.range[0], end: state.range[1], text: state.init });
        }



        // 3. `$props()` -> `props`
        const props = findProps(block);
        const bindables = props ? findBindables(block, this.source) : [];

        this.bindables = bindables;
        if (props) this.propNames = props.names;

        if (props) {
            edits.push({ start: props.call[0], end: props.call[1], text: '__props' });

            // 解构里去掉 children（跟 create() 的参数重名）和 `$bindable` 项
            if (props.id) {
                const dropped = new Set(bindables.map((bindable) => bindable.property[0]));
                const kept = props.keep
                    .filter(([from]) => !dropped.has(from))
                    .map(([from, to]) => this.source.slice(from, to))
                    .join(', ');

                edits.push({ start: props.id[0], end: props.id[1], text: `{${kept}}` });
            }

            /*
             * `children` 是从解构里剔掉的（它由 `create(__props, __children)`
             * 的第二个参数提供），但模板里那句 `{children}` / `{#if children}`
             * 仍然以裸标识符出现 —— 不补这一句就是 `ReferenceError: children is not defined`
             * （`Button.grain` 也有同样的坑，只是它没走过 children 分支）。
             */
            if (props.hasChildren) {
                edits.push({
                    start: props.call[1],
                    end: props.call[1],
                    text: '; let children = __children'
                });
            }
        }

        // 4. `$bindable` 变量的写入 -> 读写对
        this.bindableEdits = this.bindableWrites(block, bindables);
        edits.push(...this.bindableEdits);

        // 5. `$node(...)` -> 读写对 + 变量；它的写入走 setter（没有 `set` 就报错）
        edits.push(...this.nodeDeclarations(block));

        this.nodeWriteEdits = this.nodeWrites(block);
        edits.push(...this.nodeWriteEdits);

        // 5.4 匿名回调里的写入：守卫塞进回调自己的函数体。
        // 必须在 5.5 之前登记 —— 顶层函数那条 edit 会把整个声明替换掉，
        // 回调这条得先被 `bodySource()` 拼进函数体里，否则就是嵌套 edit
        edits.push(...this.callbackEdits(block));

        // 5.5 写了 `$state` 的顶层函数：刷新直接写进函数体
        edits.push(...this.functionWrappers(block));

        // 已经拼进函数体的那些 edit 从全局剔掉：嵌套 edit 会让 `applyEdits` 切坏产物
        if (this.innerEdits.length > 0) {
            const consumed = new Set(this.innerEdits);

            for (let index = edits.length - 1; index >= 0; index -= 1) {
                if (consumed.has(edits[index]!)) edits.splice(index, 1);
            }

            this.innerEdits = [];
        }

        // 6. 读写对的声明，插在 `let { ... } = $props()` 之后
        for (const bindable of bindables) {
            const { start, end } = { start: bindable.statementEnd, end: bindable.statementEnd };

            edits.push({
                start,
                end,
                text: `\nconst ${bindable.binding} = toBinding(__props[${JSON.stringify(bindable.prop)}], ${bindable.fallback});\nlet ${bindable.name} = ${bindable.binding}.get();`
            });

            this.bindableListens.push({ binding: bindable.binding, name: bindable.name });
        }

        // 7. `$untrack(...)` -> 参数本体（编译期标记，不进产物）
        //
        // 放在**最后**：它得跟前面所有 edit 比区间。`$node({ get: () => $untrack(x) })`
        // 这种外层 `$node` 的声明替换本身就覆盖了整个调用，里层再插一条就嵌套了
        //（`applyEdits` 要求区间不交叉，嵌套会让外层那条失效）。重叠的那些不用管 ——
        // `node.get` / `slice()` 取文本时已经顺手剥掉
        for (const edit of untrackEdits(block.content, this.source)) {
            const covered = edits.some((other) => edit.start >= other.start && edit.end <= other.end);

            if (!covered) edits.push(edit);
        }

        return { head, body: applyEdits(block.raw, edits, block.contentStart).trim() };
    }

    /**
     * `$bindable` 变量的写入，两条路分开走：
     *
     * ```js
     * a++;
     * // ->
     * if (__binding$a.external) __binding$a.set(a + 1);        // 受控：值归父组件管，只推过去
     * else { const __next$1 = a + 1; if (__next$1 !== a) { a = __next$1; __refresh$a(); } }
     * ```
     */
    private bindableWrites(block: Script, bindables: BindableInfo[]): Edit[] {
        if (bindables.length === 0) return [];

        const byName = new Map(bindables.map((bindable) => [bindable.name, bindable]));
        const edits: Edit[] = [];
        let nextCounter = 0;

        /** 每个变量一个"刷新依赖它的片段"的函数，片段收集完之后才生成 */
        const refreshOf = (name: string): string => this.refreshForBindable(name);

        /** 这次写入：变量名、新值的表达式、读写对 */
        const readWrite = (
            node: TSESTree.Node
        ): { name: string; value: string; binding: string } | null => {
            if (node.type === 'AssignmentExpression') {
                if (node.left.type !== 'Identifier') return null;

                const bindable = byName.get(node.left.name);
                if (!bindable) return null;

                const right = this.slice(node.right.range);
                const value =
                    node.operator === '='
                        ? right
                        : `${node.left.name} ${binaryOperator(node.operator)} ${right}`;

                return { name: node.left.name, value, binding: bindable.binding };
            }

            if (node.type === 'UpdateExpression') {
                if (node.argument.type !== 'Identifier') return null;

                const bindable = byName.get(node.argument.name);
                if (!bindable) return null;

                return {
                    name: node.argument.name,
                    value: `${node.argument.name} ${node.operator === '++' ? '+' : '-'} 1`,
                    binding: bindable.binding
                };
            }

            return null;
        };

        simpleTraverse(block.content as unknown as TSESTree.Node, {
            enter: (node, parent) => {
                const write = readWrite(node);
                if (!write) return;

                const { name, value, binding } = write;

                // 赋值语句：展开成 if / else 两条路。
                // 非受控那一路比一下新旧值 —— 值没变就别刷新（受控那一路交给父组件的 setter 比）
                if (parent?.type === 'ExpressionStatement') {
                    const next = `__next$${++nextCounter}`;

                    edits.push({
                        start: parent.range[0],
                        end: parent.range[1],
                        text:
                            `if (${binding}.external) ${binding}.set(${value}); ` +
                            `else { const ${next} = ${value}; if (${next} !== ${name}) { ${name} = ${next}; ${refreshOf(name)}(); } }`
                    });

                    return;
                }

                // 塞在表达式里的写入（`f(a = 1)` 这种）展开不成语句，用三元
                edits.push({
                    start: node.range[0],
                    end: node.range[1],
                    text: `(${binding}.external ? ${binding}.set(${value}) : (${name} = ${value}, ${refreshOf(name)}()))`
                });
            }
        });

        return edits;
    }

    /**
     * 非受控时 `$bindable` 就是个普通变量，改完得自己刷依赖它的片段。
     *
     * script 里的写入（`bindableWrites`）和模板表达式里的写入（事件处理器
     * 里的箭头函数）共用同一个刷新函数 —— 否则同一个变量会在产物里生成
     * 两个 `__refresh$`，各自只订阅一半的片段。
     */
    private refreshForBindable(name: string): string {
        const existing = this.refreshNames.get(name);
        if (existing) return existing;

        const generated = `__refresh$${this.counter++}`;

        this.refreshNames.set(name, generated);
        this.pendingRefreshes.push({ name: generated, deps: new Set([name]) });

        return generated;
    }

    /**
     * 非受控时 `$bindable` 就是个普通变量，改完得自己刷依赖它的片段。
     * 用 function 声明（会提升），这样 script 顶层的写入也不会踩到 TDZ。
     */
    private refreshStatements(): string[] {
        return this.pendingRefreshes.map((refresh) => {
            const updates = this.updateCalls(refresh.deps);
            // `$node` 的刷新函数：先重算这个节点
            const assign = this.refreshAssigns.get(refresh.name) ?? '';
            // dev 下埋个检测点：真循环起来，运行时会抛
            // 传函数本身而不是名字：名字在每个实例里都一样，按名字计数会把"N 个实例
        // 同一帧各刷一次"误判成环（见 runtime 里 `guard` 的注释）
        // 传**函数本身**（按实例隔离；字符串键会把"N 个实例各跑一次"误判成环），
        // 第二个参数是组件文件名，报错时能直接看出是哪个组件
        const guard = this.dev
            ? `guard(${refresh.name}, ${JSON.stringify(this.filename)}); `
            : '';

            return `function ${refresh.name}() {${guard}${assign ? ` ${assign}` : ''}${updates ? ` ${updates}` : ' '}}`;
        });
    }

    /**
     * 响应式循环里**静态看得出来**的那部分。
     *
     * `$node` 之间互相依赖时，重算链自己就成环了（`x` 的 `get` 读 `y`，`y` 又读 `x`），
     * 跑起来必然停不下来 —— 这种编译期就能定下来，直接报错，别让它过编译。
     *
     * 靠运行时的条件分支或者 store 通知才成立的环抓不到（那些路径静态看不见），
     * 交给 dev 下埋的 `guard`。
     */
    private checkReactiveCycles(): void {
        if (this.nodeDeps.size === 0) return;

        const done = new Set<string>();
        const visiting = new Set<string>();
        const stack: string[] = [];

        const visit = (name: string): void => {
            if (done.has(name)) return;

            if (visiting.has(name)) {
                const cycle = [...stack.slice(stack.indexOf(name)), name];
                const [start, end] = this.nodeSpans.get(name) ?? [0, 0];

                throw new ParseError(
                    `Reactive loop: ${cycle.join(' -> ')} — each one reads the next, so recomputing never settles`,
                    start,
                    end
                );
            }

            visiting.add(name);
            stack.push(name);

            for (const read of this.nodeDeps.get(name) ?? []) {
                // 只有读的是另一个 `$node` 才可能成环：普通 $state 不会自己重算
                if (this.nodeDeps.has(read)) visit(read);
            }

            stack.pop();
            visiting.delete(name);
            done.add(name);
        };

        for (const name of this.nodeDeps.keys()) visit(name);
    }

    /**
     * 写了 `$state` 的顶层函数：把 `function later() { ... }` 换成
     * `const later = function later() { ... 刷新 }`。
     *
     * 名字不变，所以调用处一个字都不用改 —— 无论谁调用它（事件、箭头函数、onmount、
     * 定时器）都会刷新。之前只有直接挂在事件属性上的函数才带刷新。
     */
    /**
     * 写了 state 的顶层函数：包一层，末尾追加刷新调用。
     *
     * 两种形状都管：
     *
     * - `function f() {...}` —— 整句换成 `const f = function f(...) {...}`
     * - `const f = () => {...}` —— 只换箭头函数那段，`const f =` 留着
     *
     * 第二种以前漏了：只有 `FunctionDeclaration` 才包装，于是顶层箭头函数里写
     * `currentSongIndex++` 不生成任何刷新，UI 不更新。
     */
    private functionWrappers(block: Script): Edit[] {
        const edits: Edit[] = [];

        for (const [name, info] of this.analysis?.functions ?? []) {
            const node = info.node;

            if (info.declaration[0] < block.contentStart || info.declaration[1] > block.contentEnd) continue;

            const reactive = [...this.reactiveWrites(info.writes)];
            const borrows = borrowParamsOf(node);

            // 有借来的参数也得包：它自己没写响应式变量，但要把"写了哪条路径"
            // 报告给调用点（`__borrow('a.b')`）
            if (reactive.length === 0 && borrows.length === 0) continue;

            // 跟宏替换重叠就跳过：宏展开会把 `$flip('name')` 换成另一段文本，而 AST 的
            // range 是基于替换**后**的源码算的，跟 this.source（原始 + 末尾追加）基准不同。
            // 两个 edit 一起交给 applyEdits 会互相切坏（实测产物出现 `ame = name ...`）。
            // 宏 + 顶层箭头函数的组合因此仍不刷新 —— 但总比产出坏代码好。
            const clashes = this.root.replacements.some(
                (item) =>
                    item.start < info.declaration[1] && item.end > info.declaration[0]
            );

            if (clashes) continue;

            // 容器方法（`items.push(x)` / `items[i] = v`）换成列表自己的精确调用，
            // 并顶掉整块比对。这些插入紧跟原语句，所以先登记再取函数体
            const mutations = this.mutationCalls(node);

            this.mutationEdits = mutations.edits;

            // `bodySource()` 会把落在函数体里的 edit 一起拼进来，记下来，
            // 之后从全局 edit 列表里剔掉（否则嵌套应用会切坏产物）
            const [bodyFrom, bodyTo] = node.body.range;

            for (const edit of [...this.bindableEdits, ...this.nodeWriteEdits, ...mutations.edits]) {
                if (edit.start >= bodyFrom && edit.end <= bodyTo) this.innerEdits.push(edit);
            }

            const params = this.paramsOf(node, borrows);
            // 去掉外层花括号，交给 guardChanges 重新包一层
            const inner = this.bodySource(node.body.range).slice(1, -1);
            const updates = this.updateCalls(new Set(reactive), mutations.skip);

            this.mutationEdits = [];

            const body = this.guardChanges(
                reactive,
                updates,
                // 用**原始**写入名判断，不是换成根名之后的：派生局部变量
                // （`const minkey = arr[2]`）写的是 `minkey.name`，提到的是 `minkey`，
                // 换成 `arr` 之后就查不到它了 —— 而那种改动引用不变、内容变了，
                // 加上"新旧值比一比"的守卫就会把刷新挡掉
                writesAreAssignments(node, info.writes),
                inner,
                this.flushPoints(node.body.range, awaitFlushPoints(node))
            );

            // 借来的参数被写了：告诉调用点一声（它知道那条路径）
            const notices =
                borrows.length > 0
                    ? borrowPaths(node, borrows)
                          .map((path) => ` __borrow?.(${JSON.stringify(path)});`)
                          .join('')
                    : '';

            // `async` 必须留着：包出来的新函数要是丢了它，函数体里的 `await` 就是语法错误
            const async = (node as { async?: boolean }).async ? 'async ' : '';

            // `function f() {}` 要连声明一起换（箭头函数没有名字，得借 function 表达式补上）；
            // `const f = () => {}` 只换函数那段，前面的 `const f =` 原样留着
            const replacement =
                info.keyword === 'function'
                    ? `const ${name} = ${async}function ${name}(${params}) {${body}${notices}}`
                    : `${async}function ${name}(${params}) {${body}${notices}}`;

            edits.push({
                start: info.declaration[0],
                end: info.declaration[1],
                text: replacement
            });

            this.wrappedFunctions.add(name);
        }

        return edits;
    }

    /**
     * 匿名回调（`.then(x => …)`、`requestAnimationFrame(() => …)`、`setTimeout` …）：
     * 守卫插进**回调自己的函数体**。
     *
     * 只靠外层函数的守卫是不够的 —— 回调是异步跑的，外层那份快照/比对在函数返回时就
     * 做完了，那时写入还没发生（OptionBox 点开不显示：`sliding` 在 rAF 里置位，
     * class 一直没刷上）。
     *
     * 落在顶层函数体内的那些**不能**单独应用：顶层函数那条 edit 会把整个声明替换掉，
     * 嵌套应用会把产物切坏（出过 `isPlayingupdate$135?.(3); false` 这种事）。
     * 所以它们进 `callbackBodyEdits`，由 `bodySource()` 在拼函数体时一并应用。
     *
     * @returns 需要单独应用的改写（不在任何顶层函数里的那些）
     */
    private callbackEdits(block: Script): Edit[] {
        // 每个块自己算自己的：留着上一块的会把同一份 edit 应用两次（同样切坏产物）
        this.callbackBodyEdits = [];

        const outer: Edit[] = [];
        const functions = [...(this.analysis?.functions.values() ?? [])];

        /*
         * `$node` 声明里的箭头函数不算实例回调。
         *
         * `set: (v) => { total = v; }` 里的 `total = v` 是**用户写进 setter 的**，
         * 不该被当成「实例脚本里的回调写了 state」去包 `guardChanges` ——
         * 那样会改长这段源码，外层 `$node` 那条 edit 的偏移跟着错位，产物里
         * 冒出 `tal;` 这种碎片、`create` 提前闭合。
         */
        const nodeSpans = [...this.nodeSpans.values()];

        for (const info of this.analysis?.callbacks ?? []) {
            const node = info.node;

            if (node.range[0] < block.contentStart || node.range[1] > block.contentEnd) continue;

            const insideNode = nodeSpans.some(
                (range) => node.range[0] >= range[0] && node.range[1] <= range[1]
            );

            if (insideNode) continue;

            const reactive = [...this.reactiveWrites(info.writes)];
            if (reactive.length === 0) continue;

            const mutations = this.mutationCalls(node);

            this.mutationEdits = mutations.edits;

            // 表达式体（`() => (sliding = true)`）也要管
            const blockBody = node.body.type === 'BlockStatement';
            const inner = blockBody
                ? this.bodySource(node.body.range).slice(1, -1)
                : this.bodySource(node.body.range);
            const updates = this.updateCalls(new Set(reactive), mutations.skip);

            this.mutationEdits = [];

            const body = this.guardChanges(
                reactive,
                updates,
                writesAreAssignments(node, info.writes),
                inner,
                this.flushPoints(node.body.range, awaitFlushPoints(node))
            );

            const edit: Edit = {
                start: node.body.range[0],
                end: node.body.range[1],
                // 表达式体外面已经有括号了，塞 `{ … }` 会变成 `({ … })` 语法错 ——
                // 用立刻执行的函数表达式，括号随便套
                text: blockBody ? `{${body}}` : `(() => { ${body} })()`
            };

            const enclosing = functions.some(
                (item) => node.range[0] >= item.node.range[0] && node.range[1] <= item.node.range[1]
            );

            if (enclosing) this.callbackBodyEdits.push(edit);
            else outer.push(edit);
        }

        return outer;
    }

    /**
     * 写回绑定对象，并把**新值**作为表达式的值。
     *
     * ```js
     * // 不能写成 `x = pair.set(v)`
     * ```
     *
     * `set` 是用户提供的（`$node({ set: (v) => { total = v; } })`），返回值
     * 不可靠 —— 大多数人返回 `undefined`，那样 `x` 就被写成 `undefined`。
     *
     * 也不能写成 `(pair.set(v), v)`：`v` 会被求值两次，`x = next()` 这种
     * 带副作用的表达式就会跑两遍。参数只闻一次、用两次。
     */
    private writeThrough(pair: string, value: string): string {
        const param = `__write$${this.counter++}`;

        return `((${param}) => (${pair}.set(${param}), ${param}))(${value})`;
    }

    /**
     * `$node` 变量的写入：有 `set` 就走 setter，没有就报错——单向就是单向。
     *
     * ```js
     * shown = 'x';   // ->  shown = ((v) => (__node$1.set(v), v))('x'); __refresh$2();
     * shown++;       // ->  shown = ((v) => (__node$1.set(v), v))(shown + 1);
     * ```
     */
    private nodeWrites(block: Script): Edit[] {
        if (this.nodePairs.size === 0) return [];

        const edits: Edit[] = [];

        /*
         * `$node` 声明自己整条跳过。
         *
         * 它的 `set: (v) => { total = v; }` 里那个 `total` 是**用户代码**，
         * 不是"往 `$node` 变量里写" —— 一起改写会改长文本、后续 edit 偏移
         * 全错位（产物里冒出 `tal;`、`create` 提前闭合）。
         */
        const spans = [...this.nodeSpans.values()];

        for (const statement of block.content.body) {
            const inside = spans.some(
                (range) => statement.range[0] >= range[0] && statement.range[1] <= range[1]
            );

            if (inside) continue;

            simpleTraverse(statement as unknown as TSESTree.Node, {
                enter: (node, parent) => {
                    const target =
                        node.type === 'AssignmentExpression' && node.left.type === 'Identifier'
                            ? node.left.name
                            : node.type === 'UpdateExpression' && node.argument.type === 'Identifier'
                              ? node.argument.name
                              : null;

                    if (!target) return;

                    const entry = this.nodePairs.get(target);
                    if (!entry) return;

                    if (!entry.set) {
                        throw new ParseError(
                            `\`${target}\` is a one-way \`$node\` — give it a \`set\` to write through it`,
                            node.range[0],
                            node.range[1]
                        );
                    }

                    let value: string;

                    if (node.type === 'UpdateExpression') {
                        value = `${target} ${node.operator === '++' ? '+' : '-'} 1`;
                    } else {
                        const right = (node as TSESTree.AssignmentExpression).right;

                        value = this.source.slice(right.range[0], right.range[1]);
                    }

                    const assign = `${target} = ${this.writeThrough(entry.pair, value)}`;

                    if (parent?.type === 'ExpressionStatement') {
                        edits.push({
                            start: parent.range[0],
                            end: parent.range[1],
                            text: `${assign}; ${entry.refresh}();`
                        });

                        return;
                    }

                    // 塞在表达式里的写入展开不成语句，用逗号
                    edits.push({
                        start: node.range[0],
                        end: node.range[1],
                        text: `(${assign}, ${entry.refresh}())`
                    });
                }
            });
        }

        return edits;
    }

    /**
     * `$node(...)`：声明换成读写对，变量名照旧。
     *
     * 变量还是个普通变量（`{doubled}` 照常读它），刷新函数负责"重算 + 刷依赖它的片段"，
     * 所以源变量一变就调那个刷新函数（见 `updateCalls`）。
     */
    private nodeDeclarations(block: Script): Edit[] {
        const edits: Edit[] = [];

        const nodes = this.root.nodes.filter(
            (node) => node.statement[0] >= block.contentStart && node.statement[1] <= block.contentEnd
        );

        for (const node of nodes) {
            const pair = `__node$${this.counter++}`;
            const refresh = `__refresh$${this.counter++}`;
            // 没有 `get` 时值由 listener 推，得有个地方放
            const current = node.get ? null : `__current$${this.counter++}`;

            const parts: string[] = [
                node.get ? `get: ${stripUntrack(node.get)}` : `get: () => ${current}`
            ];

            if (node.set) parts.push(`set: ${stripUntrack(node.set)}`);
            if (node.unlisten) parts.push(`unlisten: ${stripUntrack(node.unlisten)}`);
            if (node.active) parts.push('active: true');

            if (node.listen) {
                const listen = stripUntrack(node.listen);

                parts.push(
                    current
                        ? `listen: (__update) => (${listen})((__value) => { if (__value !== undefined) ${current} = __value; __update(); })`
                        : `listen: ${listen}`
                );
            }

            // 订阅等元素都建好再挂（见 instance 里的 nodeListens）——
            // 这时候调的话，刷新函数里引用的 update$N 还没声明
            this.nodeListens.push({ pair, refresh });

            const lines = [
                ...(current ? [`let ${current};`] : []),
                `const ${pair} = { ${parts.join(', ')} };`,
                `let ${node.name} = ${pair}.get();`
            ];

            edits.push({ start: node.statement[0], end: node.statement[1], text: lines.join('\n') });

            // `$node(...)` 的参数里可能套着宏（`$node($read(name))`）：那段文本已经被
            // readNode 展开、拼进上面这条 edit 了，别再让全局 applyEdits 应用一遍
            for (const item of this.root.replacements) {
                if (item.start >= node.statement[0] && item.end <= node.statement[1]) {
                    this.innerEdits.push(item);
                }
            }

            this.nodePairs.set(node.name, { pair, refresh, set: Boolean(node.set) });

            const deps = node.get ? collectReads(parseInline(node.get)) : new Set<string>();

            this.nodeDeps.set(node.name, deps);
            this.nodeSpans.set(node.name, node.statement);

            this.pendingRefreshes.push({ name: refresh, deps: new Set([node.name]) });
            this.refreshAssigns.set(refresh, `${node.name} = ${pair}.get();`);
            this.nodeTriggers.push({ refresh, deps });
        }

        return edits;
    }


    /** 函数体源码；`$bindable` 的写入顺带改成读写对调用 */
    /**
     * `await` 刷新点换算成**改写后**文本里的偏移。
     *
     * `awaitFlushPoints()` 给的是相对原文的偏移，而 `bodySource()` 会应用一堆改写
     *（`$bindable` / `$node` / 容器调用 / 回调守卫），长度就变了 —— 不校正的话刷新
     * 调用会被插到标识符中间，实测切出过
     * `await Images.loaupdate$135?.(3); dAndOptimize({`。
     */
    private flushPoints(range: [number, number], points: number[]): number[] {
        const [from, to] = range;
        const edits = [
            ...this.bindableEdits,
            ...this.nodeWriteEdits,
            ...this.mutationEdits,
            ...this.callbackBodyEdits
        ].filter((edit) => edit.start >= from && edit.end <= to);

        return points.map((point) => {
            const absolute = from + point;
            let shifted = absolute;

            for (const edit of edits) {
                if (edit.start < absolute) shifted += edit.text.length - (edit.end - edit.start);
            }

            return Math.max(0, shifted - from);
        });
    }

    private bodySource(range: [number, number]): string {
        const [from, to] = range;

        // `$bindable` 的写入改写、`$node` 的写入改写、容器的精确调用、回调守卫，都算进去
        const edits = [
            ...this.bindableEdits,
            ...this.nodeWriteEdits,
            ...this.mutationEdits,
            ...this.callbackBodyEdits,
            // 模板里的箭头函数：`bindableEdits` 只覆盖 `<script>` 的语句
            ...this.templateBindableEdits(from, to)
        ];
        const inside = edits.filter((edit) => edit.start >= from && edit.end <= to);

        // edit 的偏移是**绝对**的，所以先按原样拼、再剥 `$untrack` ——
        // 反过来（先剥再拼）长度变了，偏移就对不上了
        const text =
            inside.length === 0
                ? this.source.slice(from, to)
                : applyEdits(this.source.slice(from, to), inside, from);

        return stripUntrack(text);
    }

    private wrapperStatements(): string[] {
        const output: string[] = [];
        /** 行内的那些（`{#for}` 里的事件处理器）—— 按行号分组，稍后填回 render 里 */
        const byRow = new Map<number, string[]>();

        for (const wrapper of this.wrappers) {
            const code = (wrapper.code ??= this.wrapperCode(wrapper));

            if (wrapper.row === undefined) output.push(code);
            else {
                const group = byRow.get(wrapper.row) ?? [];

                group.push(code.trimStart());
                byRow.set(wrapper.row, group);
            }
        }

        // 行内处理器的位置还不能保证都生成完了（`{:else}` 分支里的 `{#for}` 语句
        // 是在之后才合并进 `this.statements` 的），先填一轮，最后一趟再补
        this.flushRowWrappers();

        return output;
    }

    /**
     * 把还没填回去的行内处理器定义写进 `/*@row:N*\/` 占位符。
     *
     * 要调两次：`wrapperStatements()` 时「大多数」行已经生成好了，但 `{#if}`
     * 分支（尤其是 `{:else}`）里的 `{#for}` 语句是稍后才并入 `this.statements` 的，
     * 那时候占位符还不存在 —— 只填一次就会漏，产物里留下悬空的 `__handler$N`。
     * 第二次在模板语句即将插入 `instance` 之前调（见 `generate()`）。
     */
    private flushRowWrappers(): void {
        // 每次都从 `this.wrappers` 重新分组，而不是用 `wrapperStatements()` 时的
        // 快照：`{#if}` 分支里的 `{#for}` 是稍后才生成的，那时候快照里没有它们，
        // 占位符就会被替换成空串 —— handler 定义丢掉，产物里留下悬空的
        // `__handler$N`（点了 `ReferenceError`）。
        //
        // `wrapper.code` 是缓存的，重复调用不会重复生成（那边有副作用）。
        const byRow = new Map<number, string[]>();

        for (const wrapper of this.wrappers) {
            if (wrapper.row === undefined) continue;

            const group = byRow.get(wrapper.row) ?? [];

            group.push((wrapper.code ??= this.wrapperCode(wrapper)).trimStart());
            byRow.set(wrapper.row, group);
        }

        // 不能因为「没有待填的 handler」就早退：占位符也可能是**没有事件**的
        // `{#for}` 留下的，不一起清掉就会在产物里留下 `/*@row:N*/` 注释
        this.fillRowWrappers(byRow);
    }

    /**
     * 把行内事件处理器的定义填回 `render$X` 里的占位。
     *
     * 之所以绕这一圈：定义内容要等**所有**片段收集完才算得出刷新调用
     * （`updateCalls`），而 `render$X` 是在收集过程中生成的 —— 只能先占位。
     * 好在 `this.statements` 这时候还没进 `instance`，就地改还来得及。
     */
    private fillRowWrappers(byRow: Map<number, string[]>): void {
        for (let index = 0; index < this.statements.length; index += 1) {
            const line = this.statements[index];

            if (!ROW_PLACEHOLDER.test(line)) continue;

            this.statements[index] = line.replace(
                ROW_PLACEHOLDER_ALL,
                (_whole, id: string) => {
                    const group = byRow.get(Number(id));

                    // 缩进跟着 render 体内那一层（每个定义一行，防止一行太长）
                    return group ? group.join('\n  ') : '';
                }
            );
        }
    }

    /**
     * 参数列表。
     *
     * 借来的参数（`item = $borrow(2)`）只留名字 —— 默认值只是声明，产物里 `$borrow`
     * 根本不存在。末尾再挂一个隐藏参数 `__borrow`，调用点用它把刷新接进来。
     */
    private paramsOf(node: FunctionLike, borrows: BorrowParam[]): string {
        const byIndex = new Map(borrows.map((item) => [item.index, item]));
        const parts = node.params.map(
            (param, index) => byIndex.get(index)?.name ?? this.slice(param.range)
        );

        if (borrows.length > 0) parts.push('__borrow');

        return parts.join(', ');
    }

    /** 一个包装（事件处理器 / 写了 state 的函数）的定义语句 */
    private wrapperCode(wrapper: PendingWrapper): string {
        const node = wrapper.node;
        const borrows = borrowParamsOf(node);
        const params = this.paramsOf(node, borrows);
        const reactive = [...this.reactiveWrites(wrapper.writes)];

        // 直接改容器（`items.push(x)`）的话，用列表自己的精确调用顶掉整块比对。
        // 这些插入紧跟原调用（见 mutationCalls），所以先登记再取函数体
        const mutations = this.mutationCalls(node);

        this.mutationEdits = mutations.edits;

        const updates = this.updateCalls(new Set(reactive), mutations.skip);

        const head =
            node.type === 'ArrowFunctionExpression'
                ? `(${params}) =>`
                : `function ${node.id?.name ?? ''}(${params})`;

        let body: string;

        if (node.body.type === 'BlockStatement') {
            // 去掉外层花括号，交给 guardChanges 重新包一层
            const inner = this.bodySource(node.body.range).slice(1, -1);

            body = `{ ${this.guardChanges(reactive, updates, writesAreAssignments(node, wrapper.writes), inner)} }`;
        } else {
            const inner = this.bodySource(node.body.range);

            body = `{ ${this.guardChanges(reactive, updates, writesAreAssignments(node, wrapper.writes), inner)} }`;
        }

        // 借来的参数被写了：告诉调用点一声（它知道那条路径）。
        // 放末尾统一报告 —— `setPath` 只刷读了那个属性的片段，重复报告无害
        if (borrows.length > 0) {
            const notices = borrowPaths(node, borrows)
                .map((path) => ` __borrow?.(${JSON.stringify(path)});`)
                .join('');

            body = body.slice(0, -1) + notices + ' }';
        }

        return `const ${wrapper.name} = ${head} ${body};`;
    }

    /** `bind:` 的 setter：赋值 + 刷新受影响的片段（延迟到这里才能算全片段） */
    private bindStatements(): string[] {
        if (process.env.GRAIN_DEBUG_FILL) console.error('[bindStatements] pending=' + this.pendingBinds.length);

        const lines = this.pendingBinds.map((bind) => {
            const reactive = [...this.reactiveWrites(bind.writes)];

            // 刷新调用**不能在这里算**：setter 声明在模板之前（模板代码要引用它），
            // 那时 `this.slots` 还是空的 → `updateCalls` 只能返回空串，
            // 写 `bind:` 的变量时一条刷新都不发（`aspect` 的 setter 里 `if (…) { }` 空的）。
            //
            // 这里只留调用点，刷新体等模板语句登记完槽位后再补（见 `run()`）。
            // flush 只在用户交互时被调（create 之后），不会踩 TDZ。
            const flush = `__flush$${this.counter++}`;

            this.bindFlushes.push({
                flush,
                writes: bind.writes.size > 0 ? bind.writes : new Set(reactive)
            });

            return `const ${bind.name} = ${bind.render(`${flush}();`, reactive)};`;
        });

        this.pendingBinds = [];

        return lines;
    }

    /**
     * 值真的变了才刷新：`const 旧值 = x; ...写入...; if (x !== 旧值) { 刷新 }`
     *
     * `plain` 为 false（写入里有 `arr.push(v)` 之类）时不加比较 ——
     * 那种写法变量本身不会变，加了就永远不刷新了。
     */
    /**
     * 把函数体里对 `$node` 变量的写入改写成走 setter。
     *
     * `nodeWrites()` 只遍历 **`<script>` 里的语句**，模板里 `bind:` 的 setter
     *（`__bind$N`）走的是 `guardChanges`，那边原来只加刷新、不改写 ——
     * 于是 `divisorNode = Number(raw)` 只是改了普通变量，`$node` 的 `set`
     * 从来没被调用过（外层的 `applyXxx` 也就不会执行）。
     *
     * ```js
     * shown = 'x';   // ->  shown = __node$1.set('x');
     * ```
     */
    private rewriteNodeWrites(source: string): string {
        if (this.nodePairs.size === 0) return source;

        let out = source;

        for (const [name, entry] of this.nodePairs) {
            if (!entry.set) continue;

            /*
             * 只认**语句开头**的「标识符 = 右值」：
             *   · `(^|[;{}\n])(\s*)` —— 前面必须是语句边界，避开
             *     `const node = $node(...)` 的声明（那里前面是 `const `）
             *     和 `__prev = node` 这种右值（前面是 `= `）；
             *   · `(?![=])` 排除 `===`；
             *   · 右值截到 `;` 或行尾（`bind:` 的 setter 体通常就一句赋值）。
             */
            const pattern = new RegExp(
                `(^|[;{}\\n])([ \\t]*)${name}\\s*=(?![=])\\s*([^;\\n]+)`,
                'g'
            );

            out = out.replace(
                pattern,
                (
                    match: string,
                    prefix: string,
                    indent: string,
                    value: string
                ) => {
                    const trimmed = value.trim();

                    // 已经改写过就别再包一层（同一个 setter 会跑多遍）
                    if (trimmed.startsWith(`${entry.pair}.set(`)) return match;

                    /*
                     * **不能**写成 `name = pair.set(...)`。
                     *
                     * `set` 是用户提供的（`$node({ set: (v) => { total = v; } })`），
                     * 返回值不可靠 —— 大多数人写返回 `undefined`，那样 `name`
                     * 就被写成 `undefined`，接下来 `get: () => name` 传给子组件
                     * 的是空值（输入框首次渲染丢内容、写完立刻清空）。
                     */
                    return `${prefix}${indent}${name} = ${this.writeThrough(entry.pair, trimmed)}`;
                }
            );
        }

        return out;
    }

    private guardChanges(
        names: string[],
        updates: string,
        plain: boolean,
        inner: string,
        flushPoints: number[] = []
    ): string {
        // 函数体源码结尾通常已经有 `;` 或 `}`，别再补一个
        const joiner = /[;}]$/.test(inner.trim()) ? ' ' : '; ';

        if (!updates) return inner;

        /**
         * 非 `plain`：写的是 `a.b` / `map.get(k).x` 这种**路径**，没法拿"旧值"比对
         * （`scores['b']` 这种下标写法在 Map 上压根取不到东西，取一次就抛异常）。
         * 那就无条件刷新，也不需要快照。
         */
        if (!plain || names.length === 0) {
            const always = `${updates};`;

            // 函数体里有 `return`（比如 `if (!locked) { locked = true; return; }`）时，
            // 追加在**末尾**的刷新永远跑不到 —— 必须放进 `finally`
            if (/\breturn\b/.test(inner)) {
                return `try { ${this.withFlushes(inner, flushPoints, always)} } finally { ${always} }`;
            }

            return `${this.withFlushes(inner, flushPoints, always)}${joiner}${always}`;
        }

        const previous = names.map(() => `__prev$${this.prevCounter++}`);
        const pairs = previous.map((name, index) => `${name} = ${names[index]!}`).join(', ');
        const changed = names.map((name, index) => `${name} !== ${previous[index]!}`).join(' || ');

        // 刷完把快照更成当前值，下一段比的才是"上次刷到哪"
        const flush = `if (${changed}) { ${updates} } ${pairs};`;

        // 用 `let`：`await` 处刷完要重新赋值，快照跟着往前走
        const body = this.withFlushes(inner, flushPoints, flush);

        // 函数体里有 `return` 的话，末尾那段刷新是死代码（放在 `return` 后面）
        // —— 塞进 `finally`，无论怎么返回都会执行
        if (/\breturn\b/.test(inner)) {
            return `let ${pairs}; try { ${body} } finally { ${flush} }`;
        }

        return `let ${pairs}; ${body}${joiner}${flush}`;
    }

    /** 在每个 `await` 前面插一次刷新 */
    private withFlushes(inner: string, points: number[], flush: string): string {
        if (points.length === 0) return inner;

        let result = '';
        let taken = 0;

        for (const point of points) {
            const offset = Math.max(0, Math.min(point, inner.length));

            // 同一条语句里有几个 await 也只插一次
            if (offset < taken) continue;

            result += `${inner.slice(taken, offset)}${flush} `;
            taken = offset;
        }

        return result + inner.slice(taken);
    }

    /**
     * 子组件的属性修改触发器：`update.setProps(props, children)`。
     *
     * 父组件 props 变了只调这个，不重新 create —— 重新 create 会把子组件自己的 state 丢掉。
     */
    private propsStatements(): string[] {
        const changed = new Set<string>();
        const assignments: string[] = [];
        // `$bindable` 的 prop 是个绑定对象，不能直接赋给变量，下面单独处理
        const bound = new Set(this.bindables.map((bindable) => bindable.name));

        for (const entry of this.propNames) {
            if (bound.has(entry.name)) continue;

            // 父组件**没传**这个 prop 时不能把变量写成 undefined —— 那会覆盖掉
            // `$props` 解构里的默认值（`let { level = 0 } = $props()`）。
            //
            // 踩过的坑：判定线的 `level` 默认 0，父层不传时被写成 undefined，
            // 下一层算 `level + 1` 得到 NaN，而 `NaN !== NaN` 恒真 → 每次推 props
            // 都判定"变了" → 无限刷新（`Nap` 那张谱进编辑器就撞循环保护）。
            const key = JSON.stringify(entry.key);

            assignments.push(`  if ($props[${key}] !== undefined) ${entry.name} = $props[${key}];`);
            changed.add(entry.name);
        }

        // `$bindable`：只有受控（父用了 `bind:`）才跟着父的值走。
        // 父只是普通传值时，子组件自己维护，父推过来的值不再覆盖它
        for (const bindable of this.bindables) {
            assignments.push(
                `  if (${bindable.binding}.external) ${bindable.name} = ${bindable.binding}.get();`
            );
            changed.add(bindable.name);
        }

        // 先存旧值，赋完再比 —— 父推过来一样的值就不用刷新了
        const names = [...changed];
        const previous = names.map(() => `__prev$${this.prevCounter++}`);
        const body: string[] = [];

        if (names.length > 0) {
            body.push(`  const ${previous.map((name, index) => `${name} = ${names[index]}`).join(', ')};`);
        }

        body.push(...assignments);

        const updates = this.updateCalls(changed);

        // 插槽：引用没变就别重新挂，父组件已经把里面的节点刷新过了
        const slotUpdates = this.updateCalls(new Set(['children']));

        if (slotUpdates) {
            body.push('  if ($children !== undefined && $children !== __children) {');
            body.push('    __children = $children;');
            body.push(`    ${slotUpdates}`);
            body.push('  }');
        }

        if (updates) {
            const test = names.map((name, index) => `${name} !== ${previous[index]}`).join(' || ');
            /*
             * 绑定值（`{ get, set, listen }`）不能按**引用**比较：
             * 父组件每次 flush 都会重建这个对象，但如果父级压根只是
             * `setProps(同一个 props)`（比如 `listen` 通知驱动的重算），
             * 引用相同 → 判成"没变" → 子组件不刷新。
             * 所以只要有 prop 是绑定值，就无条件重算一次。
             */
            const external =
                "Object.values($props).some((v) => !!(v && typeof v === 'object' && typeof (v as any).get === 'function'))";

            body.push(
                test
                    ? `  if (${external} || ${test}) { ${updates} }`
                    : `  ${updates}`
            );
        }

        // 既没有 props 也没有插槽，就不用给父组件留这个入口了
        if (body.length === 0) return [];

        return [`${this.rootName}.setProps = ($props, $children) => {`, ...body, '};'];
    }

    /**
     * 只有 `$state` 变量的变化才由编译期写死刷新调用。
     *
     * 普通变量（比如 counter 里的 `draft`）编译期不知道它什么时候变，
     * 交给 `active` 在运行时全量 update —— 否则会多出这些没用的 update。
     */
    private reactiveWrites(writes: Set<string>): Set<string> {
        const states = this.analysis?.states;
        if (!states) return new Set();

        const kept = new Set<string>();

        for (const write of writes) {
            const root = write.split(/[.\[]/)[0];
            const state = states.get(root);

            if (!state) continue;

            // 派生局部变量：换成它对应的路径，剩下的属性接在后面 ——
            // `minkey.name` 变成 `arr[2].name`，这样才能只刷读它的片段
            if (state.fromPath) {
                kept.add(`${state.fromPath}${write.slice(root.length)}`);
            } else {
                kept.add(write);
            }
        }

        return kept;
    }

    /**
     * 写了 `writes` 里的 state 之后，需要刷新哪些片段。
     *
     * `skip` 里的是已经被精确调用（`list.push(...)`）顶掉的 for —— 再 sync 一遍就白做了。
     */
    private updateCalls(writes: Set<string>, skip?: Set<string>): string {
        const grouped = new Map<string, number[]>();

        for (const slot of this.slots) {
            // 行内的片段够不到（它是 render$X 的局部变量）—— 见 `Slot.inner`
            // 分支 / 行内部的槽位：够不到它本身，但可以刷新它所属的块，
            // 块重跑时 fragment 会级联到内部（不能直接跳过，否则内部读的变量
            // 变了没人管 —— 界面就是"外层属性动了、里面的行不动"）
            const target = slot.inner ? slot.outer : slot;

            if (!target) continue;
            if (skip?.has(`${target.update}#${target.index}`)) continue;
            if (!intersects(slot.deps, writes)) continue;

            const indices = grouped.get(target.update) ?? [];
            if (!indices.includes(target.index)) indices.push(target.index);
            grouped.set(target.update, indices);
        }

        const calls: string[] = [];

        for (const [update, indices] of grouped) {
            indices.sort((a, b) => a - b);
            // `?.()`：刷新函数是 `var` 声明的（下面会提升），所以元素还没建好时
            // 调用它也只是什么都不做，不会抛 —— 比如 `<script>` 顶层的代码
            calls.push(`${update}?.(${indices.join(', ')});`);
        }

        // `$node` 的源变量变了：重算那个节点，再由它刷自己的片段
        for (const trigger of this.nodeTriggers) {
            if (intersects(trigger.deps, writes)) calls.push(`${trigger.refresh}();`);
        }

        return calls.join(' ');
    }

    // ------------------------------------------------------------ 模板

    private fragment(children: TemplateNode[], name: string, at = '__at'): string {
        const deferred: Deferred[] = [];
        const items = this.children(children, name, deferred);

        // `var`：刷新函数要在 `<script>` 之前就能被引用到（值为 undefined，
        // 配合调用处的 `?.()` 就是安全的），否则顶层代码会踩到 TDZ
        //
        // `at` 是 create() 收进来的插入点：组件根没有自己的元素，内容直接建在它那里，
        // 于是建树完成时整棵树已经在文档里了（onmount 因此不用是个钩子）
        this.statements.push(`var ${name} = creFragment([${items.join(', ')}], ${at});`);

        // 根的直接子元素：插入位置是"根的第 N 个内容节点前"
        this.flushDeferred(deferred, name);

        return name;
    }

    /** 给每个元素挂上 scope 类名，原有 class 保留 */
    private scopedAttributes(
        attributes: Record<string, AttributeValue | true>
    ): Record<string, AttributeValue | true> {
        if (!this.scopeId) return attributes;

        const scope = this.scopeId;
        const existing = attributes['class'];

        if (existing === undefined || existing === true) return { ...attributes, class: scope };
        if (typeof existing === 'string') return { ...attributes, class: `${existing} ${scope}` };
        // class 不会是绑定值
        if (!Array.isArray(existing) && isBindingValue(existing)) {
            return { ...attributes, class: scope };
        }

        const chunks = (Array.isArray(existing) ? existing : [existing]).filter(
            (chunk) => !isBindingValue(chunk)
        );

        return { ...attributes, class: [...chunks, ` ${scope}`] };
    }

    private element(
        node: Element,
        owner: string | null,
        index: number,
        at?: string,
        /** 是 `flushDeferred` 那一路（父建好之后才创建的） */
        deferred = false
    ): string | string[] {
        return isComponentName(node.name)
            ? this.component(node, owner, index, at, deferred)
            : this.plainElement(node, at);
    }

    /**
     * 子组件：`<Foo count={count}>slot</Foo>`。
     *
     * 只 `create()` 一次。依赖的 state 变化时推新 props 给它（`setProps`），
     * 不重新 create —— 重建会把子组件自己的 state 一起丢掉。
     */
    private component(
        node: Element,
        owner: string | null,
        index: number,
        at?: string,
        /** 是 `flushDeferred` 那一路：props 更新器得手工登记（见下面的 `slot`） */
        deferred = false
    ): string[] {
        const parts: string[] = [];
        const deps = new Set<string>();

        for (const [key, value] of Object.entries(this.scopedAttributes(node.attributes))) {
            // `bind:` 属性在外层这里拿到的是**未解析**的值（`get`/`expression` 还是
            // 原始对象），读不出依赖；真正的解析在 `componentAttribute()` 里。
            // 那边解析时会把读到的变量记到 `attrDeps`，这里收口合并
            this.attrDeps = new Set();

            parts.push(this.componentAttribute(key, value));

            if (this.attrDeps && this.attrDeps.size > 0) addAll(deps, this.attrDeps);

            this.attrDeps = null;

            // 绑定值走的是 bindingAttribute，但它 getter 读的变量同样是依赖：
            // 那些变量变了，父组件要把新的绑定推给子组件
            if (value !== true && !Array.isArray(value) && isBindingValue(value)) {
                const getter = value.get ?? value.expression;
                if (getter) addAll(deps, collectReads(getter.content));

                continue;
            }

            // `bind:x` 简写（没写 `={...}`）：依赖就是父组件那个同名局部变量。
            // 不记的话 deps 为空 -> 不生成 props 更新器 -> 子组件回写了父组件也推不回去
            if (key.startsWith('bind:') && value === true) {
                const target = key.slice('bind:'.length);
                if (target !== 'this') deps.add(target);

                continue;
            }

            for (const chunk of chunksOf(value)) {
                if (typeof chunk !== 'string') addAll(deps, collectReads(chunk.content));
            }
        }

        const propsCode = `{${parts.join(', ')}}`;

        // 插槽只建一次；里面的 updater 记下来，父组件推 props 之前先刷它们
        let slotCode = 'null';
        let slotUpdaters: string[] = [];

        if (node.children.length > 0) {
            const saved = this.insideSlot;
            this.insideSlot = true;

            let items: string[] = [];
            let statements: string[] = [];

            try {
                [items, statements] = this.capture(() => this.children(node.children, null));
            } finally {
                this.insideSlot = saved;
            }

            // 静态文本是字符串字面量，剩下的是可以刷新的 updater
            slotUpdaters = items.filter((item) => item !== 'null' && !item.startsWith('"'));
            this.statements.push(...statements);

            const slotName = `slot$${this.counter++}`;
            this.statements.push(`const ${slotName} = () => [${items.join(', ')}];`);

            slotCode = slotName;
        }

        const name = `update$${this.counter++}`;

        // 直接创建并指定插入位置：内容建在目标位置，onmount 也就在文档里跑
        // （以前是父的 buildChildren 里调，那时父还在 fragment 里）
        this.statements.push(
            `const ${name} = ${node.name}.create(${propsCode}, ${slotCode}${
                at ? `, ${at}` : ''
            });`
        );

        // 在 `{#if}` 分支里建的组件：分支切走时要一起 dispose（退订 listen、
        // 让组件内部清理）。不登记的话旧实例会一直挂在事件总线上。
        if (this.branchShells) this.branchShells.push(name);

        // 没有依赖（或不在能注册片段的上下文里）：建一次就完事
        if (deps.size === 0 || !owner) return [name];

        // 有依赖：属性更新器占 children 的下一个编号，props 变了只推 props，不重建
        const updater = `props$${this.counter++}`;
        const refresh = slotUpdaters.map((item) => `${item}();`).join(' ');

        // `var` 而不是 `const`：刷新函数可能在它定义之前就被叫到（`$node` 的
        // `listen` 在 create 期间就会立刻回调一次），配合 `?.()` 就是安全的
        this.statements.push(
            `var ${updater} = () => { ${refresh}${name}.setProps(${propsCode}, ${slotCode}); };`,
            `${updater}.props = true;`
        );

        // 属性更新器要在父的 children 里占一格：父刷新时靠 `update$N(index + 1)` 调它。
        //
        // 延迟挂载的组件（`deferred`）不在 children 数组里，父建树时也就注册不到它 ——
        // 由 `flushDeferred` 之后补一句 `update$parent.slot(index + 1, props$N)` 手工登记。
        // 直接按名字调（`props$N?.()`）是不行的：更新器常常定义在 `{#for}` 行的闭包里，
        // 而在外层作用域生成的刷新函数够不到它（会抛 `props$N is not defined`）。
        // 编译期依赖：写入依赖它的变量时要发 `update$parent(index + 1)`
        this.slots.push({ update: owner, index: index + 1, deps });

        // 延迟挂载的组件不在 children 数组里，父建树时注册不到这个更新器 ——
        // 补一句手工登记。直接按名字调（`props$N?.()`）是不行的：更新器可能定义在
        // `{#for}` 行的闭包里，在外层作用域生成的刷新函数够不到它
        //（会抛 `props$N is not defined`）。
        if (deferred) this.statements.push(`${owner}.slot(${index + 1}, ${updater});`);

        return [name, updater];
    }

    /**
     * 组件属性：按**值**传（不是 getter）。
     * `bind:` / `bindactive:` 例外，传 `{ get, set }` 给子组件。
     */
    private componentAttribute(key: string, value: AttributeValue | true): string {
        const name = JSON.stringify(key);

        if (key.startsWith('bind:')) {
            // 子组件那边就是个普通 prop，前缀去掉（前缀只有 creEle 才认）
            const plain = key.slice('bind:'.length);

            return this.attribute(key, value, null, 0, plain).code;
        }

        if (value === true) return `${name}: true`;
        if (typeof value === 'string') return `${name}: ${JSON.stringify(value)}`;

        const chunks = chunksOf(value);

        // 单个表达式直接传值，混合的用模板字符串
        if (chunks.length === 1 && typeof chunks[0] !== 'string') {
            return `${name}: (${chunks[0].raw})`;
        }

        const parts = chunks.map((chunk) =>
            typeof chunk === 'string' ? escapeTemplate(chunk) : '${' + chunk.raw + '}'
        );

        return `${name}: \`${parts.join('')}\``;
    }

    /** 注册一个动态片段。`owner` 为 null 时（组件属性、for 块内）不用注册 */
    private registerSlot(owner: string | null, index: number, deps: Set<string>): void {
        if (owner) this.slots.push({ update: owner, index, deps });
    }

    /**
     * 生成 `bind:this`：把元素交给一个变量或者回调。
     *
     * - `bind:this={x}` —— 由 bind:this 自己声明（`let x;`），不用在 `<script>` 里先写；
     *   赋值发生在建树那一刻，所以事件监听器里能用，模板别处读得到（但可能是 undefined）
     * - `<script>` 里已经声明过 `x` 就只赋值，不另起一个 —— 这是给"模板里别的地方
     *   （箭头函数、`bind:` 的 get/set）也要用"留的路：写 `let box: HTMLDivElement;`
     *   让 TS 知道类型，赋值交给 bind:this
     * - `bind:this={(el) => ...}` —— 不声明变量，元素挂上时把它当参数传进去跑
     */
    private thisAttribute(binding: BindingValue): { code: string; slot: boolean } {
        const expression = binding.expression;

        if (!expression) return { code: '"this": undefined', slot: false };

        const node = expression.content;

        if (node.type === 'Identifier') {
            // 标识符指向一个函数时是回调形式：`bind:this={grab}` 会在建好元素时调 grab(el)。
            // 注意不能用 handler() 的包装版：回调是建树过程中跑的，那时候根调度器还没建出来，
            // 包装里追加的刷新调用会踩 TDZ（"Cannot access ... before initialization"）
            if (this.analysis?.functions.has(node.name)) {
                return { code: `"this": ${node.name}`, slot: false };
            }

            // 否则由 bind:this 自己声明这个变量（script 里已经声明过就只赋值）
            if (!this.scriptNames().has(node.name)) this.thisNames.add(node.name);

            return { code: `"this": ($el) => { ${node.name} = $el; }`, slot: false };
        }

        // 别的写法都当成回调：元素建好时传进去
        return { code: `"this": (${expression.raw})`, slot: false };
    }

    /** `<script>` / `<script module>` 里已经声明过的名字 */
    private scriptNames(): Set<string> {
        if (this.declared) return this.declared;

        const names = new Set<string>();

        for (const block of [this.root.script, this.root.module]) {
            if (!block) continue;

            simpleTraverse(block.content as unknown as TSESTree.Node, {
                enter: (node) => {
                    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier') {
                        names.add(node.id.name);
                    } else if (
                        (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') &&
                        node.id?.type === 'Identifier'
                    ) {
                        names.add(node.id.name);
                    } else if (node.type === 'ImportDefaultSpecifier' || node.type === 'ImportSpecifier') {
                        names.add(node.local.name);
                    }
                }
            });
        }

        return (this.declared = names);
    }

    /**
     * 生成 `bind:` 属性。
     *
     * 绑定值是 grain 自己的语法，解析阶段已经拆成 { expression, get, set, listen, active }：
     * - `get` 当 getter；没写就用变量形式自动生成（`{count}` -> `() => (count)`）
     * - `set` 的主体内联进产物，末尾追加 update 调用（跟事件包装一个套路）；
     *   没写就生成一个赋值（`{count}` -> `count = $value`）
     * - `listen` 原样传下去；`listen(bus, name, guard)` 展开成挂事件监听的代码
     * - `active` 传给运行时：setter 跑完之后主动跑一次 getter
     *
     * 两种形式可以混着写：`{count, active}` 就是"变量 + 主动 getter"。
     */
    private bindingAttribute(
        name: string,
        binding: BindingValue,
        owner: string | null,
        slotIndex: number
    ): { code: string; slot: boolean } {
        const get = binding.get ?? binding.expression;

        if (!get) {
            /**
             * 没有 getter：值由 listener 提供（`update(新值)`），运行时存下来当 getter 的结果。
             * 所以这里**不能**生成 `get` —— 生成了就把 listener 喂的值盖住了。
             * 连 listener 都没有、或者 listener 提供不了值的写法，编译期已经报过。
             */
            // 连 listener 都没有的写法编译期已经报错了，这里兜个底
            if (!binding.listen) return { code: `${name}: { set: ($value) => $value }`, slot: false };

            const parts: string[] = [];

            if (binding.set) {
                const written = this.setterFrom(binding.set);
                const setterName = `__bind$${this.counter++}`;

                // 没有 getter，所以 setter 的"最终值"就是它拿到的那个值；
                // 刷新依赖 set 自己写了哪些 state，其余刷新全靠 listener 那次 update
                this.pendingBinds.push({
                    name: setterName,
                    /*
                     * `$node` 的写入改写放在 `guardChanges` **之后**：
                     * 它内部按 `flushPoints`（原始 body 的偏移）插刷新，
                     * 先改长度会让偏移全错位、产物被切碎。
                     */
                    render: (updates, names) =>
                        `(${written.param}) => { ${this.rewriteNodeWrites(this.guardChanges(names, updates, written.plain, written.body))} return ${written.param}; }`,
                    writes: written.writes
                });

                parts.push(`set: ${setterName}`);
            } else {
                parts.push('set: ($value) => $value');
            }

            parts.push(`listen: ${this.listenSource(binding.listen.content)}`);

            if (binding.unlisten)
                parts.push(`unlisten: ${this.getterSource(binding.unlisten.content)}`);

            if (binding.active) parts.push('active: true');

            return { code: `${name}: { ${parts.join(', ')} }`, slot: false };
        }

        const getter = this.getterSource(get.content);
        const setter = `__bind$${this.counter++}`;
        const written = binding.set
            ? this.setterFrom(binding.set)
            : this.shorthandSetter(get, collectReads(get.content));

        this.pendingBinds.push({
            name: setter,
            // setter 把最终值返回：子组件 `x = binding.set(v)` 拿到的就是父组件的值
            // （`$node` 的写入改写在 `guardChanges` 之后，理由同上）
            render: (updates, names) =>
                `(${written.param}) => { ${this.rewriteNodeWrites(this.guardChanges(names, updates, written.plain, written.body))} return (${getter})(); }`,
            writes: written.writes
        });

        const parts = ['external: true', `get: ${getter}`, `set: ${setter}`];

        if (binding.listen) parts.push(`listen: ${this.listenSource(binding.listen.content)}`);
        if (binding.unlisten)
            parts.push(`unlisten: ${this.getterSource(binding.unlisten.content)}`);
        if (binding.active) parts.push('active: true');

        // get 读了哪些变量 -> 那些变量变化时精确重跑这个 getter
        const reads = collectReads(get.content);

        this.registerSlot(owner, slotIndex, reads);

        // 同一批 reads 也是**父组件 props 更新器**的依赖：不记的话
        // `bind:currentOption={aspect}` 这类组件的 props 更新器 dep 为空，
        // 压根不会生成，改值之后子组件收不到（按钮文字不跟着变）。
        if (this.attrDeps) addAll(this.attrDeps, reads);

        return { code: `${name}: { ${parts.join(', ')} }`, slot: true };
    }

    /** 用户自己写的 `set`：参数名和主体都搬进产物，写过的变量拿去算 update 调用 */
    /**
     * `bind:xxx={someVar}` 这种简写形式的 setter。
     *
     * 两种情况：
     *   · `someVar` 是本组件的 `$bindable` —— 写回必须走 `__binding$x.set(v)`，
     *     否则只改了本地变量，父级永远收不到（`<input bind:value={value}>` 写在
     *     `$bindable` 组件里就是这种）；
     *   · 普通变量 —— 直接赋值。
     */
    private shorthandSetter(
        get: { raw: string },
        writes: Set<string>
    ): { param: string; body: string; writes: Set<string>; plain: boolean } {
        const target = get.raw.trim();
        const bindable = this.bindables.find((item) => item.name === target);

        if (bindable) {
            return {
                param: '$value',
                body: `${bindable.binding}.set($value); `,
                writes,
                // 写的是绑定对象，没法拿旧值比对
                plain: false
            };
        }

        return {
            param: '$value',
            body: `${get.raw} = $value; `,
            writes,
            // 简写形式生成的是一句赋值；`bind:value={obj.x}` 这种不是，比较不出来
            plain: isIdentifier(target)
        };
    }

    private setterFrom(set: Expression): {
        param: string;
        body: string;
        writes: Set<string>;
        plain: boolean;
    } {
        const node = set.content;

        if (!isFunctionLike(node)) {
            // 不是函数就当成一个可调用的 setter，写没写到响应式变量看不出来
            return { param: '$value', body: `(${set.raw})($value); `, writes: new Set(), plain: false };
        }

        const { param, body } = this.setterSource(node);
        const writes = collectWrites(node);

        return { param, body, writes, plain: writesAreAssignments(node, writes) };
    }

    /** getter：`() => target.value` 这样的箭头函数，或者干脆就是一个表达式 */
    private getterSource(get: TSESTree.Node): string {
        if (!isFunctionLike(get)) return `() => (${this.slice(get.range)})`;

        const body = get.body;

        return body.type === 'BlockStatement'
            ? `() => ${this.slice(body.range)}`
            : `() => (${this.slice(body.range)})`;
    }

    /** setter：参数名用用户写的那个，主体搬进产物 */
    private setterSource(set: FunctionLike): { param: string; body: string } {
        const first = set.params[0];
        const param = first?.type === 'Identifier' ? first.name : '$value';
        const body = set.body;

        // 块体：去掉花括号，语句原样搬进来（update 调用会追加在后面）
        if (body.type === 'BlockStatement') {
            return { param, body: this.slice([body.range[0] + 1, body.range[1] - 1]) };
        }

        return { param, body: `${this.slice(body.range)}; ` };
    }

    /**
     * `listen`：
     * - 自己写的 `(update) => {...}` 原样传下去
     * - `listen(eventBus, eventName)` / `listen(eventBus, eventName, guard)` 展开成挂事件监听的代码，
     *   没有 `addEventListener` 就用 `on`
     * - 谓词（guard）可省：省了就是恒真，事件来了直接 update
     */
    private listenSource(listen: TSESTree.Node): string {
        const call = listen.type === 'CallExpression' ? listen : null;

        if (!call || call.callee.type !== 'Identifier' || call.callee.name !== 'listen') {
            return this.slice(listen.range);
        }

        const [bus, event, guard] = call.arguments;
        if (!bus || !event) return this.slice(listen.range);

        const busText = this.slice(bus.range);
        const eventText = this.slice(event.range);

        let index = this.listenGroups.findIndex((item) => item.bus === busText && item.event === eventText);

        if (index < 0) {
            this.listenGroups.push({ bus: busText, event: eventText, slots: [] });
            index = this.listenGroups.length - 1;
        }

        const group = this.listenGroups[index];
        const slot = group.slots.length;

        group.slots.push(this.guardChain(guard));

        // 不在这儿挂监听：把 update 存进槽位，等所有元素建好由组里那一个 handler 统一处理
        return `(update) => { __listen$${index}[${slot}] = update; }`;
    }

    /**
     * 谓词 -> 条件链。
     *
     * `(ev) => A && B` 拆成 `['A', 'B']`——公共前缀（A）就能在同组里共用一个 `if`。
     * 拆不开的（块体、不是函数字面量）整条当一个条件，用 `$event` 调它。
     */
    private guardChain(guard: TSESTree.Node | undefined): { chain: string[]; params: string[] } {
        if (!guard) return { chain: [], params: [] };

        if (guard.type === 'ArrowFunctionExpression' || guard.type === 'FunctionExpression') {
            const first = guard.params[0];
            const name = first?.type === 'Identifier' ? first.name : null;

            // 表达式体的 && 链能拆；块体没法拆，整条当谓词
            if (guard.body.type !== 'BlockStatement') {
                return { chain: splitAnd(guard.body, this.source), params: name ? [name] : [] };
            }
        }

        return { chain: [`(${this.slice(guard.range)})($event)`], params: [] };
    }

    /** 槽位数组的声明：得在元素创建之前（元素创建时会往里填 update） */
    private listenSlotDeclarations(): string[] {
        return this.listenGroups.map((_group, index) => `const __listen$${index} = [];`);
    }

    /** 每组挂一次监听，handler 里是合并好的 if 树 */
    private listenRegistrations(): string[] {
        return this.listenGroups.map((group, index) => {
            const slots = `__listen$${index}`;

            // 各槽位的谓词可能给事件参数起了不同的名字，这里统一绑到 $event 上
            const names = [...new Set(group.slots.flatMap((slot) => slot.params))].filter(
                (name) => name !== '$event'
            );
            const bindings = names.map((name) => `const ${name} = $event;`).join(' ');

            const body = emitBranch(buildBranch(group.slots), slots);
            const handler = `($event) => { ${bindings} ${body} }`;

            return (
                `const $bus$${index} = (${group.bus}); ` +
                `($bus$${index}.addEventListener ?? $bus$${index}.on)` +
                `.call($bus$${index}, ${group.event}, ${handler});`
            );
        });
    }

    /**
     * @param at 插入点 `{ parent, index }` 的源码；不给就由父 appendChild 进去
     */
    private plainElement(node: Element, at?: string): string {
        const name = `update$${this.counter++}`;
        const deferred: Deferred[] = [];
        const items = this.children(node.children, this.insideFragment ? null : name, deferred);

        const props: string[] = [];
        let propIndex = 0;

        for (const [key, value] of Object.entries(this.scopedAttributes(node.attributes))) {
            const attribute = this.attribute(key, value, name, items.length + propIndex);
            if (attribute.slot) propIndex += 1;
            props.push(attribute.code);
        }

        this.statements.push(
            `var ${name} = creEle(${JSON.stringify(node.name)}, {${props.join(', ')}}, [${items.join(', ')}]${
                at ? `, ${at}` : ''
            });`
        );

        // 嵌套元素：父已经建好，现在能算插入位置了
        this.flushDeferred(deferred, name);

        return name;
    }

    /** 父建好之后，把它的嵌套元素逐个创建出来（带插入位置） */
    private flushDeferred(deferred: Deferred[], parent: string): void {
        for (const item of deferred) {
            this.element(
                item.node,
                parent,
                item.index,
                `{ parent: ${parent}, index: ${item.index} }`,
                item.props
            );
        }
    }

    /**
     * 生成一个属性。`owner` 为 null 时不注册动态片段（组件整体重建，内部片段没意义）。
     * `slot` 表示它占用了一个动态片段编号。
     */
    private attribute(
        key: string,
        value: AttributeValue | true,
        owner: string | null,
        slotIndex: number,
        /** 写进产物里的键名。组件属性会去掉 `bind:` 前缀——前缀只有 creEle 才认 */
        outputKey = key
    ): { code: string; slot: boolean } {
        const name = JSON.stringify(outputKey);

        // `bind:checked` 这种**没写 `={...}`** 的简写：绑到父组件**同名局部变量**。
        //
        // HTML 里布尔属性不写值就是 true（下面那条），但 `bind:` 的语义是双向绑定 ——
        // 简写应该等价于 `bind:checked={checked}`。按字面量 true 处理的话子组件一上来
        // 就是 true（`PlayButton` 就是这么写的，于是播放按钮初始显示成暂停按钮）。
        //
        // 得放在 `value === true` 那条之前，否则永远轮不到这里。
        if (key.startsWith('bind:') && value === true) {
            const target = key.slice('bind:'.length);

            // `bind:this` 没有"同名变量"这回事，跳过
            if (target !== 'this') {
                // setter 走 `pendingBinds`：它是在**槽位都登记完**之后才渲染的，
                // 那时候才知道要刷哪些片段。当场拼出来的话刷新调用是空的 ——
                // 子组件回写时父组件不刷，按钮就"点了没反应"。
                const setterName = `__bind$${this.counter++}`;

                this.pendingBinds.push({
                    name: setterName,
                    render: (updates, names) =>
                        `($value) => { ${this.guardChanges(
                            names,
                            updates,
                            true,
                            `${target} = $value;`
                        )} return (() => (${target}))(); }`,
                    writes: new Set([target])
                });

                return {
                    code: `${name}: { external: true, get: () => (${target}), set: ${setterName} }`,
                    slot: false
                };
            }
        }

        if (value === true) return { code: `${name}: true`, slot: false };
        if (typeof value === 'string') return { code: `${name}: ${JSON.stringify(value)}`, slot: false };

        const chunks = chunksOf(value);
        const expressions = chunks.filter((chunk): chunk is Expression => typeof chunk !== 'string');

        if (key === 'bind:this') {
            return this.thisAttribute(value as BindingValue);
        }

        if (key.startsWith('bind:')) {
            return this.bindingAttribute(name, value as BindingValue, owner, slotIndex);
        }

        // 普通属性也可以写绑定值（`title={ get: ..., listen: ... }`）：单向，不往回写
        if (!Array.isArray(value) && isBindingValue(value)) {
            return { code: `${name}: ${this.boundSource(value)}`, slot: false };
        }

        if (key.startsWith('on')) {
            const expression = expressions[0];

            return { code: `${name}: ${expression ? this.handler(expression) : 'undefined'}`, slot: false };
        }

        const parts = chunks.map((chunk) =>
            typeof chunk === 'string' ? escapeTemplate(chunk) : '${' + chunk.raw + '}'
        );

        const deps = new Set<string>();
        for (const expression of expressions) addAll(deps, collectReads(expression.content));

        if (owner) this.slots.push({ update: owner, index: slotIndex, deps });

        // 单个表达式直接交原值：模板字符串会把 `false` 变成 "false"，
        // 而布尔属性只认假值（运行时的 applyProp 靠 `false` 来 removeAttribute），
        // 于是 `disabled={!ready}` 会永远是真、按钮一直点不动
        if (chunks.length === 1 && typeof chunks[0] !== 'string') {
            const expression = chunks[0] as Expression;

            return { code: `${name}: () => (${expression.raw})`, slot: Boolean(owner) };
        }

        return { code: `${name}: () => \`${parts.join('')}\``, slot: Boolean(owner) };
    }

    /** 事件处理器：复制原函数体，末尾追加受影响的片段刷新 */
    private handler(expression: Expression): string {
        const node = expression.content;

        if (node.type === 'Identifier') {
            const info = this.analysis?.functions.get(node.name);

            if (info) {
                // 写了 state 的函数会自带刷新（见 functionWrappers），直接用它。
                // 这里按写入判断而不是查 wrappedFunctions —— 模板先于 script() 处理，
                // 那时候那张表还是空的
                //
                // **不要**直接用 `info.writes`：那份是 script 阶段按"语句"收的，
                // 漏掉了写在 `if` / 循环体内的赋值（`function lock() { if (!locked) { locked = true } }`
                // 这种就会被判成"没写任何 state"），于是事件处理器不刷新任何槽位，
                // 表现就是"点了没反应"。这里重新做一次完整遍历。
                const writes = collectWrites(info.node);

                if ([...this.reactiveWrites(writes)].length > 0) return node.name;

                const name = `${node.name}_$${++this.wrapperCounter}`;
                this.wrappers.push({ name, node: info.node, writes, row: this.currentRow ?? undefined });
                return name;
            }
        }

        if (node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression') {
            const name = `__handler$${this.counter++}`;

            this.wrappers.push({ name, node, writes: collectWrites(node), row: this.currentRow ?? undefined });

            return name;
        }

        return expression.raw;
    }

    /**
     * @param deferred 给了就把元素移出返回数组、记到这里（调用方在父建好后逐个创建）。
     *                 不给就照旧 —— 元素留在数组里，由父 appendChild 进去。
     */
    private children(nodes: TemplateNode[], owner: string | null, deferred?: Deferred[]): string[] {
        const items: string[] = [];

        for (const node of nodes) {
            // 元素（普通标签 / 组件）单独建：它要一个插入位置，而位置只有父建好才知道
            if (deferred && 'type' in node && node.type === 'element') {
                // **必须先占位**：它虽然单独发射，但数组下标要和模板里的位置对齐。
                // 不占位的话后面每个孩子都会往前挤一格 —— 连续两个元素会拿到同一个
                // index，插到同一个参照节点前面，顺序就反了（进度条跑到按钮左边就是
                // 这么来的）。运行时跳过 `null`，但它仍然占着那个下标。
                const element = node as Element;
                const component = isComponentName(element.name);

                deferred.push({ node: element, index: items.length, props: component });
                items.push('null');

                // 组件的 props 更新器也要占一格（见 `component()`）：父刷新它用的是
                // `update$parent(index + 1)`，而组件体是单独发射的、不在数组里 ——
                // 不给它留位，那个下标就会指到后面那个孩子身上
                if (component) items.push('null');

                continue;
            }

            const code = this.child(node, items.length, owner);
            if (code === null) continue;

            // 子组件会返回两项：实例本身 + 属性更新器
            if (Array.isArray(code)) items.push(...code);
            else items.push(code);
        }

        return items;
    }

    /**
     * 单向绑定：普通属性 / 模板插值用的绑定值（`{ get: ..., listen: ... }`）。
     *
     * 产物是 `creBound(render, listen, unlisten)`：render 给出值（不给就是"值由
     * listen 推"），listen 决定什么时候重跑——编译期不需要知道依赖是什么，所以
     * 跨模块的 store 也能驱动它。跟 `bind:` 的区别是不往回写。
     *
     * `unlisten` 是配套的清理函数：重新订阅之前、组件卸载时各执行一次。
     */
    private boundSource(binding: BindingValue): string {
        const getter = binding.get ?? binding.expression;
        const render = getter ? this.getterSource(getter.content) : 'null';
        const listen = binding.listen ? this.listenSource(binding.listen.content) : null;
        const unlisten = binding.unlisten
            ? this.getterSource(binding.unlisten.content)
            : null;

        this.needsBound = true;

        const args = [render];

        if (listen || unlisten) args.push(listen ?? 'undefined');
        if (unlisten) args.push(unlisten);

        return `creBound(${args.join(', ')})`;
    }

    /** 语句锚点（sourcemap 用） */
    private anchors(): Anchor[] {
        return this.anchorSink;
    }

    private child(node: TemplateNode, index: number, owner: string | null): string | string[] | null {
        // 模板插值里的绑定值：`{ listen: (update) => ... }`
        if (!('type' in node)) return this.boundSource(node as BindingValue);

        const saved = this.currentOrigin;

        const range = (node as { range?: [number, number] }).range;

        if (range) this.currentOrigin = range[0];

        const result = this.childAt(node, index, owner);

        this.currentOrigin = saved;

        return result;
    }

    private childAt(node: TemplateNode, index: number, owner: string | null): string | string[] | null {
        // `child()` 已经判过一次；这里是为了让 TS 收窄类型
        if (!('type' in node)) return this.boundSource(node as BindingValue);

        switch (node.type) {
            case 'comment':
                return null;

            case 'text':
                return JSON.stringify(node.content);

            case 'expression':
                // 插槽里的表达式要插到子组件里去，没有父元素能挂它的片段，
                // 所以给它一个自己的文本节点，父组件拿到返回值就能刷新
                if (this.insideSlot) {
                    const name = `update$${this.counter++}`;

                    this.needsText = true;
                    this.statements.push(`const ${name} = creText(() => (${node.raw}));`);

                    return name;
                }

                if (owner) this.slots.push({ update: owner, index, deps: collectReads(node.content) });
                return `() => (${node.raw})`;

            case 'element':
                return this.element(node, owner, index);

            case 'IfBlock':
                return this.ifBlock(node, index, owner);

            case 'ForBlock':
                return this.forBlock(node, index, owner);
        }
    }

    private ifBlock(node: IfBlock, index: number, owner: string | null): string {
        const deps = templateReads(node);
        const slotBase = this.slots.length;

        /** 每个分支一个 render：建树语句全收在里面，条件成立时才跑 */
        const branches: Array<{ test: string | null; render: string; keepalive: boolean }> = [];

        /**
         * 分支内容的**直接子节点**上写了 `grain:keepalive` 时，切走不销毁，
         * 下次切回来复用同一份（默认行为是像 Svelte 那样销毁重建）。
         */
        const isKeepalive = (children: TemplateNode[]): boolean =>
            children.some(
                (child) =>
                    'type' in child &&
                    child.type === 'element' &&
                    Boolean(child.attributes && 'grain:keepalive' in child.attributes)
            );

        const plan = (test: string | null, children: TemplateNode[]) => {
            const render = `__ifBranch$${this.counter++}`;
            const frag = `__ifFrag$${this.counter++}`;

            // 关键：分支内容 capture 出来，**不进 create 层** —— 这样子组件不会
            // 在条件为假时被实例化（以前就是这样把 `operationList` 还没赋值、
            // `selectedNote` 还是 null 的组件提前建了出来）
            // owner 用这一分支自己的 fragment：不传的话分支里的**子组件**拿不到
            // props 更新器（`component()` 里 `!owner` 直接返回），父组件改值之后
            // 子组件永远收不到（PopupOption 的 label 不跟着变）。
            //
            // 引用 `__ifFrag$N` 是安全的：它虽然在本函数里声明，但生成的刷新调用
            // 都走 `Slot.outer` 映射回 if 块（`updateCalls` 不会直接发 `__ifFrag$N`）。
            // 每个 if 块用**自己**的一组列表：嵌套 if 不能复用外层的数组，
            // 否则内层切分支时会把外层分支里的 `creList` 一起 dispose 掉
            //（表现：点一个无关的开关，同分支里 `{#for}` 那排按钮整排消失）
            const outerLists = this.branchLists;
            const outerShells = this.branchShells;
            const outerTearDowns = this.branchTearDowns;
            const lists: string[] = [];
            const shells: string[] = [];
            // 嵌套 `{#if}` 的清理函数会 push 到这个数组里（它在**本分支作用域**，
            // 所以内层能在自己的 IIFE 里把 `__ifTearDown$N` 交出来）
            const subs = `__ifSubs$${this.counter++}`;

            this.branchLists = lists;
            this.branchShells = shells;
            this.branchTearDowns = subs;

            let captured: [string[], string[]];

            try {
                captured = this.capture(() => this.children(children, frag), false);
            } finally {
                this.branchLists = outerLists;
                this.branchShells = outerShells;
                this.branchTearDowns = outerTearDowns;
            }

            const [items, statements] = captured;

            const body = statements.length > 0 ? `${statements.join('\n')}\n` : '';
            // 用两个注释节点圈出这一支的范围。分支内部的 `{#if}` 换过节点之后，
            // `nodes` 快照就过期了（里面还是创建时那几个），切走时按快照删会漏。
            const startAnchor = `__ifStart$${this.counter++}`;
            const endAnchor = `__ifEnd$${this.counter++}`;
            const cleanups = [
                ...lists.map((list) => `${list}?.dispose?.();`),
                ...shells.map((shell) => `${shell}?.dispose?.();`),
                `${subs}.forEach((tearDown) => tearDown?.());`,
                // 按 anchor 范围删：不管这期间内部换过多少次节点，范围都是准的
                `let __node = ${startAnchor};`,
                'while (__node) {',
                '    const __next = __node.nextSibling;',
                '    __node.parentNode?.removeChild(__node);',
                `    if (__node === ${endAnchor}) break;`,
                '    __node = __next;',
                '}'
            ].join(' ');

            branches.push({ test, render, keepalive: isKeepalive(children) });

            return [
                `    const ${render} = () => {`,
                // 必须在 statements 之前：内层 IIFE 执行时就会往里 push
                `        const ${subs} = [];`,
                ...(body ? body.split('\n').map((line) => (line ? `        ${line}` : line)) : []),
                // 先建内容：子组件是 **append 到 fragment 末尾** 的（运行时
                // buildChildren 里 `before: null`），先把 anchor 放进去的话它们
                // 会跑到 `end` 之后，范围就圈不住。建完再把 start 插最前、end 追末尾。
                `        const ${frag} = creFragment([${items.join(', ')}]);`,
                `        const ${startAnchor} = document.createComment("if");`,
                `        const ${endAnchor} = document.createComment("/if");`,
                `        ${frag}.el.insertBefore(${startAnchor}, ${frag}.el.firstChild);`,
                `        ${frag}.el.appendChild(${endAnchor});`,
                `        return {`,
                `            frag: ${frag},`,
                `            nodes: Array.from(${frag}.el.childNodes),`,
                `            start: ${startAnchor},`,
                `            end: ${endAnchor},`,
                // 分支被切走时把这一支**真正**销毁：列表、组件、嵌套块、按范围删节点
                `            dispose: () => { ${cleanups} }`,
                `        };`,
                '    };'
            ].join('\n');
        };

        const renders = [plan(node.test.raw, node.children)];

        for (const alternate of node.alternates) {
            renders.push(plan(alternate.test ? alternate.test.raw : null, alternate.children));
        }

        // 块内的片段改由分支 fragment 刷新（重跑子闭包），create 层不再直接调它们
        // 分支内部的槽位够不到自己，但记下所属的块：它依赖的变量变了要刷这一块
        for (const slot of this.slots.slice(slotBase)) {
            slot.inner = true;

            if (owner) slot.outer = { update: owner, index };
        }

        if (owner) this.slots.push({ update: owner, index, deps });

        const cache = `__ifCache$${this.counter++}`;

        // `if (t0) which = 0; else if (t1) which = 1; else which = 2;`
        const choose = branches
            .map((branch, i) => {
                if (i === 0) return `if (${branch.test}) __which = 0;`;

                return branch.test === null ? `else __which = ${i};` : `else if (${branch.test}) __which = ${i};`;
            })
            .join(' ');

        const tearDown = `__ifTearDown$${this.counter++}`;
        // 外层分支的清理数组：内层 IIFE 里把 tearDown 交出去，外层切走时一起调
        const outerSubs = this.branchTearDowns;

        return [
            '(() => {',
            ...renders,
            `    const ${cache} = [];`,
            `    const __renders$ = [${branches.map((branch) => branch.render).join(', ')}];`,
            // 写了 grain:keepalive 的分支切走时不销毁
            `    const __keepalive$ = [${branches.map((branch) => String(branch.keepalive)).join(', ')}];`,
            '    let __prevWhich = -1;',
            `    const ${tearDown} = () => {`,
            '        if (__prevWhich >= 0 && !__keepalive$[__prevWhich]) {',
            `            ${cache}[__prevWhich]?.dispose?.();`,
            `            ${cache}[__prevWhich] = undefined;`,
            '        }',
            '        __prevWhich = -1;',
            '    };',
            ...(outerSubs ? [`    ${outerSubs}.push(${tearDown});`] : []),
            '    return () => {',
            '        let __which = -1;',
            `        ${choose}`,
            // 一支都不命中（典型的 `{#if flag}` + flag=false）也必须先销毁上一支：
            // 早退的话 `__prevWhich` 还停在旧的编号上、缓存项也留着，于是
            //   · 组件 / 订阅 / `{#for}` 列表全都不 dispose（关掉面板后整棵树回收不掉）
            //   · 下次条件再成立时 `__which === __prevWhich`，直接复用旧实例（不是重建）
            '        if (__which < 0) {',
            `            ${tearDown}();`,
            '            return [];',
            '        }',
            // 换了分支：默认像 Svelte 那样**销毁**上一支（dispose 列表 / 组件 / 嵌套块，
            // 再把缓存项清空，下次切回来重建）；只有写了 `grain:keepalive` 的分支例外。
            '        if (__which !== __prevWhich) {',
            `            ${tearDown}();`,
            '            __prevWhich = __which;',
            '        }',
            `        const __entry = ${cache}[__which] ??= __renders$[__which]();`,
            // 分支已经建过：重跑 fragment 的子闭包（插值刷新），节点不重建
            '        __entry.frag();',
            // 返回**当前真实**的节点范围（start..end）。
            // 不能用创建时的 `__entry.nodes` 快照：分支内部还有 `{#if}` 的话，
            // 它换过节点之后快照就过期了，父级 slot 按快照删会删到已脱离文档的
            // 旧节点，当前这批反而留下（切表达式后 EasingBox 删不掉就是这么来的）。
            '        const __nodes = [];',
            '        let __walk = __entry.start;',
            '        while (__walk) {',
            '            __nodes.push(__walk);',
            '            if (__walk === __entry.end) break;',
            '            __walk = __walk.nextSibling;',
            '        }',
            '        return __nodes;',
            '    };',
            '})()'
        ].join('\n');
    }

    /**
     * `{#for ...}`：产出一个 `creList`，自己管一段（不用每次重建）。
     *
     * 每一项被包成一个 updater（`__row$N`）：块内的片段注册到它身上，于是复用一项时
     * 只要重新绑一次循环变量再刷那些片段，DOM 不动。写了 `with key = ...` 就按 key
     * 匹配，没写就按位置 —— 两种都不重建已有的项。
     */
    private forBlock(node: ForBlock, index: number, owner: string | null): string {
        const deps = templateReads(node);
        const iter = `__iter$${this.counter++}`;
        const row = `__row$${this.counter++}`;
        const right = this.slice(node.content.right.range);
        const left = node.content.left;

        // 循环变量必须是 let：复用一项时要重新绑到新值上
        const pattern =
            left.type === 'VariableDeclaration'
                ? this.slice(left.declarations[0].id.range)
                : this.slice(left.range);

        const binding = `let ${pattern} = ${iter};`;

        // 块内的片段要注册（这一项是复用的，不是每次重建）—— 有了编号才能精确刷新
        // 记下起点，后面只挑"块内"的
        const slotBase = this.slots.length;

        // 行里的事件处理器要定义在 render 内部（才能访问循环变量）—— 打个行号，
        // 生成 render 时在那里留占位，最后填回去
        const rowId = ++this.rowCounter;
        const savedRow = this.currentRow;

        this.currentRow = rowId;

        let inner: string[];
        let innerStatements: string[];

        /*
         * 行内建的组件**不能**进外层 `{#if}` 分支的清理列表。
         *
         * 它们的更新器是 `render$X` 的局部变量，而分支的 `dispose` 定义在
         * `render` 外面 —— 直接引用会抛 `update$N is not defined`。
         * 行内的清理由 `creList` 的项负责（下面 `dispose` 里返回）。
         */
        const outerRowShells = this.branchShells;
        const rowShells: string[] = [];

        this.branchShells = rowShells;

        try {
            [inner, innerStatements] = this.capture(() => this.children(node.children, row), false);
        } finally {
            this.currentRow = savedRow;
            this.branchShells = outerRowShells;
        }

        // 块内注册的都标上：它们的 updater 是 `render$X` 的局部变量，顶层的刷新
        // 调用够不到（见 `Slot.inner`），但记下所属的块，内部依赖变了要刷这一块
        for (const slot of this.slots.slice(slotBase)) {
            slot.inner = true;

            if (owner) slot.outer = { update: owner, index };
        }

        let fallback = 'null';

        if (node.fallback) {
            // 空列表分支：整个 for 共用一份，放在 render 外面
            const [items, statements] = this.capture(() => this.children(node.fallback!.children, null));

            fallback = `() => [${items.join(', ')}]`;
            this.statements.push(...statements);
        }

        // 只有 of 后面直接是这个变量（或它的 entries()）才认：改它就能精确定位
        const source = sourceVariableOf(node.content.right);

        // 源先取一次：后面 sync、订阅都用它，避免把表达式求值两遍
        const sourceName = `__src$${this.counter++}`;
        const render = `render$${this.counter++}`;
        const list = `__list$${this.counter++}`;

        // `{#for [k, v] of map}`：项是 [键, 值] 拼出来的。`map.set(k, v)` 只给键和值，
        // 更新那一项之前得先拼回项的形状（`set.add(v)` 和普通数组用不着）
        const pair = left.type === 'ArrayPattern' ? left.elements : null;
        const names = pair
            ? pair.map((element) => (element ? this.slice(element.range) : 'undefined'))
            : [];

        // `with key = ...` 没写、而解构正好是两项（`[k, v]`）时，第一项天然就是键 ——
        // `{#for [key, value] of map}` 本来就是 Map 的写法，`[i, item] of xs.entries()`
        // 同理。不自动认的话这两个形状都得手写 `with key = key`，而漏写的后果是
        // `setKey` / `removeKey` 一条都生成不出来（静默不刷新）
        const autoKey = !node.key && names.length === 2 ? names[0] : null;

        // 键是拿循环变量算的，所以参数就是那个绑定模式
        const key = node.key
            ? `(${pattern}) => (${node.key.raw})`
            : autoKey
              ? `(${pattern}) => (${autoKey})`
              : 'null';

        const entry =
            (node.key || autoKey) && names.length === 2
                ? `(${names.join(', ')}) => [${names.join(', ')}]`
                : 'null';

        // 项带下标：`entries()` 这种，源不是容器变量本身
        const indexed = node.content.right.type !== 'Identifier';

        // 每个列表只管自己的 DOM —— 交换数组元素那件事是用户代码做的，所以同一个
        // 数组喂几个 for 都没关系
        const swapByValue = indexed;

        /**
         * 块内读了下标变量的片段，按它们挂在哪个 updater 上分组。
         *
         * 值没换、只是位置变了的时候只刷这些 —— 下标和值写在同一个插值里的话那个
         * 片段两边都读，会一起刷（`{i}:{item.id}`），分成两个插值才能真的只刷下标。
         */
        const indexGroups = new Map<string, number[]>();

        if (indexed && names.length === 2) {
            for (const slot of this.slots.slice(slotBase)) {
                if (!slot.deps.has(names[0])) continue;

                const indices = indexGroups.get(slot.update) ?? [];

                indices.push(slot.index);
                indexGroups.set(slot.update, indices);
            }
        }

        const indexRefresh = [...indexGroups]
            .map(([updater, indices]) => `${updater}(${[...indices].sort((a, b) => a - b).join(', ')});`)
            .join(' ');

        /**
         * 块内读了的**项内属性** -> 该刷哪些片段（按 updater 分组）。
         *
         * `{person.language}` 的依赖是 `person.language`，去掉循环变量那段就是 `language`。
         * `items[i].prop = v` 走 `setPath(i, 'prop')` 打到这里 —— 只刷读了那个属性的
         * 片段，行里其它部分（`Math.random()`）不重算。
         *
         * 整个项（依赖就是循环变量本身）不进任何组：那种改动没有属性可指，只能整行刷。
         */
        const valueName = names.length === 2 ? names[1] : pattern;
        const pathGroups = new Map<string, Map<string, number[]>>();

        if (valueName) {
            for (const slot of this.slots.slice(slotBase)) {
                for (const dep of slot.deps) {
                    if (dep === valueName || !dep.startsWith(`${valueName}.`)) continue;

                    // 每一层前缀都登记：`{person.meta.author}` 读到的是 `meta.author`，
                    // 而写它可能是 `setPath(i, 'meta')`（改整个 meta）也可能是
                    // `setPath(i, 'meta.author')`（借出来的参数按完整路径报告）——
                    // 两种都得刷到这个片段。以前只登记第一段，多段的匹配不上
                    const parts = dep.slice(valueName.length + 1).split('.');

                    for (let depth = 1; depth <= parts.length; depth += 1) {
                        const prop = parts.slice(0, depth).join('.');
                        const byUpdater = pathGroups.get(prop) ?? new Map<string, number[]>();
                        const indices = byUpdater.get(slot.update) ?? [];

                        if (!indices.includes(slot.index)) indices.push(slot.index);

                        byUpdater.set(slot.update, indices);
                        pathGroups.set(prop, byUpdater);
                    }
                }
            }
        }

        const pathRefresh = [...pathGroups]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([prop, byUpdater]) => {
                const calls = [...byUpdater]
                    .map(([updater, indices]) => `${updater}(${[...indices].sort((a, b) => a - b).join(', ')});`)
                    .join(' ');

                return `case '${prop}': ${calls} break;`;
            })
            .join(' ');

        this.needsList = true;
        this.branchLists?.push(list);

        // 行内容写了 `grain:keepalive`：这一轮移出列表时留着，同 key 回来直接复用
        const rowKeepalive = node.children.some(
            (child) =>
                'type' in child &&
                child.type === 'element' &&
                Boolean(child.attributes && 'grain:keepalive' in child.attributes)
        );

        this.statements.push(
            `const ${render} = (${iter}) => {`,
            `  ${binding}`,
            // 行里的事件处理器定义最后填进来。位置必须在**元素创建之前** ——
            // `creEle(..., { onclick: __handler$4 })` 会当场引用它，而 `const` 有 TDZ。
            // 内容也要等所有片段收集完才算得出刷新调用，所以只能先占位
            rowPlaceholder(rowId),
            ...innerStatements.map((line) => `  ${line}`),
            `  const ${row} = creFragment([${inner.join(', ')}]);`,
            `  return {`,
            // 拿 fragment 里的真实节点：fragment 本身一插入就摊平了，不能拿它当节点
            `    nodes: Array.from(${row}.el.childNodes),`,
            // `items[i].prop = v`：只刷这一行里读了 prop 的片段
            pathRefresh
                ? `    updatePath: (prop) => { switch (prop) { ${pathRefresh} } },`
                : '',
            // 复用这一项时把循环变量重新绑到新值上，再刷依赖它的片段（DOM 不动）。
            //
            // 项带下标时（`entries()`）特殊处理：值没换、只是位置变了的话，只有下标
            // 那一块需要更新 —— 整行重跑会把行里其它部分（比如 `Math.random()`）
            // 也一并重算
            // `force`（整块刷新 / 外层依赖变了）必须整行重跑：只刷下标的话，
            // 行里读外层变量的绑定会被跳过
            swapByValue && names.length === 2 && indexRefresh !== ''
                ? `    update: (next, index, force) => { if (!force && next[1] === ${names[1]}) { ${names[0]} = next[0]; ${indexRefresh} } else { ${pattern} = next; ${row}(); } },`
                :             `    update: (next) => { ${pattern} = next; ${row}(); },`,
            // 这一项被移出列表时销毁行内建的组件（它们的更新器只在这里可见）
            rowShells.length > 0
                ? `    dispose: () => { ${rowShells.map((shell) => `${shell}?.dispose?.();`).join(' ')} },`
                : '',
            `  };`,
            '};',
            // 只给订阅判断用（有没有 subscribe）。source 仍写 `${right}`：
            // 每次重新求值，`entries()` 这种一次性迭代器才不会被耗尽
            `const ${sourceName} = ${right};`,
            `var ${list} = creList({ render: ${render}, key: ${key}, entry: ${entry}, indexed: ${indexed}, swapByValue: ${swapByValue}, fallback: ${fallback}, keepalive: ${rowKeepalive}, source: () => ${right} });`,
            `${list}.sync(${right});`,
            // 响应式容器：订阅它的改动。编译期不一定知道谁是响应式（可能是 import 进来的），
            // 所以运行时看有没有 subscribe——连"编译期看不见的改动"也能精确更新
            `if (typeof ${sourceName}?.subscribe === 'function') ${sourceName}.subscribe((change) => ${list}.apply(change));`
        );

        // 依赖变了由父级刷新这一段 -> creList 重新取一次再比对（不是重建）
        if (owner) this.slots.push({ update: owner, index, deps });

        // 精确调用（`list.push(...)`）只给 `$state` 的容器：响应式容器有自己的订阅，
        // 两边都做就重复了。而 `$state` 变量不会是响应式容器，所以这条分得开
        if (source && this.analysis?.states.has(source)) {
            // 同一个容器可能喂给好几个 for（`items` 和 `items.entries()`），
            // 改动要同时更新它们，所以这里是一对多
            const known = this.forSources.get(source);

            if (known) known.push(list);
            else this.forSources.set(source, [list]);

            // 自动认出来的第一项也算（`{#for [k, v] of map}` 没写 `with key`）
            if (node.key || autoKey) this.forKeyed.add(list);

            // 项带下标的（`entries()`）跟普通数组不一样，见 forShifted
            if (node.content.right.type !== 'Identifier') this.forShifted.add(list);

            if (owner) this.forSlots.set(list, { update: owner, index });
        }

        return list;
    }

    /**
     * 这次写入里有没有"直接改某个 for 的容器"的调用（`items.push(x)` 之类）。
     *
     * 有就生成列表自己的精确调用，并把它对应的那次整块 sync 顶掉 —— 数组大了，
     * 每次都重新取 + 比对是灾难。
     */
    /**
     * @returns `edits` 是"紧跟在原调用之后"的插入（不是追加到函数末尾——
     * 参数里可能引用了会被后面语句改掉的变量，`nextId` 就是个例子）
     */
    /**
     * 这个位置上的语句是不是「单语句体」—— `if (x) arr.push(y)` 里那个没有花括号的体。
     *
     * 从源码往前看：语句前最后一个 token 是 `)`（if / for / while 的头）或 `else`
     * 关键字时就是。那种位置塞 `const` 会产出语法错误，得先补一层花括号。
     */
    private singleStatementBody(at: number): boolean {
        const before = this.source
            .slice(0, at)
            .replace(/\/\*[\s\S]*?\*\/\s*$/, '')
            .replace(/\/\/[^\n]*$/, '')
            .replace(/\s+$/, '');

        return before.endsWith(')') || /\belse$/.test(before);
    }

    private mutationCalls(node: TSESTree.Node): { edits: Edit[]; skip: Set<string> } {
        const edits: Edit[] = [];
        const skip = new Set<string>();

        /**
         * 记下这次改动：紧跟原语句插一句精确调用，并（多半）顶掉整块比对。
         *
         * `list` 是数组 —— 同一个容器喂给几个 `{#for}` 就要刷几份，只刷第一个的话
         * 剩下的那份 DOM 不动（数据改了、界面不更新）。
         */
        const precise = (
            list: string | string[],
            call: string,
            node: TSESTree.Node,
            parent?: TSESTree.Node
        ): void => {
            const statement = parent?.type === 'ExpressionStatement' ? parent : node;
            const targets = typeof list === 'string' ? [list] : list;

            for (const target of targets) {
                edits.push({
                    start: statement.range[1],
                    end: statement.range[1],
                    text: ` ${target}?.${call};`
                });

                const slot = this.forSlots.get(target);

                if (slot && !bulk) skip.add(`${slot.update}#${slot.index}`);
            }
        };

        /**
         * 这个函数里有没有**整块级别**的改动（整体重赋值、容器方法）。
         *
         * 有的话整块比对就不能省：`arr = [...]` / `arr.push(x)` 会改变列表的长度或
         * 顺序，而精确的 `setPath(i, prop)` 只管某一格的内容，管不了这些 —— 省掉就
         * 没人刷了（实测：`arr[1].name = 'B'; arr = [...]` 里数组根本不更新）。
         */
        const sources = new Set(this.forSources.keys());
        const bulk = hasBulkChange(node, sources);

        /**
         * 容器变量 -> 以它为源的**所有**列表。
         *
         * 响应式容器自己会通知 `for`，这里返回空数组，别重复。
         */
        const listsOf = (name: string): string[] =>
            this.reactiveContainers.has(name) ? [] : (this.forSources.get(name) ?? []);

        /**
         * `items[i].prop` 里的"格"：哪个列表、哪个下标。
         *
         * 也认派生局部变量（`const minkey = arr[2]` → `minkey.prop`）：`analyze` 把它
         * 记成了 `fromPath`，所以 `minkey.prop` 就是 `arr[2].prop`。下标字面量才有意义
         * —— 动态下标（`arr[i].prop`）说不清是哪一格，返回 null，交给整体比对。
         */
        const cellOf = (
            left: TSESTree.MemberExpression,
            parent?: TSESTree.Node
        ): { lists: string[]; index: string } | null => {
            // `items[i].prop`：下标是表达式，可能有副作用，提成临时变量
            if (
                left.object.type === 'MemberExpression' &&
                left.object.computed &&
                left.object.object.type === 'Identifier'
            ) {
                const lists = listsOf(left.object.object.name);

                if (lists.length === 0) return null;

                return {
                    lists,
                    index: reuse(this.slice(left.object.property.range), left.object.property.range, parent)
                };
            }

            // `minkey.prop`（minkey 是派生局部变量）：它对应 `arr[i]`，下标在取出时
            // 就定下来了（`fromIndex`）。先建临时变量再传给 setPath —— 下标表达式可能
            // 有副作用（`arr[next()]`），求值两遍会出错
            if (left.object.type === 'Identifier') {
                const state = this.analysis?.states.get(left.object.name);

                if (!state?.fromPath || state.fromIndex === undefined) return null;

                // 借用已经结束（过了有效期）就不算 —— 那时候它不指向根上那条路径了，
                // 刷新一个跟它无关的格子没有意义
                if (!borrowAlive(state, left.range[0])) return null;

                // 多层链（`map['a']['x']`）不对应 `{#for}` 的任何一行 —— 那一项在
                // 更深一层，`setPath` 只会瞄准第一层。交给片段刷新 / 整块比对
                if ((state.fromPath.match(/\[/g) ?? []).length > 1) return null;

                // 根变量名：`arr[2]` / `arr`（动态下标时 fromPath 退化成根）
                const name = state.fromPath.split('[')[0];
                const lists = listsOf(name);

                if (lists.length === 0) return null;

                return {
                    lists,
                    index: reuse(state.fromIndex, state.nameRange, parent)
                };
            }

            // `scores.get('b').prop` —— 没经过一个 `const` 取出，直接写 Map 里那一项的
            // 属性。key 就在 `get` 的参数上，`setPath(key, prop)` 要的正是它
            if (left.object.type === 'CallExpression') {
                const take = mapKeyOf(left.object);

                if (!take) return null;

                const lists = listsOf(take.root);

                if (lists.length === 0) return null;

                return { lists, index: reuse(take.key, take.keyRange, parent) };
            }

            return null;
        };

        /** `map.get('b')` 吗 —— 是就给根名和 key（key 用来定位那一项） */
        const mapKeyOf = (
            call: TSESTree.CallExpression
        ): { root: string; key: string; keyRange: [number, number] } | null => {
            const callee = call.callee;

            if (
                callee.type !== 'MemberExpression' ||
                callee.property.type !== 'Identifier' ||
                callee.property.name !== 'get' ||
                callee.object.type !== 'Identifier'
            ) {
                return null;
            }

            const argument = call.arguments[0];

            if (!argument) return null;

            return {
                root: callee.object.name,
                key: this.slice(argument.range),
                keyRange: argument.range
            };
        };

        /**
         * 值表达式在产物里会用到两次（原调用一次、精确调用一次）—— 不是简单表达式就先
         * 赋给一个局部变量，否则它会被求值两遍（`a.push({ ... })` 每次都是新对象）。
         *
         * 做法：声明插到整句之前，原位置换成那个变量。
         *
         * 但如果这个调用**本身就是**某条语句的单语句体（`if (x) arr.push(y)`、
         * `for (...) arr.push(y)`），塞 `const` 会得到「单语句里写声明」的语法错误
         * （rolldown: Lexical declaration cannot appear in a single-statement context），
         * 这时候补一层花括号。
         */
        const reuse = (text: string, at: [number, number], parent?: TSESTree.Node): string => {
            // 标识符 / 数字 / 字符串 直接用，不必提取
            if (/^[$A-Za-z_][\w$]*$/.test(text) || /^-?[\d.]+$/.test(text) || /^['"`]/.test(text)) {
                return text;
            }

            const name = `__value$${this.counter++}`;
            const init = `const ${name} = ${text}; `;

            const statement = parent?.type === 'ExpressionStatement' ? parent.range : null;

            if (statement && this.singleStatementBody(statement[0])) {
                // `if (x) arr.push(y)` / `for (...) arr.push(y)`：体里没有花括号，
                // 塞声明会得到「单语句里写声明」的语法错误，补一层
                edits.push({ start: statement[0], end: statement[0], text: `{ ${init}` });
                edits.push({ start: statement[1], end: statement[1], text: ' }' });
            } else if (statement) {
                edits.push({ start: statement[0], end: statement[0], text: init });
            } else {
                edits.push({ start: at[0], end: at[0], text: init });
            }

            edits.push({ start: at[0], end: at[1], text: name });

            return name;
        };

        /** 本次函数自己的借用参数名（转发时要认出来，别当成"不是响应式路径"） */
        const selfBorrows = new Set(
        (node.type === 'FunctionDeclaration' ||
        node.type === 'FunctionExpression' ||
        node.type === 'ArrowFunctionExpression'
            ? borrowParamsOf(node)
            : []
        ).map((item) => item.name)
    );

        /**
         * 实参是不是"列表里的一项"：`arr[2]` / `map.get('a')` / 派生变量。
         *
         * 是的话返回定位信息 —— `$borrow` 参数的调用点要靠它生成刷新函数。
         */
        const borrowArgOf = (
            argument: TSESTree.Node
        ): { lists: string[]; index: string; root: string } | null => {
            // `map.get('a')`
            if (argument.type === 'CallExpression') {
                const take = mapKeyOf(argument);

                if (!take) return null;

                const lists = listsOf(take.root);

                return lists.length === 0 ? null : { lists, index: take.key, root: take.root };
            }

            // `arr[2]`
            if (
                argument.type === 'MemberExpression' &&
                argument.computed &&
                argument.object.type === 'Identifier'
            ) {
                const lists = listsOf(argument.object.name);

                if (lists.length === 0) return null;

                return {
                    lists,
                    index: reuse(this.slice(argument.property.range), argument.property.range),
                    root: argument.object.name
                };
            }

            // 派生变量（`const row = arr[2]`）
            if (argument.type === 'Identifier') {
                const state = this.analysis?.states.get(argument.name);

                if (!state?.fromPath || state.fromIndex === undefined) return null;
                if (!borrowAlive(state, argument.range[0])) return null;

                const lists = listsOf(state.fromPath.split('[')[0]);

                return lists.length === 0
                    ? null
                    : { lists, index: state.fromIndex, root: state.fromPath.split('[')[0] };
            }

            return null;
        };

        simpleTraverse(node, {
            enter: (child, parent) => {
                // 调用了带 `$borrow` 参数的函数：把"路径 -> 刷新"接进去。
                //
                // `rename(items[2])` -> `rename(items[2], (p) => __list?.setPath(2, p))`
                //
                // 函数体只报"写了哪条路径"（`__borrow('meta.author')`），路径对应的
                // 是哪条 list、哪一格，只有调用点知道
                if (child.type === 'CallExpression' && child.callee.type === 'Identifier') {
                    const borrows = this.analysis?.functions.get(child.callee.name)?.borrows ?? [];

                    if (borrows.length === 0) return;

                    const borrow = borrows[0];
                    const argument = child.arguments[borrow.index];

                    // 没给这个参数：走默认值，没有路径可刷
                    if (!argument) return;

                    // 实参是**本次函数自己的**借用参数：把上游的 `__borrow` 原样转下去。
                    // 路径没变，不需要重新绑定（`$state(...)` 的级别检查也不该再做一遍）
                    if (
                        argument.type === 'Identifier' &&
                        selfBorrows.has(argument.name) &&
                        borrow.index === borrows[0].index
                    ) {
                        edits.push({
                            start: child.range[1] - 1,
                            end: child.range[1] - 1,
                            text: ', __borrow'
                        });

                        return;
                    }

                    const target = borrowArgOf(argument);

                    // 合不合规由 `analyze` 那边报（编辑器读的是那一份）。这里只负责
                    // "能定位就生成刷新"，定位不了就算了 —— 重复报会让同一条显示两遍
                    if (!target) return;

                    // 级别不够也是 analyze 报的；这里不生成刷新，免得到时候瞄错地方
                    const level = this.analysis?.states.get(target.root)?.level ?? 0;

                    if (level < borrow.level) return;

                    // 同一个容器可能喂给几个 for —— 每一份都得刷
                    const body = target.lists
                        .map((one) => `${one}?.setPath(${target.index}, p);`)
                        .join(' ');

                    edits.push({
                        start: child.range[1] - 1,
                        end: child.range[1] - 1,
                        text: `, (p) => { ${body} }`
                    });

                    return;
                }

                // `items[i] = v`：只换那一项，其余的 DOM 不动。
                // 复合赋值（`items[i] += 1`）和改元素内部（`items[i].name = x`）都不认 ——
                // 前者还要读旧值，后者动的不是这个容器本身，都退回整块比对
                if (child.type === 'AssignmentExpression') {
                    if (child.operator !== '=') return;

                    /** 每一处「改了哪个容器的哪一格」 */
                    const targets: Array<{ name: string; index: string; value: string; at: [number, number] }> = [];
                    const left = child.left;

                    // `a[i] = v`
                    if (left.type === 'MemberExpression' && left.computed && left.object.type === 'Identifier') {
                        targets.push({
                            name: left.object.name,
                            // 下标也可能有副作用（`items[next()] = v` / `items[i++] = v`）——
                            // 提成临时变量，让它只求值一次，且用的是赋值那一刻的值
                            index: reuse(this.slice(left.property.range), left.property.range, parent),
                            value: this.slice(child.right.range),
                            at: child.right.range
                        });
                    }

                    // `items[i].prop = v`：整项没换（还是同一个对象引用），只是它内部
                    // 某个属性变了 —— 只刷那一行里读了 prop 的片段。
                    //
                    // 也认派生局部变量那条：`const minkey = arr[2]; minkey.language = 'x'`
                    // —— `minkey` 是标识符，但它对应 `arr[2]`（见 analyze 的 fromPath）
                    const cell =
                        left.type === 'MemberExpression' &&
                        !left.computed &&
                        left.property.type === 'Identifier'
                            ? cellOf(left, parent)
                            : null;

                    if (cell && left.type === 'MemberExpression' && left.property.type === 'Identifier') {
                        precise(
                            cell.lists,
                            `setPath(${cell.index}, ${JSON.stringify(left.property.name)})`,
                            child,
                            parent
                        );

                        return;
                    }

                    // `[a[0], a[1]] = [x, y]` —— 一次调用改多个位置
                    const right = child.right;

                    if (left.type === 'ArrayPattern' && right.type === 'ArrayExpression') {
                        // 只认每一项都是 `X[i]` 的简单形状，且两边一样长。rest、嵌套、
                        // 默认值一概不分析 —— 那种交给整体比对（写了 key 就是 keyed 比对）
                        const simple =
                            left.elements.length > 0 &&
                            left.elements.length === right.elements.length &&
                            left.elements.every(
                                (element) =>
                                    element &&
                                    element.type === 'MemberExpression' &&
                                    element.computed &&
                                    element.object.type === 'Identifier'
                            );

                        if (simple) {
                            /** 同一个容器的放一组 */
                            const rows = new Map<string, Array<{ index: string; value: string }>>();

                            left.elements.forEach((element, at) => {
                                const target = element as TSESTree.MemberExpression;
                                const value = right.elements[at];

                                if (!value) return;

                                const name = (target.object as TSESTree.Identifier).name;
                                const group = rows.get(name) ?? [];

                                group.push({
                                    // 下标同样提成临时变量：解构赋值里多个下标会依次求值，
                                    // 有副作用的话（`items[next()] = v`）不能求值多遍
                                    index: reuse(this.slice(target.property.range), target.property.range, parent),
                                    value: reuse(this.slice(value.range), value.range, parent)
                                });

                                rows.set(name, group);
                            });

                            for (const [name, group] of rows) {
                                for (const list of listsOf(name)) {
                                    // 只有一项就用 setAt，多项才需要批量
                                    const call =
                                        group.length === 1
                                            ? `setAt(${group[0].index}, ${group[0].value})`
                                            : `setRows([${group.map((row) => `[${row.index}, ${row.value}]`).join(', ')}])`;

                                    precise(list, call, child, parent);
                                }
                            }

                            return;
                        }

                        // 形状太复杂：不做精确调用，后面的刷新会走整体比对
                        return;
                    }

                    for (const target of targets) {
                        for (const list of listsOf(target.name)) {
                            const value = reuse(target.value, target.at, parent);

                            precise(list, `setAt(${target.index}, ${value})`, child, parent);
                        }
                    }

                    return;
                }

                if (child.type !== 'CallExpression') return;

                const callee = child.callee;
                if (callee.type !== 'MemberExpression' || callee.property.type !== 'Identifier') return;

                const method = callee.property.name;
                if (callee.object.type !== 'Identifier') return;

                const lists = listsOf(callee.object.name);
                if (lists.length === 0) return;

                const keyed = KEYED_MUTATIONS.has(method);
                const listed = LIST_MUTATIONS.has(method);

                /*
                 * 只读方法（`filter` / `map` / `find` …）既不产生精确刷新调用，
                 * 也不该碰它的参数。
                 *
                 * 之前 `args` 在方法判断**之前**就算好了：`items.filter(cb)` 的
                 * 回调会被 `reuse()` 提取成 `const __value$N = cb` 插到语句外面，
                 * 原位置留下 `items.filter()` —— 轻则语义错（全删），重则产物
                 * 语法错误（`Illegal return statement`）。
                 */
                if (!keyed && !listed) return;

                const args = child.arguments
                    .filter((arg) => arg.type !== 'SpreadElement')
                    .map((arg) => reuse(this.slice(arg.range), arg.range, parent))
                    .join(', ');

                for (const list of lists) {
                    // Map / Set：按一个键就能定位到某一项
                    if (keyed) {
                        // 没有 `with key = ...` 就说不清是哪一项，退回整块比对
                        if (!this.forKeyed.has(list)) continue;

                        if (method === 'clear') precise(list, 'clear()', child, parent);
                        else if (method === 'delete') precise(list, `removeKey(${args})`, child, parent);
                        // `map.set(k, v)` 是键 + 值；`set.add(v)` 里值本身就是键
                        else if (method === 'add') precise(list, `setKey(${args}, ${args})`, child, parent);
                        else precise(list, `setKey(${args})`, child, parent);

                        continue;
                    }

                    if (!LIST_MUTATIONS.has(method)) continue;

                    // `{#for [i, x] of items.entries()}`：项是 [下标, 值]。追加 / 删末尾不动
                    // 前面那些项的下标，所以这两个仍然精确；别的会让所有下标变，退回整块比对
                    if (this.forShifted.has(list) && method !== 'push' && method !== 'pop') continue;

                    // 紧跟在那句调用之后：此刻参数还是原值
                    precise(list, `${method}(${args})`, child, parent);
                }
            }
        });

        return { edits, skip };
    }

    /**
     * 临时把生成语句收集到别处，用于 render 函数体。
     *
     * `insideFragment` 默认 true：里面的东西每次重建都会新建，旧节点失效，注册片段没意义。
     * 但 `for` 的项是**复用**的（靠 `update` 刷新），所以它要传 false —— 不然块内的
     * 片段没有编号，精确刷新无从下手。
     */
    private capture<T>(run: () => T, insideFragment = true): [T, string[]] {
        const saved = this.statements;
        const savedFragment = this.insideFragment;
        const inner: string[] = new StatementList(() => this.currentOrigin, this.anchorSink);

        this.statements = inner;
        this.insideFragment = insideFragment;

        try {
            return [run(), inner];
        } finally {
            this.statements = saved;
            this.insideFragment = savedFragment;
        }
    }

    /**
     * 取一段源码。
     *
     * `$untrack(...)` 在这儿剥掉：它跟 `$state` 一样只是编译期标记，运行时不存在。
     * 之所以不在解析阶段剥 —— AST 里得留着它，`collectReads` 才知道要跳过哪些依赖，
     * `untrackWarnings` 才知道要警告"里面没有响应式东西"。
     *
     * 按 range 取源码的路径全都走这儿（函数体、循环源、edit 的替换文本……），
     * 所以一处就够。
     */
    private slice(range: [number, number]): string {
        // edit 的偏移是绝对的，先按原样拼、再剥 `$untrack`（反过来长度变了就对不上）
        const raw = this.source.slice(range[0], range[1]);
        const edits = this.templateBindableEdits(range[0], range[1]);

        return stripUntrack(edits.length === 0 ? raw : applyEdits(raw, edits, range[0]));
    }

    /**
     * 模板表达式里对 `$bindable` 变量的赋值，和 `<script>` 里一样要写回父级。
     *
     *     <input oninput={(event) => { value = event.target.value }} />
     *     // ->  (__binding$value.external
     *     //       ? __binding$value.set(event.target.value)
     *     //       : (value = event.target.value, __refresh$value()))
     *
     * `<script>` 里的写入由 `bindableWrites` 在**语句**层面展开成 if / else；
     * 模板里的这些是**表达式**，只能内联成三元。
     *
     * 返回的 edit 用**绝对**偏移（`applyEdits` 的第三个参数是基址）。
     * script 区间不处理 —— 那边已经改写过，再来一遍会双重包装。
     */
    private templateBindableEdits(from: number, to: number): Edit[] {
        if (this.bindables.length === 0) return [];

        const inBlock = (block: { contentStart: number; contentEnd: number } | null): boolean =>
            !!block && from >= block.contentStart && from <= block.contentEnd;

        if (inBlock(this.root.script) || inBlock(this.root.onmount)) return [];

        const text = this.source.slice(from, to);

        // 快速跳过：文本里连名字都没出现
        if (!this.bindables.some((bindable) => text.includes(bindable.name))) return [];

        let node: TSESTree.Expression;
        /** parseInline 包了一层括号；块体还要再包一个 `() => `，偏移得减回来 */
        let shift = "(".length;

        try {
            node = parseInline(text);
        } catch {
            // 函数体（`{ value = ... }`）单独解析会当块语句/对象，包个箭头再试
            try {
                node = parseInline(`() => ${text}`);
                shift += "() => ".length;
            } catch {
                return [];
            }
        }

        const byName = new Map(this.bindables.map((bindable) => [bindable.name, bindable]));
        const edits: Edit[] = [];
        /** 解析结果的偏移 -> `text` 内的偏移 */
        const rel = (offset: number): number => offset - shift;
        /** 解析结果的偏移 -> 源码里的绝对偏移 */
        const at = (offset: number): number => from + rel(offset);

        simpleTraverse(node, {
            enter: (current) => {
                let name: string | null = null;
                let value: string | null = null;

                if (current.type === 'AssignmentExpression') {
                    if (current.left.type !== 'Identifier') return;
                    if (!byName.has(current.left.name)) return;

                    name = current.left.name;

                    const right = text.slice(rel(current.right.range[0]), rel(current.right.range[1]));

                    value =
                        current.operator === '='
                            ? right
                            : `${name} ${binaryOperator(current.operator)} ${right}`;
                } else if (current.type === 'UpdateExpression') {
                    if (current.argument.type !== 'Identifier') return;
                    if (!byName.has(current.argument.name)) return;

                    name = current.argument.name;
                    value = `${name} ${current.operator === '++' ? '+' : '-'} 1`;
                }

                if (!name || value === null) return;

                const binding = byName.get(name)!.binding;

                edits.push({
                    start: at(current.range[0]),
                    end: at(current.range[1]),
                    text:
                        `(${binding}.external ? ${binding}.set(${value}) : ` +
                        `(${name} = ${value}, ${this.refreshForBindable(name)}()))`
                });
            }
        });

        return edits;
    }
}

/**
 * 把几个 script 的分析结果并起来（`<script>` 和 `<script onmount>`）。
 * 区间都是绝对偏移，所以并一份用不会串；同名保留先出现的那个。
 */
function mergeAnalyses(list: ScriptAnalysis[]): ScriptAnalysis {
    const merged: ScriptAnalysis = {
        states: new Map(),
        functions: new Map(),
        callbacks: [],
        warnings: [],
        errors: [],
        windows: new Map()
    };

    for (const item of list) {
        for (const [name, info] of item.states) {
            if (!merged.states.has(name)) merged.states.set(name, info);
        }

        for (const [name, info] of item.functions) {
            if (!merged.functions.has(name)) merged.functions.set(name, info);
        }

        merged.callbacks.push(...item.callbacks);

        merged.warnings.push(...item.warnings);
        merged.errors.push(...item.errors);

        for (const [name, window] of item.windows) merged.windows.set(name, window);
    }

    return merged;
}

/** 把 Root 变成可执行的 JS（以及 CSS） */
export function generate(root: Root, source: string, options: CompileOptions = {}): CompileResult {
    // onmount 里也能写 $state / 事件处理函数，所以一起分析
    const analysis = mergeAnalyses(
        [root.script, root.onmount]
            .filter((block): block is Script => block != null)
            .map((block) => analyzeScript(block.content, source))
    );

    // `<style global>` 和没有样式的组件都不需要 scope 类名
    const scopeId =
        root.stylesheet && !isGlobal(root.stylesheet)
            ? createScopeId(source, options.filename)
            : null;

    return new Generator(
        source,
        root,
        options.runtimeModule ?? '@graints/runtime',
        analysis,
        scopeId,
        options.filename ?? 'component.grain',
        options.dev ?? false
    ).run();
}
