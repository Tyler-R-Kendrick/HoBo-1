import {
	areBoundedPricingInputs,
	compareDecimal,
	isBoundedPricingInput,
	type Money,
	parseDecimal,
	quoteTargetPricing,
	type TargetPricingAvailability,
	type TargetPricingInventory,
} from "@hobo/economics-pricing";
import {
	type IacRouteAuthority,
	type IacRouteController,
	type IacRouteOperation,
	type IacRoutePermit,
	runIacRoute,
} from "./iac-route.js";
import {
	hasOwnData,
	isRouteProxy,
	ownDataField,
	ownDataFields,
	uninspectable,
} from "./iac-untrusted.js";
import { compareCodeUnits } from "./order.js";

export interface IacPricingCandidate {
	readonly workloadRef: string;
	readonly inventory: TargetPricingInventory;
	readonly pricing: TargetPricingAvailability;
}

export interface IacPricingRankingRequest {
	readonly tenantId: string;
	readonly workloadRef: string;
	readonly action: string;
	readonly at: string;
	readonly horizon: string;
	readonly candidates: readonly IacPricingCandidate[];
}

export interface IacPricingRanking {
	readonly targetId: string;
	readonly rank: number;
	readonly incrementalBilled: Money;
	readonly source: "developer-supplied";
	readonly modelId: string;
	readonly revision: string;
	readonly modelHash: string;
	readonly inventoryHash: string;
	readonly quoteHash: string;
}

export interface IacPricingRankingResult {
	readonly tenantId: string;
	readonly coverage: "complete" | "partial";
	readonly budget: {
		readonly evaluation: "not-evaluated";
		readonly reservation: "not-created";
	};
	readonly code?: "ROUTING_INPUT_INVALID";
	readonly ranking: IacPricingRanking[];
	readonly rejected: { targetId: string; code: string; reason: string }[];
}

export interface IacRoutingAdmission {
	readonly requestId: string;
	readonly targetId: string;
	readonly status: string;
	readonly code: string;
	readonly message: string;
	readonly budget?: {
		readonly evaluation: string;
		readonly reservation: string;
	};
	readonly reservation?: { readonly reservationId: string };
	readonly inventoryHash?: string;
	readonly modelHash?: string;
	readonly quoteHash?: string;
}
type MutableIacRoutingAdmission = {
	-readonly [K in keyof IacRoutingAdmission]: IacRoutingAdmission[K];
};

export type IacRoutingExpectation = Readonly<{ kind: "priced" }> &
	Pick<
		IacPricingRanking,
		"targetId" | "inventoryHash" | "modelHash" | "quoteHash"
	>;

export interface IacRoutingAttempt {
	readonly targetId: string;
	readonly status: string;
	readonly code: string;
	readonly budget: {
		readonly evaluation: string;
		readonly reservation: string;
	};
}

export interface IacTargetExecutionResult {
	readonly status: "selected" | "denied" | "uncertain" | "replay";
	readonly coverage: "complete" | "partial";
	readonly budget: {
		readonly evaluation: string;
		readonly reservation: string;
	};
	readonly attempts: IacRoutingAttempt[];
	readonly code?: string;
	readonly targetId?: string;
	readonly outputs?: Record<string, string>;
	readonly admission?: IacRoutingAdmission;
	readonly reservationId?: string;
	readonly executionOutcome?: "completed" | "unknown";
}

export interface RankedIacExecutionInput {
	readonly authority: IacRouteAuthority;
	readonly tenantId: string;
	readonly requestId: string;
	readonly operation: IacRouteOperation;
	readonly ranking: IacPricingRankingResult;
	readonly candidates: readonly {
		readonly targetId: string;
		readonly run: (
			requestId: string,
			expected: IacRoutingExpectation,
			permit: IacRoutePermit,
		) => Promise<{
			outputs: Record<string, string>;
			admission: IacRoutingAdmission;
		}>;
	}[];
}

/* oxlint-disable anti-slop/no-runtime-typeof -- SAFETY: this boundary snapshots untrusted input before acquiring an execution claim. */
function snapshotRankedExecutionInput(
	input: RankedIacExecutionInput,
): RankedIacExecutionInput | undefined {
	try {
		const fields = ownDataFields(input, [
			"authority",
			"tenantId",
			"requestId",
			"operation",
			"ranking",
			"candidates",
		]);
		if (
			fields === undefined ||
			typeof fields.tenantId !== "string" ||
			typeof fields.requestId !== "string" ||
			!name(fields.tenantId) ||
			!name(fields.requestId) ||
			isRouteProxy(fields.candidates) ||
			!Array.isArray(fields.candidates) ||
			Object.getPrototypeOf(fields.candidates) !== Array.prototype
		)
			return undefined;
		const lengthField = Object.getOwnPropertyDescriptor(
			fields.candidates,
			"length",
		);
		const length =
			lengthField !== undefined && hasOwnData(lengthField, "value")
				? lengthField.value
				: undefined;
		if (
			typeof length !== "number" ||
			length > 256 ||
			Reflect.ownKeys(fields.candidates).length !== length + 1
		)
			return undefined;
		const candidates: RankedIacExecutionInput["candidates"][number][] = [];
		for (let index = 0; index < length; index++) {
			const descriptor = Object.getOwnPropertyDescriptor(
				fields.candidates,
				String(index),
			);
			if (!descriptor?.enumerable || !hasOwnData(descriptor, "value"))
				return undefined;
			const candidate = ownDataFields(descriptor.value, ["targetId", "run"]);
			if (
				candidate === undefined ||
				typeof candidate.targetId !== "string" ||
				!name(candidate.targetId) ||
				typeof candidate.run !== "function" ||
				isRouteProxy(candidate.run)
			)
				return undefined;
			candidates.push({
				targetId: candidate.targetId,
				// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: callable host-owned callbacks are captured once and invoked only after the route claim.
				run: candidate.run as RankedIacExecutionInput["candidates"][number]["run"],
			});
		}
		if (
			!areBoundedPricingInputs([fields.ranking, fields.operation]) ||
			!isBoundedPricingInput(fields.ranking) ||
			!isBoundedPricingInput(fields.operation)
		)
			return undefined;
		// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: the detached ranking is checked for its control fields below and fully validated after the route claim.
		const ranking = structuredClone(fields.ranking) as IacPricingRankingResult;
		if (
			ranking === null ||
			typeof ranking !== "object" ||
			Array.isArray(ranking) ||
			(ranking.coverage !== "complete" && ranking.coverage !== "partial") ||
			typeof ranking.tenantId !== "string" ||
			!Array.isArray(ranking.ranking) ||
			!Array.isArray(ranking.rejected)
		)
			return undefined;
		return {
			// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: the route layer validates the trusted authority before use.
			authority: fields.authority as IacRouteAuthority,
			tenantId: fields.tenantId,
			requestId: fields.requestId,
			// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: the route layer validates the detached operation before use.
			operation: structuredClone(fields.operation) as IacRouteOperation,
			ranking,
			candidates,
		};
	} catch {
		return undefined;
	}
}
/* oxlint-enable anti-slop/no-runtime-typeof */

export async function executeRankedIacTargets(
	input: RankedIacExecutionInput,
): Promise<IacTargetExecutionResult> {
	const unavailable = {
		evaluation: "unavailable",
		reservation: "unknown",
	} as const;
	const stable = snapshotRankedExecutionInput(input);
	if (stable === undefined) {
		return {
			status: "uncertain",
			code: "ROUTING_INPUT_UNINSPECTABLE",
			coverage: "partial",
			budget: unavailable,
			attempts: [],
		};
	}
	const result = await runIacRoute({
		authority: stable.authority,
		tenantId: stable.tenantId,
		requestId: stable.requestId,
		operation: stable.operation,
		run: async (route) => {
			const value = await executeClaimedIacTargets(stable, route);
			const outcome =
				value.targetId === undefined
					? { status: value.status }
					: { status: value.status, targetId: value.targetId };
			return { value, outcome };
		},
	});
	if (result.status === "executed") return result.value;
	const blocked: IacTargetExecutionResult = {
		status: result.status,
		code: result.code,
		coverage: stable.ranking.coverage,
		budget: unavailable,
		attempts: [],
	};
	return result.targetId === undefined
		? blocked
		: { ...blocked, targetId: result.targetId };
}

async function executeClaimedIacTargets(
	input: RankedIacExecutionInput,
	route: IacRouteController,
): Promise<IacTargetExecutionResult> {
	const attempts: IacRoutingAttempt[] = [];
	const notEvaluated = {
		evaluation: "not-evaluated",
		reservation: "not-created",
	} as const;
	const unknown = {
		evaluation: "unavailable",
		reservation: "unknown",
	} as const;
	const { ranking } = input;
	let coverage = ranking.coverage;
	if (
		!name(input.requestId) ||
		input.tenantId !== ranking.tenantId ||
		input.candidates.length > 256 ||
		ranking.ranking.length > 256
	)
		return {
			status: "denied",
			code: "ROUTING_INPUT_INVALID",
			coverage,
			budget: notEvaluated,
			attempts,
		};
	const targets = new Map(
		input.candidates.map((candidate) => [candidate.targetId, candidate]),
	);
	if (
		targets.size !== input.candidates.length ||
		targets.size !== ranking.ranking.length ||
		new Set(ranking.ranking.map((entry) => entry.targetId)).size !==
			ranking.ranking.length
	)
		return {
			status: "denied",
			code: "ROUTING_INPUT_INVALID",
			coverage,
			budget: notEvaluated,
			attempts,
		};
	let previous: ReturnType<typeof parseDecimal>;
	for (const [index, entry] of ranking.ranking.entries()) {
		const amount =
			entry.incrementalBilled.decimal.length <= 128
				? parseDecimal(entry.incrementalBilled.decimal)
				: undefined;
		if (
			!name(entry.targetId) ||
			![entry.inventoryHash, entry.modelHash, entry.quoteHash].every((digest) =>
				/^sha256:[a-f0-9]{64}$/u.test(digest),
			) ||
			!targets.has(entry.targetId) ||
			entry.rank !== index + 1 ||
			entry.incrementalBilled.currency !== "USD" ||
			amount === undefined ||
			amount.coefficient < 0n ||
			(previous !== undefined && compareDecimal(previous, amount) > 0)
		)
			return {
				status: "denied",
				code: "ROUTING_INPUT_INVALID",
				coverage,
				budget: notEvaluated,
				attempts,
			};
		previous = amount;
	}
	for (const entry of ranking.ranking) {
		const candidate = targets.get(entry.targetId);
		if (candidate === undefined)
			return {
				status: "uncertain",
				code: "ROUTING_INPUT_INVALID",
				coverage,
				budget: unknown,
				attempts,
			};
		const permit = await route.beginAttempt({
			targetId: entry.targetId,
			inventoryHash: entry.inventoryHash,
		});
		if ((await input.authority.verifyAttempt(permit)) !== true)
			throw new Error("route permit not active");
		let outputs: Record<string, string> | undefined;
		let rawAdmission: unknown;
		let reservationId: string | undefined;
		let executionOutcome: "completed" | "unknown" | undefined;
		let failureCode: string | undefined;
		let runReturned = false;
		let requiresReconciliation = true;
		try {
			const result = await candidate.run(
				input.requestId,
				{
					kind: "priced",
					targetId: entry.targetId,
					inventoryHash: entry.inventoryHash,
					modelHash: entry.modelHash,
					quoteHash: entry.quoteHash,
				},
				permit,
			);
			runReturned = true;
			rawAdmission = ownDataField(result, "admission");
			outputs = readOutputs(ownDataField(result, "outputs"));
		} catch (error) {
			/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-returns -- SAFETY: thrown provider values are untrusted inputs and must be inspected before use. */
			const marker = ownDataField(error, "requiresReconciliation");
			const outcome = ownDataField(error, "executionOutcome");
			const code = ownDataField(error, "code");
			rawAdmission = ownDataField(error, "admission");
			const reservation = ownDataField(error, "reservationId");
			requiresReconciliation = !(
				marker === false &&
				outcome === "not-started" &&
				code !== uninspectable &&
				rawAdmission !== uninspectable &&
				reservation === undefined
			);
			if (outcome === "completed" || outcome === "unknown")
				executionOutcome = outcome;
			if (typeof code === "string" && name(code)) failureCode = code;
			if (
				typeof reservation === "string" &&
				reservation.length > 0 &&
				reservation.length <= 204 &&
				reservation.trim() === reservation &&
				!/[\p{Cc}]/u.test(reservation)
			)
				reservationId = reservation;
			/* oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-unknown-returns */
		}
		const admission = readAdmission(rawAdmission);
		/* oxlint-disable anti-slop/no-runtime-typeof -- SAFETY: validate the parsed provider receipt before making any routing decision. */
		if (
			admission === undefined ||
			admission.requestId !== input.requestId ||
			admission.targetId !== entry.targetId ||
			admission.budget === undefined ||
			admission.budget === null ||
			typeof admission.budget.evaluation !== "string" ||
			!name(admission.budget.evaluation) ||
			typeof admission.budget.reservation !== "string" ||
			!name(admission.budget.reservation) ||
			typeof admission.status !== "string" ||
			!name(admission.status) ||
			typeof admission.code !== "string" ||
			(admission.status !== "admitted" && !name(admission.code))
		) {
			attempts.push({
				targetId: entry.targetId,
				status: "uncertain",
				code: "EXECUTION_OUTCOME_UNKNOWN",
				budget: unknown,
			});
			return withReservation(
				{
					status: "uncertain",
					code: "EXECUTION_OUTCOME_UNKNOWN",
					targetId: entry.targetId,
					coverage,
					budget: unknown,
					attempts,
				},
				reservationId,
			);
		}
		const budget = {
			evaluation: admission.budget.evaluation,
			reservation: admission.budget.reservation,
		};
		if (
			admission.status === "denied" &&
			(runReturned ||
				requiresReconciliation ||
				reservationId !== undefined ||
				admission.reservation !== undefined)
		) {
			attempts.push({
				targetId: entry.targetId,
				status: "uncertain",
				code: "INCONSISTENT_ADMISSION",
				budget: unknown,
			});
			return withReservation(
				{
					status: "uncertain",
					code: "INCONSISTENT_ADMISSION",
					targetId: entry.targetId,
					coverage,
					budget: unknown,
					attempts,
				},
				reservationId,
			);
		}
		attempts.push({
			targetId: entry.targetId,
			status: admission.status,
			code: admission.code,
			budget,
		});
		if (
			admission.status === "denied" &&
			(budget.evaluation === "denied" || budget.evaluation === "unavailable") &&
			budget.reservation === "not-created"
		) {
			await route.denyAttempt(permit);
			if (admission.code === "ROUTING_QUOTE_CHANGED") coverage = "partial";
			continue;
		}
		const heldAdmission =
			admission.status === "admitted" &&
			budget.evaluation === "allowed" &&
			budget.reservation === "held" &&
			typeof admission.reservation?.reservationId === "string" &&
			admission.reservation.reservationId === `iac:${input.requestId}` &&
			admission.inventoryHash === entry.inventoryHash &&
			admission.modelHash === entry.modelHash &&
			admission.quoteHash === entry.quoteHash;
		if (heldAdmission && outputs !== undefined)
			return {
				status: "selected",
				targetId: entry.targetId,
				outputs,
				admission,
				coverage,
				budget,
				attempts,
			};
		if (heldAdmission)
			return withExecutionOutcome(
				{
					status: "uncertain",
					code: failureCode ?? "EXECUTION_OUTCOME_UNKNOWN",
					targetId: entry.targetId,
					admission,
					coverage,
					budget,
					attempts,
					reservationId: admission.reservation?.reservationId,
				},
				executionOutcome,
			);
		if (
			admission.status === "replay" &&
			admission.code === "EXECUTION_ALREADY_CLAIMED" &&
			budget.evaluation === "allowed" &&
			budget.reservation === "held" &&
			admission.reservation?.reservationId === `iac:${input.requestId}`
		)
			return {
				status: "replay",
				code: admission.code,
				targetId: entry.targetId,
				admission,
				coverage,
				budget,
				attempts,
				reservationId: admission.reservation.reservationId,
			};
		return {
			status: "uncertain",
			code: admission.code || "EXECUTION_OUTCOME_UNKNOWN",
			targetId: entry.targetId,
			admission,
			coverage,
			budget:
				admission.status === "uncertain" &&
				(budget.reservation === "held" || budget.reservation === "uncertain")
					? { evaluation: "unavailable", reservation: budget.reservation }
					: unknown,
			attempts,
		};
		/* oxlint-enable anti-slop/no-runtime-typeof */
	}
	return {
		status: "denied",
		code: "NO_ADMISSIBLE_TARGET",
		coverage,
		budget: attempts.at(-1)?.budget ?? notEvaluated,
		attempts,
	};
}

function withReservation(
	result: IacTargetExecutionResult,
	reservationId: string | undefined,
): IacTargetExecutionResult {
	return reservationId === undefined ? result : { ...result, reservationId };
}

function withExecutionOutcome(
	result: IacTargetExecutionResult,
	executionOutcome: "completed" | "unknown" | undefined,
): IacTargetExecutionResult {
	return executionOutcome === undefined
		? result
		: { ...result, executionOutcome };
}

/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type -- SAFETY: these parsers accept untrusted provider results and check each field before returning a bounded domain value. */
function readAdmission(value: unknown): IacRoutingAdmission | undefined {
	try {
		const row = ownDataFields(value, [
			"requestId",
			"targetId",
			"status",
			"code",
			"message",
			"budget",
			"reservation",
			"inventoryHash",
			"modelHash",
			"quoteHash",
		]);
		if (row === undefined) return undefined;
		const {
			requestId,
			targetId,
			status,
			code,
			message,
			budget,
			reservation,
			inventoryHash,
			modelHash,
			quoteHash,
		} = row;
		if (
			typeof requestId !== "string" ||
			typeof targetId !== "string" ||
			typeof status !== "string" ||
			typeof code !== "string" ||
			typeof message !== "string" ||
			message.length > 4096 ||
			typeof budget !== "object" ||
			budget === null
		)
			return undefined;
		const amounts = ownDataFields(budget, ["evaluation", "reservation"]);
		if (amounts === undefined) return undefined;
		const evaluation = amounts.evaluation;
		const reservationState = amounts.reservation;
		if (typeof evaluation !== "string" || typeof reservationState !== "string")
			return undefined;
		let reserved: { reservationId: string } | undefined;
		if (reservation !== undefined) {
			const id = ownDataField(reservation, "reservationId");
			if (typeof id !== "string") return undefined;
			reserved = { reservationId: id };
		}
		if (
			(inventoryHash !== undefined && typeof inventoryHash !== "string") ||
			(modelHash !== undefined && typeof modelHash !== "string") ||
			(quoteHash !== undefined && typeof quoteHash !== "string")
		)
			return undefined;
		const parsed: MutableIacRoutingAdmission = {
			requestId,
			targetId,
			status,
			code,
			message,
			budget: { evaluation, reservation: reservationState },
		};
		if (reserved !== undefined) parsed.reservation = reserved;
		if (typeof inventoryHash === "string") parsed.inventoryHash = inventoryHash;
		if (typeof modelHash === "string") parsed.modelHash = modelHash;
		if (typeof quoteHash === "string") parsed.quoteHash = quoteHash;
		return parsed;
	} catch {
		return undefined;
	}
}

function readOutputs(value: unknown): Record<string, string> | undefined {
	try {
		if (
			typeof value !== "object" ||
			value === null ||
			isRouteProxy(value) ||
			Array.isArray(value)
		)
			return undefined;
		const prototype = Object.getPrototypeOf(value);
		if (prototype !== Object.prototype && prototype !== null) return undefined;
		if (Object.getOwnPropertySymbols(value).length > 0) return undefined;
		const descriptors = Object.getOwnPropertyDescriptors(value);
		const keys = Object.keys(descriptors);
		if (keys.length > 256) return undefined;
		const entries: [string, string][] = [];
		let size = 0;
		for (const key of keys) {
			const descriptor = descriptors[key];
			if (
				!name(key) ||
				descriptor === undefined ||
				!descriptor.enumerable ||
				!hasOwnData(descriptor, "value") ||
				typeof descriptor.value !== "string" ||
				descriptor.value.length > 65_536
			)
				return undefined;
			size += key.length + descriptor.value.length;
			if (size > 1_048_576) return undefined;
			entries.push([key, descriptor.value]);
		}
		return Object.fromEntries(entries);
	} catch {
		return undefined;
	}
}
/* oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type */

function name(value: string): boolean {
	return (
		value.length > 0 &&
		value.length <= 200 &&
		value.trim() === value &&
		!/[\p{Cc}]/u.test(value)
	);
}

/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type -- SAFETY: this boundary inspects untrusted values without invoking their accessors or proxy traps. */
function rankingFields(
	value: unknown,
	keys: readonly string[],
): Record<string, unknown> | undefined {
	if (
		typeof value !== "object" ||
		value === null ||
		isRouteProxy(value) ||
		Array.isArray(value)
	)
		return undefined;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return undefined;
	const ownKeys = Reflect.ownKeys(value);
	if (ownKeys.length !== keys.length) return undefined;
	const result: Record<string, unknown> = Object.create(null);
	for (const key of keys) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (!descriptor?.enumerable || !hasOwnData(descriptor, "value"))
			return undefined;
		result[key] = descriptor.value;
	}
	return result;
}

function snapshotRankingRequest(
	input: IacPricingRankingRequest,
): IacPricingRankingRequest | undefined {
	try {
		const fields = rankingFields(input, [
			"tenantId",
			"workloadRef",
			"action",
			"at",
			"horizon",
			"candidates",
		]);
		if (
			fields === undefined ||
			typeof fields.tenantId !== "string" ||
			typeof fields.workloadRef !== "string" ||
			typeof fields.action !== "string" ||
			typeof fields.at !== "string" ||
			typeof fields.horizon !== "string" ||
			isRouteProxy(fields.candidates) ||
			!Array.isArray(fields.candidates) ||
			Object.getPrototypeOf(fields.candidates) !== Array.prototype
		)
			return undefined;
		if (
			![fields.tenantId, fields.workloadRef, fields.action].every(name) ||
			fields.at.length > 200 ||
			fields.horizon.length > 200 ||
			!Number.isFinite(Date.parse(fields.at)) ||
			!Number.isFinite(Date.parse(fields.horizon)) ||
			Date.parse(fields.horizon) <= Date.parse(fields.at)
		)
			return undefined;
		const lengthField = Object.getOwnPropertyDescriptor(
			fields.candidates,
			"length",
		);
		const length =
			lengthField !== undefined && hasOwnData(lengthField, "value")
				? lengthField.value
				: undefined;
		if (
			typeof length !== "number" ||
			length === 0 ||
			length > 256 ||
			Reflect.ownKeys(fields.candidates).length !== length + 1
		)
			return undefined;
		const pending: {
			workloadRef: string;
			inventory: unknown;
			pricing: unknown;
		}[] = [];
		const allInputs: unknown[] = [];
		const targetIds = new Set<string>();
		for (let index = 0; index < length; index++) {
			const descriptor = Object.getOwnPropertyDescriptor(
				fields.candidates,
				String(index),
			);
			if (!descriptor?.enumerable || !hasOwnData(descriptor, "value"))
				return undefined;
			const candidate = rankingFields(descriptor.value, [
				"workloadRef",
				"inventory",
				"pricing",
			]);
			if (
				candidate === undefined ||
				typeof candidate.workloadRef !== "string" ||
				candidate.workloadRef.length > 200 ||
				typeof candidate.inventory !== "object" ||
				candidate.inventory === null ||
				isRouteProxy(candidate.inventory) ||
				Array.isArray(candidate.inventory)
			)
				return undefined;
			const target = Object.getOwnPropertyDescriptor(
				candidate.inventory,
				"targetId",
			);
			if (
				!target?.enumerable ||
				!hasOwnData(target, "value") ||
				typeof target.value !== "string" ||
				target.value.length > 200 ||
				targetIds.has(target.value)
			)
				return undefined;
			targetIds.add(target.value);
			pending.push({
				workloadRef: candidate.workloadRef,
				inventory: candidate.inventory,
				pricing: candidate.pricing,
			});
			allInputs.push(candidate.inventory, candidate.pricing);
		}
		if (!areBoundedPricingInputs(allInputs)) return undefined;
		for (const candidate of pending) {
			if (
				!isBoundedPricingInput(candidate.inventory) ||
				!isBoundedPricingInput(candidate.pricing)
			)
				return undefined;
		}
		const candidates: IacPricingCandidate[] = [];
		for (const candidate of pending) {
			// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: only the checked fields below are read before the full inventory schema is validated by pricing.
			const inventory = structuredClone(
				candidate.inventory,
			) as TargetPricingInventory;
			// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: the checked discriminant gates access; pricing validates the complete detached model before rating.
			const pricing = structuredClone(
				candidate.pricing,
			) as TargetPricingAvailability;
			if (
				inventory === null ||
				typeof inventory !== "object" ||
				Array.isArray(inventory) ||
				typeof inventory.targetId !== "string" ||
				typeof inventory.tenantId !== "string" ||
				pricing === null ||
				typeof pricing !== "object" ||
				Array.isArray(pricing) ||
				pricing.state === null ||
				typeof pricing.state !== "object" ||
				(pricing.state.case !== "model" &&
					pricing.state.case !== "unavailable") ||
				pricing.state.value === null ||
				typeof pricing.state.value !== "object"
			)
				return undefined;
			candidates.push({
				workloadRef: candidate.workloadRef,
				inventory,
				pricing,
			});
		}
		return {
			tenantId: fields.tenantId,
			workloadRef: fields.workloadRef,
			action: fields.action,
			at: fields.at,
			horizon: fields.horizon,
			candidates,
		};
	} catch {
		return undefined;
	}
}
/* oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type */

function invalidRanking(tenantId: string): IacPricingRankingResult {
	return {
		tenantId,
		coverage: "partial",
		budget: { evaluation: "not-evaluated", reservation: "not-created" },
		code: "ROUTING_INPUT_INVALID",
		ranking: [],
		rejected: [],
	};
}

export function rankIacTargets(
	input: IacPricingRankingRequest,
): IacPricingRankingResult {
	const request = snapshotRankingRequest(input);
	if (request === undefined) return invalidRanking("");
	try {
		return rankSnapshot(request);
	} catch {
		return invalidRanking(request.tenantId);
	}
}

function rankSnapshot(
	request: IacPricingRankingRequest,
): IacPricingRankingResult {
	const budget = {
		evaluation: "not-evaluated",
		reservation: "not-created",
	} as const;
	if (
		![request.tenantId, request.workloadRef, request.action].every(name) ||
		request.at.length > 200 ||
		request.horizon.length > 200 ||
		!Number.isFinite(Date.parse(request.at)) ||
		!Number.isFinite(Date.parse(request.horizon)) ||
		Date.parse(request.horizon) <= Date.parse(request.at) ||
		request.candidates.length === 0 ||
		request.candidates.length > 256 ||
		request.candidates.some((entry) => entry.inventory.targetId.length > 200) ||
		new Set(request.candidates.map((entry) => entry.inventory.targetId))
			.size !== request.candidates.length
	)
		return invalidRanking(request.tenantId);
	const ranking: IacPricingRanking[] = [];
	const rejected: IacPricingRankingResult["rejected"] = [];
	for (const candidate of request.candidates) {
		const targetId = candidate.inventory.targetId;
		if (
			candidate.inventory.tenantId !== request.tenantId ||
			candidate.workloadRef !== request.workloadRef
		) {
			rejected.push({
				targetId,
				code: "PRICING_NOT_COMPARABLE",
				reason: "candidate tenant or workload differs",
			});
			continue;
		}
		if (candidate.pricing.state.case === "model") {
			const scenario = candidate.pricing.state.value.scenario;
			if (
				scenario === undefined ||
				scenario === null ||
				scenario.at !== request.at ||
				scenario.horizon !== request.horizon ||
				scenario.action !== request.action
			) {
				rejected.push({
					targetId,
					code: "PRICING_NOT_COMPARABLE",
					reason: "candidate action or quote interval differs",
				});
				continue;
			}
		}
		const result = quoteTargetPricing(candidate.inventory, candidate.pricing);
		if (result.ok === false) {
			rejected.push({ targetId, code: result.code, reason: result.reason });
			continue;
		}
		const amount = result.quote.incremental?.billed;
		const decimal =
			amount === undefined ? undefined : parseDecimal(amount.decimal);
		if (
			amount === undefined ||
			amount.currency !== "USD" ||
			decimal === undefined ||
			decimal.coefficient < 0n
		) {
			rejected.push({
				targetId,
				code: "PRICING_NOT_COMPARABLE",
				reason: "candidate requires a nonnegative USD quote",
			});
			continue;
		}
		ranking.push({
			targetId,
			rank: 0,
			incrementalBilled: amount,
			source: result.source,
			modelId: result.modelId,
			revision: result.revision,
			modelHash: result.modelHash,
			inventoryHash: result.inventoryHash,
			quoteHash: result.quote.quoteHash,
		});
	}
	ranking.sort((left, right) => {
		const a = parseDecimal(left.incrementalBilled.decimal);
		const b = parseDecimal(right.incrementalBilled.decimal);
		if (a === undefined || b === undefined)
			throw new TypeError("invalid priced amount");
		return (
			compareDecimal(a, b) || compareCodeUnits(left.targetId, right.targetId)
		);
	});
	const ranked = ranking.map((entry, index) => ({ ...entry, rank: index + 1 }));
	rejected.sort((left, right) =>
		compareCodeUnits(left.targetId, right.targetId),
	);
	return {
		tenantId: request.tenantId,
		coverage: rejected.length === 0 ? "complete" : "partial",
		budget,
		ranking: ranked,
		rejected,
	};
}
