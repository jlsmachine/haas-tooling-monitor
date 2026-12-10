import { env, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import {
	extractStockFromHtml,
	fetchSearchProductsPricePage,
	fetchSitemapEntries,
	parseProductHtml,
} from "../src/haas.ts";
import {
	computePricingBreakdown,
	getJobHistory,
	KV_CATALOG_INDEX,
	KV_JOB_HISTORY,
	KV_LAST_RUN,
	KV_RECENT_FINDS,
	KV_SEEN_SKUS,
	lookupTrackedSku,
	lookupTrackedStockBatch,
	runMonitorCheck,
	saveCatalogIndex,
} from "../src/monitor.ts";
import {
	KV_LAST_PRICE_RUN,
	KV_PRICE_CHANGES,
	KV_PRICE_SNAPSHOT,
	KV_PRICE_SWEEP_STATE,
	KV_PRICE_WATCHLIST,
	runPriceSweepStep,
	savePriceSnapshot,
	savePriceWatchlist,
} from "../src/prices.ts";
import { shouldRunAtLocalHour } from "../src/schedule.ts";
import type {
	CatalogIndex,
	CatalogSkusPage,
	PriceChange,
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

	it("extracts stock quantity and confirmed backorder availability date from product HTML", () => {
		const inStockHtml = `<html><script>{"stocks":[{"discontinued":false,"isValueRounded":false,"stockLevel":78,"stockLevelStatus":"INSTOCK"}],"data":[{"eligibleQuantity":1,"inStock":true,"backorder":false,"availabilityDate":1796860800000}]}</script></html>`;
		const inStock = extractStockFromHtml(inStockHtml, "04-0205");
		expect(inStock).toEqual({
			sku: "04-0205",
			stockQty: 78,
			stockStatus: "INSTOCK",
			isStockRounded: false,
			backorderDate: null,
			discontinued: false,
		});

		const backorderHtml = `<html><script>{"stocks":[{"discontinued":false,"isValueRounded":false,"stockLevel":0,"stockLevelStatus":"BACKORDER"}],"data":[{"eligibleQuantity":0,"inStock":true,"backorder":false,"availabilityDate":1796860800000},{"eligibleQuantity":1,"inStock":false,"backorder":true,"availabilityDate":1799366400000}]}</script></html>`;
		const backorder = extractStockFromHtml(backorderHtml, "05-0909");
		expect(backorder).toEqual({
			sku: "05-0909",
			stockQty: 0,
			stockStatus: "BACKORDER",
			isStockRounded: false,
			backorderDate: "2027-01-08",
			discontinued: false,
		});

		const unconfirmedBoHtml = `<html><script>{"stocks":[{"discontinued":false,"isValueRounded":false,"stockLevel":0,"stockLevelStatus":"BACKORDER"}],"data":[{"eligibleQuantity":0,"inStock":false,"backorder":true,"availabilityDate":1799366400000}]}</script></html>`;
		const unconfirmed = extractStockFromHtml(unconfirmedBoHtml, "05-0910");
		expect(unconfirmed.stockStatus).toBe("BACKORDER");
		expect(unconfirmed.backorderDate).toBeNull();
	});
});

describe("monitor check lifecycle, notable job history, and HTTP endpoints", () => {
	beforeEach(async () => {
		await env.CATALOG_KV.delete(KV_SEEN_SKUS);
		await env.CATALOG_KV.delete(KV_RECENT_FINDS);
		await env.CATALOG_KV.delete(KV_LAST_RUN);
		await env.CATALOG_KV.delete(KV_JOB_HISTORY);
		await env.CATALOG_KV.delete(KV_CATALOG_INDEX);
		await env.CATALOG_KV.delete(KV_PRICE_SNAPSHOT);
		await env.CATALOG_KV.delete(KV_PRICE_SWEEP_STATE);
		await env.CATALOG_KV.delete(KV_PRICE_CHANGES);
		await env.CATALOG_KV.delete(KV_LAST_PRICE_RUN);
		await env.CATALOG_KV.delete(KV_PRICE_WATCHLIST);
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
		await savePriceSnapshot(env, {
			"03-0001": [45.0, 45.0, 0],
			"03-0002": [68.0, 85.0, 1],
			"05-0909": [12999.95, 12999.95, 0],
			"09-1268": [116.97, 122.95, 1],
		});

		// Verify exact Sale & Winner's Circle % savings vs original price ($122.95 -> $116.97 -> $105.27)
		const exactCheck = computePricingBreakdown(
			"09-1268",
			"Shop Support",
			null,
			[116.97, 122.95, 1],
			10,
		);
		expect(exactCheck).toEqual({
			originalPrice: "122.95",
			salePrice: "116.97",
			saleSavingsPct: 4.9,
			winnersCirclePrice: "105.27",
			winnersCircleSavingsPct: 14.4,
		});

		// Service parts do not receive Winner's Circle discount
		const svcCheck = computePricingBreakdown(
			"93-9136",
			"Service Parts",
			"49.95",
			[49.95, 49.95, 0],
			10,
			"service-part",
		);
		expect(svcCheck.winnersCirclePrice).toBeNull();

		const savingsRes = await SELF.fetch("https://example.com/api/skus?sort=savings_desc");
		expect(savingsRes.status).toBe(200);
		const savingsData = (await savingsRes.json()) as CatalogSkusPage;
		expect(savingsData.items[0]?.sku).toBe("03-0002");
		expect(savingsData.items[0]?.originalPrice).toBe("85.00");
		expect(savingsData.items[0]?.salePrice).toBe("68.00");
		expect(savingsData.items[0]?.saleSavingsPct).toBe(20);
		expect(savingsData.items[0]?.winnersCirclePrice).toBe("61.20");
		expect(savingsData.items[0]?.winnersCircleSavingsPct).toBe(28);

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

		// Batch live stock lookup filters to tracked SKUs and extracts stock/backorder date
		const batchStock = await lookupTrackedStockBatch(
			env,
			["03-0001", "UNTRACKED-999"],
			undefined,
			async () =>
				new Response(
					`{"stocks":[{"discontinued":false,"isValueRounded":false,"stockLevel":42,"stockLevelStatus":"INSTOCK"}]}`,
					{ status: 200 },
				),
		);
		expect(Object.keys(batchStock)).toEqual(["03-0001"]);
		expect(batchStock["03-0001"]?.stockQty).toBe(42);
		expect(batchStock["03-0001"]?.stockStatus).toBe("INSTOCK");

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

	it("supports multi-select status filters (in_stock, backorder, discontinued, on_sale) and statusCounts on /api/skus", async () => {
		const catalogIndex: CatalogIndex = {
			updatedAt: "2026-12-10T13:00:00.000Z",
			categories: [
				{ name: "End Mills", topCategory: "Mill Tooling", trail: ["Mill Tooling", "End Mills"] },
			],
			items: [
				{
					s: "03-1001",
					n: "In Stock Regular",
					ci: 0,
					p: "50.00",
					u: "USD",
					a: "Available",
					st: "INSTOCK",
					sq: 24,
				},
				{
					s: "03-1002",
					n: "In Stock On Sale",
					ci: 0,
					p: "40.00",
					u: "USD",
					a: "Sale",
					st: "VERYLOWSTOCK",
					sq: 3,
				},
				{
					s: "03-1003",
					n: "Backordered Regular",
					ci: 0,
					p: "60.00",
					u: "USD",
					a: "Back Order",
					st: "BACKORDER",
					sq: 0,
					bd: "2027-01-15",
				},
				{
					s: "03-1004",
					n: "Backordered On Sale",
					ci: 0,
					p: "55.00",
					u: "USD",
					a: "Back Order",
					st: "BACKORDER",
					sq: 0,
					bd: "2027-02-01",
				},
				{
					s: "03-1005",
					n: "Discontinued Item",
					ci: 0,
					p: "25.00",
					u: "USD",
					a: "Discontinued",
					st: "DISCONTINUED",
					sq: 0,
				},
			],
		};

		await saveCatalogIndex(env, catalogIndex);
		await savePriceSnapshot(env, {
			"03-1001": [50.0, 50.0, 0],
			"03-1002": [32.0, 40.0, 1],
			"03-1003": [60.0, 60.0, 0],
			"03-1004": [44.0, 55.0, 1],
			"03-1005": [25.0, 25.0, 0],
		});

		// Unfiltered returns statusCounts across all 5 items
		const baseData = (await (await SELF.fetch("https://example.com/api/skus")).json()) as CatalogSkusPage;
		expect(baseData.statusCounts).toEqual({
			in_stock: 2,
			backorder: 2,
			discontinued: 1,
			on_sale: 2,
		});
		expect(baseData.items[1]?.stockStatus).toBe("VERYLOWSTOCK");
		expect(baseData.items[1]?.stockQty).toBe(3);
		expect(baseData.items[2]?.backorderDate).toBe("2027-01-15");

		// Single: in_stock only
		const inStockData = (await (
			await SELF.fetch("https://example.com/api/skus?status=in_stock")
		).json()) as CatalogSkusPage;
		expect(inStockData.items.map((i) => i.sku)).toEqual(["03-1001", "03-1002"]);

		// Single: backorder only
		const boData = (await (
			await SELF.fetch("https://example.com/api/skus?status=backorder")
		).json()) as CatalogSkusPage;
		expect(boData.items.map((i) => i.sku)).toEqual(["03-1003", "03-1004"]);

		// Single: discontinued only
		const discData = (await (
			await SELF.fetch("https://example.com/api/skus?status=discontinued")
		).json()) as CatalogSkusPage;
		expect(discData.items.map((i) => i.sku)).toEqual(["03-1005"]);

		// Single: on_sale only
		const saleData = (await (
			await SELF.fetch("https://example.com/api/skus?status=on_sale")
		).json()) as CatalogSkusPage;
		expect(saleData.items.map((i) => i.sku)).toEqual(["03-1002", "03-1004"]);

		// Multi-select: in_stock + on_sale -> In Stock AND On Sale
		const inStockSaleData = (await (
			await SELF.fetch("https://example.com/api/skus?status=in_stock,on_sale")
		).json()) as CatalogSkusPage;
		expect(inStockSaleData.items.map((i) => i.sku)).toEqual(["03-1002"]);

		// Multi-select: in_stock + backorder -> In Stock OR Backordered
		const orderableData = (await (
			await SELF.fetch("https://example.com/api/skus?status=in_stock,backorder")
		).json()) as CatalogSkusPage;
		expect(orderableData.items.map((i) => i.sku)).toEqual([
			"03-1001",
			"03-1002",
			"03-1003",
			"03-1004",
		]);

		// Multi-select: backorder + discontinued -> Backordered OR Discontinued
		const boOrDiscData = (await (
			await SELF.fetch("https://example.com/api/skus?status=backorder,discontinued")
		).json()) as CatalogSkusPage;
		expect(boOrDiscData.items.map((i) => i.sku)).toEqual(["03-1003", "03-1004", "03-1005"]);

		// Multi-select: in_stock + backorder + on_sale -> (In Stock OR Backordered) AND On Sale
		const multiAllSale = (await (
			await SELF.fetch("https://example.com/api/skus?status=in_stock,backorder,on_sale")
		).json()) as CatalogSkusPage;
		expect(multiAllSale.items.map((i) => i.sku)).toEqual(["03-1002", "03-1004"]);

		// /api/catalog/stock-sync requires ADMIN_TOKEN
		const stockSyncUnauth = await SELF.fetch("https://example.com/api/catalog/stock-sync", {
			method: "POST",
			body: JSON.stringify({ stocks: {} }),
		});
		expect(stockSyncUnauth.status).toBe(503);

		// Dashboard renders multi-select status filter bar container
		const dashHtml = await (await SELF.fetch("https://example.com/")).text();
		expect(dashHtml).toContain('id="catalog-status-bar"');
		expect(dashHtml).toContain('id="all-status-bar"');
	});

	it("streams searchProducts past large facets, runs chunked price sweep, tracks all changes, and filters alerts by watchlist", async () => {
		// Verify streaming past a simulated large facets payload across small chunks
		const hugeFacets = JSON.stringify({
			facets: [{ name: "BigFacet", values: Array.from({ length: 400 }, (_, i) => ({ name: `Cat ${i}` })) }],
			pagination: { currentPage: 0, totalPages: 2, totalResults: 2 },
			products: [
				{
					code: "09-0020",
					name: "HSF-325 Shrink Fit Machine",
					price: { value: 8999.95, currencyIso: "USD" },
					strikethroughPrice: { value: 5499.97, currencyIso: "USD" },
					salesLabel: "Sale",
				},
			],
			sorts: [{ code: "code-asc" }],
		});
		const encoded = new TextEncoder().encode(hugeFacets);
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (let i = 0; i < encoded.length; i += 257) {
					controller.enqueue(encoded.slice(i, i + 257));
				}
				controller.close();
			},
		});
		const streamedPage = await fetchSearchProductsPricePage(
			"https://www.haastooling.com/api/commerce/product/searchProducts",
			0,
			200,
			async () => new Response(stream, { status: 200 }),
		);
		expect(streamedPage.totalPages).toBe(2);
		expect(streamedPage.items[0]?.effectivePrice).toBe(5499.97);
		expect(streamedPage.items[0]?.regularPrice).toBe(8999.95);
		expect(streamedPage.items[0]?.onSale).toBe(true);

		// Multi-step chunked sweep + watchlist alert filtering
		let phase: "baseline" | "changed" = "baseline";
		const notifiedPayloads: Array<{ url: string; body: string }> = [];

		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("searchProducts")) {
				const parsedUrl = new URL(url);
				const bodyParam = JSON.parse(parsedUrl.searchParams.get("body") ?? "[]") as Array<{
					currentPage?: number;
				}>;
				const pg = bodyParam[0]?.currentPage ?? 0;
				const products =
					pg === 0
						? [
								{
									code: "09-0020",
									name: "HSF-325 Shrink Fit Machine",
									price: { value: 8999.95, currencyIso: "USD" },
									...(phase === "changed"
										? {
												strikethroughPrice: { value: 5499.97, currencyIso: "USD" },
												salesLabel: "Sale",
											}
										: {}),
								},
							]
						: [
								{
									code: "03-0001",
									name: "1/2 Carbide End Mill",
									price: { value: phase === "changed" ? 52.0 : 45.0, currencyIso: "USD" },
								},
							];
				return Response.json({
					facets: [],
					pagination: { currentPage: pg, totalPages: 2, totalResults: 2 },
					products,
				});
			}
			if (
				url === "https://api.resend.com/emails" ||
				url.startsWith("https://discord.com/api/webhooks/") ||
				url.startsWith("https://hooks.slack.com/services/")
			) {
				notifiedPayloads.push({ url, body: String(init?.body ?? "") });
				return Response.json({ ok: true });
			}
			return new Response("Not Found", { status: 404 });
		};

		const testEnv = Object.assign(Object.create(env), {
			RESEND_API_KEY: "re_test_key",
			EMAIL_TO: "shop@example.com",
			DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/123/abc",
			SLACK_WEBHOOK_URL: "https://hooks.slack.com/services/T00/B00/XXX",
		}) as Env;

		// Watch only 09-0020 for alerts (03-0001 should still appear on dashboard, not trigger alerts)
		await savePriceWatchlist(testEnv, ["09-0020"], []);

		// Baseline sweep: 1 page per step -> step 1 in_progress, step 2 initialized (0 alerts)
		const b1 = await runPriceSweepStep(testEnv, {
			pagesPerStep: 1,
			now: new Date("2026-12-09T12:05:00Z"),
			fetcher: mockFetch,
		});
		expect(b1.status).toBe("in_progress");
		const b2 = await runPriceSweepStep(testEnv, {
			pagesPerStep: 1,
			now: new Date("2026-12-09T12:15:00Z"),
			fetcher: mockFetch,
		});
		expect(b2.status).toBe("initialized");
		expect(b2.scannedSkus).toBe(2);
		expect(notifiedPayloads).toHaveLength(0);

		// Next morning sweep: 09-0020 goes on sale (drop), 03-0001 increases
		phase = "changed";
		const c1 = await runPriceSweepStep(testEnv, {
			pagesPerStep: 1,
			now: new Date("2026-12-10T12:05:00Z"),
			fetcher: mockFetch,
		});
		expect(c1.status).toBe("in_progress");
		const c2 = await runPriceSweepStep(testEnv, {
			pagesPerStep: 1,
			now: new Date("2026-12-10T12:15:00Z"),
			fetcher: mockFetch,
		});
		expect(c2.status).toBe("price_changes");
		expect(c2.changeCount).toBe(2);
		expect(c2.matchedAlertCount).toBe(1);
		expect(c2.dropsCount).toBe(1);
		expect(c2.increasesCount).toBe(1);
		expect(notifiedPayloads).toHaveLength(3);
		expect(notifiedPayloads[0]?.body).toContain("09-0020");
		expect(notifiedPayloads[0]?.body).not.toContain("03-0001");

		// Verify /api/price-changes returns both changes on dashboard, and ?watchedOnly=true returns 1
		const pcRes = await SELF.fetch("https://example.com/api/price-changes");
		expect(pcRes.status).toBe(200);
		const pcJson = (await pcRes.json()) as { count: number; changes: PriceChange[] };
		expect(pcJson.count).toBe(2);
		expect(pcJson.changes[0]?.kind).toBe("new_sale");
		expect(pcJson.changes[1]?.kind).toBe("price_increase");

		const watchedRes = await SELF.fetch("https://example.com/api/price-changes?watchedOnly=true");
		const watchedJson = (await watchedRes.json()) as { count: number };
		expect(watchedJson.count).toBe(1);

		// Updating watchlist refreshes `watched` flags on existing logged price changes immediately
		await savePriceWatchlist(testEnv, ["09-0020", "03-0001"], []);
		const watchedAfterRes = await SELF.fetch("https://example.com/api/price-changes?watchedOnly=true");
		const watchedAfterJson = (await watchedAfterRes.json()) as { count: number };
		expect(watchedAfterJson.count).toBe(2);

		// Verify /api/auth/verify enforces ADMIN_TOKEN
		const authMissing = await SELF.fetch("https://example.com/api/auth/verify", { method: "POST" });
		expect(authMissing.status).toBe(503);

		// Verify dashboard renders Price Changes tab, Watchlist Manager, Unlock modal, Winner's Circle column, and no Product Details panel
		const dashHtml = await (await SELF.fetch("https://example.com/")).text();
		expect(dashHtml).toContain("Price Changes");
		expect(dashHtml).toContain("5499.97");
		expect(dashHtml).toContain('id="unlock-modal"');
		expect(dashHtml).toContain('id="wl-skus-chips"');
		expect(dashHtml).toContain("Winner's Circle");
		expect(dashHtml).not.toContain('id="catalog-preview"');
	});

	it("protects POST /api/check when ADMIN_TOKEN is missing", async () => {
		const res = await SELF.fetch("https://example.com/api/check", { method: "POST" });
		expect(res.status).toBe(503);
	});
});
