# 模块与所有权

调用方向从上层到下层：服务端认证和派发，房间调用规则引擎，浏览器与 Agent 只消费视图与受权接口。跨模块读取使用公开接口。

| 模块 / 包 | 实际路径 | 职责 |
| --- | --- | --- |
| 共享契约 | `packages/contracts` | 动作、视图、规则、游戏桌、开发与模型用量结构；跨模块字段变更需同步消费者。 |
| 剧本导入 | `packages/script-format` | 标准 JSON 校验、往返与角色定义信息。 |
| 规则核心 | `packages/engine` | 权威状态、规则步骤、裁定事务、项目规则引擎与胜负。 |
| 公众视图 | `packages/visibility` | 受众投影、事件过滤与局部游标；新增字段补隔离测试。 |
| 房间状态 | `packages/room` | 席位、控制权、阶段计时、公聊/私聊、规则窗口与受众；当前内存态。 |
| 房间服务 | `apps/server` | HTTP/WS、同源鉴权、本机试局、AI/公开主持/裁定端口和开发接口。 |
| 前端 | `apps/web`、`packages/ui` | 桌面和窄屏玩家工作区、开发者工具；不直接读取权威状态。 |
| Agent 运行 | `apps/agent-worker`、`packages/agent-runtime` | DSH 托管、模型用量、游戏工具绑定、授权上下文与共享决策接口；直连/替身用于联调。 |
| 玩家与策略 | `packages/agent-player`、`packages/agent-storyteller` | 玩家决策、主持公开调度和规则裁定策略提示；策略不越过服务端校验。 |
| 记忆 | `packages/agent-memory` | 按席证据、原文引用、承诺、来源与检索。 |
| 规则提取与工具 | `.agents/skills/role-rules`、`tooling/` | 离线规则提取、导入和本地规则运行；复盘与模型用量工具。 |
| 现有规则冒烟 | `packages/simulation`、`tooling/rules`、`packages/engine` | 固定种子的轻量规则检查，不是真实模型整局。 |

计划中的[本地全 AI 模拟器](README.md#本地全-ai-模拟器规划)是房间服务的本机自动化入口，不增加新的规则模块。

与主题有关的边界见[系统架构](README.md)、[契约](contracts.md)、[规则](rules.md)和[Agent 架构](../agents/README.md)。
