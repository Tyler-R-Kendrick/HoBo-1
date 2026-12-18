import { create, toJson } from "@bufbuild/protobuf";
import { stableDigest } from "@hobo/core";
import { describe, expect, it } from "vitest";
import { sha256Digest } from "../../src/artifacts/digest.js";
import { CD_EVENTS } from "../../src/events.js";
import {
	ReleaseRecordedRecordSchema,
	ReleaseRecordSchema,
	releaseId,
} from "../../src/freight/index.js";
import type { CdContext, Digest, Outcome } from "../../src/ports.js";
import {
	createInstalledObservations,
	evaluateReleaseHealth,
	type InstallationDeps,
	type InstallationInput,
	InstallationReportRecordSchema,
	type InstallationWindowRecord,
	InstallationWindowRecordSchema,
	type ReleaseHealthTarget,
} from "../../src/verification/index.js";
import { createClock, createJournal, T0, TENANT } from "../journal.js";

const revision = stableDigest("signed installer");
const release = create(ReleaseRecordSchema, {
	v: 1,
	app: "reader",
	version: "3.1.0",
	members: [
		{
			key: "desktop",
			type: "desktop",
			os: "darwin",
			arch: "arm64",
			entry: "Reader.pkg",
			subject: { case: "content", value: revision },
		},
	],
});
const releaseView = create(ReleaseRecordedRecordSchema, {
	release,
	releaseId: releaseId(release),
});
const iso = (offset: number) => new Date(T0 + offset).toISOString();
const window = create(InstallationWindowRecordSchema, {
	releaseId: releaseView.releaseId,
	app: release.app,
	memberKey: "desktop",
	channel: "stable",
	platform: "darwin",
	revision,
	cohort: "pilot",
	targetId: "desktop-stable",
	stepId: "rollout-1",
	windowStart: iso(-60000),
	windowEnd: iso(0),
});
const target: ReleaseHealthTarget = {
	tenant: TENANT,
	targetId: window.targetId,
	stepId: window.stepId,
	revision,
	startedAt: T0 - 60000,
	source: "agent",
	policy: {
		kind: "probe",
		evidence: "installed",
		unit: "devices",
		minSuccessBps: 9500,
		minSamples: 10,
		maxAgeMs: 90000,
		maxGapMs: 90000,
		soakMs: 0,
	},
};
function value<T>(outcome: Outcome<T>) {
	if (!outcome.ok) throw new Error(JSON.stringify(outcome.reasons));
	return outcome.value;
}
function fixture() {
	const clock = createClock(T0 + 5000);
	const store = createJournal(clock, "feed");
	const ctx: CdContext = {
		tenant: TENANT,
		now: clock.now,
		principal: { kind: "service", id: "reporting-gateway" },
	};
	const grants = { proposalOnly: false, eligible: true, unlink: true };
	const aliases = new Map<string, Digest>();
	const encoder = new TextEncoder();
	const digest = (scope: InstallationWindowRecord, entry: InstallationInput) =>
		stableDigest([
			TENANT,
			toJson(InstallationWindowRecordSchema, scope),
			toJson(InstallationReportRecordSchema, entry.report),
			Array.from(entry.proof),
		]);
	const deps: InstallationDeps = {
		store,
		tenant: TENANT,
		now: clock.now,
		retentionMs: 180000,
		releases: {
			async get(id) {
				return id === releaseView.releaseId ? releaseView : undefined;
			},
			async isEligible() {
				return grants.eligible;
			},
		},
		authorizer: {
			async authorize() {
				return {
					ok: true,
					value: { decisionId: "trusted", proposalOnly: grants.proposalOnly },
				};
			},
		},
		authority: {
			async authenticate(scope, entry) {
				return aliases.get(digest(scope, entry));
			},
			async unlink() {
				if (!grants.unlink) return false;
				aliases.clear();
				return true;
			},
		},
	};
	const port = createInstalledObservations(deps);
	const evidence = (
		metric: "assigned" | "available" | "installed" | "healthy",
		ordinal: number,
		numerator = 1,
		denominator = 1,
		at = 1000,
	) => {
		const device = metric === "installed" || metric === "healthy";
		const identity = `private-device-${ordinal}`;
		const input = {
			report: create(InstallationReportRecordSchema, {
				metric,
				revision,
				unit: device ? "devices" : "assignments",
				source: device ? "agent" : "provider",
				consent: "granted",
				numerator,
				denominator,
				contributors: denominator,
				observedAt: iso(at),
			}),
			proof: encoder.encode(`${identity}:${metric}:${at}`),
		};
		aliases.set(digest(window, input), sha256Digest(encoder.encode(identity)));
		return input;
	};
	const agents = (
		count: number,
		metric: "installed" | "healthy" = "installed",
	) => Array.from({ length: count }, (_, i) => evidence(metric, i));
	return { port, ctx, clock, store, aliases, deps, evidence, agents, grants };
}

describe("consented installation evidence", () => {
	it("keeps each denominator, source and timestamp distinct and sends only confirmed health to verification", async () => {
		const { port, ctx, evidence, agents } = fixture();
		value(
			await port.record(
				window,
				[
					evidence("assigned", 0, 100, 100, 100),
					evidence("available", 0, 30, 100, 300),
					...agents(12),
					...agents(10, "healthy"),
				],
				ctx,
			),
		);
		const view = value(await port.read(window, ctx));
		expect(view.metrics).toMatchObject({
			assigned: {
				numerator: 100,
				denominator: 100,
				unit: "assignments",
				source: "provider",
				observedAt: iso(100),
			},
			available: {
				numerator: 30,
				denominator: 100,
				unit: "assignments",
				source: "provider",
				observedAt: iso(300),
			},
			installed: {
				numerator: 12,
				denominator: 12,
				unit: "devices",
				source: "agent",
				observedAt: iso(1000),
			},
			healthy: {
				numerator: 10,
				denominator: 10,
				unit: "devices",
				source: "agent",
				observedAt: iso(1000),
			},
		});
		expect(
			evaluateReleaseHealth(target, view.health ? [view.health] : [], ctx),
		).toMatchObject({ action: "advance", state: "healthy" });
	});

	it("keeps installation unknown after upload or availability and hides small cohorts", async () => {
		const { port, ctx, evidence, agents } = fixture();
		expect(
			value(await port.read(window, ctx)).metrics.installed,
		).toBeUndefined();
		value(
			await port.record(
				window,
				[
					evidence("available", 0, 30, 100),
					...agents(9),
					...agents(9, "healthy"),
				],
				ctx,
			),
		);
		const view = value(await port.read(window, ctx));
		expect(view.metrics.available?.numerator).toBe(30);
		expect(view.metrics.installed).toBeUndefined();
		expect(view.metrics.healthy).toBeUndefined();
		expect(view.health).toBeUndefined();
		expect(evaluateReleaseHealth(target, [], ctx).action).toBe("hold");
	});

	it("binds consent, authority, tenant, platform, revision and proof to a single release window", async () => {
		const { port, ctx, evidence, store, grants } = fixture();
		const input = evidence("installed", 1);
		for (const changes of [
			{ consent: "declined" },
			{ consent: "" },
			{ revision: stableDigest("other") },
			{ source: "provider" },
			{ numerator: 2 },
			{ observedAt: iso(5001) },
			{ observedAt: iso(-1) },
		]) {
			const report = create(InstallationReportRecordSchema, {
				...input.report,
				...changes,
			});
			expect((await port.record(window, [{ ...input, report }], ctx)).ok).toBe(
				false,
			);
		}
		for (const fields of [
			{ platform: "linux" },
			{ app: "other" },
			{ revision: stableDigest("other") },
			{ memberKey: "unknown" },
			{ channel: "beta" },
			{ cohort: "others" },
		]) {
			const scoped = create(InstallationWindowRecordSchema, {
				...window,
				...fields,
			});
			expect((await port.record(scoped, [input], ctx)).ok).toBe(false);
		}
		expect(
			(
				await port.record(
					window,
					[{ ...input, proof: new Uint8Array([1]) }],
					ctx,
				)
			).ok,
		).toBe(false);
		const other = { ...ctx, tenant: "other" };
		expect((await port.record(window, [input], other)).ok).toBe(false);
		expect((await port.read(window, other)).ok).toBe(false);
		expect((await port.remove(window, other)).ok).toBe(false);
		grants.proposalOnly = true;
		expect((await port.record(window, [input], ctx)).ok).toBe(false);
		grants.proposalOnly = false;
		grants.eligible = false;
		expect((await port.record(window, [input], ctx)).ok).toBe(false);
		expect(store.log).toHaveLength(0);
	});

	it("deduplicates a thousand shuffled reports including late updates and replays to the same latest distinct contributors", async () => {
		const { port, ctx, store, deps, evidence } = fixture();
		const reports = Array.from({ length: 1000 }, (_, index) => {
			const i = (index * 919) % 1000;
			const device = i % 100;
			const round = Math.floor(i / 200);
			const healthy = round === 4 ? Number(device % 5 !== 0) : 1;
			return evidence("healthy", device, healthy, 1, 100 + round);
		});
		value(await port.record(window, reports, ctx));
		const length = store.log.length;
		const expected = value(await port.read(window, ctx));
		expect(expected.metrics.healthy).toMatchObject({
			numerator: 80,
			denominator: 100,
			contributors: 100,
			observedAt: iso(104),
		});
		for (let i = 0; i < 2; i++) {
			const replay = createInstalledObservations(deps);
			expect(value(await replay.read(window, ctx))).toEqual(expected);
			const repeated = await replay.record(window, reports, ctx);
			expect(repeated).toMatchObject({
				ok: false,
				reasons: [{ code: "CONFLICT" }],
			});
			expect(store.log).toHaveLength(length);
		}
		expect(
			evaluateReleaseHealth(
				target,
				expected.health ? [expected.health] : [],
				ctx,
			).action,
		).toBe("halt");
		expect(JSON.stringify(store.log.map((entry) => entry.event))).not.toContain(
			"private-device",
		);
	});

	it("withdraws stale health, erases correlations at expiry and preserves the aggregate audit", async () => {
		const { port, ctx, store, clock, aliases, agents, deps } = fixture();
		const reports = agents(10, "healthy");
		value(await port.record(window, reports, ctx));
		clock.advance(85001);
		const stale = value(await port.read(window, ctx));
		expect(stale.state).toBe("stale");
		expect(stale.health).toBeUndefined();
		expect(
			evaluateReleaseHealth(target, stale.health ? [stale.health] : [], ctx)
				.action,
		).toBe("hold");
		clock.advance(89999);
		const expired = value(await port.read(window, ctx));
		expect(expired.state).toBe("expired");
		expect(expired.health).toBeUndefined();
		expect(aliases.size).toBe(0);
		expect(store.log.at(-1)?.event).toMatchObject({
			type: CD_EVENTS.InstallationClosed,
			data: {
				reason: "expired",
				audit: [{ metric: "healthy", numerator: 10, denominator: 10 }],
			},
		});
		const replay = createInstalledObservations(deps);
		expect(value(await replay.read(window, ctx))).toEqual(expired);
		expect((await replay.record(window, reports, ctx)).ok).toBe(false);
		expect(store.log).toHaveLength(11);
	});

	it("closes before erasure, retries unavailable unlinking, and omits small groups from audit", async () => {
		const { port, ctx, store, agents, grants, aliases } = fixture();
		const reports = agents(9);
		value(await port.record(window, reports, ctx));
		grants.unlink = false;
		expect((await port.remove(window, ctx)).ok).toBe(false);
		expect((await port.record(window, reports, ctx)).ok).toBe(false);
		expect((await port.read(window, ctx)).ok).toBe(false);
		grants.unlink = true;
		value(await port.remove(window, ctx));
		expect(value(await port.read(window, ctx)).state).toBe("deleted");
		expect(aliases.size).toBe(0);
		expect(store.log).toHaveLength(10);
		expect(store.log.at(-1)?.event.data).not.toHaveProperty("audit");
	});

	it("serializes concurrent batches by expected sequence and rejects replay", async () => {
		const { port, ctx, store, agents } = fixture();
		const reports = agents(10);
		const writes = await Promise.all([
			port.record(window, reports, ctx),
			port.record(window, reports, ctx),
		]);
		expect(writes.filter((write) => write.ok)).toHaveLength(1);
		expect(store.log).toHaveLength(10);
		expect(
			value(await port.read(window, ctx)).metrics.installed?.contributors,
		).toBe(10);
		expect((await port.record(window, reports, ctx)).ok).toBe(false);
		expect(store.log).toHaveLength(10);
	});

	it("holds a malformed journal and refuses to mix conflicting provider snapshots", async () => {
		const { port, ctx, store, evidence } = fixture();
		const available = evidence("available", 0, 30, 100);
		value(await port.record(window, [available], ctx));
		expect(
			(await port.record(window, [evidence("available", 1, 25, 100)], ctx)).ok,
		).toBe(false);
		const first = store.log[0];
		if (!first) throw new Error("Missing report event");
		first.event.tenant = "other";
		expect((await port.read(window, ctx)).ok).toBe(false);
	});
});
