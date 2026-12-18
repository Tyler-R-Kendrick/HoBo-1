// `hobo deploy agent run` on a runner host: which realizer it registers
// (cd-agent.ts), the runner-host realizer as a @hobo/cd Realizer
// (cd-agent-runner-host.ts), and the Station Rails a delivery module declares
// (cd-declared-rails.ts). Offline, with a fake runner host.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import {
	CampClaimRecordSchema,
	CampConditionType,
	type CampId,
	CampStatusRecordSchema,
	type CdContext,
	ConditionStatus,
	type FenceToken,
	type FreightId,
	ReasonRecordSchema,
	ReconcileObservationRecordSchema,
	type ReconcilerId,
	ReconcileStatus,
	ResourceObservationSchema,
	SetRecordSchema,
	SignalSource,
	TaintEffect,
} from "@hobo/cd-core";
import type { RailCatalog } from "@hobo/cd-core/compose";
import {
	createRunnerHostResolver,
	RUNNER_HOST_VERIFY_SUITE,
	RUNNER_RELEASE_ARTIFACTS,
	runnerFleetRail,
} from "@hobo/ci-gh-actions/runner-host";
import { afterEach, describe, expect, it } from "vitest";
import { agentRealizer } from "../src/cd-agent.js";
import {
	CD_RUNNER_HOST_ENV,
	createRunnerHostRealizer,
	createRunnerHostVerifySuite,
	ingestRunnerHostHealth,
	parseRunnerHostAgentConfig,
	RUNNER_HOST_UNREADY_TAINT,
	runnerHostImageOf,
} from "../src/cd-agent-runner-host.js";
import {
	declaredRailCatalog,
	parseDeclaredRails,
} from "../src/cd-declared-rails.js";
import { parseDeliveryModule } from "../src/cd-delivery-module.js";
import {
	FakeRunnerHost,
	SupervisedRunnerHost,
	writeReleases,
} from "../src/cd-runner-host-testing.js";
import { openCdRuntime, stationOriginOf } from "../src/cd-runtime.js";
import type { JsonValue } from "../src/json.js";
import {
	digestOf,
	imageAt,
	runnerHostResolvedSet,
} from "./fixtures/runner-host-fake.js";

// SAFETY: the runner fleet's Camp id for host `box` (hobo-ci-runners/<host id>).
const BOX = "hobo-ci-runners/box" as CampId;
const PREVIOUS = imageAt("1");
const TARGET = imageAt("2");
const BROKEN = imageAt("3");
const CONFIG = {
	hostId: "box",
	hostKind: "box-worker",
	credentialRef: "owner://HOBO_CI_GHCR_READ_TOKEN",
};
const ctx: CdContext = {
	tenant: "local",
	principal: { kind: "service", id: "test" },
	now: () => 0,
};

function realizeInput(image: string | undefined, campId: CampId = BOX) {
	return setInput(image ? { image } : undefined, campId);
}

/** A realize input whose runner-host row has these realization parameters. */
function setInput(
	parameters: Readonly<Record<string, string>> | undefined,
	campId: CampId = BOX,
) {
	return {
		campId,
		desired: create(SetRecordSchema, { setId: "set_target", campId }),
		resolved: runnerHostResolvedSet({
			campId,
			...(parameters ? { parameters } : undefined),
		}),
		// SAFETY: opaque ids a lease would carry; the realizer only echoes them.
		reconcilerId: "rec_box" as ReconcilerId,
		// SAFETY: as above.
		fence: 7n as FenceToken,
		signal: new AbortController().signal,
	};
}

function realizerFor(host: FakeRunnerHost) {
	return agentRealizer({
		simulate: false,
		env: { [CD_RUNNER_HOST_ENV]: configPath },
		cwd: "/",
		now: () => host.nowMs,
		sleep: async (ms) => {
			host.nowMs += ms;
		},
		campIds: [BOX],
		simulated: () => {
			throw new Error("not simulated");
		},
		runnerHost: host.ports(),
	});
}

let dir = "";
let configPath = "";
afterEach(async () => {
	if (dir) await rm(dir, { recursive: true, force: true });
	dir = "";
});
async function writeConfig(
	value: Readonly<Record<string, JsonValue>> = CONFIG,
): Promise<string> {
	dir = await mkdtemp(join(tmpdir(), "runner-host-agent-"));
	configPath = join(dir, "agent.runner-host.json");
	await writeFile(configPath, JSON.stringify(value));
	return configPath;
}

describe("runner-host agent config", () => {
	it("parses a host's config", () => {
		const parsed = parseRunnerHostAgentConfig({
			...CONFIG,
			docker: { binary: "/usr/bin/docker" },
			worker: { database: "/var/lib/hobo-ci/worker.sqlite" },
			drainDeadlineMs: 7_200_000,
		});
		expect(parsed.ok && parsed.value).toEqual({
			...CONFIG,
			dockerBinary: "/usr/bin/docker",
			workerDatabase: "/var/lib/hobo-ci/worker.sqlite",
			drainDeadlineMs: 7_200_000,
		});
		const relative = parseRunnerHostAgentConfig({
			...CONFIG,
			worker: { database: "worker.sqlite" },
		});
		expect(relative.ok ? "" : relative.reasons[0]?.message).toContain(
			"worker must be {database: <absolute path",
		);
	});

	it("parses a process-mode controller and a local runner's state directory", () => {
		const parsed = parseRunnerHostAgentConfig({
			...CONFIG,
			hostKind: "developer-device",
			worker: { directory: "/home/dev/.hobo/ci-local/" },
			controller: { mode: "process", releases: "https://releases.hobo.test/w" },
		});
		expect(parsed.ok && parsed.value).toEqual({
			...CONFIG,
			hostKind: "developer-device",
			workerDatabase: "/home/dev/.hobo/ci-local/worker.sqlite",
			controller: { mode: "process", releases: "https://releases.hobo.test/w" },
		});
		for (const controller of [
			{ mode: "process" },
			{ mode: "process", releases: "http://releases.hobo.test/" },
			{ mode: "process", releases: "https://user:secret@releases.hobo.test/" },
			{ mode: "vm" },
		]) {
			const refused = parseRunnerHostAgentConfig({ ...CONFIG, controller });
			const message = refused.ok ? "" : (refused.reasons[0]?.message ?? "");
			expect(message).toContain("controller must be {mode: container}");
			expect(message).not.toContain("secret");
		}
	});

	it("refuses a credential value where a locator belongs, and unknown fields", () => {
		const parsed = parseRunnerHostAgentConfig({
			...CONFIG,
			credentialRef: "ghp_notalocator",
			extra: true,
		});
		expect(parsed.ok).toBe(false);
		const message = parsed.ok ? "" : (parsed.reasons[0]?.message ?? "");
		expect(message).toContain(
			"credentialRef must name an entry in the owner's secret store as owner://NAME",
		);
		expect(message).toContain("unknown field extra");
		expect(message).not.toContain("ghp_notalocator");
	});

	it("refuses a credential locator that names the process environment or another store", () => {
		for (const credentialRef of [
			"op://vault/item/token",
			"github-job://GITHUB_TOKEN",
			"secret://camp/token",
		]) {
			const parsed = parseRunnerHostAgentConfig({ ...CONFIG, credentialRef });
			expect(parsed.ok).toBe(false);
		}
	});
});

describe("agent run --feed", () => {
	it("takes the documented /v1/cd/ feed URL as the Station origin, and passes anything else through", () => {
		expect(stationOriginOf("https://station.example/v1/cd/")).toBe(
			"https://station.example",
		);
		expect(stationOriginOf("https://station.example")).toBe(
			"https://station.example",
		);
		expect(stationOriginOf("https://station.example/other/")).toBe(
			"https://station.example/other/",
		);
		expect(stationOriginOf("http://station.example/v1/cd/")).toBe(
			"http://station.example",
		);
	});
});

describe("agent realizer selection (hobo deploy agent run)", () => {
	it("refuses compose-realizer-missing when the host configures none", async () => {
		const chosen = await agentRealizer({
			simulate: false,
			env: {},
			cwd: "/",
			now: () => 0,
			campIds: [BOX],
			simulated: () => {
				throw new Error("not simulated");
			},
		});
		expect(chosen.ok ? "" : chosen.reasons[0]?.code).toBe(
			"compose-realizer-missing",
		);
	});

	it("registers the runner-host realizer with the worker's job ports and the engine CLI, no injected ports", async () => {
		await writeConfig();
		const chosen = await agentRealizer({
			simulate: false,
			// The worker's journal path, as the box worker itself reads it.
			env: {
				[CD_RUNNER_HOST_ENV]: configPath,
				HOBO_CI_WORKER_DB: join(dir, "worker.sqlite"),
			},
			cwd: "/",
			now: () => 0,
			campIds: [BOX],
			simulated: () => {
				throw new Error("not simulated");
			},
		});
		expect(chosen.ok ? "" : chosen.reasons[0]?.message).toBe("");
	});

	it("registers the realizer on a local runner: its presence is read from its state directory", async () => {
		await writeConfig({
			...CONFIG,
			hostKind: "developer-device",
			controller: { mode: "process", releases: "/var/lib/hobo-ci/releases" },
		});
		const chosen = await agentRealizer({
			simulate: false,
			env: { [CD_RUNNER_HOST_ENV]: configPath },
			cwd: "/",
			now: () => 0,
			campIds: [BOX],
			simulated: () => {
				throw new Error("not simulated");
			},
		});
		expect(chosen.ok ? "" : chosen.reasons[0]?.message).toBe("");
	});

	it("refuses by name a controller port a composition leaves unwired", async () => {
		await writeConfig({
			...CONFIG,
			controller: { mode: "process", releases: "/var/lib/hobo-ci/releases" },
		});
		const chosen = await agentRealizer({
			simulate: false,
			env: { [CD_RUNNER_HOST_ENV]: configPath },
			cwd: "/",
			now: () => 0,
			campIds: [BOX],
			simulated: () => {
				throw new Error("not simulated");
			},
			runnerHost: { process: { status: async () => undefined } },
		});
		const reason = chosen.ok ? undefined : chosen.reasons[0];
		expect(reason?.code).toBe("runner-host-interface-missing");
		expect(reason?.message).toContain("process.run, process.stage");
		expect(reason?.message).not.toContain("jobs.");
	});

	it("refuses an agent started for another host's Camp", async () => {
		await writeConfig();
		const host = new FakeRunnerHost();
		const chosen = await agentRealizer({
			simulate: false,
			env: { [CD_RUNNER_HOST_ENV]: configPath },
			cwd: "/",
			now: () => 0,
			// SAFETY: another runner host's Camp id, the refusal under test.
			campIds: [BOX, "hobo-ci-runners/mesh-1" as CampId],
			simulated: () => {
				throw new Error("not simulated");
			},
			runnerHost: host.ports(),
		});
		expect(chosen.ok ? "" : chosen.reasons[0]?.code).toBe(
			"runner-host-camp-unbound",
		);
	});
});

describe("the runner-host realizer as a @hobo/cd-core Realizer", () => {
	it("reads the image from the Set's runner-host row, pinned by digest", () => {
		expect(
			runnerHostImageOf(runnerHostResolvedSet({ campId: BOX, image: TARGET })),
		).toBe(TARGET);
		expect(
			runnerHostImageOf(runnerHostResolvedSet({ campId: BOX })),
		).toBeUndefined();
	});

	it("converges by draining, swapping the controller by digest and verifying", async () => {
		await writeConfig();
		const host = new FakeRunnerHost({ running: PREVIOUS });
		const chosen = await realizerFor(host);
		if (!chosen.ok) throw new Error(chosen.reasons[0]?.message);
		const observed = await chosen.value.converge(realizeInput(TARGET), ctx);
		expect(observed.status).toBe(ReconcileStatus.CONVERGED);
		expect(observed.setId).toBe("set_target");
		expect(observed.fenceToken).toBe("7");
		expect(observed.resources[0]?.physicalId).toBe(
			`hobo-ci-runners/box/controller@${digestOf(TARGET)}`,
		);
		expect(observed.resources[0]?.attributes).toEqual({});
		expect(host.runningImage()).toBe(TARGET);
		expect(host.calls).toEqual(
			expect.arrayContaining([`pull ${TARGET}`, "pause", "resume"]),
		);
		const ready = observed.claims.find(
			(claim) => claim.name === "hobo.ci/runner-host-ready",
		);
		expect(ready?.value).toBe("true");
	});

	it("a failed verify restores the previous digest and reports BLOCKED with the realizer's code", async () => {
		await writeConfig();
		const host = new FakeRunnerHost({ running: PREVIOUS, unhealthy: [BROKEN] });
		const chosen = await realizerFor(host);
		if (!chosen.ok) throw new Error(chosen.reasons[0]?.message);
		const observed = await chosen.value.converge(realizeInput(BROKEN), ctx);
		expect(observed.status).toBe(ReconcileStatus.BLOCKED);
		expect(observed.setId).toBe("");
		expect(observed.reasons[0]?.code).toBe("runner-host-verify-failed");
		expect(observed.reasons[0]?.message).toContain(
			`restored and observed the previous controller ${digestOf(PREVIOUS)}`,
		);
		expect(host.runningImage()).toBe(PREVIOUS);
		expect(observed.resources[0]?.physicalId).toBe(
			`hobo-ci-runners/box/controller@${digestOf(PREVIOUS)}`,
		);
		expect(host.admission).toBe(true);
	});

	it("does not drain and swap again to a Set whose digest already failed verify here; a new Set is tried", async () => {
		await writeConfig();
		const host = new FakeRunnerHost({ running: PREVIOUS, unhealthy: [BROKEN] });
		const chosen = await realizerFor(host);
		if (!chosen.ok) throw new Error(chosen.reasons[0]?.message);
		await chosen.value.converge(realizeInput(BROKEN), ctx);
		const callsAfterFirst = host.calls.length;
		const again = await chosen.value.converge(realizeInput(BROKEN), ctx);
		expect(again.status).toBe(ReconcileStatus.BLOCKED);
		expect(again.reasons[0]?.code).toBe("runner-host-verify-failed");
		expect(
			host.calls
				.slice(callsAfterFirst)
				.filter((call) => /^(pull|create|stop|pause|resume)\b/u.test(call)),
		).toEqual([]);
		expect(host.runningImage()).toBe(PREVIOUS);
		expect(again.resources[0]?.physicalId).toBe(
			`hobo-ci-runners/box/controller@${digestOf(PREVIOUS)}`,
		);
		// Another Set (newer Freight) is converged as usual.
		const next = {
			...realizeInput(TARGET),
			desired: create(SetRecordSchema, { setId: "set_next", campId: BOX }),
		};
		expect((await chosen.value.converge(next, ctx)).status).toBe(
			ReconcileStatus.CONVERGED,
		);
		expect(host.runningImage()).toBe(TARGET);
	});

	it("observe is CONVERGED only at the Set's digest, serving; otherwise DRIFTED", async () => {
		await writeConfig();
		const host = new FakeRunnerHost({ running: PREVIOUS });
		const chosen = await realizerFor(host);
		if (!chosen.ok) throw new Error(chosen.reasons[0]?.message);
		expect(
			(await chosen.value.observe(realizeInput(PREVIOUS), ctx)).status,
		).toBe(ReconcileStatus.CONVERGED);
		expect((await chosen.value.observe(realizeInput(TARGET), ctx)).status).toBe(
			ReconcileStatus.DRIFTED,
		);
	});

	it("converge is CONVERGED only at the Set's digest: a healthy controller at another digest is CONVERGING", async () => {
		const host = new FakeRunnerHost({ running: PREVIOUS });
		const resolver = createRunnerHostResolver({
			hostId: "box",
			hostKind: "box-worker",
			host: host.ports(),
			now: () => host.nowMs,
		});
		const realizer = createRunnerHostRealizer({
			// A resolver whose reconcile reports success without moving the
			// host: the realizer must not take its word for the digest.
			resolver: {
				...resolver,
				reconcile: async (request, transport) => {
					const read = await resolver.read?.(request, transport);
					if (!read) throw new Error("no controller");
					return read;
				},
			},
			hostId: "box",
			credentialRef: CONFIG.credentialRef,
			now: () => host.nowMs,
		});
		const observed = await realizer.converge(realizeInput(TARGET), ctx);
		expect(observed.status).toBe(ReconcileStatus.CONVERGING);
		expect(observed.setId).toBe("");
		expect(observed.resources[0]?.physicalId).toBe(
			`hobo-ci-runners/box/controller@${digestOf(PREVIOUS)}`,
		);
		expect((await realizer.converge(realizeInput(PREVIOUS), ctx)).status).toBe(
			ReconcileStatus.CONVERGED,
		);
	});

	it("a Set without a runner-host row is BLOCKED, the host untouched", async () => {
		const host = new FakeRunnerHost({ running: PREVIOUS });
		const realizer = createRunnerHostRealizer({
			resolver: {
				providerId: "hobo-ci",
				productId: "hobo-ci.runner-host/v1",
				async reconcile() {
					throw new Error("must not be called");
				},
				async delete() {},
			},
			hostId: "box",
			credentialRef: CONFIG.credentialRef,
			now: () => host.nowMs,
		});
		const observed = await realizer.converge(realizeInput(undefined), ctx);
		expect(observed.status).toBe(ReconcileStatus.BLOCKED);
		expect(observed.reasons[0]?.code).toBe("runner-host-image-unresolved");
		expect(host.calls).toEqual([]);
	});
});

describe("the runner fleet's verify suite (Station side)", () => {
	const FREIGHT = `sha256:${"f".repeat(64)}`;
	const SET = create(SetRecordSchema, {
		setId: "set_target",
		campId: BOX,
		freightId: FREIGHT,
		createdAt: "2026-11-12T10:00:00.000Z",
	});
	function suiteWith(
		input: Readonly<{
			observed?: Parameters<
				typeof create<typeof ReconcileObservationRecordSchema>
			>[1];
			ready?: ConditionStatus;
			set?: typeof SET;
		}>,
	) {
		const others: string[] = [];
		const suite = createRunnerHostVerifySuite({
			desired: {
				current: async () => input.set ?? SET,
				status: async () =>
					input.observed
						? create(ReconcileObservationRecordSchema, input.observed)
						: undefined,
			},
			inventory: {
				status: async (campId) =>
					create(CampStatusRecordSchema, {
						campId,
						conditions:
							input.ready === undefined
								? []
								: [
										{
											type: CampConditionType.READY,
											status: input.ready,
											reason: "runner-host-healthy",
										},
									],
					}),
			},
			otherwise: {
				async run(request) {
					others.push(request.suite);
					return { ok: true, value: {} };
				},
			},
		});
		const run = (campId: CampId = BOX, suite = RUNNER_HOST_VERIFY_SUITE) =>
			suiteRun(campId, suite);
		async function suiteRun(campId: CampId, name: string) {
			return suite.run(
				// SAFETY: the Freight id the Set above names.
				{ suite: name, campId, freightId: FREIGHT as FreightId },
				ctx,
			);
		}
		return { run, others };
	}

	it("passes on the agent's own CONVERGED report of the current Set with the host ready", async () => {
		const { run } = suiteWith({
			observed: {
				campId: BOX,
				setId: "set_target",
				status: ReconcileStatus.CONVERGED,
				observedAt: "2026-11-12T10:05:00.000Z",
			},
			ready: ConditionStatus.TRUE,
		});
		expect((await run()).ok).toBe(true);
	});

	it("does not complete until the agent reports on the Set, so the engine retries it", async () => {
		const stale = suiteWith({
			observed: {
				campId: BOX,
				setId: "set_previous",
				status: ReconcileStatus.CONVERGED,
				observedAt: "2026-11-12T10:05:00.000Z",
			},
			ready: ConditionStatus.TRUE,
		});
		await expect(stale.run()).rejects.toThrow(/runner-host-verify-pending/u);
		await expect(suiteWith({}).run()).rejects.toThrow(
			/runner-host-verify-pending/u,
		);
		// A refusal made before this Set was applied is about an older one.
		const older = suiteWith({
			observed: {
				campId: BOX,
				status: ReconcileStatus.BLOCKED,
				observedAt: "2026-11-12T09:59:59.000Z",
			},
		});
		await expect(older.run()).rejects.toThrow(/runner-host-verify-pending/u);
	});

	it("fails a Set the agent refused (a failed verify it restored), a host that is not ready, and a superseded Set", async () => {
		const blocked = await suiteWith({
			observed: {
				campId: BOX,
				status: ReconcileStatus.BLOCKED,
				observedAt: "2026-11-12T10:05:00.000Z",
				reasons: [
					create(ReasonRecordSchema, { code: "runner-host-verify-failed" }),
				],
			},
			ready: ConditionStatus.TRUE,
		}).run();
		expect(blocked.ok ? "" : blocked.reasons[0]?.code).toBe(
			"runner-host-not-converged",
		);
		expect(blocked.ok ? "" : blocked.reasons[0]?.message).toContain(
			"runner-host-verify-failed",
		);
		const unready = await suiteWith({
			observed: {
				campId: BOX,
				setId: "set_target",
				status: ReconcileStatus.CONVERGED,
				observedAt: "2026-11-12T10:05:00.000Z",
			},
			ready: ConditionStatus.FALSE,
		}).run();
		expect(unready.ok ? "" : unready.reasons[0]?.code).toBe(
			"runner-host-unready",
		);
		const superseded = await suiteWith({
			set: create(SetRecordSchema, {
				...SET,
				freightId: `sha256:${"e".repeat(64)}`,
			}),
		}).run();
		expect(superseded.ok ? "" : superseded.reasons[0]?.code).toBe(
			"runner-host-verify-superseded",
		);
	});

	it("refuses a Camp outside the fleet and hands every other suite to the composed port", async () => {
		const { run, others } = suiteWith({});
		// SAFETY: a Camp id outside the runner fleet's Yard.
		const outside = await run("hobo-release/npm" as CampId);
		expect(outside.ok ? "" : outside.reasons[0]?.code).toBe(
			"runner-host-camp-unbound",
		);
		expect((await run(BOX, "smoke")).ok).toBe(true);
		expect(others).toEqual(["smoke"]);
	});
});

describe("runner-host health reaches Camp inventory (Station side)", () => {
	it("an unready host is tainted NO_PLACE with health conditions, and untainted once ready", async () => {
		const home = await mkdtemp(join(tmpdir(), "runner-host-health-"));
		dir = home;
		const topology = join(home, "camps.json");
		await writeFile(
			topology,
			JSON.stringify({
				camps: [
					{
						campId: BOX,
						yardId: "hobo-ci-runners",
						provider: "self-hosted",
						envType: "ci",
						labels: { "hobo.ci/serves-hobo": "true" },
					},
				],
			}),
		);
		let nowMs = Date.parse("2026-11-12T10:00:00.000Z");
		const opened = await openCdRuntime({
			env: { HOBO_HOME: home },
			home,
			cwd: home,
			simulate: false,
			now: () => nowMs,
			topologyFiles: [topology],
		});
		if (!opened.ok) throw new Error(opened.reasons[0]?.message);
		const station = opened.value;
		try {
			const host = new FakeRunnerHost({ running: PREVIOUS });
			const report = (claims: readonly { name: string; value: string }[]) =>
				create(ReconcileObservationRecordSchema, {
					campId: BOX,
					resources: [
						create(ResourceObservationSchema, {
							resource: "runner-controller",
							kind: "hobo-ci.runner-host/v1",
						}),
					],
					claims: claims.map((claim) => create(CampClaimRecordSchema, claim)),
				});
			const expired = [
				{ name: "hobo.ci/observation", value: "expired" },
				{
					name: "hobo.ci/observation-valid-until",
					value: new Date(nowMs - 1).toISOString(),
				},
				{ name: "hobo.ci/runner-host-ready", value: "false" },
			];
			const ingest = (claims: typeof expired) =>
				ingestRunnerHostHealth({
					inventory: station.cd.inventory,
					observation: report(claims),
					tenant: station.config.tenant,
					now: () => nowMs,
				});
			// Concurrent reports race nothing: each states readiness outright.
			expect(
				await Promise.all([ingest(expired), ingest(expired), ingest(expired)]),
			).toEqual(Array(3).fill({ ingested: true, ready: false }));
			const tainted = await station.cd.inventory.status(BOX);
			expect(
				tainted?.taints.filter((t) => t.key === RUNNER_HOST_UNREADY_TAINT),
			).toHaveLength(1);
			expect(
				tainted?.taints.find((t) => t.key === RUNNER_HOST_UNREADY_TAINT)
					?.effect,
			).toBe(TaintEffect.NO_PLACE);
			expect(
				tainted?.conditions.find(
					(c) =>
						c.type === CampConditionType.READY &&
						c.source === SignalSource.HEALTH_SOURCE,
				)?.reason,
			).toBe("observation-expired");

			nowMs += 1_000;
			const fresh = [
				{ name: "hobo.ci/observation", value: "fresh" },
				{
					name: "hobo.ci/observation-valid-until",
					value: new Date(nowMs + 60_000).toISOString(),
				},
				{ name: "hobo.ci/runner-host-ready", value: "true" },
			];
			expect(await Promise.all([ingest(fresh), ingest(fresh)])).toEqual(
				Array(2).fill({ ingested: true, ready: true }),
			);
			const cleared = await station.cd.inventory.status(BOX);
			expect(
				cleared?.taints.some((t) => t.key === RUNNER_HOST_UNREADY_TAINT),
			).toBe(false);
			// Only a runner-host agent's report is read as runner health.
			const other = create(ReconcileObservationRecordSchema, { campId: BOX });
			expect(
				await ingestRunnerHostHealth({
					inventory: station.cd.inventory,
					observation: other,
					tenant: station.config.tenant,
					now: () => nowMs,
				}),
			).toEqual({ ingested: false });
			expect(host.calls).toEqual([]);
		} finally {
			await station.close();
		}
	});
});

describe("a failed health ingest is reported, never silent", () => {
	it("rejects with the inventory's refusal, for the feed wrapper to hand to onError", async () => {
		const refused = {
			ok: false as const,
			reasons: [
				create(ReasonRecordSchema, {
					code: "camp-unknown",
					message: "not declared",
				}),
			],
		};
		const unused = async () => {
			throw new Error("not reached after a refused observe");
		};
		await expect(
			ingestRunnerHostHealth({
				inventory: {
					observe: async () => refused,
					taint: unused,
					untaint: unused,
				},
				observation: create(ReconcileObservationRecordSchema, {
					campId: BOX,
					resources: [
						create(ResourceObservationSchema, {
							resource: "runner-controller",
							kind: "hobo-ci.runner-host/v1",
						}),
					],
				}),
				tenant: "local",
				now: () => 0,
			}),
		).rejects.toThrow(
			`runner-host-health-ingest-failed: observe for ${BOX}: camp-unknown: not declared`,
		);
	});
});

describe("Station Rails declared beside the runner fleet's Camps", () => {
	const journal = (active?: Awaited<ReturnType<RailCatalog["active"]>>) =>
		({
			active: async () => active,
			byDigest: async () => undefined,
		}) satisfies RailCatalog;

	it("a delivery module may export rails; the Rail binds the Camp set and approves its provider", async () => {
		expect(
			parseDeliveryModule({ rails: [runnerFleetRail()], camps: [] }).ok,
		).toBe(true);
		const parsed = parseDeclaredRails(
			{ rails: [runnerFleetRail()] },
			{ stationId: "station-a", source: "hobo.delivery.ts" },
		);
		if (!parsed.ok) throw new Error(parsed.message);
		const catalog = declaredRailCatalog(journal(), parsed.value);
		if (!catalog.ok) throw new Error("conflict");
		const active = await catalog.value.active("station-a");
		expect(active?.delivery).toEqual({ campSets: ["hobo-ci-runner-fleet"] });
		expect(active?.railDigest).toMatch(/^sha256:[0-9a-f]{64}$/u);
		expect(await catalog.value.approvedProviders("station-a")).toEqual([
			"self-hosted",
		]);
		expect(await catalog.value.approvedProviders("station-b")).toBeUndefined();
	});

	it("a Rail the Station's journal activated wins, and its providers stay unknown (fail closed)", async () => {
		const parsed = parseDeclaredRails(
			{ rails: [runnerFleetRail()] },
			{ stationId: "station-a", source: "hobo.delivery.ts" },
		);
		if (!parsed.ok) throw new Error(parsed.message);
		const governed = {
			railId: "rail-governed",
			railDigest: `sha256:${"9".repeat(64)}` as const,
			stationId: "station-a",
			status: "active" as const,
		};
		const catalog = declaredRailCatalog(journal(governed), parsed.value);
		if (!catalog.ok) throw new Error("conflict");
		expect((await catalog.value.active("station-a"))?.railId).toBe(
			"rail-governed",
		);
		expect(await catalog.value.approvedProviders("station-a")).toBeUndefined();
	});

	it("refuses a Rail without approved providers, and two Rails for one Station", () => {
		const empty = parseDeclaredRails(
			{ rails: [{ ...runnerFleetRail(), approvedProviders: [] }] },
			{ stationId: "s", source: "f" },
		);
		expect(empty.ok ? "" : empty.code).toBe("cd-topology-invalid");
		const two = parseDeclaredRails(
			{
				rails: [runnerFleetRail(), { ...runnerFleetRail(), version: "2" }],
			},
			{ stationId: "s", source: "f" },
		);
		if (!two.ok) throw new Error(two.message);
		const catalog = declaredRailCatalog(journal(), two.value);
		expect(catalog.ok ? "" : catalog.reasons[0]?.code).toBe("cd-rail-conflict");
	});
});

describe("agent run on a host whose controller is a supervised process (in-process e2e)", () => {
	/**
	 * `agentRealizer` with the host's own default ports: the supervisor's
	 * control files and the worker's data directory, nothing injected. The
	 * realizer's waits run the host (supervisor pass, worker beat).
	 */
	async function processAgent(
		options: Readonly<{
			hostKind?: "box-worker" | "developer-device";
			unhealthy?: (images: string[]) => string[];
			offline?: boolean;
		}> = {},
	) {
		await writeConfig();
		const source = join(dir, "releases");
		const local = options.hostKind === "developer-device";
		const releases = await writeReleases(
			source,
			[
				"export const v = 1;\n",
				"export const v = 2;\n",
				"export const v = 3;\n",
			],
			local
				? RUNNER_RELEASE_ARTIFACTS.localRunnerRelease
				: RUNNER_RELEASE_ARTIFACTS.workerRelease,
		);
		const digests = releases.map((release) => release.digest);
		const host = new SupervisedRunnerHost({
			dataDirectory: join(dir, "data"),
			hostKind: options.hostKind ?? "box-worker",
			unhealthy: options.unhealthy?.(digests) ?? [],
			...(options.offline ? { offline: true } : undefined),
		});
		await writeFile(
			configPath,
			JSON.stringify({
				...CONFIG,
				hostKind: options.hostKind ?? "box-worker",
				worker: local
					? { directory: join(dir, "data") }
					: { database: join(dir, "data", "worker.sqlite") },
				controller: { mode: "process", releases: source },
			}),
		);
		const chosen = await agentRealizer({
			simulate: false,
			env: { [CD_RUNNER_HOST_ENV]: configPath },
			cwd: "/",
			now: () => host.nowMs,
			sleep: async (ms) => {
				host.nowMs += ms;
				await host.tick();
			},
			campIds: [BOX],
			simulated: () => {
				throw new Error("not simulated");
			},
		});
		if (!chosen.ok) throw new Error(chosen.reasons[0]?.message);
		return {
			realizer: chosen.value,
			host,
			/** The runner-host row each version's Freight resolves to. */
			sets: releases.map((release) => release.parameters),
			digests,
			images: releases.map((release) => release.image),
		};
	}

	it("swaps the box worker to the release its Freight pairs with the image, by the release's own digest", async () => {
		const { realizer, host, sets, digests, images } = await processAgent();
		const [v1, v2] = sets;
		const [d1, d2] = digests;
		// The image's manifest digest is not the release's: a process host
		// runs the release the Set's row names, never the image digest.
		expect(digestOf(images[1] ?? "")).not.toBe(d2);
		expect(v2?.workerRelease).toBe(`hobo-ci-worker-release@${d2}`);
		const first = await realizer.converge(setInput(v1), ctx);
		expect(first.status).toBe(ReconcileStatus.CONVERGED);
		expect(host.running()).toEqual([d1]);
		const second = await realizer.converge(setInput(v2), ctx);
		expect(second.status).toBe(ReconcileStatus.CONVERGED);
		expect(second.resources[0]?.physicalId).toBe(
			`hobo-ci-runners/box/controller@${d2}`,
		);
		expect(host.running()).toEqual([d2]);
		expect(
			second.claims.find((claim) => claim.name === "hobo.ci/runner-host-ready")
				?.value,
		).toBe("true");
		expect((await realizer.observe(setInput(v2), ctx)).status).toBe(
			ReconcileStatus.CONVERGED,
		);
	});

	it("refuses a Set that carries only the image, which a process host cannot run", async () => {
		const { realizer, host, images } = await processAgent();
		const observed = await realizer.converge(realizeInput(images[0]), ctx);
		expect(observed.status).toBe(ReconcileStatus.BLOCKED);
		expect(observed.reasons[0]?.code).toBe("runner-host-release-unresolved");
		expect(observed.reasons[0]?.remediation).toContain("releaseIndexBase");
		expect(host.running()).toEqual([]);
	});

	it("restores the previous release when the new one never serves, BLOCKED with the realizer's code", async () => {
		const { realizer, host, sets, digests } = await processAgent({
			unhealthy: (all) => [all[2] ?? ""],
		});
		const [v1, , broken] = sets;
		const [d1] = digests;
		await realizer.converge(setInput(v1), ctx);
		const observed = await realizer.converge(setInput(broken), ctx);
		expect(observed.status).toBe(ReconcileStatus.BLOCKED);
		expect(observed.reasons[0]?.code).toBe("runner-host-verify-failed");
		expect(observed.reasons[0]?.message).toContain(
			`restored and observed the previous controller ${d1}`,
		);
		expect(host.running()).toEqual([d1]);
		expect(observed.resources[0]?.physicalId).toBe(
			`hobo-ci-runners/box/controller@${d1}`,
		);
	});

	it("converges a local runner once its runner is online in GitHub, and not before", async () => {
		const online = await processAgent({ hostKind: "developer-device" });
		const [v1] = online.sets;
		// A local runner runs its own release, not the box worker's.
		expect(v1?.localRunnerRelease).toBe(
			`hobo-ci-local-runner-release@${online.digests[0]}`,
		);
		expect((await online.realizer.converge(setInput(v1), ctx)).status).toBe(
			ReconcileStatus.CONVERGED,
		);
		expect(online.host.running()).toEqual([online.digests[0]]);

		const offline = await processAgent({
			hostKind: "developer-device",
			offline: true,
		});
		const blocked = await offline.realizer.converge(
			setInput(offline.sets[0]),
			ctx,
		);
		expect(blocked.status).toBe(ReconcileStatus.BLOCKED);
		expect(blocked.reasons[0]?.message).toContain(
			"no registered runner is online",
		);
	});
});
