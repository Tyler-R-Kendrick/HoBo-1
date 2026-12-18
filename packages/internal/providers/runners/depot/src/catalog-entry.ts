import { type JsonObject, parseJsonObject } from "@hobo/core/json";
import { featureMatcher } from "@hobo/core/provider-mapping";
import {
	BUILD_MACHINE_CATEGORY,
	CATEGORY_PORTS,
	type ExecutionHostCategory,
	RUNNER_CATEGORY,
} from "@hobo/runners-github";
import {
	COST_FACTS,
	DEFAULT_REGIONS,
	DEPOT_PROVIDER_ID,
	publishCapabilityManifest,
} from "./manifest.js";

const FEATURES = {
	[RUNNER_CATEGORY]: ["ci-job", "workflow-dispatch", "depot-managed-runner"],
	[BUILD_MACHINE_CATEGORY]: [
		"container-build",
		"remote-buildkit",
		"shared-cache",
	],
} satisfies Record<ExecutionHostCategory, string[]>;

export interface DepotCatalogEntry {
	id: string;
	regions: string[];
	capabilities: Array<{
		port: string;
		satisfies(req: { port: string; features?: string[] }): {
			kind: string;
			missing?: string[];
		};
		estimateCost(req: { port: string }): {
			marginalPrice: string;
			sku: string;
			unit: string;
		};
	}>;
	capabilityManifest(): {
		providerId: string;
		published: Record<string, string>;
		capabilities: JsonObject;
		cost: JsonObject;
	};
}

export function createDepotCatalogEntry(): DepotCatalogEntry {
	const published = publishCapabilityManifest();
	const categories: ExecutionHostCategory[] = [
		RUNNER_CATEGORY,
		BUILD_MACHINE_CATEGORY,
	];

	return {
		id: DEPOT_PROVIDER_ID,
		regions: [...DEFAULT_REGIONS],
		capabilities: categories.map((category) => {
			const port = CATEGORY_PORTS[category];
			const features = FEATURES[category];
			const fact = COST_FACTS[category];
			return {
				port,
				satisfies: featureMatcher({ port, features }),
				estimateCost() {
					return {
						marginalPrice: fact.marginalPrice,
						sku: fact.sku,
						unit: fact.unit,
					};
				},
			};
		}),
		capabilityManifest() {
			return {
				providerId: DEPOT_PROVIDER_ID,
				published: { ...published },
				capabilities: parseJsonObject(
					published["/.well-known/capability-manifest/capabilities.json"],
				),
				cost: parseJsonObject(
					published["/.well-known/capability-manifest/cost.json"],
				),
			};
		},
	};
}
