import {
	type Clock,
	createJournal,
	type FakeStore,
	T0,
	TENANT,
} from "../journal.js";

export {
	asCamp,
	asReconciler,
	type Clock,
	createClock,
	type FakeStore,
	T0,
	TENANT,
} from "../journal.js";

/* oxlint-disable anti-slop/no-conditional-empty-object-spread, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion -- SAFETY: test fixtures brand ids minted by the fake journal, build partial generated records, and read controlled JSON fixtures at the test boundary. */
import { create, fromJson, toJson } from "@bufbuild/protobuf";
import {
	createResolvedDeploymentSet,
	type DeploymentPlan,
	type ResolvedDeploymentSet,
} from "@hobo/control-plane";
import type { EventEnvelope, EventPosition, JsonObject } from "@hobo/core";
import {
	CampManagement,
	type ReconcileObservationRecord,
	ReconcileObservationRecordSchema,
	ReconcileStatus,
	type ResourceObservation,
	ResourceObservationSchema,
	SetOrigin,
	type SetRecord,
	SetRecordSchema,
} from "../../src/_generated/cd_pb.js";
import { CD_EVENTS, CD_STREAMS } from "../../src/events.js";
import type {
	CdContext,
	DesiredStateChange,
	DesiredStateReader,
	OtelMetricPoint,
	RealizeInput,
	Realizer,
	SetId,
	TelemetrySink,
} from "../../src/ports.js";

export function ctxAt(clock: Clock, signal?: AbortSignal): CdContext {
	return {
		tenant: TENANT,
		principal: { kind: "service", id: "test" },
		now: clock.now,
		...(signal ? { signal } : {}),
	};
}

export function createFakeStore(clock: Clock): FakeStore {
	return createJournal(clock, "reconcile");
}

export type ResourceSpec = Readonly<{
	name: string;
	port?: string;
	provider?: string;
	deps?: readonly string[];
	version?: string;
	retain?: string;
}>;

export function resolvedFor(
	campId: string,
	resources: readonly ResourceSpec[],
): ResolvedDeploymentSet {
	const plan: DeploymentPlan = {
		schema: "hobo.deployment-plan/v1",
		resources: resources.map((r) => ({
			name: r.name,
			port: r.port ?? "compute",
			provider: r.provider ?? "fake",
			deps: [...(r.deps ?? [])],
			realizationParameters: {
				version: r.version ?? "1",
				...(r.retain ? { "hobo.cd/retain": r.retain } : {}),
			},
		})),
		dependencyOrder: resources.map((r) => r.name),
		objective: "test",
	};
	return createResolvedDeploymentSet({
		tenant: TENANT,
		environment: "prod",
		campId,
		plan,
		matches: [],
		gatekeeper: {
			decision: "allow",
			gatekeeperDecisionId: "gate-1",
			obligations: [],
			decidedAt: new Date(T0).toISOString(),
		},
	});
}

export function setFor(
	campId: string,
	resolved: ResolvedDeploymentSet,
	n: number,
	origin: SetOrigin = SetOrigin.PROMOTION,
): SetRecord {
	return create(SetRecordSchema, {
		schemaVersion: "hobo.cd.set/v1",
		setId: `set_${campId.replace(/[^a-z0-9]/g, "")}${String(n).padStart(8, "0")}`,
		tenant: TENANT,
		environment: "prod",
		campId,
		planHash: resolved.planHash,
		contentHash: resolved.contentHash,
		gateDecisionId: `gate-${n}`,
		origin,
		resolvedSetDigest: resolved.contentHash,
		resolvedSetBytes: 1n,
		createdAt: new Date(T0 + n).toISOString(),
	});
}

export type FakeDesired = DesiredStateReader & {
	readonly blobs: Map<string, ResolvedDeploymentSet>;
	publish(
		set: SetRecord,
		resolved: ResolvedDeploymentSet | undefined,
		management?: CampManagement,
	): Promise<void>;
};

export function createFakeDesired(
	store: FakeStore,
	observeFields: readonly string[] = [],
): FakeDesired {
	const blobs = new Map<string, ResolvedDeploymentSet>();
	const sets = new Map<string, SetRecord>();
	async function publish(
		set: SetRecord,
		resolved: ResolvedDeploymentSet | undefined,
		management = CampManagement.MANAGED,
	) {
		if (resolved) blobs.set(set.resolvedSetDigest, resolved);
		sets.set(set.setId, set);
		const stream = CD_STREAMS.campSpec(set.campId);
		const head = store.getStreamHead?.(stream);
		await store.append(
			stream,
			[
				{
					type: CD_EVENTS.SetCreated,
					data: { set: toJson(SetRecordSchema, set) as JsonObject, management },
				},
			],
			{
				expectedSeq: head?.revision ?? 0,
				actor: { kind: "service", id: "promotion" },
				tenant: TENANT,
			},
		);
	}
	const reader: FakeDesired = {
		blobs,
		publish,
		async current(campId) {
			let out: SetRecord | undefined;
			for await (const e of store.read(CD_STREAMS.campSpec(campId)))
				out = fromJson(SetRecordSchema, (e.data as JsonObject).set ?? null);
			return out;
		},
		async get(setId: SetId) {
			return sets.get(setId);
		},
		async history() {
			return [];
		},
		async resolved(set) {
			const blob = blobs.get(set.resolvedSetDigest);
			if (!blob)
				throw new Error(
					`resolved-set-missing: no blob ${set.resolvedSetDigest}`,
				);
			return blob;
		},
		async status() {
			return undefined;
		},
		async *changes(input): AsyncIterable<DesiredStateChange> {
			let cursor: EventPosition | undefined;
			while (!input.signal.aborted) {
				for await (const { position, event } of store.readAll(
					cursor === undefined ? {} : { after: cursor },
				)) {
					cursor = position;
					if (event.type !== CD_EVENTS.SetCreated) continue;
					const campId = input.campIds.find(
						(c) => CD_STREAMS.campSpec(c) === event.streamId,
					);
					if (campId === undefined) continue;
					if (input.after !== undefined && position <= input.after) continue;
					const data = event.data as JsonObject;
					yield {
						position,
						set: fromJson(SetRecordSchema, data.set ?? null),
						observeFields,
						management:
							(data.management as CampManagement | undefined) ??
							CampManagement.MANAGED,
					};
					if (input.signal.aborted) return;
				}
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, 5);
					input.signal.addEventListener(
						"abort",
						() => {
							clearTimeout(timer);
							resolve();
						},
						{ once: true },
					);
				});
			}
		},
	};
	return reader;
}

export type TargetResource = {
	hash: string;
	kind: string;
	classification: string;
	attributes: Record<string, string>;
	driftKind: string;
	retained: string[];
};

export type FakeRealizer = Realizer & {
	readonly target: Map<string, TargetResource>;
	appliedSetId: string;
	converges: number;
	observes: number;
	mutatingCalls: string[];
	lastKeep: readonly string[];
	stuck: Set<string>;
	crashAfterApply: boolean;
	failConverge?: string | undefined;
	ignoreKeep: boolean;
};

function resourceHash(
	r: ResolvedDeploymentSet["plan"]["resources"][number],
): string {
	return `${r.port}:${String(r.realizationParameters?.version ?? "")}`;
}

export function createFakeRealizer(
	opts: { classification?: Readonly<Record<string, string>> } = {},
): FakeRealizer {
	const realizer: FakeRealizer = {
		target: new Map(),
		appliedSetId: "",
		converges: 0,
		observes: 0,
		mutatingCalls: [],
		lastKeep: [],
		stuck: new Set(),
		crashAfterApply: false,
		ignoreKeep: false,
		async converge(input: RealizeInput, _ctx: CdContext) {
			realizer.converges += 1;
			if (realizer.failConverge) throw new Error(realizer.failConverge);
			const keep = new Set(
				(input as RealizeInput & { keep?: readonly string[] }).keep ?? [],
			);
			realizer.lastKeep = [...keep];
			const declared = new Set(
				input.resolved.plan.resources.map((r) => r.name),
			);
			for (const r of input.resolved.plan.resources) {
				const existing = realizer.target.get(r.name);
				const hash = resourceHash(r);
				if (realizer.stuck.has(r.name) && existing) continue;
				if (existing && existing.hash === hash && existing.driftKind === "")
					continue;
				realizer.mutatingCalls.push(`apply:${r.name}`);
				realizer.target.set(r.name, {
					hash,
					kind: r.port,
					classification: opts.classification?.[r.name] ?? "",
					attributes: existing?.attributes ?? {},
					driftKind: "",
					retained: [],
				});
			}
			for (const name of Array.from(realizer.target.keys())) {
				if (declared.has(name)) continue;
				if (keep.has(name) && !realizer.ignoreKeep) continue;
				realizer.mutatingCalls.push(`delete:${name}`);
				realizer.target.delete(name);
			}
			realizer.appliedSetId = input.desired.setId;
			if (realizer.crashAfterApply) {
				realizer.crashAfterApply = false;
				throw new Error("process crashed after execute");
			}
			return realizer.observe(input, _ctx);
		},
		async observe(input: RealizeInput) {
			realizer.observes += 1;
			const resources: ResourceObservation[] = [];
			let converged = realizer.appliedSetId === input.desired.setId;
			for (const r of input.resolved.plan.resources) {
				const t = realizer.target.get(r.name);
				if (!t || t.hash !== resourceHash(r)) {
					converged = false;
				}
			}
			for (const [name, t] of realizer.target) {
				resources.push(
					create(ResourceObservationSchema, {
						resource: name,
						physicalId: `phys-${name}`,
						outputsHash: t.hash,
						healthy: true,
						driftKind: t.driftKind,
						kind: t.kind,
						classification: t.classification,
						attributes: { ...t.attributes },
						retained: [...t.retained],
					}),
				);
			}
			const drifted = resources.some((r) => r.driftKind !== "");
			return create(ReconcileObservationRecordSchema, {
				setId: realizer.appliedSetId,
				status: converged
					? drifted
						? ReconcileStatus.DRIFTED
						: ReconcileStatus.CONVERGED
					: ReconcileStatus.CONVERGING,
				resources,
			});
		},
	};
	return realizer;
}

export type RecordingSink = TelemetrySink & {
	readonly points: OtelMetricPoint[];
};

export function createRecordingSink(): RecordingSink {
	const points: OtelMetricPoint[] = [];
	return {
		points,
		async spans() {},
		async metrics(batch) {
			points.push(...batch);
		},
	};
}

export function statusEvents(
	store: FakeStore,
	campId: string,
): readonly EventEnvelope[] {
	return store.log
		.filter((e) => e.event.streamId === CD_STREAMS.campStatus(campId))
		.map((e) => e.event);
}

export function observationOf(
	event: EventEnvelope,
): ReconcileObservationRecord {
	return fromJson(
		ReconcileObservationRecordSchema,
		(event.data as JsonObject).observation ?? null,
	);
}
