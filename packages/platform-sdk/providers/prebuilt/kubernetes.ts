import { isDeepStrictEqual } from "node:util";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import {
	canonicalJson,
	type HttpTransport,
	type JsonObject,
	type JsonValue,
	type ResolveRequest,
} from "@hobo/core";
import {
	isJsonNumber,
	isJsonObject,
	isJsonString,
	parseJsonObject,
} from "@hobo/core/json";

const revisionKey = "cd.hobo.run/revision";
const ownerKey = "cd.hobo.run/owner";

function object(value: JsonValue | undefined): JsonObject {
	if (!isJsonObject(value))
		throw new Error("Expected a Kubernetes Deployment with a pod template.");
	return value;
}

function container(pod: JsonObject) {
	const containers = pod.containers;
	if (
		!Array.isArray(containers) ||
		containers.length !== 1 ||
		Object.hasOwn(pod, "initContainers") ||
		Object.hasOwn(pod, "ephemeralContainers")
	)
		throw new Error("A prebuilt Deployment requires a single container.");
	return object(containers[0]);
}

export function projectDeployment(
	desired: JsonObject,
	image: string,
	owner: string,
	freight: string,
	custom: boolean,
) {
	const spec = object(desired.spec);
	const template = object(spec.template);
	const metadata = object(template.metadata ?? {});
	const pod = object(template.spec);
	const app = container(pod);
	if (custom ? app.image !== image : Object.hasOwn(app, "image"))
		throw new Error("Kubernetes requires the image supplied by Freight.");
	const replicas = spec.replicas ?? 1;
	const labels = object(desired.labels ?? {});
	if (
		!isJsonString(desired.name) ||
		!desired.name ||
		!isJsonString(desired.namespace) ||
		!desired.namespace ||
		!isJsonNumber(replicas) ||
		!Number.isSafeInteger(replicas) ||
		replicas < 1 ||
		Object.hasOwn(labels, ownerKey) ||
		Object.hasOwn(labels, revisionKey) ||
		Object.hasOwn(spec, "selector") ||
		Object.hasOwn(metadata, "labels")
	)
		throw new Error(
			"Supply a name, namespace and positive replicas. HoBo owns the Deployment selector and pod labels.",
		);
	const revision = sha256Digest(
		Buffer.from(canonicalJson({ desired, owner, freight, image })),
	).slice(7, 39);
	const matchLabels = { [revisionKey]: revision };
	return {
		...desired,
		name: desired.name + "-" + revision,
		labels: { ...labels, [ownerKey]: owner.slice(7, 39), ...matchLabels },
		spec: {
			...spec,
			replicas,
			selector: { matchLabels },
			template: {
				...template,
				metadata: { ...metadata, labels: matchLabels },
				spec: { ...pod, containers: [{ ...app, image }] },
			},
		},
	};
}

function matchesApprovedFields(
	want: JsonValue,
	got: JsonValue | undefined,
): boolean {
	if (Array.isArray(want))
		return (
			Array.isArray(got) &&
			want.length === got.length &&
			want.every((item, i) => matchesApprovedFields(item, got[i]))
		);
	if (isJsonObject(want))
		return (
			isJsonObject(got) &&
			Object.entries(want).every(
				([k, v]) => Object.hasOwn(got, k) && matchesApprovedFields(v, got[k]),
			)
		);
	return got === want;
}

function checkRecord(record: JsonObject, desired: JsonObject) {
	const meta = object(record.metadata);
	const spec = object(record.spec);
	const template = object(spec.template);
	const approved = object(desired.spec);
	container(object(template.spec));
	if (
		record.kind !== "Deployment" ||
		meta.name !== desired.name ||
		meta.namespace !== desired.namespace ||
		!matchesApprovedFields(object(desired.labels), meta.labels) ||
		!matchesApprovedFields(approved, spec) ||
		!isDeepStrictEqual(
			object(template.metadata).labels,
			object(approved.selector).matchLabels,
		)
	)
		throw new Error(
			"Deployment owner, location or configuration differs from the approved revision.",
		);
}

export function deploymentReadback(
	request: ResolveRequest,
	http: HttpTransport,
	signal: AbortSignal,
) {
	const { desired } = request;
	let read: Parameters<HttpTransport>[0] | undefined;
	const transport: HttpTransport = async (call) => {
		const response = await http(call);
		if (response.status >= 200 && response.status < 300) {
			checkRecord(parseJsonObject(response.body), desired);
			if (call.method === "GET") read = call;
		}
		return response;
	};
	async function ready() {
		signal.throwIfAborted();
		if (
			!read ||
			!isJsonString(desired.namespace) ||
			!isJsonString(desired.name)
		)
			throw new Error("Missing Kubernetes Deployment readback.");
		const url = new URL(read.url);
		const suffix =
			"/apis/apps/v1/namespaces/" +
			encodeURIComponent(desired.namespace) +
			"/deployments/" +
			encodeURIComponent(desired.name);
		if (!url.pathname.endsWith(suffix))
			throw new Error("Incorrect Kubernetes readback path.");
		url.pathname =
			url.pathname.slice(0, -suffix.length) +
			"/api/v1/namespaces/" +
			encodeURIComponent(desired.namespace) +
			"/pods";
		const revision = object(desired.labels)[revisionKey];
		if (!isJsonString(revision))
			throw new Error("Missing Deployment revision.");
		url.search = new URLSearchParams({
			labelSelector: revisionKey + "=" + revision,
		}).toString();
		const response = await http({ ...read, url: url.toString() });
		if (response.status !== 200)
			throw new Error("Kubernetes Pod readback failed.");
		const { items, metadata } = parseJsonObject(response.body);
		if (!Array.isArray(items) || object(metadata).continue)
			throw new Error("Incomplete Kubernetes Pod readback.");
		const spec = object(desired.spec);
		let available = 0;
		for (const item of items) {
			const pod = object(item);
			const meta = object(pod.metadata);
			const app = container(object(pod.spec));
			if (
				meta.namespace !== desired.namespace ||
				object(meta.labels)[revisionKey] !== revision ||
				app.image !== desired.image ||
				app.name !== container(object(object(spec.template).spec)).name
			)
				throw new Error("Unapproved Kubernetes Pod.");
			const statuses = object(pod.status ?? {}).containerStatuses;
			if (
				!meta.deletionTimestamp &&
				Array.isArray(statuses) &&
				statuses.length === 1 &&
				object(statuses[0]).name === app.name &&
				object(statuses[0]).ready === true
			)
				available++;
		}
		return available === spec.replicas;
	}
	return { transport, ready };
}
