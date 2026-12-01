<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import { marked } from 'marked'
import { useAuthStore } from '@/stores/auth'

const router = useRouter()
const auth = useAuthStore()

interface Model {
  key: string
  name: string
  model: string
  dot: string
  markdown: string
}

const models: Model[] = [
  {
    key: 'openai',
    name: 'ChatGPT',
    model: 'gpt-6.1-terra',
    dot: '#3d8bfd',
    markdown: `# 建议先聚焦三件事

把第一版的范围收紧，先把核心跑通：

1. **一问多发**：五个模型并排显示、逐字输出。
2. **服务端密钥**：密钥只存服务器，页面只显示「已配置」。
3. **用量可见**：按模型、按天统计 token 与预估费用。

> 附件和小秘书不是第一优先级，可以放第二版。

**一句话：先保证并行对话跑通、成本可控。**`
  },
  {
    key: 'gemini',
    name: 'Gemini',
    model: 'gemini-3.8-flash',
    dot: '#34a853',
    markdown: `# 最小可用闭环

- 登录与用户管理
- 五家模型并排对话
- 历史对话与导出

## 补充建议

| 功能 | 建议 | 理由 |
| --- | --- | --- |
| 附件解析 | 第一版就做 | 高频需求 |
| 手机端 | 同步适配 | 避免返工 |
| 公开注册 | 不做 | 内部工具 |`
  },
  {
    key: 'deepseek',
    name: 'DeepSeek',
    model: 'deepseek-flash',
    dot: '#2f6bff',
    markdown: `# 核心功能优先

核心功能优先：**并行对话 + 历史 + 会议纪要**。

## 密钥安全是红线

- 密钥加密存储、永不回显
- 所有 AI 请求走服务器代理
- 浏览器绝不直接调用平台接口

> 按钮、菜单、接口三层都要做权限校验。`
  },
  {
    key: 'kimi',
    name: 'Kimi',
    model: 'kimi-k3',
    dot: '#16a34a',
    markdown: `# 第一版四件事

1. 多 AI 并行对话，**单卡失败可独立重试**
2. 密钥配置与测试连接
3. 小秘书：共识、分歧、下一步问题
4. 用量统计，防止费用失控

## 范围建议

- 附件先支持 **图片 + PDF**
- 小秘书每次只调用**一个总结模型**`
  },
  {
    key: 'anthropic',
    name: 'Anthropic',
    model: 'claude-opus-5-5',
    dot: '#d97757',
    markdown: `# 先做核心价值

先做能产生价值的部分：**并行对话、历史、导出**。

## 桌面优先的理由

1. 五列并排对比才是这个工具的灵魂
2. 手机端先保证能打开、能提问
3. 附件、小秘书属于增强功能

---

*第一版宁可少做一点，也要把核心体验做扎实。*`
  }
]

const rendered = computed(() =>
  models.map((m) => ({ ...m, html: marked.parse(m.markdown) as string }))
)

const enabled = reactive(new Set<string>(models.map((m) => m.key)))
const input = ref('')
const userMessages = ref<string[]>([])

const secPanel = ref(false)
const summaryVisible = ref(false)
const generating = ref(false)
const generated = ref(false)
const elapsed = ref(0)
let timer: number | undefined

const expandVisible = ref(false)
const expandModel = ref<(typeof rendered.value)[number] | null>(null)

function toggleChip(key: string) {
  enabled.has(key) ? enabled.delete(key) : enabled.add(key)
}

function send() {
  const text = input.value.trim()
  if (!text) {
    ElMessage.warning('请输入消息内容')
    return
  }
  userMessages.value.push(text)
  input.value = ''
  ElMessage.info('演示：正式版会同时发送给所有勾选的 AI，并逐字显示回答')
}

function startSummary() {
  secPanel.value = false
  if (generating.value) return
  generating.value = true
  generated.value = false
  elapsed.value = 0
  summaryVisible.value = true
  timer = window.setInterval(() => {
    elapsed.value += 1
  }, 1000)
  window.setTimeout(() => {
    if (!generating.value) return
    window.clearInterval(timer)
    generating.value = false
    generated.value = true
    ElMessage.success('会议纪要已生成（演示）')
  }, 3200)
}

function stopSummary() {
  if (generating.value) {
    window.clearInterval(timer)
    generating.value = false
    summaryVisible.value = false
    ElMessage.info('已停止本次总结（演示）')
  } else {
    summaryVisible.value = false
  }
}

function openExpand(model: (typeof rendered.value)[number]) {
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
  if (command === 'history') router.push('/history')
  if (command === 'trash') router.push('/trash')
  if (command === 'export') ElMessage.info('导出当前对话（开发中，将支持 Word / PDF / 纯文本）')
  if (command === 'delete') {
    ElMessageBox.confirm('删除后会进入回收站，30 天内可以恢复。', '删除当前对话', {
      confirmButtonText: '移入回收站',
      cancelButtonText: '取消',
      type: 'warning'
    })
      .then(() => ElMessage.success('已移入回收站（演示）'))
      .catch(() => {})
  }
  if (command === 'password') ElMessage.info('修改密码（登录服务部署后可用）')
  if (command === 'logout') {
    auth.logout().then(() => router.push('/login'))
  }
}
</script>

<template>
  <div class="chat-page">
    <header class="topbar">
      <el-button type="primary" size="small" @click="userMessages = []">＋ 新建</el-button>
      <span class="title">多 AI 并行对话平台第一版功能讨论</span>
      <span class="spacer" />
      <el-dropdown @command="handleMenu">
        <el-button text>⋯</el-button>
        <template #dropdown>
          <el-dropdown-menu>
            <el-dropdown-item command="settings">⚙ 设置</el-dropdown-item>
            <el-dropdown-item command="history">▤ 历史对话</el-dropdown-item>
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

    <main class="chat-main">
      <div v-for="(msg, i) in userMessages" :key="i" class="user-row">
        <div class="user-bubble">{{ msg }}</div>
      </div>

      <div class="cards-scroll">
        <section class="cards">
          <article v-for="m in rendered" :key="m.key" class="ai-card">
            <header class="ai-head">
              <span class="dot" :style="{ background: m.dot }" />
              <span class="name">{{ m.name }}</span>
              <span class="model-tag">{{ m.model }}</span>
              <button class="expand-btn" title="放大查看" @click="openExpand(m)">⛶</button>
            </header>
            <div class="ai-body md" v-html="m.html" />
            <footer class="ai-foot">
              <span><span class="status-dot" />已完成</span>
              <span class="spacer" />
              <span>2,480 tokens · ¥0.02</span>
              <el-button link size="small" @click="copyText(m.markdown, '已复制该回答')">复制</el-button>
            </footer>
          </article>
        </section>
      </div>
    </main>

    <footer class="composer">
      <div class="chips">
        <button
          v-for="m in models"
          :key="m.key"
          class="chip"
          :class="{ on: enabled.has(m.key) }"
          @click="toggleChip(m.key)"
        >
          <span class="dot" :style="{ background: m.dot }" />{{ m.name }}
        </button>
      </div>
      <div class="composer-box">
        <el-button circle size="small" title="添加附件">＋</el-button>
        <el-input
          v-model="input"
          type="textarea"
          :autosize="{ minRows: 1, maxRows: 4 }"
          placeholder="输入消息，同时发给所有 AI……（Enter 发送，Shift+Enter 换行）"
          @keydown.enter.exact.prevent="send"
        />
        <el-button type="primary" @click="send">发送</el-button>
      </div>
      <p class="hint">演示数据：发送不会真正调用 AI；正式版将并排逐字显示回答</p>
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
        <button class="sec-item" @click="summaryVisible = true">
          <span>▤ 查看已总结</span>
          <small>{{ generated ? '本会话共 1 次总结' : '本会话还没有总结' }}</small>
        </button>
        <button class="sec-item" @click="router.push('/settings')">
          <span>⚙ 秘书设置</span>
          <small>模型：DeepSeek · deepseek-flash</small>
        </button>
      </div>
    </div>

    <el-dialog v-model="summaryVisible" title="会议纪要" width="min(1080px, 96vw)" top="6vh">
      <template #header>
        <div class="summary-head">
          <span class="sec-avatar-sm">👩🏻‍💼</span>
          <div>
            <strong>会议纪要</strong>
            <small>{{ generating ? '正在整理第 1 次 · 读的是本会话到目前为止的全部对话' : '5 家参与 · 本会话共 1 次总结' }}</small>
          </div>
          <span class="spacer" />
          <el-button size="small" @click="stopSummary">{{ generating ? '停止' : '关闭' }}</el-button>
        </div>
      </template>

      <div v-if="generating" class="progress">
        <span class="sec-avatar-sm">👩🏻‍💼</span>
        <h4>整理下一步问题…</h4>
        <p>{{ elapsed }} 秒 · 正在通读整场讨论</p>
        <p class="muted">模型：DeepSeek · deepseek-flash</p>
      </div>

      <div v-else-if="generated" class="minutes md">
        <h2>第一版聚焦并行对话，密钥与成本必须先立规矩</h2>
        <p class="muted">第 1 次总结 · 参与：DeepSeek、ChatGPT、Anthropic、Kimi、Gemini</p>
        <div class="quote">五家一致认为第一版的核心是「一次提问、多家并排回答」，并把密钥安全和成本可见视为上线前提。</div>
        <h3>共识</h3>
        <ol>
          <li>第一版必须具备多 AI 并行对话与逐字输出。<span class="tag">五家一致</span></li>
          <li>密钥只存服务器端，页面只显示「已配置」。<span class="tag">DeepSeek·Kimi·ChatGPT</span></li>
          <li>用量按模型、按天统计，费用必须可见。<span class="tag">五家一致</span></li>
        </ol>
        <h3>分歧</h3>
        <ol>
          <li>附件范围：Gemini 主张第一版就做；Anthropic 主张后置。</li>
          <li>设备优先级：Anthropic 主张桌面优先；Gemini 主张移动端同步。</li>
        </ol>
        <h3>下一步问题</h3>
        <ol>
          <li>五个平台账号是否都已开通？</li>
          <li>附件第一版做「图片 + PDF」，还是覆盖 Word / Excel / PPT？</li>
        </ol>
        <div class="minutes-foot">
          <el-button size="small" @click="copyText('会议纪要（演示）', '已复制纪要')">复制纪要</el-button>
          <el-button size="small" @click="startSummary">再总结一次</el-button>
        </div>
      </div>

      <el-empty v-else description="本会话还没有总结，请先点「分析总结」" />
    </el-dialog>

    <el-dialog v-model="expandVisible" :title="expandModel ? expandModel.name : ''" width="min(1180px, 96vw)" top="5vh">
      <template #header>
        <div class="expand-head">
          <strong>{{ expandModel?.name }}</strong>
          <span class="model-tag">{{ expandModel?.model }}</span>
          <span class="spacer" />
          <el-button size="small" @click="copyText(expandModel?.markdown || '', '已复制全文')">复制全文</el-button>
        </div>
      </template>
      <div class="md expand-body" v-html="expandModel?.html" />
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
  font-size: 14px;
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
  padding: 18px 18px 8px;
}

.user-row {
  display: flex;
  justify-content: flex-end;
  margin-bottom: 14px;
}

.user-bubble {
  max-width: min(720px, 72vw);
  background: var(--primary);
  color: #fff;
  border-radius: 14px 14px 4px 14px;
  padding: 10px 14px;
  font-size: 13px;
}

.cards-scroll {
  overflow-x: auto;
  padding-bottom: 10px;
}

.cards {
  display: flex;
  gap: 14px;
}

.ai-card {
  flex: 0 0 320px;
  width: 320px;
  display: flex;
  flex-direction: column;
  background: #fff;
  border: 1px solid var(--border);
  border-radius: var(--radius-l);
  overflow: hidden;
  height: calc(100vh - 210px);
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
  padding: 12px 14px;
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

.composer {
  padding: 8px 18px 16px;
  background: var(--bg);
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
  display: flex;
  align-items: flex-end;
  gap: 10px;
  background: #fff;
  border: 1px solid var(--border);
  border-radius: var(--radius-l);
  padding: 8px 10px;
}

.hint {
  margin: 6px 0 0;
  text-align: center;
  color: var(--text-3);
  font-size: 11.5px;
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
  margin: 8px 0 6px;
}

:deep(.md h2) {
  font-size: 15.5px;
  margin: 12px 0 6px;
}

:deep(.md h3) {
  font-size: 14px;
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

:deep(.md th),
:deep(.md td) {
  border: 1px solid var(--border);
  padding: 5px 7px;
}

@media (max-width: 900px) {
  .cards {
    flex-direction: column;
  }

  .ai-card {
    width: 100%;
    flex-basis: auto;
    height: auto;
    max-height: 420px;
  }
}
</style>
