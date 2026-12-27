# Evolving

让真人和 AI 在同一桌玩出一场**精彩的社交推理对局**。朋友可以扫码上桌，AI 补齐空位，也可以由 AI 说书人主持。首版以手机文字对局为主，同时支持桌面。对局从用户提供的标准剧本 JSON 开始。

我们希望真人被 AI 的表现惊艳，会主动找某个 AI 私聊，会因为它的一次试探、承诺或反制改变自己的判断，复盘时还能指出哪一步让局势转向。AI 玩家各自争取胜利，行为可以谨慎、冒险、合作或欺骗。AI 说书人在规则允许的范围内调整节奏和信息难度，让玩家有机会查证、反驳和反制，也尊重他们已经争取到的优势。

**当前优先交付一场能让真人检验这些行为的最小对局。** 先打通规则候选、各席可见信息和复盘。同步准备够用的手机与桌面文字入口，随后用真人试局决定先改策略、主持、规则还是界面。

## 当前状态

当前交付是[本机联机文字可玩版](docs/06-delivery/milestones/local-text-table.md)。可用标准剧本开房、入席，进行公聊、双方同意后的私聊、规则行动、提名投票和按席复盘。DeepSeek Harness 可托管 AI 空席和独立的私密说书人。

《黯月初升》已有十席联机整局回放；真实模型新局已验证到首个白天。真实模型整局、真人混桌体验和手机跨设备联机仍待验收。

## 本机试用

需要 Node.js 24 和仓库锁定的 pnpm 11.25.0。先安装依赖、运行自动检查（不调用真实模型）：

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm check
```

要用真实模型开桌，在本机 `.env` 配置 `BOTC_MODEL`、`BOTC_MODEL_BASE_URL`、`BOTC_MODEL_API_KEY`。从仓库根目录分别启动房间服务和网页。以下端口可换成未占用的端口，两个命令中的房间服务端口须一致。

```bash
node --env-file=.env apps/server/src/main.ts './data/script/#黯月初升.json' \
  --rules './data/rule/roles.json' --players 10 --port 3000 --dsh
```

```bash
TABLE_SERVER_URL=http://127.0.0.1:3000 \
  corepack pnpm --filter @evolving/web dev --port 5173 --strictPort
```

打开 [本机房间入口](http://127.0.0.1:5173)，创建房间、就绪并开局。开局才会启动模型。默认随机抽取阵容，复现指定阵容可加 `--seed 1`。无密钥的替身验证、裁定须知及本机开发者窗口见[房间联调指南](docs/06-delivery/tasks/NET-001.md#本地启动与联调)。不对外网开放本机调试入口。

## 从这里开始

| 要做的事 | 入口 |
| --- | --- |
| 领取任务和了解模块边界 | [任务地图](docs/06-delivery/README.md) · [模块说明](docs/04-modules/README.md) |
| 理解产品流程与验收 | [产品交互](docs/01-product/README.md) · [质量与验收](docs/05-quality/README.md) |
| 修改规则、房间或网络接口 | [系统架构](docs/02-architecture/README.md) · [共享契约](docs/03-contracts/README.md) · [剧本导入与规则模块](docs/03-contracts/scripts.md) |
| 修改运行层、记忆、玩家或主持策略 | [Agent 设计](docs/02-architecture/agents/README.md) · [技术取舍](docs/07-decisions/agent-design.md) |
| 回看历史实验和证据 | [研究记录](docs/08-research/README.md) · [决策索引](docs/07-decisions/README.md) |

旧版和当前集成版分开维护；早期实验的固定提交见[研究记录](docs/08-research/README.md#可复核材料)。
