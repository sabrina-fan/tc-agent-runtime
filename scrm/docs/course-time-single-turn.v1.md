# 3-1课程时间独立单轮专项

用户于2026-11-10确认：直播上课通用时段为中国时间20:00–22:00。历史通知中的课程/课件更新时间不是直播时段；该确认没有补齐星期、指定日期排期、回放状态或改课权限。

实现入口：src/course-time.ts、prompts/course-time.v1.md、fixtures/course-time-single-turn.v1.json、src/course-time-evaluate.ts（均在scrm/runtime）。可信时间口径由只读HTTP接口提供，答疑先调用getCourseTimePolicy。事实按课程版本隔离，未知版本不默认3-1。

每个用例独立调用现有QA HTTP入口和Qwen路由，服务端构造history:[]，不传学员ID/画像，不配置Memory，不调用学员状态Agent或历史RAG。对外单轮请求schema只接受caseId/question，拒绝history、memory、studentId及调用方referenceText。

测试包含4例：原学员问题、上午更新与直播混淆、希望改到下午、误认明天必有课并索要回放。原问题只从私有冻结输入读取，仓库不复制真实聊天。规则断言覆盖直播时段、真实查询、上午误认、改课承诺、伪造链接及部分回放/周次误推；通过规则不代表完整业务通过。

运行：根目录 `pnpm --dir scrm/runtime course:time-eval`。证据写到私有 `~/.local/state/scrm-agent-runtime/course-time-single-turn-2026-11-10/<timestamp>`。每轮最多4例、每例6个模型步骤，无自动重试/备用模型；本次实际每例2次模型请求。同步失败保留结果，使用 `pnpm --dir scrm/runtime course:time-eval --sync-only --root <原运行目录>` 补记，不重跑模型。

本次初测v1与收紧回放/日期推断后的v1.1复测各4例、各8次实际模型请求，均完成Langfuse输入/输出/用量及事件评分读回。复测4例时间与边界断言通过，老师业务验收仍待进行。

结果以single_turn只读批次进入现有评测台，显示独立用例、测试学员及记忆关闭状态。记录仅是展示投影，不写生命周期账本/学员记忆/收件箱，也不向学员发送。原冻结worker和旧错误答复保留；本专项没有热更新或部署原生命周期服务，新口径需在后续新生命周期版本接入。
