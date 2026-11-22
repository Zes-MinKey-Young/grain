/// <reference types="bun" />

import { it, expect } from 'bun:test';

import { srcToVirt, virtToSrc, type Mapping } from '../src/mapping.js';

/**
 * 位置映射的换算规则。
 *
 * 虚拟文件和源码不再等长（模板会变成真代码），所有 `offset` 都要过这张表。
 */

/** 1:1 的段（`<script>` 内容、模板表达式）—— 换算应退化成恒等 */
const identity: Mapping[] = [
    { virtStart: 0, virtEnd: 100, srcStart: 0, srcEnd: 100 },
];

it('identity segments map 1:1', () => {
    for (const at of [0, 1, 37, 99, 100]) {
        expect(virtToSrc(identity, at)).toBe(at);
        expect(srcToVirt(identity, at)).toBe(at);
    }
});

/** 一段变长：源码 10 字符 → 虚拟 20 字符 */
const stretched: Mapping[] = [
    { virtStart: 0, virtEnd: 20, srcStart: 0, srcEnd: 10 },
];

it('stretched segments scale linearly', () => {
    expect(virtToSrc(stretched, 0)).toBe(0);
    expect(virtToSrc(stretched, 10)).toBe(5);
    expect(virtToSrc(stretched, 20)).toBe(10);

    expect(srcToVirt(stretched, 0)).toBe(0);
    expect(srcToVirt(stretched, 5)).toBe(10);
    expect(srcToVirt(stretched, 10)).toBe(20);
});

/** 多段：中间插了一段生成代码，后面的都要跟着平移 */
const three: Mapping[] = [
    { virtStart: 0, virtEnd: 10, srcStart: 0, srcEnd: 10 },
    // 虚拟里多出 20 个字符（`for (const x of y) {` 之类）
    { virtStart: 30, virtEnd: 40, srcStart: 10, srcEnd: 20 },
    { virtStart: 50, virtEnd: 60, srcStart: 20, srcEnd: 30 },
];

it('follows the shift introduced by inserted code', () => {
    expect(virtToSrc(three, 15)).toBe(10); // 落在空隙：跟到前一段末尾
    expect(virtToSrc(three, 35)).toBe(15); // 第二段中间
    expect(virtToSrc(three, 55)).toBe(25); // 第三段中间

    expect(srcToVirt(three, 15)).toBe(35);
    expect(srcToVirt(three, 25)).toBe(55);
});

it('clamps outside the table', () => {
    // 比第一段还靠前
    expect(virtToSrc(three, -5)).toBe(0);
    expect(srcToVirt(three, -5)).toBe(0);

    // 超出最后一段
    expect(virtToSrc(three, 999)).toBe(30);
    expect(srcToVirt(three, 999)).toBe(60);
});

it('empty mapping falls through', () => {
    expect(virtToSrc([], 42)).toBe(42);
    expect(srcToVirt([], 42)).toBe(42);
});
