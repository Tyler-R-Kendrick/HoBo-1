import { describe, expect, it } from "vitest";
import { parseAppListing } from "../../_generated/cue/data_models/parse.js";
import {
	buttonSnippets,
	type Intent,
	resolveHandoff,
	reviewMetrics,
	type Source,
} from "./handoff.js";

const app = parseAppListing({
	id: "todo-api",
	job: "List tasks",
	title: "List [to-do] & plan",
	outcome: "Complete a task",
	custody: "In this tab",
	persistent: false,
	prerequisite: "Browser",
	steps: ["Create task"],
	mode: "browser",
	repository: "Hobo-Labs/HoBo",
	revision: "a".repeat(40),
	recipes: [],
	check: {
		checked: "2026-12-14",
		app: "todo-api",
		revision: "a".repeat(40),
		digest: `sha256:${"b".repeat(64)}`,
		target: "browser-wasm",
		started: true,
		firstUse: true,
		cleared: true,
	},
});
const base = new URL("https://hobo-labs.github.io/HoBo/apps/review/");
const now = Date.parse("2026-12-14");
describe("review link authority", () => {
	it("limits repository paths to a single owner and project and requires a catalog match", () => {
		const other = parseAppListing({
			...app,
			repository: "example/private-notes",
		});
		const { url } = buttonSnippets(base, other, "compare", "repository");
		expect(resolveHandoff([app], url, now)).toBeUndefined();
		expect(resolveHandoff([other], url, now)?.app).toEqual(other);
		for (const repository of [
			"owner/..",
			"org/app/extra",
			"org/app?ref=any",
			"org/%2fapp",
		]) {
			expect(() => parseAppListing({ ...app, repository })).toThrow();
		}
	});
	it("round-trips both snippet formats and rejects changed pins or additional authority", () => {
		const modes: Intent[] = ["try", "compare", "deploy"];
		const sources: Source[] = ["catalog", "repository"];
		for (const mode of modes)
			for (const source of sources) {
				const { url, markdown, html } = buttonSnippets(base, app, mode, source);
				const current = new URL(url);
				current.searchParams.delete("ref");
				expect(resolveHandoff([app], current, now)).toEqual(
					resolveHandoff([app], url, now),
				);
				current.searchParams.set("ref", "");
				expect(resolveHandoff([app], current, now)).toBeUndefined();
				expect(markdown).toContain(`(${url.href})`);
				expect(html.replaceAll("&amp;", "&")).toContain(`href="${url.href}"`);
				expect(resolveHandoff([app], url, now)).toEqual({
					app,
					source,
					mode,
					canTry: mode === "try",
				});
				expect(resolveHandoff([app], url, now + 31 * 86400000)?.canTry).toBe(
					false,
				);
				for (const [key, value] of [
					["mode", "restore"],
					["app", "other"],
					["ref", "b".repeat(40)],
					["repo", "Unknown/HoBo"],
					["redirect", "https://example.invalid/?next=/"],
					["budget", "5"],
					["consent", "yes"],
					["credential", "present"],
				] as const) {
					const edited = new URL(url);
					edited.searchParams.set(key, value);
					expect(resolveHandoff([app], edited, now)).toBeUndefined();
				}
				expect(
					resolveHandoff([app], new URL(`${url.href}&mode=${mode}`), now),
				).toBeUndefined();
				expect(
					resolveHandoff([app], new URL(`${url.href}#continue`), now),
				).toBeUndefined();
				expect(
					resolveHandoff(
						[app],
						new URL(url.href.replace("/apps/review/", "/other/")),
						now,
					),
				).toBeUndefined();
			}
	});
	it("counts each review at most once and keeps only aggregate measurements", () => {
		for (let trace = 0; trace < 2048; trace++) {
			const metrics = reviewMetrics();
			const events = trace.toString(2).padStart(11, "0");
			for (const event of events)
				if (event === "1") metrics.open();
				else metrics.complete();
			expect(metrics.counts()).toEqual({
				opens: events.split("1").length - 1,
				reviews: events.split("10").length - 1,
			});
		}
	});
});
