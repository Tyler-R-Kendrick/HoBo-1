import { randomUUID } from "node:crypto";
import {
	clone,
	create,
	fromBinary,
	fromJsonString,
	toJsonString,
} from "@bufbuild/protobuf";
import {
	AccountSchema,
	AccountStateSchema,
	BudgetSignalSchema,
	type CiEvent,
	type Configuration,
	ConfigurationSchema,
	type ConfigurationState,
	ConnectionSchema,
	type ControlRecord,
	ciBudgetPolicyJson,
	ciBudgetSignalUpdate,
	DesiredCiPolicySchema,
	effectiveCiAccount,
	isJobEvent,
	LeaseSchema,
	OfferSchema,
	parseCiPolicy,
	parseConfiguration,
	ReconcileRequestSchema,
	RepositorySetupRequestSchema,
	SandboxAllowanceSchema,
	SandboxPricingSchema,
	SnapshotSchema,
} from "@hobo/ci-core";
import {
	compareFinancialTime,
	validFinancialTime,
} from "@hobo/economics-broker";
import {
	FLEET_VIEW_CONTEXT,
	type FleetClient,
	type FleetFailure,
	type FleetId,
	type FleetVerdict,
	type FleetView,
	FleetViewSchema,
	MEMBER_RECORD_CONTEXT,
	type MemberList,
	MemberListSchema,
	type MemberRecord,
	MemberRecordSchema,
} from "@hobo/fleet-core";
import { z } from "zod";
import {
	accountLease,
	ControlError,
	configurationState,
	type QuarantinedDelivery,
	quarantinedDeliveries,
	reconcileAccountLease,
	retryQuarantinedDelivery,
} from "./account-operations.js";
import type { ControlAuthenticator, ControlPrincipal } from "./control-auth.js";
import type { HostedRelay, HostedRelayStore } from "./hosted-relay.js";
import {
	IsolatedOnboardingError,
	prepareIsolatedConnection,
} from "./isolated-onboarding.js";
import {
	applyOnboarding,
	connectRepository,
	type OnboardingGithubPort,
	type OnboardingOperation,
	OnboardingOperationSchema,
	OnboardingPendingError,
	OnboardingPlanSchema,
	OnboardingPrincipalSchema,
	parseOnboardingPlan,
	prepareOnboarding,
} from "./onboarding.js";
import { githubCiProviders } from "./provider-contracts.js";

/** What the account control plane needs from a store beyond the relay's own port. */
export interface HostedControlStore extends HostedRelayStore {
	reattestRate(
		input: {
			accountId: string;
			offerId: string;
			checkedAt: string;
			validUntil: string;
			sourceUrl: string;
		},
		revision: number,
		at: string,
	): Promise<ConfigurationState>;
	configure(
		config: Configuration,
		revision: number,
		at: string,
	): Promise<ConfigurationState>;
	configureWithRecord(
		config: Configuration,
		revision: number,
		at: string,
		key: string,
		accountId: string,
		bodyJson: string,
	): Promise<ConfigurationState>;
	controlRecord(key: string): Promise<ControlRecord | undefined>;
	putControlRecordMonotonic(
		key: string,
		accountId: string,
		bodyJson: string,
		at: string,
		terminalStatus: string,
	): Promise<ControlRecord | undefined>;
	events(): Promise<CiEvent[]>;
	quarantinedWebhooks(
		accountId: string,
		expectedRevision: number,
	): Promise<QuarantinedDelivery[]>;
	retryQuarantinedWebhook(
		accountId: string,
		expectedRevision: number,
		deliveryId: string,
	): Promise<boolean>;
}
function response(status: number, value: string, revision?: number): Response {
	const headers = new Headers({
		"content-type": "application/json",
		"cache-control": "no-store",
	});
	if (revision !== undefined) headers.set("etag", `"${revision}"`);
	return new Response(value, { status, headers });
}
async function readBody(request: Request): Promise<string> {
	const reader = request.body?.getReader();
	if (!reader) return "";
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const part = await reader.read();
		if (part.done) break;
		size += part.value.byteLength;
		if (size > 1024 * 1024) {
			await reader.cancel();
			throw new ControlError(413, "request body too large");
		}
		chunks.push(part.value);
	}
	return Buffer.concat(chunks).toString("utf8");
}
function revision(request: Request): number {
	const value = request.headers.get("if-match");
	if (!value || !/^(?:\d+|"\d+")$/.test(value))
		throw new ControlError(428, "If-Match configuration revision required");
	const parsed = Number(value.replaceAll('"', ""));
	if (!Number.isSafeInteger(parsed) || parsed < 0)
		throw new ControlError(400, "invalid configuration revision");
	return parsed;
}

/** A newer policy revision does not make an older financial snapshot current. */
function requireFreshObservation(
	previousAt: string,
	incomingAt: string,
	unchanged: boolean,
	now: string,
): void {
	if (!incomingAt) {
		if (previousAt || !unchanged)
			throw new ControlError(409, "financial observation timestamp required");
		return;
	}
	if (
		!validFinancialTime(incomingAt) ||
		!validFinancialTime(now) ||
		(previousAt !== "" && !validFinancialTime(previousAt)) ||
		compareFinancialTime(incomingAt, now) > 0 ||
		(previousAt !== "" &&
			(compareFinancialTime(incomingAt, previousAt) < 0 ||
				(compareFinancialTime(incomingAt, previousAt) === 0 && !unchanged)))
	)
		throw new ControlError(409, "stale or conflicting financial observation");
}
function policyState(state: ConfigurationState, accountId: string): string {
	const config = state.configuration;
	if (!config) throw new ControlError(503, "configuration unavailable");
	const account = config.accounts.find((entry) => entry.id === accountId);
	const result = create(AccountStateSchema, {
		revision: state.revision,
		connections: config.connections.filter(
			(entry) => entry.accountId === accountId,
		),
		updatedAt: state.updatedAt,
	});
	if (account) result.account = account;
	return toJsonString(AccountStateSchema, result);
}

export const RELAY_FLEET_MEMBERS_PATH = "/ci/fleet/members";

export type RelayFleetReads = Pick<
	FleetClient,
	"listMembers" | "fleetView" | "fleetVerdict"
>;

export type RelayFleet = Readonly<{
	reads: RelayFleetReads;
	fleetId: FleetId;
}>;

export function relayFleetReads(client: FleetClient): RelayFleetReads {
	return {
		listMembers: (request) => client.listMembers(request),
		fleetView: (request) => client.fleetView(request),
		fleetVerdict: (request) => client.fleetVerdict(request),
	};
}

export const RELAY_READS_NO_FLEET = "this relay reads no fleet";

function authorityRefusal(error: FleetFailure): ControlError {
	const status =
		error.code === "fleet-unknown" || error.code === "member-unknown"
			? 404
			: error.code === "unavailable"
				? 503
				: 502;
	return new ControlError(
		status,
		`the fleet authority refused the read (${error.code})`,
	);
}

function configured(fleet: RelayFleet | undefined): RelayFleet {
	if (!fleet) throw new ControlError(503, RELAY_READS_NO_FLEET);
	return fleet;
}

export async function relayFleetMemberList(
	fleet: RelayFleet | undefined,
): Promise<MemberList> {
	const { reads, fleetId } = configured(fleet);
	const answer = await reads.listMembers({ fleet: fleetId });
	if (!answer.ok) throw authorityRefusal(answer.error);
	return answer.value;
}

export function relayMemberRecords(list: MemberList): MemberRecord[] {
	return list.members
		.filter((envelope) => envelope.context === MEMBER_RECORD_CONTEXT)
		.map((envelope) => fromBinary(MemberRecordSchema, envelope.payload));
}

export async function relayFleetView(
	fleet: RelayFleet | undefined,
): Promise<FleetView> {
	const { reads, fleetId } = configured(fleet);
	const answer = await reads.fleetView({ fleetId });
	if (!answer.ok) throw authorityRefusal(answer.error);
	if (answer.value.context !== FLEET_VIEW_CONTEXT)
		throw new ControlError(502, "the fleet authority answered another record");
	return fromBinary(FleetViewSchema, answer.value.payload);
}

export async function relayFleetVerdict(
	fleet: RelayFleet | undefined,
	label: string,
): Promise<FleetVerdict> {
	const { reads, fleetId } = configured(fleet);
	const answer = await reads.fleetVerdict({ fleetId, label });
	if (!answer.ok) throw authorityRefusal(answer.error);
	return answer.value;
}

/**
 * The control routes that write configuration, or keep records a relay with
 * a read-only config source has no place for (ADR-0179 §8): policy and
 * provider writes, budget signals and usage observations, the inbox
 * quarantine, and repository setup with its operation records. On such a
 * relay each answers 410 (`readOnlyConfig`).
 */
export function isConfigWriteRoute(method: string, path: string): boolean {
	if (path.startsWith("/ci/accounts/self/inbox/")) return true;
	if (path.startsWith("/ci/accounts/self/repositories/")) return true;
	if (method === "PUT")
		return (
			path === "/ci/accounts/self/policy" ||
			path === "/ci/accounts/self/providers"
		);
	if (method === "POST")
		return (
			path === "/ci/accounts/self/budget-signals" ||
			path === "/ci/accounts/self/observations" ||
			path === "/ci/accounts/self/rate-observations"
		);
	return false;
}

/** Account-scoped async control plane for a durable hosted relay. */
export function createHostedControlPlane(options: {
	relay: HostedRelay;
	store: HostedControlStore;
	github: OnboardingGithubPort;
	authenticate: ControlAuthenticator;
	publicOrigin: string;
	assets: { workflow: string; bootstrap: string };
	runtimeDiagnostic?: () => {
		sandboxEnabled: boolean;
		allowedDomains: readonly string[];
		deploymentId: string | null;
	};
	fleet?: RelayFleet | undefined;
	/**
	 * The relay reads its configuration from a config service and never
	 * writes it (the hosted relay, ADR-0179): every `isConfigWriteRoute`
	 * answers 410 naming where configuration is written instead. Read
	 * routes are unchanged.
	 */
	readOnlyConfig?: Readonly<{ configService: string }> | undefined;
}) {
	const { store, relay } = options;
	const state = (): Promise<ConfigurationState> => configurationState(store);
	async function scope(
		principal: ControlPrincipal,
		repositoryId: number,
		repository: string,
		installationId: number,
	) {
		if (!principal.installationIds.includes(installationId))
			throw new ControlError(
				403,
				"GitHub installation is not bound to this account",
			);
		const config = (await state()).configuration;
		if (
			config?.connections.some(
				(entry) =>
					(entry.repositoryId === repositoryId ||
						entry.repository.toLowerCase() === repository.toLowerCase()) &&
					entry.accountId !== principal.accountId,
			)
		)
			throw new ControlError(409, "repository belongs to another account");
	}
	async function operation(id: string, accountId: string) {
		const record = await store.controlRecord(`onboarding:${id}`);
		if (!record || record.accountId !== accountId)
			throw new ControlError(404, "setup operation not found");
		return fromJsonString(OnboardingOperationSchema, record.bodyJson);
	}
	async function record(op: OnboardingOperation, accountId: string) {
		const saved = await store.putControlRecordMonotonic(
			`onboarding:${op.id}`,
			accountId,
			toJsonString(OnboardingOperationSchema, op),
			relay.now(),
			"ready",
		);
		if (!saved) throw new Error("operation commit missing");
		return fromJsonString(OnboardingOperationSchema, saved.bodyJson);
	}
	return async (request: Request): Promise<Response | undefined> => {
		const url = new URL(request.url);
		const path = url.pathname;
		if (
			!path.startsWith("/ci/accounts/self/") &&
			path !== RELAY_FLEET_MEMBERS_PATH
		)
			return undefined;
		if (options.readOnlyConfig && isConfigWriteRoute(request.method, path))
			return response(
				410,
				JSON.stringify({
					error:
						"configuration is read-only on this relay: write it with `hobo ci`, which updates the config service",
					configService: options.readOnlyConfig.configService,
				}),
			);
		try {
			const principal = await options.authenticate(
				request.headers.get("authorization") ?? undefined,
			);
			if (!principal)
				throw new ControlError(401, "account authentication required");
			const required = path.startsWith("/ci/accounts/self/inbox/")
				? "operations:write"
				: request.method === "GET"
					? path === "/ci/accounts/self/budget-signals"
						? "observations:write"
						: "policy:read"
					: path.endsWith("/observations") ||
							path.endsWith("/rate-observations") ||
							path.endsWith("/budget-signals")
						? "observations:write"
						: path.includes("/repositories/")
							? "repositories:write"
							: path.includes("/leases/")
								? "operations:write"
								: "policy:write";
			if (!principal.scopes.includes(required))
				throw new ControlError(403, "account scope required");
			// account credential that may read (`policy:read`) may see it. The
			if (path === RELAY_FLEET_MEMBERS_PATH) {
				if (request.method !== "GET")
					throw new ControlError(405, "method not allowed");
				return response(
					200,
					toJsonString(
						MemberListSchema,
						await relayFleetMemberList(options.fleet),
					),
				);
			}
			if (path === "/ci/accounts/self/runtime" && request.method === "GET") {
				if (!options.runtimeDiagnostic)
					throw new ControlError(404, "runtime diagnostic unavailable");
				const current = await state();
				if (
					!current.configuration?.accounts.some(
						(account) => account.id === principal.accountId,
					)
				)
					throw new ControlError(404, "account not found");
				return response(200, JSON.stringify(options.runtimeDiagnostic()));
			}
			if (
				path === "/ci/accounts/self/installations" &&
				request.method === "GET"
			)
				return response(
					200,
					toJsonString(
						OnboardingPrincipalSchema,
						create(OnboardingPrincipalSchema, {
							accountId: principal.accountId,
							installationIds: principal.installationIds,
						}),
					),
				);
			if (path === "/ci/accounts/self/policy" && request.method === "GET") {
				const current = await state();
				return response(
					200,
					policyState(current, principal.accountId),
					current.revision,
				);
			}
			if (path === "/ci/accounts/self/policy" && request.method === "PUT") {
				const expected = revision(request);
				const input = await readBody(request);
				let desired: ReturnType<typeof parseCiPolicy>;
				try {
					desired = parseCiPolicy(input, githubCiProviders);
				} catch {
					// A policy the parser refuses is the caller's to fix, not to retry.
					throw new ControlError(400, "invalid desired CI policy");
				}
				if (desired.accountId !== principal.accountId)
					throw new ControlError(
						403,
						"account policy belongs to another account",
					);
				const current = await state();
				const config = current.configuration;
				if (!config || current.revision !== expected)
					throw new ControlError(409, "configuration revision conflict");
				const account = config.accounts.find(
					(entry) => entry.id === principal.accountId,
				);
				if (!account)
					throw new ControlError(409, "trusted account bootstrap required");
				if (desired.providers.length !== account.offers.length)
					throw new ControlError(
						409,
						"provider inventory requires trusted provisioning",
					);
				for (const provider of desired.providers) {
					const offer = account.offers.find(
						(entry) => entry.id === provider.id,
					);
					if (
						!offer ||
						offer.provider !== provider.kind ||
						offer.providerAccountId !== provider.connectionRef ||
						offer.runsOn !== provider.runsOn ||
						(provider.kind === "vercel"
							? offer.backend !== "sandbox"
							: offer.backend !== "gh-actions")
					)
						throw new ControlError(
							409,
							"provider binding requires trusted provisioning",
						);
					if (offer.backend === "sandbox" && !relay.options.isolatedHost)
						throw new ControlError(
							409,
							"sandbox providers are unavailable on this relay",
						);
				}
				if (!desired.budget) throw new ControlError(400, "budget required");
				if (account.budgetPolicy && !desired.budgetPolicy)
					throw new ControlError(400, "common budget policy cannot be removed");
				const effective = effectiveCiAccount(
					{ ...account, budgetMicros: desired.budget.limitMicros },
					desired,
				);
				account.budgetMicros = effective.budgetMicros;
				account.budgetPolicy = desired.budgetPolicy;
				account.routingStrategy = effective.routingStrategy;
				parseConfiguration(
					toJsonString(ConfigurationSchema, config),
					githubCiProviders,
				);
				const saved = await store.configureWithRecord(
					config,
					expected,
					relay.now(),
					`ci-policy:${principal.accountId}`,
					principal.accountId,
					toJsonString(DesiredCiPolicySchema, desired),
				);
				return response(
					200,
					policyState(saved, principal.accountId),
					saved.revision,
				);
			}
			if (path === "/ci/accounts/self/providers" && request.method === "PUT") {
				const expected = revision(request);
				const incoming = fromJsonString(OfferSchema, await readBody(request));
				const current = await state();
				const config = current.configuration;
				if (!config || current.revision !== expected)
					throw new ControlError(409, "configuration revision conflict");
				const account = config.accounts.find(
					(entry) => entry.id === principal.accountId,
				);
				if (!account) throw new ControlError(404, "account not found");
				const offer = account.offers.find((entry) => entry.id === incoming.id);
				if (!offer) throw new ControlError(404, "provider offer not found");
				const next = clone(OfferSchema, offer);
				next.budgetMicros = incoming.budgetMicros;
				next.concurrency = incoming.concurrency;
				if (next.budgetMicros > account.budgetMicros)
					throw new ControlError(400, "provider budget exceeds account budget");
				if (
					next.sandboxPricing &&
					incoming.sandboxPricing &&
					incoming.sandboxPricing.bootstrapFixedMicros <
						next.sandboxPricing.bootstrapFixedMicros
				)
					throw new ControlError(
						403,
						"bootstrap estimate cannot be lowered through provider policy",
					);
				if (next.sandboxPricing && incoming.sandboxPricing)
					next.sandboxPricing.bootstrapFixedMicros =
						incoming.sandboxPricing.bootstrapFixedMicros;
				if (
					toJsonString(OfferSchema, next) !==
					toJsonString(OfferSchema, incoming)
				)
					throw new ControlError(
						400,
						"provider configuration cannot change binding or usage evidence",
					);
				const index = account.offers.findIndex(
					(entry) => entry.id === offer.id,
				);
				account.offers[index] = next;
				parseConfiguration(
					toJsonString(ConfigurationSchema, config),
					githubCiProviders,
				);
				const saved = await store.configure(config, expected, relay.now());
				return response(
					200,
					policyState(saved, principal.accountId),
					saved.revision,
				);
			}
			if (
				path === "/ci/accounts/self/budget-signals" &&
				request.method === "GET"
			) {
				const current = await state();
				return response(
					200,
					policyState(current, principal.accountId),
					current.revision,
				);
			}
			if (
				path === "/ci/accounts/self/budget-signals" &&
				request.method === "POST"
			) {
				const expected = revision(request);
				const signal = fromJsonString(
					BudgetSignalSchema,
					await readBody(request),
				);
				const current = await state();
				if (current.revision !== expected || !current.configuration)
					throw new ControlError(409, "configuration revision conflict");
				const account = current.configuration.accounts.find(
					(entry) => entry.id === principal.accountId,
				);
				const record = await store.controlRecord(
					`ci-policy:${principal.accountId}`,
				);
				if (!account || !record || record.accountId !== principal.accountId)
					throw new ControlError(
						409,
						"desired policy is required before budget signals",
					);
				const policy = parseCiPolicy(record.bodyJson, githubCiProviders);
				if (
					ciBudgetPolicyJson(account.budgetPolicy) !==
					ciBudgetPolicyJson(policy.budgetPolicy)
				)
					throw new ControlError(409, "desired and active budget scope differ");
				let update: ReturnType<typeof ciBudgetSignalUpdate>;
				try {
					update = ciBudgetSignalUpdate(signal, policy);
				} catch {
					throw new ControlError(400, "invalid or foreign budget signal");
				}
				if (
					update.watermark <= (account.routingSignalCycles[update.key] ?? 0)
				) {
					const latest = await state();
					if (latest.revision !== expected)
						throw new ControlError(409, "configuration revision conflict");
					return response(
						200,
						policyState(latest, principal.accountId),
						latest.revision,
					);
				}
				account.routingSignalCycles[update.key] = update.watermark;
				account.routingSignalCrossed[update.key] = update.crossed;
				const saved = await store.configure(
					current.configuration,
					expected,
					relay.now(),
				);
				return response(
					200,
					policyState(saved, principal.accountId),
					saved.revision,
				);
			}
			if (
				path === "/ci/accounts/self/rate-observations" &&
				request.method === "POST"
			) {
				const expected = revision(request);
				const input = z
					.object({
						offerId: z.string().min(1).max(100),
						checkedAt: z.string().min(1).max(40),
						validUntil: z.string().min(1).max(40),
						sourceUrl: z.string().min(1).max(2048),
					})
					.strict()
					.parse(JSON.parse(await readBody(request)));
				const saved = await store.reattestRate(
					{ ...input, accountId: principal.accountId },
					expected,
					relay.now(),
				);
				return response(
					200,
					policyState(saved, principal.accountId),
					saved.revision,
				);
			}
			if (
				path === "/ci/accounts/self/observations" &&
				request.method === "POST"
			) {
				const expected = revision(request);
				const incoming = fromJsonString(AccountSchema, await readBody(request));
				if (incoming.id !== principal.accountId)
					throw new ControlError(
						403,
						"account observation belongs to another account",
					);
				const current = await state();
				const config = current.configuration;
				if (!config || current.revision !== expected)
					throw new ControlError(409, "configuration revision conflict");
				const account = config.accounts.find(
					(entry) => entry.id === principal.accountId,
				);
				if (
					!account ||
					incoming.offers.length !== account.offers.length ||
					new Set(incoming.offers.map((offer) => offer.id)).size !==
						incoming.offers.length
				)
					throw new ControlError(
						409,
						"provider inventory requires trusted provisioning",
					);
				if (
					incoming.budgetMicros !== account.budgetMicros ||
					incoming.routingStrategy !== account.routingStrategy ||
					ciBudgetPolicyJson(incoming.budgetPolicy) !==
						ciBudgetPolicyJson(account.budgetPolicy) ||
					incoming.maxRuntimeMinutes !== account.maxRuntimeMinutes ||
					incoming.startupMinutes !== account.startupMinutes ||
					JSON.stringify(
						Object.entries(incoming.routingSignalCycles).sort(),
					) !==
						JSON.stringify(
							Object.entries(account.routingSignalCycles).sort(),
						) ||
					JSON.stringify(
						Object.entries(incoming.routingSignalCrossed).sort(),
					) !==
						JSON.stringify(Object.entries(account.routingSignalCrossed).sort())
				)
					throw new ControlError(
						400,
						"observation cannot change policy or signal state",
					);
				requireFreshObservation(
					account.usageObservedAt,
					incoming.usageObservedAt,
					account.spentMicros === incoming.spentMicros,
					relay.now(),
				);
				for (const observation of incoming.offers) {
					const offer = account.offers.find(
						(entry) => entry.id === observation.id,
					);
					if (
						!offer ||
						offer.provider !== observation.provider ||
						offer.providerAccountId !== observation.providerAccountId ||
						offer.enabled !== observation.enabled ||
						offer.runsOn !== observation.runsOn ||
						offer.budgetMicros !== observation.budgetMicros ||
						offer.concurrency !== observation.concurrency ||
						offer.bridgeAcknowledged !== observation.bridgeAcknowledged ||
						offer.backend !== observation.backend
					)
						throw new ControlError(
							400,
							"observation cannot change provider policy or binding",
						);
					if (
						Boolean(offer.sandboxPricing) !==
							Boolean(observation.sandboxPricing) ||
						(offer.sandboxPricing &&
							observation.sandboxPricing &&
							(offer.sandboxPricing.vcpus !==
								observation.sandboxPricing.vcpus ||
								offer.sandboxPricing.memoryMb !==
									observation.sandboxPricing.memoryMb ||
								offer.sandboxPricing.maxEgressBytes !==
									observation.sandboxPricing.maxEgressBytes ||
								offer.sandboxPricing.networkHeadroomBytes !==
									observation.sandboxPricing.networkHeadroomBytes ||
								offer.sandboxPricing.proxyVmRequired !==
									observation.sandboxPricing.proxyVmRequired ||
								offer.sandboxPricing.proxyVmVcpus !==
									observation.sandboxPricing.proxyVmVcpus ||
								offer.sandboxPricing.proxyVmMemoryMb !==
									observation.sandboxPricing.proxyVmMemoryMb ||
								offer.sandboxPricing.proxyVmExtraMs !==
									observation.sandboxPricing.proxyVmExtraMs ||
								offer.sandboxPricing.proxyVmNetworkBytes !==
									observation.sandboxPricing.proxyVmNetworkBytes ||
								offer.sandboxPricing.proxyVmNetworkHeadroomBytes !==
									observation.sandboxPricing.proxyVmNetworkHeadroomBytes ||
								offer.sandboxPricing.proxyControlMaxCalls !==
									observation.sandboxPricing.proxyControlMaxCalls ||
								offer.sandboxPricing.region !==
									observation.sandboxPricing.region ||
								offer.sandboxPricing.plan !== observation.sandboxPricing.plan))
					)
						throw new ControlError(
							400,
							"observation cannot change sandbox resource policy",
						);
					requireFreshObservation(
						offer.observedAt,
						observation.observedAt,
						offer.freeMinutes === observation.freeMinutes &&
							offer.priceMicrosPerMinute === observation.priceMicrosPerMinute &&
							offer.spentMicros === observation.spentMicros &&
							validFinancialTime(offer.validUntil) &&
							validFinancialTime(observation.validUntil) &&
							compareFinancialTime(offer.validUntil, observation.validUntil) ===
								0 &&
							offer.sourceUrl === observation.sourceUrl &&
							(offer.sandboxPricing
								? toJsonString(SandboxPricingSchema, offer.sandboxPricing)
								: "") ===
								(observation.sandboxPricing
									? toJsonString(
											SandboxPricingSchema,
											observation.sandboxPricing,
										)
									: "") &&
							(offer.sandboxAllowance
								? toJsonString(SandboxAllowanceSchema, offer.sandboxAllowance)
								: "") ===
								(observation.sandboxAllowance
									? toJsonString(
											SandboxAllowanceSchema,
											observation.sandboxAllowance,
										)
									: ""),
						relay.now(),
					);
					offer.freeMinutes = observation.freeMinutes;
					offer.priceMicrosPerMinute = observation.priceMicrosPerMinute;
					offer.spentMicros = observation.spentMicros;
					offer.observedAt = observation.observedAt;
					offer.validUntil = observation.validUntil;
					offer.sourceUrl = observation.sourceUrl;
					offer.sandboxPricing = observation.sandboxPricing;
					offer.sandboxAllowance = observation.sandboxAllowance;
				}
				account.spentMicros = incoming.spentMicros;
				account.usageObservedAt = incoming.usageObservedAt;
				parseConfiguration(
					toJsonString(ConfigurationSchema, config),
					githubCiProviders,
				);
				const saved = await store.configure(config, expected, relay.now());
				return response(
					200,
					policyState(saved, principal.accountId),
					saved.revision,
				);
			}
			if (
				path === "/ci/accounts/self/inbox/quarantined" &&
				request.method === "GET"
			) {
				const { revision: current, deliveries } = await quarantinedDeliveries(
					store,
					principal.accountId,
				);
				return response(200, JSON.stringify({ deliveries }), current);
			}
			const retry =
				/^\/ci\/accounts\/self\/inbox\/([A-Za-z0-9-]{1,100})\/retry$/.exec(
					path,
				);
			if (retry?.[1] && request.method === "POST") {
				if ((await readBody(request)).trim())
					throw new ControlError(400, "retry request must have an empty body");
				const expected = revision(request);
				await retryQuarantinedDelivery(
					store,
					principal.accountId,
					expected,
					retry[1],
				);
				return response(200, JSON.stringify({ status: "queued" }), expected);
			}
			if (path === "/ci/accounts/self/leases" && request.method === "GET") {
				const leases = (await store.all())
					.filter((entry) => entry.accountId === principal.accountId)
					.slice(-100);
				// The account's lease and record events, as this route has always
				// returned them. A job's own events (queued, completed, expired)
				// now name their account too; they are served by the relay's MCP
				// server and must not crowd the lease events out of this window.
				const events = (await store.events())
					.filter(
						(entry) =>
							entry.accountId === principal.accountId && !isJobEvent(entry),
					)
					.slice(-100);
				return response(
					200,
					toJsonString(
						SnapshotSchema,
						create(SnapshotSchema, { leases, events }),
					),
				);
			}
			if (
				path === "/ci/accounts/self/repositories/isolated-connect" &&
				request.method === "POST"
			) {
				const expected = revision(request);
				const before = await state();
				if (before.revision !== expected || !before.configuration)
					throw new ControlError(409, "configuration revision conflict");
				if (
					!before.configuration.accounts.some(
						(entry) => entry.id === principal.accountId,
					)
				)
					throw new ControlError(
						409,
						"create an account policy before connecting a repository",
					);
				const input = fromJsonString(
					RepositorySetupRequestSchema,
					await readBody(request),
				);
				const connection = await prepareIsolatedConnection({
					github: options.github,
					principal,
					input,
					isolatedHostAvailable: !!relay.options.isolatedHost,
				});
				// Remote identity reads may overlap revocation or account policy changes.
				const currentPrincipal = await options.authenticate(
					request.headers.get("authorization") ?? undefined,
				);
				if (
					!currentPrincipal ||
					currentPrincipal.accountId !== principal.accountId ||
					!currentPrincipal.scopes.includes("repositories:write") ||
					!currentPrincipal.installationIds.includes(
						connection.installationId,
					) ||
					!relay.options.isolatedHost
				)
					throw new ControlError(403, "repository authority changed");
				await scope(
					currentPrincipal,
					connection.repositoryId,
					connection.repository,
					connection.installationId,
				);
				const latest = await state();
				if (latest.revision !== expected || !latest.configuration)
					throw new ControlError(409, "configuration revision conflict");
				if (
					latest.configuration.connections.some(
						(entry) =>
							entry.repositoryId === connection.repositoryId &&
							entry.accountId !== principal.accountId,
					)
				)
					throw new ControlError(409, "repository belongs to another account");
				if (
					latest.configuration.connections.some(
						(entry) =>
							entry.repository.toLowerCase() ===
								connection.repository.toLowerCase() &&
							entry.repositoryId !== connection.repositoryId,
					)
				)
					throw new ControlError(409, "repository identity changed");
				const existing = latest.configuration.connections.find(
					(entry) => entry.repositoryId === connection.repositoryId,
				);
				if (existing?.isolatedOnly) {
					if (
						existing.installationId !== connection.installationId ||
						(input.runnerGroupId !== 0 &&
							input.runnerGroupId !== existing.runnerGroupId) ||
						!existing.acceptAllMatchingRepositoryJobs
					)
						throw new ControlError(
							409,
							"existing connection requires operator migration",
						);
					// Identity and authority were checked live above. Revalidation must
					// preserve custom runner settings, active leases and the revision.
					return response(
						200,
						toJsonString(ConnectionSchema, existing),
						latest.revision,
					);
				}
				const next = create(ConfigurationSchema, {
					accounts: latest.configuration.accounts,
					connections: [
						...latest.configuration.connections.filter(
							(entry) => entry.repositoryId !== connection.repositoryId,
						),
						connection,
					],
				});
				const saved = await store.configure(next, expected, relay.now());
				return response(
					200,
					toJsonString(ConnectionSchema, connection),
					saved.revision,
				);
			}
			if (
				path === "/ci/accounts/self/repositories/prepare" &&
				request.method === "POST"
			) {
				const current = (await state()).configuration;
				if (
					!current?.accounts.some((entry) => entry.id === principal.accountId)
				)
					throw new ControlError(
						409,
						"create an account policy before connecting a repository",
					);
				const input = fromJsonString(
					RepositorySetupRequestSchema,
					await readBody(request),
				);
				if (
					!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(input.repository) ||
					!Number.isSafeInteger(input.repositoryId) ||
					input.repositoryId < 0 ||
					!Number.isSafeInteger(input.installationId) ||
					input.installationId < 0 ||
					!input.trustedRepositoryAcknowledged ||
					input.allowedRefs.some(
						(ref) => !ref.startsWith("refs/heads/") || ref.length > 200,
					)
				)
					throw new ControlError(
						400,
						"trusted repository identity and branch allowlist required",
					);
				if (!input.installationId) {
					if (
						principal.installationIds.length !== 1 ||
						!principal.installationIds[0]
					)
						throw new ControlError(400, "select a bound GitHub installation");
					input.installationId = principal.installationIds[0];
				}
				await scope(
					principal,
					input.repositoryId,
					input.repository,
					input.installationId,
				);
				// A plan produced here always installs the shared-host bridge. Do not
				// create an unusable plan on a deployment that denies that execution
				// path; isolated repositories use the separate isolated-connect route.
				if (relay.options.denyUnisolated)
					throw new ControlError(
						409,
						"workflow bridge is unavailable on this relay",
					);
				if (!input.repositoryId || input.allowedRefs.length === 0) {
					const lookup = await options.github.request(
						input.installationId,
						`/repos/${input.repository}`,
					);
					if (!lookup.ok)
						throw new ControlError(
							503,
							"GitHub repository discovery unavailable",
						);
					const found = z
						.object({
							id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
							full_name: z.string(),
							default_branch: z.string().min(1),
						})
						.parse(await lookup.json());
					if (
						found.full_name.toLowerCase() !== input.repository.toLowerCase() ||
						(input.repositoryId && input.repositoryId !== found.id)
					)
						throw new ControlError(409, "GitHub repository identity changed");
					input.repositoryId = found.id;
					if (!input.allowedRefs.length)
						input.allowedRefs = [`refs/heads/${found.default_branch}`];
					await scope(
						principal,
						input.repositoryId,
						input.repository,
						input.installationId,
					);
				}
				const plan = await prepareOnboarding(options.github, {
					principal,
					repository: input.repository,
					installationId: input.installationId,
					expectedRepositoryId: input.repositoryId,
					relayUrl: options.publicOrigin,
					trustedRefs: input.allowedRefs,
					trustedRepositoryAcknowledged: input.trustedRepositoryAcknowledged,
					publicRepoAcknowledged: input.publicRepositoryAcknowledged,
					allowAllPullRequests: input.allowAllPullRequests,
					isolatedHostAvailable: !!relay.options.isolatedHost,
					runnerGroupId: input.runnerGroupId || 1,
					assets: options.assets,
				});
				const op = create(OnboardingOperationSchema, {
					id: randomUUID(),
					plan,
					status: "planned",
				});
				return response(
					201,
					toJsonString(
						OnboardingOperationSchema,
						await record(op, principal.accountId),
					),
				);
			}
			const setup =
				/^\/ci\/accounts\/self\/repositories\/([a-f0-9-]{36})(?:\/(apply|connect))?$/.exec(
					path,
				);
			const lease =
				/^\/ci\/accounts\/self\/leases\/([a-f0-9-]{36})(?:\/(reconcile))?$/.exec(
					path,
				);
			if (setup?.[1]) {
				const op = await operation(setup[1], principal.accountId);
				if (request.method === "GET" && !setup[2])
					return response(200, toJsonString(OnboardingOperationSchema, op));
				if (request.method !== "POST" || !setup[2])
					throw new ControlError(405, "method not allowed");
				if ((await readBody(request)).trim())
					throw new ControlError(
						400,
						"setup actions use the stored reviewed plan, not request JSON",
					);
				if (!op.plan) throw new Error("setup plan missing");
				const plan = parseOnboardingPlan(
					toJsonString(OnboardingPlanSchema, op.plan),
				);
				if (plan.allowAllPullRequests && !relay.options.isolatedHost)
					throw new ControlError(
						409,
						"isolated runner required for pull requests",
					);
				await scope(
					principal,
					plan.repositoryId,
					plan.repository,
					plan.installationId,
				);
				// Plans may outlive a deployment or be prepared by another one. Do
				// not install files or store a connection if this relay cannot run it.
				if (relay.options.denyUnisolated)
					throw new ControlError(
						409,
						"workflow bridge is unavailable on this relay",
					);
				if (setup[2] === "apply") {
					if (op.status === "ready")
						return response(200, toJsonString(OnboardingOperationSchema, op));
					op.status = "applying";
					const started = await record(op, principal.accountId);
					if (started.status === "ready")
						return response(
							200,
							toJsonString(OnboardingOperationSchema, started),
						);
					try {
						op.result = await applyOnboarding(
							options.github,
							principal,
							plan,
							!!relay.options.isolatedHost,
						);
						op.status = "pending";
					} catch (error) {
						op.status = "uncertain";
						const saved = await record(op, principal.accountId);
						if (saved.status === "ready")
							return response(
								200,
								toJsonString(OnboardingOperationSchema, saved),
							);
						throw error;
					}
					const saved = await record(op, principal.accountId);
					return response(
						saved.status === "ready" ? 200 : 202,
						toJsonString(OnboardingOperationSchema, saved),
					);
				}
				const expected = revision(request);
				const before = await state();
				if (before.revision !== expected || !before.configuration)
					throw new ControlError(409, "configuration revision conflict");
				const linked = before.configuration.connections.find(
					(entry) => entry.repositoryId === plan.repositoryId,
				);
				const expectedEvents = plan.allowAllPullRequests
					? ["push", "workflow_dispatch", "pull_request"]
					: ["push", "workflow_dispatch"];
				const sameStrings = (
					actual: readonly string[],
					expected: readonly string[],
				) =>
					actual.length === expected.length &&
					new Set(actual).size === actual.length &&
					actual.every((value) => expected.includes(value));
				if (
					linked &&
					linked.accountId === principal.accountId &&
					linked.installationId === plan.installationId &&
					linked.repository.toLowerCase() === plan.repository.toLowerCase() &&
					linked.bridgeRef === plan.bridgeRef &&
					linked.bridgeWorkflow === plan.bridgeWorkflow &&
					linked.runnerGroupId === plan.runnerGroupId &&
					linked.dispatcherActorId === plan.dispatcherActorId &&
					linked.trustedRepositoryAcknowledged ===
						plan.trustedRepositoryAcknowledged &&
					linked.publicRepositoryAcknowledged === plan.publicRepoAcknowledged &&
					linked.allowAllPullRequests === plan.allowAllPullRequests &&
					sameStrings(linked.allowedEvents, expectedEvents) &&
					sameStrings(linked.allowedRefs, plan.trustedRefs)
				) {
					op.status = "ready";
					return response(
						200,
						toJsonString(
							OnboardingOperationSchema,
							await record(op, principal.accountId),
						),
						expected,
					);
				}
				if (
					linked &&
					(await store.all()).some(
						(entry) =>
							entry.repositoryId === plan.repositoryId &&
							[
								"reserved",
								"dispatching",
								"dispatched",
								"claiming",
								"running",
								"uncertain",
							].includes(entry.state),
					)
				)
					throw new ControlError(
						409,
						"drain active repository leases before changing its connection",
					);
				const connection = await connectRepository(
					options.github,
					principal,
					plan,
					!!relay.options.isolatedHost,
				);
				const latest = await state();
				if (latest.revision !== expected || !latest.configuration)
					throw new ControlError(409, "configuration revision conflict");
				if (
					latest.configuration.connections.some(
						(entry) =>
							entry.repositoryId === connection.repositoryId &&
							entry.accountId !== principal.accountId,
					)
				)
					throw new ControlError(409, "repository belongs to another account");
				const next = create(ConfigurationSchema, {
					accounts: latest.configuration.accounts,
					connections: [
						...latest.configuration.connections.filter(
							(entry) => entry.repositoryId !== connection.repositoryId,
						),
						connection,
					],
				});
				const saved = await store.configure(next, expected, relay.now());
				op.status = "ready";
				return response(
					200,
					toJsonString(
						OnboardingOperationSchema,
						await record(op, principal.accountId),
					),
					saved.revision,
				);
			}
			if (lease?.[1]) {
				const found = await accountLease(store, principal.accountId, lease[1]);
				if (request.method === "GET" && !lease[2])
					return response(200, toJsonString(LeaseSchema, found));
				if (request.method === "POST" && lease[2] === "reconcile") {
					const input = fromJsonString(
						ReconcileRequestSchema,
						await readBody(request),
					);
					return response(
						200,
						toJsonString(
							LeaseSchema,
							await reconcileAccountLease(
								relay,
								store,
								principal.accountId,
								found.id,
								input.hostRunId,
							),
						),
					);
				}
				throw new ControlError(405, "method not allowed");
			}
			throw new ControlError(404, "account endpoint not found");
		} catch (error) {
			if (error instanceof IsolatedOnboardingError)
				return response(error.status, JSON.stringify({ error: error.message }));
			if (error instanceof ControlError)
				return response(error.status, JSON.stringify({ error: error.message }));
			if (error instanceof OnboardingPendingError)
				return response(
					409,
					'{"error":"repository setup pull request must be merged before connection"}',
				);
			if (
				error instanceof Error &&
				/revision conflict|active lease prevents|snapshot cannot move backwards|routing signal watermark|routing signal state|spending watermark|budget period|budget policy revision|retired budget/i.test(
					error.message,
				)
			)
				return response(
					409,
					'{"error":"configuration conflicts with current revision, active leases or usage evidence"}',
				);
			if (
				error instanceof SyntaxError ||
				(error instanceof Error &&
					/invalid|expected|cannot decode|unrecognized|cannot be decoded|unknown field|out of range/i.test(
						error.message,
					))
			)
				return response(400, '{"error":"invalid account request"}');
			return response(
				503,
				'{"error":"account operation could not be confirmed; retry or inspect its durable state"}',
			);
		}
	};
}
