import { create } from "@bufbuild/protobuf";
import {
	type CdContext,
	type DeployGate,
	type FreightRecord,
	ReasonRecordSchema,
	ReconcileStatus,
	type SetRecord,
} from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import {
	createTrailsMigrations,
	type DataMigrationRun,
	MIGRATION_LABEL,
	type PromotionServiceDeps,
	type TrailsMigrations,
	type TrailsPhase,
} from "@hobo/cd-core/promotion";
import { asCamp } from "@hobo/cd-core/rollout";
import { recordYardObservation } from "@hobo/cd-core/service";
import { yardBindingRowKey } from "@hobo/manifest-bindings";
import {
	type CampDataHandoverInput,
	executeCampDataHandover,
	type HandoverEndpoint,
	inspectDataHandover,
	MIGRATION_EVENTS,
	type MigrationFact,
	readCampDataAuthority,
} from "@hobo/trails";
import { yardToContract } from "@hobo/yards";
import { canonicalJson } from "@hobo-labs/core";
import { z } from "zod";
import { applicationGrant } from "./cd-application-target.js";
import type { YardRoute } from "./cd-yard-routes.js";
import {
	cloneAsJson,
	isJsonNumber,
	isJsonObject,
	isJsonString,
} from "./json.js";

type Endpoint = HandoverEndpoint & Readonly<{ bindingKey: string }>;
export type YardMigration = Pick<
	CampDataHandoverInput,
	| "schema"
	| "journal"
	| "acquire"
	| "policy"
	| "soakDecision"
	| "revalidate"
	| "receiverKeyId"
	| "expectedGeneration"
> &
	Readonly<{
		id: string;
		bindle: string;
		tenant: string;
		station: string;
		junction: string;
		sourceCampId: string;
		campId: string;
		source: Endpoint;
		target: Endpoint;
	}>;

const name = z.string().min(1).max(512);
const endpoint = z
	.object({
		yard: name,
		provider: name,
		accountId: name,
		resourceId: name,
		bindingKey: name,
		engine: z.custom<HandoverEndpoint["engine"]>(
			(value) =>
				isJsonObject(value) &&
				isJsonObject(value.declaration) &&
				!!value.declaration.engine &&
				value.declaration.fenceEnforcement !== "none" &&
				!!value.fence &&
				!!value.verify &&
				!!value.apply &&
				!!value.capture,
		),
	})
	.readonly();
function callback<
	K extends "acquire" | "policy" | "soakDecision" | "revalidate",
>() {
	return z.custom<YardMigration[K]>((value) => value instanceof Function);
}
export const yardMigrations = z
	.array(
		z
			.strictObject({
				id: name,
				bindle: name,
				tenant: name,
				station: name,
				junction: name,
				sourceCampId: name,
				campId: name,
				source: endpoint,
				target: endpoint,
				schema: z.custom<YardMigration["schema"]>(
					(value) =>
						isJsonObject(value) &&
						value.contract === "hobo.dataset-schema/v1" &&
						!!value.name,
				),
				journal: z.custom<YardMigration["journal"]>(
					(value) =>
						isJsonObject(value) &&
						value.load instanceof Function &&
						value.append instanceof Function,
				),
				acquire: callback<"acquire">(),
				policy: callback<"policy">(),
				soakDecision: callback<"soakDecision">(),
				revalidate: callback<"revalidate">(),
				receiverKeyId: name,
				expectedGeneration: z.number().int().nonnegative(),
			})
			.readonly(),
	)
	.readonly();

type Routes = ReadonlyMap<
	string,
	YardRoute & { migrations?: readonly YardMigration[] | undefined }
>;
type Scope = Readonly<{
	routes: Routes | undefined;
	station: string;
	tenant: string;
	campId: string;
}>;
type Dependencies = Pick<PromotionServiceDeps, "tenant" | "store" | "gate"> & {
	serving?: (set: SetRecord) => Promise<boolean>;
	authorize?:
		| ((camp: string, freight: string, plan: string) => Promise<void>)
		| undefined;
	desired: Pick<
		PromotionServiceDeps["desired"],
		"current" | "status" | "resolved"
	>;
};

function digest<T>(data: T) {
	return sha256Digest(Buffer.from(canonicalJson(cloneAsJson(data))));
}

function address(route: YardRoute, endpoint: Endpoint) {
	const { yard, provider, accountId, resourceId, bindingKey, engine } =
		endpoint;
	const rows = route.yard.bindings.filter(
		(row) => yardBindingRowKey(row) === bindingKey,
	);
	const [row] = rows;
	if (
		yard !== route.yard.name ||
		provider !== route.yard.providerId ||
		!row ||
		rows.length !== 1 ||
		row.properties?.accountId !== accountId ||
		row.properties?.resourceId !== resourceId
	)
		throw new Error("Data endpoint is outside the registered Yard binding.");
	return {
		yard,
		provider,
		accountId,
		resourceId,
		bindingKey,
		catalog: yardToContract(route.yard),
		engine: engine.declaration,
	};
}

function registration(scope: Scope, id: string, bindle: string) {
	const { routes, tenant, station, campId } = scope;
	const matches =
		routes
			?.get(campId)
			?.migrations?.filter(
				(move) =>
					move.id === id &&
					move.bindle === bindle &&
					move.tenant === tenant &&
					move.station === station &&
					(move.sourceCampId === campId || move.campId === campId),
			) ?? [];
	const [move] = matches;
	if (!move || matches.length !== 1 || move.sourceCampId === move.campId)
		throw new Error("Missing or ambiguous registered data migration.");
	const source = routes?.get(move.sourceCampId);
	const target = routes?.get(move.campId);
	if (
		!source ||
		!target ||
		!source.migrations?.includes(move) ||
		!target.migrations?.includes(move) ||
		source.junction !== move.junction ||
		target.junction !== move.junction ||
		!source.members.includes(target.yard) ||
		!target.members.includes(source.yard) ||
		(move.source.provider === move.target.provider &&
			move.source.accountId === move.target.accountId &&
			move.source.resourceId === move.target.resourceId)
	)
		throw new Error(
			"Data migration must connect distinct registered resources on one Junction.",
		);
	const configuration = digest({
		tenant,
		station,
		bindle,
		id,
		junction: move.junction,
		sourceCampId: move.sourceCampId,
		campId: move.campId,
		source: address(source, move.source),
		target: address(target, move.target),
		schema: move.schema,
		receiverKeyId: move.receiverKeyId,
		generation: move.expectedGeneration,
	});
	return { move, configuration };
}

function pin(
	scope: Scope,
	id: string,
	bindle: string,
	freight: string,
	sourceCampId: string,
	sourceSetId: string,
) {
	const { move, configuration } = registration(scope, id, bindle);
	const source = move.sourceCampId === scope.campId;
	if (
		source
			? sourceSetId || (sourceCampId && sourceCampId !== scope.campId)
			: !sourceSetId || sourceCampId !== move.sourceCampId
	)
		throw new Error("A migration requires the approved source Set.");
	return {
		move,
		source,
		yardMigration: digest({ configuration, source, freight, sourceSetId }),
	};
}

export function yardMigrationPin(
	input: Scope & {
		freight: FreightRecord;
		sourceCampId?: string | undefined;
		sourceSetId?: string | undefined;
		migrationId?: string | undefined;
	},
) {
	const { manifest, freightId } = input.freight;
	const id = manifest?.labels[MIGRATION_LABEL] ?? input.migrationId;
	if (!id || !manifest) return {};
	const { yardMigration } = pin(
		input,
		id,
		manifest.bindle,
		freightId,
		input.sourceCampId ?? "",
		input.sourceSetId ?? "",
	);
	return { yardMigration };
}

const receipt = z.strictObject({
	id: name,
	bindle: name,
	freight: name,
	campId: name,
	source: z.boolean(),
	sourceSetId: z.string(),
	sourceCampId: z.string(),
	base: z.string(),
	yardMigration: name,
	plan: name,
	grants: name,
});
type Receipt = z.infer<typeof receipt>;

function handle(tenant: string, campId: string, freight: string) {
	return `cd-yard-migration:${digest([tenant, campId, freight])}`;
}
const eventType = "cd.YardMigrationGated";
async function read(
	deps: Pick<Dependencies, "store" | "tenant">,
	streamId: string,
) {
	let result: Receipt | undefined;
	for await (const event of deps.store.read(streamId)) {
		if (
			result ||
			event.type !== eventType ||
			event.seq !== 1 ||
			event.tenant !== deps.tenant ||
			event.streamId !== streamId
		)
			throw new Error("Invalid data migration receipt.");
		result = receipt.parse(event.data);
		if (handle(deps.tenant, result.campId, result.freight) !== streamId)
			throw new Error("Mismatched migration receipt.");
	}
	return result;
}

async function remember(deps: Dependencies, ctx: CdContext, record: Receipt) {
	const streamId = handle(ctx.tenant, record.campId, record.freight);
	let prior = await read(deps, streamId);
	if (!prior) {
		try {
			await deps.store.commit({
				streamId,
				append: { tenant: ctx.tenant, actor: ctx.principal, expectedSeq: 0 },
				events: [{ type: eventType, data: cloneAsJson(record) }],
			});
			return;
		} catch (cause) {
			prior = await read(deps, streamId);
			if (!prior) throw cause;
		}
	}
	if (digest(prior) !== digest(record))
		throw new Error("Migration approval changed.");
}

async function grants(
	file: string | undefined,
	move: YardMigration,
	freight: string,
) {
	if (!file) throw new Error("Missing migration grants.");
	const access = async (camp: string, endpoint: Endpoint) => {
		const grant = await applicationGrant(file, move.tenant, camp, freight);
		const { delivery } = grant;
		if (
			grant.bindle !== move.bindle ||
			delivery.type !== "yard" ||
			delivery.yard !== endpoint.yard ||
			delivery.station !== move.station ||
			delivery.junction !== move.junction
		)
			throw new Error("Migration grant is outside the declared route.");
		return delivery;
	};
	return digest([
		await access(move.sourceCampId, move.source),
		await access(move.campId, move.target),
	]);
}

function approved(scope: Scope, record: Receipt) {
	const next = pin(
		scope,
		record.id,
		record.bindle,
		record.freight,
		record.sourceCampId,
		record.sourceSetId,
	);
	if (
		record.yardMigration !== next.yardMigration ||
		record.source !== next.source ||
		scope.campId !== record.campId
	)
		throw new Error("The approved migration route changed.");
	return next.move;
}

function verified(facts: readonly MigrationFact[]) {
	const check = facts.find(
		(f) => f.type === MIGRATION_EVENTS.Verified && f.data.point === "pre-flip",
	);
	const checkpoint = facts.find(
		(f) =>
			f.type === MIGRATION_EVENTS.PhaseApplied && f.data.phase === "verify",
	)?.data.checkpoint;
	return (
		!!check &&
		isJsonString(check.data.digest) &&
		check.data.digest.length > 0 &&
		isJsonNumber(check.data.count) &&
		Number.isSafeInteger(check.data.count) &&
		check.data.count >= 0 &&
		isJsonObject(checkpoint) &&
		check.data.digest === checkpoint.digest &&
		check.data.count === checkpoint.count
	);
}

async function converged(
	deps: Omit<Dependencies, "gate">,
	set: SetRecord | undefined,
	campId: string,
	freight: string,
) {
	const status = await deps.desired.status(asCamp(campId));
	if (
		!set ||
		set.tenant !== deps.tenant ||
		set.campId !== campId ||
		set.freightId !== freight ||
		status?.setId !== set.setId ||
		status.status !== ReconcileStatus.CONVERGED
	)
		throw new Error("Data migration requires a converged Set.");
	const resolved = await deps.desired.resolved(set);
	if (
		resolved.campId !== campId ||
		resolved.tenant !== deps.tenant ||
		resolved.planHash !== set.planHash
	)
		throw new Error("The active Set no longer matches the migration plan.");
	return resolved;
}

async function run(
	deps: Dependencies,
	scope: Scope,
	file: string | undefined,
	record: Receipt,
	phase: TrailsPhase,
	ctx: CdContext,
	promotionId: string | undefined,
): Promise<DataMigrationRun> {
	const move = approved(scope, record);
	const expand = phase === "expand";
	const input: CampDataHandoverInput = {
		...move,
		setId: record.sourceSetId,
		scope: { tenant: scope.tenant, dataset: move.schema.name },
		clock: () => new Date(ctx.now()).toISOString(),
		async revalidate(step) {
			ctx.signal?.throwIfAborted();
			if (
				approved(scope, record) !== move ||
				record.grants !== (await grants(file, move, record.freight))
			)
				throw new Error("The migration grant changed.");
			const source = await deps.desired.current(asCamp(move.sourceCampId));
			if (!source || source.setId !== record.sourceSetId)
				throw new Error("Stale migration source.");
			const from = await converged(
				deps,
				source,
				move.sourceCampId,
				record.freight,
			);
			const previous = pin(
				{ ...scope, campId: move.sourceCampId },
				record.id,
				record.bindle,
				record.freight,
				"",
				"",
			);
			if (
				from.plan.resources[0]?.realizationParameters?.yardMigration !==
				previous.yardMigration
			)
				throw new Error("Migration source binding changed.");
			const target = await deps.desired.current(asCamp(scope.campId));
			if (expand) {
				if ((target?.setId ?? "") !== record.base)
					throw new Error("Migration base changed.");
			} else {
				const resolved = await converged(
					deps,
					target,
					scope.campId,
					record.freight,
				);
				if (
					target?.predecessorSetId !== record.base ||
					resolved.planHash !== record.plan ||
					resolved.plan.resources[0]?.realizationParameters?.yardMigration !==
						record.yardMigration
				)
					throw new Error("Migration target changed.");
				if (
					(step === "shift-reads" ||
						step === "fence-and-flip" ||
						step === "finalize") &&
					scope.routes?.get(scope.campId)?.traffic &&
					!(await deps.serving?.(target))
				)
					throw new Error("Migration requires the verified Station cutover.");
			}
			await move.revalidate(step);
			await deps.authorize?.(scope.campId, record.freight, record.plan);
		},
		async policy(step) {
			const verdict = await move.policy(step);
			return expand &&
				["shift-reads", "fence-and-flip", "soak", "finalize"].includes(step)
				? { ...verdict, ok: false }
				: verdict;
		},
		async soakDecision() {
			const decision = await move.soakDecision();
			return decision === "finalize" || decision === "rollback"
				? decision
				: "hold";
		},
		...(expand ? { pauseAfter: "verify" as const } : undefined),
	};
	const before = await inspectDataHandover(input);
	const facts = await input.journal.load(before.migrationId);
	const ready = verified(facts);
	if (
		(expand &&
			((before.status !== "new" && before.status !== "running") ||
				facts.some((f) => f.type === MIGRATION_EVENTS.CutOver))) ||
		(!expand && !ready)
	)
		throw new Error("Invalid migration phase.");
	const result = await executeCampDataHandover(input);
	if (
		result.migrationId !== before.migrationId ||
		(expand && result.status === "completed")
	)
		throw new Error("Unexpected migration transition.");
	const dualWindowOpen =
		expand &&
		result.status === "held" &&
		verified(result.facts) &&
		!result.facts.some((f) => f.type === MIGRATION_EVENTS.CutOver);

	if (promotionId) {
		const current = await readCampDataAuthority(input);
		const matches = (endpoint: Endpoint) =>
			current &&
			current.current.yard === endpoint.yard &&
			current.current.provider === endpoint.provider &&
			current.current.accountId === endpoint.accountId &&
			current.current.resourceId === endpoint.resourceId;
		const authority = matches(move.source)
			? "source"
			: matches(move.target)
				? "target"
				: "unknown";
		await recordYardObservation(deps.store, ctx, {
			promotionId,
			camp: scope.campId,
			freightId: record.freight,
			migration: digest(result.migrationId),
			authority,
			...(current && { generation: current.generation }),
			state: dualWindowOpen
				? "data.verified"
				: result.status === "completed" && authority === "target"
					? "data.transferred"
					: result.status === "rolled-back" && authority === "source"
						? "data.restored"
						: result.status === "held"
							? "data.held"
							: "data.failed",
		});
	}
	return {
		status: result.status,
		dualWindowOpen,
		blockedReasons: result.reason ? ["migration-held"] : [],
	};
}

export async function yardMigrationStatus(
	deps: Omit<Dependencies, "gate">,
	scope: Scope,
	set: SetRecord,
	ctx: CdContext,
	file: string | undefined,
	expanded: string | undefined,
	contracted: string | undefined,
): Promise<"pending" | "verified" | "breach"> {
	const id = handle(scope.tenant, scope.campId, set.freightId);
	const record = await read(deps, id);
	const resolved = await converged(deps, set, scope.campId, set.freightId);
	if (
		!record ||
		record.plan !== set.planHash ||
		record.base !== set.predecessorSetId ||
		record.yardMigration !==
			resolved.plan.resources[0]?.realizationParameters?.yardMigration
	)
		return "breach";
	const move = approved(scope, record);
	if (record.grants !== (await grants(file, move, record.freight)))
		return "breach";
	if (record.source) return expanded || contracted ? "breach" : "verified";
	if (
		expanded !== id ||
		(contracted !== undefined && contracted !== id) ||
		(await deps.desired.current(asCamp(move.sourceCampId)))?.setId !==
			record.sourceSetId
	)
		return "breach";
	const input = {
		...move,
		setId: record.sourceSetId,
		clock: () => new Date(ctx.now()).toISOString(),
		scope: { tenant: scope.tenant, dataset: move.schema.name },
	};
	const inspection = await inspectDataHandover(input);
	const facts = await move.journal.load(inspection.migrationId);
	if (!verified(facts) || inspection.status === "blocked") return "breach";
	if (!contracted) return "pending";
	const authority = await readCampDataAuthority(input);
	if (
		inspection.status !== "completed" ||
		facts.at(-1)?.type !== MIGRATION_EVENTS.Completed ||
		authority?.generation !== move.expectedGeneration + 1 ||
		authority.current.yard !== move.target.yard ||
		authority.current.provider !== move.target.provider ||
		authority.current.accountId !== move.target.accountId ||
		authority.current.resourceId !== move.target.resourceId
	)
		return "breach";
	return "verified";
}

export async function verifyYardRollback(
	deps: Omit<Dependencies, "gate">,
	scope: Scope,
	current: SetRecord,
	ctx: CdContext,
	file: string | undefined,
) {
	const previous = await deps.desired.resolved(current);
	const pin = previous.plan.resources[0]?.realizationParameters?.yardMigration;
	if (!pin) return;
	const record = await read(
		deps,
		handle(scope.tenant, scope.campId, current.freightId),
	);
	if (
		!record ||
		record.plan !== previous.planHash ||
		pin !== record.yardMigration
	)
		throw new Error("Missing rollback evidence.");
	const move = approved(scope, record);
	if (record.grants !== (await grants(file, move, record.freight)))
		throw new Error("The migration grant changed.");
	const destination = record.source
		? await read(deps, handle(scope.tenant, move.campId, current.freightId))
		: record;
	if (!destination) return;
	if (
		destination.source ||
		destination.sourceCampId !== move.sourceCampId ||
		(record.source && destination.sourceSetId !== current.setId) ||
		destination.grants !== record.grants ||
		approved({ ...scope, campId: move.campId }, destination) !== move
	)
		throw new Error("The migration has a different source or destination.");
	const input = {
		...move,
		setId: destination.sourceSetId,
		clock: () => new Date(ctx.now()).toISOString(),
		scope: { tenant: scope.tenant, dataset: move.schema.name },
	};
	const inspection = await inspectDataHandover(input);
	const facts = await move.journal.load(inspection.migrationId);
	const terminal = facts.at(-1);
	const restored =
		terminal?.type === MIGRATION_EVENTS.RolledBack &&
		terminal.data.lossless === true;
	const authority = await readCampDataAuthority(input);
	if (
		!verified(facts) ||
		(facts.some((f) => f.type === MIGRATION_EVENTS.CutOver) && !restored) ||
		!authority ||
		authority.generation !== move.expectedGeneration + 1 ||
		authority.current.yard !== move.source.yard ||
		authority.current.provider !== move.source.provider ||
		authority.current.accountId !== move.source.accountId ||
		authority.current.resourceId !== move.source.resourceId
	)
		throw new Error("Rollback depends on restoring the source authority.");
}

export function yardTrails(
	deps: Dependencies,
	routes: Routes | undefined,
	station: string,
	file: string | undefined,
	retainedMigration?: (freight: FreightRecord) => Promise<string | undefined>,
	authorize?:
		| ((camp: string, freight: string, plan: string) => Promise<void>)
		| undefined,
) {
	const tenant = deps.tenant;
	const migration = async (freight: FreightRecord) =>
		freight.manifest?.labels[MIGRATION_LABEL] ??
		(await retainedMigration?.(freight));
	const gate: DeployGate = {
		async evaluate(input, ctx) {
			const verdict = await deps.gate.evaluate(input, ctx);
			if (
				verdict.effect === "deny" ||
				(verdict.window && !verdict.window.open && input.intent !== "rollback")
			)
				return verdict;
			const { freight, delta, current, resolved } = input;
			const { campId } = delta;
			const scope = { tenant, station, campId, routes };
			try {
				if (ctx.tenant !== tenant) throw new Error("Foreign migration.");
				const params = resolved.plan.resources[0]?.realizationParameters;
				if (authorize && routes?.has(campId))
					await authorize(campId, freight.freightId, resolved.planHash);
				const id = await migration(freight);
				if (input.intent === "rollback" && current)
					await verifyYardRollback(deps, scope, current, ctx, file);
				if (!id && !params?.yardMigration) return verdict;
				if (
					!id ||
					!freight.manifest ||
					resolved.tenant !== tenant ||
					resolved.campId !== campId ||
					delta.freightId !== freight.freightId
				)
					throw new Error("Migration requires a scoped release.");
				const { bindle } = freight.manifest;
				const from = cloneAsJson(params?.yardSource);
				const sourceSetId = isJsonObject(from) ? name.parse(from.setId) : "";
				const sourceCampId = isJsonObject(from) ? name.parse(from.camp) : "";
				const { move, source, yardMigration } = pin(
					scope,
					id,
					bindle,
					freight.freightId,
					sourceCampId,
					sourceSetId,
				);
				if (
					params?.yardMigration !== yardMigration ||
					(!source && input.intent !== "promote")
				)
					throw new Error("Invalid migration pin.");
				if (input.intent !== "rollback")
					await remember(deps, ctx, {
						id,
						bindle,
						freight: freight.freightId,
						campId,
						source,
						sourceSetId,
						sourceCampId,
						base: delta.baseSetId,
						yardMigration,
						plan: resolved.planHash,
						grants: await grants(file, move, freight.freightId),
					});
				return verdict;
			} catch {
				return {
					...verdict,
					effect: "deny",
					reasons: [
						create(ReasonRecordSchema, {
							code: "yard-migration-denied",
							message: "The approved data migration path cannot be verified.",
							remediation:
								"Check both Yard grants, the source Set and current Trails authority.",
							subject: campId,
						}),
					],
				};
			}
		},
	};
	const trails: TrailsMigrations = {
		async migrationFor({ freight, campId }) {
			if (!(await migration(freight))) return undefined;
			const migrationId = handle(tenant, campId, freight.freightId);
			try {
				const record = await read(deps, migrationId);
				if (
					record?.source &&
					approved({ tenant, station, campId, routes }, record)
				)
					return undefined;
				return { migrationId };
			} catch {
				return { migrationId };
			}
		},
		async run(request, ctx) {
			return createTrailsMigrations({
				async execute({ migrationId, campId, phase, promotionId }) {
					const record = await read(deps, migrationId);
					if (!record || record.source || ctx.tenant !== tenant)
						throw new Error("No active migration.");
					await authorize?.(campId, record.freight, record.plan);
					return run(
						{ ...deps, authorize },
						{ tenant, station, campId, routes },
						file,
						record,
						phase,
						ctx,
						promotionId,
					);
				},
			}).run(request, ctx);
		},
	};
	return { gate, trails };
}
