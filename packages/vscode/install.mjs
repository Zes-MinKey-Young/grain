import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * 一键：升版本 -> 构建 -> 打包 vsix -> 装进编辑器。
 *
 *     cd packages/vscode && bun install.mjs
 *     cd packages/vscode && bun install.mjs --no-bump    # 不升版本
 *
 * 装完编辑器还要**重载窗口**（命令行列不出来这一步），脚本最后会提示。
 */

const dir = path.dirname(fileURLToPath(import.meta.url));
const manifestPath = path.join(dir, 'package.json');

const args = process.argv.slice(2);
const bump = !args.includes('--no-bump');

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

if (bump) {
    // `0.4.9` -> `0.4.10`
    const parts = manifest.version.split('.');
    const patch = Number(parts[parts.length - 1]) + 1;

    parts[parts.length - 1] = String(patch);
    manifest.version = parts.join('.');

    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 4)}\n`, 'utf8');
    console.log(`版本 -> ${manifest.version}`);
} else {
    console.log(`版本保持 ${manifest.version}`);
}

const vsix = path.join(dir, `grain-vscode-${manifest.version}.vsix`);

const run = (command, label) => {
    process.stdout.write(`${label}... `);

    try {
        execSync(command, { cwd: dir, stdio: 'pipe', encoding: 'utf8' });
        console.log('ok');
    } catch (error) {
        console.log('失败');
        console.error((error.stdout ?? '') + (error.stderr ?? ''));
        process.exit(1);
    }
};

run(
    'bun build ./src/extension.ts --target=node --format=cjs --external vscode --outfile=dist/extension.js',
    '构建'
);

run(
    'bunx @vscode/vsce package --no-dependencies --allow-missing-repository --no-git-tag-version',
    '打包'
);

if (!fs.existsSync(vsix)) {
    console.error(`没找到 ${vsix}`);
    process.exit(1);
}

run(
    `code --install-extension "${vsix}" --force`,
    '安装'
);

console.log(`
装好了（${manifest.version}）。

还差最后一步：在编辑器里按 Ctrl+Shift+P -> "Developer: Reload Window"
（扩展宿主不会热更新，不重载还是旧代码）
`);
