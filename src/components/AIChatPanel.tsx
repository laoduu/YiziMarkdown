import { useEffect, useRef, useState } from 'react'
import { Bot, Send, Square, Trash2, Copy, Check, FileDown, FilePlus2, X, Sparkles, Zap, Settings, Globe, Plus, Download, ChevronDown } from 'lucide-react'
import { useSettingsStore } from '../stores/settingsStore'
import { PROVIDERS, presetModels, providerById, type ProviderConfig } from '../lib/ai-providers'
import { invokeTauri } from '../lib/tauri'
import { webSearchFor } from '../lib/webSearch'
import { writeClipboardText } from '../lib/clipboard'
import { loadSkills, loadSkillPrompt, type Skill } from '../lib/ai-skills'
import { SKILLS_CHANGED_EVENT } from '../lib/skillsAdmin'
import { capsuleLabel } from '../lib/capsuleLabel'
import SkillIcon from './SkillIcon'
import PlanDock from './PlanDock'
import { useI18n } from '../i18n'
import { runTextCompletion, splitMessages } from '../lib/aiStream'
import { runChat, type ChatEvent } from '../agent/chat.ts'
import { currentLocale } from '../agent/locale.ts'
import type { BatchState } from '../agent/batch.ts'
import {
  batchSummary,
  finishError,
  finishReply,
  type ChatMessage,
  type Finish,
} from '../agent/panel-helpers.ts'
import { applyChatEvent, coalesceChatEvents } from '../agent/panel-steps.ts'
import { historyFromMessages } from '../agent/panel-history.ts'
import {
  conversationTitle,
  exportConversation,
  listConversations,
  loadSessionStore,
  newConversationId,
  saveSessionStore,
  setActiveConversation,
  upsertConversation,
  type AgentConversation,
} from '../agent/sessions.ts'
import { writeTargetOf, type AgentWriteHandle } from '../agent/writeSink.ts'
import type { TaskContract } from '../agent/task.ts'
import type { ReplyStatus } from '../agent/types.ts'
import type { ClarifyOption, RouteDecision } from '../agent/route.ts'
import AgentTrace from './AgentTrace'



interface AIChatPanelProps {
  open: boolean
  onClose: () => void
  docContent: string
  docName: string
  /** 会话归属的文档键（无文档为 general）。 */
  docKey: string
  /** 撤销本次任务写入（按写入组次数）。 */
  onUndoTask?: (steps: number) => void
  onInsert: (text: string) => void
  onNewDoc: (text: string) => void
  /** 打开「设置 → Skill 管理」 */
  onManageSkills: () => void
  /** 当前文档的块与单位（v0.5.0：agent 按块 ID 定位）。 */
  getDocument?: () => import('../agent/tools/context.ts').DocContext | null
  /** 现在能不能把提议画到文档里（预览模式没有 CodeMirror，不能）。 */
  canPropose?: () => boolean
  /** 把待决定的提议画到文档里。 */
  onPropose?: (edits: import('../agent/review/pending-edit.ts').PendingEdit[]) => void
  /** 生成类任务直接写入文档：返回流式写入句柄（预览等无编辑器时为 null）。 */
  beginAgentWrite?: (
    target: import('../agent/writeSink.ts').WriteTarget,
  ) => AgentWriteHandle | null
  /** 已打开文档 / 新建文档的工作区能力。 */
  workspace?: import('../agent/tools/workspace.ts').AgentWorkspace
}

export default function AIChatPanel({ open, onClose, docContent, docName, docKey, onUndoTask, onInsert, onNewDoc, onManageSkills, getDocument, canPropose, onPropose, beginAgentWrite, workspace }: AIChatPanelProps) {
  const { t } = useI18n()
  const { aiProvider, aiModel, aiBaseUrl, aiApiFormat, aiSystemPrompt, aiDocLimit, aiContextTurns, aiChatWidth, aiPendingAction, aiAgentMode, aiWebSearch, aiProviderConfigs, updateSettings } = useSettingsStore()
  const provider = providerById(aiProvider)
  /** 实际会用的模型：空串时回落到 provider 的默认模型。 */
  const resolvedModel = aiModel || provider?.defaultModel || ''
  /** 请求里共用的供应商字段。 */
  const providerFields = {
    provider: aiProvider,
    apiFormat: provider?.id === 'custom' ? aiApiFormat : provider?.apiFormat,
    model: resolvedModel,
    baseUrl: aiBaseUrl || provider?.defaultBaseUrl || null,
  }
  /** 这个 provider/model 能不能联网；不能时连开关都不显示。 */
  const searchConfig = aiWebSearch
    ? webSearchFor(provider?.id ?? aiProvider, resolvedModel)
    : null
  const searchAvailable =
    webSearchFor(provider?.id ?? aiProvider, resolvedModel) !== null

  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [input, setInput] = useState('')
  const [streamingId, setStreamingId] = useState<string | null>(null)
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null)
  const [fromSelection, setFromSelection] = useState(false)
  const [conversations, setConversations] = useState<AgentConversation[]>([])
  const [activeConversationId, setActiveConversationId] = useState('')
  const [clearConfirm, setClearConfirm] = useState(false)
  const [exportState, setExportState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const [providerMenuOpen, setProviderMenuOpen] = useState(false)
  const [modelMenuOpen, setModelMenuOpen] = useState(false)
  const [keyedProviders, setKeyedProviders] = useState<ProviderConfig[] | null>(null)
  const [loadingProviders, setLoadingProviders] = useState(false)
  const [modelOptions, setModelOptions] = useState<string[]>([])
  const [loadingModels, setLoadingModels] = useState(false)
  const headerMenuRef = useRef<HTMLDivElement>(null)
  const modelFetchTokenRef = useRef(0)
  const modelsCacheRef = useRef<Map<string, string[]>>(new Map())
  const hydratedDocRef = useRef<string | null>(null)
  const persistedMessagesRef = useRef<ChatMessage[] | null>(null)
  const latestMessagesRef = useRef<ChatMessage[]>(messages)
  latestMessagesRef.current = messages
  const scrollRef = useRef<HTMLDivElement>(null)
  /** 用户是否停在底部：只有是的时候才自动跟着新内容滚。 */
  const stickToBottom = useRef(true)
  /** 对话里最后出现的计划：跟着最近一条带计划的消息，不因用户再发一句就消失。 */
  const latestPlanMessage = [...messages].reverse().find((m) => m.role === 'assistant' && m.plan)
  const latestPlan = latestPlanMessage?.plan
  const latestPlanStatus = latestPlanMessage?.status
  /** 同一条回复的核查结论：与计划一起停在输入框上方。 */
  const latestFindings = [...messages]
    .reverse()
    .find((m) => m.role === 'assistant' && m.findings)?.findings
  /** 当前这条流：取消与卸载时用它释放监听。 */
  const streamHandleRef = useRef<{ cancel: () => void; dispose: () => void } | null>(null)
  /** 正在直接写入文档的句柄（生成类任务）。 */
  const writerRef = useRef<AgentWriteHandle | null>(null)
  /** 当前事件流里的任务约定（contract 事件在 write 之前到达）。 */
  const contractRef = useRef<TaskContract | null>(null)
  const finishWriter = () => {
    writerRef.current?.finish()
    writerRef.current = null
  }

  /** 把当前消息写回会话库（保留其它会话）。 */
  const persistConversation = (
    msgs: ChatMessage[],
    convId = activeConversationId,
    key = docKey,
  ) => {
    if (!convId || !key) return
    const store = loadSessionStore()
    const existing = store.docs[key]?.find((item) => item.id === convId)
    const now = Date.now()
    const conversation: AgentConversation = {
      id: convId,
      title: msgs.length === 0 ? '' : conversationTitle(msgs, existing?.title ?? ''),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      messages: msgs,
    }
    saveSessionStore(upsertConversation(store, key, conversation))
  }

  // 切换文档/首次挂载：加载该文档上次的会话与消息（中断的运行态收成 stopped）。
  useEffect(() => {
    if (hydratedDocRef.current && hydratedDocRef.current !== docKey) {
      // 跨标签页隔离：任务运行中切走文档时先取消，避免继续写进另一个文档。
      if (streamHandleRef.current) {
        streamHandleRef.current.cancel()
        streamHandleRef.current = null
      }
      finishWriter()
      setStreamingId(null)
    }
    const store = loadSessionStore()
    let list = listConversations(store, docKey)
    let activeId = store.active[docKey] ?? ''
    if (!activeId || !list.some((item) => item.id === activeId)) activeId = list[0]?.id ?? ''
    if (!activeId) {
      activeId = newConversationId()
      const now = Date.now()
      list = [{ id: activeId, title: '', createdAt: now, updatedAt: now, messages: [] }, ...list]
    }
    const active = list.find((item) => item.id === activeId)
    const loaded = active?.messages ?? []
    hydratedDocRef.current = docKey
    persistedMessagesRef.current = loaded
    setConversations(list)
    setActiveConversationId(activeId)
    setMessages(loaded)
    setClearConfirm(false)
    stickToBottom.current = true
  }, [docKey])

  // 消息变化后防抖落盘；避免流式每个 chunk 都写 localStorage。
  useEffect(() => {
    if (hydratedDocRef.current !== docKey || !activeConversationId) return
    if (messages === persistedMessagesRef.current) return
    const snapshot = messages
    const timer = setTimeout(() => {
      if (hydratedDocRef.current !== docKey) return
      persistConversation(snapshot, activeConversationId, docKey)
      persistedMessagesRef.current = snapshot
      setConversations(listConversations(loadSessionStore(), docKey))
    }, 250)
    return () => clearTimeout(timer)
  }, [messages, activeConversationId, docKey])

  // 刷新/关闭窗口前把还没落盘的 250ms 内消息写入。
  useEffect(() => {
    const flush = () => {
      if (
        hydratedDocRef.current === docKey &&
        activeConversationId &&
        latestMessagesRef.current !== persistedMessagesRef.current
      ) {
        persistConversation(latestMessagesRef.current, activeConversationId, docKey)
        persistedMessagesRef.current = latestMessagesRef.current
      }
    }
    window.addEventListener('beforeunload', flush)
    return () => {
      window.removeEventListener('beforeunload', flush)
      flush()
    }
  }, [docKey, activeConversationId])

  const switchConversation = (id: string) => {
    if (streamingId || id === activeConversationId) return
    persistConversation(messages)
    const store = setActiveConversation(loadSessionStore(), docKey, id)
    saveSessionStore(store)
    const list = listConversations(store, docKey)
    const target = list.find((item) => item.id === id)
    const loaded = target?.messages ?? []
    persistedMessagesRef.current = loaded
    setConversations(list)
    setActiveConversationId(id)
    setMessages(loaded)
    stickToBottom.current = true
  }

  const newConversation = () => {
    if (streamingId) return
    persistConversation(messages)
    const now = Date.now()
    const id = newConversationId()
    const conversation: AgentConversation = {
      id,
      title: '',
      createdAt: now,
      updatedAt: now,
      messages: [],
    }
    let store = upsertConversation(loadSessionStore(), docKey, conversation)
    store = setActiveConversation(store, docKey, id)
    saveSessionStore(store)
    persistedMessagesRef.current = []
    setConversations(listConversations(store, docKey))
    setActiveConversationId(id)
    setMessages([])
    stickToBottom.current = true
  }

  const exportCurrentConversation = async () => {
    const existing = conversations.find((item) => item.id === activeConversationId)
    const conversation: AgentConversation = {
      id: activeConversationId || newConversationId(),
      title: conversationTitle(messages, existing?.title ?? ''),
      createdAt: existing?.createdAt ?? Date.now(),
      updatedAt: Date.now(),
      messages,
    }
    const ok = await writeClipboardText(exportConversation(conversation, docKey))
    setExportState(ok ? 'copied' : 'failed')
    setTimeout(() => setExportState('idle'), 1500)
  }

  const providerLabel = (target: ProviderConfig | undefined): string => {
    if (!target) return ''
    if (target.id === 'custom') return t('ai.customLabel')
    return target.i18nKey ? t(`settings.${target.i18nKey}`) : target.label || target.id
  }

  /** 只列出确实保存了 API Key 的厂商；没 key 的不显示。 */
  const refreshKeyedProviders = async () => {
    setLoadingProviders(true)
    try {
      const results = await Promise.all(
        PROVIDERS.map(async (item) => {
          try {
            const ok = await invokeTauri<boolean>('ai_has_key', { provider: item.id })
            return ok ? item : null
          } catch {
            return null
          }
        }),
      )
      setKeyedProviders(results.filter((item): item is ProviderConfig => item !== null))
    } finally {
      setLoadingProviders(false)
    }
  }

  const toggleProviderMenu = () => {
    const next = !providerMenuOpen
    setProviderMenuOpen(next)
    setModelMenuOpen(false)
    if (next) void refreshKeyedProviders()
  }

  const switchProvider = (providerId: string) => {
    setProviderMenuOpen(false)
    if (providerId === aiProvider) return
    const target = providerById(providerId)
    const configs = { ...aiProviderConfigs }
    configs[aiProvider] = { model: resolvedModel, baseUrl: aiBaseUrl, apiFormat: aiApiFormat }
    const saved = configs[providerId]
    modelFetchTokenRef.current++
    setLoadingModels(false)
    setModelOptions([])
    updateSettings({
      aiProvider: providerId,
      aiProviderConfigs: configs,
      aiModel: saved?.model || target?.defaultModel || '',
      aiBaseUrl: saved?.baseUrl || '',
      aiApiFormat: (saved?.apiFormat || (target?.apiFormat === 'anthropic' ? 'anthropic' : 'openai')) as
        | 'openai'
        | 'anthropic',
    })
  }

  const toggleModelMenu = () => {
    const next = !modelMenuOpen
    setModelMenuOpen(next)
    setProviderMenuOpen(false)
    if (!next) return
    const preset = presetModels(provider, resolvedModel)
    setModelOptions(preset)
    const cacheKey = `${aiProvider}:${aiBaseUrl}`
    const cached = modelsCacheRef.current.get(cacheKey)
    if (cached) {
      setModelOptions([...new Set([...preset, ...cached])])
      return
    }
    const token = ++modelFetchTokenRef.current
    setLoadingModels(true)
    void invokeTauri<string[]>('ai_list_models', {
      provider: aiProvider,
      key: null,
      apiFormat: provider?.id === 'custom' ? aiApiFormat : provider?.apiFormat,
      baseUrl: aiBaseUrl.trim() || null,
    })
      .then((list) => {
        if (token !== modelFetchTokenRef.current) return
        const fetched = (list ?? [])
          .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
          .map((item) => item.trim())
        modelsCacheRef.current.set(cacheKey, fetched)
        setModelOptions([...new Set([...preset, ...fetched])])
      })
      .catch(() => {
        // 拉取失败时保留预设模型列表，不打断切换。
      })
      .finally(() => {
        if (token === modelFetchTokenRef.current) setLoadingModels(false)
      })
  }

  const chooseModel = (model: string) => {
    setModelMenuOpen(false)
    if (model === resolvedModel) return
    const configs = {
      ...aiProviderConfigs,
      [aiProvider]: {
        ...(aiProviderConfigs[aiProvider] ?? {}),
        model,
        baseUrl: aiBaseUrl,
        apiFormat: aiApiFormat,
      },
    }
    updateSettings({ aiModel: model, aiProviderConfigs: configs })
  }

  useEffect(() => {
    if (!providerMenuOpen && !modelMenuOpen) return
    const onPointerDown = (event: MouseEvent) => {
      if (!headerMenuRef.current?.contains(event.target as Node)) {
        setProviderMenuOpen(false)
        setModelMenuOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setProviderMenuOpen(false)
        setModelMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [providerMenuOpen, modelMenuOpen])

  // 拖拽调节宽度
  const [isDragging, setIsDragging] = useState(false)
  const dragStartX = useRef(0)
  const dragStartWidth = useRef(0)
  const MIN_WIDTH = 280
  const MAX_WIDTH = Math.min(600, window.innerWidth * 0.4)

  const handleDragStart = (e: React.MouseEvent) => {
    e.preventDefault()
    setIsDragging(true)
    dragStartX.current = e.clientX
    dragStartWidth.current = aiChatWidth
  }

  useEffect(() => {
    if (!isDragging) return
    const handleDragMove = (e: MouseEvent) => {
      const delta = dragStartX.current - e.clientX
      const newWidth = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, dragStartWidth.current + delta))
      useSettingsStore.getState().setField('aiChatWidth', newWidth)
    }
    const handleDragEnd = () => setIsDragging(false)
    document.addEventListener('mousemove', handleDragMove)
    document.addEventListener('mouseup', handleDragEnd)
    return () => {
      document.removeEventListener('mousemove', handleDragMove)
      document.removeEventListener('mouseup', handleDragEnd)
    }
  }, [isDragging])

  // Skills：技能清单、当前选中、弹窗开关、提示词缓存
  const [skills, setSkills] = useState<Skill[]>([])
  const [activeSkill, setActiveSkill] = useState<Skill | null>(null)
  const [skillMenuOpen, setSkillMenuOpen] = useState(false)
  const skillPromptCache = useRef<Record<string, string>>({})
  const skillMenuRef = useRef<HTMLDivElement>(null)
  const skillMenuTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 输入区（contentEditable）：skill tag 与用户文字混排
  const editorRef = useRef<HTMLDivElement>(null)
  const activeSkillRef = useRef<Skill | null>(null)

  useEffect(() => {
    activeSkillRef.current = activeSkill
  }, [activeSkill])

  useEffect(() => {
    const reload = () => {
      // 管理页改过正文 / 清单：清缓存并重新加载，下一次发送立即使用新提示词
      skillPromptCache.current = {}
      loadSkills().then((list) => {
        setSkills(list)
        const current = activeSkillRef.current
        if (!current) return
        const next = list.find((s) => s.id === current.id) ?? null
        activeSkillRef.current = next
        setActiveSkill(next)
        if (!next) {
          // 当前技能被删除：移除输入区里的技能胶囊
          editorRef.current?.querySelectorAll('.skill-tag').forEach((n) => n.remove())
          setSkillMenuOpen(false)
        }
      })
    }
    reload()
    window.addEventListener(SKILLS_CHANGED_EVENT, reload)
    return () => window.removeEventListener(SKILLS_CHANGED_EVENT, reload)
  }, [])

  // 技能 tag 被当作文字删除（退格/删除键）时，同步取消技能
  useEffect(() => {
    const el = editorRef.current
    if (!el) return
    const obs = new MutationObserver(() => {
      if (activeSkillRef.current && !el.querySelector('.skill-tag')) {
        removeSkill()
      }
    })
    obs.observe(el, { childList: true, subtree: true, characterData: true })
    return () => obs.disconnect()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 点击弹窗外关闭技能菜单
  useEffect(() => {
    if (!skillMenuOpen) return
    const onDown = (e: MouseEvent) => {
      if (skillMenuRef.current && !skillMenuRef.current.contains(e.target as Node)) {
        setSkillMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [skillMenuOpen])

  // 清理 hover 定时器
  useEffect(() => {
    return () => { if (skillMenuTimer.current) clearTimeout(skillMenuTimer.current) }
  }, [])

  // 文本胶囊完整文本存储（contentEditable 剥离 data-* 且重建 DOM 引用，用唯一 class ID 做 key）
  const capsuleTextMap = useRef(new Map<string, string>())
  const capsuleIdCounter = useRef(0)

  /** 从元素的 class 列表中提取 tc-* ID，查 Map 返回完整文本 */
  const getCapsuleFullText = (el: Element): string | undefined => {
    for (const cls of el.classList) {
      if (cls.startsWith('tc-')) return capsuleTextMap.current.get(cls)
    }
    return undefined
  }

  // 文本胶囊 hover 预览：mousemove 追踪光标位置
  useEffect(() => {
    const el = editorRef.current
    if (!el || !open) return

    let tooltipEl: HTMLDivElement | null = null
    let currentCapsule: HTMLElement | null = null

    const ensureTooltip = () => {
      if (!tooltipEl) {
        tooltipEl = document.createElement('div')
        tooltipEl.className = 'text-capsule-tooltip'
        document.body.appendChild(tooltipEl)
      }
      return tooltipEl
    }

    const onMove = (e: MouseEvent) => {
      const target = e.target as HTMLElement
      const capsule = target.closest('.skill-tag') as HTMLElement | null
      const fullText = capsule ? getCapsuleFullText(capsule) : undefined

      if (capsule && fullText) {
        currentCapsule = capsule
        const tip = ensureTooltip()
        tip.textContent = fullText.length > 200 ? fullText.slice(0, 200) + '…' : fullText
        tip.style.display = 'block'
        const rect = capsule.getBoundingClientRect()
        tip.style.left = `${rect.left}px`
        tip.style.top = `${rect.top - tip.offsetHeight - 6}px`
        if (parseFloat(tip.style.top) < 4) {
          tip.style.top = `${rect.bottom + 6}px`
        }
      } else {
        if (currentCapsule) {
          currentCapsule = null
          if (tooltipEl) tooltipEl.style.display = 'none'
        }
      }
    }

    el.addEventListener('mousemove', onMove)
    el.addEventListener('mouseleave', () => {
      currentCapsule = null
      if (tooltipEl) tooltipEl.style.display = 'none'
    })

    return () => {
      el.removeEventListener('mousemove', onMove)
      if (tooltipEl) tooltipEl.remove()
    }
  }, [open])

  // 处理来自划词助手的待执行动作
  useEffect(() => {
    if (!aiPendingAction || !open) return
    if (aiPendingAction.type === 'skill') {
      const skill = skills.find((s) => s.id === aiPendingAction.skillId)
      if (!skill) return
      if (aiPendingAction.fromSelection && aiPendingAction.selectedText) {
        // 划词工具栏触发：同时插入文本胶囊和技能胶囊，不注入全文
        setFromSelection(true)
        const el = editorRef.current
        if (el) {
          resetEmptyEditor(el)
          // 1. 插入文本胶囊（📄）
          const textCapsule = document.createElement('span')
          const capsuleId = `tc-${++capsuleIdCounter.current}`
          textCapsule.className = `skill-tag ${capsuleId}`
          textCapsule.contentEditable = 'false'
          capsuleTextMap.current.set(capsuleId, aiPendingAction.selectedText)
          textCapsule.innerHTML =
            '<span class="skill-tag-icon">📄</span><span class="skill-tag-name"></span><span class="skill-tag-x">✕</span>'
          ;(textCapsule.querySelector('.skill-tag-name') as HTMLElement).textContent =
            capsuleLabel(aiPendingAction.selectedText)
          ;(textCapsule.querySelector('.skill-tag-x') as HTMLElement).addEventListener('click', () => textCapsule.remove())
          el.appendChild(textCapsule)
          const space1 = document.createTextNode('\u00A0')
          el.appendChild(space1)
          // 2. 插入技能胶囊（⚡）
          const skillTag = document.createElement('span')
          skillTag.className = 'skill-tag'
          skillTag.contentEditable = 'false'
          skillTag.innerHTML =
            '<span class="skill-tag-icon">⚡</span><span class="skill-tag-name"></span><span class="skill-tag-x">✕</span>'
          ;(skillTag.querySelector('.skill-tag-name') as HTMLElement).textContent = skill.name
          ;(skillTag.querySelector('.skill-tag-x') as HTMLElement).addEventListener('click', () => {
            skillTag.remove()
            setFromSelection(false)
          })
          el.appendChild(skillTag)
          const space2 = document.createTextNode('\u00A0')
          el.appendChild(space2)
          el.focus()
          const sel = window.getSelection()
          const range = document.createRange()
          range.setStartAfter(space2)
          range.collapse(true)
          sel?.removeAllRanges()
          sel?.addRange(range)
        }
        setActiveSkill(skill)
        setSkillMenuOpen(false)
      } else {
        // 正常技能选择流程
        setFromSelection(false)
        selectSkill(skill)
      }
    } else if (aiPendingAction.type === 'chat') {
      // 插入选中文本胶囊到输入区
      const el = editorRef.current
      if (el) {
        resetEmptyEditor(el)
        const capsule = document.createElement('span')
        const capsuleId = `tc-${++capsuleIdCounter.current}`
        capsule.className = `skill-tag ${capsuleId}`
        capsule.contentEditable = 'false'
        capsuleTextMap.current.set(capsuleId, aiPendingAction.text)
        capsule.innerHTML =
          '<span class="skill-tag-icon">📄</span><span class="skill-tag-name"></span><span class="skill-tag-x">✕</span>'
        ;(capsule.querySelector('.skill-tag-name') as HTMLElement).textContent =
          capsuleLabel(aiPendingAction.text)
        ;(capsule.querySelector('.skill-tag-x') as HTMLElement).addEventListener('click', () => capsule.remove())
        el.appendChild(capsule)
        const space = document.createTextNode('\u00A0')
        el.appendChild(space)
        el.focus()
        // 光标移到末尾
        const sel = window.getSelection()
        const range = document.createRange()
        range.setStartAfter(space)
        range.collapse(true)
        sel?.removeAllRanges()
        sel?.addRange(range)
      }
    }
    updateSettings({ aiPendingAction: null })
  }, [aiPendingAction, open, skills])

  // 卸载时释放监听，避免事件与计时器常驻
  // 注意：关闭面板（open=false）不取消任务——任务在后台继续，重新打开能看到结果。
  useEffect(() => () => streamHandleRef.current?.dispose(), [])

  // 重新打开面板时回到最新位置（关闭期间任务可能继续生成了内容）。
  useEffect(() => {
    if (!open) return
    stickToBottom.current = true
    const raf = requestAnimationFrame(() => {
      const el = scrollRef.current
      if (el) el.scrollTop = el.scrollHeight
    })
    return () => cancelAnimationFrame(raf)
  }, [open])

  // 自动滚动到底部：只跟着「本来就在底部」的用户走，用户往上翻时不抢。
  useEffect(() => {
    const el = scrollRef.current
    if (!el || !stickToBottom.current) return
    // 布局完成后再滚一次：计划条/思考/正文同时变高时也能跟到底部。
    const raf = requestAnimationFrame(() => {
      if (!stickToBottom.current) return
      el.scrollTop = el.scrollHeight
    })
    return () => cancelAnimationFrame(raf)
  }, [messages, streamingId, latestPlan, latestFindings])

  // 清空消息：先停掉正在跑的流，否则「停止」按钮会留下来。
  /** 清空当前会话：先确认；确认后取消运行中的流并清空消息。 */
  const confirmClearConversation = () => {
    streamHandleRef.current?.dispose()
    streamHandleRef.current = null
    setStreamingId(null)
    finishWriter()
    contractRef.current = null
    const empty: ChatMessage[] = []
    setMessages(empty)
    setCopiedIndex(null)
    setFromSelection(false)
    setClearConfirm(false)
    persistedMessagesRef.current = empty
    persistConversation(empty)
    setConversations(listConversations(loadSessionStore(), docKey))
  }

  // ── Skill 输入框交互 ──────────────────────────────────────────

  /** 从 contentEditable 提取纯文本（排除 skill tag，<br> 还原为换行）。 */
  const syncFromDom = () => {
    const el = editorRef.current
    if (!el) return
    let text = ''
    el.childNodes.forEach((node) => {
      if (node instanceof HTMLElement && node.classList.contains('skill-tag')) return
      if (node.nodeType === Node.TEXT_NODE) text += node.textContent
      else if (node instanceof HTMLElement) text += node.tagName === 'BR' ? '\n' : node.innerText
    })
    setInput(text)
  }

  /** 在光标处插入技能 tag；焦点不在编辑器内则追加到末尾。 */
  const insertTagAtCaret = (skill: Skill) => {
    const el = editorRef.current
    if (!el) return
    const tag = document.createElement('span')
    tag.className = 'skill-tag'
    tag.contentEditable = 'false'
    tag.innerHTML =
      '<span class="skill-tag-icon">⚡</span><span class="skill-tag-name"></span><span class="skill-tag-x">✕</span>'
    ;(tag.querySelector('.skill-tag-name') as HTMLElement).textContent = skill.name
    ;(tag.querySelector('.skill-tag-x') as HTMLElement).addEventListener('click', () => removeSkill())

    const sel = window.getSelection()
    if (sel && sel.rangeCount > 0 && el.contains(sel.anchorNode)) {
      const range = sel.getRangeAt(0)
      range.deleteContents()
      range.insertNode(tag)
      const space = document.createTextNode('\u00A0')
      tag.after(space)
      range.setStartAfter(space)
      range.collapse(true)
      sel.removeAllRanges()
      sel.addRange(range)
    } else {
      el.appendChild(tag)
      const space = document.createTextNode('\u00A0')
      el.appendChild(space)
      // 光标移到末尾
      const range = document.createRange()
      range.setStartAfter(space)
      range.collapse(true)
      sel?.removeAllRanges()
      sel?.addRange(range)
    }
  }

  /** 取消技能：移除 tag、清除状态。 */
  const removeSkill = () => {
    const s = activeSkillRef.current
    if (!s) return
    if (fromSelection) {
      // 划词模式：只移除技能胶囊，保留文本胶囊
      editorRef.current?.querySelectorAll('.skill-tag').forEach((n) => {
        const icon = n.querySelector('.skill-tag-icon')
        if (icon && icon.textContent === '⚡') n.remove()
      })
      setFromSelection(false)
    } else {
      editorRef.current?.querySelectorAll('.skill-tag').forEach((n) => n.remove())
    }
    setActiveSkill(null)
    setSkillMenuOpen(false)
  }

  /** 选中技能：光标处插入 tag。 */
  const selectSkill = (s: Skill) => {
    if (activeSkillRef.current) removeSkill()
    insertTagAtCaret(s)
    setActiveSkill(s)
    setSkillMenuOpen(false)
    editorRef.current?.focus()
  }

  /** 发送后清空输入区全部内容（文字 + 技能 tag）。 */
  const clearEditorText = () => {
    const el = editorRef.current
    if (!el) return
    el.innerHTML = ''
    if (activeSkillRef.current) removeSkill()
  }

  /**
   * 插入胶囊前清掉「实质为空」输入区的残留节点。
   *
   * contenteditable 里把文字删干净后浏览器会留下一个 `<br>`（实测 WebKit / Chromium 都是），
   * 直接 append 胶囊会排在它后面 —— 表现为「首行空着、胶囊从第二行开始」。
   * 只有既没有真实文字、也没有任何胶囊时才重置；用户写的空行也是空内容，一并清掉。
   */
  const resetEmptyEditor = (el: HTMLElement) => {
    if (el.querySelector('.skill-tag')) return
    const text = (el.textContent ?? '').replace(/\u00A0/g, '').trim()
    if (!text) el.innerHTML = ''
  }

  /** 所有流式事件都落到「最后一条助手消息的执行轨迹」上。 */
  const chatEventHandler = (finish: Finish) => {
    let lastBatch: BatchState | null = null
    let pending: ChatEvent[] = []
    let raf: number | null = null
    const summaryOf = () => batchSummary(lastBatch, t)
    const process = (event: ChatEvent) => {
      if (event.type === 'batch') lastBatch = event.state
      setMessages((prev) => applyChatEvent(prev, event))
      switch (event.type) {
        case 'contract':
          contractRef.current = event.contract
          break
        case 'write':
          if (!writerRef.current && beginAgentWrite) {
            writerRef.current = beginAgentWrite(
              writeTargetOf(contractRef.current?.target ?? 'cursor'),
            )
          }
          writerRef.current?.append(event.text)
          break
        case 'writeBreak':
          // 逐节写入新文档时不能关闭写入句柄：关掉后下一节会再建一个新文档。
          // 新文档整篇保留为一个写入组，结束时再统一切过去。
          if (contractRef.current?.target !== 'new_document') finishWriter()
          break
        case 'writeRollback':
          writerRef.current?.rollback()
          finishWriter()
          break
        case 'proposal':
          onPropose?.([event.edit])
          break
        case 'done':
          finishWriter()
          finishReply(
            finish,
            event.reply || summaryOf() || '',
            event.turns,
            event.status,
            event.outline,
            event.clarify,
          )
          break
        case 'error':
          finishWriter()
          finishError(finish, setMessages, event.message, t, event.status, summaryOf())
          break
      }
    }
    const flush = () => {
      if (raf !== null) {
        cancelAnimationFrame(raf)
        raf = null
      }
      if (pending.length === 0) return
      const batch = pending
      pending = []
      for (const event of coalesceChatEvents(batch)) process(event)
    }
    /** 需要立刻处理的事件：切换写入句柄、提议、结束或回滚。 */
    const immediate = new Set<ChatEvent['type']>([
      'contract',
      'proposal',
      'writeBreak',
      'writeRollback',
      'done',
      'error',
    ])
    return (event: ChatEvent) => {
      pending.push(event)
      if (immediate.has(event.type)) {
        flush()
        return
      }
      if (raf === null) {
        raf = requestAnimationFrame(() => {
          raf = null
          flush()
        })
      }
    }
  }

  // 发送一条消息：走 agent（有编辑器）或纯补全（没有编辑器）。
  const handleSend = async (
    overrideText?: string,
    outline?: { text: string; request: string },
    forcedRoute?: RouteDecision,
  ) => {
    const manual = overrideText === undefined
    // 先从 DOM 提取文本胶囊内容（📄 图标的是选中文本胶囊）
    const el = editorRef.current
    let capsuleTexts: string[] = []
    if (manual && el) {
      el.querySelectorAll('.skill-tag').forEach((tag) => {
        const icon = tag.querySelector('.skill-tag-icon')
        if (icon && icon.textContent === '📄') {
          const fullText = getCapsuleFullText(tag)
          const name = tag.querySelector('.skill-tag-name')
          capsuleTexts.push(fullText || name?.textContent || '')
        }
      })
    }
    const text = (overrideText ?? input).trim()
    const skill = manual ? activeSkill : null
    if ((!text && !skill && capsuleTexts.length === 0) || streamingId) return
    if (manual) {
      setInput('')
      clearEditorText()
    }

    const requestId = `ai-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    // 选中技能时，把技能名与摘要注入用户消息，让 AI 知道要执行哪个技能。
    let userContent = text
    if (capsuleTexts.length > 0) {
      const capsuleBlock = capsuleTexts.map((t) => `"""\n${t}\n"""`).join('\n\n')
      userContent = userContent ? `${userContent}\n\n${capsuleBlock}` : capsuleBlock
    }
    if (skill) {
      const skillInfo = fromSelection
        ? `【已选择技能：${skill.name} - ${skill.summary}】\n请直接对以下选中文本执行操作，无需全文。`
        : `【已选择技能：${skill.name} - ${skill.summary}】`
      userContent = userContent ? `${skillInfo}\n${userContent}` : `${skillInfo}\n${t('ai.skillAutoRun')}`
    }
    // 用户主动发新消息 / 继续任务：回到跟随状态，新回复应出现在可见范围。
    stickToBottom.current = true
    const userMsg: ChatMessage = {
      role: 'user',
      content: outline ? t('ai.outlineWrite') : userContent,
    }
    setMessages((prev) => [...prev, userMsg, { role: 'assistant', content: '', steps: [] }])
    setStreamingId(requestId)
    finishWriter()
    contractRef.current = null

    // 每次请求只留一个流：上一轮如果还在（用户连点），先放掉它的监听。
    streamHandleRef.current?.dispose()
    const finish = (setFn: (prev: ChatMessage[]) => ChatMessage[]) => {
      setMessages(setFn)
      setStreamingId(null)
      streamHandleRef.current = null
    }

    // 有编辑器就拿带块 ID 的文档：agent 按 ID 定位，不靠文本搜索。
    const document = getDocument?.() ?? null
    if (!document) {
      // 没有编辑器（首页、预览模式）时退回一次纯文本补全：不改文档，只回答。
      const messagesPayload: Array<{ role: string; content: string }> = []
      const systemPrompt = aiSystemPrompt.trim()
      if (systemPrompt) messagesPayload.push({ role: 'system', content: systemPrompt })
      if (aiContextTurns > 0 && messages.length > 0) {
        const validHistory = messages.filter((m) => m.content.trim() && !m.error)
        validHistory
          .slice(-(aiContextTurns * 2))
          .forEach((m) => messagesPayload.push({ role: m.role, content: m.content }))
      }
      if (docContent.trim()) {
        const docLimit = aiDocLimit > 0 ? aiDocLimit : docContent.length
        messagesPayload.push({
          role: 'system',
          content: `The user is editing a Markdown document titled "${docName}". Current document content:\n\n"""\n${docContent.slice(0, docLimit)}\n"""\n\nUse this as context to answer.`,
        })
      }
      messagesPayload.push({ role: 'user', content: userContent })

      const { system, turns } = splitMessages(messagesPayload)
      const handle = await runTextCompletion(
        { ...providerFields, turns, system },
        {
          onChunk: (chunk) => setMessages((prev) => applyChatEvent(prev, { type: 'text', text: chunk })),
          onThinking: (chunk) =>
            setMessages((prev) => applyChatEvent(prev, { type: 'thinking', text: chunk })),
          onDone: (fullText) => finishReply(finish, fullText),
          onError: (message) => finishError(finish, setMessages, message, t),
        },
      )
      streamHandleRef.current = handle
      return
    }

    // 走 agent：模型可以读、查、提议改。
    const activeSkillForRun = manual ? activeSkill : null
    const skillPrompt = activeSkillForRun
      ? skillPromptCache.current[activeSkillForRun.file] ??
        (await loadSkillPrompt(activeSkillForRun.file))
      : null
    if (activeSkillForRun && skillPrompt) skillPromptCache.current[activeSkillForRun.file] = skillPrompt

    const history = historyFromMessages(messages, aiContextTurns)

    // 上一条助手消息是待确认提纲时，把它作为上下文交给路由步判断
    // 「用户这句话是不是确认按提纲写」；只有按钮才会 force 直接写。
    const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant')
    let outlineContext: { text: string; request: string } | undefined
    if (
      !outline &&
      lastAssistant?.role === 'assistant' &&
      lastAssistant.outline &&
      lastAssistant.status === 'done' &&
      lastAssistant.content.trim() !== ''
    ) {
      const outlineIndex = messages.lastIndexOf(lastAssistant)
      const original =
        [...messages.slice(0, outlineIndex)]
          .reverse()
          .find((m) => m.role === 'user')?.content ?? ''
      outlineContext = { text: lastAssistant.content, request: original }
    }

    const handle = runChat(
      {
        ...providerFields,
        document,
        workspace,
        history,
        ...(forcedRoute ? { forcedRoute } : {}),
        message: userContent,
        // 预览等模式没有编辑器，提议无处可画 —— 那时只能是只读。
        mode: canPropose?.() === false ? 'ask' : aiAgentMode,
        uiLanguage: currentLocale(),
        // 先做一次轻量路由：直接做 / 计划 / 快速计划。
        router: true,
        // 供应商原生联网：片段由 provider/model 决定，Rust 负责合并进 body。
        serverTools: searchConfig?.serverTools,
        extraBody: searchConfig?.extraBody,
        // 技能提示与用户自己的系统提示一起进 system：它们都影响整次请求的写法。
        instructions: [aiSystemPrompt.trim(), skillPrompt].filter(Boolean).join('\n\n'),
        ...(outline ? { outline } : outlineContext ? { outlineContext } : {}),
      },
      chatEventHandler(finish),
    )
    streamHandleRef.current = handle
  }

  /** 继续/重试一个被停止或失败的批量任务：从第一个未完成的单元接着做。 */
  const handleBatchResume = (message: ChatMessage) => {
    if (!message.batch || !message.contract || streamingId) return
    const document = getDocument?.() ?? null
    if (!document) return
    const requestId = `ai-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    stickToBottom.current = true
    setMessages((prev) => [...prev, { role: 'assistant', content: '', steps: [] }])
    setStreamingId(requestId)
    finishWriter()
    contractRef.current = null
    streamHandleRef.current?.dispose()
    const finish = (setFn: (prev: ChatMessage[]) => ChatMessage[]) => {
      setMessages(setFn)
      setStreamingId(null)
      streamHandleRef.current = null
    }
    const history = historyFromMessages(messages, aiContextTurns)
    const handle = runChat(
      {
        ...providerFields,
        document,
        workspace,
        history,
        message: message.batch.instruction,
        mode: canPropose?.() === false ? 'ask' : aiAgentMode,
        uiLanguage: currentLocale(),
        router: false,
        serverTools: searchConfig?.serverTools,
        extraBody: searchConfig?.extraBody,
        instructions: aiSystemPrompt.trim(),
        batchResume: { state: message.batch, contract: message.contract },
      },
      chatEventHandler(finish),
    )
    streamHandleRef.current = handle
  }

  const handleStop = () => {
    streamHandleRef.current?.cancel()
    streamHandleRef.current = null
  }

  const handleCopy = async (content: string) => {
    const ok = await writeClipboardText(content)
    if (!ok) return
    setCopiedIndex(messages.findIndex((m) => m.role === 'assistant' && m.content === content))
    setTimeout(() => setCopiedIndex(null), 1500)
  }

  const handleInsert = (content: string) => {
    onInsert(content)
  }

  if (!open) return null

  return (
    <div className="ai-chat-panel relative" style={{ width: aiChatWidth }}>
      {/* 拖拽手柄 */}
      <div
        onMouseDown={handleDragStart}
        className={`absolute left-0 top-0 w-1 h-full cursor-col-resize hover:bg-[var(--editor-accent)] transition-colors z-20 ${isDragging ? 'bg-[var(--editor-accent)]' : 'bg-transparent'}`}
      />
      {/* 头部：标题 + 服务商 · 模型 ID（自定义服务简写），紧跟标题左对齐，不推挤右侧按钮 */}
      <div className="flex items-center gap-2 px-4 h-11 border-b border-[var(--editor-border)] shrink-0">
        <Bot size={15} className="text-[var(--editor-accent)] shrink-0" />
        <span className="text-sm font-semibold shrink-0">{t('ai.chatTitle')}</span>
        <div ref={headerMenuRef} className="flex min-w-0 items-center gap-1 text-[0.6875rem] text-[var(--sidebar-text)]">
          <button
            type="button"
            onClick={toggleProviderMenu}
            aria-label={t('ai.switchProvider')}
            title={t('ai.switchProvider')}
            className="flex min-w-0 items-center gap-0.5 rounded px-1 py-0.5 hover:bg-[var(--editor-hover)] hover:text-[var(--editor-text)]"
          >
            <span className="min-w-0 max-w-[92px] truncate">{providerLabel(provider) || aiProvider}</span>
            <ChevronDown
              size={11}
              className={`shrink-0 transition-transform ${providerMenuOpen ? 'rotate-180' : ''}`}
            />
          </button>
          <span className="opacity-40">·</span>
          <button
            type="button"
            onClick={toggleModelMenu}
            aria-label={t('ai.switchModel')}
            title={t('ai.switchModel')}
            className="flex min-w-0 items-center gap-0.5 rounded px-1 py-0.5 hover:bg-[var(--editor-hover)] hover:text-[var(--editor-text)]"
          >
            <span className="min-w-0 max-w-[132px] truncate">{aiModel || provider?.defaultModel || ''}</span>
            <ChevronDown
              size={11}
              className={`shrink-0 transition-transform ${modelMenuOpen ? 'rotate-180' : ''}`}
            />
          </button>

          {providerMenuOpen && (
            <div className="absolute left-3 right-3 top-11 z-50 max-h-64 overflow-y-auto rounded-lg border border-[var(--editor-border)] bg-[var(--editor-surface)] p-1 shadow-xl">
              {loadingProviders && keyedProviders === null ? (
                <div className="px-2 py-1.5 text-[0.6875rem] text-[var(--sidebar-text)]">
                  {t('common.loading')}
                </div>
              ) : keyedProviders && keyedProviders.length > 0 ? (
                keyedProviders.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => switchProvider(item.id)}
                    className="flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-[0.6875rem] text-[var(--editor-text)] hover:bg-[var(--editor-hover)]"
                  >
                    <span className="min-w-0 flex-1 truncate">{providerLabel(item)}</span>
                    {item.id === aiProvider && (
                      <Check size={12} className="shrink-0 text-[var(--editor-accent)]" />
                    )}
                  </button>
                ))
              ) : (
                <div className="px-2 py-1.5 text-[0.6875rem] leading-relaxed text-[var(--sidebar-text)]">
                  {t('ai.noKeyedProviders')}
                </div>
              )}
            </div>
          )}

          {modelMenuOpen && (
            <div className="absolute left-3 right-3 top-11 z-50 max-h-64 overflow-y-auto rounded-lg border border-[var(--editor-border)] bg-[var(--editor-surface)] p-1 shadow-xl">
              {loadingModels && (
                <div className="px-2 py-1 text-[0.625rem] text-[var(--sidebar-text)] opacity-70">
                  {t('common.loading')}
                </div>
              )}
              {modelOptions.map((item) => (
                <button
                  key={item}
                  type="button"
                  onClick={() => chooseModel(item)}
                  className="flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-[0.6875rem] text-[var(--editor-text)] hover:bg-[var(--editor-hover)]"
                >
                  <span className="min-w-0 flex-1 truncate">{item}</span>
                  {item === resolvedModel && (
                    <Check size={12} className="shrink-0 text-[var(--editor-accent)]" />
                  )}
                </button>
              ))}
              {modelOptions.length === 0 && !loadingModels && (
                <div className="px-2 py-1.5 text-[0.6875rem] text-[var(--sidebar-text)]">
                  {t('common.none')}
                </div>
              )}
            </div>
          )}
        </div>
        <div className="flex-1" />
        <button onClick={() => setClearConfirm(true)} className="p-1 rounded hover:bg-[var(--editor-hover)]" title={t('ai.clear')}>
          <Trash2 size={13} />
        </button>
        <button onClick={onClose} className="p-1 rounded hover:bg-[var(--editor-hover)]" title={t('common.close')}>
          <X size={14} />
        </button>
      </div>

      {/* 会话列表：按文档绑定多条会话；无文档时是通用会话 */}
      <div className="flex items-center gap-1.5 px-3 py-1.5 border-b border-[var(--editor-border)] shrink-0">
        <select
          value={activeConversationId}
          onChange={(event) => switchConversation(event.target.value)}
          disabled={!!streamingId}
          aria-label={t('ai.sessionsLabel')}
          className="min-w-0 flex-1 rounded border border-[var(--editor-border)] bg-[var(--editor-surface)] px-1.5 py-1 text-[0.6875rem] text-[var(--sidebar-text)] outline-none disabled:opacity-60"
        >
          {(conversations.length > 0 ? conversations : [{ id: activeConversationId, title: '' }]).map((conversation) => (
            <option key={conversation.id} value={conversation.id}>
              {conversation.title || t('ai.sessionUntitled')}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={newConversation}
          disabled={!!streamingId}
          className="p-1 rounded hover:bg-[var(--editor-hover)] text-[var(--sidebar-text)] hover:text-[var(--editor-text)] disabled:opacity-40"
          title={t('ai.newSession')}
        >
          <Plus size={13} />
        </button>
        <button
          type="button"
          onClick={() => void exportCurrentConversation()}
          className="flex items-center gap-1 p-1 rounded hover:bg-[var(--editor-hover)] text-[var(--sidebar-text)] hover:text-[var(--editor-text)]"
          title={t('ai.exportConversation')}
        >
          {exportState === 'copied' ? <Check size={13} className="text-emerald-500" /> : <Download size={13} />}
          {exportState !== 'idle' && (
            <span className="text-[0.625rem]">
              {exportState === 'copied' ? t('ai.exportCopied') : t('ai.exportFailed')}
            </span>
          )}
        </button>
      </div>

      {/* 消息列表 */}
      <div
        ref={scrollRef}
        onScroll={(event) => {
          const el = event.currentTarget
          stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
        }}
        className="flex-1 overflow-y-auto px-3 py-3 space-y-3"
      >
        {canPropose?.() === false && (
          <div className="rounded border border-[var(--editor-border)] bg-[var(--editor-surface)] px-2.5 py-1.5 text-[0.6875rem] leading-relaxed text-[var(--sidebar-text)]">
            {t('ai.previewReadOnlyHint')}
          </div>
        )}
        {messages.length === 0 && (
          <div className="flex flex-col items-center justify-center h-full text-center text-[var(--sidebar-text)]">
            <Sparkles size={28} className="mb-2 opacity-50" />
            <p className="text-xs">{t('ai.empty')}</p>
          </div>
        )}
        {messages.map((m, i) => {
          const streaming = !!streamingId && i === messages.length - 1
          return (
          <div key={i} className={`flex flex-col ${m.role === 'user' ? 'items-end' : 'items-start'}`}>
            {/* 任务约定与状态：做什么、落在哪、结果如何。 */}
            {m.role === 'assistant' && (m.contract || m.status || m.errorMessage) && (
              <TaskHeader
                contract={m.contract}
                status={m.status}
                streaming={streaming}
                writtenChars={m.writtenChars}
                batch={m.batch}
                routeReason={m.routeReason}
                stepProgress={m.stepProgress}
                t={t}
              />
            )}
            {m.role === 'assistant' &&
              m.batch &&
              m.contract &&
              !streaming &&
              i === messages.length - 1 &&
              (m.status === 'stopped' ||
                m.status === 'error' ||
                m.batch.status === 'stopped' ||
                m.batch.status === 'failed') && (
                <div className="mb-1 flex flex-wrap items-center gap-1.5">
                  {(() => {
                    const remaining = m.batch.units.filter(
                      (unit) =>
                        unit.status !== 'done' && unit.status !== 'awaiting_review',
                    ).length
                    if (remaining === 0) return null
                    return (
                      <button
                        type="button"
                        onClick={() => handleBatchResume(m)}
                        className="rounded border border-[var(--editor-accent)] px-2 py-0.5 text-[0.6875rem] text-[var(--editor-accent)] hover:bg-[var(--editor-accent)]/10"
                      >
                        {m.batch.status === 'failed'
                          ? t('ai.batchRetry')
                          : t('ai.batchContinue', { count: String(remaining) })}
                      </button>
                    )
                  })()}
                </div>
              )}
            {m.role === 'assistant' &&
              !streaming &&
              i === messages.length - 1 &&
              !m.restored &&
              onUndoTask &&
              m.contract?.kind === 'compose' &&
              m.contract.style === 'direct' &&
              ((m.batch?.op === 'compose' &&
                m.batch.units.some((unit) => unit.status === 'done')) ||
                (!m.batch && (m.writtenChars ?? 0) > 0)) && (
                <div className="mb-1 flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      const steps =
                        m.batch?.op === 'compose'
                          ? m.batch.units.filter((unit) => unit.status === 'done').length
                          : 1
                      onUndoTask(steps)
                    }}
                    className="rounded border border-[var(--editor-border)] px-2 py-0.5 text-[0.6875rem] text-[var(--sidebar-text)] hover:bg-[var(--editor-hover)]"
                  >
                    {t('ai.undoTask')}
                  </button>
                </div>
              )}
            {/* 执行轨迹：每一步的思考可折叠，跑完只留结果概要。 */}
            {m.role === 'assistant' && (m.steps?.length ?? 0) > 0 && (
              <AgentTrace
                steps={m.steps ?? []}
                streaming={streaming}
                metrics={m.trace}
                status={m.status}
                t={t}
              />
            )}
            {/* 正文气泡 */}
            {m.role === 'user' && (
              <div className="max-w-[85%] px-3 py-2 rounded-lg text-[0.8125rem] leading-relaxed whitespace-pre-wrap break-words bg-[var(--editor-accent)] text-white rounded-br-sm">
                {m.content}
              </div>
            )}
            {m.role === 'assistant' && m.content && (
              <div className="max-w-[85%] px-3 py-2 rounded-lg text-[0.8125rem] leading-relaxed whitespace-pre-wrap break-words bg-[var(--editor-surface)] border border-[var(--editor-border)] rounded-bl-sm">
                {m.content}
                {streaming && (
                  <span className="inline-block w-2 h-4 ml-0.5 align-middle animate-pulse bg-[var(--editor-accent)]" />
                )}
              </div>
            )}
            {m.role === 'assistant' && m.errorMessage && (
              <div className="mt-1 max-w-[85%] px-3 py-2 rounded-lg text-[0.75rem] leading-relaxed whitespace-pre-wrap break-words bg-red-500/10 text-red-500 border border-red-500/30 rounded-bl-sm">
                {m.errorMessage}
              </div>
            )}
            {m.role === 'assistant' &&
              m.clarify &&
              !streaming &&
              i === messages.length - 1 &&
              m.clarify.options.length > 0 && (
                <div className="mb-1 mt-1 flex max-w-[85%] flex-wrap items-center gap-1.5">
                  {m.clarify.options.map((rawOption, optionIndex) => {
                    const option: ClarifyOption = typeof rawOption === 'string' ? { label: rawOption } : rawOption
                    const hasContract = Boolean(option.kind && option.style && option.target && option.mode)
                    return (
                      <button
                        key={`${option.label}-${optionIndex}`}
                        type="button"
                        onClick={() => {
                          if (hasContract) {
                            handleSend(option.label, undefined, {
                              mode: option.mode!,
                              reason: option.reason ?? option.label,
                              contract: {
                                kind: option.kind!,
                                style: option.style!,
                                target: option.target!,
                                outlineFirst: option.outlineFirst === true,
                              },
                            })
                          } else {
                            handleSend(option.label)
                          }
                        }}
                        className="rounded border border-[var(--editor-accent)] px-2 py-0.5 text-[0.6875rem] text-[var(--editor-accent)] hover:bg-[var(--editor-accent)]/10"
                      >
                        {option.label}
                      </button>
                    )
                  })}
                </div>
              )}
            {m.role === 'assistant' &&
              m.outline &&
              m.status === 'done' &&
              !streaming &&
              i === messages.length - 1 &&
              m.content.trim() !== '' && (
                <div className="mb-1 mt-1 max-w-[85%] space-y-1">
                  <div className="text-[0.625rem] text-[var(--sidebar-text)] opacity-70">
                    {t('ai.outlineHint')}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        const original = [...messages.slice(0, i)]
                          .reverse()
                          .find((entry) => entry.role === 'user')?.content ?? ''
                        void handleSend(
                          'Use the outline above to write the full draft into the document.',
                          { text: m.content, request: original },
                        )
                      }}
                      className="rounded border border-[var(--editor-accent)] px-2 py-0.5 text-[0.6875rem] text-[var(--editor-accent)] hover:bg-[var(--editor-accent)]/10"
                    >
                      {t('ai.outlineWrite')}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const prompt = t('ai.outlineEditPrompt')
                        if (editorRef.current) editorRef.current.textContent = prompt
                        setInput(prompt)
                        editorRef.current?.focus()
                      }}
                      className="rounded border border-[var(--editor-border)] px-2 py-0.5 text-[0.6875rem] text-[var(--sidebar-text)] hover:bg-[var(--editor-hover)]"
                    >
                      {t('ai.outlineEdit')}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        handleSend('Skip the outline and write the full draft directly.')
                      }
                      className="rounded border border-[var(--editor-border)] px-2 py-0.5 text-[0.6875rem] text-[var(--sidebar-text)] hover:bg-[var(--editor-hover)]"
                    >
                      {t('ai.outlineDirect')}
                    </button>
                  </div>
                </div>
              )}
            {/* 每条 AI 回复的操作图标：图标常显，hover 显示文字说明 */}
            {m.role === 'assistant' && m.content.trim() !== '' && !streaming && (
              <div className="mt-1 flex items-center gap-0.5">
                <button
                  onClick={() => handleCopy(m.content)}
                  className="group flex items-center gap-1 px-1.5 py-1 rounded hover:bg-[var(--editor-hover)] text-[var(--sidebar-text)] hover:text-[var(--editor-text)]"
                  title={t('ai.copy')}
                >
                  {copiedIndex === i ? <Check size={12} className="text-emerald-500" /> : <Copy size={12} />}
                  <span className="text-[0.6875rem] hidden group-hover:inline">{copiedIndex === i ? t('ai.copied') : t('ai.copy')}</span>
                </button>
                <button
                  onClick={() => handleInsert(m.content)}
                  className="group flex items-center gap-1 px-1.5 py-1 rounded hover:bg-[var(--editor-hover)] text-[var(--sidebar-text)] hover:text-[var(--editor-text)]"
                  title={t('ai.insertToDoc')}
                >
                  <FileDown size={12} />
                  <span className="text-[0.6875rem] hidden group-hover:inline">{t('ai.insertToDoc')}</span>
                </button>
                <button
                  onClick={() => onNewDoc(m.content)}
                  className="group flex items-center gap-1 px-1.5 py-1 rounded hover:bg-[var(--editor-hover)] text-[var(--sidebar-text)] hover:text-[var(--editor-text)]"
                  title={t('ai.newDoc')}
                >
                  <FilePlus2 size={12} />
                  <span className="text-[0.6875rem] hidden group-hover:inline">{t('ai.newDoc')}</span>
                </button>
              </div>
            )}
          </div>
          )
        })}
      </div>

      {/* 计划悬浮在输入框上方：默认展开，可收折。 */}
      <PlanDock plan={latestPlan} findings={latestFindings} planStatus={latestPlanStatus} t={t} />

      {/* 操作行：技能（闪电）+ 引用文档 */}
      <div className="relative flex items-center gap-3 px-4 py-1.5 border-t border-[var(--editor-border)] shrink-0" ref={skillMenuRef}>
        <button
          onMouseEnter={() => { clearTimeout(skillMenuTimer.current!); setSkillMenuOpen(true) }}
          onMouseLeave={() => { skillMenuTimer.current = setTimeout(() => setSkillMenuOpen(false), 150) }}
          className={`flex items-center gap-1 p-1 rounded hover:bg-[var(--editor-hover)] ${activeSkill ? 'text-[var(--editor-accent)]' : 'text-[var(--sidebar-text)]'}`}
          title={t('ai.skillButton')}
        >
          <Zap size={14} />
        </button>
        {skillMenuOpen && (
          <div
            onMouseEnter={() => { clearTimeout(skillMenuTimer.current!) }}
            onMouseLeave={() => { skillMenuTimer.current = setTimeout(() => setSkillMenuOpen(false), 150) }}
            className="absolute bottom-full left-2 mb-1 w-[300px] max-w-[calc(100%-16px)] max-h-[280px] overflow-y-auto rounded-lg border border-[var(--editor-border)] bg-[var(--editor-surface)] shadow-xl z-10"
          >
            {skills.length === 0 ? (
              <p className="px-3 py-3 text-[0.75rem] text-[var(--sidebar-text)]">{t('ai.skillEmpty')}</p>
            ) : (
              skills.map((s) => (
                <button
                  key={s.id}
                  onClick={() => selectSkill(s)}
                  onMouseEnter={(e) => {
                    const rect = e.currentTarget.getBoundingClientRect()
                    const descEl = e.currentTarget.querySelector('.skill-desc') as HTMLElement
                    if (descEl) {
                      descEl.style.display = 'block'
                      descEl.style.left = `${rect.left - 230}px`
                      descEl.style.top = `${rect.top}px`
                    }
                  }}
                  onMouseLeave={(e) => {
                    const descEl = e.currentTarget.querySelector('.skill-desc') as HTMLElement
                    if (descEl) descEl.style.display = 'none'
                  }}
                  className={`group relative w-full text-left px-3 py-1.5 hover:bg-[var(--editor-hover)] border-b border-[var(--editor-border)] last:border-b-0 ${activeSkill?.id === s.id ? 'bg-[var(--editor-accent)]/5' : ''}`}
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    <SkillIcon skill={s} size={12} className="text-[var(--editor-accent)] shrink-0" />
                    <span className="text-[0.8125rem] font-medium text-[var(--sidebar-text)] shrink-0">{s.name}</span>
                    <span className="text-[0.75rem] text-[var(--editor-text)] truncate">{s.summary}</span>
                  </div>
                  {s.description && (
                    <div className="skill-desc hidden fixed w-[220px] bg-[var(--editor-surface)] border border-[var(--editor-border)] shadow-xl p-3 z-50 rounded-lg">
                      <p className="text-[0.8125rem] text-[var(--editor-text)] leading-relaxed">{s.description}</p>
                    </div>
                  )}
                </button>
              ))
            )}
            <button
              onClick={() => {
                setSkillMenuOpen(false)
                onManageSkills()
              }}
              className="flex items-center gap-1.5 w-full text-left px-3 py-1.5 text-[0.75rem] text-[var(--sidebar-text)] hover:bg-[var(--editor-hover)] border-t border-[var(--editor-border)]"
            >
              <Settings size={12} />
              <span>{t('ai.manageSkills')}</span>
            </button>
          </div>
        )}
        {!fromSelection && (
          // 两种模式：只读（能读能答）与修改（能提议改动）。
          // 这个选择会被记住。
          <div
            className="flex items-center gap-1 rounded-md border border-[var(--editor-border)] p-0.5"
            role="group"
            aria-label={t('ai.modeLabel')}
          >
            {(['ask', 'edit'] as const).map((value) => (
              <button
                key={value}
                type="button"
                onClick={() => updateSettings({ aiAgentMode: value })}
                aria-pressed={aiAgentMode === value}
                title={value === 'ask' ? t('ai.modeAskHint') : t('ai.modeEditHint')}
                className={`rounded px-2 py-0.5 text-[0.6875rem] transition-colors ${
                  aiAgentMode === value
                    ? 'bg-[var(--editor-accent)] text-white'
                    : 'text-[var(--sidebar-text)] hover:bg-[var(--editor-hover)]'
                }`}
              >
                {value === 'ask' ? t('ai.modeAsk') : t('ai.modeEdit')}
              </button>
            ))}
          </div>
        )}
        {!fromSelection && searchAvailable && (
          // 供应商原生联网：按 provider/model 能力出现，开关会被记住。
          <button
            type="button"
            onClick={() => updateSettings({ aiWebSearch: !aiWebSearch })}
            aria-pressed={aiWebSearch}
            title={t('ai.webSearchHint')}
            className={`flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[0.6875rem] transition-colors ${
              aiWebSearch
                ? 'border-[var(--editor-accent)] bg-[var(--editor-accent)] text-white shadow-sm'
                : 'border-[var(--editor-border)] text-[var(--sidebar-text)] hover:bg-[var(--editor-hover)]'
            }`}
          >
            <Globe size={11} />
            {t('ai.webSearch')}
          </button>
        )}
      </div>

      {/* 输入区：contentEditable，skill tag 与文字混排、可光标删除 */}
      <div className="px-3 py-2.5 border-t border-[var(--editor-border)] shrink-0">
        <div
          ref={editorRef}
          contentEditable
          role="textbox"
          aria-multiline="true"
          data-placeholder={t('ai.placeholder')}
          onInput={syncFromDom}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              handleSend()
            }
          }}
          onPaste={(e) => {
            e.preventDefault()
            const text = e.clipboardData.getData('text/plain')
            document.execCommand('insertText', false, text)
            syncFromDom()
          }}
          className="ai-chat-editor w-full px-3 py-2 bg-[var(--editor-surface)] rounded-lg text-[0.8125rem] text-[var(--editor-text)] outline-none resize-none"
        />
        <div className="flex items-center justify-between mt-1.5">
          <span className="text-[0.6875rem] text-[var(--sidebar-text)]">{t('ai.hint')}</span>
          {streamingId ? (
            <button onClick={handleStop} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs text-white bg-red-500/90 hover:bg-red-500">
              <Square size={11} /> {t('ai.stop')}
            </button>
          ) : (
            <button
              onClick={() => handleSend()}
              disabled={!input.trim() && !activeSkill}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs text-white bg-[var(--editor-accent)] hover:opacity-90 disabled:opacity-40"
            >
              <Send size={11} /> {t('ai.send')}
            </button>
          )}
        </div>
      </div>

      {clearConfirm && (
        <div className="absolute inset-0 z-50 flex items-center justify-center bg-black/30 p-4">
          <div className="w-full max-w-[280px] rounded-lg border border-[var(--editor-border)] bg-[var(--editor-surface)] p-3 shadow-xl">
            <div className="text-[0.8125rem] font-medium text-[var(--editor-text)]">
              {t('ai.clearConfirmTitle')}
            </div>
            <p className="mt-1 text-[0.6875rem] leading-relaxed text-[var(--sidebar-text)]">
              {t('ai.clearConfirmMsg')}
            </p>
            <div className="mt-3 flex justify-end gap-1.5">
              <button
                type="button"
                onClick={() => setClearConfirm(false)}
                className="rounded border border-[var(--editor-border)] px-2.5 py-1 text-[0.6875rem] text-[var(--sidebar-text)] hover:bg-[var(--editor-hover)]"
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                onClick={confirmClearConversation}
                className="rounded bg-red-500 px-2.5 py-1 text-[0.6875rem] text-white hover:bg-red-600"
              >
                {t('ai.clear')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

/** 助手消息顶部的任务约定与状态行：做什么、落在哪、现在怎样。 */
function TaskHeader({
  contract,
  status,
  streaming,
  writtenChars,
  batch,
  routeReason,
  stepProgress,
  t,
}: {
  contract?: TaskContract
  status?: ReplyStatus
  streaming: boolean
  writtenChars?: number
  batch?: BatchState
  routeReason?: string
  stepProgress?: { index: number; max: number }
  t: (key: string, values?: Record<string, string>) => string
}) {
  if (!contract && !status && !streaming) return null
  const parts: string[] = []
  if (contract) {
    parts.push(t(kindKey(contract.kind)), t(styleKey(contract)), t(targetKey(contract.target)))
  }
  const statusLabel = streaming
    ? t('ai.statusRunning')
    : status === 'done'
      ? t('ai.traceDone')
      : status === 'stopped'
        ? t('ai.statusStopped')
        : status === 'timeout'
          ? t('ai.statusTimeout')
          : status === 'limited'
            ? t('ai.traceForced')
            : status === 'error'
              ? t('ai.statusError')
              : ''
  const alarm = status === 'error' || status === 'timeout'
  const finished = batch
    ? batch.units.filter(
        (unit) => unit.status === 'done' || unit.status === 'awaiting_review',
      ).length
    : 0
  const currentUnit =
    batch && batch.current >= 0 && batch.current < batch.units.length
      ? batch.units[batch.current]
      : undefined
  const batchLine = batch
    ? [
        `${finished}/${batch.units.length}`,
        statusLabel,
        status === 'stopped' || status === 'error' ? '' : currentUnit?.title ?? '',
        batch.currentChars > 0 && streaming
          ? t('ai.generatedChars', { count: String(batch.currentChars) })
          : '',
      ]
        .filter(Boolean)
        .join(' · ')
    : ''
  return (
    <div className="mb-1 flex max-w-[85%] flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[0.625rem] leading-relaxed text-[var(--sidebar-text)]">
      {parts.length > 0 && <span className="opacity-80">{parts.join(' · ')}</span>}
      {batch ? (
        <span className={alarm ? 'text-red-500' : 'opacity-70'}>{batchLine}</span>
      ) : (
        statusLabel && (
          <span className={alarm ? 'text-red-500' : 'opacity-70'}>{statusLabel}</span>
        )
      )}
      {(writtenChars ?? 0) > 0 && (
        <span className="opacity-70">
          {t('ai.writtenChars', { count: String(writtenChars) })}
        </span>
      )}
      {stepProgress && (
        <span
          className={
            stepProgress.index >= stepProgress.max - 2
              ? 'text-[var(--editor-warning,#c98a2e)]'
              : 'opacity-70'
          }
        >
          {t('ai.stepProgress', {
            index: String(stepProgress.index),
            max: String(stepProgress.max),
          })}
        </span>
      )}
      {routeReason && (
        <span className="opacity-60">
          {t('ai.routeReasonLabel')} {routeReason}
        </span>
      )}
    </div>
  )
}

function kindKey(kind: TaskContract['kind']): string {
  if (kind === 'compose') return 'ai.taskKindCompose'
  if (kind === 'revise') return 'ai.taskKindRevise'
  if (kind === 'research') return 'ai.taskKindResearch'
  if (kind === 'structure') return 'ai.taskKindStructure'
  return 'ai.taskKindAnswer'
}

function styleKey(contract: TaskContract): string {
  if (contract.outlineFirst) return 'ai.taskStyleOutline'
  if (contract.style === 'direct') return 'ai.taskStyleDirect'
  if (contract.style === 'review') return 'ai.taskStyleReview'
  return 'ai.taskStyleReply'
}

function targetKey(target: TaskContract['target']): string {
  if (target === 'end') return 'ai.taskTargetEnd'
  if (target === 'cursor') return 'ai.taskTargetCursor'
  if (target === 'document') return 'ai.taskTargetDocument'
  if (target === 'selection') return 'ai.taskTargetSelection'
  return 'ai.taskTargetChat'
}
