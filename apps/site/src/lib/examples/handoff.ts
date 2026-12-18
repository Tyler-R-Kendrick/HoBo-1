import type { AppListing } from "../../_generated/cue/data_models/types.js";
import { trialAvailable } from "./app-directory.js";

export const intents = {
	try: "Try in the browser",
	compare: "Review setup",
	deploy: "Review deployment",
};
export type Intent = keyof typeof intents;
export type Source = "catalog" | "repository";

export function handoffUrl(
	review: URL,
	app: AppListing,
	intent: Intent,
	source: Source,
) {
	const url = new URL(review);
	url.search = new URLSearchParams({
		app: app.id,
		mode: intent,
		ref: app.revision,
	}).toString();
	if (source === "repository") url.searchParams.set("repo", app.repository);
	return url;
}
export function htmlText(text: string) {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll('"', "&quot;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
}
export function badgeId(app: AppListing, intent: Intent) {
	return `${app.id}-${app.revision}-${intent}`;
}
export function buttonSnippets(
	review: URL,
	app: AppListing,
	intent: Intent,
	source: Source,
) {
	const url = handoffUrl(review, app, intent, source);
	const label = `${intents[intent]} · ${app.title}`;
	const badge = new URL(`../badges/${badgeId(app, intent)}.svg`, review);
	const text = htmlText(label).replace(/[\\[\]*_`]/gu, "\\$&");
	return {
		label,
		url,
		badge,
		markdown: `[![${text}](${badge.href})](${url.href})`,
		html: `<a href="${htmlText(url.href)}"><img src="${htmlText(badge.href)}" alt="${htmlText(label)}"></a>`,
	};
}
export function resolveHandoff(
	apps: readonly AppListing[],
	url: URL,
	now: number,
) {
	if (
		url.hash ||
		url.username ||
		url.password ||
		!url.pathname.endsWith("/apps/review/")
	)
		return;
	const query = url.searchParams;
	const mode = query.get("mode");
	if (mode !== "try" && mode !== "compare" && mode !== "deploy") return;
	const app = apps.find((item) => item.id === query.get("app"));
	if (!app) return;
	const source = query.has("repo") ? "repository" : "catalog";
	const expected = handoffUrl(url, app, mode, source);
	if (!query.has("ref")) expected.searchParams.delete("ref");
	if (expected.search !== url.search) return;
	return {
		app,
		mode,
		source,
		canTry: mode === "try" && trialAvailable(app, now),
	} as const;
}
export function reviewMetrics() {
	let opens = 0;
	let reviews = 0;
	let pending = false;
	return {
		open() {
			opens++;
			pending = true;
		},
		complete() {
			if (pending) reviews++;
			pending = false;
		},
		counts() {
			return { opens, reviews };
		},
	};
}
