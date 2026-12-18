import { beforeAll, describe, expect, it } from "vitest";
import { loadExamplesCatalog } from "./catalog.js";
import type { ExampleYard } from "./catalog-contract.js";
import {
	allYardUiTargetIds,
	availablePoolYards,
	buildYardUiOptions,
	canRunBrowserTrial,
	composePoolDeploySource,
	defaultPoolTargetIds,
	defaultSelectedStationIds,
	HOST_SANDBOX_TOKENS,
	mapConcurrent,
	normalizeBase,
	pickSourceFocusId,
	preferShipExampleId,
	resolveExampleStationPlan,
	resolveStageSourceFocusId,
	resolveStationDeployPlan,
	SHIP_GATE_PLAN_LINE,
	SHIP_LOCKED_DEPLOY_LABEL,
	SHIP_RUNTIME_MISSING_LINE,
	shipStationsReady,
	stationsInPool,
	targetPackCanHostNow,
	toggleYardUiOption,
	yardOptionSelectionState,
	yardSelectionSummary,
} from "./controller.js";
import { resolveDemoPolicy } from "./demo-policies.js";
import type { DeployedStation } from "./station-registry.js";
import { required } from "./test-support.js";
import { loadYardDeploySources } from "./yard-deploy-source.js";

function registeredStations(yards: readonly ExampleYard[]): DeployedStation[] {
	return yards.map((yard) => ({
		id: `station:${yard.targetId}`,
		targetId: yard.targetId,
		yardId: yard.id,
		providerId: yard.providerId,
		policy: resolveDemoPolicy("local-only"),
		label: yard.targetId,
		createdAt: "2026-08-05T00:00:00.000Z",
	}));
}

describe("Examples Home Station", () => {
	beforeAll(async () => {
		await loadExamplesCatalog();
	}, 60_000);
	it("normalizes the GitHub Pages base before building static URLs", () => {
		expect(normalizeBase("/HoBo")).toBe("/HoBo/");
		expect(normalizeBase("/HoBo/")).toBe("/HoBo/");
		expect(normalizeBase(undefined)).toBe("/");
	});

	it("keeps browser trials within the app’s placement policy", async () => {
		const hello = required(
			(await loadExamplesCatalog()).find((entry) => entry.id === "hello-world"),
			"hello-world example",
		);
		expect(canRunBrowserTrial(hello)).toBe(true);
		expect(canRunBrowserTrial({ ...hello, deployKind: "local-bridge" })).toBe(
			false,
		);
		expect(
			canRunBrowserTrial({
				...hello,
				topology: { ...hello.topology, allowedYardIds: [] },
			}),
		).toBe(false);
		expect(
			canRunBrowserTrial({
				...hello,
				deploymentPolicy: { resourcePool: ["paid-remote"] },
			}),
		).toBe(false);
	});

	it("enumerates identity, placement and policy gates for both supported trials", async () => {
		const catalog = await loadExamplesCatalog();
		let accepted = 0;
		for (const id of ["hello-world", "todo-api"]) {
			const example = required(
				catalog.find((row) => row.id === id),
				id,
			);
			for (let mask = 0; mask < 128; mask++) {
				const blocked = (flag: number) => (mask & flag) !== 0;
				const eligible = canRunBrowserTrial({
					...example,
					id: blocked(1) ? "other" : id,
					ui: blocked(2) ? "queue" : example.ui,
					deployKind: blocked(4) ? "local-bridge" : example.deployKind,
					topology: {
						...example.topology,
						yards: example.topology.yards.filter(
							(yard) => !blocked(8) || yard.targetId !== "browser-wasm",
						),
						allowedYardIds: blocked(16) ? [] : null,
					},
					appPolicy: blocked(32) ? { resourcePool: ["anonymous-remote"] } : {},
					deploymentPolicy: blocked(64)
						? { resourcePool: ["paid-remote"] }
						: {},
				});
				expect(eligible, `${id} mask ${mask}`).toBe(mask === 0);
				if (eligible) accepted++;
			}
		}
		expect(accepted).toBe(2);
	});

	it("grants blob hosts scripts only", () => {
		expect(HOST_SANDBOX_TOKENS).toEqual(["allow-scripts"]);
	});

	it("plans station deploy from the provider pool with demo policy presets", async () => {
		const catalog = await loadExamplesCatalog();
		const yards = required(catalog[0], "first catalog example").topology.yards;
		const localOnly = resolveStationDeployPlan(
			yards,
			new Set(["browser-wasm", "webernetes", "cloudflare"]),
			"local-only",
		);
		expect(localOnly.policy).toEqual(resolveDemoPolicy("local-only"));
		expect(localOnly.provision.map(({ target }) => target.id)).toEqual([
			"browser-wasm",
		]);
		expect(
			resolveStationDeployPlan(
				yards,
				new Set(["lakebed", "cloudflare", "webernetes"]),
				"local-only",
			).provision,
		).toEqual([]);
		expect(targetPackCanHostNow("cloudflare")).toBe(true);
		expect(targetPackCanHostNow("lakebed")).toBe(true);
		expect(targetPackCanHostNow("netlify")).toBe(true);
		expect(() => targetPackCanHostNow("vercel")).toThrow(
			/Unknown Environment Station target/,
		);

		const multi = resolveStationDeployPlan(
			yards,
			new Set(["browser-wasm", "webernetes", "lakebed"]),
			"cost-first-multi",
		);
		expect(multi.provision).toHaveLength(3);
		const all = new Set(yards.map(({ targetId }) => targetId));
		for (const [preset, replicas] of [
			["active-passive", 2],
			["cost-first-multi", 3],
		] as const) {
			const plan = resolveStationDeployPlan(yards, all, preset);
			expect(plan.policy).toEqual(resolveDemoPolicy(preset));
			expect(plan.provision).toHaveLength(replicas);
		}
	});

	it("offers only yards with a configured provisioning path on this host", async () => {
		const catalog = await loadExamplesCatalog();
		const yards = required(catalog[0], "first catalog example").topology.yards;
		const host = {
			temporaryApi: false,
			localWebsite: true,
			bridge: false,
			broker: false,
		};
		const selectable = (options: Partial<typeof host>) =>
			availablePoolYards(yards, { ...host, ...options })
				.map(({ targetId }) => targetId)
				.sort();
		expect(selectable({})).toEqual(["browser-wasm"]);
		expect(selectable({ localWebsite: false, broker: true })).toEqual([
			"browser-wasm",
			"cloudflare",
		]);
		expect(selectable({ bridge: true })).toEqual([
			"browser-wasm",
			"lakebed",
			"webernetes",
		]);
		expect(selectable({ temporaryApi: true })).toEqual([
			"browser-wasm",
			"cloudflare",
			"lakebed",
			"netlify",
			"webernetes",
		]);
	});

	it("keeps the selected example visible when the WIT runtime is missing", async () => {
		const catalog = await loadExamplesCatalog();
		expect(preferShipExampleId(catalog, true)).toBe(catalog[0]?.id);
		expect(preferShipExampleId(catalog, false)).toBe(catalog[0]?.id);
		expect(SHIP_RUNTIME_MISSING_LINE).toContain("examples:runtime");
	});

	it("gates example deploy onto deployed stations only", async () => {
		const catalog = await loadExamplesCatalog();
		const hello = required(
			catalog.find(({ id }) => id === "hello-world"),
			"hello-world example",
		);
		const stations: DeployedStation[] = [
			{
				id: "station:browser:home:browser-wasm",
				targetId: "browser-wasm",
				yardId: "yard:browser-wasm",
				providerId: "browser-wasm",
				policy: resolveDemoPolicy("local-only"),
				label: "Browser WASM",
				createdAt: "2026-08-05T00:00:00.000Z",
			},
			{
				id: "station:browser:home:webernetes",
				targetId: "webernetes",
				yardId: "yard:webernetes",
				providerId: "webernetes",
				policy: resolveDemoPolicy("local-only"),
				label: "Webernetes (local)",
				createdAt: "2026-08-05T00:00:00.000Z",
			},
		];

		expect([...defaultSelectedStationIds(hello, stations)]).toEqual([
			"station:browser:home:browser-wasm",
			"station:browser:home:webernetes",
		]);
		expect(
			resolveExampleStationPlan(hello, stations).provision.map(
				({ target }) => target.id,
			),
		).toEqual(["browser-wasm"]);
		expect(resolveExampleStationPlan(hello, []).provision).toEqual([]);
	});

	it("applies each catalog policy to its registered stations", async () => {
		const catalog = await loadExamplesCatalog();
		const plans = Object.fromEntries(
			catalog.map((example) => [
				example.id,
				resolveExampleStationPlan(
					example,
					registeredStations(example.topology.yards),
				).provision.map(({ target, role }) => [target.id, role]),
			]),
		);

		expect(plans["hello-world"]).toEqual([["browser-wasm", "primary"]]);
		expect(plans["todo-api"]).toEqual([["browser-wasm", "primary"]]);
	});

	it("starts Local only in the browser and excludes stale stations from the active pool", async () => {
		const catalog = await loadExamplesCatalog();
		const yards = required(catalog[0], "first catalog example").topology.yards;
		const selected = defaultPoolTargetIds(yards);
		expect([...selected]).toEqual(["browser-wasm"]);
		const plan = resolveStationDeployPlan(yards, selected, "local-only");
		const saved = registeredStations(yards);
		const browser = required(
			saved.find(({ targetId }) => targetId === "browser-wasm"),
			"browser station",
		);
		expect(
			stationsInPool(plan, [
				{ ...browser, providerId: "cloudflare" },
				{ ...browser, yardId: "yard:webernetes" },
				{ ...browser, endpointUrl: "https://example.invalid/old" },
				...saved,
				browser,
			]),
		).toEqual([browser]);
	});

	it("selects only Yard-allowed candidates with a working anonymous temporary deploy", async () => {
		const catalog = await loadExamplesCatalog();
		const hello = required(
			catalog.find(({ id }) => id === "hello-world"),
			"hello-world example",
		);

		const stations = registeredStations(hello.topology.yards);
		const selected = defaultSelectedStationIds(hello, stations);
		expect([...selected].sort()).toEqual([
			"station:browser-wasm",
			"station:cloudflare",
			"station:lakebed",
			"station:netlify",
			"station:webernetes",
		]);
		const plan = resolveExampleStationPlan(hello, stations, selected);
		const helloCf = plan.skipped.find(
			({ target }) => target.id === "cloudflare",
		);

		if (helloCf) expect(helloCf.reason).not.toBe("cannot-host");
		expect(targetPackCanHostNow("cloudflare")).toBe(true);
		expect(() => targetPackCanHostNow("vercel")).toThrow(
			"Unknown Environment Station target: vercel",
		);
		expect(selected.has("station:vercel")).toBe(false);
		expect(
			plan.skipped.filter(({ reason }) => reason === "cannot-host"),
		).toEqual([]);
	});

	it("loads yard deploy surfaces for Pool Code", async () => {
		const sources = await loadYardDeploySources();
		const byId = Object.fromEntries(
			sources.map((entry) => [entry.targetId, entry]),
		);
		expect(byId.cloudflare?.sourcePath).toBe(
			"examples/try-site/yards/cloudflare.deploy.ts",
		);
		expect(byId.railway).toBeUndefined();
		expect(byId.vercel).toBeUndefined();
		expect(byId.netlify?.source).toContain("@hobo/cloud-netlify");
		expect(byId.cloudflare?.source).not.toMatch(/\bcli\s*:/);
		expect(byId.cloudflare?.source).toContain("@hobo/yard-cloudflare");
		expect(byId["browser-wasm"]?.source).toContain("@hobo/cloud-browser-wasm");
	});

	it("keeps Browser WASM and Webernetes as separate choices", async () => {
		const catalog = await loadExamplesCatalog();
		const options = buildYardUiOptions(
			required(catalog[0], "first catalog example").topology.yards,
		);
		const browser = required(
			options.find((option) => option.id === "browser-wasm"),
			"Browser WASM",
		);
		const bridge = required(
			options.find((option) => option.id === "webernetes"),
			"Webernetes",
		);
		const selected = toggleYardUiOption(new Set(), browser);
		expect([...selected]).toEqual(["browser-wasm"]);
		expect(yardOptionSelectionState(bridge, selected)).toBe("none");
		expect(yardSelectionSummary([browser], selected)).toBe("Browser WASM");
		expect(toggleYardUiOption(selected, browser).size).toBe(0);
		const allIds = new Set(allYardUiTargetIds(options));
		expect(allIds.size).toBe(5);
		expect(yardSelectionSummary(options, allIds)).toBe("All · 5 stations");
		expect(allYardUiTargetIds(options)).toEqual(
			expect.arrayContaining(["browser-wasm", "webernetes", "cloudflare"]),
		);
		expect(allYardUiTargetIds(options)).not.toContain("kubernetes");
		expect(options.some((option) => option.id === "kubernetes")).toBe(false);
	});

	it("composes Pool Code from the provisioned Yard modules", async () => {
		const catalog = await loadExamplesCatalog();
		const yards = required(catalog[0], "first catalog example").topology.yards;
		const plan = resolveStationDeployPlan(
			yards,
			new Set(["browser-wasm", "webernetes", "cloudflare"]),
			"cost-first-multi",
		);
		const composed = composePoolDeploySource({
			provision: plan.provision,
			yards,
		});
		expect(plan.provision.map(({ target }) => target.id).sort()).toEqual([
			"browser-wasm",
			"cloudflare",
			"webernetes",
		]);
		expect(composed.pathLabel).toBe("examples/try-site/station.deploy.ts");
		expect(composed.source).toContain("preview catalog");
		const executable = composePoolDeploySource({
			provision: plan.provision.filter(
				({ target }) => target.id === "cloudflare",
			),
			yards,
		});
		expect(executable.source).toContain(
			'import { defineStation } from "@hobo/stations/yard"',
		);
		expect(executable.source).toContain("./yards/cloudflare.deploy.js");
		expect(executable.source).toMatch(
			/export default defineStation\("examples", \{\s*yards:/,
		);
	});

	it("waits for in-flight bootstrap workers before a failed deployment rejects", async () => {
		let inFlightFinished = false;
		await expect(
			mapConcurrent(["fail", "slow"], 2, async (value) => {
				if (value === "fail") throw new Error("bootstrap failed");
				await new Promise((resolve) => setTimeout(resolve, 10));
				inFlightFinished = true;
			}),
		).rejects.toThrow("bootstrap failed");
		expect(inFlightFinished).toBe(true);
	});

	it("keeps Stage Source focused on the last selected app (Todo API over hello-world)", async () => {
		const catalog = await loadExamplesCatalog();
		const selected = new Set(["hello-world", "todo-api"]);
		expect(pickSourceFocusId(selected, "todo-api", "hello-world")).toBe(
			"todo-api",
		);
		expect(pickSourceFocusId(selected, "hello-world", "hello-world")).toBe(
			"hello-world",
		);
		expect(
			pickSourceFocusId(new Set(["todo-api"]), "hello-world", "hello-world"),
		).toBe("todo-api");
		const focusId = pickSourceFocusId(
			selected,
			"todo-api",
			required(catalog[0], "first catalog example").id,
		);
		const focus = catalog.find((example) => example.id === focusId);
		expect(focus?.source).toContain("@trainable");
	});

	it("prefers the active live host over Ship selection for Stage Source", async () => {
		const catalog = await loadExamplesCatalog();
		const selected = new Set(["hello-world", "todo-api"]);
		expect(
			resolveStageSourceFocusId({
				selected,
				sourceFocusId: "hello-world",
				fallbackId: "hello-world",
				activeLiveExampleId: "todo-api",
			}),
		).toBe("todo-api");
		const focus = catalog.find(
			(example) =>
				example.id ===
				resolveStageSourceFocusId({
					selected,
					sourceFocusId: "hello-world",
					fallbackId: required(catalog[0], "first catalog example").id,
					activeLiveExampleId: "todo-api",
				}),
		);
		expect(focus?.source).toContain("b.web(");
		expect(focus?.source).toContain("@trainable");
	});

	it("hosts browser-wasm stations in-page on static hosts with the WIT runtime", async () => {
		const { canHostStationInPage, IN_PAGE_STATION_TARGETS } = await import(
			"./controller.js"
		);
		expect(IN_PAGE_STATION_TARGETS).toEqual(["browser-wasm"]);
		expect(canHostStationInPage("browser-wasm", true)).toBe(true);
		expect(canHostStationInPage("browser-wasm", false)).toBe(false);
		expect(canHostStationInPage("cloudflare", true)).toBe(false);
		expect(canHostStationInPage("webernetes", true)).toBe(false);
	});

	it("treats partial Pool provision as success, zero stations as failure", async () => {
		const { poolDeployOutcome } = await import("./controller.js");
		expect(poolDeployOutcome(1, []).state).toBe("stations-ready");
		const partial = poolDeployOutcome(1, ["cloudflare", "netlify"]);
		expect(partial.state).toBe("stations-ready");
		expect(partial.line).toContain("cloudflare, netlify");
		const failed = poolDeployOutcome(0, ["cloudflare"]);
		expect(failed.state).toBe("failed");
		expect(failed.line).toContain("no Environment Stations");
	});

	it("hard-locks Ship until registry.stations.length > 0", async () => {
		const catalog = await loadExamplesCatalog();
		const hello = required(
			catalog.find(({ id }) => id === "hello-world"),
			"hello-world example",
		);
		expect(shipStationsReady(0)).toBe(false);
		expect(shipStationsReady(1)).toBe(true);
		expect(SHIP_LOCKED_DEPLOY_LABEL).toBe("Locked — deploy stations first");
		expect(SHIP_GATE_PLAN_LINE).toBe(
			"Deploy at least one station in Pool first.",
		);
		expect(resolveExampleStationPlan(hello, []).provision).toEqual([]);
	});

	it("keeps hello Source as minimal plain web Bindle (no trainable)", async () => {
		const catalog = await loadExamplesCatalog();
		const hello = required(
			catalog.find(({ id }) => id === "hello-world"),
			"hello-world example",
		);
		expect(hello.source.trimStart().startsWith("import")).toBe(true);
		expect(hello.source).toContain("b.web()");
		expect(hello.source).not.toContain("@trainable");
		expect(hello.source).not.toContain("guest handlers");
		expect(hello.source).toContain("export const runtime");
	});

	it("keeps todo Source as trainable Todos on b.web", async () => {
		const catalog = await loadExamplesCatalog();
		const todos = required(
			catalog.find(({ id }) => id === "todo-api"),
			"todo-api example",
		);
		expect(todos.source).toContain("@trainable");
		expect(todos.source).toContain("b.web(Todos)");
		expect(todos.source).not.toContain("export const runtime");
		expect(todos.handlersSource).toBe("");
	});
});
