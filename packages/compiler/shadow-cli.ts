import fs from 'node:fs';
import path from 'node:path';

import { generateShadow, SHADOW_SUFFIX } from './shadow.ts';

/*
 * 给 `tsc` / `eslint` 生成影子文件。
 *
 *     bun packages/compiler/shadow-cli.ts <目录>            # 生成
 *     bun packages/compiler/shadow-cli.ts <目录> --clean    # 只清理
 *
 * 影子文件和源文件同目录、固定后缀，所以 `tsc -p .` 会自动把它纳入检查
 *（前提是 tsconfig 的 `include` 覆盖了那个目录）。
 */

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.git', '.svelte-kit']);

const args = process.argv.slice(2);
const clean = args.includes('--clean');
const roots = args.filter((arg) => !arg.startsWith('--'));

if (roots.length === 0) {
    console.error('用法: bun shadow-cli.ts <目录> [--clean]');

    process.exit(1);
}

let written = 0;
let removed = 0;
let skipped = 0;

const walk = (dir: string): void => {
    let entries: fs.Dirent[];

    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return;
    }

    for (const entry of entries) {
        const full = path.join(dir, entry.name);

        if (entry.isDirectory()) {
            if (SKIP_DIRS.has(entry.name)) continue;

            walk(full);
            continue;
        }

        // 影子文件自己：清理时删掉，生成时忽略
        if (entry.name.endsWith(SHADOW_SUFFIX)) {
            if (clean) {
                fs.rmSync(full, { force: true });
                removed += 1;
            }

            continue;
        }

        if (!entry.name.endsWith('.grain')) continue;

        // `Foo.grain` -> `Foo.grain.shadow.ts`（去掉原后缀再加，别叠成 `.grain.grain`）
        const shadowPath = full.replace(/\.grain$/, '') + SHADOW_SUFFIX;

        if (clean) {
            if (fs.existsSync(shadowPath)) {
                fs.rmSync(shadowPath, { force: true });
                removed += 1;
            }

            continue;
        }

        const source = fs.readFileSync(full, 'utf8');
        const shadow = generateShadow(source, { filename: full });

        if (shadow === null) {
            // 没有 `<script>`（或解析不了）：别留下上一次的旧影子
            if (fs.existsSync(shadowPath)) fs.rmSync(shadowPath, { force: true });

            skipped += 1;
            continue;
        }

        fs.writeFileSync(shadowPath, shadow, 'utf8');
        written += 1;
    }
};

for (const root of roots) walk(path.resolve(root));

if (clean) {
    console.log(`已清理 ${removed} 个影子文件`);
} else {
    console.log(`生成 ${written} 个影子文件，跳过 ${skipped} 个（无 <script>）`);
}
