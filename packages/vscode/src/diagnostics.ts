import * as vscode from 'vscode';

import type { Analysis } from './analysis.js';

/**
 * 把偏移量夹到文档范围内再换 Position。
 *
 * `document.positionAt()` 越界会直接抛，而编译器给的偏移是相对**原始源码**的 ——
 * 文档刚被删短、或者分析结果是上一版的时候，越界是会发生的。这里夹一下，
 * 免得一条越界就整轮诊断都写不进去（旧的红线于是永远留在那儿）。
 */
function rangeOf(document: vscode.TextDocument, start: number, end: number): vscode.Range {
    const limit = document.getText().length;
    const from = Math.max(0, Math.min(start, limit));
    const to = Math.max(from + 1, Math.min(end, limit));

    return new vscode.Range(document.positionAt(from), document.positionAt(Math.min(to, limit)));
}

/** 把解析错误和 CSS 诊断打到问题面板 */
export function updateDiagnostics(
    document: vscode.TextDocument,
    collection: vscode.DiagnosticCollection,
    analysis: Analysis
): void {
    const items: vscode.Diagnostic[] = [];

    if (analysis.error) {
        items.push(
            new vscode.Diagnostic(
                rangeOf(document, analysis.error.start, analysis.error.end),
                analysis.error.message,
                vscode.DiagnosticSeverity.Error
            )
        );
    }

    // TS 语义诊断（类型错误、未定义变量）。语法已经错了就不重复报
    const semanticEnabled = vscode.workspace
        .getConfiguration('grain')
        .get<boolean>('semanticDiagnostics', true);

    if (semanticEnabled && !analysis.error) {
        for (const problem of analysis.semantic()) {
            items.push(
                new vscode.Diagnostic(
                    rangeOf(document, problem.start, problem.end),
                    problem.message,
                    vscode.DiagnosticSeverity.Error
                )
            );
        }
    }

    for (const diagnostic of analysis.root?.stylesheet?.diagnostics ?? []) {
        items.push(
            new vscode.Diagnostic(
                rangeOf(document, diagnostic.start, diagnostic.end),
                diagnostic.formattedMessage || diagnostic.message,
                vscode.DiagnosticSeverity.Warning
            )
        );
    }

    collection.set(document.uri, items);
}
