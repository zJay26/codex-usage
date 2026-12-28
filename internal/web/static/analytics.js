// The analysis panel shares the same ledger filters and local UI preferences.
const analysisState = { task: "", offset: 0, events: 0, revision: null, serial: 0, compare: "models", left: "", right: "" };
function openTaskAnalysis(sessionID) {
  Object.assign(analysisState, { task: sessionID, offset: 0, events: 0, revision: null, left: "", right: "" });
  analysisState.serial++;
}
function clearTaskAnalysis() {
  openTaskAnalysis("");
}

const analysisText = (zh, en) => (i18n.getLocale().startsWith("zh") ? zh : en);
const analysisName = (key) => {
  const labels = new Map([
    ["main", ["主任务", "Main"]],
    ["subagent", ["子智能体", "Subagents"]],
    ["unlinked", ["关系不完整", "Unlinked"]],
    ["standard", ["标准", "Standard"]],
    ["fast", ["Fast", "Fast"]],
    ["ultrafast", ["Ultrafast", "Ultrafast"]],
    ["unknown", ["速度未确认", "Speed unknown"]],
    ["", ["未记录", "Missing"]],
  ]);
  return labels.has(key) ? analysisText(...labels.get(key)) : key;
};
function analysisUSD(estimate) {
  if (!estimate?.priced_tokens) return estimate?.unpriced_tokens ? analysisText("未定价", "Unpriced") : "—";
  return formatUSD(estimate.usd) + (estimate.unpriced_tokens ? " *" : "");
}
const analysisRatio = (value, total) => (total ? formatPercent(value / total) : "—");
const analysisTitle = (item) => item.title || analysisName(item.key || item.session_id || "");
const analysisLabel = (item) => escapeHTML(analysisTitle(item));
const analysisTag = (item) =>
  `<span class="an-tag" title="${escapeHTML(item)}">${escapeHTML(shortId(item))}</span>`;
function analysisControls(data) {
  const tr = analysisText;
  const bounds = currentBounds();
  const range = state.filters.date || bounds.label || tr("选定范围", "Selection");
  const btn = (v, label) =>
    `<button data-an-range="${v}" aria-pressed="${!state.filters.date && state.detailRange === v}">${label}</button>`;
  const selected = data?.selected;
  return `<header class="an-header">
    <div><div class="an-kicker">${selected ? tr("任务详情", "TASK DETAIL") : tr("用量复盘", "USAGE REVIEW")} <span>·</span> ${escapeHTML(range)}</div>
    <h2 tabindex="-1" id="an-heading">${selected ? analysisLabel(data.tasks[0]) : tr("任务与成本分析", "Tasks and cost")}</h2></div>
    <div class="an-tools">
    ${analysisState.task ? `<button class="an-back" data-an-back>← ${tr("全部任务", "All tasks")}</button>` : ""}
    <div class="an-tabs" role="group" aria-label="${tr("分析范围", "Analysis range")}">
      ${btn("today", tr("今天", "Today"))}${btn("7d", tr("7 天", "7D"))}${btn("30d", tr("30 天", "30D"))}${btn("all", tr("全部", "All"))}
    </div></div></header>`;
}

function analysisSummary(data) {
  const tr = analysisText,
    m = data.summary,
    e = m.estimate,
    total = m.usage.total;
  const notices = [];
  if (e.unpriced_tokens)
    notices.push(
      `* ${formatToken(e.unpriced_tokens)} ${tr("Token 尚未计价，金额仅含可估部分", "tokens unpriced. Amounts cover known rates only")}`,
    );
  if (m.unknown_tokens)
    notices.push(
      `${formatToken(m.unknown_tokens)} ${tr("Token 速度未确认，按标准估算", "tokens have no speed evidence and use Standard")}`,
    );
  if (m.gap_tokens)
    notices.push(
      `${formatToken(m.gap_tokens)} ${tr("Token 来自非精确记录", "tokens from non-exact records")}`,
    );
  const roleColors = { main: "var(--teal)", subagent: "var(--copper)", unlinked: "var(--text-faint)" };
  const base = !e.unpriced_tokens
    ? `${tr("标准基准", "Standard")} ${formatUSD(e.standard_base_usd)}`
    : `${tr("定价覆盖", "Coverage")} ${formatPercent(e.coverage_ratio)}`;
  const metric = (title, n, note) =>
    `<div><div>${title}</div><strong>${n}</strong><small>${note}</small></div>`;
  return `<section class="an-score an-panel">
    <div class="an-metrics">
      ${metric(tr("加权费用估算", "Weighted estimate"), analysisUSD(e), base)}
      ${metric(tr("其中加速附加", "Speed premium"), e.priced_tokens ? formatUSD(e.fast_surcharge_usd) : "—", `${analysisRatio(m.accelerated_tokens, total)} ${tr("Token 使用加速", "of tokens accelerated")}`)}
      ${metric(tr("总用量", "Total tokens"), formatToken(total), `${fullToken(m.events)} ${tr("条用量事件", "usage events")}`)}
      ${metric(tr("缓存命中率", "Cache hit rate"), analysisRatio(m.usage.cached_input, m.usage.input), `${formatToken(m.usage.cached_input)} / ${formatToken(m.usage.input)} ${tr("输入", "input")}`)}
    </div>
    <div class="an-stack" aria-hidden="true">${data.roles.map((r) => `<span style="width:${(100 * r.usage.total) / total}%;background:${roleColors[r.key]}"></span>`).join("")}</div>
    <div class="an-legend">${data.roles.map((r) => `<span><i style="background:${roleColors[r.key]}"></i>${analysisLabel(r)} · ${analysisRatio(r.usage.total, total)} <b>${analysisUSD(r.estimate)}</b></span>`).join("")}</div>
    ${notices.length ? `<div class="an-notice">${notices.join(" · ")}</div>` : ""}
    <details class="an-note"><summary>${tr("查看估算口径和费用构成", "Pricing assumptions and cost components")}</summary>
      <p>${tr("以短上下文 API 文本价格为基准，按有证据的速度倍率加权。加速附加已计入总额。各项均为本地估算，实际扣费和订阅余量请查官方账户。", "Short-context API text rates weighted by recorded speed. The total includes the speed premium. Check your account for actual charges and quota.")}</p>
      <p>${[
        [tr("普通输入", "Input"), e.regular_input_usd],
        [tr("缓存读取", "Cache read"), e.cached_input_usd],
        [tr("缓存写入", "Cache write"), e.cache_write_input_usd],
        [tr("输出", "Output"), e.output_usd],
      ]
        .map(([k, v]) => k + " " + (e.priced_tokens ? formatUSD(v) : "—"))
        .join("  ·  ")}</p>
      ${(e.reasons || []).map((r) => `<p>${escapeHTML(r.model || "")} · ${escapeHTML(r.kind)} · ${fullToken(r.tokens)} Token</p>`).join("")}
    </details></section>`;
}

function analysisFindings(data) {
  const tr = analysisText;
  const names = {
    volume: tr("用量突增", "Usage spike"),
    cache: tr("缓存命中率下降", "Cache hit rate fell"),
    speed: tr("加速占比上升", "More accelerated usage"),
    delegation: tr("子任务占比上升", "More delegated usage"),
  };
  const dimensions = { task: tr("任务", "Task"), model: tr("模型", "Model"), project: tr("项目", "Project") };
  const rows = data.findings || [];
  const report = (entry) => {
    const fmt = entry.kind === "volume" ? formatToken : formatPercent;
    return `<div class="an-finding"><div><b>${names[entry.kind]}</b> · ${escapeHTML(entry.day)} <small>${entry.samples} ${tr("个活跃日基线", "active days in baseline")}</small></div>
      <strong>${fmt(entry.baseline)} → ${fmt(entry.value)}</strong>
      ${(entry.drivers || [])
        .map((d) => {
          const label = `${dimensions[d.kind]} · ${escapeHTML(d.title || (d.kind === "project" ? shortPath(d.key) : d.key) || tr("未记录", "Missing"))}`;
          return `<div class="an-driver">${d.kind === "task" && !data.selected ? `<button data-an-task="${escapeHTML(d.key)}">${label} ↗</button>` : `<span>${label}</span>`}<b>+${formatToken(d.delta)}</b></div>`;
        })
        .join("")}</div>`;
  };
  return `<section class="an-panel an-insights"><h3>${tr("异常与贡献因素", "Anomalies and drivers")} <small>${rows.length}</small></h3>
    ${rows.length ? rows.slice(0, 3).map(report).join("") : `<p class="an-muted">${data.baseline_days < 3 ? tr("对照数据不足。至少需要前 7 天中有 3 天记录了用量。", "Not enough history. At least 3 of the prior 7 days must have usage.") : tr("可比较的日期中未发现超出阈值的变化。", "No threshold crossed on comparable days.")}</p>`}
    ${rows.length > 3 ? `<details class="an-note"><summary>${tr("全部其他异常", "Other findings")} (${rows.length - 3})</summary>${rows.slice(3).map(report).join("")}</details>` : ""}
    <details class="an-note"><summary>${tr("检测规则", "Detection rules")}</summary>
      <p>${tr("与此前 7 个自然日中的活跃日对比。用量至少翻倍并增加 1 万 Token，或缓存命中率下降至少 20 个百分点，或加速、子任务占比达到一半且上升至少 25 个百分点。比例检测有最小样本量要求。今天和部分时段的数据可能尚不完整。", "Compared with active days in the preceding week. Usage at least doubles and rises by 10K tokens, cache rate drops by 20 points, or accelerated or delegated share reaches 50% and rises by 25 points. Minimum sample sizes apply. Partial days may be incomplete.")}</p>
      <p>${tr("突增时列出每个维度相对基线增量最大的对象。它们可指向同一批用量，不能相加。", "The largest positive contributor per dimension is shown for spikes. These amounts overlap.")}</p></details></section>`;
}

function analysisPager(at, total, pageSize, action) {
  if (total <= pageSize) return "";
  const step = (next, text, disabled) =>
    `<button data-an-${action}="${next}" ${disabled ? "disabled" : ""}>${text}</button>`;
  return `<div class="an-page">${step(Math.max(0, at - pageSize), analysisText("上一页", "Previous"), !at)}<span>${at + 1}–${Math.min(total, at + pageSize)} / ${total}</span>${step(at + pageSize, analysisText("下一页", "Next"), at + pageSize >= total)}</div>`;
}
function analysisTasks(data) {
  const tr = analysisText,
    selected = data.selected;
  const rows = selected ? data.members : data.tasks;
  return `<section class="an-panel an-tasks"><h3>${selected ? tr("任务树与费用分摊", "Task tree and cost shares") : tr("按任务查看用量", "Usage by task")}
    <small>${selected ? rows.length : data.task_count}</small></h3>
    <div class="an-muted">${selected ? tr("按层级显示自身费用和包含下级的费用。条形长度代表自身用量占比。", "Self and inclusive cost by level. Bars represent each node’s own token share.") : tr("按整棵任务树的 Token 降序排列。选择任务查看每条事件。", "Ranked by total tokens including descendants. Open a task to inspect events.")}</div>
    ${rows
      .map((r, i) => {
        const value = r.usage.total,
          share = value / data.summary.usage.total;
        const id = r.key || r.session_id;
        const note = selected
          ? r.context_only
            ? tr("仅上下文", "Context only")
            : `${tr("自身", "Self")} ${analysisUSD(r.estimate)} · ${fullToken(value)} Token`
          : `${formatToken(value)} Token · ${tr("子任务", "Delegated")} ${analysisRatio(r.child_tokens, value)}`;
        return `<${selected ? "div" : "button"} class="an-task" ${selected ? `style="--depth:${Math.min(5, r.depth)}"` : `data-an-task="${escapeHTML(id)}"`}>
       <span class="an-rank">${selected ? (i ? "↳" : "●") : String(data.offset + i + 1).padStart(2, "0")}</span>
       <span class="an-track"><b title="${analysisLabel(r)}">${analysisLabel(r)}</b><small>${note}</small>
        ${selected ? `<small>${analysisTag(id)} ${r.forked_from_id ? `· Fork ${analysisTag(r.forked_from_id)}` : ""} ${r.relationship_status ? escapeHTML(r.relationship_status) : ""}</small>` : ""}
        <span class="an-meter"><i style="width:${Math.min(100, 100 * share)}%"></i></span>
       </span>
       <span class="an-value"><b>${analysisUSD(selected ? r.subtree_estimate : r.estimate)}</b><small>${selected ? tr("含下级", "Inclusive") : formatPercent(share) + " ↗"}</small></span>
      </${selected ? "div" : "button"}>`;
      })
      .join("")}
    ${selected ? "" : analysisPager(data.offset, data.task_count, 12, "page")}
    </section>`;
}

function analysisCompare(data) {
  const tr = analysisText,
    view = analysisState;
  const options = [
    ["models", tr("模型", "Models")],
    ["modes", tr("速度", "Speed")],
    ["strategies", tr("模型 × 速度", "Model × speed")],
    ["roles", tr("主任务与子任务", "Agent role")],
  ];
  if (!data.selected) options.push(["tasks", tr("本页任务", "Tasks on page")]);
  if (!options.some(([key]) => key === view.compare)) view.compare = "models";
  const rows = data[view.compare] || [];
  const pick = (s, fallback) => rows.find((r) => r.key === s) || fallback;
  const left = pick(view.left, rows[0]);
  let right = pick(view.right, rows[1]);
  if (right === left) right = rows.find((r) => r !== left);
  view.left = left?.key;
  view.right = right?.key;
  const selector = (key, entries, chosen, label) =>
    `<select aria-label="${label}" data-an-choice="${key}">${entries.map(([k, v]) => `<option value="${escapeHTML(k)}" ${k === chosen ? "selected" : ""}>${escapeHTML(v)}</option>`).join("")}</select>`;
  const names = rows.map((r) => [r.key, analysisTitle(r)]);
  const dims = selector("compare", options, view.compare, tr("对比维度", "Comparison dimension"));
  const controls = `<h3>${tr("用量对比", "Compare usage")}${dims}</h3>`;
  if (!left || !right)
    return `<section class="an-panel an-comparison">${controls}<p class="an-muted">${tr("当前维度没有两组数据。可以切换维度或扩大查询范围。", "Choose a dimension with two groups or widen the range.")}</p></section>`;
  const measure = (label, a, b, format = formatToken, points = false) => {
    const diff =
      a == null || b == null
        ? "—"
        : points
          ? `${b > a ? "+" : ""}${((b - a) * 100).toFixed(1)} pp`
          : !a
            ? b
              ? "—"
              : "0%"
            : `${b > a ? "+" : ""}${(((b - a) / a) * 100).toFixed(1)}%`;
    const cell = (v, group) =>
      `<td class="an-${group}" title="${v == null ? "" : escapeHTML(String(v))}">${v == null ? "—" : format(v)}<span class="an-meter"><i style="width:${v == null ? 0 : (100 * v) / Math.max(a || 0, b || 0, 0.000000001)}%"></i></span></td>`;
    return `<tr><th scope="row">${label}</th>${cell(a, "a")}${cell(b, "b")}<td>${diff}</td></tr>`;
  };
  const cost = (r) =>
    r.estimate.priced_tokens && !r.estimate.unpriced_tokens ? Number(r.estimate.usd) : null;
  const per = (r) => (cost(r) != null && r.usage.total ? (cost(r) * 1e6) / r.usage.total : null);
  const cache = (r) => (r.usage.input ? r.usage.cached_input / r.usage.input : null);
  const numeric = (l, fn, fmt, points) => measure(l, fn(left), fn(right), fmt, points);
  return `<section class="an-panel an-comparison">${controls}
    <div class="an-pairs"><label>A ${selector("left", names, left.key, tr("对照组 A", "Group A"))}</label><label>B ${selector("right", names, right.key, tr("对照组 B", "Group B"))}</label></div>
    <table><thead><tr><th>${tr("指标", "Metric")}</th><th>A</th><th>B</th><th>${tr("B 相对 A", "B vs A")}</th></tr></thead><tbody>
    ${numeric("Token", (r) => r.usage.total)}
    ${numeric(tr("输入", "Input"), (r) => r.usage.input)}
    ${numeric(tr("输出", "Output"), (r) => r.usage.output)}
    ${numeric(tr("推理输出", "Reasoning"), (r) => r.usage.reasoning_output)}
    ${numeric(tr("缓存命中", "Cache hit"), cache, formatPercent, true)}
    ${numeric(tr("用量事件", "Events"), (r) => r.events)}
    ${numeric(tr("加速占比", "Accelerated"), (r) => (r.usage.total ? r.accelerated_tokens / r.usage.total : null), formatPercent, true)}
    ${numeric(tr("定价覆盖", "Coverage"), (r) => r.estimate.coverage_ratio, formatPercent, true)}
    ${numeric(tr("加权估值", "Weighted"), cost, formatUSD)}
    ${numeric(tr("每百万 Token", "Per 1M tokens"), per, formatUSD)}
    </tbody></table>
    <div class="an-muted">${tr("比例变化按百分点显示。费用比较要求两组各自完整定价。事件数量不代表任务质量。", "Rate differences use percentage points. Cost comparisons require complete prices. Event counts do not measure quality.")}</div></section>`;
}

function analysisTimeline(data) {
  const tr = analysisText;
  if (!data.selected || !data.timeline?.length) return "";
  const labels = new Map(data.members.map((m) => [m.session_id, analysisTitle(m)]));
  const price = (e) => Number(e.estimate.usd);
  const rows = data.timeline;
  const maxPrice = Math.max(...rows.map(price));
  const peak = rows.findIndex((e) => price(e) === maxPrice && maxPrice > 0);
  const time = (e) => (!e.timestamp || e.timestamp.startsWith("0001") ? "—" : localTime(e.timestamp));
  const detail = (label, value) => `<span>${label} <b>${escapeHTML(value)}</b></span>`;
  return `<section class="an-panel an-timeline"><h3>${tr("逐条查看用量", "Usage timeline")} <small>${fullToken(data.summary.events)}</small></h3>
    <div class="an-muted">${tr("最近的事件在前。点击柱形查看对应事件，柱高表示本页已估费用。", "Newest first. Select a bar for evidence. Height shows estimated cost on this page.")} · ${escapeHTML(measurementTimezone)}</div>
    <div class="an-spark">${rows.map((e, i) => `<button data-an-bar="${i}" class="${i === peak ? "peak" : ""}" title="${escapeHTML(time(e))} · ${analysisUSD(e.estimate)}" aria-label="${i + 1} · ${escapeHTML(time(e))} · ${analysisUSD(e.estimate)}"><i style="height:${Math.max(6, maxPrice ? (100 * price(e)) / maxPrice : 0)}%"></i></button>`).join("")}</div>
    ${rows
      .map(
        (e, i) => `<details class="an-event" id="an-event-${i}">
      <summary><span class="an-time">${escapeHTML(time(e))}</span>
        <span class="an-model">${escapeHTML(labels.get(e.session_id) || shortId(e.session_id))}<small>${escapeHTML(e.model)} · ${escapeHTML(analysisName(e.mode))}</small></span>
        <span>${formatToken(e.usage.total)} Token</span><b>${analysisUSD(e.estimate)}</b></summary>
      <div class="an-evidence">
      ${detail(tr("输入", "Input"), fullToken(e.usage.input))}${detail(tr("缓存读取", "Cache read"), fullToken(e.usage.cached_input))}
      ${detail(tr("缓存写入", "Cache write"), fullToken(e.usage.cache_write_input))}${detail(tr("输出", "Output"), fullToken(e.usage.output))}
      ${detail(tr("含推理", "Incl. reasoning"), fullToken(e.usage.reasoning_output))}${detail(tr("来源", "Speed source"), e.mode_source || "—")}
      ${detail(tr("可信度", "Evidence"), confidenceLabel(e.confidence))}
      ${e.standard_request_estimate ? detail(tr("按单次上下文判档的标准 API 参考价（缓存写入按 30 分钟）", "Standard request rate by context length (30-min writes)"), analysisUSD(e.standard_request_estimate)) : ""}
      ${e.turn ? detail(tr("本轮合计（筛选范围内）","Turn total in selection"), fullToken(e.turn.events)+" "+tr("条","events")+" · "+fullToken(e.turn.usage.total)+" Token · "+analysisUSD(e.turn.estimate)) : ""}
      ${detail("Session", e.session_id)}${detail("Turn", e.turn_id || "—")}${detail(tr("事件", "Event"), e.id)}
      </div></details>`,
      )
      .join("")}
    ${analysisPager(data.events_offset, data.summary.events, 30, "events")}
    <div class="an-muted">${tr("一条事件可能是累计差分或缺口补量。单次判档参考价仅在有明确请求证据时提供，不计入加权合计。", "Events can be cumulative deltas or gap estimates. Context-adjusted prices need direct request evidence and are separate from the weighted total.")}</div></section>`;
}

function renderAnalysis(panel, data) {
  const tr = analysisText;
  const content = data.summary?.usage?.total
    ? `${analysisSummary(data)}
    <div class="an-grid"><div class="an-column">${analysisTasks(data)}${analysisFindings(data)}</div>${analysisCompare(data)}</div>${analysisTimeline(data)}`
    : `<div class="an-panel empty-state">${tr("所选范围内没有匹配的任务。请调整时间或筛选条件。", "No tasks match. Try a wider range or change the filters.")}</div>`;
  panel.innerHTML = analysisControls(data) + content;
  panel.onchange = (event) => {
    const key = event.target.dataset.anChoice;
    if (!["compare", "left", "right"].includes(key)) return;
    const previous = analysisState[key];
    analysisState[key] = event.target.value;
    if (key === "compare") {
      analysisState.left = null;
      analysisState.right = null;
    } else if (analysisState.left === analysisState.right)
      analysisState[key === "left" ? "right" : "left"] = previous;
    $(".an-comparison", panel).outerHTML = analysisCompare(data);
    $(`[data-an-choice="${key}"]`, panel)?.focus({ preventScroll: true });
  };
  panel.onclick = async (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    const d = button.dataset;
    if ("anBar" in d) {
      const el = $("#an-event-" + d.anBar, panel);
      if (!el) return;
      el.open = true;
      $("summary", el).focus();
      el.scrollIntoView({ block: "center" });
      return;
    }
    let target = "#an-heading";
    if ("anTask" in d) openTaskAnalysis(d.anTask);
    else if ("anBack" in d) clearTaskAnalysis();
    else if ("anRange" in d) {
      state.detailRange = d.anRange;
      delete state.filters.date;
      analysisState.offset = analysisState.events = 0;
      syncFilterForm();
      renderFilterChips();
      syncRangeControls();
    } else if ("anPage" in d) {
      analysisState.offset = Number(d.anPage);
      target = ".an-tasks";
    } else if ("anEvents" in d) {
      analysisState.events = Number(d.anEvents);
      target = ".an-timeline";
    } else return;
    await loadAnalytics({ preserve: true });
    if (state.view !== "analytics") return;
    const anchor = $(target, panel);
    if (anchor) {
      anchor.tabIndex = -1;
      anchor.focus({ preventScroll: true });
      anchor.scrollIntoView({ block: "start" });
    }
  };
}
async function loadAnalytics({ preserve = false } = {}) {
  const panel = $("#view-analytics"),
    v = analysisState,
    generation = ++v.serial;
  const query = {
    ...currentBounds(),
    task: v.task,
    offset: v.offset,
    events_offset: v.events,
    cost_basis: "codex_fast_weighted",
  };
  const path = apiURL("/api/v1/analytics", query);
  panel.setAttribute("aria-busy", "true");
  if (!preserve || !panel.children.length)
    panel.innerHTML = `<div class="empty-state">${t("common.loading")}</div>`;
  try {
    let data = await api(path);
    if (generation !== v.serial || state.view !== "analytics") return;
    // A scan can reorder tasks or prepend events. Never page across two snapshots.
    const reset = (query.offset || query.events_offset) && v.revision != null &&
      data.data_revision != null && data.data_revision !== v.revision;
    if (reset) {
      invalidateDataCache();
      v.offset = v.events = 0;
      data = await api(apiURL("/api/v1/analytics", { ...query, offset: 0, events_offset: 0 }));
      if (generation !== v.serial || state.view !== "analytics") return;
    }
    v.revision = data.data_revision;
    if (data.selected) v.task = data.selected;
    v.offset = data.offset || 0;
    v.events = data.events_offset || 0;
    renderAnalysis(panel, data);
    if (reset) toast(analysisText("用量数据已刷新，已返回第一页。", "Usage data refreshed. Back on the first page."));
  } catch (error) {
    if (generation !== v.serial) return;
    panel.innerHTML = `<div class="an-panel an-failure">${escapeHTML(error.message)} <button>${analysisText("重试", "Retry")}</button></div>`;
    panel.onclick = () => loadAnalytics();
  } finally {
    if (generation === v.serial) panel.removeAttribute("aria-busy");
  }
}
