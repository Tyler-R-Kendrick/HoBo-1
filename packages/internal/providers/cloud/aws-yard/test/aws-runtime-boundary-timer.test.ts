import { performance } from "node:perf_hooks";
import * as Credentials from "@alchemy.run/aws/Credentials";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { expect, it, vi } from "vitest";

const layer = Layer.mergeAll(
	Credentials.fromCredentials(
		{
			accessKeyId: Redacted.make("local"),
			secretAccessKey: Redacted.make("local"),
		},
		"us-east-1",
	),
	FetchHttpClient.layer,
);

it.each(["throws", "fires synchronously", "fires then throws"] as const)(
	"does not dispatch when timer setup %s",
	async (mode) => {
		vi.resetModules();
		const timer = vi.spyOn(globalThis, "setTimeout");
		timer.mockImplementationOnce((callback) => {
			if (mode === "throws") throw new Error("timer unavailable");
			callback();
			if (mode === "fires then throws") throw new Error("timer unavailable");
			return 0 as never;
		});
		try {
			const { createAwsRuntimeBoundary } = await import(
				"../src/aws-runtime-boundary.js"
			);
			const boundary = createAwsRuntimeBoundary({
				layer,
				authorize: () => true,
				denied: () => new Error("denied"),
				capacity: () => new Error("capacity"),
				unavailable: () => new Error("unknown"),
			});
			const dispatch = vi.fn(() => "done");
			await expect(
				boundary.run("write", "key", Effect.sync(dispatch)),
			).rejects.toThrow("unknown");
			expect(dispatch).not.toHaveBeenCalled();
			expect(
				(await boundary.run("write", "key", Effect.sync(dispatch))).value,
			).toBe("done");
		} finally {
			timer.mockRestore();
			vi.resetModules();
		}
	},
);

it("preserves a completed result when timer cancellation throws", async () => {
	vi.resetModules();
	const cancel = vi.spyOn(globalThis, "clearTimeout").mockImplementation(() => {
		throw new Error("cancel unavailable");
	});
	try {
		const { createAwsRuntimeBoundary } = await import(
			"../src/aws-runtime-boundary.js"
		);
		const boundary = createAwsRuntimeBoundary({
			layer,
			authorize: () => true,
			denied: () => new Error("denied"),
			capacity: () => new Error("capacity"),
			unavailable: () => new Error("unknown"),
		});
		expect(
			(await boundary.run("write", "key", Effect.succeed("done"))).value,
		).toBe("done");
	} finally {
		cancel.mockRestore();
		vi.resetModules();
	}
});

it("does not dispatch if the deadline expires while arming the timer", async () => {
	vi.resetModules();
	let now = 0;
	const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
	const timer = vi
		.spyOn(globalThis, "setTimeout")
		.mockImplementationOnce(() => {
			now = 10_000;
			return 0 as never;
		});
	try {
		const { createAwsRuntimeBoundary } = await import(
			"../src/aws-runtime-boundary.js"
		);
		const boundary = createAwsRuntimeBoundary({
			layer,
			authorize: () => true,
			denied: () => new Error("denied"),
			capacity: () => new Error("capacity"),
			unavailable: () => new Error("unknown"),
		});
		const dispatch = vi.fn(() => "done");
		await expect(
			boundary.run("write", "key", Effect.sync(dispatch)),
		).rejects.toThrow("unknown");
		expect(dispatch).not.toHaveBeenCalled();
	} finally {
		timer.mockRestore();
		clock.mockRestore();
		vi.resetModules();
	}
});

it("withholds a completed mutation if its deadline has passed", async () => {
	vi.resetModules();
	let now = 0;
	const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
	try {
		const { createAwsRuntimeBoundary } = await import(
			"../src/aws-runtime-boundary.js"
		);
		const boundary = createAwsRuntimeBoundary({
			layer,
			authorize: () => true,
			denied: () => new Error("denied"),
			capacity: () => new Error("capacity"),
			unavailable: () => new Error("unknown"),
		});
		const dispatch = vi.fn(() => {
			now = 10_000;
			return "done";
		});
		await expect(
			boundary.run("write", "key", Effect.sync(dispatch)),
		).rejects.toThrow("unknown");
		expect(dispatch).toHaveBeenCalledTimes(1);
	} finally {
		clock.mockRestore();
		vi.resetModules();
	}
});

it("retains capacity for timed-out work until the underlying call settles", async () => {
	vi.resetModules();
	const callbacks: (() => void)[] = [];
	const timer = vi
		.spyOn(globalThis, "setTimeout")
		.mockImplementation((callback) => {
			callbacks.push(callback);
			return 0 as never;
		});
	try {
		const { createAwsRuntimeBoundary, AWS_RUNTIME_MAX_IN_FLIGHT } =
			await import("../src/aws-runtime-boundary.js");
		const boundary = createAwsRuntimeBoundary({
			layer,
			authorize: () => true,
			denied: () => new Error("denied"),
			capacity: () => new Error("capacity"),
			unavailable: () => new Error("unknown"),
		});
		const releases: (() => void)[] = [];
		const calls = Array.from({ length: AWS_RUNTIME_MAX_IN_FLIGHT }, () =>
			boundary
				.run(
					"write",
					"key",
					Effect.promise(
						() => new Promise<void>((resolve) => releases.push(resolve)),
					),
				)
				.catch((error: Error) => error.message),
		);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(releases).toHaveLength(AWS_RUNTIME_MAX_IN_FLIGHT);
		callbacks[0]?.();
		expect(await calls[0]).toBe("unknown");
		await expect(
			boundary.run("write", "key", Effect.succeed("extra")),
		).rejects.toThrow("capacity");
		releases[0]?.();
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(
			(await boundary.run("write", "key", Effect.succeed("extra"))).value,
		).toBe("extra");
		for (const release of releases.slice(1)) release();
		await Promise.all(calls);
	} finally {
		timer.mockRestore();
		vi.resetModules();
	}
});
