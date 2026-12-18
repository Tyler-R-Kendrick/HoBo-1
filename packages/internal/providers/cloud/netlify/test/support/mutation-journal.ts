import type { ResourceMutationJournal } from "@hobo/core";

export function journal(): ResourceMutationJournal {
	const states = new Map<
		string,
		{ digest: string; status: "acknowledged" | "uncertain" }
	>();
	return {
		persistence: "durable-cas",
		async inspect({ mutationId, requestDigest }) {
			const prior = states.get(mutationId);
			if (!prior) return { status: "missing" };
			if (prior.digest !== requestDigest)
				throw new Error("mutation payload identity conflict");
			return { status: prior.status };
		},
		async claim({ mutationId, requestDigest }) {
			const prior = states.get(mutationId);
			if (prior) {
				if (prior.digest !== requestDigest)
					throw new Error("mutation payload identity conflict");
				return { status: prior.status };
			}
			states.set(mutationId, { digest: requestDigest, status: "uncertain" });
			return { status: "claimed" };
		},
		async acknowledge(id, digest) {
			states.set(id, { digest, status: "acknowledged" });
		},
		async uncertain(id, digest) {
			states.set(id, { digest, status: "uncertain" });
		},
	};
}
