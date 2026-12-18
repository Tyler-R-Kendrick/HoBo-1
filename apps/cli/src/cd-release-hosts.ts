import { isDeepStrictEqual } from "node:util";
import type {
	CdContext,
	Outcome,
	ReleaseBindingRecord,
	ReleaseMemberRecord,
	ReleaseRecordedRecord,
} from "@hobo/cd-core";
import { parseDigest, sha256Digest } from "@hobo/cd-core/artifacts";
import type { ReleaseDecision, ReleaseDispatch } from "@hobo/cd-core/authz";
import { canonicalJson } from "@hobo/cd-core/boundary";
import { releaseId } from "@hobo/cd-core/freight";
import { planIdentity, type ReviewedPlan } from "@hobo/cd-core/promotion";
import {
	type OperationProvider,
	type OperationRef,
	releaseOperationId,
} from "@hobo/cd-core/reconcile";
import type { ReleaseHealthObservation } from "@hobo/cd-core/verification";
import type { DurableEventStore, HttpTransport } from "@hobo-labs/core";
import { z } from "zod";
import type { ApplicationBundle } from "./cd-application.js";
import { isCanaryRevision } from "./cd-release-graph.js";
import {
	checkHostedCommand,
	dispatchHostedCommand,
	type HostedBinding,
	type HostedCommand,
	type HostedPorts,
	type HostedStep,
	type HostedTransport,
} from "./cd-release-host-adapters.js";
import type { CdRuntime } from "./cd-runtime.js";
import { createDurableHostingMutationJournal } from "./hosting-mutation-journal.js";
import { createDurableHostingMutationScope } from "./hosting-mutation-scope.js";

type Content = Readonly<{
	member: ReleaseMemberRecord;
	binding: ReleaseBindingRecord;
	application: ApplicationBundle;
}>;
const identifier = z.string().regex(/^[A-Za-z0-9._:@/+-]{1,512}$/u);
const receipt = z.strictObject({
	operationId: identifier,
	requestDigest: identifier,
	targetId: identifier,
	memberKey: identifier,
	provider: identifier,
	plannedId: identifier,
	remoteReceipt: identifier,
	observedVersion: identifier,
});
export type HostedReceipt = z.infer<typeof receipt>;

type Ledger = Readonly<{
	get(
		releaseId: string,
		ctx: CdContext,
	): Promise<ReleaseRecordedRecord | undefined>;
	isEligible(releaseId: string, ctx: CdContext): Promise<boolean>;
}>;
export type HostedReleaseAuthority = HostedTransport &
	Readonly<{
		binding(step: HostedStep, ctx: CdContext): Promise<HostedBinding>;
		authorized(
			dispatch: ReleaseDispatch,
			operation: OperationRef,
			observe: boolean,
			ctx: CdContext,
		): Promise<ReleaseDecision>;
		reservedMinor(step: HostedStep, ctx: CdContext): Promise<number>;
		probe(
			receipt: Readonly<HostedReceipt>,
			http: HttpTransport,
			ctx: CdContext,
		): Promise<readonly ReleaseHealthObservation[]>;
	}>;
type Host = HostedReleaseAuthority &
	Readonly<{
		tenant: string;
		store: DurableEventStore;
		releases: Ledger;
		stage(
			releaseId: string,
			memberKey: string,
			ctx: CdContext,
		): Promise<Outcome<Content>>;
	}>;

export function hostedConfigurationDigest(binding: HostedBinding) {
	return planIdentity({ kind: "hobo.hosted-binding/v1", binding });
}
function denied(): never {
	throw new Error("Hosted operation is unavailable for this reviewed release.");
}
const hash = (record: HostedReceipt) =>
	sha256Digest(Buffer.from(canonicalJson(record)));
const stream = (operationId: string) => `hosted-release-${operationId}`;
function id(plan: ReviewedPlan, step: HostedStep) {
	return releaseOperationId({
		plan,
		stepId: step.stepId,
		action: step.operation,
		targetId: step.targetId,
	});
}

export async function readHostedReceipt(
	host: Pick<Host, "store" | "tenant">,
	operationId: string,
) {
	let saved: HostedReceipt | undefined;
	const streamId = stream(operationId);
	for await (const event of host.store.read(streamId)) {
		if (
			saved ||
			event.streamId !== streamId ||
			event.tenant !== host.tenant ||
			event.type !== "hosting.ReleaseObserved" ||
			event.seq !== 1 ||
			event.v !== 1
		)
			return denied();
		saved = receipt.parse(event.data);
		if (saved.operationId !== operationId) return denied();
	}
	return saved;
}

async function reviewedRevision(
	host: Host,
	plan: ReviewedPlan,
	command: HostedCommand,
	plannedId: string,
) {
	const { step, binding } = command;
	const { provider } = binding;
	const token = step.stateVersion;
	if (!token.startsWith("receipt/")) return token;
	if (
		step.operation !== "shift" ||
		step.exposure.unit !== "requests" ||
		(provider !== "aws-lambda" && provider !== "cloudflare")
	)
		return denied();
	const revision =
		provider === "aws-lambda" ? binding.version : binding.candidate.versionId;
	const lane = plan.stepOrder
		.map((stepId) => plan.assignments.find((s) => s.stepId === stepId))
		.filter((s) => s?.targetId === step.targetId);
	const position = lane.findIndex((s) => s?.stepId === step.stepId);
	const first = lane[0];
	if (
		!revision ||
		position < 1 ||
		!first ||
		!isCanaryRevision(provider, first.stateVersion) ||
		lane.length !== 3
	)
		return denied();
	let cursor = first.stateVersion;
	const seen = new Set([cursor]);
	for (const [index, current] of lane.entries()) {
		const prior = lane[index - 1];
		if (
			current?.operation !== "shift" ||
			current.exposure.unit !== "requests" ||
			current.exposure.percent !== [5, 25, 100][index] ||
			current.memberKey !== step.memberKey ||
			!isDeepStrictEqual(current.target, step.target) ||
			current.predecessorId !== step.predecessorId ||
			current.configDigest !== step.configDigest ||
			(prior &&
				(current.stateVersion !== `receipt/${prior.stepId}` ||
					!current.dependencyIds.includes(prior.stepId)))
		)
			return denied();
		if (index >= position) continue;
		const saved = await readHostedReceipt(host, id(plan, current));
		if (
			!saved ||
			saved.requestDigest !== current.configDigest ||
			saved.targetId !== step.targetId ||
			saved.memberKey !== step.memberKey ||
			saved.provider !== provider ||
			saved.plannedId !== plannedId ||
			saved.observedVersion !== revision ||
			seen.has(saved.remoteReceipt) ||
			!isCanaryRevision(provider, saved.remoteReceipt)
		)
			return denied();
		cursor = saved.remoteReceipt;
		seen.add(cursor);
	}
	return cursor;
}
async function persist(
	host: Host,
	ref: OperationRef,
	result: HostedReceipt,
	ctx: CdContext,
) {
	try {
		await host.store.append(
			stream(ref.operationId),
			[{ type: "hosting.ReleaseObserved", data: result }],
			{
				tenant: ctx.tenant,
				actor: ctx.principal,
				fenceToken: ref.fence,
				expectedSeq: 0,
			},
		);
	} catch {
		const previous = await readHostedReceipt(host, ref.operationId);
		if (!previous || !isDeepStrictEqual(previous, result)) return denied();
	}
	return hash(result);
}

function scope(
	host: Host,
	ref: OperationRef,
	observe: boolean,
	ctx: CdContext,
	authorized: () => Promise<boolean>,
): HostedPorts {
	const options = {
		store: host.store,
		tenantId: host.tenant,
		actor: ctx.principal,
		fenceToken: ref.fence,
		nowMs: ctx.now,
	};
	async function guard(method: string) {
		ctx.signal?.throwIfAborted();
		if (
			(observe && method !== "GET" && method !== "HEAD") ||
			!(await authorized())
		)
			return denied();
	}
	return {
		...host,
		authorized,
		mutationJournal: createDurableHostingMutationJournal(options),
		mutationScope: createDurableHostingMutationScope(options),
		async http(request) {
			await guard(request.method);
			const response = await host.http(request);
			ctx.signal?.throwIfAborted();
			return response;
		},
		async fetchImpl(input, init) {
			const request = new Request(input, init);
			await guard(request.method);
			return host.fetchImpl(request, {
				redirect: "manual",
				signal: ctx.signal
					? AbortSignal.any([request.signal, ctx.signal])
					: request.signal,
			});
		},
	};
}

async function selected(
	host: Host,
	plan: ReviewedPlan,
	step: HostedStep,
	ctx: CdContext,
) {
	const view = await host.releases.get(plan.releaseId, ctx);
	const member = view?.release?.members.find((m) => m.key === step.memberKey);
	if (
		!member ||
		!view?.release ||
		view.releaseId !== plan.releaseId ||
		releaseId(view.release) !== plan.releaseId ||
		view.release.app !== plan.app
	)
		return denied();
	if (
		member.subject.case === "revision" ||
		(member.type === "oci" && !member.entry)
	)
		return { member };
	const approved = view.bindings.find((b) => b.key === member.key);
	const staged = await host.stage(plan.releaseId, member.key, ctx);
	if (
		!staged.ok ||
		!approved ||
		!isDeepStrictEqual(member, staged.value.member) ||
		!isDeepStrictEqual(approved, staged.value.binding)
	)
		return denied();
	const { application } = staged.value;
	if (
		application.spec.bindle !== plan.app ||
		application.spec.kind !== member.type ||
		application.spec.version !== (member.version ?? view.release.version) ||
		application.spec.entry !== member.entry ||
		application.spec.platform !== member.os ||
		application.spec.arch !== member.arch
	)
		return denied();
	return { member, application };
}

export function createHostedReleaseBindings(
	host: Host,
	reviewed: ReviewedPlan,
) {
	const plan = structuredClone(reviewed);
	function checked(step: HostedStep, ctx: CdContext) {
		const { planDigest, ...snapshot } = plan;
		if (
			!ctx.tenant ||
			host.tenant !== ctx.tenant ||
			plan.tenant !== ctx.tenant ||
			ctx.now() >= plan.expiresAt ||
			planIdentity(snapshot) !== planDigest ||
			!parseDigest(step.configDigest) ||
			!parseDigest(step.targetId) ||
			step.target.app !== plan.app ||
			!step.target.campId ||
			!step.approvalScope ||
			!Number.isSafeInteger(step.costMinor) ||
			step.costMinor < 0 ||
			step.costMinor > plan.projectedMinor ||
			plan.projectedMinor > plan.ceilingMinor ||
			!isDeepStrictEqual(
				plan.assignments.find((a) => a.stepId === step.stepId),
				step,
			)
		)
			return denied();
		ctx.signal?.throwIfAborted();
		return id(plan, step);
	}
	async function run(
		step: HostedStep,
		ref: OperationRef,
		ctx: CdContext,
		observe: boolean,
	) {
		const operationId = checked(step, ctx);
		const recovering = step.operation === "restore";
		if (
			operationId !== ref.operationId ||
			ref.fence < 1n ||
			!parseDigest(ref.requestDigest) ||
			(!recovering && ref.requestDigest !== step.configDigest)
		)
			return denied();
		const authorized = async () => {
			checked(step, ctx);
			const grant = await host.authorized(
				{
					plan,
					operation: step.operation,
					stepId: step.stepId,
					targetId: step.targetId,
					costMinor: step.costMinor,
					action: recovering ? "recover" : "execute",
				},
				ref,
				observe,
				ctx,
			);
			const reserved = await host.reservedMinor(step, ctx);
			return (
				grant.allowed === true &&
				grant.reason === "AUTHORIZED" &&
				!!parseDigest(grant.decisionId) &&
				Number.isSafeInteger(reserved) &&
				reserved >= step.costMinor &&
				reserved <= plan.ceilingMinor &&
				(await host.releases.isEligible(plan.releaseId, ctx))
			);
		};
		if (!(await authorized())) return denied();
		const binding = structuredClone(await host.binding(step, ctx));
		if (
			!isDeepStrictEqual(binding.target, step.target) ||
			binding.memberKey !== step.memberKey ||
			hostedConfigurationDigest(binding) !== step.configDigest ||
			(binding.provider === "aws-lambda" &&
				(binding.function.currency !== plan.currency ||
					binding.function.costCeilingMinor > plan.ceilingMinor))
		)
			return denied();
		const source = await selected(host, plan, step, ctx);
		const command: HostedCommand = {
			...source,
			binding,
			step,
			operationId,
			observe,
		};
		checkHostedCommand(command);
		const { subject } = source.member;
		const plannedId =
			subject.case === "content"
				? subject.value
				: subject.case === "revision"
					? subject.value.id
					: denied();
		const stateVersion = await reviewedRevision(host, plan, command, plannedId);
		const ports = scope(host, ref, observe, ctx, authorized);
		const journal = ports.mutationJournal;
		const mutationId = `hosted-operation:${operationId}`;
		const request = { mutationId, requestDigest: ref.requestDigest };
		const saved = await readHostedReceipt(host, operationId);
		if (saved) {
			if (
				saved.requestDigest !== ref.requestDigest ||
				saved.targetId !== step.targetId ||
				saved.provider !== step.target.provider ||
				saved.memberKey !== step.memberKey ||
				saved.plannedId !== plannedId
			)
				return denied();
			return hash(saved);
		}
		if (observe) {
			if (
				!journal.inspect ||
				(await journal.inspect(request)).status === "missing"
			)
				return denied();
		} else if ((await journal.claim(request)).status !== "claimed")
			return denied();
		try {
			const result = await dispatchHostedCommand(
				{ ...command, step: { ...step, stateVersion } },
				ports,
				ctx,
			);
			const observed = receipt.parse({
				...result,
				plannedId,
				operationId,
				requestDigest: ref.requestDigest,
				targetId: step.targetId,
				provider: binding.provider,
				memberKey: step.memberKey,
			});
			const evidence = await persist(host, ref, observed, ctx);
			await journal.acknowledge(mutationId, ref.requestDigest);
			return evidence;
		} catch {
			await journal.uncertain(mutationId, ref.requestDigest);
			throw new Error("Hosted operation requires independent observation.");
		}
	}
	return {
		provider(input: HostedStep): OperationProvider {
			const step = structuredClone(input);
			return {
				idempotent: false,
				send: (ref, ctx) => run(step, ref, ctx, false),
				async observe(ref, ctx) {
					try {
						return {
							status: "accepted",
							evidenceDigest: await run(step, ref, ctx, true),
						};
					} catch {
						return { status: "unknown" };
					}
				},
			};
		},
		async receipt(step: HostedStep, ctx: CdContext) {
			const operationId = checked(step, ctx);
			const view = await host.releases.get(plan.releaseId, ctx);
			if (
				!view?.release ||
				view.releaseId !== plan.releaseId ||
				view.release.app !== plan.app ||
				releaseId(view.release) !== plan.releaseId
			)
				return denied();
			const saved = await readHostedReceipt(host, operationId);
			if (
				saved &&
				(saved.targetId !== step.targetId ||
					saved.memberKey !== step.memberKey ||
					saved.provider !== step.target.provider)
			)
				return denied();
			return saved;
		},
		async observe(step: HostedStep, ctx: CdContext) {
			const saved = await readHostedReceipt(host, checked(step, ctx));
			if (
				!saved ||
				saved.targetId !== step.targetId ||
				!(await host.releases.isEligible(plan.releaseId, ctx))
			)
				return [];
			const readOnly: HttpTransport = async (request) => {
				ctx.signal?.throwIfAborted();
				if (request.method !== "GET" && request.method !== "HEAD")
					return denied();
				return host.http(request);
			};
			const evidence = await host.probe(Object.freeze(saved), readOnly, ctx);
			return evidence.filter(
				(item) =>
					item.tenant === ctx.tenant &&
					item.targetId === step.targetId &&
					item.stepId === step.stepId &&
					item.revision === saved.observedVersion &&
					item.unit === step.exposure.unit,
			);
		},
	};
}

export function bindHostedRelease(
	runtime: Pick<CdRuntime, "cd" | "ctx" | "store">,
	plan: ReviewedPlan,
	host: HostedReleaseAuthority,
	stageReleaseApplication: (
		runtime: Pick<CdRuntime, "cd" | "ctx">,
		releaseId: string,
		memberKey: string,
	) => Promise<Outcome<Content>>,
) {
	return createHostedReleaseBindings(
		{
			...host,
			tenant: runtime.ctx.tenant,
			store: runtime.store,
			releases: runtime.cd.releases,
			stage: (releaseId, memberKey, ctx) =>
				stageReleaseApplication({ ...runtime, ctx }, releaseId, memberKey),
		},
		plan,
	);
}
