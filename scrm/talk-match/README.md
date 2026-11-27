# 2-1 金牌话术匹配

供老师查找三天试听课中的历史回复，核对命中消息和前后文。应用独立运行，企业 AI 工作台从业务卡片打开应用。历史话术用于参考，当期规则和学员权益以对应业务系统为准。

## 本机预览

在仓库根目录运行：

```sh
pnpm --dir scrm/talk-match install --frozen-lockfile
pnpm --dir scrm/talk-match dev
```

- [话术匹配](http://127.0.0.1:12118/apps/2-1)
- [设计规范](http://127.0.0.1:12118/apps/2-1/design-system)
- [企业 AI 工作台](http://127.0.0.1:12117/)

`.env.example` 列出后端和工作台地址的默认值。`SCRM_HISTORY_URL` 由服务端在请求时读取，生产构建的 `WORKBENCH_URL` 在构建时读取。预览的 Mastra Runtime 使用现有 500 人版本索引及同版本会话快照，服务监听本机 12119。现有索引与会话数据由 Runtime 管理。若需复现本机预览，从本仓库运行 `pnpm --dir scrm/runtime history`，用 `SCRM_RAW_CHAT_DIR` 指定隔离的知识目录，设置 `SCRM_HISTORY_RANKING=trial-answer-v1`。知识目录需要同批次的 `corpus.json`、`index.json`、`history-source.json` 和 `vectors.db`，可复用对应的查询向量缓存。凭据按 Runtime 原有私有配置读取。

## 应用接口

| 应用接口 | 输入 | 本机上游 |
| --- | --- | --- |
| `POST /apps/2-1/api/search` | JSON 中的 `question` | Mastra 的 `/internal/history/v1/search` |
| `GET /apps/2-1/api/conversation` | `caseId`、`fragmentId`、`snapshot` 及可选的 `cursor` | Mastra 的 `/internal/history/v1/conversations/:id` |

应用通过同源服务端路由读取对话，响应禁用缓存。检索结果携带来源快照时间，详情与其版本一致才返回。原会话显示文字及源数据中的媒体占位说明。左栏仅通过浏览器 `localStorage` 记住最近 16 条查询，可就地清空。

公司入口为 `https://ai.tongchongpet.cn/apps/2-1`，访客可免登录检索和查看原会话。公司应用使用独立的回环历史服务和对应快照。业务系统可从服务端接入 Runtime 的 `POST /api/ai/v1/knowledge/2-1/search`。详见 [公司部署](../deploy/workbench/README.md)。

设计变量在 `app/globals.css`，基础交互复用生命周期评测台的 shadcn/ui 组件。桌面并列查询记录、搜索结果和原会话。窄屏的查询记录和原会话通过抽屉打开。
