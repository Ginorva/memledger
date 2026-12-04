// Distribution surface probe for dsh-memledger (Tech Radar 2026-12-03 / 2026-12-04).
// Checks 6 public discovery/recall surfaces and outputs structured summary + per-surface status.
// Usage: node scripts/probe-distribution.mjs

import { createHash } from 'node:crypto'

const PKG = 'dsh-memledger'

async function fetchStatus(url, timeoutMs = 15000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { 'user-agent': 'dsh-memledger-probe/0.3.2' } })
    const text = await res.text()
    return { ok: res.ok, status: res.status, text }
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err), text: '' }
  } finally {
    clearTimeout(timer)
  }
}

async function main() {
  const report = {
    package: PKG,
    checkedAt: new Date().toISOString(),
    surfaces: {},
    summary: { listedCount: 0, total: 5 },
  }

  // 1. awesome-dsh-plugin index.json
  const awesome = await fetchStatus('https://awesome-dsh-plugin.com/index.json')
  let awesomeHits = 0
  let awesomeMemoryTotal = 0
  if (awesome.ok) {
    try {
      const json = JSON.parse(awesome.text)
      const list = Array.isArray(json?.plugins) ? json.plugins : Array.isArray(json) ? json : []
      awesomeHits = list.filter((p) => p?.name === PKG).length
      awesomeMemoryTotal = list.filter((p) => String(p?.category ?? '').toLowerCase() === 'memory').length
    } catch { /* ignore */ }
  }
  report.surfaces.awesomeIndex = {
    status: awesome.status,
    listed: awesomeHits >= 1,
    hits: awesomeHits,
    memoryCategoryCount: awesomeMemoryTotal,
  }

  // 2. dsh-plugin-shop-catalog (pointer file -> plugins.<sha256>.json)
  const shopIndexUrl = 'https://livxue.github.io/dsh-plugin-shop/v1/index.json'
  const shopIndex = await fetchStatus(shopIndexUrl)
  let shopEntry = null
  let shopTotal = 0
  let shopShaVerified = null
  let shopDataStatus = shopIndex.status
  if (shopIndex.ok) {
    try {
      const pointer = JSON.parse(shopIndex.text)
      let list = Array.isArray(pointer?.plugins) ? pointer.plugins : Array.isArray(pointer) ? pointer : null
      if (!list && pointer?.plugins?.url) {
        const targetUrl = new URL(pointer.plugins.url, shopIndexUrl).toString()
        const expectedSha = String(pointer.plugins.sha256 || '').trim().toLowerCase()
        const dataRes = await fetchStatus(targetUrl, 30000)
        shopDataStatus = dataRes.status
        if (dataRes.ok) {
          if (expectedSha) {
            const actualSha = createHash('sha256').update(dataRes.text, 'utf-8').digest('hex').toLowerCase()
            shopShaVerified = actualSha === expectedSha
          }
          const dataJson = JSON.parse(dataRes.text)
          list = Array.isArray(dataJson?.plugins) ? dataJson.plugins : Array.isArray(dataJson) ? dataJson : []
        }
      }
      if (Array.isArray(list)) {
        shopTotal = list.length
        shopEntry = list.find((p) => p?.name === PKG) ?? null
      }
    } catch { /* ignore */ }
  }
  report.surfaces.pluginShopCatalog = {
    status: shopDataStatus,
    listed: Boolean(shopEntry),
    totalPlugins: shopTotal,
    sha256Verified: shopShaVerified,
    category: shopEntry?.category ?? null,
    version: shopEntry?.version ?? null,
    repository: shopEntry?.repository ?? null,
  }

  // 3. dsh.so artifact page
  const dshSo = await fetchStatus(`https://www.dsh.so/artifact/${PKG}/`)
  report.surfaces.dshSoArtifact = { status: dshSo.status, listed: dshSo.status === 200 }

  // 4. dshfind.com badge API (test both Ginorva/memledger and isaytk/mem-ledger)
  const findTargets = ['Ginorva/memledger', 'isaytk/mem-ledger']
  const findResults = []
  for (const slug of findTargets) {
    const res = await fetchStatus(`https://dshfind.com/api/card/${slug}?lang=zh`)
    const notListed = res.text.includes('not listed')
    findResults.push({ slug, status: res.status, listed: res.ok && !notListed })
  }
  const resolvedFind = findResults.find((r) => r.listed) ?? null
  report.surfaces.dshfind = {
    status: resolvedFind ? resolvedFind.status : findResults[0].status,
    listed: Boolean(resolvedFind),
    whichPathResolves: resolvedFind ? resolvedFind.slug : null,
    checked: findResults,
  }

  // 5. dsh-recall-rebuild registry.ts
  const recallRebuild = await fetchStatus('https://cdn.jsdelivr.net/gh/linkpain/dsh-recall-rebuild@main/src/sources/registry.ts')
  report.surfaces.dshRecallRebuild = {
    status: recallRebuild.status,
    listed: recallRebuild.ok && (recallRebuild.text.includes(PKG) || recallRebuild.text.includes('memledger')),
  }

  const surfaceList = Object.values(report.surfaces)
  report.summary = {
    listedCount: surfaceList.filter((s) => s.listed).length,
    total: surfaceList.length,
  }

  console.log(JSON.stringify(report, null, 2))
}

main()
