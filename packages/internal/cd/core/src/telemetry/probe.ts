import {
	assertAllowedEndpoint,
	guardTransport,
	type HttpTransport,
	type TransportGuardPolicy,
} from "@hobo/core";
import type { ReleaseMonitorOptions } from "./observations.js";
import { createReleaseWatch } from "./watch.js";

type Route = Readonly<{
	baseline: string;
	candidate: string;
	http: HttpTransport;
	egress: TransportGuardPolicy;
}>;

export function createAvailabilityProbe(
	options: Omit<ReleaseMonitorOptions, "layer" | "metric">,
	policy: Parameters<typeof createReleaseWatch>[1],
	route: Route,
) {
	const { tenant } = options;
	const watch = createReleaseWatch(
		{ ...options, layer: "infrastructure", metric: "health" },
		policy,
	);
	const egress = {
		...route.egress,
		allowedHosts: [...route.egress.allowedHosts],
		allowedPathPrefixes: [...route.egress.allowedPathPrefixes],
		maxTimeoutMs: Math.min(route.egress.maxTimeoutMs, 5000),
		maxResponseBytes: Math.min(route.egress.maxResponseBytes, 1024),
	};
	function endpoint(raw: string) {
		const url = assertAllowedEndpoint(raw, egress);
		if (url.search || url.hash || url.username || url.password)
			throw new RangeError("Unscoped probe URL");
		return url.href;
	}
	const baseline = endpoint(route.baseline);
	const candidate = endpoint(route.candidate);
	if (baseline === candidate || policy.limit <= 0 || policy.limit > 1)
		throw new RangeError(
			"Distinct cohort routes and availability target required",
		);
	const http = guardTransport(route.http, egress);
	let pending = false;
	let last = -1;
	type Context = Parameters<typeof watch.evaluate>[0];
	async function collect(
		url: string,
		observe: typeof watch.baseline,
		atMs: number,
		ctx: Context,
	) {
		try {
			const { status } = await http({
				url,
				method: "HEAD",
				headers: {},
				timeoutMs: egress.maxTimeoutMs,
				maxResponseBytes: egress.maxResponseBytes,
			});
			if (ctx.signal?.aborted) return "denied";
			const ok = status >= 200 && status < 300;
			if (!ok && !(status >= 500 && status < 600)) return "unknown";
			return observe(
				{ attributes: {}, traffic: 1, unit: "1", atMs, value: ok ? 1 : 0 },
				ctx,
			);
		} catch {
			return "unavailable";
		}
	}
	async function tick(ctx: Context) {
		if (ctx.tenant !== tenant || ctx.signal?.aborted) return "denied";
		const now = ctx.now();
		if (!Number.isSafeInteger(now) || now < 0) return "invalid";
		const atMs = Math.floor(now / 60000) * 60000;
		if (pending || atMs <= last) return "duplicate";
		pending = true;
		try {
			const [a, b] = await Promise.all([
				collect(baseline, watch.baseline, atMs, ctx),
				collect(candidate, watch.candidate, atMs, ctx),
			]);
			if (ctx.signal?.aborted) return "denied";
			last = atMs;
			const alert = await watch.evaluate({ tenant, now: () => now });
			return { baseline: a, candidate: b, alert };
		} finally {
			pending = false;
		}
	}
	const { binding, layer, metric, health } = watch;
	return Object.freeze({ binding, layer, metric, health, tick });
}
