import type { AsyncActorLeaseHost, Clock } from "@hobo/core";
import { isJsonNumber, isJsonObject, isJsonString } from "@hobo/core/json";
import type { SqliteConnection } from "@hobo/core/sqlite";
import {
	type ActorLeaseJournal,
	createDurableActorHost,
} from "@hobo/data-cqrs";
import { hashDeploymentPlan, type ResourcePlan } from "@hobo/manifest-plan";
import { checkReleaseName } from "../_generated/cue/release/parse.js";
import type { ComposePlan } from "./compose.js";
import type { PrivateReleaseDriver } from "./reconcile.js";

function refuse(): never {
	throw new Error(
		"Private station transaction rejected. Verify ownership, health and the current writer.",
	);
}
export function openReleaseStation(
	db: SqliteConnection,
	review: ComposePlan,
	host: {
		prepare(resource: ResourcePlan, owner: string): true;
		probe(resource: ResourcePlan, owner: string): boolean;
		discard(resource: ResourcePlan, owner: string): true;
		transition?(next: string | null, previous: string | null): true;
	},
) {
	const { deploymentId, plan, planHash } = review;
	if (
		hashDeploymentPlan(plan) !== planHash ||
		plan.resources.some((r) => r.deploymentId !== deploymentId)
	)
		refuse();
	db.exec(`CREATE TABLE IF NOT EXISTS station_publication(deployment TEXT PRIMARY KEY,fence TEXT NOT NULL,active TEXT);
 CREATE TABLE IF NOT EXISTS station_resources(
 deployment TEXT NOT NULL,owner TEXT NOT NULL,name TEXT NOT NULL,revision TEXT NOT NULL,
 PRIMARY KEY(deployment,owner,name));
 CREATE TABLE IF NOT EXISTS station_routes(
 deployment TEXT NOT NULL,port INTEGER NOT NULL,service TEXT NOT NULL,target INTEGER NOT NULL,
 PRIMARY KEY(deployment,port));`);
	db.prepare(
		"INSERT OR IGNORE INTO station_publication(deployment,fence) VALUES(?,'0')",
	).run(deploymentId);
	function transaction<T>(fence: bigint, fn: (active: string | null) => T) {
		db.exec("BEGIN IMMEDIATE");
		let fenced = false;
		try {
			const row = db
				.prepare(
					"SELECT active,fence FROM station_publication WHERE deployment=?",
				)
				.get(deploymentId);
			if (
				!row ||
				!isJsonString(row.fence) ||
				!(row.active === null || isJsonString(row.active)) ||
				fence <= 0n ||
				fence < BigInt(row.fence)
			)
				refuse();
			db.prepare(
				"UPDATE station_publication SET fence=? WHERE deployment=?",
			).run(fence.toString(), deploymentId);
			db.exec("SAVEPOINT station_effects_after_fence");
			fenced = true;
			if (hashDeploymentPlan(plan) !== planHash) refuse();
			const result = fn(row.active);
			db.exec("COMMIT");
			return result;
		} catch {
			if (fenced) {
				try {
					db.exec("ROLLBACK TO station_effects_after_fence; COMMIT");
				} catch {
					db.exec("ROLLBACK");
				}
			} else db.exec("ROLLBACK");
			return refuse();
		}
	}
	function registerFence(fence: bigint) {
		transaction(fence, () => undefined);
	}
	function identity(resource: ResourcePlan, attempt: string) {
		const expected = plan.resources.find((r) => r.name === resource.name);
		if (
			!expected ||
			JSON.stringify(resource) !== JSON.stringify(expected) ||
			!attempt.startsWith(`release:${deploymentId}:`) ||
			!checkReleaseName(attempt.slice(`release:${deploymentId}:`.length)).ok
		)
			refuse();
		const detail = expected.realizationParameters?.release;
		if (!isJsonObject(detail)) refuse();
		const retained = detail.retain === true;
		const owner = retained ? detail.volumeId : attempt;
		if (!isJsonString(owner)) refuse();
		const revision = retained
			? JSON.stringify([expected.provider, expected.region, owner])
			: planHash;
		const row = db
			.prepare(
				"SELECT revision FROM station_resources WHERE deployment=? AND owner=? AND name=?",
			)
			.get(deploymentId, owner, resource.name);
		if (row && row.revision !== revision) refuse();
		return { owner, revision, retained, exists: Boolean(row), detail };
	}
	function publication(id: string, active: string | null) {
		if (id !== deploymentId) refuse();
		db.prepare(
			"UPDATE station_publication SET active=? WHERE deployment=?",
		).run(active, id);
		db.prepare("DELETE FROM station_routes WHERE deployment=?").run(id);
	}
	const driver: PrivateReleaseDriver = {
		async publication(id, fence) {
			if (id !== deploymentId) refuse();
			return transaction(fence, (active) => active);
		},
		async ensurePrivate(resource, attempt, fence) {
			transaction(fence, (active) => {
				const { exists, owner, revision } = identity(resource, attempt);
				if (exists) return;
				if (active === attempt || host.prepare(resource, owner) !== true)
					refuse();
				db.prepare("INSERT INTO station_resources VALUES(?,?,?,?)").run(
					deploymentId,
					owner,
					resource.name,
					revision,
				);
			});
		},
		async ready(resource, attempt, fence) {
			return transaction(fence, () => {
				const { exists, owner } = identity(resource, attempt);
				return exists && host.probe(resource, owner) === true;
			});
		},
		async publish(next, attempt, expected, fence) {
			transaction(fence, (active) => {
				if (
					active !== expected ||
					next.planHash !== planHash ||
					next.deploymentId !== deploymentId
				)
					refuse();
				publication(deploymentId, attempt);
				for (const resource of plan.resources) {
					const { exists, owner, detail } = identity(resource, attempt);
					if (!exists || host.probe(resource, owner) !== true) refuse();
					const route = detail.route;
					if (route === undefined) continue;
					if (
						detail.role !== "web" ||
						!isJsonObject(route) ||
						!isJsonNumber(route.published) ||
						!isJsonNumber(route.target)
					)
						refuse();
					db.prepare("INSERT INTO station_routes VALUES(?,?,?,?)").run(
						deploymentId,
						route.published,
						resource.name,
						route.target,
					);
				}
				if (host.transition && host.transition(attempt, active) !== true)
					refuse();
			});
		},
		async unpublish(id, attempt, fence) {
			transaction(fence, (active) => {
				if (active !== attempt) refuse();
				publication(id, null);
				if (host.transition && host.transition(null, active) !== true) refuse();
			});
		},
		async removeOwned(resource, attempt, fence) {
			transaction(fence, (active) => {
				const { exists, owner, retained } = identity(resource, attempt);
				if (active === attempt || retained) refuse();
				if (!exists) return;
				if (host.discard(resource, owner) !== true) refuse();
				db.prepare(
					"DELETE FROM station_resources WHERE deployment=? AND owner=? AND name=?",
				).run(deploymentId, owner, resource.name);
			});
		},
	};
	function route(port: number) {
		const row = db
			.prepare(
				"SELECT active,service,target FROM station_routes JOIN station_publication USING(deployment) WHERE deployment=? AND port=?",
			)
			.get(deploymentId, port);
		if (!row) return null;
		if (
			!isJsonString(row.active) ||
			!isJsonString(row.service) ||
			!isJsonNumber(row.target)
		)
			refuse();
		return { attempt: row.active, service: row.service, target: row.target };
	}
	function releaseLeases(
		journal: ActorLeaseJournal,
		clock: Clock,
	): AsyncActorLeaseHost {
		const actor = createDurableActorHost({ journal });
		return {
			async acquire(key, request) {
				if (key !== `release:${deploymentId}`) refuse();
				const { holderId } = request;
				const lease = actor.acquire(key, { holderId });
				let held = true;
				let last = Date.parse(clock.now());
				const expires = Date.parse(lease.expiresAt);
				const validate = () => {
					const now = Date.parse(clock.now());
					if (
						!held ||
						lease.key !== key ||
						lease.holderId !== holderId ||
						lease.fenceToken <= 0n ||
						!Number.isFinite(last) ||
						!Number.isFinite(now) ||
						!Number.isFinite(expires) ||
						now < last ||
						now >= expires
					) {
						held = false;
						refuse();
					}
					last = now;
				};
				try {
					validate();
					registerFence(lease.fenceToken);
				} catch {
					lease.release();
					return refuse();
				}
				let released = false;
				return {
					...lease,
					async revalidate() {
						validate();
					},
					async release() {
						held = false;
						if (!released) {
							lease.release();
							released = true;
						}
					},
				};
			},
		};
	}
	return Object.freeze({ driver, route, releaseLeases });
}
