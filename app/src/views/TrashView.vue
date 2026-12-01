<script setup lang="ts">
import { reactive } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'

const router = useRouter()

interface Item {
  id: number
  title: string
  time: string
  leftDays: number
}

const items = reactive<Item[]>([
  { id: 1, title: '旧版需求讨论：只做单模型聊天', time: '2026/11/30 21:18', leftDays: 29 },
  { id: 2, title: '测试对话：五个模型的自我介绍', time: '2026/11/28 10:05', leftDays: 27 }
])

function restore(item: Item) {
  const i = items.indexOf(item)
  if (i >= 0) items.splice(i, 1)
  ElMessage.success('已恢复对话（演示）')
}

function purge(item: Item) {
  ElMessageBox.confirm('彻底删除后不可恢复，包含附件与纪要。', '彻底删除', {
    confirmButtonText: '彻底删除',
    cancelButtonText: '取消',
    type: 'warning'
  })
    .then(() => {
      const i = items.indexOf(item)
      if (i >= 0) items.splice(i, 1)
      ElMessage.success('已彻底删除（演示）')
    })
    .catch(() => {})
}
</script>

<template>
  <div class="page">
    <header class="topbar">
      <el-button text @click="router.push('/')">← 返回聊天</el-button>
      <span class="title">回收站</span>
      <span class="spacer" />
      <span class="muted">删除的对话在此保留 30 天，到期自动彻底删除</span>
    </header>

    <main class="content">
      <el-table :data="items" size="small">
        <el-table-column prop="title" label="标题" min-width="260" />
        <el-table-column label="删除时间 / 剩余" min-width="200">
          <template #default="scope">
            {{ scope.row.time }} · 还剩 {{ scope.row.leftDays }} 天
          </template>
        </el-table-column>
        <el-table-column label="操作" width="180">
          <template #default="scope">
            <el-button link type="primary" @click="restore(scope.row as Item)">恢复</el-button>
            <el-button link type="danger" @click="purge(scope.row as Item)">彻底删除</el-button>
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
</style>
