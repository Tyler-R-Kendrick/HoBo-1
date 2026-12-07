import { type JsonObject, parseJsonObject } from "@hobo/core/json";
import {
	BUILD_MACHINE_CATEGORY,
	CATEGORY_PORTS,
	type ExecutionHostCategory,
	RUNNER_CATEGORY,
} from "@hobo/runners-github";
import {
	BLACKSMITH_PROVIDER_ID,
	COST_FACTS,
	DEFAULT_REGIONS,
	publishCapabilityManifest,
} from "./manifest.js";

const FEATURES = {
	[RUNNER_CATEGORY]: ["ci-job", "workflow-dispatch", "fast-runner"],
	[BUILD_MACHINE_CATEGORY]: [
		"container-build",
		"ghcr-publish",
		"docker-layer-cache",
	],
} satisfies Record<ExecutionHostCategory, string[]>;

export interface BlacksmithCatalogEntry {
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

export function createBlacksmithCatalogEntry(): BlacksmithCatalogEntry {
	const published = publishCapabilityManifest();
	const categories: ExecutionHostCategory[] = [
		RUNNER_CATEGORY,
		BUILD_MACHINE_CATEGORY,
	];

	return {
		id: BLACKSMITH_PROVIDER_ID,
		regions: [...DEFAULT_REGIONS],
		capabilities: categories.map((category) => {
			const port = CATEGORY_PORTS[category];
			const features = FEATURES[category];
			const fact = COST_FACTS[category];
			return {
				port,
				satisfies(req: { port: string; features?: string[] }) {
					if (req.port !== port) {
						return { kind: "none" };
					}
					const missing = (req.features ?? []).filter(
						(feature) => !features.includes(feature),
					);
					return missing.length === 0
						? { kind: "full" }
						: { kind: "partial", missing };
				},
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
				providerId: BLACKSMITH_PROVIDER_ID,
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
