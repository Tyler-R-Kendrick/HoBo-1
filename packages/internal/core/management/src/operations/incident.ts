import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { DeploymentViewRow, TopologyViewRow } from "@hobo/control-plane";
import type { NotificationPort } from "@hobo/core";
import { isJsonBoolean } from "@hobo/core/json";
import {
	checkOperationName,
	parseOperationName,
} from "../_generated/cue/management/parse.js";

export type Project = Readonly<{
	tenant: string;
	environment: string;
	project: string;
}>;
type Grant = (scope: Project) => boolean;
type Release = {
	revision: string;
	deployment: DeploymentViewRow;
	topology: TopologyViewRow;
	services: readonly Readonly<{
		node: string;
		imageDigest?: string;
		owner: string;
		routes: readonly string[];
		storage: readonly string[];
	}>[];
};
type Probe = {
	node: string;
	revision: string;
	verified: boolean;
	healthy: boolean;
};
type Notice = {
	advisory: string;
	affected: readonly string[];
	fixed: readonly string[];
	verified: boolean;
};
type Fact = Project & { seq: number; at: number } & (
		| { kind: "release"; release: Release }
		| { kind: "probe"; probe: Probe }
		| { kind: "notice"; notice: Notice }
		| { kind: "yard"; readable: boolean }
	);
function same(a: Project, b: Project) {
	return (
		a.tenant === b.tenant &&
		a.environment === b.environment &&
		a.project === b.project
	);
}
function label(
	value: string,
	kind: "alias" | "revision" | "resource" = "alias",
) {
	if (!checkOperationName(value).ok) throw new Error("Invalid public label");
	if (
		kind === "revision" &&
		/^v?(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$/u.test(
			value,
		)
	)
		return value;
	const local =
		kind === "resource" && value.startsWith("resource:")
			? value.slice(9)
			: value;
	if (
		!checkOperationName(local).ok ||
		local.includes(".") ||
		local.includes(":")
	)
		throw new Error("Use a public alias instead of an address");
	return value;
}
function fresh(at: number, now: number, limit: number) {
	return (
		Number.isSafeInteger(at) &&
		Number.isSafeInteger(now) &&
		at >= 0 &&
		at <= now &&
		now - at <= limit
	);
}
function matchesDigest(digest: string | undefined) {
	return digest !== undefined && /^sha256:[a-f0-9]{64}$/u.test(digest);
}
function dedup(
	values: readonly string[],
	kind: "resource" | "alias" = "alias",
) {
	return [...new Set(values.map((value) => label(value, kind)))].sort();
}
function positive(number: number) {
	if (!Number.isSafeInteger(number) || number < 1)
		throw new Error("Invalid sequence");
	return number;
}
function scoped(scope: Project, grant: Grant) {
	const boundary = Object.freeze({
		tenant: parseOperationName(scope.tenant),
		environment: label(scope.environment),
		project: label(scope.project),
	});
	if (grant(boundary) !== true) throw new Error("Project access denied");
	return boundary;
}

export function projectOperations(
	scope: Project,
	grant: Grant,
	history: Iterable<Fact>,
	now: number,
	through = Number.MAX_SAFE_INTEGER,
) {
	const boundary = scoped(scope, grant);
	const facts = new Map<number, Fact>();
	positive(through);
	let observations = 0;
	for (const fact of history) {
		if (++observations > 100000)
			throw new Error("Project history exceeds the observation limit");
		if (!same(boundary, fact) || fact.seq > through) continue;
		const duplicate = facts.get(positive(fact.seq));
		if (duplicate && !isDeepStrictEqual(duplicate, fact))
			throw new Error("Conflicting project sequence");
		facts.set(fact.seq, fact);
	}
	const rows = [...facts.values()].sort((a, b) => a.seq - b.seq);
	let release: Release | undefined;
	let releasedAt = 0;
	const revisionIds = new Set<string>();
	let readable = true;
	const probes = new Map<string, Probe & { at: number }>();
	const feed = new Map<
		string,
		{ at: number; verified: boolean; affected: Set<string>; fixed: Set<string> }
	>();
	let remainingChecks = 100000;
	let remainingDigests = 100000;
	const revisions: { revision: string; seq: number; at: number }[] = [];
	const audit = new Map<
		string,
		{ revision: string; advisory: string; node: string; at: number }
	>();
	function track(advisory: string, instant: number) {
		const notice = feed.get(advisory);
		if (!release || !notice) return;
		remainingChecks -= release.services.length;
		if (remainingChecks < 0)
			throw new Error("Project advisory comparison limit exceeded");
		if (!notice.verified) return;
		for (const service of release.services) {
			if (
				!service.imageDigest ||
				!matchesDigest(service.imageDigest) ||
				!notice.affected.has(service.imageDigest)
			)
				continue;
			const key = JSON.stringify([release.revision, service.node, advisory]);
			if (!audit.has(key))
				audit.set(key, {
					revision: label(release.revision, "revision"),
					advisory,
					node: label(service.node, "resource"),
					at: instant,
				});
		}
	}
	for (const event of rows) {
		if (event.kind === "yard") {
			readable = event.readable === true;
			continue;
		}
		if (event.kind === "release") {
			release = event.release;
			if (revisionIds.has(release.revision))
				throw new Error("Ambiguous revision history");
			revisionIds.add(release.revision);
			releasedAt = event.at;
			if (
				release.deployment.deploymentId !== release.topology.deploymentId ||
				release.deployment.bindleHash !== release.topology.bindleHash
			)
				throw new Error("Projection mismatch");
			revisions.push({
				revision: label(release.revision, "revision"),
				seq: event.seq,
				at: event.at,
			});
			probes.clear();
			if (release.services.length > 0)
				for (const advisory of feed.keys()) track(advisory, event.at);
		} else if (event.kind === "probe") {
			const { probe } = event;
			if (
				probe.revision !== release?.revision ||
				!fresh(releasedAt, event.at, Number.MAX_SAFE_INTEGER)
			)
				continue;
			const previous = probes.get(probe.node);
			if (previous && previous.at > event.at) continue;
			const conflict =
				previous?.at === event.at &&
				(!previous.verified || previous.healthy !== probe.healthy);
			probes.set(probe.node, {
				...probe,
				verified:
					probe.verified === true && !conflict && isJsonBoolean(probe.healthy),
				at: event.at,
			});
		} else {
			const key = label(event.notice.advisory);
			remainingDigests -=
				event.notice.affected.length + event.notice.fixed.length;
			if (remainingDigests < 0)
				throw new Error("Project advisory digest limit exceeded");
			const previous = feed.get(key);
			if (
				previous?.verified &&
				(event.notice.verified !== true || event.at < previous.at)
			)
				continue;
			const affected = new Set(event.notice.affected);
			const fixed = new Set(event.notice.fixed);
			if (previous?.at === event.at && previous.verified) {
				if (
					previous.affected.size === affected.size &&
					previous.fixed.size === fixed.size &&
					event.notice.affected.every((d) => previous.affected.has(d)) &&
					event.notice.fixed.every((d) => previous.fixed.has(d))
				)
					continue;
				for (const digest of affected) previous.affected.add(digest);
				previous.fixed.clear();
			} else
				feed.set(key, {
					at: event.at,
					verified: event.notice.verified === true,
					affected,
					fixed,
				});
			track(key, event.at);
		}
	}
	const seq = rows.at(-1)?.seq ?? 0;
	const gap =
		rows.some((r, i) => r.seq !== i + 1) ||
		(through !== Number.MAX_SAFE_INTEGER && seq !== through);
	const partial = !release || !readable || gap;
	const active = release;
	const inventory = active?.services ?? [];
	const known = new Set(inventory.map((entry) => entry.node));
	if (known.size !== inventory.length) throw new Error("Duplicate workload");
	const topology = active?.topology;
	const services = inventory.map((item) => {
		const id = label(item.node, "resource");
		const dependencies = dedup(
			(topology?.edges ?? [])
				.filter(
					(link) =>
						link.kind === "binding" && link.from === id && known.has(link.to),
				)
				.map((link) => link.to),
			"resource",
		);
		const probe = probes.get(id);
		const verified =
			!partial &&
			active?.deployment.status === "deployed" &&
			topology?.nodes.some((n) => {
				if (n.id !== id || n.kind !== "resource") return false;
				const state = active.deployment.resources[n.label];
				if (state !== undefined && state !== "provisioned") return false;
				return (
					n.lifecycle === "provisioned" ||
					(n.lifecycle === undefined && !id.startsWith("resource:"))
				);
			}) &&
			probe?.verified &&
			fresh(probe.at, now, 60_000);
		const health = !verified
			? "unknown"
			: probe?.healthy
				? "healthy"
				: "failed";
		const notices = [...feed]
			.map(([advisory, notice]) => {
				const digest = item.imageDigest;
				const status =
					!notice.verified || !matchesDigest(digest) || !digest
						? "unknown"
						: !fresh(notice.at, now, 86_400_000)
							? "stale"
							: notice.affected.has(digest)
								? "affected"
								: notice.fixed.has(digest) && health === "healthy"
									? "fixed"
									: "unknown";
				return {
					advisory,
					status,
					observed: notice.at,
					action:
						status === "affected"
							? "Review and approve a patched revision."
							: status === "fixed"
								? "Keep the verified receipt."
								: "Refresh the signed advisory and verify this image.",
				};
			})
			.sort((a, b) => a.advisory.localeCompare(b.advisory));
		return {
			id,
			owner: label(item.owner),
			health,
			observed: probe?.at ?? null,
			dependencies,
			storage: dedup(item.storage),
			routes: dedup(item.routes),
			notices,
		};
	});
	const failed = new Set(
		services.filter((s) => s.health === "failed").map((s) => s.id),
	);
	for (let i = 0; i < services.length; i++) {
		const count = failed.size;
		for (const s of services)
			if (s.dependencies.some((id) => failed.has(id))) failed.add(s.id);
		if (count === failed.size) break;
	}
	if (grant(boundary) !== true) throw new Error("Project access denied");
	return {
		project: boundary.project,
		environment: boundary.environment,
		seq,
		partial,
		revision: active?.revision ?? null,
		releaseState: active?.deployment.status ?? "unknown",
		revisions,
		audit: [...audit.values()],
		services: services
			.map((service) => ({
				...service,
				affected: failed.has(service.id),
				action:
					service.health === "failed"
						? "Inspect the failed probe and revision logs."
						: failed.has(service.id)
							? "Check the failed dependency before routing traffic."
							: service.health === "unknown"
								? "Obtain a fresh verified probe."
								: "Watch for new deployment events.",
			}))
			.sort((a, b) => a.id.localeCompare(b.id)),
	};
}

export type OperationalFact = Fact;
export type OperationsView = ReturnType<typeof projectOperations>;

type Signal = Project &
	Readonly<{
		ordinal: number;
		at: number;
		request: string;
		revision: string;
		service: string;
		status: number;
		durationMs: number;
	}>;
function publicSignal(row: Signal) {
	const code = row.status;
	if (
		!Number.isInteger(code) ||
		code < 100 ||
		code > 599 ||
		!Number.isFinite(row.durationMs) ||
		row.durationMs < 0
	)
		throw new Error("Invalid request metrics");
	return {
		ordinal: positive(row.ordinal),
		at: positive(row.at),
		request: createHash("sha256")
			.update(row.request)
			.digest("hex")
			.slice(0, 24),
		revision: label(row.revision, "revision"),
		service: label(row.service, "resource"),
		status: code,
		durationMs: Math.min(row.durationMs, 86_400_000),
	};
}
export class IncidentStream {
	private readonly events: ReturnType<typeof publicSignal>[] = [];
	private head = 0;
	private readonly deliveries = new Map<
		string,
		"pending" | "failed" | "accepted" | "unknown"
	>();
	private readonly boundary: Project;
	constructor(
		scope: Project,
		private readonly notify: NotificationPort,
		private readonly capacity = 512,
	) {
		if (positive(capacity) > 4096) throw new Error("Window too large");
		this.boundary = {
			tenant: parseOperationName(scope.tenant),
			environment: label(scope.environment),
			project: label(scope.project),
		};
	}
	async append(input: Signal) {
		if (!same(input, this.boundary)) throw new Error("Wrong stream");
		const event = publicSignal(input);
		if (event.ordinal <= this.head) return false;
		this.events.push(event);
		this.head = event.ordinal;
		if (this.events.length > this.capacity) this.events.shift();
		if (event.status >= 500) {
			const failed = this.events
				.slice(-20)
				.filter(
					(row) =>
						row.revision === event.revision &&
						row.service === event.service &&
						row.status >= 500 &&
						fresh(row.at, event.at, 60_000),
				);
			if (failed.length >= 3) {
				const key = JSON.stringify([
					event.revision,
					event.service,
					Math.floor(event.at / 60_000),
				]);
				if (!this.deliveries.has(key)) {
					this.deliveries.set(key, "pending");
					if (this.deliveries.size > this.capacity) {
						const first = this.deliveries.keys().next();
						if (!first.done) this.deliveries.delete(first.value);
					}
					const attemptId = createHash("sha256")
						.update(JSON.stringify([this.boundary, key]))
						.digest("hex");
					try {
						const result = await this.notify.send({
							attemptId,
							subject: "HoBo request failures",
							body: `Inspect the affected revision and verify dependency health before rollback. /projects/${encodeURIComponent(this.boundary.project)}/revisions/${encodeURIComponent(event.revision)}`,
						});
						if (this.deliveries.has(key))
							this.deliveries.set(
								key,
								result.status === "rejected"
									? "failed"
									: result.attemptId === attemptId
										? result.status
										: "unknown",
							);
					} catch {
						if (this.deliveries.has(key)) this.deliveries.set(key, "unknown");
					}
				}
			}
		}
		return true;
	}
	read(grant: Grant, after: number, revision: string, service?: string) {
		scoped(this.boundary, grant);
		if (after !== 0) positive(after);
		const rows = this.events.filter((row) => row.ordinal > after);
		const gaps: { from: number; to: number }[] = [];
		let expected = after + 1;
		for (const row of rows) {
			if (row.ordinal !== expected)
				gaps.push({ from: expected, to: row.ordinal - 1 });
			expected = row.ordinal + 1;
		}
		const matching = this.events.filter(
			(row) =>
				row.revision === revision && (!service || row.service === service),
		);
		const events = matching
			.filter((r) => r.ordinal > after)
			.map((r) => ({ ...r }));
		const alerts = [
			...new Map(
				matching.map((row) => {
					const key = JSON.stringify([
						row.revision,
						row.service,
						Math.floor(row.at / 60_000),
					]);
					return [
						key,
						{ service: row.service, status: this.deliveries.get(key) },
					] as const;
				}),
			).values(),
		].filter((row) => row.status);
		return {
			events,
			cursor: this.head,
			restarted: after > this.head,
			gaps,
			alerts,
			total: events.length,
			failures: events.filter((r) => r.status >= 500).length,
		};
	}
}
