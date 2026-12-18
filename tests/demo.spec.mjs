import { test, expect } from "@playwright/test";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createServer } from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

let server;
let baseURL;

async function findFreePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

test.beforeAll(async () => {
  const port = await findFreePort();
  baseURL = `http://127.0.0.1:${port}/codex-usage/`;
  server = spawn(process.execPath, ["scripts/serve-static.mjs", "dist/pages", String(port), "codex-usage"], { stdio: "ignore", windowsHide: true });
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(baseURL);
      if (response.ok) return;
    } catch {}
    await delay(100);
  }
  throw new Error("synthetic demo server did not become ready");
});

test.afterAll(async () => {
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = once(server, "exit");
    server.kill();
    await Promise.race([exited, delay(5_000)]);
  }
});

test("Pages subpath loads the canonical UI with synthetic-only APIs", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-09-08T12:30:00Z"));
  const external = [];
  const networkAPIs = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin !== new URL(baseURL).origin) external.push(request.url());
    if (url.pathname.includes("/api/v1/")) networkAPIs.push(request.url());
  });
  await page.goto(`${baseURL}?lang=en`, { waitUntil: "networkidle" });

  await expect(page.getByText("INTERACTIVE DEMO / SYNTHETIC DATA")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Per-machine usage overview" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.locator("#machineLabel")).toHaveText("Synthetic Windows · demo");
  const trend = page.locator("#usageTrendPanel");
  await expect(trend.getByRole("heading", { name: "Daily token usage" })).toBeVisible();
  await expect(trend.getByRole("tab", { name: "Daily" })).toHaveAttribute("aria-selected", "true");
  await trend.getByRole("tab", { name: "Hourly" }).click();
  await expect(page.getByRole("heading", { name: "Hourly token usage" })).toBeVisible();
  await expect(page.locator("#hourlyLine .hour-line-path")).toHaveCount(1);
  await expect(page.locator("#hourlyPoints .hour-point")).toHaveCount(await page.evaluate(() => new Date().getHours() || 24));
  await page.locator("#hourlyPoints .hour-point:not(.zero)").first().click();
  await expect(page.locator("#hourlyCost")).toHaveText(/^\$/);
  await expect(page.locator("#hourlyModels .hourly-model-chip")).toHaveCount(3);
  expect(networkAPIs).toEqual([]);
  expect(external).toEqual([]);
  expect(await page.context().cookies()).toEqual([]);

  await page.locator(".primary-nav").getByRole("tab", { name: "Daily" }).click();
  await expect(page.getByRole("heading", { name: "Daily usage" })).toBeVisible();
  await expect(page.locator("[data-calendar-date]").first()).toBeVisible();
  await page.getByRole("tab", { name: "Details" }).click();
  await expect(page.getByRole("heading", { name: "Session details" })).toBeVisible();

  await expect(page.locator("#coverageBanner")).toBeHidden();
  await expect(page.locator("#overviewCoverage")).toContainText("100");
  const health = await page.evaluate(async () => ({
    warnings: await (await fetch("api/v1/warnings")).json(),
    cost: await (await fetch("api/v1/cost-estimate?cost_basis=codex_fast_weighted")).json()
  }));
  expect(health.warnings.items).toEqual([]);
  expect(health.cost.summary.coverage_ratio).toBe(1);
  expect(health.cost.summary.unpriced_tokens).toBe(0);

  const initialSessions = await page.locator(".session-row").count();
  await page.locator("#filterButton").click();
  await page.locator("#filterAgent").selectOption("subagent");
  await page.locator("#applyFilters").click();
  await expect(page.locator(".filter-chip")).toContainText("Agent · subagent");
  await expect.poll(() => page.locator(".session-row").count()).toBeLessThan(initialSessions);

  await page.locator("#exportButton").click();
  await expect(page.locator("#exportJson")).toHaveAttribute("href", /^data:application\/json/);
  await expect(page.locator("#exportCsv")).toHaveAttribute("href", /^data:text\/csv/);
});

test("synthetic modes, Fast pricing, and export follow the accounting contract", async ({page}) => {
  await page.goto(`${baseURL}?lang=en&scenario=diagnostics`, {waitUntil:"networkidle"});
  await expect(page.locator("#coverageBanner")).toBeVisible();
  await page.locator("#warningButton").click();
  await expect(page.getByText("Raw diagnostic").first()).toBeVisible();
  await page.locator("#warningsDialog [data-close]").click();
  const result = await page.evaluate(async () => {
    const api = async (path) => (await fetch(`api/v1/${path}`)).json();
    const all = await api("summary"), fast = await api("summary?mode=fast"), regular = await api("summary?mode=regular"), unknown = await api("summary?mode=unknown");
    const basic = await api("cost-estimate?model=gpt-5.4&mode=fast");
    const weighted = await api("cost-estimate?model=gpt-5.4&mode=fast&cost_basis=codex_fast_weighted");
    const exported = await api("export?mode=fast");
    return {all,fast,regular,unknown,basic,weighted,exported};
  });
  expect(result.regular.usage.total+result.fast.usage.total).toBe(result.all.usage.total);
  expect(result.unknown.usage.total).toBe(result.regular.modes.unknown.total);
  expect(result.fast.modes.regular.total).toBe(0);
  expect(Number(result.weighted.summary.usd)).toBeCloseTo(Number(result.basic.summary.usd)*2,6);
  expect(result.weighted.summary.reasons.some((reason)=>reason.kind==="cache_write_rate_missing")).toBeTruthy();
  expect(result.exported.length).toBeGreaterThan(0);
  expect(result.exported.every((row)=>row.service_mode==="fast"&&!row.mode_assumed)).toBeTruthy();
});

test("synthetic demo supports minute ranges with matching summary and daily totals", async ({ page }) => {
  await page.goto(`${baseURL}?lang=en`, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Custom", exact: true }).click();
  await page.getByLabel("Start time", { exact: true }).fill("2026-09-16T23:59");
  await page.getByLabel("End time", { exact: true }).fill("2026-09-17T00:01");
  await page.getByRole("button", { name: "Query usage", exact: true }).click();
  await expect(page.locator("#overviewExactTotal")).toContainText("Exact total:");
  await expect(page.locator("#overviewSubtitle")).toHaveText("2026-09-16 23:59 → 2026-09-17 00:01");
  await expect(page.locator("#queryRange")).toBeEnabled();
  const totals = await page.evaluate(async () => {
    const query = "since=2026-09-16T23%3A59&until=2026-09-17T00%3A01&fill_days=0";
    const summary = await (await fetch(`/api/v1/summary?${query}`)).json();
    const cost = await (await fetch(`/api/v1/cost-estimate?${query}`)).json();
    return { total: summary.grand_total, points: cost.points.map((point) => point.usage.total) };
  });
  expect(totals.points).toHaveLength(2);
  expect(totals.total).toBeGreaterThan(0);
  expect(totals.total).toBe(totals.points.reduce((sum, total) => sum + total, 0));
  await expect(page.locator("#customRangeError")).toBeHidden();
});

test("synthetic Auto-review stays zero-priced in regular and Fast modes", async ({ page }) => {
  await page.goto(`${baseURL}?lang=en`, { waitUntil: "networkidle" });
  const reports = await page.evaluate(async () => Promise.all(["", "&cost_basis=codex_fast_weighted"].map(async (basis) => {
    const response = await fetch(`api/v1/cost-estimate?model=codex-auto-review&mode=fast${basis}`);
    return response.json();
  })));
  for (const report of reports) {
    expect(report.summary.usd).toBe("0.000000000");
    expect(report.summary.priced_tokens).toBeGreaterThan(0);
    expect(report.summary.unpriced_tokens).toBe(0);
    expect(report.summary.coverage_ratio).toBe(1);
  }
});

test("synthetic catalog supports GPT-6 aliases and Fast estimates", async ({ page }) => {
  await page.goto(`${baseURL}?lang=en&scenario=diagnostics`, { waitUntil: "networkidle" });
  await page.locator("#pricingButton").click();
  await page.locator(".catalog-disclosure summary").click();
  const card = page.locator('[data-pricing-model="internal-review"]');
  await card.locator("[data-rate-mode]").selectOption("alias");
  for (const item of [
    { model: "gpt-6.3-astra", display: "GPT-6.3 Astra", rates: ["8.00", "0.40", "10.00", "40.00"], factor: 2 },
    { model: "gpt-6.2-astra", display: "GPT-6.2 Astra", rates: ["8.00", "0.40", "10.00", "40.00"], factor: 2 },
    { model: "gpt-6.2-sol", display: "GPT-6.2 Sol", rates: ["2.00", "0.10", "2.50", "10.00"], factor: 2 },
    { model: "gpt-6.1-sol", display: "GPT-6.1 Sol", rates: ["2.00", "0.10", "2.50", "10.00"] },
    { model: "gpt-6-sol", display: "GPT-6 Sol", rates: ["2.00", "0.20", "2.50", "10.00"] },
    { model: "gpt-6-luna", display: "GPT-6 Luna", rates: ["0.10", "0.01", "0.125", "0.50"] }
  ]) {
    const row = page.locator("#pricingCatalog .catalog-row").filter({ has: page.getByRole("link", { name: item.display, exact: true }) });
    await expect(row.locator("span")).toHaveText(item.rates);
    await card.locator("[data-alias]").selectOption(item.model);
    await expect(card.locator("[data-alias]")).toHaveValue(item.model);
    const result = await page.evaluate(async (model) => {
      await fetch("api/v1/pricing/overrides", { method: "PUT", body: JSON.stringify({ overrides: { "internal-review": { alias_of: model } } }) });
      const base = await (await fetch("api/v1/cost-estimate?model=internal-review&mode=fast")).json();
      const fast = await (await fetch("api/v1/cost-estimate?model=internal-review&mode=fast&cost_basis=codex_fast_weighted")).json();
      return { base: base.summary, fast: fast.summary };
    }, item.model);
    expect(Number(result.base.usd)).toBeGreaterThan(0);
    expect(Number(result.fast.usd)).toBeCloseTo(Number(result.base.usd) * (item.factor || 2.5), 7);
    expect(result.fast.coverage_ratio).toBe(1);
    expect(result.fast.unpriced_tokens).toBe(0);
  }
});

test("synthetic GPT-6.2 Ultrafast filters, prices and exports share the same tier", async ({ page }) => {
  await page.goto(`${baseURL}?lang=en`, { waitUntil: "networkidle" });
  for (const model of ["gpt-6.2-sol", "gpt-6.2-astra"]) {
    const { summary, base, weighted, rows } = await page.evaluate(async (model) => {
      const query = `model=${model}&mode=ultrafast`;
      const get = async (path) => (await fetch(`api/v1/${path}`)).json();
      return {summary: await get(`summary?${query}`), base: await get(`cost-estimate?${query}`),
        weighted: await get(`cost-estimate?${query}&cost_basis=codex_fast_weighted`), rows: await get(`export?${query}`)};
    }, model);
    expect(summary.grand_total).toBeGreaterThan(0);
    expect(summary.modes.ultrafast.total).toBe(summary.grand_total);
    expect(Number(weighted.summary.usd)).toBeCloseTo(Number(base.summary.usd) * 6, 7);
    expect(weighted.summary.ultrafast_mode_usd).toBe(weighted.summary.usd);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.service_tier === "ultrafast" && row.model === model)).toBe(true);
  }
});

test("language priority, persistence, ARIA, pricing, scan, theme, and mobile layout work", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("codex-usage-locale", "zh-CN"));
  await page.goto(`${baseURL}?lang=en`, { waitUntil: "networkidle" });
  await expect(page.getByRole("heading", { name: "Per-machine usage overview" })).toBeVisible();
  await expect(page.locator("#machinePill")).toHaveAttribute("aria-label", /Current machine:/);
  await expect(page.locator("#overviewSubtitle")).toHaveText("Past 7 local calendar days");

  await page.locator("#localeButton").click();
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
  expect(await page.evaluate(() => localStorage.getItem("codex-usage-locale"))).toBe("zh-CN");
  expect(new URL(page.url()).searchParams.get("lang")).toBe("zh-CN");

  await page.locator("#pricingButton").click();
  await page.locator("#newOverrideModel").fill("internal-review");
  await page.locator("#addOverride").click();
  const card = page.locator('[data-pricing-model="internal-review"]');
  await card.locator("[data-rate-mode]").selectOption("alias");
  await card.locator("[data-alias]").selectOption("gpt-5.4");
  await page.locator("#savePricing").click();
  await expect(page.getByText("本机定价已保存，费用已重新估算")).toBeVisible();

  await page.locator("#scanButton").click();
  await expect(page.getByText(/扫描完成：新增 2 个事件/)).toBeVisible();
  await page.locator("#themeButton").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", /light|dark/);

  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await expect(page.locator("#localeButton")).toBeVisible();
});

test("saved and browser locales follow the documented fallback order", async ({ browser }) => {
  const savedContext = await browser.newContext({ locale: "en-US" });
  await savedContext.addInitScript(() => localStorage.setItem("codex-usage-locale", "zh-CN"));
  const savedPage = await savedContext.newPage();
  await savedPage.goto(baseURL, { waitUntil: "networkidle" });
  await expect(savedPage.locator("html")).toHaveAttribute("lang", "zh-CN");
  await savedContext.close();

  const browserContext = await browser.newContext({ locale: "en-US" });
  const browserPage = await browserContext.newPage();
  await browserPage.goto(baseURL, { waitUntil: "networkidle" });
  await expect(browserPage.locator("html")).toHaveAttribute("lang", "en");
  await browserContext.close();

  const fallbackContext = await browser.newContext({ locale: "fr-FR" });
  const fallbackPage = await fallbackContext.newPage();
  await fallbackPage.goto(baseURL, { waitUntil: "networkidle" });
  await expect(fallbackPage.locator("html")).toHaveAttribute("lang", "zh-CN");
  await fallbackContext.close();
});


test("task tree collapses subtask rows and stays usable on narrow screens", async ({ page }, testInfo) => {
  const errors=[];page.on("pageerror",error=>errors.push(error.message));
  await page.goto(`${baseURL}?lang=zh-CN#details`,{waitUntil:"networkidle"});
  await page.getByRole("button",{name:"任务树",exact:true}).click();
  const rows=page.locator(".task-tree-row");
  await expect(rows.first()).toBeVisible();
  const initial=await rows.count();
  const toggle=page.locator("[data-tree-toggle]").first();
  await expect(toggle).toHaveAttribute("aria-expanded","true");
  await toggle.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded","false");
  expect(await rows.count()).toBeLessThan(initial);
  await toggle.press("Enter");
  await expect(rows).toHaveCount(initial);
  await expect(page.locator(".tree-subtotal").first()).toContainText("含子任务");
  await page.screenshot({path:testInfo.outputPath("task-tree-desktop.png"),fullPage:true});
  await page.locator("#themeButton").click();
  await page.setViewportSize({width:390,height:844});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({path:testInfo.outputPath("task-tree-mobile-dark.png"),fullPage:true});
  expect(errors).toEqual([]);
});

test("demo task tree retains filtered parents and paginates complete roots", async ({ page }) => {
  await page.goto(`${baseURL}?lang=en&scenario=promo`);
  const [first, next, filtered] = await page.evaluate(async () => {
    const tree = async (query) => (await fetch(`api/v1/session-tree?${query}`)).json();
    return Promise.all([tree("limit=1"), tree("limit=1&offset=1"), tree("q=idempotency")]);
  });
  expect(first.root_count).toBeGreaterThan(1);
  expect(next.root_count).toBe(first.root_count);
  expect(first.items.filter((node) => node.depth === 0)).toHaveLength(1);
  expect(next.items[0].session_id).not.toBe(first.items[0].session_id);
  expect(filtered.items).toHaveLength(2);
  const [parent, child] = filtered.items;
  expect(parent.context_only).toBe(true);
  expect(parent.usage.total).toBe(0);
  expect(parent.subtree_usage).toEqual(child.usage);
  expect(parent.subtree_modes).toEqual(child.modes);
  expect(child.parent_id).toBe(parent.session_id);
});

test("demo build preserves unrelated files and can rebuild its own directory", async () => {
  const output = await mkdtemp(path.join(tmpdir(), "codex-demo-build-"));
  const build = () => spawnSync(process.execPath, ["scripts/build-demo.mjs", output], { encoding: "utf8" });
  try {
    const marker = path.join(output, ".nojekyll");
    const index = path.join(output, "index.html");
    await writeFile(marker, "");
    await writeFile(index, "existing site");
    expect(build().status).not.toBe(0);
    expect(await readFile(index, "utf8")).toBe("existing site");
    await unlink(index);
    await unlink(marker);
    expect(build().status).toBe(0);
    await writeFile(marker, ""); // Previous versions used an empty .nojekyll.
    expect(build().status).toBe(0);
    const existing = path.join(output, "notes.txt");
    await writeFile(existing, "keep");
    expect(build().status).not.toBe(0);
    expect(await readFile(existing, "utf8")).toBe("keep");
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});

test("preview serves assets only at their published paths", async ({ request }) => {
  expect((await request.get(new URL("/styles.css", baseURL).href)).status()).toBe(404);
  expect((await request.get(new URL("missing.js", baseURL).href)).status()).toBe(404);
  expect((await request.get(new URL("styles.css", baseURL).href)).status()).toBe(200);
});

test("hourly selection follows the half-hour cost boundaries and ordinary days keep 24 hours", async ({ browser }) => {
  const context = await browser.newContext({ timezoneId: "Australia/Lord_Howe" });
  try {
    const page = await context.newPage();
    await page.clock.setFixedTime(new Date("2026-11-01T00:00:00Z"));
    await page.goto(`${baseURL}?lang=en&scenario=promo`, { waitUntil: "networkidle" });
    await page.locator("#usageTrendPanel").getByRole("tab", { name: "Hourly" }).click();
    await page.evaluate(() => {
      window.costWindows = [];
      const original = window.fetch;
      window.fetch = (...args) => {
        const url = new URL(args[0], location.href);
        if (url.pathname.endsWith("/cost-estimate")) window.costWindows.push([url.searchParams.get("since"), url.searchParams.get("until")]);
        return original(...args);
      };
    });
    for (const [date, count, start, end] of [
      ["2026-10-04", 24, "2026-10-03T15:30:00.000Z", "2026-10-03T16:00:00.000Z"],
      ["2026-04-05", 25, "2026-04-04T15:00:00.000Z", "2026-04-04T15:30:00.000Z"]
    ]) {
      await page.locator("#hourlyDatePicker").fill(date);
      await expect(page.locator("#hourlyCaption")).toContainText(`${count} completed intervals`);
      await expect(page.locator("[data-hour-point]")).toHaveCount(count);
      await page.locator('[data-hour-point="2"]').click();
      await expect(page.locator("#hourlyWindowLabel")).toContainText("GMT+");
      await expect.poll(() => page.evaluate(() => window.costWindows)).toContainEqual([start, end]);
    }
    await page.locator("#hourlyDatePicker").fill("2026-04-06");
    await expect(page.locator("#hourlyCaption")).toContainText("24 complete hours");
    await expect(page.locator("[data-hour-point]")).toHaveCount(24);
  } finally {
    await context.close();
  }
});
