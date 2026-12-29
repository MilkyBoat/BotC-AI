# 规则架构与硬编码边界

这是规则解析、执行、裁定与“规则是否硬编码”的唯一说明处。正文以当前可核对的 TS 规则框架和契约边界为准，随实现收敛更新。

## 输入与版本

- 对局读取用户提供的标准剧本 JSON；导入层保留 `_meta`、完整角色定义、夜序、全局规则、相克和扩展字段。导入通过与可自动执行分别报告。
- 角色库是 `role-library/1`，基础流程是 `mechanism-rules/1`。同 ID 不同完整定义可以共存，本桌按完整定义选版；只凭 ID 匹配多版时拒绝猜测。定义内容摘要只是本地版本标识，不冒充官方版本号。
- 三个官方剧本的完整 JSON 已纳入仓库；用户自定义剧本只放本地归档，不入库。当前角色库含三个官方剧本各 5 个旅行者的定义；轮到真实对局接入时，旅行者加入、离场和流放仍需实现，不能仅因库中有资料算覆盖。

## 自动步骤与主持裁定

- `mechanism-rules` 以数据驱动触发、条件、选择、效果、状态、期限、死亡和胜负步骤。已复核的角色步骤可自动执行；复杂或未验证角色在配置了完整 `adjudication` 资料与领域工具时可主持裁定。
- 同一段技能在自动与裁定之间互斥，不能双结算。缺项保留为诊断；有裁定资料只表示可经工具主持，不表示已自动验证或模型已经理解。
- 主持裁定使用 `rule.adjudicate`，窗口绑定来源、席位、角色、阶段、受众和期限。支持记忆标记、持续效果及撤销、身份与阵营变化、获得能力与调度、玩家私下选择、死亡/复活/拦截、投票调整、行动顺序和特殊胜负。多工具事务任一项非法则整笔拒绝；不能直接写内部变量或伪造结果。
- 持续效果按来源叠加，区分记忆标记与真正生效的醉酒/中毒/失能/防护/假死，记录来源、期限、撤销条件；来源暂时失能时暂停对应效果，恢复后继续。死亡与胜负必须沿统一钩子与检查入口。
- 待验证重点包括角色复制与插入顺位、多行动间任意时点增减死亡、持续效果与跨夜状态、换角后当夜行动、旅行者/传奇角色、复杂组合与数学模型。具体当前覆盖情况见[角色覆盖](../delivery/role-coverage.md)。

## 硬编码边界

1. 公共流程、信息受众、时限、胜负入口、投票门槛和硬性规则不能针对某个真实阵容写特例；不能读取真实阵容来改时钟、候选、胜负或提示。
2. 角色能力优先放入版本化规则数据和引擎步骤；只在通用机制确实不能表达、且有全部合法候选/权限校验时，由角色自身的确定性步骤或合法裁定承接。
3. 不在提示词或工具适配层复制一份规则真相；提示只拿服务端授权材料和合法动作。模型报告阶段、用户文本、历史草稿都不能改变权威状态。
4. 自动测试可验证通用确定性边界和具名角色机制，但实现规则本身仍须忠实于对应输入的完整定义；测试用样例不替代用户实际剧本。
5. 当前 TS 契约不支持旧 JS 版旅行者/传奇实现。历史 JS 规则只作 Git 历史参考，不写入当前运行架构；如要支持这些角色，需按当前 `RuleModule`/角色库与投影契约重新接入并验证。

## 已收敛的声明与剩余具名硬编码

已收敛到规则数据或通用契约的项：

- 裁定公聊取证不再在 `packages/contracts/src/materials.ts` 按角色 ID 分支。角色在 `mechanism.adjudication.publicSpeech` 按钩子声明 `{ scope: 'seat' | 'table', previousDay?: true }`；引擎生成裁定窗口时只带当前真实角色在该钩子的声明，复制能力不扩大取证范围。本席取末 20 条、全桌末 40 条，默认当天，前一日仅显式 `previousDay` 时生效；无声明或当前无白天时不下发。畸形秀演员（3_59，day/nomination 本席）、造谣者（2_39，day 本席）、洗脑师（3_53，day/nomination 全桌）已在 `data/rule/roles.json` 声明。杂耍艺人的公开猜测已是结构化猜测，不再依赖公聊取证旧分支。
- 镇民信息取反不再按角色 ID 判断。`RoleMechanism.informationFalsifier: true`（当前涡流 3_48）由引擎按存活且清醒健康的声明角色实时计算 `get('vortox')`；数据里的 `get('vortox')` 仍保留并由该声明统一驱动，未新增第二套真假机制。它只约束确定性自动步骤中的取反消费，复杂主持裁定仍按资料和工具结算，未校验模型回答的事实真假。

仍未声明化、当前保留的具名硬编码（精确清单）：

- `packages/engine/src/random-lineup.ts`：`expectedCounts` 按中文名硬编码男爵 +2 外来者、方古 +1 外来者、教父传入的 `godfatherDelta`（手填默认 0，而随机抽签对教父枚举 `[-1, 1]`，两者已有差异）和亡骨魔 -1；`randomLineup` 按中文名给教父枚举 `[-1, 1]` 外来者候选。应改为读取角色定义的配置声明，本次未改。
- `packages/engine/src/mechanism-rules.ts`：
  - `reconcile` 及状态键正则按 `3_63` 识别哲学家授予能力造成的醉酒来源、按 `3_50` 识别亡骨魔死爪牙保留与邻近镇民中毒效果；`3_50` 的保留与毒依赖队伍/邻座实时重算。
  - `adjudicationIssue` 按 `3_52`（麻脸巫婆）限制死亡裁量只在造出恶魔当夜生效，按 `3_53`（洗脑师）拒绝用 effect 附带中毒/醉酒等状态；`advance` 前置开窗判断也按 `3_52` 在 `beforeDeath` 开窗时再次检查当夜造恶魔条件（同一 ID 的第二处硬编码）。
  - `applyTool` 的 `schedule` 按 `3_64`（女裁缝）让复制到她的能力走自身确定性步骤，按 `3_63` 识别哲学家复制并插入原槽，按 `2_31` 识别疯子在爪牙信息与恶魔信息之间的首夜槽。
  - 首夜锚点 `hook` 分支按 `3_63` 与 `2_31` 分别前置到 `minion-info` 前和插入 `minion-info`/`demon-info` 之间，其余角色按夜序数值排序；哲学家无步骤阶段按 `3_63` 跳过空白裁定窗口。
  - 注意 `get('vortox')` 的表达式名是数据字段名，不是角色 ID 分支；其值已由 `informationFalsifier` 声明实时计算，迁移数据时须保留读取名。
- `.claude/skills/role-rules/scripts/build-official.ts` 与 `mechanism-prompt.ts`：离线生成脚本仍按角色 ID 给哲学家、舞蛇人、亡骨魔、麻脸巫婆、洗脑师、钟表匠、涡流、博学者、艺术家、杂耍艺人、镜像双子等补步骤、提示或声明；`mechanism-prompt.ts` 还固化提示词说明。它们不参与在线规则执行，但下次运行官方规则库生成时必须保留 `adjudication.publicSpeech`、`informationFalsifier` 等新字段，不能因重建静默丢弃。`data/rule/game-mechanisms.json` 与 `roles.json` 的 `setup`/`demon-info` 流程中也保留若干角色名或 ID 常量（如当前恶魔伪装候选集的固定角色 ID 列表），属于数据而非运行时代码。
- 其他角色/阶段专用的结构声明（如 `3_62`/`3_65`/`3_61`/`1_12` 的白天阶段、`intent` 枚举与 `juggler-guesses`/`artist-question` 工具适配、`3_52` 的当夜造恶魔标记字段）仍为具名或专用路径，未在本轮一并抽象，保留为后续清理项。
- `data/rule/build-input/trouble-brewing{, -completion}.json`、`data/rule/build-input/sects-and-violets{, -completion}.json`、`data/rule/build-input/bad-moon-rising{, -completion}.json` 是 `social-deduction-table/2` 的早期分库构建输入，文件格式为 `role-library-build-input/1`，不是运行库格式；仅由 `.claude/skills/role-rules/scripts/build-official.ts` 离线重建时读取并显式转换为 `role-library/1`。运行路径和解析器（`readRoleLibrary`、CLI 规则入口）会拒绝该格式，不会静默作为运行库加载。当前运行、测试和默认工具只读取主库 `data/rule/roles.json`（`social-deduction-table/5`）；这些分库不含 `adjudication.publicSpeech`、`informationFalsifier` 等新声明，不能直接当作当前规则库使用。六份文件均只有首次接入提交、无后续修改，全部角色 ID 都已在主库中有对应完整定义。

## 剧本导入与本地覆盖检查

用户 JSON 解析见 `packages/script-format`；`pnpm script:check <剧本.json>` 检查导入、往返及可选模块覆盖，`pnpm script:play` 运行本地规则，`pnpm rules:simulate` 批量模拟。覆盖检查可配置角色池、模块 ID 与版本；缺模块、缺角色或未验证交互给出具体原因。本地工具的退出码与输出格式见脚本本身和[开发与运行](../development.md)。

角色规则提取由项目本地[role-rules skill](../../.claude/skills/role-rules/SKILL.md) 准备、校验、合并；它离线读 JSON、图片和资料，不启动对战模型。规则字段与动作以[共享契约](contracts.md)和[规则契约](../../packages/contracts/src/rules.ts)为准。
