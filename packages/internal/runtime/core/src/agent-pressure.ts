import type {
	AgentCapacity,
	AgentRoute,
} from "./_generated/cue/data_models/types.js";

export class AgentProviderFailure extends Error {
	constructor(
		readonly reason: "rate" | "quota" | "outage" | "cancelled",
		readonly retryAtMs?: number,
		readonly reported: AgentCapacity | null = null,
	) {
		super("provider rejected inference");
	}
}

function retryAfter(response: Response, now: number) {
	const raw = response.headers.get("Retry-After")?.trim();
	if (!raw) return undefined;
	if (/^\d+$/.test(raw))
		return Math.min(Number.MAX_SAFE_INTEGER, now + Number(raw) * 1000);
	return Date.parse(raw);
}

export function classifyFailure(
	error: AgentProviderFailure | Response | null,
	now: number,
) {
	try {
		if (error instanceof AgentProviderFailure) {
			const { reason, retryAtMs, reported } = error;
			if (
				reason === "rate" ||
				reason === "quota" ||
				reason === "outage" ||
				reason === "cancelled"
			)
				return new AgentProviderFailure(reason, retryAtMs, reported);
		}
		if (error instanceof Response) {
			if (error.status === 429)
				return new AgentProviderFailure("rate", retryAfter(error, now));
			if (error.status >= 500 && error.status <= 599)
				return new AgentProviderFailure("outage", retryAfter(error, now));
		}
	} catch {
		return null;
	}
	return null;
}

export interface AgentBudgetMeasures {
	baseline: { costPerSuccessMicros: number; meanQueueWaitMs: number };
	threshold: { costPerSuccessMicros: number; meanQueueWaitMs: number };
}

export function createUsageMeasures() {
	const buckets = new Map<
		string,
		{
			attempts: number;
			successes: number;
			unknown: number;
			spendMicros: number;
			waitMs: bigint;
			queued: number;
		}
	>();
	function bucket(role: string, route: AgentRoute) {
		const key = JSON.stringify([role, route.provider, route.billing]);
		return {
			key,
			totals: buckets.get(key) ?? {
				attempts: 0,
				successes: 0,
				unknown: 0,
				spendMicros: 0,
				waitMs: 0n,
				queued: 0,
			},
		};
	}
	return {
		record(
			role: string,
			route: AgentRoute,
			wait: number | undefined,
			reported: AgentCapacity | null,
			success: boolean,
		) {
			const { key, totals } = bucket(role, route);
			totals.attempts++;
			if (success) totals.successes++;
			if (reported === null) totals.unknown++;
			else totals.spendMicros += reported.spendMicros;
			if (wait !== undefined) {
				totals.waitMs += BigInt(wait);
				totals.queued++;
			}
			buckets.set(key, totals);
		},
		read(role: string, route: AgentRoute, targets: AgentBudgetMeasures) {
			const { totals } = bucket(role, route);
			const { attempts, successes, unknown, spendMicros, queued, waitMs } =
				totals;
			const costPerSuccessMicros =
				route.billing === "metered" && successes && unknown === 0
					? spendMicros / successes
					: null;
			const meanQueueWaitMs = queued ? Number(waitMs) / queued : null;
			return {
				owner: "Platform economics",
				dimensions: { role, provider: route.provider, billing: route.billing },
				attempts,
				successes,
				unknown,
				queued,
				costPerSuccessMicros,
				meanQueueWaitMs,
				baseline: { ...targets.baseline },
				threshold: { ...targets.threshold },
				overCost:
					costPerSuccessMicros === null
						? null
						: costPerSuccessMicros > targets.threshold.costPerSuccessMicros,
				overWait:
					meanQueueWaitMs === null
						? null
						: meanQueueWaitMs > targets.threshold.meanQueueWaitMs,
			};
		},
	};
}
