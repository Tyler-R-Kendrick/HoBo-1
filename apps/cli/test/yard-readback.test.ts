import { sha256Digest } from "@hobo/cd-core/artifacts";
import type { HttpTransport } from "@hobo/core";
import { expect, it } from "vitest";
import { readers, yardReaders } from "./support/yard-readback.js";

function hash(value: string) {
	return sha256Digest(Buffer.from(value));
}
const artifactDigest = hash("manifest");
const image = {
	image: `registry.example.org/app@${artifactDigest}`,
	artifactDigest,
	configDigest: hash("config"),
};
const config = {
	kubernetes: {
		origin: "https://kube.example.org:6443",
		credentialRef: "owner://HOBO_CD_YARD_OBSERVE_KUBE",
		servingUrl: "https://stage.example.org/revision",
		identityDigest: hash("namespace-id"),
	},
	native: {
		origin: "https://metal.example.org",
		credentialRef: "owner://HOBO_CD_YARD_OBSERVE_METAL",
		servingUrl: "https://live.example.org/revision",
		identityDigest: hash("engine-id"),
	},
};
const namespace = "cd-proof";
const labels = { "cd.hobo.run/revision": "a".repeat(32) };
const deploymentName = `app-${labels["cd.hobo.run/revision"]}`;
const physicalId = `${namespace}/${deploymentName}`;
const containerId = "b".repeat(64);
const ns = `/api/v1/namespaces/${namespace}`;
const apps = `/apis/apps/v1/namespaces/${namespace}`;
const selector = `?labelSelector=cd.hobo.run%2Frevision%3D${labels["cd.hobo.run/revision"]}`;

function fixture() {
	const owner = (kind: string, uid: string) => [
		{ kind, uid, controller: true },
	];
	const metadata = { namespace, labels };
	const spec = { containers: [{ name: "app", image: image.image }] };
	const deployment = {
		kind: "Deployment",
		metadata: {
			...metadata,
			name: deploymentName,
			uid: "deployment-id",
			generation: 2,
		},
		spec: {
			selector: { matchLabels: labels },
			replicas: 1,
			template: { metadata: { labels }, spec },
		},
		status: {
			observedGeneration: 2,
			replicas: 1,
			updatedReplicas: 1,
			readyReplicas: 1,
			availableReplicas: 1,
		},
	};
	const set = {
		metadata: {
			...metadata,
			name: "rs",
			uid: "rs-id",
			ownerReferences: owner("Deployment", "deployment-id"),
		},
	};
	const status = {
		name: "app",
		ready: true,
		imageID: `docker-pullable://${image.image}`,
		state: { running: {} },
	};
	const pod = {
		metadata: {
			...metadata,
			name: "pod",
			uid: "pod-id",
			ownerReferences: owner("ReplicaSet", "rs-id"),
		},
		spec: structuredClone(spec),
		status: {
			phase: "Running",
			conditions: [{ type: "Ready", status: "True" }],
			containerStatuses: [status],
		},
	};
	const pods = { kind: "PodList", metadata: { continue: "" }, items: [pod] };
	const container = {
		Id: containerId,
		Name: "/app",
		Image: image.configDigest,
		Config: { Image: image.image },
		State: {
			Running: true,
			Status: "running",
			Restarting: false,
			Paused: false,
			Health: { Status: "healthy" },
		},
	};
	const calls: string[] = [];
	const identity = { namespace: "namespace-id", engine: "engine-id" };
	const replies = new Map<string, object>([
		[
			ns,
			{
				kind: "Namespace",
				metadata: { name: namespace, uid: identity.namespace },
				status: { phase: "Active" },
			},
		],
		[`${apps}/deployments/${deploymentName}`, deployment],
		[
			`${apps}/replicasets${selector}`,
			{ kind: "ReplicaSetList", metadata: {}, items: [set] },
		],
		[`${ns}/pods${selector}`, pods],
		["/info", { ID: identity.engine, OSType: "linux", Architecture: "x86_64" }],
		["/containers/app/json", container],
		[`/containers/${containerId}/json`, container],
	]);
	const transport: HttpTransport = async ({ method, url, headers, body }) => {
		const { origin, pathname, search } = new URL(url);
		const path = pathname + search;
		calls.push(path);
		expect(method).toBe("GET");
		expect(body).toBeUndefined();
		expect(headers["cache-control"]).toBe("no-cache");
		if (
			url === config.kubernetes.servingUrl ||
			url === config.native.servingUrl
		) {
			expect(headers.authorization).toBeUndefined();
			return { status: 200, headers: {}, body: "revision B\n" };
		}
		const target = path.startsWith("/api") ? config.kubernetes : config.native;
		expect(origin).toBe(target.origin);
		expect(headers.authorization).toBe(`Bearer ${target.credentialRef}`);
		return {
			status: replies.has(path) ? 200 : 404,
			headers: {},
			body: JSON.stringify(replies.get(path) ?? null),
		};
	};
	const credentials = {
		async resolve(ref: string, scope: string) {
			expect(scope).toBe("cd-yard-observe");
			const target =
				ref === config.kubernetes.credentialRef
					? config.kubernetes
					: config.native;
			return { token: JSON.stringify({ origin: target.origin, token: ref }) };
		},
	};
	const reader = yardReaders(config, namespace, credentials, transport);
	return {
		reader,
		credentials,
		transport,
		container,
		pod,
		pods,
		status,
		set,
		deployment,
		calls,
		replies,
	};
}

it("rejects ambiguous or unscoped reader enrollment before credential access", () => {
	const { native, kubernetes } = config;
	for (const patch of [
		{ credentialRef: kubernetes.credentialRef },
		{ credentialRef: "owner://OTHER" },
		{ identityDigest: kubernetes.identityDigest },
		{ origin: "https://kube.example.org" },
		{ origin: "http://metal.example.org" },
		{ origin: "https://metal.example.org/api" },
		{ servingUrl: kubernetes.servingUrl },
		{ servingUrl: "https://live.example.org/revision?token=x" },
	])
		expect(
			readers.safeParse({ kubernetes, native: { ...native, ...patch } })
				.success,
		).toBe(false);
	const { credentials, transport } = fixture();
	for (const ns of ["default", "kube-system", "../other", "a/b"])
		expect(() => yardReaders(config, ns, credentials, transport)).toThrow();
});

it("binds each scoped owner entry and resource ID to the authorized service", async () => {
	const { reader, transport, calls } = fixture();
	const other = yardReaders(
		config,
		namespace,
		{
			async resolve() {
				return {
					token: JSON.stringify({
						origin: config.native.origin,
						token: "unused",
					}),
				};
			},
		},
		transport,
	);
	await expect(other.checkNamespace()).rejects.toThrow();
	for (const invalid of [
		"elsewhere/app",
		"cd-proof/../other",
		"cd-proof/app?key=value",
	])
		await expect(reader.checkKubernetes(invalid, image)).rejects.toThrow();
	await expect(reader.checkNative("app/json", image)).rejects.toThrow();
	await expect(
		reader.checkNative("app", { ...image, image: "app:latest" }),
	).rejects.toThrow();
	await expect(
		reader.checkMarker(
			"native",
			config.kubernetes.servingUrl,
			hash("revision B\n"),
		),
	).rejects.toThrow();
	expect(calls).toEqual([]);
});

it("checks the chain of controller UIDs, ready replicas and running Pod digest", async () => {
	const { reader, status, calls } = fixture();
	expect(await reader.checkKubernetes(physicalId, image)).toEqual({
		providerIdentity: config.kubernetes.identityDigest,
		resourceIdentity: hash("deployment-id"),
		generation: 2,
		replicas: 1,
		imageIds: [artifactDigest],
	});
	expect(calls).toEqual([
		ns,
		`${apps}/deployments/${deploymentName}`,
		`${apps}/replicasets${selector}`,
		`${ns}/pods${selector}`,
		ns,
	]);
	status.imageID = `containerd://${image.configDigest}`;
	expect((await reader.checkKubernetes(physicalId, image)).imageIds).toEqual([
		image.configDigest,
	]);
});

it("refuses foreign, stale, unhealthy or partial Pod inventories", async () => {
	for (const change of [
		({ deployment }) => {
			deployment.status.availableReplicas = 0;
		},
		({ deployment }) => {
			deployment.status.observedGeneration = 1;
		},
		({ set }) => {
			set.metadata.ownerReferences = [];
		},
		({ pod }) => {
			pod.metadata.ownerReferences = [];
		},
		({ pod }) => {
			pod.spec.containers.push({ name: "extra", image: image.image });
		},
		({ pod }) => {
			pod.spec.containers = [{ name: "app", image: "app:latest" }];
		},
		({ pod }) => {
			pod.status.conditions = [];
		},
		({ pods }) => {
			pods.metadata.continue = "more";
		},
		({ pods }) => {
			pods.items = [];
		},
		({ status }) => {
			status.ready = false;
		},
		({ status }) => {
			status.imageID = `containerd://${hash("wrong")}`;
		},
	] satisfies ((f: ReturnType<typeof fixture>) => void)[]) {
		const f = fixture();
		change(f);
		await expect(f.reader.checkKubernetes(physicalId, image)).rejects.toThrow();
	}
});

it("checks Docker runtime and launch images by ID and name, without leaking raw identities", async () => {
	const { reader, calls } = fixture();
	const proof = {
		providerIdentity: config.native.identityDigest,
		resourceIdentity: hash(containerId),
		imageIds: [image.configDigest],
	};
	expect(await reader.checkNative("app", image)).toEqual(proof);
	expect(await reader.checkNative(containerId, image)).toEqual(proof);
	expect(calls).toEqual([
		"/info",
		"/containers/app/json",
		"/info",
		"/info",
		`/containers/${containerId}/json`,
		"/info",
	]);
});

it("rejects a different engine, substituted content, unhealthy or paused containers", async () => {
	for (const patch of [
		{ Name: "/other" },
		{ Image: hash("wrong") },
		{ Config: { Image: "app:latest" } },
		{ State: { ...fixture().container.State, Paused: true } },
		{ State: { ...fixture().container.State, Health: { Status: "starting" } } },
	]) {
		const { reader, container } = fixture();
		Object.assign(container, patch);
		await expect(reader.checkNative("app", image)).rejects.toThrow();
	}
	const { transport, credentials, replies } = fixture();
	const reader = yardReaders(
		config,
		namespace,
		credentials,
		async (request) => {
			const result = await transport(request);
			replies.set("/info", {
				ID: "replacement",
				OSType: "linux",
				Architecture: "amd64",
			});
			return result;
		},
	);
	await expect(reader.checkNative("app", image)).rejects.toThrow(
		"engine identity changed",
	);
});

it("fails closed when enrollment is stale, unavailable or redirected", async () => {
	const { reader, replies, credentials } = fixture();
	replies.set(ns, {
		kind: "Namespace",
		metadata: { name: namespace, uid: "recreated" },
		status: { phase: "Active" },
	});
	await expect(reader.checkNamespace()).rejects.toThrow(
		"namespace identity changed",
	);
	replies.delete("/info");
	await expect(reader.checkEngine()).rejects.toThrow("unavailable");
	const redirected = yardReaders(config, namespace, credentials, async () => ({
		status: 302,
		headers: {},
		body: "",
	}));
	await expect(redirected.checkNamespace()).rejects.toThrow();
});

it("checks exact serving bytes at each pre-approved URL without authorization headers", async () => {
	const { reader } = fixture();
	for (const service of ["native", "kubernetes"] as const) {
		const url = config[service].servingUrl;
		expect(await reader.checkMarker(service, url, hash("revision B\n"))).toBe(
			hash(url),
		);
		await expect(
			reader.checkMarker(service, url, hash("revision B")),
		).rejects.toThrow("Incorrect serving marker");
	}
});

it("requires an independent 404 for each previously observed revision after teardown", async () => {
	const { reader, replies } = fixture();
	await reader.checkKubernetes(physicalId, image);
	await reader.checkNative("app", image);
	await expect(reader.checkRemoved()).rejects.toThrow();
	replies.delete(`${apps}/deployments/${deploymentName}`);
	await expect(reader.checkRemoved()).rejects.toThrow();
	replies.delete("/containers/app/json");
	expect(await reader.checkRemoved()).toEqual({
		deployments: 1,
		containers: 1,
	});
});
