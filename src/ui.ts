import { formatLocalTime } from "./schedule.ts";
import type { ProductInfo, RunSummary, TrackedJob } from "./types.ts";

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

	const jobTimestampToId = new Map<string, string>();
	for (const job of jobs) {
		jobTimestampToId.set(job.timestamp, job.id);
	}

	const clientPayload = {
		timeZone,
		jobs: jobs.map((job) => ({
			...job,
			formattedTime: formatLocalTime(job.timestamp, timeZone),
		})),
		allFinds: recentFinds.map((product) => ({
			...product,
			formattedTime: formatLocalTime(product.discoveredAt, timeZone),
			jobId: jobTimestampToId.get(product.discoveredAt) ?? null,
		})),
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
        <a href="/api/jobs">Jobs JSON</a>
        <a href="/api/latest">Latest JSON</a>
        <a href="/feed.xml">Atom Feed</a>
      </div>
    </div>

    <div class="stats">
      <div class="card">
        <div class="label">Tracked Catalog SKUs</div>
        <div class="value">${escapeHtml(totalTracked)}</div>
        <div class="sub">From product-sitemap-en.xml</div>
      </div>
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
    </div>

    <div class="tabs-bar">
      <div class="tabs" role="tablist">
        <button id="tab-jobs" class="tab-btn active" type="button" role="tab" aria-selected="true">
          Tracked Jobs <span class="tab-count">${jobs.length}</span>
        </button>
        <button id="tab-all" class="tab-btn" type="button" role="tab" aria-selected="false">
          All Finds <span class="tab-count">${recentFinds.length}</span>
        </button>
      </div>
      <div class="sub" style="margin:0;">Showing notable jobs (new products or errors). Use ← / → keys to step between jobs.</div>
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
              <th>Price</th>
              <th>Availability</th>
              <th>Job / Discovered</th>
            </tr>
          </thead>
          <tbody id="all-finds-body"></tbody>
        </table>
      </div>
    </section>

    <noscript>
      <div class="card" style="margin-top:16px;">
        <strong>JavaScript is disabled.</strong> Latest items: ${escapeHtml(noscriptSummary)}
      </div>
    </noscript>
  </div>

  <script id="dashboard-data" type="application/json">${safeJsonForScript(clientPayload)}</script>
  <script>
    (() => {
      const dataEl = document.getElementById("dashboard-data");
      const state = JSON.parse(dataEl.textContent || "{}");
      const allJobs = Array.isArray(state.jobs) ? state.jobs : [];
      const allFinds = Array.isArray(state.allFinds) ? state.allFinds : [];

      let activeTab = "jobs";
      let statusFilter = "all";
      let selectedJobId = allJobs[0] ? allJobs[0].id : null;
      let jobSearch = "";
      let jobCategory = "";
      let allSearch = "";
      let allCategory = "";

      const tabJobsBtn = document.getElementById("tab-jobs");
      const tabAllBtn = document.getElementById("tab-all");
      const viewJobs = document.getElementById("view-jobs");
      const viewAll = document.getElementById("view-all");
      const timelineList = document.getElementById("timeline-list");
      const timelineCount = document.getElementById("timeline-count");
      const jobDetail = document.getElementById("job-detail");
      const allSearchInput = document.getElementById("all-search");
      const allCategorySelect = document.getElementById("all-category");
      const allMatchCount = document.getElementById("all-match-count");
      const allClearBtn = document.getElementById("all-clear");
      const allFindsBody = document.getElementById("all-finds-body");

      function esc(str) {
        return String(str ?? "")
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;");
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

      function availPill(availability) {
        if (!availability) return '<span class="muted">—</span>';
        const lower = availability.toLowerCase();
        const cls = lower.includes("in stock")
          ? "pill-ok"
          : lower.includes("back") || lower.includes("pre")
            ? "pill-warn"
            : lower.includes("out") || lower.includes("discontinued")
              ? "pill-error"
              : "pill-muted";
        return '<span class="pill ' + cls + '">' + esc(availability) + "</span>";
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
        } else if (selectedJobId) {
          history.replaceState(null, "", "#job=" + encodeURIComponent(selectedJobId));
        }
      }

      function readHash() {
        const hash = window.location.hash || "";
        if (hash === "#all") {
          activeTab = "all";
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
        viewJobs.classList.toggle("hidden", tab !== "jobs");
        viewAll.classList.toggle("hidden", tab !== "all");
        syncHash();
        if (tab === "all") {
          renderAllFinds();
        } else {
          renderJobsView();
        }
      }

      function selectJob(jobId) {
        selectedJobId = jobId;
        jobSearch = "";
        jobCategory = "";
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
        const filteredProducts = products.filter((p) => matchesQuery(p, jobSearch, jobCategory));

        const errorHtml =
          job.status === "error"
            ? '<div class="error-box"><strong>Job Error:</strong> ' +
              esc(job.error || "Unknown error") +
              "</div>"
            : "";

        const productsSectionHtml =
          job.status === "error" && products.length === 0
            ? ""
            : '<div class="toolbar">' +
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
              (jobSearch || jobCategory ? "" : " hidden") +
              '" type="button">Clear</button>' +
              "</div>" +
              "</div>" +
              '<div class="table-wrap"><table><thead><tr>' +
              "<th>SKU</th><th>Product</th><th>Category</th><th>Price</th><th>Availability</th>" +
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

        const updateJobTable = () => {
          const next = products.filter((p) => matchesQuery(p, jobSearch, jobCategory));
          if (tbodyEl) tbodyEl.innerHTML = renderProductRows(next, false);
          if (countEl) countEl.textContent = "Showing " + next.length + " of " + products.length;
          if (clearEl) clearEl.classList.toggle("hidden", !(jobSearch || jobCategory));
        };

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
            if (searchEl) searchEl.value = "";
            if (catEl) catEl.value = "";
            updateJobTable();
          });
        }
      }

      function renderProductRows(products, includeJobCol) {
        const colSpan = includeJobCol ? 6 : 5;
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
              '<td><code class="sku">' +
              esc(p.sku) +
              "</code></td>" +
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
              '<td class="price-cell">' +
              esc(formatPrice(p)) +
              "</td>" +
              "<td>" +
              availPill(p.availability) +
              "</td>" +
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
        const filtered = allFinds.filter((p) => matchesQuery(p, allSearch, allCategory));
        allMatchCount.textContent = "Showing " + filtered.length + " of " + allFinds.length;
        allClearBtn.classList.toggle("hidden", !(allSearch || allCategory));
        allFindsBody.innerHTML = renderProductRows(filtered, true);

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
        allSearchInput.value = "";
        allCategorySelect.value = "";
        renderAllFinds();
      });

      // Keyboard navigation (Left = Newer, Right = Older)
      document.addEventListener("keydown", (e) => {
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
