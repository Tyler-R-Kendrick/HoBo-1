import { isJsonObject, type JsonValue } from "@hobo/core/json";
import type { BrowserEventStore } from "./browser-store.js";

export interface ActorRevision<S> {
	readonly revision: number;
	readonly value: S;
}

export function browserActor<S extends JsonValue>(
	store: BrowserEventStore,
	key: string,
	initial: S,
	decode: (value: JsonValue) => S,
) {
	const journal = store.journal();
	const holderId = crypto.randomUUID();
	let mailbox = Promise.resolve();
	async function read(): Promise<ActorRevision<S>> {
		const saved = await store.loadSnapshot?.<S>(key);
		let revision = saved?.seq ?? 0;
		let value = saved ? decode(saved.state) : initial;
		for await (const event of store.read(key, revision + 1)) {
			if (!isJsonObject(event.data) || event.data.value === undefined)
				throw new Error("Invalid actor state");
			value = decode(event.data.value);
			revision = event.seq;
		}
		return { revision, value };
	}
	function transact(expected: number | undefined, update?: (current: S) => S) {
		const delivery = mailbox.then(async () => {
			const current = await read();
			if (!update) return current;
			if (current.revision !== expected)
				throw new Error(
					"This list changed in another tab. Reopen it before editing.",
				);
			const lease = journal.acquireActorLease({
				key,
				holderId,
				leaseTtlMs: 5000,
			});
			try {
				const value = decode(update(current.value));
				await store.append(
					key,
					[{ type: "actor.StateUpdated", data: { value } }],
					{
						expectedSeq: current.revision,
						actor: { kind: "system", id: holderId },
						tenant: "browser",
						fenceToken: lease.fenceToken,
					},
				);
				const revision = current.revision + 1;
				if (revision % 16 === 0) await store.snapshot(key, value, revision);
				return { revision, value };
			} finally {
				journal.releaseActorLease(key, holderId, lease.fenceToken);
			}
		});
		mailbox = delivery.then(
			() => {},
			() => {},
		);
		return delivery;
	}
	return {
		read: () => transact(undefined),
		update: (revision: number, update: (current: S) => S) =>
			transact(revision, update),
	};
}
