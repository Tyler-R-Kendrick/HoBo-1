import {
	RELEASE_ACTION_REASONS,
	SERVICE_FAILURES,
} from "@hobo/cd-core/service";
import { describe, expect, it, vi } from "vitest";
import {
	type ReleaseCommand,
	type ReleaseOperatorOptions,
	releaseOperator,
} from "../src/index.js";

const app = "shop";
const releaseId =
	"sha256:6d820a3a0fc4a9594d347a627465c867e8eb4cc2a5c5b7529852fc1d5dc45357";
const planId =
	"sha256:ca0aab4580b5b4783988099e49c8ad4cac01c70966056ae77bb500da4d7909d4";
const operationId =
	"sha256:5932f7005109b73d9fb77cccbc22b8f2380674fd75436a82afa82b183d87d9e3";
const item = { app, releaseId, version: "3.1.0" };
const release = {
	v: 1,
	...item,
	identity: { members: [{ key: "web", type: "static" }] },
	assurance: "identical-bytes",
};
const plan = {
	v: 1,
	...item,
	planId,
	generation: 0,
	desired: [
		{
			stepId: "publish",
			unit: "assignments",
			percent: 100,
			dependencyIds: ["approve"],
		},
	],
};
const op = {
	v: 1,
	...item,
	planId,
	operationId,
	state: "accepted",
	stateVersion: 2,
	observed: { currentVersion: "3.1.0", previousVersion: "3.0.0" },
};
const planDigest = `sha256:${"a".repeat(64)}`;
const subjectId = `sha256:${"b".repeat(64)}`;
const targetId = `sha256:${"c".repeat(64)}`;
const evidenceDigest = `sha256:${"d".repeat(64)}`;
const common = {
	v: 1,
	app,
	subjectId,
	expectedVersion: 3,
	reason: "Review release 1",
} as const;
const execute = {
	...common,
	verb: "execute",
	idempotencyKey: "for-execute",
	params: { planDigest },
} as const;
const inspection = {
	v: 1,
	app,
	verb: "inspect-source",
	subjectId: "registry",
	params: { subscription: "stable" },
} as const;
const operationIds = {
	adopt:
		"sha256:0ff760e672e0eb6abd803cf260d215ef3cb4ccfe5e6bdd8e97e685bb6adb3d64",
	propose:
		"sha256:46d711600e764274dab55be174bb36ef38bec87811d7cc98b07e86e5a640d2dc",
	approve:
		"sha256:f0fdf25967c3a592a15085e04be3901ded161c4307ef52c99a9865de011b6537",
	reject:
		"sha256:116f3c4b5c1bd799b80c234c618ad78a25ce216f65ac50097cb5e18d0a746b4d",
	execute:
		"sha256:127ca391208c793b2ed4ac5a909cd2ef973e0da405146c4870b0a4cf1adc0f97",
	pause:
		"sha256:3bc89f8046a485c03f24035e8a3d62235d517ee42975238c95b3bb7580222d08",
	resume:
		"sha256:c4f24009791ea763fb3cad57c8af58e6c59d02d82d54a8e53740ffa3958ea6dd",
	retry:
		"sha256:ded75ed36ec35648237067cfc9c4091301dd2a159834e535a66ea2b27235eaab",
	recover:
		"sha256:34681cbf4e26fb7d1285d6a159c2e40e06fdafcc667da3cfa0e4397def00d712",
	"resolve-uncertain":
		"sha256:a0ce2f7291bc1700fc4f2e09efd74023a31bb8536b35e7a9c3bc8425e4e69304",
} as const;
const verbs = [
	"approve",
	"reject",
	"execute",
	"pause",
	"resume",
	"retry",
	"recover",
] as const;
const actions: ReleaseCommand[] = [
	inspection,
	{
		...common,
		verb: "adopt",
		subjectId: "registry",
		idempotencyKey: "for-adopt",
		params: { candidateId: subjectId },
	},
	{
		...common,
		verb: "propose",
		idempotencyKey: "for-propose",
		params: { targetId },
	},
	...verbs.map((verb) => ({
		...common,
		verb,
		idempotencyKey: `for-${verb}`,
		params: { planDigest },
	})),
	{
		...common,
		verb: "resolve-uncertain",
		idempotencyKey: "for-resolve-uncertain",
		params: { planDigest, evidenceDigest, outcome: "accepted" },
	},
];

function fixture(
	transport: ReleaseOperatorOptions["transport"],
	override: Partial<ReleaseOperatorOptions> = {},
) {
	return releaseOperator({
		app,
		signal: new AbortController().signal,
		deadlineMs: Date.now() + 5000,
		transport,
		...override,
	});
}
function decision(reason: keyof typeof RELEASE_ACTION_REASONS) {
	const kind =
		reason === "ACCEPTED"
			? "accepted"
			: reason === "INSPECTED"
				? "inspected"
				: reason === "UNKNOWN_OUTCOME"
					? "uncertain"
					: "denied";
	return {
		v: 1,
		decision: kind,
		observedAt: 1234,
		reason,
		remediation: RELEASE_ACTION_REASONS[reason][1],
		evidenceRefs: [evidenceDigest],
	};
}

describe("scoped release client", () => {
	it.each(actions)(
		"sends the $verb contract and preserves the receipt",
		async (request) => {
			const body = {
				...decision(
					request.verb === "inspect-source" ? "INSPECTED" : "ACCEPTED",
				),
				app,
				subjectId: request.subjectId,
				...(request.verb === "inspect-source"
					? undefined
					: { operationId: operationIds[request.verb] }),
			};
			const transport = vi.fn(async () =>
				Response.json(body, {
					status: request.verb === "inspect-source" ? 200 : 202,
				}),
			);
			const result = await fixture(transport).action(request);
			expect(result).toMatchObject({
				ok: true,
				decision: body.decision,
				response: body,
				request,
			});
			expect(transport).toHaveBeenCalledExactlyOnceWith(
				`/v1/cd/actions/${request.verb}`,
				expect.objectContaining({
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(request),
					redirect: "error",
					signal: expect.any(AbortSignal),
				}),
			);
		},
	);
	it("follows a scoped cursor, retries a throttled read once and reads the pinned release, plan and operation", async () => {
		const nextCursor = `42.${releaseId}.xyz`;
		const responses = [
			Response.json({}, { status: 429, headers: { "retry-after": "0" } }),
			...[
				{ v: 1, items: [item], nextCursor },
				{ v: 1, items: [] },
				release,
				plan,
				op,
			].map((value) => Response.json({ ok: true, value })),
		];
		const paths: string[] = [];
		const client = fixture(async (path, init) => {
			expect(init.method).toBe("GET");
			paths.push(path);
			const next = responses.shift();
			if (!next) throw new Error("Unexpected read");
			return next;
		});
		const page = await client.list({ limit: 1 });
		expect(page).toMatchObject({
			ok: true,
			value: { v: 1, items: [item], nextCursor },
		});
		if (!page.ok) throw new Error("No first page");
		expect(
			await client.list({ limit: 1, cursor: page.value.nextCursor }),
		).toMatchObject({ ok: true, value: { items: [] } });
		expect(await client.release(releaseId)).toMatchObject({
			ok: true,
			value: release,
		});
		expect(await client.plan(planId)).toMatchObject({ ok: true, value: plan });
		expect(await client.operation(operationId)).toMatchObject({
			ok: true,
			value: op,
		});
		const first = "/v1/cd/releases?app=shop&limit=1";
		expect(paths).toEqual([
			first,
			first,
			`${first}&cursor=${encodeURIComponent(nextCursor)}`,
			`/v1/cd/releases/${releaseId}`,
			`/v1/cd/plans/${planId}`,
			`/v1/cd/operations/${operationId}`,
		]);
	});
	it.each([
		"CONFLICT",
		"STALE_PLAN",
		"UNTRUSTED_PUBLISHER",
		"UNKNOWN_OUTCOME",
		"THROTTLED",
	] as const)(
		"preserves %s and the original request without replay",
		async (reason) => {
			const body = {
				...decision(reason),
				...(reason === "UNKNOWN_OUTCOME"
					? { operationId, app, subjectId }
					: undefined),
			};
			const status = RELEASE_ACTION_REASONS[reason][0];
			const transport = vi.fn(async () =>
				Response.json(body, { status, headers: { "retry-after": "44" } }),
			);
			expect(await fixture(transport).action(execute)).toMatchObject({
				ok: false,
				reason,
				status,
				retryAfterMs: 44000,
				request: execute,
				response: body,
			});
			expect(transport).toHaveBeenCalledTimes(1);
		},
	);
	it("rejects actor, tenant, verb, version, and parameter overrides before transport", async () => {
		const transport = vi.fn(async () => Response.json({}));
		const client = fixture(transport);
		for (const fields of [
			{ actor: "other" },
			{ tenant: "south" },
			{ app: "foreign" },
			{ v: 2 },
			{ verb: "build" },
			{ verb: "adopt" },
			{ params: { planDigest, token: "fake" } },
			{ params: { targetId } },
		]) {
			const malformed = structuredClone(execute);
			Object.assign(malformed, fields);
			expect(await client.action(malformed)).toMatchObject({
				ok: false,
				reason: "INVALID_REQUEST",
			});
		}
		expect(await client.list({ limit: 201 })).toMatchObject({
			ok: false,
			reason: "INVALID_REQUEST",
		});
		expect(await client.operation("../other")).toMatchObject({
			ok: false,
			reason: "INVALID_REQUEST",
		});
		expect(transport).not.toHaveBeenCalled();
	});
	it("refuses malformed, mismatched and overprivileged responses", async () => {
		for (const patch of [
			{ v: 2 },
			{ operationId: "wrong" },
			{ actor: "user" },
			{ app: "other" },
			{ subjectId: planId },
			{ remediation: "untrusted" },
			{ decision: "denied" },
		]) {
			const response = {
				...decision("ACCEPTED"),
				app,
				subjectId,
				operationId,
				...patch,
			};
			expect(
				await fixture(async () =>
					Response.json(response, { status: 202 }),
				).action(execute),
			).toMatchObject({
				ok: false,
				decision: "uncertain",
				cause: "INVALID_RESPONSE",
			});
		}
		for (const patch of [
			{ v: 2 },
			{ releaseId: planId },
			{ actor: "other" },
			{ app: "other" },
			{ identity: {} },
			{ assurance: "arbitrary" },
			{ bindings: [{}] },
		]) {
			const client = fixture(async () =>
				Response.json({ ok: true, value: { ...release, ...patch } }),
			);
			expect(await client.release(releaseId)).toMatchObject({
				ok: false,
				reason: "INVALID_RESPONSE",
			});
		}
	});
	it("reads redacted Yard events and refuses foreign, malformed or private evidence", async () => {
		const row = {
			at: "2026-10-07T17:29:00Z",
			releaseId,
			planId,
			stepId: "publish",
			targetId,
			memberKey: "web",
			station: "team",
			junction: "express",
			camp: "east/shop",
			yard: "east",
			freightId: evidenceDigest,
			position: "10",
			type: "data.held",
			authority: "source",
		};
		const read = <T>(trails: T[]) =>
			fixture(async () =>
				Response.json({ ok: true, value: { ...plan, trails } }),
			).plan(planId);
		expect(await read([row])).toMatchObject({
			ok: true,
			value: { trails: [row] },
		});
		expect(await read([row, row])).toMatchObject({
			ok: false,
			reason: "INVALID_RESPONSE",
		});
		for (const patch of [
			{ releaseId: targetId },
			{ planId: targetId },
			{ type: "other" },
			{ yard: "https://secret.example" },
			{ provider: "ghp_" + "a".repeat(36) },
			{ privateMessage: "do not leak" },
			{ generation: -1 },
		]) {
			expect(await read([{ ...row, ...patch }])).toMatchObject({
				ok: false,
				reason: "INVALID_RESPONSE",
			});
		}
	});
	it("accepts scoped rollout progress and rejects unknown status, missing evidence links and private fields", async () => {
		const assignment = {
			...plan.desired[0],
			targetId,
			operationId,
			rolloutStatus: "READY",
		};
		type Probe = {
			targetId: string | undefined;
			operationId: string | undefined;
			rolloutStatus: string;
		};
		const read = (step: Probe) =>
			fixture(async () =>
				Response.json({ ok: true, value: { ...plan, desired: [step] } }),
			).plan(planId);
		expect(await read(assignment)).toMatchObject({
			ok: true,
			value: { desired: [assignment] },
		});
		expect(
			await read({
				...assignment,
				operationId: undefined,
				rolloutStatus: "POLICY",
			}),
		).toMatchObject({ ok: true });
		for (const patch of [
			{ rolloutStatus: "private-code" },
			{ operationId: "other" },
			{ operationId: undefined },
			{ targetId: undefined },
			{ credentials: "private" },
		]) {
			expect(await read({ ...assignment, ...patch })).toMatchObject({
				ok: false,
				reason: "INVALID_RESPONSE",
			});
		}
	});
	it("retains required trust distinctions and unknown operation state", async () => {
		const transport = async () =>
			Response.json({
				ok: true,
				value: { ...release, assurance: "provider-revision" },
			});
		expect(
			await fixture(transport, { minimumAssurance: "identical-bytes" }).release(
				releaseId,
			),
		).toMatchObject({ ok: false, reason: "INSUFFICIENT_EVIDENCE" });
		expect(await fixture(transport).release(releaseId)).toMatchObject({
			ok: true,
			value: { assurance: "provider-revision" },
		});
		const value = {
			...op,
			state: "uncertain",
			reasons: ["UNKNOWN_OUTCOME"],
			nextActions: ["resolve-uncertain"],
		};
		expect(
			await fixture(async () => Response.json({ ok: true, value })).operation(
				operationId,
			),
		).toMatchObject({ ok: true, value });
	});
	it("preserves trusted read remediation and does not expose transport details", async () => {
		const code = "not-found";
		const remediation = SERVICE_FAILURES[code].remediation;
		const response = Response.json(
			{
				ok: false,
				reasons: [{ code, message: "invisible", remediation, subject: "id" }],
			},
			{ status: 404, headers: { "x-session": "do-not-return" } },
		);
		expect(await fixture(async () => response).release(releaseId)).toEqual({
			ok: false,
			status: 404,
			reason: code,
			remediation,
		});
		const broken = fixture(async () => {
			throw new Error("do-not-return");
		});
		expect(await broken.list()).toEqual({
			ok: false,
			status: 0,
			reason: "TRANSPORT_ERROR",
		});
	});
	it("aborts even when an injected reader ignores cancellation", async () => {
		const controller = new AbortController();
		const client = fixture(async () => new Promise<Response>(() => {}), {
			signal: controller.signal,
		});
		const result = client.list();
		controller.abort();
		expect(await result).toMatchObject({ ok: false, reason: "ABORTED" });
	});
	it("retains the immutable replay key and plan after an ambiguous timeout", async () => {
		vi.useFakeTimers();
		try {
			const transport = vi.fn(async () => new Promise<Response>(() => {}));
			const original = structuredClone(execute);
			const pending = fixture(transport).action(original);
			Object.assign(original, {
				expectedVersion: 99,
				idempotencyKey: "other",
				params: { planDigest: releaseId },
			});
			await vi.advanceTimersByTimeAsync(5000);
			const timeout = await pending;
			expect(timeout).toMatchObject({
				ok: false,
				reason: "UNKNOWN_OUTCOME",
				cause: "DEADLINE_EXCEEDED",
				request: execute,
			});
			expect(transport).toHaveBeenCalledTimes(1);
			if (!("request" in timeout)) throw new Error("No replay state");
			expect(Object.isFrozen(timeout.request.params)).toBe(true);
			const replay = vi.fn(async () =>
				Response.json(
					{ ...decision("ACCEPTED"), app, subjectId, operationId },
					{ status: 202 },
				),
			);
			expect(await fixture(replay).action(timeout.request)).toMatchObject({
				ok: true,
				response: { operationId },
			});
			expect(replay).toHaveBeenCalledExactlyOnceWith(
				"/v1/cd/actions/execute",
				expect.objectContaining({ body: JSON.stringify(execute) }),
			);
		} finally {
			vi.useRealTimers();
		}
	});
});
