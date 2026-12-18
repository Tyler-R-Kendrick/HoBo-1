import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { beforeAll, describe, expect, it } from "vitest";
import { loadReleaseOciManifest } from "../lib/release-oci-contract.mts";
import {
	affectedReleaseOciImages,
	clearReleaseOciGitTreeCache,
	type ImageInputs,
	imageInputs,
	isBuildInput,
	isReleaseOciLayerNoise,
	type RepoTree,
	releaseInputGitTree,
	releaseOciShard,
} from "../release/release-oci-affected.mts";

const root = join(import.meta.dirname, "..", "..");

describe("release OCI shards", () => {
	it("partitions every image subset and keeps the selected candidate dependencies together", () => {
		const ids = loadReleaseOciManifest(root).images.map(({ id }) => id);
		const chain = ["hobo-sdk", "hobo-cli", "hobo-mcp"];
		for (let mask = 0; mask < 2 ** ids.length; mask++) {
			const selected = ids.filter((_, index) => (mask & (1 << index)) !== 0);
			for (const count of [1, 2, 3, 4]) {
				const shards = Array.from({ length: count }, (_, index) =>
					releaseOciShard(selected, index, count),
				);
				expect(shards.flat().sort()).toEqual([...selected].sort());
				const selectedChain = chain.filter((id) => selected.includes(id));
				if (selectedChain.length > 0) {
					const containing = shards.filter((shard) =>
						shard.some((id) => selectedChain.includes(id)),
					);
					expect(containing).toHaveLength(1);
					expect(containing[0]?.filter((id) => chain.includes(id))).toEqual(
						selectedChain,
					);
					if (count > 1) expect(shards.at(-1)).toEqual(selectedChain);
				}
			}
		}
	});
});

const LOCKFILE = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true

importers:

  .:
    devDependencies:
      typescript:
        specifier: ^6
        version: 6.0.3

  external/ts-autocode/packages/grounding: {}

  packages/internal/core/kernel:
    dependencies:
      ts-autocode-grounding:
        specifier: workspace:*
        version: link:../../../../external/ts-autocode/packages/grounding
      zod:
        specifier: ^4
        version: 4.4.3

  apps/cli:
    dependencies:
      '@hobo/schema-tools':
        specifier: workspace:*
        version: link:../../tools/schema-tools

  tools/schema-tools:
    dependencies:
      '@hobo/core':
        specifier: workspace:*
        version: link:../../packages/internal/core/kernel
      ink:
        specifier: ^6
        version: 6.0.0(react@19.0.0)

  apps/site:
    dependencies:
      astro:
        specifier: ^5
        version: 5.0.0

packages:

  astro@5.0.0:
    resolution: {integrity: sha512-astro}

  ink@6.0.0:
    resolution: {integrity: sha512-ink}

  react@19.0.0:
    resolution: {integrity: sha512-react}

  typescript@6.0.3:
    resolution: {integrity: sha512-ts}

  zod@4.4.3:
    resolution: {integrity: sha512-zod}

snapshots:

  astro@5.0.0: {}

  ink@6.0.0(react@19.0.0):
    dependencies:
      react: 19.0.0

  react@19.0.0: {}

  typescript@6.0.3: {}

  zod@4.4.3: {}
`;

const TURBO = {
	tasks: {
		build: {
			dependsOn: ["^build"],
			inputs: ["$TURBO_DEFAULT$", "!**/*.md", "!test/**", "!**/*.test.ts"],
			outputs: ["dist/**"],
		},
		test: { dependsOn: ["build"], outputs: [] },
	},
};

const image = (id: string) => ({
	id,
	name: id,
	title: id,
	description: id,
	dockerfile: `deploy/release/images/${id}/Dockerfile`,
	workdir: "/",
	user: "1000:1000",
	entrypoint: [id],
	cmd: [],
});

const MANIFEST = {
	owner: "hobo-labs",
	repositoryPrefix: "ghcr.io/hobo-labs/hobo",
	toolchainImageEnv: "HOBO_RELEASE_TOOLCHAIN_IMAGE",
	images: ["hobo-cli", "hobo-codegen", "hobo-mcp", "hobo-site"].map(image),
};

const PACKAGES = new Map<string, readonly string[]>([
	["hobo-cli", ["@hobo/cli"]],
	["hobo-codegen", ["@hobo/schema-tools"]],
	["hobo-site", ["@hobo/site"]],
]);

type Json =
	| string
	| number
	| boolean
	| null
	| readonly Json[]
	| { readonly [key: string]: Json };
type RootPackageJson = {
	scripts?: { readonly [name: string]: string };
	pnpm?: { overrides: { readonly [name: string]: string } };
};

const json = (value: Json) => `${JSON.stringify(value, null, 2)}\n`;
const pkg = (name: string) => json({ name });

const BASE = {
	"pnpm-lock.yaml": LOCKFILE,
	"package.json": json({
		scripts: { build: "turbo run build" },
		packageManager: "pnpm@10.33.4",
		pnpm: { overrides: {} },
	}),
	"turbo.json": json(TURBO),
	"deploy/release/oci-images.json": json(MANIFEST),
	"mise.lock": "node 24\n",
	"deploy/release/images/hobo-runtime/Dockerfile": "FROM scratch\n",
	"packages/internal/providers/ci/gh-actions/deploy/ci-runner/Dockerfile":
		"FROM debian\n",
	"packages/internal/core/kernel/package.json": pkg("@hobo/core"),
	"packages/internal/core/kernel/src/index.ts": "export {};\n",
	"packages/internal/core/kernel/test/index.test.ts": "it();\n",
	"packages/internal/core/kernel/README.md": "# core\n",
	"apps/cli/package.json": pkg("@hobo/cli"),
	"apps/cli/src/index.ts": "export {};\n",
	"tools/schema-tools/package.json": pkg("@hobo/schema-tools"),
	"tools/schema-tools/src/index.ts": "export {};\n",
	"tools/schema-tools/test/index.test.ts": "it();\n",
	"apps/site/package.json": pkg("@hobo/site"),
	"apps/site/src/index.astro": "<p/>\n",
	"examples/try-site/yards.json": "{}\n",
	"deploy/release/images/hobo-cli/Dockerfile": "FROM toolchain\n",
	"deploy/release/images/hobo-codegen/Dockerfile": "FROM toolchain\n",
	"deploy/release/images/hobo-mcp/Dockerfile": "FROM hobo-cli\n",
	"deploy/release/images/hobo-site/Dockerfile": "FROM toolchain\n",
	"docs/release/pipelines.md": "# pipelines\n",
} satisfies Files;

type Files = { readonly [path: string]: string };

const GITLINKS = { "external/ts-autocode": "a".repeat(40) };

function tree(files: Files, gitlinks: Files = GITLINKS): RepoTree {
	const contents = new Map(Object.entries(files));
	return {
		files: new Map(
			[...contents].map(([path, text]) => [
				path,
				createHash("sha1").update(text).digest("hex"),
			]),
		),
		gitlinks: new Map(Object.entries(gitlinks)),
		read: (paths) =>
			new Map(
				paths.flatMap((path) => {
					const text = contents.get(path);
					return text === undefined ? [] : [[path, text] as const];
				}),
			),
	};
}

const packagesOf = (id: string) => PACKAGES.get(id) ?? [];

function affected(
	changes: Files,
	gitlinks?: Files,
	base: Files = BASE,
): string[] {
	return affectedReleaseOciImages(
		imageInputs(tree(base), packagesOf),
		imageInputs(tree({ ...base, ...changes }, gitlinks), packagesOf),
	).map(({ id }) => id);
}

const ALL = ["hobo-codegen", "hobo-cli", "hobo-mcp", "hobo-site"];

const REPO_MANIFEST_INTEGRATION_TIMEOUT_MS = 60_000;

let repoHeadImageInputs: ReadonlyMap<string, ImageInputs> | undefined;

describe("affected release OCI images", () => {
	beforeAll(() => {
		clearReleaseOciGitTreeCache();
		repoHeadImageInputs = imageInputs(releaseInputGitTree("HEAD", root));
	}, REPO_MANIFEST_INTEGRATION_TIMEOUT_MS);

	it("loads the uncached scoped release input tree in under 20 seconds", () => {
		clearReleaseOciGitTreeCache();
		const startedAt = performance.now();
		releaseInputGitTree("HEAD", root);
		expect(performance.now() - startedAt).toBeLessThan(20_000);
	}, 20_000);

	it("builds nothing for an unchanged tree or files no image reads", () => {
		expect(affected({})).toEqual([]);
		expect(affected({ "docs/release/pipelines.md": "# changed\n" })).toEqual(
			[],
		);
		expect(
			affected({ "scripts/release/release-oci-affected.mts": "// detector\n" }),
		).toEqual([]);
		expect(
			affected({
				"packages/internal/providers/ci/gh-actions/deploy/ci-runner/README.md":
					"# docs\n",
			}),
		).toEqual([]);
		expect(
			affected({
				"packages/internal/providers/ci/gh-actions/deploy/ci-runner/Dockerfile":
					"FROM debian:trixie\n",
			}),
		).toEqual([]);
		expect(
			affected({ "scripts/lib/deps-key.mts": "export const x = 1;\n" }),
		).toEqual([]);
		expect(
			affected({ "scripts/ci/deps-layer.mts": "export const x = 1;\n" }),
		).toEqual([]);
		expect(
			affected({ "scripts/test/ci-deps-image-contract.test.ts": "it(1);\n" }),
		).toEqual([]);
		expect(
			isReleaseOciLayerNoise(
				"packages/internal/providers/ci/gh-actions/deploy/ci-runner/README.md",
			),
		).toBe(true);
		expect(isReleaseOciLayerNoise("scripts/ci/deps-layer.mts")).toBe(true);
		expect(
			isReleaseOciLayerNoise("scripts/release/bundle-distribution.mts"),
		).toBe(false);
		expect(
			isReleaseOciLayerNoise("scripts/release/npm-publish-scope.mts"),
		).toBe(false);
		expect(
			isReleaseOciLayerNoise("scripts/release/build-release-oci-image.mts"),
		).toBe(false);
	});

	it("follows the lockfile closure, including runtime dependents", () => {
		expect(
			affected({
				"tools/schema-tools/src/index.ts": "export const a = 1;\n",
			}),
		).toEqual(["hobo-codegen", "hobo-cli", "hobo-mcp"]);
		expect(
			affected({ "apps/cli/src/index.ts": "export const a = 1;\n" }),
		).toEqual(["hobo-cli", "hobo-mcp"]);
		expect(affected({ "apps/site/src/index.astro": "<p>x</p>\n" })).toEqual([
			"hobo-site",
		]);
	});

	it("reads each revision's SDK roots when a package joins the release", () => {
		const manifest = json({ ...MANIFEST, images: [image("hobo-sdk")] });
		const base = {
			...BASE,
			"deploy/release/oci-images.json": manifest,
			"scripts/ci/sdk-package-list.mts":
				'export const SDK_PACKAGES = ["@hobo/core"] as const;',
		};
		const head = {
			...base,
			"scripts/release/sdk-package-list.mts": `export const SDK_PACKAGES = [
					'@hobo/core', // Earlier SDK with inline comments.
					"@hobo/schema-tools",
				] as const;`,
		};
		expect(
			affectedReleaseOciImages(
				imageInputs(tree(base)),
				imageInputs(tree(head)),
			).map(({ id }) => id),
		).toEqual(["hobo-sdk"]);
		expect(() =>
			imageInputs(
				tree({
					...head,
					"scripts/release/sdk-package-list.mts":
						'export const SDK_PACKAGES = ["@hobo/missing"] as const;',
				}),
			),
		).toThrow("is not a pnpm-lock.yaml importer");
		for (const name of ["@hobo-labs/cli", "@other/sdk", "@hobo-labs/unknown"]) {
			expect(() =>
				imageInputs(
					tree({
						...head,
						"scripts/release/sdk-package-list.mts": `export const SDK_PACKAGES = ["${name}"] as const;`,
					}),
				),
			).toThrow("invalid or duplicate SDK package");
		}
	});

	it("invalidates the SDK image when a packaging transform changes", () => {
		const manifest = {
			...MANIFEST,
			images: [...MANIFEST.images, image("hobo-sdk")],
		};
		const base = {
			...BASE,
			"deploy/release/oci-images.json": json(manifest),
			"scripts/release/bundle-distribution.mts": "old rewrite\n",
			"scripts/release/npm-publish-scope.mts": "old scope\n",
		};
		expect(
			affected(
				{ "scripts/release/bundle-distribution.mts": "new rewrite\n" },
				undefined,
				base,
			),
		).toEqual(["hobo-sdk", "hobo-cli", "hobo-mcp"]);
		expect(
			affected(
				{ "scripts/release/npm-publish-scope.mts": "new scope\n" },
				undefined,
				base,
			),
		).toEqual(["hobo-sdk", "hobo-cli", "hobo-mcp"]);
	});

	it("ignores package files that are not Turbo build inputs", () => {
		expect(
			affected({
				"packages/internal/core/kernel/test/index.test.ts": "it(1);\n",
			}),
		).toEqual([]);
		expect(
			affected({ "packages/internal/core/kernel/README.md": "# changed\n" }),
		).toEqual([]);
	});

	it("uses a package's own build task inputs when turbo.json overrides them", () => {
		const base = {
			...BASE,
			"turbo.json": json({
				tasks: {
					...TURBO.tasks,
					"@hobo/schema-tools#build": { outputs: ["dist/**"] },
				},
			}),
		};
		expect(
			affected(
				{ "tools/schema-tools/test/index.test.ts": "it(1);\n" },
				undefined,
				base,
			),
		).toEqual(["hobo-codegen", "hobo-cli", "hobo-mcp"]);
	});

	it("keys pnpm-lock.yaml by the slice each image's closure resolves", () => {
		const transitive = LOCKFILE.replace("sha512-react", "sha512-react2");
		expect(affected({ "pnpm-lock.yaml": transitive })).toEqual([
			"hobo-codegen",
			"hobo-cli",
			"hobo-mcp",
		]);
		const draftOnly = LOCKFILE.replace("sha512-leftpad", "sha512-leftpad2");
		expect(affected({ "pnpm-lock.yaml": draftOnly })).toEqual([]);
		const rootTool = LOCKFILE.replace("sha512-ts}", "sha512-ts2}");
		expect(affected({ "pnpm-lock.yaml": rootTool })).toEqual(ALL);
		const settings = LOCKFILE.replace(
			"autoInstallPeers: true",
			"autoInstallPeers: false",
		);
		expect(affected({ "pnpm-lock.yaml": settings })).toEqual(ALL);
	});

	it("follows a submodule package in the closure to its gitlink", () => {
		expect(affected({}, { "external/ts-autocode": "b".repeat(40) })).toEqual([
			"hobo-codegen",
			"hobo-cli",
			"hobo-mcp",
		]);
	});

	it("reads only the root package.json and turbo.json fields a build uses", () => {
		const rootPackage = (extra: RootPackageJson) =>
			json({
				scripts: { build: "turbo run build" },
				packageManager: "pnpm@10.33.4",
				pnpm: { overrides: {} },
				...extra,
			});
		expect(
			affected({
				"package.json": rootPackage({ scripts: { lint: "biome check ." } }),
			}),
		).toEqual([]);
		expect(
			affected({
				"package.json": rootPackage({ pnpm: { overrides: { zod: "4.4.4" } } }),
			}),
		).toEqual(ALL);
		expect(
			affected({
				"turbo.json": json({
					tasks: { ...TURBO.tasks, test: { dependsOn: [], outputs: [] } },
				}),
			}),
		).toEqual([]);
		expect(
			affected({
				"turbo.json": json({
					tasks: {
						...TURBO.tasks,
						build: { ...TURBO.tasks.build, outputs: ["lib/**"] },
					},
				}),
			}),
		).toEqual(ALL);
		expect(
			affected({
				"turbo.json": json({
					...TURBO,
					globalDependencies: ["tsconfig.base.json"],
				}),
			}),
		).toEqual(ALL);
	});

	it.each([
		"mise.lock",
		"deploy/release/images/hobo-runtime/Dockerfile",
		"scripts/release/build-release-oci-image.mts",
		"scripts/release/assemble-release-image.mts",
		"scripts/release/oci-assemble.mts",
		"scripts/lib/release-oci-disk-guard.mts",
		"scripts/lib/runner-job-disk-prune.mts",
		"scripts/ci/runner-job-disk-prune.mts",
		"scripts/release/sdk-artifact-manifest.mts",
		"scripts/lib/turbo-concurrency.ts",
		"tsconfig.base.json",
	])("builds every image when the shared layer input %s changes", (path) => {
		expect(affected({ [path]: "changed\n" })).toEqual(ALL);
	});

	it("builds an image for its own Dockerfile and manifest entry, and its FROM dependents", () => {
		expect(
			affected({ "deploy/release/images/hobo-cli/Dockerfile": "FROM x\n" }),
		).toEqual(["hobo-cli", "hobo-mcp"]);
		expect(
			affected({ "deploy/release/images/hobo-mcp/Dockerfile": "FROM x\n" }),
		).toEqual(["hobo-mcp"]);
		const manifest = {
			...MANIFEST,
			images: MANIFEST.images.map((entry) =>
				entry.id === "hobo-site" ? { ...entry, cmd: ["serve"] } : entry,
			),
		};
		expect(
			affected({ "deploy/release/oci-images.json": json(manifest) }),
		).toEqual(["hobo-site"]);
		expect(
			affected({
				"deploy/release/oci-images.json": json({ ...MANIFEST, owner: "x" }),
			}),
		).toEqual(ALL);
	});

	it("invalidates the SDK and its CLI consumers when staging inputs change", () => {
		const sdkManifest = {
			...MANIFEST,
			images: [...MANIFEST.images, image("hobo-sdk")],
		};
		const base = {
			...BASE,
			"deploy/release/oci-images.json": json(sdkManifest),
			"deploy/release/images/hobo-sdk/Dockerfile": "FROM toolchain\n",
		};
		const sdkPackages = (id: string) =>
			id === "hobo-sdk" ? ["@hobo/core"] : packagesOf(id);
		const changed = (path: string) =>
			affectedReleaseOciImages(
				imageInputs(tree(base), sdkPackages),
				imageInputs(tree({ ...base, [path]: "changed\n" }), sdkPackages),
			).map(({ id }) => id);
		for (const path of [
			"scripts/release/sdk-package-list.mts",
			"scripts/release/distributions.mts",
			"scripts/release/verify-cli-sdk-artifacts.mts",
			"scripts/release/cli-sdk-acceptance-child.mts",
			"scripts/release/financial-sdk-acceptance-child.mts",
			"scripts/release/iac-sdk-acceptance-child.mts",
			"scripts/release/fixtures/financial-sdk-scenario.json",
			"scripts/ci/vendor-runtime-grounding.mts",
			"scripts/release/npm-publish-scope.mts",
			"deploy/release/npm-scope-map.json",
		]) {
			expect(isReleaseOciLayerNoise(path), path).toBe(false);
			expect(changed(path), path).toEqual(["hobo-sdk", "hobo-cli", "hobo-mcp"]);
		}
		expect(changed("docs/unrelated.md")).toEqual([]);
	});

	it("builds the site for the example inputs it reads by path", () => {
		expect(affected({ "examples/try-site/yards.json": "[]\n" })).toEqual([
			"hobo-site",
		]);
	});

	it("treats an image the base does not have as new", () => {
		const base = {
			...BASE,
			"deploy/release/oci-images.json": json({
				...MANIFEST,
				images: MANIFEST.images.filter((entry) => entry.id !== "hobo-site"),
			}),
		};
		expect(
			affected(
				{ "deploy/release/oci-images.json": json(MANIFEST) },
				undefined,
				base,
			),
		).toEqual(["hobo-site"]);
	});

	it("fails closed when an image's package is not a lockfile importer", () => {
		expect(() =>
			imageInputs(tree(BASE), (id) =>
				id === "hobo-cli" ? ["@hobo/missing"] : [],
			),
		).toThrow(/@hobo\/missing is not a pnpm-lock.yaml importer/);
	});

	it("matches Turbo input globs relative to the package", () => {
		const inputs = [
			"$TURBO_DEFAULT$",
			"!**/*.md",
			"!test/**",
			"!vitest.*.config.*",
		];
		expect(isBuildInput("src/index.ts", inputs)).toBe(true);
		expect(isBuildInput("README.md", inputs)).toBe(false);
		expect(isBuildInput("src/deep/notes.md", inputs)).toBe(false);
		expect(isBuildInput("test/a/b.ts", inputs)).toBe(false);
		expect(isBuildInput("src/test/b.ts", inputs)).toBe(true);
		expect(isBuildInput("vitest.unit.config.ts", inputs)).toBe(false);
		expect(isBuildInput("anything", undefined)).toBe(true);
		expect(isBuildInput("src/a.ts", ["src/**"])).toBe(true);
		expect(isBuildInput("lib/a.ts", ["src/**"])).toBe(false);
	});

	it("keeps the site workspace in the scoped release input tree", () => {
		expect(
			releaseInputGitTree("HEAD", root).files.has("apps/site/package.json"),
		).toBe(true);
	});

	it(
		"resolves every image of the repository's own manifest",
		() => {
			const head = repoHeadImageInputs;
			if (!head) throw new Error("beforeAll did not resolve repo HEAD inputs");
			const manifest = loadReleaseOciManifest(root);
			expect([...head.keys()].sort()).toEqual(
				manifest.images.map(({ id }) => id).sort(),
			);
			expect(affectedReleaseOciImages(head, head)).toEqual([]);
		},
		REPO_MANIFEST_INTEGRATION_TIMEOUT_MS,
	);
});

describe("release input trees in a partial clone", () => {
	it("batch-reads base and HEAD blobs without one lazy fetch per blob", () => {
		const scratch = mkdtempSync(join(tmpdir(), "release-oci-partial-"));
		const previousTrace = process.env.GIT_TRACE;
		const git = (cwd: string, args: readonly string[]) =>
			execFileSync("git", args, {
				cwd,
				stdio: ["ignore", "pipe", "pipe"],
			})
				.toString("utf8")
				.trim();
		try {
			const origin = join(scratch, "origin");
			mkdirSync(origin);
			git(origin, ["init", "--quiet"]);
			git(origin, ["config", "user.email", "test@example.com"]);
			git(origin, ["config", "user.name", "Test"]);
			git(origin, ["config", "uploadpack.allowFilter", "true"]);
			const files = {
				"package.json": '{"packageManager":"pnpm@10"}\n',
				"pnpm-lock.yaml": "lockfileVersion: 9\n",
				"turbo.json": "{}\n",
				"deploy/release/oci-images.json": '{"images":[]}\n',
			};
			for (const [path, text] of Object.entries(files)) {
				const destination = join(origin, path);
				mkdirSync(dirname(destination), { recursive: true });
				writeFileSync(destination, text);
			}
			git(origin, ["add", "."]);
			git(origin, ["commit", "--quiet", "-m", "base"]);
			const headPackage = '{"packageManager":"pnpm@11"}\n';
			writeFileSync(join(origin, "package.json"), headPackage);
			git(origin, ["commit", "--quiet", "-am", "head"]);
			const base = git(origin, ["rev-parse", "HEAD^"]);
			const head = git(origin, ["rev-parse", "HEAD"]);
			const clone = join(scratch, "clone");
			git(scratch, [
				"clone",
				"--quiet",
				"--filter=blob:none",
				"--no-checkout",
				`file://${origin}`,
				clone,
			]);

			const trace = join(scratch, "trace.log");
			process.env.GIT_TRACE = trace;
			const paths = Object.keys(files);
			expect([...releaseInputGitTree(base, clone).read(paths)]).toEqual(
				Object.entries(files),
			);
			expect(releaseInputGitTree(head, clone).read(paths)).toEqual(
				new Map(Object.entries({ ...files, "package.json": headPackage })),
			);
			const fetches = readFileSync(trace, "utf8")
				.split("\n")
				.filter((line) => line.includes("git fetch"));
			expect(fetches.length).toBeLessThanOrEqual(2);
		} finally {
			if (previousTrace === undefined) delete process.env.GIT_TRACE;
			else process.env.GIT_TRACE = previousTrace;
			clearReleaseOciGitTreeCache();
			rmSync(scratch, { recursive: true, force: true });
		}
	});
});

describe("release contract partition", () => {
	const chain = ["hobo-sdk", "hobo-cli", "hobo-mcp"];
	const all = [
		...chain,
		"hobo-site",
		"hobo-codegen",
		"hobo-wasm-toolchain",
		"hobo-ci-serve",
	];

	it("covers every selected contract exactly once and builds the candidate chain on one worker", () => {
		for (let mask = 0; mask < 2 ** all.length; mask++) {
			const selected = all.filter((_, i) => mask & (1 << i));
			for (let count = 1; count <= 16; count++) {
				const partitions = Array.from({ length: count }, (_, index) =>
					releaseOciShard(selected, index, count),
				);
				expect(partitions.flat().sort()).toEqual([...selected].sort());
				const owners = partitions.filter((ids) =>
					ids.some((id) => chain.includes(id)),
				);
				expect(owners).toHaveLength(
					selected.some((id) => chain.includes(id)) ? 1 : 0,
				);
				expect(owners.flat().filter((id) => chain.includes(id))).toEqual(
					chain.filter((id) => selected.includes(id)),
				);
			}
		}
	});
	it("rejects invalid shard coordinates", () => {
		for (const [index, count] of [
			[-1, 2],
			[2, 2],
			[0, 0],
			[0.5, 2],
			[0, NaN],
		] as const)
			expect(() => releaseOciShard(all, index, count)).toThrow();
	});
});
