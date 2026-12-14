# `dsh-recall-rebuild` 接入适配（`memledger` 记忆源）

MemLedger 通过 `lib/recall-export.js` 自动在工作区维护只读召回导出文件 `docs/记忆导出.md`（与 `docs/记忆导出.jsonl`），天然契合 `dsh-recall-rebuild` 的 `kind: 'markdown'` 源形态。

## 1. 上游 `src/sources/registry.ts` 提交片段

```ts
{
  id: 'memledger',
  label: 'MemLedger',
  kind: 'markdown',
  probe: (ctx) => existsSync(join(ctx.cwd, 'docs', '记忆导出.md')) || existsSync(join(ctx.cwd, 'docs', '变更台账.md')),
  open: openMemledgerSource,
}
```

## 2. 上游 `src/sources/file-sources.ts` 实现片段

可复用 `makeTextStore` 读取 `join(ctx.cwd, 'docs', '记忆导出.md')`（按 `## CL-...` 节拆分）：
- 自动折叠已被取代条目，锚点已剥离 `:lineNo` 行号后缀；
- 导出前已由 `lib/secret-scan.js` 中和疑似凭据并由 `lib/template-guard.js` 转义完整 `{{...}}` 模板占位符。
