import { createHash, type KeyObject, verify } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { create, toBinary } from "@bufbuild/protobuf";
import { parseWorkerRelease } from "../_generated/cue/data_models/parse.js";
import type { WorkerRelease } from "../_generated/cue/data_models/types.js";
import { WorkerReleaseSchema } from "../_generated/worker_release_pb.js";
import {
	prepareKeyDirectory,
	readPrivateFile,
	writePrivateFile,
} from "../keystore/directory.js";
import { installService } from "./index.js";

export interface WorkerBundle {
	release: WorkerRelease;
	signature: Uint8Array;
	module: string;
	inventory: string;
	provenance: string;
}

export function workerReleaseBytes(value: WorkerRelease) {
	const release = parseWorkerRelease(value);
	if (release.stateVersion !== 1) throw new Error("incompatible worker state");
	return Buffer.concat([
		Buffer.from(`${WorkerReleaseSchema.typeName}\0`),
		toBinary(WorkerReleaseSchema, create(WorkerReleaseSchema, release)),
	]);
}

function matches(content: string, digest: string) {
	const size = Buffer.byteLength(content);
	return (
		size > 0 &&
		size <= 64 * 1024 * 1024 &&
		createHash("sha256").update(content).digest("hex") === digest
	);
}

export async function stageWorkerRelease(
	directory: string,
	bundle: WorkerBundle,
	issuer: KeyObject,
) {
	const release = parseWorkerRelease(bundle.release);
	const { signature, module: source, inventory, provenance } = bundle;
	if (
		issuer.type !== "public" ||
		issuer.asymmetricKeyType !== "ed25519" ||
		signature.byteLength !== 64 ||
		!verify(null, workerReleaseBytes(release), issuer, signature) ||
		!matches(source, release.artifactDigest) ||
		!matches(inventory, release.inventoryDigest) ||
		!matches(provenance, release.provenanceDigest)
	)
		throw new Error("worker release verification failed");
	if (
		release.platform !== process.platform ||
		release.arch !== process.arch ||
		release.nodeMajor !== Number(process.versions.node.split(".")[0])
	)
		throw new Error("unsupported worker platform");
	if (!isAbsolute(directory))
		throw new Error("worker directory must be absolute");
	const metadata = JSON.stringify({
		manifest: workerReleaseBytes(release).toString("base64"),
		signature: Buffer.from(signature).toString("base64"),
		inventory,
		provenance,
	});
	const home = await prepareKeyDirectory(directory);
	const metadataPath = join(
		home,
		`${createHash("sha256").update(metadata).digest("hex")}.json`,
	);
	const path = join(home, `${release.artifactDigest}.mjs`);
	async function check() {
		if (
			(await readPrivateFile(path)) !== source ||
			(await readPrivateFile(metadataPath)) !== metadata
		)
			throw new Error("staged worker changed");
	}
	if ((await readPrivateFile(path)) === undefined)
		await writePrivateFile(path, source);
	if ((await readPrivateFile(metadataPath)) === undefined)
		await writePrivateFile(metadataPath, metadata);
	await check();
	return Object.freeze({
		path,
		metadataPath,
		release,
		async install() {
			await check();
			return installService(release.platform, [process.execPath, path]);
		},
	});
}

type StagedWorker = Awaited<ReturnType<typeof stageWorkerRelease>>;
export interface WorkerSupervisor {
	fence(): Promise<void>;
	drain(): Promise<void>;
	stop(): Promise<void>;
	startReadOnly(release: Readonly<WorkerRelease>): Promise<void>;
	ready(release: Readonly<WorkerRelease>): Promise<boolean>;
}

export async function replaceFleetWorker(
	host: WorkerSupervisor,
	current: StagedWorker,
	next: StagedWorker,
) {
	async function activate(candidate: StagedWorker) {
		const installed = await candidate.install();
		if (!installed.ok) throw new Error("worker definition unavailable");
		await host.startReadOnly(candidate.release);
		if ((await host.ready(candidate.release)) !== true)
			throw new Error("worker readiness refused");
	}
	await host.fence();
	await host.drain();
	await host.stop();
	try {
		await activate(next);
		return "replaced";
	} catch {
		await host.stop();
		try {
			await activate(current);
			return "rolled-back";
		} catch {
			await host.stop();
			throw new Error("worker rollback unavailable");
		}
	}
}
