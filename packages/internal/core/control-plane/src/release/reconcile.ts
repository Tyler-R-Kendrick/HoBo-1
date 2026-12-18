import { randomUUID } from "node:crypto";
import type {
	AsyncActorLease,
	AsyncActorLeaseHost,
	EventInput,
	EventStore,
	PrincipalRef,
} from "@hobo/core";
import { isJsonObject, isJsonString } from "@hobo/core/json";
import {
	hashDeploymentPlan,
	parseDeploymentPlan,
	type ResourcePlan,
} from "@hobo/manifest-plan";
import { checkReleaseName } from "../_generated/cue/release/parse.js";
import {
	CLOUD_EVENTS,
	deploymentDeployed,
	deploymentPlanned,
	deploymentRolledBack,
	resourceDestroyed,
	resourceDestroying,
	resourceProvisioned,
	resourceProvisioning,
} from "../events.js";
import { collectStream } from "../store/index.js";
import {
	type ComposeAuthority,
	type ComposePlan,
	planCompose,
} from "./compose.js";

export interface PrivateReleaseDriver {
	ensurePrivate(
		resource: ResourcePlan,
		attempt: string,
		fence: bigint,
	): Promise<void>;
	ready(
		resource: ResourcePlan,
		attempt: string,
		fence: bigint,
	): Promise<boolean>;
	publish(
		review: ComposePlan,
		attempt: string,
		expected: string | null,
		fence: bigint,
	): Promise<void>;
	unpublish(
		deploymentId: string,
		attempt: string,
		fence: bigint,
	): Promise<void>;
	publication(deploymentId: string, fence: bigint): Promise<string | null>;
	removeOwned(
		resource: ResourcePlan,
		attempt: string,
		fence: bigint,
	): Promise<void>;
}

type Action = "apply" | "abort" | "retire" | "stop";
export interface ReleaseController {
	readonly store: Pick<EventStore, "read" | "append">;
	readonly leases: AsyncActorLeaseHost;
	readonly driver: PrivateReleaseDriver;
	readonly actor: PrincipalRef;
	authorize(
		review: ComposePlan,
		action: Action | "inspect",
		attempt: string,
		expected: string | null,
	): Promise<boolean>;
}

function problem(message: string): never {
	throw new Error(`Release stopped. ${message}`);
}

function metadata(resource: ResourcePlan) {
	const detail = resource.realizationParameters?.release;
	if (!isJsonObject(detail)) problem("Missing placement metadata.");
	return detail;
}
export function previewReleaseCleanup(review: ComposePlan) {
	const retained: string[] = [];
	const services: string[] = [];
	const external = new Set<string>();
	for (const resource of review.plan.resources) {
		const spec = metadata(resource);
		if (spec.retain === true && isJsonString(spec.volumeId))
			retained.push(spec.volumeId);
		else services.push(resource.name);
		if (Array.isArray(spec.locators))
			for (const locator of spec.locators)
				if (isJsonString(locator)) external.add(locator);
	}
	return {
		services,
		retained,
		external: [...external].sort(),
		residualCharges: retained.length
			? "Confirm retained volume charges with the provider."
			: "Check for remaining provider charges.",
	};
}

async function history(
	store: ReleaseController["store"],
	stream: string,
	review: ComposePlan,
	tenant: string,
) {
	const events = await collectStream(store, stream);
	let previousPublication: string | null = null;
	const started = new Set<string>();
	const provisioned = new Set<string>();
	const removed = new Set<string>();
	let published = false;
	let aborted = false;
	const cleanup: ResourcePlan[] = [];
	let pendingRemoval: string | null = null;
	let journaledRemoval = false;
	const order = review.plan.dependencyOrder;
	for (const [index, event] of events.entries()) {
		const data = event.data;
		if (
			event.streamId !== stream ||
			event.v !== 1 ||
			event.seq !== index + 1 ||
			event.tenant !== tenant ||
			!isJsonObject(data) ||
			data.deploymentId !== review.deploymentId ||
			aborted
		)
			problem("Invalid release history.");
		if (index === 0) {
			if (
				event.meta?.previousPublication !== null &&
				!isJsonString(event.meta?.previousPublication)
			)
				problem("Missing publication history.");
			previousPublication = event.meta.previousPublication;
			if (
				event.type !== CLOUD_EVENTS.DeploymentPlanned ||
				data.planHash !== review.planHash ||
				hashDeploymentPlan(parseDeploymentPlan(data.plan)) !== review.planHash
			)
				problem("The approved plan changed.");
			continue;
		}
		if (
			event.type === CLOUD_EVENTS.DeploymentDeployed &&
			provisioned.size === order.length &&
			!published &&
			!journaledRemoval &&
			!removed.size &&
			data.setId === stream &&
			JSON.stringify(data.resourceIds) === JSON.stringify(order)
		) {
			published = true;
			continue;
		}
		if (
			event.type === CLOUD_EVENTS.DeploymentRolledBack &&
			data.targetSetId === stream &&
			!pendingRemoval &&
			cleanup.length === 0
		) {
			aborted = true;
			continue;
		}
		const id = data.resourceId;
		if (!isJsonString(id) || !order.includes(id))
			problem("Unknown release resource.");
		if (
			event.type === CLOUD_EVENTS.ResourceDestroying ||
			event.type === CLOUD_EVENTS.ResourceDestroyed
		) {
			if (id !== cleanup.at(-1)?.name) problem("Out-of-order release cleanup.");
			if (event.type === CLOUD_EVENTS.ResourceDestroying) {
				if (
					pendingRemoval ||
					data.operationGeneration !== stream ||
					data.programHash !== review.planHash ||
					(data.reason !== "stop" &&
						data.reason !== "abort" &&
						data.reason !== "retire")
				)
					problem("Invalid release cleanup intent.");
				pendingRemoval = id;
				journaledRemoval = true;
			} else {
				if (
					(journaledRemoval && pendingRemoval !== id) ||
					data.finalStateHash !== review.planHash
				)
					problem("Unverified release cleanup.");
				pendingRemoval = null;
				removed.add(id);
				cleanup.pop();
			}
			continue;
		}
		if (
			published ||
			journaledRemoval ||
			removed.size ||
			id !== order[provisioned.size]
		)
			problem("Out-of-order release history.");
		if (data.execId !== `${stream}:${id}`)
			problem("Mismatched release execution.");
		if (event.type === CLOUD_EVENTS.ResourceProvisioning && !started.has(id)) {
			const resource = review.plan.resources.find((r) => r.name === id);
			if (
				!resource ||
				data.programHash !== review.planHash ||
				data.providerId !== resource.provider
			)
				problem("Mismatched release resource.");
			started.add(id);
			if (!metadata(resource).retain) cleanup.push(resource);
		} else if (
			event.type === CLOUD_EVENTS.ResourceProvisioned &&
			started.has(id)
		)
			provisioned.add(id);
		else problem("Unrecognized release history.");
	}
	return {
		sequence: events.length,
		previousPublication,
		started,
		provisioned,
		removed,
		published,
		aborted,
		cleanup: cleanup.reverse(),
		pendingRemoval,
		removing: journaledRemoval || removed.size > 0,
	};
}

export async function reconcileRelease(
	controller: ReleaseController,
	source: string,
	authority: ComposeAuthority,
	approval: {
		readonly planHash: string;
		readonly generation: string;
		readonly expectedPublication: string | null;
	},
	action: Action = "apply",
) {
	const review = Object.freeze(planCompose(source, authority));
	if (
		approval.planHash !== review.planHash ||
		!checkReleaseName(approval.generation).ok
	)
		problem("Review the new plan or generation.");
	const tenant = authority.scope.tenant;
	const expected = approval.expectedPublication;
	const attempt = `release:${review.deploymentId}:${approval.generation}`;
	const prefix = `release:${review.deploymentId}:`;
	if (
		!["apply", "stop", "retire", "abort"].includes(action) ||
		(expected !== null &&
			(!isJsonString(expected) ||
				!expected.startsWith(prefix) ||
				!checkReleaseName(expected.slice(prefix.length)).ok)) ||
		(await controller.authorize(review, action, attempt, expected)) !== true
	)
		problem("Refresh the scoped approval.");
	const holderId = randomUUID();
	const lease = await controller.leases.acquire(
		`release:${review.deploymentId}`,
		{ holderId },
	);
	try {
		if (lease.holderId !== holderId) problem("Check the writer lease.");
		return await runLeased(
			controller,
			review,
			attempt,
			tenant,
			expected,
			lease,
			action,
		);
	} finally {
		await lease.release();
	}
}

async function runLeased(
	controller: ReleaseController,
	review: ComposePlan,
	attempt: string,
	tenant: string,
	expected: string | null,
	lease: AsyncActorLease,
	action: Action,
) {
	const { driver, actor, store } = controller;
	const { deploymentId, planHash } = review;
	const fence = lease.fenceToken;
	if (lease.key !== `release:${deploymentId}` || fence <= 0n)
		problem("Check the writer lease.");
	const permit = async () => {
		if (
			(await controller.authorize(review, action, attempt, expected)) !== true
		)
			problem("Refresh the scoped approval.");
		await lease.revalidate();
	};
	await permit();
	const prior = await history(store, attempt, review, tenant);
	const record = async (event: EventInput) => {
		await lease.revalidate();
		const saved = await store.append(attempt, [event], {
			actor,
			tenant,
			expectedSeq: prior.sequence,
			fenceToken: fence,
		});
		if (
			saved.appended.length !== 1 ||
			saved.appended[0]?.seq !== prior.sequence + 1
		)
			problem("Reconcile an uncertain journal write.");
		prior.sequence++;
	};
	const active = await driver.publication(deploymentId, fence);
	const ordered = review.plan.dependencyOrder.map(
		(name) =>
			review.plan.resources.find((r) => r.name === name) ??
			problem("Missing dependency."),
	);
	if (action === "abort" || action === "retire" || action === "stop") {
		if (prior.aborted || prior.sequence === 0) return "removed";
		if (action === "stop") {
			if (
				(!prior.published && prior.provisioned.size !== ordered.length) ||
				expected !== attempt ||
				(active !== null && active !== attempt)
			)
				problem("Review the published release before stopping.");
		} else if (
			active === attempt ||
			prior.published !== (action === "retire") ||
			active !== expected
		)
			problem("Confirm the current publication before cleanup.");
		const { cleanup } = prior;
		if (active === attempt && !cleanup.length)
			problem("Missing cleanup target.");
		for (const [index, resource] of cleanup.entries()) {
			const resourceId = resource.name;
			if (prior.pendingRemoval !== resourceId) {
				await permit();
				await record(
					resourceDestroying({
						deploymentId,
						resourceId,
						reason: action,
						operationGeneration: attempt,
						programHash: planHash,
					}),
				);
			}
			if (index === 0 && active === attempt) {
				await permit();
				await driver.unpublish(deploymentId, attempt, fence);
				if ((await driver.publication(deploymentId, fence)) !== null)
					problem("Verify the route was removed.");
			}
			await permit();
			await driver.removeOwned(resource, attempt, fence);
			await record(
				resourceDestroyed({
					deploymentId,
					resourceId,
					finalStateHash: planHash,
				}),
			);
		}
		await record(
			deploymentRolledBack({
				deploymentId,
				targetSetId: attempt,
				reason: action,
			}),
		);
		return "removed";
	}
	if (prior.sequence && prior.previousPublication !== expected)
		problem("Publication review changed.");
	if (action !== "apply" || prior.aborted || prior.removing)
		problem("Review a fresh generation before reapplying.");
	if (prior.published && active !== attempt)
		problem("This deployment was superseded.");
	if (active === attempt) {
		if (prior.provisioned.size !== ordered.length)
			problem("Unverified publication.");
		for (const resource of ordered) {
			await permit();
			if ((await driver.ready(resource, attempt, fence)) !== true)
				problem(`Check the active probe for ${resource.name}.`);
		}
		if (prior.published) return "published";
	}
	const publishRecord = () =>
		record(
			deploymentDeployed({
				deploymentId,
				setId: attempt,
				resourceIds: ordered.map((r) => r.name),
			}),
		);
	if (active === attempt) {
		await publishRecord();
		return "published";
	}
	if (active !== expected) problem("The current publication changed.");
	if (!prior.sequence)
		await record({
			...deploymentPlanned({
				deploymentId,
				planHash,
				plan: {
					...review.plan,
					dependencyOrder: [...review.plan.dependencyOrder],
					resources: review.plan.resources.map((resource) => ({
						...resource,
						deps: [...resource.deps],
					})),
				},
			}),
			meta: { previousPublication: expected },
		});
	for (const resource of ordered) {
		const resourceId = resource.name;
		const execId = `${attempt}:${resourceId}`;
		if (!prior.started.has(resourceId))
			await record(
				resourceProvisioning({
					deploymentId,
					resourceId,
					execId,
					programHash: planHash,
					providerId: resource.provider,
				}),
			);
		if (!prior.provisioned.has(resourceId)) {
			await permit();
			await driver.ensurePrivate(resource, attempt, fence);
		}
		await permit();
		if ((await driver.ready(resource, attempt, fence)) !== true)
			problem(`Check the private probe for ${resourceId}.`);
		if (!prior.provisioned.has(resourceId))
			await record(
				resourceProvisioned({ deploymentId, resourceId, execId, outputs: {} }),
			);
	}
	await permit();
	await driver.publish(review, attempt, expected, fence);
	if ((await driver.publication(deploymentId, fence)) !== attempt)
		problem("Check publication before retry.");
	await publishRecord();
	return "published";
}

export async function readReleaseProgress(
	controller: Pick<ReleaseController, "store" | "authorize">,
	source: string,
	authority: ComposeAuthority,
	generation: string,
) {
	const review = planCompose(source, authority);
	if (!checkReleaseName(generation).ok) problem("Review the generation.");
	const attempt = `release:${review.deploymentId}:${generation}`;
	if ((await controller.authorize(review, "inspect", attempt, null)) !== true)
		problem("Refresh the scoped approval.");
	const prior = await history(
		controller.store,
		attempt,
		review,
		authority.scope.tenant,
	);
	const resources = review.plan.resources.map((resource) => {
		const id = resource.name;
		const state =
			prior.pendingRemoval === id
				? "removing"
				: prior.removed.has(id)
					? "removed"
					: prior.aborted && metadata(resource).retain && prior.started.has(id)
						? "retained"
						: prior.provisioned.has(id)
							? "probed"
							: prior.started.has(id)
								? "pending"
								: "unstarted";
		return { id, state };
	});
	return {
		attempt,
		sequence: prior.sequence,
		publicationRecorded: prior.published,
		cleanupRecorded: prior.aborted,
		resources,
	};
}
