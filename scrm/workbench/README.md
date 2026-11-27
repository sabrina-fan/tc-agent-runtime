# 企业 AI 工作台

首页是独立的静态应用目录。根目录执行以下命令后，打开 [本地首页](http://127.0.0.1:12117/)。

```sh
python3 -m http.server 12117 --bind 127.0.0.1 --directory scrm/workbench
```

应用目录由 [index.html](./index.html) 维护。业务应用在上，「2-1 金牌话术匹配」已链接到 [Next.js 本机应用](../talk-match/README.md)。研发与运营在下，展示「Agent 中心」（Mastra Studio）、「评测中心」（Langfuse）和「Skill 中心」。新增应用放在对应分类的 `ul.app-grid` 中。

[Skill 中心](./skills/index.html) 收录可复用能力及下载入口。每个 Skill 使用独立目录，接入说明放在 `SKILL.md`。首个 [2-1 相似话术检索](./skills/trial-reply-matching/SKILL.md) 复用现有中台检索 API，业务侧通过已授权的服务端调用。

[设计系统](http://127.0.0.1:12117/design-system.html) 使用与首页相同的 [样式变量和卡片](./styles.css)。桌面每行可容纳三张卡片，窄屏自动换行。卡片先展示 16:9 封面，再展示名称和用途。入口、空态和未配置卡片采用不同的语义元素。

公司地址由发布脚本生成，详见 [公司部署](../deploy/workbench/README.md)。
