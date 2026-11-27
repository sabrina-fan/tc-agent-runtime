# 本地学员资料与个人权益模拟 v0.1

2026-11-10。本机只读模拟，不连接订单系统，不改变生产权益。数据与导出表位于仓库外私有目录。

此前只有 `/local/course/v1/entitlements` 三档标准条款查询。本次增加按固定学员查询的模拟资料及权益，继续复用 `pet-partner-plans.2026-11-06.v2`，不维护另一套数值。

## 当前252测试学员

群名包含“S5战略252”，本地先按战略合伙人配置；证据类型 `group-title-assumption`，`productionVerified=false`。学员ID复用测试集稳定匿名learnerId，不是Java生产用户ID。会员开通状态、实付金额、订单、实际有效期、剩余次数均未知；不从群名日期推算到期。

标准条款使用当前冻结目录，历史档位与历史条款尚未核对：`historicalStateVerified=false`。标价不是实付，套餐总量不是剩余量，更新期、素材期和VIP陪跑期分别返回。待确认条款保留，资源访问 `not-verified`。

## 接口

固定回环地址 `127.0.0.1:12085`，拒绝跨站Origin，无生产身份鉴权，仅用于本机实验。

| 请求                                                      | 返回                                             |
| --------------------------------------------------------- | ------------------------------------------------ |
| `GET /health`                                             | 状态、模拟来源及版本                             |
| `GET /local/student/v1/students`                          | 匿名学员清单、营期及档位                         |
| `GET /local/student/v1/students/{studentId}`              | 学员资料、档位线索和未知业务字段                 |
| `GET /local/student/v1/students/{studentId}/entitlements` | 本学员模拟档位及标准条款、未知有效期/实付/剩余量 |
| `GET /local/course/v1/entitlements`                       | 原有三档标准目录                                 |

个人接口来源 `local-student-mock`、`simulated=true`，包含fixture/catalog版本、内容哈希和asOf；个人权益scope为 `simulated-student-entitlements`，内嵌标准条款仍为 `standard-plan-terms`。

未知学员404；未知档位返回 `standardTerms=null`，不默认高阶；非法查询400，写请求405，无效fixture启动失败。显式配置模拟有效期时按本轮asOf评估；未知日期保持未知。

## 使用

```sh
# 仓库根目录；首次从已有252线索生成匿名数据，不覆盖已有文件
pnpm --dir scrm/runtime student:mock --command seed
# 导出完整三档Markdown/CSV权益表和该学员权益JSON，无模型调用
pnpm --dir scrm/runtime student:mock --command export
# 启动只读接口，固定12085
pnpm --dir scrm/runtime student:mock --command serve
```

默认根 `~/.local/state/scrm-agent-runtime/camp-251-252-2026-11-10`，可用 `--root` 切换；数据和导出表在 `mock/`，目录0700、文件0600。修改 `mock/students.json` 后重启，实例只加载一次冻结快照。

QA服务可用服务器选项 `studentFixtureFile` 或启动环境 `SCRM_STUDENT_MOCK_FILE` 挂载相同GET接口；公开问答请求不能传任意学员ID或注册工具。

## Agent与回放

`createStudentMockTools` 提供 `getStudentProfile/getStudentEntitlements`，服务器绑定学员ID，工具无学员参数。经真实HTTP读取，并校验返回的学员ID和版本；错人、错版本、HTTP失败均返回不可用。

`camp:experiment --command run --student-mock` 显式启用新工具与模拟说明，每题传自己的历史时点。fixture/catalog/Prompt版本进入新manifest；在途fixture变化拒绝继续本题。原497段实验保持冻结；在原根启用新选项会拒绝混跑，后续模型对照须使用独立实验根、记录Langfuse。

本次验证经过独立服务、QA挂载、营期临时服务三条实际HTTP路径；覆盖三档、未知档位、未知学员、只读、额外参数、标准目录兼容及历史有效期。正常Mastra QA工具结果已实际进入后续模型请求，错人和错版本被拒绝；仅付费模型外层HTTP使用合成响应。未新增公司模型调用，不宣称业务正确率或生产部署。
