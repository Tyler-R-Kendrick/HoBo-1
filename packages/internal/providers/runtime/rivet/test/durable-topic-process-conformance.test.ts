import {
	type DurableMessagingOutcome,
	durableMessagingOperation,
} from "@hobo/core";
import {
	DURABLE_MESSAGING_CONFORMANCE_CASES,
	runDurableMessagingConformance,
} from "@hobo/testing-conformance";
import { beforeAll, expect, it } from "vitest";
import { createRivetDurableTopicClient } from "../src/durable-topic-client.js";
import {
	createRivetMessagingConformanceHarness,
	runRivetMessagingConformance,
} from "./fixtures/durable-topic-conformance.js";
import {
	createProcessBusConformanceHost,
	prepareProcessWorker,
} from "./fixtures/durable-topic-process-conformance.js";

beforeAll(prepareProcessWorker);

it("retains dead-letter capacity reservations across real actor process replacement", {
	timeout: 120_000,
}, async () => {
	const restartedPids: number[] = [];
	const host = await createProcessBusConformanceHost({
		afterRestartReady: async (pid) => {
			restartedPids.push(pid);
		},
	});
	let serial = 0;
	const next = () =>
		durableMessagingOperation(10_000, String(++serial).padStart(16, "0"));
	const committed = async <T>(
		operation: Promise<DurableMessagingOutcome<T>>,
	): Promise<T> => {
		const result = await operation;
		if (result.status !== "committed")
			throw new Error(`unexpected result: ${result.status}`);
		return result.value;
	};
	try {
		const first = createRivetDurableTopicClient(await host.open("tenant-a"));
		for (const topic of ["orders", "dlq", "spare"])
			await committed(first.ensureTopic({ operation: next(), topic }));
		for (const [topic, consumerGroup, deadLetterTopic] of [
			["orders", "group", "dlq"],
			["dlq", "reader", "spare"],
		] as const)
			await committed(
				first.ensureSubscription({
					operation: next(),
					subscription: {
						topic,
						consumerGroup,
						deadLetterTopic,
						maxDeliveryAttempts: 1,
						startAt: "earliest",
					},
				}),
			);
		const publish = (topic: string, id: string) =>
			first.publish({
				operation: next(),
				topic,
				message: {
					id,
					subject: "created",
					payload: new Uint8Array([1]),
					attributes: [],
				},
			});
		await committed(publish("spare", "spare"));
		for (let index = 0; index < 31; index++)
			await committed(publish("orders", `m${index}`));
		const overflow = {
			operation: next(),
			topic: "orders",
			message: {
				id: "overflow",
				subject: "created",
				payload: new Uint8Array([1]),
				attributes: [],
			},
		};
		expect(await first.publish(overflow)).toMatchObject({
			status: "rejected",
			code: "capacity-exceeded",
		});
		let leased = 0;
		for (;;) {
			const batch = await committed(
				first.consume({
					operation: next(),
					topic: "orders",
					consumerGroup: "group",
					maxMessages: 4,
					visibilityTimeoutMs: 100,
				}),
			);
			leased += batch.length;
			if (batch.length === 0) break;
		}
		expect(leased).toBe(31);
		await committed(publish("spare", "spare-2"));
		await host.controls.advanceMs(101);
		await host.controls.restart();
		expect(restartedPids).toHaveLength(1);
		expect(() => first.limits).toThrow();
		const reopened = createRivetDurableTopicClient(await host.open("tenant-a"));
		expect(await reopened.publish(overflow)).toMatchObject({
			status: "rejected",
			code: "capacity-exceeded",
		});
		const transfer = {
			operation: next(),
			topic: "orders",
			consumerGroup: "group",
			maxMessages: 2,
			visibilityTimeoutMs: 100,
		};
		expect(await reopened.consume(transfer)).toEqual({
			status: "committed",
			value: [],
		});
		expect(await reopened.consume(transfer)).toEqual({
			status: "committed",
			value: [],
		});
		expect(
			await reopened.consume({
				operation: next(),
				topic: "dlq",
				consumerGroup: "reader",
				maxMessages: 1,
				visibilityTimeoutMs: 100,
			}),
		).toMatchObject({ status: "rejected", code: "capacity-exceeded" });
		expect(
			await committed(
				reopened.compact({
					operation: next(),
					topic: "orders",
					throughSequence: 31,
				}),
			),
		).toMatchObject({ removedMessages: 31 });
		const [dead] = await committed(
			reopened.consume({
				operation: next(),
				topic: "dlq",
				consumerGroup: "reader",
				maxMessages: 1,
				visibilityTimeoutMs: 100,
			}),
		);
		expect(dead?.deadLetter).toMatchObject({
			originalMessageId: "m0",
			originalSequence: 1,
			cause: { kind: "lease-expired" },
		});
		if (!dead) throw new Error("dead letter was not delivered");
		await committed(
			reopened.ack({
				operation: next(),
				topic: "dlq",
				consumerGroup: "reader",
				messageId: dead.message.id,
				sequence: dead.sequence,
				leaseId: dead.leaseId,
			}),
		);
		await committed(
			reopened.compact({
				operation: next(),
				topic: "dlq",
				throughSequence: dead.sequence,
			}),
		);
		const [second] = await committed(
			reopened.consume({
				operation: next(),
				topic: "dlq",
				consumerGroup: "reader",
				maxMessages: 1,
				visibilityTimeoutMs: 100,
			}),
		);
		expect(second?.deadLetter?.originalMessageId).toBe("m1");
	} finally {
		await host.controls.close();
	}
});

it("runs generic bus cases across real SQLite actor process termination", {
	timeout: 180_000,
}, async () => {
	const results = [];
	for (const name of DURABLE_MESSAGING_CONFORMANCE_CASES) {
		const report = await runRivetMessagingConformance(
			async () => {
				return createProcessBusConformanceHost({
					shortNames: name === "operation-id-limit",
				});
			},
			{ case: name, caseTimeoutMs: 30_000 },
		);
		expect(
			Object.values(report.executionEvidence).every(
				(value) => value === "unverified",
			),
		).toBe(true);
		results.push(...report.cases);
	}
	console.log("Process bus generic conformance:", JSON.stringify(results));
	expect(results).toHaveLength(DURABLE_MESSAGING_CONFORMANCE_CASES.length);
	expect(results.filter((result) => result.status !== "pass")).toEqual([]);
	expect(results.map(({ name }) => name)).toEqual(
		DURABLE_MESSAGING_CONFORMANCE_CASES,
	);
});

it("reconciles a lost committed reply after terminating the old actor process", {
	timeout: 30_000,
}, async () => {
	const host = await createProcessBusConformanceHost();
	try {
		const old = createRivetDurableTopicClient(await host.open("tenant-a"));
		const request = {
			operation: durableMessagingOperation(10_000, "0000000000000001"),
			topic: "orders",
		};
		await host.controls.loseNextMutationResponse("after-commit");
		expect(await old.ensureTopic(request)).toEqual({
			status: "unknown",
			operation: request.operation,
		});
		await host.controls.restart();
		expect(() => old.limits).toThrow();
		expect(await old.ensureTopic(request)).toEqual({
			status: "unknown",
			operation: request.operation,
		});
		const current = createRivetDurableTopicClient(await host.open("tenant-a"));
		expect(await current.ensureTopic(request)).toEqual({
			status: "committed",
			value: { topic: "orders" },
		});
		expect(await current.events({ afterSequence: 0, limit: 2 })).toMatchObject({
			status: "ok",
			events: [{ sequence: 1, kind: "topic-created", topic: "orders" }],
		});
	} finally {
		await host.controls.close();
	}
});

it("fences and drains a held request during process-host teardown", {
	timeout: 30_000,
}, async () => {
	const host = await createProcessBusConformanceHost();
	const client = createRivetDurableTopicClient(await host.open("tenant-a"));
	const barrier = await host.controls.holdNextMutation("before-dispatch");
	const request = {
		operation: durableMessagingOperation(10_000, "0000000000000002"),
		topic: "orders",
	};
	const pending = client.ensureTopic(request);
	await barrier.reached;
	await host.controls.close();
	expect(await pending).toEqual({
		status: "unknown",
		operation: request.operation,
	});
	expect(() => client.limits).toThrow();
});

it("reaps a newly started worker when close races a restart", {
	timeout: 30_000,
}, async () => {
	let signalReady = (_pid: number) => {};
	const ready = new Promise<number>((resolve) => {
		signalReady = resolve;
	});
	let release = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const host = await createProcessBusConformanceHost({
		afterRestartReady: async (pid) => {
			signalReady(pid);
			await gate;
		},
	});
	try {
		const restarting = host.controls.restart().then(
			() => false,
			() => true,
		);
		const pid = await ready;
		let closed = false;
		const closing = host.controls.close().then(() => {
			closed = true;
		});
		await expect(host.open("tenant-a")).rejects.toThrow();
		await Promise.resolve();
		expect(closed).toBe(false);
		release();
		expect(await restarting).toBe(true);
		await closing;
		let alive = true;
		try {
			process.kill(pid, 0);
		} catch (error) {
			if (
				!(error instanceof Error) ||
				!("code" in error) ||
				error.code !== "ESRCH"
			)
				throw error;
			alive = false;
		}
		expect(alive).toBe(false);
	} finally {
		release();
		await host.controls.close();
	}
});

it("fences both requests held at the paired dispatch barrier during teardown", {
	timeout: 30_000,
}, async () => {
	const host = await createProcessBusConformanceHost();
	try {
		const first = createRivetDurableTopicClient(await host.open("tenant-a"));
		const second = createRivetDurableTopicClient(await host.open("tenant-a"));
		const firstOperation = durableMessagingOperation(
			10_000,
			"0000000000000011",
		);
		const secondOperation = durableMessagingOperation(
			10_000,
			"0000000000000012",
		);
		const barrier = await host.controls.holdConcurrentMutations();
		const one = first.ensureTopic({ operation: firstOperation, topic: "one" });
		const two = second.ensureTopic({
			operation: secondOperation,
			topic: "two",
		});
		await barrier.reached;
		await host.controls.close();
		expect(await Promise.all([one, two])).toEqual([
			{ status: "unknown", operation: firstOperation },
			{ status: "unknown", operation: secondOperation },
		]);
	} finally {
		await host.controls.close();
	}
});

it("drains a held commit on restart and reconciles the old request", {
	timeout: 30_000,
}, async () => {
	const host = await createProcessBusConformanceHost();
	try {
		const old = createRivetDurableTopicClient(await host.open("tenant-a"));
		const operation = durableMessagingOperation(10_000, "0000000000000013");
		const barrier = await host.controls.holdNextMutation("before-commit");
		const pending = old.ensureTopic({ operation, topic: "restart-held" });
		await barrier.reached;
		await host.controls.restart();
		expect(await pending).toEqual({ status: "unknown", operation });
		const reopened = createRivetDurableTopicClient(await host.open("tenant-a"));
		expect(
			await reopened.ensureTopic({ operation, topic: "restart-held" }),
		).toEqual({
			status: "committed",
			value: { topic: "restart-held" },
		});
		expect(await reopened.events({ afterSequence: 0, limit: 2 })).toMatchObject(
			{
				status: "ok",
				events: [{ sequence: 1, kind: "topic-created", topic: "restart-held" }],
			},
		);
	} finally {
		await host.controls.close();
	}
});

it("fences disclosure when closing with a transaction held before commit", {
	timeout: 30_000,
}, async () => {
	const host = await createProcessBusConformanceHost();
	const client = createRivetDurableTopicClient(await host.open("tenant-a"));
	const operation = durableMessagingOperation(10_000, "0000000000000014");
	const barrier = await host.controls.holdNextMutation("before-commit");
	const pending = client.ensureTopic({ operation, topic: "close-held" });
	await barrier.reached;
	await host.controls.close();
	expect(await pending).toEqual({ status: "unknown", operation });
});

it("rolls back state and receipt when the worker fails before commit", {
	timeout: 30_000,
}, async () => {
	const host = await createProcessBusConformanceHost();
	try {
		const first = createRivetDurableTopicClient(await host.open("tenant-a"));
		const operation = durableMessagingOperation(10_000, "0000000000000015");
		await host.controls.loseNextMutationResponse("before-commit");
		expect(
			await first.ensureTopic({ operation, topic: "rolled-back" }),
		).toEqual({
			status: "unknown",
			operation,
		});
		await host.controls.restart();
		const reopened = createRivetDurableTopicClient(await host.open("tenant-a"));
		expect(await reopened.events({ afterSequence: 0, limit: 2 })).toMatchObject(
			{
				status: "ok",
				events: [],
			},
		);
		expect(
			await reopened.ensureTopic({ operation, topic: "rolled-back" }),
		).toEqual({
			status: "committed",
			value: { topic: "rolled-back" },
		});
		expect(await reopened.events({ afterSequence: 0, limit: 2 })).toMatchObject(
			{
				status: "ok",
				events: [{ sequence: 1, kind: "topic-created", topic: "rolled-back" }],
			},
		);
	} finally {
		await host.controls.close();
	}
});

it("replaces unverified and verified owners with distinct processes on the same journal", {
	timeout: 30_000,
}, async () => {
	const pids: number[] = [];
	const host = await createProcessBusConformanceHost({
		afterRestartReady: async (pid) => {
			pids.push(pid);
		},
	});
	try {
		const original = createRivetDurableTopicClient(await host.open("tenant-a"));
		const operation = durableMessagingOperation(10_000, "0000000000000016");
		const request = { operation, topic: "failover" };
		expect(await original.ensureTopic(request)).toEqual({
			status: "committed",
			value: { topic: "failover" },
		});
		await host.controls.switchAuthority("unverified");
		const unverified = createRivetDurableTopicClient(
			await host.open("tenant-a"),
		);
		expect(await unverified.ensureTopic(request)).toEqual({
			status: "unknown",
			operation,
		});
		await host.controls.switchAuthority("verified-shared");
		const successor = createRivetDurableTopicClient(
			await host.open("tenant-a"),
		);
		expect(await successor.ensureTopic(request)).toEqual({
			status: "committed",
			value: { topic: "failover" },
		});
		expect(
			await successor.events({ afterSequence: 0, limit: 2 }),
		).toMatchObject({
			status: "ok",
			events: [{ sequence: 1, kind: "topic-created", topic: "failover" }],
		});
		expect(pids).toHaveLength(2);
		expect(pids[0]).not.toBe(pids[1]);
	} finally {
		await host.controls.close();
	}
});

it("fails closed when the replacement owner cannot become ready", {
	timeout: 30_000,
}, async () => {
	const host = await createProcessBusConformanceHost({
		afterRestartReady: async () => {
			throw new Error("injected owner failure");
		},
	});
	try {
		await expect(
			host.controls.switchAuthority("verified-shared"),
		).rejects.toThrow();
		await expect(host.open("tenant-a")).rejects.toThrow();
	} finally {
		await host.controls.close();
	}
});

it("detects altered retained audit events in the bounded compaction profile", {
	timeout: 60_000,
}, async () => {
	const report = await runDurableMessagingConformance(
		async () => {
			const harness = await createRivetMessagingConformanceHarness(
				await createProcessBusConformanceHost(),
			);
			return {
				...harness,
				async connect(tenant) {
					const client = await harness.connect(tenant);
					return {
						...client,
						async events(input) {
							const outcome = await client.events(input);
							if (
								outcome.status !== "ok" ||
								input.afterSequence === 0 ||
								outcome.events.length === 0
							)
								return outcome;
							return {
								...outcome,
								events: outcome.events.map((event, index) =>
									index === 0
										? {
												...event,
												kind:
													event.kind === "published"
														? ("compacted" as const)
														: ("published" as const),
											}
										: event,
								),
							};
						},
					};
				},
			};
		},
		{ case: "audit-retention", caseTimeoutMs: 30_000 },
	);
	expect(report.cases).toMatchObject([
		{ name: "audit-retention", status: "fail" },
	]);
});
