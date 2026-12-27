# 研发任务地图

当前集成分支为 `evolving`。每项任务由一个会话负责，使用独立分支或 worktree。根契约、跨模块调整和集成验收由技术负责人统一维护。

| 任务 | 状态 | 路径 | 依赖 |
| --- | --- | --- | --- |
| FOUNDATION | 已完成 | 契约、引擎、投影、模拟和研发规约 | — |
| [RULE-001 规则接入](tasks/RULE-001.md) | 已接入权威提交、主持事务与正式角色定向回归 | `packages/script-format`、`packages/engine` | FOUNDATION。真人和模型玩家整局仍需联机与运行层。 |
| [RULE-002 角色规则 skill](tasks/RULE-002.md) | skill 迁移与多版本规则库已完成回归；图片单角色流程已验，整图夜序未验 | `.claude/skills/role-rules`、角色资料库与引擎适配 | RULE-001。真人和真实模型玩家体验尚未验收。 |
| [NET-001 联机房间](tasks/NET-001.md) | 可领取 | `apps/server`、`packages/room` | FOUNDATION |
| [WEB-001 玩家工作区](tasks/WEB-001.md) | 可领取 | `apps/web`、`packages/ui` | FOUNDATION。可先用替身。 |
| [RUN-001 运行层](tasks/RUN-001.md) | 可领取；模型接入在本任务完善 Agent 时实现，仅 API | `apps/agent-worker`、`packages/agent-runtime` | FOUNDATION。三个职责共享运行代码、隔离权限；先直接用引擎替身测试。 |
| [DEV-001 开发者窗口](tasks/NET-001.md#本机开发者窗口) | 本机调试入口 | `apps/server`、`apps/web`、`apps/agent-worker` | 本机 DSH。观察说书人、AI 玩家与魔典，支持结束试局。 |
| [MEM-001 记忆](tasks/MEM-001.md) | 可领取 | `packages/agent-memory` | FOUNDATION。用可见事件 fixture。 |
| [PLAY-001 玩家与主持](tasks/PLAY-001.md) | 待前置 | `packages/agent-player`、`packages/agent-storyteller` | RUN-001、MEM-001 |
| [E2E-001 联机验收](tasks/E2E-001.md) | 待前置 | 浏览器联调与真人测试 | NET-001、WEB-001、RUN-001、RULE-001。真人 AI 体验验收另需 PLAY-001。 |

## 执行优先级

- **先打通完整文字对局。** RULE-001、RULE-002 落地确定性内核、已验证自动技能和未验证角色的工具裁定。规则提取收拢到项目本地 skill，由当前会话生成，脚本只做离线准备、校验和多版本导入，不保留独立模型通道。三个原版排除旅行者后使用完整角色池验收，分别记录自动规则、主持裁定、模型理解及真人体验；不要求所有灵活技能先编译为底层程序。模型接入延期到 RUN-001，在轻量运行层只接 API，不建网关或订阅后备。NET-001、RUN-001、MEM-001 消费同一提交、投影和裁定边界。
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
