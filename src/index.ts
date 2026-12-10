import {
	getJobHistory,
	getLastRun,
	getRecentFinds,
	lookupTrackedSku,
	lookupTrackedStockBatch,
	parseWinnersCircleDiscountPct,
	patchCatalogStock,
	queryTrackedSkus,
	runMonitorCheck,
	saveCatalogIndex,
} from "./monitor.ts";
import { dispatchNotifications, dispatchPriceChangeNotifications } from "./notify.ts";
import {
	getLastPriceRun,
	getPriceChanges,
	getPriceSnapshot,
	getPriceWatchlist,
	KV_LAST_PRICE_RUN,
	runPriceSweepStep,
	savePriceSnapshot,
	savePriceWatchlist,
} from "./prices.ts";
import { getLocalHour, shouldRunAtLocalHour } from "./schedule.ts";
import {
	getOptionalVar,
	type CatalogIndex,
	type CatalogSort,
	type CatalogStatusFilter,
	type CompactStockPatch,
	type PriceChange,
	type PriceRunSummary,
	type PriceSnapshotEntry,
	type ProductInfo,
} from "./types.ts";
import { renderAtomFeed, renderDashboardHtml } from "./ui.ts";

/**
 * Constant-time token comparison using SHA-256 + crypto.subtle.timingSafeEqual
 * to avoid leaking token length or characters via timing.
 */
async function verifyBearerToken(authHeader: string | null, expectedToken: string): Promise<boolean> {
	if (!authHeader || !authHeader.startsWith("Bearer ")) {
		return false;
	}
	const provided = authHeader.slice("Bearer ".length).trim();
	const encoder = new TextEncoder();
	const [providedHash, expectedHash] = await Promise.all([
		crypto.subtle.digest("SHA-256", encoder.encode(provided)),
		crypto.subtle.digest("SHA-256", encoder.encode(expectedToken)),
	]);
	return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
}

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		try {
			const url = new URL(request.url);

			if (request.method === "GET" && url.pathname === "/") {
				const [lastRun, jobs, recentFinds, lastPriceRun, priceChanges, watchlist, priceSnapshot] =
					await Promise.all([
						getLastRun(env),
						getJobHistory(env),
						getRecentFinds(env),
						getLastPriceRun(env),
						getPriceChanges(env),
						getPriceWatchlist(env),
						getPriceSnapshot(env),
					]);
				const html = renderDashboardHtml(
					lastRun,
					jobs,
					recentFinds,
					env.TIMEZONE,
					env.CHECK_HOURS,
					lastPriceRun,
					priceChanges,
					watchlist,
					priceSnapshot,
					parseWinnersCircleDiscountPct(env.WINNERS_CIRCLE_DISCOUNT_PCT),
				);
				return new Response(html, {
					headers: { "Content-Type": "text/html; charset=utf-8" },
				});
			}

			if (request.method === "GET" && url.pathname === "/api/latest") {
				const [lastRun, allRecent, lastPriceRun, allPriceChanges] = await Promise.all([
					getLastRun(env),
					getRecentFinds(env),
					getLastPriceRun(env),
					getPriceChanges(env),
				]);
				const sinceParam = url.searchParams.get("since");
				const sinceMs = sinceParam ? Date.parse(sinceParam) : Number.NaN;
				const recentFinds = Number.isNaN(sinceMs)
					? allRecent
					: allRecent.filter((item) => Date.parse(item.discoveredAt) > sinceMs);
				const recentPriceChanges = Number.isNaN(sinceMs)
					? allPriceChanges
					: allPriceChanges.filter((item) => Date.parse(item.detectedAt) > sinceMs);

				return Response.json({
					lastRun,
					count: recentFinds.length,
					recentFinds,
					lastPriceRun,
					priceChangeCount: recentPriceChanges.length,
					recentPriceChanges,
				});
			}

			if (request.method === "GET" && url.pathname === "/api/price-changes") {
				const [lastPriceRun, allChanges, watchlist] = await Promise.all([
					getLastPriceRun(env),
					getPriceChanges(env),
					getPriceWatchlist(env),
				]);
				const sinceParam = url.searchParams.get("since");
				const sinceMs = sinceParam ? Date.parse(sinceParam) : Number.NaN;
				const direction = url.searchParams.get("direction") ?? "";
				const category = (url.searchParams.get("category") ?? "").trim().toLowerCase();
				const query = (url.searchParams.get("q") ?? "").trim().toLowerCase();
				const watchedOnly = url.searchParams.get("watchedOnly") === "true";

				const changes = allChanges.filter((c) => {
					if (!Number.isNaN(sinceMs) && Date.parse(c.detectedAt) <= sinceMs) return false;
					if (direction === "drop" && c.direction !== "drop") return false;
					if (direction === "increase" && c.direction !== "increase") return false;
					if (watchedOnly && !c.watched) return false;
					if (category && c.category.toLowerCase() !== category && c.topCategory.toLowerCase() !== category) {
						return false;
					}
					if (query) {
						const hay = [c.sku, c.name, c.category, c.topCategory, ...c.breadcrumbs]
							.join(" ")
							.toLowerCase();
						if (!hay.includes(query)) return false;
					}
					return true;
				});

				return Response.json({
					lastPriceRun,
					watchlist,
					count: changes.length,
					changes,
				});
			}

			if (request.method === "POST" && url.pathname === "/api/auth/verify") {
				const adminToken = getOptionalVar(env, "ADMIN_TOKEN");
				if (!adminToken) {
					return Response.json(
						{ error: "ADMIN_TOKEN secret is not configured on this Worker." },
						{ status: 503 },
					);
				}
				const authorized = await verifyBearerToken(
					request.headers.get("Authorization"),
					adminToken,
				);
				if (!authorized) {
					return Response.json({ error: "Invalid token" }, { status: 401 });
				}
				return Response.json({ ok: true });
			}

			if (request.method === "GET" && url.pathname === "/api/watchlist") {
				const watchlist = await getPriceWatchlist(env);
				return Response.json({ watchlist });
			}

			if (request.method === "PUT" && url.pathname === "/api/watchlist") {
				const adminToken = getOptionalVar(env, "ADMIN_TOKEN");
				if (!adminToken) {
					return Response.json(
						{ error: "ADMIN_TOKEN secret is not configured on this Worker." },
						{ status: 503 },
					);
				}
				const authorized = await verifyBearerToken(
					request.headers.get("Authorization"),
					adminToken,
				);
				if (!authorized) {
					return Response.json({ error: "Unauthorized" }, { status: 401 });
				}
				const body = (await request.json()) as { skus?: unknown; categories?: unknown };
				const skus = Array.isArray(body.skus)
					? body.skus.filter((s): s is string => typeof s === "string")
					: [];
				const categories = Array.isArray(body.categories)
					? body.categories.filter((c): c is string => typeof c === "string")
					: [];
				const saved = await savePriceWatchlist(env, skus, categories);
				return Response.json({ ok: true, watchlist: saved });
			}

			if (request.method === "POST" && url.pathname === "/api/price-check") {
				const adminToken = getOptionalVar(env, "ADMIN_TOKEN");
				if (!adminToken) {
					return Response.json(
						{ error: "ADMIN_TOKEN secret is not configured on this Worker." },
						{ status: 503 },
					);
				}
				const authorized = await verifyBearerToken(
					request.headers.get("Authorization"),
					adminToken,
				);
				if (!authorized) {
					return Response.json({ error: "Unauthorized" }, { status: 401 });
				}

				if (url.searchParams.get("testNotify") === "true") {
					const sampleChanges: PriceChange[] = [
						{
							sku: "09-0020",
							name: "HSF-325, Bench Top Shrink Fit Machine",
							url: "https://www.haastooling.com/p/09-0020",
							category: "Shrink Fit Machines",
							topCategory: "Mill Toolholding",
							breadcrumbs: ["Mill Toolholding", "Shrink Fit Toolholders", "Shrink Fit Machines"],
							oldPrice: "8999.95",
							newPrice: "5499.97",
							regularPrice: "8999.95",
							delta: -3499.98,
							deltaPercent: -38.9,
							direction: "drop",
							kind: "new_sale",
							currency: "USD",
							watched: true,
							detectedAt: new Date().toISOString(),
						},
					];
					const channels = await dispatchPriceChangeNotifications(env, sampleChanges, {
						timeZone: env.TIMEZONE,
						isTest: true,
					});
					return Response.json({ ok: true, testNotification: true, channels });
				}

				if (url.searchParams.get("seed") === "true") {
					const payload = (await request.json()) as {
						snapshot?: Record<string, PriceSnapshotEntry>;
					};
					if (!payload.snapshot || typeof payload.snapshot !== "object") {
						return Response.json(
							{ error: "Invalid seed payload: expected { snapshot: Record<string, [eff, reg, sale]> }" },
							{ status: 400 },
						);
					}
					const count = Object.keys(payload.snapshot).length;
					const timestamp = new Date().toISOString();
					const summary: PriceRunSummary = {
						timestamp,
						status: "initialized",
						scannedSkus: count,
						changeCount: 0,
						matchedAlertCount: 0,
						dropsCount: 0,
						increasesCount: 0,
						notifiedChannels: [],
					};
					await Promise.all([
						savePriceSnapshot(env, payload.snapshot),
						env.CATALOG_KV.put(KV_LAST_PRICE_RUN, JSON.stringify(summary)),
					]);
					return Response.json({ ok: true, ...summary });
				}

				const reset = url.searchParams.get("reset") === "true";
				const pages = Number.parseInt(url.searchParams.get("pages") ?? "10", 10);
				const summary = await runPriceSweepStep(env, {
					reset,
					pagesPerStep: Number.isNaN(pages) ? 10 : pages,
				});
				return Response.json(summary);
			}

			if (request.method === "GET" && url.pathname === "/api/jobs") {
				const [lastRun, jobs] = await Promise.all([getLastRun(env), getJobHistory(env)]);
				return Response.json({
					lastRun,
					count: jobs.length,
					jobs,
				});
			}

			if (request.method === "GET" && url.pathname.startsWith("/api/jobs/")) {
				const jobId = decodeURIComponent(url.pathname.slice("/api/jobs/".length));
				const jobs = await getJobHistory(env);
				const job = jobs.find((item) => item.id === jobId);
				if (!job) {
					return Response.json({ error: "Job not found" }, { status: 404 });
				}
				return Response.json({ job });
			}

			if (request.method === "GET" && url.pathname === "/api/skus") {
				const topCategory = url.searchParams.get("topCategory") ?? "";
				const category = url.searchParams.get("category") ?? "";
				const prefix = url.searchParams.get("prefix") ?? "";
				const query = url.searchParams.get("q") ?? "";
				const page = Number.parseInt(url.searchParams.get("page") ?? "1", 10);
				const limit = Number.parseInt(url.searchParams.get("limit") ?? "100", 10);
				const sortParam = url.searchParams.get("sort") as CatalogSort | null;
				const allowedSorts = new Set<CatalogSort>([
					"asc",
					"desc",
					"new_first",
					"price_asc",
					"price_desc",
					"savings_desc",
				]);
				const sort: CatalogSort =
					sortParam && allowedSorts.has(sortParam) ? sortParam : "asc";

				const allowedStatuses = new Set<CatalogStatusFilter>([
					"in_stock",
					"backorder",
					"discontinued",
					"on_sale",
				]);
				const statuses = url.searchParams
					.getAll("status")
					.flatMap((v) => v.split(","))
					.map((v) => v.trim().toLowerCase() as CatalogStatusFilter)
					.filter((v) => allowedStatuses.has(v));

				const result = await queryTrackedSkus(env, {
					topCategory,
					category,
					prefix,
					query,
					statuses,
					page: Number.isNaN(page) ? 1 : page,
					limit: Number.isNaN(limit) ? 100 : limit,
					sort,
				});
				return Response.json(result);
			}

			if (request.method === "POST" && url.pathname === "/api/catalog/stock-sync") {
				const adminToken = getOptionalVar(env, "ADMIN_TOKEN");
				if (!adminToken) {
					return Response.json(
						{ error: "ADMIN_TOKEN secret is not configured on this Worker." },
						{ status: 503 },
					);
				}

				const authorized = await verifyBearerToken(
					request.headers.get("Authorization"),
					adminToken,
				);
				if (!authorized) {
					return Response.json({ error: "Unauthorized" }, { status: 401 });
				}

				const payload = (await request.json()) as {
					updatedAt?: unknown;
					stocks?: Record<string, CompactStockPatch>;
				};
				if (!payload.stocks || typeof payload.stocks !== "object" || Array.isArray(payload.stocks)) {
					return Response.json(
						{ error: "Invalid stock-sync payload: expected { stocks: Record<string, CompactStockPatch> }" },
						{ status: 400 },
					);
				}

				const updatedAt =
					typeof payload.updatedAt === "string" && payload.updatedAt.trim()
						? payload.updatedAt
						: new Date().toISOString();
				const summary = await patchCatalogStock(env, payload.stocks, updatedAt);
				if (!summary) {
					return Response.json(
						{ error: "Catalog index not yet initialized; run full /api/catalog/sync first." },
						{ status: 404 },
					);
				}

				console.log(
					JSON.stringify({
						message: "catalog stock synced",
						updatedCount: summary.updatedCount,
						totalItems: summary.totalItems,
						updatedAt,
					}),
				);

				return Response.json({ ok: true, updatedAt, ...summary });
			}

			if (request.method === "POST" && url.pathname === "/api/catalog/sync") {
				const adminToken = getOptionalVar(env, "ADMIN_TOKEN");
				if (!adminToken) {
					return Response.json(
						{ error: "ADMIN_TOKEN secret is not configured on this Worker." },
						{ status: 503 },
					);
				}

				const authorized = await verifyBearerToken(
					request.headers.get("Authorization"),
					adminToken,
				);
				if (!authorized) {
					return Response.json({ error: "Unauthorized" }, { status: 401 });
				}

				const payload = (await request.json()) as Partial<CatalogIndex>;
				if (!Array.isArray(payload.categories) || !Array.isArray(payload.items)) {
					return Response.json(
						{ error: "Invalid CatalogIndex payload: expected categories[] and items[]" },
						{ status: 400 },
					);
				}

				const normalized: CatalogIndex = {
					updatedAt:
						typeof payload.updatedAt === "string" && payload.updatedAt.trim()
							? payload.updatedAt
							: new Date().toISOString(),
					categories: payload.categories,
					items: payload.items,
				};
				await saveCatalogIndex(env, normalized);

				console.log(
					JSON.stringify({
						message: "catalog index synced",
						categories: normalized.categories.length,
						items: normalized.items.length,
						updatedAt: normalized.updatedAt,
					}),
				);

				return Response.json({
					ok: true,
					updatedAt: normalized.updatedAt,
					categories: normalized.categories.length,
					items: normalized.items.length,
				});
			}

			if (request.method === "GET" && url.pathname === "/api/stock") {
				const skusParam = url.searchParams.get("skus") ?? "";
				const skus = skusParam
					.split(",")
					.map((s) => s.trim())
					.filter(Boolean);
				const stocks = await lookupTrackedStockBatch(env, skus, ctx);
				return Response.json(
					{ stocks },
					{ headers: { "Cache-Control": "public, max-age=300" } },
				);
			}

			if (request.method === "GET" && url.pathname.startsWith("/api/sku/")) {
				const sku = decodeURIComponent(url.pathname.slice("/api/sku/".length));
				const product = await lookupTrackedSku(env, sku);
				if (!product) {
					return Response.json({ error: "Tracked SKU not found" }, { status: 404 });
				}
				return Response.json(
					{ product },
					{ headers: { "Cache-Control": "public, max-age=3600" } },
				);
			}

			if (request.method === "GET" && url.pathname === "/feed.xml") {
				const recentFinds = await getRecentFinds(env);
				const xml = renderAtomFeed(url.origin, recentFinds);
				return new Response(xml, {
					headers: { "Content-Type": "application/atom+xml; charset=utf-8" },
				});
			}

			if (request.method === "POST" && url.pathname === "/api/check") {
				const adminToken = getOptionalVar(env, "ADMIN_TOKEN");
				if (!adminToken) {
					return Response.json(
						{ error: "ADMIN_TOKEN secret is not configured on this Worker." },
						{ status: 503 },
					);
				}

				const authorized = await verifyBearerToken(
					request.headers.get("Authorization"),
					adminToken,
				);
				if (!authorized) {
					return Response.json({ error: "Unauthorized" }, { status: 401 });
				}

				if (url.searchParams.get("testNotify") === "true") {
					const sampleProduct: ProductInfo = {
						sku: "09-1268",
						url: "https://www.haastooling.com/p/09-1268",
						name: "EDM-2000H, Portable EDM Tap Remover",
						category: "Portable EDM",
						breadcrumbs: ["Shop Support", "Shop Support Machines", "Portable EDM"],
						price: "1495.00",
						currency: "USD",
						availability: "In Stock",
						description: "Test notification from Haas Tooling Monitor.",
						image: null,
						source: "product",
						discoveredAt: new Date().toISOString(),
					};
					const results = await dispatchNotifications(env, [sampleProduct], {
						timeZone: env.TIMEZONE,
						isTest: true,
					});
					return Response.json({ ok: true, testNotification: true, channels: results });
				}

				const dryRun = url.searchParams.get("dryRun") === "true";
				const summary = await runMonitorCheck(env, { dryRun, trigger: "manual" });
				return Response.json(summary);
			}

			return Response.json({ error: "Not found" }, { status: 404 });
		} catch (error) {
			console.error(
				JSON.stringify({
					message: "unhandled fetch error",
					error: error instanceof Error ? error.message : String(error),
				}),
			);
			return Response.json({ error: "Internal server error" }, { status: 500 });
		}
	},

	async scheduled(
		controller: ScheduledController,
		env: Env,
		ctx: ExecutionContext,
	): Promise<void> {
		const scheduledDate = new Date(controller.scheduledTime);

		// Chunked daily price sweep trigger (runs at 7:05–7:55 AM local time, finishing before 8 AM)
		if (controller.cron.startsWith("5,")) {
			const targetHour = Number.parseInt(env.PRICE_SCAN_HOUR, 10);
			const localHour = getLocalHour(scheduledDate, env.TIMEZONE);
			if (!Number.isNaN(targetHour) && localHour !== targetHour) {
				console.log(
					JSON.stringify({
						message: "skipping price sweep tick outside configured local hour",
						scheduledTime: scheduledDate.toISOString(),
						localHour,
						targetHour,
						timeZone: env.TIMEZONE,
					}),
				);
				return;
			}
			ctx.waitUntil(runPriceSweepStep(env, { now: scheduledDate }));
			return;
		}

		if (!shouldRunAtLocalHour(scheduledDate, env.TIMEZONE, env.CHECK_HOURS)) {
			console.log(
				JSON.stringify({
					message: "skipping cron tick outside configured local hours",
					scheduledTime: scheduledDate.toISOString(),
					timeZone: env.TIMEZONE,
					checkHours: env.CHECK_HOURS,
				}),
			);
			return;
		}

		ctx.waitUntil(runMonitorCheck(env, { now: scheduledDate, trigger: "cron" }));
	},
} satisfies ExportedHandler<Env>;
