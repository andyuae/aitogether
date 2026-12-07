import axios from 'axios'

export const http = axios.create({
  baseURL: import.meta.env.VITE_API_BASE_URL || '',
  timeout: 15000
})

let token: string | null = null

export function setAuthToken(value: string | null) {
  token = value
  if (value) {
    http.defaults.headers.common.Authorization = `Bearer ${value}`
  } else {
    delete http.defaults.headers.common.Authorization
  }
}

export function getAuthToken() {
  return token
}

export const api = {
  get: <T>(url: string): Promise<T> => http.get(url).then((r) => r.data as T),
  post: <T>(url: string, data?: unknown): Promise<T> =>
    http.post(url, data).then((r) => r.data as T),
  delete: <T>(url: string): Promise<T> => http.delete(url).then((r) => r.data as T)
}

export interface ChatParticipantConfig {
  providerKey: string
  providerName: string
  modelId: string
  inputPrice: number
  outputPrice: number
}

export interface StoredConversationAnswer {
  id: string
  providerKey: string
  providerName: string
  modelId: string
  content: string
  status: 'pending' | 'streaming' | 'completed' | 'failed' | 'stopped'
  error: string | null
  inputTokens: number
  outputTokens: number
  cost: number
  createdAt: string
}

export interface StoredConversation {
  conversation: {
    id: string
    title: string
    createdAt: string
    updatedAt: string
    lastMessageAt: string | null
  }
  turns: Array<{
    turnId: string
    question: string
    createdAt: string
    attachments: Array<{
      fileName: string
      mimeType: string
      sizeBytes: number
      status: 'ok' | 'failed'
      error: string | null
    }>
    answers: StoredConversationAnswer[]
  }>
}

export function getConversation(conversationId: string) {
  return api.get<StoredConversation>(`/chat/conversations/${conversationId}`)
}

export interface TrashConversation {
  id: string
  title: string
  deleted_at: string
  purge_after: string
}

export function deleteConversation(conversationId: string) {
  return api.delete<{ ok: boolean }>(`/chat/conversations/${conversationId}`)
}

export function getRecentConversation() {
  return api.get<{
    conversation: {
      id: string
      title: string
      updated_at: string
      last_message_at: string | null
    } | null
  }>('/chat/recent-conversation')
}

export function getTrash() {
  return api.get<{ conversations: TrashConversation[] }>('/chat/trash')
}

export function restoreConversation(conversationId: string) {
  return api.post<{ ok: boolean }>(`/chat/trash/${conversationId}/restore`)
}

export function purgeConversation(conversationId: string) {
  return api.delete<{ ok: boolean }>(`/chat/trash/${conversationId}`)
}

export function emptyTrash() {
  return api.delete<{ deleted: number }>('/chat/trash')
}

export interface SummaryRecord {
  id: string
  version: number
  provider_key: string
  model_id: string
  content_markdown: string
  tokens_in: number
  tokens_out: number
  cost_estimated: number
  created_at: string
}

export function getSummaries(conversationId: string) {
  return api.get<{ summaries: SummaryRecord[] }>(
    `/chat/conversations/${conversationId}/summaries`
  )
}

export async function generateSummary(conversationId: string, signal?: AbortSignal) {
  const baseUrl = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '')
  const response = await fetch(`${baseUrl}/chat/summaries`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${getAuthToken() || ''}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ conversationId }),
    signal
  })
  const data = await response.json().catch(() => null)
  if (!response.ok) {
    throw new Error(data?.message || `总结生成失败（HTTP ${response.status}）`)
  }
  return data as { summary: SummaryRecord }
}

export function deleteSummary(summaryId: string) {
  return api.delete<{ ok: boolean }>(`/chat/summaries/${summaryId}`)
}

export interface ChatAttachmentPayload {
  fileName: string
  mimeType: string
  sizeBytes: number
  text?: string
  dataUrl?: string
  status: 'ok' | 'failed'
  error?: string
}

export async function parseAttachment(file: File) {
  const baseUrl = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '')
  const form = new FormData()
  form.append('file', file)
  let response: Response
  try {
    response = await fetch(`${baseUrl}/chat/attachments/parse`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${getAuthToken() || ''}`
      },
      body: form,
      signal: AbortSignal.timeout(125_000)
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      throw new Error('附件转换超时，请压缩图片或换一张图片后重试')
    }
    throw new Error('附件转换网络异常，请稍后重试')
  }
  const data = await response.json().catch(() => null)
  if (!response.ok) {
    throw new Error(data?.message || `附件解析失败（HTTP ${response.status}）`)
  }
  return data as {
    fileName: string
    mimeType: string
    sizeBytes: number
    method: 'text' | 'ocr' | 'vision'
    pages: number
    text: string
  }
}

export interface ChatStreamHandlers {
  onStart?: (event: {
    conversationId: string
    turnId: string
    assistants: Array<{
      messageId: string
      providerKey: string
      providerName: string
      modelId: string
    }>
  }) => void
  onSearch?: (event: {
    status: 'searching' | 'done' | 'failed'
    source?: 'native' | 'fallback'
    count?: number
    message?: string
    providerKey?: string
    modelId?: string
  }) => void
  onDelta?: (event: {
    messageId: string
    providerKey: string
    modelId: string
    text: string
  }) => void
  onDone?: (event: {
    messageId: string
    providerKey: string
    modelId: string
    inputTokens: number
    outputTokens: number
    cost: number
  }) => void
  onError?: (event: {
    messageId: string
    providerKey: string
    modelId: string
    message: string
    stopped: boolean
  }) => void
  onTurnDone?: () => void
}

async function streamSse(
  endpoint: string,
  payload: unknown,
  handlers: ChatStreamHandlers,
  signal?: AbortSignal
) {
  const baseUrl = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '')
  const response = await fetch(`${baseUrl}${endpoint}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${getAuthToken() || ''}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload),
    signal
  })
  if (!response.ok) {
    const data = await response.json().catch(() => null)
    throw new Error(data?.message || `请求失败（HTTP ${response.status}）`)
  }
  if (!response.body) throw new Error('服务端没有返回回答内容')

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  async function handleBlock(block: string) {
    const eventName =
      block
        .split(/\r?\n/)
        .find((line) => line.startsWith('event:'))
        ?.slice(6)
        .trim() || 'message'
    const raw = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n')
    if (!raw) return
    const data = JSON.parse(raw)
    if (eventName === 'start') handlers.onStart?.(data)
    if (eventName === 'search') handlers.onSearch?.(data)
    if (eventName === 'delta') handlers.onDelta?.(data)
    if (eventName === 'done') handlers.onDone?.(data)
    if (eventName === 'error') handlers.onError?.(data)
    if (eventName === 'turn_done') handlers.onTurnDone?.()
  }

  while (true) {
    const { value, done } = await reader.read()
    buffer += decoder.decode(value || new Uint8Array(), { stream: !done })
    let match = buffer.match(/\r?\n\r?\n/)
    while (match && match.index !== undefined) {
      const block = buffer.slice(0, match.index)
      buffer = buffer.slice(match.index + match[0].length)
      if (block.trim()) await handleBlock(block)
      match = buffer.match(/\r?\n\r?\n/)
    }
    if (done) break
  }
  if (buffer.trim()) await handleBlock(buffer)
}

export function streamChatTurn(
  payload: {
    content: string
    conversationId: string | null
    attachments?: ChatAttachmentPayload[]
  },
  handlers: ChatStreamHandlers,
  signal?: AbortSignal
) {
  return streamSse('/chat/stream', payload, handlers, signal)
}

export function retryChatMessage(
  messageId: string,
  attachments: ChatAttachmentPayload[] = [],
  handlers: ChatStreamHandlers,
  signal?: AbortSignal
) {
  return streamSse('/chat/retry', { messageId, attachments }, handlers, signal)
}
