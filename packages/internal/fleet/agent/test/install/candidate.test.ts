import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fromJsonString } from "@bufbuild/protobuf";
import { expect, it, vi } from "vitest";
import { parseWorkerRelease } from "../../src/_generated/cue/data_models/parse.js";
import {
	WorkerInventorySchema,
	WorkerProvenanceSchema,
} from "../../src/_generated/worker_release_pb.js";
import {
	assembleWorkerRelease,
	prepareWorkerRelease,
} from "../../src/install/candidate.js";
import {
	stageWorkerRelease,
	workerReleaseBytes,
} from "../../src/install/release.js";

const issuer = generateKeyPairSync("ed25519");
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
function fixture() {
	const module = 'throw new Error("assembly must not execute code")';
	const version = "2.1.3";
	const revision = "a".repeat(40);
	const manifest = parseWorkerRelease({
		version,
		revision,
		stateVersion: 1,
		platform: process.platform,
		arch: process.arch,
		nodeMajor: Number(process.versions.node.split(".")[0]),
		artifactDigest: digest(module),
		inventoryDigest: digest("inventory"),
		provenanceDigest: digest("provenance"),
	});
	const { arch, platform, nodeMajor } = manifest;
	const input = {
		module,
		version,
		revision,
		arch,
		platform,
		nodeMajor,
		components: [
			{ name: "worker", version, license: "MIT", digest: digest(module) },
			{
				name: "@example/core",
				version: "1.2.3",
				license: "Apache-2.0",
				digest: digest("core"),
			},
		],
		builder: "verified-builder",
		recipeDigest: digest("recipe"),
		lockDigest: digest("lockfile"),
	};
	const candidate = prepareWorkerRelease(input);
	const approval = {
		manifestDigest: candidate.manifestDigest,
		issuer: issuer.publicKey,
		sign: vi.fn(async (bytes: Uint8Array) =>
			sign(null, bytes, issuer.privateKey),
		),
	};
	return { input, candidate, approval };
}
it("reproduces manifest and signature independently of component input order", async () => {
	const { input, candidate, approval } = fixture();
	const a = await assembleWorkerRelease(input, approval);
	input.components.reverse();
	const b = await assembleWorkerRelease(input, approval);
	expect(a).toEqual(b);
	expect(a.release).toEqual({
		...candidate.release,
		artifactDigest: digest(a.module),
		inventoryDigest: digest(a.inventory),
		provenanceDigest: digest(a.provenance),
	});
	expect(
		fromJsonString(WorkerInventorySchema, a.inventory).components.map(
			(c) => c.name,
		),
	).toEqual(["@example/core", "worker"]);
	expect(fromJsonString(WorkerProvenanceSchema, a.provenance)).toMatchObject({
		builder: input.builder,
		lockDigest: input.lockDigest,
		recipeDigest: input.recipeDigest,
		revision: input.revision,
		artifactDigest: a.release.artifactDigest,
		inventoryDigest: a.release.inventoryDigest,
	});
	expect(
		verify(null, workerReleaseBytes(a.release), issuer.publicKey, a.signature),
	).toBe(true);
});
it("rejects changed inputs before invoking the signing service", async () => {
	const { input, approval } = fixture();
	const component = input.components[0];
	if (!component) throw Error("missing component");
	for (const change of [
		{ module: " " },
		{ module: "\ud800" },
		{ module: `${input.module}\n` },
		{
			module: "changed",
			components: [{ ...component, digest: digest("changed") }],
		},
		{ revision: "b".repeat(40) },
		{ arch: input.arch === "x64" ? ("arm64" as const) : ("x64" as const) },
		{ nodeMajor: input.nodeMajor === 24 ? (22 as const) : (24 as const) },
		{ builder: "different" },
		{ recipeDigest: digest("changed") },
		{ lockDigest: digest("changed") },
		{ components: [] },
		{ components: [component, component] },
		{ components: [{ ...component, license: "UNKNOWN" }] },
		{ components: [{ ...component, license: "BSD-2-Clause" }] },
		{ components: [{ ...component, version: "latest" }] },
	])
		await expect(
			assembleWorkerRelease({ ...input, ...change }, approval),
		).rejects.toThrow();
	await expect(
		assembleWorkerRelease(input, { ...approval, issuer: issuer.privateKey }),
	).rejects.toThrow("not approved");
	expect(approval.sign).not.toHaveBeenCalled();
});
it("checks the actual bytes against the pinned public key after signing", async () => {
	const { input, approval } = fixture();
	await expect(
		assembleWorkerRelease(input, {
			...approval,
			issuer: generateKeyPairSync("ed25519").publicKey,
		}),
	).rejects.toThrow("verification");
	await expect(
		assembleWorkerRelease(input, {
			...approval,
			sign: async (bytes) => sign(null, bytes.fill(0), issuer.privateKey),
		}),
	).rejects.toThrow("verification");
	await expect(
		assembleWorkerRelease(input, {
			...approval,
			sign: async () => new Uint8Array(63),
		}),
	).rejects.toThrow("verification");
});
it("stages a verified snapshot despite caller and signer buffer mutation", async () => {
	const { input, approval, candidate } = fixture();
	const original = sign(
		null,
		workerReleaseBytes(candidate.release),
		issuer.privateKey,
	);
	const request = assembleWorkerRelease(input, {
		...approval,
		sign: async () => original,
	});
	input.module = "changed";
	input.components.length = 0;
	input.builder = "changed";
	const bundle = await request;
	original.fill(0);
	bundle.signature.fill(0);
	expect(Object.isFrozen(bundle.release)).toBe(true);
	expect(Object.isFrozen(bundle)).toBe(true);
	const directory = await mkdtemp(join(tmpdir(), "hobo-candidate-"));
	try {
		const staged = await stageWorkerRelease(
			directory,
			bundle,
			issuer.publicKey,
		);
		expect(await readFile(staged.path, "utf8")).toBe(candidate.module);
		expect(staged.release).toEqual(candidate.release);
		await expect(
			stageWorkerRelease(
				directory,
				{ ...bundle, module: "tamper" },
				issuer.publicKey,
			),
		).rejects.toThrow("verification");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
