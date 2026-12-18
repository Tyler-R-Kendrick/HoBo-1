import type { FenceToken } from "@hobo/core";
import { describe, expect, it } from "vitest";
import type { Digest, ReconcilerId } from "../../src/ports.js";
import {
	type PreviewHead,
	type PreviewObservation,
	type PreviewSettings,
	previewConfigDigest,
	type ReleasePreviewHost,
} from "../../src/promotion/index.js";
import { digestOf } from "../../src/promotion/journal.js";
import { harness } from "./harness.js";
import { camp, DAY, HOUR, T0, TENANT } from "./store.js";

const head: PreviewHead = {
	repository: "north/shop",
	pr: 7,
	sourceCampId: "review",
	revision: "a".repeat(40),
};
const second = { ...head, revision: "b".repeat(40) };
const shared = digestOf("shared");
const marker = "owner://PREVIEW_TEST_API";

function fixture(beforeAllocate?: () => Promise<void>) {
	const created: Digest[] = [];
	const retired: Digest[] = [];
	const destroyed: Digest[] = [];
	const inventory = new Map<Digest, Digest[]>();
	const controls = {
		fork: false,
		grant: true,
		holds: true,
		quotaMinor: 600,
		partial: false,
		pending: false,
		lostCleanup: false,
		badProof: false,
		settings: {
			access: "private",
			data: "synthetic",
			domain: "preview.example.test",
			ttlMs: HOUR,
			settingsDigest: digestOf("fixture"),
			freightId: "f1",
			secrets: [marker],
		} as PreviewSettings,
	};
	const host: ReleasePreviewHost = {
		async review(input, operation) {
			const generation =
				input.cycle ?? (input.revision === head.revision ? 1 : 2);
			const settings =
				input.revision === second.revision
					? { ...controls.settings, settingsDigest: digestOf("next") }
					: controls.settings;
			const target = {
				app: "shop",
				campId: input.sourceCampId,
				provider: "fixture",
				account: "north",
				project: "shop",
				resourceId: "test",
				environment: "preview",
			};
			const stepId = `web-${operation}`;
			const configDigest = previewConfigDigest(TENANT, input, settings);
			const releaseId = digestOf(input.revision);
			return {
				currentRevision: input.revision,
				...(input.cycle === undefined
					? undefined
					: { currentCycle: input.cycle }),
				stepId,
				fork: controls.fork,
				settings,
				maxTtlMs: DAY,
				maxActive: 2,
				quotaMinor: controls.quotaMinor,
				plan: {
					tenant: TENANT,
					app: "shop",
					releaseId,
					generation,
					expiresAt: T0 + 2 * DAY,
					currency: "USD",
					ceilingMinor: 400,
					projectedMinor: 300,
					planDigest: digestOf({ operation, releaseId, configDigest }),
					stepOrder: [stepId],
					assignments: [
						{
							stepId,
							memberKey: "web",
							operation,
							target,
							targetId: digestOf(target),
							capabilityRevision: "1",
							exposure: { unit: "requests", percent: 100 },
							assurance: "identical-bytes",
							mediaType: "text/html",
							runtime: "static",
							approvalScope: "preview",
							recovery: "restore",
							predecessorId: "none",
							stateVersion: "v1",
							dependencyIds: [],
							costMinor: 300,
							configDigest,
							secretVersionDigests: settings.secrets.map(digestOf),
							evidenceDigests: [digestOf("evidence")],
							policyVersion: digestOf("policy"),
							compatibilityDigest: digestOf("compatibility"),
						},
					],
				},
			};
		},
		async dispatch() {
			return controls.grant;
		},
		async holds() {
			return controls.holds;
		},
		async controller(input) {
			return {
				campId: camp(input.sourceCampId),
				reconcilerId: "previews" as ReconcilerId,
				holderId: "leader",
				fence: 1n as FenceToken,
				expiresAtMs: T0 + DAY,
			};
		},
		async allocateNoBuild(lease, _settings, _url, ref) {
			created.push(ref.operationId);
			await beforeAllocate?.();
			inventory.set(lease.id, [
				digestOf([lease.id, "url"]),
				digestOf([lease.id, "synthetic-data"]),
			]);
			if (controls.partial) throw new Error("Interrupted after allocating");
			return digestOf("receipt");
		},
		async inspect(lease) {
			const owned = inventory.get(lease.id) ?? [];
			const status: PreviewObservation["status"] = controls.pending
				? "pending"
				: controls.partial && owned.length
					? "failed"
					: owned.length || lease.existingId
						? "ready"
						: "absent";
			return {
				status,
				leaseId: lease.id,
				revision: controls.badProof ? "c".repeat(40) : lease.revision,
				existingId: lease.existingId,
				targetId: lease.targetId,
				releaseId: lease.releaseId,
				configDigest: lease.configDigest,
				evidenceDigest: digestOf({ owned, status }),
				resources: [
					...owned.map((id) => ({ id, owner: lease.id })),
					{ id: shared, owner: null },
					{ id: digestOf("other"), owner: digestOf("otherLease") },
				],
				url: `https://pv-${lease.id.slice(7, 55)}.${controls.settings.domain}`,
			};
		},
		async retireOwned(lease, ref) {
			retired.push(ref.operationId);
			if (controls.lostCleanup) throw new Error("Unconfirmed");
			destroyed.push(...lease.owned);
			inventory.delete(lease.id);
			return digestOf("removed");
		},
	};
	const h = harness({ previewHost: host });
	function releases(service = h.service) {
		if (!service.releasePreviews) throw new Error("Expected preview host");
		return service.releasePreviews;
	}
	return {
		h,
		api: releases(),
		restart: () => releases(h.restart()),
		inventory,
		created,
		retired,
		destroyed,
		controls,
	};
}

describe("completed-release previews", () => {
	it("coalesces 20 opens across controllers and a close racing the scheduled TTL sweep", async () => {
		const f = fixture();
		const { h } = f;
		const opened = await Promise.all(
			Array.from({ length: 20 }, () => f.restart().open(head, h.ctx())),
		);
		expect(f.created).toHaveLength(1);
		const first = await f.api.open(head, h.ctx());
		if (!first.ok) throw new Error("missing preview");
		expect(first.value).toMatchObject({
			revision: head.revision,
			state: "ready",
			expiresAt: T0 + HOUR,
			budgetMinor: 300,
			ttlMs: HOUR,
			currency: "USD",
		});
		expect(first.value.url).toMatch(
			/^https:\/\/pv-[0-9a-f]{48}\.preview\.example\.test$/u,
		);
		expect(opened.filter((r) => !r.ok)).toEqual([]);
		expect(opened.every((r) => r.ok && r.value.id === first.value.id)).toBe(
			true,
		);
		expect(await h.service.listPreviews()).toMatchObject([
			{ source: { repository: head.repository, commit: head.revision } },
		]);
		h.clock.advance(HOUR);
		await Promise.all([
			f.api.close(head, h.ctx()),
			h.restart().expirePreviews(h.ctx()),
		]);
		expect(f.retired).toHaveLength(1);
		expect(f.destroyed).toEqual(first.value.owned);
		expect(await h.service.listPreviews()).toEqual([]);
		expect((await f.api.open(head, h.ctx())).ok).toBe(false);
	});

	it("does not treat a missing resource during an in-flight allocation as proof of cleanup", async () => {
		let resume = () => {};
		let entered = () => {};
		const blocked = new Promise<void>((resolve) => {
			resume = resolve;
		});
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const f = fixture(async () => {
			entered();
			await blocked;
		});
		const ctx = f.h.ctx();
		const opening = f.api.open(head, ctx);
		await started;
		const closing = await f.restart().close(head, ctx);
		resume();
		expect(await opening).toMatchObject({ ok: false });
		expect(closing).toMatchObject({ ok: true, value: { state: "closing" } });
		expect(await f.restart().sweep(ctx)).toMatchObject([
			{ state: "closed", owned: [] },
		]);
		expect(f.inventory.size).toBe(0);
		expect(f.retired).toHaveLength(1);
	});
	it("keeps the old head active until readiness and never retires the replacement or shared data on a late close", async () => {
		const f = fixture();
		const ctx = f.h.ctx();
		const first = await f.api.open(head, ctx);
		if (!first.ok) throw new Error("missing first");
		f.controls.pending = true;
		const pending = await f.api.open(second, ctx);
		expect(pending.ok && pending.value.url).toBeUndefined();
		expect(f.retired).toHaveLength(0);
		f.controls.pending = false;
		const next = await f.restart().open(second, ctx);
		if (!next.ok) throw new Error("missing next");
		expect(next.value.url).not.toBe(first.value.url);
		expect(next.value.campId).not.toBe(first.value.campId);
		expect(next.value.diff).toEqual({
			previousRevision: head.revision,
			settingsChanged: true,
			secretCount: 1,
		});
		expect(f.retired).toHaveLength(1);
		await f.api.close(head, ctx);
		await f.restart().close(head, ctx);
		expect(f.retired).toHaveLength(1);
		expect(f.destroyed).toEqual(first.value.owned);
		expect(f.inventory.has(next.value.id)).toBe(true);
		expect(
			JSON.stringify([next, f.h.store.all.map((row) => row.event.data)]),
		).not.toContain(marker);
	});

	it("recovers partial allocations and retries uncertain teardown using one logical operation and the full inventory", async () => {
		const f = fixture();
		f.controls.partial = true;
		const ctx = f.h.ctx();
		const partial = await f.api.open(head, ctx);
		expect(partial.ok && partial.value.state).toBe("closing");
		f.controls.lostCleanup = true;
		const pending = await f.restart().sweep(ctx);
		expect(pending).toHaveLength(1);
		expect(pending[0]?.owned).toHaveLength(2);
		expect(pending[0]?.budgetMinor).toBe(300);
		f.controls.lostCleanup = false;
		expect(await f.restart().sweep(ctx)).toMatchObject([
			{ state: "closed", owned: [] },
		]);
		expect(f.retired).toHaveLength(2);
		expect(new Set(f.retired).size).toBe(1);
		expect(f.destroyed).toEqual(pending[0]?.owned);
		expect(await f.restart().sweep(ctx)).toEqual([]);
	});

	it("refuses untrusted, unsafe, stale, unauthorized and unbounded requests without allocating", async () => {
		const f = fixture();
		const ctx = f.h.ctx();
		const { settings } = f.controls;
		f.controls.fork = true;
		expect((await f.api.open(head, ctx)).ok).toBe(false);
		f.controls.fork = false;
		for (const change of [
			{ data: "production" },
			{ productionBinding: "main" },
			{ secrets: [marker, marker] },
			{ secrets: ["bad-ref"] },
			{ access: "public" },
			{ ttlMs: Infinity },
			{ ttlMs: DAY + 1 },
		]) {
			f.controls.settings = { ...settings, ...change } as PreviewSettings;
			expect((await f.api.open(head, ctx)).ok).toBe(false);
		}
		f.controls.settings = settings;
		expect((await f.api.open(head, { ...ctx, tenant: "other" })).ok).toBe(
			false,
		);
		f.controls.grant = false;
		expect((await f.api.open(head, ctx)).ok).toBe(false);
		f.controls.grant = true;
		f.controls.holds = false;
		expect((await f.api.open(head, ctx)).ok).toBe(false);
		expect(f.created).toEqual([]);
	});

	it("isolates two simultaneous PRs for one commit and scopes teardown to the authenticated tenant", async () => {
		const f = fixture();
		const ctx = f.h.ctx();
		const [one, two] = await Promise.all([
			f.api.open(head, ctx),
			f.restart().open({ ...head, pr: 9 }, ctx),
		]);
		if (!one.ok || !two.ok) throw new Error("Expected two isolated leases");
		expect(one.value.url).not.toBe(two.value.url);
		expect(one.value.configDigest).not.toBe(two.value.configDigest);
		expect(one.value.owned.some((id) => two.value.owned.includes(id))).toBe(
			false,
		);
		expect((await f.api.close(head, { ...ctx, tenant: "foreign" })).ok).toBe(
			false,
		);
		expect(f.retired).toHaveLength(0);
		await f.restart().close(head, ctx);
		expect(f.inventory.has(two.value.id)).toBe(true);
		expect(f.destroyed).toEqual(one.value.owned);
	});

	it("requires a new approved cycle to reopen a closed head and ignores delayed events for the old cycle", async () => {
		const f = fixture();
		const ctx = f.h.ctx();
		const old = { ...head, cycle: 1 };
		const renewed = { ...head, cycle: 2 };
		const first = await f.api.open(old, ctx);
		if (!first.ok) throw new Error("Expected first cycle");
		expect((await f.api.open(renewed, ctx)).ok).toBe(false);
		await f.api.close(old, ctx);
		const current = await f.restart().open(renewed, ctx);
		if (!current.ok) throw new Error("Expected approved reopen");
		expect(current.value.url).not.toBe(first.value.url);
		expect(new Set(f.created).size).toBe(2);
		await f.api.close(old, ctx);
		expect((await f.restart().open(old, ctx)).ok).toBe(false);
		expect(f.inventory.has(current.value.id)).toBe(true);
		expect(f.retired).toHaveLength(1);
	});
	it("reserves quota atomically across PRs and denies mismatched ownership proofs", async () => {
		const f = fixture();
		f.controls.quotaMinor = 300;
		const ctx = f.h.ctx();
		const results = await Promise.all(
			[head, { ...head, pr: 8 }].map((h) => f.restart().open(h, ctx)),
		);
		expect(results.filter((r) => r.ok)).toHaveLength(1);
		expect(results.find((r) => !r.ok)?.reasons[0]?.code).toBe(
			"BUDGET_EXCEEDED",
		);
		f.controls.badProof = true;
		const opened = results.find((r) => r.ok);
		if (!opened) throw new Error("missing preview");
		const selected = { ...head, pr: opened.value.pr };
		expect((await f.restart().close(selected, ctx)).ok).toBe(false);
		expect(f.retired).toEqual([]);
		f.controls.badProof = false;
		await f.restart().sweep(ctx);
		expect(f.destroyed).toEqual(opened.value.owned);
	});

	it("adopts an existing provider revision read-only, without synthetic Freight or cleanup rights", async () => {
		const f = fixture();
		const { freightId: _, ...settings } = f.controls.settings;
		f.controls.settings = { ...settings, existingId: digestOf("external") };
		const ctx = f.h.ctx();
		expect(await f.api.open(head, ctx)).toMatchObject({
			ok: true,
			value: { state: "ready", owned: [], freightId: "" },
		});
		expect(await f.restart().close(head, ctx)).toMatchObject({
			ok: true,
			value: { state: "closed" },
		});
		expect(f.created).toEqual([]);
		expect(f.retired).toEqual([]);
	});
});
