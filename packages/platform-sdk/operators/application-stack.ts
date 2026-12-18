import { createHash } from "node:crypto";
import {
	type ComposePlan,
	openPrivateDatabase,
	openReleaseStation,
	planCompose,
	previewReleaseCleanup,
	privateDatabaseBindings,
	type ReleaseController,
	readReleaseProgress,
	reconcileRelease,
} from "@hobo/control-plane/release";
import type { AsyncActorLease } from "@hobo/core";
import { isJsonNumber, isJsonObject, isJsonString } from "@hobo/core/json";
import {
	type DomainAuthority,
	DomainChange,
} from "@hobo/management/operations";
import { scheduledBackups } from "@hobo/trails/recovery";
import type {
	ApplicationStack,
	ApplicationStackHost,
	ApplicationStackRecovery,
	ApplicationStackReview,
	ApplicationStackStatus,
} from "./stack-contract.js";
import { requireStack, stackState } from "./stack-state.js";

function fingerprint(...fields: readonly unknown[]) {
	return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

function topology(plan: ComposePlan, generation: string) {
	const volumes = previewReleaseCleanup(plan).retained;
	const databases: string[] = [];
	const endpoints = [];
	for (const resource of plan.plan.resources) {
		const detail = resource.realizationParameters?.release;
		requireStack(isJsonObject(detail));
		if (detail.role === "database") databases.push(resource.name);
		const route = detail.route;
		if (route !== undefined) {
			requireStack(
				detail.role === "web" &&
					isJsonObject(route) &&
					isJsonNumber(route.published) &&
					isJsonNumber(route.target),
			);
			endpoints.push({
				service: resource.name,
				port: route.published,
				target: route.target,
			});
		}
	}
	const database = databases[0],
		endpoint = endpoints[0];
	requireStack(
		database !== undefined &&
			databases.length === 1 &&
			volumes.length > 0 &&
			endpoint !== undefined &&
			endpoints.length === 1,
	);
	const bindings = privateDatabaseBindings(plan, database, generation);
	requireStack(
		bindings.some((binding) => binding.resourceRef === endpoint.service),
	);
	return { database, volumes, endpoint };
}

function domains(
	host: ApplicationStackHost,
	authority?: Omit<DomainAuthority, "observe">,
) {
	return new DomainChange(
		{
			observe: (intent) => host.dns.observe(intent),
			...(authority ?? {
				authorize: async () => false,
				replaceOwned: async () => {
					throw new Error("Review only.");
				},
				switchVerified: async () => {
					throw new Error("Review only.");
				},
			}),
		},
		() => Date.parse(host.clock.now()),
	);
}

async function loadRelease(host: ApplicationStackHost) {
	requireStack((await host.authorize("inspect")) === true);
	const { authority, generation, source, predecessor, schedule } = host;
	const plan = planCompose(source, authority);
	const { deploymentId, planHash } = plan;
	const { database, volumes, endpoint } = topology(plan, generation);
	const progress = await readReleaseProgress(
		{
			store: host.store,
			authorize: async (review) =>
				review.planHash === planHash &&
				(await host.authorize("inspect")) === true,
		},
		source,
		authority,
		generation,
	);
	const state = stackState(host.db, progress.attempt);
	const saved = state.read();
	function digestFor(original: string) {
		return fingerprint(
			"application-stack/v1",
			deploymentId,
			planHash,
			generation,
			host.database.profile,
			predecessor?.attempt,
			predecessor?.planHash,
			predecessor?.grant,
			host.domain.host,
			host.domain.fallback,
			host.domain.desired.target,
			host.domain.desired.ttlSeconds,
			host.domain.proof,
			host.domain.challengeExpiresMs,
			original,
			schedule.keyRef,
			schedule.vault,
			schedule.scratch,
			schedule.intervalMs,
			schedule.startsAt,
			schedule.retain,
			schedule.rpoMs,
			schedule.rtoMs,
		);
	}
	return {
		plan,
		progress,
		database,
		volumes,
		endpoint,
		state,
		saved,
		digestFor,
	};
}
type Release = Awaited<ReturnType<typeof loadRelease>>;

async function inspect(host: ApplicationStackHost) {
	const release = await loadRelease(host);
	const { plan, progress, database, volumes, endpoint, saved, digestFor } =
		release;
	const { authority, generation, schedule } = host;
	const { deploymentId, planHash } = plan;
	const { tenant, environment } = authority.scope;
	const domain = await domains(host).review({
		...host.domain,
		tenant,
		environment,
		routeRevision: generation,
	});
	const digest = digestFor(saved?.original ?? domain.digest);
	const changed =
		saved &&
		(saved.digest !== digest ||
			(saved.published
				? saved.published !== domain.digest
				: saved.sent
					? !domain.unchanged
					: saved.original !== domain.digest));
	const hold =
		domain.reason ??
		(changed || progress.cleanupRecorded
			? "Reconcile the previous attempt and review a new generation."
			: saved?.sent || saved?.published
				? domain.recovery
				: null) ??
		null;
	const review: ApplicationStackReview = {
		digest,
		deploymentId,
		planHash,
		generation,
		database,
		volumes,
		service: endpoint.service,
		port: endpoint.port,
		domain: domain.intent.host,
		target: domain.after.target,
		ttlSeconds: domain.after.ttlSeconds,
		backupIntervalMs: schedule.intervalMs,
		retain: schedule.retain,
		rpoMs: schedule.rpoMs,
		rtoMs: schedule.rtoMs,
		fallback: domain.intent.fallback,
		hold,
	};
	return { ...release, review, domain };
}

type Inspection = Awaited<ReturnType<typeof inspect>>;

function privateDatabase(host: ApplicationStackHost, input: Release) {
	return openPrivateDatabase(
		host.db,
		input.plan,
		input.database,
		host.database,
	);
}

function ownsPublication(host: ApplicationStackHost, input: Release) {
	const { plan, progress, saved, endpoint } = input;
	if (
		!saved?.published ||
		!saved.proof ||
		!saved.grant_id ||
		!progress.publicationRecorded ||
		progress.cleanupRecorded
	)
		return false;
	const route = openReleaseStation(host.db, plan, host.resources).route(
		endpoint.port,
	);
	return (
		route?.attempt === progress.attempt &&
		route.service === endpoint.service &&
		route.target === endpoint.target &&
		privateDatabase(host, input).current()?.generation === saved.grant_id
	);
}
function isServing(host: ApplicationStackHost, input: Inspection) {
	const { plan, review, domain, progress } = input;
	if (review.hold || domain.recovery || !ownsPublication(host, input))
		return false;
	return plan.plan.resources.every((resource) => {
		const detail = resource.realizationParameters?.release;
		const owner =
			isJsonObject(detail) && detail.retain === true
				? detail.volumeId
				: progress.attempt;
		return (
			isJsonString(owner) && host.resources.probe(resource, owner) === true
		);
	});
}

function status(
	host: ApplicationStackHost,
	input: Inspection,
): ApplicationStackStatus {
	const { review, progress, saved } = input;
	if (!saved?.proof || !isServing(host, input))
		return { review, active: false, receipt: null };
	const { digest, deploymentId, service, domain, target, ttlSeconds } = review;
	return {
		review,
		active: true,
		receipt: {
			digest,
			deploymentId,
			attempt: progress.attempt,
			service,
			url: `https://${domain}`,
			domain,
			target,
			ttlSeconds,
			certificate: "valid",
			dnsRevision: input.domain.revision,
			recovery: saved.proof,
		},
	};
}

async function recovery(
	host: ApplicationStackHost,
	release: Release,
	check: () => Promise<void>,
	action: "apply" | "backup" | "drill",
) {
	const app = fingerprint(
		release.plan.deploymentId,
		release.database,
		release.volumes,
	);
	const backups = scheduledBackups(
		{ ...host.schedule, app },
		{
			now: () => Date.parse(host.clock.now()),
			lease: (path, run) => host.backup.lease(path, run),
			resolve: async (ref) => {
				await check();
				return host.backup.resolve(ref);
			},
			verify: async (target) => {
				const valid = await host.backup.verify(target);
				await check();
				return valid;
			},
		},
	);
	if (action !== "drill") {
		const result = await backups.tick(async () => {
			await check();
			return host.capture();
		});
		if (result.proof) return result.proof;
	}
	const latest = backups.inventory()[0];
	requireStack(latest !== undefined);
	return backups.drill(latest.point);
}

async function publish(host: ApplicationStackHost, input: Inspection) {
	const { review, progress, plan, state, domain } = input;
	const { digest, planHash, generation } = review;
	requireStack(
		review.backupIntervalMs > 0 &&
			review.backupIntervalMs <= review.rpoMs &&
			review.retain > 0,
	);
	const { predecessor } = host;
	const expectedPublication = predecessor?.attempt ?? null;
	state.admit(digest, domain.digest);
	const manager = privateDatabase(host, input);
	let verified: { dns: string; proof: ApplicationStackRecovery } | undefined;
	const bind = (consumer: string, ref: string) => host.bind(consumer, ref);
	const station = openReleaseStation(host.db, plan, {
		prepare: (resource, owner) => host.resources.prepare(resource, owner),
		probe: (resource, owner) => host.resources.probe(resource, owner),
		discard: (resource, owner) => host.resources.discard(resource, owner),
		transition(next, previous) {
			requireStack(
				verified !== undefined &&
					next === progress.attempt &&
					previous === expectedPublication,
			);
			const grant =
				predecessor && predecessor.planHash !== planHash
					? manager.transfer(predecessor.planHash, predecessor.grant, bind)
					: manager.rotate(predecessor?.grant ?? null, bind);
			state.publish(digest, verified.dns, grant.generation, verified.proof);
			return true;
		},
	});
	const leases = station.releaseLeases(host.journal, host.clock);
	let lease: AsyncActorLease | undefined;
	async function check() {
		requireStack(
			lease !== undefined && (await host.authorize("apply", digest)) === true,
		);
		await lease.revalidate();
	}
	const controller: ReleaseController = {
		actor: host.actor,
		store: host.store,
		authorize: async (next, action, attempt, expected) =>
			next.planHash === planHash &&
			action === "apply" &&
			attempt === progress.attempt &&
			expected === expectedPublication &&
			(await host.authorize("apply", digest)) === true,
		leases: {
			async acquire(key, request) {
				lease = await leases.acquire(key, request);
				return lease;
			},
		},
		driver: {
			...station.driver,
			async publish(next, attempt, expected, fence) {
				await check();
				const proof = await recovery(host, input, check, "apply");
				requireStack(proof.rpoMet && proof.rtoMet);
				const result = await domains(host, {
					async authorize() {
						await check();
						return true;
					},
					async replaceOwned(change) {
						state.reserveDns(digest, change.digest);
						return host.dns.replaceOwned(change);
					},
					async switchVerified(change, fresh) {
						await check();
						const checked = await domains(host).review(change.intent);
						await check();
						const now = Date.parse(host.clock.now());
						requireStack(
							!checked.recovery &&
								checked.revision === fresh.revision &&
								now < change.intent.challengeExpiresMs &&
								now >= proof.point &&
								now - proof.point <= host.schedule.rpoMs,
						);
						verified = { dns: checked.digest, proof };
						await station.driver.publish(next, attempt, expected, fence);
					},
				}).apply(domain.intent, domain.digest);
				requireStack(result.status === "active");
			},
		},
	};
	await reconcileRelease(controller, host.source, host.authority, {
		planHash,
		generation,
		expectedPublication,
	});
}

async function safely<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch {
		throw new Error(
			"Application stack unavailable. Check approval, release health, recovery and domain verification.",
		);
	}
}

export function createApplicationStack(
	host: ApplicationStackHost,
): ApplicationStack {
	async function approved(digest: string) {
		const input = await inspect(host);
		requireStack(
			digest === input.review.digest &&
				!input.review.hold &&
				(await host.authorize("apply", digest)) === true,
		);
		return input;
	}
	async function maintain(action: "backup" | "drill", digest: string) {
		const input = await loadRelease(host);
		const saved = input.saved;
		requireStack(
			saved !== null &&
				saved.digest === digest &&
				input.digestFor(saved.original) === digest,
		);
		async function check() {
			requireStack(
				(await host.authorize(action, digest)) === true &&
					ownsPublication(host, input),
			);
		}
		await check();
		return recovery(host, input, check, action);
	}
	return Object.freeze({
		review: () => safely(async () => (await inspect(host)).review),
		status: () => safely(async () => status(host, await inspect(host))),
		apply: (digest: string) =>
			safely(async () => {
				const input = await approved(digest);
				if (!input.progress.publicationRecorded) await publish(host, input);
				const { receipt } = status(host, await inspect(host));
				requireStack(receipt?.digest === digest);
				return receipt;
			}),
		backup: (digest: string) => safely(() => maintain("backup", digest)),
		drill: (digest: string) => safely(() => maintain("drill", digest)),
	});
}
