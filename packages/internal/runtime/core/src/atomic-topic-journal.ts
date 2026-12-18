import {
	DURABLE_MESSAGING_LIMITS,
	parseDurableMessagingOperation,
} from "@hobo/core";
import type {
	DurableTopicJournalStore,
	DurableTopicJournalTransaction,
} from "./durable-topic-journal.js";

export const ATOMIC_TOPIC_JOURNAL_MAX_BYTES = 256 * 1024;
export interface AtomicTopicStore {
	load(): Promise<
		| { readonly status: "missing" }
		| { readonly status: "unavailable" }
		| {
				readonly status: "available";
				readonly revision: number;
				readonly bytes: Uint8Array;
		  }
	>;
	compareAndSwap(
		revision: number,
		bytes: Uint8Array,
	): Promise<{ readonly status: "committed" | "unknown" }>;
}

interface Receipt {
	id: string;
	expiry: number;
	fingerprint: string;
	status: string;
	value: string;
}
interface Snapshot {
	tenant: string;
	instance: string;
	digest: string | null;
	clock: number | null;
	state: string | null;
	receipts: Receipt[];
}

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
function decode(bytes: Uint8Array): Snapshot {
	if (
		!(bytes instanceof Uint8Array) ||
		bytes.byteLength > ATOMIC_TOPIC_JOURNAL_MAX_BYTES
	)
		throw new TypeError("atomic_topic.invalid_snapshot");
	const value: unknown = JSON.parse(
		new TextDecoder("utf-8", { fatal: true }).decode(bytes),
	);
	if (
		!record(value) ||
		Object.keys(value).length !== 6 ||
		typeof value.tenant !== "string" ||
		typeof value.instance !== "string" ||
		typeof value.digest !== "string" ||
		!/^sha256:[0-9a-f]{64}$/u.test(value.digest) ||
		(value.clock !== null &&
			(typeof value.clock !== "number" ||
				!Number.isSafeInteger(value.clock) ||
				value.clock < 0)) ||
		(value.state !== null && typeof value.state !== "string") ||
		!Array.isArray(value.receipts) ||
		value.receipts.length > DURABLE_MESSAGING_LIMITS.retainedReceipts
	)
		throw new TypeError("atomic_topic.invalid_snapshot");
	const seen = new Set<string>();
	const receipts: Receipt[] = [];
	for (const item of value.receipts) {
		if (
			!record(item) ||
			Object.keys(item).length !== 5 ||
			typeof item.id !== "string" ||
			typeof item.expiry !== "number" ||
			typeof item.fingerprint !== "string" ||
			!/^[0-9a-f]{64}$/u.test(item.fingerprint) ||
			typeof item.status !== "string" ||
			typeof item.value !== "string" ||
			seen.has(item.id)
		)
			throw new TypeError("atomic_topic.invalid_receipt");
		parseDurableMessagingOperation({ id: item.id, expiresAtMs: item.expiry });
		seen.add(item.id);
		receipts.push({
			id: item.id,
			expiry: item.expiry,
			fingerprint: item.fingerprint,
			status: item.status,
			value: item.value,
		});
	}
	return {
		tenant: value.tenant,
		instance: value.instance,
		digest: value.digest,
		clock: value.clock,
		state: value.state,
		receipts,
	};
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */

export function createAtomicDurableTopicJournalStore(
	store: AtomicTopicStore,
): DurableTopicJournalStore {
	return {
		async transaction(scope, run) {
			const loaded = await store.load();
			if (loaded.status === "unavailable")
				throw new Error("atomic_topic.unavailable");
			const revision = loaded.status === "missing" ? 0 : loaded.revision;
			if (
				!Number.isSafeInteger(revision) ||
				revision < 0 ||
				(loaded.status === "available" && revision === 0) ||
				revision >= Number.MAX_SAFE_INTEGER
			)
				throw new Error("atomic_topic.invalid_revision");
			const data: Snapshot =
				loaded.status === "missing"
					? {
							tenant: scope.tenant,
							instance: scope.instance,
							digest: null,
							clock: null,
							state: null,
							receipts: [],
						}
					: decode(loaded.bytes);
			if (data.tenant !== scope.tenant || data.instance !== scope.instance)
				throw new Error("atomic_topic.scope_mismatch");
			const tx: DurableTopicJournalTransaction = {
				semanticPins: async () =>
					data.digest === null ? [] : [{ digest: data.digest }],
				occupied: async () => [
					{
						present:
							data.clock !== null ||
							data.state !== null ||
							data.receipts.length !== 0
								? 1
								: 0,
					},
				],
				insertSemanticPin: async (digest) => {
					if (data.digest !== null)
						throw new Error("atomic_topic.duplicate_pin");
					data.digest = digest;
				},
				clocks: async () =>
					data.clock === null ? [] : [{ nowMs: data.clock }],
				setClock: async (timestamp) => {
					data.clock = timestamp;
				},
				receipts: async (id) =>
					data.receipts
						.filter((item) => item.id === id)
						.map((item) => ({
							fingerprint: item.fingerprint,
							expiry: item.expiry,
							status: item.status,
							value: item.value,
						})),
				expiredReceipts: async (timestamp, limit) =>
					data.receipts
						.filter((item) => item.expiry <= timestamp)
						.slice(0, limit)
						.map((item) => ({ operationId: item.id, expiry: item.expiry })),
				deleteExpiredReceipts: async (timestamp) => {
					data.receipts = data.receipts.filter(
						(item) => item.expiry > timestamp,
					);
				},
				receiptCounts: async () => [{ count: data.receipts.length }],
				states: async () =>
					data.state === null ? [] : [{ value: data.state }],
				setState: async (value) => {
					data.state = value;
				},
				insertReceipt: async (id, expiry, fingerprint, status, value) => {
					if (data.receipts.some((item) => item.id === id))
						throw new Error("atomic_topic.duplicate_receipt");
					data.receipts.push({ id, expiry, fingerprint, status, value });
				},
			};
			const result = await run(tx);
			const bytes = new TextEncoder().encode(JSON.stringify(data));
			if (bytes.byteLength > ATOMIC_TOPIC_JOURNAL_MAX_BYTES)
				throw new Error("atomic_topic.capacity");
			const written = await store.compareAndSwap(revision, bytes);
			if (written.status !== "committed")
				throw new Error("atomic_topic.unknown");
			return result;
		},
	};
}
