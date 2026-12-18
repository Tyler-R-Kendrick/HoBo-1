import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import type { CdContext, Outcome } from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import {
	ReleaseRecordedRecordSchema,
	ReleaseRecordSchema,
	releaseId,
} from "@hobo/cd-core/freight";
import {
	createInstalledObservations,
	type InstallationInput,
	InstallationReportRecordSchema,
	type InstallationWindowRecord,
	InstallationWindowRecordSchema,
} from "@hobo/cd-core/verification";
import {
	createManualClock,
	createRuntimeLocalEventStore,
} from "@hobo/runtime-local";
import { expect, it } from "vitest";

const now = Date.parse("2026-12-01T00:00:00.000Z");
const iso = (offset: number) => new Date(now + offset).toISOString();
const ctx: CdContext = {
	tenant: "north",
	principal: { kind: "service", id: "mobile-evidence" },
	now: () => now,
};
const app = "checkout";
function value<T>(input: Outcome<T>) {
	if (!input.ok) throw new Error(input.reasons[0]?.code);
	return input.value;
}
function approved(
	platform: "ios" | "android",
	version: string,
	revision: string,
	offset: number,
) {
	const ios = platform === "ios";
	const release = create(ReleaseRecordSchema, {
		v: 1,
		app,
		version,
		members: [
			{
				key: platform,
				os: platform,
				type: platform,
				arch: "universal",
				entry: "",
				subject: {
					case: "revision",
					value: {
						provider: ios ? "testflight" : "google-play",
						account: ios ? "team" : "123",
						project: ios ? "123456" : "org.example.checkout",
						id: revision,
					},
				},
			},
		],
	});
	const record = create(ReleaseRecordedRecordSchema, {
		release,
		releaseId: releaseId(release),
	});
	const window = create(InstallationWindowRecordSchema, {
		releaseId: record.releaseId,
		app,
		memberKey: platform,
		channel: "internal",
		platform,
		revision,
		cohort: "enrolled",
		targetId: ios ? "qa" : "phone",
		stepId: "internal",
		windowStart: iso(offset - 10000),
		windowEnd: iso(offset),
	});
	return { record, window };
}

it.each(["ios", "android"] as const)(
	"keeps the %s internal assignment, observed device versions and corrective health separate across restart",
	async (platform) => {
		const original = approved(
			platform,
			"2.4.0",
			platform === "ios" ? "build-42" : "10",
			-20000,
		);
		const correction = approved(
			platform,
			"2.4.1",
			platform === "ios" ? "build-43" : "11",
			-6000,
		);
		const records = [original, correction].map((r) => r.record);
		const root = await mkdtemp(join(tmpdir(), "internal-mobile-"));
		const open = () =>
			createRuntimeLocalEventStore({
				dataDir: root,
				clock: createManualClock(iso(0)),
			});
		let store = open();
		const attestations = new Set<string>();
		function observed(
			scope: InstallationWindowRecord,
			metric: "installed" | "healthy" | "assigned" | "available",
			ordinal: number,
			count = 1,
		): InstallationInput {
			const client = metric === "installed" || metric === "healthy";
			const report = create(InstallationReportRecordSchema, {
				revision: scope.revision,
				metric,
				unit: client ? "devices" : "assignments",
				source: client ? "agent" : "provider",
				consent: "granted",
				observedAt: iso(scope === original.window ? -15000 : -1000),
				denominator: client ? 1 : 20,
				contributors: client ? 1 : 20,
				numerator: count,
			});
			const proof = Buffer.from(`private-device-${ordinal}`);
			attestations.add(
				JSON.stringify([scope.releaseId, report, sha256Digest(proof)]),
			);
			return { report, proof };
		}
		const evidence = () =>
			createInstalledObservations({
				store,
				tenant: ctx.tenant,
				now: ctx.now,
				releases: {
					get: async (id) => records.find((r) => r.releaseId === id),
					isEligible: async (id) => records.some((r) => r.releaseId === id),
				},
				authorizer: {
					authorize: async () => ({
						ok: true,
						value: { decisionId: "approved", proposalOnly: false },
					}),
				},
				authority: {
					async authenticate(scope, { report, proof }) {
						if (
							scope.channel !== "internal" ||
							scope.cohort !== "enrolled" ||
							!attestations.has(
								JSON.stringify([scope.releaseId, report, sha256Digest(proof)]),
							)
						)
							return;
						return sha256Digest(proof);
					},
					async unlink() {
						return true;
					},
				},
			});
		const agents = (
			scope: InstallationWindowRecord,
			metric: "installed" | "healthy",
			count: number,
		) => Array.from({ length: count }, (_, i) => observed(scope, metric, i));
		const read = async (scope: InstallationWindowRecord) =>
			value(await evidence().read(scope, ctx));
		const save = async (
			scope: InstallationWindowRecord,
			...inputs: InstallationInput[]
		) => value(await evidence().record(scope, inputs, ctx));
		try {
			const old = original.window;
			const next = correction.window;
			await save(old, observed(old, "assigned", 90, 20));
			const queued = await read(old);
			expect(queued.metrics.available).toBeUndefined();
			expect(queued.metrics.installed).toBeUndefined();
			expect(queued.health).toBeUndefined();
			await save(
				old,
				observed(old, "available", 90, 18),
				...agents(old, "installed", 16),
				...agents(old, "healthy", 14),
			);
			const distinct = await read(old);
			expect(distinct.metrics.assigned?.numerator).toBe(20);
			expect(distinct.metrics.available?.numerator).toBe(18);
			expect(distinct.metrics.installed?.numerator).toBe(16);
			expect(distinct.health).toMatchObject({
				revision: old.revision,
				numerator: 14,
				unit: "devices",
			});
			const previous = observed(old, "installed", 1);
			expect((await evidence().record(next, [previous], ctx)).ok).toBe(false);
			const other = create(InstallationWindowRecordSchema, {
				...next,
				channel: "production",
			});
			const claim = observed(next, "installed", 2);
			expect((await evidence().record(other, [claim], ctx)).ok).toBe(false);
			const reports = [
				observed(next, "available", 90, 20),
				...agents(next, "installed", 10),
			];
			await save(next, ...reports);
			store.close();
			store = open();
			expect(await evidence().record(next, reports, ctx)).toMatchObject({
				ok: false,
				reasons: [{ code: "CONFLICT" }],
			});
			expect((await read(next)).metrics.installed?.numerator).toBe(10);
			expect((await read(next)).health).toBeUndefined();
			expect((await read(old)).metrics.installed?.numerator).toBe(16);
			await save(next, ...agents(next, "healthy", 10));
			expect((await read(next)).health).toMatchObject({
				revision: next.revision,
				numerator: 10,
				unit: "devices",
			});
			expect((await read(old)).health?.revision).toBe(old.revision);
			for await (const { event } of store.readAll())
				expect(JSON.stringify(event.data)).not.toContain("private-device-");
		} finally {
			store.close();
			await rm(root, { recursive: true, force: true });
		}
	},
);
