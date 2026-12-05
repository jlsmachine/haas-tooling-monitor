/**
 * Parses a comma-separated list of 24-hour integers (e.g. "8,12,16").
 */
export function parseCheckHours(hoursCsv: string): Set<number> {
	const hours = new Set<number>();
	for (const part of hoursCsv.split(",")) {
		const parsed = Number.parseInt(part.trim(), 10);
		if (!Number.isNaN(parsed) && parsed >= 0 && parsed <= 23) {
			hours.add(parsed);
		}
	}
	return hours;
}

/**
 * Returns the local hour (0-23) for `date` in the given IANA timezone.
 */
export function getLocalHour(date: Date, timeZone: string): number {
	const formatted = new Intl.DateTimeFormat("en-US", {
		timeZone,
		hour: "numeric",
		hourCycle: "h23",
	}).format(date);
	const hour = Number.parseInt(formatted, 10);
	return hour === 24 ? 0 : hour;
}

/**
 * Returns true if `date` falls within one of the configured local check hours.
 */
export function shouldRunAtLocalHour(date: Date, timeZone: string, hoursCsv: string): boolean {
	const allowedHours = parseCheckHours(hoursCsv);
	if (allowedHours.size === 0) {
		return true;
	}
	return allowedHours.has(getLocalHour(date, timeZone));
}

export function formatLocalTime(isoTimestamp: string, timeZone: string): string {
	try {
		return new Intl.DateTimeFormat("en-US", {
			timeZone,
			dateStyle: "medium",
			timeStyle: "short",
		}).format(new Date(isoTimestamp));
	} catch {
		return isoTimestamp;
	}
}
