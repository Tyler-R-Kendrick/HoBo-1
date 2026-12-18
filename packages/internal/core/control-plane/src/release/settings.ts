import { createHash } from "node:crypto";
import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
} from "@hobo/core/json";
import type { SqliteConnection } from "@hobo/core/sqlite";
import { hashDeploymentPlan } from "@hobo/manifest-plan";
import { checkLocator } from "../_generated/cue/release/parse.js";
import type { ComposePlan } from "./compose.js";

type Phase = "build" | "runtime";
type Level = "project" | "environment" | "service";
export interface SettingChange {
	readonly level: Level;
	readonly service?: string;
	readonly phase: Phase;
	readonly name: string;
	readonly owner: string | null;
}
type Entry = {
	level: Level;
	service: string;
	phase: Phase;
	name: string;
	owner: string;
};
type Effective = Entry & { version: number | null };
function reject(): never {
	throw new Error(
		"Configuration unavailable. Review scope, references and current revision.",
	);
}
function ownerRef(value: string) {
	if (
		!isJsonString(value) ||
		!value.startsWith("owner://") ||
		!checkLocator(value.slice(8)).ok
	)
		return reject();
	return value;
}
function key(value: Entry) {
	return [value.level, value.service, value.phase, value.name].join(":");
}
function slot(value: Entry) {
	return [value.service, value.phase, value.name].join(":");
}
function priority(level: Level) {
	return level === "service" ? 3 : level === "environment" ? 2 : 1;
}

export function openReleaseSettings(
	db: SqliteConnection,
	review: ComposePlan,
	authority: {
		authorize(
			deployment: string,
			plan: string,
			action: "review" | "apply",
			digest?: string,
		): boolean;
		inspect(
			deployment: string,
			service: string,
			phase: Phase,
			owner: string,
		): { deployment: string; version: number } | null;
	},
) {
	const { deploymentId, planHash } = review;
	if (
		hashDeploymentPlan(review.plan) !== planHash ||
		review.plan.resources.some((r) => r.deploymentId !== deploymentId)
	)
		reject();
	function permit(digest?: string) {
		try {
			if (
				authority.authorize(
					deploymentId,
					planHash,
					digest ? "apply" : "review",
					digest,
				) !== true
			)
				reject();
		} catch {
			reject();
		}
	}
	permit();
	const services = new Map<string, string[]>();
	for (const r of review.plan.resources) {
		const detail = r.realizationParameters?.release;
		if (!isJsonObject(detail)) reject();
		if (detail.retain === true) continue;
		if (!isJsonArray(detail.locators)) reject();
		services.set(
			r.name,
			detail.locators.map((locator) =>
				isJsonString(locator) ? ownerRef(locator) : reject(),
			),
		);
	}
	db.exec(`CREATE TABLE IF NOT EXISTS settings_history(
 deployment TEXT NOT NULL,revision INTEGER NOT NULL,approval TEXT NOT NULL,plan TEXT NOT NULL,PRIMARY KEY(deployment,revision));
 CREATE TABLE IF NOT EXISTS settings_entries(
 deployment TEXT NOT NULL,revision INTEGER NOT NULL,origin TEXT NOT NULL,service TEXT NOT NULL,phase TEXT NOT NULL,
 name TEXT NOT NULL,owner TEXT NOT NULL,version INTEGER,
 PRIMARY KEY(deployment,revision,origin,service,phase,name,version));
 CREATE TABLE IF NOT EXISTS settings_delivery(
 deployment TEXT NOT NULL,revision INTEGER NOT NULL,service TEXT NOT NULL,action TEXT NOT NULL,
 PRIMARY KEY(deployment,revision,service));`);
	function head() {
		const row = db
			.prepare(
				"SELECT max(revision) AS revision FROM settings_history WHERE deployment=?",
			)
			.get(deploymentId);
		return isJsonNumber(row?.revision) ? row.revision : 0;
	}
	function digestOf(
		plan: string,
		revision: number,
		entries: Iterable<Entry>,
		effective: Iterable<Effective>,
	) {
		const declarations = Array.from(entries, (e) =>
			JSON.stringify([key(e), e.owner]),
		).sort();
		const resolved = Array.from(effective, (e) =>
			JSON.stringify([key(e), e.owner, e.version]),
		).sort();
		return createHash("sha256")
			.update(
				JSON.stringify([deploymentId, plan, revision, declarations, resolved]),
			)
			.digest("hex");
	}
	function load(revision: number) {
		const entries = new Map<string, Entry>();
		const effective = new Map<string, Effective>();
		const rows = db
			.prepare(
				"SELECT * FROM settings_entries WHERE deployment=? AND revision=?",
			)
			.all(deploymentId, revision);
		for (const row of rows) {
			const { origin, service, name, phase, owner, version } = row;
			if (
				(origin !== "project" &&
					origin !== "environment" &&
					origin !== "service") ||
				!isJsonString(service) ||
				!isJsonString(name) ||
				!isJsonString(owner) ||
				(phase !== "build" && phase !== "runtime")
			)
				reject();
			const entry: Entry = {
				level: origin,
				service,
				name,
				phase,
				owner: ownerRef(owner),
			};
			if (version === null) entries.set(key(entry), entry);
			else if (isJsonNumber(version))
				effective.set(slot(entry), { ...entry, version });
			else reject();
		}
		if (revision > 0) {
			const saved = db
				.prepare(
					"SELECT approval,plan FROM settings_history WHERE deployment=? AND revision=?",
				)
				.get(deploymentId, revision);
			if (
				!saved ||
				!isJsonString(saved.plan) ||
				digestOf(
					saved.plan,
					revision - 1,
					entries.values(),
					effective.values(),
				) !== saved.approval
			)
				reject();
		}
		return { entries, effective };
	}
	function metadata(entry: Entry) {
		try {
			const found = authority.inspect(
				deploymentId,
				entry.service,
				entry.phase,
				entry.owner,
			);
			return found &&
				found.deployment === deploymentId &&
				Number.isSafeInteger(found.version) &&
				found.version >= 0
				? found.version
				: null;
		} catch {
			return null;
		}
	}
	function resolve(entries: Entry[]) {
		const result = new Map<string, Effective>();
		for (const [service, defaults] of services) {
			const applicable = new Map<string, Entry>();
			for (const owner of defaults) {
				const initial: Entry = {
					level: "service",
					service,
					phase: "runtime",
					name: owner.slice(8),
					owner,
				};
				applicable.set(slot(initial), initial);
			}
			for (const entry of entries) {
				if (entry.level === "service" && entry.service !== service) continue;
				const current = { ...entry, service };
				const existing = applicable.get(slot(current));
				if (!existing || priority(existing.level) <= priority(current.level))
					applicable.set(slot(current), current);
			}
			for (const [id, entry] of applicable)
				result.set(id, { ...entry, version: metadata(entry) });
		}
		return result;
	}
	function reviewEdits(input: readonly SettingChange[] | "undo") {
		permit();
		const revision = head();
		const before = load(revision);
		if (input === "undo" && !revision) reject();
		const entries =
			input === "undo" ? load(revision - 1).entries : before.entries;
		const edited = new Set<string>();
		if (input !== "undo")
			for (const edit of input) {
				const { level, phase, name, service = "", owner } = edit;
				if (
					!checkLocator(name).ok ||
					(phase !== "runtime" && phase !== "build") ||
					!["project", "environment", "service"].includes(level) ||
					(level === "service" ? !services.has(service) : service !== "")
				)
					reject();
				const next = {
					level,
					phase,
					name,
					service,
					owner: owner === null ? "" : ownerRef(owner),
				};
				const id = key(next);
				if (edited.has(id)) reject();
				edited.add(id);
				if (owner === null) entries.delete(id);
				else entries.set(id, next);
			}
		const ordered = [...entries.keys()]
			.sort()
			.map((id) => entries.get(id) ?? reject());
		for (const entry of ordered)
			if (entry.level === "service" && !services.has(entry.service)) reject();
		const after = resolve(ordered);
		const slots = [
			...new Set([...before.effective.keys(), ...after.keys()]),
		].sort();
		const changes = slots.flatMap((id) => {
			const prior = before.effective.get(id);
			const next = after.get(id);
			if (
				prior &&
				next &&
				prior.version === next.version &&
				prior.owner === next.owner &&
				prior.level === next.level
			)
				return [];
			const { name, service, phase } = next ?? prior ?? reject();
			const reason = !next
				? "removed"
				: next.version === null
					? "missing"
					: !prior
						? "added"
						: prior.owner !== next.owner || prior.level !== next.level
							? "replaced"
							: "rotated";
			return [
				{
					name,
					service,
					phase,
					from: prior?.level ?? null,
					to: next?.level ?? null,
					reason,
				},
			];
		});
		const affected = [...new Set(changes.map((c) => c.service))]
			.sort()
			.map((service) => ({
				service,
				action: changes.some(
					(c) => c.service === service && c.phase === "build",
				)
					? "rebuild"
					: "restart",
			}));
		const effective = [...after.values()];
		const digest = digestOf(planHash, revision, ordered, effective);
		return {
			ordered,
			effective,
			result: {
				revision,
				digest,
				changes,
				affected,
				blocked: effective.some((e) => e.version === null),
			},
		};
	}
	function preview(input: readonly SettingChange[] | "undo") {
		try {
			return reviewEdits(input).result;
		} catch {
			return reject();
		}
	}
	function apply(input: readonly SettingChange[] | "undo", digest: string) {
		db.exec("BEGIN IMMEDIATE");
		try {
			const { ordered, effective, result } = reviewEdits(input);
			if (result.digest !== digest || result.blocked) reject();
			permit(result.digest);
			const next = result.revision + 1;
			db.prepare("INSERT INTO settings_history VALUES(?,?,?,?)").run(
				deploymentId,
				next,
				digest,
				planHash,
			);
			const write = db.prepare(
				"INSERT INTO settings_entries VALUES(?,?,?,?,?,?,?,?)",
			);
			for (const row of ordered)
				write.run(
					deploymentId,
					next,
					row.level,
					row.service,
					row.phase,
					row.name,
					row.owner,
					null,
				);
			for (const row of effective)
				write.run(
					deploymentId,
					next,
					row.level,
					row.service,
					row.phase,
					row.name,
					row.owner,
					row.version,
				);
			for (const change of result.affected)
				db.prepare("INSERT INTO settings_delivery VALUES(?,?,?,?)").run(
					deploymentId,
					next,
					change.service,
					change.action,
				);
			db.exec("COMMIT");
			return { ...result, revision: next };
		} catch {
			db.exec("ROLLBACK");
			return reject();
		}
	}
	function deliver(
		service: string,
		activate: (
			action: "rebuild" | "restart",
			revision: number,
			references: readonly {
				name: string;
				phase: Phase;
				owner: string;
				version: number;
			}[],
		) => true,
	) {
		db.exec("BEGIN IMMEDIATE");
		try {
			const revision = head();
			const approved = db
				.prepare(
					"SELECT approval,plan FROM settings_history WHERE deployment=? AND revision=?",
				)
				.get(deploymentId, revision);
			if (
				!isJsonString(approved?.approval) ||
				approved.plan !== planHash ||
				!services.has(service)
			)
				reject();
			permit(approved.approval);
			const rows = db
				.prepare(
					"SELECT action FROM settings_delivery WHERE deployment=? AND service=? AND revision<=?",
				)
				.all(deploymentId, service, revision);
			if (rows.length) {
				const action = rows.some((row) => row.action === "rebuild")
					? "rebuild"
					: "restart";
				const refs = [...load(revision).effective.values()]
					.filter((e) => e.service === service)
					.map((e) => {
						if (e.version === null || metadata(e) !== e.version) reject();
						return {
							name: e.name,
							phase: e.phase,
							owner: e.owner,
							version: e.version,
						};
					});
				if (activate(action, revision, refs) !== true) reject();
				db.prepare(
					"DELETE FROM settings_delivery WHERE deployment=? AND service=? AND revision<=?",
				).run(deploymentId, service, revision);
			}
			db.exec("COMMIT");
			return rows.length > 0;
		} catch {
			db.exec("ROLLBACK");
			return reject();
		}
	}
	return Object.freeze({ preview, apply, deliver });
}
