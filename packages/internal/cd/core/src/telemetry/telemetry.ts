import type {
	CampId,
	CdBase,
	CdContext,
	CdTelemetry,
	DoraMetrics,
	HealthReport,
	OtelMetricPoint,
	TelemetrySink,
} from "../ports.js";
import { emitMetrics } from "./advisory.js";
import {
	computeDora,
	computeReconcileLag,
	createDoraProjection,
	DAY_MS,
	type DoraQuery,
} from "./dora.js";
import { TelemetryError } from "./errors.js";
import { type CampMetricSources, collectCampMetrics } from "./fleet.js";
import {
	createReleaseSignals,
	type ReleaseSignalOptions,
} from "./release-signals.js";
import { CD_METRICS, HOBO_ATTR } from "./semconv.js";

export const DORA_DEFAULT_WINDOW_MS = 30 * DAY_MS;

export type CdTelemetryDeps = CdBase &
	Readonly<{
		sink?: TelemetrySink;
		fleet?: CampMetricSources;
		doraWindowMs?: number;
		releaseSignals?: ReleaseSignalOptions;
	}>;

export type CdTelemetryService = CdTelemetry &
	Readonly<{
		collect(ctx: CdContext): Promise<OtelMetricPoint[]>;
		export(ctx: CdContext): Promise<number>;
	}>;

type Check = { ok: boolean; detail: string };

export function createCdTelemetry(d: CdTelemetryDeps): CdTelemetryService {
	const signals = createReleaseSignals(d, d.releaseSignals);
	const projection = createDoraProjection(d.store, d.tenant);
	const windowMs = d.doraWindowMs ?? DORA_DEFAULT_WINDOW_MS;
	const checks = new Map<string, Check>([
		["journal", { ok: true, detail: "not read yet" }],
		[
			"exporter",
			d.sink
				? { ok: true, detail: "no export yet" }
				: { ok: true, detail: "no sink configured" },
		],
		[
			"fleet-sources",
			d.fleet
				? { ok: true, detail: "not collected yet" }
				: { ok: true, detail: "no fleet sources configured" },
		],
	]);

	function guard(ctx: CdContext): void {
		if (ctx.tenant !== d.tenant)
			throw new TelemetryError(
				"telemetry-tenant-mismatch",
				"The telemetry request names a different tenant.",
			);
	}

	async function refresh(): Promise<void> {
		try {
			const read = await projection.refresh();
			checks.set("journal", {
				ok: true,
				detail: `caught up (+${read} events)`,
			});
		} catch {
			checks.set("journal", {
				ok: false,
				detail: "The telemetry journal is unavailable.",
			});
			throw new TelemetryError(
				"telemetry-journal-unavailable",
				"The telemetry journal is unavailable.",
			);
		}
	}

	async function dora(
		input: Readonly<{ windowMs: number; campIds?: readonly CampId[] }>,
		ctx: CdContext,
	): Promise<DoraMetrics> {
		guard(ctx);
		await refresh();
		const nowMs = ctx.now();
		const query: DoraQuery =
			input.campIds === undefined
				? { windowMs: input.windowMs, nowMs }
				: { windowMs: input.windowMs, nowMs, campIds: input.campIds };
		return computeDora(projection.facts(), query);
	}

	async function reconcileLagMs(
		campId: CampId,
		ctx: CdContext,
	): Promise<number | undefined> {
		guard(ctx);
		await refresh();
		return computeReconcileLag(
			projection.specs(campId),
			projection.converged(campId),
			ctx.now(),
		);
	}

	async function collect(ctx: CdContext): Promise<OtelMetricPoint[]> {
		guard(ctx);
		await refresh();
		const atMs = ctx.now();
		const k = computeDora(projection.facts(), { windowMs, nowMs: atMs });
		const window = { "hobo.cd.dora.window": `${windowMs}ms` };
		const points: OtelMetricPoint[] = [
			{
				name: CD_METRICS.doraDeploymentFrequency,
				kind: "gauge",
				value: k.deploymentFrequencyPerDay,
				unit: "{deployment}/d",
				atMs,
				attributes: window,
			},
			{
				name: CD_METRICS.doraLeadTime,
				kind: "gauge",
				value: k.leadTimeMsP50 / 1_000,
				unit: "s",
				atMs,
				attributes: window,
			},
			{
				name: CD_METRICS.doraChangeFailureRate,
				kind: "gauge",
				value: k.changeFailureRate,
				unit: "1",
				atMs,
				attributes: window,
			},
			{
				name: CD_METRICS.doraTimeToRestore,
				kind: "gauge",
				value: k.timeToRestoreMsP50 / 1_000,
				unit: "s",
				atMs,
				attributes: window,
			},
		];
		for (const campId of projection.camps()) {
			const lag = computeReconcileLag(
				projection.specs(campId),
				projection.converged(campId),
				atMs,
			);
			if (lag !== undefined)
				points.push({
					name: CD_METRICS.reconcileLag,
					kind: "gauge",
					value: lag / 1_000,
					unit: "s",
					atMs,
					attributes: { [HOBO_ATTR.campId]: campId },
				});
		}
		if (d.fleet) {
			try {
				points.push(...(await collectCampMetrics(d.fleet, atMs)));
				checks.set("fleet-sources", { ok: true, detail: "collected" });
			} catch {
				checks.set("fleet-sources", {
					ok: false,
					detail: "The telemetry fleet sources are unavailable.",
				});
			}
		}
		const release = await signals.collect(ctx);
		points.push(...release.points);
		if (release.spans.length && d.sink) {
			try {
				await d.sink.spans(release.spans);
			} catch {
				signals.lost(release.spans.length);
			}
		}
		return points;
	}

	return {
		dora,
		reconcileLagMs,
		collect,
		async export(ctx) {
			let points: OtelMetricPoint[];
			try {
				points = await collect(ctx);
			} catch {
				return 0;
			}
			if (!d.sink) return points.length;
			try {
				await d.sink.metrics(points);
				checks.set("exporter", {
					ok: true,
					detail: `exported ${points.length} points`,
				});
			} catch {
				signals.lost(
					points.filter((p) => p.name.startsWith("hobo.cd.release.")).length,
				);
				checks.set("exporter", {
					ok: false,
					detail: "The telemetry exporter is unavailable.",
				});
				emitMetrics(d.sink, [
					{
						name: CD_METRICS.exportFailures,
						kind: "counter",
						value: 1,
						unit: "1",
						atMs: ctx.now(),
						attributes: {},
					},
				]);
			}
			return points.length;
		},
		health(): HealthReport {
			const list = [...checks.entries()].map(([name, c]) => ({
				name,
				ok: c.ok,
				detail: c.detail,
			}));
			return { ok: list.every((c) => c.ok), checks: list };
		},
	};
}
