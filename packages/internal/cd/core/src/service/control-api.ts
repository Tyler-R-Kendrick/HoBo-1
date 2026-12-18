import type { DurableEventStore } from "@hobo/core";
import type {
	ContinuousDelivery,
	FeedRequest,
	FeedResponse,
	HealthReport,
	OtelMetricPoint,
	Outcome,
	TelemetrySink,
	TopologyReader,
} from "../ports.js";
import { isStoreFailure, serviceReason, serviceRefusal } from "./errors.js";
import { sanitizedCdHealth } from "./health.js";
import { type CdOpenApiDocument, cdOpenApi } from "./openapi.js";
import {
	type ReleaseReadAccess,
	releaseStreamAccess,
	releaseView,
} from "./release-views.js";
import {
	type CdReadRoute,
	parseReadRequest,
	type ReleaseReadRoute,
} from "./routes.js";
import { cdEventStream, STREAM_DEFAULTS } from "./stream.js";
import {
	campInventoryView,
	campStatusView,
	campsView,
	complianceView,
	failoversView,
	fanoutView,
	freightCustody,
	freightTimeline,
	pipelineView,
	placementDecisionView,
	promotionsView,
	type ViewDeps,
} from "./views.js";
import {
	okResponse,
	rawJsonResponse,
	refusalResponse,
	sseResponse,
	type WireValue,
} from "./wire.js";

export const CD_API_METRICS = Object.freeze({
	requests: "hobo.cd.api.requests",
	requestMs: "hobo.cd.api.request_ms",
	streamFrames: "hobo.cd.api.stream_frames",
});

export type CdControlApiDeps = Readonly<{
	store: Pick<DurableEventStore, "read" | "readAll">;
	tenant: string;
	now: () => number;
	cd: Pick<
		ContinuousDelivery,
		| "pipelines"
		| "freight"
		| "promotions"
		| "desired"
		| "inventory"
		| "placement"
		| "fanout"
		| "failover"
		| "posture"
		| "feed"
	> &
		Partial<Pick<ContinuousDelivery, "artifacts">>;
	topology?: TopologyReader;
	service?: Readonly<{ health(): HealthReport }>;
	telemetry?: TelemetrySink;
	releaseReads?: ReleaseReadAccess;
	streamPollMs?: number;
	streamHeartbeatMs?: number;
	streamMaxMs?: number;
	streamBatch?: number;
}>;

export interface CdControlApi {
	readonly pathPrefix: "/v1/cd/";
	handle(request: FeedRequest, signal: AbortSignal): Promise<FeedResponse>;
	openapi(): CdOpenApiDocument;
}

function segmentOf(path: string): string {
	const pathname = new URL(path, "http://cd.invalid").pathname;
	return pathname.slice("/v1/cd/".length).split("/")[0] || "root";
}

export function createCdControlApi(d: CdControlApiDeps): CdControlApi {
	const views: ViewDeps = { cd: d.cd, store: d.store, topology: d.topology };

	function emit(points: readonly OtelMetricPoint[]): void {
		try {
			d.telemetry?.metrics(points).catch(() => undefined);
		} catch {}
	}

	function ready(): FeedResponse {
		let report: HealthReport | undefined;
		try {
			const health = d.service?.health();
			report = health ? sanitizedCdHealth(health) : undefined;
		} catch {
			return refusalResponse(
				serviceRefusal(
					"not-ready",
					"Readiness could not be determined.",
					"service",
				),
			);
		}
		if (report?.ok) return okResponse(report);
		const failing = report?.checks.filter((c) => !c.ok) ?? [];
		const reasons =
			failing.length > 0
				? failing.map((c) => serviceReason("not-ready", c.detail, c.name))
				: [
						serviceReason(
							"not-ready",
							report ? "not ready" : "no CD service is attached to this API",
							"service",
						),
					];
		return refusalResponse({ ok: false, reasons });
	}

	async function view(
		route: Exclude<
			CdReadRoute,
			Readonly<{ kind: "openapi" | "ready" | "stream" }> | ReleaseReadRoute
		>,
	): Promise<Outcome<WireValue>> {
		switch (route.kind) {
			case "pipeline":
				return pipelineView(views, route);
			case "freight":
				return freightTimeline(views, route);
			case "freightCustody":
				return freightCustody(views, route);
			case "promotions":
				return promotionsView(views, route);
			case "campStatus":
				return campStatusView(views, route);
			case "camps":
				return campsView(views, route);
			case "campInventory":
				return campInventoryView(views, route);
			case "placementDecision":
				return placementDecisionView(views, route);
			case "fanout":
				return fanoutView(views, route);
			case "failovers":
				return failoversView(views, route);
			case "compliance":
				return complianceView(views, route);
		}
	}

	async function route(
		request: FeedRequest,
		signal: AbortSignal,
	): Promise<[FeedResponse, string]> {
		const parsed = parseReadRequest(request);
		if (!parsed.ok) {
			const allow =
				parsed.reasons[0]?.code === "method-not-allowed"
					? { allow: "GET" }
					: {};
			return [refusalResponse(parsed, allow), "refused"];
		}
		if (parsed.value.kind === "feed")
			return [await d.cd.feed.handle(request, signal), "feed"];
		const { route: r } = parsed.value;
		const name = segmentOf(request.path);
		if (r.kind === "openapi") return [rawJsonResponse(cdOpenApi()), name];
		if (r.kind === "ready") return [ready(), name];
		try {
			if (r.kind === "stream") {
				const releases = r.releases
					? await releaseStreamAccess(
							d.store,
							d.releaseReads,
							request,
							d.tenant,
							signal,
							r.after,
							r.types,
						)
					: undefined;
				if (releases && !releases.ok) return [refusalResponse(releases), name];
				const body = cdEventStream({
					store: d.store,
					tenant: d.tenant,
					signal,
					pollMs: d.streamPollMs ?? STREAM_DEFAULTS.pollMs,
					heartbeatMs: d.streamHeartbeatMs ?? STREAM_DEFAULTS.heartbeatMs,
					maxMs: d.streamMaxMs ?? STREAM_DEFAULTS.maxMs,
					batch: d.streamBatch ?? STREAM_DEFAULTS.batch,
					onFrames: (count) =>
						emit([
							{
								name: CD_API_METRICS.streamFrames,
								kind: "counter",
								value: count,
								unit: "1",
								atMs: d.now(),
								attributes: {},
							},
						]),
					releases: releases?.value,
					after: r.after,
					types: r.types,
				});
				return [sseResponse(body), name];
			}
			const result =
				r.kind === "releases" ||
				r.kind === "release" ||
				r.kind === "releasePlan" ||
				r.kind === "releaseOperation"
					? await releaseView(
							d.store,
							d.releaseReads,
							r,
							request,
							d.tenant,
							signal,
						)
					: await view(r);
			return [
				result.ok ? okResponse(result.value) : refusalResponse(result),
				name,
			];
		} catch (error) {
			const storeUnavailable = isStoreFailure(error);
			const code = storeUnavailable ? "store-unavailable" : "view-failed";
			const message = storeUnavailable
				? "The CD journal is unavailable."
				: "The CD view could not be built.";
			return [refusalResponse(serviceRefusal(code, message, name)), name];
		}
	}

	return Object.freeze({
		pathPrefix: "/v1/cd/" as const,
		openapi: cdOpenApi,
		async handle(
			request: FeedRequest,
			signal: AbortSignal,
		): Promise<FeedResponse> {
			const startedAt = performance.now();
			const [response, name] = await route(request, signal);
			emit([
				{
					name: CD_API_METRICS.requests,
					kind: "counter",
					value: 1,
					unit: "1",
					atMs: d.now(),
					attributes: { route: name, status: response.status },
				},
				{
					name: CD_API_METRICS.requestMs,
					kind: "histogram",
					value: performance.now() - startedAt,
					unit: "ms",
					atMs: d.now(),
					attributes: { route: name },
				},
			]);
			return response;
		},
	});
}
