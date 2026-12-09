import { fetchProductDetails, fetchSitemapEntries, type SitemapEntry } from "./haas.ts";
import { dispatchNotifications } from "./notify.ts";
import type { CheckOptions, ProductInfo, RunSummary, TrackedJob } from "./types.ts";

export const KV_SEEN_SKUS = "seen_skus_v1";
export const KV_RECENT_FINDS = "recent_finds_v1";
export const KV_LAST_RUN = "last_run_v1";
export const KV_JOB_HISTORY = "job_history_v1";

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
