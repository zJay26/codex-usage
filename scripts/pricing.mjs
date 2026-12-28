// The Pages job runs without Go. Read the same immutable catalog embedded in
// the native binary and verify that both language guides have matching tables.
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const book = JSON.parse(await readFile(path.join(root, "internal/pricing/catalog.json"), "utf8"));
if (book.schema_version !== 1 || !book.catalog?.length) throw new Error("Invalid pricing catalog");
const published = book.catalog.filter((entry) => entry.source);

function rates(en) {
  const heading = en
    ? `Standard short-context text prices as of **${book.as_of}**, in USD per million tokens. [Catalog and assumptions](docs/pricing.md)`
    : `内置 Standard 短上下文文本价格目录更新于 **${book.as_of}**，单位为 USD / 1M Token。[价格库与估算假设](docs/pricing.md)`;
  const missing = en ? "not published" : "未公开";
  return [
    heading, "",
    `| ${en ? "Model" : "模型"} | Input | Cached | Cache Write | Output |`,
    "|---|---:|---:|---:|---:|",
    ...published.map((m) => `| [${m.display_name}](${m.source}) | ${m.input_usd_per_million} | ${m.cached_input_usd_per_million} | ${m.cache_write_input_usd_per_million ?? missing} | ${m.output_usd_per_million} |`)
  ].join("\n");
}

function speed() {
  const factor = (n) => n ? n + "×" : "—";
  const rows = new Map();
  for (const m of published.filter((item) => item.fast_multiplier || item.ultrafast_multiplier)) {
    const key = `${factor(m.fast_multiplier)} | ${factor(m.ultrafast_multiplier)}`;
    if (!rows.has(key)) rows.set(key, []);
    rows.get(key).push(m.display_name);
  }
  return [
    `加速费用以 Standard 短上下文 API 文本价格为基数，乘以 Codex 订阅内含额度倍率。下表用于本地估算，保留旧型号的历史倍率。定价核对日期为 ${book.fast_rules_as_of}。[OpenAI 速度倍率](${book.fast_rules_source})`,
    "", "| 模型 | Fast | Ultrafast |", "|---|---:|---:|",
    ...Array.from(rows, ([key, names]) => `| ${names.join("、")} | ${key} |`)
  ].join("\n");
}

export async function syncPricingDocs(write = false) {
  const start = "<!-- pricing:start -->", end = "<!-- pricing:end -->";
  for (const [name, content] of [["README.md", rates(false)], ["README.en.md", rates(true)], ["docs/fast-mode-accounting.md", speed()]]) {
    const file = path.join(root, name);
    const text = await readFile(file, "utf8");
    const from = text.indexOf(start), to = text.indexOf(end);
    if (from < 0 || to <= from || text.lastIndexOf(start) !== from || text.lastIndexOf(end) !== to)
      throw new Error(`Expected one pricing table in ${name}`);
    const newline = text.includes("\r\n") ? "\r\n" : "\n";
    const table = [start, "", content, "", end].join("\n").replaceAll("\n", newline);
    const replacement = text.slice(0, from) + table + text.slice(to + end.length);
    if (replacement === text) continue;
    if (!write) throw new Error(`Stale pricing in ${name}. Run node scripts/pricing.mjs --write`);
    await writeFile(file, replacement);
  }
}

if (path.resolve(process.argv[1] || "") === fileURLToPath(import.meta.url)) {
  await syncPricingDocs(process.argv.includes("--write"));
}
