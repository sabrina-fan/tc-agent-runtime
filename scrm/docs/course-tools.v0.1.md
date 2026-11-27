# 课程快照、本地查询接口与老师助手 Tools

状态：2026-11-03，本机原型已实现，老师助手沿用11-02验证，数字分身接入另记本轮验证；采用用户选择的快照同步方式，未实时连接SCRM。这是本机验证接口，不改动新的AI接口设计真源。

## 数据与同步

输入是SCRM测试环境「L3标准课程模板」的实际GET读回。第0—8周共29个正课格、12项加餐、55天作业、69个已有链接。完整文件仅保存在仓库外的`~/.local/share/scrm-agent-runtime/l3-course-snapshot.json`，权限0600；不提交含访问码的资料链接。

```sh
pnpm --filter @tongchong/scrm-runtime course:sync --from /absolute/private/path/scrm-get-response.json
pnpm --filter @tongchong/scrm-runtime dev
```

同步器只读取用户指定的导出文件，不读取Chrome凭据，也不请求SCRM。验证字段后原子替换本地快照；输入文件或快照不可用时明确报错，不静默切回示例数据。SCRM后续修改不会自动更新，需重新导出并执行同步。可通过`SCRM_COURSE_SNAPSHOT_FILE`指定另一个仓库外私密文件。

课程字段和本地结果结构以[runtime/src/course-contract.ts](../runtime/src/course-contract.ts)为真源。每周固定七天、每天最多一个正课。无正课日的作业从此前导入到老师备注中的星期标记提取，按原星期返回；这种存储归组不证明教学依赖关系。正式课程业务接入时应单独提供每日任务字段。

## 本地接口

固定监听`127.0.0.1:12082`，无生产身份/租户鉴权，不支持浏览器跨域请求；只用于本机验证。课程接口仅允许GET，不能更新课程。Studio服务端的tools通过HTTP读取这些接口。

课程模板统一通过 `GET /local/course/v1/templates` 查询。

| `view` | 用途 | 其他参数 |
| --- | --- | --- |
| `summary` 或省略 | 快照来源、可用周次、正课格数量 | 无 |
| `week` | 某周七天的正课、加餐和每日作业 | `week`，0—52 的整数 |
| `search` | 按完整或部分正课名查周次和星期 | `query`，1—100 字符 |
| `lesson` | 单课目标、课前基础、作业、备注和资料 | `week`、`weekday`，周一为 1、周日为 7 |

`/schedule`、`/search`、`/lesson` 兼容旧调用。三档标准权益由[套餐权益接口](./plan-entitlements.v1.md)查询。

成功响应为`{ok:true,source,data}`。`source`含`mode:local-scrm-snapshot`、模板名称/阶段、源revision、源更新时间、快照同步时间和`resourceAccess:not-verified`。没有从模板推断任何学员个人学习状态。

周课表每天返回`lesson`（可能为null）、`homework`（可能非空）和`extraLessons`。单课详情含`followUpAssignments`，仅为同一存储格内按星期记录的其他日期任务，不能据此推断学习上的依赖关系。资料目前是原表链接，尚未证明权限、可播放或完整正文。

错误响应为`{ok:false,code,message}`：

| 状态     | code                      | 语义                                 |
| -------- | ------------------------- | ------------------------------------ |
| 400      | `INVALID_COURSE_QUERY`    | 周次/星期/搜索输入不合法             |
| 404      | `COURSE_WEEK_NOT_FOUND`   | 快照未提供该周，无法确认实际安排     |
| 404      | `COURSE_LESSON_NOT_FOUND` | 已知周次该日未配置正课；仍可能有作业 |
| 503      | `COURSE_DATA_UNAVAILABLE` | 快照未同步、权限不符或数据损坏       |
| tool错误 | `COURSE_API_UNAVAILABLE`  | 本机API未启动、超时或响应不符合契约  |

```sh
curl 'http://127.0.0.1:12082/local/course/v1/templates?view=week&week=1'
curl 'http://127.0.0.1:12082/local/course/v1/templates?view=lesson&week=1&weekday=3'
```

## 三个 tools 与执行

两个Agent均已注册这三个工具。数字分身读取结果时移除内部老师备注、课程链接及素材/视频URL，保留名称/标识；当前快照没有已验证的学员素材授权。老师助手保留内部查询原结果。不会向模型预先注入整张课表，模型看到工具描述与参数结构后自行选择。输入只允许周次、星期或课名，不允许指定任意URL、模板/租户、凭据或写入动作。

| 模型看到的tool名称    | 接口        | 典型问题                            |
| --------------------- | ----------- | ----------------------------------- |
| `getCourseWeek`       | `/templates?view=week` | 第1周周四没有正课，还需要什么作业？ |
| `searchCourseLessons` | `/templates?view=search` | 基础投放课在哪周？                  |
| `getCourseLesson`     | `/templates?view=lesson` | 第1周周三要交什么？有什么素材？     |

只给课名的问题通常先search再lesson；已经给周次和星期时可直接lesson。结果经Zod校验后回传模型。工具HTTP地址由服务器配置且仅允许127.0.0.1；每次查询8秒上限、禁止重定向，不存在对资料URL的自动抓取或媒体生成。

两个Agent均最多4个模型步骤，允许“识别→查找→读详情→最终答复”；模型SDK重试0，总截止时间60秒。数字分身保持当前导师口吻、短消息分段及禁限规则；命中禁限主题时不调用工具继续解释。CLI/API返回`toolCalls`、`toolResults`和`stepCount`；只取最后一步文本作为答复，防止混入查询前的临时猜测。Studio原生工具事件同样可查看调用参数和结果，流式界面仍由原生Studio管理。

老师助手Prompt版本`teacher-assistant-v0.3-course-tools`由原v0.2角色正文与`course-tools.ts`查询规则组合，`promptSha256`覆盖组合后的实际内容。公司模型/个人模型的路由选择保持原规则，本次真实测试只用了公司百炼Qwen，没有自动备用。

## 验证与局限

- 12项工程测试通过：真实HTTP、文件快照、Mastra QA与Studio模型入口，含无正课日作业、缺周/缺课、不可用状态、只读接口、角色/路由隔离、最后一步输出与4步预算。付费模型仅在测试外层HTTP边界模拟。
- 隔离副本恢复旧的单次模型请求限制后，搜索→详情→回答测试以`MODEL_UNAVAILABLE`失败；正式实现恢复后通过，证明回归能捕获不能继续读取工具结果的问题。
- API全量核对9周、29正课、55天作业、12项加餐与69个链接，数量与SCRM导入结果一致。
- 公司Qwen真实6题复测中工具选择6/6符合预期，包括按课名连续调用、缺第9周数据和未接入个人进度；小样本不代表稳定识别率或业务验收。
- 首轮曾出现一次不调用tool就编造课名，以及把缺周资料理解成没有课程；已补查询规则、区分错误语义并复测。当前仍观察到答复额外推测无课日作业与后续课程的关系，保留为质量问题，未标记业务正确或自动发送可用。
- 资料链接可用性、正文理解、生产身份/权限、多租户、实时同步及发送未验收。

真实测试的问答、完整工具结果和Token明细仅写仓库外`~/.local/state/scrm-agent-runtime/course-tool-evaluation/`，权限0600；仓库内验证记录仅保留脱敏结果与限制。

重跑真实6题（会调用公司已配置模型）：

```sh
pnpm --filter @tongchong/scrm-runtime course:evaluate
```

脚本逐题保存实际调用与答复；工具选择不符合预期时非零退出。回答语义仍需人工审阅，不把关键字命中当作业务验收。
