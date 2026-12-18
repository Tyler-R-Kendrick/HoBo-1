import type { ResourceDefinition } from "../../src/registry/catalog.js";
import type { ComposeAuthority } from "../../src/release/index.js";

function offer(port: string): ResourceDefinition {
	return {
		port,
		id: "yard-" + port,
		providerId: "self",
		features: [],
		regions: ["eu"],
		specificity: 1,
		priority: 1,
		cost: {
			sku: "local",
			marginalPrice: "0",
			unit: "hour",
			pricingStatus: "verified-zero",
		},
		satisfies: (request) =>
			request.port === port ? { kind: "full" } : { kind: "none" },
	};
}
export const composeAuthority: ComposeAuthority = {
	scope: { tenant: "north", project: "demo", environment: "local" },
	placement: { region: "eu" },
	registry: {
		catalogHash: "sha256:local",
		definitions: () => ["web", "database", "worker", "volume"].map(offer),
		providers: () => ["self"],
	},
	roleFor: (_, image) =>
		image.startsWith("web@")
			? "web"
			: image.startsWith("database@")
				? "database"
				: "worker",
	acceptsVolume: (_id, provider, region) =>
		provider === "self" && region === "eu",
};
export function releaseImage(name: string, tag = "a") {
	return name + "@sha256:" + tag.repeat(64);
}
export function composeSource() {
	return {
		services: {
			web: {
				image: releaseImage("web"),
				depends_on: { database: { condition: "service_healthy" } },
				ports: ["8080:80"],
				secrets: ["STORAGE"],
			},
			worker: { image: releaseImage("worker"), depends_on: ["database"] },
			database: { image: releaseImage("database"), volumes: ["files:/data"] },
		},
		volumes: { files: {} },
		secrets: { STORAGE: { external: true } },
	};
}
