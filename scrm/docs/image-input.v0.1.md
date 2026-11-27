# 图片输入与模型选型 v0.1

2026-11-04，`feature/agent-image-input`，当前范围为本机 QA/API/CLI 和 Mastra Studio 两个老师 Agent。支持图片理解，不包含图片生成、音视频、Java/企微图片接收或生产部署。

## 使用

Studio 打开老师数字分身或老师助手，选择公司百炼 `qwen3.8-max`，通过聊天框的 Add attachment → Add a local file 上传图片，再输入问题。浏览器自带的附件入口保留；服务端只接受内联 PNG/JPEG/WebP，远程 URL 和其他媒体类型会明确拒绝。

CLI（Studio运行时加`--api`复用现有服务，避免两个进程打开同一观测数据库；不加时为独立模式）：

```sh
pnpm --dir scrm/runtime qa --api --agent teacher-twin --route bailian-qwen-max --image /absolute/path/account.png "按第一课点评四件套"
```

API：`POST http://127.0.0.1:12082/local/qa/v1/answer`，`Content-Type: application/json`：

```json
{
  "agentId": "teacher-twin",
  "routeId": "bailian-qwen-max",
  "question": "先读出昵称和简介，再给一个修改建议",
  "images": [{ "mediaType": "image/png", "data": "<图片的纯Base64内容>" }],
  "history": []
}
```

多轮追问在历史 user 消息中保留 `images`，assistant 消息只存文本；本轮 `images` 可省略。含历史最多4张，每张2MiB，API请求体最多12MiB。校验Base64编码、类型与文件签名；实际图像解码由模型适配链路处理，不承诺识别任意损坏图片。图片不写入业务评测结果或Trace正文，响应`imageInput`返回类型、字节数和SHA-256摘要，Trace过滤图片正文；Studio聊天图片保留在当前进程的临时Memory，重启清空。

错误：非法图片返回`INVALID_REQUEST`（QA字段校验）或`INVALID_IMAGE_INPUT`（Studio/模型传输校验）；数量超限`IMAGE_LIMIT_EXCEEDED`；纯文本路由`IMAGE_UNSUPPORTED_ROUTE`。备用路由同样校验，不静默去掉图片或切换未指定服务。

两个角色增加同一份图片观察规则`runtime/prompts/image-input.v0.1.md`，各自身份与教学Skill继续生效。分身`teacher-twin-v0.7-image-input`、助手`teacher-assistant-v0.5-image-input`；完整Prompt重新计算SHA，旧批次冻结记录不改写。

## 三条路线是两个模型系列

| 路线             | 当前模型             | 图片输入 | 当前建议                                     |
| ---------------- | -------------------- | -------- | -------------------------------------------- |
| 公司百炼         | qwen3.8-max          | 支持     | 账号/作业截图辅导主选                        |
| 公司百炼         | deepseek-v4-pro-0813 | 不支持   | 纯文字比较候选                               |
| 个人DeepSeek官方 | deepseek-v4-pro      | 不支持   | 纯文字比较候选；与公司路线分开统计服务和账号 |

这是能力匹配的初步选择，不是完整质量排名。公司和个人DeepSeek是不同服务路线，不应当作两个独立架构模型；实际版本仍记录响应模型名。文档于11-04核对：

- [Qwen3.8-Max模型能力](https://help.aliyun.cn/zh/model-studio/qwen3-8-max)：Image/Text/Video输入，Text输出。
- [百炼DeepSeek模型能力](https://help.aliyun.cn/zh/model-studio/deepseek-v4-pro)：Text输入与输出。
- [DeepSeek官方模型表](https://api-docs.deepseek.com/quick_start/pricing/)：V4-Pro不支持Vision；`deepseek-flash`支持Vision，但本次未新增该路线。

## 评测证据

- 旧三路基础对照：各3个合成文字问题，见`verification/2026-11-02-qa/comparison.md`。当时Prompt与当前版本不同，不能与后续第一课成绩拼成排名。
- 第一课40场景/56轮及批量页主要验证公司Qwen。模型评分未业务校准，当前40题没有完成三路同版横评。
- 本次固定4个第一课场景（两角色各2个、含两组三轮）×3路线；另有7个Qwen图像场景（清晰图、JPEG/WebP、多轮追问、定位冲突、模糊图、图中指令和老师内部点评）。程序绘制的合成图保留生成源码与实际文件，未使用真实学员资料。
- 原始记录、逐项观察与限制见本轮验证报告。固定小样本仅支持发现问题和初步选型，业务老师仍需校准并补真实脱敏场景。
