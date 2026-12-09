import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "haas-tooling-monitor",
		compatibilityDate: "2026-12-01",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint,
		observability: {
			enabled: true,
			logs: {
				enabled: true,
				headSamplingRate: 1,
			},
			traces: {
				enabled: true,
				headSamplingRate: 0.1,
			},
		},
		// Trigger 1: Top-of-hour check for new products & service parts at 8 AM, 12 PM, 4 PM Eastern (EST/EDT).
		// Trigger 2: 6 lightweight chunked ticks (7:05–7:55 AM Eastern across EST/EDT) that scan all ~11,000
		// catalog prices and finish right before the 8:00 AM check.
		triggers: [
			triggers.scheduled({ schedule: "0 12,13,16,17,20,21 * * *" }),
			triggers.scheduled({ schedule: "5,15,25,35,45,55 11,12 * * *" }),
		],
		env: {
			CATALOG_KV: bindings.kv(),
			TIMEZONE: bindings.text("America/New_York"),
			CHECK_HOURS: bindings.text("8,12,16"),
			PRICE_SCAN_HOUR: bindings.text("7"),
			SITEMAP_URL: bindings.text("https://www.haastooling.com/sitemaps/product-sitemap-en.xml"),
			SERVICE_PARTS_SITEMAP_URL: bindings.text(
				"https://www.haastooling.com/api/commerce/product/searchProducts",
			),
			SEARCH_PRODUCTS_URL: bindings.text(
				"https://www.haastooling.com/api/commerce/product/searchProducts",
			),
			INCLUDE_SERVICE_PARTS: bindings.text("true"),
			CATEGORY_FILTER: bindings.text(""),
			PRICE_ALERT_CATEGORIES: bindings.text(""),
			PRICE_ALERT_SKUS: bindings.text(""),
			WINNERS_CIRCLE_DISCOUNT_PCT: bindings.text("10"),
			EMAIL_FROM: bindings.text("Haas Tooling Monitor <onboarding@resend.dev>"),
			EMAIL_TO: bindings.text(""),
		},
	},
});
