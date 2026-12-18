import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import {
	type ArtifactStore,
	type CdContext,
	type Digest,
	type RealizeInput,
	type Realizer,
	ReconcileObservationRecordSchema,
	ReconcileStatus,
} from "@hobo/cd-core";
import {
	type ReleaseContentTransport,
	type ReleaseSelection,
	stageReleaseContent,
} from "@hobo/cd-core/agent";
import { parseDigest, sha256Digest } from "@hobo/cd-core/artifacts";
import type { RecoveryCandidate } from "@hobo/cd-core/rollout";
import {
	APPLICATION_PORT,
	APPLICATION_PROVIDER,
	type ApplicationSpec,
	validateApplication,
} from "./cd-application.js";
import {
	checkMachine,
	installMachine,
	type MachineAuthority,
	type MachineTarget,
	machineTarget,
	systemServices,
} from "./cd-machine.js";
import { checkMachineCapacity, readState } from "./cd-machine-files.js";
import type { MachineServices } from "./cd-machine-service.js";

export type MachineAssignment = Readonly<{
	tenant: string;
	reconcilerId: string;
	targetId: Digest;
	freight: Digest;
	spec: ApplicationSpec;
	selection: ReleaseSelection;
	target: MachineTarget;
}>;
export type MachineAgentHost = Readonly<{
	review(
		input: RealizeInput,
		ctx: CdContext,
	): Promise<MachineAssignment | undefined>;
	holds(
		assignment: MachineAssignment,
		input: RealizeInput,
		ctx: CdContext,
	): Promise<boolean>;
	serviceAllowed(
		assignment: MachineAssignment,
		ctx: CdContext,
	): Promise<boolean>;
	approvedRecovery(
		assignment: MachineAssignment,
		freight: string,
		ctx: CdContext,
	): Promise<RecoveryCandidate | undefined>;
	services?: MachineServices;
	checkpoint?: MachineAuthority["checkpoint"];
}>;

export async function reconcileMachine(
	host: MachineAgentHost,
	transport: ReleaseContentTransport,
	store: Pick<ArtifactStore, "put" | "get">,
	input: RealizeInput,
	ctx: CdContext,
	write: boolean,
) {
	const source = await host.review(input, ctx);
	if (!source) throw new Error("Machine assignment unavailable.");
	const assignment = structuredClone(source);
	const { desired, resolved, campId, reconcilerId, signal } = input;
	const { selection, freight } = assignment;
	const target = machineTarget.parse(assignment.target);
	const spec = validateApplication(assignment.spec);
	const resource = resolved.plan.resources[0];
	const first = selection.files[0];
	if (
		!first ||
		!resource ||
		spec.requirement ||
		spec.migrationId ||
		spec.services ||
		!ctx.tenant ||
		ctx.tenant !== assignment.tenant ||
		desired.tenant !== ctx.tenant ||
		resolved.tenant !== ctx.tenant ||
		!parseDigest(assignment.targetId) ||
		!parseDigest(freight) ||
		!parseDigest(selection.releaseId) ||
		assignment.reconcilerId !== reconcilerId ||
		desired.campId !== campId ||
		resolved.campId !== campId ||
		selection.campId !== campId ||
		selection.setId !== desired.setId ||
		freight !== desired.freightId ||
		resolved.plan.resources.length !== 1 ||
		resource.provider !== APPLICATION_PROVIDER ||
		resource.name !== "application" ||
		(resource.productId !== undefined &&
			resource.productId !== APPLICATION_PORT) ||
		selection.files.length !== spec.files.length ||
		selection.files.some((f) => !spec.files.includes(f.path))
	)
		throw new Error("Unbound machine release.");
	const current = async () => {
		signal.throwIfAborted();
		if (
			!(await host.holds(assignment, input, ctx)) ||
			(target.service && !(await host.serviceAllowed(assignment, ctx)))
		)
			return false;
		const proof = await transport.requestRange({
			tenant: ctx.tenant,
			campId,
			setId: desired.setId,
			releaseId: selection.releaseId,
			...first,
			offset: 0,
			length: Math.min(first.size, 1),
		});
		return proof.ok && proof.value.expiresAt > ctx.now();
	};
	if (!(await current()))
		throw new Error("Machine lease or enrollment expired.");
	const owner = JSON.stringify([ctx.tenant, campId, spec.bindle]);
	const services = host.services ?? systemServices;
	await checkMachine(
		target,
		spec,
		{ owner, freight, fence: input.fence },
		services,
		true,
	);
	const previous = await readState(join(target.root, "active.json"), owner);
	if (BigInt(previous.fence) > input.fence)
		throw new Error("Stale installation fence.");
	const missing = [];
	for (const file of selection.files) {
		const bytes = await store.get(file.digest);
		if (!bytes) missing.push(file);
		else if (bytes.length !== file.size || sha256Digest(bytes) !== file.digest)
			throw new Error("Invalid cached machine content.");
	}
	const cachedPredecessor =
		spec.kind === "static" &&
		previous.predecessor?.freight === freight &&
		missing.length === 0;
	if (write && previous.active?.freight !== freight && !cachedPredecessor)
		await checkMachineCapacity(
			target.root,
			selection.files,
			target.stagingBytes,
		);
	if (write && missing.length) {
		const staged = await stageReleaseContent(
			transport,
			store,
			{ ...selection, files: missing },
			{
				...ctx,
				signal,
			},
		);
		if (!staged.ok) throw new Error("Release content unavailable.");
	}
	const files = new Map<string, Uint8Array>();
	for (const file of selection.files) {
		const bytes = await store.get(file.digest);
		if (
			!bytes ||
			bytes.byteLength !== file.size ||
			sha256Digest(bytes) !== file.digest
		)
			throw new Error("Invalid cached machine content.");
		files.set(file.path, bytes);
	}
	const entry = files.get(spec.entry);
	if (!entry) throw new Error("Missing machine entry.");
	const installed = await installMachine(
		target,
		{
			app: { spec, files, entry },
			owner,
			freight,
			fence: input.fence,
			signal,
			write,
		},
		services,
		{
			current,
			...(host.checkpoint ? { checkpoint: host.checkpoint } : undefined),
			async restore(previous) {
				const candidate = await host.approvedRecovery(
					assignment,
					previous,
					ctx,
				);
				return (
					!!candidate &&
					candidate.tenant === ctx.tenant &&
					candidate.targetId === assignment.targetId &&
					candidate.revision === previous &&
					candidate.signerValid === true &&
					(candidate.subject.kind === "revision"
						? candidate.subject.immutable &&
							candidate.subject.revision === previous &&
							candidate.subject.availableUntil > ctx.now()
						: candidate.subject.digest === candidate.subject.retained.digest) &&
					!!parseDigest(candidate.healthProof) &&
					candidate.healthyAt > 0 &&
					candidate.healthyAt <= ctx.now()
				);
			},
		},
	);
	return { installed, serving: installed && !!target.service, freight };
}

export function machineAgentRealizer(
	host: MachineAgentHost,
	transport: ReleaseContentTransport,
	store: Pick<ArtifactStore, "put" | "get">,
): Realizer {
	async function pass(input: RealizeInput, ctx: CdContext, write: boolean) {
		const identity = {
			campId: input.campId,
			setId: input.desired.setId,
			reconcilerId: input.reconcilerId,
			fenceToken: String(input.fence),
			observedAt: new Date(ctx.now()).toISOString(),
		};
		try {
			const observed = await reconcileMachine(
				host,
				transport,
				store,
				input,
				ctx,
				write,
			);
			return create(ReconcileObservationRecordSchema, {
				...identity,
				status: observed.installed
					? ReconcileStatus.CONVERGED
					: ReconcileStatus.CONVERGING,
				resources: observed.installed
					? [
							{
								resource: "application",
								kind: observed.serving ? "service" : "installed",
								physicalId: observed.freight,
								healthy: observed.serving,
							},
						]
					: [],
			});
		} catch {
			return create(ReconcileObservationRecordSchema, {
				...identity,
				status: ReconcileStatus.BLOCKED,
				reasons: [
					{
						code: "catalog-binding-invalid",
						message: "Machine verification or activation failed.",
						remediation:
							"Check enrollment, lease, retained content and supervisor health.",
					},
				],
			});
		}
	}
	return {
		converge: (input, ctx) => pass(input, ctx, true),
		observe: (input, ctx) => pass(input, ctx, false),
	};
}
