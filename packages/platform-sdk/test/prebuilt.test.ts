import { lambda } from "@hobo/cloud-aws";
import { workers } from "@hobo/cloud-cloudflare";
import {
	createResolverRegistry,
	RESOLVER_CONTRACT,
	type ResolveOutcome,
} from "@hobo/core";
import { yardBindingRowKey } from "@hobo/manifest-bindings";
import { yard } from "@hobo/yards/catalog";
import {
	defineStation,
	providerKey,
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
	discoverYardDeliveries,
	nativeWorkload,
	parseYardDeliveries,
	prebuiltCatalog,
	prebuiltNativeProducts,
	validateApplication,
	type YardDeliveryRegistration,
	type YardRelease,
	yardArtifact,
} from "@hobo-labs/platform-sdk/providers/prebuilt";
import { inMemoryState } from "alchemy/State";
import { expect, it } from "vitest";

function offline(): never {
	throw new Error(
		"Discovery must not resolve credentials or execute a mapping.",
	);
}

it("exposes just the registered prebuilt products and rejects a shadowing plugin", () => {
	const binding = deployment();
	const other = service();
	const { productId } = binding;
	if (!productId || !other.productId)
		throw new Error("Expected named products");
	const site = registerProviderYard(
		yard("blue", {
			provider: "kubernetes",
			bindings: [binding, other],
			properties: { apiServerUrl: "https://api.example" },
		}),
		{ providers: offline, mappings: { container: { build: offline } } },
	);
	const registry = prebuiltCatalog(site)(offline, offline);
	expect(registry.get(productId)?.read).toBeTypeOf("function");
	expect(registry.get(other.productId)).toBeUndefined();
	expect(() =>
		createPrebuiltCatalog([
			{
				providerId: "plugin",
				products: [productId],
				registry: offline,
			},
		]),
	).toThrow(/Ambiguous/);
});

const fixtures: readonly {
	provider: string;
	binding: YardBindingInput;
	workload: string;
	scope: Record<string, string>;
}[] = [
	{
		provider: "kubernetes",
		binding: deployment(),
		workload: "deployment",
		scope: { apiServerUrl: "https://cluster.example" },
	},
	{
		provider: "gcp",
		binding: cloudRun(),
		workload: "serviceId",
		scope: { projectId: "hosting-test" },
	},
	{
		provider: "gcp",
		binding: cloudRunJob(),
		workload: "jobId",
		scope: { projectId: "hosting-test" },
	},
	{
		provider: "azure",
		binding: containerApps(),
		workload: "containerApp",
		scope: {
			subscriptionId: "11111111-2222-3333-4444-555555555555",
			resourceGroup: "hosting",
		},
	},
	{
		provider: "aws",
		binding: lambda(),
		workload: "lambda",
		scope: { region: "us-east-1" },
	},
	{
		provider: "cloudflare",
		binding: workers(),
		workload: "worker",
		scope: { accountId: "shop" },
	},
];

it("lists every built-in native product exactly once in an immutable catalog", () => {
	expect(Object.isFrozen(prebuiltNativeProducts)).toBe(true);
	expect(prebuiltNativeProducts.every(Object.isFrozen)).toBe(true);
	expect(prebuiltNativeProducts.map((p) => p.productId).sort()).toEqual(
		fixtures.map((f) => f.binding.productId).sort(),
	);
});

it.each(prebuiltNativeProducts)(
	"discovers $productId on $providerId without reading credentials or starting a provider",
	({ providerId, productId }) => {
		const fixture = fixtures.find(
			(candidate) => candidate.binding.productId === productId,
		);
		if (!fixture) throw new Error(`Missing catalog fixture for ${productId}`);
		const { provider, binding, workload, scope } = fixture;
		expect(providerKey(providerId)).toBe(provider);
		expect(nativeWorkload(productId)).toBe(workload);
		const host = registerProviderYard(
			yard("production", {
				provider,
				bindings: [{ ...binding, properties: { prebuilt: { name: "shop" } } }],
				properties: scope,
			}),
			{ providers: offline, mappings: { container: { build: offline } } },
		);
		const [row] = host.bindings;
		if (!row) throw new Error("Missing native binding");
		const registry = prebuiltCatalog(host)(offline, offline);
		const resolver = registry.get(productId);
		if (!resolver) throw new Error("Missing native resolver");
		expect(resolver.productId).toBe(productId);
		expect(providerKey(resolver.providerId)).toBe(provider);
		expect(resolver.read).toBeTypeOf("function");
		expect(resolver.reconcile).toBeTypeOf("function");
		const station = defineStation("shop", { yards: [host] });
		const matches = discoverYardDeliveries(station, [
			{ yard: host, native: { credentialRef: "owner://DEPLOY" } },
		]);
		expect(matches).toHaveLength(1);
		expect(matches[0]?.yard).toBe(host);
		expect(matches[0]).toMatchObject({
			productId,
			bindingKey: yardBindingRowKey(row),
			mode: "prebuilt",
			kinds: [workload === "worker" ? "worker" : "oci"],
		});
	},
);

const artifactDigest = `sha256:${"a".repeat(64)}`;
const image = `registry.example/app@${artifactDigest}`;
const entry = Buffer.from(image);
const app = {
	spec: validateApplication({
		schemaVersion: "hobo.application/v1",
		bindle: "shop",
		version: "1",
		kind: "oci",
		platform: "linux",
		arch: "x64",
		entry: "image",
		files: ["image"],
	}),
	entry,
	files: new Map([["image", entry]]),
};

function configured(
	name: string,
	properties: Record<string, string | number | { name: string }>,
) {
	return registerProviderYard(
		yard(name, {
			provider: "vendor",
			bindings: [
				{
					profile: "runtime.container/v1",
					productId: "vendor.container/v1",
					properties,
				},
			],
		}),
		{
			providers: offline,
			mappings: {
				container: {
					build: offline,
					bindsEntrypoint: false,
					annotations: ["hobo:dependency"],
					operations: [],
					resourceTypes: ["Vendor.Container"],
				},
			},
		},
	);
}

it("uses one Station registration for Alchemy and a native plugin, verifies the retained image and independently observes it", async () => {
	const host = configured("host", { prebuilt: { name: "shop" } });
	const cloud = configured("cloud", {
		primitive: "container",
		kind: "oci",
		port: 8080,
	});
	const station = defineStation("team", { yards: [host, cloud] });
	const productId = "vendor.container/v1";
	const calls: string[] = [];
	let live: ResolveOutcome | undefined;
	const registry = createResolverRegistry([
		{
			productId,
			providerId: "vendor",
			async read(request, http) {
				await http({
					method: "GET",
					url: `https://host.example/${request.ref.logicalId}`,
					headers: {},
					maxResponseBytes: 1024,
					timeoutMs: 2000,
				});
				return live;
			},
			async reconcile(request, http) {
				expect(request.desired.image).toBe(image);
				await http({
					method: "PUT",
					url: `https://host.example/${request.ref.logicalId}`,
					headers: {},
					maxResponseBytes: 1024,
					timeoutMs: 2000,
				});
				live = {
					contract: RESOLVER_CONTRACT,
					action: "create",
					physicalId: request.ref.logicalId,
					outputs: { artifactDigest, ready: true },
					diagnostics: [],
				};
				return live;
			},
			delete: offline,
		},
	]);
	const catalog = createPrebuiltCatalog([
		{
			providerId: "vendor",
			products: [productId],
			registry: () => () => registry,
		},
	]);
	const registration = {
		providers: [
			{ yard: host, native: { credentialRef: "owner://DEPLOY", catalog } },
			{ yard: cloud, alchemy: { state: inMemoryState() } },
		],
	} satisfies YardDeliveryRegistration;
	const [native, alchemy] = discoverYardDeliveries(
		station,
		registration.providers,
	);
	if (!native || !alchemy) throw new Error("Missing SDK deliveries");
	expect(native.yard).toBe(host);
	expect(alchemy.yard).toBe(cloud);
	expect(native.bindingKey).toContain(productId);
	expect(alchemy.bindingKey).toContain(productId);
	expect(() =>
		parseYardDeliveries(station, { ...registration, deliveries: [native] }),
	).toThrow(/ambiguous/);
	expect(() =>
		parseYardDeliveries(station, {
			deliveries: [{ ...native, bindingKey: "other" }],
		}),
	).toThrow(/Unreachable/);
	const release: YardRelease = {
		...yardArtifact(app),
		app,
		yard: host,
		productId,
		tenant: "one",
		station: station.name,
		junction: "express",
		camp: "host/live",
		environment: "production",
		freight: `sha256:${"b".repeat(64)}`,
		owner: `sha256:${"c".repeat(64)}`,
		fence: 1n,
		signal: new AbortController().signal,
		credentials: { resolve: offline },
		http: async (call) => {
			calls.push(call.method);
			expect(call.url).toBe(`https://host.example/shop-${"b".repeat(16)}`);
			return { status: 200, headers: {}, body: "" };
		},
	};
	for (const delivery of [native, alchemy]) {
		const candidate = { ...release, yard: delivery.yard };
		expect(() => delivery.prepare({ ...candidate, fence: 0n })).toThrow(
			/binding/,
		);
		expect(() =>
			delivery.prepare({ ...candidate, freight: "mutable" }),
		).toThrow(/binding/);
		expect(() =>
			delivery.prepare({
				...candidate,
				image: `other.example/app@${artifactDigest}`,
			}),
		).toThrow(/digest/);
	}
	const projectionDigest = await native.projectionDigest?.(release);
	expect(projectionDigest).toMatch(/^sha256:/u);
	expect(calls).toEqual([]);
	const operation = native.prepare({ ...release, projectionDigest });
	const physicalId = await operation.apply();
	expect(await operation.observe()).toEqual({
		physicalId,
		artifactDigest,
		ready: true,
	});
	expect(await operation.apply()).toBe(physicalId);
	expect(calls).toEqual(["GET", "PUT", "GET", "GET"]);
});

it("rejects inconsistent retained files before provider selection", () => {
	expect(() => yardArtifact({ ...app, entry: Buffer.from("other") })).toThrow(
		/retained/,
	);
	expect(() =>
		yardArtifact({ ...app, files: new Map([...app.files, ["extra", entry]]) }),
	).toThrow(/retained/);
});
