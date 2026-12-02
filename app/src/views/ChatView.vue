<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import { renderMarkdown } from '@/utils/markdown'
import { useAuthStore } from '@/stores/auth'
import BrandLogo from '@/components/BrandLogo.vue'
import {
  api,
  deleteConversation,
  deleteSummary,
  generateSummary,
  getConversation,
  getRecentConversation,
  getSummaries,
  parseAttachment,
  retryChatMessage,
  streamChatTurn,
  type ChatAttachmentPayload,
  type ChatParticipantConfig,
  type StoredConversation,
  type ChatStreamHandlers,
  type SummaryRecord
} from '@/api/client'

const router = useRouter()
const auth = useAuthStore()

interface Model {
  key: string
  providerKey: string
  providerName: string
  model: string
  dot: string
  content: string
  messageId: string | null
  status: 'idle' | 'waiting' | 'streaming' | 'completed' | 'failed' | 'stopped'
  searchStatus: 'idle' | 'searching' | 'done' | 'failed'
  searchSource: '' | 'native' | 'fallback'
  searchMessage: string
  error: string
  inputTokens: number
  outputTokens: number
  cost: number
}

const providerColors: Record<string, string> = {
  openai: '#3d8bfd',
  gemini: '#34a853',
  deepseek: '#2f6bff',
  kimi: '#16a34a',
  anthropic: '#d97757'
}

const providerOrder: Record<string, number> = {
  openai: 1,
  gemini: 2,
  deepseek: 3,
  kimi: 4,
  anthropic: 5
}

interface ChatTurn {
  key: string
  question: string
  attachments: Array<{
    fileName: string
    mimeType: string
    sizeBytes: number
    status: 'ok' | 'failed'
    error?: string | null
    text?: string
    dataUrl?: string
    previewUrl?: string
  }>
  models: Model[]
}

interface PendingAttachment {
  id: string
  file: File
  fileName: string
  mimeType: string
  sizeBytes: number
  status: 'parsing' | 'ready' | 'failed'
  text: string
  dataUrl: string
  error: string
  elapsedSeconds: number
  previewUrl?: string
}

interface ChatSession {
  key: string
  title: string
  conversationId: string | null
  turns: ChatTurn[]
  draft: string
  scrollTop: number
}

const participantTemplates = ref<Model[]>([])
const modelsLoading = ref(true)
const bodyRefs = new Map<string, HTMLElement>()
const chatMain = ref<HTMLElement | null>(null)
const streamControllers = new Map<string, AbortController>()
let turnSequence = 0
let sessionSequence = 0

function createSession(): ChatSession {
  return {
    key: `session-${++sessionSequence}`,
    title: '新会话',
    conversationId: null,
    turns: [],
    draft: '',
    scrollTop: 0
  }
}

const sessions = ref<ChatSession[]>([createSession()])
const activeSessionKey = ref(sessions.value[0]!.key)
const activeSession = computed(
  () => sessions.value.find((session) => session.key === activeSessionKey.value) || sessions.value[0]!
)
const turns = computed(() => activeSession.value.turns)
const SESSION_STORAGE_KEY = 'aitogether-chat-tabs-v1'

interface StoredSessionTab {
  key: string
  title: string
  conversationId: string | null
  draft: string
  scrollTop: number
}

function saveSessionTabs() {
  try {
    const payload = {
      activeSessionKey: activeSessionKey.value,
      sessions: sessions.value.map(
        (session): StoredSessionTab => ({
          key: session.key,
          title: session.title,
          conversationId: session.conversationId,
          draft: session.draft,
          scrollTop: session.scrollTop
        })
      )
    }
    localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(payload))
  } catch {
    // 浏览器禁用本地存储时不影响当前会话使用
  }
}

watch([sessions, activeSessionKey], saveSessionTabs, { deep: true })

function savedModel(
  answer: StoredConversation['turns'][number]['answers'][number],
  turnKey: string
): Model {
  const status =
    answer.status === 'pending' || answer.status === 'streaming'
      ? 'stopped'
      : answer.status
  return {
    key: `${turnKey}:${answer.providerKey}:${answer.modelId}`,
    providerKey: answer.providerKey,
    providerName: answer.providerName,
    model: answer.modelId,
    dot: providerColors[answer.providerKey] || '#64748b',
    content: answer.content || '',
    messageId: answer.id,
    status,
    searchStatus: 'idle',
    searchSource: '',
    searchMessage: '',
    error:
      status === 'stopped' && !answer.error
        ? '上次回答因页面关闭而中断，可重试。'
        : answer.error || '',
    inputTokens: answer.inputTokens,
    outputTokens: answer.outputTokens,
    cost: answer.cost
  }
}

function hydrateSession(
  stored: StoredSessionTab,
  data?: StoredConversation
): ChatSession {
  const restoredTurns: ChatTurn[] = (data?.turns || []).map((turn, index) => {
    const turnKey = turn.turnId || `${stored.key}:turn-${index}`
    return {
      key: turnKey,
      question: turn.question,
      attachments: turn.attachments || [],
      models: [...turn.answers]
        .sort(
          (left, right) =>
            (providerOrder[left.providerKey] || 99) -
              (providerOrder[right.providerKey] || 99) ||
            left.modelId.localeCompare(right.modelId)
        )
        .map((answer) => savedModel(answer, turnKey))
    }
  })
  return {
    key: stored.key,
    title: data?.conversation.title || stored.title || '新会话',
    conversationId: stored.conversationId,
    turns: restoredTurns,
    draft: stored.draft || '',
    scrollTop: stored.scrollTop || 0
  }
}

async function recoverRecentSession() {
  try {
    const recent = await getRecentConversation()
    if (!recent.conversation) return false
    const data = await getConversation(recent.conversation.id)
    const key = `session-${++sessionSequence}`
    const recovered = hydrateSession(
      {
        key,
        title: recent.conversation.title,
        conversationId: recent.conversation.id,
        draft: '',
        scrollTop: 0
      },
      data
    )
    sessions.value = [recovered]
    activeSessionKey.value = key
    nextTick(() => {
      if (chatMain.value) chatMain.value.scrollTop = chatMain.value.scrollHeight
    })
    return true
  } catch {
    return false
  }
}

async function restoreSessionTabs() {
  let saved: {
    activeSessionKey?: string
    sessions?: StoredSessionTab[]
  } | null = null
  try {
    saved = JSON.parse(localStorage.getItem(SESSION_STORAGE_KEY) || 'null')
  } catch {
    saved = null
  }
  if (!saved?.sessions?.length) {
    await recoverRecentSession()
    return
  }

  if (!saved.sessions.some((session) => session.conversationId)) {
    if (await recoverRecentSession()) return
  }

  const restored: ChatSession[] = []
  for (const stored of saved.sessions.slice(0, 20)) {
    if (!stored.conversationId) {
      restored.push(hydrateSession(stored))
      continue
    }
    try {
      const data = await getConversation(stored.conversationId)
      restored.push(hydrateSession(stored, data))
    } catch {
      restored.push(hydrateSession(stored))
    }
  }
  if (!restored.length) return

  sessions.value = restored
  activeSessionKey.value =
    restored.find((session) => session.key === saved.activeSessionKey)?.key ||
    restored[0]!.key
  for (const session of restored) {
    const matched = Number(session.key.match(/(\d+)$/)?.[1] || 0)
    sessionSequence = Math.max(sessionSequence, matched)
  }
  nextTick(() => {
    if (chatMain.value) chatMain.value.scrollTop = activeSession.value.scrollTop
  })
}

function toModel(participant: ChatParticipantConfig): Model {
  return {
    key: `template:${participant.providerKey}:${participant.modelId}`,
    providerKey: participant.providerKey,
    providerName: participant.providerName,
    model: participant.modelId,
    dot: providerColors[participant.providerKey] || '#64748b',
    content: '',
    messageId: null,
    status: 'idle',
    searchStatus: 'idle',
    searchSource: '',
    searchMessage: '',
    error: '',
    inputTokens: 0,
    outputTokens: 0,
    cost: 0
  }
}

function modelForTurn(template: Model, turnKey: string): Model {
  return {
    ...template,
    key: `${turnKey}:${template.providerKey}:${template.model}`,
    content: '',
    messageId: null,
    status: 'waiting',
    searchStatus: 'searching',
    searchSource: 'native',
    searchMessage: '搜索中',
    error: '',
    inputTokens: 0,
    outputTokens: 0,
    cost: 0
  }
}

function sanitizeMarkdown(text: string) {
  return renderMarkdown(text)
}

async function loadModels() {
  modelsLoading.value = true
  try {
    const data = await api.get<{ participants: ChatParticipantConfig[] }>('/chat/config')
    participantTemplates.value = [...data.participants]
      .sort(
        (left, right) =>
          (providerOrder[left.providerKey] || 99) -
            (providerOrder[right.providerKey] || 99) ||
          left.modelId.localeCompare(right.modelId)
      )
      .map(toModel)
  } catch (error) {
    const message =
      (error as { response?: { data?: { message?: string } } })?.response?.data?.message ||
      'AI 模型加载失败，请稍后刷新'
    ElMessage.error(message)
  } finally {
    modelsLoading.value = false
  }
}

onMounted(async () => {
  await loadModels()
  await restoreSessionTabs()
})

const attachmentInput = ref<HTMLInputElement | null>(null)
const pendingAttachments = ref<PendingAttachment[]>([])
const attachmentBusy = computed(() =>
  pendingAttachments.value.some((attachment) => attachment.status === 'parsing')
)

const input = computed({
  get: () => activeSession.value.draft,
  set: (value: string) => {
    activeSession.value.draft = value
  }
})

function sessionBusy(session: ChatSession) {
  return session.turns.some((turn) =>
    turn.models.some(
      (model) => model.status === 'waiting' || model.status === 'streaming'
    )
  )
}

const chatBusy = computed(() => sessionBusy(activeSession.value))

function formatFileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

async function spreadsheetText(file: File) {
  const ExcelJS = (await import('exceljs')).default
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(await file.arrayBuffer())
  const lines: string[] = []
  for (const sheet of workbook.worksheets) {
    lines.push(`## 工作表：${sheet.name}`)
    const maxRows = Math.min(sheet.actualRowCount || sheet.rowCount || 0, 5000)
    for (let rowIndex = 1; rowIndex <= maxRows; rowIndex += 1) {
      const row = sheet.getRow(rowIndex)
      const values = (row.values as unknown[])
        .slice(1)
        .map((value) => String(value ?? '').replace(/\t/g, ' '))
      if (values.some(Boolean)) lines.push(values.join('\t'))
      if (lines.join('\n').length >= 60_000) break
    }
    if (lines.join('\n').length >= 60_000) break
  }
  return lines.join('\n').slice(0, 60_000)
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string) {
  return new Promise<T>((resolve, reject) => {
    const timeout = window.setTimeout(() => reject(new Error(message)), timeoutMs)
    promise.then(
      (value) => {
        window.clearTimeout(timeout)
        resolve(value)
      },
      (error) => {
        window.clearTimeout(timeout)
        reject(error)
      }
    )
  })
}

async function prepareImageDataUrl(file: File) {
  const sourceUrl = URL.createObjectURL(file)
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image()
      element.onload = () => resolve(element)
      element.onerror = () => reject(new Error('图片读取失败，请确认文件没有损坏'))
      element.src = sourceUrl
    })
    const maxEdge = 1800
    const initialScale = Math.min(
      1,
      maxEdge / Math.max(image.naturalWidth || 1, image.naturalHeight || 1)
    )
    let scale = initialScale
    let quality = 0.88
    let dataUrl = ''

    for (let attempt = 0; attempt < 6; attempt += 1) {
      const width = Math.max(1, Math.round((image.naturalWidth || 1) * scale))
      const height = Math.max(1, Math.round((image.naturalHeight || 1) * scale))
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const context = canvas.getContext('2d')
      if (!context) throw new Error('浏览器无法处理这张图片')
      context.fillStyle = '#ffffff'
      context.fillRect(0, 0, width, height)
      context.drawImage(image, 0, 0, width, height)
      dataUrl = canvas.toDataURL('image/jpeg', quality)
      if (dataUrl.length <= 1_800_000) return dataUrl
      if (quality > 0.58) {
        quality -= 0.1
      } else {
        scale *= 0.8
      }
    }
  } finally {
    URL.revokeObjectURL(sourceUrl)
  }
  throw new Error('图片内容过大，压缩后仍无法发送，请缩小截图范围后重试')
}

function bytesToBase64(bytes: Uint8Array) {
  const chunkSize = 32_768
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))
  }
  return btoa(binary)
}

async function imageFileToDataUrl(item: PendingAttachment) {
  const canUseDirectData =
    item.sizeBytes <= 1_200_000 &&
    /^image\/(?:png|jpe?g|webp|gif)$/i.test(item.mimeType)
  if (canUseDirectData) {
    const buffer = await withTimeout(
      item.file.arrayBuffer(),
      10_000,
      '图片读取超时，请重新选择图片'
    )
    return `data:${item.mimeType};base64,${bytesToBase64(new Uint8Array(buffer))}`
  }
  return withTimeout(
    prepareImageDataUrl(item.file),
    20_000,
    '图片压缩超时，请换一张图片或缩小截图范围'
  )
}

async function preparePendingImagesForSend() {
  const images = pendingAttachments.value.filter(
    (attachment) => attachment.mimeType.startsWith('image/') && !attachment.dataUrl
  )
  for (const item of images) {
    item.status = 'parsing'
    item.error = ''
    item.elapsedSeconds = 0
    const timer = window.setInterval(() => {
      if (item.status === 'parsing') item.elapsedSeconds += 1
    }, 1000)
    try {
      item.dataUrl = await imageFileToDataUrl(item)
      if (!item.dataUrl) throw new Error('图片读取失败')
      item.status = 'ready'
    } catch (error) {
      item.status = 'failed'
      item.error = error instanceof Error ? error.message : '图片读取失败'
      throw error
    } finally {
      window.clearInterval(timer)
    }
  }
}

async function parsePendingAttachment(item: PendingAttachment) {
  item.error = ''
  item.elapsedSeconds = 0
  if (item.mimeType.startsWith('image/')) {
    item.text = ''
    item.status = 'ready'
    return
  }
  item.status = 'parsing'
  const timer = window.setInterval(() => {
    if (item.status === 'parsing') item.elapsedSeconds += 1
  }, 1000)
  try {
    if (/\.xlsx$/i.test(item.fileName)) {
      const text = await spreadsheetText(item.file)
      if (!text.trim()) throw new Error('表格中没有可读取的内容')
      item.text = text
    } else {
      const parsed = await parseAttachment(item.file)
      item.text = parsed.text
      item.mimeType = parsed.mimeType || item.mimeType
    }
    item.status = 'ready'
  } catch (error) {
    item.status = 'failed'
    item.error = error instanceof Error ? error.message : '附件解析失败'
  } finally {
    window.clearInterval(timer)
  }
}

async function handleAttachmentSelection(event: Event) {
  const picker = event.target as HTMLInputElement
  const selected = Array.from(picker.files || [])
  picker.value = ''
  if (!selected.length) return

  const availableSlots = Math.max(0, 5 - pendingAttachments.value.length)
  if (selected.length > availableSlots) {
    ElMessage.warning('每次最多上传 5 个附件')
  }
  let totalBytes = pendingAttachments.value.reduce(
    (sum, attachment) => sum + attachment.sizeBytes,
    0
  )
  const accepted: PendingAttachment[] = []
  for (const file of selected.slice(0, availableSlots)) {
    if (file.size > 30 * 1024 * 1024) {
      ElMessage.warning(`${file.name} 超过 30MB，已跳过`)
      continue
    }
    if (totalBytes + file.size > 30 * 1024 * 1024) {
      ElMessage.warning('附件合计不能超过 30MB')
      break
    }
    totalBytes += file.size
    accepted.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      file,
      fileName: file.name,
      mimeType: file.type || 'application/octet-stream',
      sizeBytes: file.size,
      status: 'parsing',
      text: '',
      dataUrl: '',
      error: '',
      elapsedSeconds: 0,
      previewUrl: file.type.startsWith('image/')
        ? URL.createObjectURL(file)
        : undefined
    })
  }
  pendingAttachments.value.push(...accepted)
  await Promise.all(accepted.map(parsePendingAttachment))
}

function chooseAttachments() {
  attachmentInput.value?.click()
}

function removePendingAttachment(id: string) {
  const target = pendingAttachments.value.find((attachment) => attachment.id === id)
  if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl)
  pendingAttachments.value = pendingAttachments.value.filter((attachment) => attachment.id !== id)
}

const secPanel = ref(false)
const summaryVisible = ref(false)
const generating = ref(false)
const elapsed = ref(0)
const summaryController = ref<AbortController | null>(null)
const summaryTabs = ref<Array<SummaryRecord & { pending?: boolean }>>([])
const activeSummaryId = ref<string | null>(null)
const activeSummary = computed(
  () => summaryTabs.value.find((summary) => summary.id === activeSummaryId.value) || null
)
let timer: number | undefined

const expandVisible = ref(false)
const expandModel = ref<Model | null>(null)

function findModelByMessage(messageId: string) {
  for (const session of sessions.value) {
    for (const turn of session.turns) {
      const model = turn.models.find((item) => item.messageId === messageId)
      if (model) return model
    }
  }
  return undefined
}

function findTurnForModel(model: Model) {
  for (const session of sessions.value) {
    const turn = session.turns.find((item) => item.models.includes(model))
    if (turn) return { session, turn }
  }
  return null
}

function setBodyRef(key: string, element: unknown) {
  if (element instanceof HTMLElement) bodyRefs.set(key, element)
  else bodyRefs.delete(key)
}

function scrollIfNearBottom(model: Model) {
  nextTick(() => {
    const element = bodyRefs.get(model.key)
    if (!element) return
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight
    if (distance < 100) element.scrollTop = element.scrollHeight
  })
}

function scrollPageToLatest(force = false) {
  nextTick(() => {
    const element = chatMain.value
    if (!element) return
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight
    if (force || distance < 180) element.scrollTop = element.scrollHeight
  })
}

function wheelDelta(event: WheelEvent, element: HTMLElement) {
  if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) return event.deltaY * 18
  if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) return event.deltaY * element.clientHeight
  return event.deltaY
}

function handleNestedWheel(event: WheelEvent) {
  if (event.ctrlKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return
  const main = chatMain.value
  const target = event.target
  if (!main || !(target instanceof Element)) return

  const card = target.closest<HTMLElement>('.ai-card')
  if (!card) {
    event.preventDefault()
    main.scrollTop += wheelDelta(event, main)
    return
  }

  const body = card.querySelector<HTMLElement>('.ai-body')
  if (!body) return
  event.preventDefault()
  const maxScroll = Math.max(0, body.scrollHeight - body.clientHeight)
  body.scrollTop = Math.min(
    maxScroll,
    Math.max(0, body.scrollTop + wheelDelta(event, body))
  )
}

function createStreamHandlers(session: ChatSession, turn: ChatTurn): ChatStreamHandlers {
  const bufferedText = new Map<string, string>()
  const flushTimers = new Map<string, number>()
  const modelByMessage = new Map<string, Model>()

  const flushModelText = (messageId: string) => {
    const timer = flushTimers.get(messageId)
    if (timer) window.clearTimeout(timer)
    flushTimers.delete(messageId)
    const text = bufferedText.get(messageId)
    if (!text) return
    bufferedText.delete(messageId)
    const model = modelByMessage.get(messageId) || findModelByMessage(messageId)
    if (!model) return
    model.content += text
    model.status = 'streaming'
    scrollIfNearBottom(model)
  }

  const queueModelText = (messageId: string, text: string) => {
    bufferedText.set(messageId, (bufferedText.get(messageId) || '') + text)
    if (flushTimers.has(messageId)) return
    const timer = window.setTimeout(() => {
      flushTimers.delete(messageId)
      flushModelText(messageId)
    }, 100)
    flushTimers.set(messageId, timer)
  }

  return {
    onStart(event) {
      session.conversationId = event.conversationId
      for (const assistant of event.assistants) {
        const model = turn.models.find(
          (item) =>
            item.providerKey === assistant.providerKey &&
            item.model === assistant.modelId
        )
        if (!model) continue
        model.messageId = assistant.messageId
        modelByMessage.set(assistant.messageId, model)
        model.status = 'streaming'
        model.searchStatus = 'searching'
        model.searchSource = 'native'
        model.searchMessage = '搜索中'
      }
    },
    onSearch(event) {
      const matchingModels = turn.models.filter(
        (model) =>
          (!event.providerKey || model.providerKey === event.providerKey) &&
          (!event.modelId || model.model === event.modelId)
      )
      for (const model of matchingModels.length ? matchingModels : turn.models) {
        model.searchStatus =
          event.status === 'searching'
            ? 'searching'
            : event.status === 'failed'
              ? 'failed'
              : 'done'
        model.searchSource = event.source || 'native'
        model.searchMessage =
          model.searchStatus === 'searching'
            ? model.searchSource === 'fallback'
              ? '后备搜索'
              : '搜索中'
            : model.searchStatus === 'failed'
              ? model.searchSource === 'fallback'
                ? '后备失败'
                : '未搜到'
              : model.searchSource === 'fallback'
                ? '后备已补'
                : '已联网'
      }
    },
    onDelta(event) {
      queueModelText(event.messageId, event.text)
    },
    onDone(event) {
      flushModelText(event.messageId)
      const model = findModelByMessage(event.messageId)
      if (!model) return
      model.status = 'completed'
      model.inputTokens = event.inputTokens
      model.outputTokens = event.outputTokens
      model.cost = event.cost
      model.error = ''
      scrollIfNearBottom(model)
    },
    onError(event) {
      flushModelText(event.messageId)
      const model = findModelByMessage(event.messageId)
      if (!model) return
      model.status = event.stopped ? 'stopped' : 'failed'
      model.error = event.message
    },
    onTurnDone() {
      for (const messageId of [...bufferedText.keys()]) flushModelText(messageId)
      streamControllers.delete(session.key)
      if (session.key === activeSessionKey.value) scrollPageToLatest()
    }
  }
}

async function submitQuestion(
  session: ChatSession,
  question: string,
  attachments: ChatAttachmentPayload[],
  previewUrls: Array<string | undefined> = []
) {
  const turnKey = `turn-${++turnSequence}`
  const turn: ChatTurn = {
    key: turnKey,
    question,
    attachments: attachments.map(
      ({ fileName, mimeType, sizeBytes, text, dataUrl, status }, index) => ({
        fileName,
        mimeType,
        sizeBytes,
        text,
        dataUrl,
        status,
        previewUrl: previewUrls[index]
      })
    ),
    models: participantTemplates.value.map((template) => modelForTurn(template, turnKey))
  }
  session.turns.push(turn)
  if (session.title === '新会话') {
    session.title = question.replace(/\s+/g, ' ').slice(0, 24) || '新会话'
  }
  scrollPageToLatest(true)
  const controller = new AbortController()
  streamControllers.set(session.key, controller)
  try {
    await streamChatTurn(
      {
        content: question,
        conversationId: session.conversationId,
        attachments
      },
      createStreamHandlers(session, turn),
      controller.signal
    )
  } catch (error) {
    if (controller.signal.aborted) {
      for (const model of turn.models) {
        if (model.status === 'waiting' || model.status === 'streaming') {
          model.status = 'stopped'
          model.error = '回答已停止'
        }
      }
    } else {
      const message = error instanceof Error ? error.message : '发送失败，请稍后重试'
      for (const model of turn.models) {
        if (model.status === 'waiting' || model.status === 'streaming') {
          model.status = 'failed'
          model.error = message
        }
      }
      ElMessage.error(message)
    }
  } finally {
    if (streamControllers.get(session.key) === controller) {
      streamControllers.delete(session.key)
    }
  }
}

async function send() {
  const text = input.value.trim()
  if (!text && !pendingAttachments.value.length) {
    ElMessage.warning('请输入消息或添加附件')
    return
  }
  if (attachmentBusy.value) {
    ElMessage.warning('附件仍在转换中，请稍候')
    return
  }
  if (pendingAttachments.value.some((attachment) => attachment.status === 'failed')) {
    ElMessage.warning('有附件转换失败，请移除后再发送')
    return
  }
  if (chatBusy.value) {
    ElMessage.warning('当前回答尚未结束，请先等待或点击「停止生成」')
    return
  }
  if (!participantTemplates.value.length) {
    ElMessage.warning('管理员尚未启用可用的 AI 模型')
    return
  }
  if (
    pendingAttachments.value.some(
      (attachment) => attachment.mimeType.startsWith('image/') && !attachment.dataUrl
    )
  ) {
    try {
      await preparePendingImagesForSend()
    } catch (error) {
      ElMessage.error(
        error instanceof Error ? error.message : '图片读取失败，请重新选择图片'
      )
      return
    }
  }
  const session = activeSession.value
  const attachments = pendingAttachments.value.map(
    (attachment): ChatAttachmentPayload => ({
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
      text: attachment.text,
      dataUrl: attachment.dataUrl || undefined,
      status: 'ok'
    })
  )
  const inlineImageChars = attachments.reduce(
    (total, attachment) => total + (attachment.dataUrl?.length || 0),
    0
  )
  if (inlineImageChars > 9_000_000) {
    ElMessage.warning('图片合计仍然过大，请减少图片数量或缩小截图范围后重试')
    return
  }
  const question = text || '请分析我上传的附件。'
  const previewUrls = pendingAttachments.value.map((attachment) => attachment.previewUrl)
  input.value = ''
  pendingAttachments.value = []
  await submitQuestion(session, question, attachments, previewUrls)
}

const editingTurnKey = ref<string | null>(null)
const editQuestionDraft = ref('')

function startEditTurn(turn: ChatTurn) {
  if (chatBusy.value) {
    ElMessage.warning('当前回答尚未结束，请稍后再编辑')
    return
  }
  editingTurnKey.value = turn.key
  editQuestionDraft.value = turn.question
}

function cancelEditTurn() {
  editingTurnKey.value = null
  editQuestionDraft.value = ''
}

async function resubmitEditedTurn(turn: ChatTurn) {
  if (chatBusy.value) {
    ElMessage.warning('当前回答尚未结束，请稍后再重新发送')
    return
  }
  const question = editQuestionDraft.value.trim()
  const reusableAttachments = turn.attachments
    .filter(
      (attachment) =>
        attachment.status === 'ok' && (attachment.text || attachment.dataUrl)
    )
    .map(
      (attachment): ChatAttachmentPayload => ({
        fileName: attachment.fileName,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        text: attachment.text,
        dataUrl: attachment.dataUrl,
        status: 'ok'
      })
    )
  if (!question && !reusableAttachments.length) {
    ElMessage.warning('请输入修改后的内容')
    return
  }
  if (turn.attachments.length && reusableAttachments.length !== turn.attachments.length) {
    ElMessage.warning('原附件内容已不在当前页面中，本次将只重新发送文字')
  }
  const previewUrls = reusableAttachments.map(
    (attachment) =>
      turn.attachments.find((item) => item.fileName === attachment.fileName)?.previewUrl
  )
  editingTurnKey.value = null
  editQuestionDraft.value = ''
  await submitQuestion(
    activeSession.value,
    question || '请分析我上传的附件。',
    reusableAttachments,
    previewUrls
  )
}

async function retryModel(model: Model) {
  if (!model.messageId || chatBusy.value) return
  const located = findTurnForModel(model)
  if (!located) return
  const { session, turn } = located
  if (sessionBusy(session)) return
  model.content = ''
  model.error = ''
  model.status = 'streaming'
  model.inputTokens = 0
  model.outputTokens = 0
  model.cost = 0
  const controller = new AbortController()
  streamControllers.set(session.key, controller)
  try {
    await retryChatMessage(
      model.messageId,
      turn.attachments.map((attachment) => ({
        fileName: attachment.fileName,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        dataUrl: attachment.dataUrl,
        error: attachment.error || undefined,
        status: attachment.status
      })),
      createStreamHandlers(session, turn),
      controller.signal
    )
  } catch (error) {
    if (!controller.signal.aborted) {
      model.status = 'failed'
      model.error = error instanceof Error ? error.message : '重试失败，请稍后重试'
    }
  } finally {
    if (streamControllers.get(session.key) === controller) {
      streamControllers.delete(session.key)
    }
  }
}

function stopGeneration() {
  const session = activeSession.value
  streamControllers.get(session.key)?.abort()
  streamControllers.delete(session.key)
  for (const turn of session.turns) {
    for (const model of turn.models) {
      if (model.status === 'waiting' || model.status === 'streaming') {
        model.status = 'stopped'
        model.error = '回答已停止'
      }
    }
  }
}

function saveScrollPosition() {
  if (chatMain.value) activeSession.value.scrollTop = chatMain.value.scrollTop
}

function switchSession(key: string) {
  if (key === activeSessionKey.value) return
  saveScrollPosition()
  activeSessionKey.value = key
  pendingAttachments.value = []
  bodyRefs.clear()
  nextTick(() => {
    if (chatMain.value) chatMain.value.scrollTop = activeSession.value.scrollTop
  })
}

function closeSession(key: string) {
  const index = sessions.value.findIndex((session) => session.key === key)
  if (index < 0) return
  for (const turn of sessions.value[index]!.turns) {
    for (const attachment of turn.attachments) {
      if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl)
    }
  }
  streamControllers.get(key)?.abort()
  streamControllers.delete(key)
  sessions.value.splice(index, 1)
  if (!sessions.value.length) sessions.value.push(createSession())
  if (key === activeSessionKey.value) {
    const nextIndex = Math.min(index, sessions.value.length - 1)
    activeSessionKey.value = sessions.value[nextIndex]!.key
    pendingAttachments.value = []
    bodyRefs.clear()
    nextTick(() => {
      if (chatMain.value) chatMain.value.scrollTop = activeSession.value.scrollTop
    })
  }
}

async function requestCloseSession(session: ChatSession) {
  if (!session.conversationId) {
    closeSession(session.key)
    return
  }
  try {
    await ElMessageBox.confirm(
      '会话会先移到回收站，30 天内随时可以恢复；超过 30 天才会自动彻底删除。',
      '删除会话',
      {
        confirmButtonText: '移动到回收站',
        cancelButtonText: '取消',
        type: 'warning'
      }
    )
  } catch {
    return
  }
  try {
    await deleteConversation(session.conversationId)
    closeSession(session.key)
    ElMessage.success('会话已移入回收站，可在回收站中恢复')
  } catch (error) {
    ElMessage.error(
      (error as { response?: { data?: { message?: string } } })?.response?.data?.message ||
      '移入回收站失败，会话仍保留'
    )
  }
}

function newConversation() {
  const session = createSession()
  sessions.value.push(session)
  activeSessionKey.value = session.key
  pendingAttachments.value = []
  bodyRefs.clear()
  nextTick(() => {
    if (chatMain.value) chatMain.value.scrollTop = 0
  })
}

async function deleteCurrentConversation() {
  const session = activeSession.value
  if (!session.conversationId) {
    closeSession(session.key)
    return
  }
  try {
    await ElMessageBox.confirm(
      '删除后会话会进入回收站，30 天内可以恢复。',
      '删除当前会话',
      { confirmButtonText: '移入回收站', cancelButtonText: '取消', type: 'warning' }
    )
  } catch {
    return
  }
  try {
    await deleteConversation(session.conversationId)
    closeSession(session.key)
    ElMessage.success('会话已移入回收站')
  } catch (error) {
    ElMessage.error(
      (error as { response?: { data?: { message?: string } } })?.response?.data?.message ||
      '移入回收站失败，会话仍保留'
    )
  }
}

function summaryTime(value: string) {
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(new Date(value))
}

function summaryModelName(summary: SummaryRecord) {
  const names: Record<string, string> = {
    openai: 'ChatGPT',
    gemini: 'Gemini',
    deepseek: 'DeepSeek',
    kimi: 'Kimi',
    anthropic: 'Anthropic'
  }
  return `${names[summary.provider_key] || summary.provider_key} · ${summary.model_id}`
}

async function loadSummaryTabs() {
  const conversationId = activeSession.value.conversationId
  if (!conversationId) {
    summaryTabs.value = []
    activeSummaryId.value = null
    return
  }
  const data = await getSummaries(conversationId)
  summaryTabs.value = data.summaries
  activeSummaryId.value = data.summaries.at(-1)?.id || null
}

async function openSummaryList() {
  secPanel.value = false
  summaryVisible.value = true
  try {
    await loadSummaryTabs()
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '总结列表读取失败')
  }
}

async function startSummary() {
  secPanel.value = false
  if (generating.value) return
  const conversationId = activeSession.value.conversationId
  if (!conversationId) {
    ElMessage.warning('请先发送一条消息，再进行会议总结')
    return
  }
  summaryVisible.value = true
  try {
    await loadSummaryTabs()
  } catch {
    // 读取失败时仍允许尝试生成新版本
  }
  const pendingId = `pending-${Date.now()}`
  const pendingVersion =
    Math.max(0, ...summaryTabs.value.map((summary) => summary.version)) + 1
  summaryTabs.value.push({
    id: pendingId,
    version: pendingVersion,
    provider_key: '',
    model_id: '',
    content_markdown: '',
    tokens_in: 0,
    tokens_out: 0,
    cost_estimated: 0,
    created_at: new Date().toISOString(),
    pending: true
  })
  activeSummaryId.value = pendingId
  generating.value = true
  elapsed.value = 0
  timer = window.setInterval(() => {
    elapsed.value += 1
  }, 1000)
  const controller = new AbortController()
  summaryController.value = controller
  try {
    const data = await generateSummary(conversationId, controller.signal)
    const index = summaryTabs.value.findIndex((summary) => summary.id === pendingId)
    if (index >= 0) summaryTabs.value[index] = data.summary
    activeSummaryId.value = data.summary.id
    ElMessage.success(`第 ${data.summary.version} 次会议总结已生成`)
  } catch (error) {
    summaryTabs.value = summaryTabs.value.filter((summary) => summary.id !== pendingId)
    activeSummaryId.value = summaryTabs.value.at(-1)?.id || null
    if (!controller.signal.aborted) {
      ElMessage.error(error instanceof Error ? error.message : '会议总结生成失败')
    }
  } finally {
    window.clearInterval(timer)
    generating.value = false
    summaryController.value = null
  }
}

function cancelSummaryGeneration() {
  summaryController.value?.abort()
  summaryController.value = null
  window.clearInterval(timer)
  summaryTabs.value = summaryTabs.value.filter((summary) => !summary.pending)
  activeSummaryId.value = summaryTabs.value.at(-1)?.id || null
  generating.value = false
}

function stopSummary() {
  if (generating.value) cancelSummaryGeneration()
  summaryVisible.value = false
}

function beforeSummaryClose(done: () => void) {
  if (generating.value) cancelSummaryGeneration()
  summaryVisible.value = false
  done()
}

function selectSummary(id: string) {
  activeSummaryId.value = id
}

async function removeSummaryTab(summary: SummaryRecord & { pending?: boolean }) {
  if (summary.pending) {
    cancelSummaryGeneration()
    return
  }
  try {
    await ElMessageBox.confirm(
      `删除后「第 ${summary.version} 次」会议总结将永久消失，无法恢复。`,
      '删除这份总结',
      { confirmButtonText: '删除总结', cancelButtonText: '取消', type: 'warning' }
    )
    await deleteSummary(summary.id)
    const index = summaryTabs.value.findIndex((item) => item.id === summary.id)
    summaryTabs.value = summaryTabs.value.filter((item) => item.id !== summary.id)
    if (activeSummaryId.value === summary.id) {
      activeSummaryId.value =
        summaryTabs.value[Math.min(index, summaryTabs.value.length - 1)]?.id || null
    }
    ElMessage.success('这份会议总结已删除')
  } catch {
    // 用户取消或接口失败时保留当前总结
  }
}

function openExpand(model: Model) {
  expandModel.value = model
  expandVisible.value = true
}

async function copyText(text: string, tip: string) {
  try {
    await navigator.clipboard.writeText(text)
    ElMessage.success(tip)
  } catch {
    ElMessage.success(tip)
  }
}

function handleMenu(command: string) {
  if (command === 'settings') router.push('/settings')
  if (command === 'trash') router.push('/trash')
  if (command === 'export') ElMessage.info('导出当前对话（开发中，将支持 Word / PDF / 纯文本）')
  if (command === 'delete') deleteCurrentConversation()
  if (command === 'password') ElMessage.info('修改密码（登录服务部署后可用）')
  if (command === 'logout') {
    auth.logout().then(() => router.push('/login'))
  }
}

function statusText(model: Model) {
  if (model.status === 'waiting') return '等待中'
  if (model.status === 'streaming') return '生成中'
  if (model.status === 'completed') return '已完成'
  if (model.status === 'failed') return '失败'
  if (model.status === 'stopped') return '已停止'
  return '等待提问'
}

function searchStatusText(model: Model) {
  return model.searchMessage || (
    model.searchStatus === 'searching'
      ? '搜索中'
      : model.searchStatus === 'failed'
        ? '未搜到'
        : model.searchStatus === 'done'
          ? '已联网'
          : ''
  )
}

function searchStatusTitle(model: Model) {
  if (model.searchStatus === 'searching') {
    return model.searchSource === 'fallback'
      ? '原生联网未取得结果，正在使用 DeepSeek 后备搜索'
      : '正在使用该 AI 自己的联网搜索'
  }
  if (model.searchStatus === 'failed') {
    return model.searchSource === 'fallback'
      ? 'DeepSeek 后备搜索未取得资料'
      : '该 AI 原生联网未取得有效资料'
  }
  if (model.searchStatus === 'done') {
    return model.searchSource === 'fallback'
      ? '已取得仅提供给该 AI 的 DeepSeek 后备搜索资料'
      : model.searchSource === 'native'
        ? '该 AI 已通过自己的联网能力取得资料'
        : '已完成联网搜索'
  }
  return ''
}
</script>

<template>
  <div class="chat-page">
    <header class="topbar">
      <div class="session-tabs">
        <button
          v-for="session in sessions"
          :key="session.key"
          :class="['session-tab', { active: session.key === activeSessionKey }]"
          @click="switchSession(session.key)"
        >
          <span class="tab-title">{{ session.title }}</span>
          <span
            class="tab-close"
            title="删除会话并移入回收站"
            @click.stop="requestCloseSession(session)"
          >×</span>
        </button>
      </div>
      <button class="new-session-btn" title="新建会话" @click="newConversation">
        +
      </button>
      <span class="spacer" />
      <el-dropdown @command="handleMenu">
        <el-button text>⋯</el-button>
        <template #dropdown>
          <el-dropdown-menu>
            <el-dropdown-item command="settings">⚙ 设置</el-dropdown-item>
            <el-dropdown-item command="trash">🗑 回收站</el-dropdown-item>
            <el-dropdown-item command="export" divided>⇩ 导出当前对话</el-dropdown-item>
            <el-dropdown-item command="delete">✕ 删除当前对话</el-dropdown-item>
            <el-dropdown-item command="password" divided>🔒 修改密码</el-dropdown-item>
            <el-dropdown-item command="logout">↩ 退出登录</el-dropdown-item>
          </el-dropdown-menu>
        </template>
      </el-dropdown>
      <div class="avatar">我</div>
    </header>

    <main
      ref="chatMain"
      class="chat-main"
      @scroll.passive="saveScrollPosition"
      @wheel="handleNestedWheel"
    >
      <div class="conversation">
        <div v-if="modelsLoading" class="chat-empty">正在加载可用的 AI…</div>
        <el-empty
          v-else-if="!participantTemplates.length"
          description="管理员尚未启用可用模型，请前往「设置」完成密钥和模型配置"
        />
        <div v-else-if="!turns.length" class="chat-empty">
          <BrandLogo :size="54" class="welcome-logo" />
          <h2>同时和 {{ participantTemplates.length }} 个 AI 对话</h2>
          <p>发送问题后，每个 AI 会在左侧独立回答，所有回答互不影响。</p>
          <div class="welcome-models">
            <span v-for="model in participantTemplates" :key="model.key">
              <i :style="{ background: model.dot }" />{{ model.providerName }}
            </span>
          </div>
        </div>

        <section v-for="turn in turns" :key="turn.key" class="turn-block">
          <div class="user-row">
            <div class="user-message-col">
              <div v-if="turn.attachments.some((item) => item.previewUrl)" class="user-image-grid">
                <img
                  v-for="attachment in turn.attachments.filter((item) => item.previewUrl)"
                  :key="`${attachment.fileName}-preview`"
                  :src="attachment.previewUrl"
                  :alt="attachment.fileName"
                />
              </div>
              <div v-if="editingTurnKey === turn.key" class="user-edit-panel">
                <el-input
                  v-model="editQuestionDraft"
                  type="textarea"
                  :autosize="{ minRows: 2, maxRows: 7 }"
                  placeholder="修改你的问题"
                  @keydown.ctrl.enter.prevent="resubmitEditedTurn(turn)"
                  @keydown.meta.enter.prevent="resubmitEditedTurn(turn)"
                />
                <div class="user-edit-actions">
                  <el-button size="small" @click="cancelEditTurn">取消</el-button>
                  <el-button
                    type="primary"
                    size="small"
                    :disabled="chatBusy"
                    @click="resubmitEditedTurn(turn)"
                  >
                    保存并重新发送
                  </el-button>
                </div>
              </div>
              <div v-else class="user-bubble">{{ turn.question }}</div>
              <div v-if="turn.attachments.length" class="user-attachments">
                <span v-for="attachment in turn.attachments" :key="attachment.fileName">
                  <i>▧</i>{{ attachment.fileName }}
                  <small>{{ formatFileSize(attachment.sizeBytes) }}</small>
                </span>
              </div>
              <div v-if="editingTurnKey !== turn.key" class="user-bubble-actions">
                <button type="button" @click="copyText(turn.question, '已复制我的问题')">
                  复制
                </button>
                <button
                  type="button"
                  :disabled="chatBusy"
                  title="编辑后自动重新发送给全部 AI"
                  @click="startEditTurn(turn)"
                >
                  编辑
                </button>
              </div>
            </div>
            <div class="user-avatar">我</div>
          </div>

          <div class="ai-row-scroll">
            <div class="ai-row">
              <article
                v-for="m in turn.models"
                :key="m.key"
                class="ai-card"
                :data-model-key="m.key"
              >
                <header class="ai-head">
                  <span class="dot" :style="{ background: m.dot }" />
                  <span class="name">{{ m.providerName }}</span>
                  <span class="model-tag">{{ m.model }}</span>
                  <button class="expand-btn" title="放大查看" @click="openExpand(m)">⛶</button>
                </header>
                <div
                  :ref="(element) => setBodyRef(m.key, element)"
                  class="ai-body md"
                >
                  <div v-if="m.content" v-html="sanitizeMarkdown(m.content)" />
                  <div v-else-if="m.status === 'failed'" class="model-error">
                    <strong>回答失败</strong>
                    <p>{{ m.error }}</p>
                    <el-button size="small" @click="retryModel(m)">重试</el-button>
                  </div>
                  <div v-else-if="m.status === 'stopped'" class="model-error stopped">
                    <strong>回答已停止</strong>
                    <p>可点击重试重新生成。</p>
                    <el-button size="small" @click="retryModel(m)">重试</el-button>
                  </div>
                  <div v-else class="model-placeholder">
                    {{ m.searchStatus === 'searching' ? '正在联网搜索最新信息…' : m.status === 'waiting' ? '已收到问题，等待模型开始回答…' : m.status === 'streaming' ? '正在生成回答…' : '发送消息后，这里会实时显示回答。' }}
                  </div>
                </div>
                <footer class="ai-foot">
                  <span :class="['status-label', m.status]">
                    <span class="status-dot" />{{ statusText(m) }}
                  </span>
                  <span
                    v-if="m.searchStatus !== 'idle'"
                    :class="[
                      'web-status',
                      m.searchStatus,
                      m.searchSource ? `source-${m.searchSource}` : ''
                    ]"
                    :title="searchStatusTitle(m)"
                  >
                    <i class="web-dot" />网 {{ searchStatusText(m) }}
                  </span>
                  <span class="spacer" />
                  <span v-if="m.status === 'completed'">
                    {{ (m.inputTokens + m.outputTokens).toLocaleString() }} tokens
                    <template v-if="m.cost > 0"> · ¥{{ m.cost.toFixed(4) }}</template>
                  </span>
                  <el-button
                    v-if="m.content"
                    link
                    size="small"
                    @click="copyText(m.content, '已复制该回答')"
                  >
                    复制
                  </el-button>
                </footer>
              </article>
            </div>
          </div>
        </section>
      </div>
    </main>

    <footer class="composer">
      <input
        ref="attachmentInput"
        class="attachment-input"
        type="file"
        multiple
        @change="handleAttachmentSelection"
      />
      <div v-if="pendingAttachments.length" class="attachment-strip">
        <span
          v-for="attachment in pendingAttachments"
          :key="attachment.id"
          :class="['attachment-chip', attachment.status]"
        >
          <img
            v-if="attachment.previewUrl"
            class="attachment-thumb"
            :src="attachment.previewUrl"
            :alt="attachment.fileName"
          />
          <b v-else>▧</b>
          <span class="attachment-name">{{ attachment.fileName }}</span>
          <small v-if="attachment.status === 'parsing'">
            {{ attachment.mimeType.startsWith('image/') ? '本地准备中' : '转换中' }}
            {{ attachment.elapsedSeconds }} 秒…
          </small>
          <small v-else-if="attachment.status === 'failed'">{{ attachment.error }}</small>
          <small v-else>{{ formatFileSize(attachment.sizeBytes) }}</small>
          <button title="移除附件" @click="removePendingAttachment(attachment.id)">×</button>
        </span>
      </div>
      <div class="composer-box">
        <el-button circle size="small" title="上传图片或文件" @click="chooseAttachments">＋</el-button>
        <el-input
          v-model="input"
          type="textarea"
          :autosize="{ minRows: 2, maxRows: 8 }"
          placeholder="输入消息，同时发给所有 AI……（Enter 发送，Shift+Enter 换行）"
          @keydown.enter.exact.prevent="send"
        />
        <el-button v-if="chatBusy" danger @click="stopGeneration">停止生成</el-button>
        <el-button v-else type="primary" :disabled="attachmentBusy" @click="send">发送</el-button>
      </div>
    </footer>

    <div class="secretary">
      <button class="sec-avatar" @click="secPanel = !secPanel">👩🏻‍💼</button>
      <div v-if="secPanel" class="sec-panel">
        <div class="sec-head">
          <span class="sec-avatar-sm">👩🏻‍💼</span>
          <div><strong>小秘书</strong><small>会议纪要 · 只在点击时调用</small></div>
        </div>
        <button class="sec-item primary" @click="startSummary">
          <span>✦ 分析总结</span>
          <small>汇总共识 · 标出分歧 · 给下一步问题</small>
        </button>
        <button class="sec-item" @click="openSummaryList">
          <span>▤ 查看已总结</span>
          <small>{{ summaryTabs.length ? `本会话共 ${summaryTabs.length} 次总结` : '本会话还没有总结' }}</small>
        </button>
        <button class="sec-item" @click="router.push('/settings')">
          <span>⚙ 秘书设置</span>
          <small>模型：DeepSeek · deepseek-flash</small>
        </button>
      </div>
    </div>

    <el-dialog
      v-model="summaryVisible"
      title="会议纪要"
      width="min(1080px, 96vw)"
      top="6vh"
      :before-close="beforeSummaryClose"
    >
      <template #header>
        <div class="summary-head">
          <span class="sec-avatar-sm">👩🏻‍💼</span>
          <div>
            <strong>会议纪要</strong>
            <small>{{ generating ? '正在生成新的总结版本' : `本会话共 ${summaryTabs.length} 次总结` }}</small>
          </div>
          <span class="spacer" />
          <el-button size="small" @click="stopSummary">{{ generating ? '停止' : '关闭' }}</el-button>
        </div>
      </template>

      <div class="summary-tabs-bar">
        <button
          v-for="summary in summaryTabs"
          :key="summary.id"
          :class="['summary-tab', { active: activeSummaryId === summary.id }]"
          @click="selectSummary(summary.id)"
        >
          <span>第 {{ summary.version }} 次</span>
          <small>{{ summary.pending ? '生成中' : summaryTime(summary.created_at) }}</small>
          <i
            v-if="!summary.pending"
            class="summary-tab-close"
            title="删除这份总结"
            @click.stop="removeSummaryTab(summary)"
          >×</i>
        </button>
        <button class="summary-new-tab" title="再总结一次" @click="startSummary">＋</button>
      </div>

      <div v-if="activeSummary?.pending" class="progress">
        <span class="sec-avatar-sm">👩🏻‍💼</span>
        <h4>正在生成第 {{ activeSummary.version }} 次总结…</h4>
        <p>{{ elapsed }} 秒 · 正在归纳共识、分歧和下一步问题</p>
      </div>

      <div v-else-if="activeSummary" class="summary-document">
        <p class="summary-meta">
          第 {{ activeSummary.version }} 次总结 · {{ summaryTime(activeSummary.created_at) }}
          · 生成模型：{{ summaryModelName(activeSummary) }}
        </p>
        <div class="minutes md" v-html="sanitizeMarkdown(activeSummary.content_markdown)" />
        <div class="minutes-foot">
          <el-button size="small" @click="copyText(activeSummary.content_markdown, '已复制纪要')">复制纪要</el-button>
          <el-button size="small" @click="startSummary">再总结一次</el-button>
        </div>
      </div>

      <el-empty v-else description="本会话还没有总结，点击“分析总结”生成第一份纪要" />
    </el-dialog>

    <el-dialog v-model="expandVisible" :title="expandModel ? expandModel.providerName : ''" width="min(1180px, 96vw)" top="5vh">
      <template #header>
        <div class="expand-head">
          <strong>{{ expandModel?.providerName }}</strong>
          <span class="model-tag">{{ expandModel?.model }}</span>
          <span class="spacer" />
          <el-button size="small" @click="copyText(expandModel?.content || '', '已复制全文')">复制全文</el-button>
        </div>
      </template>
      <div class="md expand-body" v-html="sanitizeMarkdown(expandModel?.content || '')" />
    </el-dialog>
  </div>
</template>

<style scoped lang="scss">
.chat-page {
  height: 100vh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.topbar {
  height: 36px;
  display: flex;
  align-items: flex-end;
  gap: 6px;
  padding: 3px 8px 0;
  background: #e8ecf2;
  border-bottom: 1px solid var(--border);
}

.topbar > .el-dropdown,
.topbar > .avatar {
  margin-bottom: 4px;
}

.session-tabs {
  display: flex;
  align-items: flex-end;
  gap: 3px;
  min-width: 0;
  max-width: min(780px, 70vw);
  height: 32px;
  overflow-x: auto;
  scrollbar-width: none;
}

.session-tabs::-webkit-scrollbar {
  display: none;
}

.session-tab {
  position: relative;
  flex: 0 1 190px;
  min-width: 126px;
  max-width: 240px;
  height: 28px;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 0 5px 0 10px;
  border: 1px solid transparent;
  border-bottom: none;
  border-radius: 8px 8px 0 0;
  background: #f5f6f8;
  color: var(--text-2);
  cursor: pointer;
  font: inherit;
}

.session-tab:hover {
  background: #fafbfc;
}

.session-tab.active {
  background: #fff;
  color: var(--text-1);
  border-color: var(--border);
}

.tab-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11.5px;
  text-align: left;
}

.tab-close {
  width: 16px;
  height: 16px;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  opacity: 0;
  font-size: 13px;
  line-height: 1;
  transition: opacity 0.12s ease, background 0.12s ease;
}

.session-tab:hover .tab-close {
  opacity: 1;
}

.tab-close:hover {
  background: #dfe3e9;
  color: #b33b3b;
}

.new-session-btn {
  width: 26px;
  height: 26px;
  flex: none;
  margin-bottom: 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: #26364e;
  font: 400 22px/1 "Segoe UI", sans-serif;
  cursor: pointer;
}

.new-session-btn:hover {
  background: rgba(255, 255, 255, 0.72);
  color: var(--primary);
}

.new-session-btn:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 1px;
}

.spacer {
  flex: 1;
}

.avatar {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  background: var(--primary);
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  font-weight: 600;
}

.chat-main {
  flex: 1;
  overflow-y: auto;
  padding: 22px 0 10px;
  overscroll-behavior: contain;
}

.conversation {
  width: 100%;
  margin: 0;
}

.chat-empty {
  min-height: 52vh;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  color: var(--text-2);
}

.chat-empty h2 {
  margin: 14px 0 6px;
  font-size: 20px;
  color: var(--text-1);
}

.chat-empty p {
  margin: 0;
  color: var(--text-3);
  font-size: 13px;
}

.welcome-logo {
  filter: drop-shadow(0 10px 18px rgba(47, 107, 255, 0.2));
}

.welcome-models {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  justify-content: center;
  margin-top: 18px;
}

.welcome-models span {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: #fff;
  color: var(--text-2);
  font-size: 12px;
}

.welcome-models i {
  width: 7px;
  height: 7px;
  border-radius: 50%;
}

.turn-block {
  margin-bottom: 28px;
}

.user-row {
  display: flex;
  justify-content: flex-end;
  align-items: flex-start;
  gap: 9px;
  margin-bottom: 12px;
  padding-right: 8px;
}

.user-message-col {
  max-width: 78%;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
}

.user-bubble {
  max-width: min(760px, 100%);
  background: #e7f7e9;
  color: #243b2b;
  border: 1px solid #d2ecd6;
  border-radius: 16px 4px 16px 16px;
  padding: 11px 15px;
  font-size: 13px;
  line-height: 1.65;
  white-space: pre-wrap;
  box-shadow: 0 2px 8px rgba(45, 91, 58, 0.05);
}

.user-edit-panel {
  width: min(760px, 100%);
  padding: 8px;
  border: 1px solid #bcdcc3;
  border-radius: 12px;
  background: #f7fcf8;
}

.user-edit-panel :deep(.el-textarea__inner) {
  min-height: 64px !important;
  border-color: #b9d8c0;
  border-radius: 8px;
  background: #fff;
  font: 13px/1.65 var(--font);
  box-shadow: none;
  resize: vertical;
}

.user-edit-actions {
  display: flex;
  justify-content: flex-end;
  gap: 6px;
  margin-top: 7px;
}

.user-bubble-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: -2px;
}

.user-bubble-actions button {
  padding: 0;
  border: none;
  background: transparent;
  color: #7d8ba0;
  font: 11px/1.4 var(--font);
  cursor: pointer;
}

.user-bubble-actions button:hover {
  color: var(--primary);
}

.user-bubble-actions button:disabled {
  color: #b7bec9;
  cursor: not-allowed;
}

.user-image-grid {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 7px;
  max-width: min(720px, 100%);
}

.user-image-grid img {
  display: block;
  max-width: min(320px, 70vw);
  max-height: 260px;
  border-radius: 12px;
  object-fit: contain;
  background: #fff;
  border: 1px solid #d5e7da;
}

.user-attachments {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 6px;
}

.user-attachments span {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 300px;
  padding: 4px 8px;
  border: 1px solid #d5e7da;
  border-radius: 8px;
  background: #f4fbf5;
  color: #345440;
  font-size: 11.5px;
}

.user-attachments i {
  font-style: normal;
}

.user-attachments small {
  color: #779080;
  font-size: 10.5px;
}

.user-avatar {
  width: 30px;
  height: 30px;
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 6px;
  background: #55b685;
  color: #fff;
  font-size: 12px;
  font-weight: 600;
}

.ai-row-scroll {
  width: 95%;
  overflow-x: auto;
  overscroll-behavior-x: contain;
  padding-bottom: 10px;
}

.ai-row {
  display: grid;
  grid-template-columns: repeat(5, minmax(230px, 1fr));
  gap: 14px;
  min-width: 1180px;
}

.ai-card {
  width: auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: #fff;
  border: 1px solid var(--border);
  border-radius: var(--radius-l);
  overflow: hidden;
  height: clamp(420px, calc(100vh - 230px), 720px);
  min-height: 420px;
  contain: layout paint;
}

.ai-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 14px 10px;
  border-bottom: 1px solid var(--border);
}

.dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  flex: none;
}

.name {
  font-weight: 600;
  font-size: 13px;
}

.model-tag {
  margin-left: auto;
  font-family: monospace;
  font-size: 10.5px;
  color: var(--text-3);
  background: #f8fafd;
  border: 1px solid var(--border);
  padding: 1px 6px;
  border-radius: 999px;
}

.expand-btn {
  border: 1px solid var(--border);
  background: #fff;
  color: var(--text-2);
  border-radius: 4px;
  width: 24px;
  height: 24px;
  cursor: pointer;
}

.ai-body {
  flex: 1;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
  padding: 12px 14px;
  font-family: var(--font);
  font-size: 12.8px;
  line-height: 1.7;
}

.ai-foot {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-top: 1px solid var(--border);
  color: var(--text-3);
  font-size: 11.5px;
}

.status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--success);
  display: inline-block;
  margin-right: 4px;
}

.status-label {
  display: inline-flex;
  align-items: center;
}

.status-label.waiting .status-dot,
.status-label.idle .status-dot {
  background: #a8b1bf;
}

.status-label.streaming .status-dot {
  background: #d39a22;
  box-shadow: 0 0 0 3px rgba(211, 154, 34, 0.12);
}

.status-label.failed .status-dot {
  background: #d64545;
}

.status-label.stopped .status-dot {
  background: #8a94a6;
}

.web-status {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 0;
  font-size: 10.5px;
  white-space: nowrap;
}

.web-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: #c4cad3;
}

.web-status.searching .web-dot {
  background: #d8a022;
}

.web-status.done .web-dot {
  background: #28a65b;
}

.web-status.failed .web-dot {
  background: #d14a4a;
}

.web-status.source-fallback {
  color: #2f6bff;
}

.web-status.source-fallback.searching .web-dot,
.web-status.source-fallback.done .web-dot {
  background: #2f6bff;
}

.model-placeholder {
  min-height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  text-align: center;
  color: var(--text-3);
  font-size: 12px;
  padding: 24px 16px;
  box-sizing: border-box;
}

.model-error {
  margin: 10px 0;
  padding: 12px;
  border: 1px solid #f2c7c7;
  background: #fff7f7;
  border-radius: 8px;
  color: #8d2f2f;
}

.model-error.stopped {
  border-color: #d8dee9;
  background: #f8fafc;
  color: #5b6575;
}

.model-error strong {
  font-size: 13px;
}

.model-error p {
  margin: 6px 0 10px;
  line-height: 1.5;
  font-size: 12px;
}

.composer {
  padding: 8px 0 16px;
  background: var(--bg);
}

.attachment-input {
  display: none;
}

.attachment-strip {
  width: 94%;
  margin: 0 auto 8px;
  display: flex;
  flex-wrap: wrap;
  gap: 7px;
}

.attachment-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: min(420px, 44vw);
  height: 30px;
  padding: 0 6px 0 9px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: #fff;
  color: var(--text-2);
  font-size: 11.5px;
}

.attachment-chip.failed {
  border-color: #efcaca;
  background: #fff8f8;
}

.attachment-chip.parsing {
  border-color: #ead7a7;
  background: #fffbf1;
}

.attachment-chip b {
  color: var(--primary);
  font-weight: 500;
}

.attachment-thumb {
  width: 22px;
  height: 22px;
  flex: none;
  border-radius: 5px;
  object-fit: cover;
}

.attachment-name {
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.attachment-chip small {
  color: var(--text-3);
  font-size: 10px;
  white-space: nowrap;
}

.attachment-chip button {
  width: 18px;
  height: 18px;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: var(--text-3);
  cursor: pointer;
}

.attachment-chip button:hover {
  background: #e8ebef;
  color: #b13d3d;
}

.chips {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}

.chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 10px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: #fff;
  color: var(--text-2);
  font-size: 12px;
  cursor: pointer;
}

.chip.on {
  border-color: var(--primary);
  background: #eaf1ff;
  color: var(--primary-dark);
}

.composer-box {
  width: 95%;
  margin: 0;
  display: flex;
  align-items: center;
  gap: 10px;
  background: #fff;
  border: 1px solid var(--border);
  border-radius: var(--radius-l);
  padding: 8px 10px;
}

.composer-box :deep(.el-textarea__inner) {
  min-height: 52px !important;
  padding-top: 10px;
  padding-bottom: 10px;
  line-height: 1.6;
  resize: none;
}

.secretary {
  position: fixed;
  right: 22px;
  bottom: 132px;
  z-index: 50;
}

.sec-avatar {
  width: 52px;
  height: 52px;
  border-radius: 50%;
  border: 1px solid var(--border);
  background: #fff;
  box-shadow: 0 6px 24px rgba(24, 39, 66, 0.12);
  font-size: 26px;
  cursor: pointer;
}

.sec-panel {
  position: absolute;
  right: 0;
  bottom: 64px;
  width: 300px;
  background: #fff;
  border: 1px solid var(--border);
  border-radius: var(--radius-l);
  box-shadow: 0 18px 60px rgba(16, 30, 56, 0.18);
  padding: 8px;
}

.sec-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 8px 10px;
  border-bottom: 1px solid var(--border);
  margin-bottom: 6px;
}

.sec-avatar-sm {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  background: #e8efff;
  font-size: 15px;
}

.sec-head strong {
  display: block;
  font-size: 13.5px;
}

.sec-head small {
  color: var(--text-3);
  font-size: 11px;
}

.sec-item {
  display: flex;
  width: 100%;
  flex-direction: column;
  align-items: flex-start;
  padding: 9px 10px;
  border: none;
  background: none;
  border-radius: 6px;
  text-align: left;
  cursor: pointer;
}

.sec-item:hover {
  background: #f8fafd;
}

.sec-item span {
  font-weight: 600;
  font-size: 13px;
}

.sec-item small {
  color: var(--text-3);
  font-size: 11.5px;
}

.sec-item.primary {
  background: #eaf1ff;
}

.sec-item.primary span {
  color: var(--primary-dark);
}

.summary-head,
.expand-head {
  display: flex;
  align-items: center;
  gap: 10px;
}

.summary-tabs-bar {
  display: flex;
  align-items: flex-end;
  gap: 4px;
  min-height: 45px;
  margin: -4px -4px 14px;
  padding: 0 4px;
  border-bottom: 1px solid var(--border);
  overflow-x: auto;
  scrollbar-width: none;
}

.summary-tabs-bar::-webkit-scrollbar {
  display: none;
}

.summary-tab {
  position: relative;
  min-width: 112px;
  height: 38px;
  padding: 4px 25px 4px 12px;
  border: 1px solid transparent;
  border-bottom: none;
  border-radius: 9px 9px 0 0;
  background: #f2f4f7;
  color: var(--text-2);
  text-align: left;
  cursor: pointer;
}

.summary-tab.active {
  background: #fff;
  border-color: var(--border);
  color: var(--text-1);
}

.summary-tab span {
  display: block;
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.2;
}

.summary-tab small {
  display: block;
  color: var(--text-3);
  font-size: 10px;
  line-height: 1.25;
}

.summary-tab-close {
  position: absolute;
  right: 5px;
  top: 10px;
  width: 17px;
  height: 17px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  opacity: 0;
  font-style: normal;
  font-size: 14px;
  line-height: 1;
}

.summary-tab:hover .summary-tab-close {
  opacity: 1;
}

.summary-tab-close:hover {
  background: #e2e6ec;
  color: #b13d3d;
}

.summary-new-tab {
  width: 30px;
  height: 30px;
  flex: none;
  margin-bottom: 4px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--text-2);
  font-size: 21px;
  line-height: 1;
  cursor: pointer;
}

.summary-new-tab:hover {
  background: #eef1f5;
  color: var(--primary);
}

.summary-document {
  max-height: 66vh;
  overflow-y: auto;
  padding: 2px 14px 12px;
}

.summary-meta {
  margin: 0 0 12px;
  color: var(--text-3);
  font-size: 11.5px;
}

.summary-head strong,
.expand-head strong {
  font-size: 14px;
}

.summary-head small {
  display: block;
  color: var(--text-3);
  font-size: 11.5px;
}

.progress {
  text-align: center;
  padding: 40px 0;
}

.progress h4 {
  margin: 12px 0 4px;
}

.muted {
  color: var(--text-3);
}

.quote {
  background: #f4f7fe;
  border-left: 4px solid var(--primary);
  border-radius: 6px;
  padding: 12px 14px;
  color: #33415c;
  font-size: 13px;
  margin: 12px 0 18px;
}

.minutes h2 {
  font-size: 20px;
  margin: 4px 0;
}

.minutes h3 {
  font-size: 14.5px;
  margin: 18px 0 8px;
}

.minutes li {
  margin: 6px 0;
}

.tag {
  display: inline-block;
  font-size: 10.5px;
  color: var(--success);
  background: #e8f7ee;
  border-radius: 999px;
  padding: 1px 7px;
  margin-left: 6px;
}

.minutes-foot {
  margin-top: 16px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
}

.expand-body {
  font-size: 14.5px;
  line-height: 1.9;
  color: #2b3442;
}

.expand-body h1 {
  font-size: 27px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--border);
}

.expand-body h2 {
  font-size: 22px;
}

:deep(.md h1) {
  font-size: 17px;
  font-weight: 600;
  margin: 8px 0 6px;
  line-height: 1.45;
}

:deep(.md h2) {
  font-size: 15.5px;
  font-weight: 600;
  margin: 12px 0 6px;
  line-height: 1.5;
}

:deep(.md h3) {
  font-size: 14px;
  font-weight: 600;
  line-height: 1.55;
}

:deep(.md),
:deep(.md p),
:deep(.md li),
:deep(.md blockquote),
:deep(.md th),
:deep(.md td) {
  font-family: var(--font);
}

:deep(.md strong) {
  font-weight: 600;
}

:deep(.md pre) {
  margin: 10px 0;
  padding: 10px 12px;
  background: #f6f8fd;
  border: 1px solid var(--border);
  border-radius: 6px;
  overflow-x: auto;
  overscroll-behavior-inline: contain;
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.55;
  color: #2b3442;
}

:deep(.md pre code) {
  background: none;
  padding: 0;
  border: none;
  color: inherit;
  font-family: inherit;
  font-size: inherit;
  line-height: inherit;
}

:deep(.md code) {
  font-family: var(--font-mono);
  font-size: 0.92em;
  background: #eef1f6;
  color: #1f2633;
  padding: 1px 5px;
  border-radius: 4px;
}

:deep(.md ul),
:deep(.md ol) {
  padding-left: 20px;
  margin: 6px 0;
}

:deep(.md blockquote) {
  margin: 10px 0;
  padding: 8px 12px;
  border-left: 3px solid #a9c0f5;
  background: #f6f8fd;
  color: #46536b;
}

:deep(.md table) {
  border-collapse: collapse;
  width: 100%;
  font-size: 12px;
}

:deep(.md .md-table-wrap) {
  width: 100%;
  margin: 10px 0;
  overflow-x: auto;
  overscroll-behavior-inline: contain;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: #fff;
}

:deep(.md .md-table-wrap:focus-visible) {
  outline: 2px solid rgba(85, 182, 133, 0.4);
  outline-offset: 2px;
}

:deep(.md .md-table) {
  min-width: 100%;
  margin: 0;
}

:deep(.md th),
:deep(.md td) {
  border: 1px solid var(--border);
  padding: 5px 7px;
}

:deep(.md th) {
  background: #f7f9fb;
  font-weight: 600;
  white-space: nowrap;
}

:deep(.md .katex-display) {
  margin: 10px 0;
  overflow-x: auto;
  overflow-y: hidden;
}

:deep(.md .math-plain) {
  font-family: var(--font);
  color: var(--text);
}

@media (max-width: 900px) {
  .ai-row {
    grid-template-columns: 1fr;
    min-width: 0;
  }

  .user-bubble {
    max-width: 84%;
  }

  .ai-card {
    width: 100%;
    height: 420px;
    min-height: 320px;
    max-height: 420px;
  }
}
</style>
