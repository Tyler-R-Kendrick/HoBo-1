import {
	EPHEMERAL_STATE_CONFORMANCE_CASES,
	runEphemeralStateConformance,
} from "@hobo/data-kv";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
	inProcessLane,
	type LibsqlLane,
	serverClockLane,
	workerLane,
} from "./fixtures/contexts.js";

const SERVER_CLOCK_TTL_MS = 10_000;

const lanes: readonly {
	readonly name: string;
	readonly open: () => LibsqlLane | Promise<LibsqlLane>;
	readonly timeoutMs?: number;
}[] = [
	{ name: "file:, four in-process clients", open: () => inProcessLane("file") },
	{ name: ":memory:, one client", open: () => inProcessLane("memory") },
	{
		name: "file:, one client here and three in worker threads",
		open: () => workerLane(),
		timeoutMs: 30_000,
	},
];

for (const { name, open, timeoutMs } of lanes) {
	describe(`ephemeral-state conformance — libSQL ${name}`, () => {
		let current: LibsqlLane;
		beforeAll(async () => {
			current = await open();
		}, 30_000);
		afterAll(async () => {
			await current.close();
		});

		for (const entry of EPHEMERAL_STATE_CONFORMANCE_CASES) {
			it(
				entry.id,
				async () => {
					await entry.run(current.context);
				},
				timeoutMs,
			);
		}
	});
}

describe.concurrent("ephemeral-state conformance — libSQL file:, the database's own clock with real sleeps", () => {
	for (const entry of EPHEMERAL_STATE_CONFORMANCE_CASES) {
		it(entry.id, async () => {
			const current = serverClockLane(SERVER_CLOCK_TTL_MS);
			try {
				await entry.run(current.context);
			} finally {
				await current.close();
			}
		}, 60_000);
	}

	it("keeps the TTL conformance window open across a delayed refresh", async () => {
		const current = serverClockLane(SERVER_CLOCK_TTL_MS);
		const entry = EPHEMERAL_STATE_CONFORMANCE_CASES.find(
			(candidate) => candidate.id === "ttl.cas-resets-ttl-and-expire-extends",
		);
		expect(entry).toBeDefined();
		const [state, ...otherClients] = current.context.clients;
		const delayedState: typeof state = {
			...state,
			compareAndSet: async (...args) => {
				const result = await state.compareAndSet(...args);
				await current.context.advanceTime(1_000);
				return result;
			},
		};
		try {
			await entry?.run({
				...current.context,
				clients: [delayedState, ...otherClients],
			});
		} finally {
			await current.close();
		}
	}, 60_000);
});

describe("the suite as a report", () => {
	it("passes every case outside a test runner on a file: database", async () => {
		const current = inProcessLane("file");
		try {
			const results = await runEphemeralStateConformance(current.context);
			expect(results.filter((result) => result.status !== "pass")).toEqual([]);
			expect(results).toHaveLength(EPHEMERAL_STATE_CONFORMANCE_CASES.length);
			expect(results).toHaveLength(24);
		} finally {
			await current.close();
		}
	});
});
