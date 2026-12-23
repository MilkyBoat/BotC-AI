# PLAY-001 玩家与主持策略

**前置** RUN-001 与 MEM-001。只修改 `packages/agent-player`、`packages/agent-storyteller` 及本任务测试。先用 [玩家策略](../../02-architecture/agents/player-policy.md) 与 [主持裁量](../../02-architecture/agents/moderator-policy.md) 生成固定输入与候选。记录 Luna high 在隔离 ChatGPT 会话中的合法动作、主动试探、修正承诺和对相同信息的不同策略。

**验收**

- 说书人只选当前合法 ID，可以暂缓。加入正反例后独立做选项换序验证与真人盲评。测试至少含一题可交给玩家自己查、一题僵局需要突破，以及一题可能泄底的候选。
- 玩家正常撒谎、试探和转述，不获得隐含知识。由固定用例记录程序拒绝、模型失误与对局中有意义的错误判断。
