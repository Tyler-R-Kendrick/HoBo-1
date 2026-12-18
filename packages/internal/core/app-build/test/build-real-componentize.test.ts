import { createHash } from "node:crypto";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCodegen } from "@hobo/codegen";
import { parseJsonValue } from "@hobo/core/json";
import {
	parseSourceDateEpoch,
	type RealComponentize,
	validateRealWasmComponent,
} from "@hobo/runtime-componentize";
import { afterEach, describe, expect, it } from "vitest";
import { adaptRealComponentize } from "../src/componentize-adapter.js";
import { BuildError } from "../src/errors.js";
import { parseBuildManifest } from "../src/parse.js";
import {
	BUILD_MANIFEST_PATH,
	runBuild,
	writeBuildFixtureProject,
} from "../src/run-build.js";

const SOURCE_DATE_EPOCH = parseSourceDateEpoch("2026-01-01T00:00:00.000Z");
const FIXED_BYTES = Uint8Array.from([0xca, 0xfe, 0xf0, 0x0d]);
const FIXED_DIGEST = `sha256:${createHash("sha256").update(FIXED_BYTES).digest("hex")}`;

const unavailableReal: RealComponentize = {
	available: false,
	componentize: async () => {
		throw new Error("componentize.toolchain_unavailable");
	},
};

const fakeReal: RealComponentize = {
	available: true,
	componentize: async () => {
		const component = {
			path: "dist/hello-bindle.component.wasm",
			mediaType: "application/vnd.wasm.component.v1+wasm",
			digest: FIXED_DIGEST,
			bytes: FIXED_BYTES,
			witWorld: "hobo:examples/hello-bindle@0.1.0",
			metadata: '{"schema":"hobo.componentize.real/v1"}',
		};
		return {
			component,
			oci: {
				artifactType: component.mediaType,
				manifest: {
					schemaVersion: 2,
					mediaType: "application/vnd.oci.image.manifest.v1+json",
					artifactType: component.mediaType,
					config: {
						mediaType: "application/vnd.hobo.componentize.config+json",
						digest: FIXED_DIGEST,
						size: component.metadata.length,
					},
					layers: [
						{
							mediaType: component.mediaType,
							digest: component.digest,
							size: FIXED_BYTES.byteLength,
						},
					],
					annotations: {
						"org.opencontainers.image.title": "hello-bindle",
						"org.opencontainers.image.source": "services/hello-bindle",
						"dev.hobo.wit.world": component.witWorld,
					},
				},
			},
		};
	},
};

const runnerComponentizeReal = process.env.HOBO_COMPONENTIZE_REAL;
afterEach(() => {
	if (runnerComponentizeReal === undefined)
		delete process.env.HOBO_COMPONENTIZE_REAL;
	else process.env.HOBO_COMPONENTIZE_REAL = runnerComponentizeReal;
});

describe("HOBO_COMPONENTIZE_REAL wiring in runBuild", () => {
	it("fails closed when the real lane is requested but unavailable", async () => {
		process.env.HOBO_COMPONENTIZE_REAL = "1";
		await withSeededProject(async (projectRoot) => {
			const failure = runBuild({
				json: true,
				projectRoot,
				targetRuntime: "wasm",
				sourceDateEpoch: SOURCE_DATE_EPOCH,
				realComponentizeFactory: async () => unavailableReal,
			});

			await expect(failure).rejects.toBeInstanceOf(BuildError);
			await expect(failure).rejects.toMatchObject({
				code: "HOBO_BUILD_COMPONENTIZE_TOOLCHAIN",
			});
			await expect(
				access(join(projectRoot, BUILD_MANIFEST_PATH)),
			).rejects.toMatchObject({ code: "ENOENT" });
		});
	});

	it("uses the real lane artifacts when requested and available", async () => {
		process.env.HOBO_COMPONENTIZE_REAL = "1";
		await withSeededProject(async (projectRoot) => {
			const result = await runBuild({
				requireRealComponentize: false,
				json: true,
				projectRoot,
				targetRuntime: "wasm",
				sourceDateEpoch: SOURCE_DATE_EPOCH,
				realComponentizeFactory: async () => fakeReal,
			});

			const hello = result.artifacts.find(
				(artifact) => artifact.service === "hello-bindle",
			);
			expect(hello?.kind).toBe("wasm-component");
			expect(hello?.digest).toBe(FIXED_DIGEST);
			expect(hello?.witWorld).toBe("hobo:examples/hello-bindle@0.1.0");
		});
	});

	it("builds a real component from a TypeScript service without an opt-in flag", async () => {
		delete process.env.HOBO_COMPONENTIZE_REAL;
		await withTempProject(async (projectRoot) => {
			await writeBuildFixtureProject(projectRoot, {
				services: [
					{
						name: "hello-bindle",
						language: "ts",
						runtime: "wasm",
						sourceRoot: "services/hello-bindle",
						entrypoint: "services/hello-bindle/src/service.ts",
					},
				],
				helloSource:
					'type Health = string; export function health(): Health { return "hello-bindle:ok"; }',
			});
			await runCodegen({ projectRoot, check: false });
			await runBuild({
				json: true,
				projectRoot,
				targetRuntime: "wasm",
				sourceDateEpoch: SOURCE_DATE_EPOCH,
			});
			const manifest = parseBuildManifest(
				parseJsonValue(
					await readFile(join(projectRoot, BUILD_MANIFEST_PATH), "utf8"),
				),
			);
			const artifact = manifest.artifacts.find(
				(entry) => entry.kind === "wasm-component",
			);
			if (artifact === undefined)
				throw new Error("expected a built WebAssembly component");
			const bytes = await readFile(join(projectRoot, artifact.path));
			expect(validateRealWasmComponent(bytes).format).toBe("wasm-component");
			expect(artifact.digest).toBe(
				`sha256:${createHash("sha256").update(bytes).digest("hex")}`,
			);
		});
	}, 300_000);

	it("permits the contract floor only for explicitly selected library fixtures", async () => {
		delete process.env.HOBO_COMPONENTIZE_REAL;
		await withSeededProject(async (projectRoot) => {
			const result = await runBuild({
				requireRealComponentize: false,
				json: true,
				projectRoot,
				targetRuntime: "wasm",
				sourceDateEpoch: SOURCE_DATE_EPOCH,
				realComponentizeFactory: async () => {
					throw new Error("factory must not be probed without the env flag");
				},
			});

			const hello = result.artifacts.find(
				(artifact) => artifact.service === "hello-bindle",
			);
			expect(hello?.kind).toBe("wasm-component");
			expect(hello?.digest).not.toBe(FIXED_DIGEST);
		});
	});
});

describe("adaptRealComponentize", () => {
	it("bridges the real lane onto the ComponentizeFn seam with OCI passthrough", async () => {
		const componentize = adaptRealComponentize(fakeReal);
		const output = await componentize({
			sourceRoot: "/unused",
			sourceDateEpoch: SOURCE_DATE_EPOCH,
		});

		expect(Buffer.isBuffer(output.component.bytes)).toBe(true);
		expect(output.component.digest).toBe(FIXED_DIGEST);
		expect(output.oci?.manifest.layers[0]?.digest).toBe(FIXED_DIGEST);
	});
});

async function withTempProject(
	callback: (projectRoot: string) => Promise<void>,
) {
	const projectRoot = await mkdtemp(join(tmpdir(), "hobo-build-real-"));
	try {
		return await callback(projectRoot);
	} finally {
		await rm(projectRoot, { recursive: true, force: true });
	}
}

async function withSeededProject(
	callback: (projectRoot: string) => Promise<void>,
) {
	return withTempProject(async (projectRoot) => {
		await writeBuildFixtureProject(projectRoot);
		await runCodegen({ projectRoot, check: false });
		return callback(projectRoot);
	});
}
