import { createHash, type KeyObject, verify } from "node:crypto";
import { create, toJsonString } from "@bufbuild/protobuf";
import {
	parseWorkerInventory,
	parseWorkerProvenance,
	parseWorkerRelease,
} from "../_generated/cue/data_models/parse.js";
import type {
	WorkerComponent,
	WorkerProvenance,
	WorkerRelease,
} from "../_generated/cue/data_models/types.js";
import {
	WorkerInventorySchema,
	WorkerProvenanceSchema,
} from "../_generated/worker_release_pb.js";
import { type WorkerBundle, workerReleaseBytes } from "./release.js";

export type WorkerBuild = Readonly<
	Pick<
		WorkerRelease,
		"version" | "revision" | "platform" | "arch" | "nodeMajor"
	> &
		Pick<WorkerProvenance, "builder" | "recipeDigest" | "lockDigest"> & {
			module: string;
			components: readonly WorkerComponent[];
		}
>;

export interface WorkerReleaseApproval {
	readonly manifestDigest: string;
	readonly issuer: KeyObject;
	sign(bytes: Uint8Array): Promise<Uint8Array>;
}

function digest(bytes: string | Uint8Array) {
	return createHash("sha256").update(bytes).digest("hex");
}

function inventoryText(build: WorkerBuild, artifactDigest: string) {
	if (!Array.isArray(build.components) || build.components.length > 16384)
		throw new Error("invalid worker inventory");
	const { components } = parseWorkerInventory({ components: build.components });
	const rows = new Map<string, WorkerComponent>();
	let included = false;
	for (const component of components) {
		const { name, version, license, digest } = component;
		const key = `${name}@${version}`;
		if (
			rows.has(key) ||
			["UNKNOWN", "UNLICENSED", "NOASSERTION", "NONE"].includes(
				license.toUpperCase(),
			)
		)
			throw new Error("unresolved worker inventory");
		if (version === build.version && digest === artifactDigest) included = true;
		rows.set(key, component);
	}
	if (!included) throw new Error("worker missing from inventory");
	const ordered = [...rows]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([, row]) => row);
	return toJsonString(
		WorkerInventorySchema,
		create(WorkerInventorySchema, { components: ordered }),
	);
}

export function prepareWorkerRelease(input: WorkerBuild) {
	const build = structuredClone(input);
	const {
		module,
		version,
		revision,
		platform,
		arch,
		nodeMajor,
		builder,
		recipeDigest,
		lockDigest,
	} = build;
	if (
		!module ||
		module.length > 64 * 1024 * 1024 ||
		Buffer.byteLength(module) > 64 * 1024 * 1024 ||
		Buffer.from(module).toString("utf8") !== module ||
		!module.trim() ||
		module.includes("\0")
	)
		throw new Error("invalid worker module");
	const artifactDigest = digest(module);
	const inventory = inventoryText(build, artifactDigest);
	const inventoryDigest = digest(inventory);
	const metadata = parseWorkerProvenance({
		builder,
		recipeDigest,
		lockDigest,
		revision,
		artifactDigest,
		inventoryDigest,
	});
	const provenance = toJsonString(
		WorkerProvenanceSchema,
		create(WorkerProvenanceSchema, metadata),
	);
	const release = parseWorkerRelease({
		version,
		revision,
		platform,
		arch,
		nodeMajor,
		stateVersion: 1,
		artifactDigest,
		inventoryDigest,
		provenanceDigest: digest(provenance),
	});
	return Object.freeze({
		module,
		inventory,
		provenance,
		release,
		manifestDigest: digest(workerReleaseBytes(release)),
	});
}

export async function assembleWorkerRelease(
	input: WorkerBuild,
	approval: WorkerReleaseApproval,
): Promise<WorkerBundle> {
	const { issuer, manifestDigest } = approval;
	const candidate = prepareWorkerRelease(input);
	if (
		issuer.type !== "public" ||
		issuer.asymmetricKeyType !== "ed25519" ||
		manifestDigest !== candidate.manifestDigest
	)
		throw new Error("worker candidate not approved");
	const bytes = workerReleaseBytes(candidate.release);
	const signature = new Uint8Array(await approval.sign(new Uint8Array(bytes)));
	if (signature.byteLength !== 64 || !verify(null, bytes, issuer, signature))
		throw new Error("worker candidate verification failed");
	return Object.freeze({
		...candidate,
		get signature() {
			return signature.slice();
		},
	});
}
