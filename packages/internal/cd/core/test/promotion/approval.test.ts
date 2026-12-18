// A2H and webhook approvers (approval.ts): governed decisions, expiry,
// signed callbacks, replay.
import type { JsonObject, PrincipalRef, TransportRequest } from "@hobo/core";
import { describe, expect, it } from "vitest";
import { PromotionState } from "../../src/_generated/cd_pb.js";
import {
	APPROVAL_REASON,
	approvalSubject,
	createA2HApprover,
	createWebhookApprover,
	parseApprovalSubject,
} from "../../src/adapters/approval.js";
import {
	createReleaseAuthority,
	RELEASE_DECIDED,
	type ReleaseAuthorityDeps,
	type ReleaseAuthorization,
	type ReleaseRole,
} from "../../src/authz/index.js";
import { parseRelease } from "../../src/freight/release.js";
import {
	digestOf,
	isJsonObject,
	principalName,
} from "../../src/promotion/journal.js";
import {
	inspectReleasePlan,
	type ReleasePlanInput,
} from "../../src/promotion/release-plan.js";
import { SAGA_FACT } from "../../src/promotion/state.js";
import {
	FakeNotify,
	RecordingAuthorizer,
	RecordingTelemetry,
} from "./doubles.js";
import { harness } from "./harness.js";
import {
	AGENT,
	APPROVER,
	camp,
	clock,
	context,
	fid,
	HOUR,
	MemoryEventStore,
	OPERATOR,
	pid,
	T0,
	TENANT,
} from "./store.js";

describe("approval subjects", () => {
	it("round-trips promotion subjects and rejects malformed ones", () => {
		expect(parseApprovalSubject(approvalSubject("promo_1", "prod-1"))).toEqual({
			promotionId: "promo_1",
			scope: "prod-1",
		});
		expect(parseApprovalSubject("promotion:promo_1/prod-1/stage-2")).toEqual({
			promotionId: "promo_1",
			scope: "prod-1/stage-2",
		});
		for (const bad of [
			"prod-1",
			"promotion:/prod-1",
			"promotion:promo_1/",
			"promotion:promo 1/prod-1",
			"promotion:p|x/c",
		])
			expect(parseApprovalSubject(bad)).toBeUndefined();
	});
});

describe("A2H approver", () => {
	function a2h() {
		const c = clock(T0);
		const store = new MemoryEventStore(c.now);
		const notify = new FakeNotify();
		const approver = createA2HApprover({
			store,
			tenant: TENANT,
			now: c.now,
			notify,
			authorizer: new RecordingAuthorizer(),
			telemetry: new RecordingTelemetry(),
		});
		return { c, approver, notify };
	}

	it("hands off to a human, who decides; agents cannot decide (ADR-0094)", async () => {
		const { c, approver, notify } = a2h();
		const { requestId } = await approver.request(
			{
				subject: "promotion:promo_1/prod-1",
				summary: "Promote f1",
				obligations: ["change-ticket"],
				expiresAtMs: T0 + HOUR,
			},
			context(c.now),
		);
		expect(notify.sent[0]?.channel).toBe("a2h");
		expect(notify.sent[0]?.body).toMatchObject({
			requestId,
			obligations: ["change-ticket"],
		});
		expect(await approver.status(requestId)).toBe("pending");
		const agent = await approver.decide(
			{ requestId, approve: true },
			context(c.now, AGENT),
		);
		expect(agent.ok).toBe(false);
		if (!agent.ok)
			expect(agent.reasons[0]?.code).toBe(APPROVAL_REASON.unauthorized);
		expect(
			(
				await approver.decide(
					{ requestId, approve: false },
					context(c.now, APPROVER),
				)
			).ok,
		).toBe(true);
		expect(await approver.status(requestId)).toBe("denied");
		const flip = await approver.decide(
			{ requestId, approve: true },
			context(c.now, APPROVER),
		);
		expect(flip.ok).toBe(false);
		if (!flip.ok)
			expect(flip.reasons[0]?.code).toBe(APPROVAL_REASON.alreadyDecided);
	});

	it("expires at its deadline and refuses late decisions", async () => {
		const { c, approver } = a2h();
		const { requestId } = await approver.request(
			{
				subject: "promotion:promo_1/prod-1",
				summary: "s",
				obligations: [],
				expiresAtMs: T0 + HOUR,
			},
			context(c.now),
		);
		c.advance(HOUR);
		expect(await approver.status(requestId)).toBe("expired");
		const late = await approver.decide(
			{ requestId, approve: true },
			context(c.now, APPROVER),
		);
		expect(late.ok).toBe(false);
		if (!late.ok) expect(late.reasons[0]?.code).toBe(APPROVAL_REASON.expired);
	});

	it("refuses malformed subjects and unknown requests", async () => {
		const { c, approver } = a2h();
		await expect(
			approver.request(
				{
					subject: "prod-1",
					summary: "s",
					obligations: [],
					expiresAtMs: T0 + HOUR,
				},
				context(c.now),
			),
		).rejects.toThrow(APPROVAL_REASON.subjectInvalid);
		const unknown = await approver.decide(
			{ requestId: "promotion:promo_9/prod-1", approve: true },
			context(c.now, APPROVER),
		);
		expect(unknown.ok).toBe(false);
		expect(await approver.status("nonsense")).toBe("denied");
	});

	it("decides a waiting promotion through the shared journal", async () => {
		const h = harness();
		h.freight.add("f1");
		h.gate.effect = "require-approval";
		const result = await h.service.promote(
			{ freightId: fid("f1"), targets: [camp("dev-1")], idempotencyKey: "a" },
			h.ctx(),
		);
		if (!result.ok) throw new Error("expected request");
		const decided = await h.approvals.decide(
			{
				requestId: approvalSubject(result.value.promotionId, "dev-1"),
				approve: true,
			},
			h.ctx(APPROVER),
		);
		expect(decided.ok).toBe(true);
		await h.service.tick(h.ctx());
		expect((await h.service.get(pid(result.value.promotionId)))?.state).toBe(
			PromotionState.PROMOTED,
		);
	});

	it("rollout-stage approvals on the same stream are not Camp progress", async () => {
		const h = harness();
		h.freight.add("f1");
		h.verification.pending = true;
		const result = await h.service.promote(
			{ freightId: fid("f1"), targets: [camp("dev-1")], idempotencyKey: "a" },
			h.ctx(),
		);
		if (!result.ok) throw new Error("expected request");
		await h.approvals.request(
			{
				subject: `promotion:${result.value.promotionId}/dev-1/stage-2`,
				summary: "stage 2",
				obligations: [],
				expiresAtMs: T0 + HOUR,
			},
			h.ctx(),
		);
		const record = await h.service.get(pid(result.value.promotionId));
		expect(record?.targetCampIds).toEqual(["dev-1"]);
		expect(record?.state).toBe(PromotionState.VERIFYING);
	});
});

describe("webhook approver", () => {
	function webhook(status = 202) {
		const c = clock(T0);
		const store = new MemoryEventStore(c.now);
		const sent: TransportRequest[] = [];
		const approver = createWebhookApprover({
			store,
			tenant: TENANT,
			now: c.now,
			http: async (request) => {
				sent.push(request);
				return { status, headers: {}, body: "" };
			},
			endpoint: "https://approvals.example/hooks",
			callbackUrl: "https://cd.example/v1/cd/approvals/callback",
			source: "hobo://cd/acme",
			secrets: {
				resolver: { resolve: async () => ({ secret: "k" }) },
				ref: "vault://k",
			},
			authorizer: new RecordingAuthorizer(),
			telemetry: new RecordingTelemetry(),
		});
		const call = async (body: JsonObject, method = "POST") => {
			const response = await approver.callback(
				{
					method,
					path: "/cb",
					headers: {},
					body: new TextEncoder().encode(JSON.stringify(body)),
				},
				context(c.now),
			);
			return response.status;
		};
		return { c, store, approver, sent, call };
	}

	it("never carries the secret in the request, and the token verifies only with it", async () => {
		const w = webhook();
		await w.approver.request(
			{
				subject: "promotion:promo_1/prod-1",
				summary: "s",
				obligations: [],
				expiresAtMs: T0 + HOUR,
			},
			context(w.c.now),
		);
		expect(w.sent[0]?.body).not.toContain('"k"');
		const token = JSON.parse(w.sent[0]?.body ?? "{}").data.callback.token;
		expect(await w.call({ token, decision: "approved", approver: "bot" })).toBe(
			200,
		);
		expect(await w.call({ token, decision: "approved", approver: "bot" })).toBe(
			200,
		);
		expect(await w.call({ token, decision: "denied", approver: "bot" })).toBe(
			409,
		);
		expect(await w.approver.status("promotion:promo_1/prod-1")).toBe(
			"approved",
		);
		// The recorded decider is the authenticated caller, not the body's claim.
		const decided = w.store
			.events(SAGA_FACT.stepEmitted)
			.map((e) => (isJsonObject(e.data) ? String(e.data.emittedType) : ""))
			.filter((handle) => handle.startsWith("webhook:"));
		expect(decided).toEqual([
			`webhook:${principalName(context(w.c.now).principal)} unverified-approver=bot`,
		]);
	});

	it("refuses expired tokens, malformed bodies and other methods", async () => {
		const w = webhook();
		await w.approver.request(
			{
				subject: "promotion:promo_1/prod-1",
				summary: "s",
				obligations: [],
				expiresAtMs: T0 + HOUR,
			},
			context(w.c.now),
		);
		const token = JSON.parse(w.sent[0]?.body ?? "{}").data.callback.token;
		expect(await w.call({ token, decision: "maybe", approver: "bot" })).toBe(
			400,
		);
		expect(
			await w.call({ token: "no-dot", decision: "approved", approver: "bot" }),
		).toBe(401);
		expect(
			await w.call({ token, decision: "approved", approver: "bot" }, "GET"),
		).toBe(405);
		w.c.advance(HOUR);
		expect(await w.call({ token, decision: "approved", approver: "bot" })).toBe(
			410,
		);
	});

	it("surfaces an endpoint failure to the saga (which retries on its next tick)", async () => {
		const w = webhook(500);
		await expect(
			w.approver.request(
				{
					subject: "promotion:promo_1/prod-1",
					summary: "s",
					obligations: [],
					expiresAtMs: T0 + HOUR,
				},
				context(w.c.now),
			),
		).rejects.toThrow(/500/);
	});
});

const viewer: PrincipalRef = { kind: "user", id: "read" };
const admin: PrincipalRef = { kind: "user", id: "owner" };
const delegate: PrincipalRef = {
	kind: "user",
	id: "delegate",
	delegatedBy: OPERATOR,
};
const resolution = {
	status: "accepted",
	evidenceDigest: digestOf("receipt"),
} as const;
function releaseAuthority(tenant = "north", store = new MemoryEventStore()) {
	const time = clock(T0);
	const ctx = (principal: PrincipalRef = OPERATOR) => ({
		...context(time.now, principal),
		tenant,
	});
	const parsed = parseRelease(
		JSON.stringify({
			v: 1,
			app: "checkout",
			version: "2.4.0",
			members: [
				{
					type: "static",
					key: "web",
					entry: "index.html",
					os: "portable",
					arch: "universal",
					content: digestOf("web"),
				},
			],
		}),
	);
	if (!parsed.ok) throw new Error("invalid test release");
	const target = {
		app: "checkout",
		campId: "east/shop",
		provider: "host",
		account: "team-A",
		project: "shop",
		resourceId: "web",
		environment: "production",
	};
	const media = {
		operation: "publish",
		runtime: "static",
		mediaType: "application/zip",
		approvalScope: "release.public",
		recovery: "restore",
		assurance: "identical-bytes",
	} as const;
	const input: ReleasePlanInput = {
		release: parsed.value,
		generation: 3,
		expiresAt: T0 + HOUR,
		currency: "USD",
		ceilingMinor: 100,
		stepOrder: ["publish-web"],
		assignments: [
			{
				...media,
				target,
				stepId: "publish-web",
				memberKey: "web",
				predecessorId: "previous",
				stateVersion: "rev-7",
				dependencyIds: [],
				costMinor: 90,
				configDigest: digestOf("config"),
				secretVersionDigests: [],
				evidenceDigests: [digestOf("evidence")],
				policyVersion: digestOf("policy"),
				compatibilityDigest: digestOf("compat"),
				exposure: { unit: "requests", percent: 100 },
				probe: {
					tenant,
					target,
					revision: "v1",
					observedAt: T0,
					expiresAt: T0 + HOUR,
					actions: [
						{
							...media,
							type: "static",
							subject: "content",
							os: "portable",
							arch: "universal",
							unit: "requests",
							percentages: [100],
						},
					],
				},
			},
		],
	};
	const reviewed = inspectReleasePlan(input, ctx());
	if (!reviewed.ok) throw new Error("invalid test plan");
	const plan = reviewed.value;
	const row = plan.assignments[0];
	if (!row) throw new Error("missing assignment");
	const binding = {
		plan,
		stepId: row.stepId,
		operation: row.operation,
		costMinor: row.costMinor,
		targetId: row.targetId,
	};
	const roles = new Map<string, ReleaseRole>([
		[OPERATOR.id, "operator"],
		[APPROVER.id, "operator"],
		[admin.id, "owner"],
		[viewer.id, "viewer"],
		[AGENT.id, "proposal-only"],
		[delegate.id, "operator"],
	]);
	const live = {
		input,
		evidence: {
			trusted: true,
			compatible: true,
			buildRequired: false,
			expiresAt: T0 + HOUR,
			resolution,
		},
		refreshes: 0,
	};
	const authorizer = new RecordingAuthorizer();
	const deps: ReleaseAuthorityDeps = {
		store,
		tenant,
		now: time.now,
		authorizer,
		role: async (actor, scope) =>
			scope.tenant === tenant && scope.targetId === binding.targetId
				? roles.get(actor.id)
				: undefined,
		refresh: async () => {
			live.refreshes++;
			return live.input;
		},
		evidence: async () => live.evidence,
	};
	const restart = () => createReleaseAuthority(deps);
	const auth = restart();
	const decide = (
		request: ReleaseAuthorization,
		actor: PrincipalRef = OPERATOR,
	) => auth.authorize(request, ctx(actor));
	const approve = async () => {
		expect(await decide({ ...binding, action: "propose" })).toMatchObject({
			allowed: true,
		});
		expect(
			await decide({ ...binding, action: "approve" }, APPROVER),
		).toMatchObject({ allowed: true });
	};
	const execute = { ...binding, action: "execute" } as const;
	return {
		approve,
		execute,
		decide,
		ctx,
		binding,
		restart,
		auth,
		roles,
		live,
		authorizer,
		store,
		time,
		deps,
	};
}

describe("release authority", () => {
	it("checks the role by verb in both tenants against the same resource names", async () => {
		for (const tenant of ["north", "south"]) {
			for (const actor of [admin, OPERATOR, viewer, AGENT]) {
				for (const action of [
					"inspect",
					"propose",
					"approve",
					"execute",
					"pause",
					"retry",
					"recover",
					"administer",
					"resolve-uncertain",
				] as const) {
					const { binding, decide } = releaseAuthority(tenant);
					const purpose =
						action === "inspect" || action === "propose" || action === "approve"
							? "execute"
							: action;
					const subject =
						purpose === "resolve-uncertain"
							? { ...binding, resolution }
							: binding;
					if (action !== "inspect" && action !== "propose") {
						expect(
							(await decide({ ...subject, action: "propose", purpose }, AGENT))
								.allowed,
						).toBe(true);
						if (action !== "approve")
							expect(
								(
									await decide(
										{ ...subject, action: "approve", purpose },
										APPROVER,
									)
								).allowed,
							).toBe(true);
					}
					const expected =
						actor === admin ||
						action === "inspect" ||
						(actor === OPERATOR && action !== "administer") ||
						(actor === AGENT && action === "propose");
					expect(
						(await decide({ ...subject, action }, actor)).allowed,
						`${tenant}/${actor.id}/${action}`,
					).toBe(expected);
				}
			}
		}
	});
	it("replays an independent approval and records one scoped decision per matching dispatch", async () => {
		const { approve, execute, ctx, restart, store, decide } =
			releaseAuthority();
		await approve();
		const decision = await decide(execute);
		expect(decision).toMatchObject({ allowed: true, reason: "AUTHORIZED" });
		expect(await restart().dispatch(execute, ctx())).toBe(true);
		expect(
			store
				.events(RELEASE_DECIDED)
				.filter(
					(event) =>
						isJsonObject(event.data) &&
						event.data.decisionId === decision.decisionId,
				),
		).toHaveLength(1);
		expect(await decide({ ...execute, action: "retry" })).toMatchObject({
			allowed: false,
			reason: "APPROVAL_REQUIRED",
		});
		expect(await decide(execute, APPROVER)).toMatchObject({
			allowed: false,
			reason: "SELF_APPROVAL",
		});
	});
	it("refuses both directions of delegated self-approval and revocation after restart", async () => {
		for (const [proposer, approver] of [
			[OPERATOR, delegate],
			[delegate, OPERATOR],
			[OPERATOR, OPERATOR],
		] as const) {
			const { binding, decide } = releaseAuthority();
			await decide({ ...binding, action: "propose" }, proposer);
			expect(
				await decide({ ...binding, action: "approve" }, approver),
			).toMatchObject({ allowed: false, reason: "SELF_APPROVAL" });
		}
		for (const principal of [APPROVER, OPERATOR]) {
			const { roles, restart, approve, execute, ctx, auth } =
				releaseAuthority();
			await approve();
			roles.delete(principal.id);
			expect(await auth.dispatch(execute, ctx())).toBe(false);
			expect(await restart().dispatch(execute, ctx())).toBe(false);
		}
	});
	it("rechecks the operator and independent approver after refreshing live evidence", async () => {
		for (const actor of [OPERATOR, APPROVER]) {
			const f = releaseAuthority();
			await f.approve();
			const late = createReleaseAuthority({
				...f.deps,
				evidence: async () => {
					f.roles.delete(actor.id);
					return f.live.evidence;
				},
			});
			expect(await late.authorize(f.execute, f.ctx())).toMatchObject({
				allowed: false,
				reason: "REVOKED",
			});
		}
	});
	it("does not use approval facts left by a failed audit write", async () => {
		const f = releaseAuthority();
		await f.decide({ ...f.binding, action: "propose" });
		const save = f.store.append.bind(f.store);
		f.store.append = async (stream, events, opts) => {
			if (events.some((e) => e.type === RELEASE_DECIDED))
				throw new Error("unreachable");
			return save(stream, events, opts);
		};
		expect(
			await f.decide({ ...f.binding, action: "approve" }, APPROVER),
		).toMatchObject({ allowed: false, reason: "AUDIT_UNAVAILABLE" });
		f.store.append = save;
		expect(await f.restart().dispatch(f.execute, f.ctx())).toBe(false);
	});
	it("keeps overlapping tenant journals apart and refuses impersonation before any refresh", async () => {
		const store = new MemoryEventStore();
		const north = releaseAuthority("north", store);
		const south = releaseAuthority("south", store);
		await north.approve();
		const before = north.live.refreshes;
		const denied = await north.auth.authorize(
			south.execute,
			south.ctx({ kind: "user", id: "foreign-user" }),
		);
		expect(denied).toMatchObject({
			allowed: false,
			reason: "WRONG_TARGET",
			decisionId: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
		});
		expect(north.live.refreshes).toBe(before);
		const logged = JSON.stringify(store.events(RELEASE_DECIDED).at(-1));
		expect(logged).not.toContain(south.binding.plan.planDigest);
		expect(logged).not.toContain("foreign-user");
		expect(await south.decide(south.execute)).toMatchObject({
			allowed: false,
			reason: "APPROVAL_REQUIRED",
		});
	});
	it("rechecks command, assignment, generation, ceiling, expiry and policy at dispatch", async () => {
		const f = releaseAuthority();
		await f.approve();
		for (const changes of [
			{ stepId: "other" },
			{ targetId: digestOf("other") },
			{ costMinor: 101 },
			{ operation: "retire" },
			{ plan: { ...f.binding.plan, ceilingMinor: 91 } },
		]) {
			expect((await f.decide({ ...f.execute, ...changes })).allowed).toBe(
				false,
			);
		}
		const saved = f.live.input;
		f.live.input = { ...saved, generation: saved.generation + 1 };
		expect(await f.decide(f.execute)).toMatchObject({
			allowed: false,
			reason: "STALE_PLAN",
		});
		f.live.input = saved;
		f.authorizer.deny.add("promote");
		expect(await f.decide(f.execute)).toMatchObject({
			allowed: false,
			reason: "REVOKED",
		});
		f.authorizer.deny.clear();
		f.time.advance(HOUR);
		expect(await f.decide(f.execute)).toMatchObject({
			allowed: false,
			reason: "STALE_PLAN",
		});
	});
	it("holds manual resolution to independent matching evidence", async () => {
		const f = releaseAuthority();
		const bound = { ...f.binding, resolution };
		for (const action of ["propose", "approve"] as const) {
			expect(
				(
					await f.decide(
						{ ...bound, action, purpose: "resolve-uncertain" },
						action === "approve" ? APPROVER : OPERATOR,
					)
				).allowed,
			).toBe(true);
		}
		f.live.evidence.resolution = {
			...resolution,
			evidenceDigest: digestOf("different"),
		};
		expect(
			await f.decide({ ...bound, action: "resolve-uncertain" }),
		).toMatchObject({ allowed: false, reason: "INSUFFICIENT_EVIDENCE" });
	});
	it("refuses unsafe evidence despite owner authority, and fails closed when the audit is unavailable", async () => {
		const f = releaseAuthority();
		await f.approve();
		const held = f.live.evidence;
		for (const [patch, reason] of [
			[{ trusted: false }, "UNTRUSTED_PUBLISHER"],
			[{ compatible: false }, "INCOMPATIBLE"],
			[{ buildRequired: true }, "BUILD_REQUIRED"],
			[{ expiresAt: T0 }, "INSUFFICIENT_EVIDENCE"],
		] as const) {
			f.live.evidence = { ...held, ...patch };
			const override = { ...f.execute, override: true };
			expect(await f.decide(override, admin)).toMatchObject({
				allowed: false,
				reason,
			});
		}
		f.live.evidence = held;
		f.store.append = async () => {
			throw new Error("sensitive upstream failure");
		};
		expect(await f.decide(f.execute)).toMatchObject({
			allowed: false,
			reason: "AUDIT_UNAVAILABLE",
		});
	});
});
