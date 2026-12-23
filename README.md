# Evolving

让真人和 AI 在同一桌玩出一场**精彩的社交推理对局**。朋友可以扫码上桌，AI 补齐空位，也可以由 AI 说书人主持。首版以手机文字对局为主，同时支持桌面。对局从用户提供的标准剧本 JSON 开始。

我们希望真人被 AI 的表现惊艳，会主动找某个 AI 私聊，会因为它的一次试探、承诺或反制改变自己的判断，复盘时还能指出哪一步让局势转向。AI 玩家各自争取胜利，行为可以谨慎、冒险、合作或欺骗。AI 说书人在规则允许的范围内调整节奏和信息难度，让玩家有机会查证、反驳和反制，也尊重他们已经争取到的优势。

**当前优先交付一场能让真人检验这些行为的最小对局。** 先打通规则候选、各席可见信息和复盘。同步准备够用的手机与桌面文字入口，随后用真人试局决定先改策略、主持、规则还是界面。

## 当前状态

已实现剧本 JSON 的导入、校验与回导出，实测过用户提交的《黯月初升》文件。房间核心已有权限、时限和提交回执测试。自动主持所需的可执行规则模块、联机界面和真实模型运行链路仍待接通。阶段、范围与验收标准见[项目目标与执行顺序](docs/00-project/README.md)。

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm check
pnpm script:check "/path/to/剧本.json"
```

需要 Node.js 24 及 pnpm 11.25.0。

## 从这里开始

| 要做的事 | 入口 |
| --- | --- |
| 领取任务和了解模块边界 | [任务地图](docs/06-delivery/README.md) · [模块说明](docs/04-modules/README.md) |
| 理解产品流程与验收 | [产品交互](docs/01-product/README.md) · [质量与验收](docs/05-quality/README.md) |
| 修改规则、房间或网络接口 | [系统架构](docs/02-architecture/README.md) · [共享契约](docs/03-contracts/README.md) · [剧本导入与规则模块](docs/03-contracts/scripts.md) |
| 修改运行层、记忆、玩家或主持策略 | [Agent 设计](docs/02-architecture/agents/README.md) · [技术取舍](docs/07-decisions/agent-design.md) |
| 回看历史实验和证据 | [研究记录](docs/08-research/README.md) · [决策索引](docs/07-decisions/README.md) |

旧版可从 `archive/pre-evolving` 查看。实验记录保存在 `evolving-demo`。正式分支沿用仓库的 LICENSE。
