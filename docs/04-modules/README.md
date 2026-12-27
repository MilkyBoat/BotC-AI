# 模块与所有权

调用方向由上层到下层。Server 认证并调度 Room，Room 调用引擎，浏览器和 Agent 消费视图。共享契约不依赖任何应用。跨模块读取由公开接口完成。

| 模块 | 路径 | 交付边界 |
| --- | --- | --- |
| 契约 | `packages/contracts` | 动作解析、投影结构、对外协议；改动需检查消费者。 |
| 剧本导入 | `packages/script-format` | 标准 JSON 校验和往返，供房间选择与规则模块绑定。 |
| 规则核心 | `packages/engine` | 权威状态、协议校验和通用规则操作。剧本技能与桌规由规则模块或外置 JSON 配置。 |
| 角色规则提取 | `.claude/skills/role-rules` | 当前会话读取 JSON、图片与本地资料；脚本离线准备、校验、导入和多版本合并，不接模型通道。 |
| 规则运行工具 | `tooling/rules` | 加载选定剧本版本的规则，提供本地对局、回放与随机模拟；不再保留规则提取入口。 |
| 视角 | `packages/visibility` | 受众过滤、局部游标。新增事件时同步新增泄漏测试。 |
| 房间和状态 | `packages/room`、`packages/game-state` | 会话与席位绑定，随后补持久化和重建。业务判定复用引擎。 |
| 服务端 | `apps/server` | 同源会话、创建加入、可信时间、串行派发和网络投递。 |
| 客户端 | `apps/web`、`packages/ui` | 响应式桌面、操作状态和可访问组件，先用 fixture 开发。 |
| 智能体运行 | `apps/agent-worker`、`packages/agent-runtime` | 前者接入 DeepSeek Harness 和房间工具；后者提供共用决策接口、替身及直连模型联调。身份、上下文和工具按职责隔离。 |
| 玩家与记忆 | `packages/agent-player`、`packages/agent-memory` | 自主策略、依据、承诺和可见事件压缩。 |
| 主持 | `packages/agent-storyteller`、`apps/agent-worker` | 公开调度与私密裁定隔离。当前公开侧只读；私密裁定通过领域工具提交，不能直接写魔典。 |
| 本机开发者调试 | `apps/server`、`apps/web`、`apps/agent-worker` | 明确开启后可观察同房间的模型步骤和完整魔典，确认后可强制结束；不对玩家或外网开放。 |
| 模拟与评测 | `packages/simulation` | 用权威入口运行试局。跟踪规则与行为指标。 |
| 通信与语音 | `packages/communication`、`packages/voice` | Server 当前承担文字投递。保留后续音频位置，语音暂停。 |

任务文档指定当前可改路径。其中尚未实现的目录按对应任务创建。领域规则变更同时更新契约、产品与验收的相关条目。
