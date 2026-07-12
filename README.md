# A 股 Codex 自动化

两个可直接安装到 Codex Desktop 的本地自动化：

| 自动化 | 默认时间（Asia/Shanghai） | 作用 |
|---|---:|---|
| 同花顺热点复盘图片转 CSV | 工作日 20:00 | 下载最新热点复盘图片，经 Codex 视觉逐行解析为 CSV |
| A 股 9:25 集合竞价强度判断 V2 | 工作日 09:15 启动 | 等待 09:25 数据，执行 Theme Gate → Stock Judge，并可推送 Webhook |

两者串联：前一交易日生成 `inputs/limit_up/limit_up_YYYY-MM-DD.csv`，下一交易日 09:25 链路将其作为 Pack1 输入。

> 本项目不构成投资建议。行情接口和页面结构可能变化；请遵守数据源服务条款。自动化在本机执行，电脑和 Codex Desktop 必须保持运行，错过的任务不会自动补跑。

## 五分钟安装

要求：Windows 10/11、Node.js 18+（建议 20 LTS）、Codex CLI/Codex Desktop，且 Codex CLI 已登录。

```powershell
git clone https://github.com/wantedfast/automation.git
Set-Location automation
node --version
codex --version
codex login
npm run check
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

安装脚本把两个模板渲染到 `$HOME\.codex\automations\csv` 和 `$HOME\.codex\automations\a-9-25-v2-2`，自动写入当前仓库绝对路径。已有配置默认不覆盖；确认要替换时使用 `-Force`。安装后重启 Codex Desktop。

## 配置 Webhook

CSV 自动化无需密钥。竞价链正式推送前必须设置：

```powershell
[Environment]::SetEnvironmentVariable('A_STOCK_OPEN_AUCTION_WEBHOOK_URL','https://your-host/api/auction-strength','User')
[Environment]::SetEnvironmentVariable('A_STOCK_OPEN_AUCTION_WEBHOOK_TOKEN','your-secret','User')
```

重启 Codex Desktop 使 User scope 环境变量进入新进程。仓库不提供真实地址或密钥；禁止提交 `.env`。正式请求使用 `x-auction-strength-secret` Header。优先使用 HTTPS。

| 变量 | 必需 | 说明 |
|---|---|---|
| `A_STOCK_OPEN_AUCTION_WEBHOOK_URL` | 正式推送必需 | 接收端完整 URL |
| `A_STOCK_OPEN_AUCTION_WEBHOOK_TOKEN` | 正式推送必需 | Webhook 密钥 |
| `CODEX_CLI_PATH` | 可选 | `codex` 不在 PATH 时的完整路径 |
| `TRADE_DATE` | 可选 | 调试时覆盖交易日期 |
| `AUCTION_OUT_DIR` | 可选 | 竞价中间产物目录 |

## 手动运行

抓取最新交易日：

```powershell
node tools/fetch_hot_review_limit_up.mjs
```

强制补某个历史交易日（会覆盖该日图片和 CSV）：

```powershell
node tools/fetch_hot_review_limit_up.mjs --date 2026-07-10 --run-date 2026-07-10 --no-trading-day-gate --force-download --force
```

已有 CSV 返回 `skipped_existing_csv`、周末/休市返回 `skipped_non_trading_day`，都属于正常结束。

竞价链先做不推送的安全演练：

```powershell
node tools/run_auction_chain_925.mjs --trade-date YYYY-MM-DD --out-dir .\runs\YYYY-MM-DD --dry-run-webhook
```

正式运行：

```powershell
node tools/run_auction_chain_925.mjs --out-dir .\runs\live
```

## 输入输出

CSV 固定列：

```text
交易日期,主题,板数,代码,名称,涨停时间,涨停原因/概念
```

- 图片：`inputs/limit_up_images/hot_review_YYYY-MM-DD.png`
- CSV：`inputs/limit_up/limit_up_YYYY-MM-DD.csv`
- 视觉解析记录：`test/hot_review_parse_runs/`
- 竞价链产物：由 `--out-dir` 指定，建议放在 `runs/`

CSV/图片/运行日志均被 `.gitignore` 排除，不会随正常提交上传。

## 工作机制

1. `fetch_hot_review_limit_up.mjs` 从同花顺 ozone 接口取得日期和复盘图片。
2. 脚本调用本机 Codex CLI 进行视觉解析；最终字段来源应以图片为准。
3. `prearm_auction_925.mjs` 读取最近 Pack1，在 09:25:03/08/15 抓取腾讯或新浪行情并形成 Pack2。
4. `run_auction_chain_925.mjs` 构建主题摘要，执行 Theme Gate，再生成主板股票池并执行 Stock Judge。
5. 校验 `allowed_codes` 和主板范围后，dry-run 写本地产物，正式模式推送 Webhook。

## 验证与安全

```powershell
npm run check
git status --short
```

`npm run check` 会检查全部 `.mjs` 语法，并扫描开发者本机路径和旧生产地址。提交前还应确认：

```powershell
git ls-files
rg -n "TOKEN|PASSWORD|SECRET" .
```

变量名和占位符可以出现，真实值不得出现。请勿提交 `inputs` 实盘文件、`runs`、解析记录、Webhook 响应或 Codex memory。

## 常见问题

- `codex` 找不到：安装/更新 Codex Desktop，确保 CLI 在 PATH；或设置 `CODEX_CLI_PATH`。
- 自动化没有运行：本地任务要求电脑与 Codex Desktop 在计划时间在线；检查任务状态是否 `ACTIVE`。
- 周末没有 CSV：交易日 gate 会正常跳过。
- 历史日期缺失：默认只处理接口最新日期，使用上面的 `--date ... --force` 命令补齐。
- `Missing webhook URL/secret`：设置两个 User scope 环境变量并重启 Codex Desktop。
- 行情源失败：确认可访问 `ozone.10jqka.com.cn`、`hq.sinajs.cn`、`qt.gtimg.cn`。
- 跨年后异常：当前交易日历是 `tools/a_share_trade_calendar_2026.json`，每年需更新休市日期。
- 模型不可用：编辑自动化模板或已安装 TOML，改为账户可用且支持视觉/推理的模型。

## 仓库结构

```text
automations/       Codex 自动化模板
inputs/prompts/    Theme Gate 与 Stock Judge 提示词
inputs/limit_up/   运行时 CSV（不提交）
tools/             生产脚本、交易日历与配置
scripts/check.ps1  语法和可移植性检查
install.ps1        一键安装到 Codex Desktop
```
