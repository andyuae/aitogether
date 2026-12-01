<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'

const router = useRouter()

interface Conv {
  id: number
  title: string
  time: string
  messages: number
  models: number
}

const keyword = ref('')
const list = reactive<Conv[]>([
  { id: 1, title: '多 AI 并行对话平台第一版功能讨论', time: '2026/12/01 09:12', messages: 6, models: 5 },
  { id: 2, title: 'Neon 还是 Supabase：后端方案对比', time: '2026/11/30 22:41', messages: 10, models: 5 },
  { id: 3, title: '五家模型的月费与免费额度摸底', time: '2026/11/30 16:08', messages: 8, models: 4 }
])

const filtered = computed(() =>
  keyword.value.trim() ? list.filter((c) => c.title.includes(keyword.value.trim())) : list
)

const renameVisible = ref(false)
const renameTarget = ref<Conv | null>(null)
const renameTitle = ref('')

function openRename(c: Conv) {
  renameTarget.value = c
  renameTitle.value = c.title
  renameVisible.value = true
}

function submitRename() {
  if (renameTarget.value && renameTitle.value.trim()) {
    renameTarget.value.title = renameTitle.value.trim()
    ElMessage.success('标题已修改（演示）')
  }
  renameVisible.value = false
}

function exportConv(c: Conv) {
  ElMessage.info(`导出「${c.title}」（演示：将支持 Word / PDF / 纯文本）`)
}

function removeConv(c: Conv) {
  ElMessageBox.confirm('删除后会进入回收站，30 天内可以恢复。', '删除对话', {
    confirmButtonText: '移入回收站',
    cancelButtonText: '取消',
    type: 'warning'
  })
    .then(() => {
      const i = list.indexOf(c)
      if (i >= 0) list.splice(i, 1)
      ElMessage.success('已移入回收站（演示）')
    })
    .catch(() => {})
}
</script>

<template>
  <div class="page">
    <header class="topbar">
      <el-button text @click="router.push('/')">← 返回聊天</el-button>
      <span class="title">历史对话</span>
      <span class="spacer" />
      <el-button text @click="router.push('/trash')">🗑 回收站</el-button>
      <el-button type="primary" size="small" @click="router.push('/')">＋ 新建对话</el-button>
    </header>

    <main class="content">
      <div class="toolbar">
        <el-input v-model="keyword" placeholder="按标题搜索对话…" clearable style="max-width: 320px" />
        <span class="muted">共 {{ filtered.length }} 条</span>
      </div>

      <el-table :data="filtered" size="small">
        <el-table-column label="标题" min-width="260">
          <template #default="scope">
            <el-link type="primary" @click="router.push('/')">{{ scope.row.title }}</el-link>
            <div class="muted">{{ scope.row.time }}</div>
          </template>
        </el-table-column>
        <el-table-column prop="messages" label="消息数" width="90" />
        <el-table-column prop="models" label="模型数" width="90" />
        <el-table-column label="操作" width="220">
          <template #default="scope">
            <el-button link type="primary" @click="openRename(scope.row as Conv)">重命名</el-button>
            <el-button link type="primary" @click="exportConv(scope.row as Conv)">导出</el-button>
            <el-button link type="danger" @click="removeConv(scope.row as Conv)">删除</el-button>
          </template>
        </el-table-column>
      </el-table>
    </main>

    <el-dialog v-model="renameVisible" title="重命名对话" width="420px">
      <el-input v-model="renameTitle" maxlength="60" />
      <template #footer>
        <el-button @click="renameVisible = false">取消</el-button>
        <el-button type="primary" @click="submitRename">保存</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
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

.spacer {
  flex: 1;
}

.content {
  flex: 1;
  overflow-y: auto;
  padding: 18px 20px 40px;
}

.toolbar {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 12px;
}

.muted {
  color: var(--text-3);
  font-size: 12px;
}
</style>
