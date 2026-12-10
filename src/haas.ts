import type { ProductInfo, StockInfo, StockStatus } from "./types.ts";

export interface SitemapEntry {
	sku: string;
	url: string;
	source: "product" | "service-part";
}

const MAX_SITEMAP_BYTES = 20 * 1024 * 1024;
const MAX_PRODUCT_HTML_BYTES = 4 * 1024 * 1024;
const USER_AGENT = "HaasToolingMonitor/1.0 (+https://github.com/jlsmachine/haas-tooling-monitor)";

/**
 * Extracts SKU from a Haas Tooling product URL like https://www.haastooling.com/p/09-1268.
 */
export function extractSkuFromUrl(url: string): string | null {
	const match = /\/p\/([^/?#]+)/i.exec(url.trim());
	if (!match?.[1]) {
		return null;
	}
	try {
		return decodeURIComponent(match[1]);
	} catch {
		return match[1];
	}
}

/**
 * Streams an XML sitemap response chunk-by-chunk and extracts all /p/<SKU> entries
 * without buffering unbounded response bodies in memory.
 */
export async function fetchSitemapEntries(
	sitemapUrl: string,
	source: "product" | "service-part",
	fetcher: typeof fetch = fetch,
): Promise<SitemapEntry[]> {
	const response = await fetcher(sitemapUrl, {
		headers: {
			"User-Agent": USER_AGENT,
			Accept: "application/xml, text/xml;q=0.9, */*;q=0.8",
		},
	});

	if (!response.ok) {
		throw new Error(`Failed to fetch sitemap ${sitemapUrl}: HTTP ${response.status}`);
	}

	const entries = new Map<string, SitemapEntry>();

	const processLocMatches = (chunkText: string): string => {
		const locRegex = /<loc>\s*([^<\s]+)\s*<\/loc>/gi;
		let lastIndex = 0;
		for (const match of chunkText.matchAll(locRegex)) {
			const rawUrl = decodeXmlEntities(match[1]);
			const sku = extractSkuFromUrl(rawUrl);
			if (sku && !entries.has(sku)) {
				entries.set(sku, { sku, url: rawUrl, source });
			}
			lastIndex = (match.index ?? 0) + match[0].length;
		}
		// Keep a small tail so a <loc>...</loc> split across chunk boundaries is never missed.
		const tailStart = Math.max(lastIndex, chunkText.length - 512);
		return chunkText.slice(tailStart);
	};

	if (!response.body) {
		const text = await response.text();
		processLocMatches(text);
		return Array.from(entries.values());
	}

	const reader = response.body.getReader();
	const decoder = new TextDecoder("utf-8");
	let bytesRead = 0;
	let carry = "";

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			bytesRead += value.byteLength;
			if (bytesRead > MAX_SITEMAP_BYTES) {
				throw new Error(`Sitemap ${sitemapUrl} exceeded ${MAX_SITEMAP_BYTES} byte safety limit`);
			}
			carry = processLocMatches(carry + decoder.decode(value, { stream: true }));
		}
		processLocMatches(carry + decoder.decode());
	} finally {
		reader.releaseLock();
	}

	return Array.from(entries.values());
}

/**
 * Queries haastooling.com's public searchProducts API for the Service Parts catalog
 * (`hpecomm-svc`) and returns all service part SKU entries.
 */
export async function fetchServicePartEntries(
	searchApiUrl: string,
	fetcher: typeof fetch = fetch,
): Promise<SitemapEntry[]> {
	const entries = new Map<string, SitemapEntry>();
	const pageSize = 200;
	let currentPage = 0;
	let totalPages = 1;
	const maxPages = 15;

	while (currentPage < totalPages && currentPage < maxPages) {
		const body = JSON.stringify([
			{
				query: ":relevance:category:hpecomm-svc",
				currentPage,
				pageSize,
			},
		]);
		const url = `${searchApiUrl}?body=${encodeURIComponent(body)}`;
		const response = await fetcher(url, {
			headers: {
				"User-Agent": USER_AGENT,
				Accept: "application/json",
			},
		});

		if (!response.ok) {
			throw new Error(`Failed to fetch service parts API ${searchApiUrl}: HTTP ${response.status}`);
		}

		const data = (await response.json()) as {
			pagination?: { totalPages?: number };
			products?: Array<{ code?: string }>;
		};
		totalPages = Number(data.pagination?.totalPages ?? 1);

		for (const item of data.products ?? []) {
			const sku = typeof item.code === "string" ? item.code.trim() : "";
			if (sku && !entries.has(sku)) {
				entries.set(sku, {
					sku,
					url: `https://www.haastooling.com/p/${encodeURIComponent(sku)}`,
					source: "service-part",
				});
			}
		}

		currentPage += 1;
	}

	return Array.from(entries.values());
}

export interface SearchPriceItem {
	sku: string;
	name: string;
	effectivePrice: number;
	regularPrice: number;
	onSale: boolean;
	currency: string;
	salesLabel: string | null;
	discontinued: boolean;
}

export interface SearchPricePageResult {
	currentPage: number;
	totalPages: number;
	totalResults: number;
	items: SearchPriceItem[];
}

interface RawSearchProduct {
	code?: unknown;
	name?: unknown;
	price?: { value?: unknown; currencyIso?: unknown };
	strikethroughPrice?: { value?: unknown; currencyIso?: unknown };
	salesLabel?: unknown;
	discontinued?: unknown;
}

interface RawSearchTail {
	pagination?: { currentPage?: unknown; totalPages?: unknown; totalResults?: unknown };
	products?: RawSearchProduct[];
}

/**
 * Fetches one page of `searchProducts` sorted deterministically by `code-asc`,
 * streaming past the ~1.9 MB `facets` array and parsing only `{ pagination, products }`
 * (~120 KB) to stay well within Cloudflare Workers memory and CPU budgets.
 */
export async function fetchSearchProductsPricePage(
	searchApiUrl: string,
	currentPage: number,
	pageSize = 200,
	fetcher: typeof fetch = fetch,
): Promise<SearchPricePageResult> {
	const body = JSON.stringify([
		{
			currentPage,
			pageSize,
			sort: "code-asc",
		},
	]);
	const url = `${searchApiUrl}?body=${encodeURIComponent(body)}`;
	const response = await fetcher(url, {
		headers: {
			"User-Agent": USER_AGENT,
			Accept: "application/json",
		},
	});

	if (!response.ok) {
		throw new Error(`Failed to fetch price page ${currentPage}: HTTP ${response.status}`);
	}

	const parsed = await parseSearchProductsStream(response);
	const items: SearchPriceItem[] = [];

	for (const raw of parsed.products ?? []) {
		const sku = typeof raw.code === "string" ? raw.code.trim() : "";
		if (!sku) continue;

		const baseVal = typeof raw.price?.value === "number" ? raw.price.value : Number.NaN;
		const strikeVal =
			typeof raw.strikethroughPrice?.value === "number"
				? raw.strikethroughPrice.value
				: Number.NaN;

		if (Number.isNaN(baseVal) && Number.isNaN(strikeVal)) {
			continue;
		}

		const salesLabel =
			typeof raw.salesLabel === "string" && raw.salesLabel.trim() ? raw.salesLabel.trim() : null;

		let effectivePrice: number;
		let regularPrice: number;
		let onSale = false;

		if (!Number.isNaN(baseVal) && !Number.isNaN(strikeVal) && strikeVal > 0 && strikeVal < baseVal) {
			// Haas Tooling API stores regular price in `price` and discounted sale price in `strikethroughPrice`
			effectivePrice = roundCents(strikeVal);
			regularPrice = roundCents(baseVal);
			onSale = true;
		} else if (!Number.isNaN(baseVal) && !Number.isNaN(strikeVal) && baseVal > 0 && baseVal < strikeVal) {
			effectivePrice = roundCents(baseVal);
			regularPrice = roundCents(strikeVal);
			onSale = true;
		} else {
			const val = !Number.isNaN(baseVal) ? baseVal : strikeVal;
			effectivePrice = roundCents(val);
			regularPrice = roundCents(val);
			onSale = Boolean(salesLabel && salesLabel.toLowerCase().includes("sale"));
		}

		const currency =
			typeof raw.price?.currencyIso === "string" && raw.price.currencyIso.trim()
				? raw.price.currencyIso.trim()
				: "USD";

		items.push({
			sku,
			name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : `Haas Tooling ${sku}`,
			effectivePrice,
			regularPrice,
			onSale,
			currency,
			salesLabel,
			discontinued: raw.discontinued === true,
		});
	}

	return {
		currentPage: Number(parsed.pagination?.currentPage ?? currentPage),
		totalPages: Number(parsed.pagination?.totalPages ?? 1),
		totalResults: Number(parsed.pagination?.totalResults ?? items.length),
		items,
	};
}

function roundCents(value: number): number {
	return Math.round(value * 100) / 100;
}

const PAGINATION_MARKER = '"pagination":';
const MAX_STREAM_TAIL_BYTES = 2 * 1024 * 1024;

async function parseSearchProductsStream(response: Response): Promise<RawSearchTail> {
	if (!response.body) {
		const text = await response.text();
		const idx = text.indexOf(PAGINATION_MARKER);
		if (idx > 0 && text.includes('"facets":')) {
			return JSON.parse(`{${text.slice(idx)}`) as RawSearchTail;
		}
		return JSON.parse(text) as RawSearchTail;
	}

	const reader = response.body.getReader();
	const decoder = new TextDecoder("utf-8");
	let foundMarker = false;
	let carry = "";
	const tailChunks: string[] = [];
	const fallbackChunks: string[] = [];
	let fallbackBytes = 0;
	let tailBytes = 0;

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			const chunk = decoder.decode(value, { stream: true });

			if (foundMarker) {
				tailBytes += chunk.length;
				if (tailBytes > MAX_STREAM_TAIL_BYTES) {
					throw new Error("searchProducts tail exceeded 2 MB safety limit");
				}
				tailChunks.push(chunk);
				continue;
			}

			// Keep small responses intact in case a test/mock omits `"facets":`
			if (fallbackBytes < 256 * 1024) {
				fallbackChunks.push(chunk);
				fallbackBytes += chunk.length;
			}

			const combined = carry + chunk;
			const markerIdx = combined.indexOf(PAGINATION_MARKER);
			if (markerIdx >= 0) {
				foundMarker = true;
				const tailPart = combined.slice(markerIdx);
				tailBytes += tailPart.length;
				tailChunks.push(tailPart);
				carry = "";
				fallbackChunks.length = 0;
			} else {
				carry = combined.slice(-PAGINATION_MARKER.length);
			}
		}

		const flushed = decoder.decode();
		if (foundMarker) {
			if (flushed) tailChunks.push(flushed);
			return JSON.parse(`{${tailChunks.join("")}`) as RawSearchTail;
		}
		if (flushed && fallbackBytes < 256 * 1024) {
			fallbackChunks.push(flushed);
		}
		return JSON.parse(fallbackChunks.join("")) as RawSearchTail;
	} finally {
		reader.releaseLock();
	}
}

/**
 * Fetches a single product page and extracts structured product details from JSON-LD and meta tags.
 */
export async function fetchProductDetails(
	entry: SitemapEntry,
	discoveredAt: string,
	fetcher: typeof fetch = fetch,
): Promise<ProductInfo> {
	const fallback: ProductInfo = {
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
	};

	try {
		const response = await fetcher(entry.url, {
			headers: {
				"User-Agent": USER_AGENT,
				Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
			},
		});

		if (!response.ok) {
			return fallback;
		}

		const html = await readBoundedText(response, MAX_PRODUCT_HTML_BYTES);
		return parseProductHtml(html, entry, discoveredAt);
	} catch (error) {
		console.error(
			JSON.stringify({
				message: "product enrichment failed",
				sku: entry.sku,
				url: entry.url,
				error: error instanceof Error ? error.message : String(error),
			}),
		);
		return fallback;
	}
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
	if (!response.body) {
		return (await response.text()).slice(0, maxBytes);
	}
	const reader = response.body.getReader();
	const decoder = new TextDecoder("utf-8");
	let bytesRead = 0;
	const chunks: string[] = [];

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			bytesRead += value.byteLength;
			chunks.push(decoder.decode(value, { stream: true }));
			if (bytesRead >= maxBytes) {
				await reader.cancel();
				break;
			}
		}
		chunks.push(decoder.decode());
	} finally {
		reader.releaseLock();
	}

	return chunks.join("");
}

/**
 * Pure HTML parser for Haas Tooling product pages (JSON-LD Product + BreadcrumbList + OG tags).
 */
export function parseProductHtml(
	html: string,
	entry: SitemapEntry,
	discoveredAt: string,
): ProductInfo {
	let name = "";
	let category = "";
	let breadcrumbs: string[] = [];
	let price: string | null = null;
	let currency: string | null = null;
	let availability: string | null = null;
	let description: string | null = null;
	let image: string | null = null;

	const ldRegex = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
	for (const match of html.matchAll(ldRegex)) {
		const rawJson = match[1]?.trim();
		if (!rawJson) continue;
		try {
			const parsed = JSON.parse(rawJson) as unknown;
			const nodes = Array.isArray(parsed) ? parsed : [parsed];
			for (const node of nodes) {
				if (!isRecord(node)) continue;
				const type = node["@type"];

				if (type === "Product") {
					if (typeof node.name === "string" && node.name.trim()) {
						name = decodeHtmlEntities(node.name.trim());
					}
					if (typeof node.category === "string" && node.category.trim()) {
						category = decodeHtmlEntities(node.category.trim());
					}
					if (typeof node.description === "string" && node.description.trim()) {
						description = decodeHtmlEntities(node.description.trim());
					}
					const extractedImage = extractImageUrl(node.image);
					if (extractedImage) {
						image = extractedImage;
					}

					const offer = Array.isArray(node.offers) ? node.offers[0] : node.offers;
					if (isRecord(offer)) {
						const extractedOffer = extractOfferInfo(offer);
						if (extractedOffer.price !== null) price = extractedOffer.price;
						if (extractedOffer.currency !== null) currency = extractedOffer.currency;
						if (extractedOffer.availability !== null) availability = extractedOffer.availability;
					}
				}

				if (type === "BreadcrumbList" && Array.isArray(node.itemListElement)) {
					const items: string[] = [];
					for (const item of node.itemListElement) {
						if (isRecord(item) && typeof item.name === "string") {
							const label = decodeHtmlEntities(item.name.trim());
							if (label && label.toLowerCase() !== "home" && label !== entry.sku) {
								items.push(label);
							}
						}
					}
					if (items.length > 0) {
						breadcrumbs = items;
					}
				}
			}
		} catch {
			// Ignore malformed JSON-LD blocks on page.
		}
	}

	if (!name) {
		const ogTitle = extractMetaContent(html, "property", "og:title");
		const pageTitle = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
		const rawTitle = ogTitle ?? (pageTitle ? decodeHtmlEntities(pageTitle.trim()) : "");
		name = rawTitle.replace(/\s*\|\s*Haas Tooling\s*$/i, "").trim() || `Haas Tooling ${entry.sku}`;
	}

	if (!description) {
		description = extractMetaContent(html, "property", "og:description");
	}

	if (!image) {
		const ogImage = extractMetaContent(html, "property", "og:image");
		if (ogImage && /^https?:\/\//i.test(ogImage)) {
			image = ogImage;
		}
	}

	if (entry.source === "service-part") {
		if (breadcrumbs.length === 0) {
			breadcrumbs = category && category !== "Service Parts" ? ["Service Parts", category] : ["Service Parts"];
		} else if (breadcrumbs[0]?.toLowerCase() !== "service parts") {
			breadcrumbs = ["Service Parts", ...breadcrumbs];
		}
	}

	if (!category) {
		category =
			breadcrumbs[breadcrumbs.length - 1] ??
			(entry.source === "service-part" ? "Service Parts" : "Haas Tooling");
	}

	const stock = extractStockFromHtml(html, entry.sku);

	if (!availability && stock.stockStatus) {
		availability =
			stock.stockStatus === "INSTOCK" ||
			stock.stockStatus === "LOWSTOCK" ||
			stock.stockStatus === "VERYLOWSTOCK"
				? "In Stock"
				: stock.stockStatus === "BACKORDER"
					? "Back Order"
					: stock.stockStatus === "DISCONTINUED"
						? "Discontinued"
						: "Out of Stock";
	}

	return {
		sku: entry.sku,
		url: entry.url,
		name,
		category,
		breadcrumbs,
		price,
		currency,
		availability,
		stockQty: stock.stockQty,
		stockStatus: stock.stockStatus,
		isStockRounded: stock.isStockRounded,
		backorderDate: stock.backorderDate,
		description,
		image,
		source: entry.source,
		discoveredAt,
	};
}

/**
 * Extracts live inventory quantity, stock status, and confirmed backorder availability date
 * from a Haas Tooling product page's embedded SSR state (`stocks` + `eligibleQuantity`).
 */
export function extractStockFromHtml(html: string, sku: string): StockInfo {
	let stockQty: number | null = null;
	let stockStatus: StockStatus | null = null;
	let isStockRounded = false;
	let discontinued = false;
	let backorderDate: string | null = null;

	const stocksMatch = /"stocks"\s*:\s*\[\s*\{([^\]]*?)\}\s*\]/.exec(html);
	if (stocksMatch?.[1]) {
		try {
			const parsed = JSON.parse(`{${stocksMatch[1]}}`) as {
				discontinued?: unknown;
				isValueRounded?: unknown;
				stockLevel?: unknown;
				stockLevelStatus?: unknown;
			};
			if (parsed.discontinued === true) discontinued = true;
			if (parsed.isValueRounded === true) isStockRounded = true;
			if (typeof parsed.stockLevel === "number" && !Number.isNaN(parsed.stockLevel)) {
				stockQty = parsed.stockLevel;
			}
			if (typeof parsed.stockLevelStatus === "string") {
				const up = parsed.stockLevelStatus.trim().toUpperCase();
				if (
					up === "INSTOCK" ||
					up === "LOWSTOCK" ||
					up === "VERYLOWSTOCK" ||
					up === "BACKORDER" ||
					up === "OUTOFSTOCK" ||
					up === "DISCONTINUED"
				) {
					stockStatus = up;
				}
			}
		} catch {
			// Ignore malformed stock block
		}
	}

	if (discontinued) {
		stockStatus = "DISCONTINUED";
	}

	const availMatch = /"data"\s*:\s*\[(\{"eligibleQuantity"[^\]]+?)\]/.exec(html);
	if (availMatch?.[1]) {
		try {
			const rows = JSON.parse(`[${availMatch[1]}]`) as Array<{
				eligibleQuantity?: unknown;
				inStock?: unknown;
				backorder?: unknown;
				availabilityDate?: unknown;
			}>;
			const boRow = rows.find((r) => r.backorder === true);
			if (boRow) {
				if (!stockStatus) stockStatus = "BACKORDER";
				const eligible = typeof boRow.eligibleQuantity === "number" ? boRow.eligibleQuantity : 1;
				if (
					eligible > 0 &&
					typeof boRow.availabilityDate === "number" &&
					Number.isFinite(boRow.availabilityDate) &&
					boRow.availabilityDate > 0
				) {
					backorderDate = new Date(boRow.availabilityDate).toISOString().slice(0, 10);
				}
			} else if (!stockStatus && rows.some((r) => r.inStock === true)) {
				stockStatus = "INSTOCK";
			}
		} catch {
			// Ignore malformed availability block
		}
	}

	return {
		sku,
		stockQty,
		stockStatus,
		isStockRounded,
		backorderDate,
		discontinued,
	};
}

const HAAS_STOCK_LEVELS_URL =
	"https://www.haastooling.com/api/commerce/customsapcc/getStockLevels";
const HAAS_PRODUCT_AVAILABILITY_URL =
	"https://www.haastooling.com/api/commerce/customsapcc/getProductAvailability";

export function normalizeStockStatus(raw: unknown, discontinued: boolean): StockStatus | null {
	if (discontinued) return "DISCONTINUED";
	if (typeof raw !== "string") return null;
	const up = raw.trim().toUpperCase();
	if (
		up === "INSTOCK" ||
		up === "LOWSTOCK" ||
		up === "VERYLOWSTOCK" ||
		up === "BACKORDER" ||
		up === "OUTOFSTOCK" ||
		up === "DISCONTINUED"
	) {
		return up;
	}
	return null;
}

/**
 * Fetches live stock quantity and backorder availability date for a single tracked SKU
 * via Haas Tooling's lightweight JSON stock & availability endpoints (~120 bytes each),
 * with automatic fallback to HTML extraction if the JSON payload omits stock data.
 */
export async function fetchLiveStockForSku(
	sku: string,
	fetcher: typeof fetch = fetch,
): Promise<StockInfo> {
	const empty: StockInfo = {
		sku,
		stockQty: null,
		stockStatus: null,
		isStockRounded: false,
		backorderDate: null,
		discontinued: false,
	};

	try {
		const stockBody = JSON.stringify([{ productList: { products: [sku] } }]);
		const stockRes = await fetcher(
			`${HAAS_STOCK_LEVELS_URL}?body=${encodeURIComponent(stockBody)}`,
			{
				headers: {
					"User-Agent": USER_AGENT,
					Accept: "application/json",
				},
			},
		);

		if (stockRes.ok) {
			const text = await stockRes.text();
			let stockItem: {
				discontinued?: unknown;
				isValueRounded?: unknown;
				stockLevel?: unknown;
				stockLevelStatus?: unknown;
			} | null = null;
			try {
				const parsed = JSON.parse(text) as {
					data?: { stocks?: Array<Record<string, unknown>> };
					stocks?: Array<Record<string, unknown>>;
				};
				const list = parsed.data?.stocks ?? parsed.stocks;
				if (Array.isArray(list) && list.length > 0 && isRecord(list[0])) {
					stockItem = list[0];
				}
			} catch {
				// Non-JSON response (e.g. HTML mock); fall back to HTML parser below
				return extractStockFromHtml(text, sku);
			}

			if (stockItem) {
				const discontinued = stockItem.discontinued === true;
				const isStockRounded = stockItem.isValueRounded === true;
				const stockQty =
					typeof stockItem.stockLevel === "number" && !Number.isNaN(stockItem.stockLevel)
						? stockItem.stockLevel
						: null;
				const stockStatus = normalizeStockStatus(stockItem.stockLevelStatus, discontinued);
				let backorderDate: string | null = null;

				if (stockStatus === "BACKORDER") {
					backorderDate = await fetchBackorderDateForSku(sku, fetcher);
				}

				return {
					sku,
					stockQty,
					stockStatus,
					isStockRounded,
					backorderDate,
					discontinued,
				};
			}
		}
	} catch {
		// Fall through to empty
	}

	return empty;
}

export async function fetchBackorderDateForSku(
	sku: string,
	fetcher: typeof fetch = fetch,
): Promise<string | null> {
	try {
		const body = JSON.stringify([{ productAvailabilityRequest: { productCode: sku, quantity: 1 } }]);
		const res = await fetcher(
			`${HAAS_PRODUCT_AVAILABILITY_URL}?body=${encodeURIComponent(body)}`,
			{
				headers: {
					"User-Agent": USER_AGENT,
					Accept: "application/json",
				},
			},
		);
		if (!res.ok) return null;
		const parsed = (await res.json()) as {
			data?: Array<{
				eligibleQuantity?: unknown;
				backorder?: unknown;
				availabilityDate?: unknown;
			}>;
		};
		const rows = Array.isArray(parsed.data) ? parsed.data : [];
		const boRow = rows.find((r) => r.backorder === true);
		if (!boRow) return null;
		const eligible = typeof boRow.eligibleQuantity === "number" ? boRow.eligibleQuantity : 1;
		if (
			eligible > 0 &&
			typeof boRow.availabilityDate === "number" &&
			Number.isFinite(boRow.availabilityDate) &&
			boRow.availabilityDate > 0
		) {
			return new Date(boRow.availabilityDate).toISOString().slice(0, 10);
		}
		return null;
	} catch {
		return null;
	}
}

function extractOfferInfo(offer: Record<string, unknown>): {
	price: string | null;
	currency: string | null;
	availability: string | null;
} {
	let price: string | null = null;
	let currency: string | null = null;
	let availability: string | null = null;

	if (typeof offer.price === "number" || (typeof offer.price === "string" && offer.price.trim())) {
		price = formatPrice(offer.price);
	}
	if (typeof offer.priceCurrency === "string" && offer.priceCurrency.trim()) {
		currency = offer.priceCurrency.trim();
	}

	if (!price && Array.isArray(offer.priceSpecification)) {
		for (const spec of offer.priceSpecification) {
			if (!isRecord(spec)) continue;
			if (
				typeof spec.price === "number" ||
				(typeof spec.price === "string" && spec.price.trim())
			) {
				price = formatPrice(spec.price);
				if (typeof spec.priceCurrency === "string" && spec.priceCurrency.trim()) {
					currency = spec.priceCurrency.trim();
				}
				break;
			}
		}
	}

	if (typeof offer.availability === "string" && offer.availability.trim()) {
		const rawAvail = offer.availability.split("/").pop() ?? offer.availability;
		availability = rawAvail.replace(/([a-z])([A-Z])/g, "$1 $2").trim();
	}

	return { price, currency, availability };
}

function formatPrice(raw: number | string): string {
	const num = typeof raw === "number" ? raw : Number.parseFloat(raw);
	if (!Number.isNaN(num)) {
		return num.toFixed(2);
	}
	return String(raw).trim();
}

function extractImageUrl(imageField: unknown): string | null {
	if (typeof imageField === "string" && /^https?:\/\//i.test(imageField.trim())) {
		return imageField.trim();
	}
	if (Array.isArray(imageField)) {
		for (const item of imageField) {
			const nested = extractImageUrl(item);
			if (nested) return nested;
		}
	}
	return null;
}

function extractMetaContent(html: string, attrName: string, attrValue: string): string | null {
	const escaped = attrValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const patternA = new RegExp(
		`<meta[^>]+${attrName}=["']${escaped}["'][^>]+content=["']([^"']*)["'][^>]*>`,
		"i",
	);
	const patternB = new RegExp(
		`<meta[^>]+content=["']([^"']*)["'][^>]+${attrName}=["']${escaped}["'][^>]*>`,
		"i",
	);
	const raw = patternA.exec(html)?.[1] ?? patternB.exec(html)?.[1];
	if (!raw || !raw.trim()) return null;
	return decodeHtmlEntities(raw.trim());
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeXmlEntities(text: string): string {
	return text
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'");
}

function decodeHtmlEntities(text: string): string {
	return decodeXmlEntities(text)
		.replace(/&#39;/g, "'")
		.replace(/&#x27;/gi, "'")
		.replace(/&nbsp;/g, " ")
		.replace(/&#(\d+);/g, (_match, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)));
}
