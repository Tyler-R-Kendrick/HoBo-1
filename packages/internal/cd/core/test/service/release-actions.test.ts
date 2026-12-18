import { describe, expect, it, vi } from "vitest";
import { createPlanGeneration } from "../../src/promotion/release-plan.js";
import { releaseOperationId } from "../../src/reconcile/release-operations.js";
import {
	createReleaseActionEndpoint,
	createReleaseActionHandler,
	createReleaseActionService,
	createReleaseContinuation,
	parseReleaseActionResponse,
	RELEASE_ACTION_REASONS,
	type ReleaseActionIntent,
	type ReleaseActionPorts,
	type ReleaseActionRequest,
	type ReleaseActionRole,
	type ReleaseActionSubject,
	type ReleaseActionVerb,
} from "../../src/service/index.js";
import {
	clock,
	context,
	digestOf,
	MemoryEventStore,
	signal,
	T0,
	TENANT,
} from "../sources/support.js";
import { get, json } from "./harness.js";
import { releaseWorld } from "./release-world.js";

const app = "checkout";
const subjectId = digestOf("release");
const targetId = digestOf("target");
const planDigest = digestOf("plan");
const evidenceDigest = digestOf("provider");
const write = {
	v: 1 as const,
	app,
	subjectId,
	reason: "Review release 2.3",
	idempotencyKey: "key-1",
	expectedVersion: 3,
};
function request(verb: ReleaseActionVerb): ReleaseActionRequest {
	switch (verb) {
		case "inspect-source":
			return {
				v: 1,
				app,
				verb,
				subjectId: "registry",
				params: { subscription: "stable" },
			};
		case "adopt":
			return {
				...write,
				verb,
				subjectId: "registry",
				params: { candidateId: digestOf("candidate") },
			};
		case "propose":
			return { ...write, verb, params: { targetId } };
		case "resolve-uncertain":
			return {
				...write,
				verb,
				params: { planDigest, evidenceDigest, outcome: "accepted" },
			};
		default:
			return { ...write, verb, params: { planDigest } };
	}
}

const routes = {
	"inspect-source": "inspect",
	adopt: "adopt",
	propose: "review",
	approve: "review",
	reject: "review",
	execute: "dispatch",
	pause: "dispatch",
	resume: "dispatch",
	retry: "dispatch",
	recover: "dispatch",
	"resolve-uncertain": "dispatch",
} satisfies Record<ReleaseActionVerb, string>;
const verbs = [
	"inspect-source",
	"adopt",
	"propose",
	"approve",
	"reject",
	"execute",
	"pause",
	"resume",
	"retry",
	"recover",
	"resolve-uncertain",
] as const;
type Role = ReleaseActionRole | "unscoped";
const allowed = {
	reader: ["inspect-source"],
	"proposal-agent": ["inspect-source", "adopt", "propose"],
	approver: ["inspect-source", "approve", "reject"],
	executor: ["inspect-source", "execute", "pause", "resume", "retry"],
	"incident-operator": [
		"inspect-source",
		"pause",
		"recover",
		"resolve-uncertain",
	],
	unscoped: [],
} satisfies Record<Role, readonly ReleaseActionVerb[]>;
const roles = [
	"reader",
	"proposal-agent",
	"approver",
	"executor",
	"incident-operator",
	"unscoped",
] as const;

function host(role: Role) {
	const time = clock();
	const ctx = context(time.now, {
		kind: role === "proposal-agent" ? "agent" : "user",
		id: "operator",
	});
	const journal = new MemoryEventStore();
	const append = vi.spyOn(journal, "append");
	const calls: string[] = [];
	const commands: ReleaseActionIntent[] = [];
	const invoke = async (port: string, command?: ReleaseActionIntent) => {
		calls.push(port);
		if (command) commands.push(command);
		return { ok: true as const, value: [evidenceDigest] };
	};
	const subject: ReleaseActionSubject = {
		tenant: TENANT,
		app,
		subjectId,
		generation: 6,
		version: 3,
		state: "ready",
		targetId,
		planDigest,
		stepId: "publish",
		expiresAt: T0 + 60000,
		proposer: { kind: "user", id: "maker" },
	};
	const ports: ReleaseActionPorts = {
		tenant: TENANT,
		journal,
		role: async () => (role === "unscoped" ? undefined : role),
		current: async (action) => ({
			...subject,
			subjectId: action.subjectId,
			state:
				action.verb === "retry"
					? "retryable"
					: action.verb === "resume"
						? "paused"
						: action.verb === "resolve-uncertain"
							? "uncertain"
							: "ready",
			retrySafe: true,
		}),
		authorize: async () => ({ allowed: true, reason: "AUTHORIZED" }),
		providerEvidence: async () => ({ status: "accepted", evidenceDigest }),
		sources: { inspect: () => invoke("inspect") },
		releases: { adopt: (command) => invoke("adopt", command) },
		decisions: { review: (command) => invoke("review", command) },
		controller: { dispatch: (command) => invoke("dispatch", command) },
	};
	const service = createReleaseActionService(ports);
	const handle = createReleaseActionHandler(service, async () => ctx, time.now);
	return {
		ctx,
		journal,
		append,
		calls,
		commands,
		subject,
		ports,
		time,
		service,
		handle,
	};
}
async function proposalHost(recovery: "restore" | "unavailable" = "restore") {
	const h = host("proposal-agent");
	const world = releaseWorld();
	const { input, plan, id, targetId } = await world.prepare("host", recovery);
	const ctx = { ...world.ctx, principal: h.ctx.principal };
	const current = {
		...h.subject,
		tenant: ctx.tenant,
		app: plan.app,
		subjectId: id,
		planDigest: plan.planDigest,
		targetId,
		generation: plan.generation,
		expiresAt: plan.expiresAt,
	};
	const snapshot = {
		current: input,
		observed: {
			targetId,
			revision: "3.0.0",
			currentVersion: "3.0.0",
			previousVersion: "2.9.0",
			observedAt: ctx.now(),
			exposure: { unit: "assignments" as const, numerator: 1, denominator: 1 },
		},
		pendingApprovals: 1,
		promotions: [digestOf("promotion")],
	};
	const evidence = {
		trusted: true,
		buildRequired: false,
		compatible: true,
		expiresAt: plan.expiresAt,
	};
	const ports: ReleaseActionPorts = {
		...h.ports,
		tenant: ctx.tenant,
		current: async () => current,
		proposals: {
			mayRead: async () => true,
			snapshot: async () => snapshot,
			evidence: async () => evidence,
		},
	};
	const service = createReleaseActionService(ports);
	const draft = {
		...write,
		app: plan.app,
		subjectId: id,
		verb: "propose" as const,
		params: { targetId },
	};
	return { ...h, ctx, ports, service, draft, snapshot, evidence, current };
}
function rawPost(body: string, verb = "execute") {
	return {
		method: "POST",
		path: `/v1/cd/actions/${verb}`,
		headers: { "content-type": "application/json" },
		body: new TextEncoder().encode(body),
	};
}

function post<T>(body: T, verb = "execute") {
	return rawPost(JSON.stringify(body), verb);
}
describe("release actions", () => {
	it.each(
		roles.flatMap((role) =>
			verbs.map((verb) => ({
				role,
				verb,
				allow: allowed[role].some((item) => item === verb),
			})),
		),
	)("$role $verb permitted = $allow", async ({ role, verb, allow }) => {
		const h = host(role);
		const result = await h.service.dispatch(request(verb), h.ctx);
		if (verb === "propose" && allow) {
			expect(result.reason).toBe("INSUFFICIENT_EVIDENCE");
			expect(h.append).not.toHaveBeenCalled();
			expect(h.calls).toEqual([]);
			return;
		}
		expect(h.calls).toEqual(allow ? [routes[verb]] : []);
		expect(result.reason).toBe(
			!allow ? "DENIED" : verb === "inspect-source" ? "INSPECTED" : "ACCEPTED",
		);
		expect(result.evidenceRefs).toEqual(allow ? [evidenceDigest] : []);
		if (allow && verb !== "inspect-source") {
			expect(result.operationId).toMatch(/^sha256:[a-f0-9]{64}$/);
			expect(h.commands[0]).toMatchObject({
				operationId: result.operationId,
				subject: { generation: 6, targetId },
				request: request(verb),
			});
			expect(h.append).toHaveBeenCalledTimes(2);
		} else {
			expect(result.operationId).toBeUndefined();
			expect(h.append).not.toHaveBeenCalled();
		}
	});
	it("links execute and its approved retry to the same reviewed provider operation", async () => {
		const h = host("executor");
		const op = "deploy";
		const expected = releaseOperationId({
			plan: h.subject,
			targetId,
			stepId: h.subject.stepId,
			action: op,
		});
		const service = createReleaseActionService({
			...h.ports,
			current: async (action, ctx) => {
				const subject = await h.ports.current(action, ctx);
				return subject && { ...subject, operation: op };
			},
		});
		for (const verb of ["execute", "retry"] as const) {
			const value = await service.dispatch(
				{ ...write, verb, params: { planDigest }, idempotencyKey: verb },
				h.ctx,
			);
			expect(value).toMatchObject({
				reason: "ACCEPTED",
				operationId: expected,
			});
		}
	});
	it("claims once before work, returns the same receipt after restart and rejects a changed body", async () => {
		const h = host("executor");
		const req = request("execute");
		const results = await Promise.all(
			Array.from({ length: 50 }, () => h.service.dispatch(req, h.ctx)),
		);
		expect(results).toEqual(Array(50).fill(results[0]));
		expect(results[0]?.reason).toBe("ACCEPTED");
		expect(h.append.mock.calls[0]?.[1][0]).toMatchObject({
			type: "release.CommandClaimed",
			data: { operationId: results[0]?.operationId },
		});
		h.time.advance(5000);
		const restarted = createReleaseActionService(h.ports);
		expect(await restarted.dispatch(req, h.ctx)).toEqual(results[0]);
		const changed = {
			...write,
			verb: "execute" as const,
			params: { planDigest },
			reason: "changed",
		};
		expect((await restarted.dispatch(changed, h.ctx)).reason).toBe("CONFLICT");
		expect(h.calls).toEqual(["dispatch"]);
		expect(h.append).toHaveBeenCalledTimes(2);
	});
	it("never dispatches without durable ownership or retries unknown effects", async () => {
		const h = host("executor");
		h.append.mockRejectedValueOnce(new Error("secret provider failure"));
		expect((await h.service.dispatch(request("execute"), h.ctx)).reason).toBe(
			"UNAVAILABLE",
		);
		expect(h.calls).toEqual([]);
		const dispatch = vi
			.spyOn(h.ports.controller, "dispatch")
			.mockRejectedValue(new Error("secret provider failure"));
		const result = await h.service.dispatch(request("execute"), h.ctx);
		expect(result.reason).toBe("UNKNOWN_OUTCOME");
		expect(result.operationId).toBeTruthy();
		expect(JSON.stringify(result)).not.toContain("secret");
		expect(
			await createReleaseActionService(h.ports).dispatch(
				request("execute"),
				h.ctx,
			),
		).toEqual(result);
		expect(dispatch).toHaveBeenCalledTimes(1);
	});
	it("reconciles interrupted decisions after restart without duplicating the effect", async () => {
		const h = host("executor");
		h.ports.controller.dispatch = async () => {
			h.append.mockRejectedValueOnce(new Error("unavailable"));
			return { ok: true, value: [] };
		};
		const result = await h.service.dispatch(request("execute"), h.ctx);
		expect(result.reason).toBe("UNKNOWN_OUTCOME");
		expect(result.operationId).toBeTruthy();
		expect(
			await createReleaseActionService(h.ports).dispatch(
				request("execute"),
				h.ctx,
			),
		).toEqual(result);
		expect(h.append).toHaveBeenCalledTimes(2);
	});
	it("requires evidence when an agent delegates to a user", async () => {
		const h = host("proposal-agent");
		const ctx = context(h.time.now, {
			kind: "user",
			id: "author",
			delegatedBy: h.ctx.principal,
		});
		const result = await h.service.dispatch(request("propose"), ctx);
		expect(result.reason).toBe("INSUFFICIENT_EVIDENCE");
		expect(h.append).not.toHaveBeenCalled();
		expect(h.calls).toEqual([]);
	});
	it("rejects delegated self approval, an agent override and a foreign tenant", async () => {
		const h = host("approver");
		const delegated = context(h.time.now, {
			kind: "user",
			id: "approver",
			delegatedBy: { kind: "user", id: "maker" },
		});
		expect(
			(await h.service.dispatch(request("approve"), delegated)).reason,
		).toBe("SELF_APPROVAL");
		expect(
			(
				await h.service.dispatch(
					request("approve"),
					context(h.time.now, { kind: "agent", id: "agent" }),
				)
			).reason,
		).toBe("DENIED");
		expect(
			(
				await h.service.dispatch(request("approve"), {
					...h.ctx,
					tenant: "other",
				})
			).reason,
		).toBe("DENIED");
		expect(h.calls).toEqual([]);
	});
	it("checks authority again between proposal and execution and immediately before dispatch", async () => {
		const h = await proposalHost();
		const preview = await h.service.preview(h.draft, h.ctx);
		if (!preview.ok) throw Error(preview.reason);
		expect((await h.service.dispatch(preview.command, h.ctx)).reason).toBe(
			"ACCEPTED",
		);
		h.ports.role = async () => "reader";
		const execute = {
			...write,
			app: h.current.app,
			subjectId: h.current.subjectId,
			idempotencyKey: "key-2",
			verb: "execute" as const,
			params: { planDigest: h.current.planDigest },
		};
		const ctx = { ...context(h.ctx.now), tenant: h.ctx.tenant };
		expect((await h.service.dispatch(execute, ctx)).reason).toBe("DENIED");
		h.ports.role = async () => "executor";
		h.ports.authorize = async () => {
			h.ports.role = async () => undefined;
			return { allowed: true, reason: "AUTHORIZED" };
		};
		expect((await h.service.dispatch(execute, ctx)).reason).toBe("REVOKED");
		expect(h.calls).toEqual(["review"]);
	});
	it("rejects a changed generation between claim and dispatch", async () => {
		const h = host("executor");
		let generation = 7;
		h.ports.current = async () => ({ ...h.subject, generation: generation++ });
		expect((await h.service.dispatch(request("execute"), h.ctx)).reason).toBe(
			"STALE_PLAN",
		);
		expect(h.calls).toEqual([]);
	});
	it.each([
		[{ app: "other" }, "NOT_FOUND"],
		[{ tenant: "other" }, "NOT_FOUND"],
		[{ version: 4 }, "STALE_PLAN"],
		[{ expiresAt: T0 }, "STALE_PLAN"],
		[{ planDigest: digestOf("old") }, "STALE_PLAN"],
		[{ state: "ready", retrySafe: true }, "CONFLICT"],
		[{ state: "retryable", retrySafe: false }, "CONFLICT"],
		[{ state: "uncertain" }, "UNKNOWN_OUTCOME"],
	] as const)("guards retry for %j", async (patch, reason) => {
		const h = host("executor");
		h.ports.current = async () => ({ ...h.subject, ...patch });
		expect((await h.service.dispatch(request("retry"), h.ctx)).reason).toBe(
			reason,
		);
		expect(h.calls).toEqual([]);
	});
	it.each([
		{ status: "unknown" },
		{ status: "absent", evidenceDigest },
		{ status: "accepted", evidenceDigest: digestOf("other") },
	] as const)("requires matching provider evidence %j", async (evidence) => {
		const h = host("incident-operator");
		h.ports.providerEvidence = async (id) => {
			expect(id).toBe(subjectId);
			return evidence;
		};
		expect(
			(await h.service.dispatch(request("resolve-uncertain"), h.ctx)).reason,
		).toBe("INSUFFICIENT_EVIDENCE");
		expect(h.calls).toEqual([]);
	});
	it("closes the request and nested params and rejects spoofed identity, credentials and program overrides", async () => {
		const h = host("executor");
		const req = request("execute");
		for (const patch of [
			{ actor: "owner" },
			{ tenant: "other" },
			{ unknown: true },
			{ v: undefined },
			{ v: 2 },
			{ expectedVersion: undefined },
			{ expectedVersion: -1 },
			{ idempotencyKey: "" },
			{ idempotencyKey: " " },
			{ idempotencyKey: "x".repeat(129) },
			{ program: "build" },
			{ params: { planDigest, path: "../app" } },
			{ reason: "Bearer synthetic" },
			{ reason: "../app" },
			{ idempotencyKey: "token=synthetic" },
			{ subjectId: "../../entry" },
			{ params: { planDigest: "broken" } },
		])
			expect(
				(await h.handle(post({ ...req, ...patch }), signal))?.status,
				JSON.stringify(patch),
			).toBe(400);
		for (const body of [
			JSON.stringify(req).replace('"v":1', '"v":2,"v":1'),

			"{",
		]) {
			expect((await h.handle(rawPost(body), signal))?.status).toBe(400);
		}
		expect((await h.handle(post(req, "pause"), signal))?.status).toBe(400);
		expect(
			(await h.handle(post({ ...req, verb: "rebuild" }, "rebuild"), signal))
				?.status,
		).toBe(400);
		expect(h.calls).toEqual([]);
		expect(h.append).not.toHaveBeenCalled();
	});
	it("requires a scoped durable operation and rejects substituted response text or decision", async () => {
		const h = host("executor");
		const receipt = await h.service.dispatch(request("execute"), h.ctx);
		expect(parseReleaseActionResponse(receipt)).toEqual(receipt);
		expect(
			parseReleaseActionResponse({ ...receipt, decision: "denied" }),
		).toBeUndefined();
		expect(
			parseReleaseActionResponse({
				...receipt,
				remediation: "Bearer synthetic",
			}),
		).toBeUndefined();
		const missing = { ...receipt };
		delete missing.operationId;
		expect(parseReleaseActionResponse(missing)).toBeUndefined();
		const endpoint = createReleaseActionEndpoint(
			{ dispatch: async () => ({ ...receipt, subjectId: digestOf("other") }) },
			h.time.now,
		);
		expect(
			(await endpoint.invoke("execute", post(request("execute")).body, h.ctx))
				.status,
		).toBe(503);
	});
	it("binds the endpoint to one strict OpenAPI operation and rejects invalid transport before service", async () => {
		const h = host("executor");
		const dispatch = vi.spyOn(h.service, "dispatch");
		const endpoint = createReleaseActionEndpoint(h.service, h.time.now);
		const req = post(request("execute"));
		expect(endpoint.openapi()).toMatchObject({
			paths: {
				"/v1/cd/actions/{verb}": {
					post: {
						parameters: [{ in: "path", name: "verb", schema: { enum: verbs } }],
						responses: Object.fromEntries(
							[
								200, 202, 400, 401, 403, 404, 405, 409, 413, 415, 422, 429, 503,
							].map((code) => [String(code), expect.anything()]),
						),
					},
				},
			},
		});
		expect(
			(await endpoint.invoke("execute", new Uint8Array(65537), h.ctx)).status,
		).toBe(413);
		expect(
			(
				await endpoint.invoke("execute", req.body, {
					...h.ctx,
					signal: AbortSignal.abort(),
				})
			).status,
		).toBe(503);
		expect(
			(
				await endpoint.invoke(
					"execute",
					post({ ...request("execute"), reason: "Bearer synthetic" }).body,
					h.ctx,
				)
			).status,
		).toBe(400);
		expect((await h.handle({ ...req, headers: {} }, signal))?.status).toBe(415);
		expect(endpoint.error("METHOD_NOT_ALLOWED")).toMatchObject({
			status: 405,
			headers: { allow: "POST" },
		});
		expect(endpoint.error("THROTTLED").status).toBe(429);
		expect(dispatch).not.toHaveBeenCalled();
	});
	it("mounts authenticated POST separately and sanitizes all documented reasons", async () => {
		const h = host("executor");
		const req = post(request("execute"));
		expect(await h.handle({ ...req, method: "GET" }, signal)).toBeUndefined();
		expect(
			await h.handle({ ...req, path: "/v1/cd/feed" }, signal),
		).toBeUndefined();
		expect(
			(
				await createReleaseActionHandler(h.service, async () => undefined)(
					req,
					signal,
				)
			)?.status,
		).toBe(401);
		expect(
			(
				await h.handle(
					post(request("inspect-source"), "inspect-source"),
					signal,
				)
			)?.status,
		).toBe(200);
		expect((await h.handle(req, signal))?.status).toBe(202);
		expect(
			(await h.handle(post(request("approve"), "approve"), signal))?.status,
		).toBe(403);
		for (const [status, remedy] of Object.values(RELEASE_ACTION_REASONS)) {
			expect([
				200, 202, 400, 401, 403, 404, 405, 409, 413, 415, 422, 429, 503,
			]).toContain(status);
			expect(remedy.length).toBeGreaterThan(15);
			expect(remedy).not.toMatch(/Bearer|token=|password|https?:/i);
		}
	});
});

describe("reviewed release submission", () => {
	async function queued(verb: "execute" | "recover" = "execute") {
		const h = host(verb === "execute" ? "executor" : "incident-operator");
		const { store, api, accessState, ctx, prepare, clock } = releaseWorld();
		const { id, plan, targetId: target } = await prepare();
		const { tenant, app } = plan;
		const issuer = { ...ctx, principal: h.ctx.principal };
		const subject = {
			...h.subject,
			tenant,
			app,
			subjectId: id,
			planDigest: plan.planDigest,
			generation: plan.generation,
			targetId: target,
			operation: "deploy",
			expiresAt: plan.expiresAt,
		};
		const input = {
			...write,
			verb,
			app,
			subjectId: id,
			params: { planDigest: plan.planDigest },
		};
		const admit = vi.fn(async (command: ReleaseActionIntent) => {
			const claim = await createPlanGeneration(store, tenant, app).claim(
				plan,
				issuer,
			);
			expect(claim.accepted).toBe(true);
			return {
				ok: true as const,
				value: [plan.planDigest, command.operationId, evidenceDigest],
			};
		});
		const ports: ReleaseActionPorts = {
			...h.ports,
			tenant,
			journal: store,
			current: async () => subject,
			controller: { ...h.ports.controller, admit },
		};
		function controller(holderId = "worker", valid = true) {
			return createReleaseContinuation({
				tenant,
				app,
				store,
				ports,
				holderId,
				restore: async (identity) =>
					valid && identity === targetId ? issuer.principal : undefined,
			});
		}
		const submit = () =>
			createReleaseActionService({
				...ports,
				controller: {
					dispatch: (command, c) => controller().submit(command, c, targetId),
				},
			});
		const read = async (id: string | undefined) =>
			json(await api.handle(get(`/v1/cd/operations/${id}`), signal));
		return {
			h,
			ports,
			controller,
			submit,
			issuer,
			input,
			ctx,
			store,
			subject,
			clock,
			read,
			accessState,
			admit,
		};
	}
	it.each(["execute", "recover"] as const)(
		"commits %s before any effect and accepts one worker after restart",
		async (verb) => {
			const q = await queued(verb);
			const {
				submit,
				input,
				issuer,
				controller,
				ctx,
				h,
				store,
				read,
				accessState,
			} = q;
			const receipt = await submit().dispatch(input, issuer);
			expect(receipt.reason).toBe("ACCEPTED");
			expect(receipt.operationId).toBe(receipt.evidenceRefs[1]);
			expect(await submit().dispatch(input, issuer)).toEqual(receipt);
			expect(
				(await submit().dispatch({ ...input, idempotencyKey: "other" }, issuer))
					.reason,
			).toBe("CONFLICT");
			expect(q.admit).toHaveBeenCalledTimes(1);
			expect(h.calls).toEqual([]);
			const schedule = store.log.find(
				(entry) => entry.event.type === "release.ObservationScheduled",
			);
			expect(JSON.stringify(schedule?.event.data)).not.toMatch(
				/Review release|key-1/,
			);
			const pending = await read(receipt.operationId);
			expect(pending.value).toMatchObject({
				state: "running",
				stateVersion: 1,
				action: "deploy",
				operationId: receipt.operationId,
				planId: input.params.planDigest,
				desired: [
					{ rolloutStatus: "PENDING", operationId: receipt.operationId },
				],
				reasons: [],
			});
			expect(pending.value.observed).toBeUndefined();
			expect(pending.value.evidenceDigest).toBeUndefined();
			accessState.apps = ["elsewhere"];
			expect((await read(receipt.operationId)).ok).toBe(false);
			await Promise.all([controller("a").tick(ctx), controller("b").tick(ctx)]);
			await controller().tick(ctx);
			expect(h.calls).toEqual(["dispatch"]);
			expect(h.commands[0]).toMatchObject({
				operationId: receipt.operationId,
				request: { verb },
			});
			expect(await submit().dispatch(input, issuer)).toEqual(receipt);
		},
	);
	it("does not dispatch a journaled proposal without its committed acceptance", async () => {
		const q = await queued();
		q.store.beforeAppend = async (_, events) => {
			if (events[0]?.type !== "release.CommandDecided") return;
			await q.controller().tick(q.ctx);
			throw new Error("decision store unavailable");
		};
		const receipt = await q.submit().dispatch(q.input, q.issuer);
		expect(receipt.reason).toBe("UNKNOWN_OUTCOME");
		await q.controller().tick(q.ctx);
		expect(q.h.calls).toEqual([]);
		expect((await q.read(receipt.operationId)).ok).toBe(false);
	});
	it("refuses work before scheduling if the controller cannot admit the plan", async () => {
		const q = await queued();
		q.ports.controller = { dispatch: q.ports.controller.dispatch };
		const receipt = await q.submit().dispatch(q.input, q.issuer);
		expect(receipt.reason).toBe("UNAVAILABLE");
		expect(
			q.store.log.some(
				(row) => row.event.type === "release.ObservationScheduled",
			),
		).toBe(false);
		expect(q.h.calls).toEqual([]);
	});
	it("requires a new authorized submission to continue a revoked operation", async () => {
		const q = await queued();
		const first = await q.submit().dispatch(q.input, q.issuer);
		await q.controller("worker", false).tick(q.ctx);
		expect(await q.submit().dispatch(q.input, q.issuer)).toEqual(first);
		await q.controller().tick(q.ctx);
		expect(q.h.calls).toEqual([]);
		q.ports.controller.admit = async ({ subject, operationId }) => ({
			ok: true,
			value: [subject.planDigest, operationId, evidenceDigest],
		});
		const renewed = await q
			.submit()
			.dispatch({ ...q.input, idempotencyKey: "renewed" }, q.issuer);
		expect(renewed.operationId).toBe(first.operationId);
		expect((await q.read(first.operationId)).value).toMatchObject({
			state: "running",
			stateVersion: 3,
			reasons: [],
		});
		await q.controller().tick(q.ctx);
		expect(q.h.calls).toEqual(["dispatch"]);
	});
	it.each(["revoked", "drift", "reload", "budget", "unknown", "crash"])(
		"projects terminal %s and never resends the write",
		async (mode) => {
			const q = await queued();
			const { controller, ctx, submit, store, read, h } = q;
			const receipt = await submit().dispatch(q.input, q.issuer);
			if (mode === "drift") q.subject.generation++;
			if (mode === "reload")
				q.ports.current = async () => {
					throw Error("private plan");
				};
			if (mode === "budget")
				q.ports.authorize = async () => ({ allowed: false, reason: "REVOKED" });
			if (mode === "unknown")
				q.ports.controller.dispatch = async () => {
					h.calls.push("dispatch");
					throw Error("private provider error");
				};
			if (mode === "crash")
				store.beforeAppend = (_, events) => {
					if (events[0]?.type === "release.ObservationStopped")
						throw Error("lost write result");
				};
			const work = controller("first", mode !== "revoked").tick(ctx);
			if (mode === "crash")
				await expect(work).rejects.toThrow("lost write result");
			else await work;
			store.beforeAppend = undefined;
			await controller().tick(ctx);
			q.clock.advance(120001);
			await controller().tick(ctx);
			await controller().tick(ctx);
			const uncertain = mode === "unknown" || mode === "crash";
			expect(h.calls).toEqual(uncertain ? ["dispatch"] : []);
			const view = await read(receipt.operationId);
			expect(view.value).toMatchObject({
				state: uncertain ? "uncertain" : "cancelled",
				stateVersion: 2,
				reasons: [
					uncertain
						? "UNKNOWN_OUTCOME"
						: mode === "drift" || mode === "reload"
							? "STALE_PLAN"
							: "REVOKED",
				],
			});
			expect(JSON.stringify(view)).not.toContain("private provider error");
		},
	);
});

describe("reviewed release continuation", () => {
	const driver = (h: ReturnType<typeof host>, valid = true) =>
		createReleaseContinuation({
			tenant: TENANT,
			app,
			store: h.journal,
			ports: h.ports,
			holderId: "test",
			restore: async (authority) =>
				valid && authority === targetId ? h.ctx.principal : undefined,
		});
	async function issued() {
		const h = host("executor");
		const accepted = await h.service.dispatch(request("execute"), h.ctx);
		expect(accepted.reason).toBe("ACCEPTED");
		const command = h.commands[0];
		if (!command) throw new Error("No accepted plan");
		await driver(h).record(command, h.ctx, targetId, true);
		return { h, command };
	}
	it("resumes the exact accepted operation after restart and stops on convergence", async () => {
		const { h, command } = await issued();
		const { dispatch } = h.ports.controller;
		const advance = vi
			.spyOn(h.ports.controller, "dispatch")
			.mockImplementationOnce(async (c, ctx) => ({
				...(await dispatch(c, ctx)),
				pending: true,
			}));
		await driver(h).tick(h.ctx);
		await driver(h).tick(h.ctx);
		await driver(h).tick(h.ctx);
		expect(advance.mock.calls.map(([c]) => c.operationId)).toEqual([
			command.operationId,
			command.operationId,
		]);
	});
	it("never resumes revoked, expired or superseded work", async () => {
		for (const reason of ["revoke", "drift", "pause", "expire", "unknown"]) {
			const { h, command } = await issued();
			if (reason === "drift")
				h.ports.current = async () => ({
					...command.subject,
					targetId: evidenceDigest,
				});
			if (reason === "pause")
				h.ports.current = async () => ({ ...command.subject, state: "paused" });
			if (reason === "expire")
				h.ports.current = async () => ({ ...command.subject, expiresAt: T0 });
			if (reason === "unknown")
				await driver(h).record(
					{ ...command, requestDigest: targetId },
					h.ctx,
					targetId,
					true,
				);
			await driver(h, reason !== "revoke").tick(h.ctx);
			await driver(h).tick(h.ctx);
			expect(h.commands, reason).toHaveLength(1);
		}
	});
});

it("previews a redacted, credential-free command and rechecks its exact inputs before review", async () => {
	const h = await proposalHost();
	const preview = await h.service.preview(h.draft, h.ctx);
	if (!preview.ok) throw Error(preview.reason);
	expect(preview.context).toMatchObject({
		planDigest: h.current.planDigest,
		targetId: h.current.targetId,
		generation: 0,
		recovery: "restore",
		operation: "deploy",
		pendingApprovals: 1,
		promotions: h.snapshot.promotions,
		verification: h.snapshot.current.assignments[0]?.evidenceDigests,
	});
	expect(JSON.stringify(preview)).not.toMatch(
		/private-version|team-a|private-operator|secretVersion|account|resourceId/,
	);
	expect(h.append).not.toHaveBeenCalled();
	expect(h.calls).toEqual([]);
	expect((await h.service.dispatch(h.draft, h.ctx)).reason).toBe("STALE_PLAN");
	h.snapshot.observed.revision = "changed";
	expect((await h.service.dispatch(preview.command, h.ctx)).reason).toBe(
		"STALE_PLAN",
	);
	h.snapshot.observed.revision = "3.0.0";
	h.snapshot.pendingApprovals = 2;
	expect((await h.service.dispatch(preview.command, h.ctx)).reason).toBe(
		"STALE_PLAN",
	);
	h.snapshot.pendingApprovals = 1;
	h.ports.authorize = async () => {
		h.evidence.trusted = false;
		return { allowed: true, reason: "AUTHORIZED" };
	};
	expect((await h.service.dispatch(preview.command, h.ctx)).reason).toBe(
		"UNTRUSTED_PUBLISHER",
	);
	expect(h.calls).toEqual([]);
});

it("denies wrong scopes, builds, invalid evidence and drift without reading target credentials", async () => {
	const h = await proposalHost();
	const preview = () => h.service.preview(h.draft, h.ctx);
	expect(
		await h.service.preview(h.draft, { ...h.ctx, tenant: "other" }),
	).toEqual({ ok: false, reason: "DENIED" });
	expect(await h.service.preview(request("execute"), h.ctx)).toEqual({
		ok: false,
		reason: "INVALID_REQUEST",
	});
	h.evidence.buildRequired = true;
	expect(await preview()).toEqual({ ok: false, reason: "BUILD_REQUIRED" });
	h.evidence.buildRequired = false;
	h.evidence.compatible = false;
	expect(await preview()).toEqual({ ok: false, reason: "INCOMPATIBLE" });
	h.evidence.compatible = true;
	h.snapshot.observed.targetId = digestOf("other");
	expect(await preview()).toEqual({ ok: false, reason: "WRONG_TARGET" });
	h.snapshot.observed.targetId = h.current.targetId;
	h.current.generation++;
	expect(await preview()).toEqual({ ok: false, reason: "STALE_PLAN" });
	h.current.generation--;
	h.current.planDigest = digestOf("changed policy");
	expect(await preview()).toEqual({ ok: false, reason: "STALE_PLAN" });
	expect(h.append).not.toHaveBeenCalled();
	expect(h.calls).toEqual([]);
});

it("requires a recoverable target and current visibility before exposing any proposal context", async () => {
	const h = await proposalHost("unavailable");
	expect(await h.service.preview(h.draft, h.ctx)).toEqual({
		ok: false,
		reason: "RECOVERY_UNAVAILABLE",
	});
	const reads = h.ports.proposals;
	if (!reads) throw Error("Missing fixture reads");
	const snapshot = vi.spyOn(reads, "snapshot");
	reads.mayRead = async () => false;
	expect(await h.service.preview(h.draft, h.ctx)).toEqual({
		ok: false,
		reason: "DENIED",
	});
	expect(snapshot).not.toHaveBeenCalled();
	expect(h.append).not.toHaveBeenCalled();
});

it("submits only the projected command through the existing HTTP review operation and replays it once", async () => {
	const h = await proposalHost();
	const handle = createReleaseActionHandler(
		h.service,
		async () => h.ctx,
		h.ctx.now,
	);
	const preview = await h.service.preview(h.draft, h.ctx);
	if (!preview.ok) throw Error(preview.reason);
	expect((await handle(post(h.draft, "propose"), signal))?.status).toBe(409);
	const accepted = await handle(post(preview.command, "propose"), signal);
	expect(accepted?.status).toBe(202);
	expect((await h.service.dispatch(preview.command, h.ctx)).reason).toBe(
		"ACCEPTED",
	);
	expect(h.calls).toEqual(["review"]);
	expect(h.commands[0]?.request).toEqual(preview.command);
	expect(h.append).toHaveBeenCalledTimes(2);
});
