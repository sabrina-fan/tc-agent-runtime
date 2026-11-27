# 公司 Mastra Studio 测试部署

Studio 测试容器监听公司机 `127.0.0.1:12083`。内置三个试聊 Agent，通过回环调用已部署的中台答复 API。服务 Token 由 Studio 后端从私有文件读取。试聊支持文本与进程内会话，答复由中台生成后整段展示。

## 正式跨环境运行配置

同一份 Runtime 代码支持开发、测试和 production；正式业务路径按必需配置、知识快照及会话一致性检查，不因 `NODE_ENV=production` 一概拒绝。实验服务 `live-rag-server.ts` 仍为本地用途，不作为生产入口。

生产无密码模板见 [production.env.example](./production.env.example)，Linux同机启动定义见 [production.compose.yaml](./production.compose.yaml)。模板不是可直接运行的完整配置，必须先由部署方填写数据库连接、模型密钥和正式 H5 来源；需绑定学员会话时还必须启用并配置正式聊天 OAuth 接口。服务端凭据和 H5 精确来源是不同接入分支，不要求 H5 新增 Token。不得提交填好的私密配置。

Compose不包含数据库和Langfuse，需先按各自受控定义部署，再检查回环端口可达。部署环境通过 `SCRM_PLATFORM_IMAGE`、`SCRM_MANAGEMENT_IMAGE`、`SCRM_STUDIO_IMAGE` 指定经过验证的不可变镜像引用；三个镜像来自同一源码版本，不能写浮动标签。每个角色的env文件分别填写，示例默认路径为 `/etc/scrm/platform.env`、`management.env`、`studio.env`。未启用studio时仍为模板插值提供经核准的镜像引用；只有 `--profile studio` 才启动该服务。宿主资源与状态目录须预先建立并设置容器node用户所需权限，不能依赖Docker自动创建root目录。只读根文件系统和临时目录限额需通过最终镜像验证，如有native库写入需求，应精确追加可写挂载，不改为全盘可写。健康检查失败会标记unhealthy，不会自动实现故障切换或回滚。

### 同机进程与挂载

| 角色 | 入口 | 回环端口 | 主要挂载 |
| --- | --- | --- | --- |
| platform | `node --import tsx src/platform-server.ts` | 12146；课程子服务使用操作系统分配的临时回环端口，不需要固定公网放行 | 正式规则、指南材料与清单、课程快照只读；模型/聊天/观测配置只读；独立质量状态目录可写 |
| management | `node --import tsx src/studio-server.ts` | 12144、12145 | 同一版本只读资源与凭据；独立管理质量状态目录可写 |
| studio（按需） | `node --import tsx src/platform-studio.ts` | 12148，目标12146 | 仅该服务所需的后端Token文件；预构建静态资源随镜像 |

Linux 同机部署保持 Runtime 的 host 网络和数据库/观测回环映射；应用自身仍监听127.0.0.1。不能把 bridge 容器内 localhost 当成宿主机。当前数据库专库名和知识范围键沿用既有契约：RAG为 `scrm_rag`、质量PG为 `scrm_mastra_dev`，知识租户键 `local-development` 是现有索引范围标识，不代表员工已认证，也不因上生产自动改名。迁移数据必须保留并核对该范围，不向测试活动索引写入生产数据。

生产显式配置 `SCRM_REPLY_POLICY_FILE`、`SCRM_GUIDE_MATERIALS_FILE`、`SCRM_GUIDE_MANIFEST_FILE`、`SCRM_RAG_DATABASE_URL`，不依赖 `.workbuddy` 目录；课程快照通过 `SCRM_COURSE_SNAPSHOT_FILE` 指定。规则和指南版本应与实际发布资料、活动快照匹配，不能由运维手工修改ID或数量求通过。文件需对容器运行用户可读；私密文件按0600或等效ACL处理，宿主root:0600文件不会自动让容器node用户可读，必须按实际UID安排所有权和只读挂载。

每个写入进程分别设置 `SCRM_QUALITY_DIR`，例如platform和management使用不同受控目录。即使启用质量PostgreSQL，DuckDB仍需要独立可写目录，不让多个进程同时持有同一文件。生产模型密钥从显式环境或 `SCRM_SECRETS_FILE` 获取，不回退个人Home配置。

### Langfuse接线

启用时设置 `SCRM_LANGFUSE_ENABLED=1`，并显式指定 `SCRM_LANGFUSE_CONFIG` 所在的私密配置。该文件包含 `LANGFUSE_BASE_URL`、`LANGFUSE_PUBLIC_KEY`、`LANGFUSE_SECRET_KEY`、`LANGFUSE_PROJECT_ID`。内部URL仍使用 `http://127.0.0.1:12136`（兼容代理）或经验证的本机入口，保持Runtime的loopback约束；运维访问Langfuse使用正式HTTPS域名，两者可以同时存在。Langfuse不可用不应假报观测已送达，需检查本地队列、日志及补传结果。

### 初始化、验收与回滚

1. 部署前固定代码提交和镜像digest，核对网络、正式域名、权限、端口、资源版本与密钥文件是否齐备。采用已核验镜像依赖和静态产物，不在共享服务器全仓安装编译。
2. 在隔离的生产数据库初始化schema/pgvector，导入已批准资料并建立活动知识快照；导入不等于自动发布。管理启动可能执行迁移，先备份并核对版本兼容性，不能新旧版本并写共享状态。
3. 先启动数据库与Langfuse配套组件，再启动platform、management和按需studio。生产平台执行无模型资源预检；确认健康和业务就绪结果，不用仅端口监听判定可用。
4. 通过回环和HTTPS分别验收两个AI路由、来源拒绝、管理访问、媒体地址、Langfuse内部API；聊天未配置时绑定会话请求必须明确失败，无会话老师通用提问不强制依赖聊天。
5. 真实模型、聊天读取及观测写入验收需单独批准，先完成本地合成回归再集中执行，不自动重试收费调用。确认业务输出、引用、风险状态及trace，而不只看HTTP 200。
6. 失败时停新版本写入，恢复已登记的旧镜像和配置；数据库不兼容时使用经过验证的一致备份恢复，不让旧镜像直接写不兼容新库。保留镜像、数据及配置回滚记录，不自动删除。

本节描述配置与发布流程，不代表测试机或生产机已更新；各环境仍需正式配置和现场验收。开发模式保留原默认路径，生产模式不静默读取开发资源。

### 本地验证记录（2026-11-26）

- 主线Runtime类型检查通过；隔离PostgreSQL/pgvector联合回归共1219项，1218通过、0失败、1项因Windows无符号链接权限跳过。外部网络由回环守卫禁止，模型与聊天接口使用合成响应，不读实际密钥。
- Linux Docker internal网络下，候选完整源码只读挂载到既有依赖镜像，最终9项通过：资源预检、平台health/ready、老师答复、学员OAuth查档与答复、PG检索/embedding/重排、归档篡改拒绝、错误来源拒绝、供应商429无草稿、管理原生API启动。模型供应商域名仅映射到隔离容器内TLS模拟器。
- Compose执行 `config --no-env-resolution --quiet` 语法验证通过，未执行生产Compose启动。九项容器测试使用root且挂载候选源码，不是非root、只读根文件系统的最终发布镜像验收；Studio可选适配进程、本轮真实Langfuse实例及实际生产业务依赖未做联合验收。
- 测试中临时脚本清单哈希与schema归一化不一致曾导致预检拒绝，修正合成测试材料后复跑通过；未放松业务快照校验。最终镜像和正式凭据配置、HTTPS入口、真实聊天与供应商业务验收仍需单独批准执行。

## 统一 main 三角色发布准备（2026-11-20，尚未部署）

本文早期 12082/12083、容器 Nginx 和两镜像归档章节是历史流程，不能覆盖当前测试机定义。当前路由、12144/12146/12148、两项已固定 digest 的 Nginx 代理与不动其他项目边界，见 `scrm/docs/onboarding.md` 第 7 节。代码合并不等于部署，本轮不自动 Jenkins、不进行真实付费调用。

## 构建镜像

先由发布负责人完成两树语义合并、验证并固定 main SHA；本脚本不会合并或提交。三张镜像均由同一干净 main 构建，继承完整 SHA 的 OCI revision 标签：

| target | 默认入口 | 测试机职责 |
| --- | --- | --- |
| `management` | `node --import tsx src/studio-server.ts` | 管理、知识、评测，12144；还启动 QA API，须保留独立的 `SCRM_QA_PORT` |
| `platform` | `node --import tsx src/platform-server.ts` | 双角色中台，12146 |
| `studio` | `node --import tsx src/platform-studio.ts` | 试聊适配，12148，目标12146 |

管理和试聊目标都含同版本新版 playground 静态产物，但入口不同，不能把 `studio` 的默认命令当管理服务使用。构建阶段显式安装 playground 依赖闭包；生产依赖重新安装阶段仅保留 Runtime 依赖，静态网页由构建阶段复制。所有目标保留 Runtime 的 `src`，去掉框架 `src` 与 source map；专用 dockerignore 必须排除敏感 `.env`、`.workbuddy`、output 和数据库文件，构建前逐项核对。

```sh
# 默认只输出命令，不运行 Docker、SSH 或付费请求
python scrm/deploy/studio/prepare-unified-release.py
# 负责人在合并验证后的干净 main 显式执行，输出目录须预先存在且在仓库外
python scrm/deploy/studio/prepare-unified-release.py --execute --output /controlled/releases
```

脚本构建 `local/scrm-management:<sha12>`、`local/scrm-ai-platform:<sha12>` 和 `local/scrm-ai-platform-studio:<sha12>`，核对 OCI revision 与默认命令后生成同包三镜像的 `image.tar.gz`、`SHA256SUMS`、`release-manifest.json`。本地 `--load` 可能没有 registry RepoDigest，清单分别记录实际 Image ID 和 RepoDigests，不能把 tag 冒充 digest。清单的配置摘要、回滚点初始为空，须在远端验收后补齐，不含密钥。

### 固定依赖复用的精简发布（避免再次全量构建）

`lean.Dockerfile` 不运行 pnpm、框架编译或前端构建。仅当锁文件、Runtime package 与依赖 workspace 源码相对 `317af01f` 均未变化时，允许复用 `local/scrm-platform:317af01f` 的生产依赖；实际 Image ID 必须是 `sha256:2b0dc0dce7fa7b133856c99a5636d95a3b63435a1b6089fe58a87286162e7604`。脚本核对 ID，输出的每条构建命令也包含执行前 ID 校验，不能单凭 tag 认定基线。

```sh
# 默认只检查 Git 依赖差异并打印计划
python scrm/deploy/studio/prepare-lean-release.py
# 干净 main 已提交发布定义，且本机持有固定依赖镜像时准备；不会运行构建
python scrm/deploy/studio/prepare-lean-release.py --prepare --output /controlled/releases --playground-dist /controlled/playground-dist
```

脚本从 `git archive HEAD` 取得完整 Runtime `src/fixtures/prompts/web/package.json` 和课程 skills，而非手工覆盖少数文件；保留 CLI、自动 seed fixtures 和 PostgreSQL/DuckDB 依赖，只排除 `.test.ts/.test.mjs` 与 source map。前端必须由负责人提供本次同一 main 构建产物；其文件哈希独立记录，不把产物哈希冒充 Git 来源证明。输出 `context.tar`、`SHA256SUMS` 与含源码/依赖逐文件哈希的 `release-manifest.json`，并打印三角色构建命令。

中间 stage 只导出依赖白名单，最终从相同版本 `node:24.11.1-bookworm-slim` 新建，避免“继承旧镜像后删除文件但旧层仍占空间”；最终应用源码全部来自当前提交，旧 Runtime `src/fixtures/prompts/web` 不进入镜像。框架仅复制 `package.json/dist/node_modules`，不复制旧框架源码或旧 playground。管理与试聊共享当前前端，platform 不含前端。OCI 标签记录完整 main revision、依赖基线与源码/依赖清单哈希。此为可复现依赖复用发布，不是重新从源码编译所有依赖；基线镜像和前端产物必须归档保留。

准备成功不代表构建或部署验收；最终依赖导入、native 模块、静态资源、敏感路径与三角色就绪检查仍按下列清单执行。禁止因全量构建 OOM 而重跑 `prepare-unified-release.py --execute`。

### 负责人受控执行清单

1. 只读核对三个容器的 image/command/端口/挂载、env-file 与命令行覆盖项。完整 inspect、启动定义和私密 env 只在测试机 root 专用0700备份目录内保存为0600，禁止回传仓库或打印环境。保留中台 `SCRM_LANGFUSE_ENABLED=1` 覆盖、配置与策略只读挂载、非 root、host 网络、内存限制和 `unless-stopped`。新目标默认 `NODE_ENV=production`，本轮测试须显式沿用现场 `NODE_ENV=development`；不删除或绕开生产鉴权和四源 production 保护。
2. 先 dry-run 列出需要暂停的确切写入者、状态目录/SQLite/DuckDB/PG 库及快照恢复步骤。候选只读 GET 不等于启动只读：管理入口会初始化知识资源，质量服务可能启动 worker、存储适配器可能建表。禁止以真实共享质量库或原可写挂载并行启动候选；预验收用合成资源与隔离临时状态/专库，或在维护窗口停止旧写入者后顺序验证。
3. 同一维护窗口暂停所有相关写入者，再做 QA/质量状态与 PostgreSQL 的一致备份；SQLite 使用受控 backup API 或在停写后连同 WAL 正确归档，DuckDB 关闭后备份，PG 使用 `pg_dump`，需要时同时备份角色定义。`scrm_rag` 与 `scrm_mastra_dev` 为不同库，分别事务快照不天然跨库一致，需全体相关写入者停写确保同一恢复边界。备份留服务器受控目录，记录校验和并在隔离库验证可恢复；不要复制正在写入的单个主文件。
4. 校验归档后加载三镜像，对比三个 Image ID、revision、非敏感配置摘要与回滚点；执行最终镜像内依赖导入/静态资源/无框架源码及敏感路径检查。构建尚未实测，不能仅凭 Dockerfile 断言生产依赖完整。
5. 不改现有入口配置，原端口逐角色 stop/保留旧容器并禁用其 restart/启动新容器，不能同时启动共享挂载的回滚容器。确切 `docker run` 参数由受控现场 inspect 重建，不能照抄旧模板。失败时停止新写入者，按确认的数据兼容性恢复旧容器；数据迁移不兼容时须走已验证的一致快照恢复，不盲目混用新库和旧镜像。
6. 仅做无模型验收：12144 管理静态资源与列表/质量只读 GET、12146 `/health` 和 `/ready`、12148 静态资源与 `/api/agents`，再检查既有 HTTPS 管理/试聊入口与证书，禁止 POST 生成、向量发布、评测或真实 Trace 写入。就绪失败不得登记成功。具体管理内部 API 前缀及鉴权沿用现场，不把401改成免鉴权来求200。
7. 前后对照宿主 Nginx、`hr-nginx`、其他项目与两个已升级项目代理的 container ID/image/StartedAt，以及本项目入口配置hash；不得覆盖现场路由或代理。两个代理必须保留 `nginx@sha256:caf4e1e032a20f9c3c5e28fc7f25ffd768ad8677b4975c54193075997b3a97e3`。只登记本项目三角色发布结果，保留旧镜像/容器/备份，不自动清理。

旧 `verify-and-finalize.sh` 会 SSH 调用旧归档器，其 `release-archives.py` 固定检查五个历史容器、两镜像并删除过期归档，**不适用于本轮三角色发布，禁止调用**。本轮采用独立 `scrm-unified-<sha12>` 目录与 manifest，不覆盖旧归档状态，也不执行旧 cutover 或 `incremental-sync.sh`。

## 发布验收与归档

将两张镜像打在同一个 `image.tar.gz` 中。发布时把校验过的镜像包和仅记录该文件的 `SHA256SUMS` 存到公司服务器 root 专用的 `/data/image-opt-20261112/releases/scrm-<发布 ID>/`。两张镜像如果使用不同提交，发布 ID 用两段各 12 位的短 SHA，中间用连字符连接，中台在前。

切换容器后，用下面的入口运行原有发布验收命令及其参数。验收命令成功退出后，服务器会复查容器版本、就绪状态以及本次和上次的归档，再登记当前版和上一版并清理更旧的已登记发布包。

```sh
bash scrm/deploy/studio/verify-and-finalize.sh "$revision" "$verification_command" "${verification_args[@]}"
```

在服务器执行 `sudo /usr/local/sbin/scrm-release-archives plan` 可查看当前、上一版和待清理记录。归档清理失败时会保留待清理记录，修复后可重跑验收入口。手工回滚并验收后也用同一入口登记恢复的版本。

## SSH 试聊

```sh
ssh -N -L 127.0.0.1:12111:127.0.0.1:12083 tc-vps-124.223.54.81
```

打开 [公司测试 Studio](http://127.0.0.1:12111/agents)。从代理切换器进入学员答疑助手、老师工作助手或 2-1 历史案例问答。

## 公司域名

2026-11-11，正式证书已装到公司源站。源站通过 HTTP 跳转、HTTPS 证书、Basic 登录和三 Agent 浏览器试聊验证。公网 HTTP 跳转到腾讯云 DNSPod 拦截页，HTTPS 握手被重置。运维需在腾讯云控制台确认实际阻断原因，解除后复测公网。 [腾讯云阻断排查](https://cloud.tencent.com/document/product/243/20220)

| 入口 | 用途 |
| --- | --- |
| `https://ai.tctazhuyi.cn/` | Mastra Studio，试用账户走 HTTPS Basic 登录 |
| `/api/*` | Studio 自己的浏览器接口，沿用该登录 |
| `/api/ai/v1/*` | 预留给中台服务接口，待独立网关接入后开放 |
| `/history` | 历史案例应用独立发布 |

1. DNSPod 的 `ai.tctazhuyi.cn` A 记录指向公司服务器 `124.223.54.81`。
2. 公网 443 由 `hr-nginx` 容器提供。其宿主配置 `/opt/hr-approval-bot/nginx.conf` 包含本域名的独立 [HTTPS 配置](./ai.tctazhuyi.cn.conf)。公网 80 由 `creator-agent-http` 提供，其宿主配置 `/etc/nginx/ssl/creator-http.conf` 包含本域名的 [HTTP 跳转块](./ai.tctazhuyi.cn.http.conf)。两份宿主配置为单文件绑定挂载，部署或回滚时保留文件 inode。
3. 证书链、私钥与 Basic 登录哈希保存在 `/etc/nginx/ssl/ai.tctazhuyi.cn/`。私钥归 root 所有，权限为 `0600`。登录哈希为 `root:101`、`0640`。本次 TrustAsia 证书有效期至北京时间 2027-02-09 11:59:59，证书到期前由运维替换。
4. [systemd socket](./scrm-studio-ingress.socket) 将容器 Nginx 的 Unix socket 连接转发到 Studio 的 `127.0.0.1:12083`。socket 权限为 `root:101`、`0660`，目录权限为 `0710`，[转发服务](./scrm-studio-ingress.service) 使用动态用户。
5. 配置变更后在各自入口容器内运行 `nginx -t`，再执行 `nginx -s reload`。验收 HTTP 跳转、公开 HTTPS 证书、匿名访问 401、登录后三个 Agent 试聊，以及预留路径与历史应用路径 404。

如需回滚，移除两份入口配置中标记为 `ai.tctazhuyi.cn Studio` 的区块，校验后平滑重载对应容器，再停用 `scrm-studio-ingress.socket` 与 `scrm-studio-ingress.service`。Studio 容器可单独停止。
