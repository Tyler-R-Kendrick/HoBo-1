import { createSecretKey, randomBytes } from "node:crypto";
import { create, toJson } from "@bufbuild/protobuf";
import { type EventPosition, parseFenceToken } from "@hobo/core";
import {
	ReleaseRecordedRecordSchema,
	ReleaseRecordSchema,
} from "../../src/_generated/cd_pb.js";
import { sha256Digest } from "../../src/artifacts/digest.js";
import { CD_EVENTS, CD_STREAMS } from "../../src/events.js";
import { releaseId } from "../../src/freight/release.js";
import type { CdContext } from "../../src/ports.js";
import {
	createPlanGeneration,
	inspectReleasePlan,
	type ReleasePlanInput,
} from "../../src/promotion/release-plan.js";
import { createReleaseOperations } from "../../src/reconcile/release-operations.js";
import {
	createCdControlApi,
	type ReleaseReadAccess,
} from "../../src/service/index.js";
import { createClock, createJournal, T0 } from "../journal.js";
import { asCamp, asReconciler } from "./fakes.js";
import { setupApi } from "./harness.js";

const hash = (s: string) => sha256Digest(new TextEncoder().encode(s));
export const app = "shop";
const tenant = "t1";
const proof = hash("evidence");
const asset = hash("asset");

type ReaderFixture = {
	through?: EventPosition | undefined;
	healthy?: boolean;
	wrongRevision?: boolean;
	principal: string;
	tenant: string;
	apps: string[];
	allowed: boolean;
};

export function releaseWorld() {
	const env = setupApi();
	const clock = createClock();
	const store = createJournal(clock, "reconcile");
	const ctx: CdContext = {
		tenant,
		now: clock.now,
		principal: { kind: "service", id: "private-operator" },
	};
	const accessState: ReaderFixture = {
		principal: "private-reader",
		tenant,
		apps: [app],
		allowed: true,
	};
	let targetId = hash("none");
	const access: ReleaseReadAccess = {
		cursorKey: createSecretKey(randomBytes(32)),
		async authenticate() {
			return accessState.allowed
				? {
						ctx: {
							...ctx,
							tenant: accessState.tenant,
							principal: { kind: "service", id: accessState.principal },
						},
						apps: accessState.apps,
					}
				: undefined;
		},
		async compactedThrough() {
			return accessState.through;
		},
		async details() {
			return {
				assurance: "identical-bytes",
				observed: {
					targetId,
					revision: asset,
					currentVersion: "3.1.0",
					previousVersion: "3.0.0",
					observedAt: clock.now(),
					exposure: { unit: "assignments", numerator: 1, denominator: 1 },
				},
				pendingApprovals: 1,
				nextActions: ["approve", "execute", "retry", "resolve-uncertain"],
				reasons: ["APPROVAL_REQUIRED", "private-operator"],
				health: accessState.healthy
					? {
							state: "healthy",
							action: "advance",
							reason: "HEALTHY",
							verdict: 1,
							healthyForMs: 90000,
							latest: {
								tenant,
								targetId,
								stepId: "publish",
								source: "probe",
								revision: accessState.wrongRevision ? hash("wrong") : asset,
								windowStart: T0 - 1000,
								windowEnd: T0,
								numerator: 1,
								denominator: 1,
								observedAt: T0,
								unit: "assignments",
								evidence: "available",
							},
						}
					: {
							state: "unknown",
							action: "hold",
							reason: "INSUFFICIENT_EVIDENCE",
							verdict: 0,
							healthyForMs: 0,
						},
			};
		},
	};
	const api = createCdControlApi({
		tenant,
		now: clock.now,
		store,
		cd: env.cd,
		releaseReads: access,
		streamBatch: 13,
		streamMaxMs: 30,
		streamPollMs: 2,
	});
	async function add(version: string, application = app, providerOnly = false) {
		const release = create(ReleaseRecordSchema, {
			v: 1,
			app: application,
			version,
			members: [
				providerOnly
					? {
							type: "staged",
							key: "web",
							os: "portable",
							arch: "universal",
							entry: "",
							subject: {
								case: "revision",
								value: {
									provider: "host",
									account: "team-a",
									project: "front",
									id: `build-${version}`,
								},
							},
						}
					: {
							type: "static",
							key: "web",
							os: "portable",
							arch: "universal",
							entry: "index.html",
							subject: { case: "content", value: asset },
						},
			],
		});
		const id = releaseId(release);
		const record = create(ReleaseRecordedRecordSchema, {
			releaseId: id,
			release,
			recordedAt: new Date(T0).toISOString(),
			recordedBy: "private-operator",
			bindings: [
				{
					key: "web",
					freightId: providerOnly ? "" : hash("freight"),
					evidenceRefs: [proof],
				},
			],
		});
		await store.append(
			CD_STREAMS.release(hash(JSON.stringify([tenant, application, version]))),
			[
				{
					type: CD_EVENTS.ReleaseRecorded,
					data: toJson(ReleaseRecordedRecordSchema, record),
				},
			],
			{ expectedSeq: 0, tenant, actor: ctx.principal },
		);
		return { release, id };
	}
	async function prepare(
		provider = "host",
		recovery: "restore" | "unavailable" = "restore",
	) {
		const { release, id } = await add("3.1.0");
		const expiresAt = T0 + 60000;
		const target = {
			app,
			campId: "eu",
			account: "team-a",
			project: "front",
			provider,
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
			recovery,
			operation: "deploy",
			assurance: "identical-bytes",
			unit: "assignments",
			percentages: [100],
		} as const;
		const input: ReleasePlanInput = {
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
					secretVersionDigests: [hash("private-version")],
					evidenceDigests: [proof],
					policyVersion: proof,
					compatibilityDigest: proof,
					probe: {
						tenant,
						target,
						revision: "cap-1",
						observedAt: T0,
						expiresAt,
						actions: [action],
					},
				},
			],
		};
		const checked = inspectReleasePlan(input, ctx);
		if (!checked.ok) throw new Error("Invalid fixture plan");
		const plan = checked.value;
		const assignment = plan.assignments[0];
		if (!assignment) throw new Error("Missing fixture step");
		targetId = assignment.targetId;
		return { plan, id, expiresAt, targetId, input };
	}
	async function deploy(uncertain = false, provider = "host") {
		const { plan, id, expiresAt } = await prepare(provider);
		const claimed = await createPlanGeneration(store, tenant, app).claim(
			plan,
			ctx,
		);
		if (!claimed.accepted) throw new Error("Fixture plan was refused");
		const operations = createReleaseOperations(store, {
			tenant,
			async holds() {
				return true;
			},
			async authorize() {
				return true;
			},
		});
		const result = await operations.perform(
			{
				plan,
				targetId,
				stepId: "publish",
				action: "deploy",
				requestDigest: proof,
				idempotencyKey: "private-idempotency",
			},
			{
				reconcilerId: asReconciler("r1"),
				campId: asCamp("eu"),
				holderId: "private-holder",
				fence: parseFenceToken("1"),
				expiresAtMs: expiresAt,
			},
			{
				idempotent: false,
				async observe() {
					return { status: "unknown" };
				},
				async send() {
					if (uncertain) throw new Error("private-provider-error");
					return proof;
				},
			},
			ctx,
		);
		if (!result.ok) throw new Error("Fixture operation missing");
		return {
			plan,
			releaseId: id,
			planId: plan.planDigest,
			operationId: result.value.operationId,
			targetId,
		};
	}
	return {
		api,
		service: env.service,
		store,
		ctx,
		accessState,
		access,
		clock,
		add,
		prepare,
		deploy,
	};
}
