import type { ResourceIntent } from "../../src/index.js";

export type ExistingIntent = {
	readonly id: string;
	readonly source: string;
	readonly anchor: string;
	readonly value: ResourceIntent;
};

const CLOUD_PLACEMENT_TEST =
	"tools/control-plane-integration/test/placement.test.ts";
const CLOUD_REGISTRY_TEST =
	"tools/control-plane-integration/test/registry.test.ts";
const CLOUD_BOUNDARY_CONTRACT =
	"tools/control-plane-integration/test/control-plane-boundaries.test.ts";
const CLOUD_INTENT_SRC = "packages/internal/core/control-plane/src/intent.ts";

function kvIntent(overrides: Partial<ResourceIntent> = {}): ResourceIntent {
	return {
		name: "cache",
		port: "kv",
		require: [],
		prefer: [],
		negotiation: "require",
		deps: [],
		objective: "min-cost",
		...overrides,
	};
}

export const EXISTING_INTENTS: readonly ExistingIntent[] = [
	{
		id: "placement/baseline",
		source: CLOUD_PLACEMENT_TEST,
		anchor: `name: "cache",
		port: "kv",
		require: [],
		prefer: [],
		negotiation: "require",
		deps: [],
		objective: "min-cost",`,
		value: kvIntent(),
	},
	{
		id: "placement/selector-region-eq",
		source: CLOUD_PLACEMENT_TEST,
		anchor: `selectors: [{ key: "region", op: "eq", values: ["us-east-1"] }],`,
		value: kvIntent({
			placement: {
				selectors: [{ key: "region", op: "eq", values: ["us-east-1"] }],
				affinities: [],
			},
		}),
	},
	{
		id: "placement/selector-cost-lt",
		source: CLOUD_PLACEMENT_TEST,
		anchor: `selectors: [{ key: "cost", op: "lt", values: ["0.008"] }],`,
		value: kvIntent({
			placement: {
				selectors: [{ key: "cost", op: "lt", values: ["0.008"] }],
				affinities: [],
			},
		}),
	},
	{
		id: "placement/selector-encryption-exists",
		source: CLOUD_PLACEMENT_TEST,
		anchor: `selectors: [{ key: "encryption", op: "exists", values: [] }],`,
		value: kvIntent({
			placement: {
				selectors: [{ key: "encryption", op: "exists", values: [] }],
				affinities: [],
			},
		}),
	},
	{
		id: "placement/selector-latency-lte",
		source: CLOUD_PLACEMENT_TEST,
		anchor: `selectors: [{ key: "latency", op: "lte", values: ["25"] }],`,
		value: kvIntent({
			placement: {
				selectors: [{ key: "latency", op: "lte", values: ["25"] }],
				affinities: [],
			},
		}),
	},
	{
		id: "placement/selector-region-unsatisfiable",
		source: CLOUD_PLACEMENT_TEST,
		anchor: `selectors: [{ key: "region", op: "eq", values: ["mars-north-1"] }],`,
		value: kvIntent({
			placement: {
				selectors: [{ key: "region", op: "eq", values: ["mars-north-1"] }],
				affinities: [],
			},
		}),
	},
	{
		id: "placement/anti-affinity-database-yard",
		source: CLOUD_PLACEMENT_TEST,
		anchor: `{ mode: "anti-affinity", targetPort: "database", scope: "yard" },`,
		value: kvIntent({
			placement: {
				selectors: [],
				affinities: [
					{ mode: "anti-affinity", targetPort: "database", scope: "yard" },
				],
			},
		}),
	},
	{
		id: "placement/affinity-database-yard",
		source: CLOUD_PLACEMENT_TEST,
		anchor: `{ mode: "affinity", targetPort: "database", scope: "yard" },`,
		value: kvIntent({
			placement: {
				selectors: [],
				affinities: [
					{ mode: "affinity", targetPort: "database", scope: "yard" },
				],
			},
		}),
	},
	{
		id: "placement/affinity-database-region",
		source: CLOUD_PLACEMENT_TEST,
		anchor: `{ mode: "affinity", targetPort: "database", scope: "region" },`,
		value: kvIntent({
			placement: {
				selectors: [],
				affinities: [
					{ mode: "affinity", targetPort: "database", scope: "region" },
				],
			},
		}),
	},
	{
		id: "placement/anti-affinity-database-region",
		source: CLOUD_PLACEMENT_TEST,
		anchor: `{ mode: "anti-affinity", targetPort: "database", scope: "region" },`,
		value: kvIntent({
			placement: {
				selectors: [],
				affinities: [
					{ mode: "anti-affinity", targetPort: "database", scope: "region" },
				],
			},
		}),
	},
	{
		id: "placement/anti-affinity-queue-yard",
		source: CLOUD_PLACEMENT_TEST,
		anchor: `{ mode: "anti-affinity", targetPort: "queue", scope: "yard" },`,
		value: kvIntent({
			placement: {
				selectors: [],
				affinities: [
					{ mode: "anti-affinity", targetPort: "queue", scope: "yard" },
				],
			},
		}),
	},
	{
		id: "placement/spread-region",
		source: CLOUD_PLACEMENT_TEST,
		anchor: `name: "cache-b",
				placement: criteria({ spread: { dimension: "region" } }),`,
		value: kvIntent({
			name: "cache-b",
			placement: {
				selectors: [],
				affinities: [],
				spread: { dimension: "region" },
			},
		}),
	},
	{
		id: "placement/spread-yard",
		source: CLOUD_PLACEMENT_TEST,
		anchor: `name: "cache-b",
				placement: criteria({ spread: { dimension: "yard" } }),`,
		value: kvIntent({
			name: "cache-b",
			placement: {
				selectors: [],
				affinities: [],
				spread: { dimension: "yard" },
			},
		}),
	},
	{
		id: "placement/pick-n-2",
		source: CLOUD_PLACEMENT_TEST,
		anchor: `kvIntent({ placement: criteria({ pickN: { count: 2 } }) }),`,
		value: kvIntent({
			placement: { selectors: [], affinities: [], pickN: { count: 2 } },
		}),
	},
	{
		id: "placement/pick-n-2-region-pinned",
		source: CLOUD_PLACEMENT_TEST,
		anchor: `selectors: [{ key: "region", op: "eq", values: ["us-east-1"] }],
					pickN: { count: 2 },`,
		value: kvIntent({
			placement: {
				selectors: [{ key: "region", op: "eq", values: ["us-east-1"] }],
				affinities: [],
				pickN: { count: 2 },
			},
		}),
	},
	{
		id: "placement/determinism-selector-and-affinity",
		source: CLOUD_PLACEMENT_TEST,
		anchor: `selectors: [{ key: "region", op: "in", values: ["us-east-1"] }],
				affinities: [
					{ mode: "anti-affinity", targetPort: "queue", scope: "yard" },
				],`,
		value: kvIntent({
			placement: {
				selectors: [{ key: "region", op: "in", values: ["us-east-1"] }],
				affinities: [
					{ mode: "anti-affinity", targetPort: "queue", scope: "yard" },
				],
			},
		}),
	},
	{
		id: "registry/ledger-namespaced-port",
		source: CLOUD_REGISTRY_TEST,
		anchor: `name: "ledger",
		port,
		require: [],
		prefer: [],
		negotiation: "require",
		deps: [],
		objective: "min-cost",`,
		value: {
			name: "ledger",
			port: "hobo:database",
			require: [],
			prefer: [],
			negotiation: "require",
			deps: [],
			objective: "min-cost",
		},
	},
	{
		id: "contract/catalog-service-compute",
		source: CLOUD_BOUNDARY_CONTRACT,
		anchor: `name: "service",
			port: request.body.port,
			require: request.body.require,
			prefer: [],
			negotiation: "require",
			deps: [],
			objective: "min-cost",`,
		value: {
			name: "service",
			port: "compute",
			require: ["http"],
			prefer: [],
			negotiation: "require",
			deps: [],
			objective: "min-cost",
		},
	},
	{
		id: "contract/registry-checkout-api-gpu",
		source: CLOUD_BOUNDARY_CONTRACT,
		anchor: `name: "checkout-api",
			port: request.body.port,
			require: request.body.require,
			prefer: [],
			negotiation: "require",
			deps: [],
			objective: "min-cost",`,
		value: {
			name: "checkout-api",
			port: "compute",
			require: ["gpu"],
			prefer: [],
			negotiation: "require",
			deps: [],
			objective: "min-cost",
		},
	},
	{
		id: "hello-bindle/assets",
		source: CLOUD_INTENT_SRC,
		anchor: `capabilityPort: "objectStore",
		require: ["durable"],`,
		value: {
			name: "assets",
			port: "objectStore",
			require: ["durable"],
			prefer: [],
			negotiation: "require",
			deps: [],
			objective: "min-cost",
		},
	},
	{
		id: "hello-bindle/sessions",
		source: CLOUD_INTENT_SRC,
		anchor: `{ match: (p) => /kv/i.test(p), capabilityPort: "kv", require: ["eventual"] },`,
		value: {
			name: "sessions",
			port: "kv",
			require: ["eventual"],
			prefer: [],
			negotiation: "require",
			deps: [],
			objective: "min-cost",
		},
	},
	{
		id: "hello-bindle/service",
		source: CLOUD_INTENT_SRC,
		anchor: `capabilityPort = "compute";
				require = ["http"];`,
		value: {
			name: "service",
			port: "compute",
			require: ["http"],
			prefer: [],
			negotiation: "require",
			deps: ["assets", "sessions"],
			objective: "min-cost",
		},
	},
];
