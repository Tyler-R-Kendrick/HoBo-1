import assert from "node:assert/strict";
import { mock } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { OwnerDeviceFailureCode } from "../../../../apps/cli/src/owner-device-failure.js";

mock.timers.enable({ apis: ["setTimeout"] });
try {
	const { readOwnerSession, OWNER_READ_ATTEMPTS, OwnerDeviceFailure } =
		await import("../../../../apps/cli/src/owner-device-failure.js");
	const transient = [
		"EAGAIN",
		"EBUSY",
		"EINTR",
		"EMFILE",
		"ENFILE",
		"SQLITE_BUSY",
		"ECONNRESET",
		"ETIMEDOUT",
	];
	const traces: Promise<void>[] = [];
	function exercise(
		prefix: readonly string[],
		end: (cancel: AbortController) => unknown,
		expected: OwnerDeviceFailureCode | "restored" | "absent",
	) {
		const controller = new AbortController();
		let calls = 0;
		const outcome = readOwnerSession(() => {
			const code = prefix[calls++];
			if (code) throw Object.assign(Error("synthetic"), { code });
			return end(controller);
		}, controller.signal).then(
			(value) => (value === undefined ? "absent" : value),
			(error) => {
				assert(error instanceof OwnerDeviceFailure);
				assert(!error.message.includes("synthetic"));
				return error.code;
			},
		);
		traces.push(
			outcome.then((result) => {
				assert.equal(result, expected);
				assert.equal(calls, Math.min(prefix.length + 1, OWNER_READ_ATTEMPTS));
			}),
		);
	}
	function explore(prefix: string[]) {
		const ready = () => "restored";
		if (prefix.length === OWNER_READ_ATTEMPTS) {
			exercise(prefix, ready, "HOBO_OWNER_STORAGE_BUSY");
			return;
		}
		exercise(prefix, ready, "restored");
		exercise(prefix, () => undefined, "absent");
		exercise(
			prefix,
			() =>
				Promise.reject(Object.assign(Error("synthetic"), { code: "EACCES" })),
			"HOBO_OWNER_PERSISTENCE_UNAVAILABLE",
		);
		exercise(
			prefix,
			() => Promise.reject({ code: "HOBO_OWNER_SELECTION_INVALID" }),
			"HOBO_OWNER_PERSISTENCE_UNAVAILABLE",
		);
		exercise(
			prefix,
			() =>
				Promise.reject(
					Object.assign(Error("synthetic"), {
						code: "HOBO_OWNER_SELECTION_INVALID",
					}),
				),
			"HOBO_OWNER_SELECTION_INVALID",
		);
		exercise(
			prefix,
			() =>
				Promise.reject(new OwnerDeviceFailure("HOBO_OWNER_PROVIDER_REJECTED")),
			"HOBO_OWNER_PROVIDER_REJECTED",
		);
		exercise(
			prefix,
			() =>
				Promise.reject(new OwnerDeviceFailure("HOBO_OWNER_SESSION_EXPIRED")),
			"HOBO_OWNER_SESSION_EXPIRED",
		);
		exercise(
			prefix,
			(controller) => {
				controller.abort();
				return "restored";
			},
			"HOBO_OWNER_CANCELLED",
		);
		for (const failure of transient) explore([...prefix, failure]);
	}
	explore([]);
	const cancelled = new AbortController();
	let attempts = 0;
	const aborting = readOwnerSession(() => {
		attempts++;
		throw Object.assign(Error("synthetic"), { code: "EBUSY" });
	}, cancelled.signal);
	cancelled.abort();
	await assert.rejects(aborting, { code: "HOBO_OWNER_CANCELLED" });
	await assert.rejects(
		readOwnerSession(() => ++attempts, cancelled.signal),
		{ code: "HOBO_OWNER_CANCELLED" },
	);
	assert.equal(attempts, 1);
	const done = Promise.all(traces);
	for (let i = 0; i < OWNER_READ_ATTEMPTS; i++) {
		await flush();
		mock.timers.tick(1000);
	}
	await done;
	console.log(
		"Verified",
		traces.length,
		"read traces and cancellation before reading and during backoff",
	);
} finally {
	mock.timers.reset();
}
