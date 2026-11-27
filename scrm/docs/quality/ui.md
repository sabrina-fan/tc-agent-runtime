# 批量评测界面规范

2026-11-04，`feature/evaluation-ui-refinement`，仅本机 Studio 界面调整。

沿用 Mastra Studio 设计系统，规范与可查看组件示例在 `packages/playground-ui/src/ds/` 的 Storybook；启动入口是 `packages/playground-ui/package.json` 的 `storybook` 脚本。颜色、字号、间距、圆角与反馈样式的权威值在 `packages/playground-ui/theme/`，业务页不另建一套。

- 配置区：单一 Card，四项选择按宽度从一列、两列到四列排布；批次名称另起一行，与唯一主操作对齐。
- 历史批次：共享 inset Table，名称与所属测评集分层；数字右对齐，状态使用语义 Badge。窄屏只在表格内部横向滚动。
- 单题详情：对话与评分、执行证据、人工复核三页签；复核草稿切换页签与刷新后保留。长文本换行，证据节点按需展开。
- 使用 Field、Select、Input、Button、Badge、Table、Tabs、Collapsible、Notice 现有组件，交互状态与键盘语义由共享组件处理。
- 正常、加载、空结果、错误、禁用、运行中和停止中沿用真实接口状态；不触发评测来演示页面。
- 页面采用单一纵向滚动容器；平板、窄屏保留可读字号，不靠缩小文字容纳表格。

未改评测题目、评分标准、Agent Prompt、执行链路、历史数据或生产服务。
