import { create, fromJsonString } from "@bufbuild/protobuf";
import {
	type RunnerOrder,
	RunnerOrderSchema,
	type RunnerOrderStep,
	RunnerOrderStepSchema,
	type RunnerRetryPolicy,
	RunnerRetryPolicySchema,
} from "../_generated/runner_route_pb.js";
import {
	DEFAULT_RUNNER_AUTO_SIZE,
	type RunnerAutoSize,
	type RunnerStepCatalog,
	type RunnerStepKey,
	runnerAutoSize,
	runnerStepKey,
} from "./providers.js";

const parsedRunnerOrder = Symbol.for("@hobo/ci-core/runnerOrderCatalog");

export type ParsedRunnerOrder = RunnerOrder & {
	readonly [parsedRunnerOrder]: RunnerStepCatalog;
};

export const MAX_RUNNER_ORDER_STEPS = 16;
export const DEFAULT_MINUTES_LIMIT_PERCENT = 80;
export const DEFAULT_SPEND_LIMIT_USD = 100;

export const RUNNER_RETRY_TARGETS = ["any", "same", "other"] as const;
export type RunnerRetryTarget = (typeof RUNNER_RETRY_TARGETS)[number];

export function runnerOrderCatalog(
	order: ParsedRunnerOrder,
): RunnerStepCatalog {
	return order[parsedRunnerOrder];
}

export function stepKey(
	catalog: RunnerStepCatalog,
	step: RunnerOrderStep,
): RunnerStepKey | undefined {
	return runnerStepKey(catalog, step.key);
}

function stepSlot(catalog: RunnerStepCatalog, step: RunnerOrderStep): string {
	return step.key === catalog.minutes?.key && step.minutesLimitPercent > 0
		? `${step.key}:limited`
		: step.key;
}

function stepProblem(
	catalog: RunnerStepCatalog,
	step: RunnerOrderStep,
): string | undefined {
	const key = runnerStepKey(catalog, step.key);
	if (!key) return `unknown runner step "${step.key}"`;
	if (step.minutesLimitPercent > 0) {
		if (key !== catalog.minutes?.key)
			return `a minutes limit belongs to the ${catalog.minutes?.key ?? "included-minutes"} step, not ${key}`;
		if (step.minutesLimitPercent > 100)
			return "a minutes limit is a percentage from 1 to 100";
	}
	if (step.spendLimitUsd > 0) {
		if (!catalog.hosted.has(key))
			return `a spend limit belongs to a hosted provider step, not ${key}`;
		if (step.spendLimitUsd > 100_000)
			return "a spend limit is at most 100000 US dollars";
	}
	return undefined;
}

function retryProblem(
	retry: RunnerRetryPolicy | undefined,
): string | undefined {
	if (!retry) return undefined;
	if (!RUNNER_RETRY_TARGETS.some((target) => target === retry.runner))
		return 'retry.runner is "any", "same" or "other"';
	if (retry.max !== 1 && retry.max !== 2) return "retry.max is 1 or 2";
	return undefined;
}

function orderProblem(
	catalog: RunnerStepCatalog,
	order: RunnerOrder,
): string | undefined {
	if (order.steps.length === 0) return "a runner order needs at least one step";
	if (order.steps.length > MAX_RUNNER_ORDER_STEPS)
		return `a runner order holds at most ${MAX_RUNNER_ORDER_STEPS} steps`;
	const seen = new Set<string>();
	for (const step of order.steps) {
		const problem = stepProblem(catalog, step);
		if (problem) return problem;
		const slot = stepSlot(catalog, step);
		if (seen.has(slot))
			return step.key === catalog.minutes?.key
				? `${step.key} may appear twice only as one limited and one unlimited step`
				: `the ${step.key} step appears more than once`;
		seen.add(slot);
	}
	if (order.autoSizeVcpus !== 0 && !runnerAutoSize(order.autoSizeVcpus))
		return "autoSizeVcpus is 2, 4, 8, 16 or 32";
	return retryProblem(order.retry);
}

function frozen(order: ParsedRunnerOrder): ParsedRunnerOrder {
	for (const step of order.steps) Object.freeze(step);
	Object.freeze(order.steps);
	if (order.retry) Object.freeze(order.retry);
	return Object.freeze(order);
}

function assertRunnerOrderValid(
	catalog: RunnerStepCatalog,
	order: RunnerOrder,
): asserts order is ParsedRunnerOrder {
	const problem = orderProblem(catalog, order);
	if (problem) throw new Error(`invalid runner order: ${problem}`);
}

export function defineRunnerOrder(
	catalog: RunnerStepCatalog,
	order: RunnerOrder,
): ParsedRunnerOrder {
	assertRunnerOrderValid(catalog, order);
	if (order[parsedRunnerOrder] === catalog) return order;
	if (Object.isFrozen(order))
		return defineRunnerOrder(catalog, create(RunnerOrderSchema, order));
	Object.defineProperty(order, parsedRunnerOrder, { value: catalog });
	return frozen(order);
}

export function parseRunnerOrder(
	catalog: RunnerStepCatalog,
	json: string,
): ParsedRunnerOrder {
	return defineRunnerOrder(catalog, fromJsonString(RunnerOrderSchema, json));
}

export function runnerOrderOrDefault(
	catalog: RunnerStepCatalog,
	json: string | undefined,
): ParsedRunnerOrder {
	if (json === undefined || json.trim().length === 0)
		return defineRunnerOrder(
			catalog,
			create(RunnerOrderSchema, {
				steps: [
					{ key: "fleet" },
					{ key: "machine" },
					...(catalog.minutes ? [{ key: catalog.minutes.key }] : []),
				],
			}),
		);
	return parseRunnerOrder(catalog, json);
}

export function skipsUnhealthy(order: ParsedRunnerOrder): boolean {
	return order.skipUnhealthy ?? true;
}

export function orderAutoSize(order: ParsedRunnerOrder): RunnerAutoSize {
	return runnerAutoSize(order.autoSizeVcpus) ?? DEFAULT_RUNNER_AUTO_SIZE;
}

export function orderRetryPolicy(order: ParsedRunnerOrder): RunnerRetryPolicy {
	return (
		order.retry ??
		create(RunnerRetryPolicySchema, { enabled: false, runner: "any", max: 1 })
	);
}

function reordered(
	order: ParsedRunnerOrder,
	steps: readonly RunnerOrderStep[],
): ParsedRunnerOrder {
	return defineRunnerOrder(
		runnerOrderCatalog(order),
		create(RunnerOrderSchema, {
			...order,
			steps: steps.map((step) => create(RunnerOrderStepSchema, step)),
		}),
	);
}

export function preferFirst(
	order: ParsedRunnerOrder,
	first: RunnerStepKey | undefined,
): ParsedRunnerOrder {
	if (!first || !order.steps.some((step) => step.key === first)) return order;
	return reordered(order, [
		...order.steps.filter((step) => step.key === first),
		...order.steps.filter((step) => step.key !== first),
	]);
}

export function retryOrder(
	order: ParsedRunnerOrder,
	failed: RunnerStepKey | undefined,
	target: RunnerRetryTarget,
): ParsedRunnerOrder {
	if (target === "same") return preferFirst(order, failed);
	if (
		target === "any" ||
		!failed ||
		!order.steps.some((step) => step.key === failed)
	)
		return order;
	return reordered(order, [
		...order.steps.filter((step) => step.key !== failed),
		...order.steps.filter((step) => step.key === failed),
	]);
}
