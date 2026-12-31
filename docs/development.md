# 开发与运行

仓库使用 Node.js 24、pnpm 11.25.0（`packageManager`），工作区包含 `apps/*` 与 `packages/*`。命令从仓库根目录运行，模型配置放本机环境文件，不写入仓库或日志。

## 自动检查

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm check
corepack pnpm typecheck
corepack pnpm test
node tooling/check-docs.mjs
```

`pnpm check` 依次运行类型检查、测试、Web 检查和构建、文档内部链接检查，默认不调用真实模型。测试覆盖面与真实模型/真人验证分别报告。文档链接检查扫描根文件、`docs`、`apps`、`packages` 和 `.agents/skills/role-rules`；翻到其他位置的文档不会自动纳入。

## 本机启动

以下是当前原型的本机命令，不包含规划中的电脑在线版、剧本上传、AI 文字流或对局恢复。开发顺序见[交付路线](delivery/README.md)。

参考根目录无秘密的 [`.env.example`](../.env.example) 创建本机 `.env`（不要提交真实密钥），填写你所用网关的 `BOTC_MODEL`、`BOTC_MODEL_BASE_URL` 和 `BOTC_MODEL_API_KEY`；可用 `BOTC_MODEL_MAX_TOKENS` 设输出上限（默认 65536，允许 1–384000，实际受模型网关限制）。思考档默认 `high`，`BOTC_MODEL_REASONING=off|low|mid|medium|high` 可供对照，`BOTC_MODERATOR_MODEL_REASONING` 可独立设置私密裁定；独立公开主持进程默认 `high`，不继承通用思考档设置。

正常房间服务固定使用仓库锁定的 DeepSeek Harness 托管 AI 玩家与私密裁定，并为每局启动独立公开主持；不提供运行时切换开关。启动只接受本机回环地址（`127.0.0.1`、`localhost`、`::1`），拒绝监听外部地址。建议开局前先同步剧本缺少的 Wiki 资料，给 AI 补上角色玩法和细节。可跳过，下载失败也不影响启动：

```bash
corepack pnpm wiki:sync --script './data/script/#黯月初升.json' --missing-only
```

以下命令按固定种子启动房间服务：

```bash
node --env-file=.env apps/server/src/main.ts './data/script/#黯月初升.json' \
  --rules './data/rule/roles.json' --players 10 --seed 1 --port 3000 --developer
```

网页另开终端：

```bash
TABLE_SERVER_URL=http://127.0.0.1:3000 \
  corepack pnpm -C apps/web dev --port 5173 --strictPort
```

打开 `http://127.0.0.1:5173` 创建房间、入席、准备并开局；开局才启动模型。默认随机抽阵容；用 `--players`、`--seed` 或 `--deal` 指定人数、复现种子/角色。`--all-ai` 创建全 AI 本机试局（不能用于真人桌）；`--developer` 启用仅本机回环可访问的开发者窗口；`--help` 查看完整参数。房间和进程内记录重启不恢复；停止服务会结束其启动的本机 Worker。

角色参考保存在本机 `data/wiki/`，房间服务不会联网抓取 Wiki，缺页仍可开局。资料的注入和查询方式见[玩家策略](agents/player-policy.md)。

## 本机测试接口与权限

正常启动会自动为 AI 玩家、私密裁定、公开主持读/写生成互不相同的随机凭据；若显式配置令牌，会校验玩家、裁定和公开主持凭据不能复用。房间父进程只把房间地址、所需模型配置和对应职责的凭据传给 Worker 或公开主持，不把 `.env` 中的其他字段或密钥传给无关工具。

| 权限/参数 | 用途 |
| --- | --- |
| `BOTC_PLAYER_AGENT_TOKEN` | 本机 AI 玩家座位视图、规则/社交命令、未提交报告；与裁定令牌不同。 |
| `BOTC_ADJUDICATOR_TOKEN` | 私密裁定者视图与裁定命令；只在裁定窗口提供授权魔典。 |
| `BOTC_PUBLIC_HOST_TOKEN` / `BOTC_PUBLIC_HOST_WRITE_TOKEN` | 公开主持的公开只读凭据与公开发言写凭据分离，不暴露私聊或魔典。 |
| 开发者页 `/developer/` | 约每秒刷新；可看会话、公开主持、模型回复、工具调用、回执和完整魔典，可强制结束当前试局或一键导出；只在显式开启 `--developer` 的本机回环可用，不是玩家或外网入口。 |
| `POST /api/developer/rooms/:id/export` | 本机开发者一键导出当前（含已结束）房间；写入 `BOTC_ARCHIVE_DIR` 或默认 `~/code/.botc-archive/developer-export-<房号>-<时间>-*`，目录 0700、文件 0600，不改房间或规则。 |
| `BOTC_ARCHIVE_DIR` | 可选，指定本机开发者导出归档的根目录；只创建自己的私有子目录，不修改已有根目录权限。 |
| `--model-usage-out <新文件>` | 将默认运行日志里的模型监控写入本机归档，以便导出复盘；文件权限 0600，不记录提示词、推理或正文。见[复盘工具说明](../tooling/README.md)。 |

每次模型请求结束时，服务默认单独输出一行 `LLM` JSON 日志，包含产品场景、状态、首 token、JSON 正文首 token、请求总耗时及供应商返回的用量（含缓存）。不需要开启开发者窗口。

## 本地规则与复盘命令

```bash
corepack pnpm script:check './data/script/#梦殒春宵.json' --seats 1,2,3,4,5,6,7,8,9,10
corepack pnpm script:play './data/script/#梦殒春宵.json' --rules './data/rule/roles.json' --players 10 --seed 19
corepack pnpm rules:simulate './data/script/#梦殒春宵.json' --library ./data/rule/roles.json --seeds 3 --days 3
corepack pnpm replay:md /path/to/run-dir
```

`rules:simulate` 是现有的规则冒烟命令；`--all-ai` 是现有的本机试局入口。它们不等于规划中的[本地全 AI 模拟器](architecture/README.md#本地全-ai-模拟器规划)，后者是纯本地工具，还需接通自动运行与现有导出工具，不做在线页面。

规则导入、版本和硬编码边界见[规则架构](architecture/rules.md)；回放导出、权限、本机归档的模型用量与备注用法见 [复盘工具说明](../tooling/README.md)。本机归档目录不提交到 Git。

## 规则资料与测试

角色规则按[规则架构](architecture/rules.md)和本地 [role-rules skill](../.agents/skills/role-rules/SKILL.md) 离线准备、校验与入库。`pnpm script:check` 和模拟工具的覆盖报告只用于本机验证，不把旧快照报告作为当前验收；需要查看时生成到本机归档。`pnpm check` 覆盖类型、测试、Web 构建和 Markdown 链接。

早期规则和素材只作 Git 历史参考；当前旧 JS 规则实现与 TS 契约不兼容，不能混入运行文档。
