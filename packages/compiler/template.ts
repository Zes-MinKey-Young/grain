import type { Parser } from './parser.js';
import { scanBindingItem, scanExpression } from './scan.js';
import type {
    Attributes,
    Comment,
    RawAttributeValue,
    RawBindingValue,
    RawElseBlock,
    RawExpression,
    RawForBlock,
    RawIfBlock,
    RawTemplateNode
} from './types.js';
import { decodeEntities, isAlpha, isWhitespace, VOID_ELEMENTS } from './utils.js';

const REGEX_TAG_NAME = /[^\s/>=]+/y;
const REGEX_ATTRIBUTE_NAME = /[^\s/>=]+/y;
/** 只由换行符组成的文本段：没有渲染意义，不进 AST */
const REGEX_ONLY_NEWLINES = /^[\n\r]+$/;

/**
 * 读取顶层模板片段，遇到 `<script>` / `<style>` 就停下来交还给 Root 解析。
 */
export function readFragment(parser: Parser): RawTemplateNode[] {
    const nodes: RawTemplateNode[] = [];

    while (parser.index < parser.length) {
        if (parser.isBlock('script') || parser.isBlock('style')) break;
        if (isClosingTag(parser)) parser.error('Unexpected closing tag');

        const before = parser.index;

        nodes.push(...readNodes(parser, true));

        // readNodes 什么都不收、位置也不动时，这个循环就成了死循环 (实测：元素里的
        // `{/xxx}` —— 它把 `{/` 交还给调用方，而顶层没人接)。宁可报错也别把进程挂住
        if (parser.index === before) noProgress(parser, before);
    }

    return nodes;
}

/**
 * 循环里"读了一轮却一步没走"的兜底。
 *
 * 正常写法下不会走到这里；能走到说明有一处没被任何读取器消费的标记，
 * 继续转下去就是死循环，所以直接报错。
 */
function noProgress(parser: Parser, at: number): never {
    if (parser.match('{:') || parser.match('{/')) parser.error('There is no block to close', at);

    parser.error('Unexpected token: nothing could be parsed here', at);
}

/** 是否是 `</tag>` 形式的闭合标签（`</ div>` 这种不是） */
function isClosingTag(parser: Parser): boolean {
    return parser.match('</') && isAlpha(parser.source[parser.index + 2]);
}

/** 是否是标签、注释或闭合标签的起点 */
function isTagStart(source: string, index: number): boolean {
    return (
        source[index] === '<' &&
        (isAlpha(source[index + 1]) ||
            source.startsWith('<!--', index) ||
            (source[index + 1] === '/' && isAlpha(source[index + 2])))
    );
}

/** `index` 处是否是 `keyword` 且后面跟着空白（避免把 `{ifx}` 当成 if 块） */
function isKeywordAt(source: string, index: number, keyword: string): boolean {
    return source.startsWith(keyword, index) && isWhitespace(source[index + keyword.length]);
}

/** `{` 后面直接跟 `if` / `for`（不管有没有 `#`） */
function isBlockKeyword(source: string, index: number): boolean {
    return isKeywordAt(source, index, 'if') || isKeywordAt(source, index, 'for');
}

/**
 * `index` 处的 `{` 是否是块标记：`{#if ...}`、`{#for ...}`、`{:else}`、`{/if}`
 */
function isBlockMark(source: string, index: number): boolean {
    if (source[index] !== '{') return false;

    const next = source[index + 1];
    if (next === ':' || next === '/') return true;
    if (next !== '#') return false;

    return isKeywordAt(source, index + 2, 'if') || isKeywordAt(source, index + 2, 'for');
}

/**
 * 循环头 `item of list` 在哪儿断开。
 *
 * 按 `of` 这个单词切，而且必须在括号 / 方括号 / 花括号 / 字符串外面
 * —— `for [a, b] of pairs`、`for x of obj[key]` 都靠这个切对。
 */
export function splitForHeader(
    raw: string
): {
    binding: string;
    iterable: string;
    key: string | null;
    keyAt: number;
    /** 循环头"for 那一段"的结束（也就是 `with` 在哪儿，没写就是末尾） */
    headEnd: number;
    head: string;
} | null {
    /**
     * 先把 `with key = ...` 摘掉（如果写了），剩下的再按 `of` 切。
     *
     * 摘出来的这段才是要交给 TS 的循环头 —— 带着 `with` 的话 `for (...)` 拼出来是
     * 一条语法错误的语句。
     */
    let head = raw;
    let headEnd = raw.length;
    let key: string | null = null;
    let keyAt = -1;

    const withAt = findWord(raw, 'with');

    if (withAt >= 0) {
        const after = raw.slice(withAt + 4);
        const clause = after.trim();
        const leading = after.length - clause.length;
        const equal = clause.indexOf('=');

        if (!clause.startsWith('key') || equal < 0) return null;

        const value = clause.slice(equal + 1);
        const beforeValue = value.length - value.trimStart().length;

        headEnd = withAt;
        head = raw.slice(0, withAt);
        key = value.trim();
        // key 表达式在 raw 里的起点，readForBlock 拿它换算出源码里的绝对位置
        keyAt = withAt + 4 + leading + equal + 1 + beforeValue;
    }

    let depth = 0;
    let quote: string | null = null;

    for (let i = 0; i < head.length; i += 1) {
        const char = head[i];

        if (quote) {
            if (char === '\\') i += 1;
            else if (char === quote) quote = null;

            continue;
        }

        if (char === '"' || char === "'" || char === '`') {
            quote = char;
            continue;
        }

        if (char === '(' || char === '[' || char === '{') depth += 1;
        else if (char === ')' || char === ']' || char === '}') depth -= 1;
        else if (depth === 0 && char === 'o' && head.startsWith('of', i)) {
            const before = head[i - 1];
            const after = head[i + 2];

            if (!beforeMatch(before) && !beforeMatch(after)) {
                return {
                    binding: head.slice(0, i).trim(),
                    iterable: head.slice(i + 2).trim(),
                    key,
                    keyAt,
                    headEnd,
                    head
                };
            }
        }
    }

    return null;
}

/**
 * 在字符串外面、括号外面找单词 `word`（前后都不能是标识符字符）。
 * 用来定位 `with` —— 它跟 `of` 一样，得是关键字而不是名字的一部分。
 */
function findWord(raw: string, word: string): number {
    let depth = 0;
    let quote: string | null = null;

    for (let i = 0; i < raw.length; i += 1) {
        const char = raw[i];

        if (quote) {
            if (char === '\\') i += 1;
            else if (char === quote) quote = null;

            continue;
        }

        if (char === '"' || char === "'" || char === '`') {
            quote = char;
            continue;
        }

        if (char === '(' || char === '[' || char === '{') depth += 1;
        else if (char === ')' || char === ']' || char === '}') depth -= 1;
        else if (depth === 0 && raw.startsWith(word, i)) {
            const before = raw[i - 1];
            const after = raw[i + word.length];

            if (!beforeMatch(before) && !beforeMatch(after)) return i;
        }
    }

    return -1;
}

/** 标识符字符：`of` 两边得是空白之类的，才说明它是关键字而不是名字的一部分 */
function beforeMatch(char: string | undefined): boolean {
    return char !== undefined && /[\w$]/.test(char);
}

/** 读取一批节点：连续的文本 / 表达式，或者一个元素 / 逻辑块 */
function readNodes(parser: Parser, topLevel: boolean): RawTemplateNode[] {
    let previous = -1;
    let nodes = readTextNodes(parser);

    // 纯换行的文本段会被丢掉，读完位置已经往前走了却什么都没收着——
    // 接着往后读，直到收到真节点，或者撞上标签 / 块标记（那时位置不会再动）
    while (nodes.length === 0 && parser.index !== previous) {
        previous = parser.index;
        if (parser.index >= parser.length) return [];

        // 丢掉纯换行之后可能正好停在 `</div>` / `{:else}` / `{/if}` 上。
        // 这些不是 readNodes 该管的，交还给 readChildren / readBranchChildren 的循环
        if (!topLevel && (isClosingTag(parser) || parser.match('{:') || parser.match('{/')))
            return [];

        nodes = readTextNodes(parser);
    }

    if (nodes.length > 0) return nodes;

    if (parser.index >= parser.length) return [];

    if (parser.match('<!--')) return [readComment(parser)];

    if (parser.isBlock('script') || parser.isBlock('style')) {
        if (!topLevel) parser.error('`<script>` and `<style>` are only allowed at the top level of a component');
        // topLevel 时 readFragment 已经 break，不会走到这里
        return [];
    }

    if (parser.match('{')) {
        if (parser.match('{#')) {
            if (isKeywordAt(parser.source, parser.index + 2, 'if')) return [readIfBlock(parser)];
            if (isKeywordAt(parser.source, parser.index + 2, 'for')) return [readForBlock(parser)];
        }

        // 少了 `#`：别当成表达式去解析，那样报出来的错看不懂
        for (const keyword of ['if', 'for'] as const) {
            if (!isKeywordAt(parser.source, parser.index + 1, keyword)) continue;

            parser.error(`Block tags need a \`#\`: write \`{#${keyword} ...}\``);
        }
        // 分支 / 结束标记应由对应的块读取器消费，出现在这里说明没有可配对的块
        if (parser.match('{:') || parser.match('{/')) parser.error('There is no block to close');

        return [readBrace(parser)];
    }

    return [readElement(parser)];
}

// ---------------------------------------------------------------- 逻辑块

/** `{#if ...}` ... `{:else if ...}` / `{:else}` ... `{/if}` */
function readIfBlock(parser: Parser): RawIfBlock {
    const start = parser.index;

    parser.eat('{#if', true);
    parser.allowWhitespace();
    const test = readTagExpression(parser, start);

    const children = readBranchChildren(parser);
    const alternates: RawElseBlock[] = [];

    while (parser.match('{:')) {
        alternates.push(readElse(parser));
    }

    expectClose(parser, 'if');

    return { type: 'IfBlock', test, children, alternates, start, end: parser.index };
}

/** `{#for item of list}` ... `{:else}` ... `{/for}` */
function readForBlock(parser: Parser): RawForBlock {
    const start = parser.index;

    parser.eat('{#for', true);
    parser.allowWhitespace();

    // 循环头只收 `循环变量 of 可迭代对象`：不写圆括号，
    // 变量可以是 `item`、解构 `[a, b]` / `{x}`，也可以带 `const` / `let`。
    // 第二阶段拼成 `for (...)` 交给 TS，`for (` 写在原本是空白的位置上，
    // 所以字符偏移一个都不用改
    const contentStart = parser.index;
    const { contentEnd, end } = scanExpression(parser.source, parser.index, parser.locate);
    const raw = parser.source.slice(contentStart, contentEnd);
    const parts = splitForHeader(raw);

    if (!parts || parts.binding === '' || parts.iterable === '') {
        // 写了 `with` 但格式不对：单独给一句提示，免得只看到"must be binding of iterable"
        if (raw.includes('with')) {
            parser.error('`{#for ...}` with a key must look like `with key = expr`, for example `{#for item of list with key = item.id}`', start, end);
        }

        parser.error(
            '`{#for ...}` must be `binding of iterable`, for example `{#for item of list}`',
            start,
            end
        );
    }

    parser.index = end;

    const children = readBranchChildren(parser);
    const fallback = parser.match('{:') ? readElse(parser) : null;

    expectClose(parser, 'for');

    const key =
        parts.key === null
            ? null
            : ({
                  type: 'expression',
                  raw: parts.key,
                  contentStart: contentStart + parts.keyAt,
                  contentEnd: contentStart + parts.keyAt + parts.key.length,
                  start: contentStart + parts.keyAt,
                  end: contentStart + parts.keyAt + parts.key.length
              } as RawExpression);

    return {
        type: 'ForBlock',
        // raw 和 contentEnd 都只到 `with` 之前：那一段才是完整的循环头
        raw: parts.head,
        contentStart: contentStart,
        contentEnd: contentStart + parts.headEnd,
        children,
        fallback,
        key,
        start,
        end: parser.index
    };
}

/** `{:else}` 或 `{:else if ...}` */
function readElse(parser: Parser): RawElseBlock {
    const start = parser.index;

    parser.eat('{:', true);
    parser.allowWhitespace();

    if (!parser.eat('else')) parser.error('Expected `else`', start);
    parser.allowWhitespace();

    let test: RawExpression | null = null;

    if (isKeywordAt(parser.source, parser.index, 'if')) {
        parser.eat('if', true);
        parser.allowWhitespace();
        test = readTagExpression(parser, start);
    } else {
        parser.eat('}', true);
    }

    const children = readBranchChildren(parser);

    return { type: 'ElseBlock', test, children, start, end: parser.index };
}

/** 读取分支内容，遇到 `{:...}` 或 `{/...}` 就停下（由块读取器消费） */
function readBranchChildren(parser: Parser): RawTemplateNode[] {
    const children: RawTemplateNode[] = [];

    while (parser.index < parser.length) {
        if (parser.match('{:') || parser.match('{/')) break;

        const before = parser.index;

        children.push(...readNodes(parser, false));

        // 同上：`</div>` 之类的游离闭合标签会让 readNodes 原样返回，这里必须停下来
        if (parser.index === before) noProgress(parser, before);
    }

    return children;
}

/** 消费 `{/name}` */
function expectClose(parser: Parser, name: string): void {
    const start = parser.index;

    if (!parser.eat('{/')) parser.error(`Expected \`{/${name}}\``, start);
    parser.allowWhitespace();
    if (!parser.eat(name)) parser.error(`Expected \`{/${name}}\``, start);
    parser.allowWhitespace();
    parser.eat('}', true);
}

// ---------------------------------------------------------------- 表达式

/** 读取 `{ ... }`，结束位置由词法扫描器确定（字符串、模板、对象字面量都安全） */
function readExpression(parser: Parser): RawExpression {
    const start = parser.index;
    parser.eat('{', true);

    return readTagExpression(parser, start);
}

/**
 * 模板里的 `{ ... }`：可能是绑定值，也可能是普通表达式。
 *
 * 绑定值（`get:` / `set:` / `listen:` / `active`）不只是 `bind:` 的专利——
 * 单向属性和模板插值也认这套，它们只取 `get` + `listen`，不往回写。
 */
function readBrace(parser: Parser): RawExpression | RawBindingValue {
    const after = parser.index + 1;
    const { contentEnd } = scanExpression(parser.source, after, parser.locate);
    const text = parser.source.slice(after, contentEnd);

    if (REGEX_BINDING_KEY.test(text) || REGEX_BINDING_FLAG.test(text) || REGEX_LISTEN_CALL.test(text)) {
        return readBindingValue(parser);
    }

    return readExpression(parser);
}

/**
 * 从当前位置读到配对的 `}` 并消费掉，产出一个表达式节点。
 * 块的 `{if ...}` / `{:else if ...}` 也用它读条件。
 */
function readTagExpression(parser: Parser, openStart: number): RawExpression {
    const contentStart = parser.index;
    const { contentEnd, end } = scanExpression(parser.source, contentStart, parser.locate);

    if (contentEnd === contentStart) parser.error('Empty expression', openStart, end);

    const raw = parser.source.slice(contentStart, contentEnd);
    parser.index = end;

    return {
        type: 'expression',
        raw,
        contentStart: contentStart,
        contentEnd,
        start: openStart,
        end
    };
}

// ---------------------------------------------------------------- 元素

function readElement(parser: Parser): RawTemplateNode {
    const start = parser.index;
    parser.eat('<', true);

    const name = parser.read(REGEX_TAG_NAME);
    if (!name) parser.error('Expected a tag name');

    const attributes = readAttributes(parser);
    parser.allowWhitespace();

    const selfClosing = parser.eat('/');
    parser.eat('>', true);

    const isVoid = VOID_ELEMENTS.has(name.toLowerCase());

    let children: RawTemplateNode[] = [];

    if (!isVoid && !selfClosing) {
        children = readChildren(parser);

        parser.eat('</', true);
        const closing = parser.read(REGEX_TAG_NAME);
        if (!closing) parser.error('Expected a tag name');
        parser.allowWhitespace();
        parser.eat('>', true);

        if (closing.toLowerCase() !== name.toLowerCase()) {
            parser.error(`Closing tag \`</${closing}>\` does not match \`<${name}>\``, start, parser.index);
        }
    }

    return { type: 'element', name, attributes, children, start, end: parser.index };
}

/** 读取元素子节点，遇到 `</` 就返回（闭合标签由调用方消费） */
function readChildren(parser: Parser): RawTemplateNode[] {
    const children: RawTemplateNode[] = [];

    while (parser.index < parser.length) {
        if (isClosingTag(parser)) return children;

        const before = parser.index;

        children.push(...readNodes(parser, false));

        // readNodes 把 `{:` / `{/` 留给调用方消费；元素这里没有"块"可配，只能报错。
        // 以前这里会原地打转（`<div>{/snippet}</div>` 直接把编译器挂住）
        if (parser.index === before) noProgress(parser, before);
    }

    parser.error('Unclosed element');
}

/** 读取一段文本，其中的 `{ ... }` 会被切成表达式节点；遇到块标记则停下 */
function readTextNodes(parser: Parser): RawTemplateNode[] {
    const source = parser.source;
    const nodes: RawTemplateNode[] = [];

    let start = parser.index;
    let i = start;

    while (i < source.length && !isTagStart(source, i)) {
        if (source[i] === '{') {
            // 少了 `#` 的 `{if ...}` / `{for ...}` 也停下：
            // 交给 readNodes 报"要带 #"，比当成表达式解析出来的错好懂
            if (isBlockMark(source, i) || isBlockKeyword(source, i + 1)) break;

            pushText(nodes, source, start, i);

            parser.index = i;
            nodes.push(readExpression(parser));

            start = parser.index;
            i = start;
            continue;
        }

        i += 1;
    }

    pushText(nodes, source, start, i);
    parser.index = i;

    return nodes;
}

/**
 * 收一段文本。纯换行的直接丢掉——产物里就不会出现一堆 `"\n    "` 了。
 *
 * 带空格 / 制表符的仍然保留：inline 元素之间的空白是有渲染意义的。
 */
function pushText(nodes: RawTemplateNode[], source: string, start: number, end: number): void {
    if (start >= end) return;

    const raw = source.slice(start, end);
    if (REGEX_ONLY_NEWLINES.test(raw)) return;

    nodes.push({ type: 'text', raw, content: decodeEntities(raw), start, end });
}

// ---------------------------------------------------------------- 属性

/**
 * 绑定值里的键：`get:` / `set:` / `listen:` / `unlisten:`，以及简写的 `active`。
 *
 * `unlisten` 是配套 `listen` 的清理函数：重新订阅之前、组件卸载时各调一次
 *（`listen` 返回的函数也算同一件事，见 runtime 的 `BoundImpl`）。
 */
const REGEX_BINDING_KEY = /^\s*(get|set|listen|unlisten|active)\s*:/;
const REGEX_BINDING_FLAG = /^\s*(active)\s*$/;
/** 不带键名的 listen 简写：`listen(eventBus, eventName, guard)` */
const REGEX_LISTEN_CALL = /^\s*listen\s*\(/;

/** 一段文本是不是绑定值语法（不带花括号） */
export const REGEX_BINDING_VALUE =
    /^\s*(get|set|listen|unlisten|active)\s*:|^\s*active\s*$|^\s*listen\s*\(/;

/** 裁剪出绑定值里一项的内容（去掉两端空白），做成一个待解析的片段 */
function sliceItem(source: string, start: number, end: number): RawExpression {
    let from = start;
    let to = end;

    while (from < to && isWhitespace(source[from])) from += 1;
    while (to > from && isWhitespace(source[to - 1])) to -= 1;

    return {
        type: 'expression',
        raw: source.slice(from, to),
        contentStart: from,
        contentEnd: to,
        start: from,
        end: to
    };
}

/**
 * `bind:` 的绑定值：`{count}`、`{count, active}`、`{ get: ..., set: ..., active }`。
 *
 * 自己按顶层逗号断开、认键名，不交给 TS 去猜 —— 这是 grain 的语法，
 * 只有里面那些具体的值（getter、setter、表达式）才归 TS 管。
 */
/**
 * 跳过空白与注释，返回下一个有效字符的位置。
 *
 * 绑定值按顶层逗号切项之后再认键名，而 `text` 是从项起点切到结束的 ——
 * 起点头上挂着注释（`/* 说明 *\/ set: ...`）时 `set:` 就不在开头，
 * `REGEX_BINDING_KEY` 匹配不上，整项会被当成裸表达式（`set` 直接消失）。
 */
function skipTrivia(source: string, index: number): number {
    let i = index;

    while (i < source.length) {
        const char = source[i];

        if (isWhitespace(char)) {
            i += 1;
            continue;
        }

        if (char === '/' && source[i + 1] === '/') {
            while (i < source.length && source[i] !== '\n') i += 1;
            continue;
        }

        if (char === '/' && source[i + 1] === '*') {
            const end = source.indexOf('*/', i + 2);

            i = end < 0 ? source.length : end + 2;
            continue;
        }

        break;
    }

    return i;
}

export function readBindingValue(parser: Parser): RawBindingValue {
    const source = parser.source;
    const start = parser.index;

    parser.eat('{', true);

    /*
     * 内联 `$node({ get, set, listen, unlisten, active })`。
     *
     * `$node` 的成员和绑定值的成员是**同一套语法**，所以剥掉外壳直接当成员
     * 列表读即可 —— 效果和"先在 `<script>` 里 `$node` 出来再 `bind:` 引用"
     * 一致，但不用为一个一次性绑定对象多声明一个变量。
     *
     * 只剥文本、不重新解析：所有 range 保持绝对偏移，后面 `getterSource()`
     * 之类的 `slice()` 才能切到正确的源码。
     */
    let wrapped = false;

    parser.allowWhitespace();

    if (/^\$node\s*\(/.test(source.slice(parser.index))) {
        parser.eat('$node');
        parser.allowWhitespace();
        parser.eat('(', true);
        parser.allowWhitespace();
        // 对象字面量的 `{` —— 剥完之后这里就是成员列表了
        parser.eat('{', true);

        wrapped = true;
    }

    const binding: RawBindingValue = {
        start,
        end: start,
        expression: null,
        get: null,
        set: null,
        listen: null,
        unlisten: null,
        active: false
    };

    /**
     * 收尾。
     *
     * 剥过壳时这一轮的 `end` 是**对象**的 `}` 之后，后面还剩 `)` 和绑定值
     * 自己的 `}` —— 两个都要吃掉，否则外层会把 `}` 当成下一个属性名。
     */
    const finish = (end: number): RawBindingValue => {
        binding.end = end;
        parser.index = end;

        if (wrapped) {
            parser.allowWhitespace();
            parser.eat(')', true);
            parser.allowWhitespace();
            parser.eat('}', true);
            binding.end = parser.index;
        }

        return binding;
    };

    while (true) {
        parser.allowWhitespace();

        // 注释也要跳过，否则键名不在项的开头（见 `skipTrivia` 的说明）
        parser.index = skipTrivia(source, parser.index);

        const itemStart = parser.index;
        const { contentEnd, end } = scanBindingItem(source, itemStart, parser.locate);

        // contentEnd 就是这一项内容的结束位置（逗号或 `}` 之前）
        const text = source.slice(itemStart, contentEnd);
        const closing = source[contentEnd] === '}';
        const itemEnd = contentEnd;

        /*
         * 尾逗号：`{ get: ..., active: true, }`
         *
         * 最后一项之后还有个逗号时，下一轮会从 `}` 开始、切出一个空项 ——
         * 空表达式往下走会报 "must be an expression"。这里直接收尾。
         */
        if (closing && text.trim() === '') return finish(end);

        /*
         * 多套了一层花括号：`bind:value={{ get, set }}`。
         *
         * 绑定值的内容本来就会被当作**成员表**解析（`{ get: ..., set: ... }`），
         * 再套一层就成了对象字面量里套对象字面量 —— 按成员表切分会错乱，静默
         * 产出 `get: () => (get, set, v = n) => ` 这种垃圾（`set` 直接丢了），
         * 编译期一声不响，运行时才炸。
         *
         * 这里直接拦掉。正常的写法只有两种：`{ get: ..., set: ... }`（成员表）
         * 或 `{ 某个变量/表达式 }`（变量形式），都不会以 `{` 开头。
         */
        if (text.trimStart().startsWith('{')) {
            parser.error(
                '`bind:` 的值本身就是 `{ get, set }` 绑定对象，不用再套一层花括号 —— 写成 `bind:value={ get: ..., set: ... }`',
                itemStart,
                itemEnd
            );
        }

        const key = REGEX_BINDING_KEY.exec(text);
        const flag = key ? null : REGEX_BINDING_FLAG.exec(text);
        const call = key || flag ? null : REGEX_LISTEN_CALL.exec(text);

        if (flag) {
            binding.active = true;
        } else if (call) {
            // `listen(bus, "do", guard)`：连键名都不用写，整项就是 listen 的值
            binding.listen = sliceItem(source, itemStart, itemEnd);
        } else if (key) {
            const name = key[1] as
                | 'get'
                | 'set'
                | 'listen'
                | 'unlisten'
                | 'active';
            // 值从冒号之后开始
            let from = itemStart + key[0].length;
            let to = itemEnd;

            while (from < to && isWhitespace(source[from])) from += 1;
            while (to > from && isWhitespace(source[to - 1])) to -= 1;

            if (name === 'active') {
                binding.active = source.slice(from, to) !== 'false';
            } else {
                binding[name] = {
                    type: 'expression',
                    raw: source.slice(from, to),
                    contentStart: from,
                    contentEnd: to,
                    start: from,
                    end: to
                };
            }
        } else {
            // 没有键名：这就是变量形式（`{count}`），整项当表达式
            binding.expression = sliceItem(source, itemStart, itemEnd);
        }

        parser.index = end;

        if (closing) return finish(end);
    }
}

/**
 * `<script>` / `<style>` 的属性：值就是普通字符串，不解析表达式。
 */
export function readBlockAttributes(parser: Parser): Attributes {
    return readAttributes(parser, readPlainValue) as Attributes;
}

/** 元素属性：值可以是文本、表达式或它们的混合 */
export function readAttributes(
    parser: Parser,
    readValue: (parser: Parser) => RawAttributeValue = readAttributeValue
): Record<string, RawAttributeValue | true> {
    const attributes: Record<string, RawAttributeValue | true> = {};

    while (true) {
        parser.allowWhitespace();

        if (parser.index >= parser.length) parser.error('Unterminated attribute list');

        const char = parser.source[parser.index];
        if (char === '>') return attributes;
        if (char === '/' && parser.source[parser.index + 1] === '>') return attributes;

        const name = parser.read(REGEX_ATTRIBUTE_NAME);
        if (!name) parser.error('Expected an attribute name');
        if (name in attributes) parser.error(`Duplicate attribute \`${name}\``);

        /*
         * `value={...}` 和 `bind:value={...}` 是**同一个属性**的两个入口。
         *
         * 同时写时 `bind:` 的 getter 会盖掉普通属性（runtime 建属性插槽时
         * 后者胜），普通那条等于白写 —— 而且它往往还正是"想显示的值"，
         * 于是表现为"输入框一直是空的、点一下才出现"。这种自相矛盾必须
         * 在编译期挡住，不能让它静默跑起来。
         */
        if (name.startsWith('bind:')) {
            const target = name.slice('bind:'.length);

            if (target in attributes) {
                parser.error(
                    `\`${target}\` is already an attribute on this element — \`bind:${target}\` would shadow it, remove one of them`
                );
            }
        } else if (`bind:${name}` in attributes) {
            parser.error(
                `\`${name}\` conflicts with \`bind:${name}\` on the same element, remove one of them`
            );
        }

        parser.allowWhitespace();

        let value: RawAttributeValue | true = true;

        if (parser.eat('=')) {
            parser.allowWhitespace();

            // `bind:` 的值是 grain 自己的语法，走专门的解析器
            value = (name.startsWith('bind:') ? readBindingValue(parser) : readValue(parser)) as RawAttributeValue;
        }

        attributes[name] = value;
    }
}

function readPlainValue(parser: Parser): string {
    const quote = parser.source[parser.index];

    if (quote === '"' || quote === "'") {
        parser.index += 1;
        const start = parser.index;
        const end = parser.source.indexOf(quote, start);
        if (end === -1) parser.error('Unterminated attribute value', start);

        parser.index = end + 1;
        return decodeEntities(parser.source.slice(start, end));
    }

    const start = parser.index;
    let i = start;

    while (i < parser.source.length && !isWhitespace(parser.source[i]) && parser.source[i] !== '>') {
        i += 1;
    }

    if (i === start) parser.error('Expected an attribute value');

    parser.index = i;
    return decodeEntities(parser.source.slice(start, i));
}

export function readAttributeValue(parser: Parser): RawAttributeValue {
    const quote = parser.source[parser.index];

    if (quote === '"' || quote === "'") {
        parser.index += 1;
        const value = readChunks(parser, (source, index) => source[index] === quote);
        parser.eat(quote, true);
        return value;
    }

    // `/>` 也要当成结束：`<Foo x={1}/>` 后面那个 `/` 不是值的一部分。
    // 以前它被当作文本吃进值里，`readElement` 就看不到自闭合，`<Foo>` 被当成容器
    return readChunks(
        parser,
        (source, index) =>
            isWhitespace(source[index]) ||
            source[index] === '>' ||
            (source[index] === '/' && source[index + 1] === '>')
    );
}

/**
 * 读取一段"文本 + 表达式"的混合内容，直到 `isEnd` 为止。
 * 只有一段时直接返回它，多段时返回数组。
 */
function readChunks(
    parser: Parser,
    isEnd: (source: string, index: number) => boolean
): RawAttributeValue {
    const source = parser.source;
    const chunks: Array<string | RawExpression | RawBindingValue> = [];

    let start = parser.index;
    let i = start;

    while (i < source.length && !isEnd(source, i)) {
        if (source[i] === '{') {
            if (i > start) chunks.push(decodeEntities(source.slice(start, i)));

            parser.index = i;
            chunks.push(readBrace(parser));

            start = parser.index;
            i = start;
            continue;
        }

        i += 1;
    }

    if (i > start) chunks.push(decodeEntities(source.slice(start, i)));
    parser.index = i;

    if (chunks.length === 0) return '';
    if (chunks.length === 1) return chunks[0];

    return chunks;
}

function readComment(parser: Parser): Comment {
    const source = parser.source;
    const start = parser.index;
    parser.eat('<!--', true);

    const contentStart = parser.index;
    const end = source.indexOf('-->', contentStart);
    if (end === -1) parser.error('Unterminated comment', start);

    parser.index = end + 3;

    return { type: 'comment', content: source.slice(contentStart, end), start, end: parser.index };
}
