export interface TestRunner {
	describe(name: string, fn: () => void | Promise<void>): void;
	describe(
		name: string,
		options: { concurrency?: boolean },
		fn: () => void | Promise<void>,
	): void;
	it(name: string, fn: () => void | Promise<void>): void;
	it(
		name: string,
		options: { timeout: number },
		fn: () => void | Promise<void>,
	): void;
	afterAll(fn: () => void | Promise<void>): void;
}

export async function testRunner(): Promise<TestRunner> {
	if (process.env.VITEST) {
		const vitest = await import("vitest");
		const describe: TestRunner["describe"] = (
			name: string,
			optionsOrFn: { concurrency?: boolean } | (() => void | Promise<void>),
			maybeFn?: () => void | Promise<void>,
		) => {
			if (optionsOrFn instanceof Function) {
				vitest.describe(name, optionsOrFn);
				return;
			}
			if (optionsOrFn.concurrency && maybeFn) {
				vitest.describe.concurrent(name, maybeFn);
				return;
			}
			if (maybeFn) vitest.describe(name, maybeFn);
		};
		return { describe, it: vitest.it, afterAll: vitest.afterAll };
	}
	const { after, describe, it } = await import("node:test");
	return { describe, it, afterAll: after };
}
