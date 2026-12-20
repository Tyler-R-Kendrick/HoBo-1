import {
	CLOUD_EVENTS,
	collectStream,
	type DeploymentPlan,
	type IacDiff,
	type IacDriftReport,
	type IacOutputs,
	type IacProgram,
	type IacProvider,
	type ResourcePlan,
} from "@hobo/control-plane";
import {
	CAPABILITY_SLOTS,
	type CapabilitySlot,
	createBoundedFetchTransport,
	type EventEnvelope,
	type EventStore,
	type HttpTransport,
	parseResolveOutcome,
	parseResolveRequest,
	parseResolverDirectives,
	RESOLVER_CONTRACT,
	type ResolveOutcome,
	type ResolveRequest,
	type ResourceResolver,
} from "@hobo-labs/core";
import {
	cloneAsJson,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "./json.js";

export const RESOLVER_IAC_ERROR_CODES = Object.freeze([
	"RESOLVER_IAC_PLAN_MISSING",
	"RESOLVER_IAC_RESOURCE_UNPLANNED",
	"RESOLVER_IAC_PRODUCT_UNDECIDED",
	"RESOLVER_IAC_SLOT_UNDECIDED",
	"RESOLVER_IAC_PRODUCT_UNREGISTERED",
	"RESOLVER_IAC_OUTPUT_RESERVED_KEY",
] as const);
export type ResolverIacErrorCode = (typeof RESOLVER_IAC_ERROR_CODES)[number];

export class ResolverIacError extends Error {
	readonly code: ResolverIacErrorCode;
	readonly resourceId: string;
	readonly remediation: string;

	constructor(
		code: ResolverIacErrorCode,
		resourceId: string,
		problem: string,
		remediation: string,
	) {
		super(`${resourceId}: ${problem}. ${remediation}`);
		this.name = "ResolverIacError";
		this.code = code;
		this.resourceId = resourceId;
		this.remediation = remediation;
	}
}

export const RESOLVER_PREVIEW_UNDETERMINED = -1;

export interface ResolverIacRegistry {
	get(productId: string): ResourceResolver | undefined;
	list(): readonly ResourceResolver[];
}

export interface ResolverBackedIacProviderOptions {
	readonly store: EventStore;
	readonly registry: ResolverIacRegistry;
	readonly transport: HttpTransport;
	readonly credentialRef: string;
}

const RESERVED_OUTPUT_PREFIX = "hobo.resolver.";

const SLOT_BY_PLAN_PORT: ReadonlyMap<string, CapabilitySlot> = new Map<
	string,
	CapabilitySlot
>([
	...CAPABILITY_SLOTS.map((slot): readonly [string, CapabilitySlot] => [
		slot,
		slot,
	]),
	["compute", "service"],
	["objectStore", "bucket"],
]);

export function planFromStream(
	events: readonly EventEnvelope[],
): DeploymentPlan | undefined {
	let plan: DeploymentPlan | undefined;
	for (const event of events) {
		if (event.type === CLOUD_EVENTS.DeploymentPlanned) {
			plan = (event.data as { plan: DeploymentPlan }).plan;
		}
	}
	return plan;
}

function compareStrings(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function stringifyOutput(value: JsonValue | undefined): string {
	if (isJsonString(value)) return value;
	const encoded = JSON.stringify(value);
	return encoded === undefined ? "null" : encoded;
}

function toIacOutputs(outcome: ResolveOutcome, resourceId: string): IacOutputs {
	const outputs: IacOutputs = {};
	for (const key of Object.keys(outcome.outputs).sort(compareStrings)) {
		if (key.startsWith(RESERVED_OUTPUT_PREFIX)) {
			throw new ResolverIacError(
				"RESOLVER_IAC_OUTPUT_RESERVED_KEY",
				resourceId,
				`the resolver returned an output named ${JSON.stringify(key)}, which is inside the ${JSON.stringify(RESERVED_OUTPUT_PREFIX)} namespace this driver publishes its own outcome metadata under`,
				`Rename the provider output: publishing it would either shadow the driver's metadata or be shadowed by it, and a silently overwritten output is a lie about what the provider reported`,
			);
		}
		outputs[key] = stringifyOutput(cloneAsJson(outcome.outputs[key]));
	}
	outputs[`${RESERVED_OUTPUT_PREFIX}contract`] = outcome.contract;
	outputs[`${RESERVED_OUTPUT_PREFIX}action`] = outcome.action;
	outputs[`${RESERVED_OUTPUT_PREFIX}physicalId`] = outcome.physicalId;
	if (outcome.diagnostics.length > 0) {
		outputs[`${RESERVED_OUTPUT_PREFIX}diagnostics`] = JSON.stringify(
			outcome.diagnostics,
		);
	}
	return outputs;
}

interface DesiredComparison {
	readonly differing: readonly string[];
	readonly unobservable: readonly string[];
	readonly directives: readonly string[];
}

function compareDesired(
	desired: JsonObject,
	observed: JsonObject,
	directiveKeys: readonly string[],
): DesiredComparison {
	const differing: string[] = [];
	const unobservable: string[] = [];
	const directives: string[] = [];
	const isDirective = new Set(directiveKeys);
	const declared = Object.entries(desired).sort(([left], [right]) =>
		compareStrings(left, right),
	);
	for (const [key, desiredValue] of declared) {
		if (Object.hasOwn(observed, key)) {
			if (stringifyOutput(desiredValue) !== stringifyOutput(observed[key])) {
				differing.push(key);
			}
		} else {
			(isDirective.has(key) ? directives : unobservable).push(key);
		}
	}
	return { differing, unobservable, directives };
}

function allMatch(directives: readonly string[]): string {
	return `every ${directives.length === 0 ? "" : "compared "}declared parameter matches what the provider reports`;
}

function directiveNote(directives: readonly string[]): string {
	if (directives.length === 0) return "";
	const kind =
		directives.length === 1
			? "a directive that says how apply or delete acts, not state"
			: "directives that say how apply or delete acts, not state";
	return ` Not compared: ${directives.join(", ")} (${kind}).`;
}

function diagnosticSuffix(diagnostics: readonly string[]): string {
	return diagnostics.length === 0
		? ""
		: ` Diagnostics: ${diagnostics.join("; ")}`;
}

interface BoundResource {
	readonly plan: ResourcePlan;
	readonly productId: string;
	readonly resolver: ResourceResolver;
	readonly directives: readonly string[];
	readonly request: ResolveRequest;
}

export function createResolverBackedIacProvider(
	options: ResolverBackedIacProviderOptions,
): IacProvider {
	const { store, registry, transport, credentialRef } = options;

	async function bind(program: IacProgram): Promise<BoundResource> {
		const events = await collectStream(
			store,
			`deployment:${program.deploymentId}`,
		);
		const plan = planFromStream(events);
		if (plan === undefined) {
			throw new ResolverIacError(
				"RESOLVER_IAC_PLAN_MISSING",
				program.resourceId,
				`stream deployment:${program.deploymentId} carries no deployment.Planned fact, so there is no stored plan to recover desired state from`,
				"Run the plan step against the SAME event store before up/down; this driver reads the content-addressed plan the gateway stored and never fabricates one",
			);
		}
		const resource = plan.resources.find(
			(candidate) => candidate.name === program.resourceId,
		);
		if (resource === undefined) {
			throw new ResolverIacError(
				"RESOLVER_IAC_RESOURCE_UNPLANNED",
				program.resourceId,
				`the stored plan for ${program.deploymentId} has no resource by that name (it plans ${plan.resources.map((entry) => entry.name).join(", ") || "nothing"})`,
				"Re-plan the deployment so the resource being executed is one the stored plan actually contains",
			);
		}
		const { productId } = resource;
		if (productId === undefined) {
			throw new ResolverIacError(
				"RESOLVER_IAC_PRODUCT_UNDECIDED",
				program.resourceId,
				`the stored plan node names no productId, so no resolver can be keyed to it (port ${JSON.stringify(resource.port)}, provider ${JSON.stringify(resource.provider)})`,
				"Plan this deployment with Yard binding authority — a Yard whose rows bind this resource's capability profile — so the plan node carries productId (ADR-0157). An absent productId means the product was NOT decided, never that any product will do, and this driver will not infer one from the port or the provider id (ADR-0144)",
			);
		}
		const slot = SLOT_BY_PLAN_PORT.get(resource.port);
		if (slot === undefined) {
			throw new ResolverIacError(
				"RESOLVER_IAC_SLOT_UNDECIDED",
				program.resourceId,
				`the stored plan node's capability port ${JSON.stringify(resource.port)} is outside the capability-slot vocabulary (${CAPABILITY_SLOTS.join(", ")})`,
				"Author the resource against a capability port this vocabulary covers; the slot is never defaulted, because the wrong slot binds a capability the app never asked for",
			);
		}
		const resolver = registry.get(productId);
		if (resolver === undefined) {
			const known = registry
				.list()
				.map((entry) => entry.productId)
				.sort(compareStrings);
			throw new ResolverIacError(
				"RESOLVER_IAC_PRODUCT_UNREGISTERED",
				program.resourceId,
				`no resolver is registered for product ${JSON.stringify(productId)}`,
				`Register a resolver for ${JSON.stringify(productId)}, or bind this resource to a product one of the registered resolvers covers (${known.join(", ") || "none registered"})`,
			);
		}
		const request = parseResolveRequest(
			cloneAsJson({
				ref: { slot, productId, logicalId: resource.name },
				desired: resource.realizationParameters ?? {},
				credentialRef,
			}),
		);
		const directives = parseResolverDirectives(resolver);
		return { plan: resource, productId, resolver, directives, request };
	}

	return {
		id: `resolver-backed:${RESOLVER_CONTRACT}`,

		async preview(program: IacProgram): Promise<IacDiff> {
			const bound = await bind(program);
			const label = `${program.resourceId} (${bound.productId})`;
			if (bound.resolver.read === undefined) {
				return {
					summary: `${label}: UNDETERMINED — this resolver implements no read(), so nothing was inspected and no change count can be reported. This is not "no changes"; the resource was never looked at.`,
					changes: RESOLVER_PREVIEW_UNDETERMINED,
				};
			}
			const raw = await bound.resolver.read(bound.request, transport);
			if (raw === undefined) {
				return {
					summary: `${label}: absent at the provider; apply would create it.`,
					changes: 1,
				};
			}
			const observed = parseResolveOutcome(cloneAsJson(raw));
			const diagnostics = diagnosticSuffix(observed.diagnostics);
			if (observed.action === "delete") {
				return {
					summary: `${label}: exists as ${observed.physicalId}, and the provider is deleting it.${diagnostics}`,
					changes: 1,
				};
			}
			const desiredJson = cloneAsJson(bound.request.desired);
			const observedJson = cloneAsJson(observed.outputs);
			const { differing, unobservable, directives } = compareDesired(
				isJsonObject(desiredJson) ? desiredJson : {},
				isJsonObject(observedJson) ? observedJson : {},
				bound.directives,
			);
			const notCompared = directiveNote(directives);
			if (differing.length > 0) {
				const bound_note =
					unobservable.length > 0
						? ` A further ${unobservable.length} declared parameter(s) (${unobservable.join(", ")}) have no counterpart in what read() reports, so this count is a LOWER BOUND.`
						: "";
				return {
					summary: `${label}: exists as ${observed.physicalId}; ${differing.length} declared parameter(s) differ (${differing.join(", ")}).${bound_note}${notCompared}${diagnostics}`,
					changes: differing.length,
				};
			}
			if (unobservable.length > 0) {
				return {
					summary: `${label}: exists as ${observed.physicalId}; every observable declared parameter matches, but ${unobservable.length} (${unobservable.join(", ")}) have no counterpart in what read() reports, so whether apply would change anything is UNDETERMINED.${notCompared}${diagnostics}`,
					changes: RESOLVER_PREVIEW_UNDETERMINED,
				};
			}
			return {
				summary: `${label}: exists as ${observed.physicalId}; ${allMatch(directives)}.${notCompared}${diagnostics}`,
				changes: 0,
			};
		},

		async apply(program: IacProgram): Promise<IacOutputs> {
			const bound = await bind(program);
			const outcome = parseResolveOutcome(
				cloneAsJson(await bound.resolver.reconcile(bound.request, transport)),
			);
			return toIacOutputs(outcome, program.resourceId);
		},

		async destroy(program: IacProgram): Promise<void> {
			const bound = await bind(program);
			await bound.resolver.delete(bound.request, transport);
		},

		async refresh(program: IacProgram): Promise<IacDriftReport> {
			const bound = await bind(program);
			const marker = (
				determined: boolean,
				reason: string,
				extra: IacOutputs = {},
			): IacOutputs => ({
				...extra,
				[`${RESERVED_OUTPUT_PREFIX}drift.determined`]: determined
					? "true"
					: "false",
				[`${RESERVED_OUTPUT_PREFIX}drift.reason`]: reason,
			});

			if (bound.resolver.read === undefined) {
				return {
					drift: true,
					observed: marker(
						false,
						`the ${bound.productId} resolver implements no read(), so drift was never observed; reported as drift because "no evidence" must not be recorded as "no drift"`,
					),
				};
			}
			const raw = await bound.resolver.read(bound.request, transport);
			if (raw === undefined) {
				return {
					drift: true,
					observed: marker(
						true,
						"the resource the plan describes does not exist at the provider",
						{ [`${RESERVED_OUTPUT_PREFIX}exists`]: "false" },
					),
				};
			}
			const observed = parseResolveOutcome(cloneAsJson(raw));
			const outputs = toIacOutputs(observed, program.resourceId);
			if (observed.action === "delete") {
				return {
					drift: true,
					observed: marker(
						true,
						`the provider is deleting the resource the plan describes${diagnosticSuffix(observed.diagnostics)}`,
						outputs,
					),
				};
			}
			const desiredJson = cloneAsJson(bound.request.desired);
			const observedJson = cloneAsJson(observed.outputs);
			const { differing, unobservable, directives } = compareDesired(
				isJsonObject(desiredJson) ? desiredJson : {},
				isJsonObject(observedJson) ? observedJson : {},
				bound.directives,
			);
			const directiveTail =
				directives.length === 0 ? "" : `.${directiveNote(directives)}`;
			const tail = `${directiveTail}${diagnosticSuffix(observed.diagnostics)}`;
			const verdictOutputs: IacOutputs =
				directives.length === 0
					? outputs
					: {
							...outputs,
							[`${RESERVED_OUTPUT_PREFIX}drift.notCompared`]:
								JSON.stringify(directives),
						};
			if (differing.length > 0) {
				return {
					drift: true,
					observed: marker(
						true,
						`declared parameters differ from what the provider reports: ${differing.join(", ")}${tail}`,
						verdictOutputs,
					),
				};
			}
			if (unobservable.length > 0) {
				return {
					drift: true,
					observed: marker(
						false,
						`every observable declared parameter matches, but ${unobservable.join(", ")} have no counterpart in what read() reports, so drift is UNDETERMINED and is reported as drift rather than certified clean${tail}`,
						verdictOutputs,
					),
				};
			}
			return {
				drift: false,
				observed: marker(
					true,
					`${allMatch(directives)}${tail}`,
					verdictOutputs,
				),
			};
		},
	};
}

export function createFetchHttpTransport(
	fetchImpl: typeof globalThis.fetch,
): HttpTransport {
	return createBoundedFetchTransport({ fetchImpl });
}
