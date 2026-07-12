#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RUNTIME_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LIMIT_UP_INPUT_DIR = path.join(RUNTIME_DIR, "inputs", "limit_up");
const DEFAULT_CONFIG = path.join(RUNTIME_DIR, "tools", "theme_summary_config.json");
const TRADE_CALENDAR_FILE = path.join(RUNTIME_DIR, "tools", "a_share_trade_calendar_2026.json");

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      args[arg.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
    }
  }
  return args;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function csvParse(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '"') {
      if (quoted && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else {
        quoted = !quoted;
      }
    } else if (c === "," && !quoted) {
      row.push(cell);
      cell = "";
    } else if ((c === "\n" || c === "\r") && !quoted) {
      if (c === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cell);
      if (row.some((v) => v !== "")) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += c;
    }
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

function parseCsvObjects(text) {
  const rows = csvParse(text);
  const headers = rows[0] || [];
  return rows.slice(1).map((row) => Object.fromEntries(headers.map((h, i) => [h, row[i] ?? ""])));
}

function normalizeCode(value) {
  return String(value ?? "").trim().padStart(6, "0");
}

function shortTheme(theme) {
  const text = String(theme || "");
  return text.split(/[：:]/)[0] || text;
}

const chineseBoard = new Map([
  ["首", 1],
  ["一", 1],
  ["二", 2],
  ["两", 2],
  ["三", 3],
  ["四", 4],
  ["五", 5],
  ["六", 6],
  ["七", 7],
  ["八", 8],
  ["九", 9],
  ["十", 10],
  ["é¦–", 1],
  ["ä¸€", 1],
  ["äºŒ", 2],
  ["ä¸¤", 2],
  ["ä¸‰", 3],
  ["å››", 4],
  ["äº”", 5],
  ["å…­", 6],
  ["ä¸ƒ", 7],
  ["å…«", 8],
  ["ä¹", 9],
  ["å", 10],
]);

function boardRank(board) {
  if (!board) return 0;
  const text = String(board);
  const digit = text.match(/\d+/);
  if (digit) return Number(digit[0]);
  if (text.includes("首板")) return 1;
  if (text.includes("十")) return 10;
  for (const [key, value] of chineseBoard) {
    if (text.includes(key)) return value;
  }
  return 0;
}

function timeSeconds(time) {
  const m = String(time || "").match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] || 0);
}

function pct(value) {
  if (value === "" || value == null || Number.isNaN(Number(value))) return null;
  return Number(value);
}

function ratio(count, total) {
  return total ? Number((count / total).toFixed(4)) : 0;
}

function avg(nums) {
  return nums.length ? Number((nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(2)) : 0;
}

function median(nums) {
  if (!nums.length) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Number(value.toFixed(2));
}

function stockView(row) {
  return {
    code: normalizeCode(row.code),
    name: row.name,
    yesterday_board: row.yesterday_board,
    yesterday_limit_time: row.yesterday_limit_time,
    today_open_change_pct: pct(row.today_open_change_pct),
    is_limit_up_open: row.is_limit_up_open,
    is_one_price: row.is_one_price,
    is_nuke_open: row.is_nuke_open,
    original_reason: row.original_reason || "",
  };
}

function markCandidate(row, label) {
  return { ...stockView(row), label };
}

function hasCapacityKeyword(row, config) {
  const text = `${row.name || ""}+${row.original_reason || ""}`;
  if ((config.manual_capacity_cores || []).includes(normalizeCode(row.code))) return true;
  return (config.capacity_core_keywords || []).some((keyword) => text.includes(keyword));
}

function addNegative(map, row, label, reasonCode) {
  const key = normalizeCode(row.code);
  const current = map.get(key);
  if (!current) {
    map.set(key, {
      code: key,
      name: row.name,
      label,
      yesterday_board: row.yesterday_board,
      yesterday_limit_time: row.yesterday_limit_time,
      today_open_change_pct: pct(row.today_open_change_pct),
      reason_code: reasonCode,
      labels: [label],
      reason_codes: [reasonCode],
      reasons: [{ label, reason_code: reasonCode }],
    });
    return;
  }
  if (current.reason_codes.includes(reasonCode)) return;
  current.labels.push(label);
  current.reason_codes.push(reasonCode);
  current.reasons.push({ label, reason_code: reasonCode });
}

function inferTradeDate(filePath, rows) {
  const fromName = path.basename(filePath || "").match(/(\d{4}-\d{2}-\d{2})/);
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

function defaultPack1ForTradeDate(tradeDate) {
  const pack1Date = previousTradingDay(tradeDate);
  return path.join(LIMIT_UP_INPUT_DIR, `limit_up_${pack1Date}.csv`);
}

function buildThemeSummary(pack2, config, sourceCsv, pack2Path) {
  const thresholds = config.thresholds;
  const byTheme = new Map();
  for (const row of pack2) {
    const theme = shortTheme(row.theme);
    if (!byTheme.has(theme)) byTheme.set(theme, []);
    byTheme.get(theme).push({ ...row, code: normalizeCode(row.code), theme });
  }

  const themes = [];
  for (const [theme, rows] of byTheme) {
    const total = rows.length;
    const changes = rows.map((row) => pct(row.today_open_change_pct)).filter((value) => value != null);
    const maxBoard = Math.max(0, ...rows.map((row) => boardRank(row.yesterday_board)));
    const leaders = rows.filter((row) => maxBoard > 0 && boardRank(row.yesterday_board) === maxBoard);
    const frontRows = rows.filter((row) => {
      const seconds = timeSeconds(row.yesterday_limit_time);
      return seconds != null && seconds < 10 * 3600;
    });
    const highBoards = rows.filter((row) => boardRank(row.yesterday_board) >= 2);
    const afternoonBoards = rows.filter((row) => {
      const seconds = timeSeconds(row.yesterday_limit_time);
      return seconds != null && seconds >= 13 * 3600;
    });
    const capacityCores = rows.filter((row) => hasCapacityKeyword(row, config));

    const isHigh = (row) => pct(row.today_open_change_pct) != null && pct(row.today_open_change_pct) >= thresholds.high_open_threshold;
    const isStrongHigh = (row) =>
      pct(row.today_open_change_pct) != null && pct(row.today_open_change_pct) >= thresholds.strong_high_open_threshold;
    const isFlat = (row) => {
      const change = pct(row.today_open_change_pct);
      return change != null && change >= thresholds.flat_open_lower && change <= thresholds.flat_open_upper;
    };
    const isLow = (row) => pct(row.today_open_change_pct) != null && pct(row.today_open_change_pct) < thresholds.low_open_threshold;
    const isStrongLow = (row) => pct(row.today_open_change_pct) != null && pct(row.today_open_change_pct) <= thresholds.strong_low_open_threshold;
    const isLimit = (row) => pct(row.today_open_change_pct) != null && pct(row.today_open_change_pct) >= thresholds.limit_open_threshold;
    const isWeakOrFlat = (row) => {
      const change = pct(row.today_open_change_pct);
      return change != null && change <= thresholds.flat_open_upper;
    };

    const negativeMap = new Map();
    for (const row of leaders) {
      if (isLow(row)) addNegative(negativeMap, row, "leader_negative_feedback", "leader_low_open");
    }
    for (const row of frontRows) {
      if (isLow(row)) addNegative(negativeMap, row, "front_row_negative_feedback", "front_row_low_open");
    }
    for (const row of highBoards) {
      if (isWeakOrFlat(row)) addNegative(negativeMap, row, "high_board_no_premium", "high_board_weak_open");
    }
    for (const row of afternoonBoards) {
      if (isLow(row)) addNegative(negativeMap, row, "afternoon_board_negative_feedback", "afternoon_board_low_open");
    }
    for (const row of rows) {
      if (isStrongLow(row)) addNegative(negativeMap, row, "strong_low_open_negative_feedback", "strong_low_open");
      if (row.is_nuke_open === "yes") addNegative(negativeMap, row, "nuke_open", "nuke_open");
    }
    for (const row of capacityCores) {
      if (isLow(row)) addNegative(negativeMap, row, "capacity_core_negative_feedback", "capacity_core_low_open");
    }
    const coreLowRows = [...new Set([...leaders, ...frontRows, ...highBoards, ...capacityCores])].filter(isLow);
    if (coreLowRows.length >= 2) {
      for (const row of coreLowRows) addNegative(negativeMap, row, "multiple_core_low_open", "multiple_core_low_open");
    }
    const negativeFeedback = [...negativeMap.values()].sort(
      (a, b) => (a.today_open_change_pct ?? 0) - (b.today_open_change_pct ?? 0),
    );
    const emotionAnchors = rows.filter(
      (row) => isLimit(row) || row.is_limit_up_open === "yes" || row.is_one_price === "yes",
    );
    const highestBoardRow = rows
      .filter((row) => boardRank(row.yesterday_board) === maxBoard)
      .sort((a, b) => (timeSeconds(a.yesterday_limit_time) ?? 999999) - (timeSeconds(b.yesterday_limit_time) ?? 999999))[0];

    const stats = {
      total_count: total,
      high_open_count: rows.filter(isHigh).length,
      high_open_ratio: ratio(rows.filter(isHigh).length, total),
      strong_high_open_count: rows.filter(isStrongHigh).length,
      strong_high_open_ratio: ratio(rows.filter(isStrongHigh).length, total),
      flat_open_count: rows.filter(isFlat).length,
      flat_open_ratio: ratio(rows.filter(isFlat).length, total),
      low_open_count: rows.filter(isLow).length,
      low_open_ratio: ratio(rows.filter(isLow).length, total),
      strong_low_open_count: rows.filter(isStrongLow).length,
      strong_low_open_ratio: ratio(rows.filter(isStrongLow).length, total),
      limit_open_count: rows.filter(isLimit).length,
      limit_open_ratio: ratio(rows.filter(isLimit).length, total),
      avg_open_change: avg(changes),
      median_open_change: median(changes),
      max_open_change: changes.length ? Math.max(...changes) : 0,
      min_open_change: changes.length ? Math.min(...changes) : 0,
      highest_board: highestBoardRow?.yesterday_board || "",
      leader_count: leaders.length,
      leader_high_open_count: leaders.filter(isHigh).length,
      leader_low_open_count: leaders.filter(isLow).length,
      front_row_count: frontRows.length,
      front_row_high_open_count: frontRows.filter(isHigh).length,
      front_row_low_open_count: frontRows.filter(isLow).length,
      high_board_count: highBoards.length,
      high_board_high_open_count: highBoards.filter(isHigh).length,
      high_board_low_open_count: highBoards.filter(isLow).length,
      afternoon_board_count: afternoonBoards.length,
      afternoon_board_high_open_count: afternoonBoards.filter(isHigh).length,
      afternoon_board_low_open_count: afternoonBoards.filter(isLow).length,
      capacity_core_count: capacityCores.length,
      capacity_core_high_open_count: capacityCores.filter(isHigh).length,
      capacity_core_low_open_count: capacityCores.filter(isLow).length,
      negative_feedback_count: negativeFeedback.length,
      negative_feedback_ratio: ratio(negativeFeedback.length, total),
    };

    const topLimit = config.candidate_limits?.top_open_change || 5;
    const candidates = {
      leaders: leaders.map((row) => markCandidate(row, "leader")),
      front_rows: frontRows.map((row) => markCandidate(row, "front_row")),
      capacity_cores: capacityCores.map((row) => markCandidate(row, "capacity_core")),
      top_open_change: rows
        .filter((row) => pct(row.today_open_change_pct) != null)
        .sort((a, b) => pct(b.today_open_change_pct) - pct(a.today_open_change_pct))
        .slice(0, topLimit)
        .map((row) => markCandidate(row, "top_open_change")),
      negative_feedback: negativeFeedback,
      afternoon_boards: afternoonBoards.map((row) => markCandidate(row, "afternoon_board")),
      emotion_anchors: emotionAnchors.map((row) => markCandidate(row, "emotion_anchor")),
    };

    themes.push({ theme, stats, candidates });
  }

  themes.sort((a, b) => {
    if (b.stats.limit_open_count !== a.stats.limit_open_count) return b.stats.limit_open_count - a.stats.limit_open_count;
    if (b.stats.high_open_ratio !== a.stats.high_open_ratio) return b.stats.high_open_ratio - a.stats.high_open_ratio;
    return b.stats.avg_open_change - a.stats.avg_open_change;
  });

  return {
    trade_date: inferTradeDate(pack2Path, pack2),
    generated_at: shanghaiTimestamp(),
    source_csv: sourceCsv,
    pack2_file: path.resolve(pack2Path),
    thresholds,
    themes,
  };
}

function shanghaiTimestamp(date = new Date()) {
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
  const p = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second} Asia/Shanghai`;
}

function todayInShanghai(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const p = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

const args = parseArgs(process.argv.slice(2));
args.pack2 ||= `pack2_${todayInShanghai()}.json`;
args.config ||= DEFAULT_CONFIG;
args.out ||= args.pack2.replace(/^pack2_/, "theme_summary_pack_").replace(/\.json$/, ".json");

const config = readJson(args.config);
const pack2 = readJson(args.pack2);
if (!Array.isArray(pack2)) throw new Error(`Pack2 must be an array: ${args.pack2}`);
args.pack1 ||= defaultPack1ForTradeDate(inferTradeDate(args.pack2, pack2));

// Pack1 is loaded to validate availability and preserve the required input contract.
if (!fs.existsSync(args.pack1)) {
  throw new Error(`Required Pack1 CSV is missing: ${args.pack1}`);
}
parseCsvObjects(fs.readFileSync(args.pack1, "utf8"));

const result = buildThemeSummary(pack2, config, args.pack1, args.pack2);
fs.writeFileSync(args.out, JSON.stringify(result, null, 2), "utf8");
console.log(JSON.stringify({ output: path.resolve(args.out), theme_count: result.themes.length }, null, 2));
