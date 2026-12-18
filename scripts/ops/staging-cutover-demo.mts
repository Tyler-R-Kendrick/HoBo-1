/**
 * Phase-5 staging demo: the budget-pressured zero-downtime backend swap on a
 * real edge — the same control loop + progressive cutover that passes the
 * loopback E2E, with ONLY the adapter binding changed (transparency is proven
 * by swapping adapters, not code).
 *
 * Providers:
 *   --provider=simple      loopback rehearsal (always available; self-hosts
 *                          two HTTP backends and a routing proxy)
 *   --provider=vercel      Vercel Rolling Release canary (credential-gated)
 *   --provider=cloudflare  Cloudflare LB pools (credential-gated)
 *
 * Credential gates (fail closed, exit 2 — nothing is stubbed or simulated):
 *   vercel:      VERCEL_TOKEN, VERCEL_PROJECT, VERCEL_DEPLOYMENT_A/B,
 *                HOBO_STAGING_PROBE_URL
 *   cloudflare:  CLOUDFLARE_API_TOKEN, CLOUDFLARE_ZONE_ID,
 *                CLOUDFLARE_ACCOUNT_ID, HOBO_STAGING_BACKEND_A/B,
 *                HOBO_STAGING_PROBE_URL
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import process from "node:process";
import { checkoutApplication } from "../../examples/try-site/checkout/application.js";
import {
	allowDecision,
	type PolicyDecision,
	parseTenantId,
	type RoutingPlan,
	type RoutingPlanId,
	type TrafficRoutingPort,
} from "../../packages/internal/core/kernel/src/index.js";
import {
	createRoutingControlLoop,
	type RoutingTopology,
	synthesizeRoutingPlan,
} from "../../packages/internal/core/stations/src/index.js";
import { scopedBudgetSignalUpdate } from "../../packages/internal/economics/broker/src/budget-signal-admission.js";
import { foldBudgetSignals } from "../../packages/internal/economics/broker/src/budget-signals.js";
import { decideCandidateDispatch } from "../../packages/internal/economics/dispatcher/dist/dispatcher.js";
import {
	createCloudflareTrafficRouting,
	createSimpleTrafficRouting,
	createVercelTrafficRouting,
} from "../../packages/internal/providers/runtime/connectivity/src/index.js";

interface CliOptions {
	provider: "simple" | "vercel" | "cloudflare";
	probeIntervalMs: number;
	probesPerStep: number;
	failCanary: boolean;
	evidenceDir: string;
}

function parseCli(): CliOptions {
	const args = new Map<string, string>();
	for (const raw of process.argv.slice(2)) {
		const match = /^--([^=]+)(?:=(.*))?$/u.exec(raw);
		const flag = match?.[1];
		if (match !== null && flag !== undefined)
			args.set(flag, match[2] ?? "true");
	}
	// SAFETY: assertion to `t("provider") ?? process.env.HOBO_STAGING_PROVIDER ?? "simple") as CliOptions["provider"]; if (!` is required at this boundary.
	const provider = (args.get("provider") ??
		process.env.HOBO_STAGING_PROVIDER ??
		"simple") as CliOptions["provider"];
	if (!["simple", "vercel", "cloudflare"].includes(provider)) {
		fail(`unknown --provider=${provider} (simple | vercel | cloudflare)`, 1);
	}
	const probeIntervalMs = Number(args.get("probe-interval-ms") ?? "1000");
	const probesPerStep = Number(args.get("probes-per-step") ?? "2");
	if (
		!Number.isInteger(probeIntervalMs) ||
		probeIntervalMs < 1 ||
		probeIntervalMs > 10_000 ||
		!Number.isInteger(probesPerStep) ||
		probesPerStep < 2 ||
		probesPerStep > 120
	)
		fail("probe interval or sample count is outside the supported range", 1);
	const failCanary = args.has("fail-canary");
	if (provider !== "simple" && (args.has("probes-per-step") || failCanary)) {
		fail("fixture probe options require the loopback rehearsal", 1);
	}
	return {
		provider,
		probeIntervalMs,
		probesPerStep,
		failCanary,
		evidenceDir:
			args.get("evidence-dir") ?? path.join(".hobo", "staging-cutover"),
	};
}

function fail(message: string, code: number): never {
	console.error(`staging-cutover-demo: ${message}`);
	process.exit(code);
}

function requireEnv(name: string, gate: string[]): string {
	const value = process.env[name]?.trim();
	if (!value) gate.push(name);
	return value ?? "";
}

const tenantId = parseTenantId("tenant-staging");
const budgetScope = {
	tenantId,
	budgetId: "hosting",
	periodId: "manual-1",
	policyRevision: "r1",
};

function policyDecision(service: string): PolicyDecision {
	return allowDecision("staging-policy", {
		subject: { identity: "staging-operator", tenantId, tags: [] },
		action: "routing.plan",
		resource: { kind: "service", id: service, tenantId },
	});
}

interface ProbeSample {
	at: string;
	status: number | "error";
	ms: number;
	version?: "A" | "B";
	percent?: number;
}

function startUptimeProbe(
	url: string,
	intervalMs: number,
	rehearsal?: { percent: () => number },
) {
	const samples: ProbeSample[] = [];
	let running = true;
	const worker = (async () => {
		while (running) {
			const startedAt = Date.now();
			const percent = rehearsal?.percent();
			try {
				const response = await fetch(url, {
					redirect: rehearsal ? "error" : "follow",
					signal: AbortSignal.timeout(5_000),
					...(rehearsal && {
						headers: { "x-hobo-fixture-sample": String(samples.length) },
					}),
				});
				const body = await response.text();
				const version =
					body === "Hello from A!"
						? "A"
						: body === "Hello from B!"
							? "B"
							: undefined;
				const sample: ProbeSample = {
					at: new Date(startedAt).toISOString(),
					status: response.status,
					ms: Date.now() - startedAt,
				};
				if (version) sample.version = version;
				if (percent !== undefined) sample.percent = percent;
				samples.push(sample);
			} catch {
				const sample: ProbeSample = {
					at: new Date(startedAt).toISOString(),
					status: "error",
					ms: Date.now() - startedAt,
				};
				if (percent !== undefined) sample.percent = percent;
				samples.push(sample);
			}
			const elapsed = Date.now() - startedAt;
			if (elapsed < intervalMs) {
				await new Promise((resolve) =>
					setTimeout(resolve, intervalMs - elapsed),
				);
			}
		}
	})();
	return {
		stop: async () => {
			running = false;
			await worker;
			return samples;
		},
	};
}

function listen(server: Server): Promise<string> {
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			// SAFETY: assertion to `ddress() as AddressInfo; res` is required at this boundary.
			const { port } = server.address() as AddressInfo;
			resolve(`http://127.0.0.1:${port}`);
		});
	});
}

function isProbeNumber(value: string | string[] | undefined): value is string {
	return (
		Object.prototype.toString.call(value) === "[object String]" &&
		/^[0-9]{1,8}$/u.test(String(value))
	);
}

interface ProviderBinding {
	port: TrafficRoutingPort;
	topology: RoutingTopology;
	probeUrl: string;
	fromBackendId: string;
	toBackendId: string;
	healthGate: () => Promise<boolean>;
	localSeed?: RoutingPlan;
	localRestoration?: () => Promise<boolean>;
	cleanup: () => Promise<void>;
}

/** Loopback rehearsal: self-hosted backends + a routing proxy. */
async function bindSimple(_cli: CliOptions): Promise<ProviderBinding> {
	const checkout = checkoutApplication.entrypoint("web")?.();
	if (!checkout) throw new Error("Checkout requires its web entry point");
	const backend = (version: string) =>
		createServer(async (req, res) => {
			const response = checkout(
				new Request(new URL(req.url ?? "/", "http://checkout.invalid"), {
					method: req.method ?? "GET",
				}),
				version,
			);
			res.statusCode = response.status;
			res.end(await response.text());
		});
	const backendA = backend("A");
	const backendB = backend("B");
	const backendAUrl = `${await listen(backendA)}/checkout`;
	const backendBUrl = `${await listen(backendB)}/checkout`;

	const port = createSimpleTrafficRouting();
	let activePlanId: RoutingPlanId | undefined;
	const routedPort: TrafficRoutingPort & {
		select: typeof port.select;
	} = {
		...port,
		apply: async (plan: RoutingPlan) => {
			const result = await port.apply(plan);
			activePlanId = plan.planId;
			return result;
		},
		status: port.status.bind(port),
		revoke: port.revoke.bind(port),
		select: port.select.bind(port),
	};

	const proxy = createServer(async (req, res) => {
		try {
			if (!activePlanId) throw new Error("no active routing plan");
			const sample = req.headers["x-hobo-fixture-sample"];
			const backend = port.select(
				activePlanId,
				isProbeNumber(sample) ? sample : (req.url ?? "/"),
			);
			if (!backend?.endpoint) throw new Error("no routable backend");
			const upstream = await fetch(backend.endpoint);
			res.statusCode = upstream.status;
			res.end(await upstream.text());
		} catch (error) {
			res.statusCode = 502;
			res.end(String(error));
		}
	});
	const probeUrl = `${await listen(proxy)}/checkout`;

	const topology: RoutingTopology = {
		service: "staging-site",
		costRouting: "stateless",
		tenantId,
		stationId: "station:staging",
		backends: [
			{
				id: "backend:a",
				service: "staging-site",
				endpoint: backendAUrl,
				healthy: true,
			},
			{
				id: "backend:b",
				service: "staging-site",
				endpoint: backendBUrl,
				healthy: true,
			},
		],
	};

	// Seed 100% on the incumbent.
	const seed = synthesizeRoutingPlan({
		topology: {
			...topology,
			backends: topology.backends
				.filter((backend) => backend.id === "backend:a")
				.map((backend) => ({ ...backend, weight: 100 })),
		},
		policyDecision: policyDecision(topology.service),
		planId: "plan:staging-site:seed",
		weightStrategy: "static",
	});
	if (seed.kind !== "plan") fail("seed plan denied", 1);
	await routedPort.apply(seed.plan);

	return {
		port: routedPort,
		topology,
		probeUrl,
		fromBackendId: "backend:a",
		toBackendId: "backend:b",
		localSeed: seed.plan,
		localRestoration: async () => (await fetch(backendAUrl)).ok,
		healthGate: async () => {
			const probe = await fetch(backendBUrl);
			return probe.status === 200;
		},
		cleanup: async () => {
			for (const server of [proxy, backendA, backendB]) {
				await new Promise((resolve) => server.close(resolve));
			}
		},
	};
}

/** Vercel Rolling Release: weighted canary between two mapped deployments. */
async function bindVercel(): Promise<ProviderBinding> {
	const gate: string[] = [];
	const token = requireEnv("VERCEL_TOKEN", gate);
	const project = requireEnv("VERCEL_PROJECT", gate);
	const deploymentA = requireEnv("VERCEL_DEPLOYMENT_A", gate);
	const deploymentB = requireEnv("VERCEL_DEPLOYMENT_B", gate);
	const probeUrl = requireEnv("HOBO_STAGING_PROBE_URL", gate);
	if (gate.length > 0) {
		fail(
			`vercel staging lane is credential-gated; missing env: ${gate.join(", ")}`,
			2,
		);
	}
	const teamId = process.env.VERCEL_TEAM_ID?.trim();
	const deployments = {
		"backend:a": deploymentA,
		"backend:b": deploymentB,
	};
	const port = createVercelTrafficRouting(
		teamId !== undefined && teamId !== ""
			? {
					token,
					projectIdOrName: project,
					teamId,
					deploymentIdsByBackend: deployments,
				}
			: {
					token,
					projectIdOrName: project,
					deploymentIdsByBackend: deployments,
				},
	);
	const topology: RoutingTopology = {
		service: "staging-site",
		tenantId,
		stationId: "station:staging",
		backends: [
			{
				id: "backend:a",
				service: "staging-site",
				endpoint: probeUrl,
				healthy: true,
			},
			{
				id: "backend:b",
				service: "staging-site",
				endpoint: probeUrl,
				healthy: true,
			},
		],
	};
	return {
		port,
		topology,
		probeUrl,
		fromBackendId: "backend:a",
		toBackendId: "backend:b",
		healthGate: async () => {
			const probe = await fetch(probeUrl, { redirect: "follow" });
			return probe.status === 200;
		},
		cleanup: async () => {},
	};
}

/** Cloudflare LB pools with per-step pool health observation. */
async function bindCloudflare(): Promise<ProviderBinding> {
	const gate: string[] = [];
	const apiToken = requireEnv("CLOUDFLARE_API_TOKEN", gate);
	const zoneId = requireEnv("CLOUDFLARE_ZONE_ID", gate);
	const accountId = requireEnv("CLOUDFLARE_ACCOUNT_ID", gate);
	const backendA = requireEnv("HOBO_STAGING_BACKEND_A", gate);
	const backendB = requireEnv("HOBO_STAGING_BACKEND_B", gate);
	const probeUrl = requireEnv("HOBO_STAGING_PROBE_URL", gate);
	if (gate.length > 0) {
		fail(
			`cloudflare staging lane is credential-gated; missing env: ${gate.join(", ")}`,
			2,
		);
	}
	const port = createCloudflareTrafficRouting({
		apiToken,
		zoneId,
		accountId,
		healthChecksConfigured: true,
	});
	const topology: RoutingTopology = {
		service: "staging-site",
		tenantId,
		stationId: "station:staging",
		backends: [
			{
				id: "backend:a",
				service: "staging-site",
				endpoint: backendA,
				healthy: true,
			},
			{
				id: "backend:b",
				service: "staging-site",
				endpoint: backendB,
				healthy: true,
			},
		],
	};
	return {
		port,
		topology,
		probeUrl,
		fromBackendId: "backend:a",
		toBackendId: "backend:b",
		healthGate: async () => {
			const probe = await fetch(probeUrl, { redirect: "follow" });
			return probe.status === 200;
		},
		cleanup: async () => {},
	};
}

async function main(): Promise<void> {
	const cli = parseCli();
	const binding =
		cli.provider === "simple"
			? await bindSimple(cli)
			: cli.provider === "vercel"
				? await bindVercel()
				: await bindCloudflare();

	const facts: { type: string; data: unknown }[] = [];
	let activePercent = 0;
	let failedAt: number | undefined;
	let restoredAt: number | undefined;
	const localSeed = binding.localSeed;
	const restoreLocal = binding.localRestoration;
	const checkpoint = path.join(
		cli.evidenceDir,
		`local-checkout-${randomUUID()}.json`,
	);
	const loopbackEndpoints = new Set(
		binding.topology.backends.map((backend) => backend.endpoint),
	);
	if (localSeed) mkdirSync(cli.evidenceDir, { recursive: true });
	const localScope: Partial<Parameters<typeof createRoutingControlLoop>[0]> =
		localSeed
			? {
					admitBudgetSignal: scopedBudgetSignalUpdate,
					ledgerView: () => ({
						view: "CreditLedgerView",
						seq: 0,
						accounts: [],
					}),
					persistState: async (state) => {
						const temporary = `${checkpoint}.tmp`;
						writeFileSync(temporary, JSON.stringify(state), {
							mode: 0o600,
							flush: true,
						});
						renameSync(temporary, checkpoint);
					},
					beforeApply: async (plan) => {
						if (
							plan.backends.some(
								(backend) => !loopbackEndpoints.has(backend.endpoint),
							)
						) {
							throw new Error(
								"Loopback rehearsal refused a target outside the fixture",
							);
						}
					},
				}
			: {};

	const loop = createRoutingControlLoop({
		budgetScope,
		...localScope,
		dispatch: decideCandidateDispatch,
		topology: binding.topology,
		policyDecision: policyDecision(binding.topology.service),
		costModel: [
			{ backendId: binding.fromBackendId, listUnitCost: 0.05 },
			{ backendId: binding.toBackendId, listUnitCost: 0.01 },
		],
		port: binding.port,
		stability: { cooldownSeconds: 300 },
		incumbentBackendId: binding.fromBackendId,
		units: 100,
		cutover: {
			rampSteps: [10, 50, 100],
			...(localSeed &&
				restoreLocal && {
					precondition: {
						validation: { status: "validated" },
						mechanism: "weighted",
						incumbentPlanId: localSeed.planId,
						incumbentPlan: localSeed,
					},
					restorationHealthGate: async ({ backendId, plan }) => {
						const healthy = await restoreLocal();
						if (healthy && cli.failCanary) {
							activePercent = 0;
							restoredAt = performance.now();
						}
						return {
							healthy,
							observedAt: new Date().toISOString(),
							observationId: randomUUID(),
							backendId,
							planId: plan.planId,
						};
					},
				}),
			healthGate: async ({ backendId, plan, percent }) => {
				activePercent = percent;
				// Let live probe traffic interleave with every ramp stage.
				await new Promise((resolve) =>
					setTimeout(
						resolve,
						Math.max(cli.probeIntervalMs * cli.probesPerStep, 100),
					),
				);
				const injectedFailure = cli.failCanary && percent === 50;
				if (injectedFailure) failedAt ??= performance.now();
				return {
					healthy: !injectedFailure && (await binding.healthGate()),
					observedAt: new Date().toISOString(),
					observationId: randomUUID(),
					backendId,
					planId: plan.planId,
				};
			},
		},
		onFact: (fact) => {
			facts.push({ type: fact.type, data: fact.data });
			console.log(`  fact: ${fact.type}`);
		},
	});

	console.log(
		`staging-cutover-demo: provider=${cli.provider} probe=${binding.probeUrl} interval=${cli.probeIntervalMs}ms`,
	);
	const probe = startUptimeProbe(
		binding.probeUrl,
		cli.probeIntervalMs,
		cli.provider === "simple" ? { percent: () => activePercent } : undefined,
	);
	const startedAt = new Date().toISOString();
	let outcome: Awaited<ReturnType<typeof loop.handleSignal>>;
	let samples: ProbeSample[];
	try {
		await new Promise((resolve) =>
			setTimeout(resolve, Math.max(cli.probeIntervalMs * 3, 150)),
		);
		const [, crossing] = foldBudgetSignals(
			[{ type: "meter.UsageRecorded", data: { ...budgetScope, costUsd: 80 } }],
			{ budgetUsd: 100, thresholds: [0.8], identity: budgetScope },
		).signals;
		if (!crossing) throw new Error("expected a budget crossing");
		outcome = await loop.handleSignal({ kind: "budget", fact: crossing });
		await new Promise((resolve) =>
			setTimeout(resolve, Math.max(cli.probeIntervalMs * 3, 150)),
		);
	} finally {
		samples = await probe.stop();
		await binding.cleanup();
	}

	const failures = samples.filter((sample) => sample.status !== 200);
	const exposure = [0, 10, 50, 100].map((percent) => {
		const stage = samples.filter((sample) => sample.percent === percent);
		return {
			percent,
			samples: stage.length,
			versionA: stage.filter((sample) => sample.version === "A").length,
			versionB: stage.filter((sample) => sample.version === "B").length,
			failures: stage.filter((sample) => sample.status !== 200).length,
		};
	});
	const recoveryMs =
		failedAt !== undefined && restoredAt !== undefined
			? Math.round(restoredAt - failedAt)
			: null;
	const verdict = {
		provider: cli.provider,
		...(cli.failCanary && {
			fault: { kind: "synthetic-readiness-failure", percent: 50 },
			recoveryMs,
		}),
		...(cli.provider === "simple" && {
			execution: "loopback-checkout",
			billedMicros: null,
			exposure,
		}),
		startedAt,
		finishedAt: new Date().toISOString(),
		outcome: outcome.action,
		...("reasons" in outcome && {
			reasonCodes: outcome.reasons.map((reason) => reason.code),
		}),
		incumbent: loop.incumbent(),
		probe: {
			url: binding.probeUrl,
			intervalMs: cli.probeIntervalMs,
			total: samples.length,
			failed: failures.length,
			successRate:
				samples.length === 0
					? 0
					: (samples.length - failures.length) / samples.length,
		},
		facts,
		samples,
	};

	mkdirSync(cli.evidenceDir, { recursive: true });
	const evidencePath = path.join(
		cli.evidenceDir,
		`${startedAt.replace(/[:.]/gu, "-")}-${cli.provider}.json`,
	);
	writeFileSync(evidencePath, `${JSON.stringify(verdict, null, "\t")}\n`);
	console.log(`evidence: ${evidencePath}`);
	console.log(
		`probe: ${verdict.probe.total} samples, ${verdict.probe.failed} failed (${(verdict.probe.successRate * 100).toFixed(2)}%)`,
	);

	if (cli.failCanary) {
		if (
			outcome.action !== "rolled-back" ||
			loop.incumbent() !== binding.fromBackendId ||
			recoveryMs === null ||
			recoveryMs > 60_000 ||
			samples.some((sample) => sample.percent === 100)
		) {
			fail(
				"canary recovery did not restore the incumbent within 60 seconds",
				3,
			);
		}
		console.log(
			`staging-cutover-demo: recovered from the failed local canary in ${recoveryMs} ms`,
		);
		return;
	}
	if (outcome.action !== "reapplied") {
		fail(`swap did not complete: ${outcome.action}`, 3);
	}
	if (failures.length > 0) {
		fail(
			`${failures.length}/${samples.length} probe samples failed during the swap`,
			4,
		);
	}
	console.log(
		`staging-cutover-demo: SUCCESS — ${loop.incumbent()} now serves 100% with zero probe failures`,
	);
}

await main();
