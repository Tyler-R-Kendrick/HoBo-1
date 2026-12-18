import {
	createCipheriv,
	createDecipheriv,
	createHash,
	type KeyObject,
	randomBytes,
} from "node:crypto";
import { create, toBinary } from "@bufbuild/protobuf";
import type { KeyStore, SignedEnvelope } from "@hobo/fleet-core";
import { parseWorkerRecoveryPoint } from "../_generated/cue/data_models/parse.js";
import type { WorkerRecoveryPoint } from "../_generated/cue/data_models/types.js";
import { WorkerRecoveryPointSchema } from "../_generated/worker_release_pb.js";
import {
	decodeAgentState,
	emptyAgentState,
	encodeAgentState,
} from "./state.js";

const MAX_BYTES = 8 * 1024 * 1024;
function binding(point: WorkerRecoveryPoint) {
	return Buffer.concat([
		Buffer.from(`${WorkerRecoveryPointSchema.typeName}\0`),
		toBinary(
			WorkerRecoveryPointSchema,
			create(WorkerRecoveryPointSchema, point),
		),
	]);
}

function hash(snapshot: Uint8Array) {
	return createHash("sha256").update(snapshot).digest("hex");
}

export async function snapshotFleetWorker(
	store: KeyStore,
	scope: Omit<WorkerRecoveryPoint, "snapshotDigest">,
	key: KeyObject,
) {
	const { seenOrderIds, lastSequence, pendingReceipts } =
		await store.readState();
	const plaintext = Buffer.from(
		encodeAgentState({
			...emptyAgentState(),
			seenOrderIds,
			lastSequence,
			pendingReceipts,
		}),
	);
	if (plaintext.length > MAX_BYTES)
		throw new Error("worker snapshot limit exceeded");
	const point = parseWorkerRecoveryPoint({
		...scope,
		snapshotDigest: hash(plaintext),
	});
	const nonce = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(binding(point));
	const sealed = Buffer.concat([
		nonce,
		cipher.update(plaintext),
		cipher.final(),
		cipher.getAuthTag(),
	]);
	return { point, sealed };
}

export interface WorkerRestorePorts {
	nowMs(): number;
	maxAgeMs: number;
	reconcile(receipt: SignedEnvelope): Promise<boolean>;
	installIfFenced(
		point: Readonly<WorkerRecoveryPoint>,
		projection: Pick<
			Awaited<ReturnType<KeyStore["readState"]>>,
			"seenOrderIds" | "lastSequence"
		>,
	): Promise<boolean>;
}

export async function restoreFleetWorker(
	value: WorkerRecoveryPoint,
	sealed: Uint8Array,
	key: KeyObject,
	ports: WorkerRestorePorts,
) {
	const point = parseWorkerRecoveryPoint(value);
	const started = ports.nowMs();
	const ageMs = started - point.capturedAt;
	if (
		!Number.isSafeInteger(ports.maxAgeMs) ||
		ports.maxAgeMs < 0 ||
		!Number.isSafeInteger(ageMs) ||
		ageMs < 0 ||
		ageMs > ports.maxAgeMs ||
		sealed.byteLength < 28 ||
		sealed.byteLength > MAX_BYTES + 28
	)
		throw new Error("worker recovery point refused");
	const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
	decipher.setAAD(binding(point));
	decipher.setAuthTag(sealed.subarray(-16));
	const plaintext = Buffer.concat([
		decipher.update(sealed.subarray(12, -16)),
		decipher.final(),
	]);
	if (hash(plaintext) !== point.snapshotDigest)
		throw new Error("worker snapshot mismatch");
	const state = decodeAgentState(plaintext.toString("utf8"));
	if (
		state.generation !== 0 ||
		state.trust ||
		state.pendingRefreshNonce ||
		encodeAgentState(state) !== plaintext.toString("utf8")
	)
		throw new Error("unexpected worker authority");
	for (const receipt of state.pendingReceipts) {
		if ((await ports.reconcile(receipt)) !== true)
			throw new Error("worker receipt unresolved");
	}
	const { seenOrderIds, lastSequence } = state;
	const now = ports.nowMs();
	if (
		!Number.isSafeInteger(now) ||
		now < started ||
		now - point.capturedAt > ports.maxAgeMs ||
		(await ports.installIfFenced(point, { seenOrderIds, lastSequence })) !==
			true
	)
		throw new Error("worker recovery fenced");
	return {
		ageMs,
		elapsedMs: ports.nowMs() - started,
		orders: seenOrderIds.length,
		receipts: state.pendingReceipts.length,
	};
}
