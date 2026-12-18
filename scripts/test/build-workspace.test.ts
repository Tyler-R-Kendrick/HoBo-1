import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import fc from "fast-check";
import {
	type BuildSteps,
	dependencyClosure,
	inlineScripts,
	parseArgs,
	parseBuildScript,
	planBuild,
	type ResolvedConfig,
	readWorkspace,
	resolveConfig,
	selectBuild,
	staleBuildInfo,
	turboBuildEdges,
	type WorkspacePackage,
	withLifecycle,
	wrapperPath,
} from "../dev/build-workspace.mts";
import { readWorkspaceInventory } from "../lib/workspace-packages.mts";

const ROOT = "/repo";
const emitting: ResolvedConfig = {
	outDir: "/repo/out",
	rootDirSet: true,
	noEmit: false,
};

function pkg(
	name: string,
	dependencies: string[] = [],
	steps: BuildSteps = parseBuildScript("tsrs -p tsconfig.json"),
	dir = `packages/${name}`,
): WorkspacePackage {
	return { name, dir, dependencies, steps };
}

describe("parseBuildScript", () => {
	it("collects consecutive compiler invocations as projects", () => {
		assert.deepEqual(
			parseBuildScript(
				"tsrs -p tsconfig.build.json && tsc -p tsconfig.domain.json",
			),
			{
				pre: [],
				configs: ["tsconfig.build.json", "tsconfig.domain.json"],
				post: [],
			},
		);
	});

	it("keeps generator and bundler steps around the compile", () => {
		assert.deepEqual(
			parseBuildScript(
				"node gen.mts && tsgo -p tsconfig.json && node scripts/build-client.mjs",
			),
			{
				pre: ["node gen.mts"],
				configs: ["tsconfig.json"],
				post: ["node scripts/build-client.mjs"],
			},
		);
	});

	it("runs a build with no compiler invocation as a post step", () => {
		assert.deepEqual(parseBuildScript("astro build"), {
			pre: [],
			configs: [],
			post: ["astro build"],
		});
	});

	it("treats a compile after another command as a post step", () => {
		assert.deepEqual(
			parseBuildScript("tsrs -p a.json && node x.mjs && tsrs -p b.json"),
			{ pre: [], configs: ["a.json"], post: ["node x.mjs", "tsrs -p b.json"] },
		);
	});

	it("moves all declared checked-in generator checks after the single compile", () => {
		const build = parseBuildScript("node gen.mts && tsrs -p tsconfig.json");
		const scripts = { "build:verify-generated": "node gen.mts --check" };
		assert.deepEqual(withLifecycle(build, scripts), build);
		assert.deepEqual(withLifecycle(build, scripts, true), {
			pre: [],
			configs: ["tsconfig.json"],
			post: ["node gen.mts --check"],
		});
		assert.throws(
			() =>
				withLifecycle(build, { ...scripts, prebuild: "node new.mts" }, true),
			/must cover every precompile step/u,
		);
	});

	it("accepts a checked-in generator sequence only when every step is verified in order", () => {
		fc.assert(
			fc.property(
				fc.uniqueArray(fc.integer({ min: 0, max: 100 }), {
					minLength: 2,
					maxLength: 6,
				}),
				(ids) => {
					const generators = ids.map((id) => `node gen-${id}.mts`);
					const checks = generators.map((command) => `${command} --check`);
					const build = parseBuildScript(
						[...generators, "tsrs -p tsconfig.json"].join(" && "),
					);
					const scripts = { "build:verify-generated": checks.join(" && ") };
					assert.deepEqual(withLifecycle(build, scripts, true).post, checks);
					for (const incomplete of [
						checks.slice(1),
						[...checks].reverse(),
						generators,
					]) {
						const mutated = {
							"build:verify-generated": incomplete.join(" && "),
						};
						assert.throws(
							() => withLifecycle(build, mutated, true),
							/must cover every precompile step/u,
						);
					}
				},
			),
		);
	});
});

describe("withLifecycle", () => {
	it("wraps the build with prebuild and postbuild scripts, inlined", () => {
		assert.deepEqual(
			withLifecycle(parseBuildScript("tsrs -p tsconfig.json"), {
				prebuild: "pnpm run gen && node b.mjs",
				gen: "node a.mjs",
				postbuild: "y",
			}),
			{
				pre: ["node a.mjs", "node b.mjs"],
				configs: ["tsconfig.json"],
				post: ["y"],
			},
		);
	});
});

describe("inlineScripts", () => {
	it("expands pnpm run steps into the package's own scripts", () => {
		assert.deepEqual(
			inlineScripts("pnpm run a && astro build", {
				a: "pnpm run b && node a.mjs",
				b: "node b.mjs",
			}),
			["node b.mjs", "node a.mjs", "astro build"],
		);
	});

	it("keeps unknown or recursive scripts as pnpm runs", () => {
		assert.deepEqual(inlineScripts("pnpm run missing", {}), [
			"pnpm run missing",
		]);
		assert.deepEqual(inlineScripts("pnpm run a", { a: "pnpm run a" }), [
			"pnpm run a",
		]);
	});
});

describe("turboBuildEdges", () => {
	it("reads explicit cross-package build edges", () => {
		const edges = turboBuildEdges(
			JSON.stringify({
				tasks: {
					build: { dependsOn: ["^build"] },
					"@hobo/cli#build": {
						dependsOn: ["^build", "@hobo/bindles-hono#build"],
					},
					"@hobo/cli#test": { dependsOn: ["@hobo/other#build"] },
				},
			}),
		);
		assert.deepEqual([...edges], [["@hobo/cli", ["@hobo/bindles-hono"]]]);
	});
});

describe("selectBuild", () => {
	const packages = [
		pkg("app", ["lib"], parseBuildScript("tsrs -p tsconfig.json"), "apps/app"),
		pkg("lib", ["core"]),
		pkg("core"),
		pkg(
			"example",
			["core"],
			parseBuildScript("tsrs -p tsconfig.json"),
			"examples/x",
		),
		pkg("nobuild", [], parseBuildScript("")),
	];

	it("orders dependencies first and keeps only buildable packages", () => {
		assert.deepEqual(
			selectBuild([...packages, pkg("leaf", ["nobuild"])], ["leaf"]).map(
				(p) => p.name,
			),
			["leaf"],
		);
		assert.deepEqual(
			selectBuild(packages, ["app"]).map((p) => p.name),
			["core", "lib", "app"],
		);
	});

	it("includes packages without build steps when selecting install dependencies", () => {
		const runtimeOnly = pkg("runtime-only", [], parseBuildScript(""));
		const application = pkg("application", ["runtime-only"]);
		assert.deepEqual(
			selectBuild([application, runtimeOnly], ["application"], true).map(
				({ name }) => name,
			),
			["runtime-only", "application"],
		);
	});

	it("defaults to packages, apps and tools", () => {
		assert.deepEqual(
			selectBuild(packages, []).map((p) => p.name),
			["core", "lib", "app"],
		);
	});

	it("rejects unknown packages and cycles", () => {
		assert.throws(() => selectBuild(packages, ["missing"]), /unknown package/u);
		assert.throws(
			() => selectBuild([pkg("a", ["b"]), pkg("b", ["a"])], ["a"]),
			/cycle/u,
		);
	});
});

describe("resolveConfig", () => {
	it("follows relative extends for outDir, rootDir and noEmit", () => {
		const files = new Map<string, string>([
			[
				"/repo/tsconfig.base.json",
				JSON.stringify({
					compilerOptions: { declaration: true },
				}),
			],
			[
				"/repo/packages/a/tsconfig.json",
				JSON.stringify({
					extends: "../../tsconfig.base.json",
					compilerOptions: { outDir: "dist", rootDir: "src" },
				}),
			],
			[
				"/repo/packages/a/tsconfig.check.json",
				JSON.stringify({
					extends: "./tsconfig.json",
					compilerOptions: { noEmit: true },
				}),
			],
			[
				"/repo/packages/b/tsconfig.json",
				JSON.stringify({
					extends: "astro/tsconfigs/strict",
				}),
			],
		]);
		const read = (path: string) => files.get(path) ?? "";
		assert.deepEqual(resolveConfig("/repo/packages/a/tsconfig.json", read), {
			outDir: "/repo/packages/a/dist",
			rootDirSet: true,
			noEmit: false,
		});
		assert.equal(
			resolveConfig("/repo/packages/a/tsconfig.check.json", read).noEmit,
			true,
		);
		assert.deepEqual(resolveConfig("/repo/packages/b/tsconfig.json", read), {
			outDir: undefined,
			rootDirSet: false,
			noEmit: false,
		});
	});
});

describe("planBuild", () => {
	const packages = [
		pkg("core"),
		pkg(
			"cf",
			["core"],
			parseBuildScript("tsrs -p tsconfig.json && tsrs -p tsconfig.worker.json"),
		),
		pkg("app", ["cf"]),
	];
	const resolveFn = (path: string): ResolvedConfig =>
		path.endsWith("tsconfig.worker.json")
			? { ...emitting, noEmit: true }
			: path.startsWith("/repo/packages/core/")
				? { ...emitting, rootDirSet: false }
				: emitting;
	const plan = planBuild(ROOT, packages, resolveFn);
	const wrapper = (name: string, config = "tsconfig.json") =>
		plan.wrappers.get(wrapperPath(ROOT, `packages/${name}`, config));

	it("writes composite wrappers that extend the package config", () => {
		assert.deepEqual(wrapper("core"), {
			extends: "../../../tsconfig.json",
			compilerOptions: {
				composite: true,
				tsBuildInfoFile: "./tsconfig.tsbuildinfo",
				rootDir: "../../..",
			},
			references: [],
		});
	});

	it("references emitting upstream projects but not check-only ones", () => {
		assert.deepEqual(wrapper("app")?.references, [
			{ path: "../../../../cf/node_modules/.cache/hobo-build/tsconfig.json" },
		]);
		assert.deepEqual(wrapper("cf", "tsconfig.worker.json")?.references, [
			{
				path: "../../../../core/node_modules/.cache/hobo-build/tsconfig.json",
			},
			{ path: "tsconfig.json" },
		]);
	});

	it("lists every project in the solution", () => {
		assert.equal(plan.solution.references.length, plan.wrappers.size);
		assert.equal(plan.wrappers.size, 4);
	});

	it("finds the projects a pre-step needs", () => {
		assert.deepEqual(
			dependencyClosure(plan, "app").map((p) => `${p.pkg}:${p.config}`),
			["cf:tsconfig.json", "cf:tsconfig.worker.json", "core:tsconfig.json"],
		);
	});

	it("follows dependencies through packages that have no build", () => {
		const workspace = [
			...packages,
			pkg("site", ["example"], parseBuildScript("astro build"), "apps/site"),
			pkg("example", ["core"], parseBuildScript(""), "examples/x"),
		];
		const sitePlan = planBuild(
			ROOT,
			selectBuild(workspace, ["site"]),
			resolveFn,
		);
		assert.deepEqual(
			dependencyClosure(sitePlan, "site", workspace).map((p) => p.pkg),
			["core"],
		);
		assert.deepEqual(dependencyClosure(sitePlan, "site"), []);
	});
});

describe("staleBuildInfo", () => {
	it("drops build info whose outputs were deleted", () => {
		const dir = mkdtempSync(join(tmpdir(), "build-workspace-"));
		try {
			mkdirSync(join(dir, "kept"));
			writeFileSync(join(dir, "kept.tsbuildinfo"), "");
			writeFileSync(join(dir, "gone.tsbuildinfo"), "");
			const project = (name: string, resolved: ResolvedConfig) => ({
				pkg: name,
				config: "tsconfig.json",
				wrapper: join(dir, `${name}.json`),
				buildInfo: join(dir, `${name}.tsbuildinfo`),
				resolved,
			});
			assert.deepEqual(
				staleBuildInfo([
					project("kept", { ...emitting, outDir: join(dir, "kept") }),
					project("gone", { ...emitting, outDir: join(dir, "gone") }),
					project("check", { ...emitting, noEmit: true, outDir: undefined }),
				]),
				[join(dir, "gone.tsbuildinfo")],
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("parseArgs", () => {
	it("accepts turbo-style filters, clean, no-check and builders", () => {
		assert.deepEqual(
			parseArgs([
				"--filter",
				"@hobo/cli...",
				"--clean",
				"--no-check",
				"--builders",
				"2",
			]),
			{ packages: ["@hobo/cli"], clean: true, noCheck: true, builders: 2 },
		);
		assert.throws(() => parseArgs(["--builders", "0"]), /positive integer/u);
		assert.throws(() => parseArgs(["--nope"]), /unknown argument/u);
	});
});

it("shares discovery while keeping build-only edges out of the dependency inventory", () => {
	const root = mkdtempSync(join(tmpdir(), "hobo-inventory-"));
	try {
		writeFileSync(
			join(root, "pnpm-workspace.yaml"),
			"packages:\n  - 'pkgs/*' # nested\n  - pkgs/a\n",
		);
		for (const name of ["a", "b", "c"]) {
			const dir = join(root, "pkgs", name);
			mkdirSync(dir, { recursive: true });
			writeFileSync(
				join(dir, "package.json"),
				JSON.stringify(
					name === "a"
						? {
								name,
								dependencies: { external: "1" },
								devDependencies: { b: "workspace:*" },
								peerDependencies: { b: "*" },
								optionalDependencies: { a: "*" },
							}
						: { name },
				),
			);
		}
		writeFileSync(
			join(root, "turbo.json"),
			JSON.stringify({ tasks: { "a#build": { dependsOn: ["c#build"] } } }),
		);
		const packages = readWorkspaceInventory(root);
		assert.deepEqual(
			packages.map(({ name }) => name),
			["a", "b", "c"],
		);
		assert.deepEqual(packages[0]?.dependencies, ["external", "b", "b", "a"]);
		assert.deepEqual(readWorkspace(root)[0]?.dependencies, ["b", "c"]);
		writeFileSync(join(root, "pkgs/b/package.json"), "{");
		assert.throws(() => readWorkspaceInventory(root), SyntaxError);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
