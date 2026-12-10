import {
	fetchLiveStockForSku,
	fetchProductDetails,
	fetchServicePartEntries,
	fetchSitemapEntries,
	type SitemapEntry,
} from "./haas.ts";
import { dispatchNotifications } from "./notify.ts";
import { getPriceSnapshot } from "./prices.ts";
import type {
	CatalogCategoryDef,
	CatalogIndex,
	CatalogSkuItem,
	CatalogSkusPage,
	CatalogSort,
	CategoryCount,
	CheckOptions,
	CompactCatalogRecord,
	PriceSnapshotEntry,
	PricingBreakdown,
	ProductInfo,
	RunSummary,
	SkuPrefixCount,
	StockInfo,
	TopCategoryCount,
	TrackedJob,
} from "./types.ts";

export const KV_SEEN_SKUS = "seen_skus_v1";
export const KV_RECENT_FINDS = "recent_finds_v1";
export const KV_LAST_RUN = "last_run_v1";
export const KV_JOB_HISTORY = "job_history_v1";
export const KV_CATALOG_INDEX = "catalog_index_v1";

const MAX_ENRICH_PER_RUN = 25;
const ENRICH_CONCURRENCY = 5;
const MAX_RECENT_FINDS = 300;
const MAX_JOB_HISTORY = 200;

export function makeJobId(timestamp: string): string {
	return `job-${timestamp.replace(/[:.]/g, "-")}`;
}

export async function runMonitorCheck(env: Env, options: CheckOptions = {}): Promise<RunSummary> {
	const startedAtMs = Date.now();
	const now = options.now ?? new Date();
	const timestamp = now.toISOString();
	const jobId = makeJobId(timestamp);
	const trigger = options.trigger ?? "manual";
	const fetcher = options.fetcher ?? fetch;
	const dryRun = options.dryRun ?? false;

	try {
		const sitemapEntries = await loadAllSitemaps(env, fetcher);
		const allSkus = sitemapEntries.map((e) => e.sku);

		const storedRaw = await env.CATALOG_KV.get(KV_SEEN_SKUS);
		if (storedRaw === null) {
			const summary: RunSummary = {
				id: jobId,
				timestamp,
				trigger,
				status: "initialized",
				totalSkus: allSkus.length,
				newCount: 0,
				matchedCount: 0,
				durationMs: Date.now() - startedAtMs,
				notifiedChannels: [],
				dryRun,
			};

			if (!dryRun) {
				await Promise.all([
					env.CATALOG_KV.put(KV_SEEN_SKUS, serializeSkus(allSkus)),
					env.CATALOG_KV.put(KV_LAST_RUN, JSON.stringify(summary)),
				]);
			}

			console.log(
				JSON.stringify({
					message: "haas monitor baseline initialized",
					totalSkus: allSkus.length,
					trigger,
					dryRun,
				}),
			);
			return summary;
		}

		const seenSet = parseSkus(storedRaw);
		const newEntries = sitemapEntries.filter((entry) => !seenSet.has(entry.sku));

		if (newEntries.length === 0) {
			const summary: RunSummary = {
				id: jobId,
				timestamp,
				trigger,
				status: "no_changes",
				totalSkus: allSkus.length,
				newCount: 0,
				matchedCount: 0,
				durationMs: Date.now() - startedAtMs,
				notifiedChannels: [],
				dryRun,
			};

			if (!dryRun) {
				await env.CATALOG_KV.put(KV_LAST_RUN, JSON.stringify(summary));
			}

			console.log(
				JSON.stringify({
					message: "haas monitor check complete: no new products",
					totalSkus: allSkus.length,
					trigger,
					dryRun,
				}),
			);
			return summary;
		}

		const enrichedProducts = await enrichNewEntries(newEntries, timestamp, fetcher);
		const matchedProducts = applyCategoryFilter(enrichedProducts, env.CATEGORY_FILTER);

		const notifiedChannels =
			!dryRun && matchedProducts.length > 0
				? await dispatchNotifications(env, matchedProducts, {
						timeZone: env.TIMEZONE,
						fetcher,
					})
				: [];

		const durationMs = Date.now() - startedAtMs;
		const summary: RunSummary = {
			id: jobId,
			timestamp,
			trigger,
			status: "new_products",
			totalSkus: allSkus.length,
			newCount: newEntries.length,
			matchedCount: matchedProducts.length,
			durationMs,
			notifiedChannels,
			dryRun,
		};

		if (!dryRun) {
			for (const entry of newEntries) {
				seenSet.add(entry.sku);
			}
			const [existingRecent, existingJobs] = await Promise.all([
				getRecentFinds(env),
				getJobHistory(env),
			]);
			const updatedRecent = [...matchedProducts, ...existingRecent].slice(0, MAX_RECENT_FINDS);

			const newJob: TrackedJob = {
				id: jobId,
				timestamp,
				trigger,
				status: "new_products",
				totalSkus: allSkus.length,
				newCount: newEntries.length,
				matchedCount: matchedProducts.length,
				durationMs,
				notifiedChannels,
				products: matchedProducts,
			};
			const updatedJobs = prependTrackedJob(existingJobs, newJob);

			await Promise.all([
				env.CATALOG_KV.put(KV_SEEN_SKUS, serializeSkus(Array.from(seenSet))),
				env.CATALOG_KV.put(KV_RECENT_FINDS, JSON.stringify(updatedRecent)),
				env.CATALOG_KV.put(KV_JOB_HISTORY, JSON.stringify(updatedJobs)),
				env.CATALOG_KV.put(KV_LAST_RUN, JSON.stringify(summary)),
				mergeProductsIntoCatalogIndex(env, enrichedProducts, timestamp),
			]);
		}

		console.log(
			JSON.stringify({
				message: "haas monitor detected new products",
				jobId,
				trigger,
				totalSkus: allSkus.length,
				newCount: newEntries.length,
				matchedCount: matchedProducts.length,
				notifiedChannels,
				dryRun,
			}),
		);

		return summary;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const durationMs = Date.now() - startedAtMs;
		const summary: RunSummary = {
			id: jobId,
			timestamp,
			trigger,
			status: "error",
			totalSkus: 0,
			newCount: 0,
			matchedCount: 0,
			durationMs,
			notifiedChannels: [],
			error: message,
			dryRun,
		};

		console.error(
			JSON.stringify({
				message: "haas monitor check failed",
				jobId,
				trigger,
				error: message,
			}),
		);

		if (!dryRun) {
			const existingJobs = await getJobHistory(env);
			const errorJob: TrackedJob = {
				id: jobId,
				timestamp,
				trigger,
				status: "error",
				totalSkus: 0,
				newCount: 0,
				matchedCount: 0,
				durationMs,
				notifiedChannels: [],
				error: message,
				products: [],
			};
			const updatedJobs = prependTrackedJob(existingJobs, errorJob);
			await Promise.all([
				env.CATALOG_KV.put(KV_JOB_HISTORY, JSON.stringify(updatedJobs)),
				env.CATALOG_KV.put(KV_LAST_RUN, JSON.stringify(summary)),
			]);
		}

		return summary;
	}
}

function prependTrackedJob(existing: TrackedJob[], next: TrackedJob): TrackedJob[] {
	const deduped = existing.filter((j) => j.id !== next.id && j.timestamp !== next.timestamp);
	return [next, ...deduped].slice(0, MAX_JOB_HISTORY);
}

export async function getRecentFinds(env: Env): Promise<ProductInfo[]> {
	const raw = await env.CATALOG_KV.get(KV_RECENT_FINDS);
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw) as unknown;
		return Array.isArray(parsed) ? (parsed as ProductInfo[]) : [];
	} catch {
		return [];
	}
}

export async function getLastRun(env: Env): Promise<RunSummary | null> {
	const raw = await env.CATALOG_KV.get(KV_LAST_RUN);
	if (!raw) return null;
	try {
		return JSON.parse(raw) as RunSummary;
	} catch {
		return null;
	}
}

/**
 * Returns notable tracked jobs (new_products and error runs), newest first.
 * Automatically synthesizes legacy jobs from existing recent_finds_v1 / last_run_v1
 * so runs recorded before job_history_v1 existed are immediately browsable.
 */
export async function getJobHistory(env: Env): Promise<TrackedJob[]> {
	const [rawJobs, recentFinds, lastRun] = await Promise.all([
		env.CATALOG_KV.get(KV_JOB_HISTORY),
		getRecentFinds(env),
		getLastRun(env),
	]);

	let storedJobs: TrackedJob[] = [];
	if (rawJobs) {
		try {
			const parsed = JSON.parse(rawJobs) as unknown;
			if (Array.isArray(parsed)) {
				storedJobs = parsed as TrackedJob[];
			}
		} catch {
			storedJobs = [];
		}
	}

	const knownTimestamps = new Set(storedJobs.map((j) => j.timestamp));
	const synthesized: TrackedJob[] = [];

	// Group any legacy recent_finds not yet represented in storedJobs by discoveredAt
	const groupedByTimestamp = new Map<string, ProductInfo[]>();
	for (const product of recentFinds) {
		if (!product.discoveredAt || knownTimestamps.has(product.discoveredAt)) continue;
		const bucket = groupedByTimestamp.get(product.discoveredAt);
		if (bucket) {
			bucket.push(product);
		} else {
			groupedByTimestamp.set(product.discoveredAt, [product]);
		}
	}

	for (const [ts, products] of groupedByTimestamp.entries()) {
		const matchesLastRun = lastRun && lastRun.timestamp === ts;
		synthesized.push({
			id: matchesLastRun && lastRun.id ? lastRun.id : makeJobId(ts),
			timestamp: ts,
			trigger: matchesLastRun && lastRun.trigger ? lastRun.trigger : "cron",
			status: "new_products",
			totalSkus: matchesLastRun ? lastRun.totalSkus : 0,
			newCount: matchesLastRun ? lastRun.newCount : products.length,
			matchedCount: matchesLastRun ? lastRun.matchedCount : products.length,
			durationMs: matchesLastRun ? lastRun.durationMs : undefined,
			notifiedChannels: matchesLastRun ? lastRun.notifiedChannels : [],
			products,
		});
		knownTimestamps.add(ts);
	}

	// If lastRun itself was a legacy error not yet in storedJobs, include it too
	if (lastRun && lastRun.status === "error" && !knownTimestamps.has(lastRun.timestamp)) {
		synthesized.push({
			id: lastRun.id ?? makeJobId(lastRun.timestamp),
			timestamp: lastRun.timestamp,
			trigger: lastRun.trigger ?? "cron",
			status: "error",
			totalSkus: lastRun.totalSkus,
			newCount: 0,
			matchedCount: 0,
			durationMs: lastRun.durationMs,
			notifiedChannels: lastRun.notifiedChannels,
			error: lastRun.error,
			products: [],
		});
	}

	return [...storedJobs, ...synthesized]
		.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
		.slice(0, MAX_JOB_HISTORY);
}

async function loadAllSitemaps(env: Env, fetcher: typeof fetch): Promise<SitemapEntry[]> {
	const bySku = new Map<string, SitemapEntry>();

	const products = await fetchSitemapEntries(env.SITEMAP_URL, "product", fetcher);
	for (const entry of products) {
		bySku.set(entry.sku, entry);
	}

	if (env.INCLUDE_SERVICE_PARTS.trim().toLowerCase() === "true") {
		const serviceUrl = env.SERVICE_PARTS_SITEMAP_URL.trim();
		const serviceParts = serviceUrl.includes("searchProducts")
			? await fetchServicePartEntries(serviceUrl, fetcher)
			: await fetchSitemapEntries(serviceUrl, "service-part", fetcher);
		for (const entry of serviceParts) {
			// Tag matching SKUs as service-part even if they also appear in product-sitemap-en.xml
			bySku.set(entry.sku, entry);
		}
	}

	return Array.from(bySku.values());
}

async function enrichNewEntries(
	entries: SitemapEntry[],
	discoveredAt: string,
	fetcher: typeof fetch,
): Promise<ProductInfo[]> {
	const toEnrich = entries.slice(0, MAX_ENRICH_PER_RUN);
	const overflow = entries.slice(MAX_ENRICH_PER_RUN);
	const results: ProductInfo[] = [];

	for (let i = 0; i < toEnrich.length; i += ENRICH_CONCURRENCY) {
		const batch = toEnrich.slice(i, i + ENRICH_CONCURRENCY);
		const batchResults = await Promise.all(
			batch.map((entry) => fetchProductDetails(entry, discoveredAt, fetcher)),
		);
		results.push(...batchResults);
	}

	for (const entry of overflow) {
		results.push({
			sku: entry.sku,
			url: entry.url,
			name: `Haas Tooling ${entry.sku}`,
			category: entry.source === "service-part" ? "Service Parts" : "Haas Tooling",
			breadcrumbs: [],
			price: null,
			currency: null,
			availability: null,
			description: null,
			image: null,
			source: entry.source,
			discoveredAt,
		});
	}

	return results;
}

export function applyCategoryFilter(products: ProductInfo[], filterCsv: string): ProductInfo[] {
	const terms = filterCsv
		.split(",")
		.map((t) => t.trim().toLowerCase())
		.filter(Boolean);

	if (terms.length === 0) {
		return products;
	}

	return products.filter((p) => {
		const haystack = [p.name, p.category, ...p.breadcrumbs, p.description ?? "", p.sku]
			.join(" ")
			.toLowerCase();
		return terms.some((term) => haystack.includes(term));
	});
}

export function serializeSkus(skus: string[]): string {
	return skus.join("\n");
}

export function parseSkus(raw: string): Set<string> {
	const set = new Set<string>();
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (trimmed) set.add(trimmed);
	}
	return set;
}

export function getSkuPrefix(sku: string): string {
	const dashIdx = sku.indexOf("-");
	return dashIdx > 0 ? sku.slice(0, dashIdx) : sku;
}

export function buildProductUrl(sku: string): string {
	return `https://www.haastooling.com/p/${encodeURIComponent(sku)}`;
}

export async function getTrackedSkus(env: Env): Promise<string[]> {
	const raw = await env.CATALOG_KV.get(KV_SEEN_SKUS);
	if (!raw) return [];
	return Array.from(parseSkus(raw));
}

export async function getCatalogIndex(env: Env): Promise<CatalogIndex | null> {
	const raw = await env.CATALOG_KV.get(KV_CATALOG_INDEX);
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			Array.isArray((parsed as CatalogIndex).categories) &&
			Array.isArray((parsed as CatalogIndex).items)
		) {
			return parsed as CatalogIndex;
		}
		return null;
	} catch {
		return null;
	}
}

export async function saveCatalogIndex(env: Env, index: CatalogIndex): Promise<void> {
	await env.CATALOG_KV.put(KV_CATALOG_INDEX, JSON.stringify(index));
}

export async function mergeProductsIntoCatalogIndex(
	env: Env,
	products: ProductInfo[],
	updatedAt: string,
): Promise<void> {
	if (products.length === 0) return;
	const existing = await getCatalogIndex(env);
	if (!existing) return;

	const categories: CatalogCategoryDef[] = [...existing.categories];
	const catKeyToIdx = new Map<string, number>();
	categories.forEach((cat, idx) => {
		catKeyToIdx.set(cat.trail.join(" > "), idx);
	});

	const itemsBySku = new Map<string, CompactCatalogRecord>();
	for (const rec of existing.items) {
		itemsBySku.set(rec.s, rec);
	}

	for (const p of products) {
		const trail = p.breadcrumbs.length > 0 ? p.breadcrumbs : [p.category || "Haas Tooling"];
		const key = trail.join(" > ");
		let ci = catKeyToIdx.get(key);
		if (ci === undefined) {
			ci = categories.length;
			categories.push({
				name: p.category || trail[trail.length - 1] || "Haas Tooling",
				topCategory: trail[0] || p.category || "Haas Tooling",
				trail,
			});
			catKeyToIdx.set(key, ci);
		}
		itemsBySku.set(p.sku, {
			s: p.sku,
			n: p.name,
			ci,
			p: p.price,
			u: p.currency,
			a: p.availability,
		});
	}

	await saveCatalogIndex(env, {
		updatedAt,
		categories,
		items: Array.from(itemsBySku.values()),
	});
}

export interface QuerySkusOptions {
	topCategory?: string;
	category?: string;
	prefix?: string;
	query?: string;
	page?: number;
	limit?: number;
	sort?: CatalogSort;
}

export function isWinnersCircleEligible(sku: string, topCategory: string, source?: string): boolean {
	if (source === "service-part") return false;
	if (topCategory.toLowerCase() === "service parts") return false;
	if (topCategory.toLowerCase() === "winner's circle") return false;
	const upper = sku.toUpperCase();
	if (upper.startsWith("93-") || upper.startsWith("WC-") || upper === "WINNERS_CIRCLE") {
		return false;
	}
	return true;
}

export function computePricingBreakdown(
	sku: string,
	topCategory: string,
	fallbackPrice: string | null,
	snapshotEntry: PriceSnapshotEntry | null | undefined,
	winnersCircleDiscountPct: number,
	source?: string,
): PricingBreakdown {
	let origNum: number | null = null;
	let saleNum: number | null = null;

	if (snapshotEntry) {
		const [eff, reg, onSale] = snapshotEntry;
		if (reg > 0) {
			origNum = reg;
			if (onSale === 1 && eff > 0 && eff < reg) {
				saleNum = eff;
			}
		} else if (eff > 0) {
			origNum = eff;
		}
	} else if (fallbackPrice) {
		const parsed = Number.parseFloat(fallbackPrice);
		if (!Number.isNaN(parsed) && parsed > 0) {
			origNum = parsed;
		}
	}

	if (origNum === null) {
		return {
			originalPrice: null,
			salePrice: null,
			saleSavingsPct: null,
			winnersCirclePrice: null,
			winnersCircleSavingsPct: null,
		};
	}

	const saleSavingsPct =
		saleNum !== null && origNum > 0
			? Math.round(((origNum - saleNum) / origNum) * 1000) / 10
			: null;

	const activePrice = saleNum ?? origNum;
	const wcPct = Math.max(0, Math.min(90, winnersCircleDiscountPct));
	const eligible = wcPct > 0 && isWinnersCircleEligible(sku, topCategory, source);
	const wcNum = eligible ? Math.round(activePrice * (1 - wcPct / 100) * 100) / 100 : null;
	const winnersCircleSavingsPct =
		wcNum !== null && origNum > 0
			? Math.round(((origNum - wcNum) / origNum) * 1000) / 10
			: null;

	return {
		originalPrice: origNum.toFixed(2),
		salePrice: saleNum !== null ? saleNum.toFixed(2) : null,
		saleSavingsPct,
		winnersCirclePrice: wcNum !== null ? wcNum.toFixed(2) : null,
		winnersCircleSavingsPct,
	};
}

export function parseWinnersCircleDiscountPct(raw: string | undefined): number {
	const parsed = Number.parseFloat(raw ?? "10");
	return Number.isNaN(parsed) ? 10 : parsed;
}

export async function queryTrackedSkus(
	env: Env,
	options: QuerySkusOptions = {},
): Promise<CatalogSkusPage> {
	const [allSkus, recentFinds, catalogIndex, priceSnapshot] = await Promise.all([
		getTrackedSkus(env),
		getRecentFinds(env),
		getCatalogIndex(env),
		getPriceSnapshot(env),
	]);
	const wcDiscountPct = parseWinnersCircleDiscountPct(env.WINNERS_CIRCLE_DISCOUNT_PCT);

	const recentBySku = new Map<string, ProductInfo>();
	for (const prod of recentFinds) {
		if (!recentBySku.has(prod.sku)) {
			recentBySku.set(prod.sku, prod);
		}
	}

	const indexBySku = new Map<string, CompactCatalogRecord>();
	const indexCategories = catalogIndex?.categories ?? [];
	if (catalogIndex) {
		for (const rec of catalogIndex.items) {
			indexBySku.set(rec.s, rec);
		}
	}

	const topCategoryCounts = new Map<string, number>();
	const prefixCounts = new Map<string, number>();
	let populatedCount = 0;

	const hydrated: CatalogSkuItem[] = allSkus.map((sku) => {
		const prefix = getSkuPrefix(sku);
		prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1);

		const recent = recentBySku.get(sku) ?? null;
		const indexed = indexBySku.get(sku) ?? null;
		const snapshotEntry = priceSnapshot?.[sku] ?? null;
		const catDef =
			indexed && indexed.ci >= 0 && indexed.ci < indexCategories.length
				? indexCategories[indexed.ci]
				: null;

		let name = `Haas Tooling ${sku}`;
		let category = "Uncategorized";
		let topCategory = "Uncategorized";
		let breadcrumbs: string[] = [];
		let fallbackPrice: string | null = null;
		let currency: string | null = null;
		let availability: string | null = null;

		if (recent) {
			populatedCount += 1;
			name = recent.name;
			breadcrumbs =
				recent.breadcrumbs.length > 0
					? recent.breadcrumbs
					: catDef?.trail ?? (recent.category ? [recent.category] : []);
			category = recent.category || catDef?.name || "Haas Tooling";
			topCategory = breadcrumbs[0] || catDef?.topCategory || category;
			fallbackPrice = recent.price ?? indexed?.p ?? null;
			currency = recent.currency ?? indexed?.u ?? null;
			availability = recent.availability ?? indexed?.a ?? null;
		} else if (indexed) {
			populatedCount += 1;
			name = indexed.n;
			breadcrumbs = catDef ? catDef.trail : [];
			category = catDef ? catDef.name : "Haas Tooling";
			topCategory = catDef ? catDef.topCategory : category;
			fallbackPrice = indexed.p;
			currency = indexed.u;
			availability = indexed.a;
		}

		const pricing = computePricingBreakdown(
			sku,
			topCategory,
			fallbackPrice,
			snapshotEntry,
			wcDiscountPct,
			recent?.source,
		);
		const activePrice = pricing.salePrice ?? pricing.originalPrice;
		const onSale =
			pricing.salePrice !== null ||
			(snapshotEntry !== null && snapshotEntry[2] === 1) ||
			(availability !== null && availability.toLowerCase().includes("sale"));

		topCategoryCounts.set(topCategory, (topCategoryCounts.get(topCategory) ?? 0) + 1);

		return {
			sku,
			prefix,
			url: recent?.url ?? buildProductUrl(sku),
			isNew: recent !== null,
			name,
			category,
			topCategory,
			breadcrumbs,
			price: activePrice,
			originalPrice: pricing.originalPrice,
			salePrice: pricing.salePrice,
			saleSavingsPct: pricing.saleSavingsPct,
			winnersCirclePrice: pricing.winnersCirclePrice,
			winnersCircleSavingsPct: pricing.winnersCircleSavingsPct,
			onSale,
			currency,
			availability,
			stockQty: recent?.stockQty ?? null,
			stockStatus: recent?.stockStatus ?? null,
			isStockRounded: recent?.isStockRounded,
			backorderDate: recent?.backorderDate ?? null,
			product: recent,
		};
	});

	const topCategoryFilter = (options.topCategory ?? "").trim();
	const topCategoryLower = topCategoryFilter.toLowerCase();
	const categoryFilter = (options.category ?? "").trim();
	const categoryLower = categoryFilter.toLowerCase();
	const prefixFilter = (options.prefix ?? "").trim();
	const prefixLower = prefixFilter.toLowerCase();
	const query = (options.query ?? "").trim();
	const queryLower = query.toLowerCase();

	const validSorts = new Set<CatalogSort>([
		"asc",
		"desc",
		"new_first",
		"price_asc",
		"price_desc",
		"savings_desc",
	]);
	const sort: CatalogSort = options.sort && validSorts.has(options.sort) ? options.sort : "asc";

	// Build subcategory list scoped to selected topCategory (if any)
	const subCategoryCounts = new Map<string, CategoryCount>();
	for (const item of hydrated) {
		if (topCategoryLower && item.topCategory.toLowerCase() !== topCategoryLower) {
			continue;
		}
		const key = `${item.topCategory}::${item.category}`;
		const existing = subCategoryCounts.get(key);
		if (existing) {
			existing.count += 1;
		} else {
			subCategoryCounts.set(key, {
				name: item.category,
				topCategory: item.topCategory,
				count: 1,
			});
		}
	}

	const topCategories: TopCategoryCount[] = Array.from(topCategoryCounts.entries())
		.map(([name, count]) => ({ name, count }))
		.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

	const categories: CategoryCount[] = Array.from(subCategoryCounts.values()).sort((a, b) =>
		a.name.localeCompare(b.name),
	);

	const prefixes: SkuPrefixCount[] = Array.from(prefixCounts.entries())
		.map(([prefix, count]) => ({ prefix, count }))
		.sort((a, b) => a.prefix.localeCompare(b.prefix, "en", { numeric: true }));

	const filtered = hydrated.filter((item) => {
		if (topCategoryLower && item.topCategory.toLowerCase() !== topCategoryLower) {
			return false;
		}
		if (categoryLower && item.category.toLowerCase() !== categoryLower) {
			return false;
		}
		if (prefixLower && item.prefix.toLowerCase() !== prefixLower) {
			return false;
		}
		if (!queryLower) return true;
		const hay = [
			item.sku,
			item.name,
			item.category,
			item.topCategory,
			...item.breadcrumbs,
			item.availability ?? "",
		]
			.join(" ")
			.toLowerCase();
		return hay.includes(queryLower);
	});

	const parsePriceNum = (p: string | null): number => {
		if (!p) return Number.NaN;
		return Number.parseFloat(p);
	};

	filtered.sort((a, b) => {
		if (sort === "new_first") {
			if (a.isNew !== b.isNew) return a.isNew ? -1 : 1;
		} else if (sort === "savings_desc") {
			const sa = a.saleSavingsPct ?? -1;
			const sb = b.saleSavingsPct ?? -1;
			if (sa !== sb) return sb - sa;
			const wa = a.winnersCircleSavingsPct ?? -1;
			const wb = b.winnersCircleSavingsPct ?? -1;
			if (wa !== wb) return wb - wa;
		} else if (sort === "price_asc" || sort === "price_desc") {
			const pa = parsePriceNum(a.price);
			const pb = parsePriceNum(b.price);
			const aMissing = Number.isNaN(pa);
			const bMissing = Number.isNaN(pb);
			if (aMissing !== bMissing) return aMissing ? 1 : -1;
			if (!aMissing && !bMissing && pa !== pb) {
				return sort === "price_asc" ? pa - pb : pb - pa;
			}
		}
		const cmp = a.sku.localeCompare(b.sku, "en", { numeric: true });
		return sort === "desc" ? -cmp : cmp;
	});

	const limit = Math.min(250, Math.max(10, Number.isFinite(options.limit) ? Number(options.limit) : 100));
	const totalPages = Math.max(1, Math.ceil(filtered.length / limit));
	const page = Math.min(totalPages, Math.max(1, Number.isFinite(options.page) ? Number(options.page) : 1));
	const start = (page - 1) * limit;

	return {
		total: allSkus.length,
		populatedCount,
		catalogUpdatedAt: catalogIndex?.updatedAt ?? null,
		filteredTotal: filtered.length,
		page,
		limit,
		totalPages,
		topCategory: topCategoryFilter,
		category: categoryFilter,
		prefix: prefixFilter,
		query,
		sort,
		topCategories,
		categories,
		prefixes,
		items: filtered.slice(start, start + limit),
	};
}

const VALID_SKU_REGEX = /^[A-Za-z0-9._-]{1,64}$/;

export async function lookupTrackedSku(
	env: Env,
	rawSku: string,
	fetcher: typeof fetch = fetch,
): Promise<ProductInfo | null> {
	const sku = rawSku.trim();
	if (!VALID_SKU_REGEX.test(sku)) {
		return null;
	}

	const [recentFinds, rawSeen] = await Promise.all([
		getRecentFinds(env),
		env.CATALOG_KV.get(KV_SEEN_SKUS),
	]);

	const cached = recentFinds.find((p) => p.sku === sku);
	if (cached) {
		return cached;
	}

	if (!rawSeen) return null;
	const seenSet = parseSkus(rawSeen);
	if (!seenSet.has(sku)) {
		return null;
	}

	return fetchProductDetails(
		{
			sku,
			url: buildProductUrl(sku),
			source: "product",
		},
		new Date().toISOString(),
		fetcher,
	);
}

const MAX_STOCK_BATCH = 10;
const STOCK_CACHE_TTL_SECONDS = 1800;

/**
 * Fetches live stock quantities and backorder estimated dates for up to 10 tracked SKUs,
 * using Cloudflare's Edge Cache (`caches.default`) per SKU for 30 minutes.
 */
export async function lookupTrackedStockBatch(
	env: Env,
	rawSkus: string[],
	ctx?: ExecutionContext,
	fetcher: typeof fetch = fetch,
): Promise<Record<string, StockInfo>> {
	const cleaned = Array.from(
		new Set(
			rawSkus
				.map((s) => s.trim())
				.filter((s) => VALID_SKU_REGEX.test(s)),
		),
	).slice(0, MAX_STOCK_BATCH);

	if (cleaned.length === 0) return {};

	const rawSeen = await env.CATALOG_KV.get(KV_SEEN_SKUS);
	if (!rawSeen) return {};
	const seenSet = parseSkus(rawSeen);
	const allowed = cleaned.filter((sku) => seenSet.has(sku));
	if (allowed.length === 0) return {};

	const cache = typeof caches !== "undefined" ? caches.default : null;
	const result: Record<string, StockInfo> = {};
	const uncached: string[] = [];

	if (cache) {
		await Promise.all(
			allowed.map(async (sku) => {
				const cacheKey = new Request(
					`https://stock-cache.haas-monitor.internal/v1/sku/${encodeURIComponent(sku)}`,
				);
				try {
					const hit = await cache.match(cacheKey);
					if (hit) {
						result[sku] = (await hit.json()) as StockInfo;
						return;
					}
				} catch {
					// Fallback to live fetch
				}
				uncached.push(sku);
			}),
		);
	} else {
		uncached.push(...allowed);
	}

	if (uncached.length > 0) {
		const liveInfos = await Promise.all(
			uncached.map((sku) => fetchLiveStockForSku(sku, fetcher)),
		);
		for (const info of liveInfos) {
			result[info.sku] = info;
			if (cache && info.stockStatus !== null) {
				const cacheKey = new Request(
					`https://stock-cache.haas-monitor.internal/v1/sku/${encodeURIComponent(info.sku)}`,
				);
				const cacheResp = new Response(JSON.stringify(info), {
					headers: {
						"Content-Type": "application/json",
						"Cache-Control": `public, max-age=${STOCK_CACHE_TTL_SECONDS}`,
					},
				});
				const putPromise = cache.put(cacheKey, cacheResp).catch(() => undefined);
				if (ctx) {
					ctx.waitUntil(putPromise);
				} else {
					await putPromise;
				}
			}
		}
	}

	return result;
}
