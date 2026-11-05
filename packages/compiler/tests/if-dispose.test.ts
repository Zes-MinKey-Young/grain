import { it, expect } from 'bun:test';

import { compile } from '..';

/**
 * `{#if}` 分支里的 `{#for}` 生成的是独立的列表对象，它插入的行**不在**分支
 * fragment 的节点集合里。以前切分支只摘 fragment 自己的节点，列表还活着，
 * 切回来时旧行会被再插一遍（表现为"新布局追加在旧布局下面"）。
 *
 * 现在分支返回的对象上带 `dispose()`，切换时调用并把缓存项丢掉。
 */
it('disposes the lists of the branch being left behind', () => {
    const js = compile(
        `<script>
    let tab = $state(0);
    let items = $state([1, 2]);
</script>
{#if tab === 0}
    {#for item of items with key = item}<p>{item}</p>{/for}
{:else}
    <p>other</p>
{/if}`,
        { filename: 'IfDispose.grain' }
    ).js;

    // 分支上挂了 dispose，且里面点名了那个列表
    expect(js).toContain('dispose: () => { __list$');
    expect(js).toContain('?.dispose?.()');

    // 切换分支时：先 dispose，再把缓存项清掉（否则切回来会复用已报废的列表）
    expect(js).toContain('__prevWhich');
    expect(js).toMatch(/__ifCache\$\d+\[__prevWhich\] = undefined/);
});

it('no branch matches 时也要 teardown', () => {
    // `{#if flag}` + flag=false：`__which` 是 -1，早退会让上一支既不 dispose、
    // 缓存项也不清 —— 关掉的面板整棵树就这么留着，下次打开还复用旧实例
    const js = compile(
        `<script>
    let open = $state(true);
</script>
{#if open}
    <p>content</p>
{/if}`,
        { filename: 'IfNoBranch.grain' }
    ).js;

    expect(js).toMatch(/if \(__which < 0\) \{\s*__ifTearDown\$\d+\(\);\s*return \[\];\s*\}/);
});

it('does not emit dispose plumbing for branchless components', () => {
    const js = compile('<p>hello</p>', { filename: 'Plain.grain' }).js;

    expect(js).not.toContain('__prevWhich');
});
