import {
	asCamp,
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

/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-conditional-empty-object-spread, anti-slop/no-unsafe-dictionary-type, anti-slop/no-unknown-parameters, anti-slop/no-known-value-widening -- SAFETY: test fixtures brand ids they mint, build partial generated records, and read controlled JSON at the test boundary. */
import { createHash } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import {
	createResolvedDeploymentSet,
	type DeploymentPlan,
	type ResolvedDeploymentSet,
} from "@hobo/control-plane";
import type { EventEnvelope, EventPosition, JsonObject } from "@hobo/core";
import {
	type CampClaimRecord,
	type CampConditionRecord,
	CampManagement,
	type CampSetRecord,
	type CampStatusRecord,
	CampStatusRecordSchema,
	type ComplianceRecord,
	type PostureFindingRecord,
	type PostureRemediationRecord,
	type RailDeliveryRecord,
	RailDeliveryRecordSchema,
	RailEnrollmentRecordSchema,
	SetOrigin,
	type SetRecord,
	SetRecordSchema,
	type SignalSource,
} from "../../src/_generated/cd_pb.js";
import { CD_EVENTS, CD_STREAMS } from "../../src/events.js";
import type {
	ArtifactStore,
	CampInventory,
	CampTopology,
	CampView,
	CdAction,
	CdAuthorizer,
	CdContext,
	DesiredStateChange,
	DesiredStateReader,
	Digest,
	OtelMetricPoint,
	OtelSpan,
	PostureService,
	RailDeliveryReader,
	TelemetrySink,
	TopologyReader,
} from "../../src/ports.js";

export function ctxAt(
	clock: Clock,
	principal: CdContext["principal"] = { kind: "user", id: "alice" },
): CdContext {
	return { tenant: TENANT, principal, now: clock.now };
}

export function createFakeStore(clock: Clock): FakeStore {
	return createJournal(clock, "feed");
}

// ── Artifacts, Sets and desired state ──────────────────────────────────────

export function createMemoryArtifacts(): ArtifactStore & {
	readonly blobs: Map<string, Uint8Array>;
} {
	const blobs = new Map<string, Uint8Array>();
	return {
		backend: "memory",
		blobs,
		async put(bytes, meta) {
			const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
			blobs.set(digest, bytes);
			return {
				name: meta.name,
				kind: meta.kind,
				mediaType: meta.mediaType,
				digest,
				size: BigInt(bytes.byteLength),
			} as never;
		},
		async get(digest) {
			return blobs.get(digest);
		},
		async has(digest) {
			return blobs.has(digest);
		},
		async *list() {
			for (const digest of blobs.keys()) yield digest as Digest;
		},
		async delete(digest) {
			blobs.delete(digest);
		},
	};
}

export function resolvedFor(
	campId: string,
	resources: readonly string[] = ["api"],
	padding = 0,
): ResolvedDeploymentSet {
	const plan: DeploymentPlan = {
		schema: "hobo.deployment-plan/v1",
		resources: resources.map((name) => ({
			name,
			port: "compute",
			provider: "fake",
			deps: [],
			realizationParameters: {
				version: "1",
				...(padding > 0 ? { padding: "x".repeat(padding) } : {}),
			},
		})),
		dependencyOrder: [...resources],
		objective: "test",
	} as DeploymentPlan;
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
		secretRefs: ["secretref://target/db-password"],
	});
}

export function blobOf(resolved: ResolvedDeploymentSet): Uint8Array {
	return new TextEncoder().encode(canonical(resolved));
}

function canonical(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	const object = value as Record<string, unknown>;
	return `{${Object.keys(object)
		.filter((k) => object[k] !== undefined)
		.sort()
		.map((k) => `${JSON.stringify(k)}:${canonical(object[k])}`)
		.join(",")}}`;
}

export type FakeDesired = DesiredStateReader & {
	publish(
		campId: string,
		resolved: ResolvedDeploymentSet,
		opts?: { storeBlob?: boolean; management?: CampManagement },
	): Promise<SetRecord>;
};

export function createFakeDesired(
	store: FakeStore,
	artifacts: ReturnType<typeof createMemoryArtifacts>,
): FakeDesired {
	const sets = new Map<string, SetRecord>();
	let n = 0;
	function changeOf(
		position: EventPosition,
		event: EventEnvelope,
	): DesiredStateChange {
		const data = event.data as { setId: string; management?: number };
		const set = sets.get(data.setId);
		if (!set) throw new Error(`unknown set ${data.setId}`);
		return {
			position,
			set,
			observeFields: [],
			management: data.management ?? CampManagement.MANAGED,
		};
	}
	const reader: FakeDesired = {
		async publish(campId, resolved, opts = {}) {
			n += 1;
			const bytes = blobOf(resolved);
			const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
			if (opts.storeBlob !== false) artifacts.blobs.set(digest, bytes);
			const set = create(SetRecordSchema, {
				schemaVersion: "hobo.cd.set/v1",
				setId: `set_${campId}_${n}`,
				tenant: TENANT,
				environment: "prod",
				campId,
				planHash: resolved.planHash,
				contentHash: resolved.contentHash,
				gateDecisionId: `gate-${n}`,
				origin: SetOrigin.PROMOTION,
				resolvedSetDigest: digest,
				resolvedSetBytes: BigInt(bytes.byteLength),
				createdAt: new Date(T0 + n).toISOString(),
			});
			sets.set(set.setId, set);
			const stream = CD_STREAMS.campSpec(campId);
			await store.append(
				stream,
				[
					{
						type: CD_EVENTS.SetCreated,
						data: {
							setId: set.setId,
							management: opts.management ?? CampManagement.MANAGED,
						},
					},
				],
				{
					expectedSeq: store.getStreamHead?.(stream)?.revision ?? 0,
					actor: { kind: "system", id: "test" },
					tenant: TENANT,
				},
			);
			return set;
		},
		async current(campId) {
			return [...(await reader.history(campId))].at(0);
		},
		async get(setId) {
			return sets.get(setId);
		},
		async history(campId, limit = 50) {
			const out: SetRecord[] = [];
			for await (const { event } of store.readAll({
				filter: { streamId: CD_STREAMS.campSpec(campId) },
			})) {
				const set = sets.get((event.data as { setId: string }).setId);
				if (set) out.unshift(set);
			}
			return out.slice(0, limit);
		},
		async resolved() {
			throw new Error("not used by the feed");
		},
		async status() {
			return undefined;
		},
		async *changes(input) {
			let after = input.after;
			for (;;) {
				for (const campId of input.campIds)
					for await (const { position, event } of store.readAll({
						filter: { streamId: CD_STREAMS.campSpec(campId) },
						...(after !== undefined ? { after } : {}),
					})) {
						after = position;
						yield changeOf(position, event);
					}
				if (input.signal.aborted) return;
				await new Promise<void>((resolve) => {
					const subs = input.campIds.map((campId) =>
						store.subscribe({ streamId: CD_STREAMS.campSpec(campId) }, () =>
							done(),
						),
					);
					const done = () => {
						for (const s of subs) s.unsubscribe();
						input.signal.removeEventListener("abort", done);
						resolve();
					};
					input.signal.addEventListener("abort", done, { once: true });
				});
				if (input.signal.aborted) return;
			}
		},
	};
	return reader;
}

// ── Inventory, Rails, authorizer, posture, topology, telemetry ────────────

export type Observed = Readonly<{
	campId: string;
	source: SignalSource;
	conditions: readonly CampConditionRecord[];
	claims: readonly CampClaimRecord[];
	principal: string;
}>;

export function createFakeInventory(
	sets: Readonly<Record<string, readonly string[]>>,
): CampInventory & {
	readonly observed: Observed[];
} {
	const observed: Observed[] = [];
	const view = (campId: string): CampView => ({
		topology: {
			campId: asCamp(campId),
			yardId: "yard-1",
			stationId: "station-1",
			provider: "fake",
			regions: ["eu-west-1"],
			envType: "prod",
			labels: {},
			management: CampManagement.MANAGED,
		},
		status: create(CampStatusRecordSchema, {
			campId,
			management: CampManagement.MANAGED,
		}),
	});
	return {
		observed,
		async status(campId) {
			return create(CampStatusRecordSchema, { campId });
		},
		async list(query) {
			const names = query?.campSets ?? Object.keys(sets);
			const ids = new Set(names.flatMap((name) => sets[name] ?? []));
			return [...ids].sort().map(view);
		},
		async observe(input, ctx) {
			observed.push({
				...input,
				principal: `${ctx.principal.kind}:${ctx.principal.id}`,
			});
			return {
				ok: true,
				value: create(CampStatusRecordSchema, { campId: input.campId }),
			};
		},
		async taint() {
			throw new Error("not used");
		},
		async untaint() {
			throw new Error("not used");
		},
		async manage() {
			throw new Error("not used");
		},
		async defineSet(set: CampSetRecord) {
			return { ok: true, value: set };
		},
		async sets() {
			return [];
		},
		async snapshot() {
			throw new Error("not used");
		},
		async tick() {},
	} satisfies CampInventory & { observed: Observed[] };
}

export function railWith(enrollment?: {
	separateApprovers: boolean;
	autoAcceptScopes?: readonly string[];
}): RailDeliveryRecord {
	return create(RailDeliveryRecordSchema, {
		railDigest: `sha256:${"a".repeat(64)}`,
		...(enrollment
			? {
					enrollment: create(RailEnrollmentRecordSchema, {
						separateApprovers: enrollment.separateApprovers,
						autoAcceptScopes: [...(enrollment.autoAcceptScopes ?? [])],
					}),
				}
			: {}),
	});
}

export function createFakeRails(rail?: RailDeliveryRecord): RailDeliveryReader {
	return {
		async forStation() {
			return rail;
		},
		async forCamp() {
			return rail;
		},
	};
}

export type Decision = Readonly<{
	action: CdAction;
	principal: string;
	subject: JsonObject;
}>;

export function createFakeAuthorizer(
	deny: readonly CdAction[] = [],
): CdAuthorizer & { readonly decisions: Decision[] } {
	const decisions: Decision[] = [];
	return {
		decisions,
		async authorize(action, subject, ctx) {
			decisions.push({
				action,
				principal: `${ctx.principal.kind}:${ctx.principal.id}`,
				subject,
			});
			if (deny.includes(action))
				return {
					ok: false,
					reasons: [
						{
							code: "policy-denied",
							message: `${action} denied`,
							remediation: "ask",
							subject: action,
						} as never,
					],
				};
			return {
				ok: true,
				value: {
					decisionId: `dec-${decisions.length}`,
					proposalOnly: ctx.principal.kind === "agent",
				},
			};
		},
	};
}

export function createFakePosture(
	fields: readonly string[] = [],
): PostureService {
	return {
		async compliance(): Promise<readonly ComplianceRecord[]> {
			return [];
		},
		async observeFields() {
			return fields;
		},
		async conflicts(): Promise<readonly PostureFindingRecord[]> {
			return [];
		},
		async remediations(): Promise<readonly PostureRemediationRecord[]> {
			return [];
		},
		async tick() {},
	};
}

export function createFakeTopology(
	campIds: readonly string[],
	observeOnly: readonly string[] = [],
): TopologyReader {
	const camp = (campId: string): CampTopology => ({
		campId: asCamp(campId),
		yardId: "yard-1",
		stationId: "station-1",
		provider: "fake",
		regions: ["eu-west-1"],
		envType: "prod",
		labels: {},
		management: observeOnly.includes(campId)
			? CampManagement.OBSERVE_ONLY
			: CampManagement.MANAGED,
	});
	return {
		async camps() {
			return campIds.map(camp);
		},
		async camp(campId) {
			return campIds.includes(campId) ? camp(campId) : undefined;
		},
	};
}

export function createRecordingTelemetry(): TelemetrySink & {
	readonly points: OtelMetricPoint[];
	readonly spanLog: OtelSpan[];
} {
	const points: OtelMetricPoint[] = [];
	const spanLog: OtelSpan[] = [];
	return {
		points,
		spanLog,
		async spans(spans) {
			spanLog.push(...spans);
		},
		async metrics(batch) {
			points.push(...batch);
		},
	};
}

export function statusOf(campId: string): CampStatusRecord {
	return create(CampStatusRecordSchema, { campId });
}
