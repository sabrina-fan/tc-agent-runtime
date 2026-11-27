# 公司 AI 工作台

本目录是生产单域名入口模板，默认域名 `airesp.tongchongpet.cn`，由宿主 Nginx 的 443 统一承载，不再使用独立 8443 Langfuse 入口。这里只同步本地模板，不代表生产已发布或验收。

| 路径 | 服务 |
| --- | --- |
| `/` | 工作台静态首页 |
| `/agent/agents` | 登录后的 Mastra Studio；聊天仍隔离到试聊实例 |
| `/agent/knowledge` | 登录后的四源知识管理；原生只读知识 API 兼容服务使用 `12129` |
| `/apps/2-1` | 2-1 金牌话术匹配 |
| `/skills/` | Skill 中心 |
| `POST /api/ai/v1/knowledge/2-1/search` | 中台检索，后端校验 Bearer Token 与 `rag:2-1:search` |
| `/api/ai/v1/agents/teacher-twin/answer`、`/api/ai/v1/agents/teacher-assistant/answer` | 中台答复接口，后端保留自身鉴权 |
| `/langfuse` | Langfuse Web，保留独立账号和项目权限 |
| `/langfuse/media/` | MinIO 签名媒体请求，bucket=`langfuse`、prefix=`media/` |

## 静态站点

在仓库根目录运行：

```sh
python3 scrm/deploy/workbench/prepare-site.py <暂存目录>
```

位置参数 `destination` 与旧调用方式保持兼容。脚本原样复制当前同域相对链接，也兼容旧的三个 localhost 入口以及 `/agents`，统一输出 `/apps/2-1`、`/agent/agents`、`/langfuse`；不会写入测试域名或 8443。输出包括首页、`styles.css` 和完整 `skills/`，发布根目录默认 `/var/www/scrm-workbench`。

## 宿主 Nginx

宿主的 `nginx.conf` 应在 `http` 内包含 `include /etc/nginx/conf.d/*.conf;`。安装布局：

| 本地文件 | 宿主目标 |
| --- | --- |
| `nginx.conf` | `/etc/nginx/conf.d/scrm-workbench.conf` |
| `nginx-http.conf` | `/etc/nginx/conf.d/scrm-workbench-http.conf` |
| `public-scope.conf`、`studio-locations.conf`、`admin-auth.conf`、`platform-answer.conf`、`langfuse.nginx.conf`、`langfuse-proxy.conf` | `/etc/nginx/scrm-workbench/` 下同名文件 |

只有前两份配置放进 `conf.d`。其余为特定上下文片段，不能被 `conf.d/*.conf` 重复自动加载。证书默认为 `/etc/nginx/cert/airesp.tongchongpet.cn_bundle.crt`，私钥为 `/etc/nginx/cert/airesp.tongchongpet.cn.key`。域名变更时，还需同步 `public-scope.conf` 的精确 Origin 映射、Compose URL 与应用自身 Origin 配置。

| 用途 | 回环端口 |
| --- | --- |
| Platform | `127.0.0.1:12146` |
| Management / Studio 配置读取 | `127.0.0.1:12124` |
| 公共隔离 Studio 试聊 | `127.0.0.1:12128` |
| 独立只读知识目录 API | `127.0.0.1:12129`，仅代理指定 GET 路径 |
| 话术应用 | `127.0.0.1:12121` |
| Langfuse Web / MinIO | `127.0.0.1:12084` / `127.0.0.1:12087` |

`/agent/`、知识概览和原生知识 API 统一采用生产 HTTPS Basic 管理登录。`public-scope.conf` 先匹配精确试聊路由，最后把认证后的其余 GET/HEAD/POST/PUT/PATCH/DELETE 管理请求转至 Management；不保留匿名通用 GET 放行。工具目录走 Management；memory 状态、线程及指定聊天仍走隔离试聊，不能被管理兜底抢先匹配。代理清除浏览器的 Authorization/Cookie，密码不传入 Runtime。Management 的同源、参数、删除限制、人工确认与幂等校验继续有效；通过网关不等于操作获准或模型执行已确认。`/agents` 等旧 Studio 根路径重定向至 `/agent`，Langfuse 的 `/api/project/<id>/visit` 不被 Studio 接管。

Studio 页面必须启用 `window.MASTRA_AUTO_DETECT_URL = 'true'`，自动使用当前 HTTPS 来源，并将 API 前缀设为 `/agent/api`。`studio-locations.conf` 在返回 HTML 时完成这项注入；不能只改 `<base>` 和静态资源前缀，否则浏览器会探测访问者自己的 `127.0.0.1:12124`，退回实例 URL 配置页。验收必须在新浏览器状态下确认两张 Agent 卡片实际渲染，而非仅检查 HTML/API 200。

`/agent/internal/rag/v1/overview` 由 Management 读取，使知识入口显示 SCRM 四源知识库、问答库和操作指南，而不是回退到原生图谱。管理条目、版本与当前启用索引是不同表，必须分别验收；导入管理库不自动发布或替换向量索引。2026-11-26 当前共享范围为 4,134 个问题、4,146 条答案、51 个待核问题、37 个缺少答案，另有 4,885 条旧资料管理记录；不得将其他测试范围整库复制。

原生知识 API 的指定路径仍仅允许 GET，并转发到独立 `12129` 服务；其他方法返回 405，供原生浏览兼容使用。认证后可将管理编辑/审批/发布请求转发至后端；发布和评测执行可能调用模型，仍须显式人工确认。未登录不可读取管理正文、版本、数据集和观测记录。

目录中原有 `scrm-workbench-*.socket/service` 是旧容器 Nginx 的 Unix socket 桥接记录，本方案不安装、不启用，亦不依赖旧测试 socket。不要与新宿主入口混用。

## 生产管理登录部署前置条件

本模板的管理登录变更尚须逐次批准才可部署。合并代码不会自动创建密码文件或重载 Nginx；缺少密码文件时管理请求会失败，禁止先单独发布 locations。

1. 使用独立生产账号，密码至少 16 个字符，由用户填写 Git 忽略、仅本人可读的本地私密配置；不得沿用测试或 Langfuse 密码，不放聊天、命令参数、仓库或镜像。由授权发布过程经受保护输入生成密码哈希，服务器只安装哈希到 `/etc/nginx/scrm-workbench/admin.htpasswd`。
2. 安装前核对实际 Nginx worker 用户和组，不假设一定是 `www-data`。哈希文件为 `root:<worker-group> 0640`，父目录必须允许 worker 穿越但不能读取其他私密配置；严格 umask 后显式设置权限。仓库只提供无秘密的 `admin-auth.conf`。
3. 先备份现网 Nginx 配置、认证文件及权限；成套暂存 `public-scope.conf`、`studio-locations.conf`、`admin-auth.conf` 和私密哈希。确认文件可被 worker 读取、执行 `nginx -t`，全部成功后才对实际主进程平滑重载；若任何步骤失败，恢复备份，不强行重启容器或数据库。
4. 验收管理页面及数据接口匿名/错密码 401、登录后页面 200、无效管理写请求进入后端校验、异源请求 403、凭据不传下游、试聊记忆隔离。首页、Skills、两个 H5 答复接口、话术应用、Langfuse 不继承此管理登录，保留各自原有鉴权。
5. 生产使用回环 TCP，不安装 `test-admin/` 的 socket 路径、ACL 脚本、service 或 timer。回滚前确认旧配置的匿名读取风险；恢复路径要先 `nginx -t` 再重载，不能只删除密码文件造成管理登录 500。

本地生产边界回归：`python3 scrm/deploy/workbench/test_production_admin.py`。只使用合成凭据与无外网本地 Nginx，不代替目标机凭据、文件权限及业务验收。

## 话术应用和历史服务

话术应用依赖与锁文件位于 `scrm/talk-match/`，在仓库根目录构建：

```sh
pnpm --dir scrm/talk-match install --frozen-lockfile --ignore-scripts
WORKBENCH_URL=/ pnpm --dir scrm/talk-match build
cp -R scrm/talk-match/.next/static scrm/talk-match/.next/standalone/.next/static
```

standalone 运行 `node server.js`，配置 `HOSTNAME=127.0.0.1`、`PORT=12121`、`TALK_MATCH_ORIGIN=https://airesp.tongchongpet.cn`、`SCRM_HISTORY_URL=http://127.0.0.1:12119`。历史服务只走内部回环，不通过本入口公开。

[历史服务入口](../../runtime/src/history-server.ts) 已打包进 [Runtime 镜像](../studio/README.md#构建镜像)。从镜像工作目录运行 `node --import tsx src/history-server.ts`，本机可运行 `pnpm --dir scrm/runtime history`。服务监听 `127.0.0.1:12119`，通过 `SCRM_HISTORY_DATABASE_URL` 读取独立 PostgreSQL 的会话、切片和 512 维向量，不再读取 SQLite。`SCRM_RAW_CHAT_DIR` 用于私有媒体清单及查询 embedding 缓存；离线源导入和原文摘要校验见 [Runtime 说明](../../runtime/README.md#历史话术-postgresql-迁移)。有效语义检索仍需私密模型配置或环境注入的 `BAILIAN_API_KEY`。公司配置使用 `SCRM_HISTORY_RANKING=trial-answer-v1`。快照、索引、媒体和凭据使用私有挂载。

## Langfuse 子路径与媒体

[Compose](./langfuse.compose.yml) 保留原 Postgres、Redis、ClickHouse、MinIO、Worker 和持久卷结构，删除或重建卷不属于入口迁移。私有 env 不进入仓库。Web 必须选用已核实在构建时生效 `basePath=/langfuse` 的 `4.74.0-subpath` 镜像；保留 `LANGFUSE_WEB_IMAGE` 必填以避免猜测镜像仓库。仅在容器运行时增加 basePath 环境变量不能修复普通根路径镜像，镜像构建和产物必须验证。

默认外部 URL（可通过对应变量覆盖）：

- Worker `NEXTAUTH_URL`：`LANGFUSE_URL=https://airesp.tongchongpet.cn/langfuse`。
- Web `NEXTAUTH_URL`：`LANGFUSE_WEB_AUTH_URL=https://airesp.tongchongpet.cn/langfuse/api/auth`。
- 媒体 `LANGFUSE_S3_MEDIA_UPLOAD_ENDPOINT`：`LANGFUSE_MEDIA_ENDPOINT=https://airesp.tongchongpet.cn`，不能带 `/langfuse`；bucket 为 `langfuse`，prefix 为 `media/`。
- 事件存储与媒体内部 endpoint 保持 `http://minio:9000`。

Nginx 将 `/langfuse` 和其 Web/API/静态路径原样传给 12084，不能剥离前缀。`/langfuse/media/` 原始路径及 `$http_host` 传给 12087，不做 rewrite，否则 S3 签名失效。`/api/project/<id>/visit` 是 4.74.0 的根相对兼容路径，内部改写到 `/langfuse/api/project/<id>/visit` 后传给 Web，由 Langfuse 自身校验会话与项目归属。

内部调用方如仍请求 `/api/public/...`，其内部 API proxy 必须将路径映射为 `/langfuse/api/public/...`，再转发到 12084；本公网入口不开放根 `/api/public` 别名。使用支持子路径的 SDK 时，直接把 base URL 配为带 `/langfuse` 的内部 Web 地址，并验证最终请求只含一个前缀。本目录不配置或启动内部 API proxy。

## 验证与回滚

本地先执行脚本到真实临时目录，核对三个入口 href、CSS 和 skills 文件完整性；可另以旧 localhost 首页作为输入副本验证兼容。部署前由运维核对宿主 Nginx 的 `http` include、`sub_filter` 模块、证书路径与端口归属，执行 `nginx -t`。本地模板同步不启动、停止或重建任何现有容器。

上线后另验 HTTPS、HTTP 跳转、Studio 白名单和拒绝路径、两种 Origin、Langfuse 登录/静态资源/visit、签名媒体上传下载、内部 `/api/public` 映射以及话术原会话。2026-11-26 已验证生产知识页、QA/指南统计、工具目录及管理页面浏览；模型问答、批量评测执行、知识编辑发布和外部媒体的端到端业务验收仍未完成，不能以页面返回 200 代替这些验收。

切换前备份原宿主配置与私有 env；如需回滚，恢复对应文件，先校验再由运维重载。不要删除 Langfuse 持久卷，也不要把旧 8443 容器自动恢复为当前方案的一部分。

## 测试管理入口：登录后读写

`test-admin/` 是测试机 Unix socket 布局的显式配置工具，不由生产 `prepare-site.py` 加载。合并本目录代码不表示给生产增加登录、放开权限或部署服务器。

`prepare.py` 接收当前测试机的三个配置副本，写到新的暂存目录，不修改输入、不连接服务器、不安装凭据、不调用 reload：

```sh
python3 scrm/deploy/workbench/test-admin/prepare.py \
  --scope /private/test-config/public-scope.conf \
  --locations /private/test-config/root-public-locations.conf \
  --knowledge /private/test-config/knowledge.conf \
  --destination /private/test-admin-staged
```

输入必须来自已确认的测试站点；`knowledge.conf` 要包含已有的概览代理和原生只读知识 API。工具拒绝覆盖已有输出，也拒绝重复添加认证。输出的四份文件分别安装到 `/etc/nginx/sites-available/scrm-development-studio/` 的 `public-scope.conf`、`root-public-locations.conf`、`admin-auth.conf`，以及 `/etc/nginx/sites-available/ai.tongchongpet.cn/knowledge.conf`。

- HTTPS Basic 登录覆盖 `/agent/` 及知识概览、原生知识 API，不能只锁 HTML 而漏掉数据接口。根路径兼容地址仍重定向到受保护的 `/agent/`。
- 认证后默认允许管理读写；工具注册目录优先走 Management，原有记忆、线程和聊天精确规则保留隔离试聊。Authorization/Cookie 不传入业务 Runtime，原同源、参数、幂等和人工确认校验不删除。
- 两个侧边栏 AI 答复接口、工作台首页、Skills、Langfuse 路由不加入管理认证。原生知识兼容 API 仍只允许 GET；问答编辑和发布使用 `/internal/rag/v1/` 管理接口。
- 密码在 Git 忽略、仅当前用户可读的本地私密配置中填写，不粘贴到聊天或命令参数。服务端只保存密码哈希到 `admin.htpasswd`，设置 `root:www-data 0640`；设置权限必须在严格 umask 生效后显式执行。代码不包含账户、密码或哈希文件。
- 浏览器使用原生账号密码框，不是 Studio 自带用户系统。需要退出时关闭相关浏览器会话或使用新的隐私窗口，避免误认为关闭页面等于注销。

授权部署前先备份以上配置、现有认证文件权限和运行基线，核对 TLS 与 `www-data` 可读性。执行真实 `nginx -t` 后，对实际监听443的宿主主进程平滑重载；先查 PID 文件及进程归属，不假设 `nginx.service` 活跃或重载共享容器。验收匿名与错误密码401、登录后200、无效写入进入业务400、异源写入403，以及侧边栏仍无需管理登录。不要用一次页面200代替编辑、发布或付费评测验收。

### socket 权限恢复

`restore-socket-acl.sh` 只处理列出的10个既有 SCRM socket，拒绝符号链接，不递归修改目录、证书或其他项目。它为缺失的 `www-data` 条目追加有效 `rw-`，保留其他条目及现有有效权限；若原ACL mask不允许读写则拒绝扩大mask，返回非零供人工核对。任何设置失败也会以非零状态结束。目标机须已有 `getfacl`、`setfacl`、`www-data`。部署前保存这些 socket 的 ACL 作为恢复依据。

在明确授权的测试机上安装为 `/usr/local/sbin/scrm-socket-acl`（root所有、0755），安装同目录的 `.service` 和 `.timer` 到 `/etc/systemd/system/`。核对单元后 `daemon-reload`，启用 timer 并手动执行一次 service。Timer 在开机20秒后及每30秒检查，socket 重建后的权限缺口可能持续约30秒；这是周期纠偏，不是原子重建或已验证的整机重启恢复。

回滚时禁用 timer、恢复原有单元和脚本、`daemon-reload`，再按备份还原精确 socket ACL。管理配置回滚也须先 `nginx -t` 再重载；只删除脚本不会撤销已追加的 ACL，只删除认证文件则会导致登录500。不得一并清除其他项目的权限。

### 管理实例与工具版本

工具数来自实际承载 `/agent/api/tools` 的管理实例，不由前端缓存或权限数量决定。测试现有管理端口12124已按单实例替换方式升级到 `d878b8d4` 的固定镜像；旧实例本地状态目录与另一个候选实例不同，不能只把上游改到候选端口。升级需保留原端口、挂载、环境和资源，停写备份状态目录与PG，再验证源码清单、知识计数和活动快照，失败恢复旧容器，不自动恢复共享PG。Langfuse继续启用；使用既有回环代理前核对项目及凭据相同，不关闭检查规避启动失败。

当前注册四个检索工具，加 `getPlanEntitlements`、`getCourseTimePolicy`、`searchLearnerMemory`。记忆工具仍返回 `not_connected`，方案条款工具不代表个人实际权益已接通。部署脚本、容器 inspect、备份和凭据留在私密发布目录，不入仓。

本地回归：`python3 scrm/deploy/workbench/test-admin/test_prepare.py`。真实 HTTP 在现成本地 `nginx:1.31.9-alpine` 容器中执行，禁止拉镜像及外网连接，不访问测试/生产服务器。该回归不等于目标机 systemd 重启、ACL 工具或业务评测验收。
