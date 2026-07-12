#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const RUNTIME_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INPUT_DIR = path.join(RUNTIME_DIR, "inputs");
const LIMIT_UP_INPUT_DIR = path.join(INPUT_DIR, "limit_up");
const PROMPT_INPUT_DIR = path.join(INPUT_DIR, "prompts");
const DEFAULT_WEBHOOK_URL = "";
const DEFAULT_PROMPT_DIR = PROMPT_INPUT_DIR;
const THEME_PROMPT = path.join(DEFAULT_PROMPT_DIR, "theme_strength_judge_prompt.md");
const STOCK_PROMPT = path.join(DEFAULT_PROMPT_DIR, "stock_strength_judge_prompt.md");
const DEFAULT_CONFIG = path.join(RUNTIME_DIR, "tools", "theme_summary_config.json");
const TRADE_CALENDAR_FILE = path.join(RUNTIME_DIR, "tools", "a_share_trade_calendar_2026.json");
const MAINBOARD_PREFIXES = ["000", "001", "002", "003", "600", "601", "603", "605"];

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

function shanghaiTimestamp(date = new Date()) {
  const p = shanghaiParts(date);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second} Asia/Shanghai`;
}

function compactTimestamp(date = new Date()) {
  const p = shanghaiParts(date);
  return `${p.year}${p.month}${p.day}-${p.hour}${p.minute}${p.second}`;
}

function inferTradeDate(filePath, rows) {
  const fromName = path.basename(filePath).match(/(\d{4}-\d{2}-\d{2})/);
  if (fromName) return fromName[1];
  return rows.find((row) => row?.quote_date)?.quote_date || "unknown";
}

function weekdayInShanghai(dateStr) {
  const [year, month, day] = dateStr.split("-").map(Number);
  const utcNoon = new Date(Date.UTC(year, month - 1, day, 4, 0, 0));
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai",
    weekday: "short",
  }).format(utcNoon);
}

function tradingDayStatus(dateStr) {
  const calendar = readJson(TRADE_CALENDAR_FILE);
  const weekday = weekdayInShanghai(dateStr);
  const isWeekend = weekday === "Sat" || weekday === "Sun";
  const isClosed = new Set(calendar.closed_dates || []).has(dateStr);
  return !isWeekend && !isClosed;
}

function addDays(dateStr, deltaDays) {
  const [year, month, day] = dateStr.split("-").map(Number);
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays, 0, 0, 0));
  return d.toISOString().slice(0, 10);
}

function previousTradingDay(dateStr) {
  let candidate = addDays(dateStr, -1);
  for (let i = 0; i < 14; i += 1) {
    if (tradingDayStatus(candidate)) return candidate;
    candidate = addDays(candidate, -1);
  }
  throw new Error(`Unable to determine previous trading day for ${dateStr}`);
}

function defaultSourceCsvForTradeDate(tradeDate) {
  const pack1Date = previousTradingDay(tradeDate);
  return path.join(LIMIT_UP_INPUT_DIR, `limit_up_${pack1Date}.csv`);
}

function normalizeCode(value) {
  return String(value ?? "").trim().padStart(6, "0");
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf8");
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (value == null || value === "") return [];
  return [String(value)];
}

function runNode(script, args, options = {}) {
  const startedAt = Date.now();
  const result = spawnSync("node", [script, ...args], {
    cwd: process.cwd(),
    env: { ...process.env, ...(options.env || {}) },
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 64,
  });
  const elapsed_seconds = Number(((Date.now() - startedAt) / 1000).toFixed(3));
  return { ...result, elapsed_seconds };
}

function assertOk(result, label) {
  if (result.status !== 0) {
    throw new Error(`${label} failed with status ${result.status}\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`);
  }
}

function isMainboardCode(value) {
  const code = normalizeCode(value);
  return /^\d{6}$/.test(code) && MAINBOARD_PREFIXES.some((prefix) => code.startsWith(prefix));
}

function selectedLists(stockResult) {
  return [
    ["top5_strong_stocks", stockResult.top5_strong_stocks],
    ["top5_avoid_stocks", stockResult.top5_avoid_stocks],
  ];
}

function validateThemeGateResult(themeResult) {
  const failures = [];
  const admitted = themeResult?.admitted_themes;
  const excluded = themeResult?.excluded_themes;
  const gate = themeResult?.stock_judge_gate;
  if (!Array.isArray(admitted)) failures.push({ field: "admitted_themes", reason: "missing_or_not_array" });
  else if (admitted.length < 1 || admitted.length > 5) failures.push({ field: "admitted_themes", reason: "must_have_1_to_5_items" });
  if (!Array.isArray(excluded)) failures.push({ field: "excluded_themes", reason: "missing_or_not_array" });
  if (!gate || typeof gate !== "object") failures.push({ field: "stock_judge_gate", reason: "missing_or_not_object" });
  else if (!Array.isArray(gate.only_allow_themes) || gate.only_allow_themes.length < 1) {
    failures.push({ field: "stock_judge_gate.only_allow_themes", reason: "missing_or_empty" });
  }
  for (const [index, theme] of (admitted || []).entries()) {
    if (!theme.theme) failures.push({ field: `admitted_themes[${index}].theme`, reason: "missing" });
    if (!Array.isArray(theme.leader_candidates)) failures.push({ field: `admitted_themes[${index}].leader_candidates`, reason: "missing_or_not_array" });
    if (!Array.isArray(theme.emotion_anchors)) failures.push({ field: `admitted_themes[${index}].emotion_anchors`, reason: "missing_or_not_array" });
  }
  return failures;
}

function validateStockResult(stockResult, stockPool) {
  const allowedCodes = new Set(stockPool.map((row) => normalizeCode(row.code)));
  const emotionAnchorCodes = new Set(
    stockPool
      .filter(
        (row) =>
          row.emotion_anchor_only ||
          row.is_limit_up_open === "yes" ||
          row.is_one_price === "yes" ||
          Number(row.today_open_change_pct) >= 9.5,
      )
      .map((row) => normalizeCode(row.code)),
  );
  const failures = [];
  for (const [listName, rows] of selectedLists(stockResult)) {
    if (!Array.isArray(rows)) {
      failures.push({ list: listName, code: "", name: "", reason: "missing_or_not_array" });
      continue;
    }
    for (const row of rows) {
      const code = normalizeCode(row?.code);
      if (!isMainboardCode(code)) failures.push({ list: listName, code, name: String(row?.name ?? ""), reason: "non_mainboard_code" });
      else if (!allowedCodes.has(code)) failures.push({ list: listName, code, name: String(row?.name ?? ""), reason: "not_in_stock_judge_pool" });
      else if (listName === "top5_strong_stocks" && emotionAnchorCodes.has(code)) {
        failures.push({ list: listName, code, name: String(row?.name ?? ""), reason: "emotion_anchor_or_limit_open_in_strong" });
      }
      const text = JSON.stringify(row);
      if (/(买入|卖出|目标价|仓位|满仓|半仓)/.test(text)) {
        failures.push({ list: listName, code, name: String(row?.name ?? ""), reason: "contains_trading_advice" });
      }
    }
  }
  return failures;
}

function buildThemeInput({ themePromptPath, sourceCsv, pack2Path, themeSummaryPath, outputPath, retry = false }) {
  const themePrompt = fs.readFileSync(themePromptPath, "utf8");
  const pack1 = fs.readFileSync(sourceCsv, "utf8");
  const pack2 = fs.readFileSync(pack2Path, "utf8");
  const themeSummary = fs.readFileSync(themeSummaryPath, "utf8");
  const input = [
    themePrompt,
    "",
    "---",
    "本次实际输入从这里开始；必须覆盖 prompt 中任何示例或旧输入。",
    "",
    "## Pack1 昨日涨停题材 Pack CSV",
    "```csv",
    pack1,
    "```",
    "",
    "## Pack2 今日 09:25 全市场集合竞价 Pack JSON",
    "```json",
    pack2,
    "```",
    "",
    "## theme_summary_pack 代码统计结果",
    "Theme Gate Judge 必须优先使用下面的代码统计；LLM 不得重新手算高开/低开/负反馈数量。",
    "```json",
    themeSummary,
    "```",
    "",
    retry
      ? "## 上一次输出失败原因\n上一次输出没有使用新 PRD 的 Theme Gate JSON schema。必须废弃旧的 theme_rankings / global_stock_judge_instruction / no-code experiment 格式。"
      : "",
    "## 新 PRD schema 覆盖规则",
    "无论原始 prompt 中是否存在旧 schema，本次最终输出必须使用新 PRD 的 Theme Gate Judge JSON schema：summary、admitted_themes、excluded_themes、stock_judge_gate、data_limit、warnings。",
    "admitted_themes 正常 2-4 个，最多 5 个；每个 admitted theme 必须包含 leader_candidates 和 emotion_anchors 数组。",
    "stock_judge_gate.only_allow_themes 必须等于 admitted_themes 的 theme 列表；must_evaluate_codes 来自 admitted_themes.leader_candidates.code；emotion_anchor_codes 来自 admitted_themes.emotion_anchors.code。",
    "禁止输出 theme_rankings、core_watchlist、avoid_watchlist、global_stock_judge_instruction 这种旧格式。",
    "禁止长篇研报，禁止选择个股 Top5。",
    "只输出合法 JSON，不要 markdown，不要 JSON 外解释。",
  ].join("\n");
  fs.writeFileSync(outputPath, input, "utf8");
}

function buildStockInput({ stockPromptPath, themeResultPath, stockPoolPath, allowedCodes, emotionAnchorOnlyCodes, outputPath, retry = false }) {
  const stockPrompt = fs.readFileSync(stockPromptPath, "utf8");
  const theme = fs.readFileSync(themeResultPath, "utf8");
  const stockPool = fs.readFileSync(stockPoolPath, "utf8");
  const retryWarning = retry
    ? [
        "## 上一次输出失败原因",
        "上一次 Stock Judge 输出不满足主板池、allowed_codes 或 emotion_anchor_only 规则；本次必须只从 stock_judge_pool 中选择。",
        "",
      ].join("\n")
    : "";
  const input = [
    stockPrompt,
    "",
    "---",
    "本次实际输入从这里开始；必须覆盖 prompt 中任何示例或旧输入。",
    "",
    retryWarning,
    "## 硬性候选池规则",
    "top5_strong_stocks 和 top5_avoid_stocks 的每一个 code 都必须来自下面 stock_judge_pool 的 code。",
    "Theme Gate Result 里出现但不在 stock_judge_pool 的股票，只能作为题材背景，不得写入 top5_strong_stocks 或 top5_avoid_stocks。",
    "禁止使用全市场 Pack2 作为个股候选池。禁止选择 300/301/688/689/8/9 开头股票。",
    "emotion_anchor_only / 涨停开 / 一字 / 接近涨停开股票不得进入 top5_strong_stocks。",
    "允许候选 code 列表：",
    JSON.stringify(allowedCodes),
    "emotion_anchor_only code 列表：",
    JSON.stringify(emotionAnchorOnlyCodes),
    "",
    "## 第一阶段新生成 Theme Gate Result JSON",
    "```json",
    theme,
    "```",
    "",
    "## Stock Judge Pool 主板-only JSON",
    "```json",
    stockPool,
    "```",
    "",
    "只输出合法 JSON，不要 markdown，不要 JSON 外解释；不得输出买入、卖出、目标价、仓位建议。",
  ].join("\n");
  fs.writeFileSync(outputPath, input, "utf8");
}

function compactThemeGate(themeResult) {
  const admitted = Array.isArray(themeResult?.admitted_themes) ? themeResult.admitted_themes : [];
  const excluded = Array.isArray(themeResult?.excluded_themes) ? themeResult.excluded_themes : [];
  const orderedAdmitted = [...admitted].sort((a, b) => Number(a.priority || 999) - Number(b.priority || 999));
  return {
    type: "compact_gate",
    admitted_themes: orderedAdmitted.map((item) => ({
      theme: item.theme,
      priority: item.priority,
      confidence: item.confidence,
      theme_level: item.theme_level,
      theme_status: item.theme_status,
      leader_candidates: Array.isArray(item.leader_candidates) ? item.leader_candidates.slice(0, 8) : [],
      emotion_anchors: Array.isArray(item.emotion_anchors) ? item.emotion_anchors.slice(0, 8) : [],
    })),
    excluded_theme_count: excluded.length,
    excluded_themes: excluded.slice(0, 12).map((item) => ({
      theme: item.theme,
      reason: item.reason || item.exclude_reason || item.negative_feedback || "",
    })),
    strongest_theme: orderedAdmitted[0]?.theme || "",
    stock_judge_gate: themeResult?.stock_judge_gate || {},
  };
}

async function postWebhook(body, dryRun) {
  const startedAt = Date.now();
  if (dryRun) {
    return { ok: true, dry_run: true, elapsed_seconds: Number(((Date.now() - startedAt) / 1000).toFixed(3)), attempts: [] };
  }
  const url = process.env.A_STOCK_OPEN_AUCTION_WEBHOOK_URL || DEFAULT_WEBHOOK_URL;
  const token = process.env.A_STOCK_OPEN_AUCTION_WEBHOOK_TOKEN || process.env.AUCTION_STRENGTH_SECRET || process.env.WEBHOOK_SECRET;
  if (!url) throw new Error("Missing webhook URL. Set A_STOCK_OPEN_AUCTION_WEBHOOK_URL.");
  if (!token) throw new Error("Missing webhook secret. Set A_STOCK_OPEN_AUCTION_WEBHOOK_TOKEN.");
  const attempts = [];
  for (let i = 1; i <= 3; i += 1) {
    try {
      const headers = { "content-type": "application/json" };
      if (token) headers["x-auction-strength-secret"] = token;
      const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
      const text = await res.text();
      attempts.push({ attempt: i, status: res.status, ok: res.ok, body: text.slice(0, 2000) });
      if (res.ok) break;
    } catch (error) {
      attempts.push({ attempt: i, error: String(error) });
    }
    if (i < 3) await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  return { ok: attempts.some((attempt) => attempt.ok), dry_run: false, url, elapsed_seconds: Number(((Date.now() - startedAt) / 1000).toFixed(3)), attempts };
}

function sanitizeWarnings(values) {
  const blocked = /(不要输出个股|禁止选择个股|禁止长篇研报|只输出合法 JSON|markdown|schema|prompt|示例|旧输入)/i;
  return [...new Set(asArray(values).map((item) => String(item || "").trim()).filter((item) => item && !blocked.test(item)))];
}

async function main() {
  const args = parseArgs(process.argv);
  const startedAt = Date.now();
  const outDir = path.resolve(args["out-dir"] || path.join("test", "e2e_runs", `auction-chain-${compactTimestamp()}`));
  fs.mkdirSync(outDir, { recursive: true });

  let pack2Path = args.pack2 ? path.resolve(args.pack2) : null;
  let prearmMeta = null;
  const prearmStartedAt = Date.now();
  if (!pack2Path) {
    const prearm = runNode("tools/prearm_auction_925.mjs", [], {
      env: {
        AUCTION_OUT_DIR: outDir,
        ...(args["trade-date"] ? { TRADE_DATE: args["trade-date"] } : {}),
      },
    });
    assertOk(prearm, "prearm");
    prearmMeta = JSON.parse(prearm.stdout);
    if (prearmMeta.status === "non_trading_day") {
      writeJson(path.join(outDir, "runner_result.json"), { status: "non_trading_day", prearm: prearmMeta });
      console.log(JSON.stringify({ status: "non_trading_day", out_dir: outDir }, null, 2));
      return;
    }
    pack2Path = prearmMeta.output_json;
  }
  const prearmElapsedSeconds = Number(((Date.now() - prearmStartedAt) / 1000).toFixed(3));

  const pack2Rows = readJson(pack2Path);
  const tradeDate = args["trade-date"] || inferTradeDate(pack2Path, pack2Rows);
  const runId = args["run-id"] || `auction_chain_${tradeDate}_${compactTimestamp()}`;
  const sourceCsv = path.resolve(args["source-csv"] || prearmMeta?.source_csv || defaultSourceCsvForTradeDate(tradeDate));
  const configPath = path.resolve(args.config || DEFAULT_CONFIG);

  const themeSummaryBuild = runNode("tools/build_theme_summary_pack.mjs", [
    "--pack1",
    sourceCsv,
    "--pack2",
    pack2Path,
    "--config",
    configPath,
    "--out",
    path.join(outDir, `theme_summary_pack_${tradeDate}.json`),
  ]);
  assertOk(themeSummaryBuild, "build_theme_summary_pack");
  const themeSummaryMeta = JSON.parse(themeSummaryBuild.stdout);
  const themeSummaryPath = themeSummaryMeta.output;

  const themeAttempts = [];
  let themeResultPath = null;
  let themeResult = null;
  let themeTiming = null;
  let themeValidationFailures = [];
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const themeInputPath = path.join(outDir, `theme_input_${runId}_attempt${attempt}.md`);
    const attemptThemeResultPath = path.join(outDir, `theme_result_${runId}_attempt${attempt}.json`);
    const themeTimingPath = path.join(outDir, `theme_timing_${runId}_attempt${attempt}.json`);
    buildThemeInput({
      themePromptPath: args["theme-prompt"] || THEME_PROMPT,
      sourceCsv,
      pack2Path,
      themeSummaryPath,
      outputPath: themeInputPath,
      retry: attempt > 1,
    });
    const themeRun = runNode("tools/run_codex_prompt_file.mjs", [
      "--input",
      themeInputPath,
      "--output",
      attemptThemeResultPath,
      "--timing",
      themeTimingPath,
      ...(args.model ? ["--model", args.model] : []),
      ...(args["theme-reasoning-effort"] ? ["--reasoning-effort", args["theme-reasoning-effort"]] : []),
    ]);
    assertOk(themeRun, `Theme Gate Judge attempt ${attempt}`);
    const attemptThemeResult = readJson(attemptThemeResultPath);
    const attemptThemeTiming = readJson(themeTimingPath);
    const failures = validateThemeGateResult(attemptThemeResult);
    themeAttempts.push({
      attempt,
      input: themeInputPath,
      output: attemptThemeResultPath,
      timing: themeTimingPath,
      elapsed_seconds: attemptThemeTiming.elapsed_seconds,
      validation_failures: failures,
    });
    if (failures.length === 0) {
      themeResultPath = attemptThemeResultPath;
      themeResult = attemptThemeResult;
      themeTiming = attemptThemeTiming;
      themeValidationFailures = [];
      break;
    }
    themeValidationFailures = failures;
  }
  if (!themeResultPath) {
    const failure = {
      status: "theme_gate_validation_failed",
      out_dir: outDir,
      theme_attempts: themeAttempts,
      validation_failures: themeValidationFailures,
    };
    writeJson(path.join(outDir, `runner_failure_${runId}.json`), failure);
    console.error(JSON.stringify(failure, null, 2));
    process.exit(1);
  }

  const poolBuild = runNode("tools/build_stock_judge_pool.mjs", [
    "--pack2",
    pack2Path,
    "--theme-gate",
    themeResultPath,
    "--config",
    configPath,
    "--out-dir",
    outDir,
  ]);
  assertOk(poolBuild, "build_stock_judge_pool");
  const poolMeta = JSON.parse(poolBuild.stdout);
  const stockPoolPath = poolMeta.output_json;
  const stockPool = readJson(stockPoolPath);
  const allowedCodes = stockPool.map((row) => normalizeCode(row.code));
  const emotionAnchorOnlyCodes = stockPool
    .filter((row) => row.emotion_anchor_only || row.is_limit_up_open === "yes" || row.is_one_price === "yes" || Number(row.today_open_change_pct) >= 9.5)
    .map((row) => normalizeCode(row.code));

  const stockAttempts = [];
  let acceptedStockPath = null;
  let stockResult = null;
  let validationFailures = [];
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const stockInputPath = path.join(outDir, `stock_input_${runId}_attempt${attempt}.md`);
    const stockResultPath = path.join(outDir, `stock_result_${runId}_attempt${attempt}.json`);
    const stockTimingPath = path.join(outDir, `stock_timing_${runId}_attempt${attempt}.json`);
    buildStockInput({
      stockPromptPath: args["stock-prompt"] || STOCK_PROMPT,
      themeResultPath,
      stockPoolPath,
      allowedCodes,
      emotionAnchorOnlyCodes,
      outputPath: stockInputPath,
      retry: attempt > 1,
    });
    const stockRun = runNode("tools/run_codex_prompt_file.mjs", [
      "--input",
      stockInputPath,
      "--output",
      stockResultPath,
      "--timing",
      stockTimingPath,
      ...(args.model ? ["--model", args.model] : []),
      ...(args["stock-reasoning-effort"] ? ["--reasoning-effort", args["stock-reasoning-effort"]] : []),
    ]);
    assertOk(stockRun, `Stock Judge attempt ${attempt}`);
    const attemptStockResult = readJson(stockResultPath);
    const attemptTiming = readJson(stockTimingPath);
    const failures = validateStockResult(attemptStockResult, stockPool);
    stockAttempts.push({
      attempt,
      input: stockInputPath,
      output: stockResultPath,
      timing: stockTimingPath,
      elapsed_seconds: attemptTiming.elapsed_seconds,
      validation_failures: failures,
    });
    if (failures.length === 0) {
      acceptedStockPath = stockResultPath;
      stockResult = attemptStockResult;
      validationFailures = [];
      break;
    }
    validationFailures = failures;
  }
  if (!acceptedStockPath) {
    const failure = {
      status: "stock_validation_failed",
      out_dir: outDir,
      allowed_codes: allowedCodes,
      emotion_anchor_only_codes: emotionAnchorOnlyCodes,
      stock_attempts: stockAttempts,
      validation_failures: validationFailures,
    };
    writeJson(path.join(outDir, `runner_failure_${runId}.json`), failure);
    console.error(JSON.stringify(failure, null, 2));
    process.exit(1);
  }

  const analysisTime = shanghaiTimestamp();
  stockResult.analysis_time = analysisTime;
  writeJson(acceptedStockPath, stockResult);

  const stockJudgeElapsedSeconds = Number(stockAttempts.reduce((sum, attempt) => sum + Number(attempt.elapsed_seconds || 0), 0).toFixed(3));
  const dataLimit = [
    ...asArray(themeResult.data_limit),
    ...asArray(themeResult.summary?.data_limit),
    ...asArray(stockResult.summary?.data_limit),
    "缺竞价成交额",
    "缺竞价封单金额",
    "缺量比",
    "缺未匹配量和盘口深度",
    "实时 open 字段代理 09:25 集合竞价价",
  ];
  const warnings = sanitizeWarnings([
    ...(themeResult.warnings || []),
    ...(args["dry-run-webhook"] ? ["Dry-run webhook mode: no production POST was sent."] : []),
    "Stock Judge selected lists were validated against code-built stock_judge_pool.",
  ]);
  const debugEnabled = Boolean(args["debug-theme-result"]);

  const webhookBody = {
    trade_date: stockResult.trade_date || tradeDate,
    analysis_time: shanghaiTimestamp(),
    summary: stockResult.summary,
    top5_strong_stocks: stockResult.top5_strong_stocks || [],
    top5_avoid_stocks: stockResult.top5_avoid_stocks || [],
    emotion_anchors: stockResult.emotion_anchors || [],
    global_conclusion: stockResult.global_conclusion || {},
    theme_gate_result: compactThemeGate(themeResult),
    run_date: tradeDate,
    source_csv: sourceCsv,
    quote_provider: prearmMeta?.quote_provider || (args.pack2 ? "provided_pack2" : "unknown"),
    quote_fetch_elapsed_seconds: prearmMeta?.elapsed_seconds ?? 0,
    theme_summary_elapsed_seconds: themeSummaryBuild.elapsed_seconds,
      theme_judge_elapsed_seconds: Number(themeAttempts.reduce((sum, attempt) => sum + Number(attempt.elapsed_seconds || 0), 0).toFixed(3)),
    stock_pool_elapsed_seconds: poolBuild.elapsed_seconds,
    stock_judge_elapsed_seconds: stockJudgeElapsedSeconds,
    timings: {
      prearm_elapsed_seconds: prearmElapsedSeconds,
      quote_fetch_elapsed_seconds: prearmMeta?.elapsed_seconds ?? 0,
      theme_summary_elapsed_seconds: themeSummaryBuild.elapsed_seconds,
      theme_judge_elapsed_seconds: Number(themeAttempts.reduce((sum, attempt) => sum + Number(attempt.elapsed_seconds || 0), 0).toFixed(3)),
      stock_pool_elapsed_seconds: poolBuild.elapsed_seconds,
      stock_judge_elapsed_seconds: stockJudgeElapsedSeconds,
    },
    data_limit: [...new Set(dataLimit)],
    warnings,
    ...(debugEnabled
      ? {
          debug: {
            theme_summary_pack: readJson(themeSummaryPath),
            theme_gate_full_result: themeResult,
            stock_judge_pool: stockPool,
            stock_judge_pool_meta: poolMeta,
            filtered_out_non_mainboard: readJson(poolMeta.filtered_out_non_mainboard),
          },
        }
      : {}),
  };
  const bodyPath = path.join(outDir, `webhook_body_${runId}.json`);
  writeJson(bodyPath, webhookBody);

  const bodyFailures = validateStockResult({ top5_strong_stocks: webhookBody.top5_strong_stocks, top5_avoid_stocks: webhookBody.top5_avoid_stocks }, stockPool);
  if (bodyFailures.length > 0) throw new Error(`Webhook body validation failed: ${JSON.stringify(bodyFailures)}`);

  const postResult = await postWebhook(webhookBody, Boolean(args["dry-run-webhook"]));
  const postPath = path.join(outDir, `webhook_post_${runId}.json`);
  writeJson(postPath, postResult);
  webhookBody.push_elapsed_seconds = postResult.elapsed_seconds;
  webhookBody.total_elapsed_seconds = Number(((Date.now() - startedAt) / 1000).toFixed(3));
  webhookBody.post_auction_elapsed_seconds = Number((webhookBody.total_elapsed_seconds - prearmElapsedSeconds).toFixed(3));
  webhookBody.timings.push_elapsed_seconds = webhookBody.push_elapsed_seconds;
  webhookBody.timings.total_elapsed_seconds = webhookBody.total_elapsed_seconds;
  webhookBody.timings.post_auction_elapsed_seconds = webhookBody.post_auction_elapsed_seconds;
  writeJson(bodyPath, webhookBody);

  const result = {
    ok: postResult.ok,
    dry_run_webhook: Boolean(args["dry-run-webhook"]),
    out_dir: outDir,
    trade_date: tradeDate,
    pack2: pack2Path,
    theme_summary_pack: themeSummaryPath,
    theme_result: themeResultPath,
    stock_judge_pool: stockPoolPath,
    allowed_codes_count: allowedCodes.length,
    emotion_anchor_only_codes_count: emotionAnchorOnlyCodes.length,
    stock_result: acceptedStockPath,
    webhook_body: bodyPath,
    webhook_post: postPath,
    timing: {
      prearm_elapsed_seconds: prearmElapsedSeconds,
      quote_fetch_elapsed_seconds: webhookBody.quote_fetch_elapsed_seconds,
      theme_summary_elapsed_seconds: webhookBody.theme_summary_elapsed_seconds,
      theme_judge_elapsed_seconds: webhookBody.theme_judge_elapsed_seconds,
      stock_pool_elapsed_seconds: webhookBody.stock_pool_elapsed_seconds,
      stock_judge_elapsed_seconds: webhookBody.stock_judge_elapsed_seconds,
      push_elapsed_seconds: webhookBody.push_elapsed_seconds,
      total_elapsed_seconds: webhookBody.total_elapsed_seconds,
      post_auction_elapsed_seconds: webhookBody.post_auction_elapsed_seconds,
    },
    stock_attempts: stockAttempts,
    theme_attempts: themeAttempts,
  };
  writeJson(path.join(outDir, `runner_result_${runId}.json`), result);
  console.log(JSON.stringify(result, null, 2));
  if (!postResult.ok) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
