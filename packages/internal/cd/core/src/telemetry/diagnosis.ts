import { createHash } from "node:crypto";
import { isText } from "../authz/json.js";
import type { CdContext } from "../ports.js";
import { type ReleaseMonitorOptions, releaseResource } from "./observations.js";

const sources = {
	release: ["deployed"],
	traffic: ["errors", "healthy"],
	dependency: ["slow", "healthy"],
	provider: ["saturated", "healthy"],
	probe: ["expired", "healthy"],
	log: ["auth-denied", "healthy"],
	trace: ["database-wait", "auth-denied", "healthy"],
	disk: ["full", "healthy"],
	credential: ["outdated", "healthy"],
	certificate: ["expired", "healthy"],
	application: ["errors", "healthy"],
} as const;
type Source = keyof typeof sources;
type Signal = {
	[K in Source]: { source: K; condition: (typeof sources)[K][number] };
}[Source];
type Observation = Signal & { atMs: number; evidence: string };
type Binding = { incident: string; owner: string; subject: string };
type Context = Pick<CdContext, "tenant" | "now" | "signal"> & {
	subject: string;
};
type Rule = { cause: string; pair: readonly [Source, Source]; inspect: string };
const rules: readonly Rule[] = [
	{
		cause: "dependency-latency",
		pair: ["dependency", "trace"],
		inspect: "compare-database-spans",
	},
	{
		cause: "provider-pressure",
		pair: ["provider", "traffic"],
		inspect: "inspect-provider-quotas",
	},
	{
		cause: "certificate-expiry",
		pair: ["certificate", "probe"],
		inspect: "verify-served-certificate",
	},
	{
		cause: "stale-credential",
		pair: ["credential", "log"],
		inspect: "compare-credential-versions",
	},
	{
		cause: "storage-pressure",
		pair: ["disk", "application"],
		inspect: "inspect-storage-growth",
	},
];
const windowMs = 300000;
function symptom(cause: string, row: Observation) {
	if (row.source === "traffic" && row.condition === "errors") return true;
	return (
		row.source === "application" &&
		row.condition === "errors" &&
		cause === "dependency-latency"
	);
}

function corroborates(rule: Rule, row: Observation) {
	if (row.source === "trace" && row.condition === "auth-denied")
		return rule.cause === "stale-credential";
	return rule.pair.includes(row.source);
}

export function createIncidentDiagnosis(
	options: ReleaseMonitorOptions,
	binding: Binding,
	resolve: (
		digest: string,
		scope: string,
		subject: string,
	) => Observation | undefined,
) {
	const { incident, owner, subject } = binding;
	const resource = releaseResource(options, "candidate");
	if (
		!resource ||
		!options.deployment ||
		![incident, owner, subject].every(
			(s) => isText(s) && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(s),
		)
	)
		throw new RangeError("invalid incident scope");
	const { tenant, service, environment } = options;
	const scope = createHash("sha256")
		.update(JSON.stringify([resource, incident]))
		.digest("hex");
	function diagnose(references: readonly string[], ctx: Context) {
		if (ctx.tenant !== tenant || ctx.subject !== subject || ctx.signal?.aborted)
			return { status: "denied" } as const;
		const now = ctx.now();
		if (
			!Number.isSafeInteger(now) ||
			now < 0 ||
			!Number.isSafeInteger(now + 60000) ||
			references.length > 64
		)
			return { status: "invalid" } as const;
		const timeline: Observation[] = [];
		let gap = false;
		for (const evidence of new Set(references)) {
			if (!isText(evidence) || !/^[a-f0-9]{64}$/.test(evidence))
				return { status: "invalid" } as const;
			let row: Observation | undefined;
			try {
				row = resolve(evidence, scope, subject);
			} catch {
				gap = true;
				continue;
			}
			if (!row || row.evidence !== evidence || ctx.signal?.aborted)
				return { status: "denied" } as const;
			const { source, condition, atMs } = row;
			if (
				!isText(source) ||
				!Object.hasOwn(sources, source) ||
				!(sources[source] as readonly string[]).includes(condition) ||
				!Number.isSafeInteger(atMs) ||
				atMs < 0 ||
				atMs > now ||
				now - atMs > windowMs
			) {
				gap = true;
				continue;
			}
			timeline.push({ source, condition, atMs, evidence } as Observation);
		}
		timeline.sort(
			(a, b) => a.atMs - b.atMs || a.evidence.localeCompare(b.evidence),
		);
		if (ctx.signal?.aborted) return { status: "denied" } as const;
		const latest = (source: Source) =>
			[...timeline].reverse().find((r) => r.source === source);
		const release = latest("release");
		const healthy = timeline.filter((r) => r.condition === "healthy");
		const failures = timeline.filter(
			(r) => r.source !== "release" && r.condition !== "healthy",
		);
		const candidates = rules
			.flatMap((rule) => {
				const support = failures.filter((row) => corroborates(rule, row));
				if (!support.length) return [];
				const counter = healthy.filter(
					(row) =>
						rule.pair.includes(row.source) ||
						support.some((r) => r.source === row.source),
				);
				const strength = new Set(
					support.map((row) =>
						row.condition === "auth-denied" ? "auth-denied" : row.source,
					),
				).size;
				return [
					{
						...rule,
						pair:
							rule.cause === "stale-credential" &&
							support.some((r) => r.source === "trace") &&
							!support.some((r) => r.source === "log")
								? ["credential", "trace"]
								: [...rule.pair],
						strength,
						support: support.map((r) => r.evidence),
						counter: counter.map((r) => r.evidence),
					},
				];
			})
			.sort(
				(a, b) =>
					b.strength - a.strength || a.counter.length - b.counter.length,
			);
		const best = candidates[0];
		const report = {
			incident,
			owner,
			service,
			environment,
			scope,
			timeline,
			candidates,
			causality: "unconfirmed",
		} as const;
		if (
			gap ||
			!release ||
			!best ||
			best.strength < 2 ||
			best.counter.length ||
			candidates.some(
				(candidate) => candidate !== best && candidate.strength >= 2,
			) ||
			failures.some(
				(row) =>
					row.atMs < release.atMs ||
					now - row.atMs > 30000 ||
					(!best.support.includes(row.evidence) && !symptom(best.cause, row)),
			) ||
			now - (timeline.at(-1)?.atMs ?? 0) > 30000
		)
			return {
				...report,
				status: "escalate",
				reason:
					gap || !release || !best || best.strength < 2
						? "insufficient-evidence"
						: "conflicting-or-stale",
				next: "page-owner",
			} as const;
		return {
			...report,
			status: "investigate",
			next: best.inspect,
			prerequisites: best.support,
			expected: "confirm-or-exclude",
			blastRadius: "read-only",
			verifyByMs: now + 60000,
			abortOn: "first-denial-or-missing-sample",
			fallback: "page-owner",
		} as const;
	}
	return { scope, diagnose };
}
