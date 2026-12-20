#!/usr/bin/env bun
/**
 * grain 发布脚本：更新三个 npm 包的版本号 → 提交 → 打 tag → 推送。
 *
 * 推送 `v<version>` tag 后由 GitHub Actions 的 publish workflow 发布
 * @graints/runtime、@graints/vite-plugin、@graints/create-grain。
 *
 * 用法：bun scripts/release.mjs <version> [--yes] [--no-push]
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const PACKAGE_FILES = [
    'packages/runtime/package.json',
    'packages/vite-plugin/package.json',
    'packages/create-grain/package.json'
];

const argv = process.argv.slice(2);
let version = '';
let yes = false;
let noPush = false;

for (const arg of argv) {
    if (arg === '--yes' || arg === '-y') yes = true;
    else if (arg === '--no-push') noPush = true;
    else if (arg.startsWith('-')) throw new Error(`未知参数: ${arg}`);
    else if (!version) version = arg;
    else throw new Error(`多余参数: ${arg}`);
}

if (!version) throw new Error('缺少版本号。用法: bun scripts/release.mjs <version>');
if (!VERSION_RE.test(version)) throw new Error(`版本号格式不对: ${version}`);

function run(cmd, args, options = {}) {
    return execFileSync(cmd, args, { cwd: ROOT, stdio: options.capture ? 'pipe' : 'inherit', encoding: 'utf8' });
}

function git(...args) {
    return run('git', args, { capture: true }).trim();
}

function assertClean() {
    const status = git('status', '--porcelain', '--untracked-files=no');
    if (status) throw new Error(`有未提交的改动，先处理干净:\n${status}`);

    const branch = git('branch', '--show-current');
    if (branch !== 'master') throw new Error(`当前分支是 ${branch || '(detached)'}，发布需要在 master 分支`);
}

function assertTagFree(tag) {
    try {
        git('rev-parse', '-q', '--verify', `refs/tags/${tag}`);
        throw new Error(`已经存在 tag ${tag}`);
    } catch (error) {
        if (!String(error.message).includes('已经存在')) return;
        throw error;
    }
}

async function confirm(question) {
    if (yes) return;

    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await rl.question(`${question} (y/N) `)).trim().toLowerCase();
    rl.close();

    if (answer !== 'y' && answer !== 'yes') {
        console.log('已取消');
        process.exit(0);
    }
}

assertClean();
assertTagFree(`v${version}`);

for (const rel of PACKAGE_FILES) {
    const file = join(ROOT, rel);
    const raw = readFileSync(file, 'utf8');
    const pkg = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (pkg.version === version) throw new Error(`${rel} 版本号已经是 ${version}`);

    const updated = raw.replace(/^([ \t]*"version"[ \t]*:[ \t]*")[^"]+(")/m, `$1${version}$2`);
    if (updated === raw) throw new Error(`${rel} 里找不到 version 字段`);
    writeFileSync(file, updated);
}

git('add', ...PACKAGE_FILES);
git('commit', '-m', `chore: bump to ${version}`);
git('tag', `v${version}`);

console.log(`[grain] 已提交并打 tag v${version}`);

if (noPush) {
    console.log('已跳过推送（--no-push）');
    process.exit(0);
}

await confirm(`确认推送 grain master 和 tag v${version}？`);
git('push', 'origin', 'HEAD');
git('push', 'origin', `refs/tags/v${version}`);
console.log(`[grain] 已推送，等待 GitHub Actions 发布 @graints/*@${version}`);
