import { fetchProductDetails, fetchSitemapEntries, type SitemapEntry } from "./haas.ts";
import { dispatchNotifications } from "./notify.ts";
import type { CheckOptions, ProductInfo, RunSummary } from "./types.ts";

export const KV_SEEN_SKUS = "seen_skus_v1";
export const KV_RECENT_FINDS = "recent_finds_v1";
export const KV_LAST_RUN = "last_run_v1";

const MAX_ENRICH_PER_RUN = 25;
const ENRICH_CONCURRENCY = 5;
const MAX_RECENT_FINDS = 100;

export async function runMonitorCheck(env: Env, options: CheckOptions = {}): Promise<RunSummary> {
	const now = options.now ?? new Date();
	const timestamp = now.toISOString();
	const fetcher = options.fetcher ?? fetch;
	const dryRun = options.dryRun ?? false;

	try {
		const sitemapEntries = await loadAllSitemaps(env, fetcher);
		const allSkus = sitemapEntries.map((e) => e.sku);

		const storedRaw = await env.CATALOG_KV.get(KV_SEEN_SKUS);
		if (storedRaw === null) {
			const summary: RunSummary = {
				timestamp,
				status: "initialized",
				totalSkus: allSkus.length,
				newCount: 0,
				matchedCount: 0,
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
					dryRun,
				}),
			);
			return summary;
		}

		const seenSet = parseSkus(storedRaw);
		const newEntries = sitemapEntries.filter((entry) => !seenSet.has(entry.sku));

		if (newEntries.length === 0) {
			const summary: RunSummary = {
				timestamp,
				status: "no_changes",
				totalSkus: allSkus.length,
				newCount: 0,
				matchedCount: 0,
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

		const summary: RunSummary = {
			timestamp,
			status: "new_products",
			totalSkus: allSkus.length,
			newCount: newEntries.length,
			matchedCount: matchedProducts.length,
			notifiedChannels,
			dryRun,
		};

		if (!dryRun) {
			for (const entry of newEntries) {
				seenSet.add(entry.sku);
			}
			const existingRecent = await getRecentFinds(env);
			const updatedRecent = [...matchedProducts, ...existingRecent].slice(0, MAX_RECENT_FINDS);

			await Promise.all([
				env.CATALOG_KV.put(KV_SEEN_SKUS, serializeSkus(Array.from(seenSet))),
				env.CATALOG_KV.put(KV_RECENT_FINDS, JSON.stringify(updatedRecent)),
				env.CATALOG_KV.put(KV_LAST_RUN, JSON.stringify(summary)),
			]);
		}

		console.log(
			JSON.stringify({
				message: "haas monitor detected new products",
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
		const summary: RunSummary = {
			timestamp,
			status: "error",
			totalSkus: 0,
			newCount: 0,
			matchedCount: 0,
			notifiedChannels: [],
			error: message,
			dryRun,
		};

		console.error(
			JSON.stringify({
				message: "haas monitor check failed",
				error: message,
			}),
		);

		if (!dryRun) {
			await env.CATALOG_KV.put(KV_LAST_RUN, JSON.stringify(summary));
		}

		return summary;
	}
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

async function loadAllSitemaps(env: Env, fetcher: typeof fetch): Promise<SitemapEntry[]> {
	const bySku = new Map<string, SitemapEntry>();

	const products = await fetchSitemapEntries(env.SITEMAP_URL, "product", fetcher);
	for (const entry of products) {
		bySku.set(entry.sku, entry);
	}

	if (env.INCLUDE_SERVICE_PARTS.trim().toLowerCase() === "true") {
		const serviceParts = await fetchSitemapEntries(
			env.SERVICE_PARTS_SITEMAP_URL,
			"service-part",
			fetcher,
		);
		for (const entry of serviceParts) {
			if (!bySku.has(entry.sku)) {
				bySku.set(entry.sku, entry);
			}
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
