import type { EventEnvelope } from "@hobo/core";
import { planCompose } from "../../src/release/compose.js";
import {
	type ReleaseController,
	reconcileRelease,
} from "../../src/release/reconcile.js";
import { composeAuthority, composeSource } from "./compose-app.js";

export function releaseControllerFixture() {
	const history = new Map<string, EventEnvelope[]>();
	let fence = 0n;
	const created = new Set<string>();
	const released = new Set<string>();
	let active: string | null = null;
	let authorized = true;
	let unhealthy: string | undefined;
	let step = 0;
	let failure = -1;
	function fail() {
		if (++step === failure) throw new Error("interrupted");
	}
	const controller: ReleaseController = {
		actor: { kind: "service", id: "owner" },
		async authorize() {
			return authorized;
		},
		leases: {
			async acquire(key, { holderId }) {
				const fenceToken = ++fence;
				return {
					key,
					holderId,
					fenceToken,
					expiresAt: "2030-01-01T00:00:00.000Z",
					async revalidate() {
						if (fence !== fenceToken) throw new Error("superseded");
					},
					async release() {},
				};
			},
		},
		store: {
			async *read(key) {
				yield* history.get(key) ?? [];
			},
			async append(streamId, events, opts) {
				const rows = history.get(streamId) ?? [];
				if (opts.expectedSeq !== rows.length || opts.fenceToken !== fence)
					throw new Error("stale");
				const appended = events.map((e, i) => ({
					...e,
					data: e.data,
					id: String(rows.length + i),
					v: 1,
					streamId,
					seq: rows.length + i + 1,
					ts: "2026-01-01T00:00:00.000Z",
					tenant: opts.tenant,
					actor: opts.actor,
				}));
				history.set(streamId, rows.concat(appended));
				fail();
				return { streamId, appended, deduped: [] };
			},
		},
		driver: {
			async ensurePrivate(r, key) {
				created.add(r.port === "volume" ? r.name : `${key}:${r.name}`);
				fail();
			},
			async ready(r) {
				fail();
				return unhealthy !== r.name;
			},
			async publish(review, key, prior) {
				if (active !== prior) throw new Error("conflict");
				for (const r of review.plan.resources)
					if (r.port !== "volume" && !created.has(`${key}:${r.name}`))
						throw new Error("missing");
				active = key;
				fail();
			},
			async unpublish(_, key) {
				if (active !== key) throw new Error("conflict");
				active = null;
				fail();
			},
			async publication() {
				return active;
			},
			async removeOwned(r, key) {
				const id = `${key}:${r.name}`;
				if (key === active || r.port === "volume")
					throw new Error("unsafe cleanup");
				created.delete(id);
				released.add(id);
				fail();
			},
		},
	};
	const source = composeSource();
	function apply(
		generation = "one",
		expectedPublication: string | null = null,
		action: "apply" | "abort" | "retire" | "stop" = "apply",
		planHash = planCompose(JSON.stringify(source), composeAuthority).planHash,
	) {
		return reconcileRelease(
			controller,
			JSON.stringify(source),
			composeAuthority,
			{ planHash, generation, expectedPublication },
			action,
		);
	}
	return {
		controller,
		source,
		apply,
		created,
		released,
		active: () => active,
		history,
		at: (n: number) => {
			failure = n;
		},
		steps: () => step,
		deny: () => {
			authorized = false;
		},
		unhealthy: (id: string) => {
			unhealthy = id;
		},
	};
}
