import { randomUUID } from "node:crypto";
import { clone, toJsonString } from "@bufbuild/protobuf";
import { isUnavailablePricingUnit } from "@hobo/core";
import {
	cloneAsJson,
	isJsonBoolean,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
} from "@hobo/core/json";
import { first } from "@hobo/core/total-access";
import { compareDecimal, type Decimal } from "@hobo/economics-pricing";
import {
	isProviderYard,
	type ProviderYard,
	yardToContract,
} from "@hobo/stations/yard";
import {
	assertBudgetQuoteCapacity,
	type BudgetAdmissionAuthority,
	BudgetAdmissionDeniedError,
	type BudgetIdentity,
	BudgetIdentitySchema,
	type BudgetReservation,
	BudgetReservationSchema,
	budgetIdentityKey,
	type HostingPolicyProof,
	HostingPolicyProofSchema,
	type HostingQuote,
	HostingQuoteSchema,
	hostingQuoteDigest,
	validateHostingQuote,
} from "../budget-authority.js";
import { assessCatalogPrice } from "../catalog-price.js";
import type { GateDecision } from "../planes.js";
import type {
	BrokerCatalog,
	BrokerCatalogDefinition,
	PlacementDecision,
} from "../types.js";
import { hasUnverifiedCampConstraints } from "./camp-constraints.js";
import { defaultYardGenerationConnectors } from "./connectors.js";
import {
	createDefaultEventStoreFoldResolvers,
	createEventStoreFoldResolverRegistry,
	type ProviderNativeSignal,
	type YardEventStoreFoldResolver,
} from "./event-store-resolvers.js";
import { YARD_EVENTS, type YardEvent, yardEvent } from "./events.js";
import {
	emptyYardEventStoreState,
	foldYardEventStore,
	inventorySnapshotFromFold,
	type YardEventStoreState,
} from "./folds.js";
import {
	createYardGenerationSaga,
	DEFAULT_YARD_GENERATION_POLICY,
	planYardGeneration,
	type YardGenerationConnector,
} from "./generation.js";
import {
	type YardGenerationQuotaAuthority,
	type YardGenerationQuotaClaim,
	YardGenerationQuotaDeniedError,
	type YardGenerationQuotaRequest,
} from "./generation-quota.js";
import { createYardRuntimeCatalog, localYardInstance } from "./inventory.js";
import { matchYard } from "./matching.js";
import { parseBindleDeploymentRequest } from "./request-boundary.js";
import {
	buildExecutionUnits,
	composeResolverPins,
	defaultProviderResolvers,
	EMPTY_RESOLVER_CONFIG,
} from "./resolvers.js";
import {
	BINDLE_DEPLOYMENT_REQUEST_SCHEMA,
	type BindleDeploymentRequest,
	type ContentHash,
	contentHashOf,
	type LocalHostingProof,
	parseYardLayout,
	YARD_PLACEMENT_RECEIPT_SCHEMA,
	type YardFundingDisclosure,
	type YardGenerationPolicy,
	type YardInstanceRegistration,
	type YardPlacementReceipt,
	type YardPlacementRequest,
} from "./types.js";

export interface LocalHostingAuthorizationContext {
	readonly brokerId: string;
	readonly request: BindleDeploymentRequest;
	readonly requestDigest: ContentHash;
	readonly catalogHash: string;
	readonly yardId: string;
	readonly providerId: string;
	readonly ownerTenantId: string;
	readonly placements: readonly Readonly<PlacementDecision>[];
	readonly bindingDigest: ContentHash;
}

class GenerationQuotaAdmissionError extends Error {}

export const MAX_YARD_QUOTE_PLANS = 128;

export interface YardHostingWorkInput {
	readonly request: BindleDeploymentRequest;
	readonly brokerId: string;
	readonly ownerTenantId: string;
	readonly catalog: BrokerCatalog;
	readonly yardId: string;
	readonly providerId: string;
	readonly yardRegions?: readonly string[] | undefined;
	readonly generationPlanHash?: ContentHash | undefined;
}

function hostingWorkDigest(input: {
	readonly requestDigest: ContentHash;
	readonly brokerId: string;
	readonly ownerTenantId: string;
	readonly catalogHash: string;
	readonly yardId: string;
	readonly providerId: string;
	readonly placements: readonly Readonly<PlacementDecision>[];
	readonly generationPlanHash: ContentHash | undefined;
}): ContentHash {
	return contentHashOf({
		schemaVersion: "hobo.yard-hosting-work/v1",
		...input,
		generationPlanHash: input.generationPlanHash ?? "",
	});
}

function reservationScopesMatch(
	reservation: BudgetReservation,
	quote: HostingQuote,
): boolean {
	const accounts = (rows: typeof quote.providerAccounts) =>
		JSON.stringify(
			rows
				.map((row) =>
					JSON.stringify([row.providerAccountId, row.liabilityMicros]),
				)
				.sort(),
		);
	const claims = (rows: typeof quote.entitlementClaims) =>
		JSON.stringify(
			rows
				.map((row) =>
					JSON.stringify([row.kind, row.bucketId, row.unit, row.units]),
				)
				.sort(),
		);
	return (
		!reservation.unboundedExposure &&
		reservation.financialPlanHash === quote.financialPlanHash &&
		accounts(reservation.providerAccounts) ===
			accounts(quote.providerAccounts) &&
		claims(reservation.entitlementClaims) === claims(quote.entitlementClaims)
	);
}

export interface YardHostingWorkCandidate {
	readonly workDigest: ContentHash;
	readonly placements: readonly Readonly<PlacementDecision>[];
}

export function prepareYardHostingWork(
	input: YardHostingWorkInput,
):
	| YardHostingWorkCandidate
	| { readonly error: string; readonly code: string } {
	const prepared = prepareYardHostingWorkInternal(input, false);
	if ("error" in prepared) return prepared;
	const selected = prepared.candidates[0];
	if (!selected)
		return {
			code: "no-eligible-provider",
			error: "no quote work is available",
		};
	return selected;
}

export function prepareYardHostingWorkCandidates(
	input: YardHostingWorkInput,
):
	| { readonly candidates: readonly YardHostingWorkCandidate[] }
	| { readonly error: string; readonly code: string } {
	return prepareYardHostingWorkInternal(input, true);
}

function prepareYardHostingWorkInternal(
	input: YardHostingWorkInput,
	enumerate: boolean,
):
	| { readonly candidates: readonly YardHostingWorkCandidate[] }
	| { readonly error: string; readonly code: string } {
	const request = parseBindleDeploymentRequest(cloneAsJson(input.request));
	if (hasUnverifiedCampConstraints(request))
		return {
			code: "camp-constraints-unverified",
			error: "Camp requirements cannot yet be verified for this work",
		};
	if (request.ownerTenantId && request.ownerTenantId !== input.ownerTenantId)
		return {
			code: "owner-tenant-mismatch",
			error: "work owner differs from request owner",
		};
	if (
		request.yard.selectionMode === "exact" &&
		request.yard.requestedYardId !== input.yardId
	)
		return {
			code: "yard-exact-id-mismatch",
			error: "quote Yard does not match the exact requested Yard",
		};
	if (selectOrGenerateCamp(request, input.yardId) === undefined)
		return {
			code: "camp-yard-mismatch",
			error: "requested Camp is not a direct child of the selected Yard",
		};
	if (
		input.yardRegions !== undefined &&
		(!Array.isArray(input.yardRegions) ||
			input.yardRegions.length > MAX_YARD_QUOTE_PLANS ||
			input.yardRegions.some(
				(region) => !isJsonString(region) || !region.trim(),
			))
	)
		return {
			code: "yard-regions-invalid",
			error: "Yard regions must be a bounded list of non-empty strings",
		};
	const catalogHash = input.catalog.catalogHash;
	const selected = placeResourcesUnderYard(
		request,
		input.providerId,
		input.catalog,
		true,
		enumerate,
		input.yardRegions,
	);
	if ("error" in selected) return selected;
	if (input.catalog.catalogHash !== catalogHash)
		return {
			code: "catalog-definition-invalid",
			error: "catalog changed while planning quote work",
		};
	const choices = selected.candidatePlans ?? [selected.decisions];
	const candidates = choices.map((choice) => {
		const placements = Object.freeze(
			choice.map((placement) => Object.freeze({ ...placement })),
		);
		const workDigest = hostingWorkDigest({
			requestDigest: contentHashOf(request),
			brokerId: input.brokerId,
			ownerTenantId: input.ownerTenantId,
			catalogHash,
			yardId: input.yardId,
			providerId: input.providerId,
			placements,
			generationPlanHash: input.generationPlanHash,
		});
		return Object.freeze({ workDigest, placements });
	});
	return { candidates: Object.freeze(candidates) };
}

export interface YardFirstPlacementDeps {
	readonly brokerId: string;
	readonly catalog: BrokerCatalog;
	readonly ownerTenantId?: string;
	readonly runtimeCatalog?: ReturnType<typeof createYardRuntimeCatalog>;
	readonly generationPolicy?: YardGenerationPolicy;
	readonly generationQuota?: YardGenerationQuotaAuthority;
	readonly connectors?: ReadonlyMap<string, YardGenerationConnector>;
	/** Seed a ready local yard when inventory is empty (zero-config path). */
	readonly seedLocalYard?: boolean;
	readonly foldResolvers?: readonly YardEventStoreFoldResolver[];
	/** Prior event log for crash-resume / replay. */
	readonly priorEvents?: readonly YardEvent[];
	/** Host-bound Gatekeeper/policy authorization. Approvals and unfulfilled
	 * obligations cannot be turned into execution merely by affordable pricing. */
	readonly authorizeHosting?: (input: {
		request: BindleDeploymentRequest;
		requestDigest: string;
		quote: HostingQuote;
		quoteDigest: string;
		workDigest: ContentHash;
		placements: readonly Readonly<PlacementDecision>[];
		generationPlanHash: ContentHash | undefined;
		identity: BudgetIdentity;
		now: string;
	}) =>
		| { gate: GateDecision; proof: HostingPolicyProof }
		| Promise<{ gate: GateDecision; proof: HostingPolicyProof }>;
	readonly authorizeLocalHosting?: (
		input: LocalHostingAuthorizationContext,
	) => LocalHostingProof | undefined | Promise<LocalHostingProof | undefined>;
	/** Trusted whole-request quotes and the shared durable financial authority.
	 * Estimates without an enforceable exposure bound cannot authorize hosting. */
	readonly hostingBudget?: {
		readonly authority: BudgetAdmissionAuthority;
		readonly quotes: readonly HostingQuote[];
		readonly quoteSelection?: "catalog" | "complete";
		readonly now: () => string;
	};
}

export interface YardFirstPlacementResult {
	readonly outcome: "resolved" | "rejected";
	readonly receipt?: YardPlacementReceipt;
	readonly placements: readonly PlacementDecision[];
	readonly reasons?: readonly {
		readonly plane: string;
		readonly code: string;
		readonly message: string;
	}[];
	readonly generationAttemptId?: string;
	/** Durable yard.* facts emitted for this request (append-only). */
	readonly events: readonly YardEvent[];
	/** Fold projection after applying prior + new events. */
	readonly foldState: YardEventStoreState;
}

/**
 * Canonical production path: Yard match → optional generation → Camp →
 * resolvers → residual resource placement under selected Yard provider only.
 *
 * All decisions append yard.* facts; inventory/generation state is the pure
 * fold of those facts (via the provider event-store fold resolver).
 */
export async function resolveBindleDeployment(
	request: BindleDeploymentRequest,
	deps: YardFirstPlacementDeps,
): Promise<YardFirstPlacementResult> {
	const emitted: YardEvent[] = [];
	let foldState = emptyYardEventStoreState(deps.brokerId);
	// Replay prior events for crash-resume.
	for (const prior of deps.priorEvents ?? []) {
		foldState = foldYardEventStore(foldState, prior);
	}

	const foldRegistry = createEventStoreFoldResolverRegistry(
		deps.foldResolvers ?? createDefaultEventStoreFoldResolvers(),
	);

	const append = (event: YardEvent): void => {
		emitted.push(event);
		foldState = foldYardEventStore(foldState, {
			...event,
			seq: (event.seq ?? foldState.seq) + 1,
		});
	};

	const appendProviderSignals = (
		providerId: string,
		signals: readonly { kind: string; payload: JsonObject }[],
		expected: {
			readonly attemptId: string;
			readonly idempotencyKey: string;
			readonly yardId: string;
			readonly runtimeId: string;
			readonly ownerTenantId: string;
		},
	): void => {
		const resolver =
			foldRegistry.get(providerId) ??
			foldRegistry.get("local") ??
			first(
				createDefaultEventStoreFoldResolvers(),
				"createDefaultEventStoreFoldResolvers()",
			);
		const pending: YardEvent[] = [];
		const allowed = new Set<string>([
			YARD_EVENTS.GenerationStarted,
			YARD_EVENTS.GenerationProgressed,
			YARD_EVENTS.GenerationProvisioned,
			YARD_EVENTS.GenerationFailed,
			YARD_EVENTS.GenerationCompensationRequested,
			YARD_EVENTS.GenerationCompensated,
			YARD_EVENTS.Registered,
			YARD_EVENTS.AttestationStarted,
			YARD_EVENTS.Attested,
			YARD_EVENTS.Ready,
			YARD_EVENTS.StatusChanged,
			YARD_EVENTS.CapacityUpdated,
			YARD_EVENTS.ProviderSignalNormalized,
		]);
		for (const signal of signals) {
			if (
				!isJsonObject(signal.payload) ||
				signal.payload.attemptId !== expected.attemptId ||
				(signal.payload.idempotencyKey !== undefined &&
					signal.payload.idempotencyKey !== expected.idempotencyKey) ||
				(signal.payload.yardId !== undefined &&
					signal.payload.yardId !== expected.yardId) ||
				(signal.payload.runtimeId !== undefined &&
					signal.payload.runtimeId !== expected.runtimeId) ||
				(signal.payload.ownerTenantId !== undefined &&
					signal.payload.ownerTenantId !== expected.ownerTenantId)
			)
				throw new Error("provider signal does not match the generation plan");
			const native: ProviderNativeSignal = {
				providerId,
				kind: signal.kind,
				// SAFETY: assertion required at this I/O or test boundary.
				payload: signal.payload as ProviderNativeSignal["payload"],
			};
			for (const event of resolver.normalize(native)) {
				const type = event.type;
				if (!allowed.has(type))
					throw new Error("provider signal contains a broker-owned event");
				const data = cloneAsJson(event.data);
				if (!isJsonObject(data))
					throw new Error("normalized provider signal data must be an object");
				for (const [key, value] of [
					["attemptId", expected.attemptId],
					["idempotencyKey", expected.idempotencyKey],
					["yardId", expected.yardId],
					["expectedYardId", expected.yardId],
					["providerId", providerId],
					["runtimeId", expected.runtimeId],
				] as const) {
					const observed = Object.hasOwn(data, key) ? data[key] : undefined;
					if (observed !== undefined && observed !== "" && observed !== value)
						throw new Error(`normalized provider signal has mismatched ${key}`);
				}
				if (
					(type === YARD_EVENTS.Ready ||
						type === YARD_EVENTS.Attested ||
						type === YARD_EVENTS.AttestationStarted) &&
					data.yardId !== expected.yardId
				)
					throw new Error("normalized provider signal lacks the planned Yard");
				if (type === YARD_EVENTS.Ready && data.attemptId !== expected.attemptId)
					throw new Error("ready signal lacks the planned generation attempt");
				if (type === YARD_EVENTS.StatusChanged && data.status === "ready")
					throw new Error(
						"ready status requires an attempt-bound ready signal",
					);
				if (type === YARD_EVENTS.Registered) {
					const yard = data.yard;
					if (
						!isJsonObject(yard) ||
						yard.yardId !== expected.yardId ||
						yard.ownerTenantId !== expected.ownerTenantId ||
						yard.providerId !== providerId ||
						yard.runtimeId !== expected.runtimeId ||
						yard.status === "ready"
					)
						throw new Error(
							"normalized provider registration does not match the generation plan",
						);
				}
				pending.push(
					Object.freeze({
						type,
						data: Object.freeze(data),
						...(event.occurredAt !== undefined
							? { occurredAt: event.occurredAt }
							: undefined),
					}),
				);
			}
		}
		for (const event of pending) append(event);
	};

	if (request.schemaVersion !== BINDLE_DEPLOYMENT_REQUEST_SCHEMA) {
		return rejectResult(
			foldState,
			emitted,
			"contracts",
			"schema-mismatch",
			"invalid deployment request schema",
		);
	}

	try {
		request = parseBindleDeploymentRequest(cloneAsJson(request));
	} catch (error) {
		return rejectResult(
			foldState,
			emitted,
			"contracts",
			"invalid-deployment-request",
			error instanceof Error ? error.message : "invalid deployment request",
		);
	}
	if (request.objective !== "min-cost")
		return rejectResult(
			foldState,
			emitted,
			"placement",
			"unsupported-yard-objective",
			`unsupported Yard objective: ${request.objective}`,
		);
	if (hasUnverifiedCampConstraints(request))
		return rejectResult(
			foldState,
			emitted,
			"placement",
			"camp-constraints-unverified",
			"Camp requirements cannot yet be verified for this work",
		);

	const ownerTenantId = request.ownerTenantId || deps.ownerTenantId || "local";
	if (deps.ownerTenantId && deps.ownerTenantId !== ownerTenantId)
		return rejectResult(
			foldState,
			emitted,
			"policy",
			"owner-tenant-mismatch",
			"deployment owner differs from the authenticated tenant",
		);
	const runtimeCatalogInput = deps.runtimeCatalog;
	const generationPolicyInput = deps.generationPolicy;
	const generationQuotaInput = deps.generationQuota;
	const connectorsInput = deps.connectors;
	const runtimeCatalog = runtimeCatalogInput ?? createYardRuntimeCatalog();
	const requestDigest = contentHashOf(request);
	const brokerId = deps.brokerId;
	const ownerTenant = deps.ownerTenantId;
	const catalog = deps.catalog;
	const hostingBudget = deps.hostingBudget;
	const quoteSelectionInput = hostingBudget?.quoteSelection;
	if (
		quoteSelectionInput !== undefined &&
		quoteSelectionInput !== "catalog" &&
		quoteSelectionInput !== "complete"
	)
		return rejectResult(
			foldState,
			emitted,
			"billing",
			"hosting-quote-selection-invalid",
			"quote selection must be catalog or complete",
		);
	const quoteSelection = quoteSelectionInput ?? "catalog";
	const localAuthority = deps.authorizeLocalHosting;
	const paidAuthority = deps.authorizeHosting;
	const budgetAuthority = hostingBudget?.authority;
	const budgetPersistence = budgetAuthority?.persistence;
	const budgetRead = budgetAuthority?.read;
	const budgetLookup = budgetAuthority?.lookup;
	const budgetReserve = budgetAuthority?.reserve;
	const budgetClaim = budgetAuthority?.claimExecution;
	const budgetUncertain = budgetAuthority?.uncertain;
	const budgetClock = hostingBudget?.now;
	const catalogHash = deps.catalog.catalogHash;
	const quoteKey = (quotes: readonly HostingQuote[]) =>
		contentHashOf(
			quotes.map((quote) => toJsonString(HostingQuoteSchema, quote)),
		);
	let quotes: HostingQuote[] = [];
	let quotesDigest: ContentHash | undefined;
	if (
		hostingBudget &&
		Array.isArray(hostingBudget.quotes) &&
		hostingBudget.quotes.length > MAX_YARD_QUOTE_PLANS
	)
		return rejectResult(
			foldState,
			emitted,
			"billing",
			"hosting-quote-search-limit",
			"Yard quote search accepts at most 128 quotes",
		);
	try {
		if (hostingBudget) {
			quotes = hostingBudget.quotes.map((quote) =>
				clone(HostingQuoteSchema, quote),
			);
			quotesDigest = quoteKey(quotes);
			if (quoteKey(hostingBudget.quotes) !== quotesDigest)
				throw new Error("hosting quote evidence changed during snapshot");
		}
	} catch {
		return rejectResult(
			foldState,
			emitted,
			"billing",
			"hosting-quote-invalid",
			"hosting quote evidence could not be snapshotted",
		);
	}
	const paidContextCurrent = () => {
		try {
			return (
				deps.hostingBudget === hostingBudget &&
				deps.authorizeHosting === paidAuthority &&
				deps.brokerId === brokerId &&
				deps.ownerTenantId === ownerTenant &&
				deps.catalog === catalog &&
				deps.catalog.catalogHash === catalogHash &&
				contentHashOf(request) === requestDigest &&
				(!hostingBudget ||
					(hostingBudget.quoteSelection === quoteSelectionInput &&
						hostingBudget.authority === budgetAuthority &&
						budgetAuthority?.persistence === budgetPersistence &&
						budgetAuthority?.read === budgetRead &&
						budgetAuthority?.lookup === budgetLookup &&
						budgetAuthority?.reserve === budgetReserve &&
						budgetAuthority?.claimExecution === budgetClaim &&
						budgetAuthority?.uncertain === budgetUncertain &&
						hostingBudget.now === budgetClock &&
						quoteKey(hostingBudget.quotes) === quotesDigest))
			);
		} catch {
			return false;
		}
	};
	const localContextCurrent = () => {
		try {
			return (
				deps.authorizeLocalHosting === localAuthority &&
				deps.hostingBudget === hostingBudget &&
				deps.brokerId === brokerId &&
				deps.ownerTenantId === ownerTenant &&
				deps.catalog === catalog &&
				deps.catalog.catalogHash === catalogHash &&
				contentHashOf(request) === requestDigest
			);
		} catch {
			return false;
		}
	};
	const reservationId = `hosting:${deps.brokerId}:${request.requestId}`;
	let budgetReservation: BudgetReservation | undefined;
	let budgetExecutionClaimed = false;
	let budgetClaimBinding:
		| {
				readonly quoteId: string;
				readonly quoteDigest: string;
				readonly reservedMicros: number;
				readonly identityKey: string;
				readonly executionDigest: string;
		  }
		| undefined;
	let generationBudgetReserveAttempted = false;
	let hostingQuote: HostingQuote | undefined;
	let hostingPolicyProof: HostingPolicyProof | undefined;
	let localHostingProof: LocalHostingProof | undefined;
	const markGenerationUncertain = () => {
		if (!budgetReservation) return true;
		try {
			const binding = budgetClaimBinding;
			if (
				!binding ||
				!budgetAuthority ||
				!budgetUncertain ||
				!budgetLookup ||
				budgetAuthority.uncertain !== budgetUncertain ||
				budgetAuthority.lookup !== budgetLookup ||
				budgetAuthority.persistence !== budgetPersistence
			)
				return false;
			const matches = (reservation: BudgetReservation | undefined) =>
				reservation?.status === "uncertain" &&
				reservation.reservationId === reservationId &&
				reservation.requestDigest === requestDigest &&
				reservation.quoteId === binding.quoteId &&
				reservation.quoteDigest === binding.quoteDigest &&
				reservation.reservedMicros === binding.reservedMicros &&
				hostingQuote !== undefined &&
				reservationScopesMatch(reservation, hostingQuote) &&
				reservation.identity !== undefined &&
				budgetIdentityKey(reservation.identity) === binding.identityKey &&
				(reservation.executionDigest === binding.executionDigest ||
					(!budgetExecutionClaimed && reservation.executionDigest === ""));
			const marked = budgetUncertain.call(budgetAuthority, reservationId);
			const stored = budgetLookup.call(budgetAuthority, reservationId);
			return (
				matches(marked) &&
				matches(stored) &&
				marked.executionDigest === stored?.executionDigest &&
				budgetAuthority.uncertain === budgetUncertain &&
				budgetAuthority.lookup === budgetLookup &&
				budgetAuthority.persistence === budgetPersistence
			);
		} catch {
			return false;
		}
	};
	const isLocalProvider = (providerId: string) =>
		providerId === "local" || providerId === "@hobo/provider-local-host";
	let competingSelection:
		| {
				yardId: string;
				providerId: string;
				workDigest: ContentHash;
				quoteId: string;
				generationPlanHash: ContentHash | undefined;
				yardRegions: readonly string[];
		  }
		| undefined;
	function selectQuotedYardWork(
		yardId: string,
		providerId: string,
		generationPlanHash: ContentHash | undefined,
		yardRegions: readonly string[],
	) {
		const context = hostingBudget;
		if (
			context?.authority.persistence !== "durable-cas" ||
			!paidContextCurrent()
		)
			return {
				code: "hosting-budget-evidence-unavailable",
				error:
					"durable hosting budget evidence is required for quote selection",
			};
		const prepared = prepareYardHostingWorkCandidates({
			request,
			brokerId,
			ownerTenantId,
			catalog,
			yardId,
			providerId,
			generationPlanHash,
			yardRegions,
		});
		if ("error" in prepared) return prepared;
		let ledger: ReturnType<BudgetAdmissionAuthority["read"]>;
		let previous: ReturnType<BudgetAdmissionAuthority["lookup"]>;
		let now: string;
		try {
			now = context.now();
			ledger = context.authority.read(now);
			previous = context.authority.lookup(reservationId);
		} catch {
			return {
				code: "hosting-budget-evidence-unavailable",
				error: "hosting budget evidence is unavailable",
			};
		}
		if (!ledger.identity || ledger.identity.tenantId !== ownerTenantId)
			return {
				code: "hosting-budget-evidence-unavailable",
				error: "hosting budget identity does not match the work",
			};
		const matches: Array<{
			work: YardHostingWorkCandidate;
			quote: HostingQuote;
		}> = [];
		const ids = new Set<string>();
		for (const work of prepared.candidates) {
			const matching = quotes.filter(
				(row) =>
					row.yardId === yardId &&
					row.providerId === providerId &&
					row.ownerTenantId === ownerTenantId &&
					row.requestDigest === requestDigest &&
					row.workDigest === work.workDigest,
			);
			if (matching.length !== 1)
				return {
					code: "hosting-quote-incomplete",
					error: "each candidate work plan requires exactly one quote",
				};
			const quote = matching[0];
			if (!quote || ids.has(quote.quoteId))
				return {
					code: "hosting-quote-conflict",
					error: "candidate quotes require distinct identities",
				};
			ids.add(quote.quoteId);
			try {
				validateHostingQuote(quote, now);
			} catch {
				return {
					code: "hosting-quote-invalid",
					error: "candidate quote is invalid or stale",
				};
			}
			const liability = quote.liabilityBoundMicros;
			if (liability === undefined)
				return {
					code: "hosting-quote-invalid",
					error: "candidate quote has no liability bound",
				};
			let affordable = false;
			if (previous) {
				affordable =
					previous.quoteId === quote.quoteId && previous.status !== "released";
			} else {
				try {
					assertBudgetQuoteCapacity(ledger, quote, now);
					affordable = true;
				} catch (error) {
					if (!(error instanceof BudgetAdmissionDeniedError))
						return {
							code: "hosting-budget-evidence-unavailable",
							error:
								error instanceof Error
									? error.message
									: "budget scope evidence unavailable",
						};
				}
			}
			if (affordable) matches.push({ work, quote });
		}
		if (!paidContextCurrent())
			return {
				code: "hosting-context-stale",
				error: "hosting evidence changed during quote selection",
			};
		const key = (work: YardHostingWorkCandidate) =>
			JSON.stringify(
				work.placements.map((placement) => [
					placement.resourceId,
					placement.providerId,
					placement.definitionId,
					placement.region,
				]),
			);
		matches.sort((a, b) => {
			const difference = a.quote.totalMicros - b.quote.totalMicros;
			if (difference !== 0) return difference;
			const left = key(a.work);
			const right = key(b.work);
			return left < right ? -1 : left > right ? 1 : 0;
		});
		const selected = matches[0];
		if (!selected)
			return {
				code: "hosting-budget-exceeded",
				error: "no quoted work plan fits the hosting budget",
			};
		return selected;
	}

	function economicCosts(
		snapshot: ReturnType<typeof inventorySnapshotFromFold>,
		generationPlanHash?: ContentHash,
	): ReadonlyMap<string, number> {
		const costs = new Map<string, number>();
		const compatible = new Set(
			matchYard(request.yard, snapshot, {
				ownerTenantId,
				objective: request.objective,
				bindleRuntimes: request.bindleRequirements.runtimes,
			})
				.candidates.filter((candidate) => candidate.compatible)
				.map((candidate) => candidate.yardId),
		);
		const context = deps.hostingBudget;
		let ledger: ReturnType<BudgetAdmissionAuthority["read"]> | undefined;
		let previous: ReturnType<BudgetAdmissionAuthority["lookup"]> | undefined;
		try {
			ledger = context?.authority.read(context.now());
			previous = context?.authority.lookup(reservationId);
		} catch {
			throw new Error("hosting budget evidence is unavailable");
		}
		for (const yard of snapshot.yards) {
			if (!compatible.has(yard.yardId)) continue;
			if (
				!context &&
				isLocalProvider(yard.providerId) &&
				request.spendEstimateUsd === 0 &&
				deps.authorizeLocalHosting !== undefined
			) {
				costs.set(yard.yardId, 0);
				continue;
			}
			if (
				context?.authority.persistence !== "durable-cas" ||
				!ledger?.identity ||
				ledger.identity.tenantId !== ownerTenantId
			)
				continue;
			if (
				request.yard.selectionMode === "exact" &&
				request.yard.requestedYardId !== yard.yardId
			)
				continue;
			const direct = placeResourcesUnderYard(
				request,
				yard.providerId,
				catalog,
				true,
				false,
				yardEligibleRegions(yard),
			);
			if ("error" in direct && direct.code === "no-definition-in-yard-provider")
				continue;
			if (
				quoteSelection === "complete" ||
				("error" in direct &&
					(direct.code === "catalog-price-unavailable" ||
						direct.code === "catalog-price-incomparable"))
			) {
				const selected = selectQuotedYardWork(
					yard.yardId,
					yard.providerId,
					generationPlanHash,
					yardEligibleRegions(yard),
				);
				if ("error" in selected) {
					if (selected.code === "hosting-budget-exceeded") continue;
					throw new Error(selected.error);
				}
				costs.set(yard.yardId, selected.quote.totalMicros);
				continue;
			}
			if ("error" in direct) throw new Error(direct.error);
			const workDigest = hostingWorkDigest({
				requestDigest,
				brokerId,
				ownerTenantId,
				catalogHash,
				yardId: yard.yardId,
				providerId: yard.providerId,
				placements: direct.decisions,
				generationPlanHash,
			});
			const matching = quotes.filter(
				(row) =>
					row.yardId === yard.yardId &&
					row.providerId === yard.providerId &&
					row.ownerTenantId === ownerTenantId &&
					row.requestDigest === requestDigest &&
					row.workDigest === workDigest,
			);
			if (matching.length > 1)
				throw new Error("selected work has duplicate hosting quotes");
			const quote = matching[0];
			if (!quote) continue;
			try {
				validateHostingQuote(quote, context.now());
			} catch {
				continue;
			}
			if (quote.liabilityBoundMicros === undefined) continue;
			if (previous) {
				if (
					previous.quoteId !== quote.quoteId ||
					previous.status === "released"
				)
					continue;
			} else {
				try {
					assertBudgetQuoteCapacity(ledger, quote, context.now());
				} catch (error) {
					if (error instanceof BudgetAdmissionDeniedError) continue;
					throw error;
				}
			}
			costs.set(yard.yardId, quote.totalMicros);
		}
		return costs;
	}
	async function admitHosting(
		yardId: string,
		providerId: string,
		placements?: readonly PlacementDecision[],
		generationPlanHash?: ContentHash,
		beforeReserve?: () => void,
		generationCurrent?: () => boolean,
	): Promise<void> {
		const context = deps.hostingBudget;
		if (context !== hostingBudget)
			throw new Error("hosting budget changed during placement");
		if (generationPlanHash && !context)
			throw new Error(
				"durable shared hosting budget authority required for generation",
			);
		if (
			!context &&
			isLocalProvider(providerId) &&
			request.spendEstimateUsd === 0
		) {
			const authorize = localAuthority;
			if (!authorize || !placements)
				throw new Error(
					"bound local hosting authorization required before placement",
				);
			if (!localContextCurrent())
				throw new Error("local hosting context changed before authorization");
			const work = Object.freeze(
				placements.map((placement) => Object.freeze({ ...placement })),
			);
			const binding = {
				brokerId,
				requestDigest,
				catalogHash,
				yardId,
				providerId,
				ownerTenantId,
				placements: work,
			};
			const bindingDigest = contentHashOf(binding);
			const input = Object.freeze({ ...binding, request, bindingDigest });
			const proof = await authorize(input);
			if (
				!localContextCurrent() ||
				contentHashOf(placements) !== contentHashOf(work)
			)
				throw new Error("local hosting context changed during authorization");
			if (
				proof?.schemaVersion !== "hobo.local-hosting-proof/v1" ||
				proof.bindingDigest !== bindingDigest ||
				(proof.effect !== "allow" && proof.effect !== "allow-degraded") ||
				proof.obligationsSatisfied !== true ||
				!isJsonString(proof.policyHash) ||
				!/^sha256:[0-9a-f]{64}$/u.test(proof.policyHash) ||
				!isJsonString(proof.evidenceRef) ||
				!proof.evidenceRef.trim() ||
				proof.liabilityBoundMicros !== 0
			)
				throw new Error(
					"local hosting lacks bound policy and zero-liability proof",
				);
			localHostingProof = Object.freeze({
				schemaVersion: proof.schemaVersion,
				bindingDigest: proof.bindingDigest,
				effect: proof.effect,
				obligationsSatisfied: true,
				policyHash: proof.policyHash,
				evidenceRef: proof.evidenceRef,
				liabilityBoundMicros: 0,
			});
			return;
		}
		if (context?.authority.persistence !== "durable-cas")
			throw new Error("durable shared hosting budget authority required");
		if (!paidContextCurrent())
			throw new Error("hosting context changed before policy");
		if (!placements) throw new Error("selected quote work missing");
		const work = Object.freeze(
			placements.map((placement) => Object.freeze({ ...placement })),
		);
		const workDigest = hostingWorkDigest({
			requestDigest,
			brokerId,
			ownerTenantId,
			catalogHash,
			yardId,
			providerId,
			placements: work,
			generationPlanHash,
		});
		const matchingQuotes = quotes.filter(
			(row) =>
				row.yardId === yardId &&
				row.providerId === providerId &&
				row.ownerTenantId === ownerTenantId &&
				row.requestDigest === requestDigest &&
				row.workDigest === workDigest,
		);
		if (matchingQuotes.length !== 1)
			throw new Error(
				"exactly one hosting quote must bind selected work and generation plan",
			);
		const quote = matchingQuotes[0];
		if (!quote) throw new Error("complete hosting quote missing");
		const checkCompetition = () => {
			if (!competingSelection) return;
			if (
				competingSelection.yardId !== yardId ||
				competingSelection.providerId !== providerId ||
				competingSelection.workDigest !== workDigest ||
				competingSelection.quoteId !== quote.quoteId ||
				competingSelection.generationPlanHash !== generationPlanHash
			)
				throw new Error(
					"selected competitive quote no longer matches the work",
				);
			const current = selectQuotedYardWork(
				yardId,
				providerId,
				generationPlanHash,
				competingSelection.yardRegions,
			);
			if (
				"error" in current ||
				current.work.workDigest !== workDigest ||
				current.quote.quoteId !== quote.quoteId
			)
				throw new Error(
					"competitive quote set changed or expired during admission",
				);
		};
		checkCompetition();
		const ledger = context.authority.read(context.now());
		if (!ledger.identity) throw new Error("budget identity missing");
		const authorize = paidAuthority;
		if (!authorize)
			throw new Error("bound hosting policy authorization required");
		const expectedQuote = toJsonString(HostingQuoteSchema, quote);
		const quoteDigest = hostingQuoteDigest(quote);
		const policyQuote = clone(HostingQuoteSchema, quote);
		const policyIdentity = clone(BudgetIdentitySchema, ledger.identity);
		const expectedIdentity = toJsonString(BudgetIdentitySchema, policyIdentity);
		const { gate, proof } = await authorize({
			request,
			requestDigest,
			quote: policyQuote,
			quoteDigest,
			workDigest,
			placements: work,
			generationPlanHash,
			identity: policyIdentity,
			now: context.now(),
		});
		if (
			!paidContextCurrent() ||
			contentHashOf(placements) !== contentHashOf(work) ||
			toJsonString(HostingQuoteSchema, policyQuote) !== expectedQuote ||
			toJsonString(BudgetIdentitySchema, policyIdentity) !== expectedIdentity
		)
			throw new Error("hosting evidence changed while policy was evaluated");
		if (
			(gate.effect !== "allow" && gate.effect !== "allow-degraded") ||
			proof.effect !== gate.effect ||
			!proof.obligationsSatisfied ||
			!proof.evidenceRef ||
			!proof.policyHash ||
			proof.requestDigest !== requestDigest ||
			proof.quoteId !== quote.quoteId ||
			proof.quoteDigest !== quoteDigest ||
			!proof.identity ||
			budgetIdentityKey(proof.identity) !== budgetIdentityKey(ledger.identity)
		)
			throw new Error(
				"hosting policy denies, requires approval, or lacks bound fulfilled obligations",
			);
		checkCompetition();
		const policyProof = clone(HostingPolicyProofSchema, proof);
		const expectedProof = toJsonString(HostingPolicyProofSchema, policyProof);
		const reservedQuote = clone(HostingQuoteSchema, quote);
		const reservedIdentity = clone(BudgetIdentitySchema, ledger.identity);
		let reserveNow = context.now();
		if (!paidContextCurrent())
			throw new Error("hosting context changed before reservation");
		validateHostingQuote(quote, reserveNow);
		if (beforeReserve) {
			beforeReserve();
			if (
				!paidContextCurrent() ||
				toJsonString(HostingQuoteSchema, policyQuote) !== expectedQuote ||
				toJsonString(BudgetIdentitySchema, policyIdentity) !==
					expectedIdentity ||
				toJsonString(HostingPolicyProofSchema, proof) !== expectedProof
			)
				throw new Error("hosting evidence changed during quota reservation");
			checkCompetition();
			reserveNow = context.now();
			validateHostingQuote(quote, reserveNow);
			if (!generationCurrent?.() || !paidContextCurrent())
				throw new Error(
					"generation authority changed before budget reservation",
				);
		}
		if (generationPlanHash) generationBudgetReserveAttempted = true;
		budgetReservation = clone(
			BudgetReservationSchema,
			context.authority.reserve({
				reservationId,
				requestDigest,
				quote: reservedQuote,
				identity: reservedIdentity,
				expectedSeq: ledger.seq,
				now: reserveNow,
			}),
		);
		if (budgetReservation.status !== "held")
			throw new Error(
				"existing terminal or uncertain commitment cannot authorize a new execution",
			);
		if (
			budgetReservation.reservationId !== reservationId ||
			budgetReservation.requestDigest !== requestDigest ||
			budgetReservation.quoteId !== quote.quoteId ||
			budgetReservation.quoteDigest !== quoteDigest ||
			budgetReservation.reservedMicros !== quote.liabilityBoundMicros ||
			!reservationScopesMatch(budgetReservation, quote) ||
			!budgetReservation.identity ||
			budgetIdentityKey(budgetReservation.identity) !==
				budgetIdentityKey(ledger.identity)
		)
			throw new Error(
				"budget reservation binding is unverified; reconcile reservation",
			);
		if (
			!paidContextCurrent() ||
			toJsonString(HostingQuoteSchema, reservedQuote) !== expectedQuote ||
			toJsonString(BudgetIdentitySchema, reservedIdentity) !==
				expectedIdentity ||
			toJsonString(HostingPolicyProofSchema, proof) !== expectedProof
		)
			throw new Error(
				"hosting evidence changed while the hold was created; reconcile reservation",
			);
		validateHostingQuote(quote, context.now());
		checkCompetition();
		if (!paidContextCurrent())
			throw new Error(
				"hosting context changed during final freshness check; reconcile reservation",
			);
		hostingQuote = quote;
		hostingPolicyProof = policyProof;
	}

	append(
		yardEvent(YARD_EVENTS.PlacementRequested, {
			requestId: request.requestId,
			bindleName: request.bindleName,
			ownerTenantId,
			selectionMode: request.yard.selectionMode,
			requestedYardId: request.yard.requestedYardId,
			requestedLayout: request.yard.requestedLayout,
		}),
	);

	// Zero-config: seed a ready local yard via facts when inventory empty.
	if (
		deps.seedLocalYard !== false &&
		Object.keys(foldState.yards).length === 0 &&
		isLocalProvider(request.yard.requestedLayout.providerId ?? "local")
	) {
		const providerId = request.yard.requestedLayout.providerId ?? "local";
		const yard = localYardInstance({
			yardId: request.yard.requestedYardId ?? `yard:local-${providerId}`,
			ownerTenantId,
			providerId,
			componentHosts: ["local", "wasm", "oci"],
		});
		append(yardEvent(YARD_EVENTS.Registered, { yard }));
		append(
			yardEvent(YARD_EVENTS.Ready, {
				yardId: yard.yardId,
			}),
		);
	}

	const snapshot = inventorySnapshotFromFold(foldState);
	let initialCosts: ReadonlyMap<string, number>;
	try {
		initialCosts = economicCosts(snapshot);
	} catch (error) {
		return rejectResult(
			foldState,
			emitted,
			"billing",
			"hosting-budget-evidence-unavailable",
			error instanceof Error
				? error.message
				: "hosting budget evidence unavailable",
		);
	}
	const match = matchYard(request.yard, snapshot, {
		ownerTenantId,
		objective: request.objective,
		bindleRuntimes: request.bindleRequirements.runtimes,
		contributingPolicyIds: ["yard-match"],
		economicCosts: initialCosts,
	});

	append(
		yardEvent(YARD_EVENTS.MatchDecided, {
			requestId: request.requestId,
			match,
		}),
	);

	let selectedYardId = match.winnerYardId;
	let generationAttemptId: string | undefined;
	let generationPlanHash: ContentHash | undefined;
	let generationAuthorityCurrent: (() => boolean) | undefined;
	const rejectAfterGeneration = (
		plane: string,
		code: string,
		message: string,
	) => {
		const marked = generationAttemptId ? markGenerationUncertain() : true;
		return rejectResult(
			foldState,
			emitted,
			plane,
			code,
			`${message}${marked ? "" : "; uncertain status could not be recorded; reconcile the hold"}`,
		);
	};
	let runtimeSnapshotMethod: typeof runtimeCatalog.snapshot;
	let runtimeSnapshot: ReturnType<typeof runtimeCatalog.snapshot>;
	try {
		runtimeSnapshotMethod = runtimeCatalog.snapshot;
		runtimeSnapshot = runtimeSnapshotMethod.call(runtimeCatalog);
	} catch (error) {
		return rejectResult(
			foldState,
			emitted,
			"placement",
			"yard-runtime-catalog-unavailable",
			error instanceof Error
				? error.message
				: "Yard runtime catalog unavailable",
		);
	}

	if (match.outcome === "generation-required") {
		const runtimeSnapshotDigest = contentHashOf(runtimeSnapshot);
		const generationPolicy =
			generationPolicyInput ?? DEFAULT_YARD_GENERATION_POLICY;
		const generationPolicyDigest = contentHashOf(generationPolicy);
		const genDecision = planYardGeneration({
			ownerTenantId,
			requestedLayout: request.yard.requestedLayout,
			runtimeCatalog: runtimeSnapshot,
			policy: generationPolicy,
			allowGenerationRequested: request.yard.allowGenerationRequested,
			attemptId: `gen-${request.requestId}`,
		});
		if (!genDecision.allowed) {
			append(
				yardEvent(YARD_EVENTS.PlacementRejected, {
					requestId: request.requestId,
					code: "yard-generation-denied",
					reasonCodes: ["yard-generation-denied"],
					message: genDecision.reason,
				}),
			);
			return rejectResult(
				foldState,
				emitted,
				"policy",
				"yard-generation-denied",
				genDecision.reason,
			);
		}
		if (
			request.yard.selectionMode === "exact" &&
			request.yard.requestedYardId !== genDecision.plan.expectedYardId
		) {
			append(
				yardEvent(YARD_EVENTS.PlacementRejected, {
					requestId: request.requestId,
					code: "yard-generation-exact-id-mismatch",
					reasonCodes: ["yard-generation-exact-id-mismatch"],
				}),
			);
			return rejectResult(
				foldState,
				emitted,
				"placement",
				"yard-generation-exact-id-mismatch",
				"generated Yard would not match the exact requested Yard",
			);
		}
		if (
			selectOrGenerateCamp(request, genDecision.plan.expectedYardId) ===
			undefined
		) {
			append(
				yardEvent(YARD_EVENTS.PlacementRejected, {
					requestId: request.requestId,
					code: "camp-yard-mismatch",
					reasonCodes: ["camp-yard-mismatch"],
					message: "requested Camp is not a direct child of the planned Yard",
				}),
			);
			return rejectResult(
				foldState,
				emitted,
				"placement",
				"camp-yard-mismatch",
				"requested Camp is not a direct child of the planned Yard",
			);
		}
		if (!hostingBudget)
			return rejectResult(
				foldState,
				emitted,
				"billing",
				"hosting-budget-admission-denied",
				"Yard generation requires a durable hosting budget",
			);
		const quota = generationQuotaInput;
		if (quota?.persistence !== "durable-sqlite")
			return rejectResult(
				foldState,
				emitted,
				"policy",
				"yard-generation-quota-unavailable",
				"a shared durable generation quota authority is required",
			);
		const quotaReserve = quota.reserve;
		const quotaLookup = quota.lookup;
		const quotaMarkReady = quota.markReady;
		const quotaClaimExecution = quota.claimExecution;
		const quotaCancelUnclaimed = quota.cancelUnclaimed;
		const quotaLookupCancellation = quota.lookupCancellation;
		const quotaMethods = [
			quotaReserve,
			quotaLookup,
			quotaMarkReady,
			quotaClaimExecution,
			quotaCancelUnclaimed,
			quotaLookupCancellation,
		];
		// oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: this host-supplied port must be callable before policy, budget or provider effects.
		if (!quotaMethods.every((method) => typeof method === "function"))
			return rejectResult(
				foldState,
				emitted,
				"policy",
				"yard-generation-quota-unavailable",
				"generation quota authority lacks execution fencing",
			);
		const quotaRequest: YardGenerationQuotaRequest = Object.freeze({
			idempotencyKey: genDecision.plan.idempotencyKey,
			attemptId: genDecision.plan.attemptId,
			ownerTenantId,
			yardId: genDecision.plan.expectedYardId,
			planHash: genDecision.plan.planHash,
			maxConcurrentGenerations: generationPolicy.maxConcurrentGenerations,
			maxYardsPerTenant: generationPolicy.maxYardsPerTenant,
		});
		const quotaRequestDigest = contentHashOf(quotaRequest);
		const quotaClaimMatches = (claim: YardGenerationQuotaClaim | undefined) =>
			Boolean(
				claim &&
					claim.idempotencyKey === quotaRequest.idempotencyKey &&
					claim.attemptId === quotaRequest.attemptId &&
					claim.ownerTenantId === quotaRequest.ownerTenantId &&
					claim.yardId === quotaRequest.yardId &&
					claim.planHash === quotaRequest.planHash &&
					claim.maxConcurrentGenerations ===
						quotaRequest.maxConcurrentGenerations &&
					claim.maxYardsPerTenant === quotaRequest.maxYardsPerTenant &&
					isJsonBoolean(claim.executionClaimed) &&
					(claim.status === "pending" || claim.status === "ready") &&
					(claim.status !== "ready" ||
						(claim.executionClaimed &&
							isJsonString(claim.readyEvidenceRef) &&
							claim.readyEvidenceRef.trim().length > 0)),
			);
		const quotaMethodsCurrent = () =>
			deps.generationQuota === quota &&
			quota.persistence === "durable-sqlite" &&
			quota.reserve === quotaReserve &&
			quota.lookup === quotaLookup &&
			quota.markReady === quotaMarkReady &&
			quota.claimExecution === quotaClaimExecution &&
			quota.cancelUnclaimed === quotaCancelUnclaimed &&
			quota.lookupCancellation === quotaLookupCancellation;
		let quotaReserved = false;
		let quotaCreatedByCall = false;
		let quotaExecutionClaimed = false;
		let quotaReservationOutcomeUnknown = false;
		const quotaCurrent = () => {
			try {
				if (!quotaReserved || !quotaMethodsCurrent()) return false;
				const claim = quotaLookup.call(quota, quotaRequest.idempotencyKey);
				return (
					quotaClaimMatches(claim) &&
					(!quotaExecutionClaimed || claim?.executionClaimed === true) &&
					quotaMethodsCurrent()
				);
			} catch {
				return false;
			}
		};
		const generationPlanCurrent = () => {
			try {
				const { planHash, ...planBody } = genDecision.plan;
				return contentHashOf(planBody) === planHash;
			} catch {
				return false;
			}
		};
		const connectors = connectorsInput ?? defaultYardGenerationConnectors();
		const connectorLookup = connectors.get;
		let selectedConnector: YardGenerationConnector | undefined;
		try {
			selectedConnector = connectors.get(genDecision.plan.generatorConnectorId);
		} catch {
			return rejectResult(
				foldState,
				emitted,
				"placement",
				"yard-generation-denied",
				"generation connector unavailable",
			);
		}
		if (
			!selectedConnector ||
			selectedConnector.id !== genDecision.plan.generatorConnectorId
		)
			return rejectResult(
				foldState,
				emitted,
				"placement",
				"yard-generation-denied",
				"generation connector missing or mismatched",
			);
		const selectedId = selectedConnector.id;
		const selectedKind = selectedConnector.kind;
		const selectedPlan = selectedConnector.plan;
		const selectedProvision = selectedConnector.provision;
		const selectedInspect = selectedConnector.inspect;
		const selectedCompensate = selectedConnector.compensate;
		// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: connectors may expose this optional provider-signal extension.
		const selectedSignals = (
			selectedConnector as YardGenerationConnector & {
				signalsFor?: (
					id: string,
				) => readonly { kind: string; payload: JsonObject }[];
			}
		).signalsFor;
		const generationContextCurrent = (requireQuota: boolean) => {
			try {
				if (
					!(requireQuota ? quotaCurrent() : quotaMethodsCurrent()) ||
					deps.generationPolicy !== generationPolicyInput ||
					deps.runtimeCatalog !== runtimeCatalogInput ||
					deps.connectors !== connectorsInput ||
					runtimeCatalog.snapshot !== runtimeSnapshotMethod ||
					connectors.get !== connectorLookup ||
					contentHashOf(generationPolicy) !== generationPolicyDigest ||
					contentHashOf(runtimeCatalog.snapshot()) !== runtimeSnapshotDigest ||
					!generationPlanCurrent()
				)
					return false;
				const nowConnector = connectors.get(
					genDecision.plan.generatorConnectorId,
				);
				return (
					nowConnector === selectedConnector &&
					nowConnector.id === selectedId &&
					nowConnector.kind === selectedKind &&
					nowConnector.plan === selectedPlan &&
					nowConnector.provision === selectedProvision &&
					nowConnector.inspect === selectedInspect &&
					nowConnector.compensate === selectedCompensate &&
					// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: compare the same optional extension captured above.
					(nowConnector as YardGenerationConnector & { signalsFor?: unknown })
						.signalsFor === selectedSignals &&
					deps.generationPolicy === generationPolicyInput &&
					deps.runtimeCatalog === runtimeCatalogInput &&
					deps.connectors === connectorsInput &&
					contentHashOf(generationPolicy) === generationPolicyDigest &&
					contentHashOf(runtimeCatalog.snapshot()) === runtimeSnapshotDigest &&
					generationPlanCurrent() &&
					paidContextCurrent() &&
					deps.generationPolicy === generationPolicyInput &&
					deps.runtimeCatalog === runtimeCatalogInput &&
					deps.connectors === connectorsInput &&
					runtimeCatalog.snapshot === runtimeSnapshotMethod &&
					connectors.get === connectorLookup &&
					contentHashOf(generationPolicy) === generationPolicyDigest &&
					selectedConnector.provision === selectedProvision &&
					selectedConnector.inspect === selectedInspect &&
					(requireQuota ? quotaCurrent() : quotaMethodsCurrent())
				);
			} catch {
				return false;
			}
		};
		let budgetExecutionClaimAttempted = false;
		let budgetAlreadyClaimed = false;
		let budgetHoldUnverifiable = false;
		const budgetClaimMatches = (
			reservation: BudgetReservation | undefined,
			requireExecution = true,
		) => {
			try {
				return Boolean(
					budgetClaimBinding &&
						reservation?.status === "held" &&
						reservation.reservationId === reservationId &&
						reservation.requestDigest === requestDigest &&
						reservation.quoteId === budgetClaimBinding.quoteId &&
						reservation.quoteDigest === budgetClaimBinding.quoteDigest &&
						reservation.reservedMicros === budgetClaimBinding.reservedMicros &&
						hostingQuote &&
						reservationScopesMatch(reservation, hostingQuote) &&
						reservation.identity &&
						budgetIdentityKey(reservation.identity) ===
							budgetClaimBinding.identityKey &&
						(!requireExecution ||
							reservation.executionDigest ===
								budgetClaimBinding.executionDigest),
				);
			} catch {
				return false;
			}
		};
		const budgetClaimCurrent = () => {
			try {
				if (!budgetExecutionClaimed) return true;
				return Boolean(
					budgetAuthority &&
						budgetLookup &&
						budgetAuthority.lookup === budgetLookup &&
						budgetAuthority.persistence === budgetPersistence &&
						budgetClaimMatches(
							budgetLookup.call(budgetAuthority, reservationId),
						) &&
						budgetAuthority.lookup === budgetLookup &&
						budgetAuthority.persistence === budgetPersistence,
				);
			} catch {
				return false;
			}
		};
		generationAuthorityCurrent = () =>
			generationContextCurrent(true) &&
			budgetClaimCurrent() &&
			generationContextCurrent(true) &&
			budgetClaimCurrent();
		let inspectGenerationOnly = false;
		generationPlanHash = genDecision.plan.planHash;
		let planned = placeResourcesUnderYard(
			request,
			genDecision.plan.providerId,
			deps.catalog,
			hostingBudget !== undefined,
			false,
			genDecision.plan.requestedLayout.regions,
		);
		if (
			hostingBudget &&
			(quoteSelection === "complete" ||
				("error" in planned &&
					(planned.code === "catalog-price-unavailable" ||
						planned.code === "catalog-price-incomparable")))
		) {
			const selected = selectQuotedYardWork(
				genDecision.plan.expectedYardId,
				genDecision.plan.providerId,
				generationPlanHash,
				genDecision.plan.requestedLayout.regions,
			);
			if ("error" in selected) planned = selected;
			else {
				competingSelection = {
					yardId: genDecision.plan.expectedYardId,
					providerId: genDecision.plan.providerId,
					workDigest: selected.work.workDigest,
					quoteId: selected.quote.quoteId,
					generationPlanHash,
					yardRegions: [...genDecision.plan.requestedLayout.regions],
				};
				planned = { decisions: selected.work.placements };
			}
		}
		if ("error" in planned)
			return rejectResult(
				foldState,
				emitted,
				"placement",
				planned.code,
				planned.error,
			);
		const reserveGenerationQuota = () => {
			try {
				if (!generationContextCurrent(false))
					throw new Error(
						"generation authority changed before quota reservation",
					);
				let reservation: ReturnType<typeof quotaReserve>;
				quotaReservationOutcomeUnknown = true;
				try {
					reservation = quotaReserve.call(quota, quotaRequest);
				} catch (error) {
					if (error instanceof YardGenerationQuotaDeniedError)
						quotaReservationOutcomeUnknown = false;
					throw error;
				}
				if (
					!reservation ||
					(reservation.kind !== "reserved" &&
						reservation.kind !== "existing") ||
					!quotaClaimMatches(reservation.claim) ||
					!quotaMethodsCurrent()
				)
					throw new Error("generation quota returned an invalid claim");
				quotaReserved = true;
				quotaCreatedByCall = reservation.kind === "reserved";
				const stored = quotaLookup.call(quota, quotaRequest.idempotencyKey);
				if (!quotaClaimMatches(stored) || !quotaMethodsCurrent())
					throw new Error("generation quota claim could not be verified");
				quotaReservationOutcomeUnknown = false;
				if (!generationContextCurrent(true))
					throw new Error(
						"generation authority changed during quota reservation",
					);
			} catch (error) {
				throw new GenerationQuotaAdmissionError(
					error instanceof Error
						? error.message
						: "generation quota reservation failed",
				);
			}
		};
		try {
			await admitHosting(
				genDecision.plan.expectedYardId,
				genDecision.plan.providerId,
				planned.decisions,
				generationPlanHash,
				reserveGenerationQuota,
				generationAuthorityCurrent,
			);
			if (!generationAuthorityCurrent())
				throw new Error(
					"generation authority changed after quote approval; reconcile reservation",
				);
			const financial = deps.hostingBudget;
			if (financial && budgetReservation && hostingQuote) {
				if (!paidContextCurrent() || !generationAuthorityCurrent())
					throw new Error(
						"hosting context changed before generation claim; reconcile reservation",
					);
				const now = financial.now();
				validateHostingQuote(hostingQuote, now);
				const head = financial.authority.read(now);
				const previous = financial.authority.lookup(reservationId);
				budgetAlreadyClaimed = Boolean(previous?.executionDigest);
				const liabilityBoundMicros = hostingQuote.liabilityBoundMicros;
				const executionDigest = contentHashOf({
					kind: "yard-generation",
					requestDigest,
					planHash: genDecision.plan.planHash,
				});
				if (!head.identity || !isJsonNumber(liabilityBoundMicros)) {
					budgetHoldUnverifiable = true;
					throw new Error(
						"budget identity is unavailable before generation claim",
					);
				}
				budgetClaimBinding = {
					quoteId: hostingQuote.quoteId,
					quoteDigest: hostingQuoteDigest(hostingQuote),
					reservedMicros: liabilityBoundMicros,
					identityKey: budgetIdentityKey(head.identity),
					executionDigest,
				};
				if (
					!budgetClaimMatches(budgetReservation, false) ||
					!budgetClaimMatches(previous, false)
				) {
					budgetHoldUnverifiable = true;
					throw new Error("budget reservation binding could not be verified");
				}
				if (!paidContextCurrent() || !generationAuthorityCurrent())
					throw new Error(
						"hosting context changed before generation claim; reconcile reservation",
					);
				budgetExecutionClaimAttempted = true;
				const claimed = clone(
					BudgetReservationSchema,
					financial.authority.claimExecution({
						reservationId,
						requestDigest,
						executionDigest,
						expectedSeq: head.seq,
					}),
				);
				if (
					!budgetClaimMatches(claimed) ||
					!budgetClaimMatches(financial.authority.lookup(reservationId)) ||
					!paidContextCurrent()
				)
					throw new Error("budget execution claim could not be verified");
				budgetReservation = claimed;
				budgetExecutionClaimed = true;
				// A durable claim may wait for a database writer past quote expiry.
				validateHostingQuote(hostingQuote, financial.now());
				if (!paidContextCurrent())
					throw new Error(
						"hosting context changed after generation claim; reconcile reservation",
					);
			}
			if (!generationAuthorityCurrent())
				throw new Error(
					"generation authority changed before quota execution claim",
				);
			const execution = quotaClaimExecution.call(quota, quotaRequest);
			if (
				!execution ||
				(execution.kind !== "claimed" && execution.kind !== "existing") ||
				!quotaClaimMatches(execution.claim) ||
				!execution.claim.executionClaimed ||
				!quotaMethodsCurrent()
			)
				throw new Error("generation quota returned an invalid execution claim");
			quotaExecutionClaimed = true;
			inspectGenerationOnly =
				execution.kind === "existing" || budgetAlreadyClaimed;
			if (!generationAuthorityCurrent())
				throw new Error(
					"generation authority changed during quota execution claim",
				);
		} catch (error) {
			let quotaReconciliation = quotaReservationOutcomeUnknown
				? "; quota reservation outcome is unknown; reconcile the claim"
				: "";
			if (quotaCreatedByCall && !quotaExecutionClaimed) {
				try {
					const cancelled = quotaCancelUnclaimed.call(quota, quotaRequest);
					if (
						!cancelled ||
						(cancelled.kind !== "cancelled" && cancelled.kind !== "existing") ||
						cancelled.requestDigest !== quotaRequestDigest ||
						quota.persistence !== "durable-sqlite" ||
						quota.cancelUnclaimed !== quotaCancelUnclaimed ||
						quota.lookup !== quotaLookup ||
						quota.lookupCancellation !== quotaLookupCancellation ||
						quotaLookupCancellation.call(quota, quotaRequest.idempotencyKey) !==
							quotaRequestDigest ||
						quotaLookup.call(quota, quotaRequest.idempotencyKey) !==
							undefined ||
						quota.cancelUnclaimed !== quotaCancelUnclaimed ||
						quota.lookup !== quotaLookup ||
						quota.lookupCancellation !== quotaLookupCancellation
					)
						throw new Error("quota cancellation could not be verified");
					quotaReconciliation = "";
				} catch {
					quotaReconciliation = "; quota reservation requires reconciliation";
				}
			}
			const budgetClaimOutcomeUnknown =
				budgetExecutionClaimAttempted && !budgetExecutionClaimed;
			const budgetUncertaintyWriteFailed =
				budgetExecutionClaimAttempted && !markGenerationUncertain();
			const budgetReconciliation =
				(budgetHoldUnverifiable
					? "; budget reservation binding is unverified; reconcile the hold"
					: "") +
				(budgetClaimOutcomeUnknown
					? "; budget execution claim outcome is unknown; reconcile the hold"
					: "") +
				(budgetUncertaintyWriteFailed
					? "; uncertain budget status could not be recorded; reconcile the hold"
					: "") +
				(generationBudgetReserveAttempted &&
				!budgetReservation &&
				!(error instanceof BudgetAdmissionDeniedError)
					? "; budget reservation outcome is unknown; reconcile the hold"
					: "");
			return rejectResult(
				foldState,
				emitted,
				error instanceof GenerationQuotaAdmissionError ? "policy" : "billing",
				error instanceof GenerationQuotaAdmissionError
					? "yard-generation-quota-denied"
					: "hosting-budget-admission-denied",
				`${error instanceof Error ? error.message : "hosting budget admission failed"}${quotaReconciliation}${budgetReconciliation}`,
			);
		}

		append(
			yardEvent(YARD_EVENTS.GenerationRequested, {
				attemptId: genDecision.plan.attemptId,
				idempotencyKey: genDecision.plan.idempotencyKey,
				providerId: genDecision.plan.providerId,
				runtimeId: genDecision.plan.runtimeId,
				expectedYardId: genDecision.plan.expectedYardId,
			}),
		);
		append(
			yardEvent(YARD_EVENTS.GenerationReserved, {
				attemptId: genDecision.plan.attemptId,
				idempotencyKey: genDecision.plan.idempotencyKey,
				providerId: genDecision.plan.providerId,
				runtimeId: genDecision.plan.runtimeId,
				expectedYardId: genDecision.plan.expectedYardId,
			}),
		);

		const checkProviderBoundary = () => {
			if (generationAuthorityCurrent?.() !== true)
				throw new Error(
					"generation authority changed at the provider boundary",
				);
		};
		const pinnedConnector: YardGenerationConnector = {
			id: selectedId,
			kind: selectedKind,
			plan: (input) => selectedPlan.call(selectedConnector, input),
			provision: (plan) => {
				checkProviderBoundary();
				return selectedProvision.call(selectedConnector, plan);
			},
			inspect: (id) => {
				checkProviderBoundary();
				return selectedInspect.call(selectedConnector, id);
			},
		};
		const saga = createYardGenerationSaga({
			authorizePlan: (plan) =>
				generationAuthorityCurrent?.() === true &&
				contentHashOf(plan) === contentHashOf(genDecision.plan) &&
				generationAuthorityCurrent?.() === true,
			connectors: new Map([
				[genDecision.plan.generatorConnectorId, pinnedConnector],
			]),
		});
		append(
			yardEvent(YARD_EVENTS.GenerationStarted, {
				attemptId: genDecision.plan.attemptId,
				idempotencyKey: genDecision.plan.idempotencyKey,
				providerId: genDecision.plan.providerId,
				runtimeId: genDecision.plan.runtimeId,
				expectedYardId: genDecision.plan.expectedYardId,
			}),
		);

		let genResult: Awaited<ReturnType<typeof saga.run>>;
		try {
			if (!generationAuthorityCurrent())
				throw new Error(
					"generation authority changed before provider operation",
				);
			const currentQuotaClaim = quotaLookup.call(
				quota,
				quotaRequest.idempotencyKey,
			);
			if (
				!quotaClaimMatches(currentQuotaClaim) ||
				!quotaMethodsCurrent() ||
				!generationAuthorityCurrent()
			)
				throw new Error("generation quota changed before provider operation");
			if (inspectGenerationOnly || currentQuotaClaim?.status === "ready") {
				// The claim may have committed before a lost provider acknowledgement.
				// Reopening a saga must inspect that operation rather than provision again.
				genResult = await selectedInspect.call(
					selectedConnector,
					genDecision.plan.attemptId,
				);
			} else genResult = await saga.run(genDecision.plan);
		} catch (error) {
			const marked = markGenerationUncertain();
			return rejectResult(
				foldState,
				emitted,
				"placement",
				"yard-generation-uncertain",
				`${error instanceof Error ? error.message : "generation outcome uncertain"}${marked ? "" : "; uncertain status could not be recorded; reconcile the hold"}`,
			);
		}
		try {
			if (budgetReservation && hostingQuote && hostingBudget) {
				if (!paidContextCurrent() || !generationAuthorityCurrent())
					throw new Error(
						"hosting or generation authority changed during generation",
					);
				validateHostingQuote(hostingQuote, hostingBudget.now());
				if (!paidContextCurrent())
					throw new Error("hosting context changed after generation");
			}
		} catch (error) {
			const marked = markGenerationUncertain();
			return rejectResult(
				foldState,
				emitted,
				"placement",
				"yard-generation-uncertain",
				`${error instanceof Error ? error.message : "generation context changed"}${marked ? "" : "; uncertain status could not be recorded; reconcile the hold"}`,
			);
		}
		generationAttemptId = genDecision.plan.attemptId;
		if (genResult.attemptId !== genDecision.plan.attemptId) {
			append(
				yardEvent(YARD_EVENTS.PlacementRejected, {
					requestId: request.requestId,
					code: "yard-generation-attempt-mismatch",
					reasonCodes: ["yard-generation-attempt-mismatch"],
				}),
			);
			return rejectAfterGeneration(
				"placement",
				"yard-generation-attempt-mismatch",
				"provider returned a different generation attempt",
			);
		}
		if (
			genResult.yardId &&
			genResult.yardId !== genDecision.plan.expectedYardId
		) {
			append(
				yardEvent(YARD_EVENTS.PlacementRejected, {
					requestId: request.requestId,
					code: "yard-generation-id-mismatch",
					reasonCodes: ["yard-generation-id-mismatch"],
				}),
			);
			return rejectAfterGeneration(
				"placement",
				"yard-generation-id-mismatch",
				"provider returned a different Yard than the generation plan",
			);
		}

		try {
			if (selectedSignals) {
				appendProviderSignals(
					genDecision.plan.providerId,
					selectedSignals.call(selectedConnector, genDecision.plan.attemptId),
					{
						attemptId: genDecision.plan.attemptId,
						idempotencyKey: genDecision.plan.idempotencyKey,
						yardId: genDecision.plan.expectedYardId,
						runtimeId: genDecision.plan.runtimeId,
						ownerTenantId,
					},
				);
			}
		} catch (error) {
			return rejectAfterGeneration(
				"placement",
				"yard-generation-uncertain",
				error instanceof Error
					? error.message
					: "generation signals unavailable",
			);
		}

		if (genResult.status === "failed" || !genResult.yardId) {
			append(
				yardEvent(YARD_EVENTS.GenerationFailed, {
					attemptId: genDecision.plan.attemptId,
					idempotencyKey: genDecision.plan.idempotencyKey,
					providerId: genDecision.plan.providerId,
					failure: genResult.failure ?? {
						code: "yard-generation-failed",
						message: "yard generation failed",
						retryable: false,
					},
				}),
			);
			append(
				yardEvent(YARD_EVENTS.PlacementRejected, {
					requestId: request.requestId,
					code: genResult.failure?.code ?? "yard-generation-failed",
					reasonCodes: [genResult.failure?.code ?? "yard-generation-failed"],
				}),
			);
			return rejectAfterGeneration(
				"placement",
				genResult.failure?.code ?? "yard-generation-failed",
				genResult.failure?.message ?? "yard generation failed",
			);
		}

		const readyAttempt =
			foldState.generationAttempts[genDecision.plan.attemptId];
		const readySignalMatches =
			foldState.yards[genResult.yardId]?.status === "ready" &&
			readyAttempt?.status === "ready" &&
			readyAttempt.yardId === genDecision.plan.expectedYardId &&
			readyAttempt.expectedYardId === genDecision.plan.expectedYardId &&
			readyAttempt.idempotencyKey === genDecision.plan.idempotencyKey &&
			readyAttempt.providerId === genDecision.plan.providerId &&
			readyAttempt.runtimeId === genDecision.plan.runtimeId;
		if (!readySignalMatches && genResult.status !== "ready") {
			append(
				yardEvent(YARD_EVENTS.PlacementRejected, {
					requestId: request.requestId,
					code: "yard-generation-not-ready",
					reasonCodes: ["yard-generation-not-ready"],
				}),
			);
			return rejectAfterGeneration(
				"placement",
				"yard-generation-not-ready",
				"provider has not reported a ready Yard",
			);
		}
		if (
			!foldState.yards[genResult.yardId]?.status ||
			foldState.yards[genResult.yardId]?.status !== "ready"
		) {
			const providerId = genDecision.plan.providerId;
			append(
				yardEvent(YARD_EVENTS.Registered, {
					yard: localYardInstance({
						yardId: genResult.yardId,
						ownerTenantId,
						providerId,
						runtimeId: genDecision.plan.runtimeId,
						regions: [],
					}),
				}),
			);
			append(
				yardEvent(YARD_EVENTS.AttestationStarted, {
					yardId: genResult.yardId,
				}),
			);
			append(yardEvent(YARD_EVENTS.Attested, { yardId: genResult.yardId }));
			append(
				yardEvent(YARD_EVENTS.Ready, {
					yardId: genResult.yardId,
					attemptId: genDecision.plan.attemptId,
				}),
			);
		}

		try {
			if (!quotaCurrent() || !generationAuthorityCurrent())
				throw new Error(
					"generation quota changed before readiness was recorded",
				);
			const current = quotaLookup.call(quota, quotaRequest.idempotencyKey);
			const ready =
				current?.status === "ready"
					? current
					: quotaMarkReady.call(quota, {
							idempotencyKey: quotaRequest.idempotencyKey,
							attemptId: quotaRequest.attemptId,
							ownerTenantId: quotaRequest.ownerTenantId,
							planHash: quotaRequest.planHash,
							yardId: quotaRequest.yardId,
							evidenceRef: genResult.outputHash,
						});
			const storedReady = quotaLookup.call(quota, quotaRequest.idempotencyKey);
			if (
				!quotaClaimMatches(ready) ||
				ready.status !== "ready" ||
				!quotaClaimMatches(storedReady) ||
				storedReady?.status !== "ready" ||
				storedReady.readyEvidenceRef !== ready.readyEvidenceRef ||
				!quotaCurrent()
			)
				throw new Error("generation quota readiness could not be verified");
		} catch (error) {
			return rejectAfterGeneration(
				"policy",
				"yard-generation-quota-uncertain",
				error instanceof Error
					? error.message
					: "generation quota readiness unavailable",
			);
		}

		const rematchSnapshot = inventorySnapshotFromFold(foldState);
		let rematchCosts: ReadonlyMap<string, number>;
		try {
			rematchCosts = economicCosts(rematchSnapshot, generationPlanHash);
		} catch (error) {
			const marked = markGenerationUncertain();
			return rejectResult(
				foldState,
				emitted,
				"billing",
				"hosting-budget-evidence-unavailable",
				`${error instanceof Error ? error.message : "hosting budget evidence unavailable"}${marked ? "" : "; uncertain status could not be recorded; reconcile the hold"}`,
			);
		}
		const rematch = matchYard(request.yard, rematchSnapshot, {
			ownerTenantId,
			objective: request.objective,
			bindleRuntimes: request.bindleRequirements.runtimes,
			economicCosts: rematchCosts,
		});
		append(
			yardEvent(YARD_EVENTS.MatchDecided, {
				requestId: request.requestId,
				match: rematch,
				phase: "post-generation",
			}),
		);
		if (rematch.outcome !== "existing-yard" || !rematch.winnerYardId) {
			append(
				yardEvent(YARD_EVENTS.PlacementRejected, {
					requestId: request.requestId,
					code: "yard-rematch-failed",
					reasonCodes: ["yard-rematch-failed"],
				}),
			);
			return rejectAfterGeneration(
				"placement",
				"yard-rematch-failed",
				"generated yard did not become selectable",
			);
		}
		selectedYardId = rematch.winnerYardId;
	}

	if (match.outcome === "rejected" && !selectedYardId) {
		append(
			yardEvent(YARD_EVENTS.PlacementRejected, {
				requestId: request.requestId,
				code: "yard-match-rejected",
				reasonCodes: ["yard-match-rejected"],
				message: match.rationale,
			}),
		);
		return rejectAfterGeneration(
			"placement",
			"yard-match-rejected",
			match.rationale,
		);
	}
	if (!selectedYardId) {
		append(
			yardEvent(YARD_EVENTS.PlacementRejected, {
				requestId: request.requestId,
				code: "no-yard-selected",
				reasonCodes: ["no-yard-selected"],
			}),
		);
		return rejectAfterGeneration(
			"placement",
			"no-yard-selected",
			"no yard selected",
		);
	}

	const workingSnapshot = inventorySnapshotFromFold(foldState);
	const yard = workingSnapshot.yards.find((y) => y.yardId === selectedYardId);
	if (yard?.status !== "ready") {
		append(
			yardEvent(YARD_EVENTS.PlacementRejected, {
				requestId: request.requestId,
				code: "yard-not-ready",
				reasonCodes: ["yard-not-ready"],
			}),
		);
		return rejectAfterGeneration(
			"placement",
			"yard-not-ready",
			`yard ${selectedYardId} is not ready`,
		);
	}

	// Camp placement inside selected yard.
	const campId = selectOrGenerateCamp(request, yard.yardId);
	if (campId === undefined) {
		append(
			yardEvent(YARD_EVENTS.PlacementRejected, {
				requestId: request.requestId,
				code: "camp-yard-mismatch",
				reasonCodes: ["camp-yard-mismatch"],
				message: "requested Camp is not a direct child of the selected Yard",
			}),
		);
		return rejectAfterGeneration(
			"placement",
			"camp-yard-mismatch",
			"requested Camp is not a direct child of the selected Yard",
		);
	}

	// Resolvers constrained to yard provider (includes event-store slot).
	let pins: ReturnType<typeof composeResolverPins>["pins"];
	try {
		({ pins } = composeResolverPins({
			providerId: yard.providerId,
			yardDefaults: EMPTY_RESOLVER_CONFIG,
			campConfig: EMPTY_RESOLVER_CONFIG,
			providerDefaults: defaultProviderResolvers(yard.providerId),
		}));
	} catch (error) {
		return rejectAfterGeneration(
			"placement",
			"resolver-composition-failed",
			error instanceof Error ? error.message : "resolver composition failed",
		);
	}

	// Residual resources: all under selected yard provider only (no cross-yard split).
	let placements = placeResourcesUnderYard(
		request,
		yard.providerId,
		deps.catalog,
		hostingBudget !== undefined,
		false,
		yardEligibleRegions(yard),
	);
	if (
		hostingBudget &&
		(quoteSelection === "complete" ||
			("error" in placements &&
				(placements.code === "catalog-price-unavailable" ||
					placements.code === "catalog-price-incomparable")))
	) {
		const selected = selectQuotedYardWork(
			yard.yardId,
			yard.providerId,
			generationPlanHash,
			yardEligibleRegions(yard),
		);
		if ("error" in selected) placements = selected;
		else {
			competingSelection = {
				yardId: yard.yardId,
				providerId: yard.providerId,
				workDigest: selected.work.workDigest,
				quoteId: selected.quote.quoteId,
				generationPlanHash,
				yardRegions: yardEligibleRegions(yard),
			};
			placements = { decisions: selected.work.placements };
		}
	}
	if ("error" in placements) {
		append(
			yardEvent(YARD_EVENTS.PlacementRejected, {
				requestId: request.requestId,
				code: placements.code,
				reasonCodes: [placements.code],
				message: placements.error,
			}),
		);
		return rejectAfterGeneration(
			"placement",
			placements.code,
			placements.error,
		);
	}
	try {
		await admitHosting(
			yard.yardId,
			yard.providerId,
			placements.decisions,
			generationPlanHash,
		);
		if (generationAuthorityCurrent && !generationAuthorityCurrent())
			throw new Error("generation authority changed before receipt");
		if (hostingQuote && hostingBudget) {
			if (!paidContextCurrent())
				throw new Error(
					"hosting context changed before receipt; reconcile reservation",
				);
			validateHostingQuote(hostingQuote, hostingBudget.now());
			if (!paidContextCurrent())
				throw new Error(
					"hosting context changed during receipt freshness check; reconcile reservation",
				);
		}
		if (
			localHostingProof &&
			(!localContextCurrent() ||
				localHostingProof.bindingDigest !==
					contentHashOf({
						brokerId,
						requestDigest,
						catalogHash,
						yardId: yard.yardId,
						providerId: yard.providerId,
						ownerTenantId,
						placements: placements.decisions,
					}))
		)
			throw new Error("local hosting context changed before receipt");
	} catch (error) {
		return rejectAfterGeneration(
			"billing",
			"hosting-budget-admission-denied",
			error instanceof Error
				? error.message
				: "hosting budget admission failed",
		);
	}

	let fundingDisclosure: YardFundingDisclosure;
	if (localHostingProof) {
		if (
			budgetReservation ||
			hostingQuote ||
			hostingPolicyProof ||
			competingSelection
		)
			return rejectAfterGeneration(
				"billing",
				"hosting-disclosure-ambiguous",
				"hosting admission has conflicting financial disclosures",
			);
		fundingDisclosure = {
			fundingSource: "local-proof",
			budgetEvaluation: "not-evaluated",
			costRouting: "catalog",
			localHostingProof,
		};
	} else {
		if (!budgetReservation || !hostingQuote || !hostingPolicyProof)
			return rejectAfterGeneration(
				"billing",
				"hosting-disclosure-missing",
				"hosting admission has no complete financial disclosure",
			);
		fundingDisclosure = {
			fundingSource: "budget",
			budgetEvaluation: "evaluated",
			costRouting: competingSelection ? "whole-quote" : "catalog",
			budgetReservation,
			hostingQuote,
			hostingPolicyProof,
		};
	}

	const executionUnits = buildExecutionUnits({
		yardId: yard.yardId,
		providerId: yard.providerId,
		campId,
		bindleName: request.bindleName,
		resourcePlacements: placements.decisions,
	});

	const receiptBody = {
		schemaVersion: YARD_PLACEMENT_RECEIPT_SCHEMA,
		requestId: request.requestId,
		brokerId: deps.brokerId,
		selectionMode: request.yard.selectionMode,
		// SAFETY: assertion required at this I/O or test boundary.
		requestedLayoutHash: contentHashOf(
			request.yard.requestedLayout,
		) as ContentHash,
		inventoryHash: workingSnapshot.contentHash,
		runtimeCatalogHash: runtimeSnapshot.contentHash,
		selectedYardId: yard.yardId,
		selectedProviderId: yard.providerId,
		selectedCampId: campId,
		...fundingDisclosure,
		...(generationAttemptId !== undefined
			? { generationAttemptId }
			: undefined),
		match: {
			...match,
			...(selectedYardId !== match.winnerYardId
				? { winnerYardId: selectedYardId, outcome: "existing-yard" as const }
				: undefined),
		},
		executionUnits,
		contributingPolicyIds: Object.freeze([
			...match.contributingPolicyIds,
			deps.generationPolicy?.id ?? DEFAULT_YARD_GENERATION_POLICY.id,
			`${yard.providerId}.yard.event-store/v1`,
		]),
		resolverPins: pins,
	};

	const receipt: YardPlacementReceipt = Object.freeze({
		...receiptBody,
		// SAFETY: assertion required at this I/O or test boundary.
		contentHash: contentHashOf(receiptBody) as ContentHash,
	});

	append(
		yardEvent(YARD_EVENTS.PlacementResolved, {
			requestId: request.requestId,
			selectedYardId: yard.yardId,
			selectedProviderId: yard.providerId,
			selectedCampId: campId,
			...(generationAttemptId !== undefined
				? { generationAttemptId }
				: undefined),
			receiptHash: receipt.contentHash,
			receipt,
		}),
	);

	return {
		outcome: "resolved",
		receipt,
		placements: placements.decisions,
		...(generationAttemptId !== undefined
			? { generationAttemptId }
			: undefined),
		events: Object.freeze([...emitted]),
		foldState,
	};
}

export function buildDeploymentRequestFromParts(options: {
	readonly bindleName: string;
	readonly manifestHash?: ContentHash;
	readonly requirements?: BindleDeploymentRequest["bindleRequirements"];
	readonly yard: ProviderYard;
	readonly selectionMode?: YardPlacementRequest["selectionMode"];
	readonly allowGeneration?: boolean;
	readonly resources: BindleDeploymentRequest["resources"];
	readonly ownerTenantId?: string;
	readonly objective?: string;
}): BindleDeploymentRequest {
	const requestId = `req-${randomUUID()}`;
	const requirements = options.requirements ?? {
		require: [],
		prefer: [],
		runtimes: [],
		labels: {},
	};
	const yard = options.yard;
	if (!isProviderYard(yard)) {
		throw new TypeError(
			"Broker placement requires an imported provider Yard with executable mappings",
		);
	}
	const layout = parseYardLayout(cloneAsJson(yardToContract(yard)));
	const requestedYardId = `yard:${yard.name}`;
	const mode = options.selectionMode ?? "exact";
	return parseBindleDeploymentRequest(
		cloneAsJson({
			schemaVersion: BINDLE_DEPLOYMENT_REQUEST_SCHEMA,
			requestId,
			bindleName: options.bindleName,
			manifestHash: options.manifestHash ?? contentHashOf(options.bindleName),
			bindleRequirements: requirements,
			yard: {
				requestId: `yard-${requestId}`,
				selectionMode: mode,
				requestedYardId,
				requestedLayout: layout,
				bindleManifestHash:
					options.manifestHash ?? contentHashOf(options.bindleName),
				bindleRequirementsHash: contentHashOf(requirements),
				allowGenerationRequested: options.allowGeneration === true,
			},
			objective: options.objective ?? "min-cost",
			spendEstimateUsd: 0,
			ownerTenantId: options.ownerTenantId ?? "local",
			resources: options.resources,
		}),
	);
}

function selectOrGenerateCamp(
	request: BindleDeploymentRequest,
	yardId: string,
): string | undefined {
	if (request.camp?.campId) {
		const campId = request.camp.campId;
		if (!campId.includes("/"))
			return campId === "." || campId === ".."
				? undefined
				: `${yardId}/${campId}`;
		const prefix = `${yardId}/`;
		if (!campId.startsWith(prefix)) return undefined;
		const child = campId.slice(prefix.length);
		if (!child.trim() || child.includes("/") || child === "." || child === "..")
			return undefined;
		return campId;
	}
	const env = request.camp?.layout.envType ?? "dev";
	return `${yardId}/camp:${env}`;
}

function yardEligibleRegions(
	yard: YardInstanceRegistration,
): readonly string[] {
	if (yard.layout.regions.length === 0) return [];
	return [
		...new Set([
			...yard.layout.regions,
			...yard.capabilities
				.filter((capability) => capability.startsWith("region:"))
				.map((capability) => capability.slice(7)),
		]),
	];
}

function placeResourcesUnderYard(
	request: BindleDeploymentRequest,
	providerId: string,
	catalog: BrokerCatalog,
	allowUnpriced = false,
	enumerate = false,
	yardRegions: readonly string[] = [],
):
	| {
			readonly decisions: readonly PlacementDecision[];
			readonly candidatePlans?: readonly (readonly PlacementDecision[])[];
	  }
	| { readonly error: string; readonly code: string } {
	const invalid = (code: string, error: string) => ({ code, error });
	let defs: ReturnType<BrokerCatalog["definitions"]>;
	let providers: Array<{ source: (typeof defs)[number]; provider: string }>;
	try {
		providers = catalog.definitions().map((source) => ({
			source,
			provider: source.providerId,
		}));
		defs = providers
			.filter((item) => item.provider === providerId || item.provider === "*")
			.map((item) => item.source);
	} catch {
		return invalid(
			"catalog-definition-invalid",
			"yard catalog could not be read",
		);
	}
	type Candidate = {
		source: (typeof defs)[number];
		id: string;
		provider: string;
		sku: string;
		unit: string;
		priceText: string;
		pricingStatus: BrokerCatalogDefinition["cost"]["pricingStatus"];
		price: Decimal | undefined;
		regions: string[];
		region: string;
	};
	const evidence: Candidate[] = [];
	const decisions: PlacementDecision[] = [];
	let candidatePlans: PlacementDecision[][] = [[]];
	for (const req of request.resources) {
		const candidates: Candidate[] = [];
		const ids = new Set<string>();
		let unit: string | undefined;
		for (const d of defs) {
			try {
				if (!Array.isArray(d.regions))
					return invalid(
						"catalog-definition-invalid",
						"yard regions must be an array",
					);
				const before = {
					id: d.id,
					provider: d.providerId,
					sku: d.cost.sku,
					unit: d.cost.unit,
					priceText: d.cost.marginalPrice,
					pricingStatus: d.cost.pricingStatus,
					regions: [...d.regions],
				};
				if (before.provider !== providerId && before.provider !== "*")
					return invalid(
						"catalog-definition-invalid",
						"catalog provider changed during placement",
					);
				const verdict = d.satisfies({
					port: req.port,
					features: [...req.features],
				});
				if (!Array.isArray(d.regions))
					return invalid(
						"catalog-definition-invalid",
						"yard regions changed during capability check",
					);
				const after = {
					id: d.id,
					provider: d.providerId,
					sku: d.cost.sku,
					unit: d.cost.unit,
					priceText: d.cost.marginalPrice,
					pricingStatus: d.cost.pricingStatus,
					regions: [...d.regions],
				};
				if (JSON.stringify(before) !== JSON.stringify(after))
					return invalid(
						"catalog-definition-invalid",
						"catalog definition changed during capability check",
					);
				if (verdict.kind !== "full") continue;
				if (
					!isJsonString(before.id) ||
					!before.id.trim() ||
					!isJsonString(before.provider) ||
					!before.provider.trim() ||
					!isJsonString(before.sku) ||
					!isJsonString(before.unit) ||
					!isJsonString(before.priceText) ||
					before.regions.length === 0 ||
					before.regions.some(
						(region) => !isJsonString(region) || !region.trim(),
					)
				)
					return invalid(
						"catalog-definition-invalid",
						"eligible yard definition needs identity, provider, string cost terms and regions",
					);
				if (ids.has(before.id))
					return invalid(
						"catalog-definition-conflict",
						"eligible yard definition identities must be distinct",
					);
				ids.add(before.id);
				const allowedRegions = before.regions.filter(
					(region) => yardRegions.length === 0 || yardRegions.includes(region),
				);
				if (
					allowedRegions.length === 0 ||
					(req.region && !allowedRegions.includes(req.region))
				)
					continue;
				const priceResult = assessCatalogPrice(
					before.pricingStatus,
					before.priceText,
					before.unit,
					before.sku,
				);
				if (
					!priceResult.ok &&
					(!allowUnpriced || priceResult.code !== "catalog-price-unavailable")
				)
					return invalid(
						priceResult.code,
						`eligible yard ${priceResult.message}`,
					);
				const price = priceResult.ok ? priceResult.price : undefined;
				if (!enumerate && price && unit !== undefined && unit !== before.unit)
					return invalid(
						"catalog-price-incomparable",
						"eligible yard prices use different units",
					);
				if (price) unit = before.unit;
				const region = req.region ?? allowedRegions[0];
				if (!region)
					return invalid(
						"catalog-definition-invalid",
						"eligible yard definition lacks a region",
					);
				if (enumerate && before.regions.length > MAX_YARD_QUOTE_PLANS)
					return invalid(
						"quote-search-limit",
						"Yard definition has more than 128 regions",
					);
				const regions =
					enumerate && !req.region
						? [...new Set(allowedRegions)].sort()
						: [region];
				if (
					enumerate &&
					candidates.length + regions.length >
						Math.floor(MAX_YARD_QUOTE_PLANS / candidatePlans.length)
				)
					return invalid(
						"quote-search-limit",
						"complete Yard quote search exceeds 128 candidate plans",
					);
				for (const selectedRegion of regions)
					candidates.push({
						source: d,
						...before,
						price,
						region: selectedRegion,
					});
			} catch {
				return invalid(
					"catalog-definition-invalid",
					"yard catalog capability or evidence check failed",
				);
			}
		}
		if (candidates.length === 0)
			return invalid(
				"no-definition-in-yard-provider",
				`no complete catalog definition for ${req.resourceId} under yard provider ${providerId}`,
			);
		if (
			!enumerate &&
			candidates.length > 1 &&
			candidates.some((candidate) => !candidate.price)
		)
			return invalid(
				"catalog-price-unavailable",
				"multiple eligible yard definitions cannot be ranked without catalog pricing",
			);
		candidates.sort((a, b) => {
			if (!enumerate && a.price && b.price) {
				const comparison = compareDecimal(a.price, b.price);
				if (comparison !== 0) return comparison;
			}
			return (
				(a.id < b.id ? -1 : a.id > b.id ? 1 : 0) ||
				(a.region < b.region ? -1 : a.region > b.region ? 1 : 0)
			);
		});
		evidence.push(...candidates);
		const placement = (winner: Candidate): PlacementDecision => ({
			resourceId: req.resourceId,
			providerId,
			definitionId: winner.id,
			region: winner.region,
			sku: winner.sku,
			unit:
				winner.price || !isUnavailablePricingUnit(winner.unit)
					? winner.unit
					: "unknown",
			marginalPrice: winner.price ? winner.priceText : "",
			pricingStatus: winner.price
				? winner.pricingStatus === "verified-zero"
					? "verified-zero"
					: "estimate"
				: "unknown",
		});
		decisions.push(placement(first(candidates)));
		if (enumerate) {
			if (
				candidates.length >
				Math.floor(MAX_YARD_QUOTE_PLANS / candidatePlans.length)
			)
				return invalid(
					"quote-search-limit",
					"complete Yard quote search exceeds 128 candidate plans",
				);
			candidatePlans = candidatePlans.flatMap((plan) =>
				candidates.map((candidate) => [...plan, placement(candidate)]),
			);
		}
	}
	try {
		if (providers.some((item) => item.source.providerId !== item.provider))
			return invalid(
				"catalog-definition-invalid",
				"catalog provider changed during placement",
			);
	} catch {
		return invalid(
			"catalog-definition-invalid",
			"yard catalog could not be rechecked",
		);
	}
	for (const item of evidence) {
		try {
			if (!Array.isArray(item.source.regions))
				return invalid(
					"catalog-definition-invalid",
					"yard regions changed during placement",
				);
			if (
				JSON.stringify({
					id: item.source.id,
					provider: item.source.providerId,
					sku: item.source.cost.sku,
					unit: item.source.cost.unit,
					priceText: item.source.cost.marginalPrice,
					pricingStatus: item.source.cost.pricingStatus,
					regions: [...item.source.regions],
				}) !==
				JSON.stringify({
					id: item.id,
					provider: item.provider,
					sku: item.sku,
					unit: item.unit,
					priceText: item.priceText,
					pricingStatus: item.pricingStatus,
					regions: item.regions,
				})
			)
				return invalid(
					"catalog-definition-invalid",
					"yard catalog changed during placement",
				);
		} catch {
			return invalid(
				"catalog-definition-invalid",
				"yard catalog could not be rechecked",
			);
		}
	}
	if (enumerate)
		return {
			decisions: Object.freeze(decisions),
			candidatePlans: Object.freeze(
				candidatePlans.map((plan) => Object.freeze(plan)),
			),
		};
	return { decisions: Object.freeze(decisions) };
}

function rejectResult(
	foldState: YardEventStoreState,
	emitted: readonly YardEvent[],
	plane: string,
	code: string,
	message: string,
): YardFirstPlacementResult {
	return {
		outcome: "rejected",
		placements: Object.freeze([]),
		reasons: Object.freeze([{ plane, code, message }]),
		events: Object.freeze([...emitted]),
		foldState,
	};
}
