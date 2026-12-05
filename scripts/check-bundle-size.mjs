/**
 * 首屏体积门禁：读取 dist/index.html 实际预加载的 JS/CSS，按 gzip 计算。
 *
 * 只约束首屏真正会加载的资源；mermaid / pptx / katex 等按需 chunk 不参与，
 * 避免为了“总数好看”把懒加载功能误判为超预算。
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dist = path.join(root, 'dist')
const htmlPath = path.join(dist, 'index.html')

if (!fs.existsSync(htmlPath)) {
  console.error('check-bundle-size: dist/index.html 不存在，先运行 npm run build')
  process.exit(1)
}

const html = fs.readFileSync(htmlPath, 'utf8')

// <script src> / <link rel="modulepreload" href> / <link rel="stylesheet" href>
const refs = [...html.matchAll(/(?:<script[^>]+src|<link[^>]+href)="([^"]+\.(?:js|css))"/g)]
  .map((m) => m[1])
  .filter((ref) => !/^https?:/i.test(ref))
  .map((ref) => ref.replace(/^\.\//, ''))

const unique = [...new Set(refs)]
const rows = []
let initialRaw = 0
let initialGzip = 0

for (const rel of unique) {
  const abs = path.join(dist, rel)
  if (!fs.existsSync(abs)) continue
  const buf = fs.readFileSync(abs)
  const gzip = zlib.gzipSync(buf, { level: 9 }).length
  initialRaw += buf.length
  initialGzip += gzip
  rows.push({ rel, raw: buf.length, gzip })
}

const main = rows.find((r) => /(?:^|\/)index-[^/]+\.js$/.test(r.rel))
const codemirror = rows.find((r) => /(?:^|\/)codemirror-[^/]+\.js$/.test(r.rel))

const fmt = (bytes) => `${(bytes / 1024).toFixed(1)} KB`
const kb = (bytes) => Math.round(bytes / 1024)

// 预算按当前优化后的基线设置；新增首屏依赖时请同步评估，不要直接放宽。
const BUDGETS = {
  initialGzipKb: 1150,
  mainGzipKb: 880,
  codemirrorGzipKb: 220,
}

const failures = []
if (kb(initialGzip) > BUDGETS.initialGzipKb) {
  failures.push(`首屏 gzip ${kb(initialGzip)} KB > ${BUDGETS.initialGzipKb} KB`)
}
if (main && kb(main.gzip) > BUDGETS.mainGzipKb) {
  failures.push(`主包 gzip ${kb(main.gzip)} KB > ${BUDGETS.mainGzipKb} KB`)
}
if (codemirror && kb(codemirror.gzip) > BUDGETS.codemirrorGzipKb) {
  failures.push(`CodeMirror gzip ${kb(codemirror.gzip)} KB > ${BUDGETS.codemirrorGzipKb} KB`)
}

console.log('\n首屏资源（dist/index.html 实际预加载）')
console.log('文件                                      raw        gzip')
for (const r of rows.sort((a, b) => b.raw - a.raw)) {
  console.log(`${r.rel.padEnd(40)} ${fmt(r.raw).padStart(9)} ${fmt(r.gzip).padStart(10)}`)
}
console.log(`合计                                     ${fmt(initialRaw).padStart(9)} ${fmt(initialGzip).padStart(10)}`)

if (failures.length) {
  console.error('\n✗ 首屏体积超出预算：')
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}

console.log('\n✓ 首屏体积在预算内')
