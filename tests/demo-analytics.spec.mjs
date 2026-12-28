import { test, expect } from "@playwright/test";

// Exercise the exact adapter shipped by build-demo, with a fixed local day
// and no real API, server, personal data or network access.
test.use({ timezoneId: "Asia/Shanghai" });
async function demo(page, scenario = "") {
  await page.clock.setFixedTime(new Date("2026-12-29T14:15:00+08:00"));
  await page.route("https://demo.test/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
  );
  await page.goto("https://demo.test/codex-usage/?lang=en&scenario=" + scenario);
  await page.addScriptTag({ path: "dist/pages/demo-api.js" });
  return (path) =>
    page.evaluate(async (endpoint) => {
      const response = await fetch("api/v1/" + endpoint);
      if (!response.ok) throw new Error(endpoint + ": " + response.status);
      return response.json();
    }, path);
}

const nano = (value) => Math.round(Number(value) * 1e9);
const sum = (list, field) => list.reduce((n, row) => n + field(row), 0);
function checkTotals(group, summary) {
  expect(sum(group, (row) => row.usage.total)).toBe(summary.usage.total);
  expect(sum(group, (row) => nano(row.estimate.usd))).toBe(nano(summary.estimate.usd));
  for (const field of ["priced_tokens", "unpriced_tokens"]) {
    expect(sum(group, (row) => row.estimate[field])).toBe(summary.estimate[field]);
  }
}

test("task rollups conserve tokens and nano-USD across dimensions, event pages and exports", async ({
  page,
}) => {
  const get = await demo(page);
  const all = await get("analytics");
  expect(all.basis).toBe("codex_fast_weighted");
  expect(all.summary.estimate.unpriced_tokens).toBe(0);
  expect(all.summary.usage.total).toBe(10_170_000);
  for (const group of [all.models, all.modes, all.strategies, all.roles, all.tasks])
    checkTotals(group, all.summary);
  const root = await get("analytics?task=demo-session-a");
  const child = await get("analytics?task=demo-session-b&events_offset=30");
  expect(child.selected).toBe(root.selected);
  expect(child.summary).toEqual(root.summary);
  expect(root.members[0].subtree_estimate).toEqual(root.summary.estimate);
  checkTotals(root.members, root.summary);
  expect(root.timeline).toHaveLength(30);
  expect(child.events_offset).toBe(30);
  const events = [...root.timeline, ...child.timeline];
  expect(events).toHaveLength(root.summary.events);
  expect(new Set(events.map((e) => e.id)).size).toBe(events.length);
  checkTotals(events, root.summary);
  const rows = await get("export?task=demo-session-b");
  expect(rows.map((e) => e.id)).toEqual(events.map((e) => e.id));
  const dataURL = await page.evaluate(() =>
    window.CodexUsageDemo.createExportURL("csv", "api/v1/export?task=demo-session-a"),
  );
  expect(decodeURIComponent(dataURL).split("\n")).toHaveLength(rows.length + 1);
  expect(await get("export?task=does-not-exist")).toEqual([]);
  const fast = await get("analytics?mode=fast");
  const ultra = await get("analytics?mode=ultrafast");
  const fastOnly = await get("analytics?mode=fast_only");
  checkTotals([ultra.summary, fastOnly.summary], fast.summary);
});

test("task selection scopes keyword filters, search charts, context nodes and pagination", async ({
  page,
}) => {
  const get = await demo(page, "promo");
  const first = await get("analytics"),
    last = await get("analytics?offset=12");
  expect(first.tasks).toHaveLength(12);
  expect(last.offset).toBe(12);
  const tasks = [...first.tasks, ...last.tasks];
  expect(new Set(tasks.map((t) => t.key)).size).toBe(first.task_count);
  checkTotals(tasks, first.summary);
  const breakdown = await get("breakdown?dimension=model&limit=1");
  expect(breakdown.items).toHaveLength(1);
  expect(breakdown.total_tokens).toBe(first.summary.usage.total);
  expect(breakdown.total_groups).toBe(first.models.length);
  const batch = await get("sessions?limit=2&offset=2&include_estimate=0");
  const prices = await get("session-estimates?limit=2&offset=2");
  expect(batch.items.every((row) => !row.estimate)).toBe(true);
  expect(batch.items.map((row) => row.session_id)).toEqual(prices.items.map((row) => row.session_id));
  expect(prices.data_revision).toBe(batch.data_revision);
  const params = "q=IDEMPOTENCY&task=rollout-7f3a9c21&cost_basis=codex_fast_weighted";
  const detail = await get("analytics?" + params);
  const [parent, child] = detail.members;
  expect(parent.context_only).toBe(true);
  expect(parent.subtree_estimate).toEqual(child.estimate);
  expect(parent.subtree_estimate).toEqual(detail.summary.estimate);
  expect(nano(detail.timeline[0].standard_request_estimate.usd)).toBeGreaterThan(
    nano(detail.timeline[0].estimate.standard_base_usd),
  );
  expect((await get("summary?" + params)).grand_total).toBe(detail.summary.usage.total);
  expect((await get("cost-estimate?" + params)).summary).toEqual(detail.summary.estimate);
  expect((await get("export?" + params)).map((e) => e.id)).toEqual(detail.timeline.map((e) => e.id));
  expect((await get("summary?empty=model")).grand_total).toBe(0);
  expect((await get("sessions?empty=model")).items).toEqual([]);
  expect((await get("analytics?empty=model")).task_count).toBe(0);
  expect(await get("export?empty=model")).toEqual([]);
});

test("prior days explain a spike but stay out of the selected total and export", async ({ page }) => {
  const get = await demo(page);
  const report = await get("analytics?date=2026-12-29");
  expect(report.baseline_days).toBe(5);
  expect(report.task_count).toBe(1);
  const spike = report.findings.find((f) => f.kind === "volume");
  expect(spike.samples).toBe(5);
  expect(spike.baseline).toBe(813_600);
  expect(spike.value).toBe(report.summary.usage.total);
  expect(spike.drivers.map((d) => d.kind)).toEqual(["task", "model", "project"]);
  expect(sum(await get("export?date=2026-12-29"), (e) => e.total)).toBe(report.summary.usage.total);
  expect((await get("analytics?task=demo-session-a")).findings).toEqual([]);
  expect((await get("analytics?since=2026-12-29T04:30")).findings).toEqual([]);
});

test("diagnostic gaps, unknown rates and invalid aliases cannot silently become priced", async ({ page }) => {
  const get = await demo(page, "diagnostics");
  const report = await get("analytics");
  expect(report.summary.gap_tokens).toBeGreaterThan(0);
  expect(report.summary.estimate.unpriced_tokens).toBeGreaterThan(0);
  expect(report.findings).toEqual([]);
  checkTotals(report.models, report.summary);
  const setAlias = (alias) =>
    page.evaluate(async (target) => {
      const response = await fetch("api/v1/pricing/overrides", {
        method: "PUT",
        body: JSON.stringify({ overrides: { "Internal-Review": { alias_of: target } } }),
      });
      return response.status;
    }, alias);
  expect(await setAlias("gpt-6.1-terra")).toBe(200);
  const updated = await get("analytics?model=internal-review");
  expect(updated.summary.estimate.priced_tokens).toBeGreaterThan(0);
  expect(await setAlias("made-up")).toBe(400);
  expect((await get("analytics?model=internal-review")).summary).toEqual(updated.summary);
});
