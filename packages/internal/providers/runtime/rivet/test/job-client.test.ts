import { expect, it, vi } from "vitest";
import { createRivetJobActor } from "../src/job-actor.js";
import { createRivetJobClient } from "../src/job-client.js";

const attemptId = "attempt_1234567890123456";
const binding = createRivetJobActor({
	actorName: "jobs",
	semanticDigest: `sha256:${"a".repeat(64)}`,
	maxAttempts: 4,
	maxInFlight: 2,
	authorize: () => true,
	verifyRun: () => true,
	run: () => {},
});
it("copies job payloads and returns a validated native receipt", async () => {
	const submit = vi.fn(
		async (input: { attemptId: string; payload: Uint8Array }) => ({
			status: "accepted" as const,
			attemptId: input.attemptId,
			receipt: "receipt-1",
		}),
	);
	const port = createRivetJobClient({
		binding,
		transport: { submit },
		maxInFlight: 1,
		timeoutMs: 100,
		verify: () => true,
	});
	const payload = new Uint8Array([1]);
	const pending = port.submit({ attemptId, payload });
	payload[0] = 2;
	expect(await pending).toEqual({
		status: "accepted",
		attemptId,
		receipt: "receipt-1",
	});
	expect(submit.mock.calls[0]?.[0].payload[0]).toBe(1);
});
it("treats a lost response or changed payload as uncertain", async () => {
	const lost = createRivetJobClient({
		binding,
		transport: {
			async submit() {
				throw new Error("response lost");
			},
		},
		maxInFlight: 1,
		timeoutMs: 100,
		verify: () => true,
	});
	expect(
		await lost.submit({ attemptId, payload: new Uint8Array([1]) }),
	).toEqual({ status: "unknown", attemptId });
	const changed = createRivetJobClient({
		binding,
		transport: {
			async submit(input) {
				input.payload[0] = 3;
				return { status: "accepted", attemptId, receipt: "receipt-1" };
			},
		},
		maxInFlight: 1,
		timeoutMs: 100,
		verify: () => true,
	});
	expect(
		await changed.submit({ attemptId, payload: new Uint8Array([1]) }),
	).toEqual({ status: "unknown", attemptId });
});
it("keeps capacity occupied until a timed-out dispatch settles", async () => {
	vi.useFakeTimers();
	try {
		let release = () => {};
		const port = createRivetJobClient({
			binding,
			transport: {
				async submit() {
					await new Promise<void>((resolve) => {
						release = resolve;
					});
					return { status: "unknown", attemptId };
				},
			},
			maxInFlight: 1,
			timeoutMs: 10,
			verify: () => true,
		});
		const pending = port.submit({ attemptId, payload: new Uint8Array([1]) });
		await Promise.resolve();
		await vi.advanceTimersByTimeAsync(10);
		expect(await pending).toEqual({ status: "unknown", attemptId });
		expect(
			await port.submit({ attemptId, payload: new Uint8Array([1]) }),
		).toEqual({ status: "rejected", code: "capacity" });
		release();
	} finally {
		vi.useRealTimers();
	}
});

it("denies asynchronous verification before dispatch", async () => {
	const submit = vi.fn(async () => ({ status: "unknown" as const, attemptId }));
	const port = createRivetJobClient({
		binding,
		transport: { submit },
		maxInFlight: 1,
		timeoutMs: 100,
		verify: vi.fn().mockRejectedValue(new Error("unavailable")),
	});
	expect(await port.submit({ attemptId, payload: new Uint8Array() })).toEqual({
		status: "rejected",
		code: "unauthorized",
	});
	expect(submit).not.toHaveBeenCalled();
});

it("does not submit a job when the deadline cannot be armed", async () => {
	const timer = vi
		.spyOn(globalThis, "setTimeout")
		.mockImplementationOnce(() => {
			throw new Error("timer unavailable");
		});
	try {
		const submit = vi.fn(async () => ({
			status: "unknown" as const,
			attemptId,
		}));
		const client = createRivetJobClient({
			binding,
			transport: { submit },
			maxInFlight: 1,
			timeoutMs: 100,
			verify: () => true,
		});
		expect(
			await client.submit({ attemptId, payload: new Uint8Array([1]) }),
		).toEqual({ status: "unknown", attemptId });
		expect(submit).not.toHaveBeenCalled();
	} finally {
		timer.mockRestore();
	}
});

it("preserves an accepted job receipt when timer cancellation fails", async () => {
	const cancel = vi.spyOn(globalThis, "clearTimeout").mockImplementation(() => {
		throw new Error("cancel unavailable");
	});
	try {
		const client = createRivetJobClient({
			binding,
			transport: {
				submit: async () => ({
					status: "accepted",
					attemptId,
					receipt: "receipt-1",
				}),
			},
			maxInFlight: 1,
			timeoutMs: 100,
			verify: () => true,
		});
		expect(
			await client.submit({ attemptId, payload: new Uint8Array([1]) }),
		).toEqual({ status: "accepted", attemptId, receipt: "receipt-1" });
	} finally {
		cancel.mockRestore();
	}
});

it.each(["fires", "fires then throws"] as const)(
	"does not dispatch a job when its deadline %s while being armed",
	async (mode) => {
		const timer = vi
			.spyOn(globalThis, "setTimeout")
			.mockImplementationOnce((callback) => {
				callback();
				if (mode === "fires then throws") throw new Error("timer unavailable");
				return 0 as never;
			});
		try {
			const submit = vi.fn(async () => ({
				status: "unknown" as const,
				attemptId,
			}));
			const client = createRivetJobClient({
				binding,
				transport: { submit },
				maxInFlight: 1,
				timeoutMs: 100,
				verify: () => true,
			});
			expect(
				await client.submit({ attemptId, payload: new Uint8Array([1]) }),
			).toEqual({ status: "unknown", attemptId });
			expect(submit).not.toHaveBeenCalled();
		} finally {
			timer.mockRestore();
		}
	},
);
