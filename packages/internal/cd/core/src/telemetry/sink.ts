import type { HttpTransport, TransportResponse } from "@hobo/core";
import {
	isFiniteNumber,
	isJsonObject,
	isText,
	parseJsonText,
} from "../authz/json.js";
import type {
	OtelAttributes,
	OtelMetricPoint,
	OtelSpan,
	TelemetrySink,
} from "../ports.js";
import { TelemetryError } from "./errors.js";
import { encodeMetrics, encodeTraces } from "./otlp.js";

export const OTLP_DEFAULTS = Object.freeze({
	endpoint: "http://localhost:4318",
	tracesPath: "/v1/traces",
	metricsPath: "/v1/metrics",
	timeoutMs: 10_000,
	maxBatch: 512,
	maxAttempts: 5,
	backoffBaseMs: 1_000,
	backoffMaxMs: 30_000,
	maxResponseBytes: 1_048_576,
} as const);

const RETRYABLE: ReadonlySet<number> = new Set([429, 502, 503, 504]);

export type TelemetrySinkOptions = Readonly<{
	endpoint?: string;
	http: HttpTransport;
	headers?: Readonly<Record<string, string>>;
	resource?: OtelAttributes;
	maxBatch?: number;
	maxAttempts?: number;
	backoffBaseMs?: number;
	backoffMaxMs?: number;
	timeoutMs?: number;
	sleep?: (ms: number) => Promise<void>;
}>;

export type ExportStats = Readonly<{
	requests: number;
	retries: number;
	exportedSpans: number;
	exportedPoints: number;
	droppedSpans: number;
	droppedPoints: number;
	lastError?: Readonly<{ code: string; message: string }>;
}>;

type MutableStats = {
	requests: number;
	retries: number;
	exportedSpans: number;
	exportedPoints: number;
	droppedSpans: number;
	droppedPoints: number;
	lastError: Readonly<{ code: string; message: string }> | undefined;
};

export type OtlpTelemetrySink = TelemetrySink &
	Readonly<{ endpoint: string; stats(): ExportStats }>;

export function parseOtlpEndpoint(raw: string): string {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new TelemetryError(
			"otlp-endpoint-invalid",
			"OTLP endpoint is not a valid URL.",
		);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:")
		throw new TelemetryError(
			"otlp-endpoint-invalid",
			"OTLP endpoint must use HTTP or HTTPS.",
		);
	if (
		url.search !== "" ||
		url.hash !== "" ||
		url.username !== "" ||
		url.password !== ""
	)
		throw new TelemetryError(
			"otlp-endpoint-invalid",
			"OTLP endpoint must carry no query, fragment or credentials",
		);
	return `${url.origin}${url.pathname.replace(/\/+$/u, "")}`;
}

function positive(value: number | undefined, fallback: number): number {
	return value !== undefined && Number.isSafeInteger(value) && value > 0
		? value
		: fallback;
}

function chunks<T>(items: readonly T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size)
		out.push(items.slice(i, i + size));
	return out;
}

function retryAfterMs(response: TransportResponse): number | undefined {
	const header = Object.entries(response.headers).find(
		([key]) => key.toLowerCase() === "retry-after",
	)?.[1];
	if (header === undefined) return undefined;
	const seconds = Number(header);
	return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1_000 : undefined;
}

function rejectedItems(body: string, path: string) {
	const parsed = parseJsonText(body);
	if (!isJsonObject(parsed)) return;
	const partial = parsed.partialSuccess;
	if (partial === undefined) return 0;
	if (
		!isJsonObject(partial) ||
		(partial.errorMessage !== undefined && !isText(partial.errorMessage))
	)
		return;
	const spans = path === OTLP_DEFAULTS.tracesPath;
	if (
		(spans ? partial.rejectedDataPoints : partial.rejectedSpans) !== undefined
	)
		return;
	const value = spans ? partial.rejectedSpans : partial.rejectedDataPoints;
	if (value === undefined) return 0;
	if (isText(value) && /^(0|[1-9][0-9]*)$/.test(value)) return Number(value);
	if (isFiniteNumber(value)) return value;
}

export function createTelemetrySink(
	options: TelemetrySinkOptions,
): OtlpTelemetrySink {
	const endpoint = parseOtlpEndpoint(
		options.endpoint ?? OTLP_DEFAULTS.endpoint,
	);
	const maxBatch = positive(options.maxBatch, OTLP_DEFAULTS.maxBatch);
	const maxAttempts = positive(options.maxAttempts, OTLP_DEFAULTS.maxAttempts);
	const base = positive(options.backoffBaseMs, OTLP_DEFAULTS.backoffBaseMs);
	const cap = positive(options.backoffMaxMs, OTLP_DEFAULTS.backoffMaxMs);
	const timeoutMs = positive(options.timeoutMs, OTLP_DEFAULTS.timeoutMs);
	const sleep =
		options.sleep ??
		((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const resourceAttributes: OtelAttributes = options.resource ?? {
		"service.name": "hobo-cd",
	};
	const headers = {
		...options.headers,
		"Content-Type": "application/json",
	};
	const stats: MutableStats = {
		requests: 0,
		retries: 0,
		exportedSpans: 0,
		exportedPoints: 0,
		droppedSpans: 0,
		droppedPoints: 0,
		lastError: undefined,
	};

	async function post(
		path: string,
		body: string,
		size: number,
	): Promise<number> {
		for (let attempt = 1; ; attempt += 1) {
			stats.requests += 1;
			let response: TransportResponse | undefined;
			try {
				response = await options.http({
					method: "POST",
					url: `${endpoint}${path}`,
					headers,
					body,
					timeoutMs,
					maxResponseBytes: OTLP_DEFAULTS.maxResponseBytes,
				});
			} catch {}
			if (response && response.status === 200) {
				const rejected = rejectedItems(response.body, path);
				if (
					rejected === undefined ||
					!Number.isSafeInteger(rejected) ||
					rejected < 0 ||
					rejected > size
				)
					throw new TelemetryError(
						"otlp-rejected",
						"Invalid collector acknowledgement",
						response.status,
					);
				return rejected;
			}
			if (response && !RETRYABLE.has(response.status))
				throw new TelemetryError(
					"otlp-rejected",
					`collector answered ${response.status} for ${path}`,
					response.status,
				);
			if (attempt >= maxAttempts)
				throw new TelemetryError(
					"otlp-retries-exhausted",
					`${path} failed after ${attempt} attempt(s)`,
					response?.status,
				);
			const backoff = Math.min(cap, base * 2 ** (attempt - 1));
			const hinted = response ? retryAfterMs(response) : undefined;
			stats.retries += 1;
			await sleep(hinted === undefined ? backoff : Math.min(cap, hinted));
		}
	}

	async function exportAll<T, B extends object>(
		items: readonly T[],
		encode: (batch: readonly T[]) => B,
		path: string,
		onSent: (n: number) => void,
		onDropped: (n: number) => void,
	): Promise<void> {
		let firstError: TelemetryError | undefined;
		for (const batch of chunks(items, maxBatch)) {
			try {
				const rejected = await post(
					path,
					JSON.stringify(encode(batch)),
					batch.length,
				);
				onSent(batch.length - rejected);
				if (rejected > 0) {
					onDropped(rejected);
					const partial = new TelemetryError(
						"otlp-partial-success",
						"The collector rejected part of the batch.",
						200,
					);
					stats.lastError = { code: partial.code, message: partial.message };
					firstError ??= partial;
				}
			} catch (error) {
				let code:
					| "otlp-rejected"
					| "otlp-partial-success"
					| "otlp-retries-exhausted" = "otlp-retries-exhausted";
				let status: number | undefined;
				try {
					if (error instanceof TelemetryError) {
						if (
							error.code === "otlp-rejected" ||
							error.code === "otlp-partial-success"
						)
							code = error.code;
						if (
							error.status !== undefined &&
							Number.isInteger(error.status) &&
							error.status >= 100 &&
							error.status <= 599
						)
							status = error.status;
					}
				} catch {}
				const typed = new TelemetryError(
					code,
					"The telemetry export could not be completed.",
					status,
				);
				onDropped(batch.length);
				stats.lastError = { code: typed.code, message: typed.message };
				firstError ??= typed;
			}
		}
		if (firstError) throw firstError;
	}

	return {
		endpoint,
		async spans(spans: readonly OtelSpan[]) {
			await exportAll(
				spans,
				(batch) => encodeTraces(batch, resourceAttributes),
				OTLP_DEFAULTS.tracesPath,
				(n) => {
					stats.exportedSpans += n;
				},
				(n) => {
					stats.droppedSpans += n;
				},
			);
		},
		async metrics(points: readonly OtelMetricPoint[]) {
			await exportAll(
				points,
				(batch) => encodeMetrics(batch, resourceAttributes),
				OTLP_DEFAULTS.metricsPath,
				(n) => {
					stats.exportedPoints += n;
				},
				(n) => {
					stats.droppedPoints += n;
				},
			);
		},
		stats() {
			const { lastError, ...counts } = stats;
			return lastError === undefined ? { ...counts } : { ...counts, lastError };
		},
	};
}
