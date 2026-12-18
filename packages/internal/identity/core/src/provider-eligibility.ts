import { isJsonString } from "./json.js";
export type InferenceUse = Readonly<{
	adapter:
		| "codex"
		| "claude-code"
		| "pi"
		| "opencode"
		| "gateway"
		| "direct"
		| "local";
	version: string;
	provider: string;
	account: string;
	tenant: string;
	owner: string;
	host: "owner" | "worker" | "relay" | "sandbox";
	mode: "interactive" | "delegated" | "unattended" | "multi-tenant";
	custody: "owner" | "workload" | "local";
	billing: "subscription" | "metered" | "local";
	data: "public" | "private" | "restricted";
	forwarded: boolean;
}>;

export type InferenceReview = Readonly<{
	use: InferenceUse;
	reviewer: string;
	sources: readonly string[];
	reviewedAtMs: number;
	reviewDueMs: number;
	approved: boolean;
	revoked: boolean;
}>;

function validSource(link: string): boolean {
	if (!isJsonString(link) || link !== link.trim() || /[\p{Cc}]/u.test(link))
		return false;
	const url = URL.parse(link);
	return url?.protocol === "https:" && !url.password && !url.username;
}

export function eligibleForInference(
	use: InferenceUse,
	review: InferenceReview | undefined,
	now = Date.now(),
): boolean {
	if (
		review?.approved !== true ||
		review.revoked !== false ||
		!review.use ||
		!use ||
		!isJsonString(review.reviewer) ||
		!review.reviewer.trim() ||
		!Array.isArray(review.sources) ||
		![
			"codex",
			"claude-code",
			"pi",
			"opencode",
			"gateway",
			"direct",
			"local",
		].includes(use.adapter) ||
		!["owner", "worker", "relay", "sandbox"].includes(use.host) ||
		!["interactive", "delegated", "unattended", "multi-tenant"].includes(
			use.mode,
		) ||
		!["public", "private", "restricted"].includes(use.data) ||
		!["owner", "workload", "local"].includes(use.custody) ||
		!["subscription", "metered", "local"].includes(use.billing) ||
		!review.sources.length ||
		!review.sources.every(validSource) ||
		!Number.isSafeInteger(now) ||
		!Number.isSafeInteger(review.reviewedAtMs) ||
		!Number.isSafeInteger(review.reviewDueMs) ||
		review.reviewedAtMs > now ||
		review.reviewDueMs <= now ||
		use.forwarded !== false ||
		use.forwarded !== review.use.forwarded
	)
		return false;
	for (const key of [
		"adapter",
		"version",
		"provider",
		"account",
		"tenant",
		"owner",
		"host",
		"mode",
		"custody",
		"billing",
		"data",
	] as const) {
		if (
			!isJsonString(use[key]) ||
			!use[key].trim() ||
			/[\p{Cc}]/u.test(use[key]) ||
			use[key] !== review.use[key]
		)
			return false;
	}
	if (use.custody === "owner" || use.billing === "subscription") {
		return (
			use.custody === "owner" &&
			use.host === "owner" &&
			use.mode === "interactive" &&
			use.billing !== "local" &&
			use.adapter !== "gateway" &&
			use.adapter !== "local"
		);
	}
	if (use.adapter === "local") {
		return (
			use.billing === "local" &&
			(use.custody === "workload" ||
				(use.host === "owner" &&
					use.custody === "local" &&
					use.mode !== "multi-tenant"))
		);
	}
	return use.custody === "workload" && use.billing === "metered";
}
