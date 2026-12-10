export type StockStatus =
	| "INSTOCK"
	| "LOWSTOCK"
	| "VERYLOWSTOCK"
	| "BACKORDER"
	| "OUTOFSTOCK"
	| "DISCONTINUED";

export type CatalogStatusFilter = "in_stock" | "backorder" | "discontinued" | "on_sale";

export interface CatalogStatusCounts {
	in_stock: number;
	backorder: number;
	discontinued: number;
	on_sale: number;
}

export interface StockInfo {
	sku: string;
	stockQty: number | null;
	stockStatus: StockStatus | null;
	isStockRounded?: boolean;
	backorderDate: string | null;
	discontinued: boolean;
}

export interface ProductInfo {
	sku: string;
	url: string;
	name: string;
	category: string;
	breadcrumbs: string[];
	price: string | null;
	currency: string | null;
	availability: string | null;
	stockQty?: number | null;
	stockStatus?: StockStatus | null;
	isStockRounded?: boolean;
	backorderDate?: string | null;
	description: string | null;
	image: string | null;
	source: "product" | "service-part";
	discoveredAt: string;
}

export interface ChannelResult {
	channel: "email" | "discord" | "slack";
	status: "sent" | "skipped" | "error";
	detail?: string;
}

export type TriggerType = "cron" | "manual";

export interface RunSummary {
	id?: string;
	timestamp: string;
	trigger?: TriggerType;
	status: "initialized" | "no_changes" | "new_products" | "skipped_hour" | "error";
	totalSkus: number;
	newCount: number;
	matchedCount: number;
	durationMs?: number;
	notifiedChannels: ChannelResult[];
	error?: string;
	dryRun?: boolean;
}

export interface TrackedJob {
	id: string;
	timestamp: string;
	trigger: TriggerType;
	status: "new_products" | "error";
	totalSkus: number;
	newCount: number;
	matchedCount: number;
	durationMs?: number;
	notifiedChannels: ChannelResult[];
	error?: string;
	products: ProductInfo[];
}

export interface SkuPrefixCount {
	prefix: string;
	count: number;
}

export interface CategoryCount {
	name: string;
	topCategory: string;
	count: number;
}

export interface TopCategoryCount {
	name: string;
	count: number;
}

export interface CatalogCategoryDef {
	name: string;
	topCategory: string;
	trail: string[];
}

export interface CompactCatalogRecord {
	s: string;
	n: string;
	ci: number;
	p: string | null;
	u: string | null;
	a: string | null;
	st?: StockStatus | null;
	sq?: number | null;
	sr?: boolean;
	bd?: string | null;
}

export interface CompactStockPatch {
	st: StockStatus | null;
	sq: number | null;
	sr?: boolean;
	bd?: string | null;
}

export interface CatalogIndex {
	updatedAt: string;
	categories: CatalogCategoryDef[];
	items: CompactCatalogRecord[];
}

export interface PricingBreakdown {
	originalPrice: string | null;
	salePrice: string | null;
	saleSavingsPct: number | null;
	winnersCirclePrice: string | null;
	winnersCircleSavingsPct: number | null;
}

export interface CatalogSkuItem {
	sku: string;
	prefix: string;
	url: string;
	isNew: boolean;
	name: string;
	category: string;
	topCategory: string;
	breadcrumbs: string[];
	price: string | null;
	originalPrice: string | null;
	salePrice: string | null;
	saleSavingsPct: number | null;
	winnersCirclePrice: string | null;
	winnersCircleSavingsPct: number | null;
	onSale: boolean;
	currency: string | null;
	availability: string | null;
	stockQty: number | null;
	stockStatus: StockStatus | null;
	isStockRounded?: boolean;
	backorderDate: string | null;
	product: ProductInfo | null;
}

export type CatalogSort = "asc" | "desc" | "new_first" | "price_asc" | "price_desc" | "savings_desc";

export interface CatalogSkusPage {
	total: number;
	populatedCount: number;
	catalogUpdatedAt: string | null;
	filteredTotal: number;
	page: number;
	limit: number;
	totalPages: number;
	topCategory: string;
	category: string;
	prefix: string;
	query: string;
	sort: CatalogSort;
	statuses: CatalogStatusFilter[];
	statusCounts: CatalogStatusCounts;
	topCategories: TopCategoryCount[];
	categories: CategoryCount[];
	prefixes: SkuPrefixCount[];
	items: CatalogSkuItem[];
}

/**
 * Compact per-SKU price tuple stored in KV: [effectivePrice, regularPrice, onSale (0|1)]
 */
export type PriceSnapshotEntry = [number, number, 0 | 1];

export type PriceChangeKind = "new_sale" | "sale_ended" | "price_drop" | "price_increase";

export interface PriceChange {
	sku: string;
	name: string;
	url: string;
	category: string;
	topCategory: string;
	breadcrumbs: string[];
	oldPrice: string;
	newPrice: string;
	regularPrice: string | null;
	delta: number;
	deltaPercent: number;
	direction: "drop" | "increase";
	kind: PriceChangeKind;
	currency: string;
	watched: boolean;
	detectedAt: string;
}

export interface PriceSweepState {
	sweepId: string;
	startedAt: string;
	nextPage: number;
	totalPages: number | null;
	collected: Record<string, PriceSnapshotEntry>;
}

export interface PriceRunSummary {
	timestamp: string;
	status: "initialized" | "no_changes" | "price_changes" | "in_progress" | "error";
	scannedSkus: number;
	changeCount: number;
	matchedAlertCount: number;
	dropsCount: number;
	increasesCount: number;
	pagesCompleted?: number;
	totalPages?: number;
	notifiedChannels: ChannelResult[];
	error?: string;
}

export interface PriceWatchlist {
	skus: string[];
	categories: string[];
	updatedAt: string;
}

export interface CheckOptions {
	dryRun?: boolean;
	force?: boolean;
	trigger?: TriggerType;
	now?: Date;
	fetcher?: typeof fetch;
}

export interface OptionalRuntimeSecrets {
	RESEND_API_KEY?: string;
	DISCORD_WEBHOOK_URL?: string;
	SLACK_WEBHOOK_URL?: string;
	ADMIN_TOKEN?: string;
	EMAIL_TO?: string;
	EMAIL_FROM?: string;
}

export function getOptionalVar(env: object, key: keyof OptionalRuntimeSecrets): string | undefined {
	const value = (env as Record<string, unknown>)[key];
	if (typeof value === "string" && value.trim().length > 0) {
		return value.trim();
	}
	return undefined;
}
