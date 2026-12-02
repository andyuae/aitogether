<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import dayjs from 'dayjs'
import { api } from '@/api/client'
import BrandLogo from '@/components/BrandLogo.vue'
import { useAuthStore } from '@/stores/auth'

const router = useRouter()
const auth = useAuthStore()

type Tab = 'keys' | 'secretary' | 'usage' | 'users'
const activeTab = ref<Tab>('keys')

interface Provider {
  key: string
  name: string
  dot: string
  baseUrl: string
  models: string[]
  selectedModels: string[]
  configured: boolean
  enabled: boolean
  status: 'idle' | 'testing' | 'ok' | 'fail'
  supportsHeat: boolean
  modelOptions: Record<string, { heat: HeatLevel; temperature: number }>
}

type HeatLevel = 'default' | 'low' | 'high' | 'max'

const heatOptions: Array<{ value: HeatLevel; label: string }> = [
  { value: 'default', label: '默认' },
  { value: 'low', label: '低' },
  { value: 'high', label: '高' },
  { value: 'max', label: '最高' }
]

const providers = reactive<Provider[]>([
  { key: 'openai', name: 'ChatGPT', dot: '#3d8bfd', baseUrl: 'https://api.openai.com/v1', models: ['gpt-6.1-terra'], selectedModels: ['gpt-6.1-terra'], configured: true, enabled: true, status: 'idle', supportsHeat: false, modelOptions: {} },
  { key: 'gemini', name: 'Gemini', dot: '#34a853', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', models: ['gemini-3.8-flash'], selectedModels: ['gemini-3.8-flash'], configured: true, enabled: true, status: 'idle', supportsHeat: false, modelOptions: {} },
  { key: 'deepseek', name: 'DeepSeek', dot: '#2f6bff', baseUrl: 'https://api.deepseek.com/v1', models: ['deepseek-flash'], selectedModels: ['deepseek-flash'], configured: true, enabled: true, status: 'idle', supportsHeat: true, modelOptions: {} },
  { key: 'kimi', name: 'Kimi', dot: '#16a34a', baseUrl: 'https://api.moonshot.cn/v1', models: ['kimi-k3'], selectedModels: ['kimi-k3'], configured: true, enabled: true, status: 'idle', supportsHeat: false, modelOptions: {} },
  { key: 'anthropic', name: 'Anthropic', dot: '#d97757', baseUrl: 'https://api.anthropic.com/v1', models: ['claude-opus-5-5'], selectedModels: ['claude-opus-5-5'], configured: true, enabled: true, status: 'idle', supportsHeat: false, modelOptions: {} }
])

const keyInput = reactive<Record<string, string>>({})
const testingAll = ref(false)

async function saveKey(p: Provider) {
  const apiKey = (keyInput[p.key] || '').trim()
  if (!apiKey) {
    ElMessage.warning('请输入新密钥')
    return
  }
  try {
    await api.post(`/providers/${p.key}/key`, { apiKey })
    p.configured = true
    keyInput[p.key] = ''
    ElMessage.success(`${p.name} 密钥已加密保存`)
  } catch (error) {
    const message =
      (error as { response?: { data?: { message?: string } } })?.response?.data?.message ||
      '保存失败'
    ElMessage.error(message)
  }
}

async function testKey(p: Provider) {
  p.status = 'testing'
  try {
    const res = await api.post<{ count: number }>(`/providers/${p.key}/test`)
    p.status = 'ok'
    ElMessage.success(`${p.name} 连接成功，检测到 ${res.count} 个模型`)
  } catch (error) {
    p.status = 'fail'
    const message =
      (error as { response?: { data?: { message?: string } } })?.response?.data?.message ||
      `${p.name} 连接失败`
    ElMessage.error(message)
  }
}

async function testAll() {
  if (testingAll.value) return
  testingAll.value = true
  let ok = 0
  let fail = 0
  for (const p of providers) {
    if (!p.configured) {
      p.status = 'idle'
      continue
    }
    p.status = 'testing'
    try {
      await api.post<{ count: number }>(`/providers/${p.key}/test`)
      p.status = 'ok'
      ok += 1
    } catch {
      p.status = 'fail'
      fail += 1
    }
  }
  testingAll.value = false
  ElMessage.success(`测试完成：${ok} 家连通，${fail} 家失败`)
}

async function fetchModels(p: Provider) {
  try {
    const res = await api.post<{ models: string[] }>(`/providers/${p.key}/models`)
    p.models = res.models
    p.selectedModels = [...res.models]
    for (const modelId of p.models) {
      if (!p.modelOptions[modelId]) {
        p.modelOptions[modelId] = { heat: 'default', temperature: 0.7 }
      }
    }
    ElMessage.success(`${p.name} 已拉取 ${res.models.length} 个模型`)
  } catch (error) {
    const message =
      (error as { response?: { data?: { message?: string } } })?.response?.data?.message ||
      '拉取模型失败'
    ElMessage.error(message)
  }
}

function getModelOption(p: Provider, modelId: string) {
  return p.modelOptions[modelId] || { heat: 'default' as HeatLevel, temperature: 0.7 }
}

function ensureModelOption(p: Provider, modelId: string) {
  if (!p.modelOptions[modelId]) {
    p.modelOptions[modelId] = { heat: 'default', temperature: 0.7 }
  }
  return p.modelOptions[modelId]!
}

async function saveModelHeat(p: Provider, modelId: string, heat: HeatLevel) {
  ensureModelOption(p, modelId).heat = heat
  try {
    await api.post(`/providers/${p.key}/model-options`, { modelId, heat })
    ElMessage.success(`${modelId} 思考强度已保存`)
  } catch (error) {
    ElMessage.error(apiErrorMessage(error, '思考强度保存失败'))
  }
}

function updateModelTemperature(p: Provider, modelId: string, value: number) {
  ensureModelOption(p, modelId).temperature = Number(value)
}

const temperatureSaveTimers = new Map<string, number>()

function saveModelTemperature(p: Provider, modelId: string) {
  const key = `${p.key}:${modelId}`
  const existing = temperatureSaveTimers.get(key)
  if (existing) window.clearTimeout(existing)
  const timer = window.setTimeout(() => {
    temperatureSaveTimers.delete(key)
    void persistModelTemperature(p, modelId)
  }, 350)
  temperatureSaveTimers.set(key, timer)
}

async function persistModelTemperature(p: Provider, modelId: string) {
  const temperature = ensureModelOption(p, modelId).temperature
  try {
    await api.post(`/providers/${p.key}/model-options`, {
      modelId,
      temperature
    })
    ElMessage.success(`${modelId} 温度已保存`)
  } catch (error) {
    ElMessage.error(apiErrorMessage(error, '温度保存失败'))
  }
}

async function autoSave(p: Provider) {
  try {
    await api.post(`/providers/${p.key}/settings`, {
      enabled: p.enabled,
      baseUrl: p.baseUrl,
      models: p.selectedModels
    })
    ElMessage.success(`${p.name} 设置已自动保存`)
  } catch (error) {
    const message =
      (error as { response?: { data?: { message?: string } } })?.response?.data?.message ||
      '自动保存失败'
    ElMessage.error(message)
  }
}

async function loadProviders() {
  try {
    const data = await api.get<{
      providers: Array<{
        key: string
        name: string
        baseUrl: string
        configured: boolean
        enabled: boolean
        models: string[]
        selectedModels: string[]
        supportsHeat: boolean
        modelOptions: Record<string, { heat: HeatLevel; temperature: number }>
      }>
    }>('/providers')
    for (const remote of data.providers) {
      const local = providers.find((p) => p.key === remote.key)
      if (!local) continue
      local.baseUrl = remote.baseUrl
      local.configured = remote.configured
      local.enabled = remote.enabled
      if (remote.models.length) local.models = remote.models
      local.selectedModels = remote.selectedModels
      local.supportsHeat = remote.supportsHeat
      local.modelOptions = remote.modelOptions || {}
      for (const modelId of local.models) {
        if (!local.modelOptions[modelId]) {
          local.modelOptions[modelId] = { heat: 'default', temperature: 0.7 }
        }
      }
    }
  } catch {
    ElMessage.error('加载 AI 配置失败，请确认已登录超级管理员')
  }
}

onMounted(() => {
  void loadProviders()
  if (!auth.user) {
    void auth.fetchMe().catch(() => {
      ElMessage.error('登录信息已失效，请重新登录')
    })
  }
})

interface SummaryProvider {
  key: string
  name: string
  configured: boolean
  enabled: boolean
  models: Array<{ modelId: string; enabled: boolean }>
}

const summaryProviders = ref<SummaryProvider[]>([])
const summaryProviderKey = ref('')
const summaryModelId = ref('')
const summaryLoading = ref(false)
const summarySaving = ref(false)
const summaryModels = computed(
  () =>
    summaryProviders.value.find((provider) => provider.key === summaryProviderKey.value)
      ?.models || []
)

function selectDefaultSummaryModel() {
  const provider = summaryProviders.value.find(
    (item) => item.key === summaryProviderKey.value
  )
  if (!provider) {
    summaryModelId.value = ''
    return
  }
  if (!provider.models.some((model) => model.modelId === summaryModelId.value && model.enabled)) {
    summaryModelId.value =
      provider.models.find((model) => model.enabled)?.modelId || ''
  }
}

async function loadSummarySettings() {
  summaryLoading.value = true
  try {
    const data = await api.get<{
      providers: SummaryProvider[]
      current: { providerKey: string; modelId: string } | null
    }>('/admin/summary-settings')
    summaryProviders.value = data.providers
    if (data.current) {
      summaryProviderKey.value = data.current.providerKey
      summaryModelId.value = data.current.modelId
    }
    const currentProvider = summaryProviders.value.find(
      (provider) => provider.key === summaryProviderKey.value
    )
    if (
      !currentProvider ||
      !currentProvider.models.some(
        (model) => model.modelId === summaryModelId.value && model.enabled
      )
    ) {
      const fallback = summaryProviders.value.find(
        (provider) =>
          provider.configured &&
          provider.enabled &&
          provider.models.some((model) => model.enabled)
      )
      summaryProviderKey.value = fallback?.key || summaryProviders.value[0]?.key || ''
      summaryModelId.value = ''
    }
    selectDefaultSummaryModel()
  } catch (error) {
    ElMessage.error(apiErrorMessage(error, '小秘书设置加载失败'))
  } finally {
    summaryLoading.value = false
  }
}

async function saveSummarySettings() {
  if (!summaryProviderKey.value || !summaryModelId.value) {
    ElMessage.warning('请选择服务商和模型')
    return
  }
  summarySaving.value = true
  try {
    await api.post('/admin/summary-settings', {
      providerKey: summaryProviderKey.value,
      modelId: summaryModelId.value
    })
    ElMessage.success('小秘书总结模型已保存')
  } catch (error) {
    ElMessage.error(apiErrorMessage(error, '小秘书设置保存失败'))
  } finally {
    summarySaving.value = false
  }
}

interface UsageDay {
  date: string
  tokensIn: number
  tokensOut: number
  tokens: number
  cost: number
  calls: number
}

interface UsageModel {
  providerKey: string
  providerName: string
  modelId: string
  inputPrice: number | null
  outputPrice: number | null
  pricingConfigured: boolean
  days: UsageDay[]
  tokensIn: number
  tokensOut: number
  tokens: number
  cost: number
  calls: number
}

interface UsageTableRow {
  name: string
  days: UsageDay[]
  isTotal?: boolean
}

interface PriceModel {
  providerKey: string
  providerName: string
  modelId: string
  modelName: string
  enabled: boolean
  inputPrice: number
  outputPrice: number
}

const month = ref(dayjs().format('YYYY-MM'))
const monthOptions = Array.from({ length: 12 }, (_, index) =>
  dayjs().subtract(index, 'month').format('YYYY-MM')
)
const daysInMonth = computed(() => dayjs(`${month.value}-01`).daysInMonth())
const usageModels = ref<UsageModel[]>([])
const usageLoading = ref(false)
const pricingMissingModels = ref(0)
const usageTotals = ref({
  tokensIn: 0,
  tokensOut: 0,
  tokens: 0,
  cost: 0,
  calls: 0
})

function emptyUsageDay(date: string): UsageDay {
  return { date, tokensIn: 0, tokensOut: 0, tokens: 0, cost: 0, calls: 0 }
}

function alignedDays(model: UsageModel) {
  const byDate = new Map(model.days.map((day) => [day.date, day]))
  return Array.from({ length: daysInMonth.value }, (_, index) => {
    const date = dayjs(`${month.value}-01`).add(index, 'day').format('YYYY-MM-DD')
    return byDate.get(date) || emptyUsageDay(date)
  })
}

const totalDailyUsage = computed(() =>
  Array.from({ length: daysInMonth.value }, (_, index) => {
    const date = dayjs(`${month.value}-01`).add(index, 'day').format('YYYY-MM-DD')
    return usageModels.value.reduce(
      (total, model) => {
        const day = model.days.find((item) => item.date === date)
        if (!day) return total
        return {
          date,
          tokensIn: total.tokensIn + day.tokensIn,
          tokensOut: total.tokensOut + day.tokensOut,
          tokens: total.tokens + day.tokens,
          cost: total.cost + day.cost,
          calls: total.calls + day.calls
        }
      },
      emptyUsageDay(date)
    )
  })
)

const usageTableRows = computed<UsageTableRow[]>(() => {
  if (!usageModels.value.length) return []
  return [
    ...usageModels.value.map((model) => ({
      name: `${model.providerName} · ${model.modelId}`,
      days: alignedDays(model)
    })),
    { name: '总计（全部 AI）', days: totalDailyUsage.value, isTotal: true }
  ]
})

const monthTotalTokens = computed(() => usageTotals.value.tokens)
const monthTotalCost = computed(() => usageTotals.value.cost)
const participatedModelCount = computed(() => usageModels.value.length)

async function loadUsage() {
  usageLoading.value = true
  try {
    const data = await api.get<{
      models: UsageModel[]
      totals: typeof usageTotals.value
      pricingMissingModels: number
    }>(`/admin/usage?month=${encodeURIComponent(month.value)}`)
    usageModels.value = data.models.map((model) => ({
      ...model,
      tokensIn: Number(model.tokensIn || 0),
      tokensOut: Number(model.tokensOut || 0),
      tokens: Number(model.tokens || 0),
      cost: Number(model.cost || 0),
      calls: Number(model.calls || 0),
      days: model.days.map((day) => ({
        ...day,
        tokensIn: Number(day.tokensIn || 0),
        tokensOut: Number(day.tokensOut || 0),
        tokens: Number(day.tokens || 0),
        cost: Number(day.cost || 0),
        calls: Number(day.calls || 0)
      }))
    }))
    usageTotals.value = {
      tokensIn: Number(data.totals?.tokensIn || 0),
      tokensOut: Number(data.totals?.tokensOut || 0),
      tokens: Number(data.totals?.tokens || 0),
      cost: Number(data.totals?.cost || 0),
      calls: Number(data.totals?.calls || 0)
    }
    pricingMissingModels.value = Number(data.pricingMissingModels || 0)
  } catch (error) {
    const message =
      (error as { response?: { data?: { message?: string } } })?.response?.data?.message ||
      '真实用量加载失败'
    ElMessage.error(message)
  } finally {
    usageLoading.value = false
  }
}

const priceVisible = ref(false)
const priceLoading = ref(false)
const priceSaving = ref(false)
const priceModels = ref<PriceModel[]>([])

async function openPriceSettings() {
  priceVisible.value = true
  priceLoading.value = true
  try {
    const data = await api.get<{
      models: Array<Omit<PriceModel, 'inputPrice' | 'outputPrice'> & {
        inputPrice: number | null
        outputPrice: number | null
      }>
    }>('/admin/usage/pricing')
    priceModels.value = data.models.map((model) => ({
      ...model,
      inputPrice: Number(model.inputPrice ?? 0),
      outputPrice: Number(model.outputPrice ?? 0)
    }))
  } catch {
    ElMessage.error('模型价格加载失败')
  } finally {
    priceLoading.value = false
  }
}

async function savePrices() {
  priceSaving.value = true
  try {
    await api.post('/admin/usage/pricing', {
      prices: priceModels.value.map((model) => ({
        providerKey: model.providerKey,
        modelId: model.modelId,
        inputPrice: Number(model.inputPrice),
        outputPrice: Number(model.outputPrice)
      }))
    })
    ElMessage.success('模型单价已保存，用量费用已按新单价重新计算')
    priceVisible.value = false
    await loadUsage()
  } catch (error) {
    const message =
      (error as { response?: { data?: { message?: string } } })?.response?.data?.message ||
      '价格设置保存失败'
    ElMessage.error(message)
  } finally {
    priceSaving.value = false
  }
}

watch([activeTab, month], ([tab]) => {
  if (tab === 'secretary') void loadSummarySettings()
  if (tab === 'usage') void loadUsage()
  if (tab === 'users') void loadUsers()
})

function rowTotal(days: UsageDay[]) {
  return days.reduce((sum, d) => sum + d.tokens, 0)
}

function rowTotalCost(days: UsageDay[]) {
  return days.reduce((sum, d) => sum + d.cost, 0)
}

function usageRowClassName({ row }: { row: UsageTableRow }) {
  return row.isTotal ? 'usage-total-row' : ''
}

interface AppUser {
  id: string
  username: string
  role: 'super_admin' | 'user'
  status: 'active' | 'disabled'
  createdAt: string
  lastLoginAt: string | null
}

function apiErrorMessage(error: unknown, fallback: string) {
  return (
    (error as { response?: { data?: { message?: string } } })?.response?.data?.message ||
    fallback
  )
}

const users = ref<AppUser[]>([])
const usersLoading = ref(false)
const userSaving = ref(false)
const userStatusSavingId = ref('')
const addVisible = ref(false)
const addForm = reactive({ username: '', password: '', confirmPassword: '' })
const editVisible = ref(false)
const editTarget = ref<AppUser | null>(null)
const editForm = reactive({ username: '', password: '', confirmPassword: '' })

async function loadUsers() {
  usersLoading.value = true
  try {
    const data = await api.get<{ users: AppUser[] }>('/admin/users')
    users.value = data.users
  } catch (error) {
    ElMessage.error(apiErrorMessage(error, '用户列表加载失败'))
  } finally {
    usersLoading.value = false
  }
}

function openAddUser() {
  addForm.username = ''
  addForm.password = ''
  addForm.confirmPassword = ''
  addVisible.value = true
}

function validateUserForm(username: string, password: string, confirmPassword: string) {
  const normalized = username.trim()
  if (!normalized) return '请输入用户名'
  if (normalized.length > 50) return '用户名不能超过 50 个字符'
  if (!/^[\p{L}\p{N}_-]+$/u.test(normalized)) {
    return '用户名只能包含中文、英文、数字、下划线和短横线'
  }
  if (password.length < 8) return '密码最短 8 位'
  if (password.length > 128) return '密码不能超过 128 位'
  if (password !== confirmPassword) return '两次输入的密码不一致'
  return ''
}

async function submitAddUser() {
  const message = validateUserForm(
    addForm.username,
    addForm.password,
    addForm.confirmPassword
  )
  if (message) {
    ElMessage.warning(message)
    return
  }
  userSaving.value = true
  try {
    await api.post('/admin/users', {
      username: addForm.username.trim(),
      password: addForm.password
    })
    addForm.username = ''
    addForm.password = ''
    addForm.confirmPassword = ''
    addVisible.value = false
    await loadUsers()
    ElMessage.success('用户已创建')
  } catch (error) {
    ElMessage.error(apiErrorMessage(error, '新增用户失败'))
  } finally {
    userSaving.value = false
  }
}

function openEditUser(user: AppUser) {
  editTarget.value = user
  editForm.username = user.username
  editForm.password = ''
  editForm.confirmPassword = ''
  editVisible.value = true
}

async function submitEditUser() {
  if (!editTarget.value) return
  const normalizedUsername = editForm.username.trim()
  const target = editTarget.value
  if (!normalizedUsername) {
    ElMessage.warning('请输入用户名')
    return
  }
  if (target.role === 'user' && !/^[\p{L}\p{N}_-]+$/u.test(normalizedUsername)) {
    ElMessage.warning('用户名只能包含中文、英文、数字、下划线和短横线')
    return
  }
  if (editForm.password) {
    const message = validateUserForm(
      normalizedUsername,
      editForm.password,
      editForm.confirmPassword
    )
    if (message) {
      ElMessage.warning(message)
      return
    }
  } else if (target.role === 'super_admin') {
    ElMessage.warning('请输入新的超级管理员密码')
    return
  }

  userSaving.value = true
  try {
    const data = await api.post<{ passwordChanged: boolean }>(
      `/admin/users/${target.id}/update`,
      {
        username: target.role === 'super_admin' ? target.username : normalizedUsername,
        password: editForm.password || undefined
      }
    )
    editVisible.value = false
    await loadUsers()
    ElMessage.success(data.passwordChanged ? '密码已修改' : '用户信息已保存')
  } catch (error) {
    ElMessage.error(apiErrorMessage(error, '保存用户失败'))
  } finally {
    userSaving.value = false
  }
}

async function toggleUser(user: AppUser, enabled: boolean) {
  if (user.role === 'super_admin') {
    ElMessage.warning('超级管理员账号不能停用')
    return
  }
  userStatusSavingId.value = user.id
  try {
    const data = await api.post<{ status: AppUser['status'] }>(
      `/admin/users/${user.id}/status`,
      { enabled }
    )
    user.status = data.status
    ElMessage.success(enabled ? '账号已启用' : '账号已停用，旧登录会话已撤销')
  } catch (error) {
    ElMessage.error(apiErrorMessage(error, '修改账号状态失败'))
  } finally {
    userStatusSavingId.value = ''
  }
}

async function removeUser(user: AppUser) {
  if (user.role === 'super_admin') {
    ElMessage.warning('超级管理员账号不能删除')
    return
  }
  try {
    await ElMessageBox.confirm(
      `删除后账号「${user.username}」及其对话、附件将永久删除，不可恢复。`,
      '删除用户',
      {
        confirmButtonText: '永久删除',
        cancelButtonText: '取消',
        type: 'warning'
      }
    )
    await api.delete(`/admin/users/${user.id}`)
    users.value = users.value.filter((item) => item.id !== user.id)
    ElMessage.success('用户已删除')
  } catch (error) {
    if (error === 'cancel' || error === 'close') return
    ElMessage.error(apiErrorMessage(error, '删除用户失败'))
  }
}

function formatUserTime(value: string | null) {
  return value ? dayjs(value).format('YYYY-MM-DD HH:mm') : '—'
}

function isCurrentUser(user: AppUser) {
  return auth.user?.id === user.id
}

function userEmail(user: AppUser) {
  return user.username.includes('@') ? user.username : '—'
}

const tabs: Array<{ key: Tab; label: string }> = [
  { key: 'keys', label: '🔑 AI 服务密钥配置' },
  { key: 'secretary', label: '👩🏻‍💼 小秘书设置' },
  { key: 'usage', label: '📊 用量统计' },
  { key: 'users', label: '👥 用户管理' }
]
</script>

<template>
  <div class="page">
    <header class="topbar">
      <el-button text @click="router.push('/')">← 返回聊天</el-button>
      <BrandLogo :size="25" class="topbar-logo" />
      <span class="title">设置</span>
      <span class="muted">仅超级管理员可见</span>
    </header>

    <div class="layout">
      <aside class="nav">
        <button
          v-for="t in tabs"
          :key="t.key"
          :class="{ active: activeTab === t.key }"
          @click="activeTab = t.key"
        >
          {{ t.label }}
        </button>
      </aside>

      <main class="content">
        <section v-if="activeTab === 'keys'">
          <div class="panel head-panel">
            <div class="head">
              <h3>AI 服务密钥配置</h3>
              <el-button type="primary" :loading="testingAll" @click="testAll">
                {{ testingAll ? '测试中……' : '一键测试全部' }}
              </el-button>
            </div>
            <p class="muted">
              密钥加密保存在服务器数据库，网页只显示「已配置」，不会回显内容；接口地址可改为中转地址。
            </p>
          </div>

          <div v-for="p in providers" :key="p.key" class="panel provider">
            <div class="head">
              <el-switch v-model="p.enabled" size="small" @change="autoSave(p)" />
              <span class="dot" :style="{ background: p.dot }" />
              <h3>{{ p.name }}</h3>
              <el-tag v-if="p.configured" type="success" size="small">已配置</el-tag>
              <el-tag v-else type="info" size="small">未配置</el-tag>
              <span class="models-label">模型</span>
              <el-checkbox-group
                v-model="p.selectedModels"
                class="model-config-group"
                @change="autoSave(p)"
              >
                <div
                  v-for="m in p.models"
                  :key="m"
                  :class="['model-config-item', { selected: p.selectedModels.includes(m) }]"
                >
                  <el-checkbox :value="m">
                    <span class="conn-dot" :class="p.status" />{{ m }}
                  </el-checkbox>
                  <div v-if="p.selectedModels.includes(m)" class="model-parameter">
                    <template v-if="p.supportsHeat">
                      <span class="parameter-label">热度</span>
                      <el-select
                        :model-value="getModelOption(p, m).heat"
                        size="small"
                        class="heat-select"
                        @change="saveModelHeat(p, m, $event as HeatLevel)"
                      >
                        <el-option
                          v-for="heat in heatOptions"
                          :key="heat.value"
                          :label="heat.label"
                          :value="heat.value"
                        />
                      </el-select>
                    </template>
                    <template v-else>
                      <span class="parameter-label">温度</span>
                      <el-slider
                        :model-value="getModelOption(p, m).temperature"
                        :min="0"
                        :max="2"
                        :step="0.1"
                        :show-tooltip="false"
                        class="temperature-slider"
                        @input="updateModelTemperature(p, m, $event as number)"
                        @change="saveModelTemperature(p, m)"
                      />
                      <b class="temperature-value">
                        {{ getModelOption(p, m).temperature.toFixed(1) }}
                      </b>
                    </template>
                  </div>
                </div>
              </el-checkbox-group>
              <span class="spacer" />
            </div>

            <div class="row">
              <el-input v-model="keyInput[p.key]" type="password" placeholder="输入新密钥可更换（保存后不会回显）" />
              <el-button type="primary" size="small" @click="saveKey(p)">保存密钥</el-button>
              <el-button size="small" @click="testKey(p)">测试连接</el-button>
            </div>

            <div class="test-status" :class="p.status">
              <template v-if="p.status === 'testing'">
                ◌ 正在测试 {{ p.name }} · {{ p.selectedModels[0] || p.models[0] || '模型' }} ……
              </template>
              <template v-else-if="p.status === 'ok'">
                ✓ 连通成功（模型 {{ p.selectedModels.join('、') || p.models[0] || '—' }}）
              </template>
              <template v-else-if="p.status === 'fail'">
                ✕ 连接失败，可点「测试连接」重试
              </template>
              <template v-else>未测试</template>
            </div>

            <div class="row">
              <el-input v-model="p.baseUrl" placeholder="接口地址" />
              <el-button size="small" @click="autoSave(p)">保存地址</el-button>
              <el-button size="small" @click="fetchModels(p)">拉取模型列表</el-button>
            </div>
          </div>
        </section>

        <section v-else-if="activeTab === 'secretary'" class="panel">
          <h3>👩🏻‍💼 小秘书设置</h3>
          <p class="muted">
            选择用于生成会议纪要的「总结模型」。只有点击「分析总结」时才调用一次，平时零费用。
          </p>
          <div v-loading="summaryLoading" class="summary-config">
            <label>
              <span>服务商</span>
              <el-select
                v-model="summaryProviderKey"
                placeholder="选择服务商"
                @change="selectDefaultSummaryModel"
              >
                <el-option
                  v-for="provider in summaryProviders"
                  :key="provider.key"
                  :label="provider.name"
                  :value="provider.key"
                  :disabled="!provider.configured || !provider.enabled"
                >
                  <span>{{ provider.name }}</span>
                  <small v-if="!provider.configured">未配置密钥</small>
                  <small v-else-if="!provider.enabled">已停用</small>
                </el-option>
              </el-select>
            </label>
            <label>
              <span>模型</span>
              <el-select
                v-model="summaryModelId"
                placeholder="选择模型"
                :disabled="!summaryProviderKey"
              >
                <el-option
                  v-for="model in summaryModels"
                  :key="model.modelId"
                  :label="model.modelId"
                  :value="model.modelId"
                  :disabled="!model.enabled"
                />
              </el-select>
            </label>
            <el-button
              type="primary"
              :loading="summarySaving"
              @click="saveSummarySettings"
            >
              保存设置
            </el-button>
          </div>
          <p class="muted small">
            服务商和模型来自当前「AI 服务密钥配置」，新增或停用模型后这里会自动同步。
          </p>
        </section>

        <section v-else-if="activeTab === 'usage'" class="panel">
          <div class="head">
            <h3>📊 用量统计</h3>
            <el-select v-model="month" style="width: 120px">
              <el-option v-for="item in monthOptions" :key="item" :label="item" :value="item" />
            </el-select>
            <el-button @click="openPriceSettings">价格设置</el-button>
          </div>

          <div class="stats">
            <div class="stat"><small>本月 tokens</small><strong>{{ monthTotalTokens.toLocaleString() }}</strong></div>
            <div class="stat"><small>预计花费</small><strong>¥{{ monthTotalCost.toFixed(3) }}</strong></div>
            <div class="stat"><small>参与模型</small><strong>{{ participatedModelCount }}</strong></div>
          </div>

          <div v-loading="usageLoading" class="month-table">
            <el-table
              :data="usageTableRows"
              :row-class-name="usageRowClassName"
              size="small"
              border
              empty-text="本月还没有真实调用记录"
            >
              <el-table-column prop="name" label="模型" width="220" fixed />
              <el-table-column
                v-for="d in daysInMonth"
                :key="d"
                :label="String(d)"
                width="86"
              >
                <template #default="scope">
                  <template v-if="scope.row.days[d - 1].tokens">
                    <div>{{ scope.row.days[d - 1].tokens.toLocaleString() }}</div>
                    <div class="cell-cost">¥{{ scope.row.days[d - 1].cost }}</div>
                  </template>
                  <span v-else class="muted">—</span>
                </template>
              </el-table-column>
              <el-table-column label="合计" width="110" fixed="right">
                <template #default="scope">
                  <strong>{{ rowTotal(scope.row.days).toLocaleString() }}</strong>
                  <div class="cell-cost">¥{{ rowTotalCost(scope.row.days).toFixed(3) }}</div>
                </template>
              </el-table-column>
            </el-table>
          </div>
          <p v-if="pricingMissingModels" class="muted small pricing-warning">
            有 {{ pricingMissingModels }} 个已使用模型尚未配置单价，这些模型的费用暂按 0 显示。请点击「价格设置」补充。
          </p>
          <p class="muted small">
            数据来自真实 AI 调用记录，按北京时间自然日和自然月汇总。费用 = 实际返回的输入/输出 tokens ×
            已配置单价；平台未返回 usage 时由服务端估算 tokens，实际账单可能因缓存、折扣和计费规则略有差异。
          </p>
        </section>

        <section v-else class="panel users-panel">
          <div class="users-heading">
            <div class="users-title">
              <span class="users-icon" aria-hidden="true">👥</span>
              <h3>用户管理</h3>
              <span class="admin-only-badge">仅超级管理员</span>
            </div>
            <el-button type="primary" class="create-user-btn" @click="openAddUser">
              <span class="create-plus">＋</span>
              新建账号
            </el-button>
          </div>

          <p class="users-description">
            登录账号使用「用户名」，账号只能由超级管理员在此处创建。创建后请将用户名和初始密码当面或通过安全方式告知对方；
            初始密码不会以明文保存在页面中。删除账号会一并清除该账号的全部会话、附件和用量记录。
          </p>

          <div class="users-table-wrap">
            <el-table
              v-loading="usersLoading"
              :data="users"
              size="small"
              empty-text="暂无账号，请点击右上角新建账号"
              class="users-table"
            >
              <el-table-column label="用户名" min-width="150">
                <template #default="scope">
                  <div class="username-cell">
                    <strong>{{ scope.row.username }}</strong>
                    <span v-if="isCurrentUser(scope.row as AppUser)" class="self-badge">我</span>
                  </div>
                </template>
              </el-table-column>

              <el-table-column label="邮箱" min-width="130">
                <template #default="scope">
                  <span :class="{ 'empty-cell': userEmail(scope.row as AppUser) === '—' }">
                    {{ userEmail(scope.row as AppUser) }}
                  </span>
                </template>
              </el-table-column>

              <el-table-column label="角色" width="100">
                <template #default="scope">
                  <span
                    class="role-pill"
                    :class="scope.row.role === 'super_admin' ? 'role-admin' : 'role-user'"
                  >
                    {{ scope.row.role === 'super_admin' ? '管理员' : '普通用户' }}
                  </span>
                </template>
              </el-table-column>

              <el-table-column label="状态" width="120">
                <template #default="scope">
                  <div class="status-cell">
                    <el-switch
                      :model-value="scope.row.status === 'active'"
                      :disabled="scope.row.role === 'super_admin'"
                      :loading="userStatusSavingId === scope.row.id"
                      @change="toggleUser(scope.row as AppUser, Boolean($event))"
                    />
                    <span :class="{ 'status-off': scope.row.status !== 'active' }">
                      {{ scope.row.status === 'active' ? '启用' : '停用' }}
                    </span>
                  </div>
                </template>
              </el-table-column>

              <el-table-column label="初始密码" width="100">
                <template #default>
                  <span class="empty-cell">—</span>
                </template>
              </el-table-column>

              <el-table-column label="最近登录" min-width="145">
                <template #default="scope">
                  <span :class="{ 'empty-cell': !scope.row.lastLoginAt }">
                    {{ formatUserTime(scope.row.lastLoginAt) }}
                  </span>
                </template>
              </el-table-column>

              <el-table-column label="操作" width="180" align="right">
                <template #default="scope">
                  <div class="user-actions">
                    <el-button link type="primary" @click="openEditUser(scope.row as AppUser)">
                      重置密码
                    </el-button>
                    <el-button
                      link
                      type="danger"
                      :disabled="scope.row.role === 'super_admin'"
                      @click="removeUser(scope.row as AppUser)"
                    >
                      删除
                    </el-button>
                  </div>
                </template>
              </el-table-column>
            </el-table>
          </div>

          <p class="users-footnote">
            用户名支持中文、英文、数字、下划线和短横线；密码最短 8 位。超级管理员的用户名、启停状态和删除操作受保护。
          </p>
        </section>
      </main>
    </div>

    <el-dialog v-model="addVisible" title="新建账号" width="420px">
      <el-form label-position="top">
        <el-form-item label="用户名">
          <el-input v-model="addForm.username" placeholder="中文、英文、数字、下划线" />
        </el-form-item>
        <el-form-item label="初始密码">
          <el-input v-model="addForm.password" type="password" placeholder="最短 8 位" />
        </el-form-item>
        <el-form-item label="确认密码">
          <el-input
            v-model="addForm.confirmPassword"
            type="password"
            placeholder="再次输入初始密码"
            @keyup.enter="submitAddUser"
          />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="addVisible = false">取消</el-button>
        <el-button type="primary" :loading="userSaving" @click="submitAddUser">
          创建账号
        </el-button>
      </template>
    </el-dialog>

    <el-dialog
      v-model="editVisible"
      :title="editTarget?.role === 'super_admin' ? '修改超级管理员密码' : '编辑用户'"
      width="420px"
    >
      <el-form label-position="top">
        <el-form-item label="用户名">
          <el-input
            v-model="editForm.username"
            :disabled="editTarget?.role === 'super_admin'"
          />
          <small v-if="editTarget?.role === 'super_admin'" class="muted">
            超级管理员用户名不能修改
          </small>
        </el-form-item>
        <el-form-item
          :label="editTarget?.role === 'super_admin' ? '新密码' : '新密码（可选）'"
        >
          <el-input
            v-model="editForm.password"
            type="password"
            :placeholder="
              editTarget?.role === 'super_admin'
                ? '最短 8 位'
                : '留空则不修改密码'
            "
          />
        </el-form-item>
        <el-form-item v-if="editForm.password" label="确认新密码">
          <el-input
            v-model="editForm.confirmPassword"
            type="password"
            placeholder="再次输入新密码"
            @keyup.enter="submitEditUser"
          />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="editVisible = false">取消</el-button>
        <el-button type="primary" :loading="userSaving" @click="submitEditUser">
          保存
        </el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="priceVisible" title="模型单价设置" width="760px">
      <p class="muted dialog-help">
        单价单位为「每百万 tokens」。请按各平台实际结算币种填写；费用会立即按本月真实调用量重新计算。
      </p>
      <el-table
        v-loading="priceLoading"
        :data="priceModels"
        size="small"
        border
        empty-text="暂无可配置模型"
      >
        <el-table-column label="模型" min-width="240">
          <template #default="scope">
            <strong>{{ scope.row.providerName }} · {{ scope.row.modelId }}</strong>
            <small v-if="!scope.row.enabled" class="muted">（当前未启用）</small>
          </template>
        </el-table-column>
        <el-table-column label="输入单价" width="180">
          <template #default="scope">
            <el-input-number
              v-model="scope.row.inputPrice"
              :min="0"
              :max="100000"
              :precision="6"
              :step="0.1"
              size="small"
              controls-position="right"
            />
          </template>
        </el-table-column>
        <el-table-column label="输出单价" width="180">
          <template #default="scope">
            <el-input-number
              v-model="scope.row.outputPrice"
              :min="0"
              :max="100000"
              :precision="6"
              :step="0.1"
              size="small"
              controls-position="right"
            />
          </template>
        </el-table-column>
      </el-table>
      <template #footer>
        <el-button @click="priceVisible = false">取消</el-button>
        <el-button type="primary" :loading="priceSaving" @click="savePrices">保存价格</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped lang="scss">
.page {
  height: 100vh;
  display: flex;
  flex-direction: column;
}

.topbar {
  height: 50px;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 0 18px;
  background: #fff;
  border-bottom: 1px solid var(--border);
}

.title {
  font-weight: 600;
}

.topbar-logo {
  filter: drop-shadow(0 3px 6px rgba(47, 107, 255, 0.16));
}

.muted {
  color: var(--text-3);
  font-size: 12px;
}

.small {
  font-size: 11.5px;
}

.layout {
  flex: 1;
  display: flex;
  min-height: 0;
}

.nav {
  width: 190px;
  flex: none;
  border-right: 1px solid var(--border);
  background: #fff;
  padding: 10px;
}

.nav button {
  display: block;
  width: 100%;
  text-align: left;
  border: none;
  background: none;
  padding: 9px 10px;
  border-radius: 6px;
  color: var(--text-2);
  font-size: 13px;
  cursor: pointer;
}

.nav button.active {
  background: #eaf1ff;
  color: var(--primary-dark);
  font-weight: 600;
}

.content {
  flex: 1;
  overflow-y: auto;
  padding: 18px 20px 40px;
}

.panel {
  background: #fff;
  border: 1px solid var(--border);
  border-radius: var(--radius-l);
  padding: 10px 12px;
  margin-bottom: 8px;
}

.head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}

.head h3 {
  margin: 0;
  font-size: 13.5px;
}

.spacer {
  flex: 1;
}

.dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  display: inline-block;
}

.row {
  display: flex;
  gap: 6px;
  margin-top: 6px;
}

.models {
  margin-top: 10px;
  background: #f8fafd;
  border: 1px dashed var(--border);
  border-radius: 8px;
  padding: 8px 12px;
}

.models-label {
  color: var(--text-3);
  font-size: 11px;
  flex: none;
}

.conn-dot {
  display: inline-block;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #c2c9d4;
  margin-right: 4px;
  vertical-align: middle;
}

.conn-dot.ok {
  background: #16a34a;
}

.conn-dot.testing {
  background: #e0a01e;
}

.conn-dot.fail {
  background: #d64545;
}

.test-status {
  margin-top: 4px;
  font-size: 11.5px;
  line-height: 1.4;
  color: var(--text-3);
}

.test-status.ok {
  color: #16a34a;
}

.test-status.testing {
  color: #c08a1e;
}

.test-status.fail {
  color: #d64545;
}

.models-inline {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}

.models-inline :deep(.el-checkbox) {
  margin-right: 0;
  height: 20px;
}

.model-config-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.model-config-item {
  display: flex;
  align-items: center;
  gap: 3px;
  min-height: 24px;
  padding: 1px 5px;
  border: 1px solid transparent;
  border-radius: 6px;
}

.model-config-item.selected {
  background: #f5f8ff;
  border-color: #e1e9fa;
}

.model-config-group :deep(.el-checkbox) {
  height: 22px;
  margin-right: 0;
}

.model-parameter {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding-left: 5px;
  border-left: 1px solid #dce4f0;
}

.parameter-label {
  color: var(--text-3);
  font-size: 10px;
  white-space: nowrap;
}

.heat-select {
  width: 68px;
}

.heat-select :deep(.el-select__wrapper) {
  min-height: 22px;
  padding: 1px 6px;
  font-size: 11px;
}

.temperature-slider {
  width: 76px;
  margin: 0;
}

.temperature-value {
  width: 22px;
  color: var(--primary-dark);
  font-size: 10.5px;
  text-align: right;
}

.radio-card {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
  margin-bottom: 8px;
}

.radio-card small {
  display: block;
  color: var(--text-3);
  font-size: 11.5px;
}

.summary-config {
  display: flex;
  align-items: flex-end;
  gap: 12px;
  flex-wrap: wrap;
  min-height: 78px;
}

.summary-config label {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 220px;
}

.summary-config label > span {
  color: var(--text-2);
  font-size: 12px;
  font-weight: 600;
}

.summary-config :deep(.el-select) {
  width: 260px;
}

.mt {
  margin-top: 12px;
}

.stats {
  display: flex;
  gap: 12px;
  margin-bottom: 14px;
}

.stat {
  flex: 1;
  background: #fff;
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 12px 14px;
}

.stat small {
  color: var(--text-3);
  font-size: 11.5px;
}

.stat strong {
  display: block;
  font-size: 19px;
  margin-top: 2px;
}

.month-table {
  overflow-x: auto;
}

.month-table :deep(.usage-total-row td.el-table__cell) {
  background: #f3f7ff;
  color: #203b63;
  font-weight: 700;
  box-shadow: inset 0 1px 0 #c8d8f4;
}

.month-table :deep(.usage-total-row .cell-cost) {
  color: #315a92;
  font-weight: 600;
}

.cell-cost {
  color: var(--text-3);
  font-size: 10.5px;
}

.pricing-warning {
  color: #b26a00;
}

.dialog-help {
  margin: 0 0 12px;
}

.users-panel {
  padding: 16px 18px 14px;
  border-color: #e7ebf2;
  box-shadow: 0 8px 24px rgba(36, 54, 86, 0.04);
}

.users-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 20px;
}

.users-title {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.users-title h3 {
  margin: 0;
  color: #172033;
  font-size: 16px;
  font-weight: 700;
  letter-spacing: 0.01em;
}

.users-icon {
  color: #3e4a5d;
  font-size: 16px;
  line-height: 1;
}

.admin-only-badge {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  border: 1px solid #f1c687;
  border-radius: 4px;
  background: #fffaf1;
  color: #b87316;
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
}

.create-user-btn {
  min-width: 106px;
  height: 36px;
  border-radius: 5px;
  font-size: 13px;
  font-weight: 600;
}

.create-plus {
  margin-right: 4px;
  font-size: 16px;
  line-height: 1;
}

.users-description {
  max-width: 840px;
  margin: 8px 0 14px;
  color: #69758a;
  font-size: 12px;
  line-height: 1.65;
}

.users-table-wrap {
  overflow: hidden;
  border: 1px solid #edf0f5;
  border-radius: 9px;
  background: #fff;
}

.users-table {
  width: 100%;
}

.users-table :deep(.el-table__inner-wrapper::before) {
  display: none;
}

.users-table :deep(th.el-table__cell) {
  height: 42px;
  padding: 0;
  background: #f6f7fa;
  color: #677285;
  font-size: 12px;
  font-weight: 500;
}

.users-table :deep(td.el-table__cell) {
  height: 48px;
  padding: 0;
  border-bottom-color: #f0f2f6;
  color: #354052;
  font-size: 12.5px;
}

.users-table :deep(.cell) {
  padding: 0 18px;
  line-height: 1.35;
}

.users-table :deep(.el-table__row:last-child td.el-table__cell) {
  border-bottom: none;
}

.users-table :deep(.el-switch.is-disabled) {
  opacity: 1;
}

.users-table :deep(.el-switch.is-disabled .el-switch__core) {
  background-color: #5f8ee8;
  border-color: #5f8ee8;
}

.username-cell {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.username-cell strong {
  overflow: hidden;
  color: #202839;
  font-size: 12.5px;
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.self-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 26px;
  height: 20px;
  padding: 0 6px;
  border: 1px solid #efc77c;
  border-radius: 4px;
  background: #fffaf1;
  color: #b97817;
  font-size: 11px;
  line-height: 1;
}

.role-pill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 48px;
  height: 21px;
  padding: 0 7px;
  border: 1px solid;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 500;
}

.role-admin {
  border-color: #f19a95;
  background: #fffafa;
  color: #ce6761;
}

.role-user {
  border-color: #d8dde6;
  background: #f8fafc;
  color: #6b7688;
}

.status-cell {
  display: flex;
  align-items: center;
  gap: 7px;
  color: #58667c;
  white-space: nowrap;
}

.status-cell :deep(.el-switch) {
  --el-switch-on-color: #5b8ee9;
  --el-switch-off-color: #c6ccd6;
}

.status-off {
  color: #9aa5b5;
}

.empty-cell {
  color: #a4adba;
}

.user-actions {
  display: flex;
  justify-content: flex-end;
  gap: 12px;
}

.user-actions :deep(.el-button) {
  margin-left: 0;
  font-size: 12px;
}

.user-actions :deep(.el-button.is-disabled) {
  color: #e1a5a5;
  opacity: 0.7;
}

.users-footnote {
  margin: 10px 2px 0;
  color: #9aa4b4;
  font-size: 11px;
}

@media (max-width: 900px) {
  .layout {
    flex-direction: column;
  }

  .nav {
    width: 100%;
    display: flex;
    overflow-x: auto;
    border-right: none;
    border-bottom: 1px solid var(--border);
  }

  .nav button {
    white-space: nowrap;
    width: auto;
  }

  .users-heading {
    align-items: flex-start;
  }

  .users-table-wrap {
    overflow-x: auto;
  }

  .users-table {
    min-width: 920px;
  }
}
</style>
