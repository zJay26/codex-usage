import { test, expect } from "@playwright/test";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

let processHandle;
let stateDir;
let codexHomeDir;
let testBinaryDir;
let baseURL;
let dashboardURL;
let hourlyFixtureDay;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

async function buildTestBinary() {
  testBinaryDir = await mkdtemp(path.join(tmpdir(), "codex-usage-e2e-bin-"));
  const binary = path.join(testBinaryDir, process.platform === "win32" ? "codex-usage.exe" : "codex-usage");
  const build = spawn(process.env.GO_BINARY || "go", ["build", "-trimpath", "-o", binary, "./cmd/codex-usage"], {
    cwd: repoRoot,
    stdio: "inherit",
    windowsHide: true
  });
  await new Promise((resolve, reject) => {
    build.once("error", reject);
    build.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`go build failed (code=${code}, signal=${signal || "none"})`));
    });
  });
  return binary;
}

test.beforeAll(async () => {
  test.setTimeout(180_000);
  const binary = process.env.CODEX_USAGE_BIN || await buildTestBinary();
  stateDir = await mkdtemp(path.join(tmpdir(), "codex-usage-e2e-"));
  const port = await findFreePort();
  codexHomeDir = await mkdtemp(path.join(tmpdir(), "codex-usage-codex-home-"));
  const codexHome = codexHomeDir;
  const now = new Date();
  const completedDay = new Date(now);
  completedDay.setUTCDate(now.getUTCDate() - 1);
  completedDay.setUTCHours(22, 30, 0, 0);
  const previousHourTimestamp = completedDay.toISOString();
  hourlyFixtureDay = previousHourTimestamp.slice(0, 10);
  const sessionDir = path.join(codexHome, "sessions", String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0"));
  await mkdir(sessionDir, { recursive: true });
  const timestamp = now.toISOString();
  const fixture = [
    { timestamp: previousHourTimestamp, type: "session_meta", payload: { id: "e2e-session", cwd: "C:\\work\\codex-usage-e2e", originator: "codex_desktop" } },
    { timestamp: previousHourTimestamp, type: "turn_context", payload: { turn_id: "turn-1", cwd: "C:\\work\\codex-usage-e2e", model: "gpt-5.4" } },
    { timestamp: previousHourTimestamp, type: "event_msg", payload: { type: "token_count", info: {
      total_token_usage: { input_tokens: 48, cached_input_tokens: 12, cache_write_input_tokens: 0, output_tokens: 12, reasoning_output_tokens: 3, total_tokens: 60 },
      last_token_usage: { input_tokens: 48, cached_input_tokens: 12, cache_write_input_tokens: 0, output_tokens: 12, reasoning_output_tokens: 3, total_tokens: 60 }
    } } },
    { timestamp, type: "event_msg", payload: { type: "token_count", info: {
      total_token_usage: { input_tokens: 80, cached_input_tokens: 20, cache_write_input_tokens: 0, output_tokens: 20, reasoning_output_tokens: 5, total_tokens: 100 },
      last_token_usage: { input_tokens: 32, cached_input_tokens: 8, cache_write_input_tokens: 0, output_tokens: 8, reasoning_output_tokens: 2, total_tokens: 40 }
    } } }
  ];
  fixture.push(
    { timestamp, type: "turn_context", payload: { turn_id: "turn-fast", model: "gpt-5.4", service_tier: "priority" } },
    { timestamp, type: "event_msg", payload: { type: "token_count", info: {
      total_token_usage: { input_tokens: 40, cached_input_tokens: 0, output_tokens: 20, total_tokens: 60 },
      last_token_usage: { input_tokens: 40, cached_input_tokens: 0, output_tokens: 20, total_tokens: 60 }
    } } }
  );
  await writeFile(path.join(sessionDir, "rollout-e2e.jsonl"), `${fixture.map((item) => JSON.stringify(item)).join("\n")}\n`);
  await writeFile(path.join(stateDir, "config.json"), JSON.stringify({
    listen_address: "127.0.0.1",
    port,
    scan_interval_seconds: 600
  }));
  baseURL = `http://127.0.0.1:${port}`;
  await writeFile(path.join(stateDir, ".codex-usage-updates.json"), JSON.stringify({ auto_check: false }));
  dashboardURL = `${baseURL}/?lang=zh-CN`;
  processHandle = spawn(path.resolve(binary), ["serve"], {
    env: {
      ...process.env,
      CODEX_USAGE_HOME: stateDir,
      CODEX_USAGE_TIMEZONE: "UTC",
      CODEX_HOME: codexHome
    },
    stdio: "ignore",
    windowsHide: true
  });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseURL}/healthz`);
      if (response.ok) {
        const summary = await fetch(`${baseURL}/api/v1/summary?since=7d`);
        if (summary.ok && (await summary.json()).grand_total >= 100) return;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("codex-usage test server did not become ready");
});

test.afterAll(async () => {
  if (processHandle && processHandle.exitCode === null && processHandle.signalCode === null) {
    const exited = once(processHandle, "exit");
    processHandle.kill();
    await Promise.race([
      exited,
      delay(5_000).then(() => { throw new Error("codex-usage test server did not exit in time"); })
    ]);
  }
  if (stateDir) await rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (codexHomeDir) await rm(codexHomeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (testBinaryDir) await rm(testBinaryDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("updates require a choice, support later and disabling checks, and show recovery", async ({ page }, testInfo) => {
  let update = { current_version: "2.5.0", latest_version: "2.6.0", available: true, can_install: true, auto_check: true, phase: "idle", release_url: "https://github.com/zJay26/codex-usage/releases/tag/v2.6.0" };
  const installs = [];
  await page.route("**/api/v1/updates**", async (route) => {
    const request = route.request();
    if (request.url().endsWith("/preferences")) update.auto_check = request.postDataJSON().auto_check;
    if (request.url().endsWith("/install")) { installs.push(request.postDataJSON()); update.phase = "downloading"; }
    await route.fulfill({ json: update });
  });
  await page.goto(dashboardURL);
  await expect(page.locator("#updateBanner")).toBeVisible();
  expect(installs).toEqual([]);
  await page.locator("#dismissUpdate").click();
  await page.reload();
  await expect(page.locator("#updateBanner")).toBeHidden();
  await page.locator("#updateButton").click();
  await expect(page.locator("#installUpdate")).toBeEnabled();
  await page.locator("#autoCheckUpdates").uncheck();
  await expect(page.locator("#autoCheckUpdates")).not.toBeChecked();
  await expect(page.locator("#checkUpdates")).toBeEnabled();
  await page.locator("#checkUpdates").click();
  await expect(page.locator("#installUpdate")).toBeEnabled();
  expect(installs).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath("updates-desktop.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await expect(page.locator("#updateDialog")).toHaveCSS("color", "rgb(241, 244, 240)");
  await page.screenshot({ path: testInfo.outputPath("updates-mobile-dark.png") });
  expect(await page.locator("#updateDialog .dialog-frame").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.locator("#installUpdate").click();
  await expect(page.locator("#updateStatus")).toContainText("正在下载");
  expect(installs).toEqual([{ version: "2.6.0", confirm: true }]);
  await expect(page.locator("#installUpdate")).toBeDisabled();
  update = { ...update, phase: "rolled_back", error: "Simulated startup failure" };
  await expect(page.locator("#updateStatus")).toContainText("已恢复", { timeout: 10000 });
  await expect(page.locator("#updateError")).toContainText("Simulated startup failure");
  await expect(page.locator("#installUpdate")).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(page.locator("#updateDialog")).toBeHidden();
  await page.goto(`${baseURL}/?lang=en`);
  await page.locator("#updateButton").click();
  await expect(page.locator("#updateTitle")).toHaveText("Software updates");
  await expect(page.locator("#autoCheckUpdates")).not.toBeChecked();
  expect(installs).toHaveLength(1);
});

test("update download directory saves, survives refresh, resets and opens only the saved path", async ({ page, context }, testInfo) => {
  const defaultDir = "C:\\Users\\Demo\\Downloads\\codex-usage";
  const chosenDir = "D:\\Downloads\\软件更新\\Codex Usage";
  const update = { current_version: "2.6.1", latest_version: "2.7.0", available: true, can_install: true, auto_check: false, phase: "idle", download_dir: defaultDir, custom_download_dir: "", default_download_dir: defaultDir, can_open_download_dir: true, release_url: "https://github.com/zJay26/codex-usage/releases/tag/v2.7.0" };
  const opened = [];
  const installs = [];
  await page.route("**/api/v1/updates**", async (route) => {
    const request = route.request();
    if (request.url().endsWith("/preferences")) {
      const body = request.postDataJSON();
      if (Object.hasOwn(body,"auto_check")) update.auto_check = body.auto_check;
      if (Object.hasOwn(body,"download_dir")) { update.custom_download_dir = body.download_dir.trim(); update.download_dir = update.custom_download_dir || defaultDir; }
    }
    if (request.url().endsWith("/open-directory")) opened.push(update.download_dir);
    if (request.url().endsWith("/install")) { installs.push(request.postDataJSON()); update.phase="downloading"; }
    await route.fulfill({json:update});
  });
  await page.goto(dashboardURL);
  await page.locator("#updateButton").click();
  await expect(page.locator("#updateDownloadDir")).toHaveValue(defaultDir);
  await page.locator("#updateDownloadDir").fill(chosenDir);
  await expect(page.locator("#installUpdate")).toBeDisabled();
  await expect(page.locator("#openUpdateDirectory")).toBeDisabled();
  const refresh = page.waitForResponse((res) => res.url().endsWith("/api/v1/updates"));
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await refresh;
  await expect(page.locator("#updateDownloadDir")).toHaveValue(chosenDir);
  await page.locator("#updateDownloadDir").press("Enter");
  await expect(page.locator("#saveUpdateDirectory")).toBeDisabled();
  await expect(page.locator("#installUpdate")).toBeEnabled();
  await expect(page.locator("#autoCheckUpdates")).not.toBeChecked();
  await page.locator("#openUpdateDirectory").click();
  await expect.poll(() => opened.length).toBe(1);
  expect(opened).toEqual([chosenDir]);
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {origin:baseURL});
  await page.locator("#copyUpdateDirectory").click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(chosenDir);
  await page.reload();
  await page.locator("#updateButton").click();
  await expect(page.locator("#updateDownloadDir")).toHaveValue(chosenDir);
  await expect(page.locator("#updateDialog")).toHaveCSS("opacity","1");
  await page.screenshot({path:testInfo.outputPath("download-directory-desktop.png"), animations:"disabled"});
  await page.setViewportSize({width:390,height:844});
  await page.evaluate(() => document.documentElement.dataset.theme="dark");
  await expect(page.locator("#updateDialog")).toHaveCSS("color","rgb(241, 244, 240)");
  await page.screenshot({path:testInfo.outputPath("download-directory-mobile.png"), animations:"disabled"});
  expect(await page.locator("#updateDialog .dialog-frame").evaluate((el) => el.scrollWidth<=el.clientWidth)).toBe(true);
  await page.locator("#resetUpdateDirectory").click();
  await expect(page.locator("#updateDownloadDir")).toHaveValue(defaultDir);
  await page.locator("#installUpdate").click();
  await expect(page.locator("#updateDownloadDir")).toBeDisabled();
  await expect(page.locator("#resetUpdateDirectory")).toBeDisabled();
  expect(installs).toEqual([{version:"2.7.0",confirm:true}]);
});

test("preview updates preserve opt-out and never enable installation", async ({ page, request }) => {
  await page.goto(dashboardURL);
  await page.locator("#updateButton").click();
  await expect(page.locator("#autoCheckUpdates")).not.toBeChecked();
  await expect(page.locator("#installUpdate")).toBeDisabled();
  await expect(page.locator("#updatePortable")).toBeVisible();
  const rejected = await request.post(`${baseURL}/api/v1/updates/install`, { data: { version: "2.6.0" } });
  expect(rejected.status()).toBe(400);
});

test("overview is calm, local-only, and exposes honest cost coverage", async ({ page }) => {
  const consoleErrors = [];
  const externalRequests = [];
  page.on("console", (message) => { if (message.type() === "error") consoleErrors.push(message.text()); });
  page.on("pageerror", (error) => consoleErrors.push(error.message));
  page.on("request", (request) => {
    if (new URL(request.url()).origin !== baseURL) externalRequests.push(request.url());
  });
  await page.goto(dashboardURL, { waitUntil: "networkidle" });

  await expect(page.getByRole("heading", { name: "本机用量概览" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "概览" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByText("过去 7 个本地自然日")).toBeVisible();
  const trend = page.locator("#usageTrendPanel");
  await expect(trend.getByRole("heading", { name: "每日Token用量" })).toBeVisible();
  await expect(trend.getByRole("tab", { name: "每日" })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#trendHourlyPane")).toBeHidden();
  await expect(page.locator("#trendDailyPane")).toBeVisible();
  await trend.getByRole("tab", { name: "每小时" }).click();
  await expect(trend.getByRole("heading", { name: "每小时Token用量" })).toBeVisible();
  await expect(trend.getByRole("tab", { name: "每小时" })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#view-overview").getByText("API 等价成本", { exact: true })).toBeVisible();
  await expect(page.locator("#machineId")).not.toHaveText("—");
  await expect(page.locator("#overviewCoverage")).toContainText("已定价 100.0% Token");
  const styleIntegrity = await page.evaluate(() => ({
    bodyFontSize: getComputedStyle(document.body).fontSize,
    supportingFontSize: getComputedStyle(document.querySelector(".eyebrow")).fontSize,
    skipTop: getComputedStyle(document.querySelector(".skip-link")).top,
    topbarPosition: getComputedStyle(document.querySelector(".topbar")).position,
    heroDisplay: getComputedStyle(document.querySelector(".hero-metrics")).display
  }));
  expect(styleIntegrity).toEqual({ bodyFontSize: "15px", supportingFontSize: "11px", skipTop: "-60px", topbarPosition: "sticky", heroDisplay: "grid" });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1440);
  expect(externalRequests).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("view switching exposes the target panel immediately", async ({ page }) => {
  await page.goto(dashboardURL, { waitUntil: "networkidle" });
  const elapsed = await page.evaluate(async () => {
    const panel = document.querySelector("#view-daily");
    const start = performance.now();
    document.querySelector('[data-view="daily"]').click();
    if (!panel.hidden) return performance.now() - start;
    await new Promise((resolve) => {
      const observer = new MutationObserver(() => {
        if (panel.hidden) return;
        observer.disconnect();
        resolve();
      });
      observer.observe(panel, { attributes: true, attributeFilter: ["hidden"] });
    });
    return performance.now() - start;
  });
  expect(elapsed).toBeLessThan(100);
  await expect(page.locator("#view-daily")).toBeVisible();
});

test("details renders breakdown before delayed sessions and dimension changes stay local", async ({ page }) => {
  let sessionRequests = 0;
  let estimateRequests = 0;
  await page.route("**/api/v1/sessions?**", async (route) => {
    sessionRequests++;
    expect(new URL(route.request().url()).searchParams.get("include_estimate")).toBe("0");
    await delay(1200);
    await route.continue();
  });
  await page.route("**/api/v1/session-estimates?**", async (route) => {
    estimateRequests++;
    await delay(1200);
    await route.continue();
  });
  await page.goto(dashboardURL, { waitUntil: "networkidle" });

  const started = Date.now();
  await page.getByRole("tab", { name: "明细" }).click();
  await expect(page.locator("#detailBreakdown .breakdown-row").first()).toBeVisible({ timeout: 1000 });
  expect(Date.now() - started).toBeLessThan(1100);
  await expect(page.locator("#sessionRows")).toContainText("正在加载本机 Session");
  await expect(page.locator("#sessionRows .session-row").first()).toBeVisible({ timeout: 3000 });
  await expect(page.locator("#sessionRows .session-cost").first()).toHaveClass(/pending/);
  await expect(page.locator("#sessionRows .session-cost").first()).not.toHaveClass(/pending/, { timeout: 3000 });
  expect(estimateRequests).toBe(1);

  const requestsBeforeDimensionChange = sessionRequests;
  const sourceBreakdown = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/api/v1/breakdown" && url.searchParams.get("dimension") === "source";
  });
  await page.getByRole("tab", { name: "来源" }).click();
  await sourceBreakdown;
  await expect(page.locator("#breakdownTitle")).toHaveText("按来源");
  await page.waitForTimeout(100);
  expect(sessionRequests).toBe(requestsBeforeDimensionChange);
});

test("details supports today and an arbitrary local date from both date controls", async ({ page }) => {
  await page.goto(dashboardURL, { waitUntil: "networkidle" });
  await page.getByRole("tab", { name: "明细" }).click();

  // The fixture ledger uses UTC, which can be a different calendar day from
  // the browser running Playwright.
  const dates = await page.evaluate(() => {
    const key = date => date.toISOString().slice(0, 10);
    const today = new Date();
    const tomorrow = new Date(today);
    const selected = new Date(today);
    tomorrow.setUTCDate(today.getUTCDate() + 1);
    selected.setUTCDate(today.getUTCDate() - 10);
    return { today: key(today), tomorrow: key(tomorrow), selected: key(selected) };
  });

  const todayResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/api/v1/breakdown" && url.searchParams.get("since") === dates.today && url.searchParams.get("until") === dates.tomorrow;
  });
  await page.locator('[data-detail-range="today"]').click();
  await todayResponse;
  await expect(page.locator('[data-detail-range="today"]')).toHaveAttribute("aria-pressed", "true");

  const pickerResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/api/v1/breakdown" && url.searchParams.get("date") === dates.selected;
  });
  await page.locator("#detailDatePicker").fill(dates.selected);
  await page.locator("#detailDatePicker").dispatchEvent("change");
  const picked = new URL((await pickerResponse).url());
  expect(picked.searchParams.has("since")).toBeFalsy();
  expect(picked.searchParams.has("until")).toBeFalsy();
  await expect(page.locator("#detailDatePicker")).toHaveValue(dates.selected);
  await expect(page.locator("[data-detail-range][aria-pressed=true]")).toHaveCount(0);
  await expect(page.locator(".filter-chip")).toContainText("日期 ·");

  await page.locator("#filterButton").click();
  await expect(page.locator("#filterDate")).toHaveValue(dates.selected);
  const filterResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/api/v1/breakdown" && url.searchParams.get("date") === dates.today;
  });
  await page.locator("#filterDate").fill(dates.today);
  await page.locator("#applyFilters").click();
  await filterResponse;
  await expect(page.locator("#detailDatePicker")).toHaveValue(dates.today);

  const presetResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/api/v1/breakdown" && url.searchParams.get("date") === null && url.searchParams.get("since") !== null;
  });
  await page.locator('[data-detail-range="7d"]').click();
  await presetResponse;
  await expect(page.locator('[data-detail-range="7d"]')).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#detailDatePicker")).toHaveValue("");
  await expect(page.locator(".filter-chip")).toHaveCount(0);
});

test("filter dimensions load lazily once instead of running startup breakdowns", async ({ page }) => {
  const dimensionRequests = [];
  const startupBreakdowns = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/v1/dimensions") dimensionRequests.push(request.url());
    if (url.pathname === "/api/v1/breakdown") startupBreakdowns.push(request.url());
  });
  await page.goto(dashboardURL, { waitUntil: "networkidle" });
  expect(dimensionRequests).toHaveLength(0);
  expect(startupBreakdowns).toHaveLength(0);

  await page.locator("#filterButton").click();
  await expect.poll(() => dimensionRequests.length).toBe(1);
  await expect(page.locator("#filterModel option")).toHaveCount(2);
  await page.locator("#filterSheet [data-close]").click();
  await page.locator("#filterButton").click();
  await page.waitForTimeout(100);
  expect(dimensionRequests).toHaveLength(1);
});

test("display settings improve the default scale and persist font, density, theme, and motion", async ({ page }) => {
  await page.goto(dashboardURL, { waitUntil: "networkidle" });

  await expect(page.locator("html")).toHaveAttribute("data-font-size", "comfortable");
  await expect(page.locator("html")).toHaveAttribute("data-density", "balanced");
  await page.locator("#settingsButton").click();
  await expect(page.getByRole("heading", { name: "显示设置" })).toBeVisible();
  await expect(page.locator('input[name="fontSize"][value="comfortable"]')).toBeChecked();
  await expect(page.locator('input[name="density"][value="balanced"]')).toBeChecked();

  await page.locator('input[name="fontSize"][value="large"]').check({ force: true });
  await page.locator('input[name="density"][value="compact"]').check({ force: true });
  await page.locator('input[name="theme"][value="dark"]').check({ force: true });
  await page.locator('input[name="motion"][value="reduce"]').check({ force: true });
  await expect(page.locator("html")).toHaveAttribute("data-font-size", "large");
  await expect(page.locator("html")).toHaveAttribute("data-density", "compact");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator("html")).toHaveAttribute("data-motion", "reduce");
  expect(await page.evaluate(() => getComputedStyle(document.body).fontSize)).toBe("16.875px");
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("codex-usage-display-preferences")))).toEqual({
    fontSize: "large",
    density: "compact",
    theme: "dark",
    motion: "reduce"
  });

  await page.locator("#settingsDialog [data-close]").first().click();
  await page.reload({ waitUntil: "networkidle" });
  await expect(page.locator("html")).toHaveAttribute("data-font-size", "large");
  await expect(page.locator("html")).toHaveAttribute("data-density", "compact");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator("html")).toHaveAttribute("data-motion", "reduce");

  await page.locator("#settingsButton").click();
  await page.locator("#resetSettings").click();
  await expect(page.locator("html")).toHaveAttribute("data-font-size", "comfortable");
  await expect(page.locator("html")).toHaveAttribute("data-density", "balanced");
  expect(await page.evaluate(() => ({
    theme: document.documentElement.getAttribute("data-theme"),
    motion: document.documentElement.getAttribute("data-motion"),
    saved: localStorage.getItem("codex-usage-display-preferences")
  }))).toEqual({ theme: null, motion: null, saved: null });
});

test("navigation, month drill-down, filter chips, pricing, and scan feedback work", async ({ page }) => {
  await page.goto(dashboardURL, { waitUntil: "networkidle" });

  const dailyTab = page.locator(".primary-nav").getByRole("tab", { name: "每日" });
  await dailyTab.focus();
  await dailyTab.press("Enter");
  await expect(page.getByRole("heading", { name: "每日用量" })).toBeVisible();
  const initialMonth = await page.locator("#monthLabel").textContent();
  await page.locator("#previousMonth").click();
  await expect(page.locator("#monthLabel")).not.toHaveText(initialMonth);
  await expect(page.locator("[data-calendar-date]").first()).toBeVisible();

  const directDate = "2025-04-17";
  await page.locator("#dailyDatePicker").fill(directDate);
  await page.locator("#dailyDatePicker").dispatchEvent("change");
  await expect(page.locator("#dailyDatePicker")).toHaveValue(directDate);
  await expect(page.locator("#dailyDateYear")).toContainText("2025");
  await expect(page.locator("#dailyDateLabel")).toContainText("4月17日");
  await expect(page.locator(`[data-calendar-date="${directDate}"]`)).toHaveClass(/selected/);
  await expect(page.locator("#selectedDateTitle")).toContainText("4月17日");
  await expect(page.locator("#dayCacheHitRate")).toHaveText("—");

  await page.getByRole("tab", { name: "明细" }).click();
  await expect(page.getByRole("heading", { name: "明细与归属" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Session 明细" })).toBeVisible();
  await expect(page.getByText("等价 API 价格", { exact: true })).toBeVisible();
  await expect(page.locator(".session-cost").first()).not.toHaveClass(/pending/);
  await expect(page.locator(".session-cost strong").first()).toHaveText(/^\$/);

  const modelDrill = page.locator('[data-drill-value="gpt-5.4"]');
  await modelDrill.click();
  await expect(page.locator('[data-drill-value="gpt-5.4"]')).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".filter-chip")).toContainText("模型 · gpt-5.4");
  await page.locator('[data-drill-value="gpt-5.4"]').click();
  await expect(page.locator(".filter-chip")).toHaveCount(0);

  await page.locator("#sessionSearch").fill("codex-usage-e2e");
  await expect(page.locator(".session-row")).toHaveCount(1);
  await page.locator("#sessionSearch").fill("no-such-session");
  await expect(page.getByText("没有匹配的 Session")).toBeVisible();
  await page.locator("#exportButton").click();
  for (const [selector, format] of [["#exportJson", "json"], ["#exportCsv", "csv"]]) {
    const href = new URL(await page.locator(selector).getAttribute("href"), baseURL);
    expect(href.searchParams.get("q")).toBe("no-such-session");
    expect(href.searchParams.get("format")).toBe(format);
    const response = await page.request.get(href.href);
    if (format === "json") expect(await response.json()).toEqual([]);
    else expect((await response.text()).trim().split("\n")).toHaveLength(1);
  }
  await page.locator("#exportDialog [data-close]").first().click();
  await page.locator("#sessionSearchClear").click();
  await expect(page.locator(".session-row")).toHaveCount(1);

  await page.locator(".session-filter").click();
  await expect(page.locator(".filter-chip")).toContainText("Session · e2e-session");
  await page.locator("#filterButton").click();
  await page.locator("#applyFilters").click();
  await expect(page.locator(".filter-chip")).toContainText("Session · e2e-session");
  await expect(page.locator(".session-filter")).toHaveText("取消");
  await page.locator(".session-filter").click();
  await expect(page.locator(".filter-chip")).toHaveCount(0);

  await page.getByRole("tab", { name: "项目" }).click();
  await expect(page.getByRole("heading", { name: "按项目" })).toBeVisible();

  await page.locator("#filterButton").click();
  await expect(page.locator("#filterSheet")).toBeVisible();
  await page.locator("#filterAgent").selectOption("main");
  await page.locator("#applyFilters").click();
  await expect(page.locator(".filter-chip")).toContainText("Agent · main");
  await page.locator("[data-remove-filter=agent_type]").click();
  await expect(page.locator(".filter-chip")).toHaveCount(0);

  await page.getByRole("tab", { name: "概览" }).click();
  await page.locator("#pricingButton").click();
  await page.locator("#newOverrideModel").fill("e2e-internal-model");
  await page.locator("#addOverride").click();
  const card = page.locator('[data-pricing-model="e2e-internal-model"]');
  await card.locator("[data-rate-mode]").selectOption("custom");
  await card.locator('[data-rate="input_usd_per_million"]').fill("1.00");
  await card.locator('[data-rate="cached_input_usd_per_million"]').fill("0.10");
  await card.locator('[data-rate="cache_write_input_usd_per_million"]').fill("1.25");
  await card.locator('[data-rate="output_usd_per_million"]').fill("6.00");
  await page.locator("#savePricing").click();
  await expect(page.getByText("本机定价已保存，费用已重新估算")).toBeVisible();
  await expect.poll(async () => {
    const response = await page.request.get(`${baseURL}/api/v1/pricing`);
    return (await response.json()).overrides["e2e-internal-model"]?.output_usd_per_million;
  }).toBe("6.00");

  await page.locator("#scanButton").click();
  await expect(page.getByText(/扫描完成：新增/)).toBeVisible();
});

test("revisiting a range or view reuses the current data revision", async ({ page }) => {
  const dataRequests = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (["/api/v1/cost-estimate", "/api/v1/breakdown", "/api/v1/sessions"].includes(url.pathname)) {
      dataRequests.push(`${url.pathname}?${url.searchParams.toString()}`);
    }
  });
  await page.goto(dashboardURL, { waitUntil: "networkidle" });

  await page.locator('[data-overview-range="all"]').click();
  await expect(page.locator("#overviewCost")).not.toHaveClass(/loading/);
  const allCostKey = "/api/v1/cost-estimate?bucket=day&cost_basis=codex_fast_weighted";
  const firstAllCount = dataRequests.filter((item) => item === allCostKey).length;
  expect(firstAllCount).toBe(1);

  await page.locator('[data-overview-range="30d"]').click();
  await expect(page.locator("#overviewCost")).not.toHaveClass(/loading/);
  await page.locator('[data-overview-range="all"]').click();
  await expect(page.locator("#overviewCost")).not.toHaveClass(/loading/);
  await page.waitForTimeout(100);
  expect(dataRequests.filter((item) => item === allCostKey).length).toBe(firstAllCount);

  await page.locator(".primary-nav").getByRole("tab", { name: "每日" }).click();
  await expect(page.getByRole("heading", { name: "每日用量" })).toBeVisible();
  const monthCostKey = dataRequests.find((item) => item.startsWith("/api/v1/cost-estimate?since=") && item.includes("&bucket=day"));
  expect(monthCostKey).toBeTruthy();
  const firstMonthCount = dataRequests.filter((item) => item === monthCostKey).length;
  await page.getByRole("tab", { name: "明细" }).click();
  await expect(page.getByRole("heading", { name: "明细与归属" })).toBeVisible();
  await page.locator(".primary-nav").getByRole("tab", { name: "每日" }).click();
  await expect(page.getByRole("heading", { name: "每日用量" })).toBeVisible();
  await page.waitForTimeout(100);
  expect(dataRequests.filter((item) => item === monthCostKey).length).toBe(firstMonthCount);
});

test("historical rebuild requires explicit dashboard approval", async ({ page }) => {
  const requests = [];
  await page.route("**/api/v1/rescan", async (route) => {
    const payload = route.request().postDataJSON();
    requests.push(payload);
    if (!payload.rebuild) {
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          error: "现有统计已保留，需要用户确认后才能重建",
          rebuild_required: true,
          kind: "rollout_truncated",
          detail: "文件从 1024 缩短到 512"
        })
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ homes: 1, files: 1, events_inserted: 1, duplicates: 0, warnings: 0 })
    });
  });
  await page.goto(dashboardURL);

  await page.locator("#scanButton").click();
  await expect(page.locator("#rebuildDialog")).toBeVisible();
  await expect(page.locator("#rebuildDetail")).toHaveText("文件从 1024 缩短到 512");
  await page.getByRole("button", { name: "保留现有统计" }).click();
  await expect(page.locator("#rebuildDialog")).toBeHidden();
  expect(requests).toEqual([{ rebuild: false }]);

  await page.locator("#scanButton").click();
  await page.locator("#confirmRebuild").click();
  await expect(page.getByText(/扫描完成：新增/)).toBeVisible();
  expect(requests).toEqual([{ rebuild: false }, { rebuild: false }, { rebuild: true }]);
});

test("mobile, tablet, themes, and reduced motion avoid page overflow", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(dashboardURL, { waitUntil: "networkidle" });
  await page.locator("#usageTrendPanel").getByRole("tab", { name: "每小时" }).click();
  await page.locator("#hourlyDatePicker").fill(hourlyFixtureDay);
  await expect(page.locator("#hourlyPoints .hour-point")).toHaveCount(24);
  await expect(page.locator("#hourlyLedger")).toContainText("缓存命中率");
  expect(await page.locator("#hourlyLedger small, #hourlyLedger strong").evaluateAll(
    nodes => nodes.every(node => node.scrollWidth <= node.clientWidth)
  )).toBe(true);
  await expect.poll(() => page.locator(".hourly-chart-scroll").evaluate((node) => node.scrollLeft)).toBeGreaterThan(0);
  await page.getByRole("tab", { name: "明细" }).click();
  await expect(page.getByRole("heading", { name: "Session 明细" })).toBeVisible();
  await expect(page.locator("#sessionRows .session-row").first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await expect(page.locator("#exportButton")).toBeVisible();
  await expect(page.locator("#settingsButton")).toBeVisible();
  await page.locator("#settingsButton").click();
  await expect(page.locator(".settings-group")).toHaveCount(5);
  expect(await page.locator("#settingsDialog .dialog-frame").evaluate((dialog) => dialog.scrollWidth <= dialog.clientWidth)).toBe(true);
  await page.locator("#settingsDialog [data-close]").first().click();
  await expect(page.locator("#settingsDialog")).toBeHidden();

  await page.setViewportSize({ width: 1024, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1024);
  await page.getByRole("tab", { name: "概览" }).click();
  await page.locator("#themeButton").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", /light|dark/);

  await page.emulateMedia({ reducedMotion: "reduce" });
  const duration = await page.locator(".pressable").first().evaluate((node) => parseFloat(getComputedStyle(node).transitionDuration));
  expect(duration).toBeLessThanOrEqual(.001);
});

test("mutation endpoints require the same loopback origin", async ({ request }) => {
  for (const [method, endpoint, data] of [
    ["post", "/api/v1/rescan", {}],
    ["put", "/api/v1/pricing/overrides", { overrides: {} }]
  ]) {
    const response = await request[method](`${baseURL}${endpoint}`, {
      headers: { Origin: "https://example.invalid" },
      data
    });
    expect(response.status()).toBe(403);
  }
  const otherLoopbackPort = await request.post(`${baseURL}/api/v1/rescan`, {
    headers: { Origin: `${baseURL.slice(0, baseURL.lastIndexOf(":"))}:49999` },
    data: {}
  });
  expect(otherLoopbackPort.status()).toBe(403);
  const crossSiteWithoutOrigin = await request.post(`${baseURL}/api/v1/rescan`, {
    headers: { "Sec-Fetch-Site": "cross-site" },
    data: {}
  });
  expect(crossSiteWithoutOrigin.status()).toBe(403);
});

test("localization catalogs, precedence, persistence, dates, numbers, and ARIA stay aligned", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("codex-usage-locale", "zh-CN"));
  await page.goto(`${baseURL}/?lang=en`, { waitUntil: "networkidle" });

  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.getByRole("heading", { name: "Per-machine usage overview" })).toBeVisible();
  await expect(page.locator("#machinePill")).toHaveAttribute("aria-label", /Current machine:/);
  await expect(page.locator("#overviewSubtitle")).toHaveText("Past 7 local calendar days");
  await expect(page.locator("#overviewTokenBreakdown")).toContainText("Cache hit rate");
  await expect(page.locator("#overviewCacheHitRate")).toHaveAttribute("title", /Cached input ÷ total input/);
  await expect(page.locator("#overviewTotal")).toContainText(/\d/);
  await expect(page.locator("#exportButton")).toHaveAttribute("aria-controls", "exportDialog");
  await expect(page.locator("#pricingButton")).toHaveAttribute("aria-controls", "pricingDialog");
  await expect(page.locator("#warningButton")).toHaveAttribute("aria-controls", "warningsDialog");
  const catalogs = await page.evaluate(() => {
    const values = window.CodexUsageI18n.catalogs;
    const zh = Object.keys(values["zh-CN"]).sort();
    const en = Object.keys(values.en).sort();
    return { equal: JSON.stringify(zh) === JSON.stringify(en), count: zh.length };
  });
  expect(catalogs.equal).toBe(true);
  expect(catalogs.count).toBeGreaterThan(150);
  for (const leaked of ["本机用量概览", "当前筛选", "定价设置", "数据来源与归属"]) {
    await expect(page.getByText(leaked, { exact: true })).toHaveCount(0);
  }

  await page.locator(".primary-nav").getByRole("tab", { name: "Daily" }).click();
  await expect(page.locator("#monthLabel")).toContainText(/[A-Za-z]/);
  await expect(page.locator("#dayLedger")).toContainText("Cache hit rate");
  await page.locator("#localeButton").click();
  await expect(page.locator("#dayLedger")).toContainText("缓存命中率");
  await expect(page.locator("#dayCacheHitRate")).toHaveAttribute("title", /缓存读取量 ÷ 输入总量/);
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
  await expect(page.getByRole("heading", { name: "每日用量" })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("codex-usage-locale"))).toBe("zh-CN");
  expect(new URL(page.url()).searchParams.get("lang")).toBe("zh-CN");
});


test("Fast tokens, mode filters, weighted costs and responsive presentation agree", async ({page}, testInfo) => {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({width:1440,height:1100});
  await page.goto(dashboardURL, {waitUntil:"networkidle"});
  await expect(page.locator("#overviewTotal")).toHaveText("160");
  await expect(page.locator("#overviewCacheHitRate")).toHaveText("16.67%");
  await expect(page.locator("#overviewCacheHitRate")).toHaveAttribute("title", /20 ÷ 120/);
  await expect(page.locator("#overviewTokenModes")).toHaveText(/100.*Fast 60/);
  await expect(page.locator("#overviewTokenModes .mode-unknown")).toContainText("未确认 100");
  await expect(page.locator("#modeCoverageLabel")).toContainText("37.5%");
  await expect(page.locator("#overviewCostNote")).toContainText("2026");
  const report = await (await page.request.get(`${baseURL}/api/v1/cost-estimate?cost_basis=codex_fast_weighted`)).json();
  expect(Number(report.summary.fast_mode_usd)).toBeCloseTo(.0008,9);
  expect(Number(report.summary.regular_mode_usd)).toBeCloseTo(.000455,9);
  expect(report.modes.regular.total+report.modes.fast.total).toBe(160);
  await page.screenshot({path:testInfo.outputPath("fast-desktop.png"),fullPage:true});
  await page.evaluate(() => document.documentElement.dataset.theme="dark");
  await page.screenshot({path:testInfo.outputPath("fast-dark.png"),fullPage:true});
  await page.setViewportSize({width:390,height:844});
  await page.screenshot({path:testInfo.outputPath("fast-mobile.png"),fullPage:true});
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.setViewportSize({width:1440,height:1100});
  await page.locator('.primary-nav [data-view="details"]').click();
  await expect(page.locator("#sessionRows .mode-fast").first()).toContainText("60");
  await expect(page.locator("#sessionRows .session-token > strong").first()).toHaveText("160");
  await expect(page.locator("#detailBreakdown .breakdown-value").first()).toHaveText(/160.*Fast 60/);
  await page.screenshot({path:testInfo.outputPath("fast-details.png"),fullPage:true});
  await page.locator('.primary-nav [data-view="daily"]').click();
  await expect(page.locator("#dayModes")).toContainText("60");
  await expect(page.locator("#dayCacheHitRate")).toHaveText("11.11%");
  await page.screenshot({path:testInfo.outputPath("fast-calendar.png"),fullPage:true});
  await page.locator('.primary-nav [data-view="overview"]').click();
  await page.locator("#overviewUnknown").click();
  await expect(page.locator("#overviewTotal")).toHaveText("100");
  await expect(page.locator("#modeCoverageLabel")).toContainText("0.0%");
  await expect(page.locator("#overviewUnknown")).toBeHidden();
  await page.locator("#filterButton").click();
  await expect(page.locator("#filterMode")).toHaveValue("unknown");
  await page.locator("#filterMode").selectOption("regular");
  await page.locator("#applyFilters").click();
  await expect(page.locator("#overviewTotal")).toHaveText("100");
  await expect(page.locator("#overviewCacheHitRate")).toHaveText("25.00%");
  await expect(page.locator("#overviewTokenModes")).toHaveText(/100.*Fast 0/);
  await page.locator("#filterButton").click();
  await page.locator("#filterMode").selectOption("fast");
  await page.locator("#applyFilters").click();
  await expect(page.locator("#overviewCacheHitRate")).toHaveText("0.00%");
  await expect(page.locator("#modeCoverageLabel")).toContainText("100.0%");
  await expect(page.locator("#overviewTokenModes .mode-unknown")).toHaveCount(0);
  expect((await (await page.request.get(`${baseURL}/api/v1/export?mode=fast`)).json()).every(row=>row.service_mode==="fast"&&!row.mode_assumed)).toBeTruthy();
  expect(errors).toEqual([]);
});


test("remote browser uses the ledger timezone and keeps hourly usage", async ({ browser }) => {
  const context = await browser.newContext({ timezoneId: "Pacific/Honolulu" });
  const page = await context.newPage();
  try {
    await page.goto(dashboardURL, {waitUntil:"networkidle"});
    await page.locator("#usageTrendPanel").getByRole("tab",{name:"每小时"}).click();
    await page.locator("#hourlyDatePicker").fill(hourlyFixtureDay);
    await expect(page.locator("#hourlyPoints .hour-point")).toHaveCount(24);
    await page.locator('[data-hour-point="22"]').click();
    await expect(page.locator("#hourlyTotal")).toHaveText("60");
    await expect(page.locator("#hourlyCacheHitRate")).toHaveText("25.00%");
    await page.locator('[data-hour-point="21"]').click();
    await expect(page.locator("#hourlyCacheHitRate")).toHaveText("—");
    const status = await (await page.request.get(`${baseURL}/api/v1/status`)).json();
    await expect(page.locator("#measurementTimezone")).toContainText(status.status.accounting_timezone);
    const series = await (await page.request.get(`${baseURL}/api/v1/timeseries?date=${await page.locator("#hourlyDatePicker").inputValue()}&bucket=hour&complete_hours=1`)).json();
    expect(series.points.reduce((sum,p)=>sum+p.usage.total,0)).toBe(60);
    await expect(page.locator("#hourlyPoints .hour-point")).toHaveCount(series.window.complete_hours);
    expect(new Set(series.points.map(p=>p.time)).size).toBe(series.points.length);
  } finally { await context.close(); }
});

test("custom minute range queries real event totals, validates bounds, and uses the ledger timezone for Now", async ({ browser }, testInfo) => {
  const context = await browser.newContext({ timezoneId: "Pacific/Honolulu", viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await page.goto(dashboardURL, { waitUntil: "networkidle" });
    const status = await (await page.request.get(`${baseURL}/api/v1/status`)).json();
    const all = await (await page.request.get(`${baseURL}/api/v1/summary`)).json();
    const zone = status.status.accounting_timezone;
    const minute = (date) => {
      const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
        timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
      }).formatToParts(date).map((part) => [part.type, part.value]));
      return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
    };
    const start = minute(new Date(all.first_event));
    const end = minute(new Date(new Date(all.first_event).getTime() + 60_000));
    await page.locator('[data-overview-range="custom"]').click();
    await expect(page.locator("#customRangeForm")).toBeVisible();
    await expect(page.locator("#customRangeHint")).toContainText(zone);
    await page.getByLabel("开始时间", { exact: true }).fill(start);
    await page.getByLabel("结束时间", { exact: true }).fill(end);
    const result = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === "/api/v1/summary" && url.searchParams.get("since") === start && url.searchParams.get("until") === end;
    });
    await page.getByRole("button", { name: "查询用量", exact: true }).click();
    expect((await (await result).json()).grand_total).toBe(60);
    await expect(page.locator("#overviewTotal")).toHaveText("60");
    await expect(page.locator("#overviewExactTotal")).toHaveText("精确总量：60 Token");
    await expect(page.locator("#overviewTokenBreakdown")).toContainText("输入48");
    await expect(page.locator("#overviewCoverage")).toContainText("已定价 100.0% Token");
    await expect(page.locator("#queryRange")).toBeEnabled();
    const appliedSubtitle = await page.locator("#overviewSubtitle").textContent();

    await page.locator("#rangeEnd").fill(start);
    await expect(page.locator("#customRangeStatus")).toContainText("时间已修改");
    await page.locator("#queryRange").click();
    await expect(page.locator("#customRangeError")).toHaveText("结束时间必须晚于开始时间。");
    await expect(page.locator("#overviewSubtitle")).toHaveText(appliedSubtitle);
    await expect(page.locator("#overviewTotal")).toHaveText("60");
    await page.locator("#rangeEnd").fill(minute(new Date(new Date(all.first_event).getTime() - 60_000)));
    await page.locator("#queryRange").click();
    await expect(page.locator("#customRangeError")).toHaveText("结束时间必须晚于开始时间。");
    await page.locator("#rangeStart").fill("");
    await page.locator("#queryRange").click();
    expect(await page.locator("#rangeStart").evaluate((el) => el.validity.valueMissing)).toBe(true);

    // A fixed instant close to midnight catches browser-local conversion and
    // 12-hour clock mistakes without freezing timers used by the dashboard.
    const fixedNow = new Date("2026-09-16T16:00:39Z");
    await page.clock.setFixedTime(fixedNow);
    await page.locator("#rangeNow").click();
    await expect(page.locator("#rangeEnd")).toHaveValue(minute(fixedNow));
    await expect(page.locator("#overviewSubtitle")).toHaveText(appliedSubtitle);
    await page.locator("#rangeStart").fill(start);
    await page.locator("#rangeEnd").fill(end);
    await page.locator("#queryRange").click();
    await expect(page.locator("#queryRange")).toBeEnabled();
    await page.screenshot({ path: testInfo.outputPath("custom-range-desktop.png"), animations: "disabled" });

    // The custom bounds survive navigation and preset changes; a preset must
    // stop sending the minute filter and include all events in the session.
    await page.locator('[data-overview-range="all"]').click();
    await expect(page.locator("#customRangeForm")).toBeHidden();
    await expect(page.locator("#overviewTotal")).toHaveText(String(all.grand_total));
    await page.locator('[data-overview-range="custom"]').click();
    await expect(page.locator("#rangeStart")).toHaveValue(start);
    await expect(page.locator("#overviewTotal")).toHaveText("60");
    await page.locator("#localeButton").click();
    await expect(page.locator("#rangeNow")).toHaveText("Now");
    await expect(page.locator("#queryRange")).toHaveText("Query usage");
    await expect(page.locator("#overviewExactTotal")).toHaveText("Exact total: 60 tokens");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => document.documentElement.dataset.theme = "dark");
    expect(await page.locator("#customRangeForm").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: testInfo.outputPath("custom-range-mobile.png"), animations: "disabled" });
    // Wider fallback fonts must not push the English header beyond the viewport.
    await page.addStyleTag({ content: ":root { --body: Verdana, sans-serif; --display: Verdana, sans-serif; }" });
    const fallbackLayout = await page.evaluate(() => ({
      width: document.documentElement.scrollWidth,
      overflow: [...document.querySelectorAll("body *")].filter((el) => el.getBoundingClientRect().right > innerWidth && el.getBoundingClientRect().width > 0)
        .map((el) => ({ tag: el.tagName, id: el.id, class: el.className, right: el.getBoundingClientRect().right })).slice(0, 20)
    }));
    expect(fallbackLayout.width, JSON.stringify(fallbackLayout.overflow)).toBeLessThanOrEqual(390);

    await page.locator("#rangeStart").fill("2000-01-01T00:00");
    await page.locator("#rangeEnd").fill("2000-01-01T00:01");
    await page.locator("#queryRange").click();
    await expect(page.locator("#overviewExactTotal")).toHaveText("Exact total: 0 tokens");
    await expect(page.locator("#queryRange")).toBeEnabled();
    await expect(page.locator("#customRangeError")).toBeHidden();
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});

test("GPT-6 and Auto-review pricing agree across the catalog, summary, sessions and exports", async ({ page }, testInfo) => {
  const cases = [
    { model: "codex-auto-review", recorded: "codex-auto-review", display: "Codex Auto-review", rates: ["0.00", "0.00", "0.00", "0.00"], standard: "0.000000000", fast: "0.000000000" },
    { model: "gpt-6.2-sol", recorded: "gpt-6.2-sol", display: "GPT-6.2 Sol", rates: ["2.00", "0.10", "2.50", "10.00"], standard: "0.002670000", fast: "0.005340000" },
    { model: "gpt-6.3-astra", recorded: "gpt-6.3-astra-2026-12-10", display: "GPT-6.3 Astra", rates: ["8.00", "0.40", "10.00", "40.00"], standard: "0.010680000", fast: "0.021360000" },
    { model: "gpt-6.2-astra", recorded: "gpt-6.2-astra-2026-11-17", display: "GPT-6.2 Astra", rates: ["8.00", "0.40", "10.00", "40.00"], standard: "0.010680000", fast: "0.064080000", tier: "ultrafast" },
    { model: "gpt-6.1-sol", recorded: "gpt-6.1-sol-2026-09-29", display: "GPT-6.1 Sol", rates: ["2.00", "0.10", "2.50", "10.00"], standard: "0.002670000", fast: "0.006675000" },
    { model: "gpt-6-sol", recorded: "gpt-6-sol", display: "GPT-6 Sol", rates: ["2.00", "0.20", "2.50", "10.00"], standard: "0.002690000", fast: "0.006725000" },
    { model: "gpt-6-luna", recorded: "gpt-6-luna-2026-09-22", display: "GPT-6 Luna", rates: ["0.10", "0.01", "0.125", "0.50"], standard: "0.000134500", fast: "0.000336250" }
  ];
  const timestamp = new Date().toISOString();
  const usage = { input_tokens: 1000, cached_input_tokens: 200, cache_write_input_tokens: 100, output_tokens: 100, reasoning_output_tokens: 50, total_tokens: 1100 };
  for (const item of cases) {
    const id = `e2e-${item.model}`;
    const fixture = [
      { timestamp, type: "session_meta", payload: { id, cwd: "synthetic://gpt6-pricing", originator: "codex_desktop" } },
      { timestamp, type: "turn_context", payload: { turn_id: id, model: item.recorded, service_tier: item.tier || "fast" } },
      { timestamp, type: "token_usage_record", payload: { thread_id: id, session_id: id, turn_id: id, response_id: `${id}-response`, usage, turn_token_usage: usage } }
    ];
    await writeFile(path.join(codexHomeDir, "sessions", `${id}.jsonl`), `${fixture.map((row) => JSON.stringify(row)).join("\n")}\n`);
  }
  const scan = await page.request.post(`${baseURL}/api/v1/rescan`, { data: {}, headers: { Origin: baseURL } });
  expect(scan.ok()).toBeTruthy();
  const get = async (url) => {
    const response = await page.request.get(`${baseURL}/api/v1/${url}`);
    expect(response.ok()).toBeTruthy();
    return response.json();
  };
  const catalog = await get("pricing");
  for (const item of cases) {
    expect(catalog.unpriced_models.map((row) => row.key)).not.toContain(item.recorded);
    const summary = await get(`summary?model=${item.recorded}`);
    expect(summary.grand_total).toBe(1100);
    expect(summary.modes.fast.total).toBe(1100);
    expect(summary.modes.ultrafast.total).toBe(item.tier === "ultrafast" ? 1100 : 0);
    const exactMode = item.tier || "fast_only";
    const events = await get(`export?model=${item.recorded}&mode=${exactMode}`);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({model: item.recorded, service_mode: item.tier || "fast", mode_assumed: false, usage: {total: 1100}});
    const standard = await get(`cost-estimate?model=${item.recorded}`);
    const fast = await get(`cost-estimate?model=${item.recorded}&cost_basis=codex_fast_weighted`);
    expect(standard.summary.usd).toBe(item.standard);
    expect(fast.summary.usd).toBe(item.fast);
    expect(fast.summary.ultrafast_mode_usd).toBe(item.tier === "ultrafast" ? item.fast : "0.000000000");
    expect(fast.summary.standard_base_usd).toBe(item.standard);
    expect(fast.summary.coverage_ratio).toBe(1);
    expect(fast.summary.unpriced_tokens).toBe(0);
    const sessions = await get(`session-estimates?model=${item.recorded}&cost_basis=codex_fast_weighted`);
    expect(sessions.items).toHaveLength(1);
    expect(sessions.items[0].estimate.usd).toBe(item.fast);
  }

  await page.goto(dashboardURL, { waitUntil: "networkidle" });
  await page.locator("#filterButton").click();
  await page.locator("#filterMode").selectOption("ultrafast");
  await page.locator("#applyFilters").click();
  await expect(page.locator("#overviewTokenModes")).toContainText("Ultrafast");
  await expect(page.locator("#overviewExactTotal")).toContainText("1,100");
  await page.locator("#pricingButton").click();
  await page.locator(".catalog-disclosure summary").click();
  await page.locator("#newOverrideModel").fill("e2e-gpt6-alias");
  await page.locator("#addOverride").click();
  const card = page.locator('[data-pricing-model="e2e-gpt6-alias"]');
  await card.locator("[data-rate-mode]").selectOption("alias");
  for (const item of cases) {
    const row = page.locator("#pricingCatalog .catalog-row").filter({ has: page.getByText(item.display, { exact: true }) });
    await expect(row.locator("span")).toHaveText(item.model === "codex-auto-review" ? [item.display, ...item.rates] : item.rates);
    await card.locator("[data-alias]").selectOption(item.model);
    await expect(card.locator("[data-alias]")).toHaveValue(item.model);
  }
  await page.screenshot({ path: testInfo.outputPath("gpt6-pricing-catalog.png") });

  // An older explicit Auto-review alias remains valid; resetting it in the UI
  // restores zero pricing and invalidates cached cost/session estimates.
  const override = await page.request.put(`${baseURL}/api/v1/pricing/overrides`, {
    headers: { Origin: baseURL }, data: { overrides: { "codex-auto-review": { alias_of: "gpt-6.1-sol" } } }
  });
  expect(override.ok()).toBeTruthy();
  expect((await get("cost-estimate?model=codex-auto-review")).summary.usd).toBe("0.002670000");
  await page.goto(dashboardURL, { waitUntil: "networkidle" });
  await page.locator("#pricingButton").click();
  const autoReview = page.locator('[data-pricing-model="codex-auto-review"]');
  await expect(autoReview.locator('[data-rate-mode] option[value="unpriced"]')).toHaveText("使用默认零价");
  await autoReview.locator("[data-rate-mode]").selectOption("unpriced");
  await page.locator("#savePricing").click();
  await expect(page.locator("#pricingDialog")).not.toBeVisible();
  expect((await get("cost-estimate?model=codex-auto-review")).summary.usd).toBe("0.000000000");
  const resetSessions = await get("session-estimates?model=codex-auto-review&cost_basis=codex_fast_weighted");
  expect(resetSessions.items[0].estimate.usd).toBe("0.000000000");
  expect(resetSessions.items[0].estimate.priced_tokens).toBe(1100);
});

test("data quality warnings explain unavailable sources and unmatched usage in both locales", async ({ page }) => {
  await page.route("**/api/v1/status", async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    payload.status.warning_count = 3;
    await route.fulfill({ response, json: payload });
  });
  await page.route("**/api/v1/warnings?*", (route) => route.fulfill({ json: { items: [
    { kind: "state_rollout_missing", detail: "Some JSONL files are unavailable", occurrences: 1 },
    { kind: "state_schema", detail: "Cannot read state index", occurrences: 1 },
    { kind: "response_usage_unmatched", detail: "Unmatched notification", occurrences: 1 }
  ] } }));
  for (const [locale, missing, schema, unmatched] of [
    ["zh-CN", "部分会话源文件不可用，请核对路径或备份", "Codex 状态库无法读取，已改用目录扫描",
      "用量通知未匹配到请求，本轮末尾可能缺少明细"],
    ["en", "Some session files are unavailable; check paths or backups", "Codex state index unavailable; scanning directories",
      "No matching request for a usage notification. Details may be missing at the end of this turn."]
  ]) {
    await page.goto(`${baseURL}/?lang=${locale}`, { waitUntil: "networkidle" });
    await page.locator("#warningButton").click();
    await expect(page.locator("#warningList code")).toHaveText([missing, schema, unmatched]);
    await expect(page.locator("#warningList .warning-row")).toHaveCount(3);
  }
});

test("calendar ranges advance on an idle ledger in its accounting timezone", async ({ browser }) => {
  const context = await browser.newContext({ timezoneId: "Pacific/Honolulu" });
  try {
    const page = await context.newPage();
    await page.clock.setFixedTime(new Date("2026-07-01T00:30:00Z"));
    await page.goto(dashboardURL, { waitUntil: "networkidle" });
    const month = page.waitForRequest((request) => {
      const url = new URL(request.url());
      return url.pathname === "/api/v1/cost-estimate" && url.searchParams.get("since") === "2026-07-01";
    });
    await page.locator('.primary-nav [data-view="daily"]').click();
    await month;
    await page.locator('.primary-nav [data-view="overview"]').click();
    await page.locator('[data-overview-range="today"]').click();
    const tomorrow = page.waitForRequest((request) => {
      const url = new URL(request.url());
      return url.pathname === "/api/v1/summary" && url.searchParams.get("since") === "2026-07-02";
    });
    await page.clock.setFixedTime(new Date("2026-07-02T00:30:00Z"));
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await tomorrow;
  } finally {
    await context.close();
  }
});

test("update settings recover after a failed status read or rejected install", async ({ page }) => {
  let ready = false;
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/api/v1/updates**", (route) => {
    if (!ready) return route.fulfill({ status: 503, json: { error: "temporarily unavailable" } });
    if (route.request().url().endsWith("/install")) return route.fulfill({ status: 409, json: { error: "version changed" } });
    return route.fulfill({ json: { current_version: "2.6.0", latest_version: "2.7.0", available: true, can_install: true, auto_check: true } });
  });
  await page.goto(dashboardURL, { waitUntil: "networkidle" });
  await page.locator("#updateButton").click();
  await expect(page.locator("#autoCheckUpdates")).toBeDisabled();
  ready = true;
  await page.locator("#checkUpdates").click();
  await expect(page.locator("#autoCheckUpdates")).toBeEnabled();
  await page.locator("#installUpdate").click();
  await expect(page.locator("#toast")).toContainText("version changed");
  await expect(page.locator("#installUpdate")).toBeEnabled();
  expect(errors).toEqual([]);
});

test("a partial scan separates blocked files from old records", async ({page}) => {
  await page.route("**/api/v1/status", async route => {
    const response = await route.fetch();
    const payload = await response.json();
    payload.status.warning_count = 2;
    payload.last_attempt = {failed:true,blocked_files:1,files:12};
    await route.fulfill({response,json:payload});
  });
  await page.route("**/api/v1/warnings?*", route => route.fulfill({json:{items:[
    {kind:"rollout_rewritten",file_state:"blocked",occurrences:23,path:"/sample/current.jsonl.zst",detail:"New data"},
    {kind:"rollout_rewritten",file_state:"history",occurrences:3,path:"/sample/old.jsonl",detail:"Old data"}
  ]}}));
  await page.setViewportSize({width:390,height:844});
  await page.goto(dashboardURL,{waitUntil:"networkidle"});
  await expect(page.locator("#sourceDot")).toHaveClass(/warn/);
  await expect(page.locator("#sourceStatus")).toHaveText("部分日志未完成扫描");
  await expect(page.locator("#coverageText")).toContainText("已跳过 1 个异常文件");
  await page.locator("#warningButton").click();
  await expect(page.locator("#warningList .warning-file")).toHaveText(["本轮已跳过 · current.jsonl.zst","历史记录，本轮未触发 · old.jsonl"]);
  await expect(page.locator("#warningList time").first()).toContainText("扫描发现 23 次");
  await page.locator("#warningList summary").first().click();
  await expect(page.locator("#warningList details").first()).toContainText("/sample/current.jsonl.zst");
  expect(await page.locator("#warningsDialog").evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
});

test("session page 101, group remainders, model labels, search and exports stay in sync", async ({page}) => {
  const fixture = Array.from({length: 101}, (_, i) => ({
    session_id: `item-${i + 1}`, title: `Task ${i + 1}`, usage: {total: 10},
    models: i ? ["gpt-6.2-sol"] : ["gpt-6.2-sol", "gpt-6.3-astra"]
  }));
  const lookups = [];
  await page.route(/\/api\/v1\/(sessions|session-estimates)\?/, async route => {
    const url = new URL(route.request().url());
    const offset = Number(url.searchParams.get("offset"));
    const limit = Number(url.searchParams.get("limit"));
    const query = url.searchParams.get("q");
    const estimates = url.pathname.endsWith("session-estimates");
    lookups.push({offset, limit, query, estimates});
    const matches = fixture.filter(item => !query || item.title === query);
    const items = matches.slice(offset, offset + limit).map(item => estimates
      ? {session_id: item.session_id, estimate: {usd: item.session_id === "item-101" ? "3.25" : "1", priced_tokens: 10, coverage_ratio: 1}}
      : item);
    await route.fulfill({json: {items, data_revision: 123}});
  });
  await page.route("**/api/v1/breakdown?**", async route => {
    const query = new URL(route.request().url()).searchParams.get("q");
    const count = query ? 1 : 101;
    await route.fulfill({json: {
      items: fixture.slice(0, Math.min(100, count)).map(item => ({key: item.session_id, usage: item.usage})),
      total_tokens: count * 10, total_groups: count
    }});
  });
  await page.goto(dashboardURL+"#details");
  const rows = page.locator("#sessionRows .session-row");
  await expect(rows).toHaveCount(100);
  await expect(rows.first()).toContainText("2 个模型");
  await expect(page.locator(".group-remainder")).toContainText("10 Token");
  await expect(page.locator("#breakdownMeta")).toHaveAttribute("title", "1,010 Token");
  await expect(page.locator("#treePrevious")).toBeDisabled();
  await page.locator("#treeNext").click();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toHaveAttribute("data-session-id", "item-101");
  await expect(rows.first().locator(".session-cost strong")).toHaveText("$3.25");
  await expect(page.locator("#treeNext")).toBeDisabled();
  await expect(page.locator("#treePrevious")).toBeEnabled();
  await page.locator("#sessionSearch").fill("Task 2");
  await page.locator("#sessionSearch").press("Enter");
  await expect(rows.first()).toHaveAttribute("data-session-id", "item-2");
  await expect(rows.first().locator(".session-cost strong")).toHaveText("$1.00");
  await expect(page.locator(".group-remainder")).toHaveCount(0);
  await expect(page.locator("#treePagination")).toBeHidden();
  expect(lookups.filter(x => x.offset === 100).map(x => x.estimates)).toEqual([false, true]);
  expect(lookups.every(x => x.limit === 101 && (!x.query || !x.offset))).toBeTruthy();
  await page.locator("#exportButton").click();
  await expect(page.locator("#exportContext")).toContainText("Task 2");
  const params = new URL(await page.locator("#exportCsv").getAttribute("href"), baseURL).searchParams;
  expect(params.get("q")).toEqual("Task 2");
  expect(params.has("offset") || params.has("limit")).toBe(false);
});

test("missing groups and literal project names use different filters", async ({page}) => {
  await page.route("**/api/v1/breakdown?**", route => route.fulfill({json: {
    items: ["", "未知", "all"].map(key => ({key, usage:{total: 4}})), total_groups: 3, total_tokens: 12
  }}));
  await page.goto(dashboardURL+"#details");
  await page.locator('[data-dimension="project"]').click();
  for (const [key, param, expected] of [["", "empty", "project"], ["未知", "project", "未知"], ["all", "project", "all"]]) {
    const changed = page.waitForRequest(r => {
      const url = new URL(r.url());
      return url.pathname === "/api/v1/sessions" && url.searchParams.get(param) === expected;
    });
    await page.locator(`[data-drill-value="${key}"]`).click();
    const filters = new URL((await changed).url()).searchParams;
    expect(filters.has(param === "empty" ? "project" : "empty")).toBe(false);
    await expect(page.locator(".filter-chip")).toContainText(key || "未记录");
  }
});

test("overview rejects mixed revisions and distinguishes missing rates from zero cost", async ({page}) => {
  let serial = 0;
  let priced = false;
  await page.route("**/api/v1/summary?**", route => {
    serial++;
    return route.fulfill({headers: {"X-Data-Revision": String(serial)}, json: {usage: {total: serial === 1 ? 999 : 42}}});
  });
  await page.route("**/api/v1/cost-estimate?**", route => {
    if (!route.request().url().includes("bucket=day")) return route.continue();
    return route.fulfill({headers: {"X-Data-Revision": priced ? "3" : "2"}, json: {
      summary: {usd: "0", priced_tokens: priced ? 42 : 0, unpriced_tokens: priced ? 0 : 42, coverage_ratio: priced ? 1 : 0,
        standard_base_usd: "0", fast_surcharge_usd: "0"}
    }});
  });
  await page.goto(dashboardURL);
  await expect(page.locator("#overviewCost")).toHaveText("未定价");
  await expect(page.locator("#overviewTotal")).toHaveText("42");
  await expect(page.locator("#overviewCostModes")).toBeEmpty();
  await expect(page.locator("#costEquation")).toBeHidden();
  expect(serial).toBe(2);
  priced = true;
  await page.locator('[data-overview-range="30d"]').click();
  await expect(page.locator("#overviewCost")).toHaveText("$0.00");
  await expect(page.locator("#costEquation")).toBeVisible();
  await expect(page.locator("#overviewPremium")).toHaveText("$0.00");
});

test("a disconnected service never leaves a green live indicator and reconnect preserves filters", async ({page}) => {
  await page.goto(dashboardURL, {waitUntil: "networkidle"});
  await page.locator("#filterButton").click();
  await page.locator("#filterMode").selectOption("regular");
  await page.locator("#applyFilters").click();
  await expect(page.locator(".filter-chip")).toHaveCount(1);
  const fail = route => route.abort("connectionrefused");
  await page.route("**/api/v1/status", fail);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(page.locator("#connectionBanner")).toBeVisible();
  await expect(page.locator("#lastConnected")).toContainText("上次连接");
  await expect(page.locator("#sourceDot")).toHaveClass(/warn/);
  await expect(page.locator("#scanButton")).toBeDisabled();
  await page.unroute("**/api/v1/status", fail);
  const updated = page.waitForRequest(r => {
    const url = new URL(r.url());
    return url.pathname === "/api/v1/summary" && url.searchParams.get("mode") === "regular";
  });
  await page.locator("#retryConnection").click();
  await updated;
  await expect(page.locator("#connectionBanner")).toBeHidden();
  await expect(page.locator("#scanButton")).toBeEnabled();
  await expect(page.locator(".filter-chip")).toHaveCount(1);
});

test("custom and hourly windows drill through to sessions, estimates and unpaginated exports", async ({page}) => {
  const since = hourlyFixtureDay + "T22:05";
  const until = hourlyFixtureDay + "T22:35";
  await page.goto(dashboardURL);
  await page.locator('[data-overview-range="custom"]').click();
  await page.locator("#rangeStart").fill(since);
  await page.locator("#rangeEnd").fill(until);
  await page.locator("#queryRange").click();
  await expect(page.locator("#overviewTotal")).toHaveText("60");
  await page.locator("#viewRangeDetails").click();
  await expect(page.locator("#detailScope")).toContainText("22:05");
  await expect(page.locator(".session-token > strong")).toHaveText("60");
  await expect(page.locator(".session-cost strong")).toHaveText(/^\$/);
  await page.locator("#exportButton").click();
  const params = new URL(await page.locator("#exportJson").getAttribute("href"), baseURL).searchParams;
  expect(params.get("since")).toBe(since);
  expect(params.get("until")).toBe(until);
  await page.keyboard.press("Escape");
  await page.locator("#tab-overview").click();
  await page.locator("#trendHourlyTab").click();
  await page.locator("#hourlyDatePicker").fill(hourlyFixtureDay);
  await page.locator('[data-hour-point="22"]').click();
  await expect(page.locator("#hourlyTotal")).toHaveText("60");
  await page.locator("#viewHourDetails").click();
  await expect(page.locator(".session-token > strong")).toHaveText("60");
  await page.locator("#exportButton").click();
  const hour = new URL(await page.locator("#exportCsv").getAttribute("href"), baseURL).searchParams;
  expect(hour.get("since")).toBe(hourlyFixtureDay + "T22:00:00.000Z");
  expect(hour.get("until")).toBe(hourlyFixtureDay + "T23:00:00.000Z");
});

test("tree subtotals, task drilldown and export target the full matching task", async ({page}) => {
  const task = "e2e-session";
  const fixture = [
    {session_id: task, title: "Parent", depth: 0, children: 1, usage: {total: 5}, estimate: {usd: "1", priced_tokens: 5},
      subtree_usage: {total: 12}, subtree_estimate: {usd: "3", priced_tokens: 12}},
    {session_id: "child", title: "Child", depth: 1, children: 0, usage: {total: 7}, estimate: {usd: "2", priced_tokens: 7}}
  ];
  await page.route("**/api/v1/session-tree?**", route => route.fulfill({json: {items: fixture, root_count: 1}}));
  await page.goto(dashboardURL+"#details");
  await page.locator("#sessionSearch").fill(task);
  await page.locator("#sessionSearch").press("Enter");
  await page.locator('[data-session-view="tree"]').click();
  const rows = page.locator(".task-tree-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.first().locator(".session-token .tree-subtotal")).toContainText("12");
  await expect(rows.first().locator(".session-cost > strong")).toHaveText("$1.00");
  await expect(rows.first().locator(".tree-cost")).toContainText("$3.00");
  await page.locator("[data-tree-toggle]").click();
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator(".tree-cost")).toContainText("$3.00");
  const requested = page.waitForRequest("**/api/v1/analytics?**");
  await rows.first().locator(".analyze-task").click();
  const params = new URL((await requested).url()).searchParams;
  expect(params.get("task")).toBe(task);
  expect(params.has("q")).toBe(false);
  await expect(page.locator("[data-an-back]")).toBeVisible();
  await page.locator("#exportButton").click();
  await expect(page.locator("#exportContext")).toContainText(task);
  for (const id of ["#exportCsv", "#exportJson"]) {
    const search = new URL(await page.locator(id).getAttribute("href"), baseURL).searchParams;
    expect(search.get("task")).toBe(task);
    expect(search.has("q")).toBe(false);
  }
  await page.keyboard.press("Escape");
  await page.locator("[data-an-back]").click();
  await expect(page.locator("[data-an-back]")).toHaveCount(0);
  await page.locator("#exportButton").click();
  await expect(page.locator("#exportContext")).toContainText("全部匹配任务");
  expect(new URL(await page.locator("#exportCsv").getAttribute("href"), baseURL).searchParams.has("task")).toBe(false);
});

test("a failed pricing read cannot overwrite saved overrides and catalog tiers are searchable", async ({page}) => {
  const fail = route => route.fulfill({status: 503, json: {error: "pricing unavailable"}});
  await page.route("**/api/v1/pricing", fail);
  await page.goto(dashboardURL);
  await page.locator("#pricingButton").click();
  await expect(page.locator("#pricingOverrideList")).toContainText("pricing unavailable");
  await expect(page.locator("#savePricing")).toBeDisabled();
  await expect(page.locator("#addOverride")).toBeDisabled();
  await page.keyboard.press("Escape");
  await page.unroute("**/api/v1/pricing", fail);
  await page.locator("#pricingButton").click();
  await expect(page.locator("#savePricing")).toBeEnabled();
  await page.locator(".catalog-disclosure summary").click();
  await page.locator("#catalogSearch").fill("GPT-6.2-ASTRA");
  const tier = page.locator(".catalog-model");
  await expect(tier).toHaveCount(1);
  await expect(tier.locator(".catalog-speed b")).toHaveText(["Fast ×2", "Ultrafast ×6"]);
  await expect(tier.locator(".catalog-tier small")).toContainText("272,000");
  await expect(tier.locator(".catalog-tier span")).toHaveText(["16.00", "0.80", "20.00", "60.00"]);
  await page.setViewportSize({width: 320, height: 740});
  expect(await page.locator("#pricingCatalog").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test("partial pricing keeps sub-cent costs visible and a failed refresh drops the stale estimate only", async ({page}) => {
  let broken = false;
  await page.route("**/api/v1/summary?**", route => route.fulfill({json: {usage: {total: broken ? 99 : 10000}}}));
  await page.route("**/api/v1/cost-estimate?**", route => {
    if (!route.request().url().includes("bucket=day")) return route.continue();
    if (broken) return route.fulfill({status: 500, json: {error: "rate error"}});
    return route.fulfill({json: {summary: {usd: "0.0000001", priced_tokens: 9999, unpriced_tokens: 1, coverage_ratio: .9999}}});
  });
  await page.goto(dashboardURL);
  await expect(page.locator("#overviewCoverage")).toContainText(">99.9%");
  await expect(page.locator("#overviewCost")).toHaveText("<$0.000001");
  await expect(page.locator("#costEquation")).toBeHidden();
  broken = true;
  await page.locator('[data-overview-range="30d"]').click();
  await expect(page.locator("#overviewTotal")).toHaveText("99");
  await expect(page.locator("#overviewCost")).toHaveText("—");
  await expect(page.locator("#overviewCoverage")).toHaveText("暂不可用");
  await expect(page.locator("#overviewCostModes")).toBeEmpty();
});
