import { createHash, createSecretKey, randomBytes } from "node:crypto";
import { create, toJson } from "@bufbuild/protobuf";
import {
	CD_EVENTS,
	CD_STREAMS,
	type Digest,
	ReleaseRecordedRecordSchema,
	ReleaseRecordSchema,
} from "@hobo/cd-core";
import { releaseId } from "@hobo/cd-core/freight";
import {
	createPlanGeneration,
	inspectReleasePlan,
	type ReleasePlanInput,
} from "@hobo/cd-core/promotion";
import { releaseOperationId } from "@hobo/cd-core/reconcile";
import type {
	ReleaseActionIntent,
	ReleaseActionRequest,
	ReleaseActionRole,
	ReleaseActionVerb,
	ReleaseProposalReads,
} from "@hobo/cd-core/service";
import { parseReleaseActionResponse } from "@hobo/cd-core/service";
import type { PrincipalRef } from "@hobo/core";
import type { CdActionMount } from "@hobo/ui-control-api";
import { composeCdHost } from "../../src/cd-host.js";
import type { CdRuntime } from "../../src/cd-runtime.js";

const hash = (value: string): Digest =>
	`sha256:${createHash("sha256").update(value).digest("hex")}`;
export const app = "shop";
export const proof = hash("published");
export const revision = hash("web");
export const proposer = { kind: "user", id: "author" } as const;
export const approver = { kind: "user", id: "reviewer" } as const;
export const agent = {
	kind: "agent",
	id: "assistant",
	delegatedBy: proposer,
} as const;
export const csrf = "fixture-operation-only";
const version = "3.1.0";
function role(verb: ReleaseActionVerb): ReleaseActionRole {
	switch (verb) {
		case "inspect-source":
		case "adopt":
		case "propose":
			return "proposal-agent";
		case "approve":
		case "reject":
			return "approver";
		case "recover":
		case "resolve-uncertain":
			return "incident-operator";
		default:
			return "executor";
	}
}
export function argv(request: ReleaseActionRequest) {
	const params = Object.entries(request.params).flatMap(([k, v]) => [
		`--${k.replace(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`)}`,
		v,
	]);
	return [
		request.verb,
		"--app",
		app,
		"--subject",
		request.subjectId,
		...params,
		...("idempotencyKey" in request
			? [
					"--idempotency-key",
					request.idempotencyKey,
					"--expected-version",
					String(request.expectedVersion),
					"--reviewed",
					"--reason",
					request.reason,
				]
			: []),
		"--json",
	];
}
export function proposalPlan(
	tenant: string,
	now: number,
	expiresAt: number,
	app: string,
) {
	const ctx = { tenant, principal: proposer, now: () => now };
	const release = create(ReleaseRecordSchema, {
		v: 1,
		app,
		version,
		members: [
			{
				type: "static",
				key: "web",
				os: "portable",
				arch: "universal",
				entry: "index.html",
				subject: { case: "content", value: revision },
			},
		],
	});
	const id = releaseId(release);
	const target = {
		app,
		campId: "prod",
		account: "team-a",
		project: "shop",
		provider: "host",
		environment: "production",
		resourceId: "main",
	};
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
	const current: ReleasePlanInput = {
		release,
		generation: 0,
		expiresAt,
		currency: "USD",
		ceilingMinor: 500,
		stepOrder: ["publish"],
		assignments: [
			{
				target,
				operation: action.operation,
				runtime: action.runtime,
				mediaType: action.mediaType,
				approvalScope: action.approvalScope,
				recovery: action.recovery,
				assurance: action.assurance,
				exposure: { unit: action.unit, percent: 100 },
				stepId: "publish",
				memberKey: "web",
				predecessorId: "3.0.0",
				stateVersion: "7",
				dependencyIds: [],
				costMinor: 45,
				configDigest: proof,
				secretVersionDigests: [hash("version")],
				evidenceDigests: [proof],
				policyVersion: proof,
				compatibilityDigest: proof,
				probe: {
					tenant,
					target,
					revision: "cap-1",
					observedAt: now,
					expiresAt,
					actions: [action],
				},
			},
		],
	};
	const checked = inspectReleasePlan(current, ctx);
	if (!checked.ok || !checked.value.assignments[0])
		throw new Error("Plan failed");
	const plan = checked.value;
	const targetId = checked.value.assignments[0].targetId;
	const { planDigest } = plan;

	const proposals: ReleaseProposalReads = {
		mayRead: async (subject, reader) =>
			reader.tenant === tenant &&
			subject.app === app &&
			subject.targetId === targetId,
		snapshot: async () => ({
			current,
			promotions: [proof],
			pendingApprovals: 1,
			observed: {
				targetId,
				revision: "3.0.0",
				currentVersion: "3.0.0",
				previousVersion: "2.9.0",
				observedAt: now,
				exposure: { unit: "assignments", numerator: 1, denominator: 1 },
			},
		}),
		evidence: async () => ({
			trusted: true,
			buildRequired: false,
			compatible: true,
			expiresAt,
		}),
	};
	return { release, id, plan, targetId, planDigest, proposals };
}
export async function parity(runtime: CdRuntime, origin: string) {
	const { tenant } = runtime.config;
	const { store } = runtime;
	const ctx = { tenant, principal: proposer, now: runtime.ctx.now };
	const now = ctx.now();
	const expiresAt = now + 600000;
	const { release, id, plan, targetId, planDigest, proposals } = proposalPlan(
		tenant,
		now,
		expiresAt,
		app,
	);
	const recorded = create(ReleaseRecordedRecordSchema, {
		releaseId: id,
		release,
		recordedAt: new Date(now).toISOString(),
		recordedBy: proposer.id,
		bindings: [
			{ key: "web", freightId: hash("freight"), evidenceRefs: [proof] },
		],
	});
	const options = { tenant, actor: proposer, expectedSeq: 0 };
	await store.append(
		CD_STREAMS.release(hash(JSON.stringify([tenant, app, version]))),
		[
			{
				type: CD_EVENTS.ReleaseRecorded,
				data: toJson(ReleaseRecordedRecordSchema, recorded),
			},
		],
		options,
	);
	const claimed = await createPlanGeneration(store, tenant, app).claim(
		plan,
		ctx,
	);
	if (!claimed.accepted) throw new Error("Plan generation refused");
	const operationId = releaseOperationId({
		plan,
		targetId,
		stepId: "publish",
		action: "deploy",
	});
	const data = {
		operationId,
		planDigest,
		targetId,
		stepId: "publish",
		action: "deploy",
		requestDigest: proof,
		approvedGeneration: 0,
		fence: "1",
	};
	await store.append(
		`cd-operation-${operationId}`,
		[
			{ type: "release.OperationIntent", data },
			{
				type: "release.OperationAccepted",
				data: { ...data, evidenceDigest: proof },
			},
		],
		options,
	);
	const writes: {
		verb: ReleaseActionVerb;
		actor: PrincipalRef;
		operationId: Digest;
	}[] = [];
	const control = { version: 3, active: true };
	const accept = async (
		intent: ReleaseActionIntent,
		context: { principal: PrincipalRef },
	) => {
		writes.push({
			verb: intent.request.verb,
			actor: context.principal,
			operationId: intent.operationId,
		});
		return { ok: true as const, value: [proof] };
	};
	const host = await composeCdHost({
		runtime,
		holderId: "parity",
		operators: {
			origin,
			requestsPerMinute: 600,
			reprice: async () => ({
				planDigest,
				costMinor: 45,
				ceilingMinor: 500,
				currency: "USD",
				reviewedCurrency: "USD",
			}),
			cutover: {
				async administer() {
					throw new Error("No administrative authority");
				},
				async admitted(command, context) {
					return (
						command.subject.planDigest === planDigest &&
						command.subject.tenant === context.tenant &&
						command.subject.targetId === targetId &&
						control.active
					);
				},
			},
			cursorKey: createSecretKey(randomBytes(32)),
			authenticate: async (credentials) => {
				const key =
					credentials.kind === "cookie"
						? credentials.value.replace(/^actor=/u, "")
						: credentials.value.replace(/^Bearer /u, "");
				if (
					!control.active ||
					!["author", "reviewer", "assistant", "outsider"].includes(key)
				)
					return;
				const session = {
					tenant,
					principal:
						key === "assistant"
							? agent
							: key === "reviewer"
								? approver
								: proposer,
					audience: "cd-operator" as const,
					apps: [key === "outsider" ? "unrelated" : app],
				};
				return credentials.kind === "cookie"
					? { ...session, kind: "cookie", verifyCsrf: async (t) => t === csrf }
					: { ...session, kind: "bearer" };
			},
			details: async () => ({
				assurance: "identical-bytes",
				observed: {
					targetId,
					revision,
					currentVersion: version,
					previousVersion: "3.0.0",
					exposure: { unit: "assignments", numerator: 1, denominator: 1 },
					observedAt: now,
				},
				pendingApprovals: 1,
				nextActions: ["approve"],
				reasons: ["APPROVAL_REQUIRED"],
			}),
			bind: () => ({
				proposals,
				role: async (_, scope) => role(scope.verb),
				current: async (req) => ({
					tenant,
					app,
					subjectId: req.subjectId,
					version: control.version,
					generation: 0,
					targetId,
					stepId: "publish",
					planDigest,
					expiresAt,
					proposer,
					state:
						req.verb === "retry"
							? "retryable"
							: req.verb === "resume"
								? "paused"
								: req.verb === "resolve-uncertain"
									? "uncertain"
									: "ready",
					retrySafe: true,
				}),
				authorize: async () => ({ allowed: true, reason: "AUTHORIZED" }),
				providerEvidence: async () => ({
					status: "accepted",
					evidenceDigest: proof,
				}),
				sources: { inspect: async () => ({ ok: true, value: [proof] }) },
				releases: { adopt: accept },
				decisions: { review: accept },
				controller: { dispatch: accept },
			}),
		},
	});
	const planVerbs = [
		"approve",
		"reject",
		"execute",
		"pause",
		"resume",
		"retry",
		"recover",
	] as const;
	const write = {
		v: 1 as const,
		app,
		expectedVersion: 3,
		reason: "Review release",
	};
	const commands: ReleaseActionRequest[] = [
		{
			v: 1,
			app,
			verb: "inspect-source",
			subjectId: "registry",
			params: { subscription: "stable" },
		},
		{
			...write,
			verb: "adopt",
			subjectId: "registry",
			params: { candidateId: proof },
			idempotencyKey: "adopt",
		},
		{
			...write,
			verb: "propose",
			subjectId: id,
			params: { targetId },
			idempotencyKey: "propose",
		},
		...planVerbs.map((verb) => ({
			...write,
			verb,
			subjectId: id,
			params: { planDigest },
			idempotencyKey: verb,
		})),
		{
			...write,
			verb: "resolve-uncertain",
			subjectId: operationId,
			params: { planDigest, evidenceDigest: proof, outcome: "accepted" },
			idempotencyKey: "resolve",
		},
	];
	const proposed = commands.find((c) => c.verb === "propose");
	if (!host.actions || !proposed) throw Error("Missing proposal");
	const key = await previewKey(host.actions, "author", proposed);
	proposed.idempotencyKey = key;
	const agentKey = await previewKey(host.actions, "assistant", proposed);
	const reads = [
		{
			path: "releases",
			args: ["releases", "list", "--app", app],
			identity: id,
		},
		{ path: `releases/${id}`, args: ["releases", "show", id], identity: id },
		{
			path: `plans/${planDigest}`,
			args: ["plans", "show", planDigest],
			identity: planDigest,
		},
		{
			path: `operations/${operationId}`,
			args: ["operations", "show", operationId],
			identity: operationId,
		},
	];
	return {
		host,
		agentKey,
		control,
		commands,
		reads,
		id,
		planDigest,
		targetId,
		operationId,
		tenant,
		writes,
		expiresAt,
		now,
	};
}
export type Parity = Awaited<ReturnType<typeof parity>>;

export async function previewKey(
	actions: CdActionMount,
	token: string,
	draft: ReleaseActionRequest,
) {
	const signal = new AbortController().signal;
	const session = await actions.authenticate(
		{ kind: "bearer", value: `Bearer ${token}` },
		signal,
	);
	if (!session) throw Error("Missing session");
	const result = await actions.endpoint.invoke(
		"preview-proposal",
		new TextEncoder().encode(JSON.stringify(draft)),
		{
			tenant: session.tenant,
			principal: session.principal,
			signal,
			now: Date.now,
		},
	);
	if (!(result.body instanceof Uint8Array)) throw Error("Invalid receipt");
	const receipt = parseReleaseActionResponse(
		JSON.parse(new TextDecoder().decode(result.body)),
	);
	if (receipt?.reason !== "INSPECTED" || !receipt.evidenceRefs[0])
		throw Error(receipt?.reason ?? "Invalid preview");
	return receipt.evidenceRefs[0];
}
