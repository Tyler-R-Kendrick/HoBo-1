import { createHash } from "node:crypto";
import type { DurableEventStore, EventEnvelope } from "@hobo/core";
import { isJsonArray, isJsonObject, isJsonString } from "@hobo/core/json";

function digest(value: string) {
	return createHash("sha256").update(value).digest("hex");
}

function reference<T>(value: T) {
	if (!isJsonString(value) || !/^[A-Za-z0-9._:/-]{1,200}$/.test(value))
		throw new Error("Use a nonsecret controller reference");
	return String(value);
}

function inventory(input: readonly string[]) {
	if (
		!input.length ||
		input.length > 4096 ||
		new Set(input).size !== input.length
	)
		throw new Error("Check the provider inventory");
	return input.map(reference).sort();
}

function policy<T>(value: T) {
	if (!isJsonString(value) || !/^[0-9a-f]{64}$/.test(value))
		throw new Error("Pin the controller policy digest");
	return String(value);
}

function state() {
	const resources: string[] = [];
	return {
		owner: "",
		epoch: 0n,
		revision: 0,
		policyDigest: "",
		cursor: "",
		resources,
		pending: new Map<string, string>(),
		completed: new Set<string>(),
		audit: createHash("sha256"),
	};
}

function apply(s: ReturnType<typeof state>, e: EventEnvelope) {
	const data = e.data;
	if (
		e.seq !== s.revision + 1 ||
		e.v !== 1 ||
		e.actor.kind !== "system" ||
		!isJsonObject(data)
	)
		throw new Error("Controller replay gap");
	const owner = reference(e.actor.id);
	if (
		e.type === "controller.Opened" &&
		!s.revision &&
		isJsonArray(data.resources)
	) {
		s.policyDigest = policy(data.policyDigest);
		s.resources = inventory(data.resources.map(reference));
		s.cursor = reference(data.cursor);
		s.owner = owner;
		s.epoch = 1n;
	} else if (
		e.type === "controller.Claimed" &&
		s.revision &&
		s.owner !== owner &&
		data.previous === s.owner
	) {
		s.owner = owner;
		s.epoch += 1n;
	} else {
		if (s.owner !== owner || !s.revision) throw new Error("Stale controller");
		const operation = reference(data.operation);
		const resource = reference(data.resource);
		if (!s.resources.includes(resource) || s.completed.has(operation))
			throw new Error("Invalid operation");
		if (e.type === "controller.Queued" && !s.pending.has(operation)) {
			s.pending.set(operation, resource);
			s.cursor = reference(data.cursor);
		} else if (
			e.type === "controller.Dispatched" &&
			s.pending.get(operation) === resource
		) {
			s.pending.delete(operation);
			s.completed.add(operation);
		} else throw new Error("Invalid controller history");
	}
	s.revision = e.seq;
	s.audit.update(JSON.stringify([e.id, e.ts, e.seq, e.type, e.actor.id, data]));
}

export function createControlRecovery(
	store: DurableEventStore,
	tenant: string,
	controller: string,
	authorize: (claim: {
		tenant: string;
		controller: string;
		holder: string;
		policyDigest: string;
	}) => Promise<readonly string[]>,
) {
	const streamId =
		"controller:" +
		digest(JSON.stringify([reference(tenant), reference(controller)]));
	const queueName = `${streamId}:reconcile`;
	const append = (holder: string, expectedSeq: number, fenceToken: bigint) => ({
		expectedSeq,
		fenceToken,
		tenant,
		actor: { kind: "system" as const, id: reference(holder) },
	});
	async function inspect() {
		const s = state();
		for await (const event of store.read(streamId)) {
			if (event.tenant !== tenant || event.streamId !== streamId)
				throw new Error("Wrong controller scope");
			apply(s, event);
		}
		const head = store.getStreamHead?.(streamId);
		if (
			!s.revision ||
			!head ||
			head.revision !== s.revision ||
			head.ownerEpoch !== s.epoch
		)
			throw new Error("Incomplete controller history");
		const report = JSON.stringify({
			streamId,
			owner: s.owner,
			epoch: s.epoch.toString(),
			revision: s.revision,
			resources: s.resources,
			policyDigest: s.policyDigest,
			cursor: s.cursor,
			pending: [...s.pending],
			audit: s.audit.digest("hex"),
		});
		return { ...s, report };
	}
	async function attest(
		holder: string,
		policyDigest: string,
		resources: readonly string[],
	) {
		const observed = await authorize({
			tenant,
			controller,
			holder: reference(holder),
			policyDigest,
		});
		if (JSON.stringify(inventory(observed)) !== JSON.stringify(resources))
			throw new Error("Verify controller authority and resource identities");
	}
	function writer(holder: string, epoch: bigint) {
		async function current() {
			const s = await inspect();
			if (s.epoch !== epoch || s.owner !== holder)
				throw new Error("Stale controller");
			await attest(holder, s.policyDigest, s.resources);
			return s;
		}
		return {
			queueName,
			async queue(operation: string, resource: string, cursor: string) {
				const s = await current();
				if (
					!s.resources.includes(resource) ||
					s.completed.has(operation) ||
					s.pending.has(operation)
				)
					throw new Error("Unknown resource or repeated operation");
				return store.append(
					streamId,
					[
						{
							type: "controller.Queued",
							data: {
								operation: reference(operation),
								resource,
								cursor: reference(cursor),
							},
						},
					],
					append(holder, s.revision, epoch),
				);
			},
			async dispatch(operation: string) {
				const s = await current();
				const resource = s.pending.get(reference(operation));
				if (!resource) throw new Error("Operation is not pending");
				const data = { operation, resource };
				return store.commit({
					streamId,
					append: append(holder, s.revision, epoch),
					events: [{ type: "controller.Dispatched", data }],
					effects: [
						{
							kind: "queue",
							queueName,
							idempotencyKey: digest(JSON.stringify([streamId, operation])),
							body: { ...data, tenant, policyDigest: s.policyDigest },
						},
					],
				});
			},
		};
	}
	return {
		async initialize(
			holder: string,
			resources: readonly string[],
			policyDigest: string,
			cursor: string,
		) {
			if (!store.getStreamHead)
				throw new Error("Use a fenced journal that exposes stream heads");
			const data = {
				resources: inventory(resources),
				policyDigest: policy(policyDigest),
				cursor: reference(cursor),
			};
			await attest(holder, data.policyDigest, data.resources);
			await store.append(
				streamId,
				[{ type: "controller.Opened", data }],
				append(holder, 0, 1n),
			);
			return writer(holder, 1n);
		},
		async checkpoint() {
			const { report } = await inspect();
			return { report, digest: digest(report) };
		},
		async recover(holder: string, report: string, approvedDigest: string) {
			const started = performance.now();
			let reason = "Verify the checkpoint and replay history";
			try {
				const s = await inspect();
				if (
					s.report !== report ||
					digest(report) !== approvedDigest ||
					s.owner === holder
				)
					return { mode: "read-only" as const, reason };
				reason = "Reauthorize the replacement and verify its resources";
				await attest(holder, s.policyDigest, s.resources);
				reason = "Inspect the latest controller fence before retrying";
				await store.append(
					streamId,
					[{ type: "controller.Claimed", data: { previous: s.owner } }],
					append(holder, s.revision, s.epoch + 1n),
				);
				return {
					mode: "attached" as const,
					writer: writer(holder, s.epoch + 1n),
					revision: s.revision + 1,
					pending: [...s.pending.keys()],
					cursor: s.cursor,
					resources: s.resources,
					elapsedMs: Math.ceil(performance.now() - started),
				};
			} catch {
				return { mode: "read-only" as const, reason };
			}
		},
	};
}
