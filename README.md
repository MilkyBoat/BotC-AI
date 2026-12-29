# BotC-AI

BotC-AI 是一个基于开源魔典 [bra1n/townsquare](https://github.com/bra1n/townsquare) 二次开发的血染钟楼在线游戏。它让真人和 AI 坐在同一张文字桌上：朋友可以开房入席，AI 补齐空位，也可以由 AI 说书人主持对局、处理规则裁定。对局使用你提供的标准剧本 JSON，角色、技能、票数和胜负由服务端规则确认；玩家和主持只看到各自有权知道的信息。

## 功能

- **开房与入席**：创建房间、加入空席、准备开局；每局按标准剧本决定角色和阵营。
- **白天流程**：并发私聊、公聊轮询、自由交流、提名陈述与回应、并发表决意向和逐席确认投票；阶段和时限由服务端统一推进。
- **规则与技能**：按标准剧本和角色版本处理对局规则；能自动执行的技能直接执行，复杂裁定由说书人处理并留下回执。
- **AI 同桌**：AI 可以补齐空位，也可以担任公开主持和私密说书人；不同席位和职责只看到各自需要的信息。
- **复盘与诊断**：按席位回看本人可见的发言、私聊、行动和结算；本机可显式启用开发者窗口，查看会话、工具调用、回执和魔典，并导出本机复盘报告。
- **文字优先**：手机和桌面浏览器共用同一套文字流程；语音、长局恢复和正式玩家界面仍在后续迭代中。

当前功能与验证边界见[交付路线](docs/delivery/README.md)，逐角色真实对局证据见[角色覆盖](docs/delivery/role-coverage.md)。

## 试用

需要 Node.js 24 和仓库锁定的 pnpm 11.25.0。模型配置放在本机 `.env`，不要提交到仓库。

先安装依赖并运行自动检查（不调用真实模型）：

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm check
```

准备 `.env` 中的 `BOTC_MODEL`、`BOTC_MODEL_BASE_URL` 和 `BOTC_MODEL_API_KEY`，然后在本机启动房间服务：

```bash
node --env-file=.env apps/server/src/main.ts './data/script/#黯月初升.json' \
  --rules './data/rule/roles.json' --players 10 --seed 1 --port 3000 --dsh
```

另开一个终端启动网页：

```bash
TABLE_SERVER_URL=http://127.0.0.1:3000 \
  corepack pnpm -C apps/web dev --port 5173 --strictPort
```

打开 `http://127.0.0.1:5173`，创建房间、入席并开局；开局后才会启动模型。加 `--developer` 可打开本机开发者窗口，加 `--all-ai` 可创建全 AI 本机试局。

## 剧本

仓库只追踪三份官方标准剧本的 JSON。自定义剧本和图片留在本机，开局时可指定自己的剧本路径：

- [暗流涌动](data/script/%23暗流涌动.json)
- [黯月初升](data/script/%23黯月初升.json)
- [梦殒春宵](data/script/%23梦殒春宵.json)

剧本格式、角色库和规则边界见[规则架构](docs/architecture/rules.md)；房间、档案和开发命令见[开发与运行](docs/development.md)。

## Wiki 资料抓取

规则资料工具放在 `tooling/wiki/`，从中文钟楼百科抓取指定角色并清洗成 Markdown：

```bash
corepack pnpm wiki:sync 钟表匠 共情者
corepack pnpm wiki:sync --script './data/script/#黯月初升.json'
corepack pnpm wiki:sync 共情者 --out .runs/wiki-check
```

- 默认写入 `data/wiki/<角色名>.md`，仅在本机保存，不提交到 Git。用 `--out` 可先写到临时目录核对，`--script` 可按剧本列出的角色下载。开局和自动检查都不需要下载 Wiki。
- 只抓取给出的角色页及其固定修订；页面里未生成的角色链接保留为官网地址，已有角色文件才改成本地相对链接。
- 清洗在 `tooling/wiki/cleaner.mjs` 的 `clean()` 中完成，不访问网络；`pnpm test` 用离线样本覆盖清洗、链接、请求和写入。

## 鸣谢

感谢 [bra1n/townsquare](https://github.com/bra1n/townsquare) 提供开源的在线魔典、城镇广场、投票和角色分发基础，感谢 Blood on the Clocktower 的规则、角色文本和社区资料作者。Blood on the Clocktower 的商标、角色图像和其他素材权利归各自权利人所有；本项目与 The Pandemonium Institute 没有隶属关系。

本仓库的许可条款以当前 [LICENSE](LICENSE) 文件为准；使用或分发前请先核对它。
