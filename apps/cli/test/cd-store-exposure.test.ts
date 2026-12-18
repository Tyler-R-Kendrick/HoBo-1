import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { parseLease } from "@hobo/cd-core/feed";
import {
	createManualClock,
	createRuntimeLocalEventStore,
} from "@hobo/runtime-local";
import { expect, it } from "vitest";
import {
	reconcileStoreExposure,
	type StoreExposure,
	type StoreExposureHost,
} from "../src/cd-store-exposure.js";
import {
	type PublicStoreTarget,
	type StoreAction,
	storeActions,
} from "../src/cd-store-transitions.js";
import { createDurableHostingMutationJournal } from "../src/hosting-mutation-journal.js";
import { type JsonValue, parseJsonObject } from "../src/json.js";

const hash = (text: string) => sha256Digest(Buffer.from(text));
const now = Date.UTC(2026, 11, 1);
const expiresAt = now + 120000;
const apple: PublicStoreTarget = {
	store: "apple",
	account: "67fca81f-07f1-4ee6-b8d3-391fabde420b",
	app: "123456",
	versionId: "version",
	submissionId: "submission",
	build: "42",
};
const play: PublicStoreTarget = {
	store: "play",
	account: "123",
	app: "org.example.checkout",
	editId: "write",
	build: "42",
};
function reply(data: JsonValue) {
	return { status: 200, headers: {}, body: JSON.stringify(data) };
}
function fixtureState() {
	return {
		appleState: "PREPARE_FOR_SUBMISSION",
		phase: "",
		day: 2,
		pauseDays: 0,
		editReads: 0,
		first: false,
		production: parseJsonObject('{"track":"production","releases":[]}'),
		edited: parseJsonObject('{"track":"production","releases":[]}'),
		valid: true,
		independent: true,
		scope: "public",
		playReview: "approved" as "approved" | "waiting",
		health: "healthy" as "healthy" | "unhealthy",
		exposed: 0,
		release: "42",
		serial: 42,
		signer: true,
		restrict: false,
		writes: [] as string[],
	};
}
async function fixture(t: PublicStoreTarget) {
	const root = await mkdtemp(join(tmpdir(), "public-store-"));
	const store = createRuntimeLocalEventStore({
		dataDir: root,
		clock: createManualClock("2026-12-01T00:00:00Z"),
	});
	const lease = parseLease({
		reconcilerId: "controller",
		campId: "east/shop",
		holderId: "worker",
		fence: "1",
		expiresAtMs: expiresAt,
	});
	if (!lease.ok) throw new Error("Invalid lease");
	const s = fixtureState();
	const host: StoreExposureHost = {
		lease: lease.value,
		plan: {
			tenant: "north",
			planDigest: hash("original"),
			generation: 1,
			expiresAt,
		},
		ctx: {
			tenant: "north",
			principal: { kind: "user", id: "operator" },
			now: () => now,
		},
		publicEnabled: true,
		store,
		credentials: {
			resolve: async (ref) => ({
				token: ref === "owner://PUBLIC" ? "test" : "",
			}),
		},
		capabilities: async () => ({
			tenant: "north",
			store: t.store,
			account: t.account,
			app: t.app,
			build: s.release,
			credentialRef: "owner://PUBLIC",
			locales: ["en-US"],
			territories: ["US"],
			firstRelease: s.first,
			playReview: s.playReview,
			health: s.health,
			exposedClients: s.exposed,
			exposureEvidence: hash("clients"),
			actions: s.restrict ? [] : storeActions,
			observedAt: now,
			expiresAt,
			inspectionEdit: `read${++s.editReads}`,
			signed: {
				serial: s.serial,
				evidenceDigest: hash(`proof-${s.release}`),
				verified: s.signer,
				expiresAt,
			},
		}),
		authorize: async (_request, requestDigest) => ({
			audience: s.scope as "public",
			requestDigest,
			independent: s.independent,
			issuedAt: now,
			expiresAt: s.valid ? expiresAt : now,
			decisionId: hash("approval"),
		}),
		async perform(operation, _lease, provider, ctx) {
			const journal = createDurableHostingMutationJournal({
				store,
				tenantId: ctx.tenant,
				actor: ctx.principal,
				fenceToken: 1n,
			});
			const { idempotencyKey: mutationId, requestDigest } = operation;
			const claim = await journal.claim({ mutationId, requestDigest });
			try {
				if (claim.status === "claimed") await provider.send();
				else if (
					claim.status === "uncertain" &&
					(await provider.observe()).status === "unknown"
				)
					return { ok: true, value: { status: "uncertain" } };
				await journal.acknowledge(mutationId, requestDigest);
				return {
					ok: true,
					value: { status: "accepted", evidenceDigest: requestDigest },
				};
			} catch {
				await journal.uncertain(mutationId, requestDigest);
				return { ok: true, value: { status: "uncertain" } };
			}
		},
		http: async (call) => {
			const url = new URL(call.url);
			const path = url.pathname;
			if (call.headers.authorization !== "Bearer test")
				throw new Error("Unexpected credential");
			if (call.method !== "GET") s.writes.push(path);
			if (t.store === "apple") {
				if (url.hostname !== "api.appstoreconnect.apple.com")
					throw new Error("Unexpected owner");
				if (path === "/v1/appStoreVersions/version")
					return reply({
						data: {
							type: "appStoreVersions",
							id: "version",
							attributes: {
								appStoreState: s.appleState,
								releaseType: "MANUAL",
							},
							relationships: {
								app: { data: { type: "apps", id: t.app } },
								build: { data: { type: "builds", id: s.release } },
								appStoreVersionPhasedRelease: {
									data: s.phase
										? { type: "appStoreVersionPhasedReleases", id: "phase" }
										: null,
								},
							},
						},
					});
				if (path === "/v1/reviewSubmissions/submission/items")
					return reply({
						data: [
							{
								type: "reviewSubmissionItems",
								relationships: { appStoreVersion: { data: { id: "version" } } },
							},
						],
					});
				if (path === "/v1/reviewSubmissions/submission") {
					if (call.method === "PATCH") s.appleState = "WAITING_FOR_REVIEW";
					return reply({
						data: {
							type: "reviewSubmissions",
							id: "submission",
							attributes: { state: "READY_FOR_REVIEW" },
							relationships: { app: { data: { id: t.app } } },
						},
					});
				}
				if (path === "/v1/appStoreVersionReleaseRequests") {
					s.appleState = "READY_FOR_SALE";
					if (s.phase === "INACTIVE") s.phase = "ACTIVE";
					return reply({});
				}
				if (path.startsWith("/v1/appStoreVersionPhasedReleases")) {
					if (call.method !== "GET") {
						const next = JSON.parse(call.body ?? "{}");
						s.phase = next.data.attributes.phasedReleaseState;
					}
					return reply({
						data: {
							type: "appStoreVersionPhasedReleases",
							id: "phase",
							attributes: {
								phasedReleaseState: s.phase,
								currentDayNumber: s.day,
								totalPauseDuration: s.pauseDays,
							},
						},
					});
				}
			}
			if (
				url.hostname !== "androidpublisher.googleapis.com" ||
				!path.startsWith(`/androidpublisher/v3/applications/${t.app}/edits/`)
			)
				throw new Error("Unexpected Play owner");
			if (path.endsWith("/tracks/production")) {
				if (call.method === "PUT") {
					s.edited = parseJsonObject(call.body ?? "{}");
					return reply(s.edited);
				}
				return reply(s.production);
			}
			if (path.endsWith(":commit")) s.production = s.edited;
			if (path.endsWith(":validate") || path.endsWith(":commit"))
				return reply({ id: path.split("/").at(-1)?.split(":")[0] ?? "" });
			throw new Error("Unexpected store request");
		},
	};
	const request: StoreExposure = {
		target: t,
		targetId: hash("public-target"),
		credentialRef: "owner://PUBLIC",
		action: "inspect",
		stepId: "state",
		locales: ["en-US"],
		territories: ["US"],
		scheduledAt: now,
	};
	const inspect = () => reconcileStoreExposure(request, host);
	async function prepare(action: StoreAction, fraction?: number) {
		const current = await inspect();
		if (current.state === "blocked") throw new Error(current.reason);
		const next: StoreExposure = {
			...request,
			action,
			stepId: fraction === undefined ? action : `${action}-${100 * fraction}`,
			expectedState: current.fingerprint,
		};
		if (fraction !== undefined) next.fraction = fraction;
		if (t.store === "play")
			next.target = { ...t, editId: `write-${next.stepId}` };
		return next;
	}
	const apply = async (action: StoreAction, fraction?: number) =>
		reconcileStoreExposure(await prepare(action, fraction), host);
	return {
		host,
		s,
		request,
		inspect,
		prepare,
		apply,
		close: async () => {
			await store.close();
			await rm(root, { force: true, recursive: true });
		},
	};
}
async function run(
	target: PublicStoreTarget,
	body: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
) {
	const f = await fixture(target);
	try {
		await body(f);
	} finally {
		await f.close();
	}
}
it("submits only a prepared manual Apple review, waits and reconciles phased automatic updates independently of manual downloads", async () => {
	await run(apple, async (f) => {
		const submit = await f.prepare("submit");
		for (let i = 0; i < 10; i++) await reconcileStoreExposure(submit, f.host);
		expect(f.s.writes).toEqual(["/v1/reviewSubmissions/submission"]);
		expect(await f.inspect()).toMatchObject({
			observation: {
				review: "waiting",
				available: false,
				installation: "unknown",
			},
			actions: [],
		});
		expect(await f.apply("release")).toMatchObject({ state: "blocked" });
		f.s.appleState = "PENDING_DEVELOPER_RELEASE";
		expect(await f.apply("phase")).toMatchObject({
			state: "confirmed",
			observation: { phase: "inactive", available: false },
		});
		expect(await f.apply("release")).toMatchObject({
			state: "confirmed",
			observation: {
				review: "approved",
				available: true,
				automaticUpdatePercent: 2,
				manualDownloads: "unrestricted",
			},
		});
		expect(await f.apply("pause")).toMatchObject({
			state: "confirmed",
			observation: {
				paused: true,
				available: true,
				manualDownloads: "unrestricted",
			},
		});
		expect(await f.apply("resume")).toMatchObject({
			state: "confirmed",
			observation: { paused: false, phase: "active" },
		});
		f.s.pauseDays = 30;
		expect(await f.apply("pause")).toMatchObject({ state: "blocked" });
		expect(await f.apply("complete")).toMatchObject({
			state: "confirmed",
			observation: { automaticUpdatePercent: 100, installation: "unknown" },
		});
	});
});
it("commits Play transitions once, reads from independent edits and separates halted exposure from recall", async () => {
	await run(play, async (f) => {
		const promote = await f.prepare("promote");
		for (let i = 0; i < 10; i++) await reconcileStoreExposure(promote, f.host);
		expect(f.s.writes.filter((path) => path.endsWith(":commit"))).toHaveLength(
			1,
		);
		expect(await f.apply("rollout", 0.05)).toMatchObject({
			state: "confirmed",
			observation: { eligibleFraction: 0.05, available: true },
		});
		expect(await f.apply("halt")).toMatchObject({
			state: "confirmed",
			observation: { paused: true, eligibleFraction: 0.05 },
			installedClients: "unchanged",
		});
		expect(await f.apply("resume")).toMatchObject({
			state: "confirmed",
			observation: { paused: false, eligibleFraction: 0.05 },
		});
		expect(await f.apply("rollout", 0.25)).toMatchObject({
			state: "confirmed",
			observation: { eligibleFraction: 0.25 },
		});
		expect(await f.apply("rollout", 0.05)).toMatchObject({ state: "blocked" });
		expect(await f.apply("complete")).toMatchObject({
			state: "confirmed",
			observation: {
				eligibleFraction: 1,
				available: true,
				installation: "unknown",
			},
		});
	});
});
it("keeps disabled and manual actions read-only and refuses internal approvals, stale decisions and audience or schedule changes", async () => {
	await run(apple, async (f) => {
		const submit = await f.prepare("submit");
		const { publicEnabled: _, ...disabled } = f.host;
		expect(await reconcileStoreExposure(submit, disabled)).toMatchObject({
			state: "manual",
		});
		f.s.restrict = true;
		expect(await f.apply("submit")).toMatchObject({ state: "manual" });
		f.s.restrict = false;
		f.s.scope = "internal";
		expect(await f.apply("submit")).toMatchObject({ state: "blocked" });
		f.s.scope = "public";
		f.s.independent = false;
		expect(await f.apply("submit")).toMatchObject({ state: "blocked" });
		f.s.independent = true;
		f.s.valid = false;
		expect(await f.apply("submit")).toMatchObject({ state: "blocked" });
		f.s.valid = true;
		for (const changes of [
			{ scheduledAt: now + 1 },
			{ territories: ["US", "CA"] },
			{ locales: ["fr-FR"] },
			{ expectedState: hash("stale") },
			{ fraction: 0.25 },
		]) {
			expect(
				await reconcileStoreExposure({ ...submit, ...changes }, f.host),
			).toMatchObject({ state: "blocked" });
		}
		expect(f.s.writes).toEqual([]);
	});
});
it("does not allow staged first releases or arbitrary Apple percentages", async () => {
	await run(play, async (f) => {
		f.s.first = true;
		await f.apply("promote");
		expect(await f.apply("rollout", 0.2)).toMatchObject({ state: "blocked" });
		expect(await f.apply("complete")).toMatchObject({ state: "confirmed" });
	});
	await run(apple, async (f) => {
		f.s.first = true;
		f.s.appleState = "PENDING_DEVELOPER_RELEASE";
		expect(await f.apply("phase")).toMatchObject({ state: "blocked" });
		expect(await f.apply("release", 0.25)).toMatchObject({ state: "blocked" });
		expect(f.s.writes).toEqual([]);
	});
});
it("freezes a rejected version, persists client evidence and requires a newer independently verified corrective plan", async () => {
	await run(apple, async (f) => {
		f.s.appleState = "REJECTED";
		f.s.exposed = 17;
		expect(await f.inspect()).toMatchObject({
			state: "corrective-pending",
			exposedClients: 17,
			observation: { review: "rejected" },
		});
		f.s.appleState = "PREPARE_FOR_SUBMISSION";
		f.s.exposed = 0;
		expect(await f.apply("submit")).toMatchObject({
			state: "corrective-pending",
			exposedClients: 17,
		});
		f.s.serial = 43;
		f.s.release = "43";
		const next = {
			...f.request,
			target: { ...apple, build: "43" },
			correctionFor: f.host.plan.planDigest,
		};
		expect(await reconcileStoreExposure(next, f.host)).toMatchObject({
			state: "corrective-pending",
		});
		const corrected = {
			...f.host,
			plan: { ...f.host.plan, planDigest: hash("corrected"), generation: 2 },
		};
		f.s.signer = false;
		expect(await reconcileStoreExposure(next, corrected)).toMatchObject({
			state: "corrective-pending",
		});
		f.s.signer = true;
		const fresh = await reconcileStoreExposure(next, corrected);
		if (fresh.state === "blocked") throw new Error(fresh.reason);
		expect(
			await reconcileStoreExposure(
				{ ...next, expectedState: fresh.fingerprint, action: "submit" },
				corrected,
			),
		).toMatchObject({ state: "confirmed", exposedClients: 17 });
	});
});
it("allows only a protective halt after an unhealthy partial release and preserves previous exposure", async () => {
	await run(play, async (f) => {
		await f.apply("promote");
		await f.apply("rollout", 0.05);
		f.s.exposed = 51;
		f.s.health = "unhealthy";
		expect(await f.apply("complete")).toMatchObject({
			state: "corrective-pending",
			actions: ["halt"],
			exposedClients: 51,
		});
		expect(await f.apply("halt")).toMatchObject({
			state: "corrective-pending",
			observation: { paused: true },
			installedClients: "unchanged",
		});
		f.s.health = "healthy";
		f.s.exposed = 0;
		expect(await f.apply("resume")).toMatchObject({
			state: "corrective-pending",
			exposedClients: 51,
			actions: [],
		});
	});
});

it("does not infer public availability from a production track awaiting provider review", async () => {
	await run(play, async (f) => {
		await f.apply("promote");
		f.s.playReview = "waiting";
		expect(await f.apply("rollout", 0.05)).toMatchObject({
			state: "pending",
			observation: {
				available: false,
				review: "waiting",
				installation: "unknown",
			},
		});
		expect(await f.apply("complete")).toMatchObject({ state: "blocked" });
		f.s.playReview = "approved";
		expect(await f.inspect()).toMatchObject({
			observation: { available: true },
		});
	});
});

it("rechecks authorization after Play validation and refuses the public commit if the decision expired", async () => {
	await run(play, async (f) => {
		const host = {
			...f.host,
			http: async (call: Parameters<StoreExposureHost["http"]>[0]) => {
				const response = await f.host.http(call);
				if (call.url.endsWith(":validate")) f.s.valid = false;
				return response;
			},
		};
		expect(
			await reconcileStoreExposure(await f.prepare("promote"), host),
		).toMatchObject({ state: "uncertain" });
		expect(f.s.writes.some((path) => path.endsWith(":validate"))).toBe(true);
		expect(f.s.writes.some((path) => path.endsWith(":commit"))).toBe(false);
	});
});
