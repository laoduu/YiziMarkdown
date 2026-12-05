/**
 * highlight.js 的共享实例：只注册常用语言，避免把全部 ~190 种语言打进主包。
 *
 * 之前 `markdownRenderer.ts` 和 `cm-live-blocks.ts` 都直接 `import hljs from 'highlight.js'`，
 * 会把完整语言包带进首屏。这里改成 core + 显式注册，未注册的语言退化为纯文本。
 */
import hljs from 'highlight.js/lib/core'

import javascript from 'highlight.js/lib/languages/javascript'
import typescript from 'highlight.js/lib/languages/typescript'
import xml from 'highlight.js/lib/languages/xml'
import css from 'highlight.js/lib/languages/css'
import json from 'highlight.js/lib/languages/json'
import python from 'highlight.js/lib/languages/python'
import bash from 'highlight.js/lib/languages/bash'
import sql from 'highlight.js/lib/languages/sql'
import java from 'highlight.js/lib/languages/java'
import c from 'highlight.js/lib/languages/c'
import cpp from 'highlight.js/lib/languages/cpp'
import csharp from 'highlight.js/lib/languages/csharp'
import go from 'highlight.js/lib/languages/go'
import rust from 'highlight.js/lib/languages/rust'
import php from 'highlight.js/lib/languages/php'
import ruby from 'highlight.js/lib/languages/ruby'
import yaml from 'highlight.js/lib/languages/yaml'
import markdown from 'highlight.js/lib/languages/markdown'
import diff from 'highlight.js/lib/languages/diff'
import ini from 'highlight.js/lib/languages/ini'
import dockerfile from 'highlight.js/lib/languages/dockerfile'
import nginx from 'highlight.js/lib/languages/nginx'
import powershell from 'highlight.js/lib/languages/powershell'
import lua from 'highlight.js/lib/languages/lua'
import kotlin from 'highlight.js/lib/languages/kotlin'
import swift from 'highlight.js/lib/languages/swift'
import scala from 'highlight.js/lib/languages/scala'
import objectivec from 'highlight.js/lib/languages/objectivec'
import r from 'highlight.js/lib/languages/r'
import graphql from 'highlight.js/lib/languages/graphql'
import cmake from 'highlight.js/lib/languages/cmake'
import makefile from 'highlight.js/lib/languages/makefile'
import plaintext from 'highlight.js/lib/languages/plaintext'

const LANGUAGES: Array<[string, unknown]> = [
  ['javascript', javascript],
  ['typescript', typescript],
  ['xml', xml],
  ['css', css],
  ['json', json],
  ['python', python],
  ['bash', bash],
  ['sql', sql],
  ['java', java],
  ['c', c],
  ['cpp', cpp],
  ['csharp', csharp],
  ['go', go],
  ['rust', rust],
  ['php', php],
  ['ruby', ruby],
  ['yaml', yaml],
  ['markdown', markdown],
  ['diff', diff],
  ['ini', ini],
  ['dockerfile', dockerfile],
  ['nginx', nginx],
  ['powershell', powershell],
  ['lua', lua],
  ['kotlin', kotlin],
  ['swift', swift],
  ['scala', scala],
  ['objectivec', objectivec],
  ['r', r],
  ['graphql', graphql],
  ['cmake', cmake],
  ['makefile', makefile],
  ['plaintext', plaintext],
]

for (const [name, language] of LANGUAGES) {
  hljs.registerLanguage(name, language as never)
}

/**
 * 未标注语言的代码块做自动识别时，只在这几个常见语言里猜。
 * 全量 highlightAuto 会尝试所有已注册语言，这里显式限制候选，避免大代码块卡顿。
 */
export const AUTO_LANGUAGES = [
  'javascript',
  'typescript',
  'python',
  'bash',
  'json',
  'xml',
  'css',
  'sql',
  'yaml',
  'markdown',
]

export default hljs
