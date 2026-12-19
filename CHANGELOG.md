# Changelog

本文档记录 `dsh-biomimetic-memory` 的主要变更与修复。

## [0.2.0] - 2026-12-19

### 新增（硅基流动 / OpenAI 兼容可选接入）
- **可选 Embedding 与 Consolidator LLM Provider**（`lib/providers.js`，零第三方依赖，纯原生 `fetch`）：
  - 配置单个 `DSH_BIOMIMETIC_SILICONFLOW_API_KEY`（或 `SILICONFLOW_API_KEY`）即可一键开启硅基流动免费 **`BAAI/bge-m3`**（1024 维中英多语言向量）与 **`deepseek-ai/DeepSeek-V3`** 自动睡眠总结。
  - 支持通过 `DSH_BIOMIMETIC_EMBED_*` 与 `DSH_BIOMIMETIC_LLM_*` 分别覆盖地址、Key 与模型（如：硅基流动做 Embedding + `https://api.deepseek.com/v1` `deepseek-chat` 做总结，或本机 Ollama `http://127.0.0.1:11434/v1` 免 Key 本地向量）。
  - 零配置时 100% 保持原纯本地离线模式（512 维哈希向量 + 启发式整理）。
- **多维度向量兼容与平滑迁移**：
  - `decodeVector` 支持任意维度（512 / 768 / 1024 / 1536 等），无需修改 SQLite Schema。
  - 启用远端 Embedding 后，召回自动渐进升级旧 512 维卡片；新增 `memory_notes { action: "reindex" }` 工具与 HTTP `reindex` 路由支持一键全量重建向量。
- **故障优雅降级**：
  - Embedding API 超时或出错时自动回落本地 512 维哈希打分，且不覆盖库中已保存的高维语义向量。
  - LLM 整理 API 出错或返回异常时自动回落本地启发式整理（返回 `engineMode: "heuristic-fallback"`），保证后台整合不断链。
- **可观测性与适配器配置**：
  - `stats` 与 Web 面板底部状态栏实时显示当前 `embedProvider` 与 `llmProvider`（绝不暴露任何 API Key）。
  - AstrBot 适配器配置项（`_conf_schema.json` / `main.py`）新增硅基流动与独立 Embedding/LLM 配置并自动透传至 `bridge.mjs`。
- **回归测试**：新增 `test/providers.test.mjs`（4 项端到端测试），全库测试扩展至 26 项。

## [0.1.2] - 2026-12-19

### 修复（核心引擎与存储）
- **多群隔离修复**：归档卡片的绿灯强唤醒（`forced`）现在同样受 `scopeFilter` 约束，避免 `strict` 模式下跨群/跨平台泄露已归档记忆。
- **相关性门槛校准**：说话人匹配（`user_id`）不再无条件绕过相关性门槛，改为把向量门槛放宽至 `min_vector * 0.5`，既防止无关闲聊频繁翻旧账，又保留同话题下的熟人优先召回。
- **跨进程 SQLite 缓存同步**：`SqliteStore` 通过 `PRAGMA data_version` 检测外部进程写入，自动失效 `vectorCache`、绿灯关键词缓存与 `HippocampusGraph`，解决 DSH 与 `bridge.mjs` 双进程共享同一数据库时的脏读问题。
- **SQLite 检索与计数修复**：
  - `SqliteStore.searchNotes` 在 FTS5 与 LIKE 路径下均完整应用 `platform`、`scopeId`、`strategy`、`archived` 过滤条件。
  - `SqliteStore.listNotes` 补齐 `includeArchived: false` 语义，与 `JsonStore` 一致。
  - `SqliteStore.countNotes` / `countEvents` 改为 SQL `SELECT COUNT(*)`，消除 500 条截断与全行反序列化开销。
  - `replaceFacts` 在写入 `profile_fact_history` 的同时同步更新 `user_profiles.active_facts_json`。
- **整合与维护稳定性**：
  - `applyConsolidation`、`autoConsolidate` 与每日维护包裹在 `BEGIN IMMEDIATE` 事务中，保证写入原子性与双进程并发安全。
  - `ingestEvent` 正确采用配置的 `autoThreshold` 并兼容 `scope_id` / `user_id` 参数；`ingest` 绿灯扫描改用 revision 缓存避免每次全表反序列化。
  - `backgroundSweep` 每日 04:00 维护统一采用本地日期判断，修复 UTC+8 时区同一天触发两次维护的问题。
  - 归档卡片被绿灯强唤醒并加固（`reinforce: true`）后自动苏醒（`archived = false`）。
  - `autoConsolidate` 返回的 `updatedProfiles` 仅包含本轮实际更新的画像；新增 `allScopes` 参数支持一次整合全部待处理隔离域。
  - `openStore()` 失败后清除缓存 Promise 允许后续重试；`memory_profile` 缺少 `user_id` 时返回明确错误提示。
- **人设配置透传**：将 `botId` / `botName` / `botNames` 从引擎配置透传至噪声门、启发式整理与落库流程，保留默认大肥鱼人设同时便于自定义。

### 修复（HTTP / Bridge / Web 面板 / AstrBot 适配器）
- **HTTP 与 Bridge**：
  - `dispatch('recall')` 透传 `scope_mode`，并支持 `include_core: true` 顺带返回 Tier-0 核心记忆；新增 `core` action。
  - `lib/bridge.mjs` 默认开启每 10 分钟一次的 `backgroundSweep` 定时任务（可通过 `DSH_BIOMIMETIC_BRIDGE_SWEEP=0` 关闭），支持仅运行 AstrBot 时的 24/7 自动整理与每日维护。
- **Web 面板**：
  - `state` 接口的 `scopes` 列表改由全库统计，避免筛选单个群后其他群从下拉框消失。
  - 未筛选具体群时点击「睡眠整合」自动传 `all_scopes: true`，覆盖所有待整合的群/隔离域。
  - 修复连续触发顶部提示条时旧定时器提前清除新提示的问题。
- **AstrBot 适配器**：
  - 修复无召回且无画像时 `{"profile": null}` 被误判为真值、导致每条 LLM 请求都注入空记忆块的问题。
  - 为 `_ensure_bridge()` 增加 `asyncio.Lock`，避免并发消息同时拉起多个 `bridge.mjs` 子进程。
  - 接入 Tier-0 核心常驻记忆注入（新增 `inject_core` 配置开关，默认开启，受 160 字单卡 / 1200 字总量预算约束）。
  - `_conf_schema.json` 中 `memory_api` 默认值改为 `"auto"`（确保修改 `bridge_port` 生效），并修正描述错别字。

### 测试与工程卫生
- 清理仓库根目录残留的临时测试目录；测试临时目录改用系统 `os.tmpdir()`。
- 回归测试从 17 项扩充至 22 项（`test/engine.test.mjs` 19 项 + `test/tools.test.mjs` 3 项），覆盖上述所有修复场景。

---

## [0.1.1] - 2026-10-28

- 向量相似度改为 raw cosine，消除无关文本约 0.5 的底噪。
- 召回增加 `min_score` / `min_vector` / `require_signal` 相关性门槛，无关查询返回空。
- 修复 HTTP / bridge `recall` 默认不加固的问题，明确只读 `preview` 语义。
- 核心卡晋升增加 `importance ≥ 6` 与 `CoreScore ≥ 0.35` 门槛，Tier-0 提示增加单卡 160 字 / 总量 1200 字预算。
- 改进关键词提取，过滤跨词碎片并保留短人名。
- 测试扩充至 17 项；补充共享安装说明并将 `lib/bridge.mjs` 打入发布包。

---

## [0.1.0] - 2026-10-28

- 初始发布：实现面向 DeepSeek Harness 的仿生分层记忆引擎（5 个 Agent 工具、Tier-0 系统提示注入、Web 调试面板、单文件 SQLite + JSON 降级后端、六维混合打分、艾宾浩斯遗忘与核心晋升）及 AstrBot 适配器。
