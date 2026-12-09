import {
	getJobHistory,
	getLastRun,
	getRecentFinds,
	lookupTrackedSku,
	queryTrackedSkus,
	runMonitorCheck,
	saveCatalogIndex,
} from "./monitor.ts";
import { dispatchNotifications } from "./notify.ts";
import { shouldRunAtLocalHour } from "./schedule.ts";
import {
	getOptionalVar,
	type CatalogIndex,
	type CatalogSort,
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
	async fetch(request: Request, env: Env): Promise<Response> {
		try {
			const url = new URL(request.url);

			if (request.method === "GET" && url.pathname === "/") {
				const [lastRun, jobs, recentFinds] = await Promise.all([
					getLastRun(env),
					getJobHistory(env),
					getRecentFinds(env),
				]);
				const html = renderDashboardHtml(
					lastRun,
					jobs,
					recentFinds,
					env.TIMEZONE,
					env.CHECK_HOURS,
				);
				return new Response(html, {
					headers: { "Content-Type": "text/html; charset=utf-8" },
				});
			}

			if (request.method === "GET" && url.pathname === "/api/latest") {
				const [lastRun, allRecent] = await Promise.all([
					getLastRun(env),
					getRecentFinds(env),
				]);
				const sinceParam = url.searchParams.get("since");
				const sinceMs = sinceParam ? Date.parse(sinceParam) : Number.NaN;
				const recentFinds = Number.isNaN(sinceMs)
					? allRecent
					: allRecent.filter((item) => Date.parse(item.discoveredAt) > sinceMs);

				return Response.json({
					lastRun,
					count: recentFinds.length,
					recentFinds,
				});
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
				]);
				const sort: CatalogSort =
					sortParam && allowedSorts.has(sortParam) ? sortParam : "asc";

				const result = await queryTrackedSkus(env, {
					topCategory,
					category,
					prefix,
					query,
					page: Number.isNaN(page) ? 1 : page,
					limit: Number.isNaN(limit) ? 100 : limit,
					sort,
				});
				return Response.json(result);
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
