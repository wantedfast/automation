#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const DEFAULT_CONFIG = "tools/theme_summary_config.json";
const MAINBOARD_PREFIXES = ["000", "001", "002", "003", "600", "601", "603", "605"];
const NON_MAINBOARD_PREFIXES = ["300", "301", "688", "689", "8", "9"];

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

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function normalizeCode(value) {
  return String(value ?? "").trim().padStart(6, "0");
}

function isMainboardCode(value) {
  const code = normalizeCode(value);
  return /^\d{6}$/.test(code) && MAINBOARD_PREFIXES.some((prefix) => code.startsWith(prefix));
}

function marketSegment(value) {
  const code = normalizeCode(value);
  if (/^(000|001|002|003)/.test(code)) return "sz_mainboard";
  if (/^(600|601|603|605)/.test(code)) return "sh_mainboard";
  if (/^(300|301)/.test(code)) return "chinext";
  if (/^(688|689)/.test(code)) return "star";
  if (/^(8|9|4)/.test(code)) return "bse_or_neeq";
  return "other_non_mainboard";
}

function numericOpenChange(row) {
  const value = Number(row?.today_open_change_pct);
  return Number.isFinite(value) ? value : null;
}

function byOpenChangeDescThenCode(a, b) {
  const aChange = numericOpenChange(a);
  const bChange = numericOpenChange(b);
  if (aChange == null && bChange == null) return String(a.code ?? "").localeCompare(String(b.code ?? ""));
  if (aChange == null) return 1;
  if (bChange == null) return -1;
  if (bChange !== aChange) return bChange - aChange;
  return String(a.code ?? "").localeCompare(String(b.code ?? ""));
}

function inferTradeDate(pack2Path, rows) {
  const fromName = path.basename(pack2Path).match(/(\d{4}-\d{2}-\d{2})/);
  if (fromName) return fromName[1];
  return rows.find((row) => row?.quote_date)?.quote_date || "unknown";
}

function shortTheme(theme) {
  const text = String(theme || "");
  return text.split(/[：:]/)[0] || text;
}

function toCsv(rows) {
  const headers = Object.keys(rows[0] || {});
  const esc = (value) => {
    const text = value == null ? "" : String(value);
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return [headers.join(","), ...rows.map((row) => headers.map((key) => esc(row[key])).join(","))].join("\n");
}

function admittedThemes(themeGate) {
  if (Array.isArray(themeGate?.stock_judge_gate?.only_allow_themes)) {
    return themeGate.stock_judge_gate.only_allow_themes.map(String);
  }
  return (themeGate?.admitted_themes || []).map((item) => String(item.theme || "")).filter(Boolean);
}

function collectThemeGateCodes(themeGate) {
  const leaders = new Set();
  const anchors = new Set();
  for (const theme of themeGate?.admitted_themes || []) {
    for (const row of theme.leader_candidates || []) leaders.add(normalizeCode(row.code));
    for (const row of theme.emotion_anchors || []) anchors.add(normalizeCode(row.code));
  }
  for (const code of themeGate?.stock_judge_gate?.must_evaluate_codes || []) leaders.add(normalizeCode(code));
  for (const code of themeGate?.stock_judge_gate?.emotion_anchor_codes || []) anchors.add(normalizeCode(code));
  return { leaders, anchors };
}

function rowKey(row) {
  return normalizeCode(row.code);
}

function addPoolRow(pool, row, source, priority, extra = {}) {
  const code = rowKey(row);
  const existing = pool.get(code);
  const next = {
    ...row,
    ...extra,
    code,
    theme: shortTheme(row.theme),
    market_segment: marketSegment(code),
    stock_judge_pool: "mainboard",
  };
  if (!existing) {
    pool.set(code, { ...next, pool_sources: [source], pool_priority: priority });
    return;
  }
  existing.pool_sources = [...new Set([...existing.pool_sources, source])];
  existing.pool_priority = Math.min(existing.pool_priority, priority);
  if (extra.emotion_anchor_only) existing.emotion_anchor_only = true;
  if (extra.negative_feedback_sample) existing.negative_feedback_sample = true;
}

function buildStockJudgePool(pack2Path, themeGatePath, configPath, outDir) {
  const pack2Rows = readJson(pack2Path);
  if (!Array.isArray(pack2Rows)) throw new Error(`Pack2 must be a JSON array: ${pack2Path}`);
  const themeGate = readJson(themeGatePath);
  const config = readJson(configPath);
  const poolConfig = config.stock_judge_pool || {};
  const topN = Number(poolConfig.top_n_by_open_change || 50);
  const perThemeTopN = Number(poolConfig.per_admitted_theme_top_n || 5);
  const maxPoolSize = Number(poolConfig.max_stock_judge_pool_size || 80);

  const tradeDate = inferTradeDate(pack2Path, pack2Rows);
  const allowedThemes = new Set(admittedThemes(themeGate));
  const { leaders, anchors } = collectThemeGateCodes(themeGate);
  const admittedRows = pack2Rows
    .map((row) => ({ ...row, code: normalizeCode(row.code), theme: shortTheme(row.theme) }))
    .filter((row) => allowedThemes.has(row.theme));
  const enrichedRows = pack2Rows.map((row) => ({
    ...row,
    code: normalizeCode(row.code),
    theme: shortTheme(row.theme),
    market_segment: marketSegment(row.code),
    stock_judge_pool: isMainboardCode(row.code) ? "mainboard" : "excluded_non_mainboard",
  }));
  const mainboardRows = enrichedRows.filter((row) => row.stock_judge_pool === "mainboard");
  const nonMainboardRows = enrichedRows.filter((row) => row.stock_judge_pool !== "mainboard");
  const admittedMainboardRows = mainboardRows.filter((row) => allowedThemes.has(row.theme));
  const pool = new Map();

  for (const row of mainboardRows.filter((row) => leaders.has(row.code))) {
    addPoolRow(pool, row, "theme_gate_leader_candidate", 1, { must_evaluate: true, emotion_anchor_only: anchors.has(row.code) });
  }
  for (const theme of allowedThemes) {
    const rows = admittedMainboardRows.filter((row) => row.theme === theme).sort(byOpenChangeDescThenCode).slice(0, perThemeTopN);
    for (const row of rows) addPoolRow(pool, row, "admitted_theme_top_open_change", 2, { must_evaluate: leaders.has(row.code) });
  }
  for (const row of admittedMainboardRows.filter((row) => Number(row.today_open_change_pct) <= -0.5 || row.is_nuke_open === "yes")) {
    addPoolRow(pool, row, "mainboard_negative_feedback_sample", 3, { negative_feedback_sample: true });
  }
  for (const row of mainboardRows.filter((row) => anchors.has(row.code))) {
    addPoolRow(pool, row, "theme_gate_emotion_anchor", 4, { emotion_anchor_only: true });
  }
  for (const row of mainboardRows.sort(byOpenChangeDescThenCode).slice(0, topN)) {
    addPoolRow(pool, row, "mainboard_top_open_change", 5, {
      emotion_anchor_only: anchors.has(row.code) || row.is_limit_up_open === "yes" || row.is_one_price === "yes" || Number(row.today_open_change_pct) >= 9.5,
    });
  }

  const allRows = [...pool.values()].sort((a, b) => {
    if (a.pool_priority !== b.pool_priority) return a.pool_priority - b.pool_priority;
    return byOpenChangeDescThenCode(a, b);
  });
  const selectedRows = allRows.slice(0, maxPoolSize);
  const selectedCodes = new Set(selectedRows.map((row) => row.code));
  const excludedNonMainboard = nonMainboardRows.map((row) => ({
    code: row.code,
    name: row.name,
    theme: row.theme,
    market_segment: row.market_segment,
    today_open_change_pct: row.today_open_change_pct,
    excluded_reason: NON_MAINBOARD_PREFIXES.some((prefix) => row.code.startsWith(prefix))
      ? "non_mainboard_prefix"
      : "not_mainboard_prefix",
  }));

  fs.mkdirSync(outDir, { recursive: true });
  const jsonPath = path.join(outDir, `stock_judge_pool_${tradeDate}.json`);
  const csvPath = path.join(outDir, `stock_judge_pool_${tradeDate}.csv`);
  const metaPath = path.join(outDir, `stock_judge_pool_${tradeDate}.meta.json`);
  const filteredPath = path.join(outDir, `filtered_out_non_mainboard_${tradeDate}.json`);

  const meta = {
    trade_date: tradeDate,
    source_pack2: path.resolve(pack2Path),
    theme_gate_result: path.resolve(themeGatePath),
    output_json: jsonPath,
    output_csv: csvPath,
    mainboard_prefixes: MAINBOARD_PREFIXES,
    allowed_themes: [...allowedThemes],
    total_count: pack2Rows.length,
    full_market_mainboard_count: mainboardRows.length,
    admitted_mainboard_count: admittedMainboardRows.length,
    pool_before_limit_count: allRows.length,
    pool_after_limit_count: selectedRows.length,
    max_stock_judge_pool_size: maxPoolSize,
    selected_codes_count: selectedCodes.size,
    emotion_anchor_only_count: selectedRows.filter((row) => row.emotion_anchor_only).length,
    must_evaluate_count: selectedRows.filter((row) => row.must_evaluate).length,
    excluded_non_mainboard_count: excludedNonMainboard.length,
    excluded_by_segment: excludedNonMainboard.reduce((acc, row) => {
      acc[row.market_segment] = (acc[row.market_segment] || 0) + 1;
      return acc;
    }, {}),
    rule:
      "Stock Judge Pool = admitted theme mainboard leaders + per-theme mainboard top rows + mainboard negative samples + mainboard emotion anchors + full-market mainboard top open-change rows; non-mainboard rows are excluded from Stock Judge selection.",
  };

  fs.writeFileSync(jsonPath, JSON.stringify(selectedRows, null, 2), "utf8");
  fs.writeFileSync(csvPath, toCsv(selectedRows), "utf8");
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf8");
  fs.writeFileSync(filteredPath, JSON.stringify(excludedNonMainboard, null, 2), "utf8");
  return { ...meta, filtered_out_non_mainboard: filteredPath };
}

function main() {
  const args = parseArgs(process.argv);
  if (!args.pack2 || !args["theme-gate"]) {
    console.error(
      "Usage: node tools/build_stock_judge_pool.mjs --pack2 pack2_YYYY-MM-DD.json --theme-gate theme_result.json [--config tools/theme_summary_config.json] [--out-dir .]",
    );
    process.exit(2);
  }
  const outDir = path.resolve(args["out-dir"] || path.dirname(path.resolve(args.pack2)));
  const meta = buildStockJudgePool(path.resolve(args.pack2), path.resolve(args["theme-gate"]), path.resolve(args.config || DEFAULT_CONFIG), outDir);
  console.log(JSON.stringify(meta, null, 2));
}

main();
