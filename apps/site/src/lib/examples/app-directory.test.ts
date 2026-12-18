import { describe, expect, it } from "vitest";
import { parseAppDirectory } from "../../_generated/cue/data_models/parse.js";
import { GET as trials } from "../../pages/apps/trials.json.js";
import {
	browserEvidence,
	directoryMatch,
	matchingCheck,
	testWindow,
	trialAvailable,
} from "./app-directory.js";
import { loadExamplesCatalog, publicMetadata } from "./catalog.js";
import { parseExamplesCatalog } from "./catalog-contract.js";
import { appDirectory, directoryFor } from "./directory-source.js";
import { executionEvidenceLabel } from "./execution-evidence.js";

describe("public app directory", () => {
	it("publishes usable and untested jobs without source, private or retired records", async () => {
		const { directory, examples } = await appDirectory();
		const metadata = [
			{ id: "todo-api", visibility: "public", retired: false },
			{ id: "hello-world", visibility: "public", retired: false },
			{ id: "internal", visibility: "private", retired: false },
			{ id: "retired", visibility: "public", retired: true },
		];
		expect(
			metadata.filter((item) => publicMetadata(item)).map((item) => item.id),
		).toEqual(["todo-api", "hello-world"]);
		expect(directory.apps.map((app) => [app.id, app.check?.target])).toEqual([
			["nod", undefined],
			["todo-api", "browser-wasm"],
			["hello-world", "browser-wasm"],
			["quick-notes", "browser-wasm"],
			["tally", "browser-wasm"],
			["waitlist", "browser-wasm"],
		]);
		expect(directory.apps.map((app) => app.firstRun?.firstTask)).toEqual([
			expect.stringContaining("Make that fifteen minutes"),
			expect.stringContaining("Pack a picnic"),
			expect.stringContaining("Bo"),
			expect.stringContaining("Blue paint"),
			expect.stringContaining("three boxes"),
			expect.stringContaining("Ira"),
		]);
		const [first, ...rest] = directory.apps;
		const legacyApps = directory.apps.map(
			({ firstRun: _firstRun, ...app }) => app,
		);
		expect(parseAppDirectory({ ...directory, apps: legacyApps }).apps).toEqual(
			legacyApps,
		);
		if (!first) throw new Error("missing listing");
		expect(() =>
			parseAppDirectory({
				...directory,
				apps: [{ ...first, firstRun: { firstTask: "<script>" } }, ...rest],
			}),
		).toThrow();
		expect(directoryFor([...examples].reverse())).toEqual(directory);
		expect(() => directoryFor([...examples, ...examples])).toThrow(
			"examples.id",
		);
		const changed = directoryFor(
			examples.map((app) =>
				app.id === "todo-api" ? { ...app, source: "private-canary" } : app,
			),
		);
		expect(changed.apps.map((app) => app.check?.app)).toEqual([
			undefined,
			undefined,
			"hello-world",
			"quick-notes",
			"tally",
			"waitlist",
		]);
		expect(JSON.stringify(changed)).not.toContain("private-canary");
		const now = Date.parse("2026-12-16");
		const select = (query: string) =>
			directory.apps
				.filter((app) => directoryMatch(app, new URLSearchParams(query), now))
				.map((app) => app.id);
		expect(select("job=Organize+tasks&q=LIST&trial=yes&steps=short")).toEqual([
			"todo-api",
		]);
		expect(select("steps=long&storage=saved&evidence=pending")).toEqual([
			"nod",
		]);
		expect(select("storage=saved&trial=yes")).toEqual([]);
		expect(select("q=queue&storage=tab&trial=yes")).toEqual(["waitlist"]);
	}, 60000);
	it("ships the checked browser trials without offering them on unrelated Yards", async () => {
		const { directory } = await appDirectory();
		const feed = parseExamplesCatalog(await (await trials({} as never)).json());
		const consoleIds = new Set(
			(await loadExamplesCatalog()).map((row) => row.id),
		);
		expect(feed.map((row) => row.id).sort()).toEqual(
			directory.apps
				.filter((app) => app.check)
				.map((app) => app.id)
				.sort(),
		);
		const directoryOnly = feed.filter((row) => !consoleIds.has(row.id));
		expect(directoryOnly.map((row) => row.id)).toEqual([
			"quick-notes",
			"tally",
			"waitlist",
		]);
		for (const row of directoryOnly) {
			expect(row.topology.junction.yardIds).toEqual(["yard:browser-wasm"]);
			expect(row.topology.allowedYardIds).toEqual(["yard:browser-wasm"]);
		}
	}, 60000);
	it("enumerates every independent publication, scope and outcome gate across the UTC freshness boundaries", async () => {
		const { directory } = await appDirectory();
		const app = directory.apps.find((item) => item.check);
		if (!app?.check) throw new Error("missing checked example");
		const start = Date.parse(app.check.checked);
		let admitted = 0;
		for (let mask = 0; mask < 512; mask++) {
			const bit = (i: number) => (mask & (1 << i)) !== 0;
			const check = {
				...app.check,
				app: bit(0) ? app.id : "other",
				revision: bit(1) ? app.revision : "a".repeat(40),
				started: bit(2),
				firstUse: bit(3),
				cleared: bit(4),
			};
			const entry = {
				...app,
				mode: bit(5) ? app.mode : ("self-host" as const),
			};
			const visible = publicMetadata({
				visibility: bit(6) ? "public" : "private",
				retired: !bit(7),
			});
			const matched = matchingCheck(
				entry,
				bit(8) ? check.digest : "other",
				check,
			);
			for (const delta of [-1, 0, 2591999999, 2592000000]) {
				const enabled =
					visible &&
					trialAvailable({ ...entry, check: matched }, start + delta);
				if (enabled) admitted++;
				if (enabled !== (mask === 511 && delta >= 0 && delta < 2592000000))
					throw new Error(`unexpected decision at ${mask}/${delta}`);
			}
		}
		expect(admitted).toBe(2);
		const failure = { ...app, check: { ...app.check, firstUse: false } };
		expect(browserEvidence(failure, start)).toBe("failed");
		expect(browserEvidence(failure, start + 2592000000)).toBe("stale");
		expect(browserEvidence({ ...app, check: undefined }, start)).toBe(
			"never-run",
		);
		expect(browserEvidence({ ...app, revision: "a".repeat(40) }, start)).toBe(
			"never-run",
		);
		expect(
			directoryMatch(failure, new URLSearchParams("evidence=failed"), start),
		).toBe(true);
		expect(
			directoryMatch(failure, new URLSearchParams("evidence=stale"), start),
		).toBe(false);
		expect(testWindow("2026-02-29", Date.parse("2026-03-02"))).toBe(false);
	}, 60000);
});

it("requires current execution evidence before labeling a live target verified", () => {
	const now = Date.parse("2026-12-15");
	const run = {
		url: "https://github.com/example/demo/actions/runs/42",
		revision: "a".repeat(40),
		target: "disposable-stage",
		checked: "2026-12-14",
		outcome: "passed",
	} as const;
	expect(
		executionEvidenceLabel({ mode: "live", availability: "available" }, now),
	).toBe("Live unverified");
	expect(
		executionEvidenceLabel(
			{ mode: "live", availability: "available", run },
			now,
		),
	).toBe("Live verified");
	expect(
		executionEvidenceLabel(
			{ mode: "live", availability: "available", run },
			Date.parse("2027-01-15"),
		),
	).toBe("Live unverified");
	expect(
		executionEvidenceLabel(
			{ mode: "live", availability: "credential-required", run },
			now,
		),
	).toBe("Credentials required");
	expect(
		executionEvidenceLabel(
			{ mode: "browser", availability: "unsupported" },
			now,
		),
	).toBe("Unsupported");
	expect(
		executionEvidenceLabel({ mode: "browser", availability: "available" }, now),
	).toBe("Runs in this browser");
	expect(
		executionEvidenceLabel(
			{ mode: "emulator", availability: "available" },
			now,
		),
	).toBe("Local emulator");
	expect(
		executionEvidenceLabel(
			{ mode: "simulation", availability: "available" },
			now,
		),
	).toBe("Simulation");
});
