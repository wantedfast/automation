#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const MAINBOARD_PREFIXES = ["000", "001", "002", "003", "600", "601", "603", "605"];

function isMainboardCode(value) {
  const code = String(value ?? "").trim().padStart(6, "0");
  return /^\d{6}$/.test(code) && MAINBOARD_PREFIXES.some((prefix) => code.startsWith(prefix));
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function selectedLists(payload) {
  const stockResult =
    payload && typeof payload.stock_result === "object" && payload.stock_result !== null
      ? payload.stock_result
      : payload;
  return [
    ["top5_strong_stocks", stockResult.top5_strong_stocks],
    ["top5_avoid_stocks", stockResult.top5_avoid_stocks],
  ];
}

function validate(filePath) {
  const payload = readJson(filePath);
  const failures = [];
  for (const [listName, rows] of selectedLists(payload)) {
    if (!Array.isArray(rows)) {
      failures.push({ list: listName, code: "", name: "", reason: "missing_or_not_array" });
      continue;
    }
    for (const row of rows) {
      const code = String(row?.code ?? "").trim().padStart(6, "0");
      if (!isMainboardCode(code)) {
        failures.push({
          list: listName,
          code,
          name: String(row?.name ?? ""),
          reason: "non_mainboard_code",
        });
      }
    }
  }
  return failures;
}

function main() {
  const filePath = process.argv[2];
  if (!filePath) {
    console.error("Usage: node tools/validate_stock_mainboard_only.mjs <stock_result_or_webhook_body.json>");
    process.exit(2);
  }
  const resolved = path.resolve(filePath);
  const failures = validate(resolved);
  if (failures.length > 0) {
    console.error(
      JSON.stringify(
        {
          ok: false,
          file: resolved,
          rule: "Stock Judge selected lists must be mainboard-only",
          allowed_prefixes: MAINBOARD_PREFIXES,
          failures,
        },
        null,
        2,
      ),
    );
    process.exit(1);
  }
  console.log(
    JSON.stringify({
      ok: true,
      file: resolved,
      rule: "Stock Judge selected lists are mainboard-only",
      allowed_prefixes: MAINBOARD_PREFIXES,
    }),
  );
}

main();
