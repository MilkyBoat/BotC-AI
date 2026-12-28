# BotC 对局 Worker

使用仓库锁定的 DeepSeek Harness 组件。Worker 按房间和职责绑定授权，在窗口内通过房间服务器提交普通选择或私密裁定。长期会话原则见[技术取舍](../../docs/07-decisions/agent-design.md#每局每席的持久会话)：同一局同一席位复用一个主线会话，输入增量追加、固定资料不重复、不主动裁剪或摘要替代，目标上下文窗口为 200k 并沿用 DSH 官方压缩；私密主持可按同一权限域后台分叉，结果单条追加。当前已本地实现玩家/私密裁定/公开主持各自单一会话、200k 上下文 + 官方 `dsh-token-meter`/`dsh-compaction-basic` 自动压缩，以及私密主持 `botc_branch` 后台只读建议分叉。现有验证包括本地替身自动回归，以及两组真实观察：`low` 462 秒、`mid/medium→high` 491 秒，均到第 2 天开日、非终局；200k 压力压缩已独立用本地替身实际触发。未做真实长局达到压力，未核对处决，也未验证缓存命中或缓存效果；两组时长不据此归因为思考档或缓存性能。跨进程恢复另项验收。

## 本机联调

1. 在房间服务配置 `BOTC_PLAYER_AGENT_TOKEN`，将空席交给外部 Worker。需要私密裁定时单独配置 `BOTC_ADJUDICATOR_TOKEN`。两种令牌保持不同，并分别注入需要对应职责的 Worker。
2. 创建房间并让真人入座。启动 Worker 时指定房间和要托管的空席。可以重复写 `--seat`，或通过 `--adjudicator` 绑定私密裁定职责。
3. 模型替身用 `--stub`。它固定选择第一项普通候选。私密裁定联调用测试代码注入已准备的结构化响应。

```bash
corepack pnpm --filter @evolving/agent-worker dsh --room ABCDEF --seat 2 --stub
```

真实模型联调使用相同命令并省略 `--stub`。通过 Worker 环境变量提供 `BOTC_MODEL`、`BOTC_MODEL_BASE_URL` 和 `BOTC_MODEL_API_KEY`。`BOTC_MODEL_BASE_URL` 为兼容 OpenAI Chat Completions 的 API 根地址，例如 `https://model.example/v1`。房间服务默认 `http://127.0.0.1:3000`，可用 `BOTC_ROOM_URL` 指定其他本机地址。

DSH 每次模型请求默认最多输出 65,536 token。可用 `BOTC_MODEL_MAX_TOKENS` 指定 1 到 384,000 的整数，实际可用上限由模型接入点决定。本机 `--dsh` 启动同样传递此配置。

思考档默认 `high`，玩家、私密裁定和公开主持一致；显式 `BOTC_MODEL_REASONING=off|low|mid|medium|high` 仍可用于旧对照。DeepSeek 线上请求发送 `thinking: {type: "enabled"}` 与 `reasoning_effort`（`high` 为 `high`，`mid`/`medium` 同样映射为 `high`，`low` 为 `low`，`off` 发送 `thinking: {type: "disabled"}`）。非 DeepSeek 的 OpenAI 兼容路由使用标准 `reasoning_effort`，不发送 DeepSeek 专有的 `thinking` 字段；显式 `off` 时不发送思考参数。`--dsh`（玩家与私密裁定共用的 worker，`src/dsh-main.ts`）读取 `BOTC_MODEL_REASONING`，并可用 `BOTC_MODERATOR_MODEL_REASONING` 单独覆盖私密裁定档位。`--dsh` 同时在房间内启动的独立公开主持进程（`apps/agent-worker/src/main.ts`）不继承通用 `BOTC_MODEL_REASONING`，固定使用默认 `high`；只有单独运行 `apps/agent-worker/src/main.ts` 的独立公开主持 CLI 才读取 `BOTC_MODEL_REASONING`，可用它显式覆盖默认值。模型正常结束但没有提交合法动作时，会在同一决策、原窗口截止内最多补问 3 次；仍无结果则请求玩家端口的 `decision-failed` 报告本窗口未提交，不代选或代投，也不把它当成主动跳过。

玩家只收到本席有权查看的短历史和候选。普通说书人选择只传候选，私密裁定只传当前窗口和获准魔典。裁定的合法来源由服务端窗口提供。普通日志只保留操作结果类别等诊断，不输出私密材料。明确开启的本机开发者窗口能查看会话正文和魔典，不是普通日志或玩家视图。默认检查使用替身，无需模型密钥。

当房间提供合法对话机会时，AI 玩家按当前阶段调用 `botc_chat`：开日私聊阶段直接选 `chat.private:<座号>` 发私聊或 `chat.end` 结束本阶段；公聊轮询选 `chat.public` 或 `speech.skip`，只公布选择公开的身份、信息或关键结论；自由公聊选 `chat.public` 或 `chat.end`，可提出目的、建议、推理、指控或行动号召。没有邀请、接受或 `chat.reply`。多条私聊可能按到达顺序混入本席同一会话，但每条只对收发双方可见，不是群聊；提示与阶段说明都明确这一点。私聊只写新增事实、必要的问题或明确行动，不复述角色技能、不寒暄、不复核官方材料已确认的同伴；邪恶爪牙先报自己角色、再问未知的恶魔类型或必要分工，恶魔直接把伪装发给已知队友。多席私聊机会由房间同时发放，Worker 各席会话并发执行，同一席位的会话串行写入。规则行动优先，期限结束或受众不再允许时不提交。新来信不替换、不取消已有有效机会。玩家可通过本席证据引用回查原话和来源。没有对话机会时不会为聊天请求模型。规则窗口 `speech: true` 且 `intent: 'artist-question'` 是艺术家等角色的私下技能问答：Worker 经 `botc_speak` 提交问题，提示明确不是公开陈述，当前输入附带 `privateQuestion` / `artistAnswer`（及通用 `ability-question` / `ability-answer`），不混入公开历史或公开主持视图；具体窗口由引擎提供。

```bash
corepack pnpm --filter @evolving/agent-worker test
```

## 单窗口诊断

在直接运行 DSH Worker 时加上 `--trace`，标准输出按行写 JSON。用房号、席位、窗口号和决策号串起记录，模型轮次按模型请求号区分。日志记录请求起止、工具名、参数外形、本地校验、提交和引擎回执状态。含身份的提示、魔典、模型正文、工具参数值和凭据均不输出。

```bash
node --env-file=.env apps/agent-worker/src/dsh-main.ts --room ABCDEF --adjudicator --trace
```
