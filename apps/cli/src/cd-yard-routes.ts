import { isDeepStrictEqual } from "node:util";
import {
	CONNECTIVITY_TIER_LEVELS,
	type ConnectivityTierName,
	deriveConnectivityPlan,
	type JunctionDefinition,
	junction,
} from "@hobo/junctions";
import {
	defineStation,
	isProviderYard,
	type ProviderYard,
	type StationManifest,
} from "@hobo-labs/platform-sdk/orchestration";
import {
	parseYardDeliveries,
	type YardDelivery,
} from "@hobo-labs/platform-sdk/providers/prebuilt";
import { z } from "zod";
import { type YardMigration, yardMigrations } from "./cd-yard-migration.js";
import {
	type YardSelectionPolicy,
	yardSelectionPolicy,
} from "./cd-yard-selection.js";
import { type YardTraffic, yardTrafficSchema } from "./cd-yard-traffic.js";
import { isJsonArray, isJsonObject, isJsonString } from "./json.js";

export type YardRoute = Readonly<{
	yard: ProviderYard;
	junction: string;
	members: readonly ProviderYard[];
	selection?: YardSelectionPolicy | undefined;
	traffic?: YardTraffic | undefined;
	migrations?: readonly YardMigration[] | undefined;
	deliveries: readonly YardDelivery[];
}>;

const isolation = z.object({
	tenant: z.string().min(1),
	residency: z.string(),
	airgap: z.boolean(),
	trustDomain: z.string(),
});
const memberManifest = z.object({
	yardName: z.string(),
	region: z.string().nullable(),
	capabilities: z.array(
		z.custom<ConnectivityTierName>(
			(value) =>
				isJsonString(value) && Object.hasOwn(CONNECTIVITY_TIER_LEVELS, value),
		),
	),
	residency: z.array(z.string()),
});

function isRegistration<T>(input: T) {
	if (
		!isJsonObject(input) ||
		!isJsonString(input.name) ||
		!isJsonArray(input.yards) ||
		!input.yards.every(isProviderYard)
	)
		return false;
	return isDeepStrictEqual(
		input,
		defineStation(input.name, {
			yards: input.yards,
			isolation: isolation.parse(input.isolation),
		}),
	);
}

function isJunction<T>(input: T) {
	if (
		!isJsonObject(input) ||
		!isJsonString(input.name) ||
		!isJsonArray(input.yards) ||
		!input.yards.every(isProviderYard) ||
		!isJsonArray(input.members)
	)
		return false;
	const manifests = Object.fromEntries(
		input.members.map((member) => {
			const { yardName, region, ...manifest } = memberManifest.parse(member);
			return [yardName, region === null ? manifest : { ...manifest, region }];
		}),
	);
	return isDeepStrictEqual(
		input,
		junction(input.name, { yards: input.yards, manifests }),
	);
}

const registration = z.object({
	station: z.custom<StationManifest>(isRegistration),
	junctions: z.array(z.custom<JunctionDefinition>(isJunction)).min(1),
	traffic: z.array(yardTrafficSchema).optional(),
	selection: z
		.array(
			z.strictObject({
				yard: z.custom<ProviderYard>(isProviderYard),
				policy: yardSelectionPolicy,
			}),
		)
		.optional(),
	migrations: yardMigrations.optional(),
});

export function parseYardRoutes<T>(input: T) {
	const { station, junctions, traffic, selection, migrations } =
		registration.parse(input);
	const deliveries = parseYardDeliveries(station, input);
	for (const policies of [traffic ?? [], selection ?? []]) {
		const seen = new Set<ProviderYard>();
		for (const entry of policies) {
			if (
				seen.has(entry.yard) ||
				!deliveries.some((d) => d.yard === entry.yard)
			)
				throw new TypeError("Duplicate or unreachable Yard policy.");
			seen.add(entry.yard);
		}
	}
	const byYard = new Map<string, YardRoute>();
	const names = new Set<string>();
	const connections = new Map<ProviderYard, JunctionDefinition | null>();
	for (const link of junctions) {
		if (
			names.has(link.name) ||
			deriveConnectivityPlan(link).residencyConflicts.length
		)
			throw new TypeError("Duplicate or incompatible Junction");
		names.add(link.name);
		for (const yard of link.yards) {
			if (!station.yards.includes(yard))
				throw new TypeError("Unregistered Junction member");
			connections.set(yard, connections.has(yard) ? null : link);
		}
	}
	for (const delivery of deliveries) {
		const { yard } = delivery;
		const link = connections.get(yard);
		const previous = byYard.get(yard.name)?.deliveries ?? [];
		if (!link || !yard.camps.length)
			throw new TypeError("Unreachable or ambiguous Yard delivery");
		byYard.set(
			yard.name,
			Object.freeze({
				yard,
				junction: link.name,
				members: link.yards,
				selection: selection?.find((p) => p.yard === yard)?.policy,
				traffic: traffic?.find((p) => p.yard === yard),
				migrations,
				deliveries: Object.freeze([...previous, delivery]),
			}),
		);
	}
	return { station, byYard };
}
