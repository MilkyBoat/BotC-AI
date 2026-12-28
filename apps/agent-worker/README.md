# BotC 对局 Worker

使用仓库锁定的 DeepSeek Harness 组件。Worker 按房间和职责绑定授权，在窗口内通过房间服务器提交普通选择或私密裁定。每次决策各自使用内存会话。当前支持 AI 玩家与独立裁定，公开主持及跨窗口的 DSH 会话恢复待接入。

## 本机联调

1. 在房间服务配置 `BOTC_PLAYER_AGENT_TOKEN`，将空席交给外部 Worker。需要私密裁定时单独配置 `BOTC_ADJUDICATOR_TOKEN`。两种令牌保持不同，并分别注入需要对应职责的 Worker。
2. 创建房间并让真人入座。启动 Worker 时指定房间和要托管的空席。可以重复写 `--seat`，或通过 `--adjudicator` 绑定私密裁定职责。
3. 模型替身用 `--stub`。它固定选择第一项普通候选。私密裁定联调用测试代码注入已准备的结构化响应。

```bash
corepack pnpm --filter @evolving/agent-worker dsh --room ABCDEF --seat 2 --stub
```

真实模型联调使用相同命令并省略 `--stub`。通过 Worker 环境变量提供 `BOTC_MODEL`、`BOTC_MODEL_BASE_URL` 和 `BOTC_MODEL_API_KEY`。`BOTC_MODEL_BASE_URL` 为兼容 OpenAI Chat Completions 的 API 根地址，例如 `https://model.example/v1`。房间服务默认 `http://127.0.0.1:3000`，可用 `BOTC_ROOM_URL` 指定其他本机地址。

DSH 每次模型请求默认最多输出 65,536 token。可用 `BOTC_MODEL_MAX_TOKENS` 指定 1 到 384,000 的整数，实际可用上限由模型接入点决定。本机 `--dsh` 启动同样传递此配置。

本轮玩家试局可用 `BOTC_MODEL_REASONING=low` 开启低强度思考（实际请求为 `thinking: {type: "enabled"}` 与 `reasoning_effort: "low"`）；默认 `off` 禁用思考。`--dsh` 会读取该环境变量。`BOTC_MODERATOR_MODEL_REASONING` 可单独覆盖私密裁定者的思考档（同样仅接受 `off` 或 `low`）；未设置时沿用玩家档，显式 `off` 表示裁定者不开启思考。模型正常结束但没有提交合法动作时，会在同一决策、原窗口截止内最多补问 3 次；仍无结果则请求玩家端口的 `decision-failed` 报告本窗口未提交，不代选或代投，也不把它当成主动跳过。

玩家只收到本席有权查看的短历史和候选。普通说书人选择只传候选，私密裁定只传当前窗口和获准魔典。裁定的合法来源由服务端窗口提供。普通日志只保留操作结果类别等诊断，不输出私密材料。明确开启的本机开发者窗口能查看会话正文和魔典，不是普通日志或玩家视图。默认检查使用替身，无需模型密钥。

当房间提供合法对话机会时，AI 玩家按当前阶段调用 `botc_chat`：开日私聊阶段直接选 `chat.private:<座号>` 发私聊或 `chat.end` 结束本阶段；公聊轮询选 `chat.public` 或 `speech.skip`，只公布选择公开的身份、信息或关键结论；自由公聊选 `chat.public` 或 `chat.end`，可提出目的、建议、推理、指控或行动号召。没有邀请、接受或 `chat.reply`。规则行动优先，期限结束或受众不再允许时不提交。新来信不替换、不取消已有有效机会。玩家可通过本席证据引用回查原话和来源。没有对话机会时不会为聊天请求模型。

```bash
corepack pnpm --filter @evolving/agent-worker test
```

## 单窗口诊断

在直接运行 DSH Worker 时加上 `--trace`，标准输出按行写 JSON。用房号、席位、窗口号和决策号串起记录，模型轮次按模型请求号区分。日志记录请求起止、工具名、参数外形、本地校验、提交和引擎回执状态。含身份的提示、魔典、模型正文、工具参数值和凭据均不输出。

```bash
node --env-file=.env apps/agent-worker/src/dsh-main.ts --room ABCDEF --adjudicator --trace
```
