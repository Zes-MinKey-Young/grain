import { readFileSync } from 'node:fs';

import * as vscode from 'vscode';

import type { Analysis, ComponentProp } from './analysis.js';
import { realName, typescriptService, type Definition } from './typescript.js';
import { attributesIn, identifierAt } from './ast-utils.js';
import { log } from './log.js';

/** 带上 scheme，免得 VSCode 警告 "document selector without scheme" */
export const SELECTOR: vscode.DocumentSelector = { scheme: 'file', language: 'grain' };

/** 取光标在文档里的偏移 */
function offsetAt(document: vscode.TextDocument, position: vscode.Position): number {
    return document.offsetAt(position);
}

/**
 * 定义跳转的目标位置。
 *
 * 跨文件时（`HTMLElement` 跳到 lib.dom.d.ts）偏移量属于**目标文件**，
 * 得按目标文件的内容换算行列，不能用当前文档的。
 */
function locationOf(document: vscode.TextDocument, entry: Definition): vscode.Location {
    if (!entry.file) {
        return new vscode.Location(
            document.uri,
            new vscode.Range(document.positionAt(entry.start), document.positionAt(entry.end))
        );
    }

    let text = '';

    try {
        text = readFileSync(entry.file, 'utf8');
    } catch {
        // 读不到就退到文件开头，至少能打开那个文件
        return new vscode.Location(vscode.Uri.file(entry.file), new vscode.Position(0, 0));
    }

    const at = (offset: number): vscode.Position => {
        const before = text.slice(0, offset);
        const line = before.split('\n').length - 1;

        return new vscode.Position(line, offset - (before.lastIndexOf('\n') + 1));
    };

    return new vscode.Location(
        vscode.Uri.file(entry.file),
        new vscode.Range(at(entry.start), at(entry.end))
    );
}

/**
 * 光标下的标识符对应的声明。
 * 模板里的 `{count}` 和 `<script>` 里的 `count` 都算。
 */
function declarationAt(analysis: Analysis, document: vscode.TextDocument, position: vscode.Position) {
    const offset = offsetAt(document, position);

    const expression = analysis.expressionAt(offset);
    const script = expression ? null : analysis.scriptAt(offset);
    if (!expression && !script) return null;

    const name = identifierAt(expression ? expression.content : script?.content, offset);
    if (!name) return null;

    return analysis.all.get(name) ?? analysis.declarations.get(name) ?? null;
}

/**
 * 光标下是不是某个导入组件的属性名。
 * 属性没有位置信息，所以拿元素的位置回头扫标签头部。
 */
function componentAttributeAt(
    analysis: Analysis,
    document: vscode.TextDocument,
    position: vscode.Position
): { component: string; prop: ComponentProp } | null {
    const offset = offsetAt(document, position);
    const element = analysis.elementAt(offset);
    if (!element) return null;

    const props = analysis.componentProps(element.name);
    if (props.length === 0) return null;

    const attribute = attributesIn(document.getText(), element.nameEnd, element.end).find(
        (item) => offset >= item.start && offset <= item.end
    );

    const prop = attribute && props.find((item) => item.name === attribute.name);
    if (!prop) return null;

    return { component: element.name, prop };
}

// ---------------------------------------------------------------- 补全

/** 记下补全发生的位置，resolve 详情时要拿它去问语言服务 */
const completionContext = new WeakMap<
    vscode.CompletionItem,
    { document: vscode.TextDocument; offset: number }
>();

/** `ts.ScriptElementKind` -> VS Code 的图标 */
const KIND_BY_TS: Record<string, vscode.CompletionItemKind> = {
    keyword: vscode.CompletionItemKind.Keyword,
    class: vscode.CompletionItemKind.Class,
    interface: vscode.CompletionItemKind.Interface,
    enum: vscode.CompletionItemKind.Enum,
    enumMember: vscode.CompletionItemKind.EnumMember,
    module: vscode.CompletionItemKind.Module,
    function: vscode.CompletionItemKind.Function,
    method: vscode.CompletionItemKind.Method,
    property: vscode.CompletionItemKind.Property,
    parameter: vscode.CompletionItemKind.Variable,
    var: vscode.CompletionItemKind.Variable,
    let: vscode.CompletionItemKind.Variable,
    const: vscode.CompletionItemKind.Constant,
    alias: vscode.CompletionItemKind.Reference,
    type: vscode.CompletionItemKind.TypeParameter,
    primitiveType: vscode.CompletionItemKind.TypeParameter
};

function kindOf(kind: string): vscode.CompletionItemKind {
    return KIND_BY_TS[kind] ?? vscode.CompletionItemKind.Variable;
}

// ---------------------------------------------------------------- 语义高亮

const TOKEN_TYPES = [
    'class',
    'enum',
    'interface',
    'namespace',
    'typeParameter',
    'type',
    'parameter',
    'variable',
    'enumMember',
    'property',
    'function',
    'method'
];

/** 顺序要跟 typescript.ts 里的 TOKEN_MODIFIER_NAMES 一致 */
const TOKEN_MODIFIERS = ['declaration', 'static', 'async', 'readonly', 'defaultLibrary', 'local'];

const LEGEND = new vscode.SemanticTokensLegend(TOKEN_TYPES, TOKEN_MODIFIERS);

/** 一个属性候选。`order` 决定排序：`bind:` 形式在最前 */
function attributeItem(name: string, prop: ComponentProp, order: string): vscode.CompletionItem {
    const item = new vscode.CompletionItem(name, vscode.CompletionItemKind.Property);

    item.detail = `${prop.name}${prop.optional ? '?' : ''}: ${prop.type}`;
    item.insertText = new vscode.SnippetString(`${name}={$0}`);
    item.sortText = `${order}${name}`;

    if (prop.bindable) {
        item.documentation = new vscode.MarkdownString(
            'Bindable — the child declares it with `$bindable`, so writes go back to the parent'
        );
    }

    return item;
}

/**
 * 用**磁盘内容**算行列，不用 `TextDocument.positionAt`。
 *
 * `positionAt` 基于 VS Code 内存里的文档。如果文件刚在磁盘上被改过、编辑器
 * 还没 reload，两者内容会不同（实测 `+page.grain` 差了 20 个字符），算出来的
 * 位置就指向别处 —— 表现是 peek 里高亮的范围错位。
 *
 * TS 读的也是磁盘内容，所以以磁盘为准。`Location` 被打开时 VS Code 会按
 * 当时的磁盘内容解释行列，不会错。
 *
 * @param shift 文件带 BOM 时的补偿（VS Code 文档里 BOM 算一个字符）
 */
function positionInText(text: string, offset: number, shift: number): vscode.Position {
    const limit = Math.min(offset, text.length);

    let line = 0;
    let lineStart = 0;

    for (let index = 0; index < limit; index += 1) {
        // `\n` 一个字符；`\r\n` 时 `\r` 只影响列，行从这里起算
        if (text.charCodeAt(index) === 10) {
            line += 1;
            lineStart = index + 1;
        }
    }

    return new vscode.Position(line, offset - lineStart + shift);
}

/**
 * 项目里的 `.grain` 有没有全部登记进语言服务的 program。
 *
 * 只做一次：`addRoots` 会重建语言服务，第一次 F12 会慢一点（铺开几十个
 * 组件的虚拟文件），之后都走缓存。
 */
let grainsRegistered = false;

async function ensureGrainsInProgram(): Promise<void> {
    if (grainsRegistered) return;

    grainsRegistered = true;

    try {
        const files = await vscode.workspace.findFiles(
            '**/*.grain',
            '**/{node_modules,.grain-shadow,dist,build}/**'
        );

        typescriptService.addRoots(files.map((uri) => uri.fsPath));
    } catch {
        // 拿不到工作区文件就退回"只用打开过的那些"，不阻断
    }
}

export function registerProviders(
    context: vscode.ExtensionContext,
    getAnalysis: (document: vscode.TextDocument) => Analysis | undefined,
    /** 语义高亮会比第一次分析来得更早，所以允许"要的时候现算" */
    ensureAnalysis: (document: vscode.TextDocument) => Analysis | undefined
): void {
    /*
     * 从 `.ts` 里对某个符号找引用时，把 `.grain` 里的用法也带上。
     *
     * VS Code 内置的 TS 语言服务不认识 `.grain` —— 它的 program 里只有
     * `.ts/.js`（`.grain` 的虚拟 TS 是我们喂给自己那份语言服务的）。所以在
     * `store.ts` 里对 `export const selectedNode` 按 Shift+F12 只能找到 `.ts`
     * 那几处，`.grain` 里的 `import { selectedNode }` 和后续使用全被漏掉。
     *
     * VS Code 会把多个 provider 的结果合并显示，所以这里只负责补充。
     */
    context.subscriptions.push(
        vscode.languages.registerReferenceProvider(
            [
                { scheme: 'file', language: 'typescript' },
                { scheme: 'file', language: 'typescriptreact' },
                { scheme: 'file', language: 'javascript' }
            ],
            {
                async provideReferences(document, position) {
                    await ensureGrainsInProgram();

                    /*
                     * 交给 TS 做语义分析 —— 比按名字扫精确得多：同名局部变量
                     * 不会误报，`import { x as y }` 也能对上。
                     */
                    const found = typescriptService.crossFileReferences(
                        document.uri.fsPath,
                        document.offsetAt(position)
                    );

                    const out: vscode.Location[] = [];

                    /*
                     * 排查用：光标处**被当成什么**（用户怀疑被认成 `writable`），
                     * 以及文档长度和磁盘长度差多少（BOM 到底算不算一个字符）。
                     */
                    const wordRange = document.getWordRangeAtPosition(
                        position,
                        /[A-Za-z_$][\w$]*/
                    );

                    log(
                        'references',
                        document.uri.fsPath,
                        'offset=' + document.offsetAt(position),
                        'word=' + (wordRange ? JSON.stringify(document.getText(wordRange)) : 'null'),
                        'count=' + found.length
                    );

                    for (const entry of found) {
                        // 虚拟文件（`Foo.grain.ts`）-> 真实 `.grain`
                        const real = realName(entry.file);

                        let raw: string;

                        try {
                            raw = readFileSync(real, 'utf8');
                        } catch {
                            continue;
                        }

                        /*
                         * TS 的 `sys.readFile` 会 **strip BOM**，所以它给的
                         * `textSpan` 偏移不含 BOM；而 VS Code 的文档把 BOM 当成
                         * 一个 `\uFEFF` 字符。带 BOM 的文件（`store.ts` 就是）
                         * 两者差 1，F12 会落在标识符**前面一个字符**上。
                         */
                        const shift = raw.startsWith('\uFEFF') ? 1 : 0;
                        const text = shift ? raw.slice(1) : raw;

                        /*
                         * 虚拟文件末尾追加的宏声明 / `export {}` 偏移超出源码
                         * 长度，那些不是真实位置，扔掉。
                         */
                        if (entry.end > text.length) continue;

                        let target: vscode.TextDocument;

                        try {
                            target = await vscode.workspace.openTextDocument(
                                vscode.Uri.file(real)
                            );
                        } catch {
                            continue;
                        }

                        log(
                            '  ref',
                            entry.file,
                            entry.start + ':' + entry.end,
                            'disk=' + text.length,
                            'doc=' + target.getText().length,
                            'shift=' + shift,
                            JSON.stringify(text.slice(entry.start, entry.end))
                        );

                        out.push(
                            new vscode.Location(
                                target.uri,
                                new vscode.Range(
                                    positionInText(text, entry.start, shift),
                                    positionInText(text, entry.end, shift)
                                )
                            )
                        );
                    }

                    return out;
                }
            }
        )
    );

    context.subscriptions.push(
        vscode.languages.registerDocumentSemanticTokensProvider(
            SELECTOR,
            {
                provideDocumentSemanticTokens(document) {
                    // 语义高亮请求得比第一次分析早，这里现算一份
                    const analysis = getAnalysis(document) ?? ensureAnalysis(document);
                    if (!analysis) return null;

                    const builder = new vscode.SemanticTokensBuilder(LEGEND);

                    for (const span of analysis.classifications()) {
                        let start = span.start;
                        const end = span.start + span.length;

                        // 语义 token 不能跨行，跨了就按行拆成多个
                        while (start < end) {
                            const position = document.positionAt(start);
                            const lineEnd = document.lineAt(position.line).range.end;
                            const stop = Math.min(end, document.offsetAt(lineEnd));

                            builder.push(
                                new vscode.Range(position, position.translate(0, stop - start)),
                                span.type,
                                span.modifiers
                            );

                            const next = position.line + 1;
                            if (next >= document.lineCount) break;

                            start = document.offsetAt(new vscode.Position(next, 0));
                        }
                    }

                    return builder.build();
                }
            },
            LEGEND
        )
    );

    context.subscriptions.push(
        vscode.languages.registerDefinitionProvider(SELECTOR, {
            provideDefinition(document, position) {
                const analysis = getAnalysis(document);
                if (!analysis) return null;

                const offset = offsetAt(document, position);
                const found = analysis.definition(offset);

                if (found.length > 0) return found.map((entry) => locationOf(document, entry));

                // 兜底：TS 认不出来的（模板里某些写法）退回我们收集的声明
                const declaration = declarationAt(analysis, document, position);
                if (!declaration) return null;

                return new vscode.Location(
                    document.uri,
                    new vscode.Range(
                        document.positionAt(declaration.start),
                        document.positionAt(declaration.end)
                    )
                );
            }
        })
    );

    context.subscriptions.push(
        vscode.languages.registerRenameProvider(SELECTOR, {
            prepareRename(document, position) {
                const analysis = getAnalysis(document);
                if (!analysis) throw new Error('Cannot rename here');

                const offset = offsetAt(document, position);
                const name = analysis.nameAt(offset);
                if (!name) throw new Error('Cannot rename here');

                const found = analysis.rename(offset);
                const at = found.find((entry) => offset >= entry.start && offset <= entry.end);
                if (!at) throw new Error('Cannot rename here');

                return new vscode.Range(document.positionAt(at.start), document.positionAt(at.end));
            },

            provideRenameEdits(document, position, newName) {
                const analysis = getAnalysis(document);
                if (!analysis) return null;

                if (!/^[A-Za-z_$][\w$]*$/.test(newName)) {
                    throw new Error('The new name must be an identifier');
                }

                const offset = offsetAt(document, position);
                const edit = new vscode.WorkspaceEdit();

                // script、模板表达式、if / for 条件、bind:this 的声明处 —— TS 一把找齐
                for (const entry of analysis.rename(offset)) {
                    edit.replace(
                        document.uri,
                        new vscode.Range(document.positionAt(entry.start), document.positionAt(entry.end)),
                        newName
                    );
                }

                return edit;
            }
        })
    );

    context.subscriptions.push(
        vscode.languages.registerReferenceProvider(SELECTOR, {
            provideReferences(document, position) {
                const analysis = getAnalysis(document);
                if (!analysis) return null;

                const offset = offsetAt(document, position);

                // script、模板表达式（`{x}` / `onclick={...}` / `bind:value={...}`）、
                // if / for 的条件都在虚拟文件里，TS 一把找齐
                return analysis.references(offset).map(
                    (reference) =>
                        new vscode.Location(
                            document.uri,
                            new vscode.Range(
                                document.positionAt(reference.start),
                                document.positionAt(reference.end)
                            )
                        )
                );
            }
        })
    );

    context.subscriptions.push(
        vscode.languages.registerHoverProvider(SELECTOR, {
            provideHover(document, position) {
                const analysis = getAnalysis(document);
                if (!analysis) return null;

                // 宏调用：预览它展开出来的东西。
                // 宏不会进产物，光看编译结果看不到它做了什么，所以这里直接给展开结果
                const macro = analysis.macroAt(offsetAt(document, position));

                if (macro) {
                    const contents = new vscode.MarkdownString();
                    const where =
                        macro.where === 'bind'
                            ? 'a `bind:` value'
                            : macro.where === 'attribute'
                              ? 'an attribute value'
                              : '`<script>`';

                    contents.appendCodeblock(macro.text, 'grain');
                    contents.appendMarkdown(`_\`${macro.name}\` — expands to this in ${where}, at compile time_`);

                    return new vscode.Hover(
                        contents,
                        new vscode.Range(document.positionAt(macro.start), document.positionAt(macro.end))
                    );
                }

                // `<script>` 里：用 TS 语言服务，能看到类型
                const info = analysis.quickInfo(offsetAt(document, position));

                if (info) {
                    const contents = new vscode.MarkdownString();
                    contents.appendCodeblock(info.text, 'ts');
                    if (info.documentation) contents.appendMarkdown(info.documentation);

                    return new vscode.Hover(contents);
                }

                // 模板里组件的属性名：`label` / `bind:value` 之类
                const attribute = componentAttributeAt(analysis, document, position);

                if (attribute) {
                    const { prop, component } = attribute;
                    const contents = new vscode.MarkdownString();

                    contents.appendCodeblock(
                        `${prop.name}${prop.optional ? '?' : ''}: ${prop.type}`,
                        'ts'
                    );
                    contents.appendMarkdown(
                        prop.bindable
                            ? `_Property of \`${component}\` · bindable (two-way)_`
                            : `_Property of \`${component}\`_`
                    );

                    return new vscode.Hover(contents);
                }

                // 模板里的 `{count}`：退回到声明源码
                const declaration = declarationAt(analysis, document, position);
                if (!declaration) return null;

                const contents = new vscode.MarkdownString();
                contents.appendCodeblock(declaration.detail, 'ts');
                contents.appendMarkdown(
                    declaration.kind === 'function' ? '_function declaration_' : '_variable declaration_'
                );

                return new vscode.Hover(contents);
            }
        })
    );

    context.subscriptions.push(
        vscode.languages.registerCompletionItemProvider(
            SELECTOR,
            {
                provideCompletionItems(document, position, token, context) {
                    log(
                        'completion request',
                        'language', document.languageId,
                        'trigger', JSON.stringify(context?.triggerCharacter ?? null),
                        'offset', offsetAt(document, position)
                    );

                    const analysis = getAnalysis(document) ?? ensureAnalysis(document);

                    log('completion request analysis', analysis ? 'yes' : 'no');

                    if (!analysis) return null;

                    const offset = offsetAt(document, position);

                    // script 里：交给 TS 语言服务，补全什么它说了算
                    const entries = analysis.completions(offset);

                    log('completion request entries', entries.length);

                    if (entries.length > 0) {
                        return entries.map((entry) => {
                            const item = new vscode.CompletionItem(entry.name, kindOf(entry.kind));

                            item.sortText = entry.sortText;
                            if (entry.detail) item.detail = entry.detail;

                            // 名字和实际要输入的不一样时（`a-b` -> `["a-b"]`），靠它才匹配得上
                            if (entry.filterText) item.filterText = entry.filterText;

                            if (entry.insertText) {
                                item.insertText = new vscode.SnippetString(entry.insertText);
                            }

                            completionContext.set(item, { document, offset });

                            return item;
                        });
                    }

                    // 在组件标签里：补全它的属性
                    const element = analysis.elementAt(offset);
                    const props = element ? analysis.componentProps(element.name) : [];

                    if (element && props.length > 0) {
                        const items: vscode.CompletionItem[] = [];

                        for (const prop of props) {
                            // children 是插槽，不当属性补全
                            if (prop.name === 'children') continue;

                            // `$bindable` 的属性给两个候选：bind: 形式排前面
                            if (prop.bindable) {
                                items.push(attributeItem(`bind:${prop.name}`, prop, '0'));
                                items.push(attributeItem(prop.name, prop, '1'));

                                continue;
                            }

                            items.push(attributeItem(prop.name, prop, '2'));
                        }

                        return items;
                    }

                    // 只在 `{ ... }` 里补全
                    const line = document.lineAt(position).text.slice(0, position.character);
                    if (!line.includes('{')) return null;

                    const items: vscode.CompletionItem[] = [];

                    for (const declaration of analysis.declarations.values()) {
                        const item = new vscode.CompletionItem(
                            declaration.name,
                            declaration.kind === 'function'
                                ? vscode.CompletionItemKind.Function
                                : vscode.CompletionItemKind.Variable
                        );
                        item.detail = declaration.detail;
                        items.push(item);
                    }

                    return items;
                },

                resolveCompletionItem(item) {
                    const context = completionContext.get(item);
                    if (!context) return item;

                    const analysis = getAnalysis(context.document);
                    const name = typeof item.label === 'string' ? item.label : item.label.label;
                    const detail = analysis?.completionDetail(context.offset, name);

                    if (detail?.detail) item.detail = detail.detail;
                    if (detail?.documentation) {
                        item.documentation = new vscode.MarkdownString(detail.documentation);
                    }

                    return item;
                }
            },
            '.',
            '{',
            ' '
        )
    );
}
