# 同宠 SCRM Agent Runtime

本项目基于官方 Mastra main@`63c544741ddd62f7a43da74a462698da568d4497`。同宠应用独立放在本目录，提供「学员答疑助手」和「老师工作助手」，各自可切换公司百炼或个人 DeepSeek 模型路由。根 workspace 和 lockfile 已加入本应用依赖。

## 入口

- [新同事开发导览](./docs/onboarding.md)：项目定位、环境准备、首次启动、代码地图、端口与状态目录约定、协作规范与已知限制；新加入先读这份。
- [公司背景与背书资料](./docs/company-context/README.md)：资料判断、来源索引与两个Agent共用的公司背景提示词模块；历史材料不自动作为当前授权或效果证明。
- [项目现状](../PROJECT_STATUS.md)：分支/版本、已做与未做、环境和下一步。
- [两个Agent的独立AI接口v1](./docs/agent-api/v1/README.md)：由Runtime定义数字分身/老师AI助手的入参、出参和执行边界。
- [AI接口OpenAPI真源](./docs/agent-api/v1/openapi.json)：新协议字段、类型、状态、错误及辅助接口；当前为已静态核对的设计，尚未实现。
- [历史Java + Mastra设计](./docs/architecture/v0.1/README.md)：旧边界方案，仅保留参考，已由独立AI接口设计取代。
- [历史迁入说明](./docs/architecture/v0.1/04-migration.md)：仅供复用底层业务能力时参考；AI协议与编排按新设计实现。
- [基础QA使用](./runtime/README.md)：原生 Studio、CLI、本地API、路由切换、提示词和对照命令。
- [课程快照、查询接口与Tools](./docs/course-tools.v0.1.md)：本地同步3-1/L3课表，两个Agent均经HTTP调用三个只读工具；含真实模型测试与已知答复问题。
- [第一课40场景测评设计](./docs/quality/lesson-one.v2.md)：具体提问、逐轮预期、评分锚点、边界和来源；含8个三轮辅导。
- [图片输入与模型选型](./docs/image-input.v0.1.md)：两Agent看图、PNG/JPEG/WebP、多轮历史与三路固定题对照。
- [批量评测入口](http://127.0.0.1:12083/quality)：发起两个Agent评测、查看逐题回复、评分、Trace并保存复核；[运行说明](./docs/quality/v0.1/runtime.md)。
- [本机 Mastra Studio](http://127.0.0.1:12083)：顶部切两个业务Agent，底部provider/model切三个模型来源；临时会话记忆在服务重启后清空。
- [两Agent职责与输出](./docs/agent-roles.v0.1.md)：受众、语气、分段、素材、Java查询与发送边界。
- [图文视频回复重设计v0.2](./docs/reply-redesign/v0.2/README.md)：按tc-cloud源码评估输入、方案、素材、评审和发送；当前为待评审草案，尚未替换现有实现/契约。
- [数字分身角色/禁限正文](./runtime/prompts/teacher-twin.v0.5.md)与[课程工具规则](./runtime/prompts/teacher-twin-course-tools.v0.1.md)、[老师助手提示词](./runtime/prompts/teacher-assistant.v0.2.md)：分别对学员和老师说话。

- [第1课教学Skill](./course-skills/README.md)：两个Agent按需读取定位与四件套教学资料；QA与Studio同源，真实模型结果见验证记录。

## 逐步接入方式

先按独立AI接口设计实现Runtime入口和上下文，再选一项学员、课表、历史消息或素材查询能力，登记输入输出、权限、版本和验收案例，由工具适配器接入Java。AI编排、模型与评审在Runtime内定义。

Java提供业务查询、授权与发送。已有QA及课程快照Tools是原型；新AI协议尚未实现，真实Java业务、生产身份、通用记忆持久化与企微链路需要逐项接入验证；本地评测与Trace持久化已接通。

## 源码与环境

框架基线为 [Mastra](https://github.com/mastra-ai/mastra) 的 `63c544741ddd62f7a43da74a462698da568d4497`。从仓库根目录按 [Runtime 安装与启动](./runtime/README.md#安装与启动) 操作。
