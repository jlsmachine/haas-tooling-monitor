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
		// Fires at the top of 12/13, 16/17, and 20/21 UTC to cover 8 AM, 12 PM, and 4 PM
		// Eastern across both EST (UTC-5) and EDT (UTC-4). The scheduled() handler checks
		// the exact local hour in TIMEZONE so it executes strictly at 8:00, 12:00, and 16:00.
		triggers: [triggers.scheduled({ schedule: "0 12,13,16,17,20,21 * * *" })],
		env: {
			CATALOG_KV: bindings.kv(),
			TIMEZONE: bindings.text("America/New_York"),
			CHECK_HOURS: bindings.text("8,12,16"),
			SITEMAP_URL: bindings.text("https://www.haastooling.com/sitemaps/product-sitemap-en.xml"),
			SERVICE_PARTS_SITEMAP_URL: bindings.text(
				"https://www.haastooling.com/sitemaps/service-parts-sitemap-en.xml",
			),
			INCLUDE_SERVICE_PARTS: bindings.text("false"),
			CATEGORY_FILTER: bindings.text(""),
			EMAIL_FROM: bindings.text("Haas Tooling Monitor <onboarding@resend.dev>"),
			EMAIL_TO: bindings.text(""),
		},
	},
});
