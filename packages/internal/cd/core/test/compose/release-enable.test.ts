import { describe, expect, it } from "vitest";
import {
	createReleaseEnablement,
	type ReleaseGateDeps,
	type ReleaseMode,
} from "../../src/compose/release-enable.js";
import { projectReleaseUpgrade } from "../../src/compose/release-upgrade.js";
import { planIdentity } from "../../src/promotion/release-plan.js";
import { createReleaseController } from "../../src/rollout/release-controller.js";
import { digestOf } from "../freight/fakes.js";
import { releaseFixture } from "../rollout/release-fixture.js";

async function fixture(tenant?: string) {
	const f = await releaseFixture(false, "restore", tenant);
	const { ctx, time, ports, plan } = f;
	const step = plan.assignments[0];
	if (!step) throw new Error("No target");
	const cohort = {
		tenant: ctx.tenant,
		app: plan.app,
		targetId: step.targetId,
		capability: step.operation,
	};
	const projection = await projectReleaseUpgrade({
		tenant: ctx.tenant,
		store: ports.store,
	});
	if (!projection.ok) throw new Error("No checkpoint");
	const session = {
		version: 0,
		workerVersion: 2,
		approvedAt: time.now(),
		independent: true,
		active: true,
		online: true,
		leases: 0,
	};
	const deps: ReleaseGateDeps = {
		tenant: ctx.tenant,
		store: ports.store,
		changeAuthority: async () =>
			session.online
				? {
						approver: digestOf("admin"),
						proposer: digestOf(session.independent ? "requester" : "admin"),
						approvedAt: session.approvedAt,
						expiresAt: time.now() + 10000,
					}
				: undefined,
		grant: async () =>
			session.online
				? {
						version: session.version,
						workerVersion: session.workerVersion,
						approvedAt: session.approvedAt,
						expiresAt: time.now() + 10000,
						decision: digestOf("dispatch"),
					}
				: undefined,
		migration: async () => ({
			projection: projection.value,
			reader: {
				mode: "active",
				expectedDigest: projection.value.digest,
				writers: [{ version: session.active ? 2 : 1, drained: false }],
			},
		}),
	};
	const gate = createReleaseEnablement(deps);
	const rollout = gate.controller(plan, {
		...ports,
		lease: async (s, c) => {
			session.leases++;
			return ports.lease(s, c);
		},
	});
	const ref = {
		operationId: digestOf("operation"),
		requestDigest: digestOf("request"),
		fence: 1n,
	};
	async function set(mode: ReleaseMode, target = cohort) {
		const result = await gate.change(
			{
				cohort: target,
				expectedVersion: session.version,
				approval: digestOf(mode + session.version),
				mode,
			},
			ctx,
		);
		if (result.ok) session.version = result.value.version;
		return result;
	}
	return { ...f, step, cohort, session, gate, deps, rollout, ref, set };
}
describe("versioned capability gates", () => {
	it("limits leases and provider dispatch to the exact approved cohort", async () => {
		const f = await fixture();
		for (const mode of ["off", "shadow", "enabled", "stopped"] as const) {
			const result = await f.set(mode);
			expect(result.ok).toBe(true);
			for (const s of f.plan.assignments.slice(0, 3)) {
				const lease = f.rollout.lease(s, f.ctx);
				if (s === f.step && mode === "enabled") await lease;
				else await expect(lease).rejects.toThrow();
			}
			expect(
				await f.gate.observe(f.cohort, { ...f.ctx, tenant: "foreign" }),
			).toMatchObject({ mode: "off", version: 0 });
			expect(await f.gate.observe(f.cohort, f.ctx)).toMatchObject({ mode });
			if (mode === "enabled")
				await f.rollout.provider(f.step).send(f.ref, f.ctx);
			else
				await expect(
					f.rollout.provider(f.step).send(f.ref, f.ctx),
				).rejects.toThrow();
		}
		expect(f.session.leases).toBe(1);
		expect(f.sent).toEqual(["api"]);
		expect(f.session.version).toBe(4);
	});
	it("isolates shadow decisions and write authority by tenant and destination across all modes", async () => {
		for (const tenant of ["first", "second"]) {
			const f = await fixture(tenant);
			const targets = f.plan.assignments.slice(0, 3);
			for (const step of targets) {
				const cohort = {
					...f.cohort,
					targetId: step.targetId,
					capability: step.operation,
				};
				f.session.version = 0;
				for (const mode of ["off", "shadow", "enabled", "stopped"] as const) {
					const change = await f.set(mode, cohort);
					expect(change.ok).toBe(true);
					expect(await f.gate.observe(cohort, f.ctx)).toMatchObject({
						version: f.session.version,
						mode,
					});
					const simulated = await f.gate.simulate(f.plan, step, f.ctx);
					expect(simulated.ok).toBe(mode === "shadow");
					const provider = f.rollout.provider(step);
					expect(await provider.observe(f.ref, f.ctx)).toEqual({
						status: "unknown",
					});
					const prior = f.sent.length;
					if (mode === "enabled") await provider.send(f.ref, f.ctx);
					else await expect(provider.send(f.ref, f.ctx)).rejects.toThrow();
					expect(f.sent.length - prior).toBe(Number(mode === "enabled"));
				}
			}
			expect(f.sent).toEqual(["api", "web", "ios"]);
		}
	});
	it("blocks both workers after a durable stop but continues receipt readback", async () => {
		const f = await fixture();
		await f.set("enabled");
		const gates = [f.gate, createReleaseEnablement(f.deps)];
		const workers = gates.map((g) => g.controller(f.plan, f.ports));
		const queued = Array.from({ length: 100 }, (_, i) =>
			workers[i % 2]?.provider(f.step),
		);
		f.time.advance(1);
		await f.set("stopped");
		f.time.advance(1000);
		for (const gate of gates) {
			const stopped = await gate.observe(f.cohort, f.ctx);
			expect(stopped).toMatchObject({ mode: "stopped", version: 2 });
			expect(f.time.now() - stopped.changedAt).toBeLessThan(30000);
		}
		const results = await Promise.allSettled(
			queued.map((p) => p?.send(f.ref, f.ctx)),
		);
		expect(results.filter((r) => r.status === "rejected")).toHaveLength(100);
		expect(f.sent).toEqual([]);
		expect(await f.rollout.provider(f.step).observe(f.ref, f.ctx)).toEqual({
			status: "unknown",
		});
		expect((await f.set("enabled")).ok).toBe(false);
		f.time.advance(1);
		f.session.approvedAt = f.time.now();
		expect((await f.set("enabled")).ok).toBe(true);
		expect(await f.gate.observe(f.cohort, f.ctx)).toMatchObject({
			mode: "enabled",
			version: 3,
		});
	});
	it("records the receipt of an admitted operation that completes after the stop fence", async () => {
		const f = await fixture();
		await f.set("enabled");
		const { planDigest: _digest, ...review } = f.plan;
		const snapshot = {
			...review,
			assignments: [f.step],
			stepOrder: [f.step.stepId],
			projectedMinor: f.step.costMinor,
		};
		const plan = { ...snapshot, planDigest: planIdentity(snapshot) };
		const ports = f.gate.controller(plan, {
			...f.ports,
			provider: (step) => {
				const provider = f.ports.provider(step);
				return {
					...provider,
					send: async (ref, ctx) => {
						const receipt = await provider.send(ref, ctx);
						expect((await f.set("stopped")).ok).toBe(true);
						return receipt;
					},
				};
			},
		});
		const run = () =>
			createReleaseController(ports).advance(plan, f.policies, f.ctx);
		expect(await run()).toMatchObject({ value: { state: "succeeded" } });
		expect(await run()).toMatchObject({ value: { state: "succeeded" } });
		expect(f.sent).toEqual(["api"]);
		const history = [];
		for await (const { event } of f.ports.store.readAll({
			tenant: f.ctx.tenant,
		}))
			history.push(event.type);
		expect(
			history.filter((type) => type === "release.OperationAccepted"),
		).toHaveLength(1);
		expect(history.lastIndexOf("release.GateChanged")).toBeLessThan(
			history.indexOf("release.OperationAccepted"),
		);
	});
	it("rejects an old gate revision, stale worker grants, lost policy and mixed writer generations", async () => {
		const f = await fixture();
		f.session.independent = false;
		expect((await f.set("enabled")).ok).toBe(false);
		f.session.independent = true;
		expect((await f.set("enabled")).ok).toBe(true);
		f.session.version = 0;
		expect((await f.set("shadow")).ok).toBe(false);
		const lease = () => f.rollout.lease(f.step, f.ctx);
		await expect(lease()).rejects.toThrow();
		f.session.version = 1;
		f.session.workerVersion = 1;
		await expect(lease()).rejects.toThrow();
		f.session.workerVersion = 2;
		f.session.active = false;
		await expect(lease()).rejects.toThrow();
		f.session.active = true;
		f.session.online = false;
		await expect(lease()).rejects.toThrow();
		expect(f.session.leases).toBe(0);
	});
	it("rechecks the durable revision between admission and the provider call", async () => {
		const f = await fixture();
		await f.set("enabled");
		const grant = f.deps.grant;
		let checks = 0;
		f.deps.grant = async (...args) => {
			if (++checks === 2) await f.set("stopped");
			return grant(...args);
		};
		await expect(
			f.rollout.provider(f.step).send(f.ref, f.ctx),
		).rejects.toThrow();
		expect(f.sent).toHaveLength(0);
		expect(await f.gate.observe(f.cohort, f.ctx)).toMatchObject({
			mode: "stopped",
			version: 2,
		});
	});
});
