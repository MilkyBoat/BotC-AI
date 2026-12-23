# 研发任务地图

当前集成分支为 `evolving`。每项任务由一个会话负责，使用独立分支或 worktree。根契约、跨模块调整和集成验收由技术负责人统一维护。

| 任务 | 状态 | 路径 | 依赖 |
| --- | --- | --- | --- |
| FOUNDATION | 已完成 | 契约、引擎、投影、模拟和研发规约 | — |
| [RULE-001 规则接入](tasks/RULE-001.md) | 可领取 | `packages/script-format`、`packages/engine` | FOUNDATION。导入已完成，执行接口待实现。 |
| [NET-001 联机房间](tasks/NET-001.md) | 可领取 | `apps/server`、`packages/room` | FOUNDATION |
| [WEB-001 玩家工作区](tasks/WEB-001.md) | 可领取 | `apps/web`、`packages/ui` | FOUNDATION。可先用替身。 |
| [RUN-001 运行层](tasks/RUN-001.md) | 可领取 | `apps/agent-worker`、`packages/agent-runtime` | FOUNDATION。直接用引擎测试。 |
| [MEM-001 记忆](tasks/MEM-001.md) | 可领取 | `packages/agent-memory` | FOUNDATION。用可见事件 fixture。 |
| [PLAY-001 玩家与主持](tasks/PLAY-001.md) | 待前置 | `packages/agent-player`、`packages/agent-storyteller` | RUN-001、MEM-001 |
| [E2E-001 联机验收](tasks/E2E-001.md) | 待前置 | 浏览器联调与真人测试 | NET-001、WEB-001、RUN-001、RULE-001 |

## 会话交接

1. 调度者分配任务 ID，再创建对应分支。不同会话处理不同工作区，避免并发切换同一个 Git checkout。
2. 读根 AGENTS.md、任务入口和链接的契约，先跑现有检查。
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
