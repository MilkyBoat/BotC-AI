# Evolving

让真人和 AI 在同一桌玩出一场**精彩的社交推理对局**。朋友可以扫码上桌，AI 补齐空位，也可以由 AI 说书人主持。首版以手机文字对局为主，同时支持桌面。对局从用户提供的标准剧本 JSON 开始。

我们希望真人被 AI 的表现惊艳，会主动找某个 AI 私聊，会因为它的一次试探、承诺或反制改变自己的判断，复盘时还能指出哪一步让局势转向。AI 玩家各自争取胜利，行为可以谨慎、冒险、合作或欺骗。AI 说书人在规则允许的范围内调整节奏和信息难度，让玩家有机会查证、反驳和反制，也尊重他们已经争取到的优势。

**当前优先交付一场能让真人检验这些行为的最小对局。** 先打通规则候选、各席可见信息和复盘。同步准备够用的手机与桌面文字入口，随后用真人试局决定先改策略、主持、规则还是界面。Agent 运行长期按[单一持久会话原则](docs/07-decisions/agent-design.md#每局每席的持久会话)组织：每席每角色一局复用一条主线，输入增量追加，不主动裁剪或摘要替代，私密主持可在同权限域后台分叉。

## 当前状态

当前交付是[本机联机文字可玩版](docs/06-delivery/milestones/local-text-table.md)。可用标准剧本开房、入席，按白天私聊→公聊轮询→自由公聊→提名投票的流程行动，并进行规则行动和按席复盘。DeepSeek Harness 可托管 AI 空席和独立的私密说书人。

**已具备的基础能力：** 标准剧本 JSON 与版本化规则库；按席身份/感知身份、本桌公开规则与角色卡、当次裁定资料和证据引用；房间席位、白天私聊与公聊的受众隔离和按阶段机会；规则候选、超时拒绝、回执幂等与重放；提名的白天计时与终局结算；可自动执行的角色技能（含复制首夜信息、普通换角重置限次、涡流首夜起错误信息约束、麻脸造恶魔当夜事实与新恶魔行动）；本机开发者时间线。

**仍缺的基础能力：** 多恶魔行动间任意时点的多次增减死亡裁量；哲学家复制只能裁定类能力仍需主持一次裁定窗口；`assign` 后不为新角色补当夜/个人首夜行动；涡流动态失效仍按既有自动步骤；公开主持只读；房间为内存局，重启不恢复。本机开发者时间线只在本机开启、按席位保留最近事件并在刷新时截断，不是完整审计日志。

高级策略、真人玩家专属 UI 与完整真人试局均未开始。已有绕过真实模型的诊断和两组真实模型观察（low 462 秒、mid/medium→high 491 秒，均到第 2 天开日、非终局；未核对处决或缓存命中）；完整真实模型整局与真人试局仍待验收，不能用自动检查代替。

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
