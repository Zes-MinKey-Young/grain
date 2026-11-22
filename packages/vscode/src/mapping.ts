/**
 * 虚拟文件与源码之间的位置映射。
 *
 * ## 为什么需要
 *
 * 虚拟文件是给 TypeScript 看的「铺平版」：`<script>` 原样、模板变成能通过
 * 语法分析的真代码。模板一变代码，长度就不可能和源码一致 ——
 * `{#for x of list}` 要变成 `for (const x of list) {`。
 *
 * 所以位置得靠映射表换算，不能像以前那样「等长对齐、偏移直接当同一个用」。
 *
 * ## 结构
 *
 * 一段一段记：虚拟文件里 `[virtStart, virtEnd)` 对应源码里
 * `[srcStart, srcEnd)`。段按 `virtStart` 升序、互不重叠。
 *
 * 长度可以不同（模板片段通常变长），但**段内是线性对应** —— 段内偏移
 * 按比例缩放。表达式、`<script>` 这类会按 1:1 记一段，缩放自然退化成恒等。
 */
export interface Mapping {
    virtStart: number;
    virtEnd: number;
    srcStart: number;
    srcEnd: number;
}

/** 虚拟文件 + 它的映射表 */
export interface VirtualFile {
    text: string;
    mappings: Mapping[];
}

/**
 * 源码里要被替换成结构代码的一段。
 *
 * 只用于 `{#for ...}` —— 它是唯一**引入变量**的模板结构（`{#if}` 不引入，
 * 标记丢掉就行，条件本身已经在表达式列表里）。
 *
 * `{#for error of errors} ... {/for}` 拆成三条：
 *
 * ```
 * { start: 节点起点,   end: contentStart, text: 'for (const ' }   // `{#for `
 * { start: contentEnd, end: contentEnd+1,  text: ') {' }          // 结尾的 `}`
 * { start: 末尾-6,     end: 末尾,          text: '}' }             // `{/for}`
 * ```
 *
 * 中间的 `error of errors` **不动**（走正常表达式映射），所以 `error` 在虚拟
 * 文件里有真实位置 —— F2 rename 能从 `{#for}` 那儿触发。
 */
export interface Marker {
    start: number;
    end: number;
    /** 替换成的文本；`keepSource` 为真时忽略 */
    text: string;
    /**
     * 保留源码原文（而不是换成 `text`）。
     *
     * 用于 `{#for error of errors}` 中间那段 —— 它得**原样**出现在虚拟文件里，
     * 才有位置可供 F2 / go-to-definition 使用。
     */
    keepSource?: boolean;
}

/** 段内线性缩放：把段的局部偏移换算到另一端 */
function scale(
    offset: number,
    fromStart: number,
    fromEnd: number,
    toStart: number,
    toEnd: number
): number {
    const fromLength = fromEnd - fromStart;
    const toLength = toEnd - toStart;

    if (fromLength <= 0 || toLength <= 0) return toStart;
    // 长度相同时直接平移，避免浮点误差把位置算偏一格
    if (fromLength === toLength) return toStart + (offset - fromStart);

    const ratio = (offset - fromStart) / fromLength;

    return toStart + Math.round(ratio * toLength);
}

/**
 * 虚拟文件偏移 → 源码偏移。
 *
 * 落在段外（段之间的空隙，比如被删掉的标签）时，对齐到**最近的前一段末尾**；
 * 前面没有段就落到第一段开头。
 */
export function virtToSrc(mappings: readonly Mapping[], offset: number): number {
    if (mappings.length === 0) return offset;

    let match: Mapping | null = null;

    for (const mapping of mappings) {
        if (offset < mapping.virtStart) break;

        match = mapping;
    }

    if (!match) return mappings[0]!.srcStart;
    // 超出最后一段：跟到它末尾
    if (offset > match.virtEnd) return match.srcEnd;

    return scale(
        offset,
        match.virtStart,
        match.virtEnd,
        match.srcStart,
        match.srcEnd
    );
}

/**
 * 源码偏移 → 虚拟文件偏移。
 *
 * 段按源码顺序也单调（拼接时保证），所以可以同样线性扫。落在段外时对齐到
 * 最近的前一段末尾 —— 光标在两段之间（比如标签里）通常就是这种情况。
 */
export function srcToVirt(mappings: readonly Mapping[], offset: number): number {
    if (mappings.length === 0) return offset;

    let match: Mapping | null = null;

    for (const mapping of mappings) {
        if (offset < mapping.srcStart) break;

        match = mapping;
    }

    if (!match) return mappings[0]!.virtStart;
    if (offset > match.srcEnd) return match.virtEnd;

    return scale(
        offset,
        match.srcStart,
        match.srcEnd,
        match.virtStart,
        match.virtEnd
    );
}

/** 一段虚拟位置换算回源码；`end` 按同样规则算，保证不会小于 `start` */
export function virtRangeToSrc(
    mappings: readonly Mapping[],
    start: number,
    end: number
): { start: number; end: number } {
    const mappedStart = virtToSrc(mappings, start);
    const mappedEnd = Math.max(mappedStart, virtToSrc(mappings, end));

    return { start: mappedStart, end: mappedEnd };
}
