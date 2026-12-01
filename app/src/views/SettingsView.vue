<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import { api } from '@/api/client'

const router = useRouter()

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
}

const providers = reactive<Provider[]>([
  { key: 'openai', name: 'ChatGPT', dot: '#3d8bfd', baseUrl: 'https://api.openai.com/v1', models: ['gpt-6.1-terra'], selectedModels: ['gpt-6.1-terra'], configured: true, enabled: true, status: 'idle' },
  { key: 'gemini', name: 'Gemini', dot: '#34a853', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', models: ['gemini-3.8-flash'], selectedModels: ['gemini-3.8-flash'], configured: true, enabled: true, status: 'idle' },
  { key: 'deepseek', name: 'DeepSeek', dot: '#2f6bff', baseUrl: 'https://api.deepseek.com/v1', models: ['deepseek-flash'], selectedModels: ['deepseek-flash'], configured: true, enabled: true, status: 'idle' },
  { key: 'kimi', name: 'Kimi', dot: '#16a34a', baseUrl: 'https://api.moonshot.cn/v1', models: ['kimi-k3'], selectedModels: ['kimi-k3'], configured: true, enabled: true, status: 'idle' },
  { key: 'anthropic', name: 'Anthropic', dot: '#d97757', baseUrl: 'https://api.anthropic.com/v1', models: ['claude-opus-5-5'], selectedModels: ['claude-opus-5-5'], configured: true, enabled: true, status: 'idle' }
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
    ElMessage.success(`${p.name} 已拉取 ${res.models.length} 个模型`)
  } catch (error) {
    const message =
      (error as { response?: { data?: { message?: string } } })?.response?.data?.message ||
      '拉取模型失败'
    ElMessage.error(message)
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
    }
  } catch {
    ElMessage.error('加载 AI 配置失败，请确认已登录超级管理员')
  }
}

onMounted(loadProviders)

const summaryModel = ref('DeepSeek · deepseek-flash')
const summaryOptions = [
  { label: 'DeepSeek · deepseek-flash', hint: '推荐 · 长文本能力强、单次成本低' },
  { label: 'Gemini · gemini-3.8-flash', hint: '长上下文，适合超长会议记录' },
  { label: 'ChatGPT · gpt-6.1-terra', hint: '结构化表达稳定' },
  { label: 'Kimi · kimi-k3', hint: '中文归纳自然' }
]

const month = ref('2026-12')

const daysInMonth = 31

function makeDays(base: number, rate: number, seed: number) {
  return Array.from({ length: daysInMonth }, (_, i) => {
    const active = (i * 7 + seed) % 5 !== 3
    const tokens = active ? base + ((i * 97 + seed * 53) % base) : 0
    return { tokens, cost: Number((tokens * rate).toFixed(3)) }
  })
}

interface UsageDay {
  tokens: number
  cost: number
}

interface UsageModel {
  name: string
  days: UsageDay[]
  isTotal?: boolean
}

const usageModels: UsageModel[] = [
  { name: 'ChatGPT · gpt-6.1-terra', days: makeDays(180, 0.000022, 1) },
  { name: 'Gemini · gemini-3.8-flash', days: makeDays(170, 0.000011, 2) },
  { name: 'DeepSeek · deepseek-flash', days: makeDays(160, 0.000003, 3) },
  { name: 'Kimi · kimi-k3', days: makeDays(90, 0.000019, 4) },
  { name: 'Anthropic · claude-opus-5-5', days: makeDays(200, 0.000003, 5) }
]

const totalDailyUsage = computed(() =>
  Array.from({ length: daysInMonth }, (_, index) => ({
    tokens: usageModels.reduce((sum, model) => sum + model.days[index].tokens, 0),
    cost: Number(
      usageModels.reduce((sum, model) => sum + model.days[index].cost, 0).toFixed(3)
    )
  }))
)

const usageTableRows = computed<UsageModel[]>(() => [
  ...usageModels,
  { name: '总计（全部 AI）', days: totalDailyUsage.value, isTotal: true }
])

const monthTotalTokens = computed(() =>
  usageModels.reduce((sum, m) => sum + m.days.reduce((s, d) => s + d.tokens, 0), 0)
)
const monthTotalCost = computed(() =>
  usageModels.reduce((sum, m) => sum + m.days.reduce((s, d) => s + d.cost, 0), 0)
)

function rowTotal(days: Array<{ tokens: number }>) {
  return days.reduce((sum, d) => sum + d.tokens, 0)
}

function rowTotalCost(days: Array<{ cost: number }>) {
  return days.reduce((sum, d) => sum + d.cost, 0)
}

function usageRowClassName({ row }: { row: UsageModel }) {
  return row.isTotal ? 'usage-total-row' : ''
}

interface AppUser {
  username: string
  role: 'super_admin' | 'user'
  status: 'active' | 'disabled'
  createdAt: string
  lastLogin: string
}

const users = reactive<AppUser[]>([
  { username: 'zs', role: 'super_admin', status: 'active', createdAt: '2026-12-01', lastLogin: '—' }
])

const addVisible = ref(false)
const addForm = reactive({ username: '', password: '' })

function submitAddUser() {
  if (!addForm.username.trim()) {
    ElMessage.warning('请输入用户名')
    return
  }
  if (addForm.password.length < 8) {
    ElMessage.warning('密码最短 8 位')
    return
  }
  users.push({
    username: addForm.username.trim(),
    role: 'user',
    status: 'active',
    createdAt: '2026-12-01',
    lastLogin: '—'
  })
  addForm.username = ''
  addForm.password = ''
  addVisible.value = false
  ElMessage.success('已新增用户（演示）')
}

function toggleUser(u: AppUser) {
  u.status = u.status === 'active' ? 'disabled' : 'active'
  ElMessage.success(`账号已${u.status === 'active' ? '启用' : '停用'}（演示）`)
}

function removeUser(u: AppUser) {
  ElMessageBox.confirm(`删除后账号「${u.username}」及其对话、附件将永久删除，不可恢复。`, '删除用户', {
    confirmButtonText: '永久删除',
    cancelButtonText: '取消',
    type: 'warning'
  })
    .then(() => {
      const i = users.indexOf(u)
      if (i >= 0) users.splice(i, 1)
      ElMessage.success('已删除用户（演示）')
    })
    .catch(() => {})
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
              <el-checkbox-group v-model="p.selectedModels" @change="autoSave(p)" class="models-inline">
                <el-checkbox v-for="m in p.models" :key="m" :value="m">
                  <span class="conn-dot" :class="p.status" />{{ m }}
                </el-checkbox>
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
          <el-radio-group v-model="summaryModel">
            <div v-for="o in summaryOptions" :key="o.label" class="radio-card">
              <el-radio :value="o.label">
                <strong>{{ o.label }}</strong>
                <small>{{ o.hint }}</small>
              </el-radio>
            </div>
          </el-radio-group>
          <el-button type="primary" class="mt" @click="ElMessage.success('小秘书设置已保存（演示）')">保存设置</el-button>
        </section>

        <section v-else-if="activeTab === 'usage'" class="panel">
          <div class="head">
            <h3>📊 用量统计</h3>
            <el-select v-model="month" style="width: 120px">
              <el-option label="2026-12" value="2026-12" />
              <el-option label="2026-11" value="2026-11" />
            </el-select>
            <el-button @click="ElMessage.info('价格设置（演示）')">价格设置</el-button>
          </div>

          <div class="stats">
            <div class="stat"><small>本月 tokens</small><strong>{{ monthTotalTokens.toLocaleString() }}</strong></div>
            <div class="stat"><small>预计花费</small><strong>¥{{ monthTotalCost.toFixed(3) }}</strong></div>
            <div class="stat"><small>参与模型</small><strong>{{ usageModels.length }}</strong></div>
          </div>

          <div class="month-table">
            <el-table
              :data="usageTableRows"
              :row-class-name="usageRowClassName"
              size="small"
              border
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
          <p class="muted small">
            数据保留最近 90 天；按北京时间自然日/自然月统计；费用为预估值，实际以平台账单为准。
          </p>
        </section>

        <section v-else class="panel">
          <div class="head">
            <h3>👥 用户管理</h3>
            <el-button type="primary" @click="addVisible = true">＋ 新增用户</el-button>
          </div>

          <el-table :data="users" size="small">
            <el-table-column prop="username" label="用户名" min-width="160">
              <template #default="scope">
                <strong>{{ scope.row.username }}</strong>
              </template>
            </el-table-column>
            <el-table-column label="角色 / 状态" min-width="140">
              <template #default="scope">
                <el-tag v-if="scope.row.role === 'super_admin'" type="primary">超级管理员</el-tag>
                <el-tag v-else type="info">普通用户</el-tag>
                <el-tag :type="scope.row.status === 'active' ? 'success' : 'danger'">
                  {{ scope.row.status === 'active' ? '启用' : '停用' }}
                </el-tag>
              </template>
            </el-table-column>
            <el-table-column prop="createdAt" label="创建时间" width="120" />
            <el-table-column prop="lastLogin" label="最近登录" width="120" />
            <el-table-column label="操作" width="220">
              <template #default="scope">
                <template v-if="scope.row.role === 'super_admin'">
                  <el-button link type="primary" @click="ElMessage.info('修改超级管理员密码（演示）')">修改密码</el-button>
                </template>
                <template v-else>
                  <el-button link type="primary" @click="ElMessage.info('修改用户（演示）')">编辑</el-button>
                  <el-button link type="primary" @click="toggleUser(scope.row as AppUser)">
                    {{ scope.row.status === 'active' ? '停用' : '启用' }}
                  </el-button>
                  <el-button link type="danger" @click="removeUser(scope.row as AppUser)">删除</el-button>
                </template>
              </template>
            </el-table-column>
          </el-table>
          <p class="muted small">用户名支持中文、英文、数字、下划线；密码最短 8 位。超级管理员不可删除或停用自身。</p>
        </section>
      </main>
    </div>

    <el-dialog v-model="addVisible" title="新增用户" width="420px">
      <el-form label-position="top">
        <el-form-item label="用户名">
          <el-input v-model="addForm.username" placeholder="中文、英文、数字、下划线" />
        </el-form-item>
        <el-form-item label="初始密码">
          <el-input v-model="addForm.password" type="password" placeholder="最短 8 位" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="addVisible = false">取消</el-button>
        <el-button type="primary" @click="submitAddUser">创建用户</el-button>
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
}
</style>
