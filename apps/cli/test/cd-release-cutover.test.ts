import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CdContext } from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import {
	parseReleaseActionRequest,
	type ReleaseActionIntent,
} from "@hobo/cd-core/service";
import { expect, it } from "vitest";
import {
	type CutoverAuthority,
	createReleaseCutover,
	type ReleaseComparison,
} from "../src/cd-release-cutover.js";
import { openCdStore } from "../src/cd-store.js";

const hash = (s: string) => sha256Digest(new TextEncoder().encode(s));
const tenant = "north";
const targetId = hash("host");
const planDigest = hash("plan");
const cohort = { tenant, app: "shop", targetId, capability: "deploy" };
const ctx: CdContext = {
	tenant,
	principal: { kind: "user", id: "admin" },
	now: () => 100,
};
function command(): ReleaseActionIntent {
	const subjectId = hash("release");
	const request = parseReleaseActionRequest({
		v: 1,
		verb: "execute",
		subjectId,
		app: "shop",
		params: { planDigest },
		expectedVersion: 2,
		reason: "Scheduled rollout",
		idempotencyKey: "job-1",
	});
	if (!request) throw new Error("Invalid fixture");
	return {
		operationId: hash("operation"),
		requestDigest: hash("body"),
		request,
		subject: {
			operation: "deploy",
			state: "ready",
			stepId: "step",
			version: 2,
			subjectId,
			tenant,
			app: "shop",
			targetId,
			planDigest,
			generation: 4,
			expiresAt: 200,
		},
	};
}
it("compares 1,000 records twice, reopens the SQLite gate after promotion, holds drift and restores the legacy reader", async () => {
	const dir = await mkdtemp(join(tmpdir(), "hobo-cutover-"));
	const open = () =>
		openCdStore({ backend: "sqlite", path: join(dir, "journal.sqlite") }, ctx);
	let db = await open();
	try {
		const baseline: ReleaseComparison = {
			tenant,
			targetId,
			legacy: { holds: [], freight: [], camps: [] },
			revision: hash("alias"),
			observed: hash("alias"),
			retention: hash("expiry"),
			recovery: hash("old"),
			approvals: hash("grant"),
			credentialsReady: true,
			allowed: true,
			generation: 4,
			drained: false,
			writers: [{ version: 2, drained: false }],
		};
		let current = baseline;
		let workerVersion = 2;
		const authority: CutoverAuthority = {
			administrator: async (_, c) => c.principal.id === "admin",
			changeAuthority: async () => ({
				approver: hash("one"),
				proposer: hash("two"),
				approvedAt: 100,
				expiresAt: 101,
			}),
			snapshot: async () => current,
			worker: async () => ({
				version: workerVersion,
				generation: 4,
				approvedAt: 100,
				expiresAt: 101,
			}),
		};
		for (let offset = 0; offset < 1000; offset += 200)
			await db.store.append(
				"audit",
				Array.from({ length: 200 }, (_, i) => ({
					type: i % 2 ? "release.CommandDecided" : "pipeline.Observed",
					data: { sequence: offset + i },
				})),
				{ tenant, actor: ctx.principal, expectedSeq: offset },
			);
		let control = createReleaseCutover(tenant, db.store, authority);
		const dry = { cohort, action: "dry-run" as const, version: 0 };
		const proof = await control.administer(dry, ctx);
		if (!proof.ok || !("comparison" in proof.value) || !proof.value.comparison)
			throw new Error("No checkpoint");
		const comparison = proof.value.comparison;
		expect(
			await control.administer({ ...dry, action: "compare" }, ctx),
		).toEqual(proof);
		expect(
			await control.administer(dry, { ...ctx, tenant: "other" }),
		).toMatchObject({ ok: false });
		expect(
			await control.administer(dry, {
				...ctx,
				principal: { kind: "user", id: "viewer" },
			}),
		).toMatchObject({ ok: false });
		expect(await control.admitted(command(), ctx)).toBe(false);
		const shadow = {
			cohort,
			version: 0,
			comparison,
			action: "shadow" as const,
			approval: hash("shadow"),
		};
		expect(await control.administer(shadow, ctx)).toMatchObject({ ok: true });
		const enable = {
			...shadow,
			version: 1,
			action: "enable" as const,
			approval: hash("enable"),
		};
		for (const delta of [
			{ credentialsReady: false },
			{ allowed: false },
			{ approvals: hash("rotated") },
			{ writers: [{ version: 1, drained: false }] },
			{ writers: [...baseline.writers, ...baseline.writers] },
		]) {
			current = { ...baseline, ...delta };
			expect(await control.administer(enable, ctx)).toMatchObject({
				ok: false,
			});
		}
		current = baseline;
		const attempts = await Promise.all([
			control.administer(enable, ctx),
			control.administer(enable, ctx),
		]);
		expect(attempts.filter((r) => r.ok)).toHaveLength(1);
		await db.close();
		db = await open();
		control = createReleaseCutover(tenant, db.store, authority);
		expect(await control.admitted(command(), ctx)).toBe(true);
		for (const delta of [
			{ observed: hash("foreign") },
			{ retention: hash("lost") },
			{ generation: 5 },
		]) {
			current = { ...baseline, ...delta };
			expect(await control.admitted(command(), ctx)).toBe(false);
		}
		current = baseline;
		workerVersion = 1;
		expect(await control.admitted(command(), ctx)).toBe(false);
		expect(
			await control.administer(
				{ cohort, version: 2, action: "stop", approval: hash("stop") },
				ctx,
			),
		).toMatchObject({ ok: true });
		workerVersion = 3;
		expect(await control.admitted(command(), ctx)).toBe(false);
		const drain = {
			...shadow,
			version: 3,
			action: "drain" as const,
			approval: hash("drain"),
		};
		expect(await control.administer(drain, ctx)).toMatchObject({ ok: false });
		current = {
			...baseline,
			drained: true,
			writers: [{ version: 2, drained: true }],
		};
		const later = { ...ctx, now: () => 102 };
		const restart = createReleaseCutover(tenant, db.store, {
			...authority,
			changeAuthority: async () => ({
				approver: hash("one"),
				proposer: hash("two"),
				approvedAt: 102,
				expiresAt: 110,
			}),
		});
		expect(await restart.administer(drain, later)).toMatchObject({ ok: true });
		expect(
			await restart.administer(
				{
					...drain,
					version: 4,
					action: "restore-reader",
					approval: hash("restore"),
				},
				{ ...later, now: () => 103 },
			),
		).toMatchObject({ ok: false });
		const fresh = createReleaseCutover(tenant, db.store, {
			...authority,
			changeAuthority: async () => ({
				approver: hash("one"),
				proposer: hash("two"),
				approvedAt: 104,
				expiresAt: 110,
			}),
		});
		expect(
			await fresh.administer(
				{
					...drain,
					version: 4,
					action: "restore-reader",
					approval: hash("restore"),
				},
				{ ...ctx, now: () => 105 },
			),
		).toMatchObject({ ok: true, value: { mode: "off" } });
		let seq = 0;
		for await (const e of db.store.read("audit")) {
			seq++;
			if (e.seq !== seq) throw new Error("Changed journal");
		}
		expect(seq).toBe(1000);
	} finally {
		await db.close();
		await rm(dir, { recursive: true, force: true });
	}
});
