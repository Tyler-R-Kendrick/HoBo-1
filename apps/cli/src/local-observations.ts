import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { type PromotionRecord, PromotionState } from "@hobo/cd-core";
import {
	type AuthContext,
	capabilityForTool,
	type ObservationProjection,
	type ObservationProjections,
	restrictMonitoring,
} from "@hobo/mcp";
import type { LocalDeploymentReceipt } from "./_generated/composition_pb.js";
import { INCIDENT_STATES } from "./incident-command.js";

type Page = Awaited<ReturnType<ObservationProjection>>;
type Row = Page["rows"][number];
type Request = Parameters<ObservationProjection>[0];

export const LOCAL_OBSERVATION_SOURCES = Object.freeze([
	"monitoring-health",
	"monitoring-releases",
	"monitoring-incidents",
] as const);

export interface LocalObservationHost {
	readonly projectDir: string;
	readonly now: () => number;
	readonly deployment: () => Promise<LocalDeploymentReceipt | undefined>;
	readonly alive: (pid: number) => boolean;
	readonly promotions: (
		signal: AbortSignal,
	) => Promise<readonly PromotionRecord[]>;
}

export interface MonitorTarget {
	readonly cwd: string;
	readonly camp: string;
}

function digest(...parts: readonly string[]): string {
	return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function page(rows: readonly Row[], after: number, limit: number): Page {
	const next = rows.filter((row) => row.seq > after);
	return { rows: next.slice(0, limit), more: next.length > limit };
}

function releaseState(state: PromotionState): Row["state"] {
	switch (state) {
		case PromotionState.PROMOTED:
			return "healthy";
		case PromotionState.SUPERSEDED:
			return "resolved";
		case PromotionState.FAILED:
		case PromotionState.ROLLED_BACK:
		case PromotionState.REJECTED:
			return "failed";
		case PromotionState.APPLYING:
		case PromotionState.ROLLING_OUT:
		case PromotionState.VERIFYING:
			return "running";
		case PromotionState.UNSPECIFIED:
			return "unknown";
		default:
			return "pending";
	}
}

function promotionRows(
	promotions: readonly PromotionRecord[],
	incidents: boolean,
): readonly Row[] {
	return promotions
		.map((promotion) => ({
			promotion,
			observedAtMs: Date.parse(promotion.requestedAt),
		}))
		.filter(
			({ promotion, observedAtMs }) =>
				Number.isSafeInteger(observedAtMs) &&
				observedAtMs >= 0 &&
				(!incidents || INCIDENT_STATES.includes(promotion.state)),
		)
		.sort(
			(a, b) =>
				a.observedAtMs - b.observedAtMs ||
				a.promotion.promotionId.localeCompare(b.promotion.promotionId),
		)
		.map(({ promotion, observedAtMs }, index) => ({
			seq: index + 1,
			observedAtMs,
			evidence: digest("promotion", promotion.promotionId),
			state: releaseState(promotion.state),
			metric: "deployment",
			revisionRef: digest("freight", promotion.freightId),
			...(incidents ? { severity: "error" } : undefined),
		}));
}

export function createLocalObservationProjections(
	host: LocalObservationHost,
): ObservationProjections {
	const { projectDir, now, deployment, alive, promotions } = host;
	if (!isAbsolute(projectDir))
		throw new Error("Local observations need an absolute project directory");
	function bound(read: (request: Request) => Promise<readonly Row[]>) {
		return async (request: Request): Promise<Page> => {
			if (request.cwd !== projectDir)
				throw new Error("Observation outside the monitored project");
			request.signal.throwIfAborted();
			const rows = await read(request);
			request.signal.throwIfAborted();
			return page(rows, request.after, request.limit);
		};
	}
	return Object.freeze({
		"monitoring-health": bound(async () => {
			const receipt = await deployment();
			if (!receipt) return [];
			return [
				{
					seq: 1,
					observedAtMs: now(),
					evidence: digest("lease", receipt.leaseId, String(receipt.pid)),
					state: alive(receipt.pid) ? "healthy" : "unhealthy",
					metric: "health",
					serviceRef: digest("service", receipt.primaryUrl),
				},
			];
		}),
		"monitoring-releases": bound(async ({ signal }) =>
			promotionRows(await promotions(signal), false),
		),
		"monitoring-incidents": bound(async ({ signal }) =>
			promotionRows(await promotions(signal), true),
		),
	});
}

export function localMonitoringAuth(
	operator: AuthContext,
	target: MonitorTarget,
): AuthContext {
	return restrictMonitoring(
		{
			...operator,
			scope: [
				...operator.scope,
				...LOCAL_OBSERVATION_SOURCES.map((source) => {
					const { port, resource, verb } = capabilityForTool(source);
					return { port, resource, verbs: [verb] };
				}),
			],
		},
		{
			profile: "sre",
			cwd: target.cwd,
			camp: target.camp,
			isCurrent: () => true,
		},
	);
}

export function monitorTargetOf(
	argv: readonly string[],
): MonitorTarget | undefined {
	const at = argv.indexOf("--monitor");
	if (at < 0) return undefined;
	const cwd = argv[at + 1] ?? "";
	const campAt = argv.indexOf("--camp");
	const camp = campAt < 0 ? "local" : (argv[campAt + 1] ?? "");
	if (!isAbsolute(cwd))
		throw new Error("--monitor needs the project's absolute directory");
	if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(camp))
		throw new Error("--camp needs a Camp name");
	return Object.freeze({ cwd, camp });
}
