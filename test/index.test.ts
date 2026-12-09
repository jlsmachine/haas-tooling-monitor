import { env, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { fetchSitemapEntries, parseProductHtml } from "../src/haas.ts";
import {
	getJobHistory,
	KV_CATALOG_INDEX,
	KV_JOB_HISTORY,
	KV_LAST_RUN,
	KV_RECENT_FINDS,
	KV_SEEN_SKUS,
	lookupTrackedSku,
	runMonitorCheck,
	saveCatalogIndex,
} from "../src/monitor.ts";
import { shouldRunAtLocalHour } from "../src/schedule.ts";
import type {
	CatalogIndex,
	CatalogSkusPage,
	ProductInfo,
	RunSummary,
	TrackedJob,
} from "../src/types.ts";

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
		expect(shouldRunAtLocalHour(new Date("2026-12-05T12:00:00Z"), "America/New_York", "8,12,16")).toBe(false);
	});

	it("matches 8am, 12pm, and 4pm in EDT (summer, UTC-4)", () => {
		expect(shouldRunAtLocalHour(new Date("2026-07-15T12:00:00Z"), "America/New_York", "8,12,16")).toBe(true);
		expect(shouldRunAtLocalHour(new Date("2026-07-15T16:00:00Z"), "America/New_York", "8,12,16")).toBe(true);
		expect(shouldRunAtLocalHour(new Date("2026-07-15T20:00:00Z"), "America/New_York", "8,12,16")).toBe(true);
		expect(shouldRunAtLocalHour(new Date("2026-07-15T13:00:00Z"), "America/New_York", "8,12,16")).toBe(false);
	});
});

describe("Haas sitemap and product HTML parsing", () => {
	it("streams sitemap across arbitrary chunk boundaries", async () => {
		const encoder = new TextEncoder();
		const bytes = encoder.encode(SAMPLE_SITEMAP_V2);
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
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

describe("monitor check lifecycle, notable job history, and HTTP endpoints", () => {
	beforeEach(async () => {
		await env.CATALOG_KV.delete(KV_SEEN_SKUS);
		await env.CATALOG_KV.delete(KV_RECENT_FINDS);
		await env.CATALOG_KV.delete(KV_LAST_RUN);
		await env.CATALOG_KV.delete(KV_JOB_HISTORY);
		await env.CATALOG_KV.delete(KV_CATALOG_INDEX);
	});

	it("records notable jobs (new_products and error), skips quiet runs in history, and serves /api/jobs", async () => {
		const postedUrls: string[] = [];
		let currentSitemap = SAMPLE_SITEMAP_V1;
		let includeNewServicePart = false;
		let failSitemap = false;

		const mockFetch: typeof fetch = async (input) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("product-sitemap-en.xml")) {
				if (failSitemap) {
					return new Response("Upstream Unavailable", { status: 503 });
				}
				return new Response(currentSitemap, { status: 200 });
			}
			if (url.includes("searchProducts")) {
				const svcProducts = includeNewServicePart
					? [{ code: "93-9136" }]
					: [];
				return Response.json({ pagination: { totalPages: 1 }, products: svcProducts });
			}
			if (url.endsWith("/p/09-1268")) {
				return new Response(SAMPLE_PRODUCT_HTML, { status: 200 });
			}
			if (url.endsWith("/p/93-9136")) {
				return new Response(
					`<html><head><script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"GAUGE, HYDRAULIC","sku":"93-9136","category":"Hydraulics"}</script><script type="application/ld+json">{"@context":"https://schema.org","@type":"BreadcrumbList","itemListElement":[{"@type":"ListItem","position":1,"name":"Home"},{"@type":"ListItem","position":2,"name":"Hydraulics"}]}</script></head></html>`,
					{ status: 200 },
				);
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

		// Run 1: baseline seed -> no notifications, not added to notable job history
		const run1 = await runMonitorCheck(testEnv, {
			now: new Date("2026-12-05T13:00:00Z"),
			trigger: "manual",
			fetcher: mockFetch,
		});
		expect(run1.status).toBe("initialized");
		expect(run1.totalSkus).toBe(2);
		expect(postedUrls).toHaveLength(0);

		// Run 2: new tooling SKU + new service part SKU appear -> enriched, notified on all 3 channels, recorded in job history
		currentSitemap = SAMPLE_SITEMAP_V2;
		includeNewServicePart = true;
		const run2 = await runMonitorCheck(testEnv, {
			now: new Date("2026-12-05T17:00:00Z"),
			trigger: "cron",
			fetcher: mockFetch,
		});
		expect(run2.status).toBe("new_products");
		expect(run2.newCount).toBe(2);
		expect(run2.matchedCount).toBe(2);
		expect(run2.notifiedChannels.every((c) => c.status === "sent")).toBe(true);
		expect(postedUrls).toHaveLength(3);

		// Run 3: quiet no_changes run -> updates lastRun but does NOT add to notable job history
		const run3 = await runMonitorCheck(testEnv, {
			now: new Date("2026-12-05T21:00:00Z"),
			trigger: "cron",
			fetcher: mockFetch,
		});
		expect(run3.status).toBe("no_changes");
		expect(postedUrls).toHaveLength(3);

		// Run 4: upstream error -> recorded in notable job history
		failSitemap = true;
		const run4 = await runMonitorCheck(testEnv, {
			now: new Date("2026-12-06T13:00:00Z"),
			trigger: "cron",
			fetcher: mockFetch,
		});
		expect(run4.status).toBe("error");

		// Verify /api/jobs lists only the 2 notable jobs (newest first: error, then new_products)
		const jobsRes = await SELF.fetch("https://example.com/api/jobs");
		expect(jobsRes.status).toBe(200);
		const jobsJson = (await jobsRes.json()) as { count: number; jobs: TrackedJob[] };
		expect(jobsJson.count).toBe(2);
		expect(jobsJson.jobs[0]?.status).toBe("error");
		expect(jobsJson.jobs[1]?.status).toBe("new_products");
		expect(jobsJson.jobs[1]?.products.map((p) => p.sku)).toEqual(["09-1268", "93-9136"]);
		expect(jobsJson.jobs[1]?.products[1]?.source).toBe("service-part");
		expect(jobsJson.jobs[1]?.products[1]?.breadcrumbs).toEqual(["Service Parts", "Hydraulics"]);

		// Verify /api/jobs/:id lookup and 404
		const detailRes = await SELF.fetch(`https://example.com/api/jobs/${jobsJson.jobs[1]?.id}`);
		expect(detailRes.status).toBe(200);
		const detailJson = (await detailRes.json()) as { job: TrackedJob };
		expect(detailJson.job.id).toBe(jobsJson.jobs[1]?.id);

		const missingRes = await SELF.fetch("https://example.com/api/jobs/nonexistent-job");
		expect(missingRes.status).toBe(404);

		// Verify dashboard includes both Tracked Jobs / All Finds UI and embedded job data
		const dashRes = await SELF.fetch("https://example.com/");
		expect(dashRes.status).toBe(200);
		const dashHtml = await dashRes.text();
		expect(dashHtml).toContain("EDM-2000H, Portable EDM Tap Remover");
		expect(dashHtml).toContain('id="dashboard-data"');
		expect(dashHtml).toContain("Tracked Jobs");
		expect(dashHtml).toContain("All Finds");

		// Verify /api/latest (?since filter) and Atom feed stay backwards-compatible
		const latestRes = await SELF.fetch("https://example.com/api/latest?since=2026-12-05T16:00:00Z");
		expect(latestRes.status).toBe(200);
		const latestJson = (await latestRes.json()) as { count: number; recentFinds: Array<{ sku: string }> };
		expect(latestJson.count).toBe(2);
		expect(latestJson.recentFinds[0]?.sku).toBe("09-1268");

		const feedRes = await SELF.fetch("https://example.com/feed.xml");
		expect(feedRes.status).toBe(200);
		expect(await feedRes.text()).toContain("https://www.haastooling.com/p/09-1268");
	});

	it("synthesizes legacy jobs from existing recent_finds_v1 when job_history_v1 does not exist yet", async () => {
		const legacyProduct: ProductInfo = {
			sku: "05-0909",
			url: "https://www.haastooling.com/p/05-0909",
			name: "HSRB-3.1 Steady Rest",
			category: "Steady Rests",
			breadcrumbs: ["Lathe Workholding", "Steady Rests"],
			price: "12999.95",
			currency: "USD",
			availability: "Back Order",
			description: "Side mount hydraulic steady rest.",
			image: null,
			source: "product",
			discoveredAt: "2026-12-09T13:00:11.000Z",
		};
		const legacyLastRun: RunSummary = {
			timestamp: "2026-12-09T13:00:11.000Z",
			status: "new_products",
			totalSkus: 11083,
			newCount: 1,
			matchedCount: 1,
			notifiedChannels: [{ channel: "email", status: "skipped", detail: "Not configured" }],
		};

		await env.CATALOG_KV.put(KV_RECENT_FINDS, JSON.stringify([legacyProduct]));
		await env.CATALOG_KV.put(KV_LAST_RUN, JSON.stringify(legacyLastRun));

		const jobs = await getJobHistory(env);
		expect(jobs).toHaveLength(1);
		expect(jobs[0]?.timestamp).toBe("2026-12-09T13:00:11.000Z");
		expect(jobs[0]?.totalSkus).toBe(11083);
		expect(jobs[0]?.products[0]?.sku).toBe("05-0909");
	});

	it("serves paginated /api/skus with categories, topCategories, price sorting, search, and safe /api/sku/:sku lookup", async () => {
		const sampleProduct: ProductInfo = {
			sku: "05-0909",
			url: "https://www.haastooling.com/p/05-0909",
			name: "HSRB-3.1 Steady Rest",
			category: "Steady Rests",
			breadcrumbs: ["Lathe Workholding", "Steady Rests"],
			price: "12999.95",
			currency: "USD",
			availability: "Back Order",
			description: "Hydraulic steady rest.",
			image: null,
			source: "product",
			discoveredAt: "2026-12-09T13:00:11.000Z",
		};

		const catalogIndex: CatalogIndex = {
			updatedAt: "2026-12-09T14:00:00.000Z",
			categories: [
				{ name: "End Mills", topCategory: "Mill Tooling", trail: ["Mill Tooling", "End Mills"] },
				{
					name: "Portable EDM",
					topCategory: "Shop Support",
					trail: ["Shop Support", "Portable EDM"],
				},
			],
			items: [
				{ s: "03-0001", n: "1/2 Carbide End Mill", ci: 0, p: "45.00", u: "USD", a: "Available" },
				{ s: "03-0002", n: "3/4 Carbide End Mill", ci: 0, p: "85.00", u: "USD", a: "Sale" },
				{
					s: "09-1268",
					n: "EDM-2000H Tap Remover",
					ci: 1,
					p: "1495.00",
					u: "USD",
					a: "Available",
				},
			],
		};

		await env.CATALOG_KV.put(
			KV_SEEN_SKUS,
			["03-0001", "03-0002", "05-0909", "09-1268"].join("\n"),
		);
		await env.CATALOG_KV.put(KV_RECENT_FINDS, JSON.stringify([sampleProduct]));
		await saveCatalogIndex(env, catalogIndex);

		const allRes = await SELF.fetch("https://example.com/api/skus?sort=price_desc");
		expect(allRes.status).toBe(200);
		const allData = (await allRes.json()) as CatalogSkusPage;
		expect(allData.total).toBe(4);
		expect(allData.populatedCount).toBe(4);
		expect(allData.topCategories[0]).toEqual({ name: "Mill Tooling", count: 2 });
		expect(allData.items[0]?.sku).toBe("05-0909");
		expect(allData.items[0]?.price).toBe("12999.95");
		expect(allData.items[0]?.isNew).toBe(true);

		// Filter by topCategory + text query matching product name
		const millRes = await SELF.fetch(
			"https://example.com/api/skus?topCategory=Mill%20Tooling&q=3%2F4",
		);
		expect(millRes.status).toBe(200);
		const millData = (await millRes.json()) as CatalogSkusPage;
		expect(millData.filteredTotal).toBe(1);
		expect(millData.items[0]?.sku).toBe("03-0002");
		expect(millData.items[0]?.category).toBe("End Mills");
		expect(millData.items[0]?.breadcrumbs).toEqual(["Mill Tooling", "End Mills"]);

		// Cached lookup via HTTP endpoint
		const skuRes = await SELF.fetch("https://example.com/api/sku/05-0909");
		expect(skuRes.status).toBe(200);
		const skuJson = (await skuRes.json()) as { product: ProductInfo };
		expect(skuJson.product.name).toBe("HSRB-3.1 Steady Rest");

		// Live lookup for a tracked baseline SKU using mocked fetch
		const mockFetch: typeof fetch = async () => new Response(SAMPLE_PRODUCT_HTML, { status: 200 });
		const liveProduct = await lookupTrackedSku(env, "09-1268", mockFetch);
		expect(liveProduct?.name).toBe("EDM-2000H, Portable EDM Tap Remover");

		// Untracked or invalid SKUs return 404
		const unknownRes = await SELF.fetch("https://example.com/api/sku/NOT-TRACKED-999");
		expect(unknownRes.status).toBe(404);

		// /api/catalog/sync requires ADMIN_TOKEN
		const syncRes = await SELF.fetch("https://example.com/api/catalog/sync", {
			method: "POST",
			body: JSON.stringify(catalogIndex),
		});
		expect(syncRes.status).toBe(503);
	});

	it("protects POST /api/check when ADMIN_TOKEN is missing", async () => {
		const res = await SELF.fetch("https://example.com/api/check", { method: "POST" });
		expect(res.status).toBe(503);
	});
});
