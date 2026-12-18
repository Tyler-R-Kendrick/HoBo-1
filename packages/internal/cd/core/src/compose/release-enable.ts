import type { DurableEventStore } from "@hobo/core";
import { parseDigest, sha256Digest } from "../artifacts/digest.js";
import { canonicalJson } from "../freight/canonical.js";
import { isJsonNumber, isJsonObject, stringAt } from "../freight/json.js";
import { refuse } from "../freight/reasons.js";
import type { CdContext, Digest, Outcome } from "../ports.js";
import {
	hasReviewedIdentity,
	type ReviewedPlan,
} from "../promotion/release-plan.js";
import type { OperationProvider } from "../reconcile/release-operations.js";
import type { ReleaseControllerPorts } from "../rollout/release-controller.js";
import type { RecoveryPorts } from "../rollout/release-recovery.js";
import {
	type ReleaseReaderMode,
	selectReleaseReader,
	type UpgradeCheckpoint,
} from "./release-upgrade.js";

const modes = ["off", "shadow", "enabled", "stopped"] as const;
export type ReleaseMode = (typeof modes)[number];
type Step = ReviewedPlan["assignments"][number];
export type ReleaseCohort = Readonly<{
	tenant: string;
	app: string;
	targetId: Digest;
	capability: string;
}>;
export type ReleaseGateChange = Readonly<{
	cohort: ReleaseCohort;
	expectedVersion: number;
	mode: ReleaseMode;
	approval: Digest;
	comparison?: Digest;
}>;
type GateState = Readonly<{
	version: number;
	mode: ReleaseMode;
	changedAt: number;
	comparison?: Digest;
}>;
type WorkerGrant = Readonly<{
	version: number;
	expiresAt: number;
	workerVersion: number;
	approvedAt: number;
	decision: Digest;
}>;
export interface ReleaseGateDeps {
	readonly tenant: string;
	readonly store: Pick<DurableEventStore, "read" | "append">;
	changeAuthority(
		input: ReleaseGateChange,
		ctx: CdContext,
	): Promise<
		| Readonly<{
				proposer: Digest;
				approver: Digest;
				approvedAt: number;
				expiresAt: number;
		  }>
		| undefined
	>;
	grant(
		cohort: ReleaseCohort,
		plan: ReviewedPlan,
		step: Step,
		action: "forward" | "recover" | "inspect",
		ctx: CdContext,
	): Promise<WorkerGrant | undefined>;
	migration(
		cohort: ReleaseCohort,
	): Promise<
		Readonly<{ projection: UpgradeCheckpoint; reader: ReleaseReaderMode }>
	>;
}
const blocked = () =>
	refuse(
		"REVOKED",
		"Release capability unavailable",
		"Review the current gate, migration status and independent approval",
	);
const conflict = () =>
	refuse(
		"CONFLICT",
		"Gate revision changed",
		"Inspect current policy before resubmission",
	);
const scope = (c: ReleaseCohort) =>
	sha256Digest(
		new TextEncoder().encode(
			canonicalJson([c.tenant, c.app, c.targetId, c.capability]),
		),
	);
const stream = (c: ReleaseCohort) => "cd-release-enable-" + scope(c);
const denied = () => new Error("Release capability blocked");
const off: GateState = Object.freeze({ version: 0, mode: "off", changedAt: 0 });
const modeOf = (name: string | undefined) => modes.find((m) => m === name);

export function createReleaseEnablement(d: ReleaseGateDeps) {
	const within = (cohort: ReleaseCohort, ctx: CdContext) =>
		!!d.tenant &&
		ctx.tenant === d.tenant &&
		cohort.tenant === ctx.tenant &&
		!!cohort.app &&
		!!cohort.capability &&
		!!parseDigest(cohort.targetId);
	async function read(cohort: ReleaseCohort) {
		let state = off;
		let seq = 0;
		const approvals = new Set<string>();
		for await (const event of d.store.read(stream(cohort))) {
			const { data } = event;
			if (
				event.tenant !== d.tenant ||
				event.v !== 1 ||
				event.seq !== ++seq ||
				!isJsonObject(data) ||
				data.cohort !== scope(cohort)
			)
				throw denied();
			if (event.type === "release.WriteAdmitted") {
				if (
					data.version !== state.version ||
					!parseDigest(stringAt(data, "decision") ?? "") ||
					!parseDigest(stringAt(data, "operationId") ?? "")
				)
					throw denied();
				continue;
			}
			const mode = modeOf(stringAt(data, "mode"));
			const comparison = parseDigest(stringAt(data, "comparison") ?? "");
			const approval = parseDigest(stringAt(data, "approval") ?? "");
			if (
				event.type !== "release.GateChanged" ||
				!mode ||
				(data.comparison !== undefined && !comparison) ||
				!approval ||
				approvals.has(approval) ||
				data.version !== state.version + 1 ||
				!isJsonNumber(data.at) ||
				!Number.isSafeInteger(data.at) ||
				data.at < state.changedAt
			)
				throw denied();
			approvals.add(approval);
			state = {
				mode,
				version: state.version + 1,
				changedAt: data.at,
				...(comparison ? { comparison } : undefined),
			};
		}
		return { state, seq, approvals };
	}
	async function observe(
		cohort: ReleaseCohort,
		ctx: CdContext,
	): Promise<GateState> {
		if (!within(cohort, ctx)) return off;
		try {
			return (await read(cohort)).state;
		} catch {
			return off;
		}
	}
	async function change(
		input: ReleaseGateChange,
		ctx: CdContext,
	): Promise<Outcome<GateState>> {
		const { cohort, expectedVersion, approval, mode } = input;
		if (
			!within(cohort, ctx) ||
			!modeOf(mode) ||
			(input.comparison !== undefined && !parseDigest(input.comparison)) ||
			!parseDigest(approval)
		)
			return blocked();
		try {
			const { state, seq, approvals } = await read(cohort);
			if (state.version !== expectedVersion || approvals.has(approval))
				return conflict();
			const proof = await d.changeAuthority(input, ctx);
			const at = ctx.now();
			if (
				!proof ||
				!parseDigest(proof.approver) ||
				!parseDigest(proof.proposer) ||
				proof.proposer === proof.approver ||
				![proof.approvedAt, proof.expiresAt, at].every(Number.isSafeInteger) ||
				at >= proof.expiresAt ||
				proof.approvedAt > at ||
				proof.approvedAt < state.changedAt ||
				(state.mode === "stopped" &&
					mode !== "stopped" &&
					proof.approvedAt <= state.changedAt)
			)
				return blocked();
			const version = expectedVersion + 1;
			const committed = await d.store.append(
				stream(cohort),
				[
					{
						type: "release.GateChanged",
						data: {
							version,
							mode,
							at,
							...(input.comparison
								? { comparison: input.comparison }
								: undefined),
							approval,
							cohort: scope(cohort),
							proposer: proof.proposer,
							approver: proof.approver,
						},
					},
				],
				{ expectedSeq: seq, tenant: d.tenant, actor: ctx.principal },
			);
			if (committed.appended.length !== 1) return conflict();
			return {
				ok: true,
				value: {
					mode,
					version,
					changedAt: at,
					...(input.comparison ? { comparison: input.comparison } : undefined),
				},
			};
		} catch {
			return blocked();
		}
	}
	async function check(
		plan: ReviewedPlan,
		step: Step,
		action: "forward" | "recover" | "inspect" | "simulate",
		ctx: CdContext,
	) {
		const cohort = {
			tenant: plan.tenant,
			app: plan.app,
			targetId: step.targetId,
			capability: step.operation,
		};
		if (
			!within(cohort, ctx) ||
			!plan.assignments.includes(step) ||
			!hasReviewedIdentity(plan) ||
			ctx.signal?.aborted
		)
			throw denied();
		const permission = await d.grant(
			cohort,
			plan,
			step,
			action === "simulate" ? "forward" : action,
			ctx,
		);
		if (
			!permission ||
			!parseDigest(permission.decision) ||
			!Number.isSafeInteger(permission.expiresAt) ||
			!Number.isSafeInteger(permission.approvedAt)
		)
			throw denied();
		if (action !== "inspect") {
			const { projection, reader } = await d.migration(cohort);
			const selected = selectReleaseReader(projection, reader);
			if (
				permission.workerVersion !== 2 ||
				projection.tenant !== ctx.tenant ||
				!selected.ok ||
				(action === "simulate"
					? reader.mode === "legacy"
					: !selected.value.write)
			)
				throw denied();
		}
		const { state, seq } = await read(cohort);
		const now = ctx.now();
		if (
			!hasReviewedIdentity(plan) ||
			permission.version !== state.version ||
			now >= permission.expiresAt ||
			permission.approvedAt > now ||
			ctx.signal?.aborted
		)
			throw denied();
		if (action === "simulate" && state.mode !== "shadow") throw denied();
		if (action === "forward" && state.mode !== "enabled") throw denied();
		if (
			action === "recover" &&
			state.mode !== "enabled" &&
			state.mode !== "stopped"
		)
			throw denied();
		if (
			action !== "inspect" &&
			(permission.approvedAt < state.changedAt ||
				now >= plan.expiresAt ||
				(state.mode === "stopped" && permission.approvedAt === state.changedAt))
		)
			throw denied();
		return { cohort, state, seq, decision: permission.decision };
	}
	async function simulate(
		plan: ReviewedPlan,
		step: Step,
		ctx: CdContext,
	): Promise<
		Outcome<Readonly<{ version: number; decision: Digest; comparison: Digest }>>
	> {
		try {
			const { cohort, state, decision } = await check(
				plan,
				step,
				"simulate",
				ctx,
			);
			const comparison = sha256Digest(
				new TextEncoder().encode(
					canonicalJson([
						scope(cohort),
						state.version,
						plan.planDigest,
						step.stepId,
						decision,
					]),
				),
			);
			return {
				ok: true,
				value: { version: state.version, decision, comparison },
			};
		} catch {
			return blocked();
		}
	}
	function protect(
		plan: ReviewedPlan,
		step: Step,
		provider: OperationProvider,
		action: "forward" | "recover",
	): OperationProvider {
		return {
			idempotent: provider.idempotent,
			observe: async (ref, ctx) => {
				await check(plan, step, "inspect", ctx);
				return provider.observe(ref, ctx);
			},
			send: async (ref, ctx) => {
				const { cohort, state, seq, decision } = await check(
					plan,
					step,
					action,
					ctx,
				);
				const logged = await d.store.append(
					stream(cohort),
					[
						{
							type: "release.WriteAdmitted",
							data: {
								cohort: scope(cohort),
								decision,
								version: state.version,
								operationId: ref.operationId,
								action,
							},
						},
					],
					{ expectedSeq: seq, tenant: d.tenant, actor: ctx.principal },
				);
				if (logged.appended.length !== 1) throw denied();
				const live = await check(plan, step, action, ctx);
				if (live.state.version !== state.version || live.decision !== decision)
					throw denied();
				return provider.send(ref, ctx);
			},
		};
	}
	function controller(
		plan: ReviewedPlan,
		ports: ReleaseControllerPorts,
	): ReleaseControllerPorts {
		if (ports.tenant !== d.tenant || plan.tenant !== d.tenant) throw denied();
		return {
			...ports,
			lease: async (step, ctx) => {
				await check(plan, step, "forward", ctx);
				return ports.lease(step, ctx);
			},
			provider: (step) => protect(plan, step, ports.provider(step), "forward"),
		};
	}
	function recovery(plan: ReviewedPlan, ports: RecoveryPorts): RecoveryPorts {
		if (ports.tenant !== d.tenant || plan.tenant !== d.tenant) throw denied();
		return {
			...ports,
			provider: (step, version) =>
				protect(plan, step, ports.provider(step, version), "recover"),
		};
	}
	return { observe, change, simulate, controller, recovery };
}
