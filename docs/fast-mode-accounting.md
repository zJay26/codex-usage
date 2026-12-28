# Fast 和 Ultrafast 用量与费用

Dashboard 按常规、Fast、Ultrafast 展示原始 Token。趋势图同时绘制总量和加速合计，可筛选任一速度单独查看。模式未确认的记录暂归常规，事件导出保留判断依据。

## 模式证据

计数只来自 Session JSONL。速度证据按以下次序使用。

1. 同一轮的 `turn_context.service_tier`。
2. 同一物理日志中、当前线程已生效的 `event_msg.thread_settings_applied`，读取 `thread_settings.service_tier`。仅影响随后的用量，重启后从文件游标继续。同轮切换模式时分请求归属，父线程设置不会传给子线程。
3. 同一 Codex Home 的 `logs_*.sqlite` 中，`codex_core::session::handlers` 的 `TurnInput` 请求。兼容嵌套 `Submission` 和带 `submission_id` 的结构化诊断。
4. `feedback_tags` 的采样请求上下文及 `tags_json.service_tier`。线程和轮次须能匹配。功能开关不能作为实际使用证据。

`fast`、`priority` 表示 Fast，`ultrafast` 表示 Ultrafast，`default` 表示常规。诊断字段 `Some(None)` 表示明确清除速度设置，归为常规。`None` 表示没有覆写，保持未确认。同一等级的证据发生冲突时，该轮保留未确认分类。

解析器按结构识别字段，跳过提示词中的字符串及转义内容。数据库只保存模式元数据，不保存诊断正文。记录表示请求选择的模式，不能证明服务端最终处理等级或真实扣费。概览按选定范围显示已确认模式的 Token 占比。诊断游标完成表示已检查当时可用的日志，可能仍有未知模式。

## 历史与升级

本次升级沿用 schema v12。首次扫描重置元数据回填标记和诊断游标，保留已入账事件、文件进度及已轮转的诊断证据。已处理日志会按文件重新读取一次。请求模型优先使用 `token_usage_record.model`，迟到的同轮上下文可以补齐空值。分叉首条旧快照与父日志指定边界完全匹配时，旧行标为 `fork_replay`，保留原始数值并从汇总排除。显式重建会重新解析 JSONL 的模式，失败时回滚。

v2.8.0 将 schema v11 升至 v12，按已保存的明确 `service_tier` 补认 Ultrafast，只更新事件和轮次的模式。费用在查询时按新目录重算。此前为 6.2 正式标识或其日期快照设置的临时别名、单价由内置价格接替，其他本机映射继续生效。

schema v7 到 v8 为增量迁移，不清除账目或扫描游标，不要求全量重建。更早版本已有的重建要求继续保留。首次扫描会读取旧 JSONL 的模式元数据，并分批导入尚存在的诊断记录；后续按诊断游标增量补齐，晚到证据可重新分类已入账事件。

诊断回填只更新模式字段，不更改 token、事件 ID、日期、模型、任务或归属。诊断日志丢失、锁定、轮换或格式不兼容时，计数继续工作，无法确认的部分暂按常规统计。历史覆盖率取决于本机保留的证据，Fast 为零不意味着从未使用 Fast。

## 费用口径

<!-- pricing:start -->

加速费用以 Standard 短上下文 API 文本价格为基数，乘以 Codex 订阅内含额度倍率。下表用于本地估算，保留旧型号的历史倍率。定价核对日期为 2026-12-29。[OpenAI 速度倍率](https://learn.chatgpt.com/docs/pricing)

| 模型 | Fast | Ultrafast |
|---|---:|---:|
| GPT-6.3 Astra、GPT-5.4 | 2× | — |
| GPT-6.2 Astra、GPT-6.2 Sol | 2× | 6× |
| GPT-6.1 Sol、GPT-6 Astra | 2.5× | 8× |
| GPT-6.1 Terra、GPT-6 Sol、GPT-6 Luna、GPT-5.6 Sol、GPT-5.6 Terra、GPT-5.6 Luna、GPT-5.5 | 2.5× | — |

<!-- pricing:end -->

缺少价格或倍率的部分列入未定价 Token。GPT-6.3 Astra 不支持 Ultrafast，遇到此组合时保留用量并标记倍率缺失。GPT-6.3 Astra 和 GPT-6.2 的 Cache Write 采用 30 分钟保留价。长上下文、12 小时缓存、购买 credits、API 或 Enterprise PAYG 的实际费用请按对应账单口径核对。

## API 与导出

- 汇总、趋势、分解、任务和费用报告中，`modes.regular + modes.fast` 为全部原始 Token。`modes.ultrafast` 是 `modes.fast` 的子集，`modes.unknown` 是 `modes.regular` 的子集。
- 统计及导出接口支持 `mode=regular|fast_only|ultrafast|fast|unknown`。省略表示全部，`fast_only` 仅选 Fast，`fast` 选两种加速模式的合计。
- `/api/v1/cost-estimate`、`/api/v1/sessions`、`/api/v1/session-estimates` 接受 `cost_basis=codex_fast_weighted`。省略参数仍返回原有 Standard API 估算，Dashboard 显式使用新口径。
- `regular_mode_usd + fast_mode_usd` 为已定价费用总额，`ultrafast_mode_usd` 已包含在 `fast_mode_usd` 内。`standard_base_usd` 为基础估算，`fast_surcharge_usd` 为两种加速模式产生的附加费用。
- JSON/CSV 原始事件导出增加 `service_mode`、`service_tier`、`mode_source`、`mode_assumed`。`service_mode=unknown` 与 `mode_assumed=true` 保留事实边界，不将暂按常规估算写成已确认的常规模式。
- 状态接口的 `mode_backfill` 展示诊断补齐进度；模式变化会提升数据版本，失效相关统计与费用缓存。

## 验证

运行 `go test ./...`、`go vet ./...`、`npm test`、`git diff --check`。测试覆盖模式切换、缺失字段、伪字段、重启与日志轮换、证据冲突、增量迁移、定价与模式筛选、缓存隔离和响应式界面。

可选本机验收：先使用 SQLite online backup 将账目复制到 `dist/fast-acceptance/usage.sqlite`，再设置 `CODEX_USAGE_AUDIT_COPY` 和 `CODEX_USAGE_AUDIT_HOME`，运行 `go test ./internal/usage -run '^TestModeBackfillLocalSnapshot$' -v -count=1`。它只更新副本的模式，比较补齐前后的原始事件 SHA-256，并输出同目录的 `audit.json`。如需核对特定 Fast 回合，可以在本机将 `CODEX_USAGE_AUDIT_SAMPLES` 设为 JSON 数组，每个对象包含 `session_id` 和 `turn_id`。
