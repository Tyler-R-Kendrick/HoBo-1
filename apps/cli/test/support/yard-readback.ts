import type { CredentialResolver } from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { type HttpTransport, parseBudgetPolicyDocumentJson } from "@hobo/core";
import { createBoundedFetchTransport, guardTransport } from "@hobo-labs/core";
import { z } from "zod";
import { parseJsonObject } from "../../src/json.js";

const pin = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const name = z.string().min(1);
const dnsLabel = z
	.string()
	.max(63)
	.regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u);
const resourceName = z
	.string()
	.max(253)
	.refine((value) =>
		value.split(".").every((part) => dnsLabel.safeParse(part).success),
	);
const servingUrl = z.url().refine((value) => {
	const url = new URL(value);
	return (
		url.origin + url.pathname === value &&
		(url.protocol === "https:" ||
			(url.protocol === "http:" &&
				["127.0.0.1", "[::1]"].includes(url.hostname)))
	);
});
const observer = z.strictObject({
	origin: z
		.url({ protocol: /^https$/u })
		.refine((s) => new URL(s).origin === s),
	credentialRef: z
		.string()
		.regex(/^owner:\/\/HOBO_CD_YARD_OBSERVE_[A-Z0-9_]{1,100}$/u),
	servingUrl,
	identityDigest: pin,
});
export const readers = z
	.strictObject({
		kubernetes: observer,
		native: observer,
	})
	.refine(
		({ kubernetes: cluster, native: engine }) =>
			new URL(cluster.origin).hostname !== new URL(engine.origin).hostname &&
			cluster.credentialRef !== engine.credentialRef &&
			cluster.servingUrl !== engine.servingUrl &&
			cluster.identityDigest !== engine.identityDigest,
	);

function client(
	config: z.infer<typeof observer>,
	credentials: CredentialResolver,
	transport: HttpTransport,
	paths: string[],
) {
	const origin = new URL(config.origin);
	const limits = { maxResponseBytes: 4 * 1024 * 1024, timeoutMs: 10_000 };
	const http = guardTransport(transport, {
		allowedHosts: [origin.hostname],
		allowedPorts: [origin.port || "443"],
		allowedPathPrefixes: paths,
		maxTimeoutMs: limits.timeoutMs,
		maxResponseBytes: limits.maxResponseBytes,
	});
	return async (path: string, expectedStatus: 200 | 404 = 200) => {
		const material = (
			await credentials.resolve(config.credentialRef, "cd-yard-observe")
		).token;
		if (!material) throw new Error("Missing observer access.");
		const { token } = z
			.strictObject({
				origin: z.literal(config.origin),
				token: z
					.string()
					.max(8192)
					.regex(/^[!-~]+$/u),
			})
			.parse(parseBudgetPolicyDocumentJson(material));
		const response = await http({
			method: "GET",
			url: origin.origin + path,
			headers: {
				authorization: `Bearer ${token}`,
				"cache-control": "no-cache",
			},
			...limits,
		});
		if (response.status !== expectedStatus)
			throw new Error("Provider observation unavailable.");
		return parseJsonObject(response.body);
	};
}

const revisionKey = "cd.hobo.run/revision";
const labels = z.object({ [revisionKey]: z.string().regex(/^[0-9a-f]{32}$/u) });
const metadata = z.object({
	namespace: dnsLabel,
	name: resourceName,
	uid: name,
	labels,
	deletionTimestamp: z.null().optional(),
});
const owners = z.array(
	z.object({ kind: name, uid: name, controller: z.boolean().optional() }),
);
const container = z.object({ name, image: name });
const podSpec = z.object({
	containers: z.tuple([container]),
	initContainers: z.tuple([]).optional(),
	ephemeralContainers: z.tuple([]).optional(),
});
const count = z.int().positive();
const deployment = z.object({
	kind: z.literal("Deployment"),
	metadata: metadata.extend({ generation: count }),
	spec: z.object({
		replicas: count,
		selector: z.object({ matchLabels: labels }),
		template: z.object({ metadata: z.object({ labels }), spec: podSpec }),
	}),
	status: z.object({
		observedGeneration: count,
		replicas: count,
		updatedReplicas: count,
		readyReplicas: count,
		availableReplicas: count,
	}),
});
const list = z.object({
	metadata: z.object({ continue: z.literal("").optional() }),
});
const replicaSets = list.extend({
	kind: z.literal("ReplicaSetList"),
	items: z.tuple([
		z.object({ metadata: metadata.extend({ ownerReferences: owners }) }),
	]),
});
const pods = list.extend({
	kind: z.literal("PodList"),
	items: z.array(
		z.object({
			metadata: metadata.extend({ ownerReferences: owners }),
			spec: podSpec,
			status: z.object({
				phase: z.literal("Running"),
				conditions: z.array(z.object({ type: name, status: name })),
				containerStatuses: z.tuple([
					z.object({
						name,
						ready: z.literal(true),
						imageID: name,
						state: z.object({ running: z.object({}) }),
					}),
				]),
			}),
		}),
	),
});
const dockerContainer = z.object({
	Id: z.string().regex(/^[0-9a-f]{64}$/u),
	Name: name,
	Image: pin,
	Config: z.object({ Image: name }),
	State: z.object({
		Running: z.literal(true),
		Status: z.literal("running"),
		Paused: z.literal(false),
		Restarting: z.literal(false),
		Health: z.object({ Status: z.literal("healthy") }).optional(),
	}),
});

type Image = { image: string; artifactDigest: string; configDigest: string };
function controlledBy(refs: z.infer<typeof owners>, kind: string, uid: string) {
	const controllers = refs.filter((ref) => ref.controller);
	return (
		controllers.length === 1 &&
		controllers[0]?.kind === kind &&
		controllers[0].uid === uid
	);
}
function hash(value: string) {
	return sha256Digest(Buffer.from(value));
}
function checkImage(image: Image) {
	if (!image.image.endsWith(`@${pin.parse(image.artifactDigest)}`))
		throw new Error("Expected an immutable release.");
	pin.parse(image.configDigest);
}
function runtimeDigest(imageID: string, image: Image) {
	const id = imageID.replace(
		/^(?:docker-pullable|docker|cri-o|containerd):\/\//u,
		"",
	);
	if (id === image.image || id === image.artifactDigest)
		return image.artifactDigest;
	if (id === image.configDigest) return image.configDigest;
	throw new Error("Pod image identity does not match the signed release.");
}

export function yardReaders(
	config: z.infer<typeof readers>,
	namespace: string,
	credentials: CredentialResolver,
	transport: HttpTransport = createBoundedFetchTransport({
		fetchImpl: globalThis.fetch,
	}),
) {
	const { kubernetes, native } = readers.parse(config);
	dnsLabel.parse(namespace);
	if (
		["default", "kube-system", "kube-public", "kube-node-lease"].includes(
			namespace,
		)
	)
		throw new Error("Select a disposable namespace.");
	const ns = `/api/v1/namespaces/${namespace}`;
	const apps = `/apis/apps/v1/namespaces/${namespace}`;
	const cluster = client(kubernetes, credentials, transport, [ns, `${apps}/`]);
	const engine = client(native, credentials, transport, [
		"/info",
		"/containers/",
	]);
	const deployments = new Set<string>();
	const containers = new Set<string>();
	async function checkRemoved() {
		for (const path of deployments) await cluster(path, 404);
		if (containers.size) await checkEngine();
		for (const path of containers) await engine(path, 404);
		return { deployments: deployments.size, containers: containers.size };
	}
	async function checkNamespace() {
		const result = z
			.object({
				kind: z.literal("Namespace"),
				metadata: z.object({
					name: z.literal(namespace),
					uid: name,
					deletionTimestamp: z.null().optional(),
				}),
				status: z.object({ phase: z.literal("Active") }),
			})
			.parse(await cluster(ns));
		if (hash(result.metadata.uid) !== kubernetes.identityDigest)
			throw new Error("Kubernetes namespace identity changed.");
	}
	async function checkEngine() {
		const info = z
			.object({
				ID: name,
				OSType: z.literal("linux"),
				Architecture: z.enum(["x86_64", "amd64"]),
			})
			.parse(await engine("/info"));
		if (hash(info.ID) !== native.identityDigest)
			throw new Error("Native engine identity changed.");
	}
	async function checkKubernetes(physicalId: string, image: Image) {
		checkImage(image);
		const [nsName, resource] = z
			.tuple([dnsLabel, resourceName])
			.parse(physicalId.split("/"));
		if (nsName !== namespace)
			throw new Error("Deployment is outside the approved namespace.");
		await checkNamespace();
		const path = `${apps}/deployments/${resource}`;
		const item = deployment.parse(await cluster(path));
		deployments.add(path);
		const revision = item.metadata.labels[revisionKey];
		const app = item.spec.template.spec.containers[0];
		const { replicas } = item.spec;
		const { status } = item;
		if (
			item.metadata.namespace !== namespace ||
			item.metadata.name !== resource ||
			!resource.endsWith(`-${revision}`) ||
			item.spec.template.metadata.labels[revisionKey] !== revision ||
			item.spec.selector.matchLabels[revisionKey] !== revision ||
			app.image !== image.image ||
			item.metadata.generation !== status.observedGeneration ||
			[
				status.replicas,
				status.readyReplicas,
				status.updatedReplicas,
				status.availableReplicas,
			].some((value) => value !== replicas)
		)
			throw new Error("Deployment did not converge to the approved revision.");
		const query =
			"?" +
			new URLSearchParams({ labelSelector: `${revisionKey}=${revision}` });
		const {
			items: [set],
		} = replicaSets.parse(await cluster(`${apps}/replicasets${query}`));
		if (
			set.metadata.namespace !== namespace ||
			set.metadata.labels[revisionKey] !== revision ||
			!controlledBy(
				set.metadata.ownerReferences,
				"Deployment",
				item.metadata.uid,
			)
		)
			throw new Error("ReplicaSet does not belong to the Deployment.");
		const { items } = pods.parse(await cluster(`${ns}/pods${query}`));
		if (
			items.length !== replicas ||
			new Set(items.map((p) => p.metadata.uid)).size !== replicas
		)
			throw new Error("The Pod inventory is incomplete.");
		const ids = items.map((p) => {
			const actual = p.spec.containers[0];
			const running = p.status.containerStatuses[0];
			if (
				p.metadata.namespace !== namespace ||
				p.metadata.labels[revisionKey] !== revision ||
				!controlledBy(
					p.metadata.ownerReferences,
					"ReplicaSet",
					set.metadata.uid,
				) ||
				actual.image !== image.image ||
				actual.name !== app.name ||
				running.name !== app.name ||
				!p.status.conditions.some(
					(c) => c.type === "Ready" && c.status === "True",
				)
			)
				throw new Error("A serving Pod is stale, foreign or unready.");
			return runtimeDigest(running.imageID, image);
		});
		await checkNamespace();
		return {
			providerIdentity: kubernetes.identityDigest,
			resourceIdentity: hash(item.metadata.uid),
			generation: item.metadata.generation,
			replicas,
			imageIds: ids.sort(),
		};
	}
	async function checkNative(physicalId: string, image: Image) {
		checkImage(image);
		if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/u.test(physicalId))
			throw new Error("Invalid engine container name or ID.");
		await checkEngine();
		const path = `/containers/${physicalId}/json`;
		const item = dockerContainer.parse(await engine(path));
		containers.add(path);
		if (
			(item.Id !== physicalId && item.Name !== `/${physicalId}`) ||
			item.Image !== image.configDigest ||
			item.Config.Image !== image.image
		)
			throw new Error("Running container is not the approved release.");
		await checkEngine();
		return {
			providerIdentity: native.identityDigest,
			resourceIdentity: hash(item.Id),
			imageIds: [item.Image],
		};
	}
	async function checkMarker(
		target: "kubernetes" | "native",
		url: string,
		digest: string,
	) {
		if (url !== (target === "kubernetes" ? kubernetes : native).servingUrl)
			throw new Error("Unapproved serving endpoint.");
		const response = await transport({
			method: "GET",
			url,
			headers: { "cache-control": "no-cache" },
			maxResponseBytes: 65536,
			timeoutMs: 10000,
		});
		if (
			response.status !== 200 ||
			!response.body ||
			hash(response.body) !== digest
		)
			throw new Error("Incorrect serving marker.");
		return hash(url);
	}
	return {
		checkNamespace,
		checkEngine,
		checkKubernetes,
		checkNative,
		checkMarker,
		checkRemoved,
	};
}
