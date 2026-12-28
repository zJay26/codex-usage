# Task costs and usage analysis · 任务与用量分析

Open **Analysis** for the current filters or use **Task analysis** on a session. A task includes its explicitly linked descendants. Read the root total once. Select a comparison dimension and two groups to see their difference. Missing history reduces the available baseline. An increase in a model, project and task can describe the same usage. Dollar amounts are local estimates, and the optional per-request valuation is a separate comparison. See [benchmarks](#benchmarks).

## 一次任务花了多少

1. 在「明细」选择日期、项目或模型，点击目标会话的「任务分析」。也可以进入「分析」，选择今天、7 天、30 天或全部。记录按本机账本时区归属。跨天任务只统计选定区间内的用量。
2. 查看根任务的含下级费用，再对照成员的自身费用。父节点已含下级，逐行相加会重复计算。仅作上下文的祖先不增加账单。只有明确的父子关系会合并，fork 来源单列。缺失关系和循环会限制归属精度。
3. 展开估算口径，检查输入、缓存读取、缓存写入与输出。推理包含在输出内。加速附加已包含在加权费用内。留意未定价、速度未知及补量标记。百分比只在分母有效时有意义。
4. 在时间线核对轮次和单条用量。完整轮次按会话与轮次 ID 统计当前筛选范围内的事件，跨页也只应读一次。具备请求级证据时，另列按实际上下文长度判档的标准估值。不要将它叠加到任务总额。[价格库规则](pricing.md)
5. 「用量对比」支持模型、速度、模型与速度组合、角色及当前页任务。比较 B 相对 A 的变化时，同时检查样本量和定价覆盖。任务内容、上下文及缓存均会影响成本，不能据此直接判定模型质量或运行速度。导出按当前筛选与所选任务执行，更换对比对象不会改变导出范围。

## 如何解读异常

在同一筛选范围内，对照此前 7 个自然日中有用量的日期。至少需要 3 个活跃日。缺失日期不补零。按日选择时间范围时，可向前补取基线，历史数据只用于对照。当前日可能尚未结束，短时间窗口可能缺少可比数据。

| 信号 | 触发条件 |
| --- | --- |
| 用量突增 | 至少达到活跃日均值的 2 倍，且多出至少 10,000 Token |
| 缓存命中率下降 | 当日及基线累计输入各至少 10,000，命中率下降至少 20 个百分点 |
| 加速或子任务占比上升 | 当日总量至少 10,000，占比至少 50%，比基线增加至少 25 个百分点 |

突增时分别列出高于各自基线最多的任务、模型和项目。它们可能描述同一批事件，不能相加。可点击任务查看明细，结合加速占比和缓存变化判断。占比使用各组累计值计算。提示反映统计关联，不证明因果关系。

## Local API

`GET /api/v1/analytics?since=all&offset=0` returns summary, models, modes, roles, model/speed pairs, findings and up to 12 tasks per page. Append `&task=<URL-encoded session ID>&events_offset=0` for that root's members and up to 30 events. Use `selected` for the resolved root. Each offset counts rows. Use the same model, mode, search and time filters as the Dashboard. Compare `data_revision` across pages and reload if it changes. Date bounds are start-inclusive and end-exclusive. A query can include task names and project paths. Review exported data before sharing.

## 升级与恢复

退出旧版并备份本机统计目录与原始日志，尤其是准备重建时。升级后先让首次扫描完成，通常无需主动重建。多个 Codex Home 需全部成功后才更新完整扫描时间。重建无法核对旧事件时会回滚，请先检查源文件、挂载和配置。已明确确认的同源截断或重写可能改变历史合计。常规增量校验最多读取 4 KiB 前缀，前缀之后的等长改写可能无法发现。已有错误归属若缺少原始证据，无法保证自动修复。

## Benchmarks

Same host, Linux amd64, AMD EPYC 9V74, Go 1.26.12, GOMAXPROCS=9. The HTTP comparison uses v2.9.1 (`1b03c1f`) and the v3 implementation with the same benchmark harness and synthetic database generator. There are 1,000,000 usage events, 10,000 sessions, 2,000 roots and one model. All numbers below are **milliseconds**. Each cell is one timed operation on a shared host. Expect run-to-run variance.

| Endpoint | v2.9.1 cold | v3 cold | Cold speedup | v2.9.1 repeat | v3 repeat |
| --- | ---: | ---: | ---: | ---: | ---: |
| Task tree, 20 roots | 7145.873 | 1021.636 | 6.99× | 7773.470 | 0.252 |
| Summary | 4703.633 | 2518.382 | 1.87× | 3883.394 | 0.194 |
| Daily time series | 5364.893 | 3225.437 | 1.66× | 3656.934 | 0.759 |
| Weighted cost | 4530.985 | 3991.687 | 1.14× | 5418.224 | 0.335 |
| Model breakdown | 6391.038 | 3178.933 | 2.01× | 6340.070 | 3.829 |

Cold recreates the HTTP handler after warm-up. SQLite and OS caches stay in place. The measurements include handler work and response writes to an in-memory recorder, excluding network, browser layout, startup, ingestion and database generation. Repeat reuses the handler, fixed query, data revision, pricing and accounting day. New events invalidate response reuse. Moving time ranges, complete-hour queries, errors and responses above 512 KiB bypass storage. The new Analysis screen has no v2.9.1 equivalent and is outside this table.

**100 倍只在以上固定查询的缓存命中场景达到。** 这组数字不能代表首次导入、每次新增事件后的首查或页面端到端速度。冷查询仍会扫描所需历史。估价查询的单次内存分配量从 117.0 MB 降至 1.96 MB，但在这组数据上耗时仍接近 4 秒。

另测增量扫描。用 PR #54 原版（`ff54a14`）与加入批量检查点后的实现对照，预置一万个文件，随后每轮追加一条事件并校验入账。5 轮均值从 2184.14 ms 降到 123.42 ms（17.70×），单轮分配量从 77.68 MB 降至 13.71 MB。保留文件发现、前缀验证和写入。本项使用已预热的本机文件系统。

### Reproduce

For older revisions, copy only the matching v3 benchmark test file into a separate checkout before running its command. Both harnesses generate synthetic data in temporary directories. Omit the environment variable for 100,000 events.

```sh
# internal/server/dashboard_benchmark_test.go
CODEX_USAGE_BENCH_MILLION=1 go test -count=1 -timeout=20m -run '^$' -bench '^BenchmarkDashboardHTTP$' -benchtime=1x ./internal/server
# internal/usage/scan_benchmark_test.go
go test -count=1 -run '^$' -bench '^BenchmarkWarmScan$' -benchtime=5x -benchmem ./internal/usage
```
