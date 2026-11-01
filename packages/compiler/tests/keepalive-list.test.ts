/// <reference types="bun" />
import { beforeAll, it, expect } from 'bun:test';

import { Window } from 'happy-dom';
import type { Document } from 'happy-dom';

import { compile } from '..';
import { creList } from '../../runtime/index.ts';

let document: Document;

beforeAll(() => {
    const window = new Window();

    document = window.document as unknown as Document;

    (globalThis as unknown as Record<string, unknown>).document = document;
});

const makeList = (keepalive: boolean) => {
    const renders: Node[] = [];

    const list = creList({
        render: (item: unknown) => {
            const element = document.createElement('p');

            element.textContent = String(item);
            renders.push(element);

            return { nodes: [element], update: () => {}, item, at: 0, key: item };
        },
        keepalive,
        key: (item: unknown) => item
    } as never);

    document.body.appendChild((list as unknown as { el: Node }).el);

    return { list, renders: renders as HTMLElement[] };
};

/**
 * for 的行内容写了 `grain:keepalive`：这一轮移出列表时节点留着，同 key 回来复用。
 * 这里直接对 `creList` 验证 —— 编译器只负责把 `keepalive: true` 传下来。
 */
it('keepalive 的列表：移出的项再回来复用（不重新 render）', () => {
    const { list, renders } = makeList(true);

    list.sync([1, 2]);
    expect(renders.length).toBe(2);

    list.sync([2]); // 1 被移出，节点留着
    expect(document.querySelectorAll('p').length).toBe(1);

    list.sync([1, 2]); // 1 又回来

    expect(document.querySelectorAll('p').length).toBe(2);
    expect(renders.length).toBe(2); // 没有第 3 次 render = 复用了
});

it('没有 keepalive 的列表：移除即销毁，回来重新 render', () => {
    const { list, renders } = makeList(false);

    list.sync([1, 2]);
    expect(renders.length).toBe(2);

    list.sync([2]);
    list.sync([1, 2]);

    expect(renders.length).toBe(3);
});

it('编译器把行上的 grain:keepalive 传成 creList 的 keepalive', () => {
    const withFlag = compile(
        `<script>let items = $state([1]);</script>
{#for item of items with key = item}<p grain:keepalive>{item}</p>{/for}`,
        { filename: 'Ka.grain' }
    ).js;

    const without = compile(
        `<script>let items = $state([1]);</script>
{#for item of items with key = item}<p>{item}</p>{/for}`,
        { filename: 'Ka.grain' }
    ).js;

    expect(withFlag).toContain('keepalive: true');
    expect(without).toContain('keepalive: false');
});
