(function (root) {
  "use strict";

  root.CODEX_USAGE_DEMO = true;
  // Keep incomplete accounting examples available for diagnostics, while the
  // default demo represents a healthy ledger with fully priced current models.
  const params = new URL(root.location.href).searchParams;
  const diagnostics = params.get("scenario") === "diagnostics";
  // The promo film uses a larger, heavier-use ledger; the default demo stays unchanged.
  const promo = params.get("scenario") === "promo";
  const promoEnglish = (params.get("lang") || "").startsWith("en");
  const now = new Date();
  let pricingOverrides = {};

  const baseUsage = {
    input: 8_740_000,
    cached_input: 5_210_000,
    cache_write_input: 240_000,
    output: 1_430_000,
    reasoning_output: 620_000,
    total: 10_170_000
  };
  // The build inlines the Go catalog, so even offline the demo sees the same
  // aliases, dates and speed factors as the native app.
  const priceBook = __EMBEDDED_PRICE_BOOK__;
  const catalog = priceBook.catalog;
  const rates = new Map();
  const snapshots = new Map();
  for (const rate of catalog) {
    for (const key of [rate.model, ...(rate.aliases || [])]) rates.set(key, rate);
    for (const pattern of rate.snapshot_patterns || []) snapshots.set(pattern.slice(0, -11), rate);
  }
  function rateFor(model) {
    const key = model.trim().toLowerCase();
    const override = Object.hasOwn(pricingOverrides, key) ? pricingOverrides[key] : undefined;
    if (override?.input_usd_per_million != null) return override;
    return builtInRate(override?.alias_of?.trim().toLowerCase() || key);
  }
  function builtInRate(name) {
    if (rates.has(name)) return rates.get(name);
    const suffix = name.slice(-10);
    if (!/-[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(name)) return;
    const date = new Date(suffix);
    if (!Number.isFinite(+date) || date.toISOString().slice(0, 10) !== suffix) return;
    return snapshots.get(name.slice(0, -11));
  }
  const models = promo ? [
    { key: "gpt-6-sol", share: .52, events: 9_610, sessions: 182 },
    { key: "gpt-6-astra", share: .27, events: 4_870, sessions: 94 },
    { key: "gpt-6-luna", share: .13, events: 2_740, sessions: 121 },
    { key: "gpt-5.6-terra", share: .08, events: 1_242, sessions: 37 }
  ] : [
    { key: diagnostics ? "gpt-5.4" : "gpt-6.2-sol", share: .57, events: 71, sessions: 15 },
    { key: diagnostics ? "gpt-5.6-terra" : "gpt-6.2-astra", share: .31, events: 32, sessions: 8 },
    { key: diagnostics ? "internal-review" : "gpt-6.1-sol", share: .12, events: 11, sessions: 3 }
  ];
  const sources = promo ? [
    { key: "codex_desktop", share: .64, events: 11_730, sessions: 226 },
    { key: "codex_cli_rs", share: .36, events: 6_732, sessions: 120 }
  ] : [
    { key: "codex_desktop", share: .68, events: 70, sessions: 16 },
    { key: "codex_cli_rs", share: .32, events: 44, sessions: 10 }
  ];
  const projects = promo ? [
    { key: "~/code/payments-api", share: .31, events: 5_720, sessions: 96 },
    { key: "~/code/web-console", share: .22, events: 4_060, sessions: 81 },
    { key: "~/code/mobile-app", share: .14, events: 2_590, sessions: 52 },
    { key: "~/code/data-pipeline", share: .12, events: 2_210, sessions: 41 },
    { key: "~/code/ml-experiments", share: .09, events: 1_660, sessions: 29 },
    { key: "~/code/infra", share: .08, events: 1_480, sessions: 33 },
    { key: "~/code/docs-site", share: .04, events: 742, sessions: 14 }
  ] : [
    { key: "synthetic://visual-lab", share: .62, events: 70, sessions: 12 },
    { key: "synthetic://service-api", share: .38, events: 44, sessions: 8 }
  ];
  const sessions = promo ? [] : [
    { session_id: "demo-session-a", title: "Dashboard localization", project_path: "synthetic://visual-lab", model: models[0].key, source: "codex_desktop", agent_type: "main", share: .48, confidence: "exact", hoursAgo: 0 },
    { session_id: "demo-session-b", parent: "demo-session-a", title: "JSONL fork replay audit", project_path: "synthetic://service-api", model: models[1].key, source: "codex_cli_rs", agent_type: "subagent", share: .31, confidence: diagnostics ? "gap_fallback" : "exact", hoursAgo: 2 },
    { session_id: "demo-session-c", parent: "demo-session-a", title: "Local data-quality review", project_path: "synthetic://visual-lab", model: models[2].key, source: "codex_desktop", agent_type: "guardian", share: .21, confidence: "exact", hoursAgo: 7 }
  ];

  const pad = (value) => String(value).padStart(2, "0");
  const dateKey = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const hourKey = (date) => `${dateKey(date)}T${pad(date.getHours())}`;
  const rangeDate = (value) => new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00` : value);
  function requestedBounds(url, fallbackStart = null, fallbackEnd = null) {
    let start = url.searchParams.get("since") ? rangeDate(url.searchParams.get("since")) : null;
    let end = url.searchParams.get("until") ? rangeDate(url.searchParams.get("until")) : null;
    const selectedDate = url.searchParams.get("date");
    if (/^\d{4}-\d{2}-\d{2}$/.test(selectedDate || "")) {
      const dayStart = rangeDate(selectedDate);
      const dayEnd = new Date(dayStart);
      dayEnd.setDate(dayEnd.getDate() + 1);
      if (!start || dayStart > start) start = dayStart;
      if (!end || dayEnd < end) end = dayEnd;
    }
    return { start: start || fallbackStart, end: end || fallbackEnd };
  }
  const scaledUsage = (usage, multiplier) => Object.fromEntries(Object.entries(usage).map(([key, value]) => [key, Math.round(value * multiplier)]));
  const jsonResponse = (value, status = 200) => new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
  });


  const usageKeys = ["input", "cached_input", "cache_write_input", "output", "reasoning_output", "total"];
  const zeroUsage = () => Object.fromEntries(usageKeys.map((key) => [key, 0]));
  const addUsage = (a, b) => Object.fromEntries(usageKeys.map((key) => [key, (a[key] || 0) + (b[key] || 0)]));
  const subtractUsage = (a, b) => Object.fromEntries(usageKeys.map((key) => [key, a[key] - b[key]]));
  // ---- Promo ledger -------------------------------------------------------
  // Usage is generated hour by hour from a deterministic workday rhythm, so every
  // view (range totals, daily bars, hours, calendar, breakdowns) agrees exactly.
  const promoHourWeights = [.3, .14, .05, .02, .02, .03, .06, .22, .62, 1.3, 1.72, 1.6, .86, .74, 1.42, 1.82, 1.94, 1.7, 1.28, .9, .84, .92, .8, .5];
  const promoHourSum = promoHourWeights.reduce((sum, weight) => sum + weight, 0);
  const promoWeekday = [.3, 1.02, 1.12, 1.08, 1.18, .94, .38];
  const promoSpecialDays = { "2026-09-17": 1.85, "2026-09-06": 0, "2026-08-23": 0, "2026-08-09": 0 };
  const promoDaySeed = (date) => Math.round(new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime() / 86_400_000);
  function promoDayFactor(date) {
    const seed = promoDaySeed(date);
    const special = promoSpecialDays[dateKey(date)];
    const age = (now - date) / 86_400_000;
    const trend = .8 + .2 * Math.max(0, Math.min(1, 1 - age / 60));
    return promoWeekday[date.getDay()] * (1 + .15 * Math.sin(seed * 1.37) + .07 * Math.sin(seed * .41 + 1)) * trend * (special ?? 1);
  }
  const promoFastShare = (date) => .22 + .11 * Math.sin(promoDaySeed(date) * .9);
  function promoHourRate(hourStart) {
    const hourSeed = Math.round(hourStart.getTime() / 3_600_000);
    return promoDayFactor(hourStart) * promoHourWeights[hourStart.getHours()] / promoHourSum * (1 + .12 * Math.sin(hourSeed * .77));
  }
  // Raw token and Fast weights between two instants, never past "now".
  function promoRaw(start, end) {
    const stop = Math.min(+end, +now);
    let total = 0, fast = 0;
    const cursor = new Date(start);
    cursor.setMinutes(0, 0, 0);
    for (; +cursor < stop; cursor.setHours(cursor.getHours() + 1)) {
      const next = new Date(cursor);
      next.setHours(next.getHours() + 1);
      const overlap = Math.max(0, Math.min(stop, +next) - Math.max(+start, +cursor)) / (next - cursor);
      if (!overlap) continue;
      const value = promoHourRate(cursor) * overlap;
      total += value;
      fast += value * promoFastShare(cursor);
    }
    return { total, fast };
  }
  const promoScale = promo ? 2_380_000_000 / promoRaw(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29), now).total : 1;
  const promoComposition = (total) => {
    const input = Math.round(total * .979);
    const output = total - input;
    return { input, cached_input: Math.round(input * .938), cache_write_input: Math.round(input * .006), output, reasoning_output: Math.round(output * .52), total };
  };
  function promoUsage(start, end, scale = 1) {
    const raw = promoRaw(start, end);
    return { usage: promoComposition(Math.round(raw.total * promoScale * scale)), fast_share: raw.total ? raw.fast / raw.total : 0 };
  }
  function promoBounds(url) {
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const { start, end } = requestedBounds(url);
    return { start: start || new Date(today.getFullYear(), today.getMonth(), today.getDate() - 29), end: end || new Date(+now + 1) };
  }
  // Session titles read like real tasks, in the viewer's language.
  const promoSessionRows = [
    ["7f3a9c21", "", "重构订单状态机，补齐退款分支", "Refactor the order state machine and add refund paths", "payments-api", "gpt-6-sol", "codex_desktop", "main", 128, .3],
    ["7f3a9c21-s1", "7f3a9c21", "梳理退款相关的单元测试", "Map out the refund unit tests", "payments-api", "gpt-6-luna", "codex_desktop", "subagent", 42, .4],
    ["7f3a9c21-s2", "7f3a9c21", "排查幂等键冲突", "Investigate idempotency key collisions", "payments-api", "gpt-6-sol", "codex_desktop", "subagent", 36, .6],
    ["7f3a9c21-g1", "7f3a9c21", "审查数据库迁移脚本", "Review the database migration scripts", "payments-api", "gpt-6-astra", "codex_desktop", "guardian", 12, .5],
    ["b41e0d87", "", "修复支付回调重复入账", "Fix duplicate ledger entries from payment webhooks", "payments-api", "gpt-6-astra", "codex_cli_rs", "main", 96, 2],
    ["b41e0d87-s1", "b41e0d87", "复现支付回调重放场景", "Reproduce payment webhook replays", "payments-api", "gpt-6-sol", "codex_cli_rs", "subagent", 31, 2.2],
    ["2c9d5f10", "", "Web 控制台新增用量图表", "Add usage charts to the web console", "web-console", "gpt-6-sol", "codex_desktop", "main", 88, 4],
    ["2c9d5f10-s1", "2c9d5f10", "调整暗色主题配色", "Tune the dark theme palette", "web-console", "gpt-6-luna", "codex_desktop", "subagent", 18, 4.3],
    ["2c9d5f10-s2", "2c9d5f10", "补充图表 E2E 测试", "Add end-to-end tests for charts", "web-console", "gpt-6-sol", "codex_desktop", "subagent", 27, 4.6],
    ["e8a1467b", "", "移动端登录改用 Passkey", "Move mobile sign-in to passkeys", "mobile-app", "gpt-6-astra", "codex_desktop", "main", 74, 7],
    ["e8a1467b-s1", "e8a1467b", "对比 iOS 与 Android 行为差异", "Compare iOS and Android behavior", "mobile-app", "gpt-6-luna", "codex_desktop", "subagent", 16, 7.2],
    ["5d02bb39", "", "数据管道改为增量同步", "Make the data pipeline sync incrementally", "data-pipeline", "gpt-6-sol", "codex_cli_rs", "main", 69, 22],
    ["5d02bb39-s1", "5d02bb39", "压测批量写入", "Load-test batched writes", "data-pipeline", "gpt-6-sol", "codex_cli_rs", "subagent", 22, 22.4],
    ["5d02bb39-m1", "5d02bb39", "总结上周的调优记录", "Summarize last week's tuning notes", "data-pipeline", "gpt-6-luna", "codex_cli_rs", "memory", 6, 22.1],
    ["90fe13a4", "", "Terraform 拆分生产与预发环境", "Split production and staging in Terraform", "infra", "gpt-5.6-terra", "codex_cli_rs", "main", 51, 26],
    ["48e2f7d0", "", "文档站迁移到新主题", "Move the docs site to the new theme", "docs-site", "gpt-6-luna", "codex_desktop", "main", 23, 30],
    ["3b7c68e2", "", "升级依赖并修复破坏性变更", "Upgrade dependencies and fix breaking changes", "web-console", "gpt-6-sol", "codex_desktop", "main", 64, 49],
    ["c61d0a95", "", "排查支付服务内存泄漏", "Track down a memory leak in the payment service", "payments-api", "gpt-6-astra", "codex_cli_rs", "main", 58, 52],
    ["a0c93e5b", "", "推荐模型特征回填", "Backfill features for the ranking model", "ml-experiments", "gpt-6-astra", "codex_cli_rs", "main", 47, 70],
    ["6f18d2c4", "", "API 网关增加限流", "Add rate limiting to the API gateway", "infra", "gpt-6-sol", "codex_cli_rs", "main", 39, 75],
    ["d7b40a19", "", "CI 迁移到 GitHub Actions", "Move CI to GitHub Actions", "infra", "gpt-5.6-terra", "codex_cli_rs", "main", 33, 96],
    ["1e6c9f73", "", "修复 Safari 日期选择器", "Fix the date picker on Safari", "web-console", "gpt-6-luna", "codex_desktop", "main", 12, 100],
    ["8a5b2d06", "", "支付订单导出 CSV", "Export payment orders to CSV", "payments-api", "gpt-6-sol", "codex_desktop", "main", 29, 120]
  ];
  if (promo) {
    for (const [id, parent, zh, en, project, model, source, agent, millions, hoursAgo] of promoSessionRows) {
      sessions.push({ session_id: `rollout-${id}`, parent: parent ? `rollout-${parent}` : "", title: promoEnglish ? en : zh, project_path: `~/code/${project}`, model, source, agent_type: agent, tokens: millions * 1e6 + (millions * 7_919) % 1e6, confidence: "exact", hoursAgo });
    }
  } else if (!diagnostics) {
    // Five earlier, independent tasks give the synthetic example a short
    // history without changing the overall token budget of the demo.
    for (const item of sessions) item.share *= .6;
    const titles = ["Check routing rules", "Profile SQL queries", "Refresh dashboard icons", "Test retry policy", "Document local setup"];
    titles.forEach((title, i) => sessions.push({
      session_id: "demo-history-" + i, title, project_path: projects[i % projects.length].key,
      model: models[i % models.length].key, source: sources[i % sources.length].key,
      agent_type: "main", share: .08, confidence: "exact", hoursAgo: (i + 1) * 24
    }));
  }

  function modeUsage(usage, mode, share, model) {
    const fast = scaledUsage(usage, share);
    fast.total = fast.input + fast.output;
    // Pricing overrides cannot change the synthetic usage evidence.
    const hasUltra = !promo && (model ? builtInRate(model.trim().toLowerCase())?.ultrafast_multiplier : !diagnostics);
    const ultrafast = hasUltra ? scaledUsage(fast, .2) : zeroUsage();
    ultrafast.total = ultrafast.input + ultrafast.output;
    const regular = subtractUsage(usage, fast);
    const unknown = promo ? zeroUsage() : scaledUsage(regular, .2); unknown.total = unknown.input + unknown.output;
    const empty = { regular: zeroUsage(), fast: zeroUsage(), ultrafast: zeroUsage(), unknown: zeroUsage() };
    if (mode === "fast") return { ...empty, fast, ultrafast };
    if (mode === "fast_only") return { ...empty, fast: subtractUsage(fast, ultrafast) };
    if (mode === "ultrafast") return { ...empty, fast: ultrafast, ultrafast };
    if (mode === "regular") return { ...empty, regular, unknown };
    if (mode === "unknown") return { ...empty, regular: unknown, unknown };
    return { regular, fast, ultrafast, unknown };
  }
  function demoEstimate(modes, name, weighted, byRequest = false) {
    const estimate = { usd: "0.000000000", regular_input_usd: "0.000000000", cached_input_usd: "0.000000000", cache_write_input_usd: "0.000000000", output_usd: "0.000000000", regular_mode_usd: "0.000000000", fast_mode_usd: "0.000000000", ultrafast_mode_usd: "0.000000000", standard_base_usd: "0.000000000", fast_surcharge_usd: "0.000000000", priced_tokens: 0, unpriced_tokens: 0, coverage_ratio: 0, reasons: [] };
    const names = name ? [{ key: name, share: 1 }] : models;
    const unpriced = (kind, model, tokens) => {
      if (!tokens) return;
      estimate.unpriced_tokens += tokens;
      const existing = estimate.reasons.find((item) => item.kind === kind && item.model === model);
      if (existing) existing.tokens += tokens;
      else estimate.reasons.push({kind, model, tokens, detail: "Synthetic pricing evidence is incomplete."});
    };
    for (const part of names) {
      const standard = rateFor(part.key);
      for (const mode of ["regular", "fast", "ultrafast"]) {
        const usage = mode === "fast" ? subtractUsage(modes.fast, modes.ultrafast) : modes[mode];
        const u = scaledUsage(usage, part.share);
        const rate = byRequest && standard?.long_context && u.input > standard.long_context.above_input_tokens
          ? standard.long_context : standard;
        const total = u.input + u.output;
        if (!rate) { unpriced("unknown_model", part.key, total); continue; }
        const categories = {
          regular_input_usd: (u.input-u.cached_input-u.cache_write_input)*Number(rate.input_usd_per_million)/1e6,
          cached_input_usd: u.cached_input*Number(rate.cached_input_usd_per_million)/1e6,
          cache_write_input_usd: u.cache_write_input*Number(rate.cache_write_input_usd_per_million||0)/1e6,
          output_usd: u.output*Number(rate.output_usd_per_million)/1e6
        };
        const base = Object.values(categories).reduce((sum, amount) => sum+amount, 0);
        estimate.standard_base_usd = (Number(estimate.standard_base_usd)+base).toFixed(9);
        const missingWrite = rate.cache_write_input_usd_per_million == null ? u.cache_write_input : 0;
        unpriced("cache_write_rate_missing", part.key, missingWrite);
        const factor = mode === "ultrafast" ? rate.ultrafast_multiplier : rate.fast_multiplier;
        if (weighted && mode !== "regular" && !factor && base !== 0) { unpriced(mode+"_multiplier_missing", part.key, total-missingWrite); continue; }
        const multiplier = weighted && mode !== "regular" ? (factor || 1) : 1;
        let cost = 0;
        for (const [key, amount] of Object.entries(categories)) {
          const amountUSD = Math.round(Math.round(amount * 1e9) * multiplier) / 1e9;
          estimate[key] = (Number(estimate[key]) + amountUSD).toFixed(9);
          cost += amountUSD;
        }
        estimate.usd = (Number(estimate.usd) + cost).toFixed(9);
        const bucket = mode === "regular" ? "regular_mode_usd" : "fast_mode_usd";
        estimate[bucket] = (Number(estimate[bucket]) + cost).toFixed(9);
        if (mode === "ultrafast") estimate.ultrafast_mode_usd = (Number(estimate.ultrafast_mode_usd) + cost).toFixed(9);
        estimate.fast_surcharge_usd = (Number(estimate.fast_surcharge_usd) + (cost - base)).toFixed(9);
        estimate.priced_tokens += total - missingWrite;
      }
    }
    const total = estimate.priced_tokens+estimate.unpriced_tokens;
    estimate.coverage_ratio = total ? estimate.priced_tokens/total : 0;
    return estimate;
  }
  function withModes(payload, url) {
    if (Array.isArray(payload)) return payload.map((row) => withModes(row, url));
    if (!payload || typeof payload !== "object") return payload;
    for (const key of ["points", "models", "items"]) if (payload[key]) payload[key] = withModes(payload[key], url);
    if (payload.usage) {
      const model = payload.model || (models.some((m) => m.key === payload.key) ? payload.key : url.searchParams.get("model"));
      payload.modes = modeUsage(payload.usage, url.searchParams.get("mode"), payload.fast_share ?? .25, model);
      delete payload.fast_share;
      payload.usage = addUsage(payload.modes.regular, payload.modes.fast);
      if (payload.grand_total != null) payload.grand_total = payload.usage.total;
      if (payload.estimate) payload.estimate = demoEstimate(payload.modes, model, url.searchParams.get("cost_basis") === "codex_fast_weighted");
    }
    if (payload.summary && payload.points) {
      payload.modes = {regular:zeroUsage(),fast:zeroUsage(),ultrafast:zeroUsage(),unknown:zeroUsage()};
      for (const point of payload.points) for (const mode of Object.keys(payload.modes)) payload.modes[mode]=addUsage(payload.modes[mode],point.modes[mode]);
      payload.summary = demoEstimate(payload.modes, url.searchParams.get("model"), url.searchParams.get("cost_basis") === "codex_fast_weighted");
      payload.basis = url.searchParams.get("cost_basis") || "current_standard_api_text_token_prices";
      payload.fast_rules_as_of = priceBook.fast_rules_as_of;
    }
    return payload;
  }

  function filterScale(url) {
    let scale = 1;
    for (const key of ["model", "source", "agent_type", "project", "confidence"]) {
      if (url.searchParams.get(key)) scale *= .42;
    }
    return scale;
  }

  function summary(url) {
    if (promo) {
      const { start, end } = promoBounds(url);
      const { usage, fast_share } = promoUsage(start, end, filterScale(url));
      return { usage, fast_share, unattributed: zeroUsage(), grand_total: usage.total,
        event_count: Math.round(usage.total / 128_000), session_count: Math.min(346, Math.max(1, Math.round(usage.total / 6_900_000))), coverage_incomplete: false };
    }
    if (url.searchParams.get("fill_days") === "0" || /T\d{2}:\d{2}$/.test(url.searchParams.get("since") || "")) {
      const points = dailyPoints(url);
      const usage = points.reduce((sum, point) => addUsage(sum, point.usage), zeroUsage());
      return { usage, unattributed: zeroUsage(), grand_total: usage.total,
        event_count: points.filter((point) => point.usage.total > 0).length,
        session_count: usage.total ? sessions.length : 0, coverage_incomplete: false };
    }
    const { start, end } = requestedBounds(url);
    const dayScale = start && end ? Math.min(1, Math.max(1 / 24, (end - start) / 86_400_000) / 30) : 1;
    const usage = scaledUsage(baseUsage, dayScale * filterScale(url));
    return {
      usage,
      unattributed: scaledUsage(baseUsage, 0),
      grand_total: usage.total,
      event_count: Math.max(1, Math.round(114 * dayScale * filterScale(url))),
      session_count: Math.max(1, Math.round(26 * dayScale * filterScale(url))),
      coverage_incomplete: false
    };
  }

  function dailyPoints(url) {
    if (promo) {
      const { start, end } = promoBounds(url);
      const points = [];
      for (let date = new Date(start.getFullYear(), start.getMonth(), start.getDate()), index = 0; date < end && index < 120; date.setDate(date.getDate() + 1), index++) {
        const next = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1);
        const { usage, fast_share } = promoUsage(new Date(Math.max(+date, +start)), new Date(Math.min(+next, +end)), filterScale(url));
        points.push({ date: dateKey(date), time: new Date(date).toISOString(), usage, fast_share, estimate: {} });
      }
      return points;
    }
    const { start, end } = requestedBounds(
      url,
      new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29),
      new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
    );
    const points = [];
    let index = 0;
    const firstDay = new Date(start);
    firstDay.setHours(0, 0, 0, 0);
    for (let date = firstDay; date < end && index < 120; date.setDate(date.getDate() + 1), index++) {
      const seed = Math.floor(date.getTime() / 86_400_000);
      const nextDay = new Date(date);
      nextDay.setDate(nextDay.getDate() + 1);
      const fraction = Math.max(0, Math.min(+end, +nextDay) - Math.max(+start, +date)) / (nextDay - date);
      const total = seed % 11 === 3 ? 0 : Math.round((180_000 + (Math.sin(seed * .73) + 1.25) * 118_000 + (seed % 31) * 4_100) * filterScale(url) * fraction);
      const input = Math.round(total * .82);
      const output = total - input;
      const usage = { input, cached_input: Math.round(input * .56), cache_write_input: Math.round(input * .025), output, reasoning_output: Math.round(output * .37), total };
      points.push({ date: dateKey(date), time: new Date(date).toISOString(), usage, estimate: {} });
    }
    return points;
  }

  function transitionBoundaries(url) {
    const day = url.searchParams.get("date");
    if (!day) return null;
    const start = rangeDate(day);
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    if (Math.abs((end - start) - 24 * 3_600_000) !== 1_800_000) return null;
    const limit = url.searchParams.get("complete_hours") === "1" ? Math.min(+end, +now) : +end;
    const bounds = [start];
    let offset = start.getTimezoneOffset();
    for (let instant = +start + 1_800_000; instant <= limit; instant += 1_800_000) {
      const date = new Date(instant);
      if (date.getMinutes() === 0 || date.getTimezoneOffset() !== offset) bounds.push(date);
      offset = date.getTimezoneOffset();
    }
    return bounds;
  }

  function hourlyPoints(url, bounds) {
    const currentHour = new Date(now);
    currentHour.setMinutes(0, 0, 0);
    let { start, end } = requestedBounds(url, new Date(currentHour.getTime() - 24 * 60 * 60_000), currentHour);
    if (!bounds && url.searchParams.get("complete_hours") === "1" && end > currentHour) end = currentHour;
    const points = [];
    const count = bounds ? bounds.length - 1 : Math.min(168, Math.ceil((end - start) / 3_600_000));
    for (let index = 0; index < count; index++) {
      const date = bounds?.[index] || new Date(+start + index * 3_600_000);
      const stop = bounds?.[index + 1] || new Date(+date + 3_600_000);
      if (stop <= start || date >= end) continue;
      if (promo) {
        const { usage, fast_share } = promoUsage(date, stop, filterScale(url));
        points.push({ date: hourKey(date), time: date.toISOString(), usage, fast_share });
        continue;
      }
      const seed = Math.floor(date.getTime() / 3_600_000);
      const total = seed % 13 === 4 ? 0 : Math.round((38_000 + (Math.sin(seed * .61) + 1.2) * 29_000 + (seed % 17) * 900) * filterScale(url));
      const input = Math.round(total * .81);
      const output = total - input;
      points.push({
        date: hourKey(date),
        time: date.toISOString(),
        usage: { input, cached_input: Math.round(input * .54), cache_write_input: Math.round(input * .02), output, reasoning_output: Math.round(output * .35), total }
      });
    }
    return points;
  }

  const fastShareOf = (points) => {
    const total = points.reduce((sum, point) => sum + point.usage.total, 0);
    return total ? points.reduce((sum, point) => sum + point.usage.total * (point.fast_share ?? .25), 0) / total : 0;
  };
  function costEstimate(url) {
    const points = dailyPoints(url);
    const usage = points.reduce((sum, point) => {
      for (const key of Object.keys(point.usage)) sum[key] = (sum[key] || 0) + point.usage[key];
      return sum;
    }, {});
    return {
      basis: "current_standard_api_text_token_prices", currency: "USD", catalog_as_of: priceBook.as_of,
      bucket: "day", summary: {}, points,
      models: models.map(item => ({
        key: item.key, usage: scaledUsage(usage, item.share), fast_share: fastShareOf(points), estimate: {}
      }))
    };
  }

  // Build the task views, session lists and export from the same small ledger.
  // Times and IDs are synthetic. Split each disjoint token bucket separately
  // so rounding never creates tokens or charges a subset twice.
  const metadata = new Map(sessions.map((item) => [item.session_id, item]));
  function rootOf(id) {
    while (metadata.get(id)?.parent) id = metadata.get(id).parent;
    return id;
  }
  function splitUsage(u, i, count) {
    const part = (n) => Math.floor(n * (i + 1) / count) - Math.floor(n * i / count);
    const cached_input = part(u.cached_input), cache_write_input = part(u.cache_write_input);
    const reasoning_output = part(u.reasoning_output);
    const input = part(u.input - u.cached_input - u.cache_write_input) + cached_input + cache_write_input;
    const output = part(u.output - u.reasoning_output) + reasoning_output;
    return { input, cached_input, cache_write_input, output, reasoning_output, total: input + output };
  }
  const ledger = sessions.flatMap((item) => {
    const u = promo ? promoComposition(item.tokens) : scaledUsage(baseUsage, item.share);
    u.total = u.input + u.output;
    const modes = modeUsage(u, "", promo ? .12 + (item.tokens / 1e6 % 7) / 25 : .25, item.model);
    const rows = [];
    const slices = [
      ["standard", subtractUsage(modes.regular, modes.unknown)], ["fast", subtractUsage(modes.fast, modes.ultrafast)],
      ["ultrafast", modes.ultrafast], ["unknown", modes.unknown]
    ];
    const count = item.parent ? 3 : 6;
    for (let i = 0; i < count; i++) {
      for (const [mode, tokens] of slices) {
        if (!tokens.total) continue;
        const usage = splitUsage(tokens, i, count);
        const timestamp = new Date(+now - item.hoursAgo * 3_600_000 - rows.length * 47_000).toISOString();
        rows.push({
          session_id: item.session_id, turn_id: item.session_id + "-turn-" + i, id: item.session_id + "-" + rows.length,
          timestamp, project_path: item.project_path, model: item.model, source: item.source, agent_type: item.agent_type,
          confidence: item.confidence, total: usage.total, usage, service_mode: mode,
          service_tier: {fast:"priority",ultrafast:"ultrafast",standard:"default",unknown:""}[mode],
          mode_source: "synthetic", mode_assumed: mode === "unknown"
        });
      }
    }
    return rows;
  }).sort((a, b) => b.timestamp.localeCompare(a.timestamp) || a.id.localeCompare(b.id));

  function demoExportRows(url) {
    const { start, end } = requestedBounds(url), q = url.searchParams;
    const query = (q.get("q") || "").trim().toLowerCase(), empty = q.get("empty");
    const mode = q.get("mode"), task = q.get("task");
    const fields = ["model", "source", "agent_type", "project", "confidence", "session_id"];
    const matches = ledger.filter((row) => {
      const ts = Date.parse(row.timestamp);
      if ((start && ts < +start) || (end && ts >= +end)) return false;
      const item = metadata.get(row.session_id);
      if (task && rootOf(row.session_id) !== rootOf(task)) return false;
      if (query && ![item.title, item.session_id, item.project_path, item.model, item.source]
          .some((value) => (value || "").toLowerCase().includes(query))) return false;
      for (const key of fields) {
        const actual = key === "project" ? row.project_path : row[key];
        if (empty === key && actual || q.get(key) && q.get(key) !== actual) return false;
      }
      const speed = row.service_mode;
      if (mode === "fast") return speed === "fast" || speed === "ultrafast";
      if (mode === "fast_only") return speed === "fast";
      if (mode === "regular") return speed === "standard" || speed === "unknown";
      return !mode || mode === speed;
    });
    if (task && rootOf(task) !== task && !matches.some(e => e.session_id === task)) return [];
    return matches;
  }

  function groupBy(rows, keyOf) {
    const groups = new Map();
    for (const row of rows) {
      const key = keyOf(row);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    return groups;
  }
  function modeTotals(rows) {
    const modes = {regular:zeroUsage(),fast:zeroUsage(),ultrafast:zeroUsage(),unknown:zeroUsage()};
    for (const row of rows) {
      const mode = row.service_mode;
      const bucket = mode === "fast" || mode === "ultrafast" ? "fast" : "regular";
      modes[bucket] = addUsage(modes[bucket], row.usage);
      if (mode === "ultrafast" || mode === "unknown") modes[mode] = addUsage(modes[mode], row.usage);
    }
    return modes;
  }
  const byUsage = (a, b) => b.usage.total - a.usage.total || a.key.localeCompare(b.key);
  const pageNumber = (value, fallback = 0) => {
    const n = Number(value);
    return Number.isSafeInteger(n) && n >= 0 && value ? n : fallback;
  };

  function pricedRows(url) {
    const weighted = url.searchParams.get("cost_basis") === "codex_fast_weighted";
    return demoExportRows(url).map(row => ({
      ...row, estimate: demoEstimate(modeTotals([row]), row.model, weighted)
    }));
  }

  // Sum already-rounded event prices in nano-USD just once per dimension.
  function sumEstimates(estimates) {
    const out = { priced_tokens: 0, unpriced_tokens: 0, reasons: [] };
    const keys = ["usd", "regular_input_usd", "cached_input_usd", "cache_write_input_usd", "output_usd",
      "standard_base_usd", "fast_surcharge_usd", "regular_mode_usd", "fast_mode_usd", "ultrafast_mode_usd"];
    for (const key of keys) {
      const nano = estimates.reduce((sum, e) => sum + Math.round(Number(e[key]) * 1e9), 0);
      out[key] = (nano / 1e9).toFixed(9);
    }
    for (const e of estimates) {
      out.priced_tokens += e.priced_tokens;
      out.unpriced_tokens += e.unpriced_tokens;
      for (const reason of e.reasons) {
        const match = out.reasons.find(r => r.kind === reason.kind && r.model === reason.model);
        if (match) match.tokens += reason.tokens;
        else out.reasons.push({ ...reason });
      }
    }
    out.coverage_ratio = out.priced_tokens / (out.priced_tokens + out.unpriced_tokens || 1);
    return out;
  }

  // Historical charts simulate a continuous workload, separate from the
  // example sessions. Once a search or session filter is active, all panels
  // must use exactly those events, including empty result sets.
  function sampleChart(url, endpoint) {
    const rows = pricedRows(url);
    const totals = events => {
      const modes = modeTotals(events);
      return { modes, usage: addUsage(modes.regular, modes.fast), estimate: sumEstimates(events.map(e => e.estimate)) };
    };
    const { usage, modes, estimate } = totals(rows);
    if (endpoint === "/api/v1/summary") {
      return { usage, modes, unattributed: zeroUsage(), grand_total: usage.total, event_count: rows.length,
        session_count: new Set(rows.map(row => row.session_id)).size, coverage_incomplete: false };
    }
    const hourly = endpoint === "/api/v1/timeseries" && url.searchParams.get("bucket") === "hour";
    const boundaries = hourly ? transitionBoundaries(url) : null;
    const series = hourly ? hourlyPoints(url, boundaries) : dailyPoints(url);
    const points = series.map(({time, date}, index) => {
      const start = new Date(time), stop = new Date(time);
      if (hourly) stop.setTime(boundaries?.[index + 1]?.getTime() ?? +start + 3_600_000);
      else stop.setDate(stop.getDate() + 1);
      return { time, date, ...totals(rows.filter(e => Date.parse(e.timestamp) >= +start && Date.parse(e.timestamp) < +stop)) };
    });
    if (endpoint === "/api/v1/timeseries") return seriesPayload(url, hourly ? "hour" : "day", boundaries, points);
    return {
      basis: url.searchParams.get("cost_basis") || "current_standard_api_text_token_prices", currency: "USD",
      catalog_as_of: priceBook.as_of, fast_rules_as_of: priceBook.fast_rules_as_of,
      bucket: "day", models: Array.from(groupBy(rows, e => e.model), ([key, events]) => ({key, ...totals(events)})),
      modes, summary: estimate, points
    };
  }

  function breakdown(url) {
    const dimension = url.searchParams.get("dimension") || "model";
    const rows = demoExportRows(url);
    const items = Array.from(groupBy(rows, row => {
      if (dimension === "thread") return metadata.get(row.session_id).title;
      if (dimension === "provenance") return "session_jsonl";
      return row[dimension === "project" ? "project_path" : dimension] || "";
    }), ([key, events]) => {
      const modes = modeTotals(events);
      return {key, modes, usage:addUsage(modes.regular,modes.fast), events:events.length,
        sessions:new Set(events.map(row => row.session_id)).size};
    }).sort(byUsage);
    const limit = pageNumber(url.searchParams.get("limit"), 25);
    return { dimension, total_tokens: rows.reduce((sum, row) => sum + row.total, 0),
      total_groups: items.length, items: items.slice(0, limit && limit <= 500 ? limit : 25) };
  }

  function sessionPayload(url, rows = pricedRows(url), paginate = true) {
    const items = Array.from(groupBy(rows, row => row.session_id), ([id, events]) => {
      const { share, hoursAgo, tokens, parent, ...item } = metadata.get(id);
      const modes = modeTotals(events);
      return { ...item, parent_id: parent || "", models:[item.model], modes,
        usage:addUsage(modes.regular,modes.fast), event_count:events.length,
        estimate:sumEstimates(events.map(e => e.estimate)), last_usage:events[0].timestamp };
    });
    const offset = pageNumber(url.searchParams.get("offset"));
    const limit = pageNumber(url.searchParams.get("limit"), 100);
    return { items: paginate ? items.slice(offset,offset+(limit && limit <= 500 ? limit : 100)) : items,
      data_revision: "demo-1" };
  }

  function sessionTree(url, rows = pricedRows(url)) {
    const matches = sessionPayload(url, rows, false).items;
    const nodes = new Map(matches.map((item) => [item.session_id, item]));
    for (const item of matches) {
      let id = item.parent_id;
      while (id && !nodes.has(id)) {
        const parent = metadata.get(id);
        const context = withModes({
          session_id: id, parent_id: parent.parent || "", title: parent.title, project_path: parent.project_path,
          source: parent.source, agent_type: parent.agent_type, model: parent.model,
          context_only: true, usage: zeroUsage(), estimate: {}, last_usage: ""
        }, url);
        nodes.set(id, context);
        id = context.parent_id;
      }
    }
    const children = new Map();
    for (const node of nodes.values()) {
      if (!children.has(node.parent_id)) children.set(node.parent_id, []);
      children.get(node.parent_id).push(node);
    }
    function total(node, depth) {
      const kids = children.get(node.session_id) || [];
      node.depth = depth;
      node.children = kids.length;
      node.subtree_usage = { ...node.usage };
      node.subtree_modes = { ...node.modes };
      for (const child of kids) {
        total(child, depth + 1);
        node.subtree_usage = addUsage(node.subtree_usage, child.subtree_usage);
        for (const mode of Object.keys(node.modes)) {
          node.subtree_modes[mode] = addUsage(node.subtree_modes[mode], child.subtree_modes[mode]);
        }
        if (child.last_usage > node.last_usage) node.last_usage = child.last_usage;
      }
      node.subtree_estimate = sumEstimates([node.estimate, ...kids.map(k => k.subtree_estimate)]);
    }
    const roots = children.get("") || [];
    for (const root of roots) total(root, 0);
    for (const siblings of children.values()) {
      siblings.sort((a, b) => b.last_usage.localeCompare(a.last_usage) || a.session_id.localeCompare(b.session_id));
    }
    const requested = Number(url.searchParams.get("limit"));
    const limit = Number.isInteger(requested) && requested > 0 ? Math.min(requested, 100) : 100;
    const offset = Math.max(0, Math.trunc(Number(url.searchParams.get("offset"))) || 0);
    const items = [];
    function append(node) {
      items.push(node);
      for (const child of children.get(node.session_id) || []) append(child);
    }
    roots.slice(offset, offset + limit).forEach(append);
    return { items, root_count: roots.length, offset, limit, data_revision: "demo-1" };
  }

  function analytics(url) {
    const query = new URL(url);
    const basis = query.searchParams.get("cost_basis") || "codex_fast_weighted";
    query.searchParams.set("cost_basis", basis);
    const rows = pricedRows(query);
    const requested = query.searchParams.get("task");
    const taskOf = e => rootOf(e.session_id);
    const roleOf = e => taskOf(e) === e.session_id ? "main" : "subagent";
    function metric(key, events) {
      const m = { key, events:events.length, usage:zeroUsage(), estimate:sumEstimates(events.map(e => e.estimate)),
        child_tokens:0, unknown_tokens:0, accelerated_tokens:0, gap_tokens:0 };
      for (const e of events) {
        m.usage = addUsage(m.usage, e.usage);
        if (roleOf(e) === "subagent") m.child_tokens += e.total;
        if (e.service_mode === "unknown") m.unknown_tokens += e.total;
        if (["fast","ultrafast"].includes(e.service_mode)) m.accelerated_tokens += e.total;
        if (e.confidence !== "exact") m.gap_tokens += e.total;
      }
      if (events.length) {
        m.first = Math.floor(Date.parse(events.at(-1).timestamp)/1000);
        m.last = Math.floor(Date.parse(events[0].timestamp)/1000);
      }
      return m;
    }
    const partition = keyOf => Array.from(groupBy(rows,keyOf), ([key, events]) => metric(key, events)).sort(byUsage);
    const tasks = partition(taskOf).map(m => ({ ...m, title: metadata.get(m.key).title }));
    const pageOffset = (key, n) => {
      const value = pageNumber(query.searchParams.get(key));
      return value < n ? value : 0;
    };
    const offset = pageOffset("offset", tasks.length);
    const report = {
      basis, data_revision:"demo-1", summary:metric("total",rows),
      models:partition(e => e.model), modes:partition(e => e.service_mode), roles:partition(roleOf),
      strategies:partition(e => e.model + " · " + e.service_mode), tasks:tasks.slice(offset,offset+12),
      offset, task_count:tasks.length, events_offset:0,
      ...demoFindings(rows, query)
    };
    if (requested && tasks.length) {
      query.searchParams.delete("offset");
      query.searchParams.delete("limit");
      report.selected = tasks[0].key;
      report.members = sessionTree(query, rows).items;
      const index = report.events_offset = pageOffset("events_offset", rows.length);
      report.timeline = rows.slice(index,index+30).map(e => {
        const event = { ...e, mode:e.service_mode };
        if (e.confidence === "exact" && rateFor(e.model)?.long_context) {
          event.standard_request_estimate = demoEstimate(modeTotals([e]),e.model,false,true);
        }
        return event;
      });
    }
    return report;
  }

  // Findings use only active dates in this synthetic sample. No quota data
  // or simulated diagnoses are injected when there is insufficient history.
  function demoFindings(rows, url) {
    const days = groupBy(rows, e => dateKey(new Date(e.timestamp)));
    const visibleDays = [...days.keys()];
    const { start } = requestedBounds(url);
    if (rows.length && start && !/T/.test(url.searchParams.get("since") || "")) {
      const history = new URL(url), prior = new Date(start);
      prior.setDate(prior.getDate() - 7);
      history.searchParams.delete("date");
      history.searchParams.set("since", dateKey(prior));
      history.searchParams.set("until", dateKey(start));
      const samples = groupBy(demoExportRows(history), e => dateKey(new Date(e.timestamp)));
      for (const [day, events] of samples) days.set(day, events);
    }
    const findings = [];
    let baseline_days = 0;
    function stats(events) {
      const modes = modeTotals(events), usage = addUsage(modes.regular, modes.fast);
      return { usage, cache:usage.cached_input/(usage.input || 1), speed:modes.fast.total/(usage.total || 1),
        delegation: events.reduce((n,e) => n + (metadata.get(e.session_id).parent ? e.total : 0),0)/(usage.total || 1) };
    }
    for (const day of visibleDays) {
      const today = days.get(day);
      const cursor = rangeDate(day), prior = [];
      for (let i=0; i<7; i++) {
        cursor.setDate(cursor.getDate()-1);
        const samples = days.get(dateKey(cursor));
        if (samples?.length) prior.push(samples);
      }
      const samples = prior.length;
      baseline_days = Math.max(samples, baseline_days);
      if (samples < 3) continue;
      const history = prior.flat(), current = stats(today), past = stats(history);
      const mean = past.usage.total / samples, value = current.usage.total;
      if (value >= 2*mean && value-mean >= 10000) {
        const drivers = [];
        for (const [kind, keyOf] of [["task",e=>rootOf(e.session_id)],["model",e=>e.model],["project",e=>e.project_path]]) {
          const totals = new Map();
          for (const e of today) totals.set(keyOf(e),(totals.get(keyOf(e)) || 0)+e.total);
          for (const e of history) totals.set(keyOf(e),(totals.get(keyOf(e)) || 0)-e.total/samples);
          const [key,delta] = [...totals].sort((a,b)=>b[1]-a[1] || a[0].localeCompare(b[0]))[0];
          if (delta>0) drivers.push({kind,key,delta,title:kind==="task"?metadata.get(key).title:""});
        }
        findings.push({day,kind:"volume",samples,value,baseline:mean,drivers});
      }
      if (past.usage.input>=10000 && current.usage.input>=10000 && past.cache-current.cache>=.2-1e-12)
        findings.push({day,kind:"cache",samples,value:current.cache,baseline:past.cache});
      for (const kind of ["speed","delegation"]) {
        if (value>=10000 && current[kind]>=.5 && current[kind]-past[kind]>=.25-1e-12)
          findings.push({day,kind,samples,value:current[kind],baseline:past[kind]});
      }
    }
    return { findings,baseline_days };
  }

  function normalizeOverrides(overrides) {
    if (typeof overrides !== "object" || !overrides || Array.isArray(overrides)) throw new Error("Invalid overrides");
    const normalized = Object.create(null);
    const fields = ["input_usd_per_million", "cached_input_usd_per_million", "cache_write_input_usd_per_million", "output_usd_per_million"];
    for (const [name, entry] of Object.entries(overrides)) {
      const key = name.trim().toLowerCase();
      if (!key || key.length > 200 || /[\x00\r\n]/.test(key) || Object.hasOwn(normalized, key)
        || (builtInRate(key) && key !== "codex-auto-review")) throw new Error("Invalid override model");
      const alias = entry.alias_of?.trim().toLowerCase();
      if (alias) {
        const target = builtInRate(alias);
        if (!target || fields.some(field => entry[field]?.trim())) throw new Error("Invalid alias");
        normalized[key] = { alias_of: target.model };
      } else {
        normalized[key] = {};
        for (const field of fields) {
          const value = entry[field]?.trim();
          if (!/^\d+(?:\.\d{1,3})?$/.test(value) || Math.trunc(Number(value)) > 1_000_000) throw new Error("Invalid rate");
          normalized[key][field] = value;
        }
      }
    }
    return normalized;
  }

  function pricingPayload() {
    return {
      basis: "current_standard_api_text_token_prices",
      currency: "USD",
      catalog_as_of: priceBook.as_of,
      fast_rules_as_of: priceBook.fast_rules_as_of,
      fast_rules_source: priceBook.fast_rules_source,
      catalog,
      overrides: pricingOverrides,
      unpriced_models: !diagnostics || pricingOverrides["internal-review"] ? [] : [{ key: "internal-review", usage: scaledUsage(baseUsage, .12), events: 9, sessions: 3 }]
    };
  }

  const promoUpdate = promo && params.get("update") === "available";
  const demoUpdates = promo ? { current_version: "3.0.0", latest_version: promoUpdate ? "3.0.1" : "3.0.0", release_url: "https://github.com/zJay26/codex-usage/releases", auto_check: true, available: promoUpdate, can_install: true, phase: "idle", download_dir: "~/Downloads/codex-usage", default_download_dir: "~/Downloads/codex-usage", custom_download_dir: "", can_open_download_dir: false } : { current_version: "3.0.0-demo", latest_version: "3.0.0", release_url: "https://github.com/zJay26/codex-usage/releases", auto_check: true, available: false, can_install: false, phase: "idle", download_dir: "C:\\Users\\Demo\\Downloads\\codex-usage", default_download_dir: "C:\\Users\\Demo\\Downloads\\codex-usage", custom_download_dir: "", can_open_download_dir: false };
  function seriesPayload(url, bucket, boundaries, points) {
    let window = null;
    if (bucket === "hour" && url.searchParams.get("date")) {
      const start = rangeDate(url.searchParams.get("date"));
      const end = boundaries?.at(-1) || new Date(+start + points.length * 3_600_000);
      window = { date: dateKey(start), start, end, complete_hours: boundaries ? boundaries.length - 1 : points.length };
      if (boundaries) window.boundaries = boundaries;
    }
    return { bucket, points, window };
  }

  async function syntheticFetch(input, init = {}) {
    const raw = typeof input === "string" ? input : input.url;
    const url = new URL(raw, root.location.href);
    if (!url.pathname.includes("/api/v1/")) return root.fetch.__codexUsageOriginal(input, init);
    const endpoint = url.pathname.slice(url.pathname.indexOf("/api/v1/"));
    const method = String(init.method || (typeof input !== "string" && input.method) || "GET").toUpperCase();
    if (endpoint.startsWith("/api/v1/updates")) {
      if (endpoint.endsWith("/preferences")) {
        const body = JSON.parse(init.body || "{}");
        if (Object.hasOwn(body,"auto_check")) demoUpdates.auto_check = Boolean(body.auto_check);
        if (Object.hasOwn(body,"download_dir")) { demoUpdates.custom_download_dir = body.download_dir.trim(); demoUpdates.download_dir = demoUpdates.custom_download_dir || demoUpdates.default_download_dir; }
      }
      if (endpoint.endsWith("/install")) return jsonResponse({ error: "Updates are unavailable in the synthetic demo" }, 409);
      return jsonResponse(demoUpdates);
    }
    if (endpoint === "/api/v1/status") return jsonResponse({
      version: "3.0.0-demo", scanning: false,
      status: {
        machine: promo ? { id: "workstation", label: "Workstation · Windows 11", hostname: "workstation", os: "windows", arch: "amd64" } : { id: "synthetic-machine", label: "Synthetic Windows · demo", hostname: "synthetic-host", os: "windows", arch: "amd64" },
        last_scan: now.toISOString(), accounting_mode: "jsonl_only", otel_active: false,
        event_count: promo ? 18_462 : 114, session_count: promo ? 346 : 26, warning_count: diagnostics ? 2 : 0, data_revision: "demo-1",
        codex_homes: [{ path: promo ? "~/.codex" : "synthetic://codex-home", last_scan: now.toISOString(), files_scanned: promo ? 346 : 26 }]
      }
    });
    const q = url.searchParams;
    if (!["", "regular", "fast", "fast_only", "ultrafast", "unknown"].includes(q.get("mode") || "") ||
        !["", "model", "project", "source", "agent_type"].includes(q.get("empty") || "") ||
        !["", "current_standard_api_text_token_prices", "codex_fast_weighted"].includes(q.get("cost_basis") || "") ||
        (endpoint === "/api/v1/breakdown" && !["model","source","agent_type","project","thread","confidence","provenance"].includes(q.get("dimension") || "model")) ||
        Array.from((q.get("q") || "").trim()).length > 200) return jsonResponse({error: "Invalid filter"}, 400);
    if (["/api/v1/summary", "/api/v1/cost-estimate", "/api/v1/timeseries"].includes(endpoint) &&
        (q.get("q")?.trim() || q.get("empty") || q.get("session_id") || q.get("task"))) {
      return jsonResponse(sampleChart(url, endpoint));
    }
    if (endpoint === "/api/v1/summary") return jsonResponse(withModes(summary(url),url));
    if (endpoint === "/api/v1/cost-estimate") return jsonResponse(withModes(costEstimate(url),url));
    if (endpoint === "/api/v1/timeseries") {
      const bucket = url.searchParams.get("bucket") === "hour" ? "hour" : "day";
      const boundaries = bucket === "hour" ? transitionBoundaries(url) : null;
      const points = bucket === "hour" ? hourlyPoints(url, boundaries) : dailyPoints(url).map((point) => ({ time: point.time, date: point.date, usage: point.usage }));
      return jsonResponse(withModes(seriesPayload(url, bucket, boundaries, points),url));
    }
    if (endpoint === "/api/v1/breakdown") return jsonResponse(breakdown(url));
    if (endpoint === "/api/v1/analytics") return jsonResponse(analytics(url));
    if (endpoint === "/api/v1/dimensions") return jsonResponse({
      models: models.map((item) => item.key),
      sources: sources.map((item) => item.key),
      projects: projects.map((item) => item.key)
    });
    if (endpoint === "/api/v1/session-tree") return jsonResponse(sessionTree(url));
    if (endpoint === "/api/v1/sessions") {
      const payload = sessionPayload(url);
      if (["0", "false"].includes((url.searchParams.get("include_estimate") || "").toLowerCase())) {
        payload.items = payload.items.map(({ estimate, ...item }) => item);
      }
      return jsonResponse(payload);
    }
    if (endpoint === "/api/v1/session-estimates") {
      const payload = sessionPayload(url);
      return jsonResponse({ data_revision: payload.data_revision, items: payload.items.map((item) => ({ session_id: item.session_id, estimate: item.estimate })) });
    }
    if (endpoint === "/api/v1/warnings") return jsonResponse({ items: diagnostics ? [
      { created_at: now.toISOString(), first_seen: new Date(now.getTime() - 86_400_000).toISOString(), occurrences: 1, kind: "fork_replay_detected", path: "synthetic://rollout", detail: "Synthetic copied parent history was skipped and the JSONL index was rebuilt." },
      { created_at: now.toISOString(), occurrences: 1, kind: "cumulative_gap_fallback", path: "synthetic://rollout", detail: "Synthetic cumulative boundary could not be fully verified; last_token_usage conservatively filled the delta." }
    ] : [] });
    if (endpoint === "/api/v1/pricing" && method === "GET") return jsonResponse(pricingPayload());
    if (endpoint === "/api/v1/pricing/overrides" && method === "PUT") {
      try {
        pricingOverrides = normalizeOverrides(JSON.parse(init.body || "{}").overrides || {});
        return jsonResponse(pricingPayload());
      } catch {
        return jsonResponse({ error: "Invalid synthetic request body" }, 400);
      }
    }
    if (endpoint === "/api/v1/rescan" && method === "POST") return jsonResponse({ homes: 1, files: 26, records: 940, events_inserted: 2, duplicates: 14, warnings: 0 });
    if (endpoint === "/api/v1/export") return jsonResponse(demoExportRows(url));
    return jsonResponse({ error: `No synthetic adapter for ${method} ${endpoint}` }, 404);
  }

  const originalFetch = root.fetch.bind(root);
  syntheticFetch.__codexUsageOriginal = originalFetch;
  root.fetch = syntheticFetch;

  function exportData(format, requestPath) {
    const rows = demoExportRows(new URL(requestPath || root.location.href,root.location.href));
    if (format === "csv") {
      const columns = ["session_id", "turn_id", "project_path", "model", "source", "total", "service_mode", "service_tier", "mode_source", "mode_assumed"];
      const csv = [columns.join(","), ...rows.map((row) => columns.map((key) => JSON.stringify(row[key])).join(","))].join("\n");
      return `data:text/csv;charset=utf-8,${encodeURIComponent(csv)}`;
    }
    return `data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify(rows, null, 2))}`;
  }

  root.CodexUsageDemo = {
    synthetic: true,
    createExportURL: (format, requestPath) => exportData(format, requestPath),
    reset: () => { pricingOverrides = {}; }
  };
})(globalThis);
