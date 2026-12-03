// Distribution surface probe for dsh-memledger (Tech Radar 2026-12-03).
// Checks 5 public discovery/recall surfaces and outputs 5 booleans + 5 HTTP statuses.
// Usage: node scripts/probe-distribution.mjs

const PKG = 'dsh-memledger'

async function fetchStatus(url, timeoutMs = 12000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { 'user-agent': 'dsh-memledger-probe/0.2.0' } })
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
  }

  // 1. awesome-dsh-plugin index.json
  const awesome = await fetchStatus('https://awesome-dsh-plugin.com/index.json')
  let awesomeHits = 0
  if (awesome.ok) {
    try {
      const json = JSON.parse(awesome.text)
      const list = Array.isArray(json?.plugins) ? json.plugins : Array.isArray(json) ? json : []
      awesomeHits = list.filter((p) => p?.name === PKG).length
    } catch { /* ignore */ }
  }
  report.surfaces.awesomeIndex = { status: awesome.status, listed: awesomeHits >= 1, hits: awesomeHits }

  // 2. dsh-plugin-shop-catalog
  const shop = await fetchStatus('https://livxue.github.io/dsh-plugin-shop/v1/index.json')
  let shopEntry = null
  if (shop.ok) {
    try {
      const json = JSON.parse(shop.text)
      const list = Array.isArray(json?.plugins) ? json.plugins : Array.isArray(json) ? json : []
      shopEntry = list.find((p) => p?.name === PKG) ?? null
    } catch { /* ignore */ }
  }
  report.surfaces.pluginShopCatalog = {
    status: shop.status,
    listed: Boolean(shopEntry),
    category: shopEntry?.category ?? null,
    version: shopEntry?.version ?? null,
  }

  // 3. dsh.so artifact page
  const dshSo = await fetchStatus(`https://www.dsh.so/artifact/${PKG}/`)
  report.surfaces.dshSoArtifact = { status: dshSo.status, listed: dshSo.status === 200 }

  // 4. dshfind.com badge API
  const dshFind = await fetchStatus('https://dshfind.com/api/card/Ginorva/memledger?lang=zh')
  const notListed = dshFind.text.includes('not listed')
  report.surfaces.dshfind = { status: dshFind.status, listed: dshFind.ok && !notListed }

  // 5. dsh-recall-rebuild registry.ts
  const recallRebuild = await fetchStatus('https://cdn.jsdelivr.net/gh/linkpain/dsh-recall-rebuild@main/src/sources/registry.ts')
  report.surfaces.dshRecallRebuild = {
    status: recallRebuild.status,
    listed: recallRebuild.ok && (recallRebuild.text.includes(PKG) || recallRebuild.text.includes('memledger')),
  }

  console.log(JSON.stringify(report, null, 2))
}

main()
