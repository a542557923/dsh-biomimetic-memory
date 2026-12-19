# 仿生分层记忆引擎（DeepSeek Harness 插件）

按 `rp_biomimetic_memory_spec.md` 落地的 **多平台社交角色扮演仿生记忆引擎**，装进当前 Harness 后提供：

- 5 个模型可调用工具：`memory_ingest` / `memory_recall` / `memory_consolidate` / `memory_profile` / `memory_notes`
- 每次组装的系统提示上下文：Tier-0 核心记忆 + 鱼塘熟人 + 工具使用约定
- Web GUI 里的「仿生记忆引擎」面板：卡片浏览/检索/归档/删除、群友画像、六维唤醒试算
- 后台每 10 分钟扫描一次：攒够 40 条有效消息自动批量整合，每日 04:00 后自动遗忘归档与核心晋升

数据落在**单个本地文件**里，无需 Milvus / Neo4j / Redis 等外部进程。

## 仓库结构

- 根目录：DeepSeek Harness 插件（工具、系统提示上下文、Web 面板、`lib/bridge.mjs` 本地记忆桥）
- [`astrbot-adapter/`](astrbot-adapter/README.md)：AstrBot 适配器插件，把 AstrBot（NapCat/OneBot v11）接入同一个 SQLite
- [`test/`](test)：引擎与工具/HTTP 的 Node 测试
- `docs/`：本地 API 取证笔记（不随仓库发布）

## 与规范的对应关系

| 规范章节 | 本插件实现 |
| --- | --- |
| §2 入口噪声过滤 + 四层上下文 | `lib/greenlight.js` 噪声门；`lib/prompt.js` Tier0/Tier1/Tier3 组装（`buildRoleplayMessages`）+ Harness 用的精简上下文 |
| §3 数据模型 / SQLite Schema | `lib/store.js`：`memory_notes`、`memory_notes_fts`(FTS5 trigram)、`memory_embeddings`、`user_profiles`、`profile_fact_history`、`memory_events`、`meta` |
| §4.1 艾宾浩斯遗忘 | `lib/scoring.js`：`R = exp(-Δt/(5·S))`，唤醒后 `S += 0.5·(1+importance/10)`，`R<0.15 且 importance<6` 归档 |
| §4.2 六维混合打分 | `lib/retriever.js`：绿灯 0.30 / 说话人 0.20 / 语义 0.20 / PPR 0.10 / 重要度 0.10 / 保鲜度 0.10，返回逐项分 |
| §4.2 核心晋升 | `lib/consolidator.js`：`CoreScore = 0.6·imp/10 + 0.4·tanh((S-1)/5)`；只有 `importance ≥ 6` 且 `CoreScore ≥ 0.35` 才晋升，提示块有 1200 字上限 |
| §5.1 后台总结 Prompt | `lib/prompt.js` 的 `CONSOLIDATION_SYSTEM_PROMPT`；`memory_consolidate` 的 `preview` 模式把完整模型输入交回给当前 Agent |
| §5.2 四层消息组装 | `buildRoleplayMessages()` 可直接给 OneBot / B站 / 抖音适配器复用 |
| §6 目录结构 | `lib/` 按 store / greenlight / retriever / consolidator / prompt_builder 拆分；`lib/http.js` 是面板 API |
| 检查清单 1 零外部数据库 | 单文件 SQLite；`sqlite-vec` 缺失时自动降级为 **BLOB + 精确余弦**（Node 24 内置 SQLite 无 vec0，实测已走降级路径） |
| 检查清单 2 多群隔离 | `memory_recall` 的 `scope_mode`：`strict` / `shared_global`（默认）/ `cross_platform`；画像按 `platform+user_id` 跨群共享 |
| 检查清单 3 攒批异步 | `lib/engine.js` 的 `backgroundSweep()` + ingest 达阈值时 `setTimeout(…, 0)` 异步触发，不在回复主链路 |
| 检查清单 4 可观测性 | 每张唤醒卡都带 `greenlight_score / user_match_score / vector_score / ppr_score / importance_score / ebbinghaus_retention / final_score`，面板「唤醒调试」可视化 |

## 安装

在本仓库目录下由 Harness 的 `plugin_manager` 安装：

```powershell
# 在 Harness 里由 Agent 调用；target 指向本仓库的绝对路径
plugin_manager install_bundle target="<本仓库绝对路径>"
```

安装后在 Web GUI 左侧栏出现鱼形图标，点开即面板。插件行标题为「仿生分层记忆引擎」。

## 分享给其他人

### 方式 A：GitHub 直装（推荐）

把仓库地址发给对方：

```text
https://github.com/a542557923/dsh-biomimetic-memory
```

在对方的 DSH 里安装这个 spec：

```text
github:a542557923/dsh-biomimetic-memory
```

或直接让对方对 Agent 说：

```text
帮我安装 plugin_manager install_bundle target="github:a542557923/dsh-biomimetic-memory"
```

DSH 的插件管理器支持 registry / 绝对路径 / git 地址 / tarball 四种 spec。装完如果提示需要重启，重启 DSH 后再启用 bundle；Client 面板一般刷新页面即可出现。

### 方式 B：ZIP 或本地目录

对方从 GitHub「Download ZIP」解压后，在 DSH 里：

```text
plugin_manager install_bundle target="<解压后的目录绝对路径>"
```

### 方式 C：离线 tarball

在仓库里执行：

```powershell
npm pack
```

把生成的 `*.tgz` 发给对方，对方安装：

```text
plugin_manager install_bundle target="<本机 tgz 路径>"
```

### 方式 D：发布到 npm（可选）

当前包名是 `@local/dsh-biomimetic-memory`，只适合 GitHub/本地分发。要发 npm，需要先改成自己的 scope 并去掉 `private`：

```json
{
  "name": "@a542557923/dsh-biomimetic-memory",
  "private": false,
  "publishConfig": { "access": "public" }
}
```

然后 `npm publish`。对方之后就能按包名安装。

> AstrBot 适配器不通过 DSH 安装：把仓库里的 `astrbot-adapter/` 目录复制到 `<AstrBot>/data/plugins/astrbot_plugin_biomimetic_memory` 即可。记忆数据不会随插件分发，每个人使用自己的本地 SQLite。

## 数据文件

默认：`~/.dsh/data/biomimetic-memory/memory.sqlite`；若 Host 进程设置了 `DSH_PROFILE_DIR`，则落在 `<$DSH_PROFILE_DIR>/data/biomimetic-memory/memory.sqlite`。

可用环境变量覆盖：

| 变量 | 作用 |
| --- | --- |
| `DSH_BIOMIMETIC_MEMORY_DB` | 指定完整 `.sqlite` 路径 |
| `DSH_BIOMIMETIC_STORE=json` | 强制 JSON 单文件后端（调试/极端环境） |
| `DSH_BIOMIMETIC_SILICONFLOW_API_KEY` | **可选（推荐）**：填一个硅基流动 Key，一键开启免费 `BAAI/bge-m3` 语义向量 + `deepseek-ai/DeepSeek-V3` 自动睡眠总结（也可读取 `SILICONFLOW_API_KEY`） |
| `DSH_BIOMIMETIC_EMBED_API_URL` / `KEY` / `MODEL` | 可选单独覆盖 Embedding 接口（默认 `https://api.siliconflow.cn/v1` + `BAAI/bge-m3`；本机 Ollama 可填 `http://127.0.0.1:11434/v1` 免 Key） |
| `DSH_BIOMIMETIC_LLM_API_URL` / `KEY` / `MODEL` | 可选单独覆盖睡眠整理 LLM 接口（硅基流动默认 `deepseek-ai/DeepSeek-V3`；填 `https://api.deepseek.com/v1` 时默认 `deepseek-chat`） |
| `DSH_BIOMIMETIC_EMBED_ENABLED=0` / `DSH_BIOMIMETIC_LLM_ENABLED=0` | 显式关闭对应的远端能力，强制使用纯本地兜底 |

> 零配置时完全离线运行（512 维本地哈希向量 + 本地启发式整理）；配置远端接口后如遇网络或上游异常，会自动降级回本地兜底，不中断对话与记忆写入。首次切换到 `BAAI/bge-m3` 后，召回时会自动渐进补算旧卡片向量，也可调 `memory_notes { action: "reindex" }` 一次性全量重建。

`.sqlite-wal` / `.sqlite-shm` 是 SQLite 正常日志文件；备份时复制主文件即可（或先停 Harness）。

## 相关性门槛与加固语义

从 v0.1.1 起，`memory_recall` 不再“只要分数大于 0 就返回”：

- 默认 `min_score = 0.25`、`min_vector = 0.20`（**raw cosine**，不是 `(cos+1)/2`）。
- 绿灯词命中时直接通过；说话人匹配会把向量门槛放宽到 `min_vector * 0.5`（不再无条件放行无关闲聊）；其余情况必须同时满足“向量分 ≥ 0.20”和“最终分 ≥ 0.25”。
- 无关查询会返回**空数组**，这是正常结果，不是故障。
- 阈值可用 config 或环境变量覆盖：`DSH_BIOMIMETIC_MIN_SCORE`、`DSH_BIOMIMETIC_MIN_VECTOR`、`DSH_BIOMIMETIC_REQUIRE_SIGNAL=0`。
- 默认召回会带最近 3 条同群/同串消息作为上下文；只测当前句时传 `includeRecent:false`。

加固语义：

- `memory_recall` 工具默认 `reinforce: true`；
- HTTP / bridge 的 `recall` 默认也加固，`preview: true` 或 `reinforce: false` 才是只读预览；
- 面板「唤醒调试」固定走预览，不写库、不加固。

## 工具速查

| 工具 | 关键参数 | 返回 |
| --- | --- | --- |
| `memory_ingest` | `platform`、`scope_id`、`user_id`、`nickname`、`content`；或 `messages[]` | 采纳/仅短期、噪声分与理由、待整合条数、是否达批量阈值 |
| `memory_recall` | `query`、`platform`、`scope_id`、`user_id`、`limit`、`scope_mode`、`reinforce`、`min_score`、`min_vector` | Top-K 卡片 + 六维分项 + 触发词；可能为空；默认复习加固 |
| `memory_consolidate` | `mode=auto\|preview\|apply`、`platform`、`scope_id`、`payload` | 新模式：卡片/画像/维护结果；preview 模式返回整合 Prompt 与流水 |
| `memory_profile` | `action=list\|get\|update\|history`、`user_id`、`affection_delta`、`facts` | 画像、好感度、状态覆写历史 |
| `memory_notes` | `action=list\|search\|get\|archive\|delete\|maintain\|reindex\|stats` | 卡片管理 / 维护 / 向量重建 / 统计 |

典型用法：

```text
用户：记得阿伟上次立的倒立洗头 flag 吗？
Agent → memory_recall {platform:"qq", scope_id:"group_123", user_id:"12345678", query:"阿伟 倒立洗头"}
Agent ← 命中「倒立洗头」绿灯卡，附带 2026-10-20 的原话与分数明细
```

无模型密钥也能整理记忆：`memory_consolidate {mode:"auto"}` 走本地启发式（分词、承诺/里程碑信号、画像好感度）。想用 DeepSeek 产出更高质量的卡片：`preview` → 自己按返回的 Prompt 输出 JSON → `apply`。

## 面板

- **记忆卡片**：平台/隔离域筛选、内容与绿灯词检索、重要度徽章、强度/想起次数/上次想起、归档恢复、二次确认删除
- **群友画像**：昵称、专属外号、关系阶段、好感度进度条、当前有效状态
- **唤醒调试**：输入模拟消息 + 说话人，查看六维打分与触发词（不写库、不加固）
- 顶部：刷新 / 遗忘与晋升 / 睡眠整合（后台整理当前筛选的群或全域）

## 自测

```powershell
cd <本仓库>
node test/engine.test.mjs     # 19 项：存储、噪声门、遗忘归档、绿灯强唤醒、隔离、跨进程同步、阈值、核心晋升、提示预算…
node test/tools.test.mjs      # 3 项：5 个工具注册/渲染、认证 API、bridge 加固/scope_mode/include_core/all_scopes 回归
node test/providers.test.mjs  # 4 项：硅基流动配置解析、bge-m3+DeepSeek-V3 端到端、512→1024 平滑升级、故障降级
```

`docs/dsh-plugin-api-notes.md` 是本地 API 取证笔记，不随仓库发布。

## 已知边界

- 本插件是 **Harness 侧记忆引擎**：它提供工具与面板，不内置 QQ/B站/抖音 长连接。实际接入时由 OneBot/AstrBot 适配器把事件转成 `memory_ingest` 调用（`lib/prompt.js` 的 `buildRoleplayMessages` 可直接用于回复组装）。
- 零配置时走本地 512 维哈希嵌入 + 本地启发式整理（绿灯词与说话人关联为主信号）；填入 `DSH_BIOMIMETIC_SILICONFLOW_API_KEY`（或自定义 OpenAI 兼容 Embedding/LLM 接口）即可启用真语义检索（默认硅基流动免费 `BAAI/bge-m3`）与自动 LLM 睡眠总结（默认 `deepseek-ai/DeepSeek-V3`），且上游故障时自动降级本地兜底。
- 面板数据通道优先走 Connection 的鉴权路由 `/api/biomimetic-memory`，同时保留 `/biomimetic-memory/` 裸路由兜底；裸路由要求 `x-biomimetic-memory: 1` 请求头。

## 更新日志

完整版本记录见 [`CHANGELOG.md`](CHANGELOG.md)。

### v0.2.0 升级（硅基流动 / OpenAI 兼容可选接入）

- 新增 [`lib/providers.js`](lib/providers.js)（零第三方依赖），支持单个 `DSH_BIOMIMETIC_SILICONFLOW_API_KEY` 一键开启硅基流动免费 **`BAAI/bge-m3`**（1024 维语义向量）与 **`deepseek-ai/DeepSeek-V3`** 自动睡眠总结，也支持单独覆盖为 DeepSeek 官方 API 或本机 Ollama。
- `decodeVector` 支持任意向量维度（512 / 768 / 1024 / 1536），旧 512 维卡片在召回时自动渐进升级，并新增 `memory_notes action=reindex` 与 HTTP `reindex` 一键重建全库向量。
- 远端异常时自动优雅降级至本地哈希向量 / 本地启发式整理，且绝不覆盖库中已有的 1024 维真向量。
- AstrBot 适配器配置页新增硅基流动 / Embedding / LLM 可选项并透传至 `bridge.mjs`；Web 面板底部实时显示当前向量与整理引擎；新增 4 项 Provider 回归测试（总计 26 项）。

### v0.1.2 修复

- 修复归档卡片绿灯强唤醒绕过多群隔离的问题，并在加固唤醒后自动苏醒。
- 校准说话人匹配门槛，防止无关闲聊强行翻旧账；`HTTP / bridge` 透传 `scope_mode` 与 `include_core`。
- `SqliteStore` 通过 `PRAGMA data_version` 实现跨进程缓存同步，修复 SQLite 搜索过滤、`COUNT(*)`、事务与本地日期维护时区问题。
- 修复 AstrBot 适配器空画像误注入、并发拉起多 Bridge 进程、缺少 Tier-0 注入及 `bridge.mjs` 独立后台维护等问题。
- 修复 Web 面板下拉域列表与未选群时「睡眠整合」逻辑，回归测试扩展至 22 项。

### v0.1.1 修复

- 向量相似度改为 raw cosine，去掉无关文本约 0.5 的底噪。
- 召回增加 `min_score / min_vector / require_signal` 门槛，绿灯/说话人强信号直通，无关查询返回空。
- 修复 HTTP/bridge `recall` 走 preview、`reinforce` 不生效的问题；新增只读 `preview` 语义。
- 核心卡晋升增加 `importance ≥ 6`、`CoreScore ≥ 0.35` 门槛，Tier-0 提示增加单卡 160 字/总量 1200 字预算。
- 关键词提取去掉“评价一”这类跨词碎片；保留“林北”等短名。
- 测试从 14 项扩展到 17 项，覆盖无关查询、核心门槛、提示预算和 bridge 加固。

## 许可证

本项目采用 [MIT License](LICENSE)。

