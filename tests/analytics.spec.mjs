import { test, expect } from "@playwright/test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import path from "node:path";

let root, server, origin;
const event = (id, index, day, input, cached, model, tier) => {
  const timestamp = new Date(Date.UTC(2026, 10, day, 12, index)).toISOString();
  const turn_id = id + "/" + index;
  const usage = {
    input_tokens: input,
    cached_input_tokens: cached,
    output_tokens: 10,
    total_tokens: input + 10,
  };
  return [
    { timestamp, type: "turn_context", payload: { turn_id, model, service_tier: tier } },
    {
      timestamp,
      type: "token_usage_record",
      payload: {
        thread_id: id,
        session_id: id,
        turn_id,
        response_id: turn_id + "-resp",
        usage,
        turn_token_usage: usage,
      },
    },
  ];
};

test.beforeAll(async () => {
  test.setTimeout(180000);
  root = await mkdtemp(path.join(tmpdir(), "analytics-fixture-"));
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  origin = "http://127.0.0.1:" + port;
  await new Promise((resolve) => probe.close(resolve));
  const home = path.join(root, "codex");
  const config = path.join(root, "app");
  await mkdir(config);
  await mkdir(path.join(home, "sessions"), { recursive: true });
  for (const id of ["primary", "worker", "audit"]) {
    const records = [
      {
        timestamp: "2026-11-01T10:00:00Z",
        type: "session_meta",
        payload: {
          id,
          cwd: "/example/<b>workspace</b>",
          originator: "codex_desktop",
          ...(id === "primary"
            ? {}
            : { source: { subagent: { thread_spawn: { parent_thread_id: "primary" } } } }),
        },
      },
    ];
    if (id === "primary") {
      for (let i = 1; i <= 7; i++) records.push(...event(id, i, i, 20000, 18000, "gpt-6.2-sol", "default"));
      records.push(...event(id, 8, 8, 300000, 50000, "gpt-6.3-astra", "fast"));
    } else {
      for (let i = 0; i < 16; i++)
        records.push(
          ...event(
            id,
            i,
            8,
            12000,
            400,
            id === "worker" ? "gpt-6.3-astra" : "gpt-6.2-sol",
            id === "worker" ? "fast" : "default",
          ),
        );
    }
    await writeFile(
      path.join(home, "sessions", id + ".jsonl"),
      records.map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
  }
  await writeFile(
    path.join(config, "config.json"),
    JSON.stringify({ listen_address: "127.0.0.1", port, scan_interval_seconds: 600 }),
  );
  await writeFile(path.join(config, ".codex-usage-updates.json"), '{"auto_check":false}');
  let bin = process.env.CODEX_USAGE_BIN;
  if (!bin) {
    bin = path.join(root, process.platform === "win32" ? "app.exe" : "app");
    execFileSync("go", ["build", "-o", bin, "./cmd/codex-usage"]);
  }
  server = spawn(path.resolve(bin), ["serve"], {
    env: { ...process.env, CODEX_USAGE_HOME: config, CODEX_USAGE_TIMEZONE: "UTC", CODEX_HOME: home },
    stdio: "inherit",
    windowsHide: true,
  });
  await expect
    .poll(
      async () => {
        try {
          return (await (await fetch(origin + "/api/v1/summary?since=all")).json()).event_count;
        } catch {
          return 0;
        }
      },
      { timeout: 20000 },
    )
    .toBe(40);
});
test.afterAll(async () => {
  if (server && server.exitCode === null) {
    const done = once(server, "exit");
    server.kill();
    await done;
  }
  if (root) await rm(root, { recursive: true, force: true });
});

test("task tree, anomaly drivers, comparison, context price and paged timeline agree", async ({
  page,
  request,
}, info) => {
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const read = async (endpoint) => (await request.get(origin + "/api/v1/" + endpoint)).json();
  const report = await read("analytics");
  expect(report.task_count).toBe(1);
  expect(report.summary.usage.total).toBe(824400);
  expect(report.summary.child_tokens).toBe(384320);
  expect(report.findings.map((f) => f.kind)).toContain("volume");
  expect(report.findings[0].drivers[0].key).toBe("primary");
  expect(report.summary.estimate.usd).toBe(
    (await read("cost-estimate?cost_basis=codex_fast_weighted")).summary.usd,
  );
  await page.goto(origin + "/?lang=zh-CN#analytics");
  await page.locator('[data-an-range="all"]').click();
  await expect(page.locator(".an-task")).toHaveCount(1);
  await expect(page.locator(".an-finding").first()).toContainText("用量突增");
  await page.locator('[data-an-choice="compare"]').selectOption("modes");
  await expect(page.locator(".an-pairs select")).toHaveCount(2);
  await page.locator(".an-pairs select").first().selectOption("fast");
  await expect(page.locator(".an-pairs select").last()).toHaveValue("standard");
  await page.screenshot({ path: info.outputPath("analysis.png"), fullPage: true });
  await page.locator(".an-task").first().click();
  await expect(page.locator(".an-event")).toHaveCount(30);
  await expect(page.locator(".an-task")).toHaveCount(3);
  await page.locator("[data-an-bar]").first().click();
  await expect(page.locator(".an-event[open]")).toHaveCount(1);
  await expect(page.locator(".an-event[open]")).toContainText("Turn");
  await page.locator('[data-an-events="30"]').click();
  await expect(page.locator(".an-event")).toHaveCount(10);
  await page.screenshot({ path: info.outputPath("task.png"), fullPage: true });
  await page.locator("[data-an-back]").click();
  await expect(page.locator(".an-timeline")).toHaveCount(0);
  await expect(page.locator(".an-task")).toHaveCount(1);
  expect(errors).toEqual([]);
});

test("a new ledger revision resets timeline paging and preserves the resolved root", async ({ page }) => {
  const pages = [];
  let revision = 1;
  await page.route("**/api/v1/analytics?*", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    const params = new URL(route.request().url()).searchParams;
    const offset = Number(params.get("events_offset"));
    pages.push([params.get("task"), offset]);
    if (offset) revision = 2;
    await route.fulfill({ response, json: { ...data, data_revision: revision } });
  });
  await page.goto(origin + "/?lang=en#details");
  await page.locator('[data-detail-range="all"]').click();
  await page.locator('[data-analyze-task="worker"]').click();
  await page.locator('[data-an-events="30"]').click();
  await expect(page.locator("#toast")).toContainText("Back on the first page");
  expect(pages).toEqual([["worker", 0], ["primary", 30], ["primary", 0]]);
  await expect(page.locator(".an-event")).toHaveCount(30);
  await page.locator('[data-an-events="30"]').click();
  await expect(page.locator(".an-event")).toHaveCount(10);
});

test("a reordered task ranking refreshes its cached first page", async ({ page }) => {
  let revision = 1;
  await page.route("**/api/v1/analytics?*", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    if (data.tasks?.length) {
      const offset = Number(new URL(route.request().url()).searchParams.get("offset"));
      if (offset) revision = 2;
      data.offset = offset;
      data.task_count = 13;
      data.tasks = Array.from({ length: offset ? 1 : 12 }, (_, i) => ({
        ...data.tasks[0], key: "task-" + (offset + i), title: "Revision " + revision,
      }));
    }
    await route.fulfill({ response, json: { ...data, data_revision: revision } });
  });
  await page.goto(origin + "/?lang=zh-CN#analytics");
  await page.locator('[data-an-range="all"]').click();
  await expect(page.locator(".an-task").first()).toContainText("Revision 1");
  await page.locator('[data-an-page="12"]').click();
  await expect(page.locator("#toast")).toContainText("已返回第一页");
  await expect(page.locator(".an-task")).toHaveCount(12);
  await expect(page.locator(".an-task").first()).toContainText("Revision 2");
});

test("English and Chinese analysis works with narrow screens and long IDs", async ({ page }, info) => {
  for (const [lang, width] of [
    ["en", 320],
    ["zh-CN", 390],
    ["en", 768],
    ["zh-CN", 1320],
  ]) {
    await page.setViewportSize({ width, height: 860 });
    await page.goto(origin + "/?lang=" + lang + "#analytics");
    await page.locator('[data-an-range="all"]').click();
    await page.locator(".an-task").first().click();
    await page.locator(".an-event").first().locator("summary").click();
    await expect(page.locator(".an-event[open]")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
    if (width === 390) await page.screenshot({ path: info.outputPath("narrow.png"), fullPage: true });
  }
});
