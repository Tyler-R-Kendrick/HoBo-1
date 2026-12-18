import { createHash, randomUUID } from "node:crypto";
import { isJsonObject, isJsonString } from "@hobo/core/json";
import type { SqliteConnection } from "@hobo/core/sqlite";
import {
	parseCapabilityBinding,
	parseSecretRef,
} from "@hobo/manifest-bindings";
import { hashDeploymentPlan } from "@hobo/manifest-plan";
import type { ComposePlan } from "./compose.js";

const profile = "binding.sqlite-private/v1";

function safe<T>(fn: () => T): T {
	try {
		return fn();
	} catch {
		return denied();
	}
}
function denied(): never {
	throw new Error(
		"Private database binding unavailable. Check the approved profile, environment and consumer grant.",
	);
}

export function privateDatabaseBindings(
	review: ComposePlan,
	database: string,
	generation: string,
) {
	const { deploymentId, plan, planHash } = review;
	if (
		hashDeploymentPlan(review.plan) !== planHash ||
		review.plan.resources.some((r) => r.deploymentId !== deploymentId)
	)
		denied();
	const source = plan.resources.find((r) => r.name === database);
	const spec = source?.realizationParameters?.release;
	if (
		!source ||
		!isJsonObject(spec) ||
		spec.role !== "database" ||
		spec.route !== undefined ||
		!generation
	)
		denied();
	const consumers = plan.resources.filter((r) => r.deps.includes(database));
	if (!consumers.length) denied();
	return consumers.map((consumer) => {
		const target = consumer.realizationParameters?.release;
		if (
			!isJsonObject(target) ||
			(target.role !== "web" && target.role !== "worker") ||
			consumer.provider !== source.provider ||
			consumer.region !== source.region
		)
			denied();
		const key = createHash("sha256")
			.update(
				JSON.stringify([
					deploymentId,
					planHash,
					database,
					consumer.name,
					generation,
				]),
			)
			.digest("hex");
		return parseCapabilityBinding(
			{
				schemaVersion: "hobo.capability-binding/v1",
				id: key,
				resourceRef: consumer.name,
				capabilityProfileRef: "data.sqlite/v1",
				bindingProfileRef: profile,
				type: "in-process",
				endpoints: [
					{ protocol: "sqlite", addressRef: { host: "localhost", tls: false } },
				],
				renewable: false,
				rotationSupported: true,
				revocationSupported: true,
				producerEvidenceRef: planHash,
				metadataRefs: { database, scope: deploymentId },
			},
			parseSecretRef,
		);
	});
}

export function openPrivateDatabase(
	db: SqliteConnection,
	review: ComposePlan,
	database: string,
	authority: {
		readonly profile: string;
		allowPrivate(
			deployment: string,
			database: string,
			consumer: string,
		): boolean;
		authenticate(): { deployment: string; consumer: string };
		canManage(deployment: string, database: string, revision: string): boolean;
		canTransfer?(
			deployment: string,
			database: string,
			from: string,
			to: string,
			generation: string,
		): boolean;
	},
) {
	const { deploymentId, planHash } = review;
	function requireManager() {
		if (
			authority.profile !== profile ||
			safe(() => authority.canManage(deploymentId, database, planHash)) !== true
		)
			denied();
	}
	requireManager();
	const candidates = privateDatabaseBindings(review, database, randomUUID());
	if (
		!candidates.every(
			(b) =>
				safe(() =>
					authority.allowPrivate(deploymentId, database, b.resourceRef),
				) === true,
		)
	)
		denied();
	db.exec(`CREATE TABLE IF NOT EXISTS private_grants (
 deployment TEXT NOT NULL, store TEXT NOT NULL, revision TEXT NOT NULL, grant_id TEXT NOT NULL,
 PRIMARY KEY(deployment,store));
 CREATE TABLE IF NOT EXISTS private_records (
 deployment TEXT NOT NULL, store TEXT NOT NULL, record_key TEXT NOT NULL, payload TEXT NOT NULL,
 PRIMARY KEY(deployment,store,record_key));`);
	const head = () =>
		db
			.prepare(
				"SELECT revision,grant_id FROM private_grants WHERE deployment=? AND store=?",
			)
			.get(deploymentId, database);
	function change(
		expected: string | null,
		enable: boolean,
		health: (consumer: string, reference: string) => boolean,
		predecessor?: string,
	) {
		requireManager();
		const generation = randomUUID();
		const bindings = privateDatabaseBindings(review, database, generation);
		db.exec("SAVEPOINT private_binding_change");
		try {
			const current = head();
			if ((current?.grant_id ?? null) !== expected) denied();
			if (predecessor !== undefined) {
				if (
					!enable ||
					!expected ||
					current?.revision !== predecessor ||
					predecessor === planHash ||
					authority.canTransfer?.(
						deploymentId,
						database,
						predecessor,
						planHash,
						expected,
					) !== true
				)
					denied();
			} else if (current && current.revision !== planHash) denied();
			if (enable) {
				db.prepare(
					"INSERT INTO private_grants VALUES(?,?,?,?) ON CONFLICT(deployment,store) DO UPDATE SET revision=excluded.revision,grant_id=excluded.grant_id",
				).run(deploymentId, database, planHash, generation);
				const probe = randomUUID();
				db.prepare("INSERT INTO private_records VALUES(?,?,?,?)").run(
					deploymentId,
					database,
					probe,
					probe,
				);
				for (const binding of bindings) {
					if (
						authority.allowPrivate(
							deploymentId,
							database,
							binding.resourceRef,
						) !== true ||
						health(binding.resourceRef, binding.id) !== true ||
						db
							.prepare(
								"SELECT payload FROM private_records WHERE deployment=? AND store=? AND record_key=?",
							)
							.get(deploymentId, database, probe)?.payload !== probe
					)
						denied();
				}
				db.prepare(
					"DELETE FROM private_records WHERE deployment=? AND store=? AND record_key=?",
				).run(deploymentId, database, probe);
			} else
				db.prepare(
					"DELETE FROM private_grants WHERE deployment=? AND store=?",
				).run(deploymentId, database);
			requireManager();
			if ((head()?.grant_id ?? null) !== (enable ? generation : null)) denied();
			db.exec("RELEASE private_binding_change");
			return enable ? { generation, bindings } : null;
		} catch {
			db.exec(
				"ROLLBACK TO private_binding_change; RELEASE private_binding_change",
			);
			return denied();
		}
	}
	function session(reference: string) {
		function verify() {
			const { deployment, consumer } = safe(() => authority.authenticate());
			const current = head();
			if (
				authority.profile !== profile ||
				deployment !== deploymentId ||
				current?.revision !== planHash ||
				!isJsonString(current.grant_id) ||
				safe(() => authority.allowPrivate(deployment, database, consumer)) !==
					true
			)
				denied();
			const found = privateDatabaseBindings(
				review,
				database,
				current.grant_id,
			).find((b) => b.resourceRef === consumer && b.id === reference);
			if (!found) denied();
			return current.grant_id;
		}
		verify();
		return Object.freeze({
			write(key: string, payload: string) {
				const grant = verify();
				const changed = db
					.prepare(
						"INSERT INTO private_records SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM private_grants WHERE deployment=? AND store=? AND grant_id=?) ON CONFLICT(deployment,store,record_key) DO UPDATE SET payload=excluded.payload",
					)
					.run(
						deploymentId,
						database,
						key,
						payload,
						deploymentId,
						database,
						grant,
					);
				if (!changed.changes) denied();
			},
			read(key: string) {
				const grant = verify();
				const row = db
					.prepare(
						"SELECT r.payload FROM private_grants g LEFT JOIN private_records r ON r.deployment=g.deployment AND r.store=g.store AND r.record_key=? WHERE g.deployment=? AND g.store=? AND g.grant_id=?",
					)
					.get(key, deploymentId, database, grant);
				if (!row) denied();
				return isJsonString(row.payload) ? row.payload : undefined;
			},
		});
	}
	return Object.freeze({
		session,
		rotate: (
			expected: string | null,
			health: (consumer: string, reference: string) => boolean,
		) => change(expected, true, health) ?? denied(),
		transfer: (
			predecessor: string,
			expected: string,
			health: (consumer: string, reference: string) => boolean,
		) => change(expected, true, health, predecessor) ?? denied(),
		disconnect: (expected: string) => change(expected, false, () => false),
		current() {
			requireManager();
			const row = head();
			if (!row || !isJsonString(row.grant_id)) return null;
			if (row.revision !== planHash) denied();
			return { generation: row.grant_id, revision: planHash };
		},
	});
}
