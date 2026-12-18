import { sha256Digest } from "@hobo/cd-core/artifacts";
import { lambda } from "@hobo/cloud-aws";
import { workers } from "@hobo/cloud-cloudflare";
import { yard } from "@hobo/yards/catalog";
import {
	createResolverRegistry,
	type HttpTransport,
	type JsonObject,
	RESOLVER_CONTRACT,
	type ResolveOutcome,
	type ResourceResolver,
} from "@hobo-labs/core";
import {
	defineStation,
	registerProviderYard,
	type YardBindingInput,
} from "@hobo-labs/platform-sdk/orchestration";
import {
	azureResolverRegistry,
	containerApps,
} from "@hobo-labs/platform-sdk/providers/azure";
import {
	cloudRun,
	gcpResolverRegistry,
} from "@hobo-labs/platform-sdk/providers/gcp";
import {
	deployment,
	kubernetesResolverRegistry,
} from "@hobo-labs/platform-sdk/providers/kubernetes";
import { empty } from "effect/Layer";
import { describe, expect, it } from "vitest";
import {
	discoverYardDeliveries,
	type NativeYardOptions,
	nativeYardDeliveries,
} from "../src/cd-yard.js";
import type { YardDelivery, YardRelease } from "../src/cd-yard-contract.js";
import { isJsonObject, isJsonString, parseJsonObject } from "../src/json.js";

const artifactDigest = `sha256:${"a".repeat(64)}`;
const freight = `sha256:${"b".repeat(64)}`;
const owner = `sha256:${"c".repeat(64)}`;
const image = `us-docker.pkg.dev/hosting-test/images/app@${artifactDigest}`;
const name = `app-${"b".repeat(16)}`;
const credentialRef = "owner://HOST";
const entry = Buffer.from(image);

function configuredYard(provider: string, ...bindings: YardBindingInput[]) {
	return registerProviderYard(yard("edge", { provider, bindings }), {
		mappings: {
			web: {
				build() {
					throw new Error("Native delivery cannot run an IaC build.");
				},
			},
		},
		providers: () => empty,
	});
}

function release(
	{ yard, productId }: YardDelivery,
	http: HttpTransport,
): YardRelease {
	return {
		yard,
		productId,
		tenant: "acme",
		station: "station",
		junction: "joined",
		camp: "prod",
		environment: "production",
		app: {
			spec: {
				schemaVersion: "hobo.application/v1",
				bindle: "app",
				version: "1",
				kind: "oci",
				platform: "linux",
				arch: "x64",
				entry: "image",
				files: ["image"],
			},
			files: new Map([["image", entry]]),
			entry,
		},
		freight,
		artifactDigest,
		image,
		owner,
		fence: 4n,
		signal: new AbortController().signal,
		credentials: {
			async resolve(ref, scope) {
				expect([ref, scope]).toEqual([credentialRef, "cd-realize:prod"]);
				return { token: "fixture" };
			},
		},
		http,
	};
}

function fields(value: JsonObject[string] | undefined): JsonObject {
	if (!isJsonObject(value)) throw new Error("Missing Deployment fields.");
	return value;
}
function response(body: JsonObject, status = 200) {
	return { body: JSON.stringify(body), status, headers: {} };
}

function single(deliveries: readonly YardDelivery[]) {
	const [delivery] = deliveries;
	if (!delivery || deliveries.length !== 1)
		throw new Error("Expected one compatible native binding.");
	return delivery;
}

describe("native Yard delivery", () => {
	it("routes the pinned image into the registered Kubernetes Deployment and reads its rollout", async () => {
		const target = (container: JsonObject, replicas = 1, shared = false) =>
			configuredYard("kubernetes", {
				...deployment(),
				properties: {
					prebuilt: {
						name: "app",
						namespace: "shop",
						spec: {
							replicas,
							template: {
								metadata: shared ? { labels: { app: "shop" } } : {},
								spec: { containers: [container] },
							},
						},
					},
				},
			});
		const options: NativeYardOptions = {
			credentialRef,
			registry: (resolveCredential) =>
				kubernetesResolverRegistry({
					apiServerUrl: "https://cluster.example",
					resolveCredential,
				}),
		};
		const app = { name: "http" };
		const deliveryFor = (container: JsonObject, replicas = 1, shared = false) =>
			single(
				nativeYardDeliveries(target(container, replicas, shared), options),
			);
		let live: JsonObject | undefined;
		let deploymentName = "";
		let injectPod = false;
		const lookups = new Set<string>();
		const transport: HttpTransport = async (req) => {
			const path =
				"https://cluster.example/apis/apps/v1/namespaces/shop/deployments";
			if (req.method === "GET") {
				const url = new URL(req.url);
				if (url.pathname === "/api/v1/namespaces/shop/pods") {
					expect(url.origin).toBe("https://cluster.example");
					const revision = deploymentName.slice(4);
					expect(url.searchParams.get("labelSelector")).toBe(
						"cd.hobo.run/revision=" + revision,
					);
					return response({
						metadata: {},
						items: [
							{
								metadata: {
									namespace: "shop",
									labels: { "cd.hobo.run/revision": revision },
								},
								spec: {
									containers: [{ ...app, image }],
									...(injectPod
										? { initContainers: [{ image: "bad" }] }
										: undefined),
								},
								status: { containerStatuses: [{ name: "http", ready: true }] },
							},
						],
					});
				}
				expect(req.url.startsWith(path + "/app-")).toBe(true);
				lookups.add(req.url);
				return live
					? response(live)
					: response({ kind: "Status", reason: "NotFound", code: 404 }, 404);
			}
			expect(req.method).toBe("POST");
			expect(req.url).toBe(path);
			const input = parseJsonObject(req.body ?? "");
			if (!isJsonObject(input.metadata) || !isJsonString(input.metadata.name))
				throw new Error("Missing Deployment name.");
			deploymentName = input.metadata.name;
			expect(deploymentName).toMatch(/^app-[a-f0-9]{32}$/u);
			const labels = { "cd.hobo.run/revision": deploymentName.slice(4) };
			expect(input).toMatchObject({
				kind: "Deployment",
				metadata: {
					namespace: "shop",
					labels: { "cd.hobo.run/owner": owner.slice(7, 39) },
				},
				spec: {
					selector: { matchLabels: labels },
					template: {
						metadata: { labels },
						spec: { containers: [{ name: "http", image }] },
					},
				},
			});
			live = Object.assign(Object.create(null), input, {
				metadata: {
					...fields(input.metadata),
					resourceVersion: "1",
					uid: "aead07b7-abcd-4051-b937-987654321012",
					generation: 1,
				},
				status: {
					observedGeneration: 1,
					updatedReplicas: 1,
					availableReplicas: 1,
					replicas: 1,
					readyReplicas: 1,
				},
			});
			return response(live, 201);
		};
		const conflicting = deliveryFor({ name: "http", image: "unapproved" });
		expect(() => conflicting.prepare(release(conflicting, transport))).toThrow(
			/image supplied/,
		);
		const shared = deliveryFor(app, 1, true);
		expect(() => shared.prepare(release(shared, transport))).toThrow(
			/selector/,
		);
		const delivery = deliveryFor(app);
		const input = release(delivery, transport);
		const projectionDigest = await delivery.projectionDigest?.(input);
		const other = single(
			nativeYardDeliveries(target(app), {
				credentialRef,
				registry: (resolveCredential) =>
					kubernetesResolverRegistry({
						apiServerUrl: "https://other.example",
						resolveCredential,
					}),
			}),
		);
		expect(await other.projectionDigest?.(input)).not.toBe(projectionDigest);
		await expect(
			other
				.prepare({ ...release(other, noNetwork), projectionDigest })
				.observe(),
		).rejects.toThrow(/destination/);
		const operation = delivery.prepare({ ...input, projectionDigest });
		const applied = await operation.apply();
		expect(applied).toBe("shop/" + deploymentName);
		expect(await operation.observe()).toEqual({
			physicalId: applied,
			artifactDigest,
			ready: true,
		});
		injectPod = true;
		await expect(operation.observe()).rejects.toThrow(/single container/);
		injectPod = false;
		await expect(
			delivery
				.prepare({ ...input, owner: "sha256:" + "d".repeat(64) })
				.observe(),
		).rejects.toThrow(/owner/);
		const changed = deliveryFor(app, 2);
		await expect(
			changed.prepare(release(changed, transport)).observe(),
		).rejects.toThrow(/configuration/);
		expect(lookups.size).toBe(3);
		if (!live) throw new Error("No Deployment.");
		const original = live;
		const spec = fields(live.spec);
		const template = fields(spec.template);
		const pod = fields(template.spec);
		live = { ...original, metadata: { ...fields(live.metadata), labels: {} } };
		await expect(operation.observe()).rejects.toThrow(/owner/);
		live = { ...original, spec: { ...spec, replicas: 2 } };
		await expect(operation.observe()).rejects.toThrow(/configuration/);
		live = {
			...original,
			spec: {
				...spec,
				template: {
					...template,
					spec: { ...pod, initContainers: [{ image: "bad" }] },
				},
			},
		};
		await expect(operation.observe()).rejects.toThrow(/single container/);
	});
	it("deploys and independently observes the approved digest through Cloud Run", async () => {
		const serviceAccount = "hosting@hosting-test.iam.gserviceaccount.com";
		const location = "us-central1";
		const target = configuredYard("gcp", {
			...cloudRun(),
			properties: {
				prebuilt: {
					name: "app",
					location,
					serviceAccount,
					cpu: "1",
					memory: "512Mi",
					minInstances: 1,
					maxInstances: 2,
					concurrency: 10,
				},
			},
		});
		const deployedTo = (projectId: string) =>
			single(
				nativeYardDeliveries(target, {
					credentialRef,
					registry: (resolveCredential) =>
						gcpResolverRegistry({ projectId, resolveCredential }),
				}),
			);
		const delivery = deployedTo("hosting-test");
		const scope = "projects/hosting-test/locations/us-central1";
		const physicalId = `${scope}/services/${name}`;
		let observedImage = image;
		let writes = 0;
		function body() {
			return {
				annotations: {
					"hobo.dev/owner": owner,
					"hobo.dev/artifact": artifactDigest,
				},
				template: {
					serviceAccount,
					containers: [
						{
							image: observedImage,
							resources: { limits: { cpu: "1", memory: "512Mi" } },
						},
					],
					scaling: { minInstanceCount: 1, maxInstanceCount: 2 },
					maxInstanceRequestConcurrency: 10,
				},
			};
		}
		const original = release(delivery, async (call) => {
			if (call.method === "POST") {
				expect(new URL(call.url).searchParams.get("serviceId")).toBe(name);
				expect(parseJsonObject(call.body ?? "")).toEqual(body());
				writes++;
				return response({ name: `${scope}/operations/op`, done: true });
			}
			expect(call.method).toBe("GET");
			return writes === 0
				? response({}, 404)
				: response({
						...body(),
						name: physicalId,
						generation: "2",
						observedGeneration: "2",
						terminalCondition: { state: "CONDITION_SUCCEEDED" },
					});
		});
		const projectionDigest = await delivery.projectionDigest?.(original);
		expect(projectionDigest).toMatch(/^sha256:[a-f0-9]{64}$/u);
		const alternative = deployedTo("other-project");
		expect(await alternative.projectionDigest?.(original)).not.toBe(
			projectionDigest,
		);
		const input = { ...original, projectionDigest };
		await expect(alternative.prepare(input).apply()).rejects.toThrow(
			/destination/,
		);
		expect(writes).toBe(0);
		const op = delivery.prepare(input);
		expect(await op.apply()).toBe(physicalId);
		expect(await op.observe()).toEqual({
			physicalId,
			artifactDigest,
			ready: true,
		});
		expect(await delivery.prepare(input).apply()).toBe(physicalId);
		observedImage = image.replace(artifactDigest, owner);
		await expect(op.observe()).rejects.toThrow(/verify/);
		await expect(delivery.prepare(input).apply()).rejects.toThrow(/verify/);
		expect(writes).toBe(1);
	});

	it("uses the Azure Container Apps binding and waits for the deployed revision to become ready", async () => {
		const subscriptionId = "11111111-2222-3333-4444-555555555555";
		const scope = `/subscriptions/${subscriptionId}/resourceGroups/hosting/providers/Microsoft.App`;
		const physicalId = `${scope}/containerApps/${name}`;
		const managedEnvironmentId = `${scope}/managedEnvironments/env`;
		const location = "eastus";
		const target = configuredYard("azure", {
			...containerApps(),
			properties: {
				prebuilt: {
					name: "app",
					location,
					managedEnvironmentId,
					cpu: 0.5,
					memory: "1Gi",
					minReplicas: 1,
					maxReplicas: 2,
				},
			},
		});
		const delivery = single(
			nativeYardDeliveries(target, {
				credentialRef,
				registry: (resolveCredential) =>
					azureResolverRegistry({
						subscriptionId,
						resourceGroup: "hosting",
						resolveCredential,
					}),
			}),
		);
		const properties = {
			managedEnvironmentId,
			template: {
				containers: [{ name, image, resources: { cpu: 0.5, memory: "1Gi" } }],
				scale: { minReplicas: 1, maxReplicas: 2 },
			},
		};
		const body = {
			location,
			tags: { "hobo.owner": owner, "hobo.artifact": artifactDigest },
			properties,
		};
		let writes = 0;
		let revision = "r1";
		const input = release(delivery, async (call) => {
			if (call.method === "PUT") {
				expect(parseJsonObject(call.body ?? "")).toEqual(body);
				writes++;
			} else expect(call.method).toBe("GET");
			return writes === 0
				? response({}, 404)
				: response({
						...body,
						id: physicalId,
						properties: {
							...properties,
							provisioningState: "Succeeded",
							runningStatus: "Running",
							latestRevisionName: "r2",
							latestReadyRevisionName: revision,
						},
					});
		});
		const op = delivery.prepare({
			...input,
			projectionDigest: await delivery.projectionDigest?.(input),
		});
		expect(await op.apply()).toBe(physicalId);
		expect(await op.observe()).toEqual({
			physicalId,
			artifactDigest,
			ready: false,
		});
		revision = "r2";
		expect(await op.observe()).toEqual({
			physicalId,
			artifactDigest,
			ready: true,
		});
		expect(writes).toBe(1);
	});
});

const productId = "custom.edge/v1";
const binding = {
	profile: "runtime.container/v1",
	productId,
	properties: { prebuilt: { name: "app" } },
};
const target = configuredYard("custom", binding);
const noNetwork: HttpTransport = async () => {
	throw new Error("Unexpected network call.");
};

function customResolver(): ResourceResolver {
	let result: ResolveOutcome | undefined;
	return {
		providerId: "custom",
		productId,
		async read() {
			return result;
		},
		async reconcile(request) {
			const { archive } = request.desired;
			result = {
				contract: RESOLVER_CONTRACT,
				action: "create",
				physicalId: request.ref.logicalId,
				outputs: {
					artifactDigest: isJsonString(archive)
						? sha256Digest(Buffer.from(archive, "base64"))
						: (request.desired.artifactDigest ?? null),
					ready: true,
				},
				diagnostics: [],
			};
			return result;
		},
		async delete() {
			throw new Error("Unexpected deletion.");
		},
	};
}

function options(resolver: ResourceResolver): NativeYardOptions {
	return { credentialRef, registry: () => createResolverRegistry([resolver]) };
}

describe("native resolver capability discovery", () => {
	it("refuses nested source or build settings before any resolver operation", () => {
		for (const settings of [
			{ build_command: "compile" },
			{ dockerfilePath: "Dockerfile" },
			{ gitSource: { branch: "main" } },
		]) {
			const configured = configuredYard("custom", {
				...binding,
				properties: { prebuilt: { name: "app", spec: [settings] } },
			});
			expect(() =>
				nativeYardDeliveries(configured, options(customResolver())),
			).toThrow(/source builds/);
		}
	});
	it("accepts a provider projection for a prebuilt package and verifies the artifact returned by its resolver", async () => {
		const provider = configuredYard("custom", {
			profile: "native.distribution/v1",
			productId,
		});
		const delivery = single(
			nativeYardDeliveries(provider, {
				...options(customResolver()),
				prebuilt: () => ({
					slot: "service",
					kinds: ["native"],
					logicalId: "app",
					desired: ({ app }) => ({
						archive: Buffer.from(app.entry).toString("base64"),
					}),
				}),
			}),
		);
		const { image: _, ...input } = release(delivery, noNetwork);
		const bytes = Buffer.from("prebuilt");
		const binaryDigest = sha256Digest(bytes);
		const app = {
			entry: bytes,
			files: new Map([["binary", bytes]]),
			spec: {
				...input.app.spec,
				entry: "binary",
				files: ["binary"],
				kind: "native" as const,
			},
		};
		const op = delivery.prepare({
			...input,
			app,
			artifactDigest: binaryDigest,
		});
		expect(await op.apply()).toBe(name);
		expect(await op.observe()).toEqual({
			physicalId: name,
			artifactDigest: binaryDigest,
			ready: true,
		});
	});
	it("selects only opted-in, bound products with matching provider and read support", async () => {
		const resolver = customResolver();
		const { read: _, ...unverifiable } = resolver;
		for (const candidate of [
			unverifiable,
			{ ...resolver, providerId: "other" },
			{ ...resolver, productId: "custom.unknown/v1" },
		]) {
			expect(nativeYardDeliveries(target, options(candidate))).toEqual([]);
		}
		expect(
			nativeYardDeliveries(
				configuredYard("custom", { profile: binding.profile, productId }),
				options(resolver),
			),
		).toEqual([]);
		const delivery = single(nativeYardDeliveries(target, options(resolver)));
		const input = release(delivery, noNetwork);
		expect(() =>
			delivery.prepare({ ...input, image: "registry.example/app:latest" }),
		).toThrow(/digest/);
		expect(() =>
			delivery.prepare({ ...input, yard: configuredYard("custom", binding) }),
		).toThrow(/binding/);
		const op = delivery.prepare(input);
		expect(await op.apply()).toBe(name);
		expect(await op.observe()).toEqual({
			physicalId: name,
			artifactDigest,
			ready: true,
		});
	});
	it("blocks mutations during preflight and rejects credential substitution before applying", async () => {
		const resolver = customResolver();
		const delivery = single(
			nativeYardDeliveries(target, {
				credentialRef,
				registry(resolveCredential) {
					return createResolverRegistry([
						{
							...resolver,
							async read(request, transport) {
								await resolveCredential(request.credentialRef);
								await transport({
									method: "PUT",
									url: "https://example.test/",
									headers: {},
									timeoutMs: 1,
									maxResponseBytes: 1,
								});
								return undefined;
							},
						},
					]);
				},
			}),
		);
		const input = release(delivery, noNetwork);
		await expect(delivery.prepare(input).apply()).rejects.toThrow(
			/cannot mutate/,
		);
		const unbound = single(
			nativeYardDeliveries(target, {
				credentialRef,
				registry: (resolveCredential) =>
					createResolverRegistry([
						{
							...resolver,
							async read() {
								await resolveCredential("owner://OTHER");
								return undefined;
							},
						},
					]),
			}),
		);
		await expect(unbound.prepare(input).apply()).rejects.toThrow(/Unbound/);
	});
});

describe("native destination approval", () => {
	it("pins the SDK read route without credentials, writes or network and refuses a changed write route", async () => {
		const request = {
			url: "https://edge.example/projects/one",
			headers: {},
			timeoutMs: 1,
			maxResponseBytes: 1,
		};
		let attempts = 0;
		const delivery = single(
			nativeYardDeliveries(target, {
				credentialRef,
				registry(resolveCredential) {
					return createResolverRegistry([
						{
							...customResolver(),
							async read(input, transport) {
								await resolveCredential(input.credentialRef);
								await transport({ ...request, method: "GET" });
								return undefined;
							},
							async reconcile(_input, transport) {
								attempts++;
								await transport({
									...request,
									method: "PUT",
									url: "https://edge.example/projects/two",
								});
								throw new Error("Unexpected write.");
							},
						},
					]);
				},
			}),
		);
		let reads = 0;
		const input = release(delivery, async (call) => {
			expect(call.method).toBe("GET");
			reads++;
			return response({}, 404);
		});
		const projectionDigest = await delivery.projectionDigest?.(input);
		expect(projectionDigest).toMatch(/^sha256:[a-f0-9]{64}$/u);
		expect([reads, attempts]).toEqual([0, 0]);
		await expect(
			delivery.prepare({ ...input, projectionDigest }).apply(),
		).rejects.toThrow(/approved destination/);
		expect([reads, attempts]).toEqual([1, 1]);
	});
	it("refuses a resolver that cannot establish a destination", async () => {
		const delivery = single(
			nativeYardDeliveries(target, options(customResolver())),
		);
		await expect(
			delivery.projectionDigest?.(release(delivery, noNetwork)),
		).rejects.toThrow(/destination/);
	});
});

it("creates and reuses one verified immutable Lambda revision through the SDK with scoped credentials", async () => {
	const region = "us-east-1";
	const account = "123456789012";
	const role = `arn:aws:iam::${account}:role/app`;
	const arn = `arn:aws:lambda:${region}:${account}:function:${name}`;
	const ecr = `${account}.dkr.ecr.${region}.amazonaws.com/shop@${artifactDigest}`;
	const prebuilt = {
		name: "app",
		executionRoleArn: role,
		memoryMb: 512,
		timeoutSeconds: 30,
		reservedConcurrency: 2,
		architecture: "x86_64",
	};
	const host = configuredYard("aws", { ...lambda(), properties: { prebuilt } });
	const delivery = single(
		discoverYardDeliveries(defineStation("s", { yards: [host] }), [
			{ yard: host, native: { credentialRef, options: { region } } },
		]),
	);
	let created = false;
	let count = 0;
	const writes: string[] = [];
	const input = release(delivery, async (call) => {
		const { host, pathname } = new URL(call.url);
		expect(host).toBe(`lambda.${region}.amazonaws.com`);
		if (call.method === "GET") {
			expect(pathname).toBe(`/2015-03-31/functions/${name}`);
			if (!created) return response({}, 404);
			return response({
				Configuration: {
					FunctionName: name,
					FunctionArn: arn,
					PackageType: "Image",
					Role: role,
					MemorySize: 512,
					Timeout: 30,
					Architectures: ["x86_64"],
					State: "Active",
					LastUpdateStatus: "Successful",
				},
				Code: { ResolvedImageUri: ecr },
				Concurrency: { ReservedConcurrentExecutions: count },
				Tags: { "hobo:owner": owner, "hobo:artifact": artifactDigest },
			});
		}
		writes.push(call.method);
		const body = parseJsonObject(call.body ?? "");
		if (call.method === "POST") {
			expect(body).toMatchObject({
				FunctionName: name,
				Code: { ImageUri: ecr },
			});
			created = true;
			return response({}, 201);
		}
		expect(pathname).toBe(`/2017-10-31/functions/${name}/concurrency`);
		expect(body).toEqual({ ReservedConcurrentExecutions: 2 });
		count = 2;
		return response(body);
	});
	const descriptor = Buffer.from(ecr);
	const candidate = {
		...input,
		app: {
			...input.app,
			entry: descriptor,
			files: new Map([["image", descriptor]]),
		},
		image: ecr,
		credentials: {
			async resolve(ref: string) {
				expect(ref).toBe(credentialRef);
				return {
					token: JSON.stringify({
						accessKeyId: "fixture",
						secretAccessKey: "fixture",
					}),
				};
			},
		},
	};
	const projectionDigest = await delivery.projectionDigest?.(candidate);
	expect(projectionDigest).toMatch(/^sha256:/u);
	const operation = delivery.prepare({ ...candidate, projectionDigest });
	expect(await operation.apply()).toBe(arn);
	expect(await operation.observe()).toEqual({
		physicalId: arn,
		artifactDigest,
		ready: true,
	});
	expect(await operation.apply()).toBe(arn);
	expect(writes).toEqual(["POST", "PUT"]);
	expect(() =>
		delivery.projectionDigest?.({
			...candidate,
			image: ecr.replace(account, "111111111111"),
		}),
	).toThrow(/matching/);
});

it("pins Worker readback to the selected account and serves the retained module without building", async () => {
	const accountId = "example";
	const prebuilt = {
		name: "app",
		compatibilityDate: "2026-01-01",
		workersDev: false,
	};
	const host = configuredYard("cloudflare", {
		...workers(),
		properties: { prebuilt },
	});
	const delivery = single(
		discoverYardDeliveries(defineStation("s", { yards: [host] }), [
			{ yard: host, native: { credentialRef, options: { accountId } } },
		]),
	);
	const source =
		"export default { fetch() { return new Response('ready'); } };";
	const bytes = Buffer.from(source);
	const digest = sha256Digest(bytes);
	let stored: string | undefined;
	let writes = 0;
	const input = release(delivery, async (call) => {
		const path = `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${name}`;
		if (call.url === `${path}/settings`)
			return stored === undefined
				? response({}, 404)
				: response({
						success: true,
						result: {
							compatibility_date: prebuilt.compatibilityDate,
							bindings: [],
						},
					});
		if (call.url === `${path}/subdomain`)
			return response({ success: true, result: { enabled: false } });
		expect(call.url).toBe(path);
		if (call.method === "PUT") {
			expect(call.body).toContain(source);
			writes++;
			stored = source;
			return response({ success: true, result: { id: name } });
		}
		expect(call.method).toBe("GET");
		return {
			status: 200,
			headers: { "content-type": "application/javascript" },
			body: stored ?? "",
		};
	});
	const candidate: YardRelease = {
		...input,
		artifactDigest: digest,
		app: {
			entry: bytes,
			files: new Map([["main.js", bytes]]),
			spec: {
				...input.app.spec,
				kind: "worker",
				platform: "portable",
				arch: "universal",
				entry: "main.js",
				files: ["main.js"],
			},
		},
	};
	const projectionDigest = await delivery.projectionDigest?.(candidate);
	expect(projectionDigest).toMatch(/^sha256:/u);
	const operation = delivery.prepare({ ...candidate, projectionDigest });
	expect(await operation.apply()).toBe(name);
	expect(await operation.observe()).toEqual({
		physicalId: name,
		artifactDigest: digest,
		ready: true,
	});
	stored = "different";
	await expect(operation.apply()).rejects.toThrow(/readback/);
	expect(writes).toBe(1);
});
