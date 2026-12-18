import { isText } from "../authz/json.js";
import type { OtelAttributes, OtelMetricPoint, OtelSpan } from "../ports.js";
import { CD_INSTRUMENTATION_SCOPE, SEMCONV } from "./semconv.js";

export type OtlpAnyValue =
	| Readonly<{ stringValue: string }>
	| Readonly<{ intValue: string }>
	| Readonly<{ doubleValue: number }>
	| Readonly<{ boolValue: boolean }>;

export type OtlpKeyValue = Readonly<{ key: string; value: OtlpAnyValue }>;

export const OTLP_SPAN_KIND = Object.freeze({
	internal: 1,
	server: 2,
	client: 3,
	producer: 4,
	consumer: 5,
} as const);

export const OTLP_STATUS_CODE = Object.freeze({
	unset: 0,
	ok: 1,
	error: 2,
} as const);

export const OTLP_DELTA_TEMPORALITY = 1 as const;

function value(v: string | number | boolean): OtlpAnyValue {
	if (isText(v)) return { stringValue: v };
	if (v === true || v === false) return { boolValue: v };
	return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
}

export interface OtlpSpanJson {
	traceId: string;
	spanId: string;
	parentSpanId?: string;
	name: string;
	kind: number;
	startTimeUnixNano: string;
	endTimeUnixNano: string;
	attributes: OtlpKeyValue[];
	status: Readonly<{ code: number }>;
}

function spanJson(s: OtelSpan): OtlpSpanJson {
	const out: OtlpSpanJson = {
		traceId: s.traceId,
		spanId: s.spanId,
		name: s.name,
		kind: OTLP_SPAN_KIND[s.kind],
		startTimeUnixNano: nanos(s.startMs),
		endTimeUnixNano: nanos(s.endMs),
		attributes: otlpAttributes(s.attributes),
		status: { code: OTLP_STATUS_CODE[s.status] },
	};
	if (s.parentSpanId !== undefined) out.parentSpanId = s.parentSpanId;
	return out;
}

export function otlpAttributes(attributes: OtelAttributes): OtlpKeyValue[] {
	return Object.keys(attributes)
		.sort()
		.flatMap((key) => {
			const v = attributes[key];
			return v === undefined ? [] : [{ key, value: value(v) }];
		});
}

function nanos(ms: number): string {
	return (BigInt(Math.trunc(ms)) * 1_000_000n).toString();
}

function resource(attributes: OtelAttributes) {
	return { attributes: otlpAttributes(attributes) };
}

const SCOPE = {
	name: CD_INSTRUMENTATION_SCOPE.name,
	version: CD_INSTRUMENTATION_SCOPE.version,
};

export function encodeTraces(
	spans: readonly OtelSpan[],
	resourceAttributes: OtelAttributes,
) {
	return {
		resourceSpans: [
			{
				resource: resource(resourceAttributes),
				schemaUrl: SEMCONV.schemaUrl,
				scopeSpans: [
					{
						scope: SCOPE,
						schemaUrl: SEMCONV.schemaUrl,
						spans: spans.map(spanJson),
					},
				],
			},
		],
	};
}

function numberPoint(p: OtelMetricPoint) {
	return {
		attributes: otlpAttributes(p.attributes),
		timeUnixNano: nanos(p.atMs),
		...(Number.isInteger(p.value)
			? { asInt: String(p.value) }
			: { asDouble: p.value }),
	};
}

function histogramPoint(p: OtelMetricPoint) {
	const explicitBounds = !p.name.startsWith("hobo.cd.release.")
		? []
		: p.unit === "1"
			? [0, 0.01, 0.05, 0.1, 0.25, 0.5, 0.75, 1]
			: [0.1, 1, 5, 15, 30, 60, 120, 300, 600, 1800];
	const bucketCounts = Array.from(
		{ length: explicitBounds.length + 1 },
		() => "0",
	);
	const bucket = explicitBounds.findIndex((max) => p.value <= max);
	bucketCounts[bucket < 0 ? explicitBounds.length : bucket] = "1";
	return {
		attributes: otlpAttributes(p.attributes),
		timeUnixNano: nanos(p.atMs),
		count: "1",
		sum: p.value,
		min: p.value,
		max: p.value,
		bucketCounts,
		explicitBounds,
	};
}

export function encodeMetrics(
	points: readonly OtelMetricPoint[],
	resourceAttributes: OtelAttributes,
) {
	const groups = new Map<string, OtelMetricPoint[]>();
	for (const p of points) {
		const key = `${p.name}\u0000${p.kind}\u0000${p.unit}`;
		const group = groups.get(key);
		if (group) group.push(p);
		else groups.set(key, [p]);
	}
	const metrics = [...groups.values()].map((group) => {
		const first = group[0];
		const name = first?.name ?? "";
		const unit = first?.unit ?? "1";
		if (first?.kind === "counter")
			return {
				name,
				unit,
				sum: {
					dataPoints: group.map(numberPoint),
					aggregationTemporality: OTLP_DELTA_TEMPORALITY,
					isMonotonic: true,
				},
			};
		if (first?.kind === "histogram")
			return {
				name,
				unit,
				histogram: {
					dataPoints: group.map(histogramPoint),
					aggregationTemporality: OTLP_DELTA_TEMPORALITY,
				},
			};
		return { name, unit, gauge: { dataPoints: group.map(numberPoint) } };
	});
	return {
		resourceMetrics: [
			{
				resource: resource(resourceAttributes),
				schemaUrl: SEMCONV.schemaUrl,
				scopeMetrics: [{ scope: SCOPE, schemaUrl: SEMCONV.schemaUrl, metrics }],
			},
		],
	};
}
