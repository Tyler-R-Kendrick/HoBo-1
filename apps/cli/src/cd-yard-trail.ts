import type {
	CampId,
	CdBase,
	CdContext,
	DesiredStateReader,
	RealizeInput,
	SetRecord,
} from "@hobo/cd-core";
import { ReconcileStatus, SetOrigin } from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { toSecretFreeOutputs } from "@hobo/control-plane";
import { createTrailEvent, defineTrail, TRAIL_EVENTS } from "@hobo/trails";
import { canonicalJson } from "@hobo-labs/core";
import { APPLICATION_PROVIDER } from "./cd-application.js";
import type { resolveYardBinding } from "./cd-yard-release.js";
import {
	cloneAsJson,
	isJsonObject,
	isJsonString,
	type JsonObject,
	parseJsonObject,
} from "./json.js";

function field(value: ReturnType<typeof cloneAsJson> | undefined) {
	if (!isJsonString(value) || !value)
		throw new Error("Missing Yard binding field.");
	return value;
}

async function endpoint(
	desired: DesiredStateReader,
	set: SetRecord,
	name: string,
) {
	const resolved = await desired.resolved(set);
	const resource = resolved.plan.resources.find((r) => r.name === name);
	const row = cloneAsJson(resource?.realizationParameters?.yardBinding);
	if (
		(!resource || resource.provider === APPLICATION_PROVIDER) &&
		row === null &&
		set.tenant === resolved.tenant &&
		set.campId === resolved.campId
	)
		return {
			camp: set.campId,
			freight: set.freightId,
			setId: set.setId,
			gateDecisionId: set.gateDecisionId,
		};
	if (
		!resource ||
		!isJsonObject(row) ||
		row.provider !== resource.provider ||
		(row.resource ?? "application") !== resource.name ||
		row.productId !== resource.productId ||
		row.freight !== set.freightId ||
		resolved.tenant !== set.tenant ||
		resolved.campId !== set.campId
	)
		throw new Error("Unknown Yard source.");
	return {
		yard: field(row.yard),
		station: field(row.station),
		junction: field(row.junction),
		productId: field(row.productId),
		binding: field(row.binding),
		provider: field(row.provider),
		service: field(row.service),
		...(isJsonString(row.resource) && { resource: field(row.resource) }),
		artifactDigest: field(row.artifactDigest),
		freight: field(row.freight),
		configurationDigest: field(row.configurationDigest),
		camp: set.campId,
		setId: set.setId,
		gateDecisionId: set.gateDecisionId,
	};
}

export async function yardSource(
	desired: DesiredStateReader,
	camp: CampId,
	set: SetRecord,
	pin: Awaited<ReturnType<typeof resolveYardBinding>>["pin"],
) {
	const from = await endpoint(desired, set, pin.resource ?? "application");
	const status = await desired.status(camp);
	if (
		set.campId !== camp ||
		!("yard" in from) ||
		!from.yard ||
		!from.productId ||
		from.station !== pin.station ||
		from.junction !== pin.junction ||
		from.service !== pin.service ||
		from.freight !== pin.freight ||
		from.artifactDigest !== pin.artifactDigest ||
		status?.setId !== set.setId ||
		status.status !== ReconcileStatus.CONVERGED
	)
		throw new Error("Unverified or disconnected Yard source.");
	return from;
}

export function trailLabel(name: string) {
	const { secretRefs } = toSecretFreeOutputs({
		[name.replaceAll(" ", "-")]: name,
	});
	return secretRefs.length ? sha256Digest(Buffer.from(name)) : name;
}

function trailEndpoint(fields: JsonObject): JsonObject {
	return Object.fromEntries(
		Object.entries(fields).map(([key, value]) => [
			key,
			isJsonString(value) ? trailLabel(value) : value,
		]),
	);
}

function stream(tenant: string, setId: string, resource: string) {
	return (
		"cd-yard-trail:" +
		sha256Digest(
			Buffer.from(
				JSON.stringify(
					resource === "application"
						? [tenant, setId]
						: [tenant, setId, resource],
				),
			),
		)
	);
}

export async function readYardTrail(
	base: CdBase,
	set: SetRecord,
	resource = "application",
) {
	if (set.tenant !== base.tenant) throw new Error("Foreign deployment Set.");
	const streamId = stream(base.tenant, set.setId, resource);
	const events = [];
	for await (const event of base.store.read(streamId)) {
		const { data } = event;
		if (
			event.tenant !== base.tenant ||
			event.streamId !== streamId ||
			event.seq !== events.length + 1 ||
			event.seq > 2 ||
			event.type !==
				(event.seq === 1 ? TRAIL_EVENTS.Planned : TRAIL_EVENTS.Validated) ||
			!isJsonObject(data) ||
			data.tenant !== base.tenant ||
			data.type !== event.type ||
			data.seq !== event.seq ||
			!isJsonObject(data.data) ||
			data.data.setId !== set.setId ||
			(data.data.resource ?? "application") !== trailLabel(resource) ||
			data.data.planHash !== set.planHash ||
			data.data.gateDecisionId !== trailLabel(set.gateDecisionId)
		)
			throw new Error("Invalid Yard Trail journal.");
		events.push(data);
	}
	return events;
}

export async function hasYardValidation(
	base: CdBase,
	set: SetRecord,
	physicalId: string,
	resource = "application",
) {
	const [, validated] = await readYardTrail(base, set, resource);
	return (
		isJsonObject(validated?.data) &&
		validated.data.physicalIdHash === sha256Digest(Buffer.from(physicalId))
	);
}

export async function yardTrail(
	base: CdBase,
	desired: DesiredStateReader,
	ctx: CdContext,
	input: RealizeInput,
	pin: Awaited<ReturnType<typeof resolveYardBinding>>["pin"],
) {
	const set = input.desired;
	const resource = pin.resource ?? "application";
	const planned = input.resolved.plan.resources.find(
		(r) => r.name === resource,
	);
	const params = planned?.realizationParameters;
	const source =
		set.origin === SetOrigin.ROLLBACK ? undefined : params?.yardSource;
	let from = isJsonObject(source) ? source : undefined;
	if (!from && set.predecessorSetId) {
		const previous = (await desired.history(input.campId, 2)).find(
			(p) => p.setId === set.predecessorSetId,
		);
		if (!previous) throw new Error("Missing predecessor for Yard Trail.");
		from = await endpoint(desired, previous, resource);
	}
	const { selection, traffic, ...identity } = pin;
	const to = trailEndpoint({
		...identity,
		camp: set.campId,
		...(selection && { selection: trailEndpoint(selection) }),
		...(traffic && { traffic: trailEndpoint(traffic) }),
	});
	const gateDecisionId = trailLabel(set.gateDecisionId);
	const targetYard = field(to.yard);
	const origin = SetOrigin[set.origin];
	const trail = defineTrail({
		id:
			resource === "application"
				? "cd." + set.setId
				: `cd.${set.setId}.${sha256Digest(Buffer.from(resource)).slice(7, 23)}`,
		version: "1",
		targets: [field(to.camp)],
		description: `${origin} ${field(to.service)} to ${field(to.productId)}`,
		steps: [
			{ id: "authorize", kind: "custom", description: gateDecisionId },
			{
				id: "deliver",
				kind: "custom",
				dependsOn: ["authorize"],
				description: field(to.binding),
				junction:
					from && isJsonString(from.yard)
						? {
								required: from.yard !== pin.yard,
								sourceYard: trailLabel(from.yard),
								targetYard,
							}
						: { required: false, targetYard },
			},
			{
				id: "verify",
				kind: "validation",
				dependsOn: ["deliver"],
				oracleId: "hobo:observed-revision",
			},
		],
	});
	const common = {
		...(pin.resource && { resource: trailLabel(resource) }),
		setId: set.setId,
		planHash: set.planHash,
		gateDecisionId,
		predecessorSetId: set.predecessorSetId,
		origin,
		trailHash: trail.contentHash,
	};
	const history = await readYardTrail(base, set, resource);
	async function record(seq: 1 | 2, physicalId?: string) {
		const data = physicalId
			? {
					...common,
					physicalIdHash: sha256Digest(Buffer.from(physicalId)),
					artifactDigest: pin.artifactDigest,
				}
			: {
					...common,
					from: from ? trailEndpoint(from) : null,
					to,
					trail,
					...(planned?.deps.length &&
						(!history.length ||
							(isJsonObject(history[0]?.data) &&
								history[0].data.dependsOn)) && {
							dependsOn: planned.deps.map(trailLabel),
						}),
				};
		const prior = history[seq - 1];
		if (prior) {
			if (
				canonicalJson(cloneAsJson(prior.data)) !==
				canonicalJson(cloneAsJson(data))
			)
				throw new Error("Yard Trail identity changed.");
			return;
		}
		const event = createTrailEvent(
			seq === 1 ? TRAIL_EVENTS.Planned : TRAIL_EVENTS.Validated,
			{
				tenant: ctx.tenant,
				trailRunId: resource === "application" ? set.setId : trail.id,
				seq,
				time: new Date(ctx.now()).toISOString(),
				causationId: gateDecisionId,
				data: parseJsonObject(JSON.stringify(data)),
			},
		);
		input.signal.throwIfAborted();
		await base.store.commit({
			streamId: stream(base.tenant, set.setId, resource),
			append: {
				tenant: ctx.tenant,
				actor: ctx.principal,
				expectedSeq: seq - 1,
				fenceToken: input.fence,
			},
			events: [{ type: event.type, data: cloneAsJson(event) }],
		});
	}
	await record(1);
	return (physicalId: string) => record(2, physicalId);
}
