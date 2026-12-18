import { describe, expect, it } from "vitest";

describe("push-release-ghcr-images wiring", () => {
	it("publishes only through hobo deploy: an exported OCI layout, never docker push", async () => {
		const { readFileSync } = await import("node:fs");
		const { join } = await import("node:path");
		const source = readFileSync(
			join(import.meta.dirname, "..", "release/push-release-ghcr-images.mts"),
			"utf8",
		);
		expect(source).not.toMatch(/runDockerPushWithRetry/u);
		expect(source).not.toMatch(/"push"/u);
		expect(source).toMatch(/exportReleaseOciLayout/u);
		expect(source).toMatch(/qualifyReleaseCandidate/u);
		expect(source).toMatch(/tryReusePublishedTag/u);
		expect(source).toMatch(/normalizeRepoDigestLine/u);
	});
});

describe("releaseImagesToPublish", () => {
	it("publishes one named image of the main train", async () => {
		const { releaseImagesToPublish } = await import(
			"../release/push-release-ghcr-images.mts"
		);
		expect(releaseImagesToPublish("v0.0.0-alpha.149", "hobo-cli")).toEqual([
			"hobo-cli",
		]);
		expect(releaseImagesToPublish("v0.0.0-alpha.149")).toHaveLength(7);
	});

	it("publishes nothing for an image the train does not ship", async () => {
		const { releaseImagesToPublish } = await import(
			"../release/push-release-ghcr-images.mts"
		);
		expect(releaseImagesToPublish("sdk-v1.2.3", "hobo-cli")).toEqual([]);
		expect(releaseImagesToPublish("sdk-v1.2.3", "hobo-sdk")).toEqual([
			"hobo-sdk",
		]);
	});

	it("refuses an image id it does not know", async () => {
		const { releaseImagesToPublish } = await import(
			"../release/push-release-ghcr-images.mts"
		);
		expect(() => releaseImagesToPublish("v0.0.0-alpha.149", "hobo-cl")).toThrow(
			/unknown release image id: hobo-cl/u,
		);
	});
});

describe("release-hobo publish and attest, one image per job", () => {
	it("publishes each image in its own matrix leg and attests that leg's digest", async () => {
		const { readFileSync } = await import("node:fs");
		const { join } = await import("node:path");
		const workflow = readFileSync(
			join(
				import.meta.dirname,
				"..",
				"..",
				".github/workflows/release-hobo.yml",
			),
			"utf8",
		);
		const job = (id: string, next: string) =>
			workflow.slice(
				workflow.indexOf(`\n  ${id}:\n`),
				workflow.indexOf(`\n  ${next}:\n`),
			);
		const publish = job("release-publish", "relay-release-publish-cli");
		const publishCli = job(
			"release-publish-cli",
			"relay-release-service-images",
		);
		const resolver = job(
			"release-toolchain-image",
			"relay-release-oci-build-tag",
		);
		const build = job("release-oci-build-tag", "relay-release-oci-build-cli");
		const relays = ["release-oci-build-tag", "release-publish"].map((id) =>
			job(`relay-${id}`, id),
		);
		expect(resolver).toContain(
			"name: Resolve the release toolchain OCI image once",
		);
		expect(resolver).toContain(
			"image_ref: ${{ steps.resolve.outputs.image_ref }}",
		);
		expect(resolver).toContain(
			"node --no-warnings scripts/ci/ensure-ci-worker-image.mts --resolve-digest",
		);
		expect(resolver).toMatch(/timeout-minutes: 15/u);
		expect(resolver).toMatch(
			/permissions:\n\s+contents: read\n\s+packages: read/u,
		);
		for (const relay of relays) {
			expect(relay).toContain(
				"needs.release-toolchain-image.result == 'success'",
			);
			expect(relay).toMatch(
				/needs: \[[^\]]*\brelease-toolchain-image\b[^\]]*\]/u,
			);
		}
		for (const block of [build, publish]) {
			expect(block).toMatch(
				/needs: \[[^\]]*\brelease-toolchain-image\b[^\]]*\]/u,
			);
		}
		expect(publish).toContain(
			"HOBO_CI_WORKER_IMAGE_REF: ${{ needs.release-toolchain-image.outputs.image_ref }}",
		);
		expect(publish).toContain('HOBO_CI_WORKER_PULL_BUDGET_SEC: "540"');
		expect(publish).toMatch(
			/name: Ensure digest-pinned content-keyed toolchain image\n\s+timeout-minutes: 13/u,
		);
		expect(build).not.toContain("scripts/ci/ensure-ci-worker-image.mts");
		const fromTrain =
			"image_id: ${{ fromJSON(needs.release-main-train-gate.outputs.images_first) }}";
		expect(build).toMatch(/max-parallel: 6/u);
		expect(build).toContain(
			"HOBO_RELEASE_CANDIDATE_SUFFIX: -${{ github.run_id }}-${{ github.run_attempt }}-${{ matrix.image_id }}",
		);
		for (const block of [build, publish]) {
			expect(block).not.toContain("Fetch previous release for affected builds");
			expect(block).not.toContain(
				"needs.release-main-train-gate.outputs.turbo_base",
			);
		}
		expect(publish).toContain(fromTrain);
		expect(publishCli).toContain(
			"image_id: ${{ fromJSON(needs.release-main-train-gate.outputs.images_after) }}",
		);
		for (const block of [publish, publishCli])
			expect(block, "every image of the train publishes at once").not.toMatch(
				/max-parallel/u,
			);
		expect(publish).toContain(
			"HOBO_RELEASE_CANDIDATE_SUFFIX: -${{ github.run_id }}-${{ github.run_attempt }}-${{ matrix.image_id }}",
		);
		expect(publish).toContain(
			"HOBO_RELEASE_STAGING_ID: ${{ github.run_id }}-${{ github.job }}-${{ matrix.image_id }}-${{ github.run_attempt }}",
		);
		// 20 for the build and bounded push, plus the hobo CLI build that records
		// the leg's image as release Freight.
		expect(publish).toContain("timeout-minutes: 20");
		expect(publish).toContain(
			"push-release-ghcr-images.mts --image ${{ matrix.image_id }}",
		);
		expect(publish).toContain(
			"name: hobo-release-digest-${{ matrix.image_id }}",
		);
		for (const block of [publish, publishCli]) {
			expect(block).toContain("digest empty for");
			expect(block).toContain("if: steps.digest.outputs.present == 'true'");
			expect(
				block.indexOf("uses: $/.github/actions/release-oci-attest"),
			).toBeGreaterThan(block.indexOf("push-release-ghcr-images.mts --image"));
		}
		expect(workflow).not.toContain("\n  release-attest:\n");
		expect(workflow).not.toContain("name: hobo-release-digests\n");
	});

	it("loads the sdk and cli layouts instead of rebuilding them for later images", async () => {
		const { readFileSync } = await import("node:fs");
		const { join } = await import("node:path");
		const { mainTrainReleasePhase } = await import(
			"../../packages/internal/providers/ci/gh-actions/src/admission-order.ts"
		);
		const { storageClassForJob } = await import(
			"../../packages/internal/providers/ci/gh-actions/src/isolated-worker/storage-job-classes.ts"
		);
		const { workflowJobTimeoutMinutes } = await import(
			"../../packages/internal/providers/ci/gh-actions/src/isolated-worker/workflow-job-timeout.ts"
		);
		const workflow = readFileSync(
			join(
				import.meta.dirname,
				"..",
				"..",
				".github/workflows/release-hobo.yml",
			),
			"utf8",
		);
		const job = (id: string, next: string) =>
			workflow.slice(
				workflow.indexOf(`\n  ${id}:\n`),
				workflow.indexOf(`\n  ${next}:\n`),
			);
		const matrix = job("release-oci-build-tag", "release-oci-build-cli");
		expect(matrix).toContain(
			"image_id: [hobo-sdk, hobo-codegen, hobo-wasm-toolchain, hobo-ci-serve, hobo-site]",
		);
		expect(matrix).not.toContain("build-release-oci-image.mts hobo-sdk");
		expect(matrix).not.toContain("build-release-oci-image.mts hobo-cli");
		const cli = job("release-oci-build-cli", "relay-release-publish");
		expect(cli).toContain(
			"name: Build all OCI images on tag (gate publish) (hobo-cli)",
		);
		expect(cli).toContain(
			"HOBO_RELEASE_CANDIDATE_SUFFIX: -${{ github.run_id }}-${{ github.run_attempt }}-hobo-cli",
		);
		expect(cli).toContain(
			'load-release-oci-layout.mts hobo-sdk "${RUNNER_TEMP}/hobo-release-oci-layout-hobo-sdk"',
		);
		expect(cli).toContain(
			"build-release-oci-image.mts hobo-cli --keep-candidate",
		);
		expect(cli).not.toContain("build-release-oci-image.mts hobo-sdk");
		const mcp = cli.slice(cli.indexOf("- name: Load hobo-cli candidate"));
		for (const [name, block] of [
			["base images", matrix],
			["CLI", cli],
			["MCP", mcp],
		]) {
			expect(
				block,
				`${name} builds on the runtime base, not the CI worker image`,
			).not.toContain("scripts/ci/ensure-ci-worker-image.mts");
		}
		expect(workflow).not.toContain("\n  release-oci-build-mcp:\n");
		expect(mcp).toContain(
			"HOBO_RELEASE_CANDIDATE_SUFFIX: -${{ github.run_id }}-${{ github.run_attempt }}-hobo-mcp",
		);
		expect(mcp).not.toContain(
			'load-release-oci-layout.mts hobo-sdk "${RUNNER_TEMP}/hobo-release-oci-layout-hobo-sdk"',
		);
		expect(mcp).toContain(
			'load-release-oci-layout.mts hobo-cli "${RUNNER_TEMP}/hobo-release-oci-layout" --require-layout',
		);
		expect(cli.indexOf("release-oci-handoff.mts hobo-cli")).toBeLessThan(
			cli.indexOf("load-release-oci-layout.mts hobo-cli"),
		);
		expect(cli).toContain("name: hobo-release-oci-layout-hobo-mcp");
		expect(mcp).toContain(
			"build-release-oci-image.mts hobo-mcp --keep-candidate --host-prepared",
		);
		expect(mcp).toContain("verify-release-oci-image.mts hobo-mcp");
		expect(mcp.indexOf("load-release-oci-layout.mts hobo-cli")).toBeLessThan(
			mcp.indexOf("build-release-oci-image.mts hobo-mcp"),
		);
		expect(mcp.indexOf("verify-release-oci-image.mts hobo-mcp")).toBeLessThan(
			mcp.indexOf("release-oci-handoff.mts hobo-mcp"),
		);
		expect(mcp).not.toContain("build-release-oci-image.mts hobo-sdk");
		expect(workflow).not.toContain("build-release-oci-image.mts hobo-sdk");
		for (const name of [
			"Build all OCI images on tag (gate publish) (hobo-cli)",
		]) {
			expect(mainTrainReleasePhase(name)).toBe(2);
			expect(storageClassForJob(name)).toBe("runner_image");
			expect(workflowJobTimeoutMinutes(name)).toBe(20);
		}
		expect(mainTrainReleasePhase("Publish GitHub Pages (site/) (stable)")).toBe(
			3,
		);
		expect(storageClassForJob("Publish GitHub Pages (site/) (stable)")).toBe(
			"release_trunk",
		);
	});
});

describe("release train image selection", () => {
	it("lists exactly the images releaseImageIdsForTrain ships for each train", async () => {
		const { readFileSync } = await import("node:fs");
		const { join } = await import("node:path");
		const { releaseImageIdsForTrain } = await import(
			"../lib/release-version.mts"
		);
		const workflow = readFileSync(
			join(
				import.meta.dirname,
				"..",
				"..",
				".github/workflows/release-hobo.yml",
			),
			"utf8",
		);
		const job = workflow.slice(
			workflow.indexOf("\n  release-main-train-gate:\n"),
			workflow.indexOf("\n  relay-release-hobo-cli:\n"),
		);
		const listsFor = (pattern: string) => {
			const line = job
				.split("\n")
				.find((row) => row.trim().startsWith(`${pattern})`));
			const list = (name: string): string[] =>
				JSON.parse(
					`[${new RegExp(`${name}='([^']*)'`, "u").exec(line ?? "")?.[1] ?? "null"}]`,
				);
			return { first: list("first"), after: list("after") };
		};
		for (const [pattern, train] of [
			["sdk-v*", "sdk"],
			["cli-v*", "cli"],
			["*", "full"],
		] as const) {
			const { first, after } = listsFor(pattern);
			expect([...first, ...after].sort(), pattern).toEqual(
				[...releaseImageIdsForTrain(train)].sort(),
			);
			for (const image of after)
				expect(["hobo-cli", "hobo-mcp"], pattern).toContain(image);
			for (const image of first)
				expect(["hobo-cli", "hobo-mcp"], pattern).not.toContain(image);
		}
	});
});

describe("ociReleaseArtifacts", () => {
	const digest = `sha256:${"b".repeat(64)}`;

	it("names each pushed GHCR image by digest for registry-verified Freight", async () => {
		const { ociReleaseArtifacts } = await import(
			"../release/push-release-ghcr-images.mts"
		);
		expect(
			ociReleaseArtifacts([`ghcr.io/hobo-labs/hobo/hobo-sdk@${digest}`]),
		).toEqual([
			{
				name: "hobo-sdk",
				kind: "ARTIFACT_KIND_OCI_IMAGE",
				digest,
				coordinate: `ghcr.io/hobo-labs/hobo/hobo-sdk@${digest}`,
				ecosystem: "oci",
				// The registry decides index vs manifest; @hobo/cd verifies the digest.
				mediaType: "",
			},
		]);
	});

	it("refuses a digest line that is not <repo>@sha256:<hex>", async () => {
		const { ociReleaseArtifacts } = await import(
			"../release/push-release-ghcr-images.mts"
		);
		expect(() =>
			ociReleaseArtifacts(["ghcr.io/hobo-labs/hobo/hobo-sdk:v1"]),
		).toThrow(/not a pushed digest/);
	});
});

describe("releaseTagsOf (the tag the oci-candidate realizer owns)", () => {
	it("is the release ref's one GHCR tag, the tag docker push wrote, for the recorded digest", async () => {
		const { releaseTagsOf } = await import(
			"../release/push-release-ghcr-images.mts"
		);
		const digest = `sha256:${"b".repeat(64)}`;
		expect(
			releaseTagsOf("v0.0.0-alpha.3", "Hobo-Labs/HoBo", [
				`ghcr.io/hobo-labs/hobo/hobo-sdk@${digest}`,
			]),
		).toBe("v0.0.0-alpha.3");
	});
});

// ── OCI image layout export, read by digest (offline fixtures) ─────────────

const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const OCI_INDEX = "application/vnd.oci.image.index.v1+json";

async function layoutFixture(options: {
	platforms?: readonly string[];
	present?: readonly string[];
	attestation?: boolean;
	index?: boolean;
	labels?: Record<string, string>;
}) {
	const { createHash } = await import("node:crypto");
	const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = mkdtempSync(join(tmpdir(), "hobo-oci-layout-"));
	mkdirSync(join(dir, "blobs", "sha256"), { recursive: true });
	const put = (bytes: Uint8Array, write = true) => {
		const hex = createHash("sha256").update(bytes).digest("hex");
		if (write) writeFileSync(join(dir, "blobs", "sha256", hex), bytes);
		return { digest: `sha256:${hex}`, size: bytes.byteLength };
	};
	const platforms = options.platforms ?? ["amd64"];
	const children = platforms.map((arch) => {
		const present = (options.present ?? platforms).includes(arch);
		const config = put(
			Buffer.from(
				JSON.stringify({
					architecture: arch,
					os: "linux",
					config: { Labels: options.labels },
				}),
			),
			present,
		);
		const layer = put(
			Uint8Array.from(
				{ length: 300 },
				(_, i) => (i * 13 + arch.charCodeAt(1)) % 256,
			),
			present,
		);
		const manifest = Buffer.from(
			JSON.stringify({
				schemaVersion: 2,
				mediaType: OCI_MANIFEST,
				config: {
					mediaType: "application/vnd.oci.image.config.v1+json",
					...config,
				},
				layers: [
					{
						mediaType: "application/vnd.oci.image.layer.v1.tar+gzip",
						...layer,
					},
				],
			}),
		);
		return {
			mediaType: OCI_MANIFEST,
			...put(manifest, present),
			platform: { architecture: arch, os: "linux" },
		};
	});
	const attestation = options.attestation
		? [
				{
					mediaType: OCI_MANIFEST,
					...put(
						Buffer.from(
							JSON.stringify({
								schemaVersion: 2,
								mediaType: OCI_MANIFEST,
								config: {
									mediaType: "application/vnd.oci.image.config.v1+json",
									...put(Buffer.from("{}")),
								},
								layers: [],
							}),
						),
					),
					annotations: { "vnd.docker.reference.type": "attestation-manifest" },
				},
			]
		: [];
	let root = children[0];
	if (options.index) {
		const index = Buffer.from(
			JSON.stringify({
				schemaVersion: 2,
				mediaType: OCI_INDEX,
				manifests: [...children, ...attestation],
			}),
		);
		root = {
			mediaType: OCI_INDEX,
			...put(index),
			platform: { architecture: "", os: "" },
		};
	}
	writeFileSync(join(dir, "oci-layout"), '{"imageLayoutVersion":"1.0.0"}');
	writeFileSync(
		join(dir, "index.json"),
		JSON.stringify({ schemaVersion: 2, manifests: [root] }),
	);
	return { dir, root, children };
}

describe("verified OCI handoff", () => {
	const expected = {
		imageId: "hobo-sdk",
		revision: "a".repeat(40),
		version: "1.2.3",
	};
	const labels = {
		"io.hobo.release.image": expected.imageId,
		"org.opencontainers.image.revision": expected.revision,
		"org.opencontainers.image.version": expected.version,
	};
	it("verifies each platform and requires labels", async () => {
		const { verifyReleaseOciHandoff } = await import(
			"../release/release-oci-handoff.mts"
		);
		const { rmSync } = await import("node:fs");
		const multi = await layoutFixture({
			platforms: ["amd64", "arm64"],
			labels,
		});
		const missing = await layoutFixture({});
		try {
			if (!multi.root) throw new Error("fixture has no root");
			expect(verifyReleaseOciHandoff(multi.dir, expected).digest).toBe(
				multi.root.digest,
			);
			expect(() => verifyReleaseOciHandoff(missing.dir, expected)).toThrow();
		} finally {
			rmSync(multi.dir, { recursive: true, force: true });
			rmSync(missing.dir, { recursive: true, force: true });
		}
	});
	it("rejects a reused registry tag whose digest differs from the verified image", async () => {
		const { buildReleaseGhcrImages } = await import(
			"../release/push-release-ghcr-images.mts"
		);
		const { rmSync } = await import("node:fs");
		const fixture = await layoutFixture({ labels });
		const oldDir = process.env.HOBO_RELEASE_OCI_LAYOUT_DIR;
		const oldRevision = process.env.HOBO_RELEASE_REVISION;
		process.env.HOBO_RELEASE_OCI_LAYOUT_DIR = fixture.dir;
		process.env.HOBO_RELEASE_REVISION = expected.revision;
		const repository = "ghcr.io/hobo-labs/hobo/hobo-sdk";
		try {
			const options = {
				releaseRef: "sdk-v1.2.3",
				repository: "hobo-labs/hobo",
				imageId: expected.imageId,
			};
			expect(() =>
				buildReleaseGhcrImages({
					...options,
					reusePublishedTag: () => `${repository}@sha256:${"f".repeat(64)}`,
				}),
			).toThrow(
				/existing registry digest does not match verified OCI handoff/u,
			);
			if (!fixture.root?.digest) throw new Error("fixture has no root digest");
			const digest = fixture.root.digest;
			expect(
				buildReleaseGhcrImages({
					...options,
					reusePublishedTag: () => `${repository}@${digest}`,
				}),
			).toEqual([{ id: expected.imageId, line: `${repository}@${digest}` }]);
		} finally {
			if (oldDir === undefined) delete process.env.HOBO_RELEASE_OCI_LAYOUT_DIR;
			else process.env.HOBO_RELEASE_OCI_LAYOUT_DIR = oldDir;
			if (oldRevision === undefined) delete process.env.HOBO_RELEASE_REVISION;
			else process.env.HOBO_RELEASE_REVISION = oldRevision;
			rmSync(fixture.dir, { recursive: true, force: true });
		}
	});
	it("accepts the verified gate image and rejects altered inputs", async () => {
		const { verifyReleaseOciHandoff } = await import(
			"../release/release-oci-handoff.mts"
		);
		const fixture = await layoutFixture({ labels });
		try {
			const result = verifyReleaseOciHandoff(fixture.dir, expected);
			expect(result.digest).toMatch(/^sha256:[0-9a-f]{64}$/u);
			expect(() =>
				verifyReleaseOciHandoff(fixture.dir, {
					...expected,
					imageId: "hobo-cli",
				}),
			).toThrow();
			expect(() =>
				verifyReleaseOciHandoff(fixture.dir, {
					...expected,
					revision: "b".repeat(40),
				}),
			).toThrow();
			expect(() =>
				verifyReleaseOciHandoff(fixture.dir, { ...expected, version: "1.2.4" }),
			).toThrow();
			const { writeFileSync } = await import("node:fs");
			const last = result.blobs.at(-1);
			if (!last) throw new Error("fixture has no blobs");
			writeFileSync(last.path, "corrupted");
			expect(() => verifyReleaseOciHandoff(fixture.dir, expected)).toThrow();
		} finally {
			const { rmSync } = await import("node:fs");
			rmSync(fixture.dir, { recursive: true, force: true });
		}
	});
});

describe("readOciLayout (the image the oci-candidate realizer pushes)", () => {
	it("reads a single-platform image: root manifest first, then config and layers, each re-hashed", async () => {
		const { readOciLayout } = await import(
			"../release/build-release-oci-image.mts"
		);
		const { root, dir } = await layoutFixture({});
		const layout = readOciLayout(dir);
		expect(layout.digest).toBe(root?.digest);
		expect(layout.mediaType).toBe(OCI_MANIFEST);
		expect(layout.size).toBe(root?.size);
		expect(layout.blobs).toHaveLength(3);
		expect(layout.blobs[0]?.digest).toBe(root?.digest);
	});

	it("publishes a complete index as the index", async () => {
		const { readOciLayout } = await import(
			"../release/build-release-oci-image.mts"
		);
		const { root, dir } = await layoutFixture({
			platforms: ["amd64", "arm64"],
			index: true,
		});
		const layout = readOciLayout(dir);
		expect(layout.digest).toBe(root?.digest);
		expect(layout.mediaType).toBe(OCI_INDEX);
		expect(layout.blobs).toHaveLength(7);
	});

	it("publishes the one complete platform of an index saved from one platform, never the attestation", async () => {
		const { readOciLayout } = await import(
			"../release/build-release-oci-image.mts"
		);
		const { children, dir } = await layoutFixture({
			platforms: ["amd64", "arm64"],
			present: ["amd64"],
			attestation: true,
			index: true,
		});
		expect(readOciLayout(dir).digest).toBe(children[0]?.digest);
	});

	it("refuses a missing layer or a blob that does not hash to its name (nothing substituted)", async () => {
		const { readOciLayout } = await import(
			"../release/build-release-oci-image.mts"
		);
		const { rmSync, writeFileSync } = await import("node:fs");
		const { join } = await import("node:path");
		const missing = await layoutFixture({});
		rmSync(readOciLayout(missing.dir).blobs[2]?.path ?? "");
		expect(() => readOciLayout(missing.dir)).toThrow(/missing blobs/u);
		const tampered = await layoutFixture({});
		writeFileSync(readOciLayout(tampered.dir).blobs[2]?.path ?? "", "other");
		expect(() => readOciLayout(tampered.dir)).toThrow(/hashes to/u);
		expect(() => readOciLayout(join(tampered.dir, "blobs"))).toThrow(
			/not an OCI image layout/u,
		);
	});
});

describe("hashFileSha256 (layout blobs past the 2 GiB readFileSync limit)", () => {
	it("hashes a file in chunks to the same digest and size as a whole read", async () => {
		const { hashFileSha256 } = await import(
			"../release/build-release-oci-image.mts"
		);
		const { createHash, randomBytes } = await import("node:crypto");
		const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const dir = mkdtempSync(join(tmpdir(), "hobo-hash-"));
		try {
			const bytes = randomBytes(8 * 1024 * 1024 * 2 + 12345);
			const path = join(dir, "blob");
			writeFileSync(path, bytes);
			expect(hashFileSha256(path)).toEqual({
				hex: createHash("sha256").update(bytes).digest("hex"),
				size: bytes.byteLength,
			});
			writeFileSync(path, "");
			expect(hashFileSha256(path)).toEqual({
				hex: createHash("sha256").digest("hex"),
				size: 0,
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("never reads a whole layout blob into memory to verify it", async () => {
		const { readFileSync } = await import("node:fs");
		const { join } = await import("node:path");
		const source = readFileSync(
			join(import.meta.dirname, "..", "release/build-release-oci-image.mts"),
			"utf8",
		);
		const body = source.slice(
			source.indexOf("export function readOciLayout"),
			source.indexOf("export type DockerOciSaveSupport"),
		);
		expect(body).toMatch(/hashFileSha256\(path\)/u);
		expect(body).not.toMatch(/readFileSync\(path\)/u);
	});
});

describe("assertReleaseOciBlobsFit (the realizer's per-blob bound)", () => {
	it("refuses an export whose blob is over the bound, naming the store fix on the classic store", async () => {
		const { assertReleaseOciBlobsFit, RELEASE_OCI_MAX_BLOB_BYTES } =
			await import("../release/build-release-oci-image.mts");
		const blob = (size: number) => ({
			digest: `sha256:${"a".repeat(64)}`,
			path: "/x",
			size,
		});
		expect(() =>
			assertReleaseOciBlobsFit(
				{ blobs: [blob(RELEASE_OCI_MAX_BLOB_BYTES - 1)] },
				false,
			),
		).not.toThrow();
		expect(() =>
			assertReleaseOciBlobsFit(
				{ blobs: [blob(RELEASE_OCI_MAX_BLOB_BYTES)] },
				false,
			),
		).toThrow(/2147483647-byte bound/u);
		expect(() =>
			assertReleaseOciBlobsFit({ blobs: [blob(2_322_602_496)] }, false),
		).toThrow(/2322602496 bytes.*containerd-snapshotter/u);
		expect(() =>
			assertReleaseOciBlobsFit({ blobs: [blob(2_322_602_496)] }, true),
		).toThrow(/shrink the image layer/u);
	});

	it("matches the bound the CLI's oci-registry realizer refuses over", async () => {
		const { RELEASE_OCI_MAX_BLOB_BYTES } = await import(
			"../release/build-release-oci-image.mts"
		);
		const { readFileSync } = await import("node:fs");
		const { join } = await import("node:path");
		const catalog = readFileSync(
			join(
				import.meta.dirname,
				"..",
				"..",
				"apps/cli/src/provider-hosting-catalog.ts",
			),
			"utf8",
		);
		const bound = /export const CATALOG_OCI_MAX_BLOB_BYTES = ([\d* ]+);/u.exec(
			catalog,
		)?.[1];
		expect(bound).toBeDefined();
		const product = (bound ?? "0")
			.split("*")
			.reduce((total, factor) => total * Number(factor.trim()), 1);
		expect(RELEASE_OCI_MAX_BLOB_BYTES).toBe(product);
	});
});

describe("release image jobs on GitHub-hosted runners", () => {
	it("switch docker to the containerd image store before any image is pulled or built", async () => {
		const { readFileSync } = await import("node:fs");
		const { join } = await import("node:path");
		const workflow = readFileSync(
			join(
				import.meta.dirname,
				"..",
				"..",
				".github/workflows/release-hobo.yml",
			),
			"utf8",
		);
		const job = (id: string, next: string) =>
			workflow.slice(
				workflow.indexOf(`\n  ${id}:\n`),
				workflow.indexOf(`\n  ${next}:\n`),
			);
		for (const [id, next] of [
			["release-oci-build-tag", "release-oci-build-cli"],
			["release-oci-build-cli", "relay-release-publish"],
			["release-service-images", "release-npm"],
		] as const) {
			const body = job(id, next);
			const store = body.indexOf(
				"- name: Use the containerd image store (compressed release layers)",
			);
			expect(store, id).toBeGreaterThan(0);
			expect(body.slice(store)).toMatch(
				/if: runner\.environment == 'github-hosted'[\s\S]*containerd-snapshotter[\s\S]*systemctl restart docker[\s\S]*io\.containerd\.snapshotter/u,
			);
			expect(body, id).toContain('BUILDX_NO_DEFAULT_ATTESTATIONS: "1"');
			expect(store, id).toBeLessThan(body.indexOf("ci-runner-preflight"));
			const workerPull = body.indexOf("scripts/ci/ensure-ci-worker-image.mts");
			if (workerPull >= 0) expect(store, id).toBeLessThan(workerPull);
		}
	});
});

describe("dockerOciSaveSupport (the host docker save must run on)", () => {
	it("refuses a daemon older than Docker 25, whose save is not an OCI layout", async () => {
		const { dockerOciSaveSupport } = await import(
			"../release/build-release-oci-image.mts"
		);
		expect(() => dockerOciSaveSupport("24.0.9", "[]")).toThrow(
			/Docker 25 or later.*24\.0\.9/u,
		);
		expect(() => dockerOciSaveSupport("", "[]")).toThrow(/Docker 25/u);
	});

	it("reports whether the containerd image store compresses the saved layers", async () => {
		const { dockerOciSaveSupport } = await import(
			"../release/build-release-oci-image.mts"
		);
		expect(
			dockerOciSaveSupport(
				"27.3.1",
				'[["driver-type","io.containerd.snapshotter.v1"]]',
			),
		).toEqual({ serverVersion: "27.3.1", compressedLayers: true });
		const classic = dockerOciSaveSupport(
			"25.0.0",
			'[["Backing Filesystem","extfs"]]',
		);
		expect(classic.compressedLayers).toBe(false);
	});
});

describe("publishReleaseGhcrImages (release Freight for hobo deploy)", () => {
	it("records a built image from the artifact store at its GHCR coordinate, with every blob, the release tag and the mount source", async () => {
		const { readOciLayout } = await import(
			"../release/build-release-oci-image.mts"
		);
		const { publishReleaseGhcrImages, releaseMountFrom } = await import(
			"../release/push-release-ghcr-images.mts"
		);
		const { dir } = await layoutFixture({});
		const layout = readOciLayout(dir);
		const line = `ghcr.io/hobo-labs/hobo/hobo-cli@${layout.digest}`;
		const reused = `ghcr.io/hobo-labs/hobo/hobo-sdk@sha256:${"b".repeat(64)}`;
		let registry: unknown;
		let labels: unknown;
		let blobs = 0;
		await publishReleaseGhcrImages(
			{
				releaseRef: "v0.0.0-alpha.3",
				repository: "Hobo-Labs/HoBo",
				freightHome: "/tmp/cd",
				images: [
					{ id: "hobo-cli", line, layout, layoutDir: dir },
					{ id: "hobo-sdk", line: reused },
				],
			},
			async (input) => {
				registry = input.registry;
				labels = input.labels;
				for (const _blob of input.blobs ?? []) blobs++;
				return {
					freightId: "f",
					verdict: { outcome: "qualified", codes: [], message: "" },
				};
			},
		);
		expect(registry).toEqual([
			{
				name: "hobo-cli",
				kind: "ARTIFACT_KIND_OCI_IMAGE",
				digest: layout.digest,
				coordinate: line,
				ecosystem: "store",
				mediaType: OCI_MANIFEST,
				sizeBytes: String(layout.size),
			},
			expect.objectContaining({ name: "hobo-sdk", ecosystem: "oci" }),
		]);
		expect(blobs).toBe(3);
		expect(labels).toMatchObject({
			"hobo.cd/oci.tags": "v0.0.0-alpha.3",
			"hobo.cd/oci.mount-from": "hobo-labs/hobo/hobo-ci-worker",
		});
		expect(releaseMountFrom("Hobo-Labs/HoBo")).toBe(
			"hobo-labs/hobo/hobo-ci-worker",
		);
	});

	it("refuses a digest line that does not name the layout root", async () => {
		const { storedOciReleaseArtifact } = await import(
			"../release/push-release-ghcr-images.mts"
		);
		expect(() =>
			storedOciReleaseArtifact(
				`ghcr.io/hobo-labs/hobo/hobo-cli@sha256:${"e".repeat(64)}`,
				{
					digest: `sha256:${"f".repeat(64)}`,
					mediaType: OCI_MANIFEST,
					size: 1,
				},
			),
		).toThrow(/does not name the layout root/u);
	});
});
