# Haas Tooling New Product Monitor

A lightweight Cloudflare Worker that monitors [haastooling.com](https://www.haastooling.com/) at **8:00 AM, 12:00 PM, and 4:00 PM Eastern (`America/New_York`)** every day (automatically adjusting for EST/EDT Daylight Saving Time) and alerts you whenever new products are posted to the site.

## Features

- **Reliable Sitemap Diffing:** Streams `https://www.haastooling.com/sitemaps/product-sitemap-en.xml` (~11,000+ product SKUs) chunk-by-chunk and compares it against the baseline stored in Cloudflare KV (`CATALOG_KV`).
- **Rich Product Metadata:** Fetches each newly listed product page and parses its JSON-LD (`Product` + `BreadcrumbList`) and Open Graph tags to include the product title, SKU, category breadcrumb trail, price (when available), availability, description, and direct link.
- **Multi-Channel Notifications:**
  - **Email** via [Resend](https://resend.com/) (responsive HTML + plain-text email)
  - **Discord** via Incoming Webhook (batched rich embeds)
  - **Slack** via Incoming Webhook (Block Kit cards)
  - **Windows Desktop Toast Notifications** via [scripts/windows-notifier.ps1](scripts/windows-notifier.ps1) and Task Scheduler
- **Daily Price-Change Monitoring:** Streams all ~11,000 catalog prices in lightweight chunks between **7:05–7:55 AM Eastern** (finishing right before the 8:00 AM check), tracking price drops, new sales, ended sales, and price increases on the dashboard—with an optional SKU/category watchlist filter for alerts.
- **Built-In Dashboard & Feeds:**
  - `GET /` — Interactive dark-themed dashboard with **Tracked Jobs**, **All Finds**, **Price Changes** (`#prices`, including the interactive Watchlist Manager + Unlock with `ADMIN_TOKEN`), and **Catalog SKUs** (`#catalog`, with 1-click `☆` watch buttons on every SKU & category) tabs
  - `GET /api/jobs` & `GET /api/jobs/:id` — JSON API for tracked notable jobs and per-job product lists
  - `GET /api/price-changes` & `GET /api/watchlist` (`PUT /api/watchlist` with `ADMIN_TOKEN`) — Tracked price changes and optional alert watchlist
  - `POST /api/price-check` — Admin endpoint to run a price sweep step, seed baseline (`?seed=true`), or send a sample price alert (`?testNotify=true`)
  - `GET /api/skus`, `GET /api/sku/:sku`, & `GET /api/stock?skus=...` — Paginated, category-filterable catalog browser, product lookup, and edge-cached live stock quantity + backorder date batch API
  - `POST /api/catalog/sync` — Admin endpoint used by `scripts/populate-catalog.mjs` to refresh the full catalog index in KV
  - `GET /api/latest` — JSON endpoint (supports `?since=<ISO_TIMESTAMP>` for local/desktop pollers; includes both new products and price changes)
  - `GET /feed.xml` — Atom 1.0 feed of newly discovered products
  - `POST /api/check` — Protected by constant-time `ADMIN_TOKEN` Bearer auth (`?dryRun=true` or `?testNotify=true`)
- **Zero First-Run Spam:** On its first run, the Worker seeds KV with all existing SKUs as the baseline without sending notifications. Every subsequent run notifies only on newly added products.

---

## Project Structure

```text
haas-tooling-monitor/
├── cloudflare.config.ts           # Worker config, KV binding, DST-safe cron triggers, observability
├── src/
│   ├── index.ts                   # HTTP routes and scheduled cron handler
│   ├── monitor.ts                 # KV baseline diffing, enrichment, and category filtering
│   ├── haas.ts                    # Streaming XML sitemap reader and JSON-LD product parser
│   ├── notify.ts                  # Email (Resend), Discord, and Slack notification dispatchers
│   ├── schedule.ts                # Timezone-aware local hour guard (EST/EDT safe)
│   ├── ui.ts                      # HTML status dashboard and Atom feed renderer
│   └── types.ts                   # Shared TypeScript interfaces and secret helpers
├── scripts/
│   ├── windows-notifier.ps1       # Native Windows toast notifier polling /api/latest
│   └── install-windows-task.ps1   # Registers Windows Task Scheduler at 8:02 AM, 12:02 PM, 4:02 PM
├── test/
│   └── index.test.ts              # Cloudflare Workers runtime tests (Vitest)
└── .secrets.example.json          # Template for Worker secrets (copy to .secrets.json)
```

---

## Quick Start

### 1. Clone & Install

```powershell
git clone https://github.com/jlsmachine/haas-tooling-monitor.git
cd haas-tooling-monitor
npm install
```

### 2. Configure Secrets & Deploy to Cloudflare

```powershell
# Authenticate Cloudflare CLI (opens browser once)
npx cf auth login

# Create your local secrets file (ignored by git)
Copy-Item .secrets.example.json .secrets.json
# Edit .secrets.json with your desired notification credentials (omit any unused channels)

# Build and deploy (automatically provisions the CATALOG_KV namespace)
npx cf deploy --secrets-file .secrets.json
```

> **Updating a single secret later:**
> `npx wrangler secret put DISCORD_WEBHOOK_URL --name haas-tooling-monitor`

### Configuration Reference

| Key | Location | Description |
| --- | --- | --- |
| `ADMIN_TOKEN` | Secret (`.secrets.json`) | Bearer token protecting `POST /api/check` |
| `RESEND_API_KEY` | Secret (`.secrets.json`) | API key from [resend.com](https://resend.com/) (free tier: 100 emails/day) |
| `EMAIL_TO` | Secret or `cloudflare.config.ts` | Recipient email address(es), comma-separated |
| `EMAIL_FROM` | Secret or `cloudflare.config.ts` | Sender address (`Haas Tooling Monitor <onboarding@resend.dev>` works for testing, or use your verified domain) |
| `DISCORD_WEBHOOK_URL` | Secret (`.secrets.json`) | Discord channel webhook URL |
| `SLACK_WEBHOOK_URL` | Secret (`.secrets.json`) | Slack incoming webhook URL |
| `TIMEZONE` | `cloudflare.config.ts` | IANA timezone for local check hours (default: `America/New_York`) |
| `CHECK_HOURS` | `cloudflare.config.ts` | Comma-separated 24-hour local check hours (default: `8,12,16`) |
| `CATEGORY_FILTER` | `cloudflare.config.ts` | Optional comma-separated keyword/category filter (e.g. `"End Mills,Workholding"`). Empty = all products |
| `PRICE_ALERT_CATEGORIES` | `cloudflare.config.ts` | Optional comma-separated categories to limit price-change notifications (empty = all changes, unless KV watchlist is set) |
| `PRICE_ALERT_SKUS` | `cloudflare.config.ts` | Optional comma-separated SKUs to limit price-change notifications |
| `WINNERS_CIRCLE_DISCOUNT_PCT` | `cloudflare.config.ts` | Extra Winner's Circle discount percentage displayed on eligible tooling items (default: `"10"`) |
| `INCLUDE_SERVICE_PARTS` | `cloudflare.config.ts` | Enabled (`"true"`) by default to also monitor Haas Service Parts (`hpecomm-svc`) alongside tooling |

---

## 3. Seed Baseline & Test Notifications

Replace `<WORKER_URL>` with your deployed `*.workers.dev` URL and `<ADMIN_TOKEN>` with your token:

```powershell
# Seed the initial ~11,000+ SKU baseline right away (no alerts sent)
Invoke-RestMethod -Method Post -Uri "https://<WORKER_URL>/api/check" `
  -Headers @{ Authorization = "Bearer <ADMIN_TOKEN>" }

# Send a sample [TEST] alert to all configured channels (Email, Discord, Slack)
Invoke-RestMethod -Method Post -Uri "https://<WORKER_URL>/api/check?testNotify=true" `
  -Headers @{ Authorization = "Bearer <ADMIN_TOKEN>" }
```

Visit `https://<WORKER_URL>/` in your browser for the live status dashboard, or subscribe to `https://<WORKER_URL>/feed.xml` in any RSS/Atom reader.

---

## 4. Optional: Windows Desktop Toast Notifications

Test a native Windows toast notification immediately:

```powershell
.\scripts\windows-notifier.ps1 -TestToast
```

Install the Windows Task Scheduler job (runs daily at **8:02 AM, 12:02 PM, and 4:02 PM**, right after the Worker checks):

```powershell
.\scripts\install-windows-task.ps1 -WorkerUrl "https://<WORKER_URL>"
```

To remove the scheduled task later:

```powershell
Unregister-ScheduledTask -TaskName "HaasToolingMonitorNotifier" -Confirm:$false
```

---

## Local Development & Testing

```powershell
npm run typecheck   # Generate Worker binding types and run TypeScript checks
npm test -- --run   # Run Workers runtime unit & integration tests
npm run build       # Build production Worker bundle
npm run dev         # Start local Workers dev server

# Refresh the full 11,000+ SKU catalog index (names, categories, breadcrumbs, prices)
node scripts/populate-catalog.mjs --worker-url "https://<WORKER_URL>"

# Seed the initial ~11,000 SKU price baseline immediately (otherwise auto-seeded on first 7 AM sweep)
node scripts/seed-prices.mjs --worker-url "https://<WORKER_URL>"
```
