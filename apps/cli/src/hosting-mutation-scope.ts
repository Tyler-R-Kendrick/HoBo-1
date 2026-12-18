import { createHash, randomUUID } from "node:crypto";
import { create, fromJson, toJson } from "@bufbuild/protobuf";
import {
	type DurableEventStore,
	type PrincipalRef,
	type ResourceMutationJournal,
	type ResourceMutationJournalEntry,
	ResourceMutationJournalEntrySchema,
	ResourceMutationNotSentError,
} from "@hobo-labs/core";

import { createDurableHostingMutationJournal } from "./hosting-mutation-journal.js";

type Parent = {
	readonly providerId: string;
	readonly providerAccountId: string;
	readonly parentId: string;
};
type BoundOperation = {
	readonly operation: Parameters<ResourceMutationJournal["claim"]>[0];
};

export interface HostingMutationScope {
	reconcile?(scope: Parent & BoundOperation): Promise<void>;
	readonly persistence: "durable-cas";
	run<T>(
		scope: Parent & Partial<BoundOperation>,
		action: () => Promise<T>,
	): Promise<T>;
}

/** Serializes read-modify-write of a native shared parent across deployments and
 * processes. An uncertain send keeps the scope occupied. No clock expiry can
 * prove a delayed native write has finished, so this lock never expires itself. */
export function createDurableHostingMutationScope(options: {
	readonly store: DurableEventStore;
	readonly tenantId: string;
	readonly actor: PrincipalRef;
	readonly fenceToken: bigint;
	readonly nowMs: () => number;
}): HostingMutationScope {
	if (!options.tenantId || options.fenceToken < 1n)
		throw new Error(
			"native mutation scope requires authenticated tenant and positive writer fence",
		);
	async function read(streamId: string, requestDigest: string) {
		let prior: ResourceMutationJournalEntry | undefined;
		let seq = 0;
		for await (const event of options.store.read(streamId)) {
			if (
				event.streamId !== streamId ||
				event.tenant !== options.tenantId ||
				event.seq !== seq + 1
			)
				throw new Error(
					"foreign or noncontiguous native mutation scope history",
				);
			const next = fromJson(
				ResourceMutationJournalEntrySchema,
				JSON.parse(JSON.stringify(event.data)),
			);
			if (
				!["claimed", "acknowledged", "uncertain"].includes(next.status) ||
				!next.mutationId ||
				next.requestDigest !== requestDigest ||
				(!prior && next.status !== "claimed")
			)
				throw new Error("invalid native mutation scope history");
			if (
				prior &&
				(prior.requestDigest !== next.requestDigest ||
					(prior.status !== "acknowledged" &&
						(next.mutationId !== prior.mutationId ||
							next.status === "claimed")) ||
					(prior.status === "acknowledged" && next.status !== "claimed"))
			)
				throw new Error("native mutation scope changes unresolved ownership");
			prior = next;
			seq = event.seq;
		}
		return { entry: prior, seq };
	}
	async function write(
		streamId: string,
		owner: string,
		digest: string,
		status: string,
		seq: number,
	) {
		const recordedAtMs = options.nowMs();
		if (!Number.isSafeInteger(recordedAtMs) || recordedAtMs < 0)
			throw new Error("invalid native mutation scope clock");
		await options.store.commit({
			streamId,
			append: {
				expectedSeq: seq,
				tenant: options.tenantId,
				actor: options.actor,
				fenceToken: options.fenceToken,
			},
			events: [
				{
					type: "hosting.NativeMutationScopeChanged",
					data: toJson(
						ResourceMutationJournalEntrySchema,
						create(ResourceMutationJournalEntrySchema, {
							mutationId: owner,
							requestDigest: digest,
							status,
							recordedAtMs,
						}),
					),
				},
			],
		});
	}
	function identify(scope: Parent) {
		if (
			!scope.providerId ||
			!scope.providerAccountId ||
			!scope.parentId ||
			scope.parentId.length > 2048
		)
			throw new Error(
				"native mutation scope requires exact provider, account and parent identity",
			);
		const identity = JSON.stringify([
			scope.providerId,
			scope.providerAccountId,
			scope.parentId,
		]);
		const digest = `sha256:${createHash("sha256").update(identity).digest("hex")}`;
		// Tenant is in the record's authorization, not the lock key: two tenants
		// cannot safely mutate the same provider account and native parent.
		const streamId = `hosting-native-scope:${digest}`;
		return { streamId, digest };
	}
	function operationKey({
		mutationId,
		requestDigest,
	}: BoundOperation["operation"]) {
		if (
			!mutationId ||
			mutationId.length > 2048 ||
			!/^sha256:[a-f0-9]{64}$/u.test(requestDigest)
		)
			throw new Error("invalid native operation binding");
		return createHash("sha256")
			.update(JSON.stringify([mutationId, requestDigest]))
			.digest("hex");
	}
	return {
		persistence: "durable-cas",
		async reconcile(scope) {
			const { streamId, digest } = identify(scope);
			const { entry, seq } = await read(streamId, digest);
			if (!entry || entry.status === "acknowledged") return;
			const [owner, fence] = entry.mutationId.split(":");
			if (
				owner !== operationKey(scope.operation) ||
				!fence ||
				!/^[1-9][0-9]*$/u.test(fence) ||
				(entry.status === "claimed" && BigInt(fence) >= options.fenceToken)
			)
				throw new Error(
					"native shared parent is held by another or active operation",
				);
			const journal = createDurableHostingMutationJournal(options);
			const receipt = await journal.inspect?.(scope.operation);
			if (receipt?.status !== "acknowledged")
				throw new Error("native operation requires a verified receipt");
			await write(streamId, entry.mutationId, digest, "acknowledged", seq);
		},
		async run(scope, action) {
			const { streamId, digest } = identify(scope);
			const current = await read(streamId, digest);
			if (current.entry && current.entry.status !== "acknowledged")
				throw new Error(
					"native shared parent has an in-flight or uncertain mutation; independent reconciliation is required",
				);
			const owner = scope.operation
				? [
						operationKey(scope.operation),
						options.fenceToken,
						randomUUID(),
					].join(":")
				: randomUUID();
			await write(streamId, owner, digest, "claimed", current.seq);
			let value: Awaited<ReturnType<typeof action>>;
			try {
				value = await action();
			} catch (error) {
				// A provider that proves nothing was sent releases the scope and
				// surfaces its own refusal; any other failure may have reached the
				// provider, so the scope stays occupied until reconciled.
				if (error instanceof ResourceMutationNotSentError) {
					await write(streamId, owner, digest, "acknowledged", current.seq + 1);
					throw error.refusal;
				}
				await write(streamId, owner, digest, "uncertain", current.seq + 1);
				throw error;
			}
			try {
				await write(streamId, owner, digest, "acknowledged", current.seq + 1);
			} catch (error) {
				const observed = await read(streamId, digest);
				if (
					observed.entry?.mutationId !== owner ||
					observed.entry.status !== "acknowledged"
				)
					throw error;
			}
			return value;
		},
	};
}
