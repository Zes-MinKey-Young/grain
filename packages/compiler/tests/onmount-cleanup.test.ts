/// <reference types="bun" />
import { beforeAll, it, expect } from 'bun:test';
import { Window } from 'happy-dom';
import type { Document } from 'happy-dom';
import { join } from 'node:path';
import { compile } from '..';

// `<script onmount>` 末尾 `return () => {...}` = 卸载时清理。
//
// 编译器把那个 `return` 包进箭头 IIFE 再交给 `registerCleanup`，运行时把清理
// 函数挂在组件外壳上 —— 调外壳（router 的 `dispose()` 就是这么用的）就跑一遍。

const runtimePath = join(import.meta.dir, '..', '..', 'runtime', 'index.ts');

let document: Document;

beforeAll(() => {
    const window = new Window();

    document = window.document as unknown as Document;

    const globals = globalThis as unknown as Record<string, unknown>;

    globals.document = document;
    globals.Node = window.Node;
    globals.window = window;
});

const mount = async (source: string): Promise<{ target: Element; dispose: () => void }> => {
    const js = compile(source, { runtimeModule: runtimePath }).js;
    const file = join(
        import.meta.dir,
        '..',
        '..',
        '..',
        '.tmp',
        `onmount-cleanup-${Math.random().toString(36).slice(2)}.ts`
    );

    await Bun.write(file, js);

    const module = await import(file);
    const target = document.createElement('div');

    document.body.appendChild(target);

    /*
     * `mount()` 返回组件外壳（可调用 = 更新通道）。
     * 卸载走 `.dispose()` —— 和 `router.ts` 里 `unmountPrevious()` 一致。
     */
    const shell = module.default(target) as unknown as {
        dispose?: () => void;
        (): void;
    };

    return { target, dispose: () => shell.dispose?.() };
};

it('runs the returned function when the shell is disposed', async () => {
    const { target, dispose } = await mount(`<script>
    let count = 0;
</script>
<script onmount>
    document.body.setAttribute('data-cleaned', 'no');

    return () => document.body.setAttribute('data-cleaned', 'yes');
</script>
<p>{count}</p>`);

    expect(document.body.getAttribute('data-cleaned')).toBe('no');
    expect(target.children.length).toBeGreaterThan(0);

    dispose();

    expect(document.body.getAttribute('data-cleaned')).toBe('yes');
});

it('leaves components without a cleanup untouched', async () => {
    const { dispose } = await mount(`<script>
    let count = 0;
</script>
<script onmount>
    document.body.setAttribute('data-plain', 'mounted');
</script>
<p>{count}</p>`);

    expect(document.body.getAttribute('data-plain')).toBe('mounted');

    // 没有清理函数：调外壳不该抛
    expect(() => dispose()).not.toThrow();
});

it('runs each cleanup only once', async () => {
    await mount(`<script>
    let count = 0;
</script>
<script onmount>
    document.body.setAttribute('data-ran', '0');

    return () => {
        const now = Number(document.body.getAttribute('data-ran'));

        document.body.setAttribute('data-ran', String(now + 1));
    };
</script>
<p>{count}</p>`);

    // 重新拿一次句柄（上面那个用例已经 dispose 过一次，这里再取一份新的）
    const { dispose } = await mount(`<script>
    let count = 0;
</script>
<script onmount>
    return () => {
        const now = Number(document.body.getAttribute('data-ran'));

        document.body.setAttribute('data-ran', String(now + 1));
    };
</script>
<p>{count}</p>`);

    dispose();
    dispose();

    expect(document.body.getAttribute('data-ran')).toBe('1');
});
