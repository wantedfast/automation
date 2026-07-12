#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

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

const args = parseArgs(process.argv);
if (!args.input || !args.output || !args.timing) {
  console.error(
    "Usage: node tools/run_codex_prompt_file.mjs --input prompt.md --output result.json --timing timing.json [--model gpt-5.5] [--reasoning-effort low|medium|high|xhigh]",
  );
  process.exit(2);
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

const startedAt = Date.now();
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
  process.cwd(),
  "-m",
  args.model || "gpt-5.5",
];
if (args["reasoning-effort"]) {
  codexArgs.push("-c", `model_reasoning_effort="${args["reasoning-effort"]}"`);
}
codexArgs.push("-o", args.output, "-");
const result = spawnSync(
  codexCommand,
  codexArgs,
  {
    input: fs.readFileSync(args.input, "utf8"),
    encoding: "utf8",
    timeout: 900000,
    maxBuffer: 1024 * 1024 * 64,
    shell: codexCommand === "codex",
  },
);
const elapsedSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(3));
fs.writeFileSync(
  args.timing,
  JSON.stringify(
    {
      status: result.status,
      signal: result.signal,
      error: result.error ? String(result.error) : null,
      codex_command: codexCommand,
      elapsed_seconds: elapsedSeconds,
      stdout_tail: (result.stdout || "").slice(-4000),
      stderr_tail: (result.stderr || "").slice(-4000),
    },
    null,
    2,
  ),
  "utf8",
);
if (result.status !== 0) process.exit(result.status || 1);
