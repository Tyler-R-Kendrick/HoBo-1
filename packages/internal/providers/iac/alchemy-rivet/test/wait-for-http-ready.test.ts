import { afterEach, expect, it, vi } from "vitest";
import { waitForHttpReady } from "./wait-for-http-ready.mjs";

afterEach(() => vi.restoreAllMocks());

it("accepts a local HTTP response after transient connection failures", async () => {
	const fetchMock = vi
		.spyOn(globalThis, "fetch")
		.mockRejectedValueOnce(new TypeError("connection refused"))
		.mockResolvedValueOnce(new Response("ready", { status: 404 }));
	await waitForHttpReady(
		"http://127.0.0.1:1234",
		{
			exitCode: null,
			signalCode: null,
		},
		1000,
	);
	expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("fails when the process exits or the readiness deadline expires", async () => {
	const fetchMock = vi
		.spyOn(globalThis, "fetch")
		.mockRejectedValue(new TypeError("connection refused"));
	await expect(
		waitForHttpReady(
			"http://127.0.0.1:1234",
			{ exitCode: 1, signalCode: null },
			100,
		),
	).rejects.toThrow("exited before becoming ready");
	expect(fetchMock).not.toHaveBeenCalled();
	await expect(
		waitForHttpReady(
			"http://127.0.0.1:1234",
			{ exitCode: null, signalCode: null },
			20,
		),
	).rejects.toThrow("before its deadline");
});

it("does not accept a response after the process has exited", async () => {
	let exited = false;
	const child = {
		get exitCode() {
			return exited ? 1 : null;
		},
		signalCode: null,
	};
	vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
		exited = true;
		return new Response("ready");
	});
	await expect(
		waitForHttpReady("http://127.0.0.1:1234", child, 100),
	).rejects.toThrow("exited before becoming ready");
});

it("rejects non-loopback addresses and unbounded timeouts", async () => {
	const child = { exitCode: null, signalCode: null };
	await expect(waitForHttpReady("http://example.com", child)).rejects.toThrow(
		"loopback",
	);
	await expect(
		waitForHttpReady("http://127.0.0.1:1234", child, 30_001),
	).rejects.toThrow("timeout");
});
