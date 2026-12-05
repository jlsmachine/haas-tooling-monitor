import { formatLocalTime } from "./schedule.ts";
import type { ProductInfo, RunSummary } from "./types.ts";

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

export function renderDashboardHtml(
	lastRun: RunSummary | null,
	recentFinds: ProductInfo[],
	timeZone: string,
	checkHours: string,
): string {
	const lastCheckedText = lastRun
		? `${formatLocalTime(lastRun.timestamp, timeZone)} (${lastRun.status.replace(/_/g, " ")})`
		: "Not initialized yet — waiting for first scheduled check or manual trigger";

	const totalTracked = lastRun ? lastRun.totalSkus.toLocaleString("en-US") : "—";

	const rows =
		recentFinds.length === 0
			? `<tr><td colspan="5" class="empty">No new products detected since baseline initialization.</td></tr>`
			: recentFinds
					.map((p) => {
						const trail = p.breadcrumbs.length > 0 ? p.breadcrumbs.join(" › ") : p.category;
						const price = p.price
							? `${p.currency === "USD" || !p.currency ? "$" : `${p.currency} `}${p.price}`
							: "—";
						return `<tr>
              <td><code>${escapeHtml(p.sku)}</code></td>
              <td><a href="${escapeHtml(p.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(p.name)}</a></td>
              <td class="muted">${escapeHtml(trail)}</td>
              <td>${escapeHtml(price)}</td>
              <td class="muted">${escapeHtml(formatLocalTime(p.discoveredAt, timeZone))}</td>
            </tr>`;
					})
					.join("");

	return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Haas Tooling New Product Monitor</title>
  <link rel="alternate" type="application/atom+xml" title="Haas Tooling New Products" href="/feed.xml" />
  <style>
    :root { color-scheme: dark; }
    body {
      margin: 0;
      padding: 32px 20px;
      background: #0b0b0c;
      color: #f4f4f5;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      line-height: 1.5;
    }
    .wrap { max-width: 1080px; margin: 0 auto; }
    .header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      margin-bottom: 24px;
      padding-bottom: 18px;
      border-bottom: 1px solid #27272a;
    }
    h1 { margin: 0; font-size: 24px; letter-spacing: -0.02em; }
    .badge {
      display: inline-block;
      padding: 4px 10px;
      border-radius: 999px;
      background: rgba(220, 38, 38, 0.16);
      color: #f87171;
      font-size: 12px;
      font-weight: 600;
    }
    .stats {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 14px;
      margin-bottom: 28px;
    }
    .card {
      background: #141416;
      border: 1px solid #27272a;
      border-radius: 10px;
      padding: 16px 18px;
    }
    .label { font-size: 12px; color: #a1a1aa; text-transform: uppercase; letter-spacing: 0.06em; }
    .value { font-size: 20px; font-weight: 600; margin-top: 6px; }
    .sub { font-size: 13px; color: #a1a1aa; margin-top: 4px; }
    table {
      width: 100%;
      border-collapse: collapse;
      background: #141416;
      border: 1px solid #27272a;
      border-radius: 10px;
      overflow: hidden;
    }
    th, td {
      padding: 12px 14px;
      text-align: left;
      border-bottom: 1px solid #27272a;
      font-size: 14px;
    }
    th {
      background: #18181b;
      color: #a1a1aa;
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }
    a { color: #f87171; text-decoration: none; }
    a:hover { text-decoration: underline; }
    code {
      background: #27272a;
      padding: 2px 6px;
      border-radius: 5px;
      font-size: 12px;
    }
    .muted { color: #a1a1aa; }
    .empty { text-align: center; padding: 36px; color: #a1a1aa; }
    .links { display: flex; gap: 12px; font-size: 13px; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="header">
      <div>
        <span class="badge">haastooling.com</span>
        <h1>Haas Tooling New Product Monitor</h1>
      </div>
      <div class="links">
        <a href="/api/latest">JSON API</a>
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
        <div class="label">Schedule</div>
        <div class="value">${escapeHtml(checkHours.split(",").map((h) => `${h.trim()}:00`).join(", "))}</div>
        <div class="sub">${escapeHtml(timeZone)}</div>
      </div>
      <div class="card">
        <div class="label">Last Check</div>
        <div class="value" style="font-size:15px;">${escapeHtml(lastCheckedText)}</div>
        <div class="sub">${recentFinds.length} recent new product(s) logged</div>
      </div>
    </div>

    <table>
      <thead>
        <tr>
          <th>SKU</th>
          <th>Product</th>
          <th>Category</th>
          <th>Price</th>
          <th>Discovered</th>
        </tr>
      </thead>
      <tbody>
        ${rows}
      </tbody>
    </table>
  </div>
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
