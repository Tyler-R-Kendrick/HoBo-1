import type { CdContext } from "@hobo/cd-core";
import {
	RELEASE_ACTION_REASONS,
	type ReleaseActionRequest,
	type ReleaseActionResponse,
	type ReleaseActionService,
} from "@hobo/cd-core/service";

export type ReleaseCapacityLimits = Readonly<{
	running: number;
	perTenant: number;
	perApp: number;
	queued: number;
	queuedPerTenant: number;
}>;

export type ReleasePrice = Readonly<{
	planDigest: string;
	costMinor: number;
	ceilingMinor: number;
	currency: string;
	reviewedCurrency: string;
}>;
export type ReleaseReprice = (
	request: ReleaseActionRequest,
	ctx: CdContext,
) => Promise<ReleasePrice | undefined>;
type Job = {
	tenant: string;
	app: string;
	start: () => void;
};
const defaults: ReleaseCapacityLimits = {
	running: 16,
	perTenant: 8,
	perApp: 4,
	queued: 128,
	queuedPerTenant: 64,
};

function refused(
	reason: "THROTTLED" | "UNAVAILABLE" | "APPROVAL_REQUIRED" | "INVALID_REQUEST",
	ctx: CdContext,
): ReleaseActionResponse {
	return {
		v: 1,
		decision: "denied",
		reason,
		observedAt: ctx.now(),
		evidenceRefs: [],
		remediation: RELEASE_ACTION_REASONS[reason][1],
	};
}

export async function releaseWithinBudget(
	input: ReleaseActionRequest,
	ctx: CdContext,
	reprice?: ReleaseReprice,
) {
	switch (input.verb) {
		case "execute":
		case "resume":
		case "retry":
		case "recover": {
			const price = await reprice?.(input, ctx);
			return (
				!!price &&
				price.planDigest === input.params.planDigest &&
				/^[A-Z]{3}$/u.test(price.currency) &&
				price.currency === price.reviewedCurrency &&
				Number.isSafeInteger(price.costMinor) &&
				Number.isSafeInteger(price.ceilingMinor) &&
				price.costMinor >= 0 &&
				price.costMinor <= price.ceilingMinor
			);
		}
		default:
			return true;
	}
}

export function createReleaseCapacity(input: ReleaseCapacityLimits = defaults) {
	const limits = Object.freeze({ ...input });
	const { running, perTenant, perApp, queued, queuedPerTenant } = limits;
	if (
		![running, perTenant, perApp, queued, queuedPerTenant].every(
			(v) => Number.isSafeInteger(v) && v > 0 && v <= 65536,
		) ||
		perTenant > running ||
		perApp > perTenant ||
		queuedPerTenant > queued
	)
		throw new RangeError("Invalid release queue limits");
	const queues = new Map<string, Job[]>();
	const active = new Set<Job>();
	let waiting = 0;
	let rejected = 0;
	function remove(job: Job) {
		const queue = queues.get(job.tenant);
		const index = queue?.indexOf(job) ?? -1;
		if (!queue || index < 0) return false;
		queue.splice(index, 1);
		waiting--;
		if (!queue.length) queues.delete(job.tenant);
		return true;
	}
	function next() {
		for (const [tenant, queue] of queues) {
			const jobs = [...active].filter((job) => job.tenant === tenant);
			if (jobs.length >= perTenant) continue;
			const chosen = queue.find(
				(item) => jobs.filter((j) => j.app === item.app).length < perApp,
			);
			if (!chosen) continue;
			remove(chosen);
			if (queue.length) {
				queues.delete(tenant);
				queues.set(tenant, queue);
			}
			return chosen;
		}
		return;
	}
	function pump() {
		while (active.size < running && waiting) {
			const job = next();
			if (!job) break;
			active.add(job);
			job.start();
		}
	}
	function wrap(
		service: Pick<ReleaseActionService, "dispatch">,
	): Pick<ReleaseActionService, "dispatch"> {
		return {
			async dispatch(input, context) {
				if (!context.tenant || !input.app)
					return refused("INVALID_REQUEST", context);
				if (context.signal?.aborted) return refused("UNAVAILABLE", context);
				const queue = queues.get(context.tenant) ?? [];
				if (waiting >= queued || queue.length >= queuedPerTenant) {
					rejected++;
					return refused("THROTTLED", context);
				}
				const request = structuredClone(input);
				const ctx = {
					...context,
					principal: structuredClone(context.principal),
				};
				return new Promise<ReleaseActionResponse>((resolve) => {
					async function run() {
						try {
							if (ctx.signal?.aborted) return refused("UNAVAILABLE", ctx);
							return await service.dispatch(request, ctx);
						} catch {
							return refused("UNAVAILABLE", ctx);
						}
					}
					const job: Job = {
						tenant: ctx.tenant,
						app: request.app,
						start() {
							ctx.signal?.removeEventListener("abort", abort);
							run().then((result) => {
								active.delete(job);
								resolve(result);
								pump();
							});
						},
					};
					function abort() {
						if (remove(job)) {
							resolve(refused("UNAVAILABLE", ctx));
							pump();
						}
					}
					queue.push(job);
					queues.set(job.tenant, queue);
					waiting++;
					ctx.signal?.addEventListener("abort", abort, { once: true });
					pump();
				});
			},
		};
	}
	return {
		wrap,
		stats: () => ({
			running: active.size,
			queued: waiting,
			rejected,
			tenants: queues.size,
		}),
	};
}
export type ReleaseCapacity = ReturnType<typeof createReleaseCapacity>;
