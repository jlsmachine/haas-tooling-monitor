import { env, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { fetchSitemapEntries, parseProductHtml } from "../src/haas.ts";
import {
	KV_LAST_RUN,
	KV_RECENT_FINDS,
	KV_SEEN_SKUS,
	runMonitorCheck,
} from "../src/monitor.ts";
import { shouldRunAtLocalHour } from "../src/schedule.ts";

const SAMPLE_SITEMAP_V1 = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://www.haastooling.com/p/00-20-8940</loc></url>
  <url><loc>https://www.haastooling.com/p/09-1143</loc></url>
</urlset>`;

const SAMPLE_SITEMAP_V2 = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://www.haastooling.com/p/00-20-8940</loc></url>
  <url><loc>https://www.haastooling.com/p/09-1143</loc></url>
  <url><loc>https://www.haastooling.com/p/09-1268</loc></url>
</urlset>`;

const SAMPLE_PRODUCT_HTML = `<!doctype html>
<html>
<head>
  <title>EDM-2000H, Portable EDM Tap Remover | Haas Tooling</title>
  <meta property="og:description" content="Portable EDM tap remover for broken taps." />
  <script type="application/ld+json">
    {
      "@context": "https://schema.org",
      "@type": "Product",
      "name": "EDM-2000H, Portable EDM Tap Remover",
      "sku": "09-1268",
      "category": "Portable EDM",
      "offers": {
        "@type": "Offer",
        "availability": "https://schema.org/InStock",
        "priceSpecification": [{ "@type": "UnitPriceSpecification", "price": 1495, "priceCurrency": "USD" }]
      }
    }
  </script>
  <script type="application/ld+json">
    {
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      "itemListElement": [
        { "@type": "ListItem", "position": 1, "name": "Home" },
        { "@type": "ListItem", "position": 2, "name": "Shop Support" },
        { "@type": "ListItem", "position": 3, "name": "Portable EDM" },
        { "@type": "ListItem", "position": 4, "name": "09-1268" }
      ]
    }
  </script>
</head>
<body></body>
</html>`;

describe("schedule guard (America/New_York EST & EDT)", () => {
	it("matches 8am, 12pm, and 4pm in EST (winter, UTC-5)", () => {
		expect(shouldRunAtLocalHour(new Date("2026-12-05T13:00:00Z"), "America/New_York", "8,12,16")).toBe(true);
		expect(shouldRunAtLocalHour(new Date("2026-12-05T17:00:00Z"), "America/New_York", "8,12,16")).toBe(true);
		expect(shouldRunAtLocalHour(new Date("2026-12-05T21:00:00Z"), "America/New_York", "8,12,16")).toBe(true);
		// 12:00 UTC is 7am EST -> should skip
		expect(shouldRunAtLocalHour(new Date("2026-12-05T12:00:00Z"), "America/New_York", "8,12,16")).toBe(false);
	});

	it("matches 8am, 12pm, and 4pm in EDT (summer, UTC-4)", () => {
		expect(shouldRunAtLocalHour(new Date("2026-07-15T12:00:00Z"), "America/New_York", "8,12,16")).toBe(true);
		expect(shouldRunAtLocalHour(new Date("2026-07-15T16:00:00Z"), "America/New_York", "8,12,16")).toBe(true);
		expect(shouldRunAtLocalHour(new Date("2026-07-15T20:00:00Z"), "America/New_York", "8,12,16")).toBe(true);
		// 13:00 UTC is 9am EDT -> should skip
		expect(shouldRunAtLocalHour(new Date("2026-07-15T13:00:00Z"), "America/New_York", "8,12,16")).toBe(false);
	});
});

describe("Haas sitemap and product HTML parsing", () => {
	it("streams sitemap across arbitrary chunk boundaries", async () => {
		const encoder = new TextEncoder();
		const bytes = encoder.encode(SAMPLE_SITEMAP_V2);
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				// Slice into tiny 19-byte chunks to force <loc> tags across chunk boundaries
				for (let offset = 0; offset < bytes.length; offset += 19) {
					controller.enqueue(bytes.slice(offset, offset + 19));
				}
				controller.close();
			},
		});

		const mockFetch: typeof fetch = async () => new Response(stream, { status: 200 });
		const entries = await fetchSitemapEntries(
			"https://www.haastooling.com/sitemaps/product-sitemap-en.xml",
			"product",
			mockFetch,
		);
		expect(entries.map((e) => e.sku)).toEqual(["00-20-8940", "09-1143", "09-1268"]);
	});

	it("extracts JSON-LD Product, priceSpecification, and BreadcrumbList metadata", () => {
		const info = parseProductHtml(
			SAMPLE_PRODUCT_HTML,
			{ sku: "09-1268", url: "https://www.haastooling.com/p/09-1268", source: "product" },
			"2026-12-05T13:00:00.000Z",
		);
		expect(info.name).toBe("EDM-2000H, Portable EDM Tap Remover");
		expect(info.category).toBe("Portable EDM");
		expect(info.breadcrumbs).toEqual(["Shop Support", "Portable EDM"]);
		expect(info.price).toBe("1495.00");
		expect(info.currency).toBe("USD");
		expect(info.availability).toBe("In Stock");
	});
});

describe("monitor check lifecycle and HTTP endpoints", () => {
	beforeEach(async () => {
		await env.CATALOG_KV.delete(KV_SEEN_SKUS);
		await env.CATALOG_KV.delete(KV_RECENT_FINDS);
		await env.CATALOG_KV.delete(KV_LAST_RUN);
	});

	it("seeds baseline on first run, detects new SKU on second run, and notifies Email/Discord/Slack", async () => {
		const postedUrls: string[] = [];
		let currentSitemap = SAMPLE_SITEMAP_V1;

		const mockFetch: typeof fetch = async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("product-sitemap-en.xml")) {
				return new Response(currentSitemap, { status: 200 });
			}
			if (url.endsWith("/p/09-1268")) {
				return new Response(SAMPLE_PRODUCT_HTML, { status: 200 });
			}
			if (
				url === "https://api.resend.com/emails" ||
				url.startsWith("https://discord.com/api/webhooks/") ||
				url.startsWith("https://hooks.slack.com/services/")
			) {
				postedUrls.push(url);
				return new Response(JSON.stringify({ id: "ok" }), { status: 200 });
			}
			return new Response("Not Found", { status: 404 });
		};

		const testEnv = Object.assign(Object.create(env), {
			RESEND_API_KEY: "re_test_key",
			EMAIL_TO: "shop@example.com",
			DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/123/abc",
			SLACK_WEBHOOK_URL: "https://hooks.slack.com/services/T00/B00/XXX",
		}) as Env;

		// Run 1: baseline seed -> no notifications
		const run1 = await runMonitorCheck(testEnv, {
			now: new Date("2026-12-05T13:00:00Z"),
			fetcher: mockFetch,
		});
		expect(run1.status).toBe("initialized");
		expect(run1.totalSkus).toBe(2);
		expect(postedUrls).toHaveLength(0);

		// Run 2: new SKU appears -> enriched + notified on all 3 channels
		currentSitemap = SAMPLE_SITEMAP_V2;
		const run2 = await runMonitorCheck(testEnv, {
			now: new Date("2026-12-05T17:00:00Z"),
			fetcher: mockFetch,
		});
		expect(run2.status).toBe("new_products");
		expect(run2.newCount).toBe(1);
		expect(run2.matchedCount).toBe(1);
		expect(run2.notifiedChannels.every((c) => c.status === "sent")).toBe(true);
		expect(postedUrls).toHaveLength(3);

		// Run 3: no further changes
		const run3 = await runMonitorCheck(testEnv, {
			now: new Date("2026-12-05T21:00:00Z"),
			fetcher: mockFetch,
		});
		expect(run3.status).toBe("no_changes");
		expect(postedUrls).toHaveLength(3);

		// Verify dashboard, JSON API (?since filter), and Atom feed
		const dashRes = await SELF.fetch("https://example.com/");
		expect(dashRes.status).toBe(200);
		expect(await dashRes.text()).toContain("EDM-2000H, Portable EDM Tap Remover");

		const latestRes = await SELF.fetch("https://example.com/api/latest?since=2026-12-05T16:00:00Z");
		expect(latestRes.status).toBe(200);
		const latestJson = (await latestRes.json()) as { count: number; recentFinds: Array<{ sku: string }> };
		expect(latestJson.count).toBe(1);
		expect(latestJson.recentFinds[0]?.sku).toBe("09-1268");

		const emptyLatestRes = await SELF.fetch("https://example.com/api/latest?since=2026-12-05T18:00:00Z");
		const emptyLatestJson = (await emptyLatestRes.json()) as { count: number };
		expect(emptyLatestJson.count).toBe(0);

		const feedRes = await SELF.fetch("https://example.com/feed.xml");
		expect(feedRes.status).toBe(200);
		expect(await feedRes.text()).toContain("https://www.haastooling.com/p/09-1268");
	});

	it("protects POST /api/check when ADMIN_TOKEN is missing", async () => {
		const res = await SELF.fetch("https://example.com/api/check", { method: "POST" });
		expect(res.status).toBe(503);
	});
});
