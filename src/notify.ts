import { formatLocalTime } from "./schedule.ts";
import { escapeHtml } from "./ui.ts";
import {
	getOptionalVar,
	type ChannelResult,
	type PriceChange,
	type ProductInfo,
} from "./types.ts";

export interface NotifyOptions {
	timeZone: string;
	isTest?: boolean;
	fetcher?: typeof fetch;
}

export function formatPriceDisplay(product: ProductInfo): string {
	if (!product.price) return "Check site";
	const symbol = product.currency === "USD" || !product.currency ? "$" : `${product.currency} `;
	return `${symbol}${product.price}`;
}

export async function dispatchNotifications(
	env: Env,
	products: ProductInfo[],
	options: NotifyOptions,
): Promise<ChannelResult[]> {
	const fetcher = options.fetcher ?? fetch;
	const tasks: Array<Promise<ChannelResult>> = [
		sendEmailNotification(env, products, options, fetcher),
		sendDiscordNotification(env, products, options, fetcher),
		sendSlackNotification(env, products, options, fetcher),
	];

	const settled = await Promise.all(tasks);
	return settled;
}

async function sendEmailNotification(
	env: Env,
	products: ProductInfo[],
	options: NotifyOptions,
	fetcher: typeof fetch,
): Promise<ChannelResult> {
	const apiKey = getOptionalVar(env, "RESEND_API_KEY");
	const toRaw = getOptionalVar(env, "EMAIL_TO") ?? env.EMAIL_TO.trim();
	const from = getOptionalVar(env, "EMAIL_FROM") ?? env.EMAIL_FROM.trim();

	if (!apiKey || !toRaw) {
		return {
			channel: "email",
			status: "skipped",
			detail: !apiKey ? "RESEND_API_KEY not configured" : "EMAIL_TO not configured",
		};
	}

	const recipients = toRaw
		.split(",")
		.map((addr) => addr.trim())
		.filter(Boolean);
	if (recipients.length === 0) {
		return { channel: "email", status: "skipped", detail: "EMAIL_TO empty" };
	}

	const count = products.length;
	const prefix = options.isTest ? "[TEST] " : "";
	const subject =
		count === 1
			? `${prefix}New Haas Tooling Product: ${products[0].name} (${products[0].sku})`
			: `${prefix}${count} New Haas Tooling Products Posted`;

	const cardsHtml = products
		.slice(0, 40)
		.map((p) => {
			const trail = p.breadcrumbs.length > 0 ? p.breadcrumbs.join(" › ") : p.category;
			const price = formatPriceDisplay(p);
			const avail = p.availability ? ` · ${escapeHtml(p.availability)}` : "";
			return `
        <tr>
          <td style="padding:14px 16px;border-bottom:1px solid #262626;">
            <div style="font-size:12px;color:#a3a3a3;margin-bottom:4px;">${escapeHtml(trail)}</div>
            <div style="font-size:16px;font-weight:600;margin-bottom:6px;">
              <a href="${escapeHtml(p.url)}" style="color:#f87171;text-decoration:none;">${escapeHtml(p.name)}</a>
            </div>
            <div style="font-size:13px;color:#d4d4d4;">
              SKU: <strong>${escapeHtml(p.sku)}</strong> &nbsp;|&nbsp; Price: <strong>${escapeHtml(price)}</strong>${avail}
            </div>
            ${p.description ? `<div style="font-size:13px;color:#a3a3a3;margin-top:6px;">${escapeHtml(p.description)}</div>` : ""}
          </td>
        </tr>`;
		})
		.join("");

	const overflowNote =
		count > 40
			? `<p style="color:#a3a3a3;font-size:13px;">Showing 40 of ${count} newly listed products.</p>`
			: "";

	const html = `<!doctype html>
<html>
  <body style="margin:0;padding:24px;background:#0a0a0a;color:#fafafa;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
    <div style="max-width:640px;margin:0 auto;background:#141414;border:1px solid #262626;border-radius:10px;overflow:hidden;">
      <div style="padding:20px 24px;background:#dc2626;color:#ffffff;">
        <div style="font-size:12px;text-transform:uppercase;letter-spacing:0.08em;opacity:0.9;">Haas Tooling Monitor</div>
        <h1 style="margin:6px 0 0;font-size:20px;line-height:1.3;">${escapeHtml(subject)}</h1>
      </div>
      <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">
        ${cardsHtml}
      </table>
      <div style="padding:16px 24px;font-size:12px;color:#a3a3a3;">
        ${overflowNote}
        Detected ${escapeHtml(formatLocalTime(products[0].discoveredAt, options.timeZone))} (${escapeHtml(options.timeZone)}).
      </div>
    </div>
  </body>
</html>`;

	const textLines = [
		subject,
		"=".repeat(subject.length),
		"",
		...products.slice(0, 40).map((p) => {
			const trail = p.breadcrumbs.length > 0 ? p.breadcrumbs.join(" > ") : p.category;
			return [
				`${p.name} (SKU: ${p.sku})`,
				`  Category: ${trail}`,
				`  Price: ${formatPriceDisplay(p)}${p.availability ? ` | ${p.availability}` : ""}`,
				`  Link: ${p.url}`,
				"",
			].join("\n");
		}),
	];
	if (count > 40) {
		textLines.push(`...and ${count - 40} more products.`);
	}

	try {
		const response = await fetcher("https://api.resend.com/emails", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiKey}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				from,
				to: recipients,
				subject,
				html,
				text: textLines.join("\n"),
			}),
		});

		if (!response.ok) {
			const errBody = await response.text();
			return {
				channel: "email",
				status: "error",
				detail: `Resend HTTP ${response.status}: ${errBody.slice(0, 200)}`,
			};
		}

		return { channel: "email", status: "sent", detail: `Sent to ${recipients.length} recipient(s)` };
	} catch (error) {
		return {
			channel: "email",
			status: "error",
			detail: error instanceof Error ? error.message : String(error),
		};
	}
}

async function sendDiscordNotification(
	env: Env,
	products: ProductInfo[],
	options: NotifyOptions,
	fetcher: typeof fetch,
): Promise<ChannelResult> {
	const webhookUrl = getOptionalVar(env, "DISCORD_WEBHOOK_URL");
	if (!webhookUrl) {
		return { channel: "discord", status: "skipped", detail: "DISCORD_WEBHOOK_URL not configured" };
	}

	const prefix = options.isTest ? "[TEST] " : "";
	const capped = products.slice(0, 30);
	const batchSize = 10;

	try {
		for (let i = 0; i < capped.length; i += batchSize) {
			const batch = capped.slice(i, i + batchSize);
			const content =
				i === 0
					? `${prefix}**${products.length} new Haas Tooling product${products.length === 1 ? "" : "s"} posted!**`
					: undefined;

			const embeds = batch.map((p) => ({
				title: p.name.slice(0, 256),
				url: p.url,
				color: 0xdc2626,
				fields: [
					{ name: "SKU", value: `\`${p.sku}\``, inline: true },
					{ name: "Price", value: formatPriceDisplay(p), inline: true },
					{ name: "Availability", value: p.availability ?? "See site", inline: true },
					{
						name: "Category",
						value: (p.breadcrumbs.length > 0 ? p.breadcrumbs.join(" › ") : p.category).slice(0, 200),
						inline: false,
					},
				],
				...(p.image ? { thumbnail: { url: p.image } } : {}),
				timestamp: p.discoveredAt,
			}));

			const response = await fetcher(webhookUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					username: "Haas Tooling Monitor",
					content,
					embeds,
				}),
			});

			if (!response.ok) {
				const errBody = await response.text();
				return {
					channel: "discord",
					status: "error",
					detail: `Discord HTTP ${response.status}: ${errBody.slice(0, 200)}`,
				};
			}
		}

		return {
			channel: "discord",
			status: "sent",
			detail: `Posted ${capped.length} embed(s)`,
		};
	} catch (error) {
		return {
			channel: "discord",
			status: "error",
			detail: error instanceof Error ? error.message : String(error),
		};
	}
}

async function sendSlackNotification(
	env: Env,
	products: ProductInfo[],
	options: NotifyOptions,
	fetcher: typeof fetch,
): Promise<ChannelResult> {
	const webhookUrl = getOptionalVar(env, "SLACK_WEBHOOK_URL");
	if (!webhookUrl) {
		return { channel: "slack", status: "skipped", detail: "SLACK_WEBHOOK_URL not configured" };
	}

	const prefix = options.isTest ? "[TEST] " : "";
	const capped = products.slice(0, 20);
	const headerText = `${prefix}${products.length} New Haas Tooling Product${products.length === 1 ? "" : "s"}`;

	const blocks: Array<Record<string, unknown>> = [
		{
			type: "header",
			text: { type: "plain_text", text: headerText.slice(0, 150) },
		},
	];

	for (const p of capped) {
		const trail = p.breadcrumbs.length > 0 ? p.breadcrumbs.join(" › ") : p.category;
		blocks.push({
			type: "section",
			text: {
				type: "mrkdwn",
				text: `*<${p.url}|${escapeSlackMrkdwn(p.name)}>*\nSKU: \`${p.sku}\`  |  Price: *${formatPriceDisplay(p)}*${p.availability ? `  |  ${p.availability}` : ""}\n_${escapeSlackMrkdwn(trail)}_`,
			},
		});
	}

	if (products.length > capped.length) {
		blocks.push({
			type: "context",
			elements: [
				{
					type: "mrkdwn",
					text: `Showing ${capped.length} of ${products.length} new products. Check your monitor dashboard for the full list.`,
				},
			],
		});
	}

	try {
		const response = await fetcher(webhookUrl, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				text: headerText,
				blocks,
			}),
		});

		if (!response.ok) {
			const errBody = await response.text();
			return {
				channel: "slack",
				status: "error",
				detail: `Slack HTTP ${response.status}: ${errBody.slice(0, 200)}`,
			};
		}

		return { channel: "slack", status: "sent", detail: `Posted ${capped.length} product(s)` };
	} catch (error) {
		return {
			channel: "slack",
			status: "error",
			detail: error instanceof Error ? error.message : String(error),
		};
	}
}

function escapeSlackMrkdwn(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function formatMoney(amount: string, currency: string): string {
	const num = Number.parseFloat(amount);
	const formatted = Number.isNaN(num)
		? amount
		: num.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
	const sym = !currency || currency === "USD" ? "$" : `${currency} `;
	return `${sym}${formatted}`;
}

function formatDeltaText(c: PriceChange): string {
	const sign = c.delta > 0 ? "+" : "-";
	const absVal = Math.abs(c.delta).toLocaleString("en-US", {
		minimumFractionDigits: 2,
		maximumFractionDigits: 2,
	});
	const sym = !c.currency || c.currency === "USD" ? "$" : `${c.currency} `;
	const pct = `${c.deltaPercent > 0 ? "+" : ""}${c.deltaPercent.toFixed(1)}%`;
	return `${sign}${sym}${absVal} (${pct})`;
}

function formatKindLabel(kind: PriceChange["kind"]): string {
	switch (kind) {
		case "new_sale":
			return "New Sale";
		case "sale_ended":
			return "Sale Ended";
		case "price_drop":
			return "Price Drop";
		case "price_increase":
			return "Price Increase";
	}
}

export async function dispatchPriceChangeNotifications(
	env: Env,
	changes: PriceChange[],
	options: NotifyOptions,
): Promise<ChannelResult[]> {
	const fetcher = options.fetcher ?? fetch;
	return Promise.all([
		sendPriceEmailNotification(env, changes, options, fetcher),
		sendPriceDiscordNotification(env, changes, options, fetcher),
		sendPriceSlackNotification(env, changes, options, fetcher),
	]);
}

async function sendPriceEmailNotification(
	env: Env,
	changes: PriceChange[],
	options: NotifyOptions,
	fetcher: typeof fetch,
): Promise<ChannelResult> {
	const apiKey = getOptionalVar(env, "RESEND_API_KEY");
	const toRaw = getOptionalVar(env, "EMAIL_TO") ?? env.EMAIL_TO.trim();
	const from = getOptionalVar(env, "EMAIL_FROM") ?? env.EMAIL_FROM.trim();

	if (!apiKey || !toRaw) {
		return {
			channel: "email",
			status: "skipped",
			detail: !apiKey ? "RESEND_API_KEY not configured" : "EMAIL_TO not configured",
		};
	}

	const recipients = toRaw
		.split(",")
		.map((a) => a.trim())
		.filter(Boolean);
	if (recipients.length === 0) {
		return { channel: "email", status: "skipped", detail: "EMAIL_TO empty" };
	}

	const drops = changes.filter((c) => c.direction === "drop").length;
	const increases = changes.length - drops;
	const prefix = options.isTest ? "[TEST] " : "";
	const subject =
		changes.length === 1
			? `${prefix}Haas Price ${changes[0].direction === "drop" ? "Drop" : "Increase"}: ${changes[0].name} (${changes[0].sku})`
			: `${prefix}${changes.length} Haas Tooling Price Changes (${drops} drop${drops === 1 ? "" : "s"}, ${increases} increase${increases === 1 ? "" : "s"})`;

	const rowsHtml = changes
		.slice(0, 50)
		.map((c) => {
			const trail = c.breadcrumbs.length > 0 ? c.breadcrumbs.join(" › ") : c.category;
			const color = c.direction === "drop" ? "#4ade80" : "#fbbf24";
			return `
        <tr>
          <td style="padding:12px 16px;border-bottom:1px solid #262626;">
            <div style="font-size:12px;color:#a3a3a3;margin-bottom:3px;">${escapeHtml(trail)} · <span style="color:${color};font-weight:600;">${escapeHtml(formatKindLabel(c.kind))}</span></div>
            <div style="font-size:15px;font-weight:600;margin-bottom:5px;">
              <a href="${escapeHtml(c.url)}" style="color:#f87171;text-decoration:none;">${escapeHtml(c.name)}</a>
            </div>
            <div style="font-size:13px;color:#d4d4d4;">
              SKU: <strong>${escapeHtml(c.sku)}</strong> &nbsp;|&nbsp;
              <span style="text-decoration:line-through;color:#a3a3a3;">${escapeHtml(formatMoney(c.oldPrice, c.currency))}</span>
              &nbsp;→&nbsp;
              <strong>${escapeHtml(formatMoney(c.newPrice, c.currency))}</strong>
              &nbsp;<span style="color:${color};font-weight:600;">${escapeHtml(formatDeltaText(c))}</span>
            </div>
          </td>
        </tr>`;
		})
		.join("");

	const overflow =
		changes.length > 50
			? `<p style="color:#a3a3a3;font-size:13px;">Showing 50 of ${changes.length} price changes. View the full list on your dashboard.</p>`
			: "";

	const html = `<!doctype html>
<html>
  <body style="margin:0;padding:24px;background:#0a0a0a;color:#fafafa;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
    <div style="max-width:660px;margin:0 auto;background:#141414;border:1px solid #262626;border-radius:10px;overflow:hidden;">
      <div style="padding:20px 24px;background:#18181b;border-bottom:2px solid #dc2626;">
        <div style="font-size:12px;text-transform:uppercase;letter-spacing:0.08em;color:#f87171;">Haas Tooling Price Monitor</div>
        <h1 style="margin:6px 0 0;font-size:20px;line-height:1.3;color:#ffffff;">${escapeHtml(subject)}</h1>
      </div>
      <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">
        ${rowsHtml}
      </table>
      <div style="padding:16px 24px;font-size:12px;color:#a3a3a3;">
        ${overflow}
        Detected ${escapeHtml(formatLocalTime(changes[0].detectedAt, options.timeZone))} (${escapeHtml(options.timeZone)}).
      </div>
    </div>
  </body>
</html>`;

	const textLines = [
		subject,
		"=".repeat(subject.length),
		"",
		...changes.slice(0, 50).map((c) => {
			const trail = c.breadcrumbs.length > 0 ? c.breadcrumbs.join(" > ") : c.category;
			return [
				`[${formatKindLabel(c.kind)}] ${c.name} (SKU: ${c.sku})`,
				`  Category: ${trail}`,
				`  Price: ${formatMoney(c.oldPrice, c.currency)} -> ${formatMoney(c.newPrice, c.currency)} (${formatDeltaText(c)})`,
				`  Link: ${c.url}`,
				"",
			].join("\n");
		}),
	];

	try {
		const response = await fetcher("https://api.resend.com/emails", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiKey}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				from,
				to: recipients,
				subject,
				html,
				text: textLines.join("\n"),
			}),
		});

		if (!response.ok) {
			const errBody = await response.text();
			return {
				channel: "email",
				status: "error",
				detail: `Resend HTTP ${response.status}: ${errBody.slice(0, 200)}`,
			};
		}

		return { channel: "email", status: "sent", detail: `Sent to ${recipients.length} recipient(s)` };
	} catch (error) {
		return {
			channel: "email",
			status: "error",
			detail: error instanceof Error ? error.message : String(error),
		};
	}
}

async function sendPriceDiscordNotification(
	env: Env,
	changes: PriceChange[],
	options: NotifyOptions,
	fetcher: typeof fetch,
): Promise<ChannelResult> {
	const webhookUrl = getOptionalVar(env, "DISCORD_WEBHOOK_URL");
	if (!webhookUrl) {
		return { channel: "discord", status: "skipped", detail: "DISCORD_WEBHOOK_URL not configured" };
	}

	const prefix = options.isTest ? "[TEST] " : "";
	const drops = changes.filter((c) => c.direction === "drop").length;
	const increases = changes.length - drops;
	const capped = changes.slice(0, 30);
	const batchSize = 10;

	try {
		for (let i = 0; i < capped.length; i += batchSize) {
			const batch = capped.slice(i, i + batchSize);
			const content =
				i === 0
					? `${prefix}**${changes.length} Haas Tooling price change${changes.length === 1 ? "" : "s"}** (${drops} drop${drops === 1 ? "" : "s"}, ${increases} increase${increases === 1 ? "" : "s"})`
					: undefined;

			const embeds = batch.map((c) => ({
				title: c.name.slice(0, 256),
				url: c.url,
				color: c.direction === "drop" ? 0x16a34a : 0xf59e0b,
				fields: [
					{ name: "SKU", value: `\`${c.sku}\``, inline: true },
					{ name: "Type", value: formatKindLabel(c.kind), inline: true },
					{
						name: "Price Change",
						value: `~~${formatMoney(c.oldPrice, c.currency)}~~ → **${formatMoney(c.newPrice, c.currency)}** (${formatDeltaText(c)})`,
						inline: false,
					},
					{
						name: "Category",
						value: (c.breadcrumbs.length > 0 ? c.breadcrumbs.join(" › ") : c.category).slice(0, 200),
						inline: false,
					},
				],
				timestamp: c.detectedAt,
			}));

			const response = await fetcher(webhookUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					username: "Haas Tooling Price Monitor",
					content,
					embeds,
				}),
			});

			if (!response.ok) {
				const errBody = await response.text();
				return {
					channel: "discord",
					status: "error",
					detail: `Discord HTTP ${response.status}: ${errBody.slice(0, 200)}`,
				};
			}
		}

		return { channel: "discord", status: "sent", detail: `Posted ${capped.length} embed(s)` };
	} catch (error) {
		return {
			channel: "discord",
			status: "error",
			detail: error instanceof Error ? error.message : String(error),
		};
	}
}

async function sendPriceSlackNotification(
	env: Env,
	changes: PriceChange[],
	options: NotifyOptions,
	fetcher: typeof fetch,
): Promise<ChannelResult> {
	const webhookUrl = getOptionalVar(env, "SLACK_WEBHOOK_URL");
	if (!webhookUrl) {
		return { channel: "slack", status: "skipped", detail: "SLACK_WEBHOOK_URL not configured" };
	}

	const prefix = options.isTest ? "[TEST] " : "";
	const drops = changes.filter((c) => c.direction === "drop").length;
	const increases = changes.length - drops;
	const capped = changes.slice(0, 20);
	const headerText = `${prefix}${changes.length} Haas Tooling Price Change${changes.length === 1 ? "" : "s"} (${drops} drop${drops === 1 ? "" : "s"}, ${increases} increase${increases === 1 ? "" : "s"})`;

	const blocks: Array<Record<string, unknown>> = [
		{
			type: "header",
			text: { type: "plain_text", text: headerText.slice(0, 150) },
		},
	];

	for (const c of capped) {
		const trail = c.breadcrumbs.length > 0 ? c.breadcrumbs.join(" › ") : c.category;
		blocks.push({
			type: "section",
			text: {
				type: "mrkdwn",
				text: `*<${c.url}|${escapeSlackMrkdwn(c.name)}>*\nSKU: \`${c.sku}\`  |  *${formatKindLabel(c.kind)}*: ~${formatMoney(c.oldPrice, c.currency)}~ → *${formatMoney(c.newPrice, c.currency)}* (${formatDeltaText(c)})\n_${escapeSlackMrkdwn(trail)}_`,
			},
		});
	}

	if (changes.length > capped.length) {
		blocks.push({
			type: "context",
			elements: [
				{
					type: "mrkdwn",
					text: `Showing ${capped.length} of ${changes.length} price changes. View the full list on your monitor dashboard.`,
				},
			],
		});
	}

	try {
		const response = await fetcher(webhookUrl, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ text: headerText, blocks }),
		});

		if (!response.ok) {
			const errBody = await response.text();
			return {
				channel: "slack",
				status: "error",
				detail: `Slack HTTP ${response.status}: ${errBody.slice(0, 200)}`,
			};
		}

		return { channel: "slack", status: "sent", detail: `Posted ${capped.length} change(s)` };
	} catch (error) {
		return {
			channel: "slack",
			status: "error",
			detail: error instanceof Error ? error.message : String(error),
		};
	}
}
