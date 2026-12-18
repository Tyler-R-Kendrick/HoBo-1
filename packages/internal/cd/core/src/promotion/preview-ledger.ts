import { create } from "@bufbuild/protobuf";
import type { DurableEventStore } from "@hobo/core";
import { parsePreviewReservation } from "../_generated/cue/review/parse.js";
import { PreviewReservationSchema } from "../_generated/review_pb.js";
import type { CampId, CdContext, FreightId } from "../ports.js";
import { body, digestOf, readStream, sha256Hex } from "./journal.js";
import type { PreviewAllocation, PreviewHost } from "./pull-request.js";

export type PreviewProvider = Pick<
	PreviewHost,
	"head" | "observe" | "publishIfCurrent" | "release"
> & {
	bindSynthetic(allocation: PreviewAllocation): Promise<void>;
};
const opened = "preview.Reserved";
const ended = "preview.Released";
export function createPreviewHost(
	store: DurableEventStore,
	provider: PreviewProvider,
	ctx: CdContext,
): PreviewHost & {
	sweep: (activeCamps: ReadonlySet<string>) => Promise<void>;
} {
	const streamId = `cd-preview-budget-${sha256Hex(ctx.tenant)}`;
	const read = async () => {
		const active = new Map<string, PreviewAllocation>();
		const closed = new Set<string>();
		let revision = 0;
		for (const event of await readStream(store, streamId)) {
			const parsed = parsePreviewReservation(event.data);
			if (
				event.tenant !== ctx.tenant ||
				parsed.tenant !== ctx.tenant ||
				event.seq !== revision + 1
			)
				throw new Error("Invalid preview ledger");
			revision = event.seq;
			const allocation = {
				...parsed,
				campId: parsed.campId as CampId,
				sourceCampId: parsed.sourceCampId as CampId,
				freightId: parsed.freightId as FreightId,
			};
			if (event.type === ended) {
				if (digestOf(active.get(parsed.campId)) !== digestOf(parsed))
					throw new Error("Mismatched release");
				active.delete(parsed.campId);
				closed.add(parsed.campId);
			} else if (
				event.type === opened &&
				!closed.has(parsed.campId) &&
				!active.has(parsed.campId)
			)
				active.set(parsed.campId, allocation);
			else throw new Error("Invalid preview ledger transition");
		}
		return { active, closed, revision };
	};
	const record = async (
		a: PreviewAllocation,
		type: string,
		expectedSeq: number,
	) => {
		if (a.tenant !== ctx.tenant) throw new Error("Wrong tenant");
		parsePreviewReservation(a);
		const data = body(
			PreviewReservationSchema,
			create(PreviewReservationSchema, a),
		);
		try {
			await store.append(
				streamId,
				[{ type, data, meta: { idempotencyKey: `${type}:${digestOf(a)}` } }],
				{ expectedSeq, tenant: ctx.tenant, actor: ctx.principal },
			);
			return true;
		} catch (error) {
			if ((await read()).revision === expectedSeq) throw error;
			return false;
		}
	};
	return {
		async sweep(activeCamps) {
			const { active } = await read();
			for (const a of active.values()) {
				if (!activeCamps.has(a.campId) && a.expiresAtMs <= ctx.now())
					await this.release(a);
			}
		},
		head: (owner) => provider.head(owner),
		observe: (a) => provider.observe(a),
		async publishIfCurrent(a) {
			const { active } = await read();
			return (
				digestOf(active.get(a.campId)) === digestOf(a) &&
				ctx.now() < a.expiresAtMs &&
				provider.publishIfCurrent(a)
			);
		},
		async inventory(owner) {
			const { active } = await read();
			return [...active.values()].filter(
				(a) =>
					a.tenant === owner.tenant &&
					a.pull === owner.pull &&
					a.repository === owner.repository &&
					a.sourceCampId === owner.sourceCampId,
			);
		},
		async reserve(a, limit) {
			for (let i = 0; i < 8; i++) {
				const { active, closed, revision } = await read();
				const found = active.get(a.campId);
				if (closed.has(a.campId) || ctx.now() >= a.expiresAtMs)
					return "conflict";
				if (found) {
					if (digestOf(found) !== digestOf(a)) return "conflict";
				} else {
					let remaining = limit;
					if (!Number.isSafeInteger(remaining)) return "over-budget";
					for (const other of active.values()) {
						if (
							other.hostname === a.hostname ||
							other.dataNamespace === a.dataNamespace ||
							other.credentialNamespace === a.credentialNamespace ||
							(other.repository === a.repository &&
								other.pull === a.pull &&
								other.sourceCampId === a.sourceCampId &&
								other.commit === a.commit)
						)
							return "conflict";
						remaining -= other.ceilingMicros;
					}
					if (a.ceilingMicros > remaining) return "over-budget";
					if (!(await record(a, opened, revision))) continue;
				}
				await provider.bindSynthetic(a);
				const actual = (await read()).active.get(a.campId);
				if (!actual || digestOf(actual) !== digestOf(a)) {
					if ((await provider.release(a)) !== "released")
						throw new Error("Late preview binding requires reconciliation");
					return "conflict";
				}
				return "reserved";
			}
			return "conflict";
		},
		async release(a) {
			for (let i = 0; i < 8; i++) {
				const { active, closed, revision } = await read();
				if (closed.has(a.campId)) return "released";
				if (digestOf(active.get(a.campId)) !== digestOf(a))
					throw new Error("Preview ownership mismatch");
				if ((await provider.release(a)) !== "released") return "draining";
				if (await record(a, ended, revision)) return "released";
			}
			return "draining";
		},
	};
}
