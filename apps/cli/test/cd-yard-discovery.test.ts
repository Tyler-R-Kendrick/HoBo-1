import { camp } from "@hobo/camps";
import { junction } from "@hobo/junctions";
import { yard } from "@hobo/yards/catalog";
import { createResolverRegistry } from "@hobo-labs/core";
import {
	defineStation,
	type ProviderYard,
	registerProviderYard,
	type YardBindingInput,
} from "@hobo-labs/platform-sdk/orchestration";
import { containerApps } from "@hobo-labs/platform-sdk/providers/azure";
import { cloudRun, cloudRunJob } from "@hobo-labs/platform-sdk/providers/gcp";
import {
	deployment,
	service,
} from "@hobo-labs/platform-sdk/providers/kubernetes";
import {
	createPrebuiltCatalog,
	parseYardDeliveries,
	type YardProviderDiscovery,
} from "@hobo-labs/platform-sdk/providers/prebuilt";
import { inMemoryState } from "alchemy/State";
import { expect, it } from "vitest";
import type { ApplicationBundle } from "../src/cd-application.js";
import {
	discoverYardDeliveries,
	yardProviderDiscovery,
} from "../src/cd-yard.js";
import { parseYardRoutes } from "../src/cd-yard-routes.js";

const apiServerUrl = "https://schema.example";
const credentialRef = "owner://DEPLOY";
const subscriptionId = "11111111-2222-3333-4444-555555555555";
const deploymentBinding = {
	...deployment(),
	properties: {
		prebuilt: {
			name: "example",
			namespace: "blue",
			spec: {
				template: { spec: { containers: [{ name: "web" }] } },
			},
		},
	},
};

function configured(
	name: string,
	provider: string,
	bindings: readonly YardBindingInput[],
	properties: Record<string, string> = {},
	bindsEntrypoint = false,
): ProviderYard {
	return registerProviderYard(
		yard(name, { provider, bindings, properties, camps: [camp("preview")] }),
		{
			mappings: {
				container: {
					annotations: ["hobo:dependency"],
					resourceTypes: ["Fixture.Container"],
					operations: [],
					bindsEntrypoint,
					build() {
						throw new Error("No builds in discovery");
					},
				},
			},
			providers() {
				throw new Error("No provider sessions in discovery");
			},
		},
	);
}

const kubernetes = configured(
	"cluster",
	"kubernetes",
	[
		deploymentBinding,
		{ ...service(), properties: { prebuilt: { name: "non-workload" } } },
	],
	{ apiServerUrl },
);
const runSettings = {
	name: "app",
	location: "us-central1",
	serviceAccount: "hosting@hosting-test.iam.gserviceaccount.com",
	cpu: "1",
	memory: "512Mi",
};
const gcp = configured("central", "gcp", [
	{
		...cloudRun(),
		properties: {
			prebuilt: {
				...runSettings,
				minInstances: 1,
				maxInstances: 2,
				concurrency: 10,
			},
		},
	},
	{
		...cloudRunJob(),
		properties: {
			prebuilt: {
				...runSettings,
				tasks: 1,
				parallelism: 1,
				maxRetries: 0,
				taskTimeoutSeconds: 60,
			},
		},
	},
]);
const azure = configured("east", "azure", [
	{
		...containerApps(),
		properties: {
			prebuilt: {
				name: "app",
				location: "eastus",
				managedEnvironmentId: `/subscriptions/${subscriptionId}/resourceGroups/hosting/providers/Microsoft.App/managedEnvironments/env`,
				cpu: 0.5,
				memory: "1Gi",
				minReplicas: 1,
				maxReplicas: 2,
			},
		},
	},
]);
const mapping = {
	profile: "runtime.container/v1",
	productId: "vendor.container/v1",
	properties: { primitive: "container", kind: "oci", port: 8080 },
};
const alchemy = configured("hosting", "vendor", [mapping]);
const station = defineStation("station", {
	yards: [kubernetes, gcp, azure, alchemy],
});
const artifactDigest = `sha256:${"a".repeat(64)}`;
const image = `us-docker.pkg.dev/hosting-test/images/app@${artifactDigest}`;
const entry = Buffer.from(image);
const app: ApplicationBundle = {
	spec: {
		schemaVersion: "hobo.application/v1",
		bindle: "service",
		version: "1",
		kind: "oci",
		platform: "linux",
		arch: "x64",
		entry: "image",
		files: ["image"],
	},
	entry,
	files: new Map([["image", entry]]),
};
const release = {
	owner: `sha256:${"b".repeat(64)}`,
	freight: `sha256:${"c".repeat(64)}`,
	app,
	image,
	artifactDigest,
};

it("derives compatible bound products and native destination pins without builds or sessions", async () => {
	const providers = [
		{ yard: kubernetes, native: { credentialRef } },
		{
			yard: gcp,
			native: { credentialRef, options: { projectId: "hosting-test" } },
		},
		{
			yard: azure,
			native: {
				credentialRef,
				options: { subscriptionId, resourceGroup: "hosting" },
			},
		},
		{ yard: alchemy, alchemy: { state: inMemoryState() } },
	] satisfies YardProviderDiscovery;
	const deliveries = discoverYardDeliveries(station, providers);
	const registration = {
		station,
		junctions: [
			junction("express", { yards: [kubernetes, gcp, azure, alchemy] }),
		],
		providers,
	};
	const { byYard } = parseYardRoutes(registration);
	const sdk = parseYardDeliveries(station, registration);
	expect(deliveries.map((d) => d.productId)).toEqual([
		deployment().productId,
		cloudRunJob().productId,
		cloudRun().productId,
		containerApps().productId,
		mapping.productId,
	]);
	for (const [i, delivery] of deliveries.entries()) {
		expect(delivery.yard).toBe([kubernetes, gcp, gcp, azure, alchemy][i]);
		expect(delivery.bindingKey).toContain(delivery.productId);
		const route = byYard.get(delivery.yard.name);
		const cli = route?.deliveries.find(
			(candidate) => candidate.productId === delivery.productId,
		);
		expect(cli?.yard).toBe(sdk[i]?.yard);
		expect(cli?.bindingKey).toBe(sdk[i]?.bindingKey);
		expect(await cli?.projectionDigest?.(release)).toBe(
			await sdk[i]?.projectionDigest?.(release),
		);
		expect(delivery.kinds).toEqual(["oci"]);
		expect(await delivery.projectionDigest?.(release)).toMatch(
			/^sha256:[a-f0-9]{64}$/u,
		);
	}
	const [other] = discoverYardDeliveries(station, [
		{
			yard: gcp,
			native: { credentialRef, options: { projectId: "another-project" } },
		},
	]);
	expect(await other?.projectionDigest?.(release)).not.toBe(
		await deliveries[1]?.projectionDigest?.(release),
	);
});

it("checks Yard identity before dispatching registry code and refuses duplicate or redirected scopes", () => {
	const alias = configured("cluster", "kubernetes", [deploymentBinding], {
		apiServerUrl,
	});
	const bound = { yard: kubernetes, native: { credentialRef } } as const;
	expect(() =>
		discoverYardDeliveries(station, [
			{
				yard: kubernetes,
				native: {
					credentialRef,
					registry() {
						throw new Error("Unexpected registry");
					},
				},
			},
			{ yard: alias, native: { credentialRef } },
		]),
	).toThrow(/registered/);
	expect(() => discoverYardDeliveries(station, [bound, bound])).toThrow(
		/unique/,
	);
	expect(() =>
		discoverYardDeliveries(station, [
			{
				yard: kubernetes,
				native: {
					credentialRef,
					options: { apiServerUrl: "https://elsewhere.example" },
				},
			},
		]),
	).toThrow(/conflicts/);
	expect(() =>
		discoverYardDeliveries(station, [
			{
				yard: azure,
				native: { credentialRef, options: { projectId: "other" } },
			},
		]),
	).toThrow();
	expect(
		yardProviderDiscovery.safeParse([
			{ yard: kubernetes, native: { credentialRef, token: "forbidden" } },
		]).success,
	).toBe(false);
});

it("rejects source-only mappings, unsupported registries and incompatible Alchemy overrides", () => {
	const source = configured("source", "vendor", [mapping], {}, true);
	const state = inMemoryState();
	expect(() =>
		discoverYardDeliveries(defineStation("s", { yards: [source] }), [
			{ yard: source, alchemy: { state } },
		]),
	).toThrow(/prebuilt/);
	expect(() =>
		discoverYardDeliveries(station, [
			{ yard: alchemy, native: { credentialRef } },
		]),
	).toThrow(/registry/);
	expect(() =>
		discoverYardDeliveries(station, [
			{
				yard: alchemy,
				alchemy: {
					state,
					products: [
						{
							productId: "other",
							kind: "oci",
							primitive: "container",
							port: 8080,
						},
					],
				},
			},
		]),
	).toThrow(/compatible/);
});

it("accepts explicitly configured SDK registries on an independent prebuilt host", async () => {
	const productId = "custom.workload/v1";
	const host = configured("bare-metal", "custom", [
		{
			profile: "runtime.container/v1",
			productId,
			properties: { prebuilt: { name: "app" } },
		},
	]);
	const registry = () =>
		createResolverRegistry([
			{
				providerId: "custom",
				productId,
				async read(request, http) {
					await http({
						method: "GET",
						timeoutMs: 5000,
						maxResponseBytes: 65536,
						url: `https://host.example/releases/${request.ref.logicalId}`,
						headers: {},
					});
					return undefined;
				},
				async reconcile() {
					throw new Error("No mutation in discovery");
				},
				async delete() {
					throw new Error("No deletion in discovery");
				},
			},
		]);
	const catalog = createPrebuiltCatalog([
		{ providerId: "custom", products: [productId], registry: () => registry },
	]);
	const registration = defineStation("station", { yards: [host] });
	for (const native of [
		{ credentialRef, registry },
		{ credentialRef, catalog },
	]) {
		const [delivery] = discoverYardDeliveries(registration, [
			{ yard: host, native },
		]);
		expect(delivery?.productId).toBe(productId);
		expect(await delivery?.projectionDigest?.(release)).toMatch(
			/^sha256:[a-f0-9]{64}$/u,
		);
	}
});

it("refuses Alchemy port substitution and ambiguous Kubernetes endpoints", () => {
	expect(() =>
		discoverYardDeliveries(station, [
			{
				yard: alchemy,
				alchemy: {
					state: inMemoryState(),
					products: [
						{
							productId: mapping.productId,
							primitive: "container",
							kind: "oci",
							port: 9999,
						},
					],
				},
			},
		]),
	).toThrow(/conflicts/);
	for (const target of [
		"https://operator@cluster.example",
		"https://cluster.example/other",
		"https://cluster.example?name=other",
	]) {
		expect(
			yardProviderDiscovery.safeParse([
				{
					yard: kubernetes,
					native: { credentialRef, options: { apiServerUrl: target } },
				},
			]).success,
		).toBe(false);
	}
});
