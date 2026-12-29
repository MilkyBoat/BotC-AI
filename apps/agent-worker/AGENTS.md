# apps/agent-worker

本目录负责 DeepSeek Harness 对局配置、房间接入、游戏工具和会话调试。每个 AI 独立参与；不启用文件、Shell、外部检索或通用工具，玩家和私密裁定材料分别授权。

按[Agent 架构](../../docs/agents/README.md)与[开发与运行](../../docs/development.md)确认本模块边界；涉及运行取舍时查[技术决策](../../docs/decisions/README.md)。策略正文只消费服务端授权视图中的 `materials.strategy`（玩家/私密裁定）和 `PublicHostView.strategy`（公开主持），不在 Worker 进程中另读策略文件；工具调用与当前窗口提示留在运行层代码。
