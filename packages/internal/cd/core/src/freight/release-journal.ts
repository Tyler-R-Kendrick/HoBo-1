import { clone, create } from "@bufbuild/protobuf";
import type { EventPosition } from "@hobo/core";
import {
	containsProviderCredential,
	EMBEDDED_ACCESS_CREDENTIAL,
} from "@hobo/secrets-locators/credential-patterns";
import {
	type FreightManifestRecord,
	FreightRecordSchema,
	type ReleaseBindingRecord,
	ReleaseBindingRecordSchema,
	type ReleaseRecord,
	type ReleaseRecordedRecord,
	ReleaseRecordedRecordSchema,
	type ReleaseWithdrawnRecord,
	ReleaseWithdrawnRecordSchema,
} from "../_generated/cd_pb.js";
import {
	checkReleaseRecordedRecord,
	checkReleaseWithdrawnRecord,
} from "../_generated/cue/release/parse.js";
import { parseDigest, sha256Digest } from "../artifacts/digest.js";
import { CD_EVENTS, CD_STREAMS } from "../events.js";
import type {
	CdAuthorizer,
	CdBase,
	CdContext,
	FreightLedger,
	Outcome,
} from "../ports.js";
import { body, decode, iso, principalName } from "./journal.js";
import { freightIdentity } from "./manifest.js";
import { refuse } from "./reasons.js";
import { parseRelease, releaseId } from "./release.js";

export type ReleaseSelection = Readonly<{
	release: ReleaseRecord;
	bindings: readonly ReleaseBindingRecord[];
	selection: Readonly<{ kind: "review" | "manifest"; ref: string }>;
}>;
export type ReleaseSelectionVerifier = (
	input: ReleaseSelection,
	ctx: CdContext,
) => Promise<boolean>;
export type ReleaseView = ReleaseRecordedRecord &
	Readonly<{ withdrawal?: ReleaseWithdrawnRecord }>;
export interface ReleaseLedger {
	record(
		input: ReleaseSelection,
		ctx: CdContext,
		intakeStartedAt?: number,
	): Promise<Outcome<ReleaseView>>;
	withdraw(
		id: string,
		reason: string,
		ctx: CdContext,
	): Promise<Outcome<ReleaseView>>;
	get(id: string, ctx: CdContext): Promise<ReleaseView | undefined>;
	list(app: string, ctx: CdContext): Promise<readonly ReleaseView[]>;
	isEligible(id: string, ctx: CdContext): Promise<boolean>;
}
type Dependencies = CdBase &
	Readonly<{
		freight: FreightLedger;
		authorizer: CdAuthorizer;
		verifySelection?: ReleaseSelectionVerifier | undefined;
		verifyNormalized?: (
			release: ReleaseRecord,
			memberKey: string,
			manifest: FreightManifestRecord,
			ctx: CdContext,
		) => Promise<boolean>;
	}>;
type State = {
	seq: number;
	record: ReleaseRecordedRecord;
	withdrawal?: ReleaseWithdrawnRecord;
};
const invalid = () =>
	refuse(
		"INTEGRITY_MISMATCH",
		"Release evidence does not match its members",
		"Verify the original Freight, scoped revision and evidence digests",
	);
const denied = () =>
	refuse(
		"APPROVAL_REQUIRED",
		"Release selection lacks authority",
		"Supply an authenticated manifest or a reviewed selection in this tenant",
	);
const conflict = () =>
	refuse(
		"CONFLICT",
		"Release label or member binding is already protected",
		"Review the existing release and choose a new version for changed content",
	);
const digest = (fields: string[]) =>
	sha256Digest(new TextEncoder().encode(JSON.stringify(fields)));
function stream(tenant: string, release: ReleaseRecord) {
	return CD_STREAMS.release(digest([tenant, release.app, release.version]));
}
function view(state: State): ReleaseView {
	const record = clone(ReleaseRecordedRecordSchema, state.record);
	return state.withdrawal
		? Object.assign(record, {
				withdrawal: clone(ReleaseWithdrawnRecordSchema, state.withdrawal),
			})
		: record;
}
function normalized(
	release: ReleaseRecord,
	bindings: readonly ReleaseBindingRecord[],
) {
	if (bindings.length !== release.members.length) return;
	const byKey = new Map(bindings.map((b) => [b.key, b]));
	const result: ReleaseBindingRecord[] = [];
	for (const member of release.members) {
		const b = byKey.get(member.key);
		if (
			!b ||
			b.evidenceRefs.length === 0 ||
			b.evidenceRefs.length > 64 ||
			b.evidenceRefs.some((r) => !parseDigest(r))
		)
			return;
		if (
			member.subject.case === "content"
				? !parseDigest(b.freightId)
				: b.freightId !== ""
		)
			return;
		result.push(
			create(ReleaseBindingRecordSchema, {
				key: b.key,
				freightId: b.freightId,
				evidenceRefs: [...new Set(b.evidenceRefs)].sort(),
			}),
		);
	}
	return result;
}
function joinEvidence(old: ReleaseRecordedRecord, next: ReleaseRecordedRecord) {
	let changed = false;
	for (const entry of next.bindings) {
		const previous = old.bindings.find((b) => b.key === entry.key);
		if (!previous || previous.freightId !== entry.freightId) return;
		const combined = [
			...new Set([...previous.evidenceRefs, ...entry.evidenceRefs]),
		].sort();
		if (combined.length > 64) return;
		changed ||= combined.length !== previous.evidenceRefs.length;
		entry.evidenceRefs = combined;
	}
	return changed ? next : old;
}
export function createReleaseLedger(deps: Dependencies): ReleaseLedger {
	const { store, tenant } = deps;
	const index = new Map<string, State>();
	const labels = new Map<string, string>();
	let position: EventPosition | undefined;
	let reading = Promise.resolve();

	async function update() {
		for await (const entry of store.readAll(
			position === undefined ? { tenant } : { tenant, after: position },
		)) {
			const { event } = entry;
			if (event.tenant !== tenant)
				throw new Error("Release projection received an unscoped event");
			if (
				event.type === CD_EVENTS.ReleaseRecorded ||
				event.type === CD_EVENTS.ReleaseEvidenceAttached
			) {
				if (!checkReleaseRecordedRecord(event.data).ok)
					throw new Error("Invalid release schema");
				const record = decode(ReleaseRecordedRecordSchema, event.data);
				const release = record?.release;
				if (
					!record ||
					!release ||
					!parseRelease(release).ok ||
					releaseId(release) !== record.releaseId ||
					stream(tenant, release) !== event.streamId ||
					!normalized(release, record.bindings)
				)
					throw new Error("Unreadable release record");
				const previous = index.get(record.releaseId);
				if (event.type === CD_EVENTS.ReleaseRecorded) {
					if (previous || labels.has(event.streamId) || event.seq !== 1)
						throw new Error("Conflicting release history");
					labels.set(event.streamId, record.releaseId);
					index.set(record.releaseId, { seq: event.seq, record });
				} else {
					if (
						!previous ||
						previous.withdrawal ||
						event.seq !== previous.seq + 1 ||
						!joinEvidence(previous.record, record)
					)
						throw new Error("Invalid evidence transition");
					previous.record.bindings = record.bindings;
					previous.seq = event.seq;
				}
			} else if (event.type === CD_EVENTS.ReleaseWithdrawn) {
				if (!checkReleaseWithdrawnRecord(event.data).ok)
					throw new Error("Invalid withdrawal schema");
				const withdrawal = decode(ReleaseWithdrawnRecordSchema, event.data);
				const previous = withdrawal && index.get(withdrawal.releaseId);
				if (
					!previous ||
					!withdrawal ||
					previous.withdrawal ||
					previous.seq + 1 !== event.seq ||
					labels.get(event.streamId) !== withdrawal.releaseId
				)
					throw new Error("Invalid withdrawal history");
				previous.withdrawal = withdrawal;
				previous.seq = event.seq;
			}
			position = entry.position;
		}
	}
	function refresh() {
		reading = reading.then(update, update);
		return reading;
	}
	async function usable(
		release: ReleaseRecord,
		bindings: readonly ReleaseBindingRecord[],
		ctx: CdContext,
	) {
		for (const member of release.members) {
			if (member.subject.case !== "content") continue;
			const binding = bindings.find((b) => b.key === member.key);
			if (!binding) return false;
			const streamId = CD_STREAMS.freight(binding.freightId);
			let found = false;
			for await (const { event } of store.readAll({
				tenant,
				filter: { streamId, type: CD_EVENTS.FreightRecorded },
			})) {
				const freight = decode(FreightRecordSchema, event.data);
				if (
					!freight?.manifest ||
					event.tenant !== tenant ||
					freight.manifest.bindle !== release.app ||
					freight.freightId !== binding.freightId
				)
					return false;
				const { freightId } = freightIdentity(freight.manifest);
				const subject = member.subject.value;
				if (
					freightId !== binding.freightId ||
					!(await deps.freight.isUsable(freightId))
				)
					return false;
				if (
					freight.manifest.artifacts.some((a) => a.name === "application.index")
				) {
					if (
						!deps.verifyNormalized ||
						!(await deps.verifyNormalized(
							release,
							member.key,
							freight.manifest,
							ctx,
						))
					)
						return false;
				} else if (
					!freight.manifest.artifacts.some((a) => a.digest === subject)
				)
					return false;
				found = true;
			}
			if (!found) return false;
		}
		return true;
	}
	const get = async (id: string, ctx: CdContext) => {
		if (ctx.tenant !== tenant) return;
		await refresh();
		const state = index.get(id);
		return state && view(state);
	};
	return {
		get,
		async list(app, ctx) {
			if (ctx.tenant !== tenant) return [];
			await refresh();
			return [...index.values()]
				.filter((s) => s.record.release?.app === app)
				.map(view);
		},
		async isEligible(id, ctx) {
			const state = await get(id, ctx);
			return (
				!!state?.release &&
				!state.withdrawal &&
				usable(state.release, state.bindings, ctx)
			);
		},
		async record(input, ctx, intakeStartedAt = deps.now()) {
			if (
				ctx.tenant !== tenant ||
				!deps.verifySelection ||
				!["review", "manifest"].includes(input.selection.kind) ||
				!parseDigest(input.selection.ref)
			)
				return denied();
			const parsed = parseRelease(input.release);
			if (!parsed.ok) return parsed;
			const release = parsed.value;
			const bindings = normalized(release, input.bindings);
			if (!bindings) return invalid();
			const id = releaseId(release);
			const key = stream(tenant, release);
			const selection = { ...input.selection };
			const auth = await deps.authorizer.authorize(
				"freight.record",
				{ freightId: id, bindle: release.app },
				ctx,
			);
			if (!auth.ok) return auth;
			if (
				auth.value.proposalOnly ||
				!(await deps.verifySelection({ release, bindings, selection }, ctx))
			)
				return denied();
			if (!(await usable(release, bindings, ctx))) return invalid();
			async function suppressed(seq: number) {
				const key = digest([
					tenant,
					id,
					String(seq),
					selection.kind,
					selection.ref,
				]);
				await store
					.append(
						"cd-release-duplicate-" + key,
						[
							{
								type: "telemetry.ReleaseDuplicateSuppressed",
								data: { releaseId: id },
								meta: { idempotencyKey: key },
							},
						],
						{ expectedSeq: 0, tenant, actor: ctx.principal },
					)
					.catch(() => undefined);
			}
			for (let attempt = 0; attempt < 4; attempt++) {
				await refresh();
				const current = index.get(id);
				if (current?.withdrawal)
					return refuse(
						"REVOKED",
						"Release withdrawn",
						"Select a different release",
					);
				if (!current && labels.has(key)) return conflict();
				const record = create(ReleaseRecordedRecordSchema, {
					releaseId: id,
					release,
					bindings: bindings.map((b) => clone(ReleaseBindingRecordSchema, b)),
					recordedAt: iso(deps.now()),
					recordedBy: principalName(ctx.principal),
				});
				if (current) {
					const merged = joinEvidence(current.record, record);
					if (!merged) return conflict();
					if (merged === current.record) {
						await suppressed(current.seq);
						return { ok: true, value: view(current) };
					}
				}
				const data = body(ReleaseRecordedRecordSchema, record);
				if (!checkReleaseRecordedRecord(data).ok) return invalid();
				const type = current
					? CD_EVENTS.ReleaseEvidenceAttached
					: CD_EVENTS.ReleaseRecorded;
				const idempotencyKey = digest([
					tenant,
					id,
					type,
					...record.bindings.map((b) =>
						JSON.stringify([b.key, b.freightId, b.evidenceRefs]),
					),
				]);
				ctx.signal?.throwIfAborted();
				try {
					const written = await store.append(
						key,
						[
							{
								type,
								data,
								meta: {
									idempotencyKey,
									selectionKind: selection.kind,
									...(Number.isSafeInteger(intakeStartedAt) &&
									intakeStartedAt >= 0 &&
									intakeStartedAt <= deps.now()
										? { intakeStartedAt }
										: undefined),
									selectionRef: selection.ref,
									decisionId: auth.value.decisionId,
								},
							},
						],
						{ expectedSeq: current?.seq ?? 0, actor: ctx.principal, tenant },
					);
					if (written.deduped[0]) await suppressed(written.deduped[0].seq);
				} catch {
					continue;
				}
				const result = await get(id, ctx);
				if (result && !result.withdrawal) return { ok: true, value: result };
			}
			return refuse(
				"CONFLICT",
				"Unable to confirm release write",
				"Read the current release before retrying",
			);
		},
		async withdraw(id, reason, ctx) {
			const text = reason.trim();
			if (
				!text ||
				text.length > 512 ||
				containsProviderCredential(text) ||
				EMBEDDED_ACCESS_CREDENTIAL.test(text) ||
				/[\r\n]/u.test(text)
			)
				return refuse(
					"INVALID_REASON",
					"Supply a short non-sensitive reason",
					"Remove credentials and control characters",
				);
			const prior = await get(id, ctx);
			if (!prior?.release) return denied();
			const auth = await deps.authorizer.authorize(
				"freight.yank",
				{ freightId: id, bindle: prior.release.app },
				ctx,
			);
			if (!auth.ok) return auth;
			if (auth.value.proposalOnly) return denied();
			const key = stream(tenant, prior.release);
			const withdrawal = create(ReleaseWithdrawnRecordSchema, {
				releaseId: id,
				reason: text,
				withdrawnBy: principalName(ctx.principal),
				withdrawnAt: iso(deps.now()),
			});
			for (let attempt = 0; attempt < 4; attempt++) {
				await refresh();
				const current = index.get(id);
				if (!current) return denied();
				if (current.withdrawal) return { ok: true, value: view(current) };
				ctx.signal?.throwIfAborted();
				try {
					await store.append(
						key,
						[
							{
								type: CD_EVENTS.ReleaseWithdrawn,
								data: body(ReleaseWithdrawnRecordSchema, withdrawal),
								meta: {
									idempotencyKey: digest([
										tenant,
										id,
										CD_EVENTS.ReleaseWithdrawn,
									]),
									decisionId: auth.value.decisionId,
								},
							},
						],
						{ expectedSeq: current.seq, actor: ctx.principal, tenant },
					);
				} catch {
					continue;
				}
				const result = await get(id, ctx);
				if (result?.withdrawal) return { ok: true, value: result };
			}
			return refuse(
				"CONFLICT",
				"Unable to confirm withdrawal",
				"Read the current release before retrying",
			);
		},
	};
}
