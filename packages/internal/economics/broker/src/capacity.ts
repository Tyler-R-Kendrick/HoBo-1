import { create, fromBinary, toBinary, toJson } from "@bufbuild/protobuf";
import { isJsonNumber } from "@hobo/core/json";
import { openSqlite, type SqliteOutputValue } from "@hobo/core/sqlite";
import {
	parseCapacityDemand,
	parseCapacitySupply,
} from "./_generated/cue/capacity/parse.js";
import type {
	CapacityDemand,
	CapacitySupply,
	CapacityVector,
} from "./_generated/cue/capacity/types.js";
import {
	CapacityDemandSchema,
	CapacitySupplySchema,
} from "./_generated/shared_capacity_pb.js";
import type { HoboBroker } from "./broker.js";
import type { ResolutionReceipt } from "./types.js";

export type { CapacityDemand, CapacitySupply, CapacityVector };

const remedy = {
	cpuMilli: "Reduce requested CPU or add processor capacity.",
	memoryMib: "Wait for another job to finish or increase memory.",
	serviceSlots: "Stop an unused service or raise the service limit.",
	storageMib: "Expand storage or retire an unused volume after backup.",
} satisfies Record<keyof CapacityVector, string>;
const dimensions = Object.keys(remedy) as (keyof CapacityVector)[];

function reserved(demand: CapacityDemand) {
	if (demand.phase === "running") return demand.resources;
	return {
		cpuMilli: 0,
		memoryMib: 0,
		serviceSlots: 0,
		storageMib: demand.resources.storageMib,
	};
}

function estimates(d: CapacityDemand) {
	const retained = d.retainedMicros;
	const price = (compute?: number) =>
		compute === undefined || retained === undefined ? null : compute + retained;
	return {
		running: price(d.runningMicros),
		idle: price(d.idleMicros),
		stopped: retained ?? null,
		continuesBilling:
			"Retained disk, backups and fixed plan charges continue until released.",
	};
}

function total(holds: readonly CapacityDemand[]) {
	const sum = { cpuMilli: 0, memoryMib: 0, serviceSlots: 0, storageMib: 0 };
	for (const hold of holds) {
		const resources = reserved(hold);
		for (const k of dimensions) {
			sum[k] += resources[k];
			if (!Number.isSafeInteger(sum[k]))
				throw new RangeError("Reservation total exceeds exact range");
		}
	}
	return sum;
}

function assess(
	s: CapacitySupply,
	holds: readonly CapacityDemand[],
	next: CapacityDemand,
) {
	const current = holds.find(
		(h) => h.environment === next.environment && h.workload === next.workload,
	);
	const others = holds.filter((h) => h !== current);
	const proposed = total([...others, next]);
	const used = total(holds);
	const blocking = dimensions.find(
		(k) => proposed[k] > s.usable[k] && proposed[k] > used[k],
	);
	const fault = dimensions.find((k) => proposed[k] > s.usable[k]);
	const safe = !(next.statefulWriter || next.activeJob);
	const canWake = s.canWake && (!next.scheduled || s.scheduledWake);
	const canSleep = safe && s.canSleep && canWake;
	function refusal() {
		if (
			current &&
			dimensions.some((k) => current.resources[k] !== next.resources[k])
		)
			return "Release the old workload after confirming teardown before changing its reservation.";
		if (
			current &&
			(current.activeJob !== next.activeJob ||
				current.statefulWriter !== next.statefulWriter ||
				current.scheduled !== next.scheduled)
		)
			return "Reconcile workload capabilities before changing this reservation.";
		if (next.phase !== "running" && !safe)
			return "Drain active jobs and fence writers before stopping.";
		if (next.phase === "idle" && !canSleep)
			return "Keep this workload running until sleep and wake are both supported.";
		if (next.phase === "running" && current?.phase === "idle" && !canWake)
			return "Restore wake support before resuming.";
		if (blocking) return remedy[blocking];
		if (fault && (!current || next.phase === "running")) return remedy[fault];
		return undefined;
	}
	const reason = refusal();
	const byEnvironment = new Map<string, CapacityDemand[]>([
		[next.environment, []],
	]);
	for (const hold of holds) {
		const group = byEnvironment.get(hold.environment) ?? [];
		group.push(hold);
		byEnvironment.set(hold.environment, group);
	}
	const environments = [...byEnvironment.keys()].sort().map((environment) => {
		const group = byEnvironment.get(environment) ?? [];
		const previous = total(group);
		return {
			environment,
			reserved: previous,
			proposed:
				environment === next.environment
					? total([...group.filter((h) => h !== current), next])
					: previous,
		};
	});
	return {
		admitted: reason === undefined,
		reason,
		firstLimit: blocking ?? fault,
		usable: s.usable,
		used,
		proposed,
		environments,
		canSleep,
		canWake,
		usdMicrosPerHour: estimates(next),
	};
}

function bytes(value: SqliteOutputValue | undefined) {
	if (!(value instanceof Uint8Array))
		throw new Error("Invalid capacity journal");
	return value;
}

export function openLaunchCapacity(
	path: string,
	providerId: string,
	reconciled?: (
		environment: string,
		workload: string,
		submissionRevision: number,
	) => boolean,
) {
	if (!path || path === ":memory:" || !providerId.trim())
		throw new Error("A durable provider capacity pool is required");
	const db = openSqlite(path, { timeout: 5000 });
	try {
		db.exec(`CREATE TABLE IF NOT EXISTS capacity_events(
 revision INTEGER PRIMARY KEY AUTOINCREMENT,
 provider TEXT NOT NULL,environment TEXT NOT NULL,workload TEXT NOT NULL,body BLOB
 ) STRICT;
 CREATE TABLE IF NOT EXISTS capacity_dispatches(revision INTEGER PRIMARY KEY REFERENCES capacity_events(revision)) STRICT;
 CREATE INDEX IF NOT EXISTS capacity_scope ON capacity_events(provider,environment,workload,revision);`);
		if (
			!db
				.prepare("PRAGMA database_list")
				.all()
				.some((r) => r.name === "main" && r.file)
		)
			throw new Error("Missing durable capacity pool");
	} catch (error) {
		db.close();
		throw error;
	}
	function read() {
		const rows = db
			.prepare(`SELECT revision,environment,workload,body,capacity_dispatches.revision AS submitting FROM capacity_events
 LEFT JOIN capacity_dispatches USING(revision) WHERE revision IN (
 SELECT MAX(revision) FROM capacity_events WHERE provider=? GROUP BY environment,workload
 ) ORDER BY revision DESC`)
			.all(providerId);
		const supply = rows.find((r) => r.environment === "");
		const revision = rows[0]?.revision ?? 0;
		if (!isJsonNumber(revision) || !Number.isSafeInteger(revision))
			throw new Error("Invalid capacity revision");
		const holds = rows
			.filter((r) => r.environment !== "" && r.body !== null)
			.map((r) => {
				const h = parseCapacityDemand(
					toJson(
						CapacityDemandSchema,
						fromBinary(CapacityDemandSchema, bytes(r.body)),
						{ alwaysEmitImplicit: true },
					),
				);
				if (h.environment !== r.environment || h.workload !== r.workload)
					throw new Error("Corrupt capacity reservation");
				return h;
			});
		return {
			revision,
			holds,
			pending(environment: string, workload: string) {
				const marker = rows.find(
					(row) => row.environment === environment && row.workload === workload,
				)?.submitting;
				if (marker === undefined || marker === null) return;
				if (!isJsonNumber(marker) || !Number.isSafeInteger(marker))
					throw new Error("Invalid submission revision");
				return marker;
			},
			supply:
				supply &&
				parseCapacitySupply(
					toJson(
						CapacitySupplySchema,
						fromBinary(CapacitySupplySchema, bytes(supply.body)),
						{ alwaysEmitImplicit: true },
					),
				),
		};
	}
	function write<T>(fn: (state: ReturnType<typeof read>) => T) {
		db.exec("BEGIN IMMEDIATE");
		try {
			const answer = fn(read());
			db.exec("COMMIT");
			return answer;
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
	}
	function append(
		environment: string,
		workload: string,
		body: Uint8Array | null,
	) {
		const revision = Number(
			db
				.prepare(
					"INSERT INTO capacity_events(provider,environment,workload,body) VALUES(?,?,?,?)",
				)
				.run(providerId, environment, workload, body).lastInsertRowid,
		);
		if (!Number.isSafeInteger(revision))
			throw new RangeError("Capacity revision exhausted");
		return revision;
	}
	function review(state: ReturnType<typeof read>, d: CapacityDemand) {
		if (!state.supply)
			throw new Error("Observe provider capacity before launch");
		const plan = assess(state.supply, state.holds, d);
		const pendingRevision = state.pending(d.environment, d.workload);
		return {
			...plan,
			pendingRevision,
			admitted: pendingRevision === undefined && plan.admitted,
			reason:
				pendingRevision === undefined
					? plan.reason
					: "Reconcile outstanding delivery before changing this workload.",
			revision: state.revision,
			generation: state.supply.generation,
		};
	}
	function reserve(
		input: CapacityDemand,
		revision: number,
		intent: "reserve" | "dispatch" | "quiescent",
	) {
		const d = parseCapacityDemand(input);
		return write((state) => {
			if (state.revision !== revision)
				throw new Error("Capacity changed. Review the latest reservations.");
			const plan = review(state, d);
			if (!plan.admitted) return plan;
			const running = state.holds.some(
				(h) =>
					h.environment === d.environment &&
					h.workload === d.workload &&
					h.phase === "running",
			);
			if (running && intent === "dispatch")
				throw new Error("Workload already running. Reconcile before retrying.");
			if (running && d.phase !== "running" && intent !== "quiescent")
				throw new Error("Confirm quiescence before freeing compute.");
			const committed = append(
				d.environment,
				d.workload,
				toBinary(CapacityDemandSchema, create(CapacityDemandSchema, d)),
			);
			if (intent === "dispatch")
				db.prepare("INSERT INTO capacity_dispatches(revision) VALUES(?)").run(
					committed,
				);
			return { ...plan, revision: committed };
		});
	}
	function finish(
		environment: string,
		workload: string,
		submissionRevision: number,
	) {
		return write((state) => {
			const hold = state.holds.find(
				(h) => h.environment === environment && h.workload === workload,
			);
			if (!hold || state.pending(environment, workload) !== submissionRevision)
				throw new Error("Delivery no longer pending");
			return append(
				environment,
				workload,
				toBinary(CapacityDemandSchema, create(CapacityDemandSchema, hold)),
			);
		});
	}
	return {
		observe(input: CapacitySupply) {
			const supply = parseCapacitySupply(input);
			return write((state) => {
				if (state.supply && state.supply.generation >= supply.generation)
					throw new Error("Stale provider capacity generation");
				return append(
					"",
					"",
					toBinary(CapacitySupplySchema, create(CapacitySupplySchema, supply)),
				);
			});
		},
		preview(input: CapacityDemand) {
			return review(read(), parseCapacityDemand(input));
		},
		reserve(input: CapacityDemand, revision: number) {
			return reserve(input, revision, "reserve");
		},
		confirmQuiescent(input: CapacityDemand, revision: number) {
			if (input.phase === "running")
				throw new Error("Expected idle or stopped state");
			return reserve(input, revision, "quiescent");
		},
		reconcileDelivery(
			environment: string,
			workload: string,
			submissionRevision: number,
		) {
			if (reconciled?.(environment, workload, submissionRevision) !== true)
				throw new Error(
					"Reconcile the broker outcome before clearing delivery",
				);
			return finish(environment, workload, submissionRevision);
		},
		releaseConfirmed(environment: string, workload: string, revision: number) {
			return write((state) => {
				if (state.revision !== revision)
					throw new Error("Capacity changed. Review the latest reservations.");
				if (state.pending(environment, workload) !== undefined)
					throw new Error("Delivery pending. Reconcile before release.");
				if (
					!state.holds.some(
						(h) => h.environment === environment && h.workload === workload,
					)
				)
					throw new Error("No matching reservation");
				return append(environment, workload, null);
			});
		},
		async deliver(
			broker: HoboBroker,
			receipt: ResolutionReceipt,
			input: CapacityDemand,
			revision: number,
		) {
			if (
				input.phase !== "running" ||
				receipt.requestId !== input.workload ||
				!receipt.placements.length ||
				receipt.placements.some((p) => p.providerId !== providerId)
			)
				throw new Error("Capacity does not match this delivery");
			const { environment, workload } = input;
			const plan = reserve(input, revision, "dispatch");
			if (!plan.admitted) return { plan };
			const delivery = await broker.deliver(receipt);
			const committed = finish(environment, workload, plan.revision);
			return { plan: { ...plan, revision: committed }, delivery };
		},
		close() {
			db.close();
		},
	};
}
