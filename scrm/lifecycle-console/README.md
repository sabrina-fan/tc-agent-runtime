# 252 生命周期评测台

Next.js 16 App Router＋React 19＋Tailwind 4＋官方 shadcn/ui（new-york / Zinc / Radix）。私有本地应用，独立pnpm workspace和锁文件，不修改其他worktree的依赖。

- 前端：`pnpm --dir scrm/lifecycle-console start`，固定 `127.0.0.1:12089`；先运行 `pnpm --dir scrm/lifecycle-console build`。构建期间暂停页面验收，构建完成后重启旧Next进程，避免旧进程引用新静态资源。
- API：`pnpm --dir scrm/runtime lifecycle:viewer --port 12088`；首页及/design-system重定向到新前端。Next服务端仅代理固定12088 API，保留来源/JSON/动作令牌校验，worker令牌不进浏览器。
- worker：现有冻结12086服务，UI改动不改worker、不重跑旧批次。
- 设计规范：本目录 DESIGN.md＋app/globals.css；可查看 `/design-system`。
- 新批次默认full-sop-v2：20轮原学员消息＋4条完整源SOP，按源时间排序。旧批次固定legacy-v1，保留20轮＋3条旧SOP及原结果。
- SOP缺失的原问卷/课堂/视频链接明确标为未收录，不提供假播放器或入口。原始资料及实际输入只保存在私有运行根，不放仓库。
- 复核显式保存至后端SQLite；未保存草稿留在浏览器且按批次/事件隔离。仅模拟发送，无真实企微投递。

组件来源：[shadcn/ui](https://github.com/shadcn-ui/ui)，MIT；交互原语Radix，图标Lucide。仅借鉴客服三栏工作区结构，不导入完整客服系统或虚构操作。
