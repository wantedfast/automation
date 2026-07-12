import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RUNTIME_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LIMIT_UP_INPUT_DIR = path.join(RUNTIME_DIR, "inputs", "limit_up");
const TRADE_DATE = process.env.TRADE_DATE || todayInShanghai();
const OUT_DIR = process.env.AUCTION_OUT_DIR || process.cwd();
const TARGET_TIMES = ["09:25:03", "09:25:08", "09:25:15"];
const MAINBOARD_PREFIXES = ["000", "001", "002", "003", "600", "601", "603", "605"];
const STOCK_JUDGE_POOL_LIMIT = 50;
const TRADE_CALENDAR_FILE = path.join(RUNTIME_DIR, "tools", "a_share_trade_calendar_2026.json");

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

function shanghaiTimestamp(date = new Date()) {
  const p = shanghaiParts(date);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second} Asia/Shanghai`;
}

function weekdayInShanghai(dateStr) {
  const [year, month, day] = dateStr.split("-").map(Number);
  const utcNoon = new Date(Date.UTC(year, month - 1, day, 4, 0, 0));
  const weekday = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai",
    weekday: "short",
  }).format(utcNoon);
  return weekday;
}

function readTradeCalendar() {
  const calendarPath = path.resolve(TRADE_CALENDAR_FILE);
  const calendar = JSON.parse(fs.readFileSync(calendarPath, "utf8"));
  return { ...calendar, calendarPath };
}

function tradingDayStatus(dateStr) {
  const calendar = readTradeCalendar();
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
    calendar_source: calendar.source,
    calendar_source_url: calendar.source_url,
  };
}

function addDays(dateStr, deltaDays) {
  const [year, month, day] = dateStr.split("-").map(Number);
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays, 0, 0, 0));
  return d.toISOString().slice(0, 10);
}

function previousTradingDay(dateStr) {
  let candidate = addDays(dateStr, -1);
  for (let i = 0; i < 14; i += 1) {
    if (tradingDayStatus(candidate).is_trading_day) return candidate;
    candidate = addDays(candidate, -1);
  }
  throw new Error(`Unable to determine previous trading day for ${dateStr}`);
}

function limitUpCsvDate(csvPath) {
  const match = path.basename(csvPath).match(/^limit_up_(\d{4}-\d{2}-\d{2})\.csv$/i);
  return match?.[1] || null;
}

function msUntilShanghaiTime(hms) {
  const now = new Date();
  const p = shanghaiParts(now);
  const current = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  const [hh, mm, ss] = hms.split(":").map(Number);
  const target = Date.UTC(+p.year, +p.month - 1, +p.day, hh, mm, ss);
  return Math.max(0, target - current);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function sourceCsvForTradeDate(tradeDate) {
  const expectedPack1Date = previousTradingDay(tradeDate);
  return {
    expectedPack1Date,
    sourceCsv: path.join(LIMIT_UP_INPUT_DIR, `limit_up_${expectedPack1Date}.csv`),
  };
}

function symbolFor(code) {
  if (/^(6|688|689)/.test(code)) return `sh${code}`;
  if (/^(0|3)/.test(code)) return `sz${code}`;
  return code;
}

function isMainboardCode(value) {
  const code = String(value ?? "").trim().padStart(6, "0");
  return /^\d{6}$/.test(code) && MAINBOARD_PREFIXES.some((prefix) => code.startsWith(prefix));
}

function marketSegment(value) {
  const code = String(value ?? "").trim().padStart(6, "0");
  if (/^(000|001|002|003)/.test(code)) return "sz_mainboard";
  if (/^(600|601|603|605)/.test(code)) return "sh_mainboard";
  if (/^(300|301)/.test(code)) return "chinext";
  if (/^(688|689)/.test(code)) return "star";
  if (/^(8|4)/.test(code)) return "bse_or_neeq";
  return "other_non_mainboard";
}

function limitThreshold(code) {
  if (/^(300|301|688)/.test(code)) return 19.5;
  return 9.8;
}

function shortTheme(theme) {
  return theme.includes("：") ? theme.split("：")[0] : theme;
}

function numericOpenChange(row) {
  const value = Number(row?.today_open_change_pct);
  return Number.isFinite(value) ? value : null;
}

function byOpenChangeDescThenCode(a, b) {
  const aChange = numericOpenChange(a);
  const bChange = numericOpenChange(b);
  if (aChange == null && bChange == null) {
    return String(a.code ?? "").localeCompare(String(b.code ?? ""));
  }
  if (aChange == null) return 1;
  if (bChange == null) return -1;
  if (bChange !== aChange) return bChange - aChange;
  return String(a.code ?? "").localeCompare(String(b.code ?? ""));
}

async function fetchSina(symbols) {
  const url = `https://hq.sinajs.cn/list=${symbols.join(",")}`;
  const res = await fetch(url, { headers: { Referer: "https://finance.sina.com.cn" } });
  if (!res.ok) throw new Error(`Sina HTTP ${res.status}`);
  const text = await res.text();
  const map = new Map();
  for (const m of text.matchAll(/var hq_str_([^=]+)="([^"]*)";/g)) {
    const symbol = m[1];
    const parts = m[2].split(",");
    if (parts.length < 32 || !parts[0]) continue;
    map.set(symbol.slice(2), {
      symbol,
      provider: "sina_realtime",
      quoteName: parts[0],
      open: Number(parts[1]),
      preClose: Number(parts[2]),
      last: Number(parts[3]),
      high: Number(parts[4]),
      low: Number(parts[5]),
      quoteDate: parts[30],
      quoteTime: parts[31],
    });
  }
  return map;
}

function parseTencentDateTime(value) {
  const raw = String(value || "");
  if (!/^\d{14}$/.test(raw)) return { quoteDate: "", quoteTime: "" };
  return {
    quoteDate: `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`,
    quoteTime: `${raw.slice(8, 10)}:${raw.slice(10, 12)}:${raw.slice(12, 14)}`,
  };
}

async function fetchTencent(symbols) {
  const url = `https://qt.gtimg.cn/q=${symbols.join(",")}`;
  const res = await fetch(url, { headers: { Referer: "https://gu.qq.com/" } });
  if (!res.ok) throw new Error(`Tencent HTTP ${res.status}`);
  const text = await res.text();
  const map = new Map();
  for (const m of text.matchAll(/v_([^=]+)="([^"]*)";/g)) {
    const symbol = m[1];
    const parts = m[2].split("~");
    if (parts.length < 35 || !parts[1]) continue;
    const { quoteDate, quoteTime } = parseTencentDateTime(parts[30]);
    map.set(symbol.slice(2), {
      symbol,
      provider: "tencent_realtime",
      quoteName: parts[1],
      open: Number(parts[5]),
      preClose: Number(parts[4]),
      last: Number(parts[3]),
      high: Number(parts[33]),
      low: Number(parts[34]),
      quoteDate,
      quoteTime,
    });
  }
  return map;
}

function toCsv(rows) {
  const headers = Object.keys(rows[0] || {});
  const esc = (v) => {
    const s = v == null ? "" : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [headers.join(","), ...rows.map((r) => headers.map((h) => esc(r[h])).join(","))].join("\n");
}

async function main() {
  const startedAt = Date.now();
  const dayStatus = tradingDayStatus(TRADE_DATE);
  if (!dayStatus.is_trading_day) {
    console.log(
      JSON.stringify(
        {
          status: "non_trading_day",
          message: "Today is not an A-share trading day; Pack2 generation stopped.",
          ...dayStatus,
          completed_at: shanghaiTimestamp(),
          elapsed_seconds: Math.round((Date.now() - startedAt) / 1000),
        },
        null,
        2,
      ),
    );
    return;
  }
  const { sourceCsv, expectedPack1Date } = sourceCsvForTradeDate(TRADE_DATE);
  const sourceCsvDate = limitUpCsvDate(sourceCsv);
  const sourceCsvExists = fs.existsSync(sourceCsv);
  if (!sourceCsvExists || sourceCsvDate !== expectedPack1Date) {
    throw new Error(
      [
        `Stale or missing Pack1 CSV for trade date ${TRADE_DATE}.`,
        `Expected latest source CSV date ${expectedPack1Date}, got ${sourceCsvDate || "unknown"}.`,
        `Source CSV exists: ${sourceCsvExists}.`,
        `Required source CSV: ${sourceCsv}`,
        `Create or place limit_up_${expectedPack1Date}.csv under ${LIMIT_UP_INPUT_DIR} before running the 09:25 chain.`,
      ].join(" "),
    );
  }
  const rawRows = csvParse(fs.readFileSync(sourceCsv, "utf8"));
  const [, ...dataRows] = rawRows;
  const rows = dataRows.map((r) => ({
    tradeDate: r[0],
    theme: r[1],
    board: r[2],
    code: r[3],
    name: r[4],
    limitTime: r[5],
    reason: r[6],
  }));
  const symbols = [...new Set(rows.map((r) => symbolFor(r.code)))];

  for (const hms of TARGET_TIMES) {
    const waitMs = msUntilShanghaiTime(hms);
    if (waitMs > 0) await sleep(waitMs);
    const attemptAt = shanghaiTimestamp();
    const quoteProviderAttempts = [];
    let quoteProvider = "tencent_realtime";
    let quotes = await fetchTencent(symbols);
    let completeCount = rows.filter((r) => {
      const q = quotes.get(r.code);
      return q && q.open > 0 && q.preClose > 0 && q.quoteDate === TRADE_DATE;
    }).length;
    quoteProviderAttempts.push({ provider: "tencent_realtime", complete_count: completeCount });
    if (completeCount < rows.length * 0.95) {
      const sinaQuotes = await fetchSina(symbols);
      const sinaCompleteCount = rows.filter((r) => {
        const q = sinaQuotes.get(r.code);
        return q && q.open > 0 && q.preClose > 0 && q.quoteDate === TRADE_DATE;
      }).length;
      quoteProviderAttempts.push({ provider: "sina_realtime", complete_count: sinaCompleteCount });
      if (sinaCompleteCount > completeCount) {
        quoteProvider = "sina_realtime";
        quotes = sinaQuotes;
        completeCount = sinaCompleteCount;
      }
    }
    if (completeCount >= rows.length * 0.95 || hms === TARGET_TIMES.at(-1)) {
      const pack = rows.map((r) => {
        const q = quotes.get(r.code);
        if (!q) {
          return {
            theme: shortTheme(r.theme),
            code: r.code,
            name: r.name,
            yesterday_board: r.board,
            yesterday_limit_time: r.limitTime,
            today_open_change_pct: "",
            today_open_price: "",
            pre_close: "",
            is_limit_up_open: "unknown",
            is_one_price: "unknown",
            is_high_open: "unknown",
            is_low_open: "unknown",
            is_nuke_open: "unknown",
            note: `${quoteProvider} quote missing; missing auction turnover; missing auction seal order`,
            data_source: `${quoteProvider}_missing`,
            quote_date: "",
            quote_time: "",
            original_reason: r.reason,
          };
        }
        const change = q.preClose ? Math.round(((q.open - q.preClose) / q.preClose) * 10000) / 100 : null;
        const isLimit = change != null && change >= limitThreshold(r.code);
        const isOne = isLimit && q.open === q.high && q.open === q.low && q.open === q.last;
        const notes = ["missing auction turnover", "missing auction seal order", "realtime open field used as 09:25 auction price proxy"];
        if (q.quoteDate !== TRADE_DATE) notes.push("quote date is not trade date");
        if (isLimit) notes.push("limit-up open");
        if (isOne) notes.push("one-price feature by OHLC fields; seal strength unknown");
        return {
          theme: shortTheme(r.theme),
          code: r.code,
          name: r.name,
          yesterday_board: r.board,
          yesterday_limit_time: r.limitTime,
          today_open_change_pct: change,
          today_open_price: q.open,
          pre_close: q.preClose,
          is_limit_up_open: isLimit ? "yes" : "no",
          is_one_price: isOne ? "yes" : "no",
          is_high_open: change != null && change >= 3 ? "yes" : "no",
          is_low_open: change != null && change < 0 ? "yes" : "no",
          is_nuke_open: change != null && change <= -7 ? "yes" : "no",
          note: notes.join("; "),
          data_source: q.provider || quoteProvider,
          quote_date: q.quoteDate,
          quote_time: q.quoteTime,
          original_reason: r.reason,
        };
      });
      fs.mkdirSync(OUT_DIR, { recursive: true });
      const jsonPath = path.join(OUT_DIR, `pack2_${TRADE_DATE}.json`);
      const csvPath = path.join(OUT_DIR, `pack2_${TRADE_DATE}.csv`);
      fs.writeFileSync(jsonPath, JSON.stringify(pack, null, 2), "utf8");
      fs.writeFileSync(csvPath, toCsv(pack), "utf8");
      const stockJudgeMainboardPack = pack
        .map((row) => ({
          ...row,
          market_segment: marketSegment(row.code),
          stock_judge_pool: isMainboardCode(row.code) ? "mainboard" : "excluded_non_mainboard",
        }))
        .filter((row) => row.stock_judge_pool === "mainboard");
      const stockJudgePack = [...stockJudgeMainboardPack].sort(byOpenChangeDescThenCode).slice(0, STOCK_JUDGE_POOL_LIMIT);
      const stockJudgeJsonPath = path.join(OUT_DIR, `stock_judge_pack_${TRADE_DATE}.json`);
      const stockJudgeCsvPath = path.join(OUT_DIR, `stock_judge_pack_${TRADE_DATE}.csv`);
      fs.writeFileSync(stockJudgeJsonPath, JSON.stringify(stockJudgePack, null, 2), "utf8");
      fs.writeFileSync(stockJudgeCsvPath, toCsv(stockJudgePack), "utf8");
      const meta = {
        source_csv: sourceCsv,
        output_json: jsonPath,
        output_csv: csvPath,
        stock_judge_pack_json: stockJudgeJsonPath,
        stock_judge_pack_csv: stockJudgeCsvPath,
        trade_date: TRADE_DATE,
        attempted_at: attemptAt,
        completed_at: shanghaiTimestamp(),
        quote_provider: quoteProvider,
        quote_provider_attempts: quoteProviderAttempts,
        trading_day_status: dayStatus,
        row_count: rows.length,
        complete_count: completeCount,
        stock_judge_pool_count: stockJudgePack.length,
        stock_judge_pool_limit: STOCK_JUDGE_POOL_LIMIT,
        stock_judge_pool_sort: "today_open_change_pct desc",
        stock_judge_pool_before_top_limit_count: stockJudgeMainboardPack.length,
        stock_judge_pool_after_top_limit_count: stockJudgePack.length,
        stock_judge_pool_rule: "mainboard only: 000/001/002/003/600/601/603/605; sorted by today_open_change_pct desc; limited to top 50",
        elapsed_seconds: Math.round((Date.now() - startedAt) / 1000),
      };
      fs.writeFileSync(path.join(OUT_DIR, `pack2_${TRADE_DATE}.meta.json`), JSON.stringify(meta, null, 2), "utf8");
      console.log(JSON.stringify(meta, null, 2));
      return;
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
