import type {
	AppListing,
	BrowserCheck,
} from "../../_generated/cue/data_models/types.js";

const day = 86_400_000;
export const reviewDays = 30;

export function testWindow(checked: string, now: number) {
	const start = Date.parse(checked);
	if (
		!Number.isFinite(start) ||
		new Date(start).toISOString().slice(0, 10) !== checked
	)
		return false;
	return start <= now && now < start + reviewDays * day;
}

export function matchingCheck(
	app: Pick<AppListing, "id" | "revision" | "mode">,
	digest: string,
	check?: BrowserCheck,
) {
	if (
		app.mode !== "browser" ||
		check?.target !== "browser-wasm" ||
		check.app !== app.id ||
		check.revision !== app.revision ||
		check.digest !== digest
	)
		return undefined;
	return check;
}

export const evidenceLabel = {
	current: "Trial verified",
	failed: "Trial check failed",
	stale: "Needs a new check",
	"never-run": "No HoBo test yet",
} as const;

export function browserEvidence(
	app: Pick<AppListing, "mode" | "check" | "id" | "revision">,
	now: number,
): keyof typeof evidenceLabel {
	const check = app.check;
	if (
		app.mode !== "browser" ||
		!check ||
		check.app !== app.id ||
		check.revision !== app.revision ||
		check.target !== "browser-wasm"
	)
		return "never-run";
	if (!testWindow(check.checked, now)) return "stale";
	return check.started && check.firstUse && check.cleared
		? "current"
		: "failed";
}

export function trialAvailable(
	app: Parameters<typeof browserEvidence>[0],
	now: number,
) {
	return browserEvidence(app, now) === "current";
}

export function directoryMatch(
	app: AppListing,
	filters: URLSearchParams,
	now: number,
) {
	const terms = (filters.get("q") ?? "").trim().toLowerCase().split(/\s+/u);
	const text = [app.title, app.job, app.outcome, app.custody, app.prerequisite]
		.join(" ")
		.toLowerCase();
	const status = browserEvidence(app, now);
	const job = filters.get("job");
	const evidence = filters.get("evidence");
	const storage = filters.get("storage");
	const steps = filters.get("steps");
	return (
		terms.every((term) => text.includes(term)) &&
		(!job || job === app.job) &&
		(filters.get("trial") !== "yes" || status === "current") &&
		(!evidence ||
			(evidence === "pending" ? status !== "current" : evidence === status)) &&
		(!storage || (storage === "saved") === app.persistent) &&
		(!steps ||
			(steps === "short" ? app.steps.length <= 2 : app.steps.length > 2))
	);
}
