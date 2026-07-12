#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const API_DATES = "https://ozone.10jqka.com.cn/open/api/draw_lots/v1/rank/list_recent_date";
const API_IMAGE = (date) =>
  `https://ozone.10jqka.com.cn/open/api/draw_lots/v1/rank/summary_image?date=${date}`;
const REFERER = "https://eq.10jqka.com.cn/";
const CSV_HEADER = ["交易日期", "主题", "板数", "代码", "名称", "涨停时间", "涨停原因/概念"];
const DEFAULT_HTTP_TIMEOUT_MS = 30000;
const DEFAULT_HTTP_ATTEMPTS = 3;
const DEFAULT_PARSE_ATTEMPTS = 2;

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 1) {
    const item = argv[i];
    if (!item.startsWith("--")) continue;
    const key = item.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      args[key] = next;
      i += 1;
    } else {
      args[key] = true;
    }
  }
  return args;
}

function repoRootFromScript() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

function shanghaiParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);
  return Object.fromEntries(parts.map((p) => [p.type, p.value]));
}

function todayInShanghai() {
  const p = shanghaiParts();
  return `${p.year}-${p.month}-${p.day}`;
}

function weekdayInShanghai(dateStr) {
  const [year, month, day] = dateStr.split("-").map(Number);
  const utcNoon = new Date(Date.UTC(year, month - 1, day, 4, 0, 0));
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai",
    weekday: "short",
  }).format(utcNoon);
}

function readTradeCalendar(root) {
  const calendarPath = path.join(root, "tools", "a_share_trade_calendar_2026.json");
  return { ...JSON.parse(fs.readFileSync(calendarPath, "utf8")), calendarPath };
}

function tradingDayStatus(root, dateStr) {
  const calendar = readTradeCalendar(root);
  const weekday = weekdayInShanghai(dateStr);
  const isWeekend = weekday === "Sat" || weekday === "Sun";
  const isClosed = new Set(calendar.closed_dates || []).has(dateStr);
  return {
    trade_date: dateStr,
    timezone: calendar.timezone || "Asia/Shanghai",
    weekday,
    is_trading_day: !isWeekend && !isClosed,
    reason: isWeekend ? "weekend" : isClosed ? "exchange_closed_date" : "exchange_trading_day",
    calendar_file: calendar.calendarPath,
  };
}

function formatRawDate(raw) {
  if (!/^\d{8}$/.test(raw)) throw new Error(`Invalid raw date: ${raw}`);
  return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
}

function rawDateFromIso(iso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) throw new Error(`Invalid ISO date: ${iso}`);
  return iso.replaceAll("-", "");
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveCodexCommand() {
  if (process.env.CODEX_CLI_PATH && fs.existsSync(process.env.CODEX_CLI_PATH)) {
    return process.env.CODEX_CLI_PATH;
  }
  const configPath = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "config.toml");
  if (fs.existsSync(configPath)) {
    const config = fs.readFileSync(configPath, "utf8");
    const match = config.match(/^\s*CODEX_CLI_PATH\s*=\s*['"]([^'"]+)['"]\s*$/m);
    if (match && fs.existsSync(match[1])) return match[1];
  }
  return "codex";
}

async function fetchWithRetry(url, { attempts = DEFAULT_HTTP_ATTEMPTS, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS } = {}) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(url, {
        headers: { Referer: REFERER },
        signal: controller.signal,
      });
      if (!resp.ok) throw new Error(`GET ${url} failed: ${resp.status} ${resp.statusText}`);
      return resp;
    } catch (error) {
      lastError = error;
      if (attempt === attempts) break;
      await sleep(500 * 2 ** (attempt - 1));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError;
}

async function fetchJson(url, options) {
  return (await fetchWithRetry(url, options)).json();
}

async function downloadImage(url, outPath, options) {
  const resp = await fetchWithRetry(url, options);
  const contentType = resp.headers.get("content-type") || "";
  if (!contentType.includes("image/png")) {
    throw new Error(`Expected image/png from ${url}, got ${contentType || "unknown content-type"}`);
  }
  const bytes = Buffer.from(await resp.arrayBuffer());
  if (bytes.length < 1024) throw new Error(`Downloaded image is unexpectedly small: ${bytes.length} bytes`);
  const tmpPath = `${outPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, bytes);
  fs.renameSync(tmpPath, outPath);
}

function csvEscape(value) {
  const text = String(value ?? "");
  if (/[",\r\n]/.test(text)) return `"${text.replaceAll('"', '""')}"`;
  return text;
}

function writeCsv(rows, outPath) {
  const lines = [
    CSV_HEADER.join(","),
    ...rows.map((row) =>
      CSV_HEADER.map((key) => csvEscape(row[key])).join(","),
    ),
  ];
  fs.writeFileSync(outPath, `${lines.join("\n")}\n`, "utf8");
}

function extractJson(text) {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {}
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) return JSON.parse(fenced[1]);
  const firstArray = trimmed.indexOf("[");
  const lastArray = trimmed.lastIndexOf("]");
  if (firstArray >= 0 && lastArray > firstArray) {
    return JSON.parse(trimmed.slice(firstArray, lastArray + 1));
  }
  throw new Error("Codex parse output did not contain valid JSON array");
}

function validateRows(rows, tradeDate) {
  if (!Array.isArray(rows)) throw new Error("Parsed result must be a JSON array");
  if (rows.length === 0) throw new Error("Parsed result is empty");
  return rows.map((input, index) => {
    const row = {};
    for (const key of CSV_HEADER) row[key] = String(input[key] ?? "").trim();
    row["交易日期"] = row["交易日期"] || tradeDate;
    if (row["交易日期"] !== tradeDate) {
      throw new Error(`Row ${index + 1} has unexpected trade date: ${row["交易日期"]}`);
    }
    if (!/^\d{6}$/.test(row["代码"])) throw new Error(`Row ${index + 1} has invalid code: ${row["代码"]}`);
    if (!row["主题"]) throw new Error(`Row ${index + 1} is missing 主题`);
    if (!row["板数"]) throw new Error(`Row ${index + 1} is missing 板数`);
    if (!row["名称"]) throw new Error(`Row ${index + 1} is missing 名称`);
    if (!/^\d{2}:\d{2}:\d{2}$/.test(row["涨停时间"])) {
      throw new Error(`Row ${index + 1} has invalid 涨停时间: ${row["涨停时间"]}`);
    }
    return row;
  });
}

function buildParsePrompt({ imagePath, tradeDate, outputJsonPath }) {
  return `你是一个严格的数据录入员。请读取本机图片文件中的同花顺热点复盘表格，并只输出 JSON 数组。

图片路径：
${imagePath}

任务：
1. 使用可用工具查看图片，逐行识别所有个股记录。
2. 按图片里的黄色主题标题分组，把主题标题写入“主题”。
3. 每条个股输出这些字段，字段名必须完全一致：
   交易日期, 主题, 板数, 代码, 名称, 涨停时间, 涨停原因/概念
4. “交易日期”统一写 ${tradeDate}。
5. “代码”必须是 6 位字符串，保留前导 0。
6. “板数”使用图片中的首板、二板、三板等文字；不要输出左侧的一字/丁字/T 标记。
7. 忽略页面导航、评论区、二维码、注释和水印，只提取表格里的个股。
8. 如果一只个股在上下截图重叠处重复出现，只保留一条。

输出要求：
- 只输出 JSON 数组，不要 Markdown，不要解释。
- JSON 数组元素示例：
[{"交易日期":"${tradeDate}","主题":"示例主题","板数":"首板","代码":"000001","名称":"示例股份","涨停时间":"09:30:00","涨停原因/概念":"示例原因"}]

结果会被保存到：
${outputJsonPath}
`;
}

function runCodexParse({ promptPath, outputPath, timingPath, cwd, model, reasoningEffort }) {
  const codexCommand = resolveCodexCommand();
  const codexArgs = [
    "-a",
    "never",
    "exec",
    "--ephemeral",
    "--skip-git-repo-check",
    "--sandbox",
    "read-only",
    "-C",
    cwd,
    "-m",
    model,
  ];
  if (reasoningEffort) codexArgs.push("-c", `model_reasoning_effort="${reasoningEffort}"`);
  codexArgs.push("-o", outputPath, "-");
  const startedAt = Date.now();
  const result = spawnSync(codexCommand, codexArgs, {
    input: fs.readFileSync(promptPath, "utf8"),
    encoding: "utf8",
    timeout: 900000,
    maxBuffer: 1024 * 1024 * 64,
    shell: codexCommand === "codex",
  });
  fs.writeFileSync(
    timingPath,
    JSON.stringify(
      {
        status: result.status,
        signal: result.signal,
        error: result.error ? String(result.error) : null,
        codex_command: codexCommand,
        elapsed_seconds: Number(((Date.now() - startedAt) / 1000).toFixed(3)),
        stdout_tail: (result.stdout || "").slice(-4000),
        stderr_tail: (result.stderr || "").slice(-4000),
      },
      null,
      2,
    ),
    "utf8",
  );
  if (result.status !== 0) {
    throw new Error(`Codex parse failed with status ${result.status}; see ${timingPath}`);
  }
}

async function main() {
  const args = parseArgs(process.argv);
  const root = repoRootFromScript();
  const imageDir = path.resolve(root, args["image-dir"] || "inputs/limit_up_images");
  const csvDir = path.resolve(root, args["csv-dir"] || "inputs/limit_up");
  const runDir = path.resolve(root, args["run-dir"] || "test/hot_review_parse_runs");
  const model = args.model || "gpt-5.5";
  const reasoningEffort = args["reasoning-effort"] || "medium";
  const httpAttempts = Number(args["http-attempts"] || DEFAULT_HTTP_ATTEMPTS);
  const httpTimeoutMs = Number(args["http-timeout-ms"] || DEFAULT_HTTP_TIMEOUT_MS);
  const parseAttempts = Number(args["parse-attempts"] || DEFAULT_PARSE_ATTEMPTS);

  ensureDir(imageDir);
  ensureDir(csvDir);
  ensureDir(runDir);

  const runDate = args["run-date"] || todayInShanghai();
  if (!args["no-trading-day-gate"]) {
    const status = tradingDayStatus(root, runDate);
    if (!status.is_trading_day) {
      console.log(JSON.stringify({ status: "skipped_non_trading_day", ...status }));
      return;
    }
  }

  let rawDate = args.date ? rawDateFromIso(args.date) : null;
  let updated = null;
  if (!rawDate) {
    const json = await fetchJson(API_DATES, { attempts: httpAttempts, timeoutMs: httpTimeoutMs });
    const list = json?.data?.date_list;
    if (!Array.isArray(list) || list.length === 0) throw new Error("No date_list returned from 10jqka API");
    rawDate = String(list[0].date);
    updated = list[0].updated || null;
  }
  const tradeDate = formatRawDate(rawDate);
  const imagePath = path.join(imageDir, `hot_review_${tradeDate}.png`);
  const csvPath = path.join(csvDir, `limit_up_${tradeDate}.csv`);

  if (!fs.existsSync(imagePath) || args["force-download"]) {
    await downloadImage(API_IMAGE(rawDate), imagePath, { attempts: httpAttempts, timeoutMs: httpTimeoutMs });
  }

  if (fs.existsSync(csvPath) && !args.force) {
    console.log(
      JSON.stringify({
        status: "skipped_existing_csv",
        trade_date: tradeDate,
        updated,
        image_path: imagePath,
        csv_path: csvPath,
      }),
    );
    return;
  }

  let rows = null;
  let thisRunDir = null;
  let lastError = null;
  for (let attempt = 1; attempt <= parseAttempts; attempt += 1) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    thisRunDir = path.join(runDir, `${tradeDate}_${stamp}_attempt${attempt}`);
    ensureDir(thisRunDir);
    const promptPath = path.join(thisRunDir, "parse_prompt.md");
    const jsonPath = path.join(thisRunDir, "parsed_rows.json");
    const timingPath = path.join(thisRunDir, "parse_timing.json");
    fs.writeFileSync(promptPath, buildParsePrompt({ imagePath, tradeDate, outputJsonPath: jsonPath }), "utf8");
    try {
      runCodexParse({
        promptPath,
        outputPath: jsonPath,
        timingPath,
        cwd: root,
        model,
        reasoningEffort,
      });
      rows = validateRows(extractJson(fs.readFileSync(jsonPath, "utf8")), tradeDate);
      break;
    } catch (error) {
      lastError = error;
      if (attempt === parseAttempts) {
        throw new Error(`Unable to parse image after ${parseAttempts} attempt(s): ${error.message}`);
      }
    }
  }
  if (!rows) throw lastError || new Error("Unable to parse image");
  writeCsv(rows, csvPath);

  console.log(
    JSON.stringify({
      status: "ok",
      trade_date: tradeDate,
      updated,
      image_path: imagePath,
      csv_path: csvPath,
      rows: rows.length,
      parse_run_dir: thisRunDir,
    }),
  );
}

main().catch((error) => {
  console.error(error.stack || String(error));
  process.exit(1);
});
