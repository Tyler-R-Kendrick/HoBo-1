import type { JsonObject, JsonValue } from "@bufbuild/protobuf";
import { parseDigest } from "../artifacts/digest.js";
import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
} from "../freight/json.js";
import type { CdBase, CdContext, Digest } from "../ports.js";
import { previewCampIdFor } from "./ids.js";
import { digestOf, toJsonValue } from "./journal.js";

export type PreviewHead = Readonly<{
	repository: string;
	pr: number;
	revision: string;
	sourceCampId: string;
	cycle?: number;
}>;

export type PreviewLease = PreviewHead &
	Readonly<{
		id: Digest;
		campId: string;
		generation: number;
		planDigest: Digest;
		createOperationId: Digest;
		targetId: Digest;
		releaseId: Digest;
		memberKey: string;
		configDigest: Digest;
		settingsDigest: Digest;
		existingId: Digest | "";
		freightId: string;
		expiresAt: number;
		ttlMs: number;
		currency: string;
		budgetMinor: number;
		state: "opening" | "ready" | "closing" | "closed";
		owned: readonly Digest[];
		diff: Readonly<{
			previousRevision: string;
			settingsChanged: boolean;
			secretCount: number;
		}>;
	}>;

export function previewKey(tenant: string, head: PreviewHead) {
	const { repository, pr, revision, sourceCampId } = head;
	return digestOf([
		"preview.v1",
		tenant,
		repository,
		pr,
		revision,
		sourceCampId,
		...(head.cycle === undefined ? [] : [head.cycle]),
	]);
}

export function samePullRequest(a: PreviewHead, b: PreviewHead) {
	return (
		a.repository === b.repository &&
		a.pr === b.pr &&
		a.sourceCampId === b.sourceCampId
	);
}

export function safeHead(value: JsonValue): value is PreviewHead & JsonObject {
	return (
		isJsonObject(value) &&
		isJsonString(value.repository) &&
		/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}$/u.test(
			value.repository,
		) &&
		isJsonNumber(value.pr) &&
		Number.isSafeInteger(value.pr) &&
		value.pr > 0 &&
		(value.cycle === undefined ||
			(isJsonNumber(value.cycle) &&
				Number.isSafeInteger(value.cycle) &&
				value.cycle > 0)) &&
		isJsonString(value.revision) &&
		/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(value.revision) &&
		isJsonString(value.sourceCampId) &&
		/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,111}$/u.test(value.sourceCampId)
	);
}

const hash = (v: JsonValue | undefined) => isJsonString(v) && !!parseDigest(v);
const amount = (v: JsonValue | undefined) =>
	isJsonNumber(v) && Number.isSafeInteger(v) && v >= 0;

function validLease(
	value: JsonValue,
	tenant: string,
): value is PreviewLease & JsonObject {
	return (
		safeHead(value) &&
		value.id === previewKey(tenant, value) &&
		value.campId === previewCampIdFor(tenant, value.sourceCampId, value.id) &&
		amount(value.generation) &&
		hash(value.planDigest) &&
		hash(value.createOperationId) &&
		hash(value.targetId) &&
		hash(value.releaseId) &&
		isJsonString(value.memberKey) &&
		/^[a-z][a-z0-9-]{0,62}$/u.test(value.memberKey) &&
		hash(value.configDigest) &&
		hash(value.settingsDigest) &&
		(value.existingId === "" || hash(value.existingId)) &&
		isJsonString(value.freightId) &&
		/^[A-Za-z0-9._:-]{0,253}$/u.test(value.freightId) &&
		amount(value.expiresAt) &&
		amount(value.ttlMs) &&
		value.ttlMs !== 0 &&
		isJsonString(value.currency) &&
		/^[A-Z]{3}$/u.test(value.currency) &&
		amount(value.budgetMinor) &&
		(value.state === "opening" ||
			value.state === "ready" ||
			value.state === "closing" ||
			value.state === "closed") &&
		isJsonArray(value.owned) &&
		value.owned.every(hash) &&
		isJsonObject(value.diff) &&
		isJsonString(value.diff.previousRevision) &&
		/^(?:[0-9a-f]{40}|[0-9a-f]{64})?$/u.test(value.diff.previousRevision) &&
		(value.diff.settingsChanged === false ||
			value.diff.settingsChanged === true) &&
		amount(value.diff.secretCount)
	);
}

export function previewLeases(d: CdBase) {
	const stream = `cd-previews-${digestOf(d.tenant)}`;
	async function read() {
		const leases = new Map<Digest, PreviewLease>();
		let seq = 0;
		for await (const event of d.store.read(stream)) {
			if (
				event.seq !== ++seq ||
				event.tenant !== d.tenant ||
				event.v !== 1 ||
				event.type !== "release.PreviewLeaseChanged" ||
				!isJsonObject(event.data) ||
				!event.data.lease ||
				!validLease(event.data.lease, d.tenant) ||
				event.data.checksum !== digestOf(event.data.lease)
			)
				throw new Error("Invalid preview history");
			leases.set(event.data.lease.id, event.data.lease);
		}
		return { seq, leases };
	}
	async function change(
		id: Digest,
		ctx: CdContext,
		update: (
			existing: PreviewLease | undefined,
			leases: readonly PreviewLease[],
		) => PreviewLease | undefined,
	) {
		if (ctx.tenant !== d.tenant || !d.tenant) return undefined;
		for (let attempt = 0; attempt < 8; attempt++) {
			const { seq, leases } = await read();
			const prior = leases.get(id);
			const next = update(prior, [...leases.values()]);
			if (!next || next === prior) return next;
			const lease = toJsonValue(next);
			if (!validLease(lease, d.tenant) || lease.id !== id)
				throw new Error("Invalid preview reservation");
			try {
				await d.store.append(
					stream,
					[
						{
							type: "release.PreviewLeaseChanged",
							data: { lease, checksum: digestOf(lease) },
						},
					],
					{ expectedSeq: seq, tenant: d.tenant, actor: ctx.principal },
				);
				return next;
			} catch {
				if ((await read()).seq === seq)
					throw new Error("Preview journal unavailable");
			}
		}
		throw new Error("Preview journal busy");
	}
	return { read, change };
}
