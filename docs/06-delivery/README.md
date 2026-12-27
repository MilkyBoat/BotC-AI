# 研发任务地图

当前集成分支为 `evolving`。[本机联机文字可玩版](milestones/local-text-table.md)记录已交付行为、验证范围和下一步。各任务可独立开发；跨模块接口和集成验收由技术负责人统一维护。

| 任务 | 当前进度 | 主要路径 |
| --- | --- | --- |
| FOUNDATION | 契约、引擎、投影与模拟已建立 | `packages/contracts`、`packages/engine` 等 |
| [RULE-001 规则接入](tasks/RULE-001.md) | 版本化规则、自动步骤与工具裁定已接入；整本自动覆盖不作承诺 | `packages/script-format`、`packages/engine` |
| [RULE-002 角色规则 skill](tasks/RULE-002.md) | 离线迁移、角色版本和图片单角色已验；整图夜序未验 | `.claude/skills/role-rules`、`data/rule` |
| [NET-001 联机房间](tasks/NET-001.md) | 本机开房、按席视图、公私聊、提名投票和结算已接通；内存局，重启不恢复 | `apps/server`、`packages/room` |
| [WEB-001 玩家工作区](tasks/WEB-001.md) | 桌面和窄屏浏览器已走整局回放；手机真机、跨设备及真人使用待验 | `apps/web`、`packages/ui` |
| [RUN-001 智能体运行](tasks/RUN-001.md) | DSH 托管 AI 玩家与私密裁定，真实模型已到首日；公开主持只读，恢复与长局待验 | `apps/agent-worker`、`packages/agent-runtime` |
| [DEV-001 开发者窗口](tasks/NET-001.md#本机开发者窗口) | 本机可查会话与魔典，可强制结束指定试局；无外网入口 | `apps/server`、`apps/web`、`apps/agent-worker` |
| [MEM-001 记忆](tasks/MEM-001.md) | 本席证据引用和原话查询已接入；长局承诺、压缩和恢复待验 | `packages/agent-memory` |
| [PLAY-001 玩家与主持策略](tasks/PLAY-001.md) | 已有基本对话和裁定；先补本桌资料，再验证主动策略和主持裁量 | `packages/agent-player`、`apps/agent-worker` |
| [E2E-001 联机验收](tasks/E2E-001.md) | 既有命令整桌回放和真实模型首日已验；真实模型整局与真人混桌待验 | 浏览器、房间、规则和智能体综合验收 |

## 下一步

1. **每个职责拿到的本桌规则已接通（2026-12-27）。** 公开规则、角色卡、本席感知身份和当次裁定资料由服务端按桌绑定并随视图下发；下一步用真实模型对照补资料前后的规则误判与拒绝。
2. **用固定局面对照，再跑真实模型整桌。** 记录规则误判、权限泄漏、被退回动作、超时和用时。固定内容与规则版本，区分过程是否完成与对局是否好玩。
3. **组织真人与 AI 的最小文字试局。** 优先观察对话、反制、等待、复盘和手机体验。不要用本机测试结果代替跨设备或真人验收。

## 会话交接

1. 任务分配后使用独立分支。需要并行才创建独立 Git 工作目录（worktree），交接记录目录、基线提交和用途。
2. 先读根规约和任务入口，只改对应范围。涉及共享契约时说明影响和回归办法。
3. 交接前运行 `pnpm check`。写明实际验证、模型和真人各自的状态。可恢复地保留独有提交、未提交内容和脱敏证据；用不到的工作目录在集成验收后清理，不把本机配置或原始回放提交到仓库。

[项目目标](../00-project/README.md) · [模块所有权](../04-modules/README.md) · [共享契约](../03-contracts/README.md)
