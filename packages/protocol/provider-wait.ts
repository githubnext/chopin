/**
 * A wait an AI provider asked for that a turn or run would not make: Atomic's words for it, and
 * when the wait ends. Chopin says when to try again, as a clock time, so the words Atomic adds about
 * its own retry limit (a setting nobody in Chopin can change) and about trying again go.
 */

/**
 * `text` without Atomic's sentences about its retry limit and about trying again, as its rate-limit
 * guidance, its provider retry and its refusal while an earlier server error's wait lasts word them
 * (Atomic 0.10.28): "The 120s wait exceeds the configured 60s retry limit.", "Switch models or try
 * again after the rate limit resets.", "Server requested 900s retry delay (max: 60s)." and "…asked to
 * wait 70s more, longer than the configured 60s retry limit. Switch models or try again later.".
 * Anything else is kept as it is.
 */
export function withoutRetryLimit(text: string): string {
	let kept = text
		.replace(/^Server requested \d+s retry delay \(max: \d+m?s\)\.\s*/, "")
		.replace(/\s*The \d+s wait exceeds the configured \d+m?s retry limit\./, "")
		.replace(/, longer than the configured \d+m?s retry limit\./, ".")
		.replace(
			/\s*Switch models or try again (?:in \d+s|after the rate limit resets|later)\./,
			"",
		)
		.trim();
	return kept || text;
}

/**
 * When a wait of `retryAfterMs` the provider asked for ends, counted from `now`, in milliseconds
 * since the epoch; undefined unless it is a wait.
 */
export function retryAtAfter(retryAfterMs: unknown, now: number): number | undefined {
	return typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0
		? Math.ceil(now + retryAfterMs)
		: undefined;
}

/**
 * `at` as a person's clock shows it, in their locale and time zone (the system's own unless given):
 * "3:45 PM" on `now`'s day, else with its date, "Dec 4, 3:45 PM". `zone` adds the zone's name
 * ("3:45 PM EST"), for words read by people in other time zones.
 */
export function clockTime(
	at: number,
	now: number,
	options: { locale?: string; timeZone?: string; zone?: boolean } = {},
): string {
	let zone = options.timeZone ? { timeZone: options.timeZone } : {};
	let day = (time: number) => new Date(time).toLocaleDateString(options.locale, zone);
	return new Date(at).toLocaleString(options.locale, {
		...zone,
		...(day(at) === day(now) ? {} : { month: "short", day: "numeric" }),
		hour: "numeric",
		minute: "2-digit",
		...(options.zone ? { timeZoneName: "short" } : {}),
	});
}
