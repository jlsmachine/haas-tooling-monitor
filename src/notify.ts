import { formatLocalTime } from "./schedule.ts";
import { escapeHtml } from "./ui.ts";
import { getOptionalVar, type ChannelResult, type ProductInfo } from "./types.ts";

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
