#!/usr/bin/env node
/**
 * Seeds the initial full-catalog price baseline (~11,000 SKUs) directly into KV
 * via POST /api/price-check?seed=true so tomorrow's 7:05–7:55 AM daily price sweep
 * immediately detects real price changes without waiting a day for baseline init.
 *
 * Usage:
 *   node scripts/seed-prices.mjs --worker-url "https://haas-tooling-monitor.<subdomain>.workers.dev"
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchSearchProductsPricePage } from "../src/haas.ts";

const SEARCH_URL = "https://www.haastooling.com/api/commerce/product/searchProducts";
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

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

	if (!args.token) {
		const secretsPath = join(repoRoot, ".secrets.json");
		if (existsSync(secretsPath)) {
			try {
				const raw = readFileSync(secretsPath, "utf8").replace(/^\uFEFF/, "");
				const parsed = JSON.parse(raw);
				if (typeof parsed.ADMIN_TOKEN === "string") args.token = parsed.ADMIN_TOKEN.trim();
			} catch {
				// ignore
			}
		}
	}

	console.log("1/3 Fetching page 0 of searchProducts (code-asc)...");
	const first = await fetchSearchProductsPricePage(SEARCH_URL, 0, PAGE_SIZE);
	const totalPages = first.totalPages;
	console.log(`    Total results: ${first.totalResults} across ${totalPages} pages.`);

	const snapshot = {};
	for (const item of first.items) {
		snapshot[item.sku] = [item.effectivePrice, item.regularPrice, item.onSale ? 1 : 0];
	}

	const remainingPages = [];
	for (let p = 1; p < totalPages; p++) remainingPages.push(p);

	console.log(`2/3 Streaming remaining ${remainingPages.length} pages (concurrency ${CONCURRENCY})...`);
	let idx = 0;
	let completed = 1;

	const workers = Array.from({ length: Math.min(CONCURRENCY, remainingPages.length) }, async () => {
		while (idx < remainingPages.length) {
			const pageNum = remainingPages[idx++];
			let attempt = 0;
			while (attempt < 3) {
				attempt += 1;
				try {
					const pageRes = await fetchSearchProductsPricePage(SEARCH_URL, pageNum, PAGE_SIZE);
					for (const item of pageRes.items) {
						snapshot[item.sku] = [item.effectivePrice, item.regularPrice, item.onSale ? 1 : 0];
					}
					completed += 1;
					if (completed % 10 === 0 || completed === totalPages) {
						console.log(
							`    Pages fetched: ${completed}/${totalPages} (${Object.keys(snapshot).length} SKUs)`,
						);
					}
					break;
				} catch (err) {
					if (attempt === 3) throw err;
					await new Promise((r) => setTimeout(r, 400 * attempt));
				}
			}
		}
	});
	await Promise.all(workers);

	const payload = JSON.stringify({ snapshot });
	const sizeKb = (Buffer.byteLength(payload, "utf8") / 1024).toFixed(1);
	const onSaleCount = Object.values(snapshot).filter((v) => v[2] === 1).length;
	console.log(
		`    Built price snapshot: ${Object.keys(snapshot).length} SKUs (${onSaleCount} currently on sale), ${sizeKb} KB.`,
	);

	if (args.dryRun) {
		console.log("3/3 --dry-run enabled; skipping upload.");
		return;
	}

	if (!args.workerUrl || !args.token) {
		console.error("Provide --worker-url and --token (or .secrets.json ADMIN_TOKEN).");
		process.exit(1);
	}

	const seedUrl = `${args.workerUrl.replace(/\/+$/, "")}/api/price-check?seed=true`;
	console.log(`3/3 Uploading price baseline to ${seedUrl}...`);
	const res = await fetch(seedUrl, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${args.token}`,
			"Content-Type": "application/json",
		},
		body: payload,
	});
	if (!res.ok) {
		throw new Error(`Seed failed (HTTP ${res.status}): ${await res.text()}`);
	}
	console.log("Seed complete:", JSON.stringify(await res.json(), null, 2));
}

main().catch((err) => {
	console.error("Price seed failed:", err);
	process.exit(1);
});
