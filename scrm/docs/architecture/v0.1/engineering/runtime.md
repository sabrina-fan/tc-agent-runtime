# Mastra Runtime 接手工作包

准备状态：框架源码已克隆至 scrm-agent-runtime/main@63c54474；应用位置为 scrm/runtime，尚未创建运行 package。等待用户指定首项业务源与实现分支。以下是后续工程交付要求；不是本轮已创建的 Node 服务。

先读 PROJECT_STATUS.md、本设计 README、01/02/03、OpenAPI、Java 门面 fixture 与实际源映射。模型接入时读取当前 ai-relay；现有 API key 搁置事项需要用户恢复后才处理。Node 依赖安装、脚本与工具统一 pnpm。

## 修改范围

- 只修改已分配 Runtime 工程及自身工程验证材料，建议模块见 01-architecture。
- 自有任务账本/job/event/call ledger 与 Mastra 官方 adapter 分开，不假定配置数据库就已具备任务可靠性。
- Java 真源/对外 API/发送逻辑不在本工作包范围；共享契约变更先交协调方。

## 第一段交付

1. 核验并锁定 Node、Mastra、PG adapter、模型 SDK 版本和 pnpm lockfile；验证所选版本的 RequestContext/认证/恢复/存储 API，记录版本依据。
2. 实现内部任务 API、身份范围、持久化幂等入队、lease/fencing、取消、快照/事件与累计预算。先接合成模型和 Java 工具 fixture。
3. 构建 teacherReplyV1：确定性 context→受限 Agent 工具循环→结构化候选→确定性校验→结果保存。首期只允许五个只读工具，禁止模型修改授权范围。
4. 外部 SDK 的自动重试关闭，预算控制器统一管理；恢复只读步骤可能再次计费，调用账本可审计。grant 不进入 snapshots/Trace。
5. 对接 Java 门面后验证同代次幂等、重启、旧 worker 迟到、取消、预算与租户隔离；真实模型回放依业务资料/配置恢复后继续。

验收：返回契约规定的结果/证据/版本/用量；全部未知不伪造；关闭跨会话自动记忆写入；默认没有发送、退款、改权益和图片/视频生成工具；直接 SDK/自定义路由和 Trace 查询都有资源范围校验。

交付实际 SHA、schema 迁移、运行方式、依赖与 capability、适用 E 案例和故障证据，写入 [Runtime交接](./handoffs/runtime.md)。不得用设计静态校验替代真实数据库/框架/模型联调。生产环境、端口与发布授权未明确前不部署。
