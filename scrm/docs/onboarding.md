细节以各子目录 README 和设计文档为准，本文只做索引和判断依据。

项目处于持续开发阶段，由少数同事并行协作，共享同一台测试服务器。因此除了功能说明，本文同样重视并发协作下的版本、端口和状态目录约定。

---

## 1. 项目一句话定位

同宠工作台的 AI 回复能力后端：接收业务侧（企微侧边栏）传来的学员/老师问题，经四源知识检索与统一生成核心产出回复，附来源与安全诊断，供业务系统展示或发送。

代码形态是 Mastra 上游单仓（`packages/`、`server-adapters/` 等）+ 自有业务区 `scrm/`。日常业务后端开发以 `scrm/` 为主；自有 Studio 知识页与界面适配还涉及 `packages/playground/`，应限定文件范围并验证对应页面。上游框架核心不随意改动，不能将“默认保持框架基线”理解为禁止维护已有 Studio 适配。

### 四个仓库的分工

| 仓库 | 职责 | 我们是否负责 |
| --- | --- | --- |
| `tc-agent-runtime`（本仓库） | AI 能力、四源 RAG、模型路由、运行接口、批量评测、Langfuse 观测 | 是 |
| `tc-cloud` | 可信业务身份与权限、业务事实、企微存档、实际消息发送 | 否，只读核查；变更走接口契约 |
| `lingxi-ai` | 企微侧边栏前端 | 当前 AI 回复任务提供接口契约与联调支持，不默认改造前端 |
| `tc-langfuse` | Langfuse 观测平台部署、运行配置与维护 | 是；与 Runtime 的观测接入分别维护，不能用页面可访问替代写入验收 |

### 明确不在本仓库范围

- 客户画像、快捷回复的业务实现
- AI 智能助手前端改造
- 真实消息发送与业务权限判定（在 `tc-cloud`）
- 生产数据库与生产部署决策

---

## 2. 环境准备

### 版本要求

`package.json` 声明 `node: ^22.19.0 || >=24.11.0`，`pnpm >= 11.0.0`（项目锁定 11.21.0）。新增的本地运行库使用 `node:sqlite`，建议 Node 24.11 以上；旧 QA/Studio 链路在 Node 22.19+ 可用。

### 安装与构建

从仓库根目录执行，**不要**跑上游的 `npx preinstall`：

```sh
pnpm install --filter '@tongchong/scrm-runtime...' --filter '@internal/playground...' --ignore-scripts --frozen-lockfile
MASTRA_OFFLINE=1 pnpm turbo build --filter '@tongchong/scrm-runtime^...' --filter '@internal/playground'
```

`MASTRA_OFFLINE=1` 只关闭 provider 目录后台同步，不影响已配置模型的真实推理。

**如果 `pnpm: command not found`**：本项目依赖 corepack 管理的 pnpm，未单独加入 PATH。用 `corepack pnpm` 代替 `pnpm` 即可，本文其余命令同理：

```sh
corepack pnpm --version    # 应为 11.21.0
corepack pnpm --dir scrm/runtime studio
```

### 凭据

公司模型密钥放在仓库外的 `~/.config/scrm-agent-runtime/secrets.env`（权限 0600），由服务端读取，浏览器不需要、也不允许传密钥。日志与接口均不返回密钥或 provider 原始错误。

非敏感的路径和开关见 `scrm/runtime/.env.example`。**该文件不会自动加载**，生产/联调环境通过进程变量注入。

### 外部依赖

四源 RAG 需要本地 PostgreSQL + pgvector 容器，用于向量检索与知识管理：

```sh
docker ps --filter "name=scrm-rag-postgres"    # 确认容器在运行，回环端口 12088
```

以上是已有本地开发配置示例：容器名 `scrm-rag-postgres`、数据库 `scrm_rag`、回环端口12088，不代表每位同事或测试机都使用这个容器名与端口。测试机本次使用 `scrm-dev-rag`，连接配置以受控进程环境及实际挂载为准，不照搬本地端口。私密连接串可位于被仓库忽略的 `.workbuddy/rag-local.env`，也可通过 `SCRM_RAG_DATABASE_URL` 注入，不提交、不外发。

---

## 3. 首次启动

以下为本地 SQLite 运行方式。需要读取本机既有评测历史时，应显式指定其实际质量目录；新同事没有该目录的数据，不能照抄后就认为会出现历史。启用 PostgreSQL 质量库时还需显式设置 `SCRM_QUALITY_PG=1` 和受控数据库连接配置，不能只设置目录：

```sh
# bash / Git Bash
SCRM_QUALITY_DIR="$PWD/.workbuddy/local-runtime/quality" corepack pnpm --dir scrm/runtime studio
```

设备上已有 pnpm 时，把 `corepack pnpm` 换成 `pnpm` 即可。

同一进程同时启动两个入口：

- Studio 控制台 http://127.0.0.1:12083
- QA / 课程 API http://127.0.0.1:12082/health

验证：

```sh
curl http://127.0.0.1:12082/health
curl -o /dev/null -w "%{http_code}\n" http://127.0.0.1:12083/
```

健康检查不调用模型，返回 `ok` 只代表服务活着，不代表模型可用。

### 为什么必须指定质量目录

启动器的 `studio` 模式**不会**自动注入 `SCRM_QUALITY_DIR`，未设置时默认落到 `~/.local/state/scrm-agent-runtime/quality`。项目的真实评测数据在 `.workbuddy/local-runtime/quality`，两者不是同一个目录：目录选错时页面能打开，但评测批次显示为 0。

启动后可以核对 `worker.lock` 内容是否为新进程 PID，确认实际绑定到了哪个目录。

### 启动失败的两个高频原因

1. **`ECONNREFUSED 127.0.0.1:12088`** —— Docker Desktop 未启动或 `scrm-rag-postgres` 容器未运行。先启动 Docker，等容器 `healthy` 后再启动服务。
2. **`IO Error: Cannot open file "...observability.duckdb" ... File is already open in ... (PID xxxx)`** —— 已有实例在跑，重复启动造成 DuckDB 文件锁冲突。先用 `netstat` 确认 12082/12083 是否已被占用，不要盲目再起一个。

判断服务是否真的可用，以 HTTP 健康和端口监听 PID 为准。后台任务的包装进程退出码（127/1）不代表服务状态。

---

## 4. 代码地图

主要业务后端与运行工具在 `scrm/`；Studio 知识页等自有界面位于 `packages/playground/src/pages/knowledge/`，两者的接口变更需同步核对：

```
scrm/
├── runtime/            主服务：Agent、四源检索、模型路由、评测、观测
│   ├── src/            源码，测试与实现同目录；文件及测试数量随开发变化
│   ├── prompts/        系统提示词（按版本命名，改动需同步版本号与哈希）
│   └── platform.Dockerfile
├── docs/               设计文档、接口契约、方案评审
├── deploy/             部署配置（studio 容器发布 / workbench 公司入口）
├── course-skills/      课程技能（只读 Workspace 加载）
├── evaluation/         评测题集与素材
├── lifecycle-console/  生命周期评测台（Next.js 独立应用）
├── talk-match/         2-1 金牌话术匹配（Next.js 独立应用）
└── workbench/          企业 AI 工作台首页（静态站点）
```

### runtime 内部分层

按职责分组，便于定位：

| 分组 | 代表文件 | 说明 |
| --- | --- | --- |
| **统一回复核心** | `unified-reply.ts`、`unified-reply-model.ts`、`unified-reply-tools.ts`、`unified-reply-workflow.ts` | 已接入四源模式的入口共用；两个角色切换受众与表达，旧兼容路径需单独核对 |
| **四源检索** | `multi-rag-contract.ts`、`multi-rag-router.ts`、`multi-rag-pipeline.ts`、`multi-rag-tools.ts`、`multi-rag-adapters.ts` | 选源、检索、融合、重排、证据复验 |
| **RAG 基础设施** | `rag-store.ts`、`rag-document.ts`、`rag-model.ts`、`rag-retrieval.ts`、`live-rag-*.ts` | 分块、向量、发布态、检索服务 |
| **知识管理** | `knowledge-management.ts`、`knowledge-external-import.ts`、`knowledge-bootstrap.ts`、`flat-qa-store.ts` | 草稿、版本、审核、发布 |
| **安全与策略** | `reply-policy.ts`、`private-file.ts`、`learner-context.ts` | 禁词与输出策略、私密文件校验、学员上下文脱敏 |
| **评测与观测** | `quality-service.ts`、`quality-storage.ts`、`runtime-observability.ts`、`trace.ts`、`langfuse*.ts` | 批量评测、Trace、逐节点采集 |
| **入口** | `studio-server.ts`、`studio-local.mjs`、`server.ts`、`platform-server.ts`、`assistant-v1-api.ts` | 本地 Studio、老 QA API、中台服务、v1 助手 |

### 关键概念

**两个 Agent**：`teacher-twin`（学员答疑助手，面向学员，用老师口吻）、`teacher-assistant`（老师工作助手）。两者共用同一回复核心，**角色只影响受众和表达，不授予任何数据权限**。

**四源检索**：`business-qa`（业务问答）、`coach-cases`（金牌教练案例）、`operation-guides`（操作指南）、`business-docs`（3-1 业务文档）。由一次模型调用自主选择零到四个来源，未选中的来源不会召回。权限过滤、融合重排、引用复验在所有来源统一执行。

**统一回复核心**：启用四源模式的 Studio、使用统一引擎的批量评测，以及本次已切换的新中台双角色答复共用 `createUnifiedReplyService`。生命周期执行和旧引擎评测仍存在 `createQaRunner` 路径，不能声称所有入口已统一。修改核心逻辑需回归实际接入的入口，并区分旧兼容路径，不能只验证一个页面。

**评测**：`QualityService` 通过统一执行器跑批次，结果落 `quality.db`（SQLite）或专用 PostgreSQL（`SCRM_QUALITY_PG=1` 门控）。两者不可混用，切换需显式开启。

---

## 5. 常用命令

从仓库根目录执行。若 `pnpm` 不在 PATH，本节所有命令把 `pnpm` 换成 `corepack pnpm`：

```sh
# 日常开发
pnpm --dir scrm/runtime studio                # Studio + QA API
pnpm --dir scrm/runtime dev                   # 仅 QA API
pnpm --dir scrm/runtime typecheck
pnpm --dir scrm/runtime test

# 质量库改用 PostgreSQL（读取 .workbuddy/studio-local.env 私密配置）
pnpm --dir scrm/runtime studio:pg

# 启用 Langfuse 逐节点采集后启动
pnpm --dir scrm/runtime studio:langfuse

# 单点问答（真实模型，会计费）
pnpm --dir scrm/runtime qa --routes
pnpm --dir scrm/runtime qa --route bailian-qwen-max "什么是学习目标？"
pnpm --dir scrm/runtime compare

# 批量评测（真实模型，必须另行授权）
BATCH_INPUT=... BATCH_OUTPUT=... pnpm --dir scrm/runtime qa:batch

# v1 老师助手（独立进程，12085）
pnpm --dir scrm/runtime v1-local
pnpm --dir scrm/runtime v1-local:status

# 历史案例服务（12119）
pnpm --dir scrm/runtime history
```

`studio:pg` 依赖 `.workbuddy/studio-local.env`，该文件不在仓库中且仅本机可读；没有该文件时不要用这个入口，改用 `studio`。

**凡会调用真实模型并产生费用的命令（`qa`、`compare`、`qa:batch`、页面试问），先确认是否已获授权，不要自行发起批量付费运行。**

### 模型路由

| routeId | 来源 | 模型 |
| --- | --- | --- |
| `bailian-qwen-max` | 公司百炼（默认） | `qwen3.8-max` |
| `bailian-deepseek-pro` | 公司百炼 | `deepseek-v4-pro-0813` |
| `deepseek-direct-pro` | 个人 DeepSeek 直连 | `deepseek-v4-pro` |

旧 `qa.ts` 链路默认不自动切备用；仅显式传 `fallbackRouteId` 且发生可恢复错误时才尝试一次。统一四源 QA 执行器明确拒绝 `fallbackRouteId`（`UNIFIED_FALLBACK_NOT_SUPPORTED`），失败不自动转旧引擎。不能把旧 QA 的备用路由规则套到统一四源入口。

---

## 6. 本地端口与状态目录

多人共用一台开发机或测试服务器时，端口和状态目录是最容易互相覆盖的地方。启动前先确认。

| 端口 | 用途 | 备注 |
| --- | --- | --- |
| 12082 | 本地 QA / 课程 API（`server.ts`） | `SCRM_QA_PORT` 可改 |
| 12082 | 旧中台答复服务（`platform-server.ts` 默认值） | `SCRM_PLATFORM_PORT` 可改；不得与 QA 同时占用此端口 |
| 12083 | Mastra Studio | |
| 12084 | Langfuse Web | 仅公司服务器 |
| 12085 | v1 老师助手（本机） | 独立进程 |
| 12086 | 生命周期 worker | 冻结服务 |
| 12087 | Langfuse MinIO | 仅公司服务器 |
| 12088 | **RAG PostgreSQL 容器** 或 **lifecycle viewer API** | **冲突，二选一** |
| 12089 | **live-rag 测试服务** 或 **生命周期评测台前端** | **冲突，二选一** |
| 12117 | 工作台首页（静态） | |
| 12118 | 话术匹配（本地 dev） | |
| 12119 | 历史案例检索服务 | |
| 12121 | 话术匹配（部署实例） | 仅测试机 |
| 12136 | Langfuse 本地 API 代理 | 仅测试机，转发到 12084 |
| 12144 | Studio 配置展示与知识业务 | 仅测试机，见第 7 节 |
| 12146 | 新版双角色中台（四源核心） | 仅测试机，见第 7 节 |
| 12148 | 隔离试聊适配实例 | 仅测试机，目标 12146 |
| 15436 | PostgreSQL（`scrm_rag` 与 `scrm_mastra_dev`） | 仅测试机 |
| 8443 | Langfuse HTTPS | 仅公司服务器 |

`12088` 和 `12089` 各有两个用途，是本地最容易撞车的两个端口。起服务前先 `netstat` 确认。

### 状态目录

| 目录 | 内容 | 是否入库 |
| --- | --- | --- |
| `.workbuddy/local-runtime/quality/` | 项目评测库、DuckDB 观测、worker 锁 | 否 |
| `.workbuddy/rag-local.env` | RAG 数据库连接串 | 否，私密 |
| `.workbuddy/output/` | 分析报告、导出结果、构建备份 | 否 |
| `~/.config/scrm-agent-runtime/` | 模型密钥 | 否，0600 |
| `~/.local/state/scrm-agent-runtime/` | 默认运行态（未指定目录时） | 否 |

这些目录都**不要提交**，也不要在同事之间直接拷贝正在写入的数据库文件。

---

## 7. 协作规范

### 分支

- 远端为内网 GitLab：`http://43.143.93.58:8099/ai-app/tc-agent-runtime.git`
- 本项目按2026-11-21用户约定，后续修改、修复和新功能直接提交 `main`，不再默认新建 `feat/` 或 `fix/` 分支；其他同事现存分支不擅自合并或删除
- 推送 `main` 前先获取远端并核对协作差异，在本地跑 `typecheck` 与 `test`，说明真实模型与合成数据的验证范围；禁止强制覆盖其他同事提交
- 合并本质是"合入"，不代表已部署

### 统一 main 发布基线（2026-11-20 用户确认）

管理、知识、评测、双角色回复及 Studio 聊天适配应从同一已验证 main 提交构建；允许按职责保留多个容器，但发布清单必须关联同一源码提交、镜像 digest、非敏感配置摘要和回滚点。功能分支仅用于短期整合，不长期保留未归档的线上补丁。合并不等于部署，不自动触发 Jenkins 或修改生产。既有主树和隔离树的重叠文件须按功能语义合并，不能整目录覆盖；个人数据、凭据、数据库快照及评测原始语料不随源码提交。

三角色统一发布准备见 `scrm/deploy/studio/README.md`：Dockerfile 新增 `management`（`studio-server.ts`，含新版 playground），保留 `platform` 与试聊 `studio` 的独立入口；`prepare-unified-release.py` 默认只打印计划，显式执行时要求干净 main 并归档同 SHA 的三镜像、OCI revision、Image ID 与校验和。这些是本地准备，不代表两树已合并、镜像已构建或测试机已更新。管理启动包含知识初始化与质量 worker，不能因验收只发 GET 就让候选并行写共享状态/PG；先做隔离预验收及一致备份。旧两镜像归档器固定历史容器且带自动清理，不用于本轮发布。下方历史现状与 10:08 Nginx 安全升级记录继续保留，不能以新流程覆盖现场。

### 工作树

本地可能同时存在多个工作树并行开发不同需求：

```sh
git worktree list
```

提交前确认自己在哪个工作树、哪个分支，避免把 A 需求的改动提交到 B 分支。

### 本地改动与未提交文件

工作区常有未提交的改动（含真实语料、评测结果、临时脚本）。这些不应随手提交。提交前用 `git status` 逐项确认，只提交源码、测试和文档。

### 部署

部署资料见 `scrm/deploy/`：

- `studio/README.md`：镜像构建、发布验收、归档与回滚、增量同步脚本
- `workbench/README.md`：公司域名入口、Nginx socket 转发、Langfuse 独立实例

**部署由用户明确授权后执行**，代码合入 `main` 不等于部署。共享测试服务器上注意：

- 不要用自己的本地构建覆盖他人正在验证的镜像
- 当前新版按镜像发布：固定源码版本与差异 → 构建并校验镜像包 → 启动独立候选 → 验收 → 精确切流；不使用源码 bind mount 覆盖镜像内代码
- `incremental-sync.sh` 属于旧源码挂载部署方式，不能作为当前新版的默认更新方法；不得对新版容器执行源码覆盖或热注入
- 同一时间只指定一名同事操作共享测试环境；部署前同步受影响服务，完成后记录提交、镜像ID、配置差异、验收结果和回滚点
- 个人试验使用独立端口和状态目录，不覆盖同事的工作树、共享运行状态或活动索引
- 改动 `config`、`policy`、`quality` 挂载前先确认归属；不复制正在写入的数据库主文件作为一致性备份

### 当前测试机部署基线（2026-11-21 12:01验收）

本节是共享测试环境现状，不替代个人本地启动参数。后续部署应先只读核对，再更新记录。

| 功能 | 当前容器 | 镜像与回环端口 |
| --- | --- | --- |
| Studio 配置展示与知识业务 | `scrm-main-platform` | `local/scrm-lean:6633b563b7c6`，12144，QA独立12145 |
| 隔离试聊适配 | `scrm-public-studio-trial-candidate` | 同镜像，12148，目标12146 |
| 新版双角色中台 | `scrm-main-platform-trial` | 同镜像，12146 |
| Langfuse 本地 API 代理 | `scrm-langfuse-local-proxy` | 12136 `/api/public/` → 12084 `/langfuse/api/public/` |

- 2026-11-21将指南链接、安全复验、完整Generate与只读聊天接入源码统一部署到上述三角色；源码为main `6633b563b7c6d1dc8708e405c299437c5658cb56`，单镜像Image ID为 `sha256:45a3d961d662f1ee2e9ae8bd2e1d80c1bc0796f6f1a29cd70aa6be0b6ec7dd69`，大小157435937字节，小于旧镜像159720565字节。依赖基线仍为已校验317af01f，不重跑全仓安装/编译；本机限额导出依赖，内容与权限相同的文件硬链接去重后离线纯复制构建。168个运行文件、432个前端文件逐哈希核验，无私密目录、源码挂载或新依赖。旧Docker构建器不执行多行heredoc，故使用等效离线导出流程；失败的本机构建未用于部署。
- 三角色重启数均0，保留原端口、挂载、环境及资源上限。实际HTTP验收11项200（管理/中台/试聊本地3项及HTTPS8项）；浏览器进入试聊页并确认Chat Method切换禁用，未点击发送，不据此声称真实模型端到端通过。平台 `archiveClientConfigured:false`、`realContextConnected:false`：聊天源码已发布但读取开关关闭，尚未配置真实凭据或获取客户聊天。活动四源快照4955b0cc保持不变，本轮未发布新知识索引、未调用模型或付费评分。
- 停相关三容器后，状态三目录及两套PG转储备份在 `/data/scrm-main/backups/release-6633b563-20261121/cutover-6633b563b7c6-20261121T120004-2251775/`；两转储均通过pg_restore列表核验，保留success.json/final-verification.json。旧三容器名称追加 `-oldmain-6633b563b7c6-20261121T120004-2251775`，停止且restart=no，旧e491镜像保留。容器回滚不等于自动回灌在线PG；数据恢复须单独核验。HR、两代理、回放及其他容器ID/运行状态/启动时间与部署前一致，宿主Nginx未修改。结束时内存available2230MiB、Swap1738/1987MiB、根盘81%、data21%，仍需避免重型构建；没有清Swap或删除其他项目。
- 原域名试聊已切到12148 → 12146 → 四源核心，配置与知识业务仍走12144；旧12082、12128保留，未确认依赖前不能删除。
- 2026-11-20 12:37统一发布完成：三个角色运行同一 main `e4912a51b457fa4e1d51976d91c32a02e1eee86f`，镜像ID `sha256:2761f350a6f01165219bf556bd2ac658672b9d4e9585167f93f5cff3d3582c4b`，Docker报告159720565字节（约159.7MB，比旧Studio165994533字节小约3.8%）。复用固定317依赖镜像只因锁文件及框架未变；165个新main应用文件、432个本机构建前端文件均逐项hash匹配，不继承旧Runtime业务源码。原observed和diagnostic仅为已停止回滚版本，不能继续当当前发布。
- 先前完整构建造成严重内存/I/O压力，主机曾重启；本轮前端本机构建、远端仅限资源导出依赖和COPY打包，禁止在共享测试机无资源限制重跑完整安装编译。初次候选因 deliveryMode 进入检索strict合同启动失败，已自动回滚；修复仅在工具边界投影检索身份，schema未放松。修复后真实管理模块注册和97项专项通过，再提交main后重新发布。
- 停写快照与回滚清单位于 `/data/scrm-main/backups/unified-main-recovery-20261120/cutover-e4912a51b457-20261120T123655-78168`，含三状态全目录、两个PG自定义格式转储、旧inspect、保护对象基线、success.json及final-verification.json。旧三角色名加 `-oldmain-e4912a51b457-20261120T123655-78168`，停止且restart=no。只有本项目三写入者停写，两个PG转储不声称跨库全局一致；不自动回灌live PG，不让新旧版本并写同一状态。
- 发布后8个HTTPS入口和3个回环接口均200，公开 `/agent/internal/quality/v1/datasets` 200；管理四源预检ready且modelRequests=0，自定义题集API列出11个数据集。active索引仍4955b0cc4da680dbbba5d0fe1660e9a065f13df5eec3be11a81cb3877491f637，flat QA仍4134条。未执行真实付费问答、批量评测或客户接口查询。中台ready的chunks=0/2-1-not-initialized代表旧2-1懒索引尚未加载，不是四源丢失；realContextConnected=false和hostResolverConfigured=false如实保留，tc-cloud真实联调尚未配置。
- 三个新版实例均配置 `unless-stopped`；试用会话使用内存存储，不等于持久个人记忆。重启恢复仍待实测。
- 宿主 Nginx 负责本项目80/443，现场独立路由在 `/etc/nginx/scrm-main-entry/`。11月18日曾记录其他项目旧入口 `creator-agent-http`、`hr-nginx` 停止；2026-11-20只读现场核查发现 `hr-nginx` 已运行，挂载另一项目 `/opt/lingxi-ai/test/current`，`creator-agent-http` 仍停止。不能沿用旧状态推断当前依赖，不擅自停止或替换其他项目入口。
- 2026-11-20 10:02用户明确仅修本项目、不动宿主或其他项目。10:08已逐个完成 `scrm-langfuse-local-proxy`（12136）与 `scrm-workbench-langfuse-ingress`（8443）安全升级：原 `nginx:alpine` 实测1.31.1，现固定运行 `nginx@sha256:caf4e1e032a20f9c3c5e28fc7f25ffd768ad8677b4975c54193075997b3a97e3`（已拉取 `nginx:1.30.7-alpine` 并实测二进制1.30.7）。两个新容器均通过原挂载配置 `nginx -t`，配置文件hash、证书只读挂载、host网络与unless-stopped策略保持不变。不要改回浮动标签。
- 本次备份目录 `/data/scrm-main/backups/nginx-security-20261120` 权限0700，保存旧inspect、代理conf、基线、预检和最终 `verification.json`（文件0600）；不含证书私钥复制。旧镜像保留，旧容器分别改名为 `scrm-langfuse-local-proxy-before-security-20261120`、`scrm-workbench-langfuse-ingress-before-security-20261120` 并停止、restart=no，防重启抢端口。回滚只针对对应单个代理：停止新容器、保留并改名、恢复旧容器原名称与unless-stopped、启动并重验，不启动多个同端口实例。完整现场启动定义仍须后续受控入仓，不能把路由conf误当镜像声明。
- 升级后五项无模型HTTP检查全部200：12136 `/api/public/health`、8443 `/api/public/health`、443首页、`/agent/agents`、`/langfuse/api/public/health`；HTTPS源站通过域名解析到127.0.0.1校验，未禁用证书验证。未进行付费推理、写业务数据或真实业务Trace测试。`hr-nginx`、管理端和AI中台的容器ID／镜像／StartedAt与升级前一致。
- 宿主Ubuntu Nginx仍为 `1.24.0-2ubuntu7.18`，用户明确本轮不动；已有apt候选 `1.24.0-2ubuntu7.20`，Ubuntu官方USN-9159-1列后者为24.04修复包。其他项目 `hr-nginx` 仍用旧1.31.1，本轮未停止、重建或更改。宿主已有HTTP/2站点，因此整机残余风险尚未解除，不能把两个项目代理升级等同宿主或全站修复。官方依据：https://nginx.org/en/security_advisories.html 与 https://ubuntu.com/security/notices/USN-9159-1 。
- 中台 env 文件为 `/data/scrm-main/secrets/platform-trial.env`，文件内观测开关仍为0，当前启动通过 `-e SCRM_LANGFUSE_ENABLED=1` 覆盖；重建时必须保留这项覆盖。不要输出密钥或完整环境文件。
- 中台独立可写目录为 `/data/scrm-main/trial-knowledge-20261118` 和 `/data/scrm-main/trial-state-20261118`；配置与策略只读挂载。回滚容器与当前实例共享这些目录，不能同时启动。
- 当前完整Dockerfile专用忽略规则已排除 `.workbuddy`、output、私密env及node_modules；精简发布从干净main按白名单打包应用文件和本次前端产物。镜像仅包含不可变发布清单，不烘焙客户原始记录、运行库或凭据。
- 现场 Nginx 规则和完整容器定义尚未作为可复现发布配置入仓，不能用仓库早期模板覆盖现场。部分回滚配置仍在 `/tmp`，应转存受控持久备份并校验，不能当作长期归档。
- 知识业务目前按开发阶段明确授权暂时公网免登录读写，仍保留确认头、参数、版本冲突与幂等检查；这不是生产权限方案，不等于所有内部接口开放，不擅自增加账号体系。
- 已完成限定历史容器和镜像清理，不再执行早期清理名单；运行依赖、其他项目、数据卷、共享构建缓存和备份均保留。
- 2026-11-19 菜单路由修复：`public-scope.conf` 明确 Studio 菜单、API 管理页与 `quality` 走 12144，只保留试用会话到 12148；同时关闭各管理页压缩以便前缀替换。reload 后 `workflows`、`quality`、`traces` 页与 `tools`、`processors`、`mcp`、`scorers`、`workspaces` 列表均为 200，`quality` 根 307、`/agent/internal/quality` overview 200。回滚点为 `/tmp/scrm-studio-menus.M50DGP/public-scope.conf`。
- `/tmp` 下的回滚配置均为临时文件，尚未转存受控持久目录，服务器重启后不可依赖。

---

## 8. 当前进展与已知边界

### 代码状态（2026-11-19 核对）

`origin/main` 已推进到 `317af01f`，此前 5 个提交集中在部署与存储可运维性：

| 提交 | 内容 |
| --- | --- |
| `58632945` | 观测测试改用有界轮询，消除高负载偶发超时 |
| `eaaa1ca3` | 质量与评测记录支持门控式 PostgreSQL 存储 |
| `c128f17c` | 运行镜像移除框架源码与 source map，实测减约 135MB |
| `fa740e5e` | 构建清单加入 `@mastra/pg` 以支持门控 PG 存储 |
| `317af01f` | 将 `@mastra/pg` 声明为运行时生产依赖并更新锁文件 |

镜像精简后 `scrm/runtime` 仍由 tsx 从 `src` 启动，运行行为不变，代价是线上堆栈缺少源码行号映射。

本地上下文接入继续在 `feat/tc-cloud-readonly-context-20261119` 开发，保留原工作树未提交修改；不是从测试机镜像反向覆盖。`learner-context.ts` 只读调用现有客户、画像、来源、老师、购买、问卷六个 GET 接口，绑定只要求宿主 tenant/actor 与客户 wmId，staffUserid、conversationId 按能力可选。企微员工 UserID 沿用侧边栏 `await ensureContext(); wecomContext.value.staffUserid`，不使用后台 teacherUserId 冒充，不重复初始化验签；这些 tc-cloud 接口不附加 Authorization、X-Wecom-Ai-Session 或自选 tenant-id。

Runtime 配置默认关闭：只有 `SCRM_TC_CLOUD_CONTEXT_ENABLED=1` 且固定 `SCRM_TC_CLOUD_BASE_URL` 命中 `SCRM_TC_CLOUD_ALLOWED_ORIGINS` 的 HTTPS origin 白名单才创建远端提供器；请求不能指定 URL，拒绝重定向、URL 凭据与路径/查询参数。部署域名须使用同事确认的实际环境网关，不在业务代码硬编码。普通 Studio 试聊没有真实客户绑定，不自动请求客户接口。

中台开启 `SCRM_PLATFORM_UNIFIED_REPLY=1` 后，两角色执行共享核心。请求只可携带 `context: { wmId, staffUserid?, conversationId? }` 引用，不接受租户、actor 或事实正文。对象授权由已认证宿主解析器承担；缺解析器或服务不在名单时，引用请求在任何客户查询和模型调用前拒绝。仅部署方已明确将对象授权委托给该调用服务时，配置 `SCRM_TC_CLOUD_CONTEXT_AUTHORITY=gateway-delegated`、具体 `SCRM_TC_CLOUD_CONTEXT_DELEGATED_SERVICES` 与非空 `SCRM_TC_CLOUD_ALLOWED_BUSINESS_LINES`；不支持通配或默认业务线。此委托不是 tc-cloud 新增的权限接口，也不是企微前端员工ID自报即授权。现有网关的对象访问边界须在真实联调确认。

每个业务区块保留成功、缺失、冲突或失败状态，CommonResult 只有 HTTP 成功且 code=0 才算成功。完整购买响应上限 1 MiB、最多 2000 条，超过安全限额明确失败而非静默截成20条；送模型时再按问题筛选与2000字符预算裁剪并提供截断标识，不据部分记录做全部金额结论。金额保留分，null和未知状态不当0；手机号和原始内部ID不交模型，老师/商品只提供安全校验后的必要显示名。查询时间不是业务生效版本，购买记录不是课程权益或退款执行凭据。绑定事实不进入路由或长期记忆，带客户绑定的内容不默认写入观测正文。

上述为本地实现与合成验证范围，尚未提交、部署或真实网关联调。未接入聊天存档/媒体下载/实时班期或退款执行，不写企业标签或画像备注。

### 当前交付方式：先给教练审核（2026-11-19）

自动回复客户暂不实施。AI 智能生成的正文是供教练审核的客户口吻候选稿，不是已经发送的消息；`teacher-twin` 与 `teacher-assistant` 仍仅决定受众和语气，不充当交付权限。

当前人工入口（Studio 生成/合成流、统一 QA、中台共享核心、12089、统一工作流）由可信宿主设置 `deliveryMode: 'coach_review'`。公开正文不能指定此模式或提升读取权限。核心默认未指定时仍保持严格校验，供兼容回归使用，不表示恢复自动发送。

审核成功返回候选正文和 `reviewDisposition`：`mode: 'coach_review'`、`status: 'pending'`、`automaticSendAllowed: false`、候选是否实际存在、证据状态与固定原因码。策略命中、无证据、缺引用、模型建议人工确认不再清空已生成候选；在生成完成时展示固定“待教练审核 · 未发送”说明与候选正文。适配出口的展示文本和 `candidateText` 分开，后者是实际候选，不含提示栏。模型明确未产出候选时显示“暂无可审核候选”，不得用固定提示冒充生成正文。

证据不足仍只进行一次受控候选生成，不允许编造个人权益、退款到账、课程安排或执行承诺，不伪装证据充分；临时检索失败后若模型成功生成，显示无证据/来源不可用风险。真实模型故障、取消、身份错误和授权撤回仍失败关闭，不能伪造候选。凭据、联系方式、敏感身份字段及模型自造链接局部脱敏，原稿不得转存诊断或观测正文。授权范围、客户绑定与证据复验不因人工审核而关闭。

评测记录保留待审状态，不把候选当作已发给客户的助手消息加入后续历史；评分使用候选正文而非审核提示。无候选跳过评分，评分高低不改变人工审核状态，也不产生自动发送许可。Studio 的直接模型和中台模型两条路径保留界面展示，但下一轮提取历史时按审核 metadata 或固定待审提示前缀排除未批准的 assistant 候选，保留用户前问和已确认的旧对话。宿主在生成、展示或复验期间改变交付模式时撤销该轮结果，不能借中途切换去掉审核标记。以上改动尚未部署，服务器及页面实际生效另行验收。

### 已落地

- 四源自主选源 + 统一融合重排 + 引用复验
- 已接入四源模式的 Studio、统一引擎评测和新版中台双角色答复共用核心；旧 QA、生命周期执行及旧引擎评测仍有兼容路径
- 指南标题与原链接由服务端从原始元数据组装，模型不自造 URL
- 逐节点运行时 Langfuse 采集（`SCRM_LANGFUSE_ENABLED=1` 显式开启），默认不采集问答正文
- 知识管理已有草稿、版本、审核与旧管理发布链；发布／向量化可能产生 Embedding 费用，须明确确认。问答草稿编辑与当前四源 `LiveRagStore` 活动快照之间的发布生效流程尚未接通，不能把保存或旧管理发布成功视为四源回复已采用新版本
- 批量评测入口 `qa:batch`，支持实验关联与逐题落盘
- 质量与评测记录支持门控式 PostgreSQL 存储：只有 `SCRM_QUALITY_PG=1` 且连接串指向回环专库 `scrm_mastra_dev` 时才切换，与四源 RAG 库 `scrm_rag` 严格分离；未开门控时仍用 SQLite
- 运行镜像已精简：删除框架包 `src` 与全部 `.map`，实测减约 135MB

### 已知限制

- 原生 `datasets` 页面支持 JSON/CSV 导入（字段 `input`/`metadata`，可选 `groundTruth`），但**自有批量评测页面只接受固定 suiteId**（`course-regression`、`lesson-one`、`learner-week-0/1`），不接受任意 `datasetId` 或外部问题列表。导入数据集不等于可直接用自有统一执行器跑该题集，此适配尚未实现
- 原生导入不按来源 `case_id` 去重，重复导入会产生重复条目

- **图片/文件输入在统一核心中明确拒绝**，零模型调用，不支持转旧引擎兜底
- 旧 `qa.ts` 的 API/CLI 保留兼容，尚未全部迁移到统一核心
- 生产身份、租户权限、真实业务工具仍需 `tc-cloud` 协作，本地只跑固定开发身份
- 本次测试环境已启用 PostgreSQL 质量库门控；SQLite 兼容路径仍保留，各同事本地使用哪一后端需显式确认，不能混写或以目录配置代替PG开关
- 长期记忆与真实学员身份／班期／权益上下文尚未完成业务接线；本地主工作树已有部分只读学员上下文实现，但未包含在本次部署版本中
- 普通回复后的自动异步评价尚未接通；现有 Trace 采集与独立批量评测不等于每条回复已自动评分
- 四源核心保留 `production` 拒绝保护，当前为开发测试运行形态，公网可访问不等于已经具备生产多租户能力
- 实际知识草稿保存、开启观测后的真实业务 Trace、服务器重启恢复尚待验收；合成 Trace 写入与读回已通过，不能替代这些验证
- 真实业务回答质量依赖集中评测，不能用模型自检分数替代人工事实核验

---

## 9. 排错速查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 启动报 `ECONNREFUSED 12088` | Docker 或 RAG 容器未起 | 启动 Docker，等 `scrm-rag-postgres` healthy |
| 启动报 DuckDB 文件占用 | 已有实例在跑 | `netstat -ano \| grep 1208` 查 PID，不要重复启动 |
| 评测页批次为空 | 质量目录不对 | 显式传 `SCRM_QUALITY_DIR` 指向项目目录 |
| 页面显示"知识库不可用"或 `FLAT_QA_UNAVAILABLE` | 可能是代理路径、访问规则、请求参数、后端配置或数据库连接错误，不能只凭红框判断 | 先查实际请求路径、HTTP状态和安全错误码，再对比回环接口；只读检查配置，不公开凭据 |
| 回答返回 422 且 `text:null` | 触发输出策略或引用校验 | 看 `policyViolation` 的 `ruleIds` 与 `stage`，不要删词绕过 |
| 中台答复 502 | 可能是模型服务／网络异常、结果格式不符或适配失败 | 关联请求ID和 `rag.unified.summary`，区分核心状态与平台状态；不要直接重试付费请求 |
| 端到端变慢 | 需区分选源、所选来源并发召回、重排和生成耗时 | 看阶段摘要与调用计数，不把四源一概描述为串行检索，也不能未经对照就判为正常 |
| 测试机 Studio 菜单页 404 或指向旧实例 | 路由前缀落在错误的 upstream | 核对 `/etc/nginx/scrm-main-entry/public-scope.conf`：菜单与管理页应走 12144，仅试用会话走 12148 |
| 导入数据集后自有批测仍看不到题目 | 自有 `quality` 只认固定 suiteId | 属已知限制，不是导入失败；需先实现任意 datasetId 适配 |

---

## 10. 先读哪几份文档

按顺序，不必全读：

1. `scrm/README.md` —— 应用入口与各子项目索引
2. `scrm/runtime/README.md` —— 功能细节、安装启动、接口、限制（最长，按需检索）
3. `scrm/docs/agent-api/v1/README.md` —— 对外 AI 接口语义
4. `scrm/docs/agent-api/v1/openapi.json` —— 接口字段真源
5. `scrm/docs/agent-roles.v0.1.md` —— 两个 Agent 的职责与边界
6. `scrm/deploy/studio/README.md`、`scrm/deploy/workbench/README.md` —— 需要部署时再看
7. `.workbuddy/output/deploy-cutover-20261118.md` —— 测试机切换的完整记录、回滚点与未完成项（不随仓库分发，本机可见）

遇到与本文冲突的内容，以代码和更具体的子目录文档为准；发现偏差请直接更新本文。
