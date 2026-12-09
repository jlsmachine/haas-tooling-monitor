#!/usr/bin/env node
/**
 * Populates the full Haas Tooling catalog index (names, categories, breadcrumbs,
 * prices, availability) using haastooling.com's public catalog & search APIs plus
 * fallback JSON-LD enrichment for any sitemap SKUs outside leaf categories, then
 * uploads the compact index to your deployed Worker via POST /api/catalog/sync.
 *
 * Usage:
 *   node scripts/populate-catalog.mjs --worker-url https://haas-tooling-monitor.<subdomain>.workers.dev
 *   node scripts/populate-catalog.mjs --dry-run
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchProductDetails, fetchSitemapEntries } from "../src/haas.ts";

const HAAS_CATEGORIES_URL = "https://www.haastooling.com/api/commerce/catalogs/getCategories";
const HAAS_SEARCH_URL = "https://www.haastooling.com/api/commerce/product/searchProducts";
const HAAS_SITEMAP_URL = "https://www.haastooling.com/sitemaps/product-sitemap-en.xml";
const USER_AGENT = "HaasToolingMonitor/1.0 (+https://github.com/jlsmachine/haas-tooling-monitor)";
const PAGE_SIZE = 200;
const CONCURRENCY = 6;

function parseArgs(argv) {
	const args = {
		workerUrl: process.env.HAAS_MONITOR_URL || "",
		token: process.env.HAAS_ADMIN_TOKEN || "",
		dryRun: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--worker-url" && argv[i + 1]) args.workerUrl = argv[++i];
		else if (a === "--token" && argv[i + 1]) args.token = argv[++i];
		else if (a === "--dry-run") args.dryRun = true;
	}
	return args;
}

async function fetchJsonWithRetry(url, retries = 3) {
	for (let attempt = 1; attempt <= retries; attempt++) {
		try {
			const res = await fetch(url, {
				headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
			});
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			return await res.json();
		} catch (err) {
			if (attempt === retries) throw err;
			await new Promise((r) => setTimeout(r, 400 * attempt));
		}
	}
}

async function runPool(items, concurrency, workerFn) {
	let idx = 0;
	const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
		while (idx < items.length) {
			const current = idx++;
			await workerFn(items[current], current);
		}
	});
	await Promise.all(runners);
}

function collectLeafCategories(root) {
	const leaves = [];
	const walk = (node, trail) => {
		const nextTrail = [...trail, node.name];
		if (Array.isArray(node.subcategories) && node.subcategories.length > 0) {
			for (const sub of node.subcategories) {
				walk(sub, nextTrail);
			}
		} else if (node.id && node.name) {
			leaves.push({
				id: node.id,
				name: node.name,
				topCategory: nextTrail[0] || node.name,
				trail: nextTrail,
				expectedCount: Number(node.productCount || 0),
			});
		}
	};
	for (const top of root.subcategories || []) {
		walk(top, []);
	}
	return leaves;
}

function deriveStatus(p) {
	if (p.discontinued) return "Discontinued";
	if (typeof p.salesLabel === "string" && p.salesLabel.trim()) return p.salesLabel.trim();
	if (p.availableForRegion === true) return "Available";
	return null;
}

function formatPriceValue(priceObj) {
	if (!priceObj || typeof priceObj.value !== "number" || Number.isNaN(priceObj.value)) {
		return { price: null, currency: null };
	}
	return {
		price: priceObj.value.toFixed(2),
		currency: typeof priceObj.currencyIso === "string" ? priceObj.currencyIso : "USD",
	};
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

	if (!args.token) {
		const secretsPath = join(repoRoot, ".secrets.json");
		if (existsSync(secretsPath)) {
			try {
				const rawSecrets = readFileSync(secretsPath, "utf8").replace(/^\uFEFF/, "");
				const secrets = JSON.parse(rawSecrets);
				if (typeof secrets.ADMIN_TOKEN === "string") args.token = secrets.ADMIN_TOKEN.trim();
			} catch {
				// ignore
			}
		}
	}

	console.log("1/4 Fetching Haas Tooling category tree, service parts list, & product sitemap...");
	const [categoryTree, sitemapEntries] = await Promise.all([
		fetchJsonWithRetry(HAAS_CATEGORIES_URL),
		fetchSitemapEntries(HAAS_SITEMAP_URL, "product"),
	]);

	// Fetch all active Service Parts from searchProducts (hpecomm-svc)
	const servicePartMeta = new Map();
	{
		let page = 0;
		let totalPages = 1;
		while (page < totalPages && page < 15) {
			const body = JSON.stringify([
				{ query: ":relevance:category:hpecomm-svc", currentPage: page, pageSize: PAGE_SIZE },
			]);
			const data = await fetchJsonWithRetry(`${HAAS_SEARCH_URL}?body=${encodeURIComponent(body)}`);
			totalPages = Number(data?.pagination?.totalPages ?? 1);
			for (const p of data?.products ?? []) {
				if (p?.code) servicePartMeta.set(p.code, p);
			}
			page += 1;
		}
	}

	const leaves = collectLeafCategories(categoryTree);
	const sitemapBySku = new Map(sitemapEntries.map((e) => [e.sku, e]));
	for (const sku of servicePartMeta.keys()) {
		if (!sitemapBySku.has(sku)) {
			const entry = {
				sku,
				url: `https://www.haastooling.com/p/${encodeURIComponent(sku)}`,
				source: "service-part",
			};
			sitemapBySku.set(sku, entry);
			sitemapEntries.push(entry);
		}
	}
	console.log(
		`    Found ${leaves.length} leaf categories, ${servicePartMeta.size} service parts, and ${sitemapEntries.length} total SKUs.`,
	);

	// Category table + deduplicated records keyed by SKU
	const categories = [];
	const catKeyToIdx = new Map();
	const ensureCategory = (name, topCategory, trail) => {
		const cleanTrail = trail.length > 0 ? trail : [name || "Haas Tooling"];
		const key = cleanTrail.join(" > ");
		const existing = catKeyToIdx.get(key);
		if (existing !== undefined) return existing;
		const idx = categories.length;
		categories.push({
			name: name || cleanTrail[cleanTrail.length - 1] || "Haas Tooling",
			topCategory: topCategory || cleanTrail[0] || "Haas Tooling",
			trail: cleanTrail,
		});
		catKeyToIdx.set(key, idx);
		return idx;
	};

	const recordsBySku = new Map();
	let completedLeaves = 0;

	console.log("2/4 Fetching products across all leaf categories via searchProducts...");
	await runPool(leaves, CONCURRENCY, async (leaf) => {
		const ci = ensureCategory(leaf.name, leaf.topCategory, leaf.trail);
		let page = 0;
		let totalPages = 1;

		while (page < totalPages) {
			const body = JSON.stringify([
				{
					query: `:relevance:category:${leaf.id}`,
					currentPage: page,
					pageSize: PAGE_SIZE,
				},
			]);
			const url = `${HAAS_SEARCH_URL}?body=${encodeURIComponent(body)}`;
			const data = await fetchJsonWithRetry(url);
			totalPages = Number(data?.pagination?.totalPages ?? 1);

			for (const p of data?.products ?? []) {
				if (!p?.code) continue;
				const { price, currency } = formatPriceValue(p.price);
				const prev = recordsBySku.get(p.code);
				// Prefer non-Clearance / deeper primary category if SKU appears in multiple categories
				const shouldOverwrite =
					!prev ||
					(categories[prev.ci]?.topCategory === "Clearance" && leaf.topCategory !== "Clearance");

				if (shouldOverwrite) {
					recordsBySku.set(p.code, {
						s: p.code,
						n: (p.name || `Haas Tooling ${p.code}`).trim(),
						ci,
						p: price,
						u: currency,
						a: deriveStatus(p),
					});
				}
			}
			page += 1;
		}

		completedLeaves += 1;
		if (completedLeaves % 40 === 0 || completedLeaves === leaves.length) {
			console.log(
				`    Categories processed: ${completedLeaves}/${leaves.length} (${recordsBySku.size} unique SKUs indexed)`,
			);
		}
	});

	// Identify any sitemap SKUs not returned by leaf categories
	const missingEntries = [];
	for (const entry of sitemapEntries) {
		if (!recordsBySku.has(entry.sku)) {
			missingEntries.push(entry);
		}
	}

	console.log(
		`3/4 Enriching ${missingEntries.length} remaining sitemap SKU(s) via product JSON-LD...`,
	);
	let enrichedMissing = 0;
	const nowIso = new Date().toISOString();

	await runPool(missingEntries, CONCURRENCY, async (entry) => {
		const isSvc = servicePartMeta.has(entry.sku) || entry.sku.startsWith("93-");
		const svcApiProd = servicePartMeta.get(entry.sku);
		const info = await fetchProductDetails(
			{ ...entry, source: isSvc ? "service-part" : entry.source },
			nowIso,
		);
		let trail =
			info.breadcrumbs.length > 0 ? info.breadcrumbs : [info.category || "Haas Tooling"];
		if (isSvc && trail[0]?.toLowerCase() !== "service parts") {
			trail = ["Service Parts", ...trail];
		}
		const leafName =
			info.category && info.category !== "Service Parts"
				? info.category
				: trail[trail.length - 1] || "Service Parts";
		const ci = ensureCategory(leafName, trail[0] || "Haas Tooling", trail);
		const apiPrice = svcApiProd ? formatPriceValue(svcApiProd.price) : { price: null, currency: null };
		recordsBySku.set(entry.sku, {
			s: entry.sku,
			n: info.name || svcApiProd?.name || `Haas Tooling ${entry.sku}`,
			ci,
			p: info.price ?? apiPrice.price,
			u: info.currency ?? apiPrice.currency,
			a: info.availability ?? (svcApiProd ? deriveStatus(svcApiProd) : null),
		});
		enrichedMissing += 1;
		if (enrichedMissing % 50 === 0 || enrichedMissing === missingEntries.length) {
			console.log(`    Remaining SKUs enriched: ${enrichedMissing}/${missingEntries.length}`);
		}
	});

	// Keep records for all sitemap SKUs (plus any additional active catalog SKUs)
	const items = Array.from(recordsBySku.values()).sort((a, b) =>
		a.s.localeCompare(b.s, "en", { numeric: true }),
	);
	const coveredSitemapCount = sitemapEntries.filter((e) => recordsBySku.has(e.sku)).length;

	const indexPayload = {
		updatedAt: new Date().toISOString(),
		categories,
		items,
	};

	const serialized = JSON.stringify(indexPayload);
	const sizeKb = (Buffer.byteLength(serialized, "utf8") / 1024).toFixed(1);
	console.log(
		`    Built compact catalog index: ${items.length} items, ${categories.length} categories, ${sizeKb} KB (${coveredSitemapCount}/${sitemapBySku.size} sitemap SKUs covered).`,
	);

	if (args.dryRun) {
		console.log("4/4 --dry-run enabled; skipping upload.");
		return;
	}

	if (!args.workerUrl || !args.token) {
		console.error(
			"Provide --worker-url (or HAAS_MONITOR_URL) and --token (or .secrets.json ADMIN_TOKEN).",
		);
		process.exit(1);
	}

	const syncUrl = `${args.workerUrl.replace(/\/+$/, "")}/api/catalog/sync`;
	console.log(`4/4 Uploading catalog index to ${syncUrl}...`);
	const uploadRes = await fetch(syncUrl, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${args.token}`,
			"Content-Type": "application/json",
		},
		body: serialized,
	});

	if (!uploadRes.ok) {
		const text = await uploadRes.text();
		throw new Error(`Sync failed (HTTP ${uploadRes.status}): ${text}`);
	}

	const result = await uploadRes.json();
	console.log("Sync complete:", JSON.stringify(result, null, 2));
}

main().catch((err) => {
	console.error("Catalog population failed:", err);
	process.exit(1);
});
