import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { YARD_GENERATION_CONNECTORS } from "@hobo/cloud-catalog/broker";
import { cloneAsJson, isJsonObject, type JsonBag } from "@hobo/core/json";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	BudgetLedgerSnapshotSchema,
	buildDeploymentRequestFromParts,
	contentHashOf,
	createGenerationSignalResolver,
	createLocalHostCatalog,
	createLocalYardEventStoreFoldResolver,
	createSimulatedYardConnector,
	createSqliteBudgetAdmissionAuthority,
	createSqliteYardGenerationQuotaAuthority,
	createYardRuntimeCatalog,
	DEFAULT_YARD_GENERATION_POLICY,
	EVENT_STORE_SLOT,
	foldYardEventStoreAll,
	HostingPolicyProofSchema,
	HostingQuoteSchema,
	inventorySnapshotFromFold,
	LOCAL_HOST_PROVIDER_ID,
	createDefaultEventStoreFoldResolvers as localFoldResolvers,
	localYardInstance,
	planYardGeneration,
	prepareYardHostingWork,
	resolveBindleDeployment,
	YARD_EVENTS,
	type YardFirstPlacementDeps,
	yardEvent,
} from "../src/index.js";
import { approveLocalHosting } from "./helpers/local-hosting.js";
import { placementYard } from "./support/placement-yard.js";
import { bindTestYardWork } from "./yard-hosting-fixtures.js";

describe("yard event-store folds + provider resolvers", () => {
	it("retains the generation attempt on a local ready signal", () => {
		const resolver = createLocalYardEventStoreFoldResolver();
		const events = resolver.normalize({
			providerId: "local",
			kind: "componentHost.ready",
			payload: { yardId: "yard:local", attemptId: "gen:one" },
		});
		expect(
			events.find((event) => event.type === YARD_EVENTS.Ready)?.data,
		).toMatchObject({
			yardId: "yard:local",
			attemptId: "gen:one",
		});
	});
	it("rebuilds inventory from yard.* facts alone", () => {
		const yard = localYardInstance({
			yardId: "yard:a",
			ownerTenantId: "t1",
			providerId: "local",
		});
		const state = foldYardEventStoreAll("broker:test", [
			yardEvent(YARD_EVENTS.Registered, { yard }),
			yardEvent(YARD_EVENTS.Ready, { yardId: "yard:a" }),
		]);
		expect(state.yards["yard:a"]?.status).toBe("ready");
		const snap = inventorySnapshotFromFold(state);
		expect(snap.yards).toHaveLength(1);
		expect(snap.contentHash.startsWith("sha256:")).toBe(true);
	});

	it("each provider exposes an event-store fold resolver", () => {
		const resolvers = localFoldResolvers(
			Object.values(YARD_GENERATION_CONNECTORS).map(
				createGenerationSignalResolver,
			),
		);
		const slots = resolvers.map((r) => r.descriptor.slot);
		expect(slots.every((s) => s === EVENT_STORE_SLOT)).toBe(true);
		expect(resolvers.some((r) => r.providerId === "azure")).toBe(true);
		expect(resolvers.some((r) => r.providerId === "aws")).toBe(true);
		expect(resolvers.some((r) => r.providerId === "gcp")).toBe(true);
	});

	it("Azure fold resolver normalizes managedEnvironment.ready → Ready yard", () => {
		const azure = createGenerationSignalResolver(
			YARD_GENERATION_CONNECTORS.azure,
		);
		const state = azure.foldAll("broker:az", [
			{
				providerId: "azure",
				kind: "managedEnvironment.ready",
				payload: {
					yardId: "yard:az-1",
					attemptId: "gen-1",
					subscriptionRef: "subscriptionref://x",
					tenantRef: "tenantref://y",
				},
			},
		]);
		expect(state.yards["yard:az-1"]?.status).toBe("ready");
		expect(state.yards["yard:az-1"]?.providerId).toBe("azure");
	});

	it("AWS fold resolver normalizes ecs.cluster.ready", () => {
		const aws = createGenerationSignalResolver(YARD_GENERATION_CONNECTORS.aws);
		const state = aws.foldAll("broker:aws", [
			{
				providerId: "aws",
				kind: "ecs.cluster.ready",
				payload: {
					yardId: "yard:aws-1",
					clusterArn: "arn:aws:ecs:us-east-1:123:cluster/hobo",
					attemptId: "gen-2",
				},
			},
		]);
		expect(state.yards["yard:aws-1"]?.status).toBe("ready");
	});

	it("GCP fold resolver normalizes cloudRun.ready", () => {
		const gcp = createGenerationSignalResolver(YARD_GENERATION_CONNECTORS.gcp);
		const state = gcp.foldAll("broker:gcp", [
			{
				providerId: "gcp",
				kind: "cloudRun.ready",
				payload: {
					yardId: "yard:gcp-1",
					serviceName: "hobo-yard",
					projectRef: "projectref://p",
					attemptId: "gen-3",
				},
			},
		]);
		expect(state.yards["yard:gcp-1"]?.status).toBe("ready");
	});

	it("local fold resolver handles componentHost.ready", () => {
		const local = createLocalYardEventStoreFoldResolver("local");
		const state = local.foldAll("broker:local", [
			{
				providerId: "local",
				kind: "componentHost.ready",
				payload: {
					yardId: "yard:local-1",
					componentHosts: ["local", "wasm"],
				},
			},
		]);
		expect(state.yards["yard:local-1"]?.status).toBe("ready");
	});

	it("generation lease: identical idempotency keys share one attempt", () => {
		const state = foldYardEventStoreAll("broker:lease", [
			yardEvent(YARD_EVENTS.GenerationReserved, {
				attemptId: "a1",
				idempotencyKey: "sha256:same",
				providerId: "azure",
				runtimeId: "azure.yard-runtime/v1",
				expectedYardId: "yard:gen-1",
			}),
			yardEvent(YARD_EVENTS.GenerationReserved, {
				attemptId: "a2",
				idempotencyKey: "sha256:same",
				providerId: "azure",
				runtimeId: "azure.yard-runtime/v1",
				expectedYardId: "yard:gen-1",
			}),
		]);
		expect(state.generationByIdempotency["sha256:same"]).toBe("a1");
		expect(state.generationAttempts.a1?.status).toBe("reserved");
	});

	it("placement emits yard.* facts and fold agrees with receipt", async () => {
		const catalog = createLocalHostCatalog();
		const priorYard = localYardInstance({
			yardId: "yard:local-main",
			ownerTenantId: "local",
			providerId: LOCAL_HOST_PROVIDER_ID,
		});
		const priorEvents = [
			yardEvent(YARD_EVENTS.Registered, { yard: priorYard }),
			yardEvent(YARD_EVENTS.Ready, { yardId: "yard:local-main" }),
		];

		const request = buildDeploymentRequestFromParts({
			bindleName: "shop",

			yard: placementYard("yard:local-main", LOCAL_HOST_PROVIDER_ID),
			selectionMode: "compatible",
			resources: [
				{ resourceId: "api", port: "hobo:http-service", features: [] },
			],
		});

		const result = await resolveBindleDeployment(request, {
			brokerId: "broker:test",
			authorizeLocalHosting: approveLocalHosting,
			catalog,
			seedLocalYard: false,
			priorEvents,
		});

		expect(result.outcome).toBe("resolved");
		expect(
			result.events.some((e) => e.type === YARD_EVENTS.PlacementRequested),
		).toBe(true);
		expect(result.events.some((e) => e.type === YARD_EVENTS.MatchDecided)).toBe(
			true,
		);
		expect(
			result.events.some((e) => e.type === YARD_EVENTS.PlacementResolved),
		).toBe(true);
		expect(result.foldState.placements[request.requestId]?.outcome).toBe(
			"resolved",
		);
		expect(
			result.receipt?.resolverPins.some((p) => p.slot === "event-store"),
		).toBe(true);
	});

	const generationModes = [
		"normal",
		"release-race",
		"claimed-retry",
		"cancel-before-claim",
		"expiry-after-claim",
		"lookup-unavailable",
		"lookup-after-generation",
		"context-after-generation",
		"uncertain-write-failed",
		"context-before-claim",
		"missing-residual",
		"foreign-camp-before-generation",
		"unverified-camp-before-generation",
		"generation-approval-required",
		"generation-invalid-effect",
		"generation-dedicated-unsupported",
		"generation-attestation-required",
		"generation-locked-properties",
		"generation-quota-unavailable",
		"generation-quota-concurrent-full",
		"generation-quota-tenant-full",
		"generation-quota-ready-unverified",
		"generation-quota-claim-mismatch",
		"generation-quota-ready-not-stored",
		"generation-quota-replaced",
		"generation-quota-policy-denied",
		"generation-quota-not-durable",
		"generation-quota-no-fencing",
		"generation-quota-reserve-fails",
		"generation-quota-reserve-commits-then-fails",
		"generation-quota-removed-after-claim",
		"generation-quota-changed-before-provider",
		"generation-budget-fails-after-quota",
		"generation-budget-commits-then-fails",
		"generation-budget-fence-not-stored",
		"generation-budget-fence-wrong-binding",
		"generation-budget-fence-wrong-quote",
		"generation-budget-fence-wrong-digest",
		"generation-budget-fence-wrong-amount",
		"generation-budget-fence-wrong-identity",
		"generation-budget-fence-wrong-execution",
		"generation-budget-fence-changed-before-provider",
		"generation-budget-hold-wrong-binding",
		"generation-budget-reserve-wrong-binding",
		"generation-budget-claim-fails",
		"generation-budget-claim-commits-then-fails",
		"generation-budget-claim-uncertain-write-failed",
		"generation-budget-claim-commits-uncertain-write-failed",
		"generation-budget-claim-uncertain-not-stored",
		"generation-budget-claim-uncertain-commits-then-fails",
		"generation-budget-claim-uncertain-wrong-binding",
		"generation-budget-claim-uncertain-stored-mismatch",
		"generation-budget-claim-uncertain-returned-quote-digest",
		"generation-budget-claim-uncertain-stored-quote-digest",
		"generation-budget-claim-uncertain-returned-execution",
		"generation-budget-claim-uncertain-stored-execution",
		"generation-budget-claim-uncertain-both-wrong-execution",
		"generation-budget-claim-uncertain-returned-expected-execution",
		"generation-budget-claim-uncertain-stored-expected-execution",
		"generation-budget-claim-cancel-failed",
		"generation-budget-claim-uncertain-mutable-hold",
		"generation-quota-claim-fails",
		"generation-quota-fence-not-stored",
		"generation-quota-claim-commits-then-fails",
		"generation-quota-cancel-fails",
		"generation-quota-cancel-not-stored",
		"generation-quota-cancel-evidence-unavailable",
		"exact-yard-mismatch-before-generation",
		"exact-yard-match-generation",
		"wrong-generated-yard-id",
		"wrong-generation-attempt-id",
		"wrong-generated-yard-uncertainty-fails",
		"wrong-generated-yard-uncertainty-both-missing-execution",
		"wrong-yard-on-inspect",
		"generation-not-ready-no-signal",
		"generation-registered-no-signal",
		"generation-started-ready-signal",
		"generation-ready-no-signal",
		"generation-unrelated-ready-signal",
		"generation-foreign-yard-signal",
		"generation-signal-missing-attempt",
		"generation-progress-missing-attempt",
		"generation-signal-foreign-key",
		"generation-signal-foreign-runtime",
		"generation-signal-foreign-tenant",
		"generation-normalizer-foreign-yard",
		"generation-normalizer-mutable-event",
		"generation-normalizer-forged-placement",
		"generation-normalizer-sequence",
		"generation-normalizer-ready-registration",
		"generation-normalizer-ready-status",
		"generation-normalizer-ready-no-attempt",
		"invalid-residency-before-generation",
		"signals-unavailable",
		"wrong-generation-plan",
		"missing-generation-work",
		"changed-work-after-generation",
		"changed-plan-during-policy",
		"changed-plan-during-claim",
		"changed-plan-before-claim",
		"generation-policy-revoked",
		"generation-policy-replaced",
		"generation-policy-before-receipt",
		"generation-runtime-catalog-replaced",
		"generation-lookup-method-replaced",
		"generation-snapshot-method-replaced",
		"generation-registry-replaced",
		"generation-runtime-revoked",
		"generation-connector-replaced",
		"generation-connector-id-mismatch",
		"generation-runtime-read-unavailable",
		"generation-runtime-read-initial",
		"generation-method-replaced",
		"generation-lookup-redirect",
		"generation-policy-before-claim",
		"generation-runtime-after-claim",
		"generation-policy-after-effect",
		"generation-runtime-after-effect",
	] as const;
	type Mode = (typeof generationModes)[number];
	type OutcomeSpec = {
		code?: string;
		msg?: string | RegExp;
		notMsg?: string;
		prov?: number;
		auth?: number;
		quotaReserve?: number;
		redProv?: number;
		resStatus?: "none" | "held" | "uncertain";
		resDigest?: "empty" | "nonempty";
		reserved?: number;
		quota?: "none" | "pending" | "unclaimed" | "claimed";
		quotaCancel?: boolean;
	};
	const SIGNAL_MODES = new Set<Mode>([
		"generation-unrelated-ready-signal",
		"generation-foreign-yard-signal",
		"generation-signal-missing-attempt",
		"generation-progress-missing-attempt",
		"generation-signal-foreign-key",
		"generation-signal-foreign-runtime",
		"generation-signal-foreign-tenant",
		"generation-normalizer-foreign-yard",
		"generation-normalizer-forged-placement",
		"generation-normalizer-ready-registration",
		"generation-normalizer-ready-status",
		"generation-normalizer-ready-no-attempt",
	]);
	const FENCE_WRONG_MODES = new Set<Mode>([
		"generation-budget-fence-not-stored",
		"generation-budget-fence-wrong-binding",
		"generation-budget-fence-wrong-quote",
		"generation-budget-fence-wrong-digest",
		"generation-budget-fence-wrong-amount",
		"generation-budget-fence-wrong-identity",
		"generation-budget-fence-wrong-execution",
	]);
	const CLAIM_MODES = new Set<Mode>([
		"generation-budget-claim-fails",
		"generation-budget-claim-commits-then-fails",
		"generation-budget-claim-uncertain-write-failed",
		"generation-budget-claim-commits-uncertain-write-failed",
		"generation-budget-claim-uncertain-not-stored",
		"generation-budget-claim-uncertain-commits-then-fails",
		"generation-budget-claim-uncertain-wrong-binding",
		"generation-budget-claim-uncertain-stored-mismatch",
		"generation-budget-claim-uncertain-mutable-hold",
		"generation-budget-claim-uncertain-returned-quote-digest",
		"generation-budget-claim-uncertain-stored-quote-digest",
		"generation-budget-claim-uncertain-returned-execution",
		"generation-budget-claim-uncertain-stored-execution",
		"generation-budget-claim-uncertain-both-wrong-execution",
		"generation-budget-claim-uncertain-returned-expected-execution",
		"generation-budget-claim-uncertain-stored-expected-execution",
		"generation-budget-claim-cancel-failed",
	]);
	const CLAIM_WRITE_FAIL_STATUS = new Set<Mode>([
		"generation-budget-claim-uncertain-write-failed",
		"generation-budget-claim-commits-uncertain-write-failed",
		"generation-budget-claim-uncertain-not-stored",
	]);
	const CLAIM_NO_UNCERTAIN_MSG = new Set<Mode>([
		"generation-budget-claim-fails",
		"generation-budget-claim-commits-then-fails",
		"generation-budget-claim-cancel-failed",
	]);
	const REVOKED_PRE_EFFECT = new Set<Mode>([
		"generation-policy-revoked",
		"generation-runtime-read-unavailable",
		"generation-policy-replaced",
		"generation-runtime-catalog-replaced",
		"generation-lookup-method-replaced",
		"generation-snapshot-method-replaced",
		"generation-registry-replaced",
		"generation-runtime-revoked",
		"generation-connector-replaced",
		"generation-method-replaced",
	]);
	const POLICY_ALLOW_MODES = new Map<
		Mode,
		{
			requireApproval?: boolean;
			effect?: string;
			requireAttestation?: boolean;
			lockedProperties?: string[];
		}
	>([
		["generation-approval-required", { requireApproval: true }],
		["generation-invalid-effect", { effect: "allow" }],
		["generation-dedicated-unsupported", { effect: "require-dedicated" }],
		["generation-attestation-required", { requireAttestation: true }],
		["generation-locked-properties", { lockedProperties: ["region"] }],
	]);
	const DENIED_POLICY_CODES = new Set<Mode>(POLICY_ALLOW_MODES.keys());
	const QUOTA_UNAVAIL_MODES = new Set<Mode>([
		"generation-quota-unavailable",
		"generation-quota-not-durable",
		"generation-quota-no-fencing",
	]);
	const OUTCOMES = {
		"wrong-generation-plan": { prov: 0, reserved: 0 },
		"missing-generation-work": { prov: 0, reserved: 0 },
		"changed-plan-during-claim": { prov: 0, resStatus: "uncertain" },
		"generation-runtime-read-initial": {
			code: "yard-runtime-catalog-unavailable",
			prov: 0,
			resStatus: "none",
		},
		"generation-connector-id-mismatch": { prov: 0, resStatus: "none" },
		"generation-lookup-redirect": {
			prov: 0,
			redProv: 0,
			resStatus: "uncertain",
		},
		"generation-policy-before-receipt": { prov: 1, resStatus: "uncertain" },
		"generation-policy-after-effect": { prov: 1, resStatus: "uncertain" },
		"generation-runtime-after-effect": { prov: 1, resStatus: "uncertain" },
		"generation-runtime-after-claim": { prov: 0, resStatus: "uncertain" },
		"changed-plan-before-claim": {
			prov: 0,
			resStatus: "held",
			resDigest: "empty",
		},
		"generation-policy-before-claim": {
			prov: 0,
			resStatus: "held",
			resDigest: "empty",
		},
		"changed-plan-during-policy": {
			prov: 0,
			resStatus: "none",
			quota: "none",
		},
		"changed-work-after-generation": {
			prov: 1,
			resStatus: "uncertain",
			reserved: 20,
		},
		"lookup-unavailable": { prov: 0, reserved: 0 },
		"lookup-after-generation": {
			prov: 1,
			resStatus: "uncertain",
			reserved: 20,
		},
		"context-after-generation": {
			prov: 1,
			resStatus: "uncertain",
			reserved: 20,
		},
		"uncertain-write-failed": {
			msg: /uncertain status could not be recorded/u,
			prov: 1,
			resStatus: "held",
			reserved: 20,
		},
		"context-before-claim": {
			prov: 0,
			resStatus: "held",
			resDigest: "empty",
			reserved: 20,
		},
		"missing-residual": { prov: 1, resStatus: "uncertain", reserved: 20 },
		"foreign-camp-before-generation": {
			code: "camp-yard-mismatch",
			prov: 0,
			resStatus: "none",
			reserved: 0,
		},
		"unverified-camp-before-generation": {
			code: "camp-constraints-unverified",
			auth: 0,
			prov: 0,
			resStatus: "none",
			reserved: 0,
		},
		"generation-quota-reserve-fails": {
			msg: "quota reservation outcome is unknown",
			prov: 0,
			resStatus: "none",
			quota: "none",
		},
		"generation-quota-reserve-commits-then-fails": {
			msg: "quota reservation outcome is unknown",
			prov: 0,
			resStatus: "none",
			quota: "unclaimed",
		},
		"generation-budget-fence-changed-before-provider": {
			prov: 0,
			resStatus: "uncertain",
			quota: "claimed",
		},
		"generation-budget-hold-wrong-binding": {
			msg: "budget reservation binding is unverified",
			prov: 0,
			resStatus: "held",
			resDigest: "empty",
			quota: "none",
		},
		"generation-budget-reserve-wrong-binding": {
			msg: "budget reservation binding is unverified",
			prov: 0,
			resStatus: "held",
			resDigest: "empty",
			quota: "none",
		},
		"generation-budget-fails-after-quota": { prov: 0, quota: "none" },
		"generation-budget-commits-then-fails": {
			msg: "budget reservation outcome is unknown",
			prov: 0,
			resStatus: "held",
			quota: "none",
		},
		"generation-quota-claim-fails": {
			prov: 0,
			resStatus: "uncertain",
			quota: "none",
		},
		"generation-quota-fence-not-stored": {
			prov: 0,
			resStatus: "uncertain",
			quota: "unclaimed",
		},
		"generation-quota-claim-commits-then-fails": {
			msg: "quota reservation requires reconciliation",
			prov: 0,
			resStatus: "uncertain",
			quota: "claimed",
		},
		"generation-quota-cancel-fails": {
			msg: "quota reservation requires reconciliation",
			prov: 0,
			quota: "unclaimed",
		},
		"generation-quota-cancel-not-stored": {
			msg: "quota reservation requires reconciliation",
			prov: 0,
			quota: "unclaimed",
		},
		"generation-quota-cancel-evidence-unavailable": {
			msg: "quota reservation requires reconciliation",
			prov: 0,
			quota: "none",
			quotaCancel: true,
		},
		"generation-quota-concurrent-full": {
			code: "yard-generation-quota-denied",
			notMsg: "quota reservation outcome is unknown",
			auth: 1,
			prov: 0,
			resStatus: "none",
			reserved: 0,
			quota: "none",
		},
		"generation-quota-tenant-full": {
			code: "yard-generation-quota-denied",
			notMsg: "quota reservation outcome is unknown",
			auth: 1,
			prov: 0,
			resStatus: "none",
			reserved: 0,
			quota: "none",
		},
		"generation-quota-claim-mismatch": {
			code: "yard-generation-quota-denied",
			msg: "quota reservation outcome is unknown",
			auth: 1,
			prov: 0,
			resStatus: "none",
			quota: "pending",
		},
		"generation-quota-replaced": { prov: 0, quota: "none" },
		"generation-quota-ready-unverified": {
			code: "yard-generation-quota-uncertain",
			prov: 1,
			resStatus: "uncertain",
			quota: "pending",
		},
		"generation-quota-ready-not-stored": {
			code: "yard-generation-quota-uncertain",
			prov: 1,
			resStatus: "uncertain",
			quota: "pending",
		},
		"generation-quota-policy-denied": {
			code: "hosting-budget-admission-denied",
			auth: 1,
			quotaReserve: 0,
			prov: 0,
			resStatus: "none",
			quota: "none",
		},
		"generation-quota-removed-after-claim": {
			prov: 0,
			resStatus: "uncertain",
			quota: "none",
		},
		"generation-quota-changed-before-provider": {
			prov: 0,
			resStatus: "uncertain",
			quota: "pending",
		},
		"exact-yard-mismatch-before-generation": {
			code: "yard-generation-exact-id-mismatch",
			prov: 0,
			resStatus: "none",
			reserved: 0,
		},
		"wrong-generated-yard-id": {
			code: "yard-generation-id-mismatch",
			prov: 1,
			resStatus: "uncertain",
		},
		"wrong-generation-attempt-id": {
			code: "yard-generation-attempt-mismatch",
			prov: 1,
			resStatus: "uncertain",
		},
		"wrong-generated-yard-uncertainty-fails": {
			code: "yard-generation-id-mismatch",
			msg: /uncertain status could not be recorded/u,
			prov: 1,
			resStatus: "held",
			reserved: 20,
		},
		"wrong-generated-yard-uncertainty-both-missing-execution": {
			code: "yard-generation-id-mismatch",
			msg: "uncertain status could not be recorded",
			prov: 1,
			resStatus: "uncertain",
			reserved: 20,
		},
		"generation-not-ready-no-signal": {
			code: "yard-generation-not-ready",
			prov: 1,
			resStatus: "uncertain",
		},
		"generation-registered-no-signal": {
			code: "yard-generation-not-ready",
			prov: 1,
			resStatus: "uncertain",
		},
		"invalid-residency-before-generation": {
			code: "invalid-deployment-request",
			prov: 0,
			resStatus: "none",
			reserved: 0,
		},
		"signals-unavailable": { prov: 1, resStatus: "uncertain", reserved: 20 },
		"cancel-before-claim": { prov: 0, reserved: 0 },
		"expiry-after-claim": { prov: 0, resStatus: "uncertain" },
	} satisfies Partial<Record<Mode, OutcomeSpec>>;
	function pickByMode<V>(
		table: Partial<Record<Mode, V>>,
		mode: Mode,
	): V | undefined {
		return table[mode];
	}
	async function exerciseGeneration(mode: Mode, identitySuffix = "") {
		const catalog = createLocalHostCatalog();
		let generationFinished = false;
		let budgetFenceTampered = false;
		const azureCatalog = {
			catalogHash: catalog.catalogHash,
			definitions: () => {
				const definitions = [...catalog.definitions()];
				if (mode !== "missing-residual" || !generationFinished)
					definitions.push({
						id: "azure:*",
						providerId: "azure",
						port: "*",
						features: [],
						regions: ["eastus2"],
						cost: {
							sku: "azure",
							unit: "hour",
							marginalPrice:
								mode === "changed-work-after-generation" && generationFinished
									? "0.02"
									: "0.01",
						},
						satisfies: () => ({ kind: "full" as const }),
					});
				return definitions;
			},
		};
		const runtimes = createYardRuntimeCatalog();
		const runtimePermissions: string[] = [];
		runtimes.register({
			schemaVersion: "hobo.yard-runtime/v1",
			runtimeId: "azure.yard-runtime/v1",
			providerId: "azure",
			version: "1",
			supportedLayout: {
				regions: ["eastus2"],
				capabilities: ["managed-container-substrate"],
				requireProperties: [],
			},
			resolverCatalogHash: contentHashOf("r"),
			generatorConnectorId: "connector:azure-yard-generator",
			default: true,
			priority: 10,
			requiredPermissions: runtimePermissions,
			conformanceRef: "ref",
			conformanceHash: contentHashOf("c"),
			status: "approved",
		});
		const allowPolicy = {
			...DEFAULT_YARD_GENERATION_POLICY,
			id: "allow-azure-gen",
			effect: "allow-if-no-match" as const,
			allowedProviderIds: ["azure"] as const,
			allowedRuntimeIds: ["azure.yard-runtime/v1"] as const,
			allowedConnectorIds: ["connector:azure-yard-generator"] as const,
			maxConcurrentGenerations: 1,
			maxYardsPerTenant: 5,
			requireApproval: false,
			requireAttestation: false,
		};
		const nativeConnector = createSimulatedYardConnector(
			YARD_GENERATION_CONNECTORS.azure,
		);
		const baseRequest = buildDeploymentRequestFromParts({
			bindleName: "shop",
			yard: placementYard("local", "azure"),
			selectionMode: "compatible-or-generate",
			allowGeneration: true,
			resources: [
				{ resourceId: "api", port: "hobo:http-service", features: [] },
			],
		});
		const expectedKey = contentHashOf({
			ownerTenantId: "local",
			layoutHash: contentHashOf(baseRequest.yard.requestedLayout),
			runtimeId: "azure.yard-runtime/v1",
			runtimeVersion: "1",
			brokerEnvironmentId: "default",
		});
		const expectedYardId = `yard:gen-${expectedKey.slice(7, 23)}`;
		const preparedRequest =
			mode === "exact-yard-mismatch-before-generation" ||
			mode === "exact-yard-match-generation"
				? {
						...baseRequest,
						yard: {
							...baseRequest.yard,
							selectionMode: "exact" as const,
							requestedYardId:
								mode === "exact-yard-match-generation"
									? expectedYardId
									: "yard:requested-other",
						},
					}
				: mode === "foreign-camp-before-generation"
					? {
							...baseRequest,
							camp: {
								selectionMode: "compatible" as const,
								campId: "yard:foreign/camp:prod",
								layout: {
									require: [],
									prefer: [],
									labels: {},
									runtimeRequirements: [],
									envType: "production",
								},
							},
						}
					: mode === "invalid-residency-before-generation"
						? {
								...baseRequest,
								yard: {
									...baseRequest.yard,
									requestedLayout: {
										...baseRequest.yard.requestedLayout,
										residency: ["atlantis"],
									},
								},
							}
						: baseRequest;
		const request =
			mode === "unverified-camp-before-generation"
				? {
						...baseRequest,
						camp: {
							selectionMode: "compatible" as const,
							layout: {
								require: ["special-capability"],
								prefer: [],
								labels: {},
								runtimeRequirements: [],
							},
						},
					}
				: preparedRequest;
		const generation = planYardGeneration({
			ownerTenantId: "local",
			requestedLayout:
				mode === "invalid-residency-before-generation"
					? baseRequest.yard.requestedLayout
					: request.yard.requestedLayout,
			runtimeCatalog: runtimes.snapshot(),
			policy: allowPolicy,
			allowGenerationRequested: true,
			attemptId: `gen-${request.requestId}`,
		});
		if (!generation.allowed) throw new Error("fixture generation denied");
		const generationPlan = (() => {
			if (mode !== "invalid-residency-before-generation")
				return generation.plan;
			const requestedLayout = request.yard.requestedLayout;
			const layoutHash = contentHashOf(requestedLayout);
			const idempotencyKey = contentHashOf({
				ownerTenantId: "local",
				layoutHash,
				runtimeId: generation.runtime.runtimeId,
				runtimeVersion: generation.runtime.version,
				brokerEnvironmentId: "default",
			});
			const { planHash: _previousHash, ...body } = generation.plan;
			const oldPlan = {
				...body,
				requestedLayout,
				requestedLayoutHash: layoutHash,
				idempotencyKey,
				expectedYardId: `yard:gen-${idempotencyKey.slice(7, 23)}`,
			};
			return { ...oldPlan, planHash: contentHashOf(oldPlan) };
		})();
		const allowPatch = POLICY_ALLOW_MODES.get(mode);
		if (allowPatch) Object.assign(allowPolicy, allowPatch);
		const directory = mkdtempSync(
			join(tmpdir(), "hobo-funded-yard-generation-"),
		);
		let now = "2026-10-29T12:00:00Z";
		const authority = createSqliteBudgetAdmissionAuthority({
			path: join(directory, "budget.sqlite"),
			now: () => now,
			snapshot: create(BudgetLedgerSnapshotSchema, {
				identity: {
					tenantId: "local",
					budgetId: "hosting",
					periodId: "2026-10",
					policyRevision: "r1",
				},
				limitMicros: 100,
				observedAt: "2026-10-29T00:00:00Z",
				validUntil: "2026-11-01T00:00:00Z",
			}),
		});
		const quota = createSqliteYardGenerationQuotaAuthority({
			path: join(directory, "generation-quota.sqlite"),
			scopeId: "generation:test",
			initialYards:
				mode === "generation-quota-tenant-full"
					? Array.from({ length: 5 }, (_, index) => ({
							yardId: `yard:existing-${index}`,
							ownerTenantId: "local",
						}))
					: [],
			maxConcurrentGenerations: 1,
			maxYardsPerTenant: 5,
			verifyReady: () => mode !== "generation-quota-ready-unverified",
		});
		if (mode === "generation-quota-concurrent-full")
			quota.reserve({
				idempotencyKey: contentHashOf("other-quota-key"),
				attemptId: "other-attempt",
				ownerTenantId: "other-tenant",
				yardId: "yard:other",
				planHash: contentHashOf("other-quota-plan"),
				maxConcurrentGenerations: 1,
				maxYardsPerTenant: 5,
			});
		const quote = create(HostingQuoteSchema, {
			quoteId: "azure-generation",
			yardId: generationPlan.expectedYardId,
			providerId: "azure",
			ownerTenantId: "local",
			currency: "USD",
			totalMicros: 10,
			liabilityBoundMicros: 20,
			components: [{ name: "provision-and-runtime", costMicros: 10 }],
			requestDigest: contentHashOf(request),
			observedAt: "2026-10-29T00:00:00Z",
			validUntil: "2026-11-01T00:00:00Z",
		});
		const preGenSpecial =
			mode === "foreign-camp-before-generation" ||
			mode === "unverified-camp-before-generation" ||
			mode === "invalid-residency-before-generation" ||
			mode === "exact-yard-mismatch-before-generation";
		if (!preGenSpecial) {
			bindTestYardWork(quote, request, "broker:azure-gen", azureCatalog, {
				generationPlanHash:
					mode === "wrong-generation-plan"
						? contentHashOf("another-generation")
						: generationPlan.planHash,
			});
		} else {
			const work = prepareYardHostingWork({
				request: baseRequest,
				brokerId: "broker:azure-gen",
				ownerTenantId: "local",
				catalog: azureCatalog,
				yardId: generationPlan.expectedYardId,
				providerId: "azure",
				generationPlanHash: generationPlan.planHash,
			});
			if ("error" in work) throw new Error("generation work fixture failed");
			quote.workDigest = contentHashOf({
				schemaVersion: "hobo.yard-hosting-work/v1",
				requestDigest: quote.requestDigest,
				brokerId: "broker:azure-gen",
				ownerTenantId: "local",
				catalogHash: azureCatalog.catalogHash,
				yardId: generationPlan.expectedYardId,
				providerId: "azure",
				placements: work.placements,
				generationPlanHash: generationPlan.planHash,
			});
		}
		if (mode === "missing-generation-work") quote.workDigest = "";
		const reservationId = `hosting:broker:azure-gen:${request.requestId}`;
		let provisionCalls = 0;
		let inspectCalls = 0;
		let changeContext: (() => void) | undefined;
		let changeQuota: (() => void) | undefined;
		const noSignals =
			mode === "generation-not-ready-no-signal" ||
			mode === "generation-registered-no-signal" ||
			mode === "generation-ready-no-signal";
		const readySignalMutations = new Map<
			Mode,
			{
				attemptId?: string;
				yardId?: string;
				idempotencyKey?: string;
				runtimeId?: string;
				ownerTenantId?: string;
			}
		>([
			[
				"generation-unrelated-ready-signal",
				{ attemptId: `gen-unrelated-${identitySuffix}` },
			],
			[
				"generation-foreign-yard-signal",
				{ yardId: `yard:unexpected-${identitySuffix}` },
			],
			[
				"generation-signal-foreign-key",
				{ idempotencyKey: `sha256:unexpected-${identitySuffix}` },
			],
			[
				"generation-signal-foreign-runtime",
				{ runtimeId: `runtime:unexpected-${identitySuffix}` },
			],
			[
				"generation-signal-foreign-tenant",
				{ ownerTenantId: `tenant:unexpected-${identitySuffix}` },
			],
		]);
		const connector = {
			...nativeConnector,
			signalsFor(id: string) {
				if (noSignals) return [];
				if (mode === "signals-unavailable")
					throw new Error("signals unavailable");
				return nativeConnector.signalsFor(id).map((signal) => {
					if (
						mode === "generation-progress-missing-attempt" &&
						signal.kind === "resourceGroup.created"
					) {
						const payload = { ...signal.payload };
						delete payload.attemptId;
						return { ...signal, payload };
					}
					if (signal.kind !== "managedEnvironment.ready") return signal;
					const payload = { ...signal.payload };
					const signalMutation = readySignalMutations.get(mode);
					if (mode === "generation-signal-missing-attempt")
						delete payload.attemptId;
					else if (signalMutation) Object.assign(payload, signalMutation);
					return { ...signal, payload };
				});
			},
			async provision(plan: Parameters<typeof nativeConnector.provision>[0]) {
				provisionCalls++;
				expect(authority.lookup(reservationId)?.executionDigest).toBe(
					contentHashOf({
						kind: "yard-generation",
						requestDigest: quote.requestDigest,
						planHash: plan.planHash,
					}),
				);
				if (mode === "release-race") {
					const competitor = createSqliteBudgetAdmissionAuthority({
						path: join(directory, "budget.sqlite"),
						snapshot: authority.read(now),
						now: () => now,
					});
					try {
						expect(() =>
							competitor.release(reservationId, true, "cancelled-before-claim"),
						).toThrow("execution-claimed");
					} finally {
						competitor.close();
					}
				}
				const result = await nativeConnector.provision(plan);
				generationFinished = true;
				if (
					mode === "wrong-generated-yard-id" ||
					mode === "wrong-generated-yard-uncertainty-fails" ||
					mode === "wrong-generated-yard-uncertainty-both-missing-execution"
				)
					return { ...result, yardId: "yard:unexpected" };
				if (mode === "wrong-generation-attempt-id")
					return { ...result, attemptId: "gen-unexpected" };
				if (mode === "generation-registered-no-signal")
					return { ...result, status: "registered" as const };
				if (
					mode === "generation-not-ready-no-signal" ||
					mode === "generation-started-ready-signal" ||
					mode === "generation-unrelated-ready-signal"
				)
					return { ...result, status: "started" as const };
				if (mode === "generation-policy-after-effect")
					Object.assign(allowPolicy, { effect: "deny" });
				if (mode === "generation-runtime-after-effect") {
					const runtime = runtimes.snapshot().runtimes[0];
					if (!runtime) throw new Error("runtime fixture missing");
					runtimes.register({ ...runtime, status: "disabled" });
				}
				if (
					mode === "context-after-generation" ||
					mode === "uncertain-write-failed"
				)
					changeContext?.();
				return result;
			},
			async inspect(attemptId: string) {
				inspectCalls++;
				const inspected = await nativeConnector.inspect(attemptId);
				return mode === "wrong-yard-on-inspect"
					? { ...inspected, yardId: "yard:unexpected" }
					: inspected;
			},
		};
		const connectors = new Map([[connector.id, connector]]);
		if (mode === "generation-connector-id-mismatch")
			Object.assign(connector, { id: "different-connector" });
		let runtimeReadsAvailable = mode !== "generation-runtime-read-initial";
		if (
			mode === "generation-runtime-read-unavailable" ||
			mode === "generation-runtime-read-initial"
		) {
			const snapshot = runtimes.snapshot.bind(runtimes);
			Object.assign(runtimes, {
				snapshot() {
					if (!runtimeReadsAvailable)
						throw new Error("runtime catalog unavailable");
					return snapshot();
				},
			});
		}
		let redirectedProvisionCalls = 0;
		let lookupsAfterClaim = 0;
		if (mode === "generation-lookup-redirect") {
			const normalLookup = connectors.get.bind(connectors);
			Object.assign(connectors, {
				get(id: string) {
					if (authority.lookup(reservationId)?.executionDigest)
						lookupsAfterClaim++;
					if (lookupsAfterClaim === 2)
						return {
							...connector,
							async provision(
								plan: Parameters<typeof nativeConnector.provision>[0],
							) {
								redirectedProvisionCalls++;
								return nativeConnector.provision(plan);
							},
						};
					return normalLookup(id);
				},
			});
		}
		let attemptedExecutionDigest = "";
		let retainedBudgetHold: ReturnType<typeof authority.reserve> | undefined;
		const financial = {
			...authority,
			uncertain(id: string) {
				if (
					mode === "uncertain-write-failed" ||
					mode === "generation-budget-claim-uncertain-write-failed" ||
					mode === "generation-budget-claim-commits-uncertain-write-failed" ||
					mode === "wrong-generated-yard-uncertainty-fails"
				)
					throw new Error("storage unavailable");
				if (mode === "generation-budget-claim-uncertain-not-stored") {
					const held = authority.lookup(id);
					if (!held) throw new Error("fixture budget hold missing");
					return { ...held, status: "uncertain" };
				}
				if (mode === "generation-budget-claim-uncertain-commits-then-fails") {
					authority.uncertain(id);
					throw new Error("uncertainty acknowledgement lost");
				}
				if (mode === "generation-budget-claim-uncertain-mutable-hold") {
					if (!retainedBudgetHold)
						throw new Error("fixture budget hold missing");
					retainedBudgetHold.quoteId = "mutated-quote";
					return { ...authority.uncertain(id), quoteId: "mutated-quote" };
				}
				const base = authority.uncertain(id);
				const uncertainPatches = new Map<Mode, Partial<typeof base>>([
					[
						"generation-budget-claim-uncertain-wrong-binding",
						{ quoteId: "wrong-quote" },
					],
					[
						"generation-budget-claim-uncertain-returned-quote-digest",
						{ quoteDigest: "wrong-quote-digest" },
					],
					[
						"generation-budget-claim-uncertain-returned-execution",
						{ executionDigest: "wrong-execution" },
					],
					[
						"generation-budget-claim-uncertain-both-wrong-execution",
						{ executionDigest: "wrong-execution" },
					],
					[
						"generation-budget-claim-uncertain-returned-expected-execution",
						{ executionDigest: attemptedExecutionDigest },
					],
					[
						"wrong-generated-yard-uncertainty-both-missing-execution",
						{ executionDigest: "" },
					],
				]);
				const uncertainPatch = uncertainPatches.get(mode);
				return uncertainPatch ? { ...base, ...uncertainPatch } : base;
			},
			lookup(id: string) {
				if (
					mode === "lookup-unavailable" ||
					(mode === "lookup-after-generation" && generationFinished)
				)
					throw new Error("storage unavailable");
				const reservation = authority.lookup(id);
				if (reservation?.status === "uncertain") {
					const uPatch = new Map<Mode, Partial<typeof reservation>>([
						[
							"generation-budget-claim-uncertain-mutable-hold",
							{ quoteId: "mutated-quote" },
						],
						[
							"generation-budget-claim-uncertain-stored-mismatch",
							{ requestDigest: "wrong-request" },
						],
						[
							"generation-budget-claim-uncertain-stored-quote-digest",
							{ quoteDigest: "wrong-quote-digest" },
						],
						[
							"generation-budget-claim-uncertain-stored-execution",
							{ executionDigest: "wrong-execution" },
						],
						[
							"generation-budget-claim-uncertain-both-wrong-execution",
							{ executionDigest: "wrong-execution" },
						],
						[
							"generation-budget-claim-uncertain-stored-expected-execution",
							{ executionDigest: attemptedExecutionDigest },
						],
						[
							"wrong-generated-yard-uncertainty-both-missing-execution",
							{ executionDigest: "" },
						],
					]);
					const storedPatch = uPatch.get(mode);
					if (storedPatch) return { ...reservation, ...storedPatch };
				}
				if (mode === "generation-budget-hold-wrong-binding" && reservation)
					return { ...reservation, quoteDigest: "wrong-quote-digest" };
				if (
					mode === "generation-budget-fence-changed-before-provider" &&
					budgetFenceTampered &&
					reservation?.status === "held"
				)
					return { ...reservation, executionDigest: "" };
				if (mode === "generation-policy-before-claim" && reservation)
					Object.assign(allowPolicy, { effect: "deny" });
				if (mode === "changed-plan-before-claim" && reservation)
					runtimePermissions.push("unquoted-permission");
				if (mode === "context-before-claim" && reservation) changeContext?.();
				return reservation;
			},
			claimExecution(input: Parameters<typeof authority.claimExecution>[0]) {
				attemptedExecutionDigest = input.executionDigest;
				if (mode === "generation-budget-fence-not-stored") {
					const held = authority.lookup(input.reservationId);
					if (!held) throw new Error("fixture budget hold missing");
					return { ...held, executionDigest: input.executionDigest };
				}
				if (
					CLAIM_MODES.has(mode) &&
					mode !== "generation-budget-claim-commits-then-fails" &&
					mode !== "generation-budget-claim-commits-uncertain-write-failed"
				)
					throw new Error("budget execution claim acknowledgement lost");
				const claimed = authority.claimExecution(input);
				if (
					mode === "generation-budget-claim-commits-then-fails" ||
					mode === "generation-budget-claim-commits-uncertain-write-failed"
				)
					throw new Error("budget execution claim acknowledgement lost");
				const fencePatches = new Map<Mode, Partial<typeof claimed>>([
					[
						"generation-budget-fence-wrong-binding",
						{ requestDigest: "wrong-request" },
					],
					["generation-budget-fence-wrong-quote", { quoteId: "wrong-quote" }],
					[
						"generation-budget-fence-wrong-digest",
						{ quoteDigest: "wrong-quote-digest" },
					],
					[
						"generation-budget-fence-wrong-amount",
						{ reservedMicros: claimed.reservedMicros + 1 },
					],
					[
						"generation-budget-fence-wrong-execution",
						{ executionDigest: "wrong-execution" },
					],
				]);
				if (mode === "generation-budget-fence-wrong-identity") {
					if (!claimed.identity)
						throw new Error("fixture budget identity missing");
					return {
						...claimed,
						identity: { ...claimed.identity, budgetId: "wrong-budget" },
					};
				}
				const fencePatch = fencePatches.get(mode);
				if (fencePatch) return { ...claimed, ...fencePatch };
				if (mode === "generation-quota-removed-after-claim") changeQuota?.();
				if (mode === "generation-runtime-after-claim") {
					const runtime = runtimes.snapshot().runtimes[0];
					if (!runtime) throw new Error("runtime fixture missing");
					runtimes.register({ ...runtime, status: "disabled" });
				}
				if (mode === "changed-plan-during-claim")
					runtimePermissions.push("unquoted-permission");
				if (mode === "expiry-after-claim") now = "2026-11-02T00:00:00Z";
				return claimed;
			},
			reserve(input: Parameters<typeof authority.reserve>[0]) {
				if (
					mode === "generation-budget-fails-after-quota" ||
					mode === "generation-quota-cancel-fails" ||
					mode === "generation-quota-cancel-not-stored" ||
					mode === "generation-quota-cancel-evidence-unavailable"
				)
					throw new Error("budget reservation unavailable");
				const reservation = authority.reserve(input);
				if (mode === "generation-budget-claim-uncertain-mutable-hold") {
					retainedBudgetHold = { ...reservation };
					return retainedBudgetHold;
				}
				if (mode === "generation-budget-reserve-wrong-binding")
					return { ...reservation, quoteId: "wrong-quote" };
				if (mode === "generation-budget-commits-then-fails")
					throw new Error("budget reservation acknowledgement lost");
				if (mode === "cancel-before-claim")
					authority.release(reservationId, true, "cancelled-before-claim");
				return reservation;
			},
		};
		let authorizationCalls = 0;
		let quotaReserveCalls = 0;
		try {
			const deps: YardFirstPlacementDeps = {
				foldResolvers: localFoldResolvers(
					Object.values(YARD_GENERATION_CONNECTORS).map(
						createGenerationSignalResolver,
					),
				),
				brokerId: "broker:azure-gen",
				hostingBudget: {
					authority: financial,
					quotes: [quote],
					now: () => now,
				},
				authorizeHosting(input) {
					authorizationCalls++;
					if (
						mode === "generation-policy-before-receipt" &&
						authorizationCalls === 2
					)
						Object.assign(allowPolicy, { effect: "deny" });
					if (mode === "generation-runtime-catalog-replaced")
						Object.assign(deps, { runtimeCatalog: createYardRuntimeCatalog() });
					if (mode === "generation-lookup-method-replaced") {
						const originalLookup = connectors.get.bind(connectors);
						Object.assign(connectors, {
							get: (id: string) => originalLookup(id),
						});
					}
					if (mode === "generation-runtime-read-unavailable")
						runtimeReadsAvailable = false;
					if (mode === "generation-quota-replaced")
						Object.assign(deps, { generationQuota: { ...quota } });
					if (mode === "generation-policy-replaced")
						Object.assign(deps, { generationPolicy: { ...allowPolicy } });
					if (mode === "generation-registry-replaced")
						Object.assign(deps, { connectors: new Map(connectors) });
					if (mode === "generation-snapshot-method-replaced") {
						const originalSnapshot = runtimes.snapshot.bind(runtimes);
						Object.assign(runtimes, { snapshot: () => originalSnapshot() });
					}
					if (mode === "generation-connector-replaced")
						connectors.set(connector.id, { ...connector });
					if (mode === "generation-method-replaced")
						Object.assign(connector, {
							provision: async (
								p: Parameters<typeof nativeConnector.provision>[0],
							) => {
								provisionCalls++;
								return nativeConnector.provision(p);
							},
						});
					if (mode === "generation-policy-revoked")
						Object.assign(allowPolicy, { effect: "deny" });
					if (mode === "generation-runtime-revoked") {
						const runtime = runtimes.snapshot().runtimes[0];
						if (!runtime) throw new Error("runtime fixture missing");
						runtimes.register({ ...runtime, status: "disabled" });
					}
					if (mode === "changed-plan-during-policy")
						runtimePermissions.push("unquoted-permission");
					const effect =
						mode === "generation-quota-policy-denied" ? "deny" : "allow";
					return {
						gate: { effect, reasons: [], events: [] },
						proof: create(HostingPolicyProofSchema, {
							requestDigest: input.requestDigest,
							quoteId: input.quote.quoteId,
							quoteDigest: input.quoteDigest,
							identity: input.identity,
							policyHash: "approved-azure-policy",
							effect,
							obligationsSatisfied: true,
							evidenceRef: "gatekeeper:approved",
						}),
					};
				},
				catalog: azureCatalog,
				runtimeCatalog: runtimes,
				generationPolicy: allowPolicy,
				connectors,
				seedLocalYard: false,
			};
			if (mode !== "generation-quota-unavailable")
				Object.assign(deps, { generationQuota: quota });
			if (mode === "generation-quota-policy-denied")
				Object.assign(deps, {
					generationQuota: {
						...quota,
						reserve(i: Parameters<typeof quota.reserve>[0]) {
							quotaReserveCalls++;
							return quota.reserve(i);
						},
					},
				});
			if (
				mode === "generation-quota-reserve-fails" ||
				mode === "generation-quota-reserve-commits-then-fails"
			)
				Object.assign(deps, {
					generationQuota: {
						...quota,
						reserve(i: Parameters<typeof quota.reserve>[0]) {
							if (mode === "generation-quota-reserve-commits-then-fails")
								quota.reserve(i);
							throw new Error("quota reservation acknowledgement lost");
						},
					},
				});
			if (
				mode === "generation-quota-claim-fails" ||
				mode === "generation-quota-claim-commits-then-fails" ||
				mode === "generation-quota-fence-not-stored"
			)
				Object.assign(deps, {
					generationQuota: {
						...quota,
						claimExecution(i: Parameters<typeof quota.claimExecution>[0]) {
							if (mode === "generation-quota-fence-not-stored") {
								const claim = quota.lookup(i.idempotencyKey);
								if (!claim) throw new Error("fixture quota claim missing");
								return {
									kind: "claimed" as const,
									claim: { ...claim, executionClaimed: true },
								};
							}
							if (mode === "generation-quota-claim-commits-then-fails")
								quota.claimExecution(i);
							throw new Error("quota claim unavailable");
						},
					},
				});
			if (
				mode === "generation-quota-cancel-fails" ||
				mode === "generation-budget-claim-cancel-failed" ||
				mode === "generation-quota-cancel-not-stored"
			)
				Object.assign(deps, {
					generationQuota: {
						...quota,
						cancelUnclaimed(i: Parameters<typeof quota.cancelUnclaimed>[0]) {
							if (mode === "generation-quota-cancel-not-stored")
								return {
									kind: "cancelled" as const,
									requestDigest: contentHashOf(i),
								};
							throw new Error("quota cancellation unavailable");
						},
					},
				});
			if (mode === "generation-quota-cancel-evidence-unavailable")
				Object.assign(deps, {
					generationQuota: { ...quota, lookupCancellation: () => undefined },
				});
			if (
				mode === "generation-quota-changed-before-provider" ||
				mode === "generation-budget-fence-changed-before-provider"
			) {
				let scheduled = false;
				Object.assign(deps, {
					generationQuota: {
						...quota,
						lookup(key: Parameters<typeof quota.lookup>[0]) {
							const claim = quota.lookup(key);
							if (
								!scheduled &&
								authority.lookup(reservationId)?.executionDigest
							) {
								scheduled = true;
								queueMicrotask(() => {
									if (mode === "generation-quota-changed-before-provider")
										Object.assign(deps, { generationQuota: undefined });
									else budgetFenceTampered = true;
								});
							}
							return claim;
						},
					},
				});
			}
			if (mode === "generation-quota-not-durable")
				Object.assign(deps, {
					generationQuota: { ...quota, persistence: "volatile" },
				});
			if (mode === "generation-quota-no-fencing")
				Object.assign(deps, {
					generationQuota: {
						...quota,
						claimExecution: undefined,
						cancelUnclaimed: undefined,
					},
				});
			if (mode === "generation-quota-claim-mismatch")
				Object.assign(deps, {
					generationQuota: {
						...quota,
						reserve(i: Parameters<typeof quota.reserve>[0]) {
							const r = quota.reserve(i);
							return {
								...r,
								claim: {
									...r.claim,
									ownerTenantId: `foreign-${identitySuffix}`,
								},
							};
						},
					},
				});
			if (mode === "generation-quota-ready-not-stored")
				Object.assign(deps, {
					generationQuota: {
						...quota,
						markReady(i: Parameters<typeof quota.markReady>[0]) {
							const claim = quota.lookup(i.idempotencyKey);
							if (!claim) throw new Error("fixture quota claim missing");
							return {
								...claim,
								status: "ready" as const,
								readyEvidenceRef: "forged",
							};
						},
					},
				});
			if (mode.startsWith("generation-normalizer-")) {
				const resolver = createGenerationSignalResolver(
					YARD_GENERATION_CONNECTORS.azure,
				);
				let pendingYard: JsonBag | undefined;
				Object.assign(deps, {
					foldResolvers: [
						{
							...resolver,
							normalize(signal: Parameters<typeof resolver.normalize>[0]) {
								if (
									mode === "generation-normalizer-mutable-event" &&
									signal.kind === "resourceGroup.created"
								) {
									const yard = cloneAsJson(
										localYardInstance({
											yardId: String(signal.payload.yardId),
											ownerTenantId: "local",
											providerId: "azure",
											runtimeId: "azure.yard-runtime/v1",
										}),
									);
									if (!isJsonObject(yard)) throw new Error("bad fixture Yard");
									pendingYard = { ...yard, status: "registering" };
									return [
										{
											type: YARD_EVENTS.Registered,
											data: { yard: pendingYard },
										},
									];
								}
								if (pendingYard) {
									pendingYard.yardId = "yard:unexpected";
									pendingYard = undefined;
								}
								if (mode === "generation-normalizer-forged-placement")
									return [
										yardEvent(YARD_EVENTS.PlacementResolved, {
											requestId: request.requestId,
										}),
									];
								if (mode === "generation-normalizer-sequence")
									return resolver.normalize(signal).map((e) => ({
										...e,
										seq: Number.MAX_SAFE_INTEGER,
									}));
								if (
									(mode === "generation-normalizer-ready-registration" ||
										mode === "generation-normalizer-ready-status") &&
									signal.kind === "resourceGroup.created"
								) {
									const yard = localYardInstance({
										yardId: String(signal.payload.yardId),
										ownerTenantId: "local",
										providerId: "azure",
										runtimeId: "azure.yard-runtime/v1",
									});
									return mode === "generation-normalizer-ready-registration"
										? [yardEvent(YARD_EVENTS.Registered, { yard })]
										: [
												yardEvent(YARD_EVENTS.Registered, {
													yard: { ...yard, status: "registering" },
												}),
												yardEvent(YARD_EVENTS.StatusChanged, {
													yardId: yard.yardId,
													status: "ready",
												}),
											];
								}
								if (mode === "generation-normalizer-ready-no-attempt")
									return resolver.normalize(signal).map((e) => {
										if (e.type !== YARD_EVENTS.Ready) return e;
										const { attemptId: _a, ...data } = e.data;
										return { ...e, data };
									});
								return resolver.normalize(signal).map((e) =>
									e.type === YARD_EVENTS.Registered &&
									mode === "generation-normalizer-foreign-yard"
										? yardEvent(YARD_EVENTS.Registered, {
												yard: {
													...localYardInstance({
														yardId: "yard:unexpected",
														ownerTenantId: "local",
														providerId: "azure",
														runtimeId: "azure.yard-runtime/v1",
													}),
													status: "registering",
												},
											})
										: e,
								);
							},
						},
					],
				});
			}
			changeContext = () => Object.assign(deps, { hostingBudget: undefined });
			changeQuota = () => Object.assign(deps, { generationQuota: undefined });
			const result = await resolveBindleDeployment(request, deps);
			const spec: OutcomeSpec | undefined =
				pickByMode(OUTCOMES, mode) ??
				(REVOKED_PRE_EFFECT.has(mode)
					? { prov: 0, resStatus: "none", quota: "none" }
					: FENCE_WRONG_MODES.has(mode)
						? { prov: 0, resStatus: "uncertain", quota: "none" }
						: CLAIM_MODES.has(mode)
							? {
									prov: 0,
									resStatus: CLAIM_WRITE_FAIL_STATUS.has(mode)
										? "held"
										: "uncertain",
									resDigest:
										mode === "generation-budget-claim-commits-then-fails" ||
										mode ===
											"generation-budget-claim-commits-uncertain-write-failed"
											? "nonempty"
											: "empty",
									reserved: 20,
									quota:
										mode === "generation-budget-claim-cancel-failed"
											? "unclaimed"
											: "none",
									msg: CLAIM_NO_UNCERTAIN_MSG.has(mode)
										? mode === "generation-budget-claim-cancel-failed"
											? "quota reservation requires reconciliation"
											: "budget execution claim outcome is unknown"
										: "uncertain budget status could not be recorded",
								}
							: DENIED_POLICY_CODES.has(mode)
								? {
										code: "yard-generation-denied",
										auth: 0,
										prov: 0,
										resStatus: "none",
										reserved: 0,
									}
								: QUOTA_UNAVAIL_MODES.has(mode)
									? {
											code: "yard-generation-quota-unavailable",
											auth: 0,
											prov: 0,
											resStatus: "none",
											reserved: 0,
										}
									: undefined);
			if (spec) {
				expect(result.outcome).toBe("rejected");
				if (spec.code !== undefined)
					expect(result.reasons?.[0]?.code).toBe(spec.code);
				if (spec.msg instanceof RegExp)
					expect(result.reasons?.[0]?.message).toMatch(spec.msg);
				else if (spec.msg !== undefined)
					expect(result.reasons?.[0]?.message).toContain(spec.msg);
				if (spec.notMsg !== undefined)
					expect(result.reasons?.[0]?.message).not.toContain(spec.notMsg);
				if (CLAIM_MODES.has(mode))
					expect(result.reasons?.[0]?.message).toContain(
						"budget execution claim outcome is unknown",
					);
				if (spec.prov !== undefined) expect(provisionCalls).toBe(spec.prov);
				if (spec.auth !== undefined) expect(authorizationCalls).toBe(spec.auth);
				if (spec.quotaReserve !== undefined)
					expect(quotaReserveCalls).toBe(spec.quotaReserve);
				if (spec.redProv !== undefined)
					expect(redirectedProvisionCalls).toBe(spec.redProv);
				const reservation = authority.lookup(reservationId);
				if (spec.resStatus === "none") expect(reservation).toBeUndefined();
				else if (spec.resStatus)
					expect(reservation?.status).toBe(spec.resStatus);
				if (spec.resDigest === "empty")
					expect(reservation?.executionDigest).toBe("");
				else if (spec.resDigest === "nonempty")
					expect(reservation?.executionDigest).not.toBe("");
				if (spec.reserved !== undefined)
					expect(authority.read(now).reservedMicros).toBe(spec.reserved);
				const claim = quota.lookup(generationPlan.idempotencyKey);
				if (spec.quota === "none") expect(claim).toBeUndefined();
				else if (spec.quota === "pending")
					expect(claim?.status).toBe("pending");
				else if (spec.quota === "unclaimed")
					expect(claim?.executionClaimed).toBe(false);
				else if (spec.quota === "claimed")
					expect(claim?.executionClaimed).toBe(true);
				if (spec.quotaCancel)
					expect(
						quota.lookupCancellation(generationPlan.idempotencyKey),
					).toBeTruthy();
				return;
			}
			if (SIGNAL_MODES.has(mode)) {
				expect(result.outcome).toBe("rejected");
				expect(result.reasons?.[0]?.code).toBe("yard-generation-uncertain");
				expect(result.receipt).toBeUndefined();
				expect(result.events.some((e) => e.type === YARD_EVENTS.Ready)).toBe(
					false,
				);
				expect(
					result.events.some(
						(e) =>
							e.type === YARD_EVENTS.GenerationProgressed ||
							e.type === YARD_EVENTS.GenerationProvisioned,
					),
				).toBe(false);
				expect(result.foldState.yards["yard:unexpected"]).toBeUndefined();
				expect(
					result.foldState.yards[`yard:unexpected-${identitySuffix}`],
				).toBeUndefined();
				expect(authority.lookup(reservationId)?.status).toBe("uncertain");
				return;
			}
			expect(result.outcome).toBe("resolved");
			expect(quota.lookup(generationPlan.idempotencyKey)?.status).toBe("ready");
			expect(result.generationAttemptId).toBeTruthy();
			expect(
				result.events.some((e) => e.type === YARD_EVENTS.GenerationStarted),
			).toBe(true);
			expect(result.events.some((e) => e.type === YARD_EVENTS.Ready)).toBe(
				true,
			);
			expect(result.receipt?.selectedProviderId).toBe("azure");
			if (mode === "generation-normalizer-mutable-event")
				expect(result.foldState.yards["yard:unexpected"]).toBeUndefined();
			if (mode === "generation-normalizer-sequence")
				expect(result.foldState.seq).toBeLessThan(1000);
			if (mode === "exact-yard-match-generation")
				expect(result.receipt?.selectedYardId).toBe(
					request.yard.requestedYardId,
				);
			expect(authority.read(now).reservedMicros).toBe(20);
			if (mode === "wrong-yard-on-inspect" || mode === "claimed-retry") {
				const retry = await resolveBindleDeployment(request, deps);
				expect(retry.outcome).toBe(
					mode === "wrong-yard-on-inspect" ? "rejected" : "resolved",
				);
				expect(provisionCalls).toBe(1);
				expect(inspectCalls).toBe(1);
				if (mode === "wrong-yard-on-inspect") {
					expect(retry.reasons?.[0]?.code).toBe("yard-generation-id-mismatch");
					expect(authority.lookup(reservationId)?.status).toBe("uncertain");
				} else expect(authority.read(now).reservedMicros).toBe(20);
			}
		} finally {
			quota.close();
			authority.close();
			rmSync(directory, { recursive: true, force: true });
		}
	}
	it.each(
		generationModes,
	)("funds Azure generation before provider effects: %s", async (mode) =>
		exerciseGeneration(mode));
	it("refuses generated foreign signal identities before folding", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom(
					"generation-unrelated-ready-signal",
					"generation-foreign-yard-signal",
					"generation-signal-missing-attempt",
					"generation-signal-foreign-key",
					"generation-signal-foreign-runtime",
					"generation-signal-foreign-tenant",
				),
				fc.string(),
				async (mode, suffix) =>
					exerciseGeneration(mode, Buffer.from(suffix).toString("hex")),
			),
			{ seed: 614_590, numRuns: 40 },
		);
	}, 30_000);
	it("preserves quota admission across generated failure scenarios", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom(
					"normal",
					"generation-quota-unavailable",
					"generation-quota-no-fencing",
					"generation-quota-reserve-fails",
					"generation-quota-reserve-commits-then-fails",
					"generation-quota-concurrent-full",
					"generation-quota-tenant-full",
					"generation-quota-claim-mismatch",
					"generation-quota-ready-not-stored",
					"generation-quota-policy-denied",
					"generation-quota-removed-after-claim",
					"generation-quota-changed-before-provider",
					"generation-budget-fails-after-quota",
					"generation-budget-commits-then-fails",
					"generation-budget-fence-not-stored",
					"generation-budget-fence-wrong-binding",
					"generation-budget-fence-wrong-quote",
					"generation-budget-fence-wrong-digest",
					"generation-budget-fence-wrong-amount",
					"generation-budget-fence-wrong-identity",
					"generation-budget-fence-wrong-execution",
					"generation-budget-fence-changed-before-provider",
					"generation-budget-hold-wrong-binding",
					"generation-budget-reserve-wrong-binding",
					"generation-budget-claim-fails",
					"generation-budget-claim-commits-then-fails",
					"generation-budget-claim-uncertain-write-failed",
					"generation-budget-claim-commits-uncertain-write-failed",
					"generation-budget-claim-uncertain-not-stored",
					"generation-budget-claim-uncertain-commits-then-fails",
					"generation-budget-claim-uncertain-wrong-binding",
					"generation-budget-claim-uncertain-stored-mismatch",
					"generation-budget-claim-uncertain-returned-quote-digest",
					"generation-budget-claim-uncertain-stored-quote-digest",
					"generation-budget-claim-uncertain-returned-execution",
					"generation-budget-claim-uncertain-stored-execution",
					"generation-budget-claim-uncertain-both-wrong-execution",
					"generation-budget-claim-uncertain-returned-expected-execution",
					"generation-budget-claim-uncertain-stored-expected-execution",
					"generation-budget-claim-cancel-failed",
					"generation-budget-claim-uncertain-mutable-hold",
					"generation-quota-claim-fails",
					"generation-quota-fence-not-stored",
					"generation-quota-claim-commits-then-fails",
					"generation-quota-cancel-fails",
					"generation-quota-cancel-not-stored",
					"generation-quota-cancel-evidence-unavailable",
				),
				fc.string(),
				async (mode, suffix) =>
					exerciseGeneration(mode, Buffer.from(suffix).toString("hex")),
			),
			{ seed: 614_598, numRuns: 40 },
		);
	});
	it("fences generated policy, runtime and connector changes", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.constantFrom(
					"normal",
					"generation-policy-revoked",
					"generation-connector-id-mismatch",
					"generation-runtime-read-unavailable",
					"generation-runtime-read-initial",
					"generation-policy-replaced",
					"generation-policy-before-receipt",
					"generation-runtime-catalog-replaced",
					"generation-lookup-method-replaced",
					"generation-snapshot-method-replaced",
					"generation-registry-replaced",
					"generation-lookup-redirect",
					"generation-runtime-revoked",
					"generation-connector-replaced",
					"generation-method-replaced",
					"generation-policy-before-claim",
					"generation-runtime-after-claim",
					"generation-policy-after-effect",
					"generation-runtime-after-effect",
				),
				async (mode) => exerciseGeneration(mode),
			),
			{ seed: 614528, numRuns: 40 },
		);
	}, 30_000);
});
