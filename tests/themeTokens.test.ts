/**
 * 预设主题的结构 / 令牌 / 可访问性测试。
 *
 * 与 `scripts/check-themes.mjs` 同源但更轻：`npm test` 阶段就能拦住主题回流
 * （空规则、重复选择器、字面色、swatch 漂移、关键文字对比度不足）。
 *
 * 运行：npm test（node --test）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, existsSync } from 'node:fs'

const ROOT = 'src-tauri/themes'
const read = (p: string) => readFileSync(p, 'utf8')

interface VarTable { [key: string]: string }

function varsOf(text: string, selector: string): VarTable {
  const m = new RegExp(`${selector}\\s*\\{([\\s\\S]*?)\\n\\}`).exec(text)
  const out: VarTable = {}
  if (!m) return out
  for (const x of m[1].matchAll(/^\s*(--[\w-]+)\s*:\s*([^;]+);/gm)) out[x[1]] = x[2].trim()
  return out
}

function parseRules(text: string) {
  const stripped = text.replace(/\/\*[\s\S]*?\*\//g, '')
  const out: Array<{ selector: string; body: string }> = []
  for (const m of stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = m[1].trim().replace(/\s+/g, ' ')
    if (!selector || selector.startsWith(':root') || selector.startsWith('@')) continue
    out.push({ selector, body: m[2] })
  }
  return out
}

const lum = (hex: string): number | null => {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return null
  const n = parseInt(hex.slice(1), 16)
  const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((x) => {
    x /= 255
    return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
}
const contrast = (a: string, b: string): number | null => {
  const l1 = lum(a)
  const l2 = lum(b)
  if (l1 === null || l2 === null) return null
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

const manifest = JSON.parse(read(`${ROOT}/builtin.json`)) as {
  themes: Array<{ id: string; file: string; name: string; swatch: string[] }>
}
const globals = read('src/styles/globals.css')
const globalsLight = varsOf(globals, ':root')
const globalsDark = varsOf(globals, '\\.dark')

test('主题清单与文件一一对应（含织锦黄 brocade）', () => {
  const files = readdirSync(ROOT).filter((f) => f.endsWith('.css')).sort()
  assert.equal(files.length, 13)
  assert.deepEqual(files, manifest.themes.map((t) => t.file).sort())
  assert.ok(files.includes('brocade.css'))
  assert.ok(!existsSync('scripts/theme-samples/brocade.css'))
})

for (const theme of manifest.themes) {
  const name = theme.id
  const text = read(`${ROOT}/${theme.file}`)

  test(`${name}: 令牌齐全且 swatch 与 CSS 一致`, () => {
    const light = varsOf(text, `:root\\.theme-${name}`)
    const dark = varsOf(text, `:root\\.theme-${name}\\.dark`)
    for (const key of ['--editor-bg', '--editor-text', '--editor-accent', '--editor-border', '--editor-surface', '--on-accent']) {
      assert.ok(light[key], `缺少亮色 ${key}`)
      assert.ok(dark[key], `缺少暗色 ${key}`)
    }
    for (const n of [1, 2, 3, 4, 5, 6]) {
      assert.ok(light[`--editor-h${n}`], `缺少 --editor-h${n}`)
      assert.ok(dark[`--editor-h${n}`], `缺少暗色 --editor-h${n}`)
    }
    assert.match(text, new RegExp(`:root\\.theme-${name}\\s*\\{`))
    assert.equal(light['--editor-bg'].toLowerCase(), theme.swatch[0].toLowerCase())
    assert.equal(light['--editor-accent'].toLowerCase(), theme.swatch[1].toLowerCase())
  })

  test(`${name}: 结构健康（无空规则/重复选择器/字面色/字面量圆角）`, () => {
    const rules = parseRules(text)
    const seen = new Set<string>()
    let literalColor = 0
    for (const rule of rules) {
      assert.ok(rule.body.trim(), `空规则：${rule.selector}`)
      const key = (rule.selector.startsWith('.dark') ? 'D|' : 'L|') + rule.selector
      assert.ok(!seen.has(key), `重复选择器：${rule.selector}`)
      seen.add(key)
      const isPseudo = /::?(before|after)/.test(rule.selector)
      for (const raw of rule.body.split(';')) {
        const i = raw.indexOf(':')
        if (i < 0) continue
        const prop = raw.slice(0, i).trim()
        const value = raw.slice(i + 1).trim()
        assert.ok(
          !(prop === 'border-radius' && /^\d/.test(value)),
          `${rule.selector} 仍使用字面量圆角 ${value}`,
        )
        if (isPseudo) continue
        if (!/^(color|background|background-color)$/.test(prop)) continue
        if (!/#[0-9a-f]{3,8}|rgba?\(/i.test(value)) continue
        if (/gradient|url\(|color-mix/.test(value)) continue
        literalColor += 1
      }
    }
    assert.equal(literalColor, 0, `规则内仍有 ${literalColor} 处字面色值`)
  })

  test(`${name}: 关键文字与语法色对比度 ≥ 4.5:1`, () => {
    const light = varsOf(text, `:root\\.theme-${name}`)
    const dark = varsOf(text, `:root\\.theme-${name}\\.dark`)
    const pairs: Array<[string, string, string]> = [
      ['--on-accent', '--editor-accent', '按钮文字'],
      ['--link-color', '--editor-bg', '链接'],
      ['--prose-body', '--editor-bg', '正文'],
      ['--sidebar-text', '--sidebar-bg', '侧栏'],
      ['--statusbar-text', '--statusbar-bg', '状态栏'],
    ]
    for (const [mode, table, fallback] of [['亮色', light, globalsLight], ['暗色', dark, globalsDark]] as const) {
      for (const [fgKey, bgKey, label] of pairs) {
        const fg = table[fgKey] ?? fallback[fgKey]
        const bg = table[bgKey] ?? fallback[bgKey]
        const ratio = contrast(fg, bg)
        if (ratio === null) continue
        assert.ok(ratio >= 4.5, `${mode}${label}对比度 ${ratio.toFixed(2)}:1（${fgKey}/${bgKey}）`)
      }
      const bg = table['--editor-bg'] ?? fallback['--editor-bg']
      for (const token of ['keyword', 'type', 'string', 'number', 'constant', 'builtin', 'function', 'tag', 'comment', 'variable', 'attr', 'operator']) {
        const fg = table[`--code-${token}`] ?? fallback[`--code-${token}`]
        const ratio = contrast(fg, bg)
        if (ratio === null) continue
        assert.ok(ratio >= 4.5, `${mode} --code-${token} 对比度 ${ratio.toFixed(2)}:1`)
      }
    }
  })

  test(`${name}: 无 !important / [class*=] / 裸 z-index`, () => {
    const code = text.replace(/\/\*[\s\S]*?\*\//g, '')
    assert.ok(!code.includes('!important'), '出现 !important')
    assert.ok(!/\[class\*?=/.test(code), '出现属性子串选择器')
    assert.ok(!/(^|[;\s])z-index\s*:/.test(code), '出现裸 z-index')
  })

  // 与 check-themes.mjs 第 13 项同源：渐变纹路必须给显式整数 background-size。
  // auto 在 WebKit 上会被栅格化后拉伸（Linux 斜纹变粗且不匀），小数 px 在 Chromium 上会被重采样发糊。
  test(`${name}: 纹路尺寸是显式整数 tile（跨引擎一致）`, () => {
    const deco = (region: string, kind: string): string | null => {
      const m = new RegExp(`--${region}-deco-${kind}\\s*:\\s*([^;]+);`).exec(text)
      return m ? m[1].replace(/\s+/g, ' ').trim() : null
    }
    for (const region of ['toolbar', 'tabbar', 'sidebar', 'statusbar']) {
      const image = deco(region, 'image')
      if (!image || image === 'none' || image.startsWith('url(')) continue
      const size = deco(region, 'size')
      assert.ok(size, `--${region}-deco-image 是渐变/图案，但没写 --${region}-deco-size`)
      assert.notEqual(size, 'auto', `--${region}-deco-size: auto 会让 WebKit 拉伸纹路（Linux 变粗）`)
      assert.ok(
        !/\d*\.\d+\s*px/.test(size ?? ''),
        `--${region}-deco-size: ${size} 含小数像素，Chromium 会重采样发糊`,
      )
    }
  })
}

test('brocade 正式主题保留纹路/流光能力且结构健康', () => {
  const text = read(`${ROOT}/brocade.css`)
  const rules = parseRules(text)
  for (const rule of rules) assert.ok(rule.body.trim(), `空规则：${rule.selector}`)
  assert.match(text, /-deco-image:/)
  assert.match(text, /-sheen-image:/)
  assert.match(text, /:root\.theme-brocade/)
})
