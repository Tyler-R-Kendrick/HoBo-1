import { once } from "node:events";
import { createServer } from "node:http";
import type { HttpTransport } from "@hobo/core";
import { describe, expect, it } from "vitest";
import { isText } from "../../src/promotion/journal.js";
import {
	CD_SLOS,
	createAvailabilityProbe,
	createReleaseInvestigation,
	createReleaseMonitor,
	createReleaseWatch,
	promotionSpanId,
	promotionTraceId,
	RELEASE_RESOURCE as R,
} from "../../src/telemetry/index.js";

const release = {
	version: "1.0",
	revision: "old",
	digest: `sha256:${"a".repeat(64)}`,
	commit: "b".repeat(40),
	ciRun: "42",
	promotionId: "pilot",
};
const service = {
	tenant: "one",
	project: "billing",
	service: "checkout",
	environment: "production",
	layer: "application",
	metric: "errors",
} as const;
const deployment = {
	stationId: "station",
	yardId: "yard",
	campId: "camp",
	provider: "aws",
	region: "us-west-1",
	baseline: release,
	candidate: {
		...release,
		revision: "new",
		version: "2.0",
		promotionId: "promotion",
	},
};
const point = { value: 0, unit: "1", traffic: 2, attributes: {}, atMs: 60000 };
const ctx = { tenant: "one", now: () => point.atMs };
function exporter(http: HttpTransport) {
	return { endpoint: "https://collector.example", http };
}

describe("release monitor", () => {
	it("requires complete matching evidence and links only the trusted deployment to promotion spans", async () => {
		const monitor = createReleaseMonitor({ ...service, deployment });
		for (let i = 1; i <= 5; i++) {
			const atMs = i * 60000;
			const clock = { ...ctx, now: () => atMs };
			expect(await monitor.baseline({ ...point, atMs }, clock)).toBe(
				"disabled",
			);
			expect(monitor.compare(clock).status).toBe("insufficient");
			await monitor.candidate({ ...point, atMs, value: 0.3 }, clock);
		}
		const complete = { ...ctx, now: () => 300000 };
		const result = monitor.compare(complete);
		expect(result.status).toBe("observed");
		if (result.status !== "observed") return;
		expect(result.pairs).toHaveLength(5);
		expect(result.pairs[4]).toEqual({
			baselineTraffic: 2,
			candidateTraffic: 2,
			atMs: 300000,
			baseline: 0,
			candidate: 0.3,
		});
		expect(result.candidate).toMatchObject({
			[R.trace]: promotionTraceId("promotion"),
			[R.span]: promotionSpanId("promotion", "camp"),
			[R.revision]: "new",
			[R.region]: "us-west-1",
			[R.ciRun]: "42",
		});
		expect(result.baseline[R.revision]).toBe("old");
		expect(monitor.compare({ ...complete, tenant: "two" }).status).toBe(
			"denied",
		);
		expect(monitor.compare({ ...ctx, now: () => 360000 }).status).toBe(
			"insufficient",
		);
	});
	it("rejects unbound, skewed, incompatible, repeated and unscoped observations before export", async () => {
		const monitor = createReleaseMonitor({ ...service, deployment });
		expect(await monitor.baseline(point, { ...ctx, tenant: "two" })).toBe(
			"denied",
		);
		expect(
			await monitor.baseline(
				{ ...point, attributes: { [R.region]: "other" } },
				ctx,
			),
		).toBe("unknown");
		expect(await monitor.baseline({ ...point, traffic: 0 }, ctx)).toBe(
			"no-traffic",
		);
		expect(await monitor.baseline({ ...point, unit: "ms" }, ctx)).toBe(
			"invalid",
		);
		expect(await monitor.baseline(point, { ...ctx, now: () => 90001 })).toBe(
			"stale",
		);
		expect(await monitor.baseline(point, ctx)).toBe("disabled");
		expect(await monitor.baseline(point, ctx)).toBe("duplicate");
		const malformed = createReleaseMonitor({
			...service,
			deployment: {
				...deployment,
				baseline: { ...release, digest: "missing" },
			},
		});
		expect(await malformed.baseline(point, ctx)).toBe("unknown");
		expect(malformed.compare(ctx).status).toBe("unknown");
	});
	it("separates layers on the collector resource without copying identifiers into measurement labels", async () => {
		const payloads: string[] = [];
		const otlp = exporter(async (request) => {
			payloads.push(String(request.body));
			return { status: 200, headers: {}, body: "{}" };
		});
		for (const signal of [
			{ layer: "application", metric: "errors" },
			{ layer: "infrastructure", metric: "health" },
			{ layer: "control", metric: "deployment" },
		] as const) {
			const monitor = createReleaseMonitor({
				...service,
				...signal,
				deployment,
				exporter: otlp,
			});
			expect(await monitor.candidate(point, ctx)).toBe("exported");
			const payload = JSON.parse(payloads.pop() ?? "{}").resourceMetrics[0];
			expect(payload.resource.attributes).toEqual(
				expect.arrayContaining([
					{ key: R.layer, value: { stringValue: signal.layer } },
					{ key: R.revision, value: { stringValue: "new" } },
				]),
			);
			expect(
				payload.scopeMetrics[0].metrics[0].gauge.dataPoints[0].attributes,
			).toEqual([]);
		}
		const basic = createReleaseMonitor({ ...service, exporter: otlp });
		expect(await basic.candidate(point, ctx)).toBe("exported");
		expect(payloads[0]).not.toContain(R.revision);
		expect(basic.compare(ctx).status).toBe("unknown");
	});
	it.each([
		[403, "{}", "refused"],
		[429, "{}", "unavailable"],
		[200, '{"partialSuccess":{"rejectedDataPoints":"1"}}', "partial"],
	] as const)(
		"reports exporter degradation for %s without throwing",
		async (status, body, condition) => {
			const monitor = createReleaseMonitor({
				...service,
				deployment,
				exporter: exporter(async () => ({ status, headers: {}, body })),
			});
			expect(await monitor.candidate(point, ctx)).toBe(condition);
		},
	);
	it("caps concurrent exports and redacts transport exceptions", async () => {
		const monitor = createReleaseMonitor({
			...service,
			deployment,
			exporter: exporter(async () => {
				throw new Error("private");
			}),
		});
		const first = monitor.candidate(point, ctx);
		expect(
			await monitor.candidate(
				{ ...point, atMs: 120000 },
				{ ...ctx, now: () => 120000 },
			),
		).toBe("busy");
		expect(await first).toBe("unavailable");
	});
});

it("joins bounded trace and log metadata without copying payloads or accepting a foreign cursor scope", () => {
	const investigation = createReleaseInvestigation(
		{ ...service, deployment },
		"sre",
		"orders",
	);
	const traceId = "a".repeat(32);
	const spanId = "b".repeat(16);
	const parent = {
		traceId,
		spanId,
		startMs: 1000,
		endMs: 60000,
		status: "ok",
		attributes: { password: "synthetic-private" },
	} as const;
	const child = {
		...parent,
		parentSpanId: spanId,
		spanId: "c".repeat(16),
		startMs: 2000,
	};
	const log = {
		traceId,
		spanId: child.spanId,
		endMs: 60000,
		severity: "error",
		body: "synthetic-private",
	} as const;
	investigation.application(parent, ctx);
	investigation.dependency(child, ctx);
	investigation.dependency(log, ctx);
	const reader = { ...ctx, subject: "sre" };
	const query = { traceId, after: 0, fromMs: 0, toMs: 60000 };
	const page = investigation.search(query, reader);
	expect(page.status).toBe("sampled");
	if (page.status !== "sampled") return;
	expect(page.rows).toMatchObject([
		{ service: "checkout", durationMs: 59000 },
		{ service: "orders", parent: spanId },
		{ severity: "error" },
	]);
	expect(JSON.stringify(page)).not.toContain("synthetic-private");
	expect(
		investigation.search({ ...query, after: 1 }, { ...reader, tenant: "other" })
			.status,
	).toBe("denied");
	expect(
		investigation.search(query, { ...reader, signal: AbortSignal.abort() })
			.status,
	).toBe("denied");
	expect(investigation.search({ ...query, toMs: 400000 }, reader).status).toBe(
		"invalid",
	);
	for (let i = 0; i < 18; i++) investigation.dependency(log, ctx);
	expect(investigation.search(query, reader)).toMatchObject({
		more: true,
		rows: expect.any(Array),
	});
	expect(investigation.application(parent, { ...ctx, now: () => 120000 })).toBe(
		"skew",
	);
	expect(
		investigation.search(
			{ fromMs: 900000, toMs: 960000, after: 0 },
			{ ...reader, now: () => 960000 },
		),
	).toMatchObject({ truncated: true, status: "unknown" });
	investigation.clear();
	expect(investigation.search(query, reader).status).toBe("unknown");
});

it("delivers sustained breach, recovery and missing alerts independently of reasoning with scoped MCP pages", async () => {
	const alerts: string[] = [];
	const watch = createReleaseWatch(
		{ ...service, deployment },
		{
			limit: 0.05,
			severity: "ticket",
			subject: "sre",
			cwd: "/work",
			maintenance: (now) => now === 14 * 60000,
			notify: async (transition, severity) => {
				alerts.push(`${transition}-${severity}`);
			},
		},
	);
	for (let i = 1; i <= 20; i++) {
		const atMs = i * 60000;
		const clock = { tenant: "one", now: () => atMs };
		if (i <= 13) {
			await watch.baseline({ ...point, atMs }, clock);
			await watch.candidate(
				{ ...point, atMs, value: i === 1 || (i >= 6 && i <= 8) ? 0.1 : 0 },
				clock,
			);
		}
		if (i < 5) continue;
		const delivery = watch.evaluate(clock);
		expect(await watch.evaluate(clock)).toBe("duplicate");
		await delivery;
	}
	expect(alerts).toEqual([
		"breach-ticket",
		"recovered-ticket",
		"missing-ticket",
		"escalated-page",
	]);
	const request = {
		subject: "sre",
		tenant: "one",
		cwd: "/work",
		camp: "camp",
		after: 0,
		limit: 2,
		signal: new AbortController().signal,
	};
	const page = await watch.health(request);
	expect(page.more).toBe(true);
	expect(page.rows).toHaveLength(2);
	expect(page.rows[0]?.evidence).toMatch(/^[0-9a-f]{64}$/);
	await expect(
		watch.health({ ...request, camp: "elsewhere" }),
	).rejects.toThrow();
	await expect(
		watch.health({ ...request, signal: AbortSignal.abort() }),
	).rejects.toThrow();
});

it("probes both cohorts and delivers OTLP and independent alerts to isolated receivers without inference", async () => {
	const alerts: string[] = [];
	const metrics: string[] = [];
	let status = 200;
	let probes = 0;
	const server = createServer(async (req, res) => {
		if (req.method === "HEAD") {
			probes++;
			res.writeHead(req.url === "/health/prior" ? 204 : status).end();
			return;
		}
		let body = "";
		req.setEncoding("utf8");
		for await (const chunk of req) body += chunk;
		if (req.url === "/v1/metrics") metrics.push(body);
		else if (req.url === "/alerts") alerts.push(body);
		else return res.writeHead(404).end();
		res.end("{}");
	});
	server.listen(0, "127.0.0.1");
	try {
		await once(server, "listening");
		const address = server.address();
		if (!address || isText(address)) throw Error("No loopback");
		const http: HttpTransport = async ({
			url,
			method,
			headers,
			body,
			timeoutMs,
		}) => {
			const response = await fetch(
				`http://127.0.0.1:${address.port}${new URL(url).pathname}`,
				{
					method,
					headers,
					body,
					redirect: "manual",
					signal: AbortSignal.timeout(timeoutMs),
				},
			);
			return {
				status: response.status,
				headers: {},
				body: await response.text(),
			};
		};
		const route = {
			http,
			baseline: "https://target.example/health/prior",
			candidate: "https://target.example/health/new",
			egress: {
				allowedHosts: ["target.example"],
				allowedPathPrefixes: ["/health/"],
				maxTimeoutMs: 2000,
				maxResponseBytes: 1024,
			},
		};
		const options = { ...service, deployment, exporter: exporter(http) };
		const policy: Parameters<typeof createAvailabilityProbe>[1] = {
			limit: 0.99,
			severity: "ticket",
			subject: "sre",
			cwd: "/app",
			maintenance: (ms) => ms < 300000,
			notify: async (transition, severity, evidence) => {
				await http({
					url: "https://alerts.example/alerts",
					method: "POST",
					headers: {},
					body: JSON.stringify({ transition, severity, evidence }),
					timeoutMs: 2000,
					maxResponseBytes: 1024,
				});
			},
		};
		expect(() =>
			createAvailabilityProbe(options, policy, {
				...route,
				candidate: "https://other.example/health/new",
			}),
		).toThrow();
		const probe = createAvailabilityProbe(options, policy, route);
		expect(await probe.tick({ ...ctx, tenant: "other" })).toBe("denied");
		for (let minute = 1; minute <= 15; minute++) {
			status = minute === 15 ? 403 : minute >= 6 && minute <= 9 ? 503 : 200;
			const clock = { ...ctx, now: () => minute * 60000 };
			const tick = probe.tick(clock);
			expect(await probe.tick(clock)).toBe("duplicate");
			expect(await tick).toMatchObject({
				baseline: "exported",
				candidate: minute === 15 ? "unknown" : "exported",
			});
		}
		expect(probes).toBe(30);
		expect(metrics).toHaveLength(29);
		expect(
			metrics.every((body) => body.includes("hobo.infrastructure.health")),
		).toBe(true);
		expect(alerts.map((body) => JSON.parse(body).transition)).toEqual([
			"breach",
			"recovered",
			"missing",
		]);
		expect(alerts.join("")).not.toContain("target.example");
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

const burn = {
	objective: 0.99,
	multiple: 30,
	shortMinutes: 3,
	longMinutes: 10,
};

function burnFixture(environment = "production", health = false) {
	const deliveries: {
		transition: string;
		severity: string;
		evidence: string;
	}[] = [];
	const options = health
		? {
				...service,
				environment,
				deployment,
				layer: "infrastructure" as const,
				metric: "health" as const,
			}
		: { ...service, environment, deployment };
	const policy = {
		limit: health ? 0.99 : 0.01,
		burn,
		severity: "ticket" as const,
		subject: "sre",
		cwd: "/work",
		maintenance: (now: number) => now === 15 * 60000,
		notify: async (transition: string, severity: string, evidence: string) => {
			deliveries.push({ transition, severity, evidence });
		},
	};
	const watch = createReleaseWatch(options, policy);
	async function tick(
		minute: number,
		condition: "good" | "bad" | "absent" | "idle" = "good",
		evaluate = true,
	) {
		const atMs = minute * 60000;
		const clock = { tenant: "one", now: () => atMs };
		const good = health ? 1 : 0;
		await watch.baseline({ ...point, atMs, value: good }, clock);
		if (condition !== "absent") {
			const status = await watch.candidate(
				{
					...point,
					atMs,
					value: condition === "bad" ? 0.2 : good,
					traffic: condition === "idle" ? 0 : 2,
				},
				clock,
			);
			if (condition === "idle") expect(status).toBe("no-traffic");
		}
		if (minute < 5 || !evaluate) return;
		const [result, duplicate] = await Promise.all([
			watch.evaluate(clock),
			watch.evaluate(clock),
		]);
		expect(duplicate).toBe("duplicate");
		return result;
	}
	return { tick, deliveries, policy, options };
}

it("requires both burn windows, suppresses maintenance and recovers only after clean samples", async () => {
	const { tick, deliveries } = burnFixture();
	for (let i = 1; i <= 11; i++) await tick(i, i === 1 ? "bad" : "good");
	for (let i = 12; i <= 15; i++)
		expect(await tick(i, "bad")).toBe("suppressed");
	expect(deliveries).toEqual([]);
	expect(await tick(16, "bad")).toBe("breach");
	for (let i = 17; i <= 20; i++) expect(await tick(i)).toBe("suppressed");
	expect(await tick(21)).toBe("recovered");
	expect(deliveries.map((d) => d.transition)).toEqual(["breach", "recovered"]);
});

it("separates escalated availability loss, telemetry loss and no traffic by environment", async () => {
	const production = burnFixture("prod", true);
	const staging = burnFixture("stage", true);
	for (const { tick, deliveries } of [production, staging]) {
		for (let i = 1; i <= 16; i++) await tick(i, i >= 7 ? "bad" : "good");
		expect(await tick(17, "absent")).toBe("missing");
		for (let i = 18; i < 27; i++) expect(await tick(i)).toBe("suppressed");
		expect(await tick(27)).toBe("recovered");
		expect(await tick(28, "idle")).toBe("missing");
		expect(deliveries.map((d) => [d.transition, d.severity])).toEqual([
			["breach", "ticket"],
			["escalated", "page"],
			["missing", "ticket"],
			["recovered", "ticket"],
			["missing", "ticket"],
		]);
	}
	expect(
		new Set(
			[...production.deliveries, ...staging.deliveries].map((d) => d.evidence),
		).size,
	).toBe(10);
});

it("withholds a long-window-only spike and refuses to bridge gaps beyond retained samples", async () => {
	const { tick, deliveries } = burnFixture();
	for (let i = 1; i <= 10; i++) await tick(i, i <= 6 ? "bad" : "good");
	expect(deliveries).toEqual([]);
	for (let i = 11; i <= 15; i++) await tick(i, "good", false);
	expect(await tick(16)).toBe("missing");
});

it("rejects unbounded, inverted and unreachable burn thresholds before collection", () => {
	const { options, policy } = burnFixture();
	for (const invalid of [
		{ objective: 1 },
		{ objective: 0 },
		{ multiple: NaN },
		{ multiple: 1 },
		{ multiple: 101 },
		{ shortMinutes: 1 },
		{ shortMinutes: 10 },
		{ longMinutes: 4 },
		{ longMinutes: 10.2 },
		{ longMinutes: 1441 },
	]) {
		expect(() =>
			createReleaseWatch(options, { ...policy, burn: { ...burn, ...invalid } }),
		).toThrow(RangeError);
	}
});

it("provides separate SLOs and suppresses an isolated outlier after warm-up", async () => {
	const objectives = new Map(CD_SLOS.map((slo) => [slo.name, slo]));
	for (const name of [
		"release-availability",
		"release-errors",
		"release-latency",
		"release-saturation",
		"reconcile-convergence",
		"collection-freshness",
	]) {
		expect(objectives.get(name)?.windowMs).toBe(28 * 86400000);
	}
	const { tick, deliveries } = burnFixture();
	for (let i = 1; i <= 25; i++) await tick(i, i === 12 ? "bad" : "good");
	expect(deliveries).toEqual([]);
});
