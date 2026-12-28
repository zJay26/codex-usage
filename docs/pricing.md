# 价格库与估算假设

[内置价格库](../internal/pricing/catalog.json)是 Go 程序、静态演示、两份 README 价格表和[速度倍率表](fast-mode-accounting.md)共用的数据源。程序直接嵌入此文件，可离线使用，无需下载或迁移数据库。

## 用户如何读数

- 总览、任务和对比使用当前 Standard 短上下文文本价，缓存写入按 30 分钟估算。每次查询都用同一版价格重新计算所选时间段。输入已含缓存读取与写入，输出已含推理 Token。
- Dashboard 默认叠加订阅内含额度的 Fast 或 Ultrafast 倍率。模式未知时按常规基准暂估，缺少倍率时保留对应的基础估计并标记加权未定价。此时 `standard_base_usd` 和 `usd` 的覆盖范围可能不同，请先看未定价原因。
- 对于能核实的单次请求，`standard_request_estimate` 按整次输入量判档，包括缓存。仅在日志具有独立响应身份、线程与轮次、完整分类、精确计量，且价格库收录了该模型的长短档时提供。它是同一笔用量的另一种估值，不叠加到总额。
- 例如 GPT-6.3 Astra 请求输入 300,000、输出 10,000，无缓存。短档基准为 2.80 美元，按请求判档为 5.40 美元。两次请求各输入 150,000、输出 5,000 则合计 2.80 美元。超过 272,000 才切换长档。历史累计差值、缺口补量和按天汇总的数据都无法单独证明请求边界。
- 自定义别名使用目标模型的完整规则，自定义单价不继承名称相近模型的倍率和上下文档位。升级后官方模型及其日期快照使用内置价格，其他自定义映射保留。仅精确名称 `codex-auto-review` 使用本地零价规则，可手动覆写。
- 所有美元金额均为估值。套餐例外、购买的 Credits、12 小时保留、工具调用、地区附加费和实际发票需另行核对。请参阅 [OpenAI API 定价](https://developers.openai.com/api/docs/pricing) 和 [Codex 速度与额度](https://learn.chatgpt.com/docs/pricing)。

## 更新与验证

1. 在价格库更新条目和来源。`schema_version` 标识文件格式，`as_of` 和 `fast_rules_as_of` 分别标识 API 价格和倍率版本。`effective_from` 记录本项目引入对应短档基价的目录日期，不推断供应商的历史账单。当前每种模型只有一个生效版本。
2. 使用每百万 Token 美元十进制字符串，最多三位小数。无公开缓存写入价时省略字段。倍率采用整数或半整数，省略表示未确认。只有指定的 `snapshot_patterns` 支持合法日期后缀。缺少适用依据时不要猜测别名或倍率。
3. 运行 `node scripts/pricing.mjs --write` 同步表格，随后运行 `node scripts/pricing.mjs`、`go test ./internal/pricing` 和 `npm test`。静态站点构建也会检查表格是否过期。可用 `go test ./internal/pricing -run '^$' -bench BenchmarkPriceMix -benchmem` 测量混合模型的汇总耗时与分配。
