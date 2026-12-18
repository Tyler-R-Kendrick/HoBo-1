import type { JsonObject } from "@hobo/core";
import { KubeFleetError } from "../errors.js";
import {
	arrayAt,
	numberAt,
	objectAt,
	objectsOf,
	stringAt,
	valueAtPath,
} from "../json.js";
import type { KubeImageChange } from "./image.js";

export type ImageHandoff = Readonly<{
	state: "handoff";
	owner: "argocd" | "flux" | "controller";
}>;

export function imageOwner(
	metadata: JsonObject,
	container: string,
): ImageHandoff | undefined {
	const annotations = objectAt(metadata, "annotations");
	const labels = objectAt(metadata, "labels");
	const keys = [...Object.keys(labels), ...Object.keys(annotations)];
	const managers = objectsOf(arrayAt(metadata, "managedFields")).map(
		(field) => stringAt(field, "manager")?.toLowerCase() ?? "",
	);
	const manager = stringAt(
		labels,
		"app.kubernetes.io/managed-by",
	)?.toLowerCase();
	if (manager) managers.push(manager);
	if (
		keys.some((key) => key.startsWith("argocd.argoproj.io/")) ||
		managers.some((name) => name.includes("argocd"))
	)
		return { state: "handoff", owner: "argocd" };
	if (
		keys.some((key) => key.includes("toolkit.fluxcd.io/")) ||
		managers.some((name) =>
			/flux|kustomize-controller|helm-controller/u.test(name),
		)
	)
		return { state: "handoff", owner: "flux" };
	if (
		arrayAt(metadata, "ownerReferences").length > 0 ||
		objectsOf(arrayAt(metadata, "managedFields")).some((field) => {
			const slots = valueAtPath(
				field,
				"fieldsV1.f:spec.f:template.f:spec.f:containers",
			);
			const entry = objectAt(slots, `k:${JSON.stringify({ name: container })}`);
			return (
				field.manager !== "hobo" &&
				field.operation === "Apply" &&
				Object.hasOwn(entry, "f:image")
			);
		}) ||
		(manager !== undefined && manager !== "hobo") ||
		managers.some((name) => name === "helm" || name === "terraform")
	) {
		return { state: "handoff", owner: "controller" };
	}
	return undefined;
}

function controlledBy(
	object: JsonObject,
	kind: string,
	owners: ReadonlySet<string>,
): boolean {
	const refs = objectsOf(
		arrayAt(objectAt(object, "metadata"), "ownerReferences"),
	).filter((ref) => ref.controller === true);
	const [ref] = refs;
	return (
		refs.length === 1 &&
		ref?.kind === kind &&
		owners.has(stringAt(ref, "uid") ?? "")
	);
}

function podReady(pod: JsonObject, container: string, image: string): boolean {
	const status = objectAt(pod, "status");
	if (
		objectAt(pod, "metadata").deletionTimestamp !== undefined ||
		status.phase !== "Running"
	)
		return false;
	const ready = objectsOf(arrayAt(status, "conditions")).some(
		(c) => c.type === "Ready" && c.status === "True",
	);
	const slots = objectsOf(arrayAt(objectAt(pod, "spec"), "containers")).filter(
		(c) => c.name === container,
	);
	const states = objectsOf(arrayAt(status, "containerStatuses")).filter(
		(c) => c.name === container,
	);
	const [state] = states;
	if (
		!ready ||
		slots.length !== 1 ||
		slots[0]?.image !== image ||
		states.length !== 1 ||
		state?.ready !== true
	)
		return false;
	const imageId = stringAt(state, "imageID") ?? "";
	const digest = image.slice(image.lastIndexOf("@") + 1);
	return (
		imageId === digest ||
		imageId.endsWith(`@${digest}`) ||
		imageId.endsWith(`://${digest}`)
	);
}

export function imageObservation(
	change: KubeImageChange,
	workload: JsonObject,
	replicaSets: readonly JsonObject[],
	pods: readonly JsonObject[],
	observedAt: string,
) {
	const metadata = objectAt(workload, "metadata");
	const status = objectAt(workload, "status");
	const generation = numberAt(metadata, "generation");
	const replicas = numberAt(objectAt(workload, "spec"), "replicas");
	const observedGeneration = numberAt(status, "observedGeneration");
	const readyReplicas = numberAt(status, "readyReplicas") ?? 0;
	const owners = new Set([change.uid]);
	const setIds = new Set<string>();
	for (const set of replicaSets) {
		if (!controlledBy(set, "Deployment", owners)) continue;
		const uid = stringAt(objectAt(set, "metadata"), "uid");
		if (!uid || setIds.has(uid))
			throw new KubeFleetError(
				"kube-response-invalid",
				"Invalid replica set identity",
			);
		setIds.add(uid);
	}
	const seen = new Set<string>();
	let matching = 0;
	for (const pod of pods) {
		if (!controlledBy(pod, "ReplicaSet", setIds)) continue;
		const phase = valueAtPath(pod, "status.phase");
		if (phase === "Succeeded" || phase === "Failed") continue;
		const uid = stringAt(objectAt(pod, "metadata"), "uid");
		if (!uid || seen.has(uid))
			throw new KubeFleetError("kube-response-invalid", "Invalid pod identity");
		seen.add(uid);
		if (podReady(pod, change.container, change.image)) matching++;
	}
	const ready =
		generation !== undefined &&
		Number.isSafeInteger(generation) &&
		generation > 0 &&
		observedGeneration === generation &&
		replicas !== undefined &&
		Number.isSafeInteger(replicas) &&
		replicas > 0 &&
		status.replicas === replicas &&
		readyReplicas === replicas &&
		status.updatedReplicas === replicas &&
		status.availableReplicas === replicas &&
		seen.size === replicas &&
		matching === replicas;
	return {
		state: ready ? "available" : "accepted",
		observedAt,
		ready,
		generation,
		observedGeneration,
		readyReplicas,
		replicas,
		image: change.image,
		resourceVersion: stringAt(metadata, "resourceVersion"),
		exposure: {
			unit: "assignments",
			state: ready ? "complete" : seen.size > 0 ? "partial" : "unknown",
			numerator: matching,
			denominator: seen.size,
		},
		weightedTraffic: false,
	} as const;
}
