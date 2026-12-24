# 研发任务地图

当前集成分支为 `evolving`。每项任务由一个会话负责，使用独立分支或 worktree。根契约、跨模块调整和集成验收由技术负责人统一维护。

| 任务 | 状态 | 路径 | 依赖 |
| --- | --- | --- | --- |
| FOUNDATION | 已完成 | 契约、引擎、投影、模拟和研发规约 | — |
| [RULE-001 规则接入](tasks/RULE-001.md) | 接口与预检已验证，真实模块待接入 | `packages/script-format`、`packages/engine` | FOUNDATION。真实剧本自动主持需要兼容的规则模块及整局验收。 |
| [RULE-002 本地技能规则生成](tasks/RULE-002.md) | 本地链路已验证，订阅实测待通过 | 本地 CLI、最小规则模块适配 | RULE-001 的规则模块和覆盖契约。 |
| [NET-001 联机房间](tasks/NET-001.md) | 可领取 | `apps/server`、`packages/room` | FOUNDATION |
| [WEB-001 玩家工作区](tasks/WEB-001.md) | 可领取 | `apps/web`、`packages/ui` | FOUNDATION。可先用替身。 |
| [RUN-001 运行层](tasks/RUN-001.md) | 可领取 | `apps/agent-worker`、`packages/agent-runtime` | FOUNDATION。直接用引擎测试。 |
| [MEM-001 记忆](tasks/MEM-001.md) | 可领取 | `packages/agent-memory` | FOUNDATION。用可见事件 fixture。 |
| [PLAY-001 玩家与主持](tasks/PLAY-001.md) | 待前置 | `packages/agent-player`、`packages/agent-storyteller` | RUN-001、MEM-001 |
| [E2E-001 联机验收](tasks/E2E-001.md) | 待前置 | 浏览器联调与真人测试 | NET-001、WEB-001、RUN-001、RULE-001。真人 AI 体验验收另需 PLAY-001。 |

## 执行优先级

- **本地技能规则生成先验证最小链路。** RULE-002 从用户材料生成候选规则数据，已通过替身验证最小规则能走通 RULE-001 的覆盖检查和执行入口。订阅调用待在登录有效的环境复验。NET-001、RUN-001、MEM-001 随后按共享候选、投影和提交边界开发。完整自动主持仍以实际剧本和席位配置的规则覆盖为准。
- **文字入口同步并行。** WEB-001 先用同一契约实现入席、查看本人资料、公私聊与提交动作，便于真人尽早加入。有了完整回放后，按真人体验找到应优先调整的界面与 Agent 行为。
- **最后集成并测真人。** 替身走完流程后，结合 PLAY-001 的玩家与主持行为接入，执行 E2E-001。投入顺序见[项目目标](../00-project/README.md)。可并行开发表示接口清楚，交付优先级仍以最小文字闭环为准。

## 会话交接

1. 调度者分配任务 ID，再创建对应分支。不同会话处理不同工作区，避免并发切换同一个 Git checkout。
2. 读根 AGENTS.md、所在目录说明和任务入口。各任务链接到相关决策及研究证据，按当前改动查阅。先跑现有检查。
3. 在任务范围内实现最小行为，同时报告跨模块所需的契约变更或接口卡点。可先用 fixture 继续本地开发。
4. 交接写明基线提交、改动、复现命令、通过检查和已知缺口。技术负责人与模块负责人合并联调，再更新表格。
5. 任务完成以行为和测试为准。真人效果按实际参与的局面记录。详细条件见[质量与验收](../05-quality/README.md)。

```bash
git worktree add -b feat/net-001 ../botc-net evolving
cd ../botc-net
pnpm install --frozen-lockfile
pnpm check
```

[模块所有权](../04-modules/README.md)与[契约](../03-contracts/README.md)是处理依赖的起点。可为已准备好的任务建立 PR。先完成联机切片的最小垂直路径，再扩大模块。
