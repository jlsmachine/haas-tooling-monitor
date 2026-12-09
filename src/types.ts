export interface ProductInfo {
	sku: string;
	url: string;
	name: string;
	category: string;
	breadcrumbs: string[];
	price: string | null;
	currency: string | null;
	availability: string | null;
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

export interface CatalogSkuItem {
	sku: string;
	prefix: string;
	url: string;
	isNew: boolean;
	product: ProductInfo | null;
}

export interface CatalogSkusPage {
	total: number;
	filteredTotal: number;
	page: number;
	limit: number;
	totalPages: number;
	prefix: string;
	query: string;
	sort: "asc" | "desc" | "new_first";
	prefixes: SkuPrefixCount[];
	items: CatalogSkuItem[];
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
