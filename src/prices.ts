import { fetchSearchProductsPricePage } from "./haas.ts";
import { buildProductUrl, getCatalogIndex, saveCatalogIndex } from "./monitor.ts";
import { dispatchPriceChangeNotifications } from "./notify.ts";
import type {
	PriceChange,
	PriceChangeKind,
	PriceRunSummary,
	PriceSnapshotEntry,
	PriceSweepState,
	PriceWatchlist,
} from "./types.ts";

export const KV_PRICE_SNAPSHOT = "price_snapshot_v1";
export const KV_PRICE_SWEEP_STATE = "price_sweep_state_v1";
export const KV_PRICE_CHANGES = "price_changes_v1";
export const KV_LAST_PRICE_RUN = "last_price_run_v1";
export const KV_PRICE_WATCHLIST = "price_watchlist_v1";

const PAGES_PER_STEP = 10;
const PAGE_SIZE = 200;
const FETCH_CONCURRENCY = 5;
const MAX_PRICE_CHANGES = 500;
const MIN_PRICE_DIFF = 0.01;

export interface PriceSweepOptions {
	pagesPerStep?: number;
	reset?: boolean;
	now?: Date;
	fetcher?: typeof fetch;
}

export async function getPriceSnapshot(
	env: Env,
): Promise<Record<string, PriceSnapshotEntry> | null> {
	try {
		const parsed = await env.CATALOG_KV.get<Record<string, PriceSnapshotEntry>>(
			KV_PRICE_SNAPSHOT,
			"json",
		);
		return typeof parsed === "object" && parsed !== null ? parsed : null;
	} catch {
		return null;
	}
}

export async function savePriceSnapshot(
	env: Env,
	snapshot: Record<string, PriceSnapshotEntry>,
): Promise<void> {
	await env.CATALOG_KV.put(KV_PRICE_SNAPSHOT, JSON.stringify(snapshot));
}

export async function getPriceChanges(env: Env): Promise<PriceChange[]> {
	const raw = await env.CATALOG_KV.get(KV_PRICE_CHANGES);
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw) as unknown;
		return Array.isArray(parsed) ? (parsed as PriceChange[]) : [];
	} catch {
		return [];
	}
}

export async function getLastPriceRun(env: Env): Promise<PriceRunSummary | null> {
	const raw = await env.CATALOG_KV.get(KV_LAST_PRICE_RUN);
	if (!raw) return null;
	try {
		return JSON.parse(raw) as PriceRunSummary;
	} catch {
		return null;
	}
}

export async function getPriceSweepState(env: Env): Promise<PriceSweepState | null> {
	const raw = await env.CATALOG_KV.get(KV_PRICE_SWEEP_STATE);
	if (!raw) return null;
	try {
		return JSON.parse(raw) as PriceSweepState;
	} catch {
		return null;
	}
}

export async function getPriceWatchlist(env: Env): Promise<PriceWatchlist> {
	const raw = await env.CATALOG_KV.get(KV_PRICE_WATCHLIST);
	const envSkus = splitCsv(env.PRICE_ALERT_SKUS);
	const envCats = splitCsv(env.PRICE_ALERT_CATEGORIES);

	let kvSkus: string[] = [];
	let kvCats: string[] = [];
	let updatedAt = "";

	if (raw) {
		try {
			const parsed = JSON.parse(raw) as Partial<PriceWatchlist>;
			if (Array.isArray(parsed.skus)) {
				kvSkus = parsed.skus.filter((s): s is string => typeof s === "string" && s.trim().length > 0);
			}
			if (Array.isArray(parsed.categories)) {
				kvCats = parsed.categories.filter(
					(c): c is string => typeof c === "string" && c.trim().length > 0,
				);
			}
			if (typeof parsed.updatedAt === "string") {
				updatedAt = parsed.updatedAt;
			}
		} catch {
			// ignore malformed watchlist
		}
	}

	return {
		skus: Array.from(new Set([...kvSkus, ...envSkus])),
		categories: Array.from(new Set([...kvCats, ...envCats])),
		updatedAt,
	};
}

export async function savePriceWatchlist(
	env: Env,
	skus: string[],
	categories: string[],
): Promise<PriceWatchlist> {
	const cleaned: PriceWatchlist = {
		skus: Array.from(new Set(skus.map((s) => s.trim()).filter(Boolean))),
		categories: Array.from(new Set(categories.map((c) => c.trim()).filter(Boolean))),
		updatedAt: new Date().toISOString(),
	};
	await env.CATALOG_KV.put(KV_PRICE_WATCHLIST, JSON.stringify(cleaned));

	// Recompute `watched` flags on already-logged price changes so dashboard filters update immediately
	const [effectiveWatchlist, existingChanges] = await Promise.all([
		getPriceWatchlist(env),
		getPriceChanges(env),
	]);
	if (existingChanges.length > 0) {
		const watchedSkuSet = new Set(effectiveWatchlist.skus.map((s) => s.toLowerCase()));
		const watchedCatTerms = effectiveWatchlist.categories.map((c) => c.toLowerCase());
		const refreshed = existingChanges.map((c) => ({
			...c,
			watched: matchesWatchlist(
				c.sku,
				c.name,
				c.category,
				c.topCategory,
				c.breadcrumbs,
				watchedSkuSet,
				watchedCatTerms,
			),
		}));
		await env.CATALOG_KV.put(KV_PRICE_CHANGES, JSON.stringify(refreshed));
	}

	return effectiveWatchlist;
}

/**
 * Advances the daily chunked price sweep by `pagesPerStep` pages (default 10 = 2,000 SKUs).
 * Runs comfortably inside Cloudflare Workers Free plan limits and finalizes automatically
 * once the last page is reached.
 */
export async function runPriceSweepStep(
	env: Env,
	options: PriceSweepOptions = {},
): Promise<PriceRunSummary> {
	const now = options.now ?? new Date();
	const timestamp = now.toISOString();
	const fetcher = options.fetcher ?? fetch;
	const pagesPerStep = Math.max(1, options.pagesPerStep ?? PAGES_PER_STEP);

	try {
		let state = options.reset ? null : await getPriceSweepState(env);

		// Start a fresh sweep if none exists or an old sweep is stale (> 12 hours)
		if (
			!state ||
			now.getTime() - Date.parse(state.startedAt) > 12 * 60 * 60 * 1000
		) {
			state = {
				sweepId: `sweep-${timestamp.replace(/[:.]/g, "-")}`,
				startedAt: timestamp,
				nextPage: 0,
				totalPages: null,
				collected: {},
			};
		}

		// If page 0 hasn't been fetched yet, fetch it first so we know exact totalPages
		let pagesRemainingInStep = pagesPerStep;
		const namesBySku = new Map<string, string>();
		const currencyBySku = new Map<string, string>();

		if (state.totalPages === null) {
			const firstPage = await fetchSearchProductsPricePage(
				env.SEARCH_PRODUCTS_URL,
				state.nextPage,
				PAGE_SIZE,
				fetcher,
			);
			state.totalPages = Math.max(1, firstPage.totalPages);
			for (const item of firstPage.items) {
				state.collected[item.sku] = [
					item.effectivePrice,
					item.regularPrice,
					item.onSale ? 1 : 0,
				];
				namesBySku.set(item.sku, item.name);
				currencyBySku.set(item.sku, item.currency);
			}
			state.nextPage += 1;
			pagesRemainingInStep -= 1;
		}

		const endPage = Math.min(state.totalPages, state.nextPage + pagesRemainingInStep);
		const pageNumbers: number[] = [];
		for (let p = state.nextPage; p < endPage; p++) {
			pageNumbers.push(p);
		}

		for (let i = 0; i < pageNumbers.length; i += FETCH_CONCURRENCY) {
			const batch = pageNumbers.slice(i, i + FETCH_CONCURRENCY);
			const results = await Promise.all(
				batch.map((pageNum) =>
					fetchSearchProductsPricePage(env.SEARCH_PRODUCTS_URL, pageNum, PAGE_SIZE, fetcher),
				),
			);
			for (const res of results) {
				if (res.totalPages > state.totalPages) {
					state.totalPages = res.totalPages;
				}
				for (const item of res.items) {
					state.collected[item.sku] = [
						item.effectivePrice,
						item.regularPrice,
						item.onSale ? 1 : 0,
					];
					namesBySku.set(item.sku, item.name);
					currencyBySku.set(item.sku, item.currency);
				}
			}
		}

		state.nextPage = endPage;

		// More pages remain -> save intermediate state and exit cleanly
		if (state.nextPage < state.totalPages) {
			const progressSummary: PriceRunSummary = {
				timestamp,
				status: "in_progress",
				scannedSkus: Object.keys(state.collected).length,
				changeCount: 0,
				matchedAlertCount: 0,
				dropsCount: 0,
				increasesCount: 0,
				pagesCompleted: state.nextPage,
				totalPages: state.totalPages,
				notifiedChannels: [],
			};

			await Promise.all([
				env.CATALOG_KV.put(KV_PRICE_SWEEP_STATE, JSON.stringify(state)),
				env.CATALOG_KV.put(KV_LAST_PRICE_RUN, JSON.stringify(progressSummary)),
			]);

			console.log(
				JSON.stringify({
					message: "price sweep step complete",
					sweepId: state.sweepId,
					pagesCompleted: state.nextPage,
					totalPages: state.totalPages,
					scannedSkus: progressSummary.scannedSkus,
				}),
			);
			return progressSummary;
		}

		// Sweep complete -> finalize diff, update snapshot & catalog prices, notify
		return await finalizePriceSweep(env, state, namesBySku, currencyBySku, timestamp, fetcher);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const summary: PriceRunSummary = {
			timestamp,
			status: "error",
			scannedSkus: 0,
			changeCount: 0,
			matchedAlertCount: 0,
			dropsCount: 0,
			increasesCount: 0,
			notifiedChannels: [],
			error: message,
		};
		console.error(JSON.stringify({ message: "price sweep step failed", error: message }));
		await env.CATALOG_KV.put(KV_LAST_PRICE_RUN, JSON.stringify(summary));
		return summary;
	}
}

async function finalizePriceSweep(
	env: Env,
	state: PriceSweepState,
	namesBySku: Map<string, string>,
	currencyBySku: Map<string, string>,
	timestamp: string,
	fetcher: typeof fetch,
): Promise<PriceRunSummary> {
	const [previousSnapshot, catalogIndex, watchlist] = await Promise.all([
		getPriceSnapshot(env),
		getCatalogIndex(env),
		getPriceWatchlist(env),
	]);

	const scannedCount = Object.keys(state.collected).length;

	// First-time baseline seed: save snapshot without sending alerts
	if (!previousSnapshot) {
		const summary: PriceRunSummary = {
			timestamp,
			status: "initialized",
			scannedSkus: scannedCount,
			changeCount: 0,
			matchedAlertCount: 0,
			dropsCount: 0,
			increasesCount: 0,
			pagesCompleted: state.totalPages ?? 0,
			totalPages: state.totalPages ?? 0,
			notifiedChannels: [],
		};

		await Promise.all([
			savePriceSnapshot(env, state.collected),
			env.CATALOG_KV.delete(KV_PRICE_SWEEP_STATE),
			env.CATALOG_KV.put(KV_LAST_PRICE_RUN, JSON.stringify(summary)),
		]);

		console.log(
			JSON.stringify({ message: "price snapshot baseline initialized", scannedSkus: scannedCount }),
		);
		return summary;
	}

	// Build catalog lookup for names & categories
	const catalogBySku = new Map<
		string,
		{ name: string; category: string; topCategory: string; breadcrumbs: string[] }
	>();
	if (catalogIndex) {
		for (const rec of catalogIndex.items) {
			const cat =
				rec.ci >= 0 && rec.ci < catalogIndex.categories.length
					? catalogIndex.categories[rec.ci]
					: null;
			catalogBySku.set(rec.s, {
				name: rec.n,
				category: cat?.name ?? "Haas Tooling",
				topCategory: cat?.topCategory ?? "Haas Tooling",
				breadcrumbs: cat?.trail ?? [],
			});
		}
	}

	const hasWatchlistFilter = watchlist.skus.length > 0 || watchlist.categories.length > 0;
	const watchedSkuSet = new Set(watchlist.skus.map((s) => s.toLowerCase()));
	const watchedCatTerms = watchlist.categories.map((c) => c.toLowerCase());

	const changes: PriceChange[] = [];

	for (const [sku, current] of Object.entries(state.collected)) {
		const prev = previousSnapshot[sku];
		if (!prev) continue; // Newly added SKU is handled by the new-product monitor

		const [oldEff, _oldReg, oldSale] = prev;
		const [newEff, newReg, newSale] = current;
		const diff = Math.round((newEff - oldEff) * 100) / 100;

		if (Math.abs(diff) < MIN_PRICE_DIFF) {
			continue;
		}

		const direction: "drop" | "increase" = diff < 0 ? "drop" : "increase";
		let kind: PriceChangeKind;
		if (direction === "drop" && newSale === 1 && oldSale === 0) {
			kind = "new_sale";
		} else if (direction === "increase" && oldSale === 1 && newSale === 0) {
			kind = "sale_ended";
		} else if (direction === "drop") {
			kind = "price_drop";
		} else {
			kind = "price_increase";
		}

		const deltaPercent = oldEff > 0 ? Math.round(((diff / oldEff) * 100) * 10) / 10 : 0;
		const meta = catalogBySku.get(sku);
		const name = meta?.name ?? namesBySku.get(sku) ?? `Haas Tooling ${sku}`;
		const category = meta?.category ?? "Haas Tooling";
		const topCategory = meta?.topCategory ?? "Haas Tooling";
		const breadcrumbs = meta?.breadcrumbs ?? [];

		const watched = matchesWatchlist(
			sku,
			name,
			category,
			topCategory,
			breadcrumbs,
			watchedSkuSet,
			watchedCatTerms,
		);

		changes.push({
			sku,
			name,
			url: buildProductUrl(sku),
			category,
			topCategory,
			breadcrumbs,
			oldPrice: oldEff.toFixed(2),
			newPrice: newEff.toFixed(2),
			regularPrice: newSale === 1 && newReg > newEff ? newReg.toFixed(2) : null,
			delta: diff,
			deltaPercent,
			direction,
			kind,
			currency: currencyBySku.get(sku) ?? "USD",
			watched,
			detectedAt: timestamp,
		});
	}

	// Sort largest percentage drops first, then increases
	changes.sort((a, b) => a.deltaPercent - b.deltaPercent);

	const alertChanges = hasWatchlistFilter ? changes.filter((c) => c.watched) : changes;
	const dropsCount = changes.filter((c) => c.direction === "drop").length;
	const increasesCount = changes.filter((c) => c.direction === "increase").length;

	const notifiedChannels =
		alertChanges.length > 0
			? await dispatchPriceChangeNotifications(env, alertChanges, {
					timeZone: env.TIMEZONE,
					fetcher,
				})
			: [];

	// Merge collected prices into previous snapshot (preserving any SKUs temporarily absent from a page)
	const mergedSnapshot: Record<string, PriceSnapshotEntry> = {
		...previousSnapshot,
		...state.collected,
	};

	const existingChanges = await getPriceChanges(env);
	const updatedChanges = [...changes, ...existingChanges].slice(0, MAX_PRICE_CHANGES);

	const summary: PriceRunSummary = {
		timestamp,
		status: changes.length > 0 ? "price_changes" : "no_changes",
		scannedSkus: scannedCount,
		changeCount: changes.length,
		matchedAlertCount: alertChanges.length,
		dropsCount,
		increasesCount,
		pagesCompleted: state.totalPages ?? 0,
		totalPages: state.totalPages ?? 0,
		notifiedChannels,
	};

	const kvWrites: Array<Promise<unknown>> = [
		savePriceSnapshot(env, mergedSnapshot),
		env.CATALOG_KV.delete(KV_PRICE_SWEEP_STATE),
		env.CATALOG_KV.put(KV_LAST_PRICE_RUN, JSON.stringify(summary)),
	];

	if (changes.length > 0) {
		kvWrites.push(env.CATALOG_KV.put(KV_PRICE_CHANGES, JSON.stringify(updatedChanges)));
	}

	// Refresh catalog_index_v1 prices/sale status if catalog index is present
	if (catalogIndex && changes.length > 0) {
		let catalogUpdated = false;
		const updatedItems = catalogIndex.items.map((rec) => {
			const fresh = state.collected[rec.s];
			if (!fresh) return rec;
			const nextPrice = fresh[0].toFixed(2);
			const isSpecialAvail =
				rec.st === "DISCONTINUED" ||
				rec.st === "BACKORDER" ||
				rec.a === "Discontinued" ||
				rec.a === "Back Order";
			const nextStatus = isSpecialAvail
				? rec.a
				: fresh[2] === 1
					? "Sale"
					: rec.a === "Sale"
						? "Available"
						: rec.a;
			if (rec.p !== nextPrice || rec.a !== nextStatus) {
				catalogUpdated = true;
				return { ...rec, p: nextPrice, a: nextStatus };
			}
			return rec;
		});
		if (catalogUpdated) {
			kvWrites.push(
				saveCatalogIndex(env, {
					updatedAt: timestamp,
					categories: catalogIndex.categories,
					items: updatedItems,
				}),
			);
		}
	}

	await Promise.all(kvWrites);

	console.log(
		JSON.stringify({
			message: "price sweep finalized",
			scannedSkus: scannedCount,
			changeCount: changes.length,
			matchedAlertCount: alertChanges.length,
			dropsCount,
			increasesCount,
			notifiedChannels,
		}),
	);

	return summary;
}

function matchesWatchlist(
	sku: string,
	name: string,
	category: string,
	topCategory: string,
	breadcrumbs: string[],
	watchedSkuSet: Set<string>,
	watchedCatTerms: string[],
): boolean {
	if (watchedSkuSet.has(sku.toLowerCase())) return true;
	if (watchedCatTerms.length === 0) return false;
	const hay = [name, category, topCategory, ...breadcrumbs].join(" ").toLowerCase();
	return watchedCatTerms.some((term) => hay.includes(term));
}

function splitCsv(raw: string): string[] {
	return raw
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
}
