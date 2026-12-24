# RULE-002 本地技能规则生成

做一个一次性生成规则库的本地 CLI。输入用户提供的剧本 JSON，可选传入角色说明目录。每个 Markdown 文件对应一个角色，也可以直接提供本地文本文件。工具读取这些文件并在一次模型调用中交给 AI 直接提取字段和规则信息。[剧本与模块契约](../../03-contracts/scripts.md)

- **模型调用。** 使用官方 Codex CLI 的 ChatGPT 登录与订阅，通过 `codex exec` 请求按 JSON Schema 返回结构化结果。文件内容作为资料传入。无需网页自动化、API Key、Wiki 抓取或专用文本解析器。缺少 CLI、登录或联网条件时，按实际情况报告运行失败，保留离线测试的独立结果。
- **输出。** 模型按剧本角色 ID 逐项返回候选和缺项，来源从本次输入中选择。脚本校验后保存机器可读的候选规则及其来源。文本未提供的行为或交互留为缺项。
- **执行。** 用最小固定动作适配器将能执行的规则接成现有 `RuleModule`。候选数据和 `assess` 能确认的覆盖各有验收依据。无法表达或未验证的角色、交互和实际席位配置由现有预检阻止自动开局。

实现从当前分支的契约出发。首版范围为本地脚本、产物及入门适配，联机、生产服务和通用解释框架留给后续任务。

## 本地运行

通过官方 Codex CLI 登录 ChatGPT 后运行以下命令。目录内只读取文件名（去掉 `.md` 扩展名）与剧本角色名称或 ID 完全一致的 Markdown 文件，按文件名排序并记录来源。剧本只有角色 ID 时，按 ID 匹配。显式传入单个文件时直接读取。`--text` 可重复或省略。输入正文会随单次生成请求发给 Codex。输出路径需尚未存在。如果模型返回未通过本地校验，原始返回会留在 `.runs/`，终端错误会给出文件路径。

```bash
pnpm script:compile ./script.json --out ./.runs/rules.json \
  --text ./data/wiki
RULE_VERSION=$(node -p 'require("./.runs/rules.json").binding.version')
pnpm script:check ./script.json --seats 1,2 --draft ./.runs/rules.json \
  --module-id local.rule-draft --version "$RULE_VERSION"
```

规则文件保留候选字段、输入来源和角色缺项。`reviewedSeats` 初始为 `null`，因此原始产物只能用于预检。当前适配器执行单角色、指定席位、带期限的开场私有选择。复核时可在本地副本填入拟验证的席位数组，例如 `[1, 2]`，运行预检与对局回放后确认是否保留为已复核产物。预检要求原剧本、候选内容、绑定版本及已复核席位均相符。结果可以包含其他角色的候选字段，但对应规则及交互仍记作未覆盖。适配器通过 `ruleModuleFromDraft` 返回现有 `RuleModule`，可交给 `RuleMatch.start` 重验后运行。[本地规则适配器](../../../packages/engine/src/rule-draft.ts)

## 说书人裁定

对已有草稿的缺项运行以下命令。模型以本桌说书人的视角给出建议裁定，每条附带理由和资料出处。需要补充信息的缺项会给出具体问题。结果另存在 JSON 的 `rulings` 和 `unresolved` 字段，供人工复核。

```bash
pnpm script:compile ./script.json --text ./data/wiki \
  --review-gaps ./.runs/rules.json --out ./.runs/rulings.json
```

## 验收

- 2026-12-24 用用户提供的《黯月初升》和本地 Wiki 完成一次真实订阅调用。输出通过规则文件加载校验，30 个角色都有候选，模型为其中 13 个角色报告 14 条缺项。
- 用一个通用的最小规则或用户自有规则验证模块绑定、`assess`、行动窗口、提交及按席投影。候选提取、模块可执行和正式剧本整局覆盖分别记录。
