import { describe, expect, it } from "vitest";
import { parseBuildRequestFromInvocation } from "../src/build/parse.js";

describe("parseBuildRequestFromInvocation", () => {
	const context = { cwd: "/cwd" } as never;

	it("prefers the project directory over the working directory", () => {
		const request = parseBuildRequestFromInvocation(
			{ cwd: "/cwd", projectDir: "/project" } as never,
			{ json: false } as never,
			{},
		);
		expect(request.projectRoot).toBe("/project");
	});

	it("falls back to the working directory", () => {
		expect(
			parseBuildRequestFromInvocation(context, { json: false } as never, {})
				.projectRoot,
		).toBe("/cwd");
	});

	it("prefers --runtime over --target", () => {
		expect(
			parseBuildRequestFromInvocation(
				context,
				{ json: false, runtime: "wasm", target: "container" } as never,
				{},
			).targetRuntime,
		).toBe("wasm");
	});

	it("falls back to --target", () => {
		expect(
			parseBuildRequestFromInvocation(
				context,
				{ json: false, target: "container" } as never,
				{},
			).targetRuntime,
		).toBe("container");
	});

	it("falls back to the environment", () => {
		expect(
			parseBuildRequestFromInvocation(context, { json: false } as never, {
				HOBO_RUNTIME: "container",
			}).targetRuntime,
		).toBe("container");
	});

	it("prefers a flag over the environment", () => {
		expect(
			parseBuildRequestFromInvocation(
				context,
				{ json: false, runtime: "wasm" } as never,
				{ HOBO_RUNTIME: "container" },
			).targetRuntime,
		).toBe("wasm");
	});

	it("defaults to auto with nothing set", () => {
		expect(
			parseBuildRequestFromInvocation(context, { json: false } as never, {})
				.targetRuntime,
		).toBe("auto");
	});

	it("honours SOURCE_DATE_EPOCH, which is what makes a build reproducible", () => {
		expect(
			parseBuildRequestFromInvocation(context, { json: false } as never, {
				SOURCE_DATE_EPOCH: "2020-01-01T00:00:00.000Z",
			}).sourceDateEpoch,
		).toBe("2020-01-01T00:00:00.000Z");
	});

	it("refuses an unrepresentable SOURCE_DATE_EPOCH before building", () => {
		for (const SOURCE_DATE_EPOCH of [
			"-1",
			"1969-12-31T23:59:59Z",
			"2026-01-01T00:00:00",
			"2026-02-30T00:00:00Z",
			"8640000000001",
			String(Number.MAX_SAFE_INTEGER),
		]) {
			expect(
				() =>
					parseBuildRequestFromInvocation(context, { json: false } as never, {
						SOURCE_DATE_EPOCH,
					}),
				SOURCE_DATE_EPOCH,
			).toThrow(expect.objectContaining({ code: "HOBO_BUILD_USAGE" }) as never);
		}
	});

	it("carries the json flag through", () => {
		expect(
			parseBuildRequestFromInvocation(context, { json: true } as never, {})
				.json,
		).toBe(true);
	});
});
