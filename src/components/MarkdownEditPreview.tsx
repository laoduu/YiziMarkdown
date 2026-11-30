/**
 * 设置页共用的 Markdown 编辑 / 预览组件。
 *
 * 模板管理与 Skill 管理使用同一套交互：
 * - 可编辑：`编辑` / `预览` 两个标签；
 * - 只读：直接显示渲染后的预览（查看源码请点「编辑」）。
 */
import { useMemo, useState } from 'react'
import { Code, Eye } from 'lucide-react'
import { renderMarkdown } from '../lib/markdownRenderer'
import { useI18n } from '../i18n'
import { useSettingsStore } from '../stores/settingsStore'

interface MarkdownEditPreviewProps {
  value: string
  onChange?: (value: string) => void
  readOnly?: boolean
  placeholder?: string
  /** 编辑区 / 预览区的最小高度（px） */
  minHeight?: number
  /** 撑满父级剩余高度（父级需是 flex 列且有确定高度）；Skill 管理用它铺到面板底部 */
  fill?: boolean
}

export default function MarkdownEditPreview({
  value,
  onChange,
  readOnly = false,
  placeholder,
  minHeight = 240,
  fill = false,
}: MarkdownEditPreviewProps) {
  const { t } = useI18n()
  const currentTheme = useSettingsStore((s) => s.currentTheme)
  const [mode, setMode] = useState<'edit' | 'preview'>(readOnly ? 'preview' : 'edit')

  const html = useMemo(
    () => (readOnly || mode === 'preview' ? renderMarkdown(value) : ''),
    [readOnly, mode, value],
  )

  const preview = (
    <div
      className={`settings-md-preview editor-content prose max-w-none theme-${currentTheme} overflow-x-hidden overflow-y-auto`}
      style={{
        // fill 模式下高度交给 flex 决定：min/max 归零，否则会被固定高度钉死
        minHeight: fill ? 0 : minHeight,
        maxHeight: fill ? undefined : minHeight,
        flex: fill ? '1 1 0%' : undefined,
        padding: '10px 12px',
        fontSize: '0.8125rem',
        lineHeight: 1.6,
        background: 'var(--editor-surface)',
        border: '1px solid var(--editor-border)',
        borderRadius: 'var(--radius-sm)',
        overflowWrap: 'anywhere',
        wordBreak: 'break-word',
      }}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )

  if (readOnly) {
    return (
      <div className={fill ? 'min-w-0 flex-1 flex flex-col min-h-0' : 'min-w-0'}>
        {preview}
      </div>
    )
  }

  return (
    <div className={fill ? 'min-w-0 flex-1 flex flex-col min-h-0' : 'min-w-0'}>
      <div className="flex items-center justify-end gap-1 mb-1">
        {[
          { key: 'edit' as const, label: t('settings.edit'), icon: <Code size={12} /> },
          { key: 'preview' as const, label: t('settings.preview'), icon: <Eye size={12} /> },
        ].map((tab) => {
          const active = mode === tab.key
          return (
            <button
              key={tab.key}
              type="button"
              onClick={() => setMode(tab.key)}
              aria-pressed={active}
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[0.6875rem] transition-colors ${
                active
                  ? 'bg-[var(--editor-accent)] text-white'
                  : 'text-[var(--sidebar-text)] hover:bg-[var(--editor-hover)] hover:text-[var(--editor-text)]'
              }`}
            >
              {tab.icon}
              {tab.label}
            </button>
          )
        })}
      </div>

      {mode === 'preview' ? preview : (
        <textarea
          value={value}
          onChange={(e) => onChange?.(e.target.value)}
          placeholder={placeholder}
          className="settings-textarea font-mono"
          style={fill ? { minHeight: 0, flex: '1 1 0%' } : { minHeight, height: minHeight }}
        />
      )}
    </div>
  )
}
