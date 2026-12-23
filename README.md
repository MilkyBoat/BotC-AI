# Evolving

中文社交推理对局，手机优先并兼顾桌面。真人和 AI 共享一张桌。《潮汐电台》是六席原创回归样例，用于验证发言、权限与结算。真实对局的体验验收单独进行。

当前已实现领域核心与脚本演练。演练会依次走完准备、顺序发言、讨论、私聊同意、主持核实、密投和结算。Web、联机服务和 Agent 运行层属于首批开发任务。

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm check
pnpm simulate 1
```

需要 Node.js 24 及 pnpm 11.25.0。将模拟命令最后的参数改为 1 至 6，可测试不同真人数的席位配置。演练由固定脚本提交动作，适合检验权限和规则。真人实际开局是后续接入后的验收环节。

| 入口 | 内容 |
| --- | --- |
| [目标、范围与术语](docs/00-project/README.md) | 当前里程碑 |
| [产品交互](docs/01-product/README.md) | 进房、开局、桌面与手机、复盘 |
| [架构](docs/02-architecture/README.md) | 权威状态、服务端分工和 Agent 设计 |
| [共享契约](docs/03-contracts/README.md) | 动作、投影、权限、传输 |
| [模块说明](docs/04-modules/README.md) | 所有权、依赖和实现入口 |
| [质量与验收](docs/05-quality/README.md) | 自动化和真人验收 |
| [任务地图](docs/06-delivery/README.md) | 可领取的并行任务、完成标准 |
| [决策记录](docs/07-decisions/README.md) | 已确定的技术取舍 |
| [三轮实验](docs/08-research/README.md) | 原始数据引用和局限 |

旧版可从 `archive/pre-evolving` 查看。Demo 继续保存在 `evolving-demo`。正式分支沿用原仓库的 LICENSE。
