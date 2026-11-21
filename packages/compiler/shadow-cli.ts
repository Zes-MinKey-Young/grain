import fs from 'node:fs';
import path from 'node:path';

import {
    ensureShadowDir,
    generateShadow,
    packageRootOf,
    shadowPathFor,
    SHADOW_DIR,
    SHADOW_SUFFIX
} from './shadow.ts';

/*
 * 给 `tsc` / `eslint` 生成影子文件。
 *
 *     bun packages/compiler/shadow-cli.ts <目录>            # 生成
 *     bun packages/compiler/shadow-cli.ts <目录> --clean    # 只清理
 *
 * 影子写在 `<包根>/.grain-shadow/src/...`（镜像源码结构），配合 tsconfig 的
 * `rootDirs: ["src", ".grain-shadow/src"]` 让里面的相对 import 解析回真实源码。
 */

const SKIP_DIRS = new Set([
    'node_modules',
    'dist',
    'build',
    '.git',
    '.grain-shadow',
    '.svelte-kit'
]);

/** 上一版把影子放在源码同目录，这里顺带清掉 */
const LEGACY_SUFFIX = '.grain.shadow.ts';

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

const dropFile = (file: string): void => {
    if (!fs.existsSync(file)) return;

    fs.rmSync(file, { force: true });
    removed += 1;
};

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
            if (entry.name === SHADOW_DIR) {
                // `--clean` 时整个影子目录删掉；生成时跳过（里面不是源码）
                if (clean) {
                    fs.rmSync(full, { recursive: true, force: true });
                    removed += 1;
                }

                continue;
            }

            if (SKIP_DIRS.has(entry.name)) continue;

            walk(full);
            continue;
        }

        // 旧格式（和源码同目录）
        if (entry.name.endsWith(LEGACY_SUFFIX)) {
            dropFile(full);

            continue;
        }

        if (!entry.name.endsWith('.grain')) continue;

        const shadowPath = shadowPathFor(full);

        if (clean) {
            dropFile(shadowPath);

            continue;
        }

        const source = fs.readFileSync(full, 'utf8');
        const shadow = generateShadow(source, { filename: full });

        if (shadow === null) {
            // 没有 `<script>`（或解析不了）：别留下上一次的旧影子
            dropFile(shadowPath);
            skipped += 1;

            continue;
        }

        // 顺带放好占位的 `tsconfig.json`，别让 VS Code 向上找到别的项目
        ensureShadowDir(packageRootOf(full));
        // 子目录（`components/buttons` 之类）还得自己建
        fs.mkdirSync(path.dirname(shadowPath), { recursive: true });
        fs.writeFileSync(shadowPath, shadow, 'utf8');
        written += 1;
    }
};

for (const root of roots) walk(path.resolve(root));

if (clean) {
    console.log(`已清理 ${removed} 个影子（含 ${SHADOW_DIR} 目录）`);
} else {
    console.log(
        `生成 ${written} 个影子到 ${SHADOW_DIR}/，跳过 ${skipped} 个（无 <script>）`
    );
}
