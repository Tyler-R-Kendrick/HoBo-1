import { isText } from "../authz/json.js";
import type { CdContext, OtelAttributes, OtelMetricPoint } from "../ports.js";
import { TelemetryError } from "./errors.js";
import { HOBO_ATTR, RELEASE_RESOURCE as R } from "./semconv.js";
import { createTelemetrySink, type TelemetrySinkOptions } from "./sink.js";
import { promotionSpanId, promotionTraceId } from "./spans.js";

const interval = 60_000;
const skew = 30_000;
const coverage = 5;

const signals = {
	application: {
		errors: "1",
		latency: "s",
		saturation: "1",
		dependency: "1",
		business: "1",
	},
	infrastructure: {
		health: "1",
		network: "s",
		capacity: "1",
		routing: "1",
	},
	control: { deployment: "1", reconciliation: "s" },
} as const;

type Signal = {
	[K in keyof typeof signals]: Readonly<{
		layer: K;
		metric: keyof (typeof signals)[K];
	}>;
}[keyof typeof signals];

type Release = Readonly<{
	version: string;
	revision: string;
	digest: string;
	commit: string;
	ciRun: string;
	promotionId: string;
}>;

export type ReleaseMonitorOptions = Signal &
	Readonly<{
		tenant: string;
		project: string;
		service: string;
		environment: string;
		deployment?: Readonly<{
			stationId: string;
			yardId: string;
			campId: string;
			provider: string;
			region: string;
			baseline: Release;
			candidate: Release;
		}>;
		exporter?: Pick<TelemetrySinkOptions, "endpoint" | "http" | "headers">;
	}>;

type Context = Pick<CdContext, "tenant" | "now">;
type Cohort = "baseline" | "candidate";
type Observation = Pick<
	OtelMetricPoint,
	"value" | "unit" | "atMs" | "attributes"
> &
	Readonly<{ traffic: number }>;
type Condition =
	| "exported"
	| "disabled"
	| "busy"
	| "partial"
	| "refused"
	| "unavailable";

function valid(value: string) {
	return isText(value) && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
}

export function releaseResource(
	options: ReleaseMonitorOptions,
	cohort: Cohort,
): OtelAttributes | undefined {
	const { service, environment, tenant, project, layer, deployment } = options;
	if (![service, environment, tenant, project].every(valid)) return undefined;
	const basic = {
		[R.schema]: "1",
		[R.service]: service,
		[R.environment]: environment,
		[R.tenant]: tenant,
		[R.project]: project,
		[R.layer]: layer,
	};
	if (!deployment) return Object.freeze(basic);
	const { stationId, yardId, campId, provider, region } = deployment;
	const release = deployment[cohort];
	if (!release) return undefined;
	const { version, revision, digest, commit, ciRun, promotionId } = release;
	if (
		![
			stationId,
			yardId,
			campId,
			provider,
			region,
			version,
			revision,
			ciRun,
			promotionId,
		].every(valid) ||
		!/^sha256:[a-f0-9]{64}$/.test(digest) ||
		!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)
	)
		return undefined;
	return Object.freeze({
		...basic,
		[R.version]: version,
		[R.cohort]: cohort,
		[HOBO_ATTR.stationId]: stationId,
		[HOBO_ATTR.yardId]: yardId,
		[HOBO_ATTR.campId]: campId,
		[R.provider]: provider,
		[R.region]: region,
		[R.revision]: revision,
		[R.digest]: digest,
		[R.commit]: commit,
		[R.ciRun]: ciRun,
		[HOBO_ATTR.promotionId]: promotionId,
		[R.trace]: promotionTraceId(promotionId),
		[R.span]: promotionSpanId(promotionId, campId),
	});
}

function sinkFor(
	exporter: ReleaseMonitorOptions["exporter"],
	attributes: OtelAttributes | undefined,
) {
	if (!exporter || !attributes) return undefined;
	try {
		if (!exporter.endpoint || new URL(exporter.endpoint).protocol !== "https:")
			return undefined;
		return createTelemetrySink({
			http: exporter.http,
			endpoint: exporter.endpoint,
			headers: { ...exporter.headers },
			resource: attributes,
			maxAttempts: 1,
			timeoutMs: 5000,
		});
	} catch {
		return undefined;
	}
}

function exportFailure(error: TelemetryError): Condition {
	if (error.status === 401 || error.status === 403) return "refused";
	if (error.code === "otlp-partial-success") return "partial";
	return "unavailable";
}

export function createReleaseMonitor(options: ReleaseMonitorOptions) {
	const { tenant, layer, metric, exporter } = options;
	const units: Readonly<Record<string, string>> = signals[layer];
	if (!units || !Object.hasOwn(units, metric))
		throw new RangeError("Unknown observation signal");
	const unit = units[metric];
	if (!unit) throw new RangeError("Unknown observation unit");
	const name = `hobo.${layer}.${metric}`;

	function channel(cohort: Cohort) {
		const identity = releaseResource(options, cohort);
		const sink = sinkFor(exporter, identity);
		const samples = new Map<number, Pick<Observation, "traffic" | "value">>();
		let busy = false;
		let latest = -1;
		async function observe(sample: Observation, ctx: Context) {
			if (ctx.tenant !== tenant) return "denied";
			if (!identity || Object.keys(sample.attributes).length > 0)
				return "unknown";
			const { atMs, value, traffic } = sample;
			const now = ctx.now();
			if (
				!Number.isSafeInteger(now) ||
				!Number.isSafeInteger(atMs) ||
				atMs < 0 ||
				atMs % interval !== 0 ||
				atMs > now ||
				now - atMs > skew
			)
				return "stale";
			if (atMs <= latest) return "duplicate";
			if (
				sample.unit !== unit ||
				!Number.isFinite(value) ||
				value < 0 ||
				(unit === "1" && value > 1)
			)
				return "invalid";
			if (!Number.isSafeInteger(traffic) || traffic <= 0) return "no-traffic";
			latest = atMs;
			for (const time of samples.keys())
				if (time <= atMs - coverage * interval) samples.delete(time);
			samples.set(atMs, { value, traffic });
			if (!sink) return exporter ? "unavailable" : "disabled";
			if (busy) return "busy";
			busy = true;
			try {
				await sink.metrics([
					{ kind: "gauge", name, value, unit, atMs, attributes: {} },
				]);
				return "exported";
			} catch (error) {
				return error instanceof TelemetryError
					? exportFailure(error)
					: "unavailable";
			} finally {
				busy = false;
			}
		}
		return { identity, samples, observe };
	}

	const baseline = channel("baseline");
	const candidate = channel("candidate");
	function compare(ctx: Context) {
		if (ctx.tenant !== tenant) return { status: "denied" } as const;
		if (
			!baseline.identity ||
			!candidate.identity ||
			baseline.identity[R.revision] === candidate.identity[R.revision]
		)
			return { status: "unknown" } as const;
		const now = ctx.now();
		if (!Number.isSafeInteger(now) || now < 0)
			return { status: "stale" } as const;
		const toMs = Math.floor(now / interval) * interval;
		const fromMs = toMs - coverage * interval;
		const pairs = [];
		for (let i = 1; i <= coverage; i++) {
			const atMs = fromMs + i * interval;
			const a = baseline.samples.get(atMs);
			const b = candidate.samples.get(atMs);
			if (a === undefined || b === undefined)
				return { status: "insufficient" } as const;
			pairs.push({
				atMs,
				baseline: a.value,
				candidate: b.value,
				baselineTraffic: a.traffic,
				candidateTraffic: b.traffic,
			});
		}
		return {
			status: "observed",
			name,
			unit,
			fromMs,
			toMs,
			pairs,
			baseline: baseline.identity,
			candidate: candidate.identity,
		} as const;
	}
	return { baseline: baseline.observe, candidate: candidate.observe, compare };
}
