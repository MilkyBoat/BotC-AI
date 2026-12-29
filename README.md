# BotC-AI

BotC-AI 是一个让真人和 AI 同桌游玩的血染钟楼文字游戏。朋友可以开房入席，AI 补齐空位，也可以由 AI 说书人主持对局、处理规则裁定。对局使用你提供的标准剧本 JSON，角色、技能、票数和胜负由服务端规则确认；玩家和主持只看到各自有权知道的信息。

## 当前本机原型

- **开房与入席**：创建房间、加入空席、准备开局；每局按标准剧本决定角色和阵营。
- **白天流程**：并发私聊、公聊轮询、自由交流、提名陈述与回应、并发表决意向和逐席确认投票；阶段和时限由服务端统一推进。
- **规则与技能**：按标准剧本和角色版本处理对局规则；能自动执行的技能直接执行，复杂裁定由说书人处理并留下回执。
- **AI 同桌**：AI 可以补齐空位，也可以担任公开主持和私密说书人；不同席位和职责只看到各自需要的信息。
- **复盘与诊断**：按席位回看本人可见的发言、私聊、行动和结算；本机可显式启用开发者窗口，查看会话、工具调用、回执和魔典，并导出本机复盘报告。
- **文字优先**：当前是本机文字桌；后续先做电脑浏览器的在线基础版，再适配移动端和语音。

## 技术架构

- **通用规则引擎与 JSON**：引擎提供共用机制；角色技能、桌规和胜负条件由版本化 JSON 声明驱动，合法候选、状态变更和胜负由服务端规则确认。
- **持续会话与工具交互**：同一局同一席位（换角仍在原席）持续复用一条 DeepSeek Harness 主线，公开主持和私密裁定各有独立主线；模型通过受权工具读取当前职责材料并提交动作，权限、受众和回执由服务端校验。参见[Agent 运行与权限](docs/agents/harness.md)。
- **剧本提取与校验**：标准剧本 JSON 支持导入和校验；角色规则可从剧本中的技能文本、图片和本机 Wiki 资料离线提取为 JSON，校验后入库使用。提取和回放结果不替代真实模型或真人试局验收。

当前功能与验证边界见[交付路线](docs/delivery/README.md)，逐角色真实对局证据见[角色覆盖](docs/delivery/role-coverage.md)。

## 试用

需要 Node.js 24 和仓库锁定的 pnpm 11.25.0。模型配置放在本机 `.env`，参考无秘密的 [.env.example](.env.example) 创建并填写你所用网关的真实模型 ID、API 根地址和密钥；不要提交真实密钥。`data/wiki/` 同样只保存在本机。

```bash
cp .env.example .env
```

先安装依赖并运行自动检查（不调用真实模型）：

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm check
```

正常启动固定使用仓库锁定的 DeepSeek Harness 和独立公开主持，只绑定本机回环地址。强烈建议开局前显式下载本机 Wiki 资料，给 AI 补上角色玩法和细节；可跳过，下载失败也不影响启动；房间服务不会联网抓取 Wiki：

```bash
corepack pnpm wiki:sync --script './data/script/#黯月初升.json' --missing-only
```

启动房间服务：

```bash
node --env-file=.env apps/server/src/main.ts './data/script/#黯月初升.json' \
  --rules './data/rule/roles.json' --players 10 --seed 1 --port 3000
```

另开一个终端启动网页：

```bash
TABLE_SERVER_URL=http://127.0.0.1:3000 \
  corepack pnpm -C apps/web dev --port 5173 --strictPort
```

打开 `http://127.0.0.1:5173`，创建房间、入席并开局；开局后才会启动模型。加 `--developer` 可打开本机开发者窗口，加 `--all-ai` 可创建全 AI 本机试局；`--help` 可查看当前参数。

## 剧本

当前仓库只追踪三份官方标准剧本的 JSON；本机可指定自有标准剧本路径。网页剧本库、上传自动解析和《瓦釜雷鸣》支持均见[交付路线](docs/delivery/README.md)：

- [暗流涌动](data/script/%23暗流涌动.json)
- [黯月初升](data/script/%23黯月初升.json)
- [梦殒春宵](data/script/%23梦殒春宵.json)

剧本格式、角色库和规则边界见[规则架构](docs/architecture/rules.md)；房间、档案和开发命令见[开发与运行](docs/development.md)。

## 本地 Wiki 资料

角色参考保存在本机 `data/wiki/<角色名>.md`，不随仓库分发；房间服务不联网抓取 Wiki。玩家如何获得本人角色资料及按角色 ID 和页码用 `botc_role_wiki` 按需查询，见[玩家策略](docs/agents/player-policy.md)。缺少某角色页时仍可正常开局。

`tooling/wiki/` 的同步工具会访问中文钟楼百科抓取角色页；只有显式运行它才会抓取 Wiki：

```bash
corepack pnpm wiki:sync 钟表匠 共情者
corepack pnpm wiki:sync --script './data/script/#黯月初升.json' --missing-only
corepack pnpm wiki:sync 共情者 --out .runs/wiki-check
```

- 默认写入 `data/wiki/<角色名>.md`，仅在本机保存，不提交到 Git；`--missing-only` 只下载本地缺页，默认行为仍是刷新给定角色页。用 `--out` 可先写到临时目录核对，`--script` 可按剧本列出的角色下载。
- 只抓取给出的角色页及其固定修订；页面里未生成的角色链接保留为官网地址，已有角色文件才改成本地相对链接。
- 清洗在 `tooling/wiki/cleaner.mjs` 的 `clean()` 中完成，不访问网络；`pnpm test` 用离线样本覆盖清洗、链接、请求和写入。

## 鸣谢

感谢 Blood on the Clocktower 社区贡献的规则、角色文本、讨论资料与工具经验。Blood on the Clocktower 的商标、角色图像和其他素材权利归各自权利人所有；本项目与 The Pandemonium Institute 没有隶属关系。

本仓库的许可条款以当前 [LICENSE](LICENSE) 文件为准；使用或分发前请先核对它。
