import { validBudget } from "./budget.js";

const scale = 10000;
const prefix = "hobo:daily:";
const day = () => new Date().toISOString().slice(0, 10);
const unavailable =
	"Allow site storage to check your daily budget before running.";
function amount(key: string) {
	const value = localStorage.getItem(prefix + key);
	if (value === null) return;
	const units = Number(value);
	if (!Number.isSafeInteger(units) || units < 0) throw Error(unavailable);
	return units;
}

export function daily() {
	const limit = amount("limit");
	return {
		limit: limit === undefined ? "" : String(limit / scale),
		used: (amount(day()) ?? 0) / scale,
	};
}
export function dailyLimit(cents: number, whole = false, proposed?: string) {
	try {
		const today = daily();
		const value = proposed ?? today.limit;
		if (!value) return cents;
		const remaining = Math.max(
			0,
			Math.round((Number(value) - today.used) * scale) / scale,
		);
		return Math.min(cents, whole ? Math.floor(remaining) : remaining);
	} catch {
		return 0;
	}
}
export function setDaily(value: string) {
	if (!value.trim()) {
		localStorage.removeItem(prefix + "limit");
		return;
	}
	const limit = Number(value);
	if (!validBudget(limit)) throw Error("Enter 0 to 100 cents.");
	localStorage.setItem(prefix + "limit", String(Math.round(limit * scale)));
}

function locked<T>(fn: () => T) {
	if (!navigator.locks)
		throw Error(
			"This browser cannot safely share a spending limit across tabs.",
		);
	return navigator.locks.request(prefix, fn);
}

export async function budgeted<T>(
	cents: number,
	send: () => Promise<T>,
	charge: (result: T) => number | undefined,
) {
	if (!validBudget(cents)) throw Error("Check your price limit.");
	if (cents === 0) return send();
	const date = day();
	const reserved = Math.round(cents * scale);
	await locked(() => {
		const limit = amount("limit");
		const used = amount(date) ?? 0;
		if (limit !== undefined && used + reserved > limit)
			throw Error(
				"Your daily budget has " +
					(limit - used > 0 ? (limit - used) / scale : 0) +
					"¢ left. Reduce the per-run limit or edit HoBo’s rules.",
			);
		localStorage.setItem(prefix + date, String(used + reserved));
	});
	const result = await send();
	const price = charge(result);
	if (price !== undefined && Number.isFinite(price) && price >= 0) {
		try {
			await locked(() => {
				const total = amount(date);
				if (total !== undefined && total >= reserved)
					localStorage.setItem(
						prefix + date,
						String(total - reserved + Math.ceil(price * scale - 1e-8)),
					);
			});
		} catch {}
	}
	return result;
}
