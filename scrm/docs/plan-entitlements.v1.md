# 套餐标准权益查询 v1

高阶、精英、战略三档权益以版本化目录提供给 Agent。两位 Agent 的提示词要求先查询相关档位，再回答明确的条款。课程 Skill 继续提供教学步骤。

数据来自 2026-11-06 读取的《2026二转产品价格体系》「宠物」工作表 A4:K6。用户随后确认战略档的「24」指 24 次集中答疑直播，目录版本为 `pet-partner-plans.2026-11-06.v2`。表内产品编号保存在 `sourceProductCode`，与 SCRM 商品或 SKU 的对应关系待核对。

| 查询 | 路径 |
| --- | --- |
| 查询全部三档 | `GET /local/course/v1/entitlements` |
| 查询战略档 | `GET /local/course/v1/entitlements?plans=strategic` |
| 对比高阶、精英 | `GET /local/course/v1/entitlements?plans=advanced,elite` |

本机 QA 在 loopback 上提供上述入口。`source.revision` 标明来源版本，`scope` 固定为 `standard-plan-terms`。`data.shared` 包含三档共同的课程、素材与供应链服务，`data.plans` 包含选中档位的价格、陪跑、工具与额外权益。工具 `getPlanEntitlements` 接受可选的 `plans` 数组。

`coaching.vipDays` 为陪跑答疑期，`courses[].updatesYears` 为课程更新期，素材库使用期单列。`coaching.liveQaSessions` 为 `null` 时表示次数待确认。`tools.dailyPublishLimit` 为 `null` 时表示套餐工具的发布辅助不限条数。

精英和战略的右侧说明另提终身更新或复训，战略的广告优先级也存在两种表述。相关字段保存在 `pendingConfirmations`，确认后发布新目录版本。

涉及个人购买和当前权益时，由已认证的 SCRM 查询返回学员的实际订单、商品版本、权益状态及生效时间。目录只接收套餐档位，输入个人标识时返回 400。
