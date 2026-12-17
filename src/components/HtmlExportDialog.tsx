/**
 * HTML 导出弹窗：选择「标准导出」或「兼容导出」。
 *
 * 标准导出：内联样式表 + 阅读工具栏 + 搜索 / 明暗切换，适合浏览器。
 * 兼容导出：逐元素内联计算样式、无脚本、静态目录，面向微信等受限查看器与手机屏幕。
 */
import { FileDown, X } from 'lucide-react'
import { useI18n } from '../i18n'
import { useSettingsStore } from '../stores/settingsStore'

export type HtmlExportMode = 'standard' | 'compat'

export interface HtmlExportOptions {
  mode: HtmlExportMode
}

interface Props {
  open: boolean
  onClose: () => void
  onExport: (options: HtmlExportOptions) => void
}

export default function HtmlExportDialog({ open, onClose, onExport }: Props) {
  const { t } = useI18n()
  const mode = useSettingsStore((s) => s.htmlExportMode)
  const setField = useSettingsStore((s) => s.setField)

  if (!open) return null

  const option = (value: HtmlExportMode, title: string, hint: string) => (
    <label
      className="flex items-start gap-2 cursor-pointer rounded-ui border p-3 transition-colors"
      style={{
        borderColor: mode === value ? 'var(--editor-accent)' : 'var(--dialog-border)',
        background: mode === value ? 'var(--editor-hover)' : 'transparent',
      }}
    >
      <input
        type="radio"
        name="html-export-mode"
        className="mt-1"
        checked={mode === value}
        onChange={() => setField('htmlExportMode', value)}
      />
      <span className="min-w-0">
        <span className="block font-medium">{title}</span>
        <span className="block text-[0.6875rem] text-[var(--sidebar-text)] leading-relaxed">
          {hint}
        </span>
      </span>
    </label>
  )

  return (
    <div
      className="fixed inset-0 z-[2147483647] flex items-center justify-center"
      style={{ background: 'rgba(0,0,0,0.32)' }}
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="relative w-[460px] max-w-[92vw] border rounded-pop overflow-hidden animate-dialog-in"
        style={{
          background: 'var(--dialog-bg)',
          borderColor: 'var(--dialog-border)',
          boxShadow: 'var(--dialog-shadow)',
        }}
      >
        <div
          className="flex items-center justify-between px-4 py-3 border-b"
          style={{ borderColor: 'var(--dialog-border)' }}
        >
          <div className="flex items-center gap-2 font-semibold">
            <FileDown size={15} />
            {t('htmlExport.title')}
          </div>
          <button
            onClick={onClose}
            className="p-1 rounded hover:bg-[var(--editor-hover)]"
            title={t('common.cancel')}
          >
            <X size={14} />
          </button>
        </div>

        <div className="px-4 py-3 text-[0.8125rem] space-y-2.5">
          {option('standard', t('htmlExport.standard'), t('htmlExport.standardHint'))}
          {option('compat', t('htmlExport.compat'), t('htmlExport.compatHint'))}
          <p className="text-[0.6875rem] text-[var(--sidebar-text)] leading-relaxed m-0">
            {t('htmlExport.compatNote')}
          </p>
        </div>

        <div
          className="flex justify-end gap-2 px-4 py-3 border-t"
          style={{ borderColor: 'var(--dialog-border)' }}
        >
          <button
            onClick={onClose}
            className="px-3 py-1.5 rounded border border-[var(--editor-border)] hover:bg-[var(--editor-hover)]"
          >
            {t('common.cancel')}
          </button>
          <button
            onClick={() => { onExport({ mode }); onClose() }}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded bg-[var(--editor-accent)] text-white hover:opacity-90"
          >
            <FileDown size={13} />
            {t('toolbar.export')}
          </button>
        </div>
      </div>
    </div>
  )
}
