# Agent guide for YiziMarkdown

Notes for AI coding assistants working in this repository. The user-facing
docs are `README.md`, `help.md` and `welcome.md`; this file is about how the
code is shaped and what not to break.

## What this is

YiziMarkdown (义子 Markdown) — a Tauri 2 desktop Markdown editor for
professional writing, with a CodeMirror 6 source editor, a live-preview
mode, slideshow/PPTX export and an AI writing assistant.

| Part | Where |
| --- | --- |
| Frontend | `src/` — React 18 + TypeScript 5.5, Vite 5, zustand |
| Editor | CodeMirror 6 (`@codemirror/*`), `lezer` markdown grammar |
| Preview | `markdown-it` 14 (+ footnote, task-lists, katex), `turndown` for paste |
| Backend | `src-tauri/src/` — Rust, Tauri 2.11 |
| AI transport | `src-tauri/src/ai_proxy.rs` — `reqwest`, hand-rolled SSE, 3 wire formats |
| AI keys | `src-tauri/src/ai_keystore.rs` — OS keychain via the `keyring` crate |
| AI skills | `skills/*.md` + `skills/skills.json`, CRUD commands in `main.rs` |
| Tests | `tests/*.test.ts` — Node's built-in runner (`node --test`) |
| Docs | `docs/` (shipped in the installer), `changelog.md` (never shipped) |

## Commands

```sh
npm run dev             # Vite only, frontend at http://localhost:1420
npm run tauri:dev       # the full app
npm test                # node --test over an explicit list of files
npx tsc --noEmit        # types
npm run build           # runs every check: version, tauri versions, tsc,
                        # i18n, themes, docs, docs-site, vite build, bundle size
```

`npm run build` is the gate. It fails on a stale `src-tauri/docs/` copy, a
missing i18n key, a stale generated website page or an oversized bundle.

### Adding a test

`npm test` is an explicit file list in `package.json` — a new test file
**must** be added to that list or it never runs. Tests import `../src/...ts`
directly and run under `node --experimental-transform-types`, so they may
only import modules that need no bundler (no `.css`, no JSX components).

## The rules that have bitten before

- **`docs/` and `src-tauri/docs/` must match byte for byte.** Adding a file
  to one means adding it to the other; `scripts/check-docs.mjs` checks every
  file, not just the three it pairs by name. `docs/` is bundled into the
  installer, so developer notes go in the repository root instead.
- **`changelog.md` is never shipped** and must not appear in
  `bundle.resources` or under `src-tauri/`.
- **Every UI string goes into all 16 locale files** in `src/i18n/` (`en`,
  `zh`, `zh-tw`, `ja`, `ko`, `de`, `fr`, `es`, `pt`, `it`, `pl`, `nl`, `tr`,
  `sv`, `uk`, `ru`). `check-i18n.mjs --strict` runs in `npm run build` and
  fails on a missing key. Key paths are `namespace.key` with exactly four
  spaces of indentation.
- **AI prompts and tool descriptions stay in English.** The interface is
  translated; the model instructions are not — a translated tool schema
  measurably degrades tool-calling quality.
- **AI keys never reach the WebView.** Everything that needs a key goes
  through a Rust command; the frontend never holds one.
- **Provider base URLs exist in two places** — `src/lib/ai-providers.ts`
  and `ai_proxy.rs::default_base_url` — and a Rust test enforces that they
  agree. Adding a provider means editing both.
- **The document is a CodeMirror `Text`, not a rendered HTML tree.** Saving
  writes the Markdown as it is; there is no HTML→Markdown round-trip. Paste
  is the only place that converts.
- **Views are four modes**: `edit`, `live`, `split`, `preview`. CodeMirror is
  mounted in the first three; `preview` renders `markdown-it` output only.
  Anything that decorates the document must say what it does in `preview`.
- **Remote (WebDAV) files carry an `etag`.** Any write goes through
  `src/lib/saveRouter.ts` so the conflict check still happens.
- **`changelog.md` entries are grouped by version**; a code change gets an
  entry there, not a new file.
- **Two changelogs, two jobs.** They are not interchangeable:
  - `changelog.md` at the repository root is the **development log**. Every
    piece of work adds one `### 标题（日期）` section under the current
    version with three parts: `**问题**` (what was wrong or missing, and the
    evidence), `**实现**` (what changed, in the code's own terms),
    `**验证**` (exact commands and counts — `npm test` 849 条, `tsc` clean,
    which file's N tests). Write it as the work finishes, then commit.
    It is never shipped.
  - `docs/changelog/CHANGELOG-X.Y.Z.md` is the **release note** users read.
    One file per version, sections `## 新增` / `## 优化` / `## 修复` /
    `## 其他`, each bullet in what the user can perceive — never file names
    or function names. Add a bullet as each commit lands; sort by importance
    just before the release. It ships via `docs/`, but `check-docs.mjs`
    excludes `docs/changelog/` from the `src-tauri/docs/` mirror, so it is
    written in one place only.
  - A version's first line says whether it is `**开发中**` or released with
    its date (`> **2026-12-06 发布**`).

## Where things are, for the AI work

The AI assistant is being changed from prompt concatenation to a tool-calling
agent loop. `AGENT-PLAN.md` is the plan and the source of truth for that work.

| Need | Read |
| --- | --- |
| The plan, phases, acceptance criteria | `AGENT-PLAN.md` |
| Current AI request path | `src/components/AIChatPanel.tsx` `handleSend`, `src-tauri/src/ai_proxy.rs` `ai_chat` |
| Inline AI (selection rewrite) | `src/components/InlineAIPanel.tsx`, `src/lib/inlineAI.ts`, `src/lib/aiStream.ts` |
| Provider catalogue | `src/lib/ai-providers.ts` |
| Applying an edit to the document | `src/components/Editor.tsx` (`applyInlineAI`, `applyInlineAIHistory`, `insertMarkdown`) |
| CodeMirror decorations | `src/lib/cm-inline-diff.ts`, `src/lib/cm-live-blocks.ts` |
| Skills (prompt injection today) | `skills/`, `src/lib/ai-skills.ts`, `src/lib/skillsManifest.ts` |

## Style

- TypeScript strict; `noUnusedLocals` and `noUnusedParameters` are on.
- Comments in this codebase are Chinese in the older files and English in
  the newer ones. Match the file you are editing; new files in `src/agent/`
  use English.
- Components `PascalCase.tsx`, modules `camelCase.ts`, tests
  `name.test.ts` in `tests/`.
- Keep functions small and put pure logic in plain modules that a
  `node --test` file can import without a bundler.
