import { AsyncLocalStorage } from "node:async_hooks";
import { registerHooks } from "node:module";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	CampManagement,
	CD_STREAMS,
	type CdContext,
	type CredentialResolver,
	type FreightId,
	PromotionState,
	type ReconcilerLease,
	ReconcileStatus,
	type SetId,
	SetOrigin,
	type SetRecord,
	type SetResolver,
} from "@hobo/cd-core";
import { parseDigest, sha256Digest } from "@hobo/cd-core/artifacts";
import { reconcileWithLease } from "@hobo/cd-core/compose";
import {
	foldPromotion,
	planIdentity,
	promotionIdFor,
	rollbackIdFor,
	STEP,
} from "@hobo/cd-core/promotion";
import type { OperationRef } from "@hobo/cd-core/reconcile";
import { asCamp, type ReleaseStepProvider } from "@hobo/cd-core/rollout";
import { parseBudgetPolicyDocumentJson } from "@hobo/core";
import { z } from "zod";
import type { ManagedRelease } from "./_generated/cue/controller/types.js";
import { applicationServices } from "./cd-application-services.js";
import type { ModuleImporter } from "./cd-delivery-module.js";
import { readProductionFile } from "./cd-production-authority.js";
import { stageReleaseApplication } from "./cd-release-sources.js";
import type { CdRuntime } from "./cd-runtime.js";
import { reviewYardRecovery } from "./cd-yard-recovery.js";
import type { YardRoute } from "./cd-yard-routes.js";
import { reviewedYardRollout, yardDeliveryStatus } from "./cd-yard-status.js";
import { hasYardValidation } from "./cd-yard-trail.js";
import { isJsonObject } from "./json.js";

function unavailable(): never {
	throw new Error("Reviewed Yard release unavailable");
}
function validSet(id: string): id is SetId {
	return /^set_[a-f0-9]{32}$/u.test(id);
}
function validFreight(id: string): id is FreightId {
	return !!parseDigest(id);
}
const set = z.string().refine(validSet);
const digest = z.string().refine((s) => !!parseDigest(s));
const selection = z.strictObject({
	topologyDigest: digest,
	grantsDigest: digest,
	kind: z.enum(["static", "service", "oci", "worker", "lambda", "native"]),
	source: z
		.strictObject({ campId: z.string().min(1).max(128), setId: set })
		.optional(),
	restoreSetId: set.optional(),
	requireProbe: z.boolean().optional(),
});

export { selection as yardSelection };

export function yardDestination(input: ManagedRelease) {
	if (
		input.deployId ||
		!input.selectionJson ||
		input.required === false ||
		(input.predecessorId !== "none" && !validSet(input.predecessorId))
	)
		return unavailable();
	const yard = selection.parse(
		parseBudgetPolicyDocumentJson(input.selectionJson),
	);
	if (
		(yard.restoreSetId && (yard.source || input.predecessorId === "none")) ||
		yard.source?.campId === input.target.campId
	)
		return unavailable();
	return {
		yard,
		configDigest: planIdentity([yard, input.credentialRef]),
		operation: yard.restoreSetId
			? ("restore" as const)
			: yard.kind === "native"
				? ("activate" as const)
				: ("deploy" as const),
		type: yard.kind,
		subject: "content" as const,
	};
}

async function owned(path: string, expected: string) {
	if (!isAbsolute(path)) return unavailable();
	const bytes = await readProductionFile(path, 8 * 1024 * 1024);
	if (sha256Digest(bytes) !== expected) return unavailable();
	return bytes;
}

type Guard = (camp: string, freight: string, plan: string) => Promise<void>;
export function yardFiles(
	home: string,
	yard: { topologyDigest: string; grantsDigest: string },
) {
	const file = join(home, "release-yard-grants.json");
	const path = join(home, "release-yard.mjs");
	async function verify() {
		await owned(file, yard.grantsDigest);
		return owned(path, yard.topologyDigest);
	}
	const importModule: ModuleImporter = async (requested) => {
		if (requested !== path) return unavailable();
		const source = await verify();
		const url = pathToFileURL(path);
		url.searchParams.set("revision", yard.topologyDigest);
		const hooks = registerHooks({
			load(id, context, next) {
				if (id !== url.href) return next(id, context);
				return { format: "module", shortCircuit: true, source };
			},
		});
		try {
			const topology = await import(url.href);
			await verify();
			return topology;
		} finally {
			hooks.deregister();
		}
	};
	return { file, path, verify, importModule };
}
export type YardEnrollment = ReturnType<typeof enrollYard>;
export function enrollYard(home: string, rows: readonly ManagedRelease[]) {
	const input = rows[0] ?? unavailable();
	const { yard } = yardDestination(input);
	const refs = new Map<string, string>();
	for (const row of rows) {
		const { target } = row;
		const { yard: destination } = yardDestination(row);
		if (
			target.provider !== "yard" ||
			target.account !== input.target.account ||
			destination.topologyDigest !== yard.topologyDigest ||
			destination.grantsDigest !== yard.grantsDigest ||
			refs.has(target.campId) ||
			(destination.source &&
				rows.some(
					(other) => other.target.campId === destination.source?.campId,
				))
		)
			return unavailable();
		refs.set(target.campId, row.credentialRef);
	}
	const { file, path, verify, importModule } = yardFiles(home, yard);
	const active = new AsyncLocalStorage<{
		guard: Guard;
		valid: boolean;
		ref: string;
	}>();
	return {
		path,
		file,
		verify,
		importModule,
		station: input.target.account,
		async run<T>(campId: string, guard: Guard, fn: () => Promise<T>) {
			const scope = {
				guard,
				valid: true,
				ref: refs.get(campId) ?? unavailable(),
			};
			try {
				return await active.run(scope, fn);
			} finally {
				scope.valid = false;
			}
		},
		async authorize(camp: string, freight: string, plan: string) {
			const scope = active.getStore();
			if (!scope?.valid) return unavailable();
			await scope.guard(camp, freight, plan);
			await verify();
		},
		credentials(credentials: CredentialResolver): CredentialResolver {
			return {
				resolve(ref, scope) {
					const assignment = active.getStore();
					if (!assignment?.valid || ref !== assignment.ref)
						return unavailable();
					return credentials.resolve(ref, scope);
				},
			};
		},
	};
}

export type YardDriver = Readonly<{
	enrollment: YardEnrollment;
	resolver: SetResolver;
	routes: ReadonlyMap<string, YardRoute> | undefined;
}>;
type Host = Pick<
	CdRuntime,
	"cd" | "config" | "releaseRetention" | "productionYard"
>;
async function confirmed(host: Host, set: SetRecord) {
	const { cd } = host;
	const status = await cd.desired.status(asCamp(set.campId));
	const { resources } = (await cd.desired.resolved(set)).plan;
	if (
		!resources.length ||
		status?.setId !== set.setId ||
		status.status !== ReconcileStatus.CONVERGED ||
		status.resources.length !== resources.length
	)
		return unavailable();
	for (const resource of resources) {
		const record = status.resources.find((r) => r.resource === resource.name);
		if (
			!record?.healthy ||
			!record.physicalId ||
			!(await hasYardValidation(
				cd.scope.base,
				set,
				record.physicalId,
				resource.name,
			))
		)
			return unavailable();
	}
}

export async function reviewYard(
	host: Host,
	input: ManagedRelease,
	destination: ReturnType<typeof yardDestination>,
	ctx: CdContext,
) {
	const { enrollment, resolver } = host.productionYard ?? unavailable();
	const { cd } = host;
	const { target, releaseId, memberKey, predecessorId } = input;
	const { yard } = destination;
	await enrollment.verify();
	if (
		input.gate &&
		(input.gate.expectedRevision !== predecessorId ||
			input.gate.observedRevision !== predecessorId)
	)
		return unavailable();
	const campId = asCamp(target.campId);
	const camp = await cd.topology.camp(campId);
	if (
		!camp ||
		camp.management !== CampManagement.MANAGED ||
		camp.stationId !== target.account ||
		camp.yardId !== target.resourceId ||
		(target.environment === "production") !== (camp.envType === "production") ||
		host.config.stationId !== target.account
	)
		return unavailable();
	const staged = await stageReleaseApplication(
		{ ...host, ctx },
		releaseId,
		memberKey,
	);
	if (!staged.ok) return unavailable();
	const { application, binding } = staged.value;
	const { freightId } = binding;
	if (
		!validFreight(freightId) ||
		application.spec.version !== input.revision ||
		application.spec.bindle !== target.app ||
		application.spec.kind !== yard.kind
	)
		return unavailable();
	const freight = (await cd.freight.get(freightId)) ?? unavailable();
	const baseId =
		predecessorId === "none"
			? ""
			: validSet(predecessorId)
				? predecessorId
				: unavailable();
	const base = baseId ? await cd.desired.get(baseId) : undefined;
	if (
		baseId &&
		(!base ||
			base.campId !== campId ||
			base.tenant !== ctx.tenant ||
			base.setId !== baseId)
	)
		return unavailable();
	const sourceCampId = yard.source && asCamp(yard.source.campId);
	if (yard.source && sourceCampId) {
		const source = await cd.desired.current(sourceCampId);
		if (
			!source ||
			source.setId !== yard.source.setId ||
			source.freightId !== freightId ||
			source.tenant !== ctx.tenant
		)
			return unavailable();
		await confirmed(host, source);
		if ((await yardDeliveryStatus(host, source, ctx)) !== "verified")
			return unavailable();
	}
	const result = await resolver.resolve(
		{
			campId,
			freight,
			intent: "promote",
			...(base && { base }),
			...(sourceCampId && { sourceCampId }),
		},
		ctx,
	);
	if (!result.ok) return unavailable();
	const { resolved } = result.value;
	const services = applicationServices(application);
	if (!services.length || services.length !== resolved.plan.resources.length)
		return unavailable();
	for (const [i, service] of services.entries()) {
		const name = service.resource ?? "application";
		const row = resolved.plan.resources[i];
		const pin = row?.realizationParameters?.yardBinding;
		if (
			!isJsonObject(pin) ||
			!row ||
			row.name !== name ||
			row.provider !== pin.provider ||
			row.productId !== pin.productId ||
			pin.station !== target.account ||
			pin.junction !== target.project ||
			pin.yard !== target.resourceId ||
			pin.freight !== freightId
		)
			return unavailable();
	}
	const restore = yard.restoreSetId;
	const history = restore
		? await reviewYardRecovery(
				host,
				ctx,
				base ?? unavailable(),
				restore,
				freightId,
				resolved,
			)
		: undefined;
	const expected = history?.target ?? resolved;
	const rollout = await reviewedYardRollout(
		cd,
		host.productionYard?.routes?.get(campId),
		expected,
		target.app,
		base,
		!!restore,
	);
	const configDigest = planIdentity([
		destination.configDigest,
		target,
		releaseId,
		memberKey,
		freightId,
		baseId,
		base?.planHash ?? "",
		expected.planHash,
		expected.plan.resources,
		expected.matches,
		expected.secretRefs,
		...(history?.path ? [history.path] : []),
		...(rollout ? [rollout.digest] : []),
	]);
	const current = await cd.desired.current(campId);
	if (
		base &&
		!restore &&
		current?.setId === base.setId &&
		(await yardDeliveryStatus(host, base, ctx)) !== "verified"
	)
		return unavailable();
	return {
		rollout: rollout?.request,
		configDigest,
		requireProbe: yard.requireProbe,
		campId,
		sourceCampId,
		baseId,
		base,
		freightId,
		planHash: expected.planHash,
		restore,
		current,
	};
}
type ReviewedYard = Awaited<ReturnType<typeof reviewYard>>;

export async function yardHead(
	host: Host,
	review: ReviewedYard,
	key: string,
	ctx: CdContext,
) {
	const { campId, baseId, freightId, planHash, current, restore } = review;
	if ((current?.setId ?? "") === baseId) return;
	if (
		!current ||
		current.tenant !== ctx.tenant ||
		current.campId !== campId ||
		current.freightId !== freightId ||
		current.planHash !== planHash ||
		current.predecessorSetId !== baseId
	)
		return unavailable();
	if (restore) {
		const receipt = await host.cd.promotions.get(
			rollbackIdFor(ctx.tenant, key),
		);
		if (
			!receipt ||
			receipt.state !== PromotionState.ROLLED_BACK ||
			receipt.freightId !== freightId ||
			receipt.gateDecisionId !== current.gateDecisionId ||
			current.origin !== SetOrigin.ROLLBACK
		)
			return unavailable();
	} else {
		const id = promotionIdFor(ctx.tenant, key);
		const events = [];
		for await (const event of host.cd.scope.base.store.read(
			CD_STREAMS.promotion(id),
		)) {
			if (event.tenant !== ctx.tenant) return unavailable();
			events.push(event);
		}
		const progress = foldPromotion(id, events)?.camps.get(campId);
		if (
			progress?.steps.get(STEP.applied)?.handle !== current.setId ||
			(progress.terminal && progress.terminal !== "promoted")
		)
			return unavailable();
	}
	return current;
}

export function yardProvider(
	host: Host,
	review: ReviewedYard,
	key: string,
	operation: { operationId: string; configDigest: string },
	recheck: (ref: OperationRef, ctx: CdContext) => Promise<boolean>,
): ReleaseStepProvider {
	const { enrollment } = host.productionYard ?? unavailable();
	const { cd } = host;
	const { campId, sourceCampId, baseId, freightId, planHash, restore } = review;
	const id = restore
		? rollbackIdFor(cd.scope.base.tenant, key)
		: promotionIdFor(cd.scope.base.tenant, key);
	async function run<T>(
		ref: OperationRef,
		ctx: CdContext,
		fn: () => Promise<T>,
	) {
		const authorize: Guard = async (camp, freight, hash) => {
			if (
				camp !== campId ||
				freight !== freightId ||
				hash !== planHash ||
				ref.operationId !== operation.operationId ||
				ref.requestDigest !== operation.configDigest ||
				ctx.signal?.aborted
			)
				return unavailable();
			await recheck(ref, ctx);
		};
		return enrollment.run(campId, authorize, async () => {
			await enrollment.authorize(campId, freightId, planHash);
			return fn();
		});
	}
	async function receipt() {
		const record = await cd.promotions.get(id);
		if (!record) return;
		if (
			record.promotionId !== id ||
			record.freightId !== freightId ||
			record.sourceCampId !== (sourceCampId ?? "") ||
			record.targetCampIds.length !== 1 ||
			record.targetCampIds[0] !== campId ||
			(restore && record.state !== PromotionState.ROLLED_BACK)
		)
			return unavailable();
		return {
			state: record.state,
			evidenceDigest: planIdentity([id, campId, freightId, planHash]),
		};
	}
	async function reconcile(
		ref: OperationRef,
		lease: ReconcilerLease,
		ctx: CdContext,
	) {
		if (lease.campId !== campId || lease.fence !== ref.fence)
			return unavailable();
		const promotion = { promotionId: id, allowDriverOnly: true };
		if (!restore) await cd.promotions.tick(ctx, promotion);
		const current = await cd.desired.current(campId);
		const applied = await yardHead(host, { ...review, current }, key, ctx);
		const before = (await receipt()) ?? unavailable();
		if (
			[
				PromotionState.REJECTED,
				PromotionState.FAILED,
				PromotionState.SUPERSEDED,
			].includes(before.state)
		)
			return "breach" as const;
		if (!applied) {
			if (restore || before.state === PromotionState.PROMOTED)
				return unavailable();
			return "pending" as const;
		}
		const report = await reconcileWithLease(cd, lease, ctx);
		if (report.setId !== applied.setId) return unavailable();
		if (report.status === ReconcileStatus.CONVERGING) return "pending" as const;
		if (report.status !== ReconcileStatus.CONVERGED) return unavailable();
		await confirmed(host, applied);
		await cd.inventory.tick(ctx);
		if (!restore) {
			await cd.rollouts.tick(ctx);
			await cd.verification.tick(ctx);
			await cd.rollouts.tick(ctx);
			await cd.promotions.tick(ctx, promotion);
		}
		const delivery = await yardDeliveryStatus(host, applied, ctx, id);
		if (delivery !== "verified") return delivery;
		const probe = (await recheck(ref, ctx)) || review.requireProbe;
		if ((await cd.desired.current(campId))?.setId !== applied.setId)
			return unavailable();
		if (!restore && (await receipt())?.state !== PromotionState.PROMOTED)
			return "pending" as const;
		return probe ? ("probe" as const) : ("verified" as const);
	}
	return {
		idempotent: true,
		async observe(ref, ctx) {
			return run(ref, ctx, async () => {
				const observed = await receipt();
				return observed
					? {
							status: "accepted" as const,
							evidenceDigest: observed.evidenceDigest,
						}
					: { status: "unknown" as const };
			});
		},
		async send(ref, ctx) {
			return run(ref, ctx, async () => {
				const outcome = restore
					? await cd.promotions.rollback(
							{
								campId,
								idempotencyKey: key,
								toSetId: restore,
								expectedCurrentSetId: validSet(baseId) ? baseId : unavailable(),
								reason: "Reviewed Yard recovery",
							},
							ctx,
						)
					: await cd.promotions.promote(
							{
								freightId,
								idempotencyKey: key,
								targets: [campId],
								driverOnly: true,
								...review.rollout,
								...(sourceCampId && { sourceCampId }),
							},
							ctx,
						);
				if (!outcome.ok) return unavailable();
				return (await receipt())?.evidenceDigest ?? unavailable();
			});
		},
		reconcile(ref, lease, ctx) {
			return run(ref, ctx, () => reconcile(ref, lease, ctx));
		},
	};
}
