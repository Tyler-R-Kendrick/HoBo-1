// Orchestrator realizer (D6, WP7). Resource-graph changes of a Set go through
// `runOrchestrator` (ResourceActors under ActorHost leases, choreographed
// compensation) behind a workload-attested apply. Rebuilt from the deleted
// `@hobo/cloud` CD plane without its defects:
//   - C3: nothing is fabricated. No simulated outputs, no injected health,
//     no fixture attestor: the attestor, executor and broker are injected, and
//     an unattestable worker blocks with a typed reason.
//   - C4: a rollback Set is an ordinary Set. The realizer diffs the desired
//     resources against what it realized (its fenced ledger) and re-applies
//     exactly the changed nodes, so the predecessor Set is re-applied.
// Only changed nodes reconcile: unchanged resources are skipped, removed ones
// are destroyed in reverse order (except those the reconciler asks to keep on
// departure), and the ledger records the realized state only after the
// orchestrator reports the deployment deployed.
import { createHash } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import {
	destroyResource,
	type IacProvider,
	iacProgramFor,
	type OrchestratorDeps,
	type ResolvedDeploymentSet,
	type ResourcePlan,
	runOrchestrator,
} from "@hobo/control-plane";
import type { EventStore, JsonObject, PrincipalRef } from "@hobo/core";
import {
	type AttestationDocument,
	type LaunchMeasurement,
	verifyWorkloadAttestation,
} from "@hobo/identity-core";
import {
	type ReasonRecord,
	type ReconcileObservationRecord,
	ReconcileObservationRecordSchema,
	ReconcileStatus,
	type ResourceObservation,
	ResourceObservationSchema,
} from "../_generated/cd_pb.js";
import type { CdContext, RealizeInput, Realizer } from "../ports.js";
import { keepOf } from "../reconcile/departure.js";
import { reason } from "../reconcile/errors.js";
import { stableJson } from "../reconcile/json.js";

export const ORCHESTRATOR_LEDGER = Object.freeze({
	stream: (campId: string) => `cd-realizer-graph-${campId}`,
	realized: "cd.realizer.GraphRealized",
} as const);

/** The host attestor shape `@hobo/identity` attestors implement. */
export type HostAttestor = Readonly<{
	createDocument(input: {
		launchMeasurement: LaunchMeasurement;
		claimed?: JsonObject;
	}): Promise<AttestationDocument>;
	publicKeys(): readonly Readonly<{
		hostId: string;
		keyId: string;
		verificationKey: string;
	}>[];
}>;

export type OrchestratorRealizerDeps = Pick<
	OrchestratorDeps,
	"actorHost" | "executor" | "broker"
> & {
	readonly store: EventStore;
	readonly tenant: string;
	readonly attestor: HostAttestor;
	readonly hostId: string;
	readonly isolationTier?: string;
	readonly refresh?: Pick<IacProvider, "refresh">;
	readonly now: () => number;
	/** Lifetime of one apply attestation; default 5 minutes. */
	readonly attestationTtlMs?: number;
};

type LedgerEntry = Readonly<{
	hash: string;
	deploymentId: string;
	kind: string;
	plan: ResourcePlan;
}>;

type Ledger = Readonly<{
	setId: string;
	resources: Readonly<Record<string, LedgerEntry>>;
	order: readonly string[];
	seq: number;
}>;

const EMPTY_LEDGER: Ledger = Object.freeze({
	setId: "",
	resources: {},
	order: [],
	seq: 0,
});

export function resourceNodeHash(
	resolved: ResolvedDeploymentSet,
	resource: ResourcePlan,
): string {
	const match = resolved.matches.find((m) => m.resource === resource.name);
	const body = stableJson({
		name: resource.name,
		port: resource.port,
		provider: match?.providerId ?? resource.provider,
		deps: [...resource.deps].sort(),
		strategy: resource.strategy ?? "",
		region: resource.region ?? "",
		productId: resource.productId ?? "",
		realizationParameters: resource.realizationParameters ?? {},
	});
	return `sha256:${createHash("sha256").update(body).digest("hex")}`;
}

export function diffGraph(
	ledger: Pick<Ledger, "resources">,
	resolved: ResolvedDeploymentSet,
	keep: ReadonlySet<string> = new Set(),
): Readonly<{
	changed: readonly ResourcePlan[];
	unchanged: readonly string[];
	removed: readonly string[];
}> {
	const changed: ResourcePlan[] = [];
	const unchanged: string[] = [];
	const declared = new Set<string>();
	for (const resource of resolved.plan.resources) {
		declared.add(resource.name);
		const hash = resourceNodeHash(resolved, resource);
		if (ledger.resources[resource.name]?.hash === hash)
			unchanged.push(resource.name);
		else changed.push(resource);
	}
	const removed = Object.keys(ledger.resources)
		.filter((name) => !declared.has(name) && !keep.has(name))
		.sort();
	return Object.freeze({ changed, unchanged, removed });
}

function blocked(
	input: RealizeInput,
	reasons: readonly ReasonRecord[],
	setId = "",
): ReconcileObservationRecord {
	return create(ReconcileObservationRecordSchema, {
		campId: input.campId,
		setId,
		reconcilerId: input.reconcilerId,
		fenceToken: input.fence.toString(10),
		status: ReconcileStatus.BLOCKED,
		reasons: [...reasons],
	});
}

export class RealizeExecFailed extends Error {
	readonly resourceId: string;
	readonly classification: string;
	constructor(resourceId: string, classification: string, why: string) {
		super(`${resourceId}: ${classification} exec failure: ${why}`);
		this.name = "RealizeExecFailed";
		this.resourceId = resourceId;
		this.classification = classification;
	}
}

function withExecutorRun(
	executor: OrchestratorDeps["executor"],
	run: OrchestratorDeps["executor"]["run"],
): OrchestratorDeps["executor"] {
	const wrapped =
		executor.driver === undefined ? { run } : { run, driver: executor.driver };
	return wrapped;
}

export function failFastExecutor(
	executor: OrchestratorDeps["executor"],
): OrchestratorDeps["executor"] {
	return withExecutorRun(executor, async (program, credential, options) => {
		const result = await executor.run(program, credential, options);
		if (result.status === "failed")
			throw new RealizeExecFailed(
				program.resourceId,
				result.classification,
				result.reason,
			);
		return result;
	});
}

export function createOrchestratorRealizer(
	d: OrchestratorRealizerDeps,
): Realizer {
	const ttl = d.attestationTtlMs ?? 300_000;
	const executor = failFastExecutor(d.executor);

	async function readLedger(campId: string): Promise<Ledger> {
		let out = EMPTY_LEDGER;
		for await (const event of d.store.read(
			ORCHESTRATOR_LEDGER.stream(campId),
		)) {
			if (event.type !== ORCHESTRATOR_LEDGER.realized) continue;
			const data = event.data as {
				setId: string;
				resources: Record<string, LedgerEntry>;
				order: string[];
			};
			out = {
				setId: data.setId,
				resources: data.resources,
				order: data.order,
				seq: event.seq,
			};
		}
		return out;
	}

	async function writeLedger(
		input: RealizeInput,
		previous: Ledger,
		resources: ReadonlyMap<string, LedgerEntry>,
		order: readonly string[],
		actor: PrincipalRef,
	): Promise<void> {
		await d.store.append(
			ORCHESTRATOR_LEDGER.stream(input.campId),
			[
				{
					type: ORCHESTRATOR_LEDGER.realized,
					data: {
						setId: input.desired.setId,
						resources: Object.fromEntries(resources),
						order: [...order],
					},
					meta: {
						idempotencyKey: `${input.campId}:${input.desired.setId}:${input.fence}`,
					},
				},
			],
			{
				expectedSeq: previous.seq,
				actor,
				tenant: d.tenant,
				fenceToken: input.fence,
			},
		);
	}

	async function attest(
		input: RealizeInput,
		nowMs: number,
	): Promise<ReasonRecord | undefined> {
		const runId = `${input.campId}:${input.desired.setId}:${input.fence}`;
		const launchMeasurement: LaunchMeasurement = {
			runId,
			tenant: d.tenant,
			parentPrincipal: {
				kind: "service",
				id: `cd-reconciler:${input.reconcilerId}`,
			},
			codeVersion: {
				digest: input.resolved.planHash,
				version: input.desired.setId,
			},
			componentImageDigest: input.resolved.contentHash,
			hostId: d.hostId,
			issuedAt: new Date(nowMs).toISOString(),
			expiresAt: new Date(nowMs + ttl).toISOString(),
			nonce: createHash("sha256").update(runId).digest("hex"),
			isolationTier: d.isolationTier ?? "in-process",
		};
		try {
			const document = await d.attestor.createDocument({
				launchMeasurement,
				claimed: {
					tenant: d.tenant,
					setId: input.desired.setId,
					campId: input.campId,
				},
			});
			const verdict = verifyWorkloadAttestation(document, {
				knownImageDigests: [input.resolved.contentHash],
				hostPublicKeys: d.attestor.publicKeys(),
				now: new Date(nowMs).toISOString(),
			});
			if (verdict.state === "attested") return undefined;
			return reason("attestation-refused", verdict.reason, input.campId);
		} catch {
			return reason(
				"attestation-refused",
				"The apply worker could not be attested.",
				input.campId,
			);
		}
	}

	async function observe(
		input: RealizeInput,
		_ctx: CdContext,
	): Promise<ReconcileObservationRecord> {
		const ledger = await readLedger(input.campId);
		const keep = keepOf(input);
		const diff = diffGraph(ledger, input.resolved, keep);
		const resources: ResourceObservation[] = [];
		let drifted = false;
		for (const name of Object.keys(ledger.resources).sort()) {
			const entry = ledger.resources[name];
			if (!entry) continue;
			let driftKind = "";
			if (d.refresh) {
				const plan = entry.plan;
				const report = await d.refresh.refresh(
					iacProgramFor(
						entry.deploymentId,
						plan,
						"preview",
						d.tenant,
						d.executor.driver,
					),
				);
				if (report.drift) {
					driftKind = "modified";
					drifted = true;
				}
			}
			resources.push(
				create(ResourceObservationSchema, {
					resource: name,
					physicalId: `${entry.deploymentId}/${name}`,
					outputsHash: entry.hash,
					healthy: driftKind === "",
					driftKind,
					kind: entry.kind,
				}),
			);
		}
		const converged =
			ledger.setId !== "" &&
			diff.changed.length === 0 &&
			diff.removed.length === 0;
		return create(ReconcileObservationRecordSchema, {
			campId: input.campId,
			setId: converged ? input.desired.setId : ledger.setId,
			reconcilerId: input.reconcilerId,
			fenceToken: input.fence.toString(10),
			status: !converged
				? ReconcileStatus.CONVERGING
				: drifted
					? ReconcileStatus.DRIFTED
					: ReconcileStatus.CONVERGED,
			resources,
		});
	}

	return Object.freeze({
		observe,
		async converge(
			input: RealizeInput,
			ctx: CdContext,
		): Promise<ReconcileObservationRecord> {
			if (
				input.resolved.contentHash !== input.desired.contentHash ||
				input.resolved.campId !== input.campId
			)
				return blocked(input, [
					reason(
						"resolved-set-mismatch",
						`resolved set ${input.resolved.contentHash} for ${input.resolved.campId} does not match Set ${input.desired.setId}`,
						input.desired.setId,
					),
				]);
			const head = d.store.getStreamHead?.(
				ORCHESTRATOR_LEDGER.stream(input.campId),
			);
			if (head && head.ownerEpoch > input.fence)
				return blocked(input, [
					reason(
						"stale-fence",
						`ledger is fenced at ${head.ownerEpoch}, this pass holds ${input.fence}`,
						input.campId,
					),
				]);
			const refused = await attest(input, ctx.now());
			if (refused) return blocked(input, [refused]);
			const actor: PrincipalRef = {
				kind: "service",
				id: `cd-reconciler:${input.reconcilerId}`,
			};
			const ledger = await readLedger(input.campId);
			const keep = keepOf(input);
			const diff = diffGraph(ledger, input.resolved, keep);
			const deploymentId = `cd.${input.campId}.${input.desired.setId}`;
			const next = new Map<string, LedgerEntry>(
				Object.entries(ledger.resources),
			);
			try {
				if (diff.changed.length > 0) {
					const changedNames = new Set(diff.changed.map((r) => r.name));
					const fullResources = new Map(diff.changed.map((r) => [r.name, r]));
					const subset = diff.changed.map((r) => ({
						...r,
						deps: r.deps.filter((dep) => changedNames.has(dep)),
					}));
					const fullSpecExecutor = withExecutorRun(
						executor,
						(program, credential, options) => {
							const resource = fullResources.get(program.resourceId);
							return executor.run(
								resource
									? { ...program, resource: structuredClone(resource) }
									: program,
								credential,
								options,
							);
						},
					);
					const result = await runOrchestrator(
						{
							store: d.store,
							actorHost: d.actorHost,
							executor: fullSpecExecutor,
							broker: d.broker,
						},
						{
							...input.resolved.plan,
							resources: subset,
							dependencyOrder: input.resolved.plan.dependencyOrder.filter((n) =>
								changedNames.has(n),
							),
						},
						deploymentId,
						{ tenant: d.tenant, actor, correlationId: input.desired.setId },
					);
					if (result.status !== "deployed")
						return blocked(
							input,
							[
								reason(
									result.status === "waiting"
										? "realize-failed"
										: "realize-blocked",
									`orchestrator ${result.status}${result.compensation ? ` (${result.compensation.status})` : ""}`,
									input.campId,
								),
							],
							ledger.setId,
						);
					for (const resource of diff.changed)
						next.set(resource.name, {
							hash: resourceNodeHash(input.resolved, resource),
							deploymentId,
							kind: resource.port,
							plan: structuredClone(resource),
						});
				}
				const order = ledger.order.length > 0 ? ledger.order : [];
				const removeOrder = [...diff.removed].sort(
					(a, b) => order.indexOf(b) - order.indexOf(a),
				);
				for (const name of removeOrder) {
					const entry = ledger.resources[name];
					if (!entry) continue;
					const plan = entry.plan;
					const destroyed = await destroyResource(
						{
							store: d.store,
							actorHost: d.actorHost,
							executor,
							broker: d.broker,
						},
						plan,
						{ deploymentId: entry.deploymentId, tenant: d.tenant, actor },
					);
					if (destroyed.kind === "failed")
						return blocked(
							input,
							[
								reason(
									"realize-failed",
									"The resource could not be destroyed.",
									name,
								),
							],
							ledger.setId,
						);
					next.delete(name);
				}
			} catch {
				return blocked(
					input,
					[
						reason(
							"realize-failed",
							"The orchestrator could not complete the operation.",
							input.campId,
						),
					],
					ledger.setId,
				);
			}
			const order = [
				...input.resolved.plan.dependencyOrder,
				...[...next.keys()].filter(
					(n) => !input.resolved.plan.dependencyOrder.includes(n),
				),
			];
			await writeLedger(input, ledger, next, order, actor);
			return observe(input, ctx);
		},
	} satisfies Realizer);
}
