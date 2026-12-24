# `dsh-recall-rebuild` 接入适配（`memledger` 记忆源）

MemLedger 通过 `lib/recall-export.js` 自动在工作区维护只读召回导出文件 `docs/记忆导出.md` 与 `docs/记忆导出.jsonl`（后者含 `text`、`title`、`signals`、`evidenceGrade`、`date` 等标准字段），可直接复用 `dsh-recall-rebuild` `src/sources/kit.ts` 的 `readJsonlDocs` / `makeTextStore` 接入。

## 1. 上游 `src/sources/file-sources.ts` 新增导出

```ts
/** dsh-memledger:<cwd>/docs/记忆导出.jsonl（或 vault 下的记忆导出.jsonl）。 */
export function memledgerExportFiles(cwd?: string): string[] {
  const base = cwd || process.cwd();
  return [path.join(base, 'docs', '记忆导出.jsonl')];
}

export function hasMemledgerExport(cwd?: string): boolean {
  return memledgerExportFiles(cwd).some((f) => isFile(f));
}

export function openMemledgerSource(logger: LoggerLike, refreshMs = 0, cwd?: string): MemoryStore {
  const file = memledgerExportFiles(cwd).find((f) => isFile(f));
  if (!file) {
    return emptyStore('dsh-memledger', logger, '未找到 docs/记忆导出.jsonl');
  }
  const collect = (): Doc[] => readJsonlDocs(file, 'docs/记忆导出.jsonl', 'memledger');
  const docs = collect();
  if (docs.length === 0) return emptyStore('dsh-memledger', logger, '记忆导出为空');
  return makeTextStore('dsh-memledger', docs, logger, { reload: collect, refreshMs });
}
```

## 2. 上游 `src/sources/registry.ts` 注册项

在 `SOURCES` 数组末尾追加：

```ts
  {
    id: 'memledger',
    label: 'dsh-memledger',
    kind: 'jsonl',
    open: (ctx) => openMemledgerSource(ctx.logger, ctx.refreshMs ?? 0, ctx.cwd),
    probe: (ctx) => hasMemledgerExport(ctx.cwd),
  },
```

说明：
- `docs/记忆导出.jsonl` 已折叠被取代条目，锚点剥离 `:lineNo` 行号后缀，导出前已由 `lib/secret-scan.js` 中和疑似凭据、`lib/template-guard.js` 转义 `{{...}}` 占位符，并由 `evidenceGradeOf()` 写入准确的 `E0`–`E4` 证据级。
