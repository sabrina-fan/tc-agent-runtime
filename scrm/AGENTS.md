# 同宠 SCRM 本地应用区

适用范围：本目录及子目录。用户当前指令优先；框架包仍遵循各自最具体的上游 AGENTS.md。

- 先读根 PROJECT_STATUS.md 和本目录 README，再加载当前任务需要的设计/接口，不通读上游所有 examples/reference。
- AI Runtime定义两个Agent的接口、上下文、工作流、模型路由、评审、方案与执行记录；Java只提供可信业务身份/权限、业务事实、素材授权和发送等底层能力。可沿用统一登录/网关，但不继承旧Java AI架构或AI DTO。
- `docs/agent-api/v1/openapi.json` 是新AI接口字段真源（设计阶段，尚未实现）；`docs/agent-api/v1/README.md`说明语义。旧architecture/v0.1和reply-redesign/v0.2保留为历史，不约束新AI接口。
- 本目录是自有业务区，默认不改上游 packages、examples、官方文档站、根依赖配置或锁文件；需要改时按具体任务和最具体 AGENTS.md 验证。
- Node 安装/脚本/工具统一 pnpm；环境准备采用仓库声明版本，避免全局升级。不得执行上游 npx preinstall；本项目已验证用ignore-scripts安装、再显式pnpm build:core，必要生命周期脚本按目标包单独核对。
- 稳定性、恢复与隔离需对实际版本验证。设计、合成样例、工程联调、真实 AI、部署和业务验收分别登记。
- 凭据仅放私密环境；11-02用户已授权本Runtime使用公司百炼与ai-relay个人DeepSeek直连，具体私密路径见应用README，接口与日志不能输出内容。文档与fixtures不含真实聊天/个人记录；旧Java/Milvus及其他被搁置事项不自动恢复。
- 外部图片/视频生成遵守用户2026-11-02授权规则；内置 image_gen 在用户已要求生成图片的任务范围内按当前规则执行，不自动回退外部 API。本项目当前不配置任何图片/视频生成工具。
- Java 与 Runtime 的修改范围、工作树、端口、数据库和交接文件独立登记；已有其他任务改动不得覆盖。
- origin 当前是 Mastra 官方公共仓库，不向它推送公司业务、文档或凭据。尚未创建或配置公司私有远端。
- 后续对框架/应用作实质改动前使用独立 feature 分支；main 保留用户指定的上游基线，避免把自动拉取和业务迁移混在一个步骤。

## 小它跨项目架构图维护

修改小它 commerce-seller、followup-suggester、模型、提示词、商品工具、MCP、追踪或相关配置后，完成任务前同步更新 BOOMAI 的 `docs/architecture/xiaota.md`、对应节点和源码索引。Markdown 是内容源，HTML 是生成物。核对运行配置与代码默认值的区别，勿记录密钥或真实对话。
本机在 TC 仓库根目录执行 `python3 ~/boomai/boomai-material/scripts/xiaota-architecture.py --tc "$PWD" --write`，再将 `--write` 换成 `--check` 校验。在其他目录使用该工作树根目录的绝对路径。跨仓库缺失时明确报告未同步的内容，不要仅刷新指纹。
