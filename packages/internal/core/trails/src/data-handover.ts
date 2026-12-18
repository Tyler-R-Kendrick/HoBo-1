/** Durable cross-Yard handoff, backed by data-core's single-authority copy. */
import { createHash } from "node:crypto";
import {
	type CopyMigrationOptions,
	canonicalEncode,
	type EngineBinding,
	foldMigration,
	getPattern,
	isJsonString,
	type MigrationJournal,
	type PolicyVerdict,
	parseDatasetSchema,
	runOfflineCopy,
	runSnapshotAndTail,
} from "@hobo/data-core";
import { assertFencedHandoverFlip } from "./data-handover-router.js";
import type {
	DataMigrationJournal,
	MigrationFact,
} from "./migration-executor.js";

// The engine remains opaque at the Trails boundary. The existing data-engine
// SDK binding supplies the actual ports; Trails does not re-export its types.
/* oxlint-disable anti-slop/no-unknown-returns -- Trails intentionally seals the data-engine SDK boundary: concrete engine ports own their results and data-core validates and consumes them. */
export interface HandoverEngine {
	readonly declaration: Readonly<{ engine: string; fenceEnforcement: string }>;
	readonly datasets: Readonly<{
		ensureDataset: (...args: never[]) => unknown;
		describeDataset: (...args: never[]) => unknown;
	}>;
	readonly records: Readonly<{
		write: (...args: never[]) => unknown;
		read: (...args: never[]) => unknown;
	}>;
	readonly snapshot?: object;
	readonly capture?: object;
	readonly apply?: object;
	readonly verify?: object;
	readonly fence?: object;
	readonly retire?: object;
	readonly nativeTransfer?: object;
	close: (...args: never[]) => unknown;
}
/* oxlint-enable anti-slop/no-unknown-returns */

export type HandoverEndpoint = Readonly<{
	yard: string;
	provider: string;
	accountId: string;
	resourceId: string;
	engine: HandoverEngine;
}>;

export type HandoverSchema = Readonly<{
	contract: "hobo.dataset-schema/v1";
	name: string;
	version: number;
	keyFields: readonly string[];
	fields: readonly Readonly<{
		name: string;
		type:
			| "bool"
			| "int64"
			| "float64"
			| "decimal"
			| "string"
			| "bytes"
			| "timestamp"
			| "date"
			| "uuid"
			| "json"
			| "encrypted";
		nullable: boolean;
	}>[];
	open: boolean;
}>;

export type HandoverPhase =
	| "plan"
	| "gate"
	| "prepare"
	| "seed"
	| "converge"
	| "verify"
	| "shift-reads"
	| "fence-and-flip"
	| "soak"
	| "finalize";
export type HandoverRole =
	| "source"
	| "target"
	| "event-log"
	| "staging-artifact"
	| "relay"
	| "capture-log"
	| "rollback-snapshot"
	| "retiring-source"
	| "target-event-log";
export type HandoverVerdict = Readonly<{
	contract: "hobo.data-migration-policy-verdict/v1";
	ok: boolean;
	classification: "public" | "internal" | "pii" | "phi" | "pci" | "secret";
	findings: readonly Readonly<{
		code: string;
		point: string;
		role: HandoverRole | "path";
		detail: string;
		remediation: string;
	}>[];
	roles: readonly HandoverRole[];
	custodyDigest: `sha256:${string}`;
	evaluatedAt: string;
}>;

export type DataHandoverResult = Readonly<{
	migrationId: string;
	status: "completed" | "held" | "rolled-back" | "failed";
	phase: HandoverPhase;
	reason?: string;
	facts: readonly MigrationFact[];
}>;

export type DataHandoverInput = Readonly<{
	tenant: string;
	campId: string;
	setId: string;
	source: HandoverEndpoint;
	target: HandoverEndpoint;
	schema: HandoverSchema;
	scope: Readonly<{ dataset: string; tenant: string }>;
	journal: DataMigrationJournal;
	clock: () => string;
	/** Reauthorize the exact producer and consumer bindings, Junctions and Broker hold. */
	revalidate: (phase: HandoverPhase) => void | Promise<void>;
	policy: (phase: HandoverPhase) => HandoverVerdict | Promise<HandoverVerdict>;
	/** A receiver enrolled by createDurableHandoverRouter for this exact Camp and migration. */
	flipAuthority: (
		input: Readonly<{
			migrationId: string;
			head: number;
			direction: "to-source" | "to-target";
			fenceToken: string;
		}>,
	) => void | Promise<void>;
	/** Retirement occurs only when the independently observed soak says finalize. */
	soakDecision: () =>
		| "finalize"
		| "rollback"
		| "hold"
		| Promise<"finalize" | "rollback" | "hold">;
	pattern?: "snapshot-and-tail" | "offline-copy";
	pauseAfter?: HandoverPhase;
}>;

function endpointIdentity(endpoint: HandoverEndpoint): readonly string[] {
	return [
		endpoint.yard,
		endpoint.provider,
		endpoint.accountId,
		endpoint.resourceId,
		endpoint.engine.declaration.engine,
	];
}

/* oxlint-disable anti-slop/no-known-value-widening, anti-slop/no-object-parameters, anti-slop/no-reflect-get, anti-slop/no-reflect-apply, anti-slop/no-runtime-typeof -- The SDK engine has multiple independently owned dynamic ports. This proxy forwards every method with its original receiver and reauthorizes each forward dispatch; an empty target also respects frozen-port Proxy invariants. Data-core validates the engine contract. */
function guardedEngine(
	engine: HandoverEngine,
	revalidate: (call: string) => Promise<void>,
): EngineBinding {
	// Every engine call, including native operations, passes `revalidate`
	// immediately before dispatch. An
	// already-dispatched request still needs the engine's own fence and the
	// router's compare-and-set to reject a stale writer.
	const wrap = (value: object, port: string): object =>
		new Proxy(
			{},
			{
				get(_target, key) {
					const member = Reflect.get(value, key, value);
					if (typeof member !== "function") return member;
					return async (...args: never[]) => {
						await revalidate(`${port}.${String(key)}`);
						return Reflect.apply(member, value, args);
					};
				},
			},
		);
	const wrapped = new Proxy(
		{},
		{
			get(_target, key) {
				const member = Reflect.get(engine, key, engine);
				if (key === "declaration") return member;
				if (typeof member === "function")
					return async (...args: never[]) => {
						await revalidate(String(key));
						return Reflect.apply(member, engine, args);
					};
				return member !== null &&
					typeof member === "object" &&
					!Array.isArray(member)
					? wrap(member, String(key))
					: member;
			},
		},
	);
	// SAFETY: engine is an enrolled data-engine SDK binding; its opaque ports
	// are checked and consumed by data-core. The proxy preserves each call.
	return wrapped as EngineBinding;
}
/* oxlint-enable anti-slop/no-known-value-widening, anti-slop/no-object-parameters, anti-slop/no-reflect-get, anti-slop/no-reflect-apply, anti-slop/no-runtime-typeof */

type HandoverPlan = Omit<DataHandoverInput, "flipAuthority"> &
	Readonly<{
		receiverKeyId?: string;
		expectedGeneration?: number;
	}>;

function prepared(input: HandoverPlan) {
	const source = endpointIdentity(input.source),
		target = endpointIdentity(input.target);
	if (
		![input.tenant, input.campId, input.setId, ...source, ...target].every(
			(part) =>
				isJsonString(part) &&
				part.length > 0 &&
				part.length <= 512 &&
				!/\p{Cc}/u.test(part),
		) ||
		JSON.stringify(source) === JSON.stringify(target) ||
		(input.source.provider === input.target.provider &&
			input.source.accountId === input.target.accountId &&
			input.source.resourceId === input.target.resourceId) ||
		(input.source.yard === input.target.yard &&
			(input.source.provider !== input.target.provider ||
				input.source.accountId !== input.target.accountId)) ||
		input.scope.dataset !== input.schema.name ||
		(input.pattern !== undefined &&
			input.pattern !== "snapshot-and-tail" &&
			input.pattern !== "offline-copy") ||
		!(input.clock instanceof Function) ||
		!(input.journal?.load instanceof Function) ||
		!(input.journal?.append instanceof Function) ||
		!(input.revalidate instanceof Function) ||
		!(input.policy instanceof Function) ||
		!(input.soakDecision instanceof Function)
	)
		throw new Error(
			"data handover requires distinct scoped endpoints, a durable journal and authorized routing",
		);
	// Parse and snapshot the schema and scope before any asynchronous work, so
	// a caller cannot change the dataset after its identity was calculated.
	const schema = parseDatasetSchema(structuredClone(input.schema));
	const scope = Object.freeze({ ...input.scope });
	const pattern = input.pattern ?? "snapshot-and-tail";
	const material = canonicalEncode({
		tenant: input.tenant,
		campId: input.campId,
		setId: input.setId,
		...(input.receiverKeyId === undefined ||
		input.expectedGeneration === undefined
			? undefined
			: {
					receiverKeyId: input.receiverKeyId,
					expectedGeneration: input.expectedGeneration,
				}),
		source,
		target,
		schema: {
			contract: schema.contract,
			name: schema.name,
			version: schema.version,
			keyFields: schema.keyFields,
			fields: schema.fields.map((field) => ({
				name: field.name,
				type: field.type,
				nullable: field.nullable,
			})),
			open: schema.open,
		},
		scope,
		pattern,
	});
	const migrationId = `trail_${createHash("sha256").update(material).digest("hex")}`;
	return { source, target, schema, scope, pattern, migrationId };
}

export function dataHandoverId(input: HandoverPlan) {
	return prepared(input).migrationId;
}

/** Read the journal without starting or resuming any migration effects. */
export async function inspectDataHandover(
	input: HandoverPlan & Partial<Pick<DataHandoverInput, "flipAuthority">>,
): Promise<
	Readonly<{
		migrationId: string;
		status: "new" | "running" | "cutover-held" | "completed" | "blocked";
	}>
> {
	const { migrationId, pattern } = prepared(input);
	await input.revalidate("plan");
	const facts = await input.journal.load(migrationId);
	await input.revalidate("plan");
	if (facts.length === 0) return { migrationId, status: "new" };
	if (
		facts[0]?.type !== "migration.Planned" ||
		facts[0].data.pattern !== pattern ||
		facts.some((fact) => fact.data.migrationId !== migrationId)
	)
		throw new Error(
			"data handover journal is outside the approved migration scope",
		);
	// `migration.Planned` records plan; only the subsequent phases emit
	// `PhaseApplied` facts.
	const phases = getPattern(pattern).phases.slice(1);
	let last = -1;
	for (const fact of facts) {
		if (fact.type !== "migration.PhaseApplied") continue;
		const phase = phases.find((candidate) => candidate === fact.data.phase);
		const index = phase === undefined ? -1 : phases.indexOf(phase);
		if (index !== last + 1)
			throw new Error("data handover journal has an invalid phase sequence");
		last = index;
	}
	// SAFETY: the Trails journal is the same JSON fact structure used by data-core.
	const state = foldMigration(
		migrationId,
		facts as Parameters<typeof foldMigration>[1],
	);
	const cutovers = facts.filter((fact) => fact.type === "migration.CutOver");
	if (state.status === "completed") {
		if (
			facts.at(-1)?.type !== "migration.Completed" ||
			facts.filter((fact) => fact.type === "migration.Completed").length !==
				1 ||
			!state.cutOver ||
			state.rollbackDecided ||
			cutovers.length !== 1 ||
			!state.completedPhases.includes("finalize") ||
			last !== phases.length - 1
		)
			throw new Error(
				"completed handover lacks a verified cutover and finalization",
			);
		return { migrationId, status: "completed" };
	}
	if (
		state.status === "held" &&
		state.heldAt === "soak" &&
		state.cutOver &&
		!state.rollbackDecided &&
		cutovers.length === 1 &&
		state.completedPhases.includes("fence-and-flip")
	)
		return { migrationId, status: "cutover-held" };
	if (
		state.status === "rolled-back" ||
		state.status === "failed" ||
		state.rollbackDecided
	)
		return { migrationId, status: "blocked" };
	return { migrationId, status: "running" };
}

/** Execute or resume the same scoped migration; a different placement gets a different journal. */
export async function executeDataHandover(
	input: DataHandoverInput,
): Promise<DataHandoverResult> {
	const { source, target, schema, scope, pattern, migrationId } =
		prepared(input);
	assertFencedHandoverFlip(input.flipAuthority, {
		scope: {
			tenant: input.tenant,
			campId: input.campId,
			dataset: scope.dataset,
			scopeTenant: scope.tenant,
		},
		migrationId,
		source: {
			yard: input.source.yard,
			provider: input.source.provider,
			accountId: input.source.accountId,
			resourceId: input.source.resourceId,
		},
		target: {
			yard: input.target.yard,
			provider: input.target.provider,
			accountId: input.target.accountId,
			resourceId: input.target.resourceId,
		},
	});
	let phase: HandoverPhase = "plan";
	const revalidate = async () => {
		if (
			input.source.engine.declaration.engine !== source[4] ||
			input.target.engine.declaration.engine !== target[4]
		)
			throw new Error("data handover engine identity changed");
		await input.revalidate(phase);
	};
	const forward = async (_call: string) => {
		await revalidate();
	};
	const journal: MigrationJournal = {
		async load(id) {
			await revalidate();
			// SAFETY: the Trails journal is the same compare-and-set fact port;
			// committed facts do not contain undefined JSON values.
			const facts = (await input.journal.load(id)) as Awaited<
				ReturnType<MigrationJournal["load"]>
			>;
			return facts;
		},
		async append(id, fact, expectedCount) {
			await revalidate();
			await input.journal.append(id, fact, expectedCount);
		},
	};
	const options: CopyMigrationOptions = {
		runtime: {
			migrationId,
			journal,
			clock: input.clock,
			async policy(next) {
				phase = next;
				await revalidate();
				// SAFETY: the host supplies a data-core custody verdict; these
				// locally declared fields are its structural mirror.
				const verdict = (await input.policy(next)) as PolicyVerdict;
				await revalidate();
				return verdict;
			},
			...(input.pauseAfter === undefined
				? undefined
				: { pauseAfter: input.pauseAfter }),
		},
		source: guardedEngine(input.source.engine, forward),
		target: guardedEngine(input.target.engine, forward),
		schema,
		scope,
		plan: {
			source: source.join("/"),
			target: target.join("/"),
			dataset: scope.dataset,
		},
		async flipAuthority(flip) {
			await forward("flipAuthority");
			assertFencedHandoverFlip(input.flipAuthority, {
				scope: {
					tenant: input.tenant,
					campId: input.campId,
					dataset: scope.dataset,
					scopeTenant: scope.tenant,
				},
				migrationId,
				source: {
					yard: input.source.yard,
					provider: input.source.provider,
					accountId: input.source.accountId,
					resourceId: input.source.resourceId,
				},
				target: {
					yard: input.target.yard,
					provider: input.target.provider,
					accountId: input.target.accountId,
					resourceId: input.target.resourceId,
				},
			});
			await input.flipAuthority(flip);
		},
		async soakDecision() {
			await revalidate();
			return input.soakDecision();
		},
	};
	// If authority lapses, retain the engine fence for an independently
	// authorized successor. A local pre-call check cannot fence a delayed
	// compensation against a newer Camp owner.
	const result =
		pattern === "offline-copy"
			? await runOfflineCopy(options)
			: await runSnapshotAndTail(options);
	return Object.freeze({
		migrationId,
		status: result.status,
		phase: result.phase,
		...(result.reason === undefined ? undefined : { reason: result.reason }),
		facts: result.facts,
	});
}
