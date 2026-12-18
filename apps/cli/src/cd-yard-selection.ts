import { sha256Digest } from "@hobo/cd-core/artifacts";
import {
	matchCapabilityRequirement,
	type ProfileMatchInput,
	parseProfileDefinition,
	type ResourceDefinition,
} from "@hobo/control-plane";
import { selectBudgetTarget } from "@hobo/economics-backend-routing";
import { yardBindingRowKey } from "@hobo/manifest-bindings";
import {
	type CapabilityRequirement,
	createCapabilityProfileRegistry,
	DEFAULT_TRUST_POLICY,
	parseCapabilityRequirement,
	STANDARD_CAPABILITY_PROFILES,
} from "@hobo/manifest-profiles";
import { canonicalJson } from "@hobo-labs/core";
import type { YardBinding } from "@hobo-labs/platform-sdk/orchestration";
import { z } from "zod";
import type { ApplicationBundle } from "./cd-application.js";
import type { YardDelivery } from "./cd-yard-contract.js";
import type { YardRoute } from "./cd-yard-routes.js";
import { FIRST_PARTY_DEFINITIONS } from "./first-party-catalog.js";
import { cloneAsJson, isJsonObject, isJsonString } from "./json.js";

const profiles = createCapabilityProfileRegistry(STANDARD_CAPABILITY_PROFILES);
const units = z.int().nonnegative();
const label = z.string().trim().min(1);
const offerSchema = z.strictObject({
	binding: label,
	endpointUrl: z.url({ protocol: /^https$/u }),
	estimatedMonthlyCostMicros: units,
	remainingCreditsMicros: units,
	healthy: z.boolean(),
	availableUnits: units,
	region: label,
	validFromMs: units,
	expiresAtMs: units,
});
const budgetSchema = z.strictObject({
	budgetCeilingMicros: units,
	incumbentBinding: label.optional(),
	minSavingsToSwitchMicros: units.optional(),
	requiredUnits: z.int().positive().optional(),
	offers: z.array(offerSchema).readonly(),
});

export type YardBudget = z.infer<typeof budgetSchema>;
export type YardSelectionScope = Readonly<{
	tenant: string;
	station: string;
	junction: string;
	yard: string;
	provider: string;
	camp: string;
	freight: string;
	bindle: string;
	kind: ApplicationBundle["spec"]["kind"];
	resource: string;
	bindings: readonly Readonly<{
		binding: string;
		productId: string;
		profile: string;
	}>[];
}>;

type Catalog = Readonly<{
	definitions: ProfileMatchInput["definitions"];
	profiles?: ProfileMatchInput["profiles"] | undefined;
	policy?: ProfileMatchInput["policy"] | undefined;
}>;
export type YardSelectionPolicy = Readonly<{
	catalog?: Catalog | undefined;
	budget?:
		| ((scope: YardSelectionScope) => YardBudget | Promise<YardBudget>)
		| undefined;
}>;

export const yardSelectionPolicy: z.ZodType<YardSelectionPolicy> = z
	.strictObject({
		catalog: z
			.strictObject({
				definitions: z
					.array(
						z.custom<ResourceDefinition>(
							(value) =>
								isJsonObject(value) &&
								isJsonString(value.id) &&
								isJsonString(value.providerId) &&
								value.satisfies instanceof Function,
						),
					)
					.min(1)
					.readonly(),
				profiles: z
					.custom<ProfileMatchInput["profiles"]>(
						(value) =>
							isJsonObject(value) &&
							value.satisfies instanceof Function &&
							isJsonString(value.digest),
					)
					.optional(),
				policy: z
					.strictObject({
						minimumProviderClass: z.enum([
							"experimental",
							"verified-emerging",
							"established",
						]),
						creatorAuthorityAfterClaim: z.enum([
							"must-be-absent",
							"must-be-rotatable",
							"may-be-retained",
						]),
						maximumClaimActions: units,
						maximumEvidenceAgeMs: units,
						requireExportProfile: z.boolean(),
						allowSponsor: z.boolean(),
						allowPack: z.boolean(),
						allowBridge: z.boolean(),
						sponsorBudgetMinorUnits: units,
					})
					.optional(),
			})
			.optional(),
		budget: z
			.custom<NonNullable<YardSelectionPolicy["budget"]>>(
				(value) => value instanceof Function,
			)
			.optional(),
	})
	.refine((value) => !!value.catalog || !!value.budget);

type Selection = Readonly<{
	route: YardRoute;
	app: ApplicationBundle;
	station: string;
	camp: string;
	tenant: string;
	freight: string;
	resource?: string | undefined;
	productId?: string | undefined;
	requirement?: CapabilityRequirement | undefined;
	policy?: YardSelectionPolicy | undefined;
	nowMs?: number | undefined;
}>;

type Candidate = Readonly<{
	delivery: YardDelivery;
	binding: YardBinding;
	key: string;
}>;

function eligibleBindings(input: Selection) {
	const { yard, deliveries } = input.route;
	const products = new Set<string>();
	const result: Candidate[] = [];
	for (const delivery of deliveries) {
		if (
			delivery.mode !== "prebuilt" ||
			delivery.yard !== yard ||
			(input.productId !== undefined &&
				delivery.productId !== input.productId) ||
			!delivery.kinds.includes(input.app.spec.kind)
		)
			continue;
		const rows = yard.bindings.filter(
			(entry) =>
				entry.productId === delivery.productId &&
				(delivery.bindingKey === undefined ||
					delivery.bindingKey === yardBindingRowKey(entry)),
		);
		const [binding] = rows;
		if (!binding || rows.length !== 1 || products.has(delivery.productId))
			throw new Error(
				"The product must resolve to one registered Yard binding.",
			);
		products.add(delivery.productId);
		result.push({ delivery, binding, key: yardBindingRowKey(binding) });
	}
	return result.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

function digest<T>(value: T) {
	return sha256Digest(Buffer.from(canonicalJson(cloneAsJson(value))));
}

async function yardBudget(
	input: Selection,
	bindings: Candidate[],
	resource: string,
) {
	const { yard, junction } = input.route;
	const read = input.policy?.budget;
	if (!read) return;
	const budget = budgetSchema.parse(
		await read({
			station: input.station,
			tenant: input.tenant,
			camp: input.camp,
			freight: input.freight,
			bindle: input.app.spec.bindle,
			kind: input.app.spec.kind,
			resource,
			yard: yard.name,
			provider: yard.providerId,
			junction,
			bindings: bindings.map(({ binding, delivery, key }) => ({
				binding: key,
				productId: delivery.productId,
				profile: binding.profile,
			})),
		}),
	);
	const byBinding = new Map(
		budget.offers.map((offer) => [offer.binding, offer]),
	);
	if (byBinding.size !== budget.offers.length)
		throw new Error("Duplicate Yard budget offer.");
	return { budget, byBinding };
}

function placementRegion(
	binding: YardBinding,
	regions: readonly string[],
	quote?: string,
) {
	const { region, prebuilt } = binding.properties;
	const configured = [
		region,
		isJsonObject(prebuilt) ? prebuilt.region : undefined,
		isJsonObject(prebuilt) ? prebuilt.location : undefined,
		quote,
	].filter(isJsonString);
	const selected =
		configured[0] ?? (regions.length === 1 ? regions[0] : undefined);
	if (
		selected &&
		(configured.some((name) => name !== selected) ||
			(regions.length > 0 && !regions.includes(selected)))
	)
		return false;
	return selected;
}

function permitsPlacement(
	definition: ResourceDefinition,
	region: string | undefined,
	labels: Readonly<Record<string, string>>,
) {
	if (
		definition.regions.length &&
		(!region || !definition.regions.includes(region))
	)
		return false;
	return definition.semantics?.placementConstraints.every(
		({ key, operator, values }) => {
			const fact =
				key === "region"
					? region
					: Object.hasOwn(labels, key)
						? labels[key]
						: undefined;
			if (fact === undefined) return false;
			switch (operator) {
				case "in":
					return values.includes(fact);
				case "not-in":
					return !values.includes(fact);
				case "equals":
					return values.length === 1 && values[0] === fact;
				case "exists":
					return true;
				default:
					return false;
			}
		},
	);
}

function yardRequirement(input: Selection, candidates: readonly Candidate[]) {
	const catalog = input.policy?.catalog;
	const profileIds = new Set(
		candidates.map((candidate) => candidate.binding.profile),
	);
	const [profileId] = profileIds;
	const requirement =
		input.requirement ??
		(catalog && profileId && profileIds.size === 1
			? parseCapabilityRequirement({ requiredProfiles: [{ profileId }] })
			: undefined);
	if (!requirement && profileIds.size !== 1)
		throw new Error("Specify a capability for competing Yard profiles.");
	return requirement;
}

type Available = Candidate & {
	offer: YardBudget["offers"][number] | undefined;
	region: string | undefined;
};
type Product = Available & { definition: ResourceDefinition | undefined };

function matchProducts(
	input: Selection,
	requirement: CapabilityRequirement | undefined,
	scoped: readonly Available[],
	labels: Readonly<Record<string, string>>,
	nowMs: number,
) {
	const {
		route: { yard },
		policy,
		resource = "application",
	} = input;
	const catalog = policy?.catalog;
	const registry = catalog?.profiles ?? profiles;
	const trust = catalog?.policy ?? DEFAULT_TRUST_POLICY;
	const definitions = catalog?.definitions ?? FIRST_PARTY_DEFINITIONS;
	const choices = scoped.flatMap<Product>((candidate) => {
		if (!requirement) return [{ ...candidate, definition: undefined }];
		if (
			!requirement.requiredProfiles.some((constraint) =>
				registry.satisfies(candidate.binding.profile, constraint.profileId),
			)
		)
			return [];
		return definitions
			.filter(
				(definition) =>
					definition.providerId === yard.providerId &&
					definition.semantics?.productId === candidate.delivery.productId &&
					definition.semantics.implementsProfiles.some(
						(implementation) =>
							implementation.conformance === "pass" &&
							registry.satisfies(
								implementation.profileId,
								candidate.binding.profile,
							),
					) &&
					permitsPlacement(definition, candidate.region, labels),
			)
			.map((definition) => ({
				...candidate,
				definition: parseProfileDefinition(definition),
			}));
	});
	if (!choices.length)
		throw new Error(
			"No available Yard product satisfies placement and capability requirements.",
		);
	const match =
		requirement &&
		matchCapabilityRequirement({
			resourceName: resource,
			requirement,
			profiles: registry,
			policy: trust,
			nowMs,
			definitions: choices.flatMap((choice) =>
				choice.definition ? [choice.definition] : [],
			),
			yard: {
				yardId: yard.name,
				providerId: yard.providerId,
				bindings: choices.map(({ binding, delivery }) => ({
					profile: binding.profile,
					productId: delivery.productId,
				})),
			},
		});
	if (match && !match.ok)
		throw new Error("The SDK rejected all Yard capability candidates.");
	const ranked = match
		? match.ranking.flatMap((id) =>
				choices.filter((choice) => choice.definition?.id === id),
			)
		: choices;
	return { match, ranked, trust };
}

export async function selectYardDelivery(input: Selection) {
	const { route, resource = "application" } = input;
	const { yard } = route;
	const camp = yard.camps.find((entry) => input.camp === entry.id);
	const candidates = eligibleBindings(input);
	if (!camp || !candidates.length || !route.members.includes(yard))
		throw new Error("The grant must select a reachable prebuilt product.");
	const requirement = yardRequirement(input, candidates);
	const authority = await yardBudget(input, candidates, resource);
	const nowMs = input.nowMs ?? Date.now();
	if (!Number.isSafeInteger(nowMs) || nowMs < 0)
		throw new Error("Invalid Yard evaluation time.");
	const scoped = candidates.flatMap<Available>((candidate) => {
		const offer = authority?.byBinding.get(candidate.key);
		if (
			authority &&
			(!offer?.healthy ||
				offer.availableUnits < (authority.budget.requiredUnits ?? 1) ||
				offer.validFromMs > nowMs ||
				offer.expiresAtMs <= nowMs)
		)
			return [];
		const region = placementRegion(
			candidate.binding,
			yard.regions,
			offer?.region,
		);
		return region === false ? [] : [{ ...candidate, offer, region }];
	});
	const { match, ranked, trust } = matchProducts(
		input,
		requirement,
		scoped,
		{ ...yard.labels, ...camp.labels },
		nowMs,
	);
	const [first] = ranked;
	if (!first || (!authority && (match ? match.tie : ranked.length !== 1)))
		throw new Error("The grant must select one reachable prebuilt product.");
	const incumbent = ranked.find(
		(choice) => choice.key === authority?.budget.incumbentBinding,
	);
	const decision =
		authority &&
		selectBudgetTarget({
			offers: ranked.flatMap((target) =>
				target.offer ? [{ ...target.offer, target }] : [],
			),
			budgetCeilingMicros: authority.budget.budgetCeilingMicros,
			minSavingsToSwitchMicros: authority.budget.minSavingsToSwitchMicros ?? 0,
			...(incumbent && { incumbent }),
		});
	const selected = decision?.selected.target ?? first;
	const { delivery, binding, definition, offer, region } = selected;
	const evidence =
		match || decision
			? {
					...(match &&
						definition && {
							catalogHash: match.catalogHash,
							definitionId: definition.id,
							policyDigest: digest({
								trust,
								requirement,
								region,
								placement: definition.semantics?.placementConstraints,
							}),
						}),
					...(decision &&
						authority &&
						offer && {
							quoteDigest: digest({
								offer,
								budgetCeilingMicros: authority.budget.budgetCeilingMicros,
								requiredUnits: authority.budget.requiredUnits ?? 1,
								minSavingsToSwitchMicros:
									authority.budget.minSavingsToSwitchMicros ?? 0,
							}),
							availableUnits: offer.availableUnits,
							requiredUnits: authority.budget.requiredUnits ?? 1,
							expiresAtMs: offer.expiresAtMs,
							netCostMicros: decision.netCostMicros,
							reason: decision.reason,
						}),
					...(region && { region }),
				}
			: undefined;
	return { delivery, binding, evidence };
}

type Load = Readonly<{
	binding: string;
	selection?: Readonly<{
		availableUnits?: number;
		requiredUnits?: number;
		region?: string;
	}>;
}>;
export function checkYardCapacity(pins: readonly Load[]) {
	const pools = new Map<string, { used: number; available: number }>();
	for (const { binding, selection } of pins) {
		if (selection?.availableUnits === undefined) continue;
		const key = JSON.stringify([binding, selection.region]);
		const pool = pools.get(key);
		const used = (pool?.used ?? 0) + (selection.requiredUnits ?? 1);
		const available = Math.min(
			pool?.available ?? selection.availableUnits,
			selection.availableUnits,
		);
		if (!Number.isSafeInteger(used) || used > available)
			throw new Error(
				"Combined Bindle demand exceeds available Yard capacity.",
			);
		pools.set(key, { used, available });
	}
}
