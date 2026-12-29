# BotC 对局 Worker

本目录实现基于锁定版本 DeepSeek Harness 的 BotC Worker：按房间和席位/职责绑定服务端授权，只在本职责窗口内提交合法选择或裁定。正式对局由房间服务托管 Worker，本页只说明直接用 Worker 进程做本机开发验证和诊断的用法。

运行边界、材料授权与会话规则见[运行与权限](../../docs/agents/harness.md)，模型与角色策略见[玩家策略](../../docs/agents/player-policy.md)和[主持裁量](../../docs/agents/moderator-policy.md)，取舍理由见[技术决策](../../docs/decisions/agent-design.md)，本机启动与环境变量见[开发与运行](../../docs/development.md)。

## 直接启动 Worker（仅开发验证与诊断）

直接启动只用于本机联调、规则/工具路径验证和问题诊断，不替代房间服务托管的正式对局运行。房间服务已经托管某席位时不要再叠跑独立 Worker 接管同一席位；仅当测试环境提供该房间和职责的授权视图时，才可用下面的命令绑定对应席位或私密裁定。

- 环境变量：玩家席位读 `BOTC_PLAYER_AGENT_TOKEN`，私密裁定读 `BOTC_ADJUDICATOR_TOKEN`，模型用 `BOTC_MODEL`、`BOTC_MODEL_BASE_URL`、`BOTC_MODEL_API_KEY`；其余变量含义见[开发与运行](../../docs/development.md)。
- `--stub` 使用固定替身，只选第一项普通候选，不需要模型密钥；真实模型联调去掉 `--stub`。
- 可重复 `--seat` 指定多个席位，`--adjudicator` 绑定私密裁定职责，`--room` 为六位大写房间号。公开主持是独立入口 `apps/agent-worker/src/main.ts`。

```bash
corepack pnpm --filter @evolving/agent-worker dsh --room ABCDEF --seat 2 --stub
corepack pnpm --filter @evolving/agent-worker dsh --room ABCDEF --adjudicator --trace
```

## 单窗口诊断

加 `--trace` 时标准输出按行写 JSON，用房号、席位、窗口号和决策号串起，模型轮次按请求号区分。记录请求起止、工具名、参数外形、本地校验、提交和引擎回执状态；不输出含身份的提示、魔典、模型正文、工具参数值和凭据。玩家与私密裁定的具体工具、对话阶段和材料边界以[运行与权限](../../docs/agents/harness.md)和[玩家策略](../../docs/agents/player-policy.md)为准，不在本页重复。

```bash
corepack pnpm --filter @evolving/agent-worker test
```
