import * as vscode from 'vscode';

import type { Analysis } from './analysis.js';
import { updateDiagnostics } from './diagnostics.js';
import { registerProviders, SELECTOR } from './providers.js';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { log, setDebug } from './log.js';
import { forgetTsconfig, setVirtualProvider, useTsconfig } from './typescript.js';

/** 缓存的分析连带它当时的文档版本：版本对不上就说明文档又改过了，这份不能再用 */
const analyses = new Map<string, { analysis: Analysis; version: number }>();

/**
 * 缓存里那份跟眼前的文档是不是同一个版本。
 *
 * 补全 / hover 来问的时候文档往往已经比上次分析时新了几个字符，
 * 拿旧内容去问 TS 位置会对不上（`Math.` 会被当成别处，点号那一下直接白给）。
 */
function cachedAnalysis(document: vscode.TextDocument): Analysis | undefined {
    const entry = analyses.get(document.uri.toString());

    return entry?.version === document.version ? entry.analysis : undefined;
}

/** 右下角的 Grain 状态项，悬停能看到当前用的 tsconfig */
let statusItem: vscode.LanguageStatusItem | null = null;

/**
 * 编译器（连带 typescript-estree → TypeScript）只能惰性加载：
 * 激活时同步 require 会把扩展宿主拖到 10 秒启动超时。
 */
type AnalysisModule = typeof import('./analysis.js');

let analysisModule: AnalysisModule | null = null;

function getAnalysisModule(): AnalysisModule {
    return (analysisModule ??= require('./analysis.js') as AnalysisModule);
}

function isGrain(document: vscode.TextDocument): boolean {
    return document.languageId === 'grain';
}

/**
 * 从当前文件所在目录往上找最近的 tsconfig.json（跟 TypeScript 自己的做法一样），
 * 到工作区根为止。找不到就用插件自带的一套（含 DOM）。
 */
function nearestTsconfig(document: vscode.TextDocument): string | null {
    const folder = vscode.workspace.getWorkspaceFolder(document.uri);
    if (!folder) return null;

    const root = folder.uri.fsPath.toLowerCase();
    let directory = dirname(document.uri.fsPath);

    while (directory.toLowerCase().startsWith(root)) {
        const candidate = join(directory, 'tsconfig.json');
        if (existsSync(candidate)) return candidate;

        const parent = dirname(directory);
        if (parent === directory) break;

        directory = parent;
    }

    return null;
}

/**
 * 右下角那个 Grain 状态项。
 * 悬停能看到当前用的是哪个 tsconfig —— 找不到的话也写清楚从哪儿往上找过。
 */
function describeTsconfig(status: vscode.LanguageStatusItem, document: vscode.TextDocument, file: string | null): void {
    if (file) {
        status.detail = `tsconfig: ${vscode.workspace.asRelativePath(file, false)}`;
        status.command = {
            command: 'vscode.open',
            title: 'Open tsconfig.json',
            arguments: [vscode.Uri.file(file)]
        };

        return;
    }

    const from = vscode.workspace.asRelativePath(dirname(document.uri.fsPath), false);

    status.detail = `tsconfig: not found (searched up from ${from} to the workspace root) — using the built-in config (includes DOM)`;
    status.command = undefined;
}

function refresh(document: vscode.TextDocument, collection: vscode.DiagnosticCollection): void {
    if (!isGrain(document)) return;

    // 用离这个文件最近的 tsconfig，并在状态项里写出来
    const tsconfig = nearestTsconfig(document);

    useTsconfig(tsconfig);
    if (statusItem) describeTsconfig(statusItem, document, tsconfig);

    try {
        const { analyze } = getAnalysisModule();
        const analysis = analyze(document.getText(), document.uri.fsPath);

        log('analyze', document.uri.fsPath, 'script', analysis.root?.script ? 'yes' : 'no');

        analyses.set(document.uri.toString(), { analysis, version: document.version });
        updateDiagnostics(document, collection, analysis);

        // 语言服务要加载 lib.es2022.d.ts，放后台预热，启动阶段不碰它
        setTimeout(() => analysis.warmup(), 0);
    } catch (error) {
        // 分析炸了也要把旧的诊断清掉，否则红线会一直挂着
        console.error('[grain] analysis failed', error);
        collection.delete(document.uri);

        // 缓存也必须一起清：hover / 补全 / 语义高亮都是从 `analyses` 里取最新结果的，
        // 留着上一份就等于"文件已经改坏了，界面还显示改之前的样子"。更糟的是
        // 一旦某次分析在**写进缓存之后、注册 provider 之前**抛错，后续每轮都可能
        // 读到这份旧结果 —— 现象就是"爆红一次之后怎么改都不响应"
        const key = document.uri.toString();

        analyses.get(key)?.analysis.dispose();
        analyses.delete(key);
    }
}

/**
 * 编译产物的虚拟文档。
 *
 * 走 TextDocumentContentProvider 而不是 `openTextDocument({ content })`：
 * 后者建出来的是 Untitled 文档，一打开就带着未保存标记；
 * 前者有真实 URI，标签页直接显示 `App.grain.js`，而且是只读的，不会有保存提示。
 */
const OUTPUT_SCHEME = 'grain-output';

class OutputProvider implements vscode.TextDocumentContentProvider {
    private contents = new Map<string, string>();
    private changed = new vscode.EventEmitter<vscode.Uri>();

    readonly onDidChange = this.changed.event;

    set(uri: vscode.Uri, content: string): void {
        this.contents.set(uri.toString(), content);
        // 已经开着的那个标签页跟着刷新，不用关掉重开
        this.changed.fire(uri);
    }

    provideTextDocumentContent(uri: vscode.Uri): string {
        return this.contents.get(uri.toString()) ?? '';
    }
}

const outputs = new OutputProvider();

/** `App.grain` -> `grain-output:/.../App.grain.js`，标签页上显示的就是这个文件名 */
function outputUri(source: vscode.Uri, kind: 'js' | 'css'): vscode.Uri {
    return vscode.Uri.from({ scheme: OUTPUT_SCHEME, path: `${source.path}.${kind}` });
}

async function showCompiled(editor: vscode.TextEditor, kind: 'js' | 'css'): Promise<void> {
    const { analyze } = getAnalysisModule();
    const result = analyze(editor.document.getText(), editor.document.uri.fsPath).compiled();

    if (!result) {
        vscode.window.showErrorMessage('Compilation failed — check the Problems panel for errors');
        return;
    }

    const content = kind === 'js' ? result.js : result.css;

    if (kind === 'css' && !content.trim()) {
        vscode.window.showInformationMessage('This component has no <style>');
        return;
    }

    const uri = outputUri(editor.document.uri, kind);
    outputs.set(uri, content);

    const document = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(document, { preview: false });
}

/**
 * 把当前 `.grain` 的**虚拟 TypeScript** 摊开给人看。
 *
 * 语言服务看到的就是这份：`<script>` 原样、模板表达式铺成 `( ... );`、
 * `{#for}` 变成真循环、末尾挂着 `__grain_bindable` 和各种检查语句。
 * 诊断位置、hover、F2 全都基于它 —— 排查"为什么这里不报错 / 报错位置不对"
 * 时，先看这一份比猜快得多。
 *
 * 用 `grain-output:` 这个 scheme，和编译产物共用一套 provider：只读、
 * 不会提示保存，重新执行命令时已打开的标签页会跟着刷新。
 */
async function showVirtual(editor: vscode.TextEditor): Promise<void> {
    /*
     * 优先用缓存的那份 —— 它才是语言服务当前真正在看的内容。刚打开、还没
     * 分析完时退回现编一份（等于未来的版本），总比什么都不给强。
     */
    const analysis =
        cachedAnalysis(editor.document) ??
        getAnalysisModule().analyze(
            editor.document.getText(),
            editor.document.uri.fsPath
        );

    const uri = vscode.Uri.from({
        scheme: OUTPUT_SCHEME,
        path: `${editor.document.uri.path}.virtual.ts`
    });

    outputs.set(uri, analysis.virtualText());

    const document = await vscode.workspace.openTextDocument(uri);

    await vscode.window.showTextDocument(document, {
        preview: false,
        viewColumn: vscode.ViewColumn.Beside
    });
}

export function activate(context: vscode.ExtensionContext): void {
    // 无条件的：用来确认扩展到底有没有激活（「输出 → Grain」里看）
    log('extension activated', 'version', String(context.extension.packageJSON?.version ?? '?'));

    // 语言服务要解析一个没打开过的 .grain（tsconfig 的 `paths` 经常指向这种文件）时，
    // 由这里临时编一份虚拟文件给它
    setVirtualProvider((file) => {
        try {
            return getAnalysisModule().analyze(readFileSync(file, 'utf8'), file).virtualText();
        } catch (error) {
            log('virtual provider failed', file, String(error));

            return null;
        }
    });

    const collection = vscode.languages.createDiagnosticCollection('grain');
    context.subscriptions.push(collection);

    registerProviders(
        context,
        cachedAnalysis,
        (document) => {
            if (!isGrain(document)) return undefined;

            // 缓存那份不是当前版本（文档改过了），就按眼前的文本重新分析
            const analysis = getAnalysisModule().analyze(document.getText(), document.uri.fsPath);

            analyses.set(document.uri.toString(), { analysis, version: document.version });

            return analysis;
        }
    );

    statusItem = vscode.languages.createLanguageStatusItem('grain.status', SELECTOR);
    statusItem.name = 'Grain';
    statusItem.text = 'Grain';
    statusItem.detail = 'tsconfig: no file analyzed yet';

    context.subscriptions.push(statusItem);

    // 响应式变量画黄色下划线 —— 一眼能看出哪些变量是响应式的。
    // 用装饰而不是 diagnostic：后者会进「问题」面板，每个引用都挂一条太吵。
    // 直线而不是波浪：波浪看着跟 warning 一样，分不清是提示还是报错
    const reactive = vscode.window.createTextEditorDecorationType({
        textDecoration: 'underline solid #d4af37'
    });

    context.subscriptions.push(reactive);

    const paintReactive = (editor: vscode.TextEditor | undefined): void => {
        if (!editor || !isGrain(editor.document)) return;

        // 缓存那份可能不是当前版本（文档改过了）—— 位置错位就是这么来的，
        // 所以版本不符就按眼前的文本重新分析
        let cached = analyses.get(editor.document.uri.toString());

        if (!cached || cached.version !== editor.document.version) {
            cached = {
                analysis: getAnalysisModule().analyze(editor.document.getText(), editor.document.uri.fsPath),
                version: editor.document.version
            };

            analyses.set(editor.document.uri.toString(), cached);
        }

        editor.setDecorations(
            reactive,
            cached.analysis.stateReferences().map((reference) => {
                const start = editor.document.positionAt(reference.start);
                const end = editor.document.positionAt(reference.end);

                return new vscode.Range(start, end);
            })
        );
    };

    context.subscriptions.push(
        vscode.window.onDidChangeActiveTextEditor(paintReactive),
        // 文档改过之后重新画：分析结果由 registerProviders 那边更新，这里只取最新的
        vscode.workspace.onDidChangeTextDocument((event) => {
            if (event.document.uri.toString() === vscode.window.activeTextEditor?.document.uri.toString()) {
                paintReactive(vscode.window.activeTextEditor);
            }
        })
    );

    paintReactive(vscode.window.activeTextEditor);

    const syncDebug = () =>
        setDebug(vscode.workspace.getConfiguration('grain').get<boolean>('debug', false));

    syncDebug();

    // 有 AI 补全时我们的列表可能被压住。把这几个设置的**生效值**打出来
    // （用户设置 / 别的扩展的默认值都会盖过 package.json 里的 configurationDefaults）
    const editor = vscode.workspace.getConfiguration('editor', { languageId: 'grain' });

    log(
        'effective suggestion settings',
        'inlineSuggest.enabled', editor.get('inlineSuggest.enabled'),
        '| inlineSuggest.suppressSuggestions', editor.get('inlineSuggest.suppressSuggestions'),
        '| quickSuggestions', JSON.stringify(editor.get('quickSuggestions')),
        '| wordBasedSuggestions', editor.get('wordBasedSuggestions')
    );

    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration('grain')) syncDebug();
        }),
        // tsconfig 改了：作废缓存，把所有 .grain 重新分析一遍
        vscode.workspace.onDidSaveTextDocument((document) => {
            if (!document.uri.fsPath.endsWith('tsconfig.json')) return;

            forgetTsconfig();

            for (const other of vscode.workspace.textDocuments) {
                if (isGrain(other)) schedule(other);
            }
        })
    );

    // 改完停一下再解析，避免每个按键都跑一遍编译器。
    // 每个文档各用各的定时器：共用一个的话，切到另一个文档编辑会把前一个的刷新取消掉
    const timers = new Map<string, NodeJS.Timeout>();

    const schedule = (document: vscode.TextDocument) => {
        if (!isGrain(document)) return;

        const key = document.uri.toString();
        clearTimeout(timers.get(key));

        timers.set(
            key,
            setTimeout(() => {
                timers.delete(key);
                refresh(document, collection);
            }, 300)
        );
    };

    context.subscriptions.push(
        vscode.workspace.onDidOpenTextDocument(schedule),
        vscode.workspace.onDidChangeTextDocument((event) => schedule(event.document)),
        vscode.workspace.onDidSaveTextDocument((document) => {
            // 组件改了，别的文档缓存的它的 props 得作废。
            // 分析模块还没加载过的话，缓存本来就不存在
            if (isGrain(document) && analysisModule) {
                analysisModule.forgetComponent(document.uri.fsPath);
            }

            schedule(document);
        }),
        vscode.workspace.onDidCloseTextDocument((document) => {
            const key = document.uri.toString();

            clearTimeout(timers.get(key));
            timers.delete(key);

            analyses.get(key)?.analysis.dispose();
            analyses.delete(key);
            collection.delete(document.uri);
        })
    );

    // 已经在打开的文档晚点再扫：躲开扩展宿主的启动窗口，别在启动阶段把编译器拉起来
    setTimeout(() => {
        for (const document of vscode.workspace.textDocuments) schedule(document);
    }, 2000);

    const compileCommand = (kind: 'js' | 'css') =>
        vscode.commands.registerCommand(
            `grain.compile${kind === 'js' ? 'Js' : 'Css'}`,
            async () => {
                const editor = vscode.window.activeTextEditor;

                if (!editor || !isGrain(editor.document)) {
                    vscode.window.showWarningMessage('The current file is not a .grain file');
                    return;
                }

                await showCompiled(editor, kind);
            }
        );

    /**
     * 逃生舱：把分析相关的缓存（文档分析 / tsconfig / 组件 props）全清掉重新来。
     *
     * 扩展内部状态一旦卡住（比如某个文档的分析结果再也不更新），重启窗口太重，
     * 跑这个命令就够。
     */
    /** 摊开当前文件的虚拟 TypeScript（语言服务实际看到的内容） */
    const virtualCommand = vscode.commands.registerCommand('grain.showVirtualFile', async () => {
        const editor = vscode.window.activeTextEditor;

        if (!editor || !isGrain(editor.document)) {
            vscode.window.showWarningMessage('The current file is not a .grain file');
            return;
        }

        await showVirtual(editor);
    });

    const restartCommand = vscode.commands.registerCommand('grain.restartAnalysis', () => {
        for (const entry of analyses.values()) entry.analysis.dispose();

        analyses.clear();
        collection.clear();
        forgetTsconfig();

        for (const document of vscode.workspace.textDocuments) {
            if (isGrain(document)) schedule(document);
        }

        vscode.window.showInformationMessage('Grain: analysis cache cleared, re-analyzing…');
    });

    context.subscriptions.push(
        vscode.workspace.registerTextDocumentContentProvider(OUTPUT_SCHEME, outputs),
        compileCommand('js'),
        compileCommand('css'),
        virtualCommand,
        restartCommand
    );
}

export function deactivate(): void {
    analyses.clear();
}
