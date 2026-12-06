import { spawn } from "node:child_process";
import { createSecretKey } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import {
	createServer as createHttpServer,
	request as httpRequest,
} from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";
import { Namespace, NamespaceProvider, Providers } from "@alchemy.run/rivet";
import { create } from "@bufbuild/protobuf";
import {
	alchemyTarget,
	createAlchemyIacProvider,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import { inMemoryState } from "alchemy/State";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import {
	BudgetLedgerSnapshotSchema,
	BudgetProviderAccountSchema,
	HostingPolicyProofSchema,
	IacTargetLiabilityEvidenceSchema,
	IacUnpricedPolicyProofSchema,
	IacUnpricedScopeProofSchema,
} from "../../../../economics/broker/src/_generated/yard_placement_pb.ts";
import { hostingQuoteDigest } from "../../../../economics/broker/src/budget-authority.ts";
import { createSqliteBudgetAdmissionAuthority } from "../../../../economics/broker/src/budget-sqlite.ts";
import { createIacFinancialServices } from "../../../../economics/broker/src/iac-financial-services.ts";
import { createDirectRoutePort } from "../../../../economics/dispatcher/src/iac-route.ts";
import { createSqliteIacRouteAuthority } from "../../../../economics/dispatcher/src/iac-route-sqlite.ts";
import { rankIacTargets } from "../../../../economics/dispatcher/src/iac-target-routing.ts";
import {
	cloneScenario,
	makeScenario,
	perUnitCharge,
	rehashScenario,
	usage,
	workload,
} from "../../../../economics/pricing/test/fixtures.ts";
import {
	rivetNamespaceBindleMappers,
	rivetNamespaceResourceId,
} from "../src/rivet-namespace.ts";
import {
	routeFixture,
	testOperation,
	testStateOwnership,
} from "./route-fixture.ts";

const require = createRequire(import.meta.url);
const rivetRequire = createRequire(require.resolve("rivetkit"));
const { getEnginePath } = rivetRequire("@rivetkit/engine-cli");
const reservePort = () =>
	new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () =>
			resolve([server.address().port, server]),
		);
	});
const ports = await Promise.all(Array.from({ length: 3 }, reservePort));
const [enginePort, peerPort, metricsPort] = ports.map(([port]) => port);
for (const [, server] of ports)
	await new Promise((resolve) => server.close(resolve));
const token = "local-test-token";
const endpoint = `http://127.0.0.1:${enginePort}`;
const logDirectory = join(process.cwd(), "log");
const objects = join(process.cwd(), "objects");
await mkdir(logDirectory);
await mkdir(objects);
const config = {
	auth: { admin_token: token },
	guard: { host: "127.0.0.1", port: enginePort },
	api_peer: { host: "127.0.0.1", port: peerPort },
	metrics: { host: "127.0.0.1", port: metricsPort },
	topology: {
		datacenter_label: 1,
		datacenters: {
			default: {
				datacenter_label: 1,
				is_leader: true,
				public_url: endpoint,
				peer_url: `http://127.0.0.1:${peerPort}`,
			},
		},
	},
	storage: {
		log_directory: logDirectory,
		auto_provision_partitions: 1,
		balancing: { enabled: false },
		log_shard: {
			max_disk_bytes: 268435456,
			segment_bytes: 16777216,
			preallocate_segments: 1,
		},
		cold_store: { disk_cache_bytes: 0 },
		write_to_cold_after_ms: 500,
		stop_timeout_ms: 1500,
		stop_teardown_ms: 1000,
	},
	object_storage: { primary: { file_system: { path: objects } } },
	telemetry: { enabled: false },
	runtime: {
		worker_shutdown_duration: 1,
		guard_shutdown_duration: 1,
		force_shutdown_duration: 5,
	},
};
const configFile = join(process.cwd(), "engine.json");
await writeFile(configFile, JSON.stringify(config));
const engine = spawn(getEnginePath(), ["--config", configFile], {
	stdio: ["ignore", "pipe", "pipe"],
});
const engineDone = once(engine, "exit");
let engineLog = "";
for (const stream of [engine.stdout, engine.stderr])
	stream.on("data", (chunk) => {
		engineLog = (engineLog + chunk).slice(-12000);
	});
const namespaceName = "hobo-project-test";
async function namespaces(name = namespaceName) {
	const response = await fetch(`${endpoint}/namespaces?name=${name}`, {
		headers: { authorization: `Bearer ${token}` },
		signal: AbortSignal.timeout(2000),
	});
	if (!response.ok)
		throw new Error(`namespace lookup failed: ${response.status}`);
	return (await response.json()).namespaces;
}
try {
	const deadline = Date.now() + 30_000;
	let ready = false;
	while (Date.now() < deadline) {
		if (engine.exitCode !== null || engine.signalCode !== null)
			throw new Error("Rivet engine exited before readiness");
		try {
			await namespaces();
			ready = true;
			break;
		} catch {
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	}
	if (!ready) throw new Error("Rivet namespace API did not become ready");
	const resourceId = rivetNamespaceResourceId("shop", "project");
	const mappers = rivetNamespaceBindleMappers([
		{
			bindleName: "shop",
			resourceName: "project",
			endpoint,
			namespaceName,
			token: Redacted.make(token),
		},
	]);
	const providers = Layer.effect(
		Providers,
		Provider.collection([Namespace]),
	).pipe(
		Layer.provide(NamespaceProvider()),
		Layer.provide(FetchHttpClient.layer),
	);
	const bindle = {
		name: "shop",
		resources: {
			project: {
				kind: "project",
				name: "project",
				stableId: "project:project",
				declaredAllow: [],
				dependsOn: [],
				annotations: [],
			},
		},
		edges: [],
		requirements: {},
		entrypoint: () => undefined,
	};
	const stack = Stack(
		"App",
		{ providers, state: inMemoryState() },
		mapBindleToAlchemy(bindle, mappers, {
			assessRequirements: () => ({ status: "supported" }),
		}).pipe(Effect.map(() => ({}))),
	);
	process.env.ALCHEMY_HOME = join(process.cwd(), "auth");
	let admissions = 0;
	const provider = createAlchemyIacProvider({
		stateOwnership: testStateOwnership,
		stack,
		route: routeFixture().port,
		resolveRoute: ({ requestId }) => ({
			requestId: requestId ?? "logical",
			operation: {
				...testOperation,
				operationId: `sha256:${(requestId === "denied" ? "e" : "f").repeat(64)}`,
			},
		}),
		runtimeLayer: Alchemist.layer(),
		runtimeDirectory: process.cwd(),
		target: alchemyTarget({
			targetId: "target",
			tenantId: "tenant",
			stackName: "App",
			stage: "test",
			programResourceId: "app",
			sourceDigest: `sha256:${"a".repeat(64)}`,
			inventoryEvidenceRef: "inventory",
			resources: [
				{
					resourceId,
					resourceType: "Rivet.Namespace",
					providerId: "rivet",
					providerAccountRef: "account",
					productId: "namespace",
				},
			],
		}),
		financial: {
			assess: (plan) => ({ plan }),
			admit: async (requestId) => {
				if ((await namespaces()).some((row) => row.name === namespaceName))
					throw new Error("namespace existed before admission");
				admissions++;
				if (requestId === "denied")
					return {
						requestId,
						targetId: "target",
						status: "denied",
						code: "BUDGET_DENIED",
						message: "",
						budget: { evaluation: "denied", reservation: "not-created" },
					};
				return {
					requestId,
					targetId: "target",
					status: "admitted",
					code: "",
					message: "",
					budget: { evaluation: "allowed", reservation: "held" },
					reservation: {
						reservationId: `iac:${requestId}`,
						executionDigest: `sha256:${"4".repeat(64)}`,
					},
					requestDigest: `sha256:${"b".repeat(64)}`,
					inventoryHash: `sha256:${"c".repeat(64)}`,
					modelHash: `sha256:${"d".repeat(64)}`,
					quoteHash: `sha256:${"e".repeat(64)}`,
				};
			},
			revalidate: () => true,
			uncertain: () => {},
		},
		composite: {
			proofRef: "host",
			environmentDigest: `sha256:${"b".repeat(64)}`,
			sourceRequirements: [],
			secretFingerprint: {
				key: createSecretKey(Buffer.alloc(32, 23)),
				epoch: "host-key-1",
				proofRef: "host:key",
				verify: () => true,
			},
			verifyEnvironment: () => true,
			verifyPlan: () => true,
		},
	});
	const program = {
		programId: "p",
		deploymentId: "d",
		resourceId: "app",
		provider: "rivet",
		driver: "external",
		action: "apply",
		stackName: "App",
		operationGeneration: "create-1",
	};
	const deniedProgram = { ...program, operationGeneration: "denied-1" };
	const plan = await provider.preview(deniedProgram);
	if (plan.changes !== 1)
		throw new Error("project did not map to one namespace");
	let budgetDenied = false;
	try {
		await provider.applyWithAdmission(deniedProgram, "denied");
	} catch (error) {
		if (error?.code !== "BUDGET_DENIED") throw error;
		budgetDenied = true;
	}
	if (
		!budgetDenied ||
		admissions !== 1 ||
		(await namespaces()).some((row) => row.name === namespaceName)
	)
		throw new Error("denied budget admission created a namespace");
	await provider.preview(program);
	await provider.applyWithAdmission(program, "create");
	if (
		admissions !== 2 ||
		!(await namespaces()).some((row) => row.name === namespaceName)
	)
		throw new Error("admitted namespace was not created on Rivet");
	const unchanged = await provider.preview({
		...program,
		operationGeneration: "inspect-1",
	});
	if (unchanged.changes !== 0 || admissions !== 2)
		throw new Error("existing namespace did not reconcile as unchanged");
	let denied = false;
	try {
		await provider.preview({
			...program,
			action: "destroy",
			operationGeneration: "destroy-1",
		});
	} catch (error) {
		if (error?.code !== "RIVET_NAMESPACE_LIFECYCLE_UNSUPPORTED") throw error;
		denied = true;
	}
	if (
		!denied ||
		admissions !== 2 ||
		!(await namespaces()).some((row) => row.name === namespaceName)
	)
		throw new Error("namespace destruction was not denied before admission");
	const financialName = "hobo-budget-test";
	const now = "2026-01-02T00:00:00Z";
	const end = "2026-01-31T23:59:59Z";
	const authority = createSqliteBudgetAdmissionAuthority({
		path: join(process.cwd(), "budget.sqlite"),
		now: () => now,
		iacPricedSettlementTrust: { verify: () => false },
		unpricedScopeTrust: {
			verify: (proof) => proof.signature === "scope-signature",
			isCurrent: (proof) => proof.signature === "scope-signature",
			settlement: () => false,
		},
		snapshot: create(BudgetLedgerSnapshotSchema, {
			identity: {
				tenantId: "tenant-a",
				budgetId: "hosting",
				periodId: "2026-01",
				policyRevision: "r1",
			},
			limitMicros: 3_000_000,
			observedAt: "2026-01-01T00:00:00Z",
			validUntil: end,
			providerAccounts: [
				create(BudgetProviderAccountSchema, {
					providerAccountId: "account-a",
					limitMicros: 3_000_000,
				}),
			],
		}),
	});
	const routeAuthority = createSqliteIacRouteAuthority({
		path: join(process.cwd(), "route.sqlite"),
		verifyOperation: () => true,
	});
	const mutations = [];
	let observedAuthority = authority;
	const proxy = createHttpServer((request, response) => {
		if (request.method === "POST" && request.url === "/namespaces")
			mutations.push({
				reservedMicros: observedAuthority.read(now).reservedMicros,
				unbounded: observedAuthority.read(now).unboundedExposureCount,
			});
		const upstream = httpRequest(
			`${endpoint}${request.url}`,
			{
				method: request.method,
				headers: request.headers,
			},
			(incoming) => {
				response.writeHead(incoming.statusCode ?? 500, incoming.headers);
				incoming.pipe(response);
			},
		);
		upstream.on("error", (error) => response.destroy(error));
		request.pipe(upstream);
	});
	proxy.listen(0, "127.0.0.1");
	await once(proxy, "listening");
	const proxyEndpoint = `http://127.0.0.1:${proxy.address().port}`;
	try {
		const scenario = makeScenario({
			charges: [perUnitCharge("runtime", "minute", "0.25")],
			candidate: [workload("agreement-a", [usage("minute", "4", "minute")])],
		});
		scenario.catalog.products[0].providerId = "rivet";
		rehashScenario(scenario);
		const services = (
			maximumMicros,
			withPricing,
			budgetAuthority = authority,
			pricingScenario = scenario,
			account = "account-a",
		) => {
			const options = {
				authority: budgetAuthority,
				now: () => now,
				verifyLiability: () => true,
				issueLiability: ({ inventory, priced }) =>
					create(IacTargetLiabilityEvidenceSchema, {
						evidenceRef: "bound:1",
						targetId: inventory.targetId,
						tenantId: inventory.tenantId,
						planDigest: inventory.planDigest,
						inventoryHash: priced.inventoryHash,
						modelHash: priced.modelHash,
						quoteHash: priced.quote.quoteHash,
						maximumMicrosExact: BigInt(maximumMicros),
						observedAt: "2026-01-01T00:00:00Z",
						validUntil: end,
						providerAccounts: [
							{
								providerAccountId: account,
								liabilityMicros: maximumMicros,
							},
						],
					}),
				authorize: ({ requestDigest, quote, identity }) => ({
					gate: { effect: "allow", reasons: [], events: [] },
					proof: create(HostingPolicyProofSchema, {
						requestDigest,
						quoteId: quote.quoteId,
						quoteDigest: hostingQuoteDigest(quote),
						identity,
						effect: "allow",
						policyHash: "policy:1",
						evidenceRef: "gate:1",
						obligationsSatisfied: true,
					}),
				}),
			};
			if (withPricing)
				options.pricing = {
					modelId: "terms",
					revision: "1",
					scenario: pricingScenario,
					bindings: [{ resourceId, candidateIndex: 0 }],
				};
			return createIacFinancialServices(options);
		};
		const unpricedServices = (budgetAuthority, account) =>
			createIacFinancialServices({
				authority: budgetAuthority,
				now: () => now,
				unpriced: {
					authorize: (input) => ({
						gate: { effect: "allow", reasons: [], events: [] },
						proof: create(IacUnpricedPolicyProofSchema, {
							requestDigest: input.requestDigest,
							inventoryHash: input.inventoryHash,
							identity: input.identity,
							policyHash: "policy:1",
							effect: "allow",
							evidenceRef: "unpriced-approval:1",
							obligationsSatisfied: true,
							observedAt: "2026-01-01T00:00:00Z",
							validUntil: end,
						}),
						scopeProof: create(IacUnpricedScopeProofSchema, {
							identity: input.identity,
							providerAccountIds: [account],
							authorityRef: "scope-authority",
							evidenceRef: "exclusive:1",
							ownershipEpoch: "epoch:1",
							observedAt: "2026-01-01T00:00:00Z",
							exclusiveUntilSettled: true,
							noSharedEntitlements: true,
							signature: "scope-signature",
						}),
					}),
				},
			});
		const financialMappers = rivetNamespaceBindleMappers([
			{
				bindleName: "shop",
				resourceName: "project",
				endpoint: proxyEndpoint,
				namespaceName: financialName,
				token: Redacted.make(token),
			},
		]);
		const financialStack = Stack(
			"App",
			{ providers, state: inMemoryState() },
			mapBindleToAlchemy(bindle, financialMappers, {
				assessRequirements: () => ({ status: "supported" }),
			}).pipe(Effect.map(() => ({}))),
		);
		const financialTarget = alchemyTarget({
			targetId: "target",
			tenantId: "tenant-a",
			stackName: "App",
			stage: "test",
			programResourceId: "app",
			sourceDigest: `sha256:${"a".repeat(64)}`,
			inventoryEvidenceRef: "inventory",
			resources: [
				{
					resourceId,
					resourceType: "Rivet.Namespace",
					providerId: "rivet",
					providerAccountRef: "account-a",
					productId: "sandbox",
				},
			],
		});
		const makeProvider = (
			financial,
			stack = financialStack,
			target = financialTarget,
		) =>
			createAlchemyIacProvider({
				stateOwnership: testStateOwnership,
				stack,
				target,
				runtimeLayer: Alchemist.layer(),
				runtimeDirectory: process.cwd(),
				financial,
				route: createDirectRoutePort({
					authority: routeAuthority,
					hashInventory: (plan) => {
						const hash = financial.assess(plan).inventoryHash;
						if (!hash) throw new Error("inventory hash missing");
						return hash;
					},
				}),
				resolveRoute: ({ requestId }) => ({
					requestId: requestId ?? "logical",
					operation: {
						...testOperation,
						operationId: `sha256:${(requestId === "budget-denied" ? "1" : requestId === "budget-allowed" ? "2" : requestId === "unpriced-allowed" ? "4" : requestId === "blocked-priced" ? "5" : requestId === "blocked-unpriced" ? "6" : "3").repeat(64)}`,
					},
				}),
				composite: {
					proofRef: "host",
					environmentDigest: `sha256:${"b".repeat(64)}`,
					sourceRequirements: [],
					secretFingerprint: {
						key: createSecretKey(Buffer.alloc(32, 23)),
						epoch: "host-key-1",
						proofRef: "host:key",
						verify: () => true,
					},
					verifyEnvironment: () => true,
					verifyPlan: () => true,
				},
			});
		const unknownTarget = alchemyTarget({
			targetId: "unpriced-target",
			tenantId: "tenant-a",
			stackName: "App",
			stage: "test",
			programResourceId: "app",
			sourceDigest: `sha256:${"a".repeat(64)}`,
			inventoryEvidenceRef: "inventory",
			resources: [
				{
					resourceId,
					resourceType: "Rivet.Namespace",
					providerId: "rivet",
					providerAccountRef: "account-a",
					productId: "sandbox",
				},
			],
		});
		const unknownName = "hobo-unknown-target";
		const unknownMappers = rivetNamespaceBindleMappers([
			{
				bindleName: "shop",
				resourceName: "project",
				endpoint: proxyEndpoint,
				namespaceName: unknownName,
				token: Redacted.make(token),
			},
		]);
		const unknownStack = Stack(
			"App",
			{ providers, state: inMemoryState() },
			mapBindleToAlchemy(bindle, unknownMappers, {
				assessRequirements: () => ({ status: "supported" }),
			}).pipe(Effect.map(() => ({}))),
		);
		const unknownProvider = makeProvider(
			services(1_500_000, false),
			unknownStack,
			unknownTarget,
		);
		const unknownProgram = { ...program, operationGeneration: "unknown-1" };
		const unknown = await unknownProvider.assessPricing(unknownProgram);
		if (
			unknown.pricing.state.case !== "unavailable" ||
			unknown.budget.evaluation !== "not-evaluated"
		)
			throw new Error("missing namespace pricing was not disclosed");
		await unknownProvider.preview(unknownProgram);
		try {
			await unknownProvider.applyWithAdmission(unknownProgram, "unknown");
			throw new Error("unpriced namespace applied");
		} catch (error) {
			if (error?.code !== "PRICING_MODEL_UNAVAILABLE") throw error;
		}
		if (
			mutations.length !== 0 ||
			(await namespaces(unknownName)).length !== 0 ||
			(await namespaces(financialName)).length !== 0 ||
			authority.read(now).reservedMicros !== 0 ||
			authority.read(now).unboundedExposureCount !== 0
		)
			throw new Error("unpriced namespace mutated the engine or budget");
		const deniedProvider = makeProvider(services(4_000_000, true));
		const budgetProgram = {
			...program,
			operationGeneration: "budget-denied-1",
		};
		await deniedProvider.preview(budgetProgram);
		try {
			await deniedProvider.applyWithAdmission(budgetProgram, "budget-denied");
			throw new Error("over-budget namespace applied");
		} catch (error) {
			if (
				error?.code !== "provider.exhausted" ||
				error.admission?.budget?.evaluation !== "denied" ||
				error.admission?.budget?.reservation !== "not-created"
			)
				throw error;
		}
		if (
			mutations.length !== 0 ||
			(await namespaces(financialName)).length !== 0 ||
			authority.read(now).reservedMicros !== 0 ||
			authority.read(now).unboundedExposureCount !== 0
		)
			throw new Error("denied namespace mutated the engine or budget");
		const pricedProvider = makeProvider(services(1_500_000, true));
		const pricedProgram = {
			...program,
			operationGeneration: "budget-allowed-1",
		};
		const assessment = await pricedProvider.assessPricing(pricedProgram);
		if (
			assessment.pricing.state.case !== "model" ||
			!assessment.pricing.state.value.scenario
		)
			throw new Error("supplied namespace pricing unavailable");
		const { action, at, horizon } = assessment.pricing.state.value.scenario;
		const ranking = rankIacTargets({
			tenantId: "tenant-a",
			workloadRef: "workload:1",
			action,
			at,
			horizon,
			candidates: [
				{
					workloadRef: "workload:1",
					inventory: unknown.inventory,
					pricing: unknown.pricing,
				},
				{
					workloadRef: "workload:1",
					inventory: assessment.inventory,
					pricing: assessment.pricing,
				},
			],
		});
		if (
			ranking.coverage !== "partial" ||
			ranking.budget.evaluation !== "not-evaluated" ||
			ranking.budget.reservation !== "not-created" ||
			ranking.ranking.length !== 1 ||
			ranking.rejected.length !== 1 ||
			ranking.rejected[0].targetId !== "unpriced-target" ||
			ranking.rejected[0].code !== "PRICING_MODEL_UNAVAILABLE"
		)
			throw new Error(
				"ranking did not disclose the unpriced target and unevaluated budget",
			);
		const selected = ranking.ranking[0];
		if (!selected) throw new Error("priced namespace was not ranked");
		const { targetId, inventoryHash, modelHash, quoteHash } = selected;
		await pricedProvider.preview(pricedProgram);
		const admitted = await pricedProvider.applyWithAdmission(
			pricedProgram,
			"budget-allowed",
			{ targetId, inventoryHash, modelHash, quoteHash },
		);
		if (
			admitted.admission.status !== "admitted" ||
			admitted.admission.budget.evaluation !== "allowed" ||
			admitted.admission.budget.reservation !== "held" ||
			authority.read(now).reservedMicros !== 1_500_000 ||
			authority.read(now).unboundedExposureCount !== 0 ||
			mutations.length !== 1 ||
			mutations[0].reservedMicros !== 1_500_000 ||
			mutations[0].unbounded !== 0 ||
			!(await namespaces(financialName)).some(
				(row) => row.name === financialName,
			)
		)
			throw new Error(
				`priced namespace was not reserved and created: ${JSON.stringify({ mutations, reserved: authority.read(now).reservedMicros, admission: admitted.admission })}`,
			);
		const blockedUnpricedName = "hobo-unpriced-blocked";
		const blockedUnpricedMappers = rivetNamespaceBindleMappers([
			{
				bindleName: "shop",
				resourceName: "project",
				endpoint: proxyEndpoint,
				namespaceName: blockedUnpricedName,
				token: Redacted.make(token),
			},
		]);
		const blockedUnpricedStack = Stack(
			"App",
			{ providers, state: inMemoryState() },
			mapBindleToAlchemy(bindle, blockedUnpricedMappers, {
				assessRequirements: () => ({ status: "supported" }),
			}).pipe(Effect.map(() => ({}))),
		);
		const blockedUnpricedProvider = makeProvider(
			unpricedServices(authority, "account-a"),
			blockedUnpricedStack,
		);
		const blockedUnpricedProgram = {
			...program,
			operationGeneration: "unpriced-blocked-1",
		};
		await blockedUnpricedProvider.preview(blockedUnpricedProgram);
		try {
			await blockedUnpricedProvider.applyWithAdmission(
				blockedUnpricedProgram,
				"blocked-unpriced",
			);
			throw new Error(
				"unpriced namespace applied while bounded exposure was active",
			);
		} catch (error) {
			if (
				error?.code !== "budget.bounded-exposure" ||
				error.admission?.budget?.evaluation !== "denied" ||
				error.admission?.budget?.reservation !== "not-created"
			)
				throw error;
		}
		if (
			mutations.length !== 1 ||
			(await namespaces(blockedUnpricedName)).length !== 0 ||
			authority.read(now).unboundedExposureCount !== 0 ||
			authority.read(now).reservedMicros !== 1_500_000
		)
			throw new Error(
				"unpriced deployment changed a bounded budget or created a namespace",
			);
		const unpricedAuthority = createSqliteBudgetAdmissionAuthority({
			path: join(process.cwd(), "unpriced-budget.sqlite"),
			now: () => now,
			iacPricedSettlementTrust: { verify: () => false },
			unpricedScopeTrust: {
				verify: (proof) => proof.signature === "scope-signature",
				isCurrent: (proof) => proof.signature === "scope-signature",
				settlement: () => false,
			},
			snapshot: create(BudgetLedgerSnapshotSchema, {
				identity: {
					tenantId: "tenant-a",
					budgetId: "hosting-unpriced",
					periodId: "2026-01",
					policyRevision: "r1",
				},
				limitMicros: 3_000_000,
				observedAt: "2026-01-01T00:00:00Z",
				validUntil: end,
				providerAccounts: [
					create(BudgetProviderAccountSchema, {
						providerAccountId: "account-b",
						limitMicros: 3_000_000,
					}),
				],
			}),
		});
		try {
			observedAuthority = unpricedAuthority;
			const unpricedName = "hobo-unpriced-test";
			const unpricedMappers = rivetNamespaceBindleMappers([
				{
					bindleName: "shop",
					resourceName: "project",
					endpoint: proxyEndpoint,
					namespaceName: unpricedName,
					token: Redacted.make(token),
				},
			]);
			const unpricedStack = Stack(
				"App",
				{ providers, state: inMemoryState() },
				mapBindleToAlchemy(bindle, unpricedMappers, {
					assessRequirements: () => ({ status: "supported" }),
				}).pipe(Effect.map(() => ({}))),
			);
			const unpricedTarget = alchemyTarget({
				targetId: "target",
				tenantId: "tenant-a",
				stackName: "App",
				stage: "test",
				programResourceId: "app",
				sourceDigest: `sha256:${"a".repeat(64)}`,
				inventoryEvidenceRef: "inventory",
				resources: [
					{
						resourceId,
						resourceType: "Rivet.Namespace",
						providerId: "rivet",
						providerAccountRef: "account-b",
						productId: "sandbox",
					},
				],
			});
			const unpricedFinancial = unpricedServices(
				unpricedAuthority,
				"account-b",
			);
			const unpricedProvider = makeProvider(
				unpricedFinancial,
				unpricedStack,
				unpricedTarget,
			);
			const unpricedProgram = {
				...program,
				operationGeneration: "unpriced-allowed-1",
			};
			const unpriced = await unpricedProvider.assessPricing(unpricedProgram);
			if (
				unpriced.pricing.state.case !== "unavailable" ||
				unpriced.admissionPath.kind !== "unpriced-policy"
			)
				throw new Error("unpriced policy path was not disclosed");
			await unpricedProvider.preview(unpricedProgram);
			const result = await unpricedProvider.applyWithAdmission(
				unpricedProgram,
				"unpriced-allowed",
			);
			if (
				result.admission.status !== "admitted" ||
				result.admission.budget.evaluation !== "bypassed" ||
				result.admission.budget.reservation !== "held" ||
				!result.admission.reservation.unboundedExposure ||
				unpricedAuthority.read(now).unboundedExposureCount !== 1 ||
				unpricedAuthority.read(now).reservedMicros !== 0 ||
				mutations.length !== 2 ||
				mutations[1].reservedMicros !== 0 ||
				mutations[1].unbounded !== 1 ||
				!(await namespaces(unpricedName)).some(
					(row) => row.name === unpricedName,
				)
			)
				throw new Error(
					"unpriced namespace was not disclosed and recorded before creation",
				);
			const blockedName = "hobo-bounded-blocked";
			const blockedMappers = rivetNamespaceBindleMappers([
				{
					bindleName: "shop",
					resourceName: "project",
					endpoint: proxyEndpoint,
					namespaceName: blockedName,
					token: Redacted.make(token),
				},
			]);
			const blockedStack = Stack(
				"App",
				{ providers, state: inMemoryState() },
				mapBindleToAlchemy(bindle, blockedMappers, {
					assessRequirements: () => ({ status: "supported" }),
				}).pipe(Effect.map(() => ({}))),
			);
			const blockedScenario = cloneScenario(scenario);
			blockedScenario.state.agreements[0].providerAccountRef = "account-b";
			rehashScenario(blockedScenario);
			const blockedProvider = makeProvider(
				services(
					1_500_000,
					true,
					unpricedAuthority,
					blockedScenario,
					"account-b",
				),
				blockedStack,
				unpricedTarget,
			);
			const blockedProgram = {
				...program,
				operationGeneration: "bounded-blocked-1",
			};
			await blockedProvider.preview(blockedProgram);
			try {
				await blockedProvider.applyWithAdmission(
					blockedProgram,
					"blocked-priced",
				);
				throw new Error(
					"bounded namespace applied while unbounded exposure was active",
				);
			} catch (error) {
				if (
					error?.code !== "budget.unbounded-exposure" ||
					error.admission?.budget?.evaluation !== "denied" ||
					error.admission?.budget?.reservation !== "not-created"
				)
					throw error;
			}
			if (
				mutations.length !== 2 ||
				(await namespaces(blockedName)).length !== 0 ||
				unpricedAuthority.read(now).unboundedExposureCount !== 1 ||
				unpricedAuthority.read(now).reservedMicros !== 0
			)
				throw new Error(
					"bounded deployment changed an unbounded budget or created a namespace",
				);
		} finally {
			unpricedAuthority.close();
		}
	} finally {
		await new Promise((resolve, reject) =>
			proxy.close((error) => (error ? reject(error) : resolve())),
		);
		authority.close();
		routeAuthority.close();
	}
	process.stdout.write("rivet-namespace-live-ok");
} catch (error) {
	process.stderr.write(`Rivet engine log:\n${engineLog}\n`);
	throw error;
} finally {
	if (engine.exitCode === null && engine.signalCode === null)
		engine.kill("SIGTERM");
	await engineDone.catch(() => {});
}
