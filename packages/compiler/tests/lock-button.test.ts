/// <reference types="bun" />
import { beforeAll, it, expect } from 'bun:test';
import { Window } from 'happy-dom';
import type { Document } from 'happy-dom';
import { join } from 'node:path';

import { compile } from '..';

/**
 * 移动端播放器的全屏锁定按钮：点一下应该锁上、图标跟着换。
 *
 * 用真实的那段结构（section + button.lock + 两个 svg + 进度环），
 * 确认**类名确实跟着 `locked` 变** —— 如果这里通过，那问题就在 CSS 作用域。
 */

const runtimePath = join(import.meta.dir, '..', '..', 'runtime', 'index.ts');
const tmp = (...parts: string[]) => join(import.meta.dir, '..', '..', '..', '.tmp', ...parts);

let document: Document;
let window: Window;

beforeAll(() => {
    window = new Window();
    document = window.document as unknown as Document;

    const globals = globalThis as unknown as Record<string, unknown>;

    globals.document = document;
    globals.Node = window.Node;
    globals.window = window;
});

const mount = async (page: string): Promise<Element> => {
    const js = compile(page, { runtimeModule: runtimePath, filename: 'lock.grain' }).js;
    const file = tmp(`lock-${Math.random().toString(36).slice(2)}.ts`);

    await Bun.write(file, js);

    const module = await import(file);
    const target = document.createElement('div');

    document.body.appendChild(target);
    module.default(target);

    return target;
};

it('对照：赋值写在最外层时 class 会刷新', async () => {
    const target = await mount(`<script>
    let locked = $state(false);

    function onLockDown() {
        locked = true;
    }
</script>

<section class="player">
    <button class="lock {locked ? "locked" : ""}" onpointerdown={onLockDown}>
        <svg class="lock-open" viewBox="0 0 24 24"><path d="M7 11V7"></path></svg>
    </button>
</section>`);

    const button = target.querySelector('.lock') as HTMLElement;

    button.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true }));

    expect(button.className).toContain('locked');
});

it('点一下锁定，按钮的 class 跟着变（图标靠 .locked 切换）', async () => {
    const target = await mount(`<script>
    let locked = $state(false);

    function onLockDown() {
        if (!locked) {
            locked = true;

            return;
        }
    }
</script>

<section class="player">
    <button class="lock {locked ? "locked" : ""}" onpointerdown={onLockDown}>
        <svg class="lock-icon lock-open" viewBox="0 0 24 24"><path d="M7 11V7"></path></svg>
        <svg class="lock-icon lock-closed" viewBox="0 0 24 24"><path d="M7 11V7"></path></svg>
    </button>
</section>`);

    const button = target.querySelector('.lock') as HTMLElement;

    expect(button.className).not.toContain('locked');

    button.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true }));

    expect(button.className).toContain('locked');
});
