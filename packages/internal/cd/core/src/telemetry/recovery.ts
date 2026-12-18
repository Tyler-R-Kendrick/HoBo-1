import type { DurableEventStore, EventInput } from "@hobo/core";
import type { CdContext } from "../ports.js";
import {
	canonicalJson,
	isJsonObject,
	isNumber,
	isText,
	sha256Hex,
} from "../promotion/journal.js";
import { type ReleaseMonitorOptions, releaseResource } from "./observations.js";

type Binding = Readonly<{
	incident: string;
	binding: string;
	policy: string;
	owner: string;
	repository: string;
	pullRequest: number;
	limit: number;
	tolerance: number;
}>;
type Source = Readonly<{ atMs: number; evidence: string }> &
	(
		| { kind: "sample"; value: number; traffic: number }
		| { kind: "alert"; value: number }
		| { kind: "action"; decision: string; receipt: string; actor: string }
		| { kind: "verified"; receipt: string; window: string; actor: string }
	);
type Fact =
	| Source
	| { kind: "reopen" | "proposed"; atMs: number; evidence: string };
type Access = "read" | "record" | "reopen" | "propose";
type Ports = {
	store: Pick<DurableEventStore, "read" | "append">;
	authorize(ctx: CdContext, scope: string, access: Access): boolean;
	resolve(
		evidence: string,
		scope: string,
		ctx: CdContext,
	): (Source & { scope: string; tenant: string }) | undefined;
	destination(
		ctx: CdContext,
		scope: string,
	):
		| {
				tenant: string;
				repository: string;
				private: boolean;
				canPublish: boolean;
		  }
		| undefined;
};
const period = 60000;
const width = 5;
function digest<T>(value: T): value is T & string {
	return isText(value) && /^[0-9a-f]{64}$/.test(value);
}
function hash<T>(value: T) {
	return sha256Hex(canonicalJson(value));
}
function valid<T>(value: T): value is T & number {
	return isNumber(value) && Number.isFinite(value) && value >= 0;
}
function decode(row: EventInput): Fact {
	const data = row.data;
	if (!isJsonObject(data)) throw new RangeError("Invalid recovery event");
	const {
		kind,
		atMs,
		evidence,
		value,
		traffic,
		decision,
		receipt,
		window,
		actor,
	} = data;
	if (!valid(atMs) || !Number.isSafeInteger(atMs) || !digest(evidence))
		throw new RangeError("Invalid recovery evidence");
	if (
		kind === "sample" &&
		valid(value) &&
		valid(traffic) &&
		traffic > 0 &&
		atMs % period === 0
	)
		return { kind, atMs, evidence, value, traffic };
	if (kind === "alert" && valid(value)) return { kind, atMs, evidence, value };
	if (kind === "action" && digest(decision) && digest(receipt) && digest(actor))
		return { kind, atMs, evidence, decision, receipt, actor };
	if (kind === "verified" && digest(receipt) && digest(window) && digest(actor))
		return { kind, atMs, evidence, receipt, window, actor };
	if (kind === "reopen" || kind === "proposed") return { kind, atMs, evidence };
	throw new RangeError("Unsupported recovery event");
}
type Sample = Extract<Source, { kind: "sample" }>;
function mean(rows: Sample[]) {
	return rows.reduce((sum, row) => sum + row.value / rows.length, 0);
}
function project(
	facts: readonly Fact[],
	now: number,
	minimum: boolean,
	limit: number,
	tolerance: number,
) {
	const before: Sample[] = [];
	const after: Sample[] = [];
	let detectedAt: number | null = null;
	let recoveredAt: number | null = null;
	let reopenedAt: number | null = null;
	let latest: number | null = null;
	let reference: number | null = null;
	let peak: number | null = null;
	let verified = false;
	let recurrences = 0;
	let alerts = 0;
	const history: { kind: Fact["kind"]; atMs: number; evidence: string }[] = [];
	let barrier = 0;
	let proposed = false;
	let receipt: string | undefined;
	let window: string | undefined;
	const actions: Extract<Source, { kind: "action" }>[] = [];
	const healthy = (value: number) =>
		minimum ? value >= limit : value <= limit;
	function reset() {
		after.length = 0;
		recoveredAt = null;
		window = undefined;
		verified = false;
	}
	for (const fact of facts) {
		const { kind, atMs } = fact;
		if (kind !== "sample")
			history.push({ kind, atMs, evidence: fact.evidence });
		if (kind === "alert" || kind === "action" || kind === "reopen")
			barrier = atMs;
		if (kind === "proposed") {
			if (proposed || detectedAt === null)
				throw new RangeError("Unexpected follow-up");
			proposed = true;
			continue;
		}
		if (kind === "alert") {
			if (detectedAt === null) {
				detectedAt = atMs;
				if (
					before.length === width &&
					latest !== null &&
					atMs > latest &&
					atMs - latest <= period &&
					before.every((s) => healthy(s.value))
				)
					reference = mean(before);
			} else if (recoveredAt !== null) recurrences++;
			peak =
				peak === null
					? fact.value
					: minimum
						? Math.min(peak, fact.value)
						: Math.max(peak, fact.value);
			alerts++;
			reset();
			continue;
		}
		if (kind === "sample") {
			if (latest !== null && atMs <= latest)
				throw new RangeError("Repeated recovery interval");
			const gap = latest !== null && atMs - latest !== period;
			latest = atMs;
			if (detectedAt === null) {
				if (gap) before.length = 0;
				before.push(fact);
				if (before.length > width) before.shift();
				continue;
			}
			if (atMs <= barrier) continue;
			const better =
				reference !== null &&
				(minimum
					? fact.value >= reference - tolerance
					: fact.value <= reference + tolerance);
			if (!healthy(fact.value) || !better) {
				if (recoveredAt !== null) recurrences++;
				reset();
				continue;
			}
			if (gap) reset();
			after.push(fact);
			if (after.length > width) after.shift();
			if (after.length === width && recoveredAt === null) {
				recoveredAt = atMs;
				window = hash(after);
			}
			continue;
		}
		if (detectedAt === null) throw new RangeError("Missing incident");
		if (kind === "reopen") {
			reopenedAt = atMs;
			reset();
		}
		if (kind === "action") {
			actions.push(fact);
			receipt = fact.receipt;
			reset();
		}
		if (kind === "verified") {
			if (
				receipt !== fact.receipt ||
				actions.at(-1)?.actor === fact.actor ||
				window !== fact.window ||
				latest === null ||
				atMs - latest > period
			)
				throw new RangeError("Unverified recovery");
			verified = true;
		}
	}
	const fresh = latest !== null && now - latest <= period;
	const residual =
		reference === null
			? "baseline-missing"
			: !fresh
				? "stale-source"
				: recoveredAt === null
					? "window-incomplete"
					: !verified
						? "verification-pending"
						: "none";
	const current = after.length === width ? mean(after) : null;
	return {
		detectedAt,
		history,
		recoveredAt,
		reopenedAt,
		latest,
		fresh,
		baseline: reference,
		current,
		alerts,
		recurrences,
		actions,
		window,
		improvement:
			current !== null && peak !== null && receipt !== undefined
				? minimum
					? current - peak
					: peak - current
				: null,
		residual,
		proposed,
		recommendClosure: residual === "none" && proposed,
	};
}

export function createIncidentRecovery(
	options: ReleaseMonitorOptions,
	binding: Binding,
	ports: Ports,
) {
	const resource = releaseResource(options, "candidate");
	const baseline = releaseResource(options, "baseline");
	const { tenant, metric } = options;
	const candidate = options.deployment?.candidate;
	const {
		incident,
		binding: route,
		policy,
		owner,
		repository,
		pullRequest,
		limit,
		tolerance,
	} = binding;
	if (
		!resource ||
		!baseline ||
		!candidate ||
		![incident, route, policy, owner, repository].every(digest) ||
		!Number.isSafeInteger(pullRequest) ||
		pullRequest < 1 ||
		!valid(limit) ||
		!valid(tolerance)
	)
		throw new RangeError("Invalid incident binding");
	const minimal =
		metric === "health" ||
		metric === "routing" ||
		metric === "business" ||
		metric === "dependency" ||
		metric === "deployment";
	const key = hash(["incident-followup-v1", tenant, route, incident]);
	const stream = `cd.recovery/${key}`;
	const scope = hash([
		key,
		resource,
		baseline,
		metric,
		policy,
		owner,
		repository,
		pullRequest,
		limit,
		tolerance,
	]);
	const links = Object.freeze({
		revision: candidate.commit,
		release: hash(candidate.revision),
		artifact: candidate.digest,
		run: hash(candidate.ciRun),
		pullRequest,
		policy,
		owner,
	});
	function check(ctx: CdContext, access: Access) {
		if (
			ctx.tenant !== tenant ||
			ctx.signal?.aborted ||
			ports.authorize(ctx, scope, access) !== true
		)
			throw new RangeError("Incident access denied");
		if (
			access === "reopen" &&
			(ctx.principal.kind !== "user" || ctx.principal.delegatedBy !== undefined)
		)
			throw new RangeError("Human reopen required");
		if (access === "propose") {
			const destination = ports.destination(ctx, scope);
			if (
				!destination ||
				destination.tenant !== tenant ||
				destination.repository !== repository ||
				destination.private !== true ||
				destination.canPublish !== true
			)
				throw new RangeError("Follow-up denied");
		}
	}
	async function load(ctx: CdContext, access: Access) {
		check(ctx, access);
		const facts: Fact[] = [];
		const seen = new Set<string>();
		for await (const row of ports.store.read(stream)) {
			if (
				row.tenant !== tenant ||
				row.streamId !== stream ||
				row.seq !== facts.length + 1 ||
				row.type !== "cd.RecoveryRecorded" ||
				row.v !== 1 ||
				row.meta?.scope !== scope
			)
				throw new RangeError("Recovery stream denied");
			const fact = decode(row);
			if (
				row.meta.idempotencyKey !== fact.evidence ||
				(fact.kind === "proposed" && fact.evidence !== draft().intentDigest) ||
				fact.atMs < (facts.at(-1)?.atMs ?? 0) ||
				seen.has(fact.evidence) ||
				(fact.kind === "reopen" &&
					(row.actor.kind !== "user" || row.actor.delegatedBy !== undefined))
			)
				throw new RangeError("Invalid incident history");
			facts.push(fact);
			seen.add(fact.evidence);
		}
		check(ctx, access);
		const now = ctx.now();
		const last = facts.at(-1)?.atMs ?? 0;
		if (!Number.isSafeInteger(now) || now < last)
			throw new RangeError("Invalid recovery clock");
		const report = project(facts, now, minimal, limit, tolerance);
		async function append(fact: Fact) {
			if (
				fact.atMs < last ||
				fact.atMs > now ||
				now - fact.atMs > 30000 ||
				seen.has(fact.evidence)
			)
				throw new RangeError("Stale recovery evidence");
			project([...facts, fact], now, minimal, limit, tolerance);
			check(ctx, access);
			const result = await ports.store.append(
				stream,
				[
					{
						type: "cd.RecoveryRecorded",
						v: 1,
						data: fact,
						meta: { scope, idempotencyKey: fact.evidence },
					},
				],
				{ expectedSeq: facts.length, tenant, actor: ctx.principal },
			);
			if (
				result.appended.length !== 1 ||
				result.deduped.length ||
				result.appended[0]?.seq !== facts.length + 1
			)
				throw new RangeError("Recovery write uncertain");
		}
		return { report, now, seen, append, sequence: facts.length };
	}
	function draft() {
		const marker = `<!-- hobo:incident:${key} -->`;
		const title = `[HoBo CD] Verify release recovery ${key.slice(0, 12)}`;
		const body = [
			`Replay incident ${key} with policy ${policy}.`,
			"Compare five consecutive one-minute samples against the five healthy intervals before detection.",
			"Require positive traffic and each value " +
				(minimal ? "at least " : "at most ") +
				limit +
				" with adverse drift from the baseline mean no greater than " +
				tolerance +
				".",
			"Verify the fix independently. Reopen if the regression recurs.",
			marker,
		].join("\n\n");
		return Object.freeze({
			action: "ci.issue",
			target: `github/incident/${key}`,
			marker,
			title,
			body,
			owner,
			repository,
			intentDigest: hash([scope, title, body]),
		});
	}
	return {
		scope,
		async record(reference: string, ctx: CdContext) {
			const { seen, append } = await load(ctx, "record");
			if (!digest(reference))
				throw new RangeError("Invalid incident reference");
			if (seen.has(reference)) return "duplicate";
			const resolved = ports.resolve(reference, scope, ctx);
			if (
				!resolved ||
				resolved.scope !== scope ||
				resolved.tenant !== tenant ||
				resolved.evidence !== reference
			)
				throw new RangeError("Incident evidence denied");
			const fact = decode({ type: "cd.RecoveryRecorded", data: resolved });
			if (fact.kind === "reopen" || fact.kind === "proposed")
				throw new RangeError("Invalid source");
			await append(fact);
			return "recorded";
		},
		async reopen(ctx: CdContext) {
			const { now, sequence, append } = await load(ctx, "reopen");
			await append({
				kind: "reopen",
				evidence: hash([scope, "reopen", sequence]),
				atMs: now,
			});
		},
		async postmortem(ctx: CdContext) {
			const { report } = await load(ctx, "read");
			return { ...report, links, key };
		},
		async propose(ctx: CdContext) {
			const { report, now, append } = await load(ctx, "propose");
			if (report.detectedAt === null) throw new RangeError("Missing incident");
			const issue = draft();
			if (!report.proposed) {
				try {
					await append({
						kind: "proposed",
						atMs: now,
						evidence: issue.intentDigest,
					});
				} catch (error) {
					const concurrent = await load(ctx, "propose");
					if (
						!concurrent.report.proposed ||
						!concurrent.seen.has(issue.intentDigest)
					)
						throw error;
					return { status: "existing", issue } as const;
				}
			}
			check(ctx, "propose");
			return {
				status: report.proposed ? "existing" : "proposed",
				issue,
			} as const;
		},
	};
}
