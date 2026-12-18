import { clone, equals } from "@bufbuild/protobuf";
import {
	type CdContext,
	type CdFactories,
	Cohort,
	HealthQueryRecordSchema,
	type HealthSource,
} from "@hobo/cd-core";
import { refuse } from "@hobo/cd-core/verification/adapter";
import { guardTransport, type TransportGuardPolicy } from "@hobo/core";

type Request = Parameters<HealthSource["query"]>[0];
type Factory = CdFactories["createHealthSources"];

export function registerHealthSources(
	createSources: Factory,
	deps: Parameters<Factory>[0],
	policy: {
		tenant: string;
		campId: Request["campId"];
		queries: readonly Request["query"][];
		egress: Pick<TransportGuardPolicy, "allowedHosts" | "allowedPathPrefixes">;
		current: (context: CdContext) => boolean;
		now: () => number;
	},
): readonly HealthSource[] {
	const { tenant, campId, current, now } = policy;
	if (
		!tenant.trim() ||
		!campId ||
		!policy.queries.length ||
		policy.queries.length > 64
	)
		throw new RangeError("Invalid health enrollment");
	const queries = new Map<string, Request["query"]>();
	for (const query of policy.queries) {
		if (!query.name || queries.has(query.name))
			throw new RangeError("Ambiguous health registration");
		queries.set(query.name, clone(HealthQueryRecordSchema, query));
	}
	const http = guardTransport(deps.http, {
		allowedHosts: [...policy.egress.allowedHosts],
		allowedPathPrefixes: [...policy.egress.allowedPathPrefixes],
		maxResponseBytes: 4194304,
		maxTimeoutMs: 10000,
	});
	const reads: number[] = [];
	let previous = 0;
	function admit(toMs: number) {
		const time = now();
		if (
			!Number.isSafeInteger(time) ||
			time < previous ||
			toMs > time ||
			time - toMs > 60000
		)
			return false;
		previous = time;
		while ((reads[0] ?? Number.POSITIVE_INFINITY) <= time - 60000)
			reads.shift();
		if (reads.length >= 120) return false;
		reads.push(time);
		return true;
	}
	const denied = () =>
		refuse(
			"health-source-unconfigured",
			"No active monitoring registration",
			"monitoring",
		);
	const unavailable = () =>
		refuse(
			"verification-source-unavailable",
			"Monitoring evidence unavailable",
			"monitoring",
		);
	return createSources({ ...deps, http })
		.filter((source) =>
			Array.from(queries.values()).some(
				(q) => (q.sourceRef || q.source) === source.kind,
			),
		)
		.map(({ kind }) => ({
			kind,
			async query(input: Request, ctx: CdContext) {
				try {
					const { fromMs, toMs, cohort } = input;
					const pinned = queries.get(input.query.name);
					const valid = () => ctx.tenant === tenant && current(ctx) === true;
					if (
						!pinned ||
						!valid() ||
						input.campId !== campId ||
						(pinned.sourceRef || pinned.source) !== kind ||
						!equals(HealthQueryRecordSchema, pinned, input.query) ||
						![Cohort.BASELINE, Cohort.CANARY, Cohort.ALL].includes(cohort) ||
						!Number.isSafeInteger(fromMs) ||
						!Number.isSafeInteger(toMs) ||
						fromMs < 0 ||
						toMs <= fromMs ||
						toMs - fromMs > 3600000 ||
						input.signal.aborted ||
						ctx.signal?.aborted
					)
						return denied();
					if (!admit(toMs)) return unavailable();
					const signal = AbortSignal.any([
						input.signal,
						AbortSignal.timeout(10000),
						...(ctx.signal ? [ctx.signal] : []),
					]);
					const sources = createSources({
						...deps,
						http: (request) => {
							signal.throwIfAborted();
							if (!valid()) throw new Error("Monitoring access revoked");
							return http(request);
						},
					});
					const source = sources.find((s) => s.kind === kind);
					if (!source) return denied();
					const result = await Promise.race([
						source.query(
							{
								query: clone(HealthQueryRecordSchema, pinned),
								campId,
								fromMs,
								toMs,
								cohort,
								signal,
							},
							{ ...ctx, signal },
						),
						new Promise<never>((_, reject) =>
							signal.addEventListener("abort", () => reject(signal.reason), {
								once: true,
							}),
						),
					]);
					if (signal.aborted || !valid()) return denied();
					return result;
				} catch {
					return unavailable();
				}
			},
		}));
}
