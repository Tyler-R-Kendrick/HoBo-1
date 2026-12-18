import { describe, expect, it } from "vitest";
import {
	contentHashOf,
	createLocalYardGenerationConnector,
	createYardGenerationSaga,
	createYardRuntimeCatalog,
	DEFAULT_YARD_GENERATION_POLICY,
	parseRequestedYardLayout,
	planYardGeneration,
} from "../src/index.js";

const connector = createLocalYardGenerationConnector();
const runtimes = createYardRuntimeCatalog();
runtimes.register({
	schemaVersion: "hobo.yard-runtime/v1",
	runtimeId: "local-yard/v1",
	providerId: "local",
	version: "1",
	supportedLayout: { regions: [], capabilities: [], requireProperties: [] },
	resolverCatalogHash: contentHashOf("resolvers"),
	generatorConnectorId: connector.id,
	default: true,
	priority: 1,
	requiredPermissions: [],
	conformanceRef: "ref",
	conformanceHash: contentHashOf("conformance"),
	status: "approved",
});
const policy = {
	...DEFAULT_YARD_GENERATION_POLICY,
	effect: "allow-if-no-match" as const,
	requireApproval: false,
	requireAttestation: false,
};
function plan(tag: string) {
	return planYardGeneration({
		ownerTenantId: "tenant",
		requestedLayout: parseRequestedYardLayout({
			providerId: "local",
			residency: [tag],
		}),
		runtimeCatalog: runtimes.snapshot(),
		policy,
		allowGenerationRequested: true,
		attemptId: "attempt:1",
	});
}

describe("direct Yard generation residency", () => {
	it.each(["atlantis", "unknown:eu", "pii:atlantis"])(
		"refuses to parse a requested layout with invalid tag %s",
		(tag) => {
			expect(() =>
				parseRequestedYardLayout({ providerId: "local", residency: [tag] }),
			).toThrow(/residency contains an invalid tag/);
		},
	);

	it("allows planning a valid explicit residency tag", () => {
		expect(plan("pii:eu").allowed).toBe(true);
	});

	it("still invokes a connector for a valid plan", async () => {
		const accepted = plan("eu");
		if (!accepted.allowed) throw new Error("valid generation fixture denied");
		let calls = 0;
		const monitored = {
			...connector,
			async provision(input: typeof accepted.plan) {
				calls++;
				return connector.provision(input);
			},
		};
		const saga = createYardGenerationSaga({
			authorizePlan: () => true,
			connectors: new Map([[connector.id, monitored]]),
		});
		await saga.run(accepted.plan);
		expect(calls).toBe(1);
	});
});
