# 2-1 金牌话术匹配 Skill 接入指南

业务后端可以通过这个接口检索与学员问题相关的 2-1 试听课历史话术。接口返回脱敏片段和案例来源，供老师参考。

## 接口与鉴权

| 项目 | 值 |
| --- | --- |
| 请求方式 | `POST` |
| 地址 | `https://ai.tongchongpet.cn/api/ai/v1/knowledge/2-1/search` |
| 请求格式 | `Content-Type: application/json` |
| 鉴权头 | `Authorization: Bearer <服务 Token>` |
| Token 权限 | `rag:2-1:search` |

测试联调使用检索专用的 `search-test` 凭据。请向接口负责人领取 Token，通过业务后端的密钥配置注入 `SCRM_2_1_SEARCH_TOKEN`，并在服务端发起请求。

## 请求参数

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `question` | 字符串 | 是 | 学员问题或待匹配的话术，去掉首尾空白后为 1–4,000 字符 |
| `topK` | 整数 | 否 | 返回的片段上限，取值 1–10，默认 5 |

请求体仅接受上述两个字段，大小上限为 32 KiB。提交与检索相关的文字即可。

## 调用示例

从已注入 `SCRM_2_1_SEARCH_TOKEN` 的环境执行以下命令。

```bash
printf 'Authorization: Bearer %s\n' "${SCRM_2_1_SEARCH_TOKEN:?请先注入检索 Token}" |
  curl -sS --include --fail-with-body --max-time 15 \
    -X POST 'https://ai.tongchongpet.cn/api/ai/v1/knowledge/2-1/search' \
    --header @- \
    --header 'Content-Type: application/json' \
    --data '{"question":"三天试听课的直播入口一般什么时候发？","topK":1}'
```

## 成功响应

HTTP `200` 返回如下结构。以下内容仅用于演示字段。

```json
{
  "requestId": "req_demo_search",
  "knowledgeVersion": "2-1-trial-demo-v1",
  "retrievalVersion": "trial-answer-v1",
  "results": [
    {
      "rank": 1,
      "excerpt": "这次试听的直播入口会在开课前发给学员。",
      "sourceRef": {
        "knowledgeVersion": "2-1-trial-demo-v1",
        "caseId": "case_demo_01",
        "fragmentId": "fragment_demo_01"
      }
    }
  ]
}
```

按 `rank` 展示 `excerpt`，同时保留每条结果的完整 `sourceRef`，便于定位案例。接口返回的片段最多 1,000 字符。收到 `results: []` 时，可提示「暂无匹配的历史案例」。当期课程安排、学员权益和业务政策以对应业务系统为准。

## 常见错误

| HTTP 状态 | 处理方式 |
| --- | --- |
| `400` | 检查 JSON 格式、字段名和参数范围 |
| `401` | 检查 Token 是否正确注入，以及请求头是否使用 `Bearer` |
| `403` | 核对服务 Token 是否拥有 `rag:2-1:search` |
| `413` / `415` | 缩小请求体或将 `Content-Type` 设为 `application/json` |
| `429` | 请求繁忙，按响应头 `Retry-After` 等待后重试 |
| `500` / `502` / `503` / `504` | 记录响应头 `X-Request-Id` 和状态码，交给接口负责人排查 |

联调时先用示例确认返回 `200`，再用业务问题核对召回的话术及案例来源。
