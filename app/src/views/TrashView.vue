<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import BrandLogo from '@/components/BrandLogo.vue'
import {
  emptyTrash,
  getTrash,
  purgeConversation,
  restoreConversation,
  type TrashConversation
} from '@/api/client'

const router = useRouter()
const items = ref<TrashConversation[]>([])
const loading = ref(false)

function formatDate(value: string) {
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(new Date(value))
}

function leftDays(value: string) {
  return Math.max(0, Math.ceil((new Date(value).getTime() - Date.now()) / 86_400_000))
}

async function loadTrash() {
  loading.value = true
  try {
    const data = await getTrash()
    items.value = data.conversations
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '回收站加载失败')
  } finally {
    loading.value = false
  }
}

async function restore(item: TrashConversation) {
  try {
    await restoreConversation(item.id)
    items.value = items.value.filter((row) => row.id !== item.id)
    ElMessage.success('会话已恢复，可以返回聊天页继续使用')
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '恢复失败')
  }
}

async function purge(item: TrashConversation) {
  try {
    await ElMessageBox.confirm(
      '彻底删除后，对话、AI 回答、附件文字和会议总结都将永久消失。',
      '彻底删除',
      { confirmButtonText: '彻底删除', cancelButtonText: '取消', type: 'warning' }
    )
    await purgeConversation(item.id)
    items.value = items.value.filter((row) => row.id !== item.id)
    ElMessage.success('会话已彻底删除')
  } catch {
    // 用户取消或请求失败时保留列表
  }
}

async function emptyAll() {
  if (!items.value.length) return
  try {
    await ElMessageBox.confirm(
      `将永久删除回收站中的 ${items.value.length} 个会话，对话内容、AI 回答、附件文字和会议总结都无法恢复。`,
      '清空回收站',
      { confirmButtonText: '清空回收站', cancelButtonText: '取消', type: 'warning' }
    )
    const data = await emptyTrash()
    items.value = []
    ElMessage.success(`已清空回收站，共删除 ${data.deleted} 个会话`)
  } catch {
    // 用户取消或请求失败时保留列表
  }
}

onMounted(loadTrash)
</script>

<template>
  <div class="page">
    <header class="topbar">
      <el-button text @click="router.push('/')">← 返回聊天</el-button>
      <BrandLogo :size="25" class="topbar-logo" />
      <span class="title">回收站</span>
      <span class="spacer" />
      <span class="muted">删除的对话在此保留 30 天，到期自动彻底删除</span>
    </header>

    <main class="content">
      <div class="toolbar">
        <span class="muted">共 {{ items.length }} 个会话</span>
        <span class="spacer" />
        <el-button type="danger" plain size="small" :disabled="!items.length" @click="emptyAll">
          清空回收站
        </el-button>
      </div>
      <el-table v-loading="loading" :data="items" size="small" empty-text="回收站中还没有会话">
        <el-table-column prop="title" label="标题" min-width="260" />
        <el-table-column label="删除时间 / 剩余" min-width="200">
          <template #default="scope">
            {{ formatDate(scope.row.deleted_at) }} · 还剩 {{ leftDays(scope.row.purge_after) }} 天
          </template>
        </el-table-column>
        <el-table-column label="操作" width="180">
          <template #default="scope">
            <el-button link type="primary" @click="restore(scope.row as TrashConversation)">恢复</el-button>
            <el-button link type="danger" @click="purge(scope.row as TrashConversation)">彻底删除</el-button>
          </template>
        </el-table-column>
      </el-table>
      <p class="muted">彻底删除后不可恢复，包含对话内容、附件与会议纪要。</p>
    </main>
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

.topbar-logo {
  filter: drop-shadow(0 3px 6px rgba(47, 107, 255, 0.16));
}

.spacer {
  flex: 1;
}

.content {
  flex: 1;
  overflow-y: auto;
  padding: 18px 20px 40px;
}

.muted {
  color: var(--text-3);
  font-size: 12px;
}

.toolbar {
  display: flex;
  align-items: center;
  margin-bottom: 12px;
}
</style>
