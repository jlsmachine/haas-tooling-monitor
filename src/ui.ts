import { computePricingBreakdown } from "./monitor.ts";
import { formatLocalTime } from "./schedule.ts";
import type {
	PriceChange,
	PriceRunSummary,
	PriceSnapshotEntry,
	PriceWatchlist,
	ProductInfo,
	RunSummary,
	TrackedJob,
} from "./types.ts";

export function escapeHtml(input: string): string {
	return input
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function escapeXml(input: string): string {
	return input
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

function safeJsonForScript(data: unknown): string {
	return JSON.stringify(data)
		.replace(/</g, "\\u003c")
		.replace(/>/g, "\\u003e")
		.replace(/&/g, "\\u0026")
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");
}

function formatScheduleHours(checkHours: string): string {
	return checkHours
		.split(",")
		.map((part) => {
			const h = Number.parseInt(part.trim(), 10);
			if (Number.isNaN(h)) return part.trim();
			const period = h >= 12 ? "PM" : "AM";
			const hour12 = h % 12 === 0 ? 12 : h % 12;
			return `${hour12}:00 ${period}`;
		})
		.join(" · ");
}

function formatStatusLabel(status: RunSummary["status"]): string {
	switch (status) {
		case "new_products":
			return "New Products";
		case "no_changes":
			return "No Changes";
		case "initialized":
			return "Baseline Seeded";
		case "error":
			return "Error";
		default:
			return status.replace(/_/g, " ");
	}
}

export function renderDashboardHtml(
	lastRun: RunSummary | null,
	jobs: TrackedJob[],
	recentFinds: ProductInfo[],
	timeZone: string,
	checkHours: string,
	lastPriceRun: PriceRunSummary | null = null,
	priceChanges: PriceChange[] = [],
	watchlist: PriceWatchlist = { skus: [], categories: [], updatedAt: "" },
	priceSnapshot: Record<string, PriceSnapshotEntry> | null = null,
	winnersCircleDiscountPct = 10,
): string {
	const lastCheckedTime = lastRun ? formatLocalTime(lastRun.timestamp, timeZone) : "Not yet run";
	const lastStatusLabel = lastRun ? formatStatusLabel(lastRun.status) : "Pending";
	const lastStatusClass = lastRun
		? lastRun.status === "error"
			? "pill-error"
			: lastRun.status === "new_products"
				? "pill-new"
				: "pill-ok"
		: "pill-muted";

	const totalTracked = lastRun && lastRun.totalSkus > 0 ? lastRun.totalSkus.toLocaleString("en-US") : "—";
	const scheduleDisplay = formatScheduleHours(checkHours);

	const priceScanSub = !lastPriceRun
		? "Daily before 8:00 AM"
		: lastPriceRun.status === "in_progress"
			? `Scanning ${lastPriceRun.pagesCompleted ?? 0}/${lastPriceRun.totalPages ?? "?"} pages`
			: lastPriceRun.status === "initialized"
				? `Baseline: ${lastPriceRun.scannedSkus.toLocaleString("en-US")} SKUs`
				: `Last: ${formatLocalTime(lastPriceRun.timestamp, timeZone)}`;

	const jobTimestampToId = new Map<string, string>();
	for (const job of jobs) {
		jobTimestampToId.set(job.timestamp, job.id);
	}

	const enrichProductPricing = (product: ProductInfo) => {
		const topCat = product.breadcrumbs[0] ?? product.category ?? "Haas Tooling";
		const snap = priceSnapshot?.[product.sku];
		const pricing = computePricingBreakdown(
			product.sku,
			topCat,
			product.price,
			snap,
			winnersCircleDiscountPct,
			product.source,
		);
		const onSale = pricing.salePrice !== null || (snap !== undefined && snap[2] === 1);
		return {
			...product,
			...pricing,
			onSale,
			formattedTime: formatLocalTime(product.discoveredAt, timeZone),
			jobId: jobTimestampToId.get(product.discoveredAt) ?? null,
		};
	};

	const clientPayload = {
		timeZone,
		jobs: jobs.map((job) => ({
			...job,
			formattedTime: formatLocalTime(job.timestamp, timeZone),
			products: job.products.map(enrichProductPricing),
		})),
		allFinds: recentFinds.map(enrichProductPricing),
		priceChanges: priceChanges.map((change) => ({
			...change,
			formattedTime: formatLocalTime(change.detectedAt, timeZone),
		})),
		lastPriceRun: lastPriceRun
			? {
					...lastPriceRun,
					formattedTime: formatLocalTime(lastPriceRun.timestamp, timeZone),
				}
			: null,
		watchlist,
	};

	// Server-rendered fallback text for non-JS clients / quick curl verification
	const noscriptSummary =
		recentFinds.length === 0
			? "No new products detected since baseline initialization."
			: recentFinds
					.slice(0, 10)
					.map((p) => `${p.sku}: ${p.name}`)
					.join(" | ");

	return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Haas Tooling New Product Monitor</title>
  <link rel="alternate" type="application/atom+xml" title="Haas Tooling New Products" href="/feed.xml" />
  <style>
    :root {
      color-scheme: dark;
      --bg: #09090b;
      --surface: #121215;
      --surface-2: #18181c;
      --surface-hover: #1f1f24;
      --border: #27272a;
      --border-strong: #3f3f46;
      --text: #f4f4f5;
      --text-muted: #a1a1aa;
      --text-dim: #71717a;
      --accent: #dc2626;
      --accent-soft: rgba(220, 38, 38, 0.16);
      --accent-text: #f87171;
      --ok: #22c55e;
      --ok-soft: rgba(34, 197, 94, 0.14);
      --ok-text: #4ade80;
      --warn-soft: rgba(245, 158, 11, 0.15);
      --warn-text: #fbbf24;
      --err-soft: rgba(239, 68, 68, 0.16);
      --err-text: #f87171;
    }

    * { box-sizing: border-box; }

    body {
      margin: 0;
      padding: 28px 20px 56px;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }

    .wrap { max-width: 1260px; margin: 0 auto; }

    .header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: flex-end;
      gap: 14px;
      margin-bottom: 22px;
      padding-bottom: 18px;
      border-bottom: 1px solid var(--border);
    }

    h1 {
      margin: 6px 0 0;
      font-size: 24px;
      font-weight: 700;
      letter-spacing: -0.025em;
    }

    .brand-row { display: flex; align-items: center; gap: 8px; }
    .badge {
      display: inline-flex;
      align-items: center;
      padding: 3px 10px;
      border-radius: 999px;
      background: var(--accent-soft);
      color: var(--accent-text);
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.01em;
    }

    .links { display: flex; flex-wrap: wrap; gap: 14px; font-size: 13px; }
    .links a {
      color: var(--text-muted);
      text-decoration: none;
      padding: 6px 10px;
      border: 1px solid var(--border);
      border-radius: 7px;
      background: var(--surface);
      transition: border-color 0.15s, color 0.15s;
    }
    .links a:hover { color: var(--text); border-color: var(--border-strong); }

    .stats {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 12px;
      margin-bottom: 22px;
    }

    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 15px 17px;
    }

    .card-clickable {
      cursor: pointer;
      text-align: left;
      width: 100%;
      color: inherit;
      font: inherit;
      transition: border-color 0.15s, background 0.15s;
    }
    .card-clickable:hover {
      border-color: rgba(220, 38, 38, 0.55);
      background: var(--surface-2);
    }
    .card-cta {
      color: var(--accent-text);
      font-weight: 600;
      margin-left: auto;
    }

    .label {
      font-size: 11px;
      color: var(--text-muted);
      text-transform: uppercase;
      letter-spacing: 0.07em;
      font-weight: 600;
    }

    .value {
      font-size: 21px;
      font-weight: 700;
      margin-top: 6px;
      letter-spacing: -0.015em;
    }

    .value-sm { font-size: 15px; font-weight: 600; margin-top: 6px; }
    .sub { font-size: 12px; color: var(--text-muted); margin-top: 5px; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }

    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      line-height: 1.4;
      white-space: nowrap;
    }
    .pill-new { background: var(--accent-soft); color: var(--accent-text); }
    .pill-ok { background: var(--ok-soft); color: var(--ok-text); }
    .pill-warn { background: var(--warn-soft); color: var(--warn-text); }
    .pill-error { background: var(--err-soft); color: var(--err-text); }
    .pill-muted { background: #27272a; color: var(--text-muted); }
    .pill-svc { background: rgba(59, 130, 246, 0.16); color: #60a5fa; }

    /* Mode Tabs */
    .tabs-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 12px;
      margin-bottom: 16px;
    }

    .tabs {
      display: inline-flex;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 9px;
      padding: 4px;
      gap: 4px;
    }

    .tab-btn {
      appearance: none;
      border: none;
      background: transparent;
      color: var(--text-muted);
      font: inherit;
      font-size: 13px;
      font-weight: 600;
      padding: 7px 14px;
      border-radius: 6px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      transition: background 0.15s, color 0.15s;
    }
    .tab-btn:hover { color: var(--text); }
    .tab-btn.active {
      background: var(--surface-hover);
      color: var(--text);
      box-shadow: inset 0 0 0 1px var(--border-strong);
    }

    .tab-count {
      font-size: 11px;
      padding: 1px 6px;
      border-radius: 999px;
      background: #27272a;
      color: var(--text-muted);
    }
    .tab-btn.active .tab-count {
      background: var(--accent-soft);
      color: var(--accent-text);
    }

    /* Jobs Workspace */
    .workspace {
      display: grid;
      grid-template-columns: 310px minmax(0, 1fr);
      gap: 16px;
      align-items: start;
    }

    @media (max-width: 920px) {
      .workspace { grid-template-columns: 1fr; }
    }

    .timeline-panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      overflow: hidden;
    }

    .timeline-head {
      padding: 12px 14px;
      background: var(--surface-2);
      border-bottom: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .timeline-title-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
    }

    .timeline-title {
      font-size: 12px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--text-muted);
    }

    .filter-pills { display: flex; gap: 6px; flex-wrap: wrap; }
    .filter-pill {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text-muted);
      font: inherit;
      font-size: 11px;
      font-weight: 600;
      padding: 4px 9px;
      border-radius: 999px;
      cursor: pointer;
      transition: all 0.15s;
    }
    .filter-pill:hover { color: var(--text); border-color: var(--border-strong); }
    .filter-pill.active {
      background: var(--accent-soft);
      border-color: rgba(220, 38, 38, 0.45);
      color: var(--accent-text);
    }

    .timeline-list {
      max-height: 680px;
      overflow-y: auto;
    }

    .job-item {
      width: 100%;
      text-align: left;
      appearance: none;
      border: none;
      border-bottom: 1px solid var(--border);
      border-left: 3px solid transparent;
      background: transparent;
      color: var(--text);
      padding: 12px 14px;
      cursor: pointer;
      display: flex;
      flex-direction: column;
      gap: 6px;
      font: inherit;
      transition: background 0.12s, border-color 0.12s;
    }
    .job-item:last-child { border-bottom: none; }
    .job-item:hover { background: var(--surface-hover); }
    .job-item.active {
      background: rgba(220, 38, 38, 0.08);
      border-left-color: var(--accent);
    }

    .job-item-top {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
    }
    .job-time { font-size: 13px; font-weight: 600; }
    .job-meta {
      font-size: 12px;
      color: var(--text-muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    /* Job Inspector */
    .detail-panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      overflow: hidden;
    }

    .detail-nav {
      padding: 12px 16px;
      background: var(--surface-2);
      border-bottom: 1px solid var(--border);
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
    }

    .nav-controls { display: flex; align-items: center; gap: 8px; }
    .nav-btn {
      appearance: none;
      border: 1px solid var(--border-strong);
      background: var(--surface);
      color: var(--text);
      font: inherit;
      font-size: 12px;
      font-weight: 600;
      padding: 6px 11px;
      border-radius: 7px;
      cursor: pointer;
      transition: background 0.12s, opacity 0.12s;
    }
    .nav-btn:hover:not(:disabled) { background: var(--surface-hover); }
    .nav-btn:disabled { opacity: 0.35; cursor: not-allowed; }
    .nav-pos { font-size: 12px; color: var(--text-muted); padding: 0 4px; }

    .job-summary-bar {
      padding: 14px 16px;
      border-bottom: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 12px;
    }

    .job-heading-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .job-heading { font-size: 17px; font-weight: 700; margin: 0; }
    .job-facts {
      display: flex;
      flex-wrap: wrap;
      gap: 14px;
      font-size: 12px;
      color: var(--text-muted);
    }
    .job-facts strong { color: var(--text); font-weight: 600; }

    .channels-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      font-size: 12px;
    }
    .channels-label { color: var(--text-dim); font-weight: 600; text-transform: uppercase; font-size: 11px; letter-spacing: 0.05em; }

    .error-box {
      margin: 14px 16px;
      padding: 12px 14px;
      border-radius: 8px;
      background: var(--err-soft);
      border: 1px solid rgba(239, 68, 68, 0.35);
      color: #fecaca;
      font-size: 13px;
    }

    /* Search & Filter Toolbar */
    .toolbar {
      padding: 12px 16px;
      border-bottom: 1px solid var(--border);
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: center;
      background: rgba(24, 24, 28, 0.55);
    }

    .search-input {
      flex: 1 1 240px;
      background: var(--bg);
      border: 1px solid var(--border-strong);
      border-radius: 7px;
      color: var(--text);
      font: inherit;
      font-size: 13px;
      padding: 8px 12px;
      outline: none;
    }
    .search-input:focus { border-color: var(--accent-text); }

    .cat-select {
      flex: 0 1 220px;
      background: var(--bg);
      border: 1px solid var(--border-strong);
      border-radius: 7px;
      color: var(--text);
      font: inherit;
      font-size: 13px;
      padding: 8px 10px;
      outline: none;
    }
    .cat-select:focus { border-color: var(--accent-text); }

    .toolbar-meta {
      font-size: 12px;
      color: var(--text-muted);
      margin-left: auto;
      display: flex;
      align-items: center;
      gap: 10px;
    }

    .clear-btn {
      appearance: none;
      border: none;
      background: transparent;
      color: var(--accent-text);
      font: inherit;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      padding: 2px 4px;
    }
    .clear-btn:hover { text-decoration: underline; }

    /* Table */
    .table-wrap { overflow-x: auto; }
    table {
      width: 100%;
      border-collapse: collapse;
    }
    th, td {
      padding: 11px 14px;
      text-align: left;
      border-bottom: 1px solid var(--border);
      font-size: 13px;
      vertical-align: top;
    }
    tr:last-child td { border-bottom: none; }
    th {
      background: var(--surface-2);
      color: var(--text-muted);
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      white-space: nowrap;
    }
    tbody tr:hover td { background: rgba(255, 255, 255, 0.02); }

    a.prod-link {
      color: var(--accent-text);
      text-decoration: none;
      font-weight: 600;
    }
    a.prod-link:hover { text-decoration: underline; }

    .prod-desc {
      margin-top: 4px;
      font-size: 12px;
      color: var(--text-muted);
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
      max-width: 520px;
    }

    code.sku {
      background: #27272a;
      color: #e4e4e7;
      padding: 2px 7px;
      border-radius: 5px;
      font-size: 12px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      white-space: nowrap;
    }

    .price-cell { white-space: nowrap; font-weight: 600; font-variant-numeric: tabular-nums; }
    .price-stack { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
    .price-strike { color: var(--text-muted); text-decoration: line-through; font-weight: 400; }
    .status-stack { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 5px; }
    .pill svg { width: 12px; height: 12px; flex-shrink: 0; }
    .pill-sale {
      background: rgba(220, 38, 38, 0.22);
      border: 1px solid rgba(248, 113, 113, 0.45);
      color: #fca5a5;
    }
    .muted { color: var(--text-muted); }

    .job-jump-btn {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--text-muted);
      font: inherit;
      font-size: 12px;
      padding: 3px 8px;
      border-radius: 6px;
      cursor: pointer;
      white-space: nowrap;
    }
    .job-jump-btn:hover { color: var(--text); border-color: var(--border-strong); }

    .empty-state {
      text-align: center;
      padding: 44px 20px;
      color: var(--text-muted);
      font-size: 14px;
    }
    .empty-state strong { display: block; color: var(--text); margin-bottom: 6px; font-size: 15px; }

    /* Catalog SKU Browser */
    .prefix-bar {
      padding: 12px 16px;
      border-bottom: 1px solid var(--border);
      background: var(--surface-2);
      display: flex;
      flex-wrap: wrap;
      gap: 7px;
      align-items: center;
    }
    .prefix-label {
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--text-dim);
      margin-right: 4px;
    }
    .prefix-chip {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text-muted);
      font: inherit;
      font-size: 12px;
      font-weight: 600;
      padding: 4px 10px;
      border-radius: 999px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: all 0.12s;
    }
    .prefix-chip:hover { color: var(--text); border-color: var(--border-strong); }
    .prefix-chip.active {
      background: var(--accent-soft);
      border-color: rgba(220, 38, 38, 0.5);
      color: var(--accent-text);
    }
    .prefix-chip span.cnt {
      font-size: 11px;
      color: var(--text-dim);
      font-variant-numeric: tabular-nums;
    }
    .prefix-chip.active span.cnt { color: var(--accent-text); opacity: 0.9; }

    .status-filter-bar {
      padding: 10px 16px;
      border-bottom: 1px solid var(--border);
      background: rgba(18, 18, 21, 0.72);
      display: flex;
      flex-wrap: wrap;
      gap: 7px;
      align-items: center;
    }
    .status-chip {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text-muted);
      font: inherit;
      font-size: 12px;
      font-weight: 600;
      padding: 4px 10px;
      border-radius: 999px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: all 0.12s;
    }
    .status-chip svg { width: 12px; height: 12px; flex-shrink: 0; }
    .status-chip:hover { color: var(--text); border-color: var(--border-strong); }
    .status-chip span.cnt {
      font-size: 11px;
      color: var(--text-dim);
      font-variant-numeric: tabular-nums;
    }
    .status-chip[data-sf="in_stock"].active {
      background: var(--ok-soft);
      border-color: rgba(34, 197, 94, 0.55);
      color: var(--ok-text);
    }
    .status-chip[data-sf="in_stock"].active span.cnt { color: var(--ok-text); opacity: 0.9; }
    .status-chip[data-sf="backorder"].active {
      background: var(--warn-soft);
      border-color: rgba(245, 158, 11, 0.55);
      color: var(--warn-text);
    }
    .status-chip[data-sf="backorder"].active span.cnt { color: var(--warn-text); opacity: 0.9; }
    .status-chip[data-sf="discontinued"].active {
      background: var(--err-soft);
      border-color: rgba(239, 68, 68, 0.55);
      color: var(--err-text);
    }
    .status-chip[data-sf="discontinued"].active span.cnt { color: var(--err-text); opacity: 0.9; }
    .status-chip[data-sf="on_sale"].active {
      background: rgba(220, 38, 38, 0.22);
      border-color: rgba(248, 113, 113, 0.55);
      color: #fca5a5;
    }
    .status-chip[data-sf="on_sale"].active span.cnt { color: #fca5a5; opacity: 0.9; }
    .status-filter-hint {
      margin-left: auto;
      font-size: 11px;
      color: var(--text-dim);
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }

    .catalog-layout {
      display: grid;
      grid-template-columns: minmax(0, 1fr) 360px;
      gap: 16px;
      align-items: start;
    }
    @media (max-width: 980px) {
      .catalog-layout { grid-template-columns: 1fr; }
    }

    .preview-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 16px;
      position: sticky;
      top: 16px;
    }
    .preview-title {
      font-size: 16px;
      font-weight: 700;
      margin: 8px 0 6px;
      line-height: 1.35;
    }
    .preview-trail {
      font-size: 12px;
      color: var(--text-muted);
      margin-bottom: 10px;
    }
    .preview-meta {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
      margin: 10px 0 12px;
    }
    .preview-desc {
      font-size: 13px;
      color: var(--text-muted);
      line-height: 1.55;
      margin: 0 0 14px;
    }
    .preview-open {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      width: 100%;
      padding: 9px 14px;
      border-radius: 7px;
      background: var(--accent);
      color: #ffffff;
      font-size: 13px;
      font-weight: 600;
      text-decoration: none;
      transition: opacity 0.15s;
    }
    .preview-open:hover { opacity: 0.9; }

    .row-actions {
      display: flex;
      gap: 6px;
      align-items: center;
      white-space: nowrap;
    }
    .action-btn {
      appearance: none;
      border: 1px solid var(--border-strong);
      background: var(--surface-2);
      color: var(--text);
      font: inherit;
      font-size: 12px;
      font-weight: 600;
      padding: 4px 9px;
      border-radius: 6px;
      cursor: pointer;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
    }
    .action-btn:hover { background: var(--surface-hover); border-color: var(--accent-text); }
    .action-btn.active { background: var(--accent-soft); border-color: var(--accent); color: var(--accent-text); }

    .pagination-bar {
      padding: 12px 16px;
      border-top: 1px solid var(--border);
      background: var(--surface-2);
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      font-size: 12px;
      color: var(--text-muted);
    }

    /* Watchlist Controls & Unlock Modal */
    .watch-btn {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--text-muted);
      font: inherit;
      font-size: 12px;
      font-weight: 600;
      padding: 3px 8px;
      border-radius: 6px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      white-space: nowrap;
      transition: all 0.12s;
    }
    .watch-btn:hover { color: var(--text); border-color: var(--border-strong); }
    .watch-btn.watching {
      background: var(--warn-soft);
      border-color: rgba(245, 158, 11, 0.5);
      color: var(--warn-text);
    }
    .watch-btn-full {
      width: 100%;
      justify-content: center;
      padding: 8px 12px;
      margin-bottom: 8px;
    }

    .unlock-btn {
      appearance: none;
      border: 1px solid var(--border-strong);
      background: var(--surface);
      color: var(--text);
      font: inherit;
      font-size: 13px;
      font-weight: 600;
      padding: 6px 11px;
      border-radius: 7px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: border-color 0.15s, background 0.15s;
    }
    .unlock-btn:hover { border-color: var(--accent-text); background: var(--surface-2); }
    .unlock-btn.unlocked {
      border-color: rgba(34, 197, 94, 0.45);
      background: var(--ok-soft);
      color: var(--ok-text);
    }

    .watchlist-box {
      padding: 14px 16px;
      border-bottom: 1px solid var(--border);
      background: rgba(18, 18, 21, 0.9);
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .watchlist-header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
    }
    .watchlist-mode {
      font-size: 13px;
      color: var(--text-muted);
    }
    .watchlist-mode strong { color: var(--text); }
    .watchlist-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
      gap: 12px;
    }
    .watchlist-col {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .watchlist-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      min-height: 24px;
    }
    .wl-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 8px;
      border-radius: 999px;
      background: var(--warn-soft);
      border: 1px solid rgba(245, 158, 11, 0.4);
      color: var(--warn-text);
      font-size: 12px;
      font-weight: 600;
    }
    .wl-chip button {
      appearance: none;
      border: none;
      background: transparent;
      color: inherit;
      font-size: 14px;
      line-height: 1;
      cursor: pointer;
      padding: 0 2px;
      opacity: 0.8;
    }
    .wl-chip button:hover { opacity: 1; }
    .wl-form {
      display: flex;
      gap: 6px;
      margin-top: auto;
    }
    .wl-form input {
      flex: 1;
      min-width: 0;
      background: var(--surface);
      border: 1px solid var(--border-strong);
      border-radius: 6px;
      color: var(--text);
      font: inherit;
      font-size: 12px;
      padding: 6px 9px;
      outline: none;
    }
    .wl-form input:focus { border-color: var(--accent-text); }

    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.72);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
      z-index: 1000;
    }
    .modal-card {
      width: 100%;
      max-width: 420px;
      background: var(--surface);
      border: 1px solid var(--border-strong);
      border-radius: 12px;
      padding: 20px;
      box-shadow: 0 24px 60px rgba(0, 0, 0, 0.6);
    }
    .modal-card h3 { margin: 0 0 6px; font-size: 17px; }
    .modal-card p { margin: 0 0 14px; font-size: 13px; color: var(--text-muted); }
    .modal-input {
      width: 100%;
      background: var(--bg);
      border: 1px solid var(--border-strong);
      border-radius: 7px;
      color: var(--text);
      font: inherit;
      font-size: 13px;
      padding: 9px 11px;
      margin-bottom: 10px;
      outline: none;
    }
    .modal-input:focus { border-color: var(--accent-text); }
    .modal-check {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 12px;
      color: var(--text-muted);
      margin-bottom: 14px;
      cursor: pointer;
    }
    .modal-actions {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
    }
    .modal-error {
      font-size: 12px;
      color: var(--err-text);
      margin-bottom: 10px;
    }
    .btn-primary {
      appearance: none;
      border: none;
      background: var(--accent);
      color: #ffffff;
      font: inherit;
      font-size: 13px;
      font-weight: 600;
      padding: 7px 14px;
      border-radius: 7px;
      cursor: pointer;
    }
    .btn-primary:hover { opacity: 0.92; }

    .toast-notice {
      position: fixed;
      right: 20px;
      bottom: 20px;
      background: var(--surface-2);
      border: 1px solid var(--border-strong);
      color: var(--text);
      padding: 10px 14px;
      border-radius: 8px;
      font-size: 13px;
      font-weight: 500;
      box-shadow: 0 12px 30px rgba(0, 0, 0, 0.45);
      z-index: 1100;
    }

    .hidden { display: none !important; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="header">
      <div>
        <div class="brand-row">
          <span class="badge">haastooling.com</span>
          <span class="pill pill-muted">${escapeHtml(timeZone)}</span>
        </div>
        <h1>Haas Tooling New Product Monitor</h1>
      </div>
      <div class="links">
        <button id="btn-unlock-watchlist" type="button" class="unlock-btn" title="Unlock watchlist editing with your ADMIN_TOKEN">
          🔒 Unlock Watchlist
        </button>
        <a href="/api/jobs">Jobs JSON</a>
        <a href="/api/skus">SKUs JSON</a>
        <a href="/api/price-changes">Prices JSON</a>
        <a href="/api/latest">Latest JSON</a>
        <a href="/feed.xml">Atom Feed</a>
      </div>
    </div>

    <div class="stats">
      <button id="card-browse-skus" type="button" class="card card-clickable" title="Click to browse all tracked catalog SKUs">
        <div class="label">Tracked Catalog SKUs</div>
        <div class="value">${escapeHtml(totalTracked)}</div>
        <div class="sub"><span>Tooling &amp; Service Parts</span><span class="card-cta">Browse →</span></div>
      </button>
      <div class="card">
        <div class="label">Check Schedule</div>
        <div class="value-sm">${escapeHtml(scheduleDisplay)}</div>
        <div class="sub">${escapeHtml(timeZone)} (EST/EDT auto)</div>
      </div>
      <div class="card">
        <div class="label">Last Check</div>
        <div class="value-sm">${escapeHtml(lastCheckedTime)}</div>
        <div class="sub"><span class="pill ${lastStatusClass}">${escapeHtml(lastStatusLabel)}</span></div>
      </div>
      <div class="card">
        <div class="label">Tracked Jobs</div>
        <div class="value">${jobs.length.toLocaleString("en-US")}</div>
        <div class="sub">${recentFinds.length.toLocaleString("en-US")} new product(s) logged</div>
      </div>
      <button id="card-browse-prices" type="button" class="card card-clickable" title="Click to view tracked price changes">
        <div class="label">Price Changes</div>
        <div class="value">${priceChanges.length.toLocaleString("en-US")}</div>
        <div class="sub"><span>${escapeHtml(priceScanSub)}</span><span class="card-cta">View →</span></div>
      </button>
    </div>

    <div class="tabs-bar">
      <div class="tabs" role="tablist">
        <button id="tab-jobs" class="tab-btn active" type="button" role="tab" aria-selected="true">
          Tracked Jobs <span class="tab-count">${jobs.length}</span>
        </button>
        <button id="tab-all" class="tab-btn" type="button" role="tab" aria-selected="false">
          All Finds <span class="tab-count">${recentFinds.length}</span>
        </button>
        <button id="tab-prices" class="tab-btn" type="button" role="tab" aria-selected="false">
          Price Changes <span class="tab-count">${priceChanges.length}</span>
        </button>
        <button id="tab-catalog" class="tab-btn" type="button" role="tab" aria-selected="false">
          Catalog SKUs <span class="tab-count">${escapeHtml(totalTracked)}</span>
        </button>
      </div>
      <div id="tab-hint" class="sub" style="margin:0;">Showing notable jobs (new products or errors). Use ← / → keys to step between jobs.</div>
    </div>

    <section id="view-jobs">
      <div class="workspace">
        <aside class="timeline-panel">
          <div class="timeline-head">
            <div class="timeline-title-row">
              <span class="timeline-title">Job History</span>
              <span id="timeline-count" class="muted" style="font-size:12px;"></span>
            </div>
            <div class="filter-pills">
              <button class="filter-pill active" type="button" data-status-filter="all">All</button>
              <button class="filter-pill" type="button" data-status-filter="new_products">New Products</button>
              <button class="filter-pill" type="button" data-status-filter="error">Errors</button>
            </div>
          </div>
          <div id="timeline-list" class="timeline-list"></div>
        </aside>

        <main id="job-detail" class="detail-panel"></main>
      </div>
    </section>

    <section id="view-all" class="detail-panel hidden">
      <div id="all-status-bar" class="status-filter-bar"></div>
      <div class="toolbar">
        <input id="all-search" class="search-input" type="search" placeholder="Search SKU, product name, category, or description across all jobs..." />
        <select id="all-category" class="cat-select">
          <option value="">All Categories</option>
        </select>
        <div class="toolbar-meta">
          <span id="all-match-count"></span>
          <button id="all-clear" class="clear-btn hidden" type="button">Clear</button>
        </div>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>SKU</th>
              <th>Product</th>
              <th>Category</th>
              <th>Original</th>
              <th>Sale</th>
              <th>Winner's Circle</th>
              <th>Availability</th>
              <th>Job / Discovered</th>
            </tr>
          </thead>
          <tbody id="all-finds-body"></tbody>
        </table>
      </div>
    </section>

    <section id="view-prices" class="detail-panel hidden">
      <div class="watchlist-box">
        <div class="watchlist-header">
          <div id="watchlist-mode-text" class="watchlist-mode"></div>
          <div class="nav-controls">
            <button id="btn-clear-watchlist" type="button" class="clear-btn hidden">Clear Watchlist</button>
          </div>
        </div>
        <div class="watchlist-grid">
          <div class="watchlist-col">
            <div class="label">Watched SKUs</div>
            <div id="wl-skus-chips" class="watchlist-chips"></div>
            <form id="wl-add-sku-form" class="wl-form">
              <input id="wl-sku-input" type="text" placeholder="Add SKU (e.g. 09-0020)..." />
              <button type="submit" class="action-btn">+ Watch</button>
            </form>
          </div>
          <div class="watchlist-col">
            <div class="label">Watched Categories</div>
            <div id="wl-cats-chips" class="watchlist-chips"></div>
            <form id="wl-add-cat-form" class="wl-form">
              <input id="wl-cat-input" type="text" placeholder="Add category (e.g. Steady Rests, Service Parts)..." />
              <button type="submit" class="action-btn">+ Watch</button>
            </form>
          </div>
        </div>
      </div>
      <div id="prices-meta-bar" class="prefix-bar" style="justify-content:space-between;">
        <div class="filter-pills">
          <button class="filter-pill active" type="button" data-price-filter="all">All Changes</button>
          <button class="filter-pill" type="button" data-price-filter="drop">Drops &amp; Sales</button>
          <button class="filter-pill" type="button" data-price-filter="increase">Increases</button>
          <button class="filter-pill" type="button" data-price-filter="watched">Watched Only</button>
        </div>
        <div id="prices-scan-status" class="muted" style="font-size:12px;"></div>
      </div>
      <div class="toolbar">
        <input id="prices-search" class="search-input" type="search" placeholder="Search price changes by SKU, product name, or category..." />
        <select id="prices-category" class="cat-select">
          <option value="">All Categories</option>
        </select>
        <div class="toolbar-meta">
          <span id="prices-match-count"></span>
          <button id="prices-clear" class="clear-btn hidden" type="button">Clear</button>
        </div>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>SKU</th>
              <th>Product</th>
              <th>Category</th>
              <th>Old → New</th>
              <th>Change</th>
              <th>Type</th>
              <th>Detected</th>
            </tr>
          </thead>
          <tbody id="prices-body"></tbody>
        </table>
      </div>
    </section>

    <section id="view-catalog" class="detail-panel hidden">
      <div id="catalog-topcat-bar" class="prefix-bar">
        <span class="prefix-label">Categories</span>
        <span class="muted" style="font-size:12px;">Loading categories...</span>
      </div>
      <div id="catalog-status-bar" class="status-filter-bar"></div>
      <div class="toolbar">
        <input id="catalog-search" class="search-input" type="search" placeholder="Search SKU, product name, or category across the full catalog..." />
        <select id="catalog-subcat" class="cat-select" style="flex:0 1 210px;">
          <option value="">All Subcategories</option>
        </select>
        <select id="catalog-prefix" class="cat-select" style="flex:0 1 135px;">
          <option value="">All Series</option>
        </select>
        <select id="catalog-sort" class="cat-select" style="flex:0 1 185px;">
          <option value="asc">SKU A → Z</option>
          <option value="desc">SKU Z → A</option>
          <option value="new_first">Newest Finds First</option>
          <option value="savings_desc">Biggest Discount %</option>
          <option value="price_asc">Price: Low → High</option>
          <option value="price_desc">Price: High → Low</option>
        </select>
        <select id="catalog-limit" class="cat-select" style="flex:0 1 115px;">
          <option value="25">25 / page</option>
          <option value="50" selected>50 / page</option>
          <option value="100">100 / page</option>
        </select>
        <div class="toolbar-meta">
          <button id="btn-watch-current-cat" type="button" class="watch-btn hidden"></button>
          <span id="catalog-match-count"></span>
          <button id="catalog-clear" class="clear-btn hidden" type="button">Clear</button>
        </div>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>SKU</th>
              <th>Product</th>
              <th>Category</th>
              <th>Original</th>
              <th>Sale</th>
              <th>Winner's Circle</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody id="catalog-body">
            <tr><td colspan="7" class="empty-state">Loading tracked catalog SKUs...</td></tr>
          </tbody>
        </table>
      </div>
      <div class="pagination-bar">
        <span id="catalog-page-info">Page 1 of 1</span>
        <div class="nav-controls">
          <button id="cat-first" class="nav-btn" type="button" disabled>« First</button>
          <button id="cat-prev" class="nav-btn" type="button" disabled>← Prev</button>
          <button id="cat-next" class="nav-btn" type="button" disabled>Next →</button>
          <button id="cat-last" class="nav-btn" type="button" disabled>Last »</button>
        </div>
      </div>
    </section>

    <noscript>
      <div class="card" style="margin-top:16px;">
        <strong>JavaScript is disabled.</strong> Latest items: ${escapeHtml(noscriptSummary)}
      </div>
    </noscript>
  </div>

  <div id="unlock-modal" class="modal-backdrop hidden" role="dialog" aria-modal="true" aria-labelledby="unlock-modal-title">
    <div class="modal-card">
      <h3 id="unlock-modal-title">Unlock Watchlist Editing</h3>
      <p>Enter your Worker <code>ADMIN_TOKEN</code> once to star SKUs and categories for price-change alerts directly from the dashboard.</p>
      <form id="unlock-form">
        <input id="unlock-token-input" class="modal-input" type="password" placeholder="Paste ADMIN_TOKEN..." autocomplete="current-password" required />
        <label class="modal-check">
          <input id="unlock-remember" type="checkbox" checked />
          Remember token on this browser (localStorage)
        </label>
        <div id="unlock-error" class="modal-error hidden"></div>
        <div class="modal-actions">
          <button id="unlock-cancel" type="button" class="nav-btn">Cancel</button>
          <button id="unlock-submit" type="submit" class="btn-primary">Unlock</button>
        </div>
      </form>
    </div>
  </div>
  <div id="toast-notice" class="toast-notice hidden"></div>

  <script id="dashboard-data" type="application/json">${safeJsonForScript(clientPayload)}</script>
  <script>
    (() => {
      const dataEl = document.getElementById("dashboard-data");
      const state = JSON.parse(dataEl.textContent || "{}");
      const allJobs = Array.isArray(state.jobs) ? state.jobs : [];
      const allFinds = Array.isArray(state.allFinds) ? state.allFinds : [];
      const allPriceChanges = Array.isArray(state.priceChanges) ? state.priceChanges : [];
      const lastPriceRun = state.lastPriceRun || null;
      let watchlist = {
        skus: Array.isArray(state.watchlist && state.watchlist.skus) ? [...state.watchlist.skus] : [],
        categories: Array.isArray(state.watchlist && state.watchlist.categories)
          ? [...state.watchlist.categories]
          : [],
        updatedAt: (state.watchlist && state.watchlist.updatedAt) || "",
      };

      const TOKEN_STORAGE_KEY = "haas_monitor_admin_token";
      let adminToken = "";
      try {
        adminToken =
          window.localStorage.getItem(TOKEN_STORAGE_KEY) ||
          window.sessionStorage.getItem(TOKEN_STORAGE_KEY) ||
          "";
      } catch {
        adminToken = "";
      }
      let pendingWatchAction = null;
      let toastTimer = null;

      let activeTab = "jobs";
      let statusFilter = "all";
      let selectedJobId = allJobs[0] ? allJobs[0].id : null;
      let jobSearch = "";
      let jobCategory = "";
      let jobStatuses = [];
      let allSearch = "";
      let allCategory = "";
      let allStatuses = [];
      let priceFilter = "all";
      let priceSearch = "";
      let priceCategory = "";

      const tabJobsBtn = document.getElementById("tab-jobs");
      const tabAllBtn = document.getElementById("tab-all");
      const tabPricesBtn = document.getElementById("tab-prices");
      const tabCatalogBtn = document.getElementById("tab-catalog");
      const cardBrowseSkus = document.getElementById("card-browse-skus");
      const cardBrowsePrices = document.getElementById("card-browse-prices");
      const tabHint = document.getElementById("tab-hint");
      const viewJobs = document.getElementById("view-jobs");
      const viewAll = document.getElementById("view-all");
      const viewPrices = document.getElementById("view-prices");
      const viewCatalog = document.getElementById("view-catalog");
      const pricesScanStatus = document.getElementById("prices-scan-status");
      const pricesSearchInput = document.getElementById("prices-search");
      const pricesCategorySelect = document.getElementById("prices-category");
      const pricesMatchCount = document.getElementById("prices-match-count");
      const pricesClearBtn = document.getElementById("prices-clear");
      const pricesBody = document.getElementById("prices-body");
      const btnUnlockWatchlist = document.getElementById("btn-unlock-watchlist");
      const btnWatchCurrentCat = document.getElementById("btn-watch-current-cat");
      const watchlistModeText = document.getElementById("watchlist-mode-text");
      const btnClearWatchlist = document.getElementById("btn-clear-watchlist");
      const wlSkusChips = document.getElementById("wl-skus-chips");
      const wlCatsChips = document.getElementById("wl-cats-chips");
      const wlAddSkuForm = document.getElementById("wl-add-sku-form");
      const wlSkuInput = document.getElementById("wl-sku-input");
      const wlAddCatForm = document.getElementById("wl-add-cat-form");
      const wlCatInput = document.getElementById("wl-cat-input");
      const unlockModal = document.getElementById("unlock-modal");
      const unlockForm = document.getElementById("unlock-form");
      const unlockTokenInput = document.getElementById("unlock-token-input");
      const unlockRemember = document.getElementById("unlock-remember");
      const unlockError = document.getElementById("unlock-error");
      const unlockCancel = document.getElementById("unlock-cancel");
      const unlockSubmit = document.getElementById("unlock-submit");
      const toastNotice = document.getElementById("toast-notice");
      const timelineList = document.getElementById("timeline-list");
      const timelineCount = document.getElementById("timeline-count");
      const jobDetail = document.getElementById("job-detail");
      const allSearchInput = document.getElementById("all-search");
      const allCategorySelect = document.getElementById("all-category");
      const allMatchCount = document.getElementById("all-match-count");
      const allClearBtn = document.getElementById("all-clear");
      const allFindsBody = document.getElementById("all-finds-body");
      const allStatusBar = document.getElementById("all-status-bar");

      // Catalog browser state
      const catalogTopCatBar = document.getElementById("catalog-topcat-bar");
      const catalogStatusBar = document.getElementById("catalog-status-bar");
      const catalogSearchInput = document.getElementById("catalog-search");
      const catalogSubCatSelect = document.getElementById("catalog-subcat");
      const catalogPrefixSelect = document.getElementById("catalog-prefix");
      const catalogSortSelect = document.getElementById("catalog-sort");
      const catalogLimitSelect = document.getElementById("catalog-limit");
      const catalogMatchCount = document.getElementById("catalog-match-count");
      const catalogClearBtn = document.getElementById("catalog-clear");
      const catalogBody = document.getElementById("catalog-body");
      const catalogPageInfo = document.getElementById("catalog-page-info");
      const catFirstBtn = document.getElementById("cat-first");
      const catPrevBtn = document.getElementById("cat-prev");
      const catNextBtn = document.getElementById("cat-next");
      const catLastBtn = document.getElementById("cat-last");

      let catalogState = {
        loaded: false,
        loading: false,
        topCategory: "",
        category: "",
        prefix: "",
        query: "",
        statuses: [],
        sort: "asc",
        page: 1,
        limit: 50,
        totalPages: 1,
        lastData: null,
      };
      let catalogSearchTimer = null;
      const liveStockCache = new Map();
      let stockHydrateGen = 0;

      function esc(str) {
        return String(str ?? "")
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;");
      }

      function showToast(msg) {
        if (!toastNotice) return;
        toastNotice.textContent = msg;
        toastNotice.classList.remove("hidden");
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(() => toastNotice.classList.add("hidden"), 2800);
      }

      function isSkuWatched(sku) {
        const lower = String(sku || "").toLowerCase();
        return watchlist.skus.some((s) => s.toLowerCase() === lower);
      }

      function isCategoryWatched(cat) {
        const lower = String(cat || "").toLowerCase();
        return watchlist.categories.some((c) => c.toLowerCase() === lower);
      }

      function matchesCurrentWatchlist(item) {
        if (isSkuWatched(item.sku)) return true;
        if (watchlist.categories.length === 0) return false;
        const hay = [
          item.name || "",
          item.category || "",
          item.topCategory || "",
          ...(Array.isArray(item.breadcrumbs) ? item.breadcrumbs : []),
        ]
          .join(" ")
          .toLowerCase();
        return watchlist.categories.some((term) => hay.includes(term.toLowerCase()));
      }

      function watchStarButton(sku, compact) {
        const watched = isSkuWatched(sku);
        const label = compact ? (watched ? "★" : "☆") : watched ? "★ Watching" : "☆ Watch";
        const title = watched
          ? "Remove " + sku + " from price-change watchlist"
          : "Watch " + sku + " for price-change alerts";
        return (
          '<button type="button" class="watch-btn' +
          (watched ? " watching" : "") +
          '" data-watch-sku="' +
          esc(sku) +
          '" title="' +
          esc(title) +
          '">' +
          label +
          "</button>"
        );
      }

      function updateUnlockButtonUi() {
        if (!btnUnlockWatchlist) return;
        const totalWl = watchlist.skus.length + watchlist.categories.length;
        if (adminToken) {
          btnUnlockWatchlist.classList.add("unlocked");
          btnUnlockWatchlist.textContent =
            "🔓 Watchlist Unlocked" + (totalWl > 0 ? " (" + totalWl + ")" : "");
          btnUnlockWatchlist.title = "Click to lock watchlist editing on this browser";
        } else {
          btnUnlockWatchlist.classList.remove("unlocked");
          btnUnlockWatchlist.textContent =
            "🔒 Unlock Watchlist" + (totalWl > 0 ? " (" + totalWl + ")" : "");
          btnUnlockWatchlist.title = "Unlock watchlist editing with your ADMIN_TOKEN";
        }
      }

      function openUnlockModal(afterUnlock) {
        pendingWatchAction = afterUnlock || null;
        unlockError.classList.add("hidden");
        unlockError.textContent = "";
        unlockTokenInput.value = "";
        unlockModal.classList.remove("hidden");
        setTimeout(() => unlockTokenInput.focus(), 20);
      }

      function closeUnlockModal() {
        unlockModal.classList.add("hidden");
        pendingWatchAction = null;
      }

      async function persistWatchlist(nextSkus, nextCats, successMsg) {
        if (!adminToken) {
          openUnlockModal(() => persistWatchlist(nextSkus, nextCats, successMsg));
          return;
        }
        try {
          const res = await fetch("/api/watchlist", {
            method: "PUT",
            headers: {
              Authorization: "Bearer " + adminToken,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ skus: nextSkus, categories: nextCats }),
          });
          if (res.status === 401) {
            adminToken = "";
            try {
              window.localStorage.removeItem(TOKEN_STORAGE_KEY);
              window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
            } catch {}
            updateUnlockButtonUi();
            openUnlockModal(() => persistWatchlist(nextSkus, nextCats, successMsg));
            showToast("Session expired — please re-enter your ADMIN_TOKEN.");
            return;
          }
          if (!res.ok) {
            const errJson = await res.json().catch(() => ({}));
            throw new Error(errJson.error || "HTTP " + res.status);
          }
          const data = await res.json();
          watchlist = data.watchlist || { skus: nextSkus, categories: nextCats, updatedAt: "" };
          for (const pc of allPriceChanges) {
            pc.watched = matchesCurrentWatchlist(pc);
          }
          refreshAllWatchUi();
          if (successMsg) showToast(successMsg);
        } catch (err) {
          showToast("Failed to update watchlist: " + (err && err.message ? err.message : String(err)));
        }
      }

      function toggleWatchSku(sku) {
        const clean = String(sku || "").trim();
        if (!clean) return;
        const exists = isSkuWatched(clean);
        const nextSkus = exists
          ? watchlist.skus.filter((s) => s.toLowerCase() !== clean.toLowerCase())
          : [...watchlist.skus, clean];
        persistWatchlist(
          nextSkus,
          watchlist.categories,
          exists ? "Removed " + clean + " from watchlist" : "Watching " + clean + " for price alerts",
        );
      }

      function toggleWatchCategory(cat) {
        const clean = String(cat || "").trim();
        if (!clean) return;
        const exists = isCategoryWatched(clean);
        const nextCats = exists
          ? watchlist.categories.filter((c) => c.toLowerCase() !== clean.toLowerCase())
          : [...watchlist.categories, clean];
        persistWatchlist(
          watchlist.skus,
          nextCats,
          exists
            ? 'Removed category "' + clean + '" from watchlist'
            : 'Watching category "' + clean + '" for price alerts',
        );
      }

      function renderWatchlistPanel() {
        const skuCount = watchlist.skus.length;
        const catCount = watchlist.categories.length;
        const total = skuCount + catCount;

        if (watchlistModeText) {
          watchlistModeText.innerHTML =
            total === 0
              ? "<strong>Alert Mode: All Catalog Price Changes</strong> — star any SKU or add a category below to narrow notifications."
              : "<strong>Alert Mode: Watched Only</strong> (" +
                skuCount +
                " SKU" +
                (skuCount === 1 ? "" : "s") +
                ", " +
                catCount +
                " categor" +
                (catCount === 1 ? "y" : "ies") +
                ") — all catalog changes still appear in the table below.";
        }
        if (btnClearWatchlist) {
          btnClearWatchlist.classList.toggle("hidden", total === 0);
        }

        if (wlSkusChips) {
          wlSkusChips.innerHTML =
            skuCount === 0
              ? '<span class="muted" style="font-size:12px;">No specific SKUs watched yet. Click ☆ Watch on any SKU across the dashboard.</span>'
              : watchlist.skus
                  .map(
                    (s) =>
                      '<span class="wl-chip"><code>' +
                      esc(s) +
                      '</code><button type="button" data-watch-sku="' +
                      esc(s) +
                      '" title="Remove ' +
                      esc(s) +
                      '">×</button></span>',
                  )
                  .join("");
        }

        if (wlCatsChips) {
          wlCatsChips.innerHTML =
            catCount === 0
              ? '<span class="muted" style="font-size:12px;">No categories watched yet. Add a category below or click ☆ Watch Category in Catalog SKUs.</span>'
              : watchlist.categories
                  .map(
                    (c) =>
                      '<span class="wl-chip">' +
                      esc(c) +
                      '<button type="button" data-watch-cat="' +
                      esc(c) +
                      '" title="Remove ' +
                      esc(c) +
                      '">×</button></span>',
                  )
                  .join("");
        }
      }

      function updateCatalogWatchCatButton() {
        if (!btnWatchCurrentCat) return;
        const activeCat = catalogState.category || catalogState.topCategory;
        if (!activeCat) {
          btnWatchCurrentCat.classList.add("hidden");
          return;
        }
        const watched = isCategoryWatched(activeCat);
        btnWatchCurrentCat.classList.remove("hidden");
        btnWatchCurrentCat.classList.toggle("watching", watched);
        btnWatchCurrentCat.setAttribute("data-watch-cat", activeCat);
        btnWatchCurrentCat.textContent =
          (watched ? "★ Watching: " : "☆ Watch: ") + activeCat;
      }

      function refreshAllWatchUi() {
        updateUnlockButtonUi();
        renderWatchlistPanel();
        initPricesControls();
        updateCatalogWatchCatButton();
        if (activeTab === "prices") renderPriceChanges();
        if (activeTab === "all") renderAllFinds();
        if (activeTab === "jobs") renderJobsView();
        if (activeTab === "catalog" && catalogState.lastData) {
          renderCatalogData(catalogState.lastData);
        }
      }

      function formatPrice(p) {
        if (!p.price) return "—";
        const num = Number.parseFloat(p.price);
        const formatted = Number.isNaN(num)
          ? p.price
          : num.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        const prefix = !p.currency || p.currency === "USD" ? "$" : p.currency + " ";
        return prefix + formatted;
      }

      function renderPricingCells(item) {
        const cur = item.currency || "USD";
        const origRaw = item.originalPrice || item.price;
        const saleRaw = item.salePrice || null;
        const wcRaw = item.winnersCirclePrice || null;

        const origFmt = origRaw ? formatPrice({ price: origRaw, currency: cur }) : "—";
        const origCell = saleRaw
          ? '<td class="price-cell"><span class="price-strike">' + esc(origFmt) + "</span></td>"
          : '<td class="price-cell">' + esc(origFmt) + "</td>";

        const saleCell = saleRaw
          ? '<td class="price-cell"><span class="price-stack"><span>' +
            esc(formatPrice({ price: saleRaw, currency: cur })) +
            "</span>" +
            (typeof item.saleSavingsPct === "number" && item.saleSavingsPct > 0
              ? '<span class="pill pill-ok">-' + esc(item.saleSavingsPct.toFixed(1)) + "%</span>"
              : "") +
            "</span></td>"
          : '<td class="muted">—</td>';

        const wcCell = wcRaw
          ? '<td class="price-cell"><span class="price-stack"><span>' +
            esc(formatPrice({ price: wcRaw, currency: cur })) +
            "</span>" +
            (typeof item.winnersCircleSavingsPct === "number" && item.winnersCircleSavingsPct > 0
              ? '<span class="pill pill-new">-' +
                esc(item.winnersCircleSavingsPct.toFixed(1)) +
                "%</span>"
              : "") +
            "</span></td>"
          : '<td class="muted">—</td>';

        return origCell + saleCell + wcCell;
      }

      const ICON_CHECK =
        '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6.25"/><path d="M5.5 8.2 7.2 10l3.5-3.8"/></svg>';
      const ICON_CLOCK =
        '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6.25"/><path d="M8 4.6V8l2.3 1.4"/></svg>';
      const ICON_TAG =
        '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 8.4V3.5a1 1 0 0 1 1-1h4.9l5.1 5.1a1.2 1.2 0 0 1 0 1.7l-3.2 3.2a1.2 1.2 0 0 1-1.7 0L2.5 8.4Z"/><circle cx="5.8" cy="5.8" r="0.9" fill="currentColor" stroke="none"/></svg>';
      const ICON_X =
        '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6.25"/><path d="M5.8 5.8 10.2 10.2M10.2 5.8 5.8 10.2"/></svg>';

      function formatBackorderDate(isoDate) {
        if (!isoDate) return null;
        const parts = String(isoDate).split("-");
        if (parts.length !== 3) return isoDate;
        const dt = new Date(
          Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])),
        );
        if (Number.isNaN(dt.getTime())) return isoDate;
        return new Intl.DateTimeFormat("en-US", {
          timeZone: "UTC",
          month: "short",
          day: "numeric",
          year: "numeric",
        }).format(dt);
      }

      function renderStatusBadges(item, liveOverride) {
        const live = liveOverride || liveStockCache.get(item.sku) || null;
        const stockStatus = (live && live.stockStatus) || item.stockStatus || null;
        const stockQty =
          live && typeof live.stockQty === "number"
            ? live.stockQty
            : typeof item.stockQty === "number"
              ? item.stockQty
              : null;
        const isRounded = Boolean((live && live.isStockRounded) || item.isStockRounded);
        const backorderDate = (live && live.backorderDate) || item.backorderDate || null;
        const discontinued = Boolean(live && live.discontinued);
        const onSale = Boolean(item.onSale || item.salePrice);

        let availHtml = "";
        const fallbackLower = String(item.availability || "").toLowerCase();

        if (discontinued || stockStatus === "DISCONTINUED" || fallbackLower.includes("discontinued")) {
          availHtml = '<span class="pill pill-error">' + ICON_X + "Discontinued</span>";
        } else if (
          stockStatus === "BACKORDER" ||
          (stockStatus === null && fallbackLower.includes("back"))
        ) {
          const formattedDate = formatBackorderDate(backorderDate);
          const dateLabel = formattedDate
            ? "Backorder · Est. " + esc(formattedDate)
            : live
              ? "Backorder · Date TBD"
              : "Backorder";
          availHtml = '<span class="pill pill-warn">' + ICON_CLOCK + dateLabel + "</span>";
        } else if (
          stockStatus === "OUTOFSTOCK" ||
          (stockStatus === null && fallbackLower.includes("out"))
        ) {
          availHtml = '<span class="pill pill-error">' + ICON_X + "Out of Stock</span>";
        } else if (
          stockStatus === "INSTOCK" ||
          stockStatus === "LOWSTOCK" ||
          stockStatus === "VERYLOWSTOCK" ||
          (stockQty !== null && stockQty > 0)
        ) {
          const qtyLabel =
            stockQty !== null
              ? stockQty.toLocaleString("en-US") + (isRounded ? "+ Available" : " Available")
              : "Available";
          availHtml = '<span class="pill pill-ok">' + ICON_CHECK + esc(qtyLabel) + "</span>";
        } else if (fallbackLower.includes("in stock") || fallbackLower.includes("available")) {
          availHtml = '<span class="pill pill-ok">' + ICON_CHECK + "Available</span>";
        } else if (!live) {
          availHtml = '<span class="pill pill-muted">Checking stock…</span>';
        } else {
          availHtml = '<span class="muted">—</span>';
        }

        const saleHtml = onSale
          ? '<span class="pill pill-sale" title="Item is currently on sale">' +
            ICON_TAG +
            "Sale</span>"
          : "";

        return '<div class="status-stack">' + availHtml + saleHtml + "</div>";
      }

      function renderStatusCell(item) {
        const onSale = item.onSale || item.salePrice ? "1" : "0";
        return (
          '<td data-stock-cell="' +
          esc(item.sku) +
          '" data-on-sale="' +
          onSale +
          '" data-avail="' +
          esc(item.availability || "") +
          '">' +
          renderStatusBadges(item, null) +
          "</td>"
        );
      }

      const STATUS_FILTER_DEFS = [
        { key: "in_stock", label: "In Stock", icon: ICON_CHECK },
        { key: "backorder", label: "Backordered", icon: ICON_CLOCK },
        { key: "discontinued", label: "Discontinued", icon: ICON_X },
        { key: "on_sale", label: "On Sale", icon: ICON_TAG },
      ];

      function toggleStatusInList(list, key) {
        return list.includes(key) ? list.filter((k) => k !== key) : [...list, key];
      }

      function describeActiveStatuses(selected) {
        if (!selected || selected.length === 0) return "Multi-select";
        const availLabels = [];
        if (selected.includes("in_stock")) availLabels.push("In Stock");
        if (selected.includes("backorder")) availLabels.push("Backordered");
        if (selected.includes("discontinued")) availLabels.push("Discontinued");
        const hasSale = selected.includes("on_sale");
        if (availLabels.length === 0 && hasSale) return "On Sale";
        const availText =
          availLabels.length > 1 ? "(" + availLabels.join(" or ") + ")" : availLabels[0];
        return hasSale ? availText + " + On Sale" : availText;
      }

      function renderStatusFilterBar(container, selected, counts, onToggle, onReset) {
        if (!container) return;
        const chipsHtml = STATUS_FILTER_DEFS.map((def) => {
          const active = selected.includes(def.key);
          const countVal = counts && typeof counts[def.key] === "number" ? counts[def.key] : null;
          const cntHtml =
            countVal !== null ? ' <span class="cnt">' + countVal.toLocaleString("en-US") + "</span>" : "";
          return (
            '<button type="button" class="status-chip' +
            (active ? " active" : "") +
            '" data-sf="' +
            def.key +
            '" aria-pressed="' +
            String(active) +
            '">' +
            def.icon +
            "<span>" +
            def.label +
            "</span>" +
            cntHtml +
            "</button>"
          );
        }).join("");

        const hintText = describeActiveStatuses(selected);
        const resetHtml =
          selected.length > 0
            ? '<button type="button" class="clear-btn" data-sf-reset="1">Reset</button>'
            : "";

        container.innerHTML =
          '<span class="prefix-label">Status</span>' +
          chipsHtml +
          '<span class="status-filter-hint"><span>' +
          esc(hintText) +
          "</span>" +
          resetHtml +
          "</span>";

        container.querySelectorAll("[data-sf]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const key = btn.getAttribute("data-sf");
            if (key) onToggle(key);
          });
        });
        const resetBtn = container.querySelector("[data-sf-reset]");
        if (resetBtn) {
          resetBtn.addEventListener("click", () => onReset());
        }
      }

      function getClientStatusFlags(item) {
        const live = liveStockCache.get(item.sku) || null;
        const st = (live && live.stockStatus) || item.stockStatus || null;
        const qty =
          live && typeof live.stockQty === "number"
            ? live.stockQty
            : typeof item.stockQty === "number"
              ? item.stockQty
              : null;
        const availLower = String(item.availability || "").toLowerCase();
        const isDiscontinued =
          Boolean(live && live.discontinued) ||
          st === "DISCONTINUED" ||
          (st === null && availLower.includes("discontinued"));
        const isBackordered =
          !isDiscontinued &&
          (st === "BACKORDER" || (st === null && availLower.includes("back")));
        const isInStock =
          !isDiscontinued &&
          !isBackordered &&
          (st === "INSTOCK" ||
            st === "LOWSTOCK" ||
            st === "VERYLOWSTOCK" ||
            (st === null && qty !== null && qty > 0) ||
            (st === null &&
              qty === null &&
              !availLower.includes("out") &&
              (availLower.includes("in stock") || availLower === "available")));
        const isOnSale = Boolean(
          item.onSale || item.salePrice || availLower.includes("sale"),
        );
        return { isInStock, isBackordered, isDiscontinued, isOnSale };
      }

      function computeClientStatusCounts(items) {
        const counts = { in_stock: 0, backorder: 0, discontinued: 0, on_sale: 0 };
        for (const item of items) {
          const f = getClientStatusFlags(item);
          if (f.isInStock) counts.in_stock += 1;
          if (f.isBackordered) counts.backorder += 1;
          if (f.isDiscontinued) counts.discontinued += 1;
          if (f.isOnSale) counts.on_sale += 1;
        }
        return counts;
      }

      function matchesClientStatuses(item, selected) {
        if (!selected || selected.length === 0) return true;
        const f = getClientStatusFlags(item);
        const wantInStock = selected.includes("in_stock");
        const wantBackorder = selected.includes("backorder");
        const wantDiscontinued = selected.includes("discontinued");
        const hasAvail = wantInStock || wantBackorder || wantDiscontinued;
        if (hasAvail) {
          const ok =
            (wantInStock && f.isInStock) ||
            (wantBackorder && f.isBackordered) ||
            (wantDiscontinued && f.isDiscontinued);
          if (!ok) return false;
        }
        if (selected.includes("on_sale") && !f.isOnSale) return false;
        return true;
      }

      async function hydrateVisibleStock(items) {
        const gen = ++stockHydrateGen;
        const missing = [];
        const seen = new Set();
        for (const item of items) {
          if (!item || !item.sku || seen.has(item.sku)) continue;
          seen.add(item.sku);
          const hasStoredStatus = Boolean(item.stockStatus);
          const needsBoDate = item.stockStatus === "BACKORDER" && !item.backorderDate;
          const alreadyHasDetailed =
            liveStockCache.has(item.sku) ||
            (hasStoredStatus && !needsBoDate) ||
            (typeof item.stockQty === "number" && !needsBoDate) ||
            Boolean(item.backorderDate);
          if (!alreadyHasDetailed) {
            missing.push(item.sku);
          }
        }
        if (missing.length === 0) return;

        const batchSize = 8;
        const batches = [];
        for (let i = 0; i < missing.length; i += batchSize) {
          batches.push(missing.slice(i, i + batchSize));
        }

        const runWorker = async () => {
          while (batches.length > 0) {
            if (gen !== stockHydrateGen) return;
            const batch = batches.shift();
            if (!batch || batch.length === 0) return;
            try {
              const res = await fetch(
                "/api/stock?skus=" + encodeURIComponent(batch.join(",")),
              );
              if (!res.ok || gen !== stockHydrateGen) continue;
              const data = await res.json();
              const stocks = (data && data.stocks) || {};
              for (const sku of batch) {
                const info = stocks[sku] || {
                  sku,
                  stockQty: null,
                  stockStatus: null,
                  backorderDate: null,
                  discontinued: false,
                };
                liveStockCache.set(sku, info);
                document
                  .querySelectorAll('[data-stock-cell="' + CSS.escape(sku) + '"]')
                  .forEach((cell) => {
                    const fakeItem = {
                      sku,
                      onSale: cell.getAttribute("data-on-sale") === "1",
                      availability: cell.getAttribute("data-avail") || "",
                    };
                    cell.innerHTML = renderStatusBadges(fakeItem, info);
                  });
              }
            } catch {
              // Keep graceful fallback badges on transient error
            }
          }
        };

        await Promise.all([runWorker(), runWorker()]);
      }

      function getFilteredJobs() {
        if (statusFilter === "all") return allJobs;
        return allJobs.filter((j) => j.status === statusFilter);
      }

      function matchesQuery(p, query, category) {
        if (category && p.category !== category) return false;
        if (!query) return true;
        const q = query.toLowerCase();
        const hay = [p.sku, p.name, p.category, ...(p.breadcrumbs || []), p.description || ""]
          .join(" ")
          .toLowerCase();
        return hay.includes(q);
      }

      function uniqueCategories(products) {
        const set = new Set();
        for (const p of products) {
          if (p.category) set.add(p.category);
        }
        return Array.from(set).sort((a, b) => a.localeCompare(b));
      }

      function syncHash() {
        if (activeTab === "all") {
          history.replaceState(null, "", "#all");
        } else if (activeTab === "prices") {
          history.replaceState(null, "", "#prices");
        } else if (activeTab === "catalog") {
          history.replaceState(null, "", "#catalog");
        } else if (selectedJobId) {
          history.replaceState(null, "", "#job=" + encodeURIComponent(selectedJobId));
        }
      }

      function readHash() {
        const hash = window.location.hash || "";
        if (hash === "#all") {
          activeTab = "all";
        } else if (hash === "#prices") {
          activeTab = "prices";
        } else if (hash === "#catalog") {
          activeTab = "catalog";
        } else if (hash.startsWith("#job=")) {
          const targetId = decodeURIComponent(hash.slice(5));
          if (allJobs.some((j) => j.id === targetId)) {
            activeTab = "jobs";
            selectedJobId = targetId;
          }
        }
      }

      function setTab(tab) {
        activeTab = tab;
        tabJobsBtn.classList.toggle("active", tab === "jobs");
        tabJobsBtn.setAttribute("aria-selected", String(tab === "jobs"));
        tabAllBtn.classList.toggle("active", tab === "all");
        tabAllBtn.setAttribute("aria-selected", String(tab === "all"));
        tabPricesBtn.classList.toggle("active", tab === "prices");
        tabPricesBtn.setAttribute("aria-selected", String(tab === "prices"));
        tabCatalogBtn.classList.toggle("active", tab === "catalog");
        tabCatalogBtn.setAttribute("aria-selected", String(tab === "catalog"));
        viewJobs.classList.toggle("hidden", tab !== "jobs");
        viewAll.classList.toggle("hidden", tab !== "all");
        viewPrices.classList.toggle("hidden", tab !== "prices");
        viewCatalog.classList.toggle("hidden", tab !== "catalog");

        if (tabHint) {
          tabHint.textContent =
            tab === "catalog"
              ? "Browse all tracked catalog items by category, subcategory, SKU series, or search across names & SKUs."
              : tab === "prices"
                ? "Daily full-catalog price scan runs 7:05–7:55 AM Eastern (finishing before 8:00 AM). Tracks drops, sales, and increases."
                : tab === "all"
                  ? "Search every newly discovered product across all tracked jobs."
                  : "Showing notable jobs (new products or errors). Use ← / → keys to step between jobs.";
        }

        syncHash();
        if (tab === "all") {
          renderAllFinds();
        } else if (tab === "prices") {
          renderPriceChanges();
        } else if (tab === "catalog") {
          if (!catalogState.loaded) {
            fetchCatalogSkus();
          }
        } else {
          renderJobsView();
        }
      }

      function initPricesControls() {
        const cats = uniqueCategories(allPriceChanges);
        pricesCategorySelect.innerHTML =
          '<option value="">All Categories (' +
          cats.length +
          ")</option>" +
          cats.map((c) => '<option value="' + esc(c) + '">' + esc(c) + "</option>").join("");

        const wlCount = (watchlist.skus || []).length + (watchlist.categories || []).length;
        const wlText =
          wlCount > 0
            ? "Alert filter: " + wlCount + " watched item(s)"
            : "Alert filter: All catalog changes";
        const runText = lastPriceRun
          ? "Last scan: " +
            lastPriceRun.formattedTime +
            " (" +
            lastPriceRun.scannedSkus.toLocaleString("en-US") +
            " SKUs)"
          : "Daily scan runs 7:05–7:55 AM Eastern";
        pricesScanStatus.textContent = runText + " · " + wlText;
      }

      function kindBadge(kind) {
        if (kind === "new_sale") return '<span class="pill pill-ok">New Sale</span>';
        if (kind === "price_drop") return '<span class="pill pill-ok">Price Drop</span>';
        if (kind === "sale_ended") return '<span class="pill pill-warn">Sale Ended</span>';
        return '<span class="pill pill-warn">Price Increase</span>';
      }

      function renderPriceChanges() {
        const filtered = allPriceChanges.filter((c) => {
          if (priceFilter === "drop" && c.direction !== "drop") return false;
          if (priceFilter === "increase" && c.direction !== "increase") return false;
          if (priceFilter === "watched" && !c.watched) return false;
          return matchesQuery(c, priceSearch, priceCategory);
        });

        pricesMatchCount.textContent =
          "Showing " + filtered.length + " of " + allPriceChanges.length;
        pricesClearBtn.classList.toggle(
          "hidden",
          !(priceSearch || priceCategory || priceFilter !== "all"),
        );

        if (filtered.length === 0) {
          pricesBody.innerHTML =
            '<tr><td colspan="7" class="empty-state"><strong>' +
            (allPriceChanges.length === 0
              ? "No price changes detected yet"
              : "No price changes match your filter") +
            "</strong>" +
            (allPriceChanges.length === 0
              ? "The daily price sweep scans all ~11,000 SKUs each morning between 7:05 and 7:55 AM Eastern and logs every drop, sale, and increase here."
              : "Try adjusting your search or filter pills above.") +
            "</td></tr>";
          return;
        }

        pricesBody.innerHTML = filtered
          .map((c) => {
            const trail =
              Array.isArray(c.breadcrumbs) && c.breadcrumbs.length > 0
                ? c.breadcrumbs.join(" › ")
                : c.category || "Haas Tooling";
            const sign = c.delta > 0 ? "+" : "-";
            const absDelta = Math.abs(c.delta).toLocaleString("en-US", {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            });
            const pctStr = (c.deltaPercent > 0 ? "+" : "") + c.deltaPercent.toFixed(1) + "%";
            const deltaCls = c.direction === "drop" ? "pill-ok" : "pill-warn";
            const oldFmt = formatPrice({ price: c.oldPrice, currency: c.currency });
            const newFmt = formatPrice({ price: c.newPrice, currency: c.currency });
            const watchPill = c.watched ? ' <span class="pill pill-svc">Watched</span>' : "";

            return (
              "<tr>" +
              '<td><div class="row-actions">' +
              watchStarButton(c.sku, true) +
              '<code class="sku">' +
              esc(c.sku) +
              "</code>" +
              watchPill +
              "</div></td>" +
              '<td><a class="prod-link" href="' +
              esc(c.url) +
              '" target="_blank" rel="noopener noreferrer">' +
              esc(c.name) +
              "</a></td>" +
              '<td class="muted">' +
              esc(trail) +
              "</td>" +
              '<td class="price-cell"><span class="muted" style="text-decoration:line-through;font-weight:400;">' +
              esc(oldFmt) +
              "</span> → " +
              esc(newFmt) +
              "</td>" +
              '<td><span class="pill ' +
              deltaCls +
              '">' +
              esc(sign + "$" + absDelta + " (" + pctStr + ")") +
              "</span></td>" +
              "<td>" +
              kindBadge(c.kind) +
              "</td>" +
              '<td class="muted" style="white-space:nowrap;">' +
              esc(c.formattedTime) +
              "</td>" +
              "</tr>"
            );
          })
          .join("");
      }

      async function fetchCatalogSkus() {
        catalogState.loading = true;
        catalogBody.innerHTML =
          '<tr><td colspan="7" class="empty-state">Loading catalog items...</td></tr>';

        const params = new URLSearchParams({
          page: String(catalogState.page),
          limit: String(catalogState.limit),
          sort: catalogState.sort,
        });
        if (catalogState.topCategory) params.set("topCategory", catalogState.topCategory);
        if (catalogState.category) params.set("category", catalogState.category);
        if (catalogState.prefix) params.set("prefix", catalogState.prefix);
        if (catalogState.query) params.set("q", catalogState.query);
        if (catalogState.statuses.length > 0) params.set("status", catalogState.statuses.join(","));

        try {
          const res = await fetch("/api/skus?" + params.toString());
          if (!res.ok) throw new Error("HTTP " + res.status);
          const data = await res.json();
          catalogState.loaded = true;
          catalogState.lastData = data;
          catalogState.page = data.page;
          catalogState.totalPages = data.totalPages;
          renderCatalogData(data);
        } catch (err) {
          catalogBody.innerHTML =
            '<tr><td colspan="7" class="empty-state"><strong>Failed to load catalog SKUs</strong>' +
            esc(err && err.message ? err.message : String(err)) +
            "</td></tr>";
        } finally {
          catalogState.loading = false;
        }
      }

      function renderCatalogData(data) {
        const topCategories = Array.isArray(data.topCategories) ? data.topCategories : [];
        catalogTopCatBar.innerHTML =
          '<span class="prefix-label">Categories</span>' +
          '<button type="button" class="prefix-chip' +
          (!catalogState.topCategory ? " active" : "") +
          '" data-topcat="">All <span class="cnt">' +
          data.total.toLocaleString("en-US") +
          "</span></button>" +
          topCategories
            .map(
              (c) =>
                '<button type="button" class="prefix-chip' +
                (catalogState.topCategory === c.name ? " active" : "") +
                '" data-topcat="' +
                esc(c.name) +
                '">' +
                esc(c.name) +
                ' <span class="cnt">' +
                c.count.toLocaleString("en-US") +
                "</span></button>",
            )
            .join("");

        catalogTopCatBar.querySelectorAll("[data-topcat]").forEach((btn) => {
          btn.addEventListener("click", () => {
            catalogState.topCategory = btn.getAttribute("data-topcat") || "";
            catalogState.category = "";
            catalogState.page = 1;
            fetchCatalogSkus();
          });
        });

        renderStatusFilterBar(
          catalogStatusBar,
          catalogState.statuses,
          data.statusCounts || null,
          (key) => {
            catalogState.statuses = toggleStatusInList(catalogState.statuses, key);
            catalogState.page = 1;
            fetchCatalogSkus();
          },
          () => {
            catalogState.statuses = [];
            catalogState.page = 1;
            fetchCatalogSkus();
          },
        );

        const subCats = Array.isArray(data.categories) ? data.categories : [];
        catalogSubCatSelect.innerHTML =
          '<option value="">All Subcategories (' +
          subCats.length +
          ")</option>" +
          subCats
            .map(
              (c) =>
                '<option value="' +
                esc(c.name) +
                '"' +
                (catalogState.category === c.name ? " selected" : "") +
                ">" +
                esc(c.name) +
                " (" +
                c.count.toLocaleString("en-US") +
                ")</option>",
            )
            .join("");

        const prefixes = Array.isArray(data.prefixes) ? data.prefixes : [];
        catalogPrefixSelect.innerHTML =
          '<option value="">All Series</option>' +
          prefixes
            .map(
              (p) =>
                '<option value="' +
                esc(p.prefix) +
                '"' +
                (catalogState.prefix === p.prefix ? " selected" : "") +
                ">Series " +
                esc(p.prefix) +
                " (" +
                p.count.toLocaleString("en-US") +
                ")</option>",
            )
            .join("");

        const startIdx = data.filteredTotal === 0 ? 0 : (data.page - 1) * data.limit + 1;
        const endIdx = Math.min(data.filteredTotal, data.page * data.limit);
        catalogMatchCount.textContent =
          data.filteredTotal === 0
            ? "0 matching items"
            : "Showing " +
              startIdx.toLocaleString("en-US") +
              "–" +
              endIdx.toLocaleString("en-US") +
              " of " +
              data.filteredTotal.toLocaleString("en-US");
        catalogClearBtn.classList.toggle(
          "hidden",
          !(
            catalogState.topCategory ||
            catalogState.category ||
            catalogState.prefix ||
            catalogState.query ||
            catalogState.statuses.length > 0
          ),
        );
        updateCatalogWatchCatButton();

        catalogPageInfo.textContent =
          "Page " +
          data.page.toLocaleString("en-US") +
          " of " +
          data.totalPages.toLocaleString("en-US");
        catFirstBtn.disabled = data.page <= 1;
        catPrevBtn.disabled = data.page <= 1;
        catNextBtn.disabled = data.page >= data.totalPages;
        catLastBtn.disabled = data.page >= data.totalPages;

        const items = Array.isArray(data.items) ? data.items : [];
        if (items.length === 0) {
          catalogBody.innerHTML =
            '<tr><td colspan="7" class="empty-state">No tracked catalog items match your filter.</td></tr>';
          return;
        }

        catalogBody.innerHTML = items
          .map((item) => {
            const breadcrumbs =
              Array.isArray(item.breadcrumbs) && item.breadcrumbs.length > 0
                ? item.breadcrumbs
                : [item.category];
            const trail = breadcrumbs.join(" › ");
            const newBadge = item.isNew ? ' <span class="pill pill-new">NEW</span>' : "";
            const svcBadge =
              item.topCategory === "Service Parts"
                ? ' <span class="pill pill-svc">Service Part</span>'
                : "";

            return (
              "<tr>" +
              '<td><div class="row-actions">' +
              watchStarButton(item.sku, true) +
              '<code class="sku">' +
              esc(item.sku) +
              "</code>" +
              newBadge +
              svcBadge +
              "</div></td>" +
              '<td><a class="prod-link" href="' +
              esc(item.url) +
              '" target="_blank" rel="noopener noreferrer">' +
              esc(item.name) +
              "</a></td>" +
              '<td class="muted">' +
              esc(trail) +
              "</td>" +
              renderPricingCells(item) +
              renderStatusCell(item) +
              "</tr>"
            );
          })
          .join("");

        hydrateVisibleStock(items);
      }

      function selectJob(jobId) {
        selectedJobId = jobId;
        jobSearch = "";
        jobCategory = "";
        jobStatuses = [];
        syncHash();
        renderJobsView();
      }

      function renderTimeline(filteredJobs) {
        timelineCount.textContent = filteredJobs.length + " of " + allJobs.length;
        if (filteredJobs.length === 0) {
          timelineList.innerHTML =
            '<div class="empty-state"><strong>No matching jobs</strong>' +
            (allJobs.length === 0
              ? "Notable runs will appear here as soon as new products are detected or an error occurs."
              : "Try switching the filter pills above.") +
            "</div>";
          return;
        }

        timelineList.innerHTML = filteredJobs
          .map((job) => {
            const isActive = job.id === selectedJobId;
            const statusPill =
              job.status === "error"
                ? '<span class="pill pill-error">Error</span>'
                : '<span class="pill pill-new">+' + esc(job.matchedCount) + " new</span>";
            const triggerPill =
              '<span class="pill pill-muted">' +
              (job.trigger === "manual" ? "Manual" : "Cron") +
              "</span>";

            let preview = "";
            if (job.status === "error") {
              preview = job.error || "Check failed";
            } else {
              const cats = uniqueCategories(job.products || []);
              preview = cats.length > 0 ? cats.slice(0, 3).join(", ") : job.newCount + " new SKU(s)";
            }

            return (
              '<button type="button" class="job-item' +
              (isActive ? " active" : "") +
              '" data-job-id="' +
              esc(job.id) +
              '">' +
              '<div class="job-item-top">' +
              '<span class="job-time">' +
              esc(job.formattedTime) +
              "</span>" +
              statusPill +
              "</div>" +
              '<div class="job-item-top">' +
              '<span class="job-meta">' +
              esc(preview) +
              "</span>" +
              triggerPill +
              "</div>" +
              "</button>"
            );
          })
          .join("");

        timelineList.querySelectorAll(".job-item").forEach((btn) => {
          btn.addEventListener("click", () => selectJob(btn.getAttribute("data-job-id")));
        });
      }

      function renderJobDetail(filteredJobs) {
        const idx = filteredJobs.findIndex((j) => j.id === selectedJobId);
        const job = idx >= 0 ? filteredJobs[idx] : filteredJobs[0] || null;

        if (!job) {
          jobDetail.innerHTML =
            '<div class="empty-state"><strong>No tracked jobs yet</strong>' +
            "Your monitor is running at 8:00 AM, 12:00 PM, and 4:00 PM Eastern. Jobs with new products or errors will appear here automatically." +
            "</div>";
          return;
        }

        if (selectedJobId !== job.id) {
          selectedJobId = job.id;
        }

        const effectiveIdx = filteredJobs.findIndex((j) => j.id === job.id);
        const newerJob = effectiveIdx > 0 ? filteredJobs[effectiveIdx - 1] : null;
        const olderJob = effectiveIdx < filteredJobs.length - 1 ? filteredJobs[effectiveIdx + 1] : null;

        const channelsHtml =
          Array.isArray(job.notifiedChannels) && job.notifiedChannels.length > 0
            ? '<div class="channels-row"><span class="channels-label">Notifications</span>' +
              job.notifiedChannels
                .map((c) => {
                  const cls =
                    c.status === "sent"
                      ? "pill-ok"
                      : c.status === "error"
                        ? "pill-error"
                        : "pill-muted";
                  const label = c.channel.charAt(0).toUpperCase() + c.channel.slice(1) + ": " + c.status;
                  return (
                    '<span class="pill ' +
                    cls +
                    '" title="' +
                    esc(c.detail || "") +
                    '">' +
                    esc(label) +
                    "</span>"
                  );
                })
                .join("") +
              "</div>"
            : "";

        const facts = [
          "Trigger: <strong>" + (job.trigger === "manual" ? "Manual Check" : "Scheduled Cron") + "</strong>",
          job.totalSkus > 0
            ? "Catalog Scanned: <strong>" + job.totalSkus.toLocaleString("en-US") + " SKUs</strong>"
            : "",
          job.status === "new_products"
            ? "New Found: <strong>" + job.newCount + "</strong>"
            : "",
          typeof job.durationMs === "number"
            ? "Duration: <strong>" + (job.durationMs / 1000).toFixed(2) + "s</strong>"
            : "",
        ]
          .filter(Boolean)
          .map((f) => "<span>" + f + "</span>")
          .join("");

        const products = Array.isArray(job.products) ? job.products : [];
        const categories = uniqueCategories(products);
        const queryFilteredProducts = products.filter((p) => matchesQuery(p, jobSearch, jobCategory));
        const filteredProducts = queryFilteredProducts.filter((p) =>
          matchesClientStatuses(p, jobStatuses),
        );

        const errorHtml =
          job.status === "error"
            ? '<div class="error-box"><strong>Job Error:</strong> ' +
              esc(job.error || "Unknown error") +
              "</div>"
            : "";

        const productsSectionHtml =
          job.status === "error" && products.length === 0
            ? ""
            : '<div id="job-status-bar" class="status-filter-bar"></div>' +
              '<div class="toolbar">' +
              '<input id="job-search" class="search-input" type="search" placeholder="Filter this job by SKU, product name, category, or description..." value="' +
              esc(jobSearch) +
              '" />' +
              '<select id="job-category" class="cat-select">' +
              '<option value="">All Categories (' +
              categories.length +
              ")</option>" +
              categories
                .map(
                  (c) =>
                    '<option value="' +
                    esc(c) +
                    '"' +
                    (c === jobCategory ? " selected" : "") +
                    ">" +
                    esc(c) +
                    "</option>",
                )
                .join("") +
              "</select>" +
              '<div class="toolbar-meta">' +
              '<span id="job-match-count">Showing ' +
              filteredProducts.length +
              " of " +
              products.length +
              "</span>" +
              '<button id="job-clear" class="clear-btn' +
              (jobSearch || jobCategory || jobStatuses.length > 0 ? "" : " hidden") +
              '" type="button">Clear</button>' +
              "</div>" +
              "</div>" +
              '<div class="table-wrap"><table><thead><tr>' +
              "<th>SKU</th><th>Product</th><th>Category</th><th>Original</th><th>Sale</th><th>Winner's Circle</th><th>Availability</th>" +
              '</tr></thead><tbody id="job-products-body">' +
              renderProductRows(filteredProducts, false) +
              "</tbody></table></div>";

        jobDetail.innerHTML =
          '<div class="detail-nav">' +
          '<div class="nav-controls">' +
          '<button id="btn-newer" class="nav-btn" type="button"' +
          (newerJob ? "" : " disabled") +
          ">← Newer</button>" +
          '<span class="nav-pos">Job ' +
          (effectiveIdx + 1) +
          " of " +
          filteredJobs.length +
          "</span>" +
          '<button id="btn-older" class="nav-btn" type="button"' +
          (olderJob ? "" : " disabled") +
          ">Older →</button>" +
          "</div>" +
          '<span class="pill ' +
          (job.status === "error" ? "pill-error" : "pill-new") +
          '">' +
          (job.status === "error" ? "Error" : "+" + job.matchedCount + " New Product" + (job.matchedCount === 1 ? "" : "s")) +
          "</span>" +
          "</div>" +
          '<div class="job-summary-bar">' +
          '<div class="job-heading-row"><h2 class="job-heading">' +
          esc(job.formattedTime) +
          '</h2><span class="muted" style="font-size:12px;"><code>' +
          esc(job.id) +
          "</code></span></div>" +
          '<div class="job-facts">' +
          facts +
          "</div>" +
          channelsHtml +
          "</div>" +
          errorHtml +
          productsSectionHtml;

        const btnNewer = document.getElementById("btn-newer");
        const btnOlder = document.getElementById("btn-older");
        if (btnNewer && newerJob) btnNewer.addEventListener("click", () => selectJob(newerJob.id));
        if (btnOlder && olderJob) btnOlder.addEventListener("click", () => selectJob(olderJob.id));

        const searchEl = document.getElementById("job-search");
        const catEl = document.getElementById("job-category");
        const clearEl = document.getElementById("job-clear");
        const tbodyEl = document.getElementById("job-products-body");
        const countEl = document.getElementById("job-match-count");
        const jobStatusBarEl = document.getElementById("job-status-bar");

        const renderJobStatusBar = (baseProducts) => {
          renderStatusFilterBar(
            jobStatusBarEl,
            jobStatuses,
            computeClientStatusCounts(baseProducts),
            (key) => {
              jobStatuses = toggleStatusInList(jobStatuses, key);
              updateJobTable();
            },
            () => {
              jobStatuses = [];
              updateJobTable();
            },
          );
        };

        const updateJobTable = () => {
          const base = products.filter((p) => matchesQuery(p, jobSearch, jobCategory));
          renderJobStatusBar(base);
          const next = base.filter((p) => matchesClientStatuses(p, jobStatuses));
          if (tbodyEl) tbodyEl.innerHTML = renderProductRows(next, false);
          if (countEl) countEl.textContent = "Showing " + next.length + " of " + products.length;
          if (clearEl)
            clearEl.classList.toggle("hidden", !(jobSearch || jobCategory || jobStatuses.length > 0));
          hydrateVisibleStock(next).then(() => {
            renderJobStatusBar(products.filter((p) => matchesQuery(p, jobSearch, jobCategory)));
          });
        };

        renderJobStatusBar(queryFilteredProducts);
        hydrateVisibleStock(filteredProducts).then(() => {
          renderJobStatusBar(products.filter((p) => matchesQuery(p, jobSearch, jobCategory)));
        });

        if (searchEl) {
          searchEl.addEventListener("input", (e) => {
            jobSearch = e.target.value;
            updateJobTable();
          });
        }
        if (catEl) {
          catEl.addEventListener("change", (e) => {
            jobCategory = e.target.value;
            updateJobTable();
          });
        }
        if (clearEl) {
          clearEl.addEventListener("click", () => {
            jobSearch = "";
            jobCategory = "";
            jobStatuses = [];
            if (searchEl) searchEl.value = "";
            if (catEl) catEl.value = "";
            updateJobTable();
          });
        }
      }

      function renderProductRows(products, includeJobCol) {
        const colSpan = includeJobCol ? 8 : 7;
        if (products.length === 0) {
          return (
            '<tr><td colspan="' +
            colSpan +
            '" class="empty-state">No products match your current filter.</td></tr>'
          );
        }

        return products
          .map((p) => {
            const trail =
              Array.isArray(p.breadcrumbs) && p.breadcrumbs.length > 0
                ? p.breadcrumbs.join(" › ")
                : p.category || "Haas Tooling";
            const descHtml = p.description
              ? '<div class="prod-desc">' + esc(p.description) + "</div>"
              : "";
            const jobCell = includeJobCol
              ? "<td>" +
                (p.jobId
                  ? '<button type="button" class="job-jump-btn" data-jump-job="' +
                    esc(p.jobId) +
                    '">' +
                    esc(p.formattedTime) +
                    "</button>"
                  : '<span class="muted">' + esc(p.formattedTime) + "</span>") +
                "</td>"
              : "";

            return (
              "<tr>" +
              '<td><div class="row-actions">' +
              watchStarButton(p.sku, true) +
              '<code class="sku">' +
              esc(p.sku) +
              "</code></div></td>" +
              '<td><a class="prod-link" href="' +
              esc(p.url) +
              '" target="_blank" rel="noopener noreferrer">' +
              esc(p.name) +
              "</a>" +
              descHtml +
              "</td>" +
              '<td class="muted">' +
              esc(trail) +
              "</td>" +
              renderPricingCells(p) +
              renderStatusCell(p) +
              jobCell +
              "</tr>"
            );
          })
          .join("");
      }

      function renderJobsView() {
        const filteredJobs = getFilteredJobs();
        if (filteredJobs.length > 0 && !filteredJobs.some((j) => j.id === selectedJobId)) {
          selectedJobId = filteredJobs[0].id;
        }
        renderTimeline(filteredJobs);
        renderJobDetail(filteredJobs);
      }

      function initAllFindsControls() {
        const cats = uniqueCategories(allFinds);
        allCategorySelect.innerHTML =
          '<option value="">All Categories (' +
          cats.length +
          ")</option>" +
          cats.map((c) => '<option value="' + esc(c) + '">' + esc(c) + "</option>").join("");
      }

      function renderAllFinds() {
        const base = allFinds.filter((p) => matchesQuery(p, allSearch, allCategory));
        renderStatusFilterBar(
          allStatusBar,
          allStatuses,
          computeClientStatusCounts(base),
          (key) => {
            allStatuses = toggleStatusInList(allStatuses, key);
            renderAllFinds();
          },
          () => {
            allStatuses = [];
            renderAllFinds();
          },
        );
        const filtered = base.filter((p) => matchesClientStatuses(p, allStatuses));
        allMatchCount.textContent = "Showing " + filtered.length + " of " + allFinds.length;
        allClearBtn.classList.toggle("hidden", !(allSearch || allCategory || allStatuses.length > 0));
        allFindsBody.innerHTML = renderProductRows(filtered, true);
        hydrateVisibleStock(filtered).then(() => {
          renderStatusFilterBar(
            allStatusBar,
            allStatuses,
            computeClientStatusCounts(allFinds.filter((p) => matchesQuery(p, allSearch, allCategory))),
            (key) => {
              allStatuses = toggleStatusInList(allStatuses, key);
              renderAllFinds();
            },
            () => {
              allStatuses = [];
              renderAllFinds();
            },
          );
        });

        allFindsBody.querySelectorAll("[data-jump-job]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const targetId = btn.getAttribute("data-jump-job");
            statusFilter = "all";
            document.querySelectorAll("[data-status-filter]").forEach((el) => {
              el.classList.toggle("active", el.getAttribute("data-status-filter") === "all");
            });
            selectedJobId = targetId;
            jobSearch = "";
            jobCategory = "";
            setTab("jobs");
          });
        });
      }

      // Wire events
      tabJobsBtn.addEventListener("click", () => setTab("jobs"));
      tabAllBtn.addEventListener("click", () => setTab("all"));
      tabPricesBtn.addEventListener("click", () => setTab("prices"));
      tabCatalogBtn.addEventListener("click", () => setTab("catalog"));
      if (cardBrowseSkus) {
        cardBrowseSkus.addEventListener("click", () => setTab("catalog"));
      }
      if (cardBrowsePrices) {
        cardBrowsePrices.addEventListener("click", () => setTab("prices"));
      }

      document.querySelectorAll("[data-price-filter]").forEach((btn) => {
        btn.addEventListener("click", () => {
          priceFilter = btn.getAttribute("data-price-filter") || "all";
          document.querySelectorAll("[data-price-filter]").forEach((el) => {
            el.classList.toggle("active", el === btn);
          });
          renderPriceChanges();
        });
      });
      pricesSearchInput.addEventListener("input", (e) => {
        priceSearch = e.target.value;
        renderPriceChanges();
      });
      pricesCategorySelect.addEventListener("change", (e) => {
        priceCategory = e.target.value;
        renderPriceChanges();
      });
      pricesClearBtn.addEventListener("click", () => {
        priceFilter = "all";
        priceSearch = "";
        priceCategory = "";
        pricesSearchInput.value = "";
        pricesCategorySelect.value = "";
        document.querySelectorAll("[data-price-filter]").forEach((el) => {
          el.classList.toggle("active", el.getAttribute("data-price-filter") === "all");
        });
        renderPriceChanges();
      });

      catalogSearchInput.addEventListener("input", (e) => {
        catalogState.query = e.target.value;
        catalogState.page = 1;
        if (catalogSearchTimer) clearTimeout(catalogSearchTimer);
        catalogSearchTimer = setTimeout(() => fetchCatalogSkus(), 180);
      });
      catalogSubCatSelect.addEventListener("change", (e) => {
        catalogState.category = e.target.value;
        catalogState.page = 1;
        fetchCatalogSkus();
      });
      catalogPrefixSelect.addEventListener("change", (e) => {
        catalogState.prefix = e.target.value;
        catalogState.page = 1;
        fetchCatalogSkus();
      });
      catalogSortSelect.addEventListener("change", (e) => {
        catalogState.sort = e.target.value;
        catalogState.page = 1;
        fetchCatalogSkus();
      });
      catalogLimitSelect.addEventListener("change", (e) => {
        catalogState.limit = Number.parseInt(e.target.value, 10) || 100;
        catalogState.page = 1;
        fetchCatalogSkus();
      });
      catalogClearBtn.addEventListener("click", () => {
        catalogState.topCategory = "";
        catalogState.category = "";
        catalogState.prefix = "";
        catalogState.query = "";
        catalogState.statuses = [];
        catalogState.page = 1;
        catalogSearchInput.value = "";
        catalogSubCatSelect.value = "";
        catalogPrefixSelect.value = "";
        fetchCatalogSkus();
      });
      catFirstBtn.addEventListener("click", () => {
        catalogState.page = 1;
        fetchCatalogSkus();
      });
      catPrevBtn.addEventListener("click", () => {
        if (catalogState.page > 1) {
          catalogState.page -= 1;
          fetchCatalogSkus();
        }
      });
      catNextBtn.addEventListener("click", () => {
        if (catalogState.page < catalogState.totalPages) {
          catalogState.page += 1;
          fetchCatalogSkus();
        }
      });
      catLastBtn.addEventListener("click", () => {
        catalogState.page = catalogState.totalPages;
        fetchCatalogSkus();
      });

      document.querySelectorAll("[data-status-filter]").forEach((btn) => {
        btn.addEventListener("click", () => {
          statusFilter = btn.getAttribute("data-status-filter") || "all";
          document.querySelectorAll("[data-status-filter]").forEach((el) => {
            el.classList.toggle("active", el === btn);
          });
          renderJobsView();
        });
      });

      allSearchInput.addEventListener("input", (e) => {
        allSearch = e.target.value;
        renderAllFinds();
      });
      allCategorySelect.addEventListener("change", (e) => {
        allCategory = e.target.value;
        renderAllFinds();
      });
      allClearBtn.addEventListener("click", () => {
        allSearch = "";
        allCategory = "";
        allStatuses = [];
        allSearchInput.value = "";
        allCategorySelect.value = "";
        renderAllFinds();
      });

      // Delegated 1-click Watch SKU & Watch Category handlers across all tabs
      document.addEventListener("click", (e) => {
        const target = e.target && e.target.closest ? e.target.closest("[data-watch-sku], [data-watch-cat]") : null;
        if (!target) return;
        const sku = target.getAttribute("data-watch-sku");
        if (sku) {
          toggleWatchSku(sku);
          return;
        }
        const cat = target.getAttribute("data-watch-cat");
        if (cat) {
          toggleWatchCategory(cat);
        }
      });

      if (btnUnlockWatchlist) {
        btnUnlockWatchlist.addEventListener("click", () => {
          if (adminToken) {
            adminToken = "";
            try {
              window.localStorage.removeItem(TOKEN_STORAGE_KEY);
              window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
            } catch {}
            updateUnlockButtonUi();
            showToast("Watchlist locked on this browser.");
          } else {
            openUnlockModal();
          }
        });
      }

      if (unlockCancel) unlockCancel.addEventListener("click", closeUnlockModal);
      if (unlockModal) {
        unlockModal.addEventListener("click", (e) => {
          if (e.target === unlockModal) closeUnlockModal();
        });
      }

      if (unlockForm) {
        unlockForm.addEventListener("submit", async (e) => {
          e.preventDefault();
          const candidate = unlockTokenInput.value.trim();
          if (!candidate) return;
          unlockSubmit.disabled = true;
          unlockError.classList.add("hidden");
          try {
            const res = await fetch("/api/auth/verify", {
              method: "POST",
              headers: { Authorization: "Bearer " + candidate },
            });
            if (!res.ok) {
              const errJson = await res.json().catch(() => ({}));
              throw new Error(errJson.error || "Invalid ADMIN_TOKEN");
            }
            adminToken = candidate;
            try {
              if (unlockRemember.checked) {
                window.localStorage.setItem(TOKEN_STORAGE_KEY, candidate);
                window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
              } else {
                window.sessionStorage.setItem(TOKEN_STORAGE_KEY, candidate);
                window.localStorage.removeItem(TOKEN_STORAGE_KEY);
              }
            } catch {}
            const nextAction = pendingWatchAction;
            closeUnlockModal();
            updateUnlockButtonUi();
            showToast("Watchlist unlocked!");
            if (typeof nextAction === "function") {
              nextAction();
            }
          } catch (err) {
            unlockError.textContent = err && err.message ? err.message : "Authentication failed";
            unlockError.classList.remove("hidden");
          } finally {
            unlockSubmit.disabled = false;
          }
        });
      }

      if (wlAddSkuForm) {
        wlAddSkuForm.addEventListener("submit", (e) => {
          e.preventDefault();
          const val = wlSkuInput.value.trim();
          if (!val) return;
          wlSkuInput.value = "";
          if (!isSkuWatched(val)) toggleWatchSku(val);
        });
      }
      if (wlAddCatForm) {
        wlAddCatForm.addEventListener("submit", (e) => {
          e.preventDefault();
          const val = wlCatInput.value.trim();
          if (!val) return;
          wlCatInput.value = "";
          if (!isCategoryWatched(val)) toggleWatchCategory(val);
        });
      }
      if (btnClearWatchlist) {
        btnClearWatchlist.addEventListener("click", () => {
          persistWatchlist([], [], "Cleared watchlist (now alerting on all catalog price changes)");
        });
      }

      // Keyboard navigation (Left = Newer, Right = Older, Esc closes modal)
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && unlockModal && !unlockModal.classList.contains("hidden")) {
          closeUnlockModal();
          return;
        }
        if (activeTab !== "jobs") return;
        const tag = (e.target && e.target.tagName) || "";
        if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
        const filteredJobs = getFilteredJobs();
        const idx = filteredJobs.findIndex((j) => j.id === selectedJobId);
        if (idx < 0) return;
        if (e.key === "ArrowLeft" && idx > 0) {
          e.preventDefault();
          selectJob(filteredJobs[idx - 1].id);
        } else if (e.key === "ArrowRight" && idx < filteredJobs.length - 1) {
          e.preventDefault();
          selectJob(filteredJobs[idx + 1].id);
        }
      });

      window.addEventListener("hashchange", () => {
        readHash();
        setTab(activeTab);
      });

      initAllFindsControls();
      initPricesControls();
      updateUnlockButtonUi();
      renderWatchlistPanel();
      readHash();
      setTab(activeTab);
    })();
  </script>
</body>
</html>`;
}

export function renderAtomFeed(baseUrl: string, recentFinds: ProductInfo[]): string {
	const updated = recentFinds[0]?.discoveredAt ?? new Date().toISOString();
	const entries = recentFinds
		.slice(0, 50)
		.map((p) => {
			const trail = p.breadcrumbs.length > 0 ? p.breadcrumbs.join(" > ") : p.category;
			const price = p.price
				? `${p.currency === "USD" || !p.currency ? "$" : `${p.currency} `}${p.price}`
				: "See site";
			const summary = `SKU: ${p.sku} | Category: ${trail} | Price: ${price}${p.availability ? ` | ${p.availability}` : ""}`;
			return `  <entry>
    <id>${escapeXml(p.url)}</id>
    <title>${escapeXml(`${p.name} (${p.sku})`)}</title>
    <link href="${escapeXml(p.url)}" />
    <updated>${escapeXml(p.discoveredAt)}</updated>
    <summary>${escapeXml(summary)}</summary>
  </entry>`;
		})
		.join("\n");

	return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Haas Tooling New Products</title>
  <id>${escapeXml(baseUrl)}/feed.xml</id>
  <link href="${escapeXml(baseUrl)}/feed.xml" rel="self" />
  <link href="${escapeXml(baseUrl)}/" />
  <updated>${escapeXml(updated)}</updated>
${entries}
</feed>
`;
}
