import type { CdContext } from "@hobo/cd-core";
import {
	type HttpTransport,
	type JsonObject,
	stableDigest,
	type TransportResponse,
} from "@hobo/core";
import type { KubeObjectRefRecord } from "../_generated/kube_fleet_pb.js";
import type { ClusterProfileInventory } from "../cluster-profile/inventory.js";
import {
	API_BASE_URL,
	CAMP_ID,
	DNS1123_LABEL,
	DNS1123_SUBDOMAIN,
	KUBE_FLEET_DEFAULTS,
} from "../config.js";
import { KubeFleetError } from "../errors.js";
import {
	arrayAt,
	isJsonObject,
	isJsonString,
	objectAt,
	parseJsonText,
	stringAt,
	valueAtPath,
} from "../json.js";
import {
	type ImageHandoff,
	imageObservation,
	imageOwner,
} from "./image-observation.js";
import { collectionPath, KNOWN_KINDS } from "./objects.js";

export type KubeImageChange = Readonly<
	Pick<KubeObjectRefRecord, "namespace" | "name"> & {
		campId: string;
		server: string;
		clusterUid: string;
		uid: string;
		resourceVersion: string;
		container: string;
		previousImage: string;
		image: string;
	}
>;

type Action = "propose" | "apply" | "restore" | "observe";

export type KubeImageDeps = Readonly<{
	tenant: CdContext["tenant"];
	profiles: Pick<ClusterProfileInventory, "access">;
	http: HttpTransport;
	authorize(
		action: Action,
		change: KubeImageChange,
		ctx: CdContext,
	): Promise<boolean>;
}>;

const FIELDS = [
	"campId",
	"clusterUid",
	"server",
	"namespace",
	"name",
	"container",
	"uid",
	"resourceVersion",
	"image",
	"previousImage",
] as const satisfies readonly (keyof KubeImageChange)[];
const PINNED_IMAGE =
	/^(?:[a-z0-9][a-z0-9.-]*(?::[0-9]{1,5})?\/)?[a-z0-9]+(?:(?:[./]|_{1,2}|-+)[a-z0-9]+)*@sha256:[a-f0-9]{64}$/u;
const BOUND_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/u;

function verifyInput(change: KubeImageChange) {
	if (
		Object.keys(change).length !== FIELDS.length ||
		FIELDS.some(
			(field) =>
				!isJsonString(change[field]) ||
				!change[field].length ||
				change[field].length > 512,
		) ||
		!CAMP_ID.test(change.campId) ||
		!API_BASE_URL.test(change.server) ||
		!BOUND_ID.test(change.clusterUid) ||
		!BOUND_ID.test(change.uid) ||
		!BOUND_ID.test(change.resourceVersion) ||
		!DNS1123_LABEL.test(change.namespace) ||
		!DNS1123_SUBDOMAIN.test(change.name) ||
		!DNS1123_LABEL.test(change.container)
	)
		throw new KubeFleetError(
			"kube-name-invalid",
			"A complete scoped Deployment identity is required",
		);
	if (
		!PINNED_IMAGE.test(change.image) ||
		!PINNED_IMAGE.test(change.previousImage) ||
		change.previousImage === change.image
	)
		throw new KubeFleetError(
			"kube-image-unpinned",
			"Both images must be distinct immutable references",
		);
}

function conflict(): never {
	throw new KubeFleetError(
		"kube-conflict",
		"The approved workload, version or image slot changed",
	);
}

function invalid(): never {
	throw new KubeFleetError(
		"kube-response-invalid",
		"Missing or invalid Kubernetes object",
	);
}

function requireSuccess(response: TransportResponse) {
	if (response.status === 409 || response.status === 422) conflict();
	if (response.status === 401 || response.status === 403)
		throw new KubeFleetError("kube-auth-failed", "Kubernetes request denied");
	if (response.status !== 200)
		throw new KubeFleetError(
			"kube-unavailable",
			"Kubernetes request failed",
			response.status,
		);
}

function inspect(
	workload: JsonObject,
	change: KubeImageChange,
	observing: boolean,
) {
	const metadata = objectAt(workload, "metadata");
	const version = stringAt(metadata, "resourceVersion");
	if (
		workload.apiVersion !== "apps/v1" ||
		workload.kind !== "Deployment" ||
		metadata.uid !== change.uid ||
		metadata.namespace !== change.namespace ||
		metadata.name !== change.name ||
		metadata.deletionTimestamp !== undefined ||
		!version ||
		!BOUND_ID.test(version) ||
		(!observing && version !== change.resourceVersion)
	)
		conflict();
	const handoff = imageOwner(metadata, change.container);
	if (handoff) return handoff;
	const slots = arrayAt(
		valueAtPath(workload, "spec.template.spec"),
		"containers",
	);
	const selected = slots.filter(
		(slot) => stringAt(slot, "name") === change.container,
	);
	if (
		selected.length !== 1 ||
		stringAt(selected[0], "image") !==
			(observing ? change.image : change.previousImage)
	)
		conflict();
	const index = slots.findIndex(
		(slot) => stringAt(slot, "name") === change.container,
	);
	return { state: "scoped", version, index } as const;
}

function patch(change: KubeImageChange, index: number) {
	const path = `/spec/template/spec/containers/${index}`;
	return [
		{ op: "test", path: "/metadata/uid", value: change.uid },
		{
			op: "test",
			path: "/metadata/resourceVersion",
			value: change.resourceVersion,
		},
		{ op: "test", path: `${path}/name`, value: change.container },
		{ op: "test", path: `${path}/image`, value: change.previousImage },
		{ op: "replace", path: `${path}/image`, value: change.image },
	];
}

async function member(
	deps: KubeImageDeps,
	change: KubeImageChange,
	action: Action,
	ctx: CdContext,
) {
	verifyInput(change);
	async function authorize() {
		if (
			!ctx.tenant ||
			ctx.tenant !== deps.tenant ||
			(await deps.authorize(action, change, ctx).catch(() => false)) !== true
		)
			throw new KubeFleetError(
				"kube-image-denied",
				"No current grant for this operation and Deployment scope",
			);
	}
	await authorize();
	const info = KNOWN_KINDS.Deployment;
	if (!info) invalid();
	const collection = collectionPath(info, change.namespace);
	const path = `${collection}/${change.name}`;
	async function call(endpoint: string, body?: string) {
		if (body !== undefined) await authorize();
		const access = await deps.profiles
			.access(change.campId, ctx)
			.catch(() => undefined);
		if (!access || access.server !== change.server)
			throw new KubeFleetError(
				"kube-cluster-unmapped",
				"No matching cluster access provider",
			);
		try {
			const headers = { ...access.headers, accept: "application/json" };
			const config = {
				url: `${change.server}${endpoint}`,
				timeoutMs: KUBE_FLEET_DEFAULTS.callTimeoutMs,
				maxResponseBytes: KUBE_FLEET_DEFAULTS.maxResponseBytes,
			};
			if (body === undefined)
				return await deps.http({ ...config, method: "GET", headers });
			return await deps.http({
				...config,
				method: "PATCH",
				body,
				headers: { ...headers, "content-type": "application/json-patch+json" },
			});
		} catch {
			return undefined;
		}
	}
	async function get(endpoint: string) {
		const response = await call(endpoint);
		if (!response)
			throw new KubeFleetError("kube-unavailable", "Kubernetes read failed");
		requireSuccess(response);
		const result = parseJsonText(response.body);
		if (!isJsonObject(result)) invalid();
		return result;
	}
	const identity = await get("/api/v1/namespaces/kube-system");
	const metadata = objectAt(identity, "metadata");
	if (
		identity.kind !== "Namespace" ||
		metadata.name !== "kube-system" ||
		metadata.uid !== change.clusterUid
	)
		throw new KubeFleetError(
			"kube-cluster-unmapped",
			"Cluster identity changed",
		);
	async function list(endpoint: string, kind: string) {
		const items: JsonObject[] = [];
		const query = new URLSearchParams({ limit: "500" });
		for (let page = 0; page < 8; page++) {
			const result = await get(`${endpoint}?${query.toString()}`);
			if (result.kind !== `${kind}List` || !Array.isArray(result.items))
				invalid();
			for (const item of result.items) {
				if (
					!isJsonObject(item) ||
					(item.kind !== undefined && item.kind !== kind) ||
					objectAt(item, "metadata").namespace !== change.namespace
				)
					invalid();
				items.push(item);
			}
			const pageMetadata = objectAt(result, "metadata");
			const next = stringAt(pageMetadata, "continue");
			if (pageMetadata.continue !== undefined && next === undefined) invalid();
			if (
				!next &&
				pageMetadata.remainingItemCount !== undefined &&
				pageMetadata.remainingItemCount !== 0
			)
				invalid();
			if (!next) return items;
			query.set("continue", next);
		}
		throw new KubeFleetError(
			"kube-unavailable",
			"Incomplete namespace observation",
		);
	}
	return {
		read: () => get(path),
		write: (index: number) => call(path, JSON.stringify(patch(change, index))),
		replicaSets: () =>
			list(
				`/apis/apps/v1/namespaces/${change.namespace}/replicasets`,
				"ReplicaSet",
			),
		pods: () => list(`/api/v1/namespaces/${change.namespace}/pods`, "Pod"),
		async watch(version: string) {
			const query = new URLSearchParams({
				watch: "1",
				resourceVersion: version,
				fieldSelector: `metadata.name=${change.name}`,
				timeoutSeconds: "5",
			});
			const response = await call(`${collection}?${query.toString()}`);
			if (response && response.status !== 410 && response.status < 500)
				requireSuccess(response);
		},
	};
}

function imageArchitecture(workload: JsonObject) {
	const selector = valueAtPath(workload, "spec.template.spec.nodeSelector");
	const architecture = stringAt(selector, "kubernetes.io/arch");
	if (
		stringAt(selector, "kubernetes.io/os") !== "linux" ||
		(architecture !== "amd64" && architecture !== "arm64")
	)
		return;
	return architecture === "amd64" ? "x64" : "arm64";
}

function actions(workload: JsonObject, approvalScope: string) {
	const arch = imageArchitecture(workload);
	if (!arch) return [];
	const operations = ["inspect", "deploy", "restore"] as const;
	return operations.map(
		(operation) =>
			({
				operation,
				type: "oci",
				subject: "content",
				os: "linux",
				arch,
				mediaType: "application/vnd.oci.image.manifest.v1+json",
				runtime: "linux",
				approvalScope,
				unit: "assignments",
				percentages: [100],
				assurance: "identical-bytes",
				recovery: "restore",
			}) as const,
	);
}

type WriteResult =
	| ImageHandoff
	| Readonly<{ state: "uncertain" }>
	| Readonly<{ state: "accepted"; resourceVersion: string; image: string }>;

export function kubeImageRealizer(deps: KubeImageDeps) {
	async function propose(input: KubeImageChange, ctx: CdContext) {
		const change = Object.freeze({ ...input });
		const api = await member(deps, change, "propose", ctx);
		const workload = await api.read();
		const scope = inspect(workload, change, false);
		if (scope.state === "handoff") return scope;
		return {
			state: "proposed",
			change,
			patch: patch(change, scope.index),
			actions: actions(
				workload,
				stableDigest([
					ctx.tenant,
					change.campId,
					change.clusterUid,
					change.namespace,
					change.uid,
					change.container,
				]),
			),
			weightedTraffic: false,
		} as const;
	}
	async function write(
		change: KubeImageChange,
		action: "apply" | "restore",
		ctx: CdContext,
	): Promise<WriteResult> {
		const api = await member(deps, change, action, ctx);
		const workload = await api.read();
		const scope = inspect(workload, change, false);
		if (scope.state === "handoff") return scope;
		if (!imageArchitecture(workload)) conflict();
		const response = await api.write(scope.index);
		if (
			!response ||
			response.status >= 500 ||
			response.status === 408 ||
			(response.status !== 200 &&
				response.status >= 200 &&
				response.status < 300)
		)
			return { state: "uncertain" };
		requireSuccess(response);
		const result = parseJsonText(response.body);
		if (!isJsonObject(result)) return { state: "uncertain" };
		try {
			const saved = inspect(result, change, true);
			if (saved.state === "handoff" || saved.version === change.resourceVersion)
				return { state: "uncertain" };
			return {
				state: "accepted",
				resourceVersion: saved.version,
				image: change.image,
			};
		} catch {
			return { state: "uncertain" };
		}
	}
	async function observe(
		input: KubeImageChange,
		ctx: CdContext,
		watch = false,
	) {
		const change = Object.freeze({ ...input });
		const api = await member(deps, change, "observe", ctx);
		if (watch) await api.watch(change.resourceVersion);
		const workload = await api.read();
		const scope = inspect(workload, change, true);
		if (scope.state === "handoff") return scope;
		const sets = await api.replicaSets();
		const pods = await api.pods();
		const latest = inspect(await api.read(), change, true);
		if (latest.state === "handoff") return latest;
		if (latest.version !== scope.version) conflict();
		return imageObservation(
			change,
			workload,
			sets,
			pods,
			new Date(ctx.now()).toISOString(),
		);
	}
	return Object.freeze({
		propose,
		apply: (input: KubeImageChange, ctx: CdContext) =>
			write(Object.freeze({ ...input }), "apply", ctx),
		restore: (
			input: KubeImageChange,
			resourceVersion: string,
			ctx: CdContext,
		) =>
			write(
				Object.freeze({
					...input,
					resourceVersion,
					previousImage: input.image,
					image: input.previousImage,
				}),
				"restore",
				ctx,
			),
		observe,
	});
}
