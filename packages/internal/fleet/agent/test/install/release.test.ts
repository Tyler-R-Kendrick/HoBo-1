import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseWorkerRelease } from "../../src/_generated/cue/data_models/parse.js";
import {
	replaceFleetWorker,
	stageWorkerRelease,
	type WorkerBundle,
	workerReleaseBytes,
} from "../../src/install/release.js";

const issuer = generateKeyPairSync("ed25519");
function hash(value: string) {
	return createHash("sha256").update(value).digest("hex");
}
function bundle(version: string): WorkerBundle {
	const source = `process.stdout.write("${version}");`;
	const inventory = JSON.stringify([
		{ name: "worker", version, license: "MIT" },
	]);
	const provenance = JSON.stringify({
		revision: "a".repeat(40),
		builder: "isolated-test",
	});
	const release = parseWorkerRelease({
		arch: process.arch,
		platform: process.platform,
		nodeMajor: Number(process.versions.node.split(".")[0]),
		revision: "a".repeat(40),
		version,
		stateVersion: 1,
		artifactDigest: hash(source),
		inventoryDigest: hash(inventory),
		provenanceDigest: hash(provenance),
	});
	return {
		release,
		signature: sign(null, workerReleaseBytes(release), issuer.privateKey),
		module: source,
		inventory,
		provenance,
	};
}

describe("signed offline worker service rollout", () => {
	let directory: string;
	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "hobo-rollout-"));
		for (const name of ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"])
			vi.stubEnv(name, directory);
	});
	afterEach(async () => {
		vi.unstubAllEnvs();
		await rm(directory, { recursive: true, force: true });
	});
	it("checks the issuer, manifest, module, inventory and provenance before staging", async () => {
		const signed = bundle("1.0.0");
		for (const change of [
			{ module: "changed" },
			{ inventory: "changed" },
			{ provenance: "changed" },
			{ signature: new Uint8Array(64) },
		]) {
			await expect(
				stageWorkerRelease(
					directory,
					{ ...signed, ...change },
					issuer.publicKey,
				),
			).rejects.toThrow("verification");
		}
		await expect(
			stageWorkerRelease(
				directory,
				signed,
				generateKeyPairSync("ed25519").publicKey,
			),
		).rejects.toThrow("verification");
		expect(() =>
			parseWorkerRelease({ ...signed.release, stateVersion: 2 }),
		).toThrow();
		const release = parseWorkerRelease({
			...signed.release,
			arch: process.arch === "x64" ? "arm64" : "x64",
		});
		const signature = sign(
			null,
			workerReleaseBytes(release),
			issuer.privateKey,
		);
		await expect(
			stageWorkerRelease(
				directory,
				{ ...signed, release, signature },
				issuer.publicKey,
			),
		).rejects.toThrow("platform");
	});
	it("installs without optional dependencies and restores the previous definition on failed readiness", async () => {
		const previous = await stageWorkerRelease(
			directory,
			bundle("1.0.0"),
			issuer.publicKey,
		);
		const next = await stageWorkerRelease(
			directory,
			bundle("1.0.1"),
			issuer.publicKey,
		);
		const initial = await previous.install();
		if (!initial.ok) throw new Error("initial install failed");
		const events: string[] = [];
		const record = async (value: string) => {
			events.push(value);
		};
		const outcome = await replaceFleetWorker(
			{
				fence: () => record("fence"),
				drain: () => record("drain"),
				stop: () => record("stop"),
				async startReadOnly(release) {
					const path =
						release.version === next.release.version
							? next.path
							: previous.path;
					const { stdout } = await promisify(execFile)(
						process.execPath,
						[path],
						{ env: {}, timeout: 10000, maxBuffer: 1024 },
					);
					await record(stdout);
				},
				ready: async (release) => release.version === "1.0.0",
			},
			previous,
			next,
		);
		expect(outcome).toBe("rolled-back");
		expect(events).toEqual([
			"fence",
			"drain",
			"stop",
			"1.0.1",
			"stop",
			"1.0.0",
		]);
		expect(await readFile(initial.value, "utf8")).toContain(previous.path);
		await writeFile(next.path, "tampered");
		await expect(next.install()).rejects.toThrow("changed");
	});
});
