# Java 接手工作包

准备状态：等待业务源迁入、实际版本与工作树分配。以下是后续工程交付要求；本轮没有实现或启动这些服务。

先读项目 PROJECT_STATUS.md、适用 AGENTS.md、本设计 README、02-lifecycle-security、03-api、OpenAPI 和迁入后的 actual-source-map。不要把原 main 或历史审查树当成已分配开发树。

## 修改范围

- wecom：ReplyExecutionPort、旧执行器与 Mastra RuntimeClient 的路由、task generation/runId、dispatch outbox、结果对账/候选落库、老师端原协议状态映射、审核/发送新鲜度。
- ai：AI Business Facade、task grant、context 聚合、五个只读工具；封装现有权限、知识检索和内部凭证。
- user/system：仅补门面确实需要的只读字段/鉴权适配，优先复用课程、学情、归属和素材权限；不要复制事实数据库。
- 修改 api/server 跨服务 DTO 和 Feign 时同时检查消费者；每个 server 是独立进程。
- 共享 OpenAPI 不由本工作包直接改，向协调方提出契约变更；不要修改 Node Runtime 和其他任务前端文件。

## 第一段交付

1. 标出实际入口/现有任务状态与新契约的映射，明确 Java 任务和 outbox 的事务边界。
2. 实现短期服务身份、按任务 grant、每次工具访问复核，以及不会返回临时访问 URL 的资源引用。
3. 以合成 Runtime fixture 完成创建→轮询→复核→候选保存；验证同代次重复投递、新消息过期、权限撤回和重启重读。
4. 对接真实 Runtime 后跑相应工程案例；真实模型/业务回放在依赖和授权满足后继续。

验收：同 `(tenantId,taskId,generation)` 一份执行与候选；Runtime SUCCEEDED 不直接发送；人工修改后再校验；未知回执不重发整批。提交实际 SHA、迁移脚本、命令、适用 E 案例、未覆盖和下一步，写入 [Java交接](./handoffs/java.md)；协调方局部更新项目状态。

工作树/数据库/端口/凭据未分配前不启动服务，不覆盖共享开发配置。工程检查与业务验收分开登记。
