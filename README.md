# AI 并行对话平台

内部使用的多 AI 对话工作台：一次提问，五个 AI 并排回答，支持 Markdown 排版、放大阅读、会议纪要、用量统计和账号权限管理。

## 当前进度

- 需求确认：已完成（v1.6）。
- 界面原型：已完成，见 [outputs/prototype](outputs/prototype)。
- GitHub / Neon 接入：进行中。
- 正式程序开发：尚未开始。

## 目录

| 目录 | 内容 |
| --- | --- |
| [outputs/PRD-v1.6.md](outputs/PRD-v1.6.md) | 产品需求文档（定稿） |
| [outputs/prototype](outputs/prototype) | 可点击界面原型与设计规范 |
| `app/` | 正式 Vue 应用（待创建） |
| `.github/workflows` | GitHub Pages 自动部署（待创建） |

## 安全约定

- 不在前端、仓库、聊天中保存或提交任何 AI 平台密钥、数据库密码、Service Role Key。
- 密钥只能加密保存在服务端数据库或部署平台的环境变量中。
- 本地临时目录 `work/` 不进入版本库（包含预览截图、临时密钥等）。
