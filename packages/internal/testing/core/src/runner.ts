import { isCollectedText, isInvocable } from "./collected.js";
import { TestHarnessError } from "./errors.js";

export const TEST_RUNNERS: readonly string[] = Object.freeze([
	"vitest",
	"node:test",
]);

export type TestRunnerId = "vitest" | "node:test";

export type RunnerHook = (fn: () => void | Promise<void>) => void;

export type RunnerTest = (name: string, fn: () => void | Promise<void>) => void;

export interface RunnerAdapter {
	readonly id: string;
	readonly beforeAll: RunnerHook;
	readonly afterAll: RunnerHook;
	readonly beforeEach: RunnerHook;
	readonly afterEach: RunnerHook;
	readonly test: RunnerTest;
}

export interface VitestRunnerModule {
	readonly beforeAll: RunnerHook;
	readonly afterAll: RunnerHook;
	readonly beforeEach: RunnerHook;
	readonly afterEach: RunnerHook;
	readonly it?: RunnerTest;
	readonly test?: RunnerTest;
}

export interface NodeTestRunnerModule {
	readonly before: RunnerHook;
	readonly after: RunnerHook;
	readonly beforeEach: RunnerHook;
	readonly afterEach: RunnerHook;
	readonly test: RunnerTest;
}

function requireFunction<T>(
	value: T,
	member: string,
	moduleName: string,
): asserts value is NonNullable<T> {
	if (!isInvocable(value)) {
		throw new TestHarnessError(
			"HARNESS_RUNNER_INVALID",
			`the supplied ${moduleName} module has no callable \`${member}\``,
			`import the runner module namespace (\`import * as m from "${moduleName}"\`) and pass it unchanged`,
		);
	}
}

export function createVitestRunnerAdapter(
	module: VitestRunnerModule,
): RunnerAdapter {
	requireFunction(module?.beforeAll, "beforeAll", "vitest");
	requireFunction(module?.afterAll, "afterAll", "vitest");
	requireFunction(module?.beforeEach, "beforeEach", "vitest");
	requireFunction(module?.afterEach, "afterEach", "vitest");
	const test = module.test ?? module.it;
	requireFunction(test, "test", "vitest");
	return Object.freeze({
		id: "vitest",
		beforeAll: module.beforeAll,
		afterAll: module.afterAll,
		beforeEach: module.beforeEach,
		afterEach: module.afterEach,
		test,
	});
}

export function createNodeTestRunnerAdapter(
	module: NodeTestRunnerModule,
): RunnerAdapter {
	requireFunction(module?.before, "before", "node:test");
	requireFunction(module?.after, "after", "node:test");
	requireFunction(module?.beforeEach, "beforeEach", "node:test");
	requireFunction(module?.afterEach, "afterEach", "node:test");
	requireFunction(module?.test, "test", "node:test");
	return Object.freeze({
		id: "node:test",
		beforeAll: module.before,
		afterAll: module.after,
		beforeEach: module.beforeEach,
		afterEach: module.afterEach,
		test: module.test,
	});
}

export function parseRunnerAdapter(
	candidate: Partial<RunnerAdapter> | null | undefined,
): RunnerAdapter {
	if (
		candidate === null ||
		candidate === undefined ||
		Object(candidate) !== candidate ||
		isInvocable(candidate)
	) {
		throw new TestHarnessError(
			"HARNESS_RUNNER_INVALID",
			"the `runner` option is not a RunnerAdapter",
			"build one with createVitestRunnerAdapter(...) or createNodeTestRunnerAdapter(...)",
		);
	}
	const { id, beforeAll, afterAll, beforeEach, afterEach, test } = candidate;
	requireFunction(beforeAll, "beforeAll", "runner adapter");
	requireFunction(afterAll, "afterAll", "runner adapter");
	requireFunction(beforeEach, "beforeEach", "runner adapter");
	requireFunction(afterEach, "afterEach", "runner adapter");
	requireFunction(test, "test", "runner adapter");
	if (!isCollectedText(id) || id.length === 0) {
		throw new TestHarnessError(
			"HARNESS_RUNNER_INVALID",
			"the `runner` option has no non-empty `id`",
			"build the adapter with createVitestRunnerAdapter(...) or createNodeTestRunnerAdapter(...) so it carries an id",
		);
	}
	return Object.freeze({
		...candidate,
		id,
		beforeAll,
		afterAll,
		beforeEach,
		afterEach,
		test,
	});
}

export type RunnerEnvironment = Readonly<Record<string, string | undefined>>;

export function detectRunner(
	env: RunnerEnvironment = process.env,
): TestRunnerId | null {
	if (
		env.VITEST !== undefined ||
		env.VITEST_WORKER_ID !== undefined ||
		env.VITEST_POOL_ID !== undefined
	) {
		return "vitest";
	}
	if (env.NODE_TEST_CONTEXT !== undefined) return "node:test";
	return null;
}

export function requireRunner(
	env: RunnerEnvironment = process.env,
): TestRunnerId {
	const detected = detectRunner(env);
	if (detected === null) {
		throw new TestHarnessError(
			"HARNESS_RUNNER_UNDETECTED",
			"no supported test runner was detected in the environment",
			'run the suite under Vitest or `node --test`, or pass an explicit adapter: createTestHarness({ runner: createVitestRunnerAdapter(await import("vitest")) })',
		);
	}
	return detected;
}
