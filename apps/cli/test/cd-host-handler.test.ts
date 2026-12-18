/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Yard fixtures are partial records cast once to the type under test. */
import { createSecretKey, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create, toJson } from "@bufbuild/protobuf";
import {
	type CampId,
	CampManagement,
	type CampTopology,
	CD_EVENTS,
	CD_STREAMS,
	type CdContext,
	type FeedResponse,
	type ReconcileObservationRecord,
	type ReconcilerId,
	ReleaseRecordedRecordSchema,
	ReleaseRecordSchema,
} from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { releaseId } from "@hobo/cd-core/freight";
import {
	createPlanGeneration,
	inspectReleasePlan,
} from "@hobo/cd-core/promotion";
import { createReleaseOperations } from "@hobo/cd-core/reconcile";
import { asCamp } from "@hobo/cd-core/rollout";
import { parseReleaseActionResponse } from "@hobo/cd-core/service";
import { type JsonObject, parseFenceToken } from "@hobo/core";
import { describe, expect, it } from "vitest";
import { composeCdHost, HOST_PASS_SUCCEEDED } from "../src/cd-host.js";
import type { CdReleaseOperators } from "../src/cd-operators.js";
import { openCdRuntime } from "../src/cd-runtime.js";
import { startCdServer } from "../src/cd-serve.js";
import { openCdStore } from "../src/cd-store.js";

function yard(name: string, camps: { id: string; envType: string }[]) {
	return {
		kind: "yard",
		name,
		providerId: "vercel",
		regions: ["us-east-1"],
		labels: {},
		camps: camps.map((c) => ({
			kind: "camp",
			id: c.id,
			envType: c.envType,
			labels: {},
		})),
	} as never;
}

async function withRuntime(
	body: (
		runtime: Extract<
			Awaited<ReturnType<typeof openCdRuntime>>,
			{ ok: true }
		>["value"],
	) => Promise<void>,
) {
	const home = await mkdtemp(join(tmpdir(), "hobo-cd-host-"));
	const opened = await openCdRuntime({
		env: {},
		home,
		cwd: home,
		simulate: true,
		now: () => Date.UTC(2026, 10, 17),
		yards: [yard("edge", [{ id: "prod", envType: "production" }])],
	});
	if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
	try {
		await body(opened.value);
	} finally {
		await opened.value.close();
		await rm(home, { recursive: true, force: true });
	}
}

const get = (path: string) => ({
	method: "GET",
	path,
	headers: {},
	body: new Uint8Array(),
});
const json = (body: FeedResponse["body"]) => {
	if (!(body instanceof Uint8Array)) throw new Error("expected a whole body");
	return JSON.parse(new TextDecoder().decode(body));
};

type TestRuntime = Extract<
	Awaited<ReturnType<typeof openCdRuntime>>,
	{ ok: true }
>["value"];

function fakeReconciler(
	reconcileOnce: (
		campId: CampId,
		ctx: CdContext,
	) => Promise<ReconcileObservationRecord>,
) {
	return {
		reconcilerId: "test-reconciler",
		mode: 0,
		run: async () => {},
		reconcileOnce,
	} as never;
}

function campTopology(
	campId: string,
	management: CampManagement,
): CampTopology {
	return {
		campId: campId as CampId,
		yardId: "edge",
		stationId: "station",
		provider: "vercel",
		regions: ["us-east-1"],
		envType: "production",
		labels: {},
		management,
	};
}

describe("composeCdHost", () => {
	it("is ready in composed mode only after one successful pass", async () => {
		await withRuntime(async (runtime) => {
			const host = await composeCdHost({
				runtime,
				holderId: "test-fn",
				readiness: "composed",
			});
			const signal = AbortSignal.timeout(5_000);
			expect((await host.handle(get("/healthz"), signal)).status).toBe(200);
			expect(host.handleOperatorAction).toBeUndefined();
			expect((await host.handle(get("/v1/cd/releases"), signal)).status).toBe(
				401,
			);
			const beforePass = await host.handle(get("/readyz"), signal);
			expect(beforePass.status).toBe(503);
			await host.pass();
			const ready = await host.handle(get("/readyz"), signal);
			expect(ready.status).toBe(200);
			expect(json(ready.body)).toMatchObject({
				readiness: "composed",
				refusals: [],
			});
			expect((await host.handle(get("/elsewhere"), signal)).status).toBe(404);
			const openapi = await host.handle(
				get(`${host.pathPrefix}openapi.json`),
				signal,
			);
			expect(openapi.status).toBe(200);
		});
	});

	it("is not ready by the service rule until its loop starts", async () => {
		await withRuntime(async (runtime) => {
			const host = await composeCdHost({ runtime, holderId: "test-loop" });
			const ready = await host.handle(
				get("/readyz"),
				AbortSignal.timeout(5_000),
			);
			expect(ready.status).toBe(503);
		});
	});

	it("is not ready in service mode while composition refusals stand", async () => {
		await withRuntime(async (runtime) => {
			const refusing: TestRuntime = {
				...runtime,
				conductor: () => {
					throw new Error("conductor refused");
				},
			};
			const host = await composeCdHost({
				runtime: refusing,
				holderId: "test-service-refused",
			});
			expect(host.refusals).toContain("cd-host-refused");
			await host.service.start();
			try {
				expect(host.service.ready()).toBe(true);
				const ready = await host.handle(
					get("/readyz"),
					AbortSignal.timeout(5_000),
				);
				expect(ready.status).toBe(503);
			} finally {
				await host.service.drain(AbortSignal.timeout(5_000));
			}
		});
	});

	it("manages only camps with MANAGED management", async () => {
		await withRuntime(async (runtime) => {
			const camps: readonly CampTopology[] = [
				campTopology("edge/managed", CampManagement.MANAGED),
				campTopology("edge/watched", CampManagement.OBSERVE_ONLY),
				campTopology("edge/unknown", CampManagement.UNSPECIFIED),
			];
			const conducted: (readonly CampId[])[] = [];
			const overridden: TestRuntime = {
				...runtime,
				cd: {
					...runtime.cd,
					topology: {
						camps: async () => camps,
						camp: async (campId: CampId) =>
							camps.find((camp) => camp.campId === campId),
					},
				},
				conductor: (campIds: readonly CampId[]) => {
					conducted.push(campIds);
					return fakeReconciler(
						async () => ({ reasons: [], status: 0 }) as never,
					);
				},
			};
			const host = await composeCdHost({
				runtime: overridden,
				holderId: "test-managed",
				readiness: "composed",
			});
			expect(host.managed).toEqual(["edge/managed"]);
			expect(conducted).toEqual([["edge/managed"]]);
		});
	});

	it("refuses readiness by code when the topology has no MANAGED camps", async () => {
		await withRuntime(async (runtime) => {
			const camps: readonly CampTopology[] = [
				campTopology("edge/watched", CampManagement.OBSERVE_ONLY),
			];
			const overridden: TestRuntime = {
				...runtime,
				cd: {
					...runtime.cd,
					topology: {
						camps: async () => camps,
						camp: async (campId: CampId) =>
							camps.find((camp) => camp.campId === campId),
					},
				},
			};
			const host = await composeCdHost({
				runtime: overridden,
				holderId: "test-no-managed",
				readiness: "composed",
			});
			expect(host.managed).toEqual([]);
			expect(host.refusals).toContain("cd-no-managed-camps");
			const report = await host.pass();
			expect(report.skipped).toBe(false);
			const recorded: string[] = [];
			for await (const event of runtime.store.read(
				`${runtime.config.tenant}:cd-host-pass`,
			))
				recorded.push(event.type);
			expect(recorded).toEqual([]);
			const ready = await host.handle(
				get("/readyz"),
				AbortSignal.timeout(5_000),
			);
			expect(ready.status).toBe(503);
		});
	});

	it("stays not ready when every camp fails to reconcile", async () => {
		await withRuntime(async (runtime) => {
			const failing: TestRuntime = {
				...runtime,
				conductor: () =>
					fakeReconciler(
						async () =>
							({
								reasons: [
									{
										code: "reconcile-failed",
										message: "the provider refused",
										remediation: "fix the camp",
									},
								],
								status: 0,
							}) as never,
					),
			};
			const host = await composeCdHost({
				runtime: failing,
				holderId: "test-all-failed",
				readiness: "composed",
			});
			const report = await host.pass();
			expect(report.skipped).toBe(false);
			expect(report.reconciled.every((entry) => !entry.ok)).toBe(true);
			const recorded: string[] = [];
			for await (const event of runtime.store.read(
				`${runtime.config.tenant}:cd-host-pass`,
			))
				recorded.push(event.type);
			expect(recorded).toEqual([]);
			const ready = await host.handle(
				get("/readyz"),
				AbortSignal.timeout(5_000),
			);
			expect(ready.status).toBe(503);
			expect(json(ready.body)).toMatchObject({
				readiness: "composed",
				refusals: [],
			});
		});
	});

	it("ticks the journal's fleet every pass, even when every camp fails", async () => {
		await withRuntime(async (runtime) => {
			let ticks = 0;
			const failing: TestRuntime = {
				...runtime,
				maintainJournal: async () => {
					ticks += 1;
				},
				conductor: () =>
					fakeReconciler(
						async () =>
							({
								reasons: [
									{
										code: "reconcile-failed",
										message: "the provider refused",
										remediation: "fix the camp",
									},
								],
								status: 0,
							}) as never,
					),
			};
			const host = await composeCdHost({
				runtime: failing,
				holderId: "test-journal",
				readiness: "composed",
			});
			expect((await host.pass()).journal).toEqual({ state: "maintained" });
			expect((await host.pass()).journal).toEqual({ state: "maintained" });
			expect(ticks).toBe(2);
		});
	});

	it("reports a fleet tick that failed instead of failing the pass", async () => {
		await withRuntime(async (runtime) => {
			const host = await composeCdHost({
				runtime: {
					...runtime,
					maintainJournal: async () => {
						throw new Error("standby b unreachable");
					},
				},
				holderId: "test-journal-failed",
				readiness: "composed",
			});
			const report = await host.pass();
			expect(report.skipped).toBe(false);
			expect(report.journal).toEqual({
				state: "failed",
				detail: "standby b unreachable",
			});
		});
	});

	it("says no fleet was ticked when the journal is not a fleet", async () => {
		await withRuntime(async (runtime) => {
			const host = await composeCdHost({
				runtime,
				holderId: "test-journal-none",
				readiness: "composed",
			});
			expect((await host.pass()).journal).toEqual({ state: "none" });
		});
	});

	it("runs one bounded pass", async () => {
		await withRuntime(async (runtime) => {
			const host = await composeCdHost({
				runtime,
				holderId: "test-pass",
				readiness: "composed",
			});
			const { tick, reconciled, skipped } = await host.pass();
			expect(skipped).toBe(false);
			expect(host.managed).toEqual(["edge/prod"]);
			expect(reconciled.map((r) => r.campId)).toEqual(["edge/prod"]);
			expect(tick.steps.length).toBeGreaterThan(0);
			const recorded: unknown[] = [];
			for await (const event of runtime.store.read(
				`${runtime.config.tenant}:cd-host-pass`,
			))
				recorded.push(event.data);
			expect(recorded).toEqual([
				{ atMs: Date.UTC(2026, 10, 17), campIds: ["edge/prod"] },
			]);
		});
	});

	it("skips the pass while another holder holds the fleet pass lease", async () => {
		await withRuntime(async (runtime) => {
			let releaseGate = () => {};
			const gate = new Promise<void>((resolve) => {
				releaseGate = resolve;
			});
			let signalEntered = () => {};
			const entered = new Promise<void>((resolve) => {
				signalEntered = resolve;
			});
			const gated: TestRuntime = {
				...runtime,
				conductor: () =>
					fakeReconciler(async () => {
						signalEntered();
						await gate;
						return { reasons: [], status: 0 } as never;
					}),
			};
			const first = await composeCdHost({
				runtime: gated,
				holderId: "test-fleet-a",
				readiness: "composed",
				fleetPassLease: true,
			});
			const second = await composeCdHost({
				runtime: gated,
				holderId: "test-fleet-b",
				readiness: "composed",
				fleetPassLease: true,
			});
			const running = first.pass();
			await entered;
			try {
				const skipped = await second.pass(AbortSignal.timeout(5_000));
				expect(skipped.skipped).toBe(true);
				expect(skipped.reconciled).toEqual([]);
			} finally {
				releaseGate();
			}
			const completed = await running;
			expect(completed.skipped).toBe(false);
		});
	});

	it("does not record a successful pass after the caller hits the deadline", async () => {
		await withRuntime(async (runtime) => {
			let releaseGate = () => {};
			const gate = new Promise<void>((resolve) => {
				releaseGate = resolve;
			});
			const slow: TestRuntime = {
				...runtime,
				conductor: () =>
					fakeReconciler(async () => {
						await gate;
						return { reasons: [], status: 0 } as never;
					}),
			};
			const host = await composeCdHost({
				runtime: slow,
				holderId: "test-deadline-no-record",
				readiness: "composed",
				passDeadlineMs: 30,
			});
			const ghost = host.pass();
			await new Promise((resolve) => setTimeout(resolve, 40));
			await expect(ghost).rejects.toThrow("cd pass deadline exceeded");
			releaseGate();
			await new Promise((resolve) => setTimeout(resolve, 0));
			const recorded: unknown[] = [];
			for await (const event of runtime.store.read(
				`${runtime.config.tenant}:cd-host-pass`,
			))
				recorded.push(event.data);
			expect(recorded).toEqual([]);
			const ready = await host.handle(
				get("/readyz"),
				AbortSignal.timeout(5_000),
			);
			expect(ready.status).toBe(503);
		});
	});

	it("bounds a pass by its deadline and frees the slot once the bounded pass settles", async () => {
		await withRuntime(async (runtime) => {
			const signals: (AbortSignal | undefined)[] = [];
			let calls = 0;
			const slow: TestRuntime = {
				...runtime,
				conductor: () =>
					fakeReconciler(async (_campId, ctx) => {
						calls += 1;
						signals.push(ctx.signal);
						await new Promise<void>((resolve, reject) => {
							if (ctx.signal?.aborted) {
								reject(
									ctx.signal.reason instanceof Error
										? ctx.signal.reason
										: new Error("cd pass aborted"),
								);
								return;
							}
							const timer = setTimeout(resolve, 150);
							ctx.signal?.addEventListener(
								"abort",
								() => {
									clearTimeout(timer);
									reject(
										ctx.signal?.reason instanceof Error
											? ctx.signal.reason
											: new Error("cd pass aborted"),
									);
								},
								{ once: true },
							);
						});
						return { reasons: [], status: 0 } as never;
					}),
			};
			const host = await composeCdHost({
				runtime: slow,
				holderId: "test-deadline",
				readiness: "composed",
				passDeadlineMs: 30,
			});
			const first = host.pass();
			const second = host.pass();
			expect(second).toBe(first);
			await expect(second).rejects.toThrow("cd pass deadline exceeded");
			expect(signals[0]?.aborted).toBe(true);
			expect(calls).toBe(1);
			await new Promise((resolve) => setTimeout(resolve, 0));
			const third = host.pass();
			expect(third).not.toBe(first);
			await expect(third).rejects.toThrow("cd pass deadline exceeded");
			expect(calls).toBe(2);
			expect(signals[1]?.aborted).toBe(true);
		});
	});

	it("frees the pass slot at the deadline while the ghost run keeps the fleet lease", async () => {
		await withRuntime(async (runtime) => {
			let releaseGate = () => {};
			const gate = new Promise<void>((resolve) => {
				releaseGate = resolve;
			});
			let signalEntered = () => {};
			const entered = new Promise<void>((resolve) => {
				signalEntered = resolve;
			});
			const gated: TestRuntime = {
				...runtime,
				conductor: () =>
					fakeReconciler(async () => {
						signalEntered();
						await gate;
						return { reasons: [], status: 0 } as never;
					}),
			};
			const stalled = await composeCdHost({
				runtime: gated,
				holderId: "test-deadline-lease-a",
				readiness: "composed",
				fleetPassLease: true,
				passDeadlineMs: 30,
			});
			const peer = await composeCdHost({
				runtime: gated,
				holderId: "test-deadline-lease-b",
				readiness: "composed",
				fleetPassLease: true,
			});
			const ghost = stalled.pass();
			await entered;
			await new Promise((resolve) => setTimeout(resolve, 40));
			const successor = stalled.pass();
			expect(successor).not.toBe(ghost);
			const queued = await peer.pass();
			expect(queued.skipped).toBe(true);
			expect(queued.skipReason).toBe("fleet-pass-lease-held");
			releaseGate();
			await new Promise((resolve) => setTimeout(resolve, 0));
			await expect(ghost).rejects.toThrow("cd pass deadline exceeded");
			const settled = await stalled.pass();
			expect(settled.skipped).toBe(false);
		});
	});

	it("ignores a pass record that reconciled fewer camps than it manages", async () => {
		await withRuntime(async (runtime) => {
			const host = await composeCdHost({
				runtime,
				holderId: "test-forged-record",
				readiness: "composed",
			});
			await runtime.store.append(
				`${runtime.config.tenant}:cd-host-pass`,
				[
					{
						type: HOST_PASS_SUCCEEDED,
						data: { atMs: Date.UTC(2026, 10, 17), campIds: [] },
					},
				],
				{
					expectedSeq: 0,
					actor: { kind: "service", id: "test-forged-record" },
					tenant: runtime.config.tenant,
				},
			);
			const ready = await host.handle(
				get("/readyz"),
				AbortSignal.timeout(5_000),
			);
			expect(ready.status).toBe(503);
		});
	});

	it("ignores a legacy pass record that stores only a camp count", async () => {
		await withRuntime(async (runtime) => {
			const host = await composeCdHost({
				runtime,
				holderId: "test-legacy-record",
				readiness: "composed",
			});
			await runtime.store.append(
				`${runtime.config.tenant}:cd-host-pass`,
				[
					{
						type: HOST_PASS_SUCCEEDED,
						data: { atMs: Date.UTC(2026, 10, 17), camps: 1 },
					},
				],
				{
					expectedSeq: 0,
					actor: { kind: "service", id: "test-legacy-record" },
					tenant: runtime.config.tenant,
				},
			);
			const ready = await host.handle(
				get("/readyz"),
				AbortSignal.timeout(5_000),
			);
			expect(ready.status).toBe(503);
		});
	});

	it("refuses composed readiness after camp replacement until a matching pass", async () => {
		await withRuntime(async (runtime) => {
			const host = await composeCdHost({
				runtime,
				holderId: "test-camp-swap-a",
				readiness: "composed",
			});
			await host.pass();
			const readyBefore = await host.handle(
				get("/readyz"),
				AbortSignal.timeout(5_000),
			);
			expect(readyBefore.status).toBe(200);
			const camps: readonly CampTopology[] = [
				campTopology("edge/preview", CampManagement.MANAGED),
			];
			const swapped: TestRuntime = {
				...runtime,
				cd: {
					...runtime.cd,
					topology: {
						camps: async () => camps,
						camp: async (campId: CampId) =>
							camps.find((camp) => camp.campId === campId),
					},
				},
			};
			const afterSwap = await composeCdHost({
				runtime: swapped,
				holderId: "test-camp-swap-b",
				readiness: "composed",
			});
			expect(afterSwap.managed).toEqual(["edge/preview"]);
			const readyAfterSwap = await afterSwap.handle(
				get("/readyz"),
				AbortSignal.timeout(5_000),
			);
			expect(readyAfterSwap.status).toBe(503);
			await afterSwap.pass();
			const readyAfterPass = await afterSwap.handle(
				get("/readyz"),
				AbortSignal.timeout(5_000),
			);
			expect(readyAfterPass.status).toBe(200);
		});
	});

	it("refuses pass without ticking when the conductor did not compose", async () => {
		await withRuntime(async (runtime) => {
			const refusing = {
				...runtime,
				conductor: () => {
					throw new Error("conductor refused");
				},
			};
			const host = await composeCdHost({
				runtime: refusing,
				holderId: "test-refused",
				readiness: "composed",
			});
			expect(host.refusals).toContain("cd-host-refused");
			await expect(host.pass()).rejects.toThrow("cd-host-refused");
		});
	});

	it("runs only one pass at a time", async () => {
		await withRuntime(async (runtime) => {
			const host = await composeCdHost({
				runtime,
				holderId: "test-flight",
				readiness: "composed",
			});
			const first = host.pass();
			const second = host.pass();
			const [firstReport, secondReport] = await Promise.all([first, second]);
			expect(secondReport).toBe(firstReport);
		});
	});

	it("shares one bounded promise across concurrent pass callers", async () => {
		await withRuntime(async (runtime) => {
			const host = await composeCdHost({
				runtime,
				holderId: "test-shared-flight",
				readiness: "composed",
			});
			const first = host.pass();
			const second = host.pass();
			expect(second).toBe(first);
			const [firstReport, secondReport] = await Promise.all([first, second]);
			expect(secondReport).toBe(firstReport);
		});
	});

	it("records successful passes on the tenant-scoped stream only", async () => {
		await withRuntime(async (runtime) => {
			const host = await composeCdHost({
				runtime,
				holderId: "test-tenant-stream",
				readiness: "composed",
			});
			await host.pass();
			const scoped: string[] = [];
			for await (const event of runtime.store.read(
				`${runtime.config.tenant}:cd-host-pass`,
			))
				scoped.push(event.type);
			expect(scoped).toContain(HOST_PASS_SUCCEEDED);
			const bare: string[] = [];
			for await (const event of runtime.store.read("cd-host-pass"))
				bare.push(event.type);
			expect(bare).toEqual([]);
		});
	});

	it("fails the pass when the successful pass cannot be recorded", async () => {
		await withRuntime(async (runtime) => {
			const append = runtime.store.append.bind(runtime.store);
			runtime.store.append = async (streamId, events, opts) => {
				if (streamId.endsWith("cd-host-pass"))
					throw new Error("journal append refused");
				return append(streamId, events, opts);
			};
			const host = await composeCdHost({
				runtime,
				holderId: "test-record-failure",
				readiness: "composed",
			});
			await expect(host.pass()).rejects.toMatchObject({
				code: "cd-host-pass-record-failed",
			});
			const ready = await host.handle(
				get("/readyz"),
				AbortSignal.timeout(5_000),
			);
			expect(ready.status).toBe(503);
		});
	});

	it("rejects pass records from the future or past the readiness window", async () => {
		await withRuntime(async (runtime) => {
			const base = Date.UTC(2026, 10, 17);
			let nowMs = base;
			const clocked: TestRuntime = {
				...runtime,
				ctx: { ...runtime.ctx, now: () => nowMs },
			};
			const host = await composeCdHost({
				runtime: clocked,
				holderId: "test-pass-ages",
				readiness: "composed",
			});
			await host.pass();
			const signal = AbortSignal.timeout(5_000);
			expect((await host.handle(get("/readyz"), signal)).status).toBe(200);
			nowMs = base - 60_000;
			expect((await host.handle(get("/readyz"), signal)).status).toBe(503);
			nowMs = base + 600_000;
			expect((await host.handle(get("/readyz"), signal)).status).toBe(503);
			nowMs = base + 60_000;
			expect((await host.handle(get("/readyz"), signal)).status).toBe(200);
		});
	});
});

const hash = (value: string) => sha256Digest(new TextEncoder().encode(value));
const tenant = "north";
const app = "checkout";
const proof = hash("approved");
const version = "2.4.0";
const at = Date.UTC(2026, 10, 17);
const expiresAt = at + 60000;
const release = create(ReleaseRecordSchema, {
	v: 1,
	app,
	version,
	members: [
		{
			key: "web",
			type: "static",
			os: "portable",
			arch: "universal",
			entry: "index.html",
			subject: { case: "content", value: hash("home") },
		},
	],
});
const id = releaseId(release);

function reviewedPlan(ctx: CdContext) {
	const action = {
		type: "static",
		os: "portable",
		arch: "universal",
		subject: "content",
		mediaType: "application/zip",
		runtime: "browser",
		approvalScope: "production",
		recovery: "restore",
		operation: "deploy",
		assurance: "identical-bytes",
		unit: "assignments",
		percentages: [100],
	} as const;
	const stepOrder = Array.from({ length: 10 }, (_, i) => `publish-${i}`);
	const checked = inspectReleasePlan(
		{
			release,
			generation: 0,
			expiresAt,
			currency: "USD",
			ceilingMinor: 500,
			stepOrder,
			assignments: stepOrder.map((stepId) => {
				const target = {
					app,
					campId: "east/shop",
					account: "team-a",
					project: "front",
					provider: "host",
					environment: "production",
					resourceId: stepId,
				};
				return {
					target,
					operation: action.operation,
					runtime: action.runtime,
					mediaType: action.mediaType,
					approvalScope: action.approvalScope,
					recovery: action.recovery,
					assurance: action.assurance,
					exposure: { unit: action.unit, percent: 100 },
					stepId,
					memberKey: "web",
					predecessorId: "2.3.0",
					stateVersion: "7",
					dependencyIds: [],
					costMinor: 45,
					configDigest: proof,
					secretVersionDigests: [hash("secret-version")],
					evidenceDigests: [proof],
					policyVersion: proof,
					compatibilityDigest: proof,
					probe: {
						tenant,
						target,
						revision: "cap-1",
						observedAt: at,
						expiresAt,
						actions: [action],
					},
				};
			}),
		},
		ctx,
	);
	if (!checked.ok) throw new Error(JSON.stringify(checked.reasons));
	return checked.value;
}

async function recordPlan(
	runtime: TestRuntime,
	plan: ReturnType<typeof reviewedPlan>,
) {
	const record = create(ReleaseRecordedRecordSchema, {
		releaseId: id,
		release,
		recordedAt: new Date(at).toISOString(),
		recordedBy: "reviewer",
		bindings: [
			{ key: "web", freightId: hash("freight"), evidenceRefs: [proof] },
		],
	});
	await runtime.store.append(
		CD_STREAMS.release(hash(JSON.stringify([tenant, app, version]))),
		[
			{
				type: CD_EVENTS.ReleaseRecorded,
				data: toJson(ReleaseRecordedRecordSchema, record),
			},
		],
		{ expectedSeq: 0, tenant, actor: runtime.ctx.principal },
	);
	const accepted = await createPlanGeneration(runtime.store, tenant, app).claim(
		plan,
		runtime.ctx,
	);
	expect(accepted.accepted).toBe(true);
}

describe("scoped release operators", () => {
	it("reopens ten reviewed operation receipts and suppresses duplicates through the authenticated listener", async () => {
		const home = await mkdtemp(join(tmpdir(), "hobo-cd-operator-"));
		const writes: string[] = [];
		const reviews: string[] = [];
		let revoked = false;
		let switchDuringReview = false;
		let signalPartial: ((signal: AbortSignal) => void) | undefined;
		const intent = {
			app,
			v: 1,
			reason: "publish reviewed application",
			expectedVersion: 7,
		};
		const boot = async (seed: boolean) => {
			const opened = await openCdRuntime({
				env: { HOBO_TENANT: tenant },
				cwd: home,
				home,
				simulate: true,
				now: () => at,
				openStore: (_, clock) =>
					openCdStore(
						{ backend: "sqlite", path: join(home, "operators.sqlite") },
						clock,
					),
			});
			if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
			const runtime = opened.value;
			const plan = reviewedPlan(runtime.ctx);
			if (seed) await recordPlan(runtime, plan);
			const operators: CdReleaseOperators = {
				cutover: {
					administer: async () => ({ ok: false, reason: "RELEASE_HOLD" }),
					admitted: async (command, ctx) =>
						command.subject.tenant === ctx.tenant &&
						command.subject.planDigest === plan.planDigest,
				},
				reprice: async () => ({
					planDigest: plan.planDigest,
					costMinor: plan.projectedMinor,
					ceilingMinor: plan.ceilingMinor,
					currency: plan.currency,
					reviewedCurrency: plan.currency,
				}),
				cursorKey: createSecretKey(randomBytes(32)),
				async authenticate({ kind, value }, signal) {
					if (
						kind !== "bearer" ||
						revoked ||
						![
							"Bearer operator",
							"Bearer partial",
							"Bearer foreign",
							"Bearer unknown",
							"Bearer hidden",
						].includes(value)
					)
						return;
					if (value === "Bearer partial") signalPartial?.(signal);
					return {
						audience: "cd-operator",
						kind,
						tenant: value === "Bearer foreign" ? "south" : tenant,
						principal: {
							kind: value === "Bearer unknown" ? "system" : "user",
							id: "reviewed-executor",
						},
						apps: value === "Bearer hidden" ? ["other"] : [app],
					};
				},
				bind({ store }) {
					const journal = createReleaseOperations(store, {
						tenant,
						holds: async () => true,
						authorize: async () => true,
					});
					return {
						role: async (_, scope) =>
							scope.verb === "propose" ? "proposal-agent" : "executor",
						current: async (request) => {
							const step =
								plan.assignments.find(
									(s) => s.targetId === request.subjectId,
								) ?? plan.assignments[0];
							if (!step) return;
							return {
								app,
								tenant,
								version: 7,
								generation: plan.generation,
								subjectId: request.subjectId,
								stepId: step.stepId,
								operation: step.operation,
								targetId: step.targetId,
								planDigest: plan.planDigest,
								expiresAt,
								state: "ready",
							};
						},
						authorize: async () => {
							if (switchDuringReview) revoked = true;
							return { allowed: true, reason: "AUTHORIZED" };
						},
						providerEvidence: async () => ({ status: "unknown" }),
						sources: { inspect: async () => ({ ok: true, value: [proof] }) },
						releases: {
							adopt: async () => {
								throw new Error("Unexpected adoption");
							},
						},
						decisions: {
							review: async (command, ctx) => {
								reviews.push(ctx.principal.id);
								return { ok: true, value: [command.requestDigest] };
							},
						},
						controller: {
							dispatch: async (command, ctx) => {
								const { stepId, targetId } = command.subject;
								const effect = await journal.perform(
									{
										plan,
										stepId,
										targetId,
										action: "deploy",
										requestDigest: proof,
										idempotencyKey: command.operationId,
									},
									{
										reconcilerId: "controller" as ReconcilerId,
										campId: asCamp("east/shop"),
										holderId: "worker",
										fence: parseFenceToken("1"),
										expiresAtMs: expiresAt,
									},
									{
										idempotent: false,
										observe: async () => ({ status: "unknown" }),
										send: async (ref) => {
											expect(ref.operationId).toBe(command.operationId);
											writes.push(stepId);
											return proof;
										},
									},
									ctx,
								);
								if (!effect.ok) throw new Error("Operation refused");
								return { ok: true, value: [proof] };
							},
						},
					};
				},
			};
			const server = await startCdServer({
				runtime,
				host: "127.0.0.1",
				port: 0,
				log: () => {},
				operators,
			});
			const url = `${server.url}/v1/cd/`;
			const read = (path: string, who = "operator") =>
				fetch(url + path, { headers: { authorization: `Bearer ${who}` } });
			const post = async (verb: string, body: JsonObject, who = "operator") => {
				const result = await fetch(`${url}actions/${verb}`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${who}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({ ...body, verb }),
				});
				return {
					status: result.status,
					value: parseReleaseActionResponse(await result.json()),
				};
			};
			const execute = () =>
				Promise.all(
					plan.assignments.map((step) =>
						post("execute", {
							...intent,
							subjectId: step.targetId,
							idempotencyKey: step.stepId,
							params: { planDigest: plan.planDigest },
						}),
					),
				);
			return { server, url, read, post, execute, plan };
		};
		let host: Awaited<ReturnType<typeof boot>> | undefined;
		try {
			host = await boot(true);
			const { post, read, plan, url } = host;
			const inspect = {
				v: 1,
				app,
				subjectId: "registry",
				params: { subscription: "stable" },
			};
			expect((await fetch(`${url}releases`)).status).toBe(401);
			for (const role of ["foreign", "unknown", "feed"]) {
				expect((await post("inspect-source", inspect, role)).status).toBe(401);
				expect((await read(`releases/${id}`, role)).status).toBe(401);
			}
			expect((await read(`releases/${id}`, "hidden")).status).toBe(404);
			expect((await post("inspect-source", inspect, "hidden")).status).toBe(
				403,
			);
			expect((await read(`releases/${id}`)).status).toBe(200);
			expect(await post("inspect-source", inspect)).toMatchObject({
				status: 200,
				value: { reason: "INSPECTED" },
			});
			const proposal = {
				...intent,
				subjectId: id,
				idempotencyKey: "propose",
				params: { targetId: plan.assignments[0]?.targetId ?? "" },
			};
			expect((await post("propose", proposal)).status).toBe(202);
			expect(reviews).toEqual(["reviewed-executor"]);
			switchDuringReview = true;
			expect(
				await post("propose", { ...proposal, idempotencyKey: "revoke" }),
			).toMatchObject({ status: 403, value: { reason: "REVOKED" } });
			expect(reviews).toHaveLength(1);
			switchDuringReview = false;
			revoked = false;
			const partial = new Promise<AbortSignal>((resolve) => {
				signalPartial = resolve;
			});
			const req = httpRequest(`${url}actions/execute`, {
				method: "POST",
				headers: {
					authorization: "Bearer partial",
					"content-type": "application/json",
					"content-length": "100",
				},
			});
			req.on("error", () => {});
			req.write("{");
			const partialSignal = await partial;
			const aborted = new Promise<void>((resolve) =>
				partialSignal.addEventListener("abort", () => resolve(), {
					once: true,
				}),
			);
			const executing = host.execute();
			req.destroy();
			await aborted;
			const results = await executing;
			expect(results.map((r) => [r.status, r.value?.reason])).toEqual(
				Array(10).fill([202, "ACCEPTED"]),
			);
			expect(new Set(results.map((r) => r.value?.operationId)).size).toBe(10);
			expect(writes).toHaveLength(10);
			await host.server.close();
			host = await boot(false);
			expect(await host.execute()).toEqual(results);
			for (const result of results) {
				const response = await host.read(
					`operations/${result.value?.operationId}`,
				);
				expect(response.status).toBe(200);
				expect(await response.json()).toMatchObject({
					ok: true,
					value: { state: "accepted", evidenceDigest: proof },
				});
			}
			expect(writes).toHaveLength(10);
		} finally {
			await host?.server.close();
			await rm(home, { recursive: true, force: true });
		}
	});
});
