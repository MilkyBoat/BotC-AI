# Evolving

中文社交推理对局，手机优先并兼顾桌面。真人和 AI 共享一张桌。剧本从用户提供的社区标准 JSON 导入。产品验收直接使用这些文件，涵盖官方角色引用和非官方角色。

当前已实现 JSON 读取、校验及回导出，也保留房间协议的权限与超时检查。自动主持需要单独绑定规则模块，当前尚未接入。

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm check
pnpm script:check "/path/to/剧本.json"
```

需要 Node.js 24 及 pnpm 11.25.0。对局验收用上传的标准 JSON。协议内部测试用占位消息独立验证私聊、计时和回执。

| 入口 | 内容 |
| --- | --- |
| [目标、范围与术语](docs/00-project/README.md) | 当前里程碑 |
| [产品交互](docs/01-product/README.md) | 进房、开局、桌面与手机、复盘 |
| [架构](docs/02-architecture/README.md) | 权威状态、服务端分工和 Agent 设计 |
| [剧本导入与规则模块](docs/03-contracts/scripts.md) | JSON 兼容方式与自动主持依赖 |
| [共享契约](docs/03-contracts/README.md) | 动作、投影、权限、传输 |
| [模块说明](docs/04-modules/README.md) | 所有权、依赖和实现入口 |
| [质量与验收](docs/05-quality/README.md) | 自动化和真人验收 |
| [任务地图](docs/06-delivery/README.md) | 可领取的并行任务、完成标准 |
| [决策记录](docs/07-decisions/README.md) | 已确定的技术取舍 |
| [三轮实验](docs/08-research/README.md) | 原始数据引用和局限 |

旧版可从 `archive/pre-evolving` 查看。Demo 继续保存在 `evolving-demo`。正式分支沿用原仓库的 LICENSE。
