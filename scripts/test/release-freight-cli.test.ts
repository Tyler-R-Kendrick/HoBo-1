import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	cliBuildPlan,
	cliBundlePlan,
	packCliBundle,
	restoreCliBundle,
} from "../release/release-freight-cli.mts";

const REVISION = "0123456789abcdef0123456789abcdef01234567";
const OTHER = "fedcba9876543210fedcba9876543210fedcba98";

const dryRun = (
	tasks: readonly {
		package: string;
		directory: string;
		outputs?: readonly string[];
	}[],
) =>
	JSON.stringify({
		tasks: tasks.map((task) => ({
			taskId: `${task.package}#build`,
			task: "build",
			package: task.package,
			directory: task.directory,
			outputs: task.outputs ?? ["dist/**"],
		})),
	});

function workspace(): string {
	const root = mkdtempSync(join(tmpdir(), "hobo-cli-bundle-"));
	for (const [dir, file] of [
		["apps/cli", "index.js"],
		["packages/internal/cd/core", "provenance/index.js"],
	] as const) {
		mkdirSync(join(root, dir, "dist", file, ".."), { recursive: true });
		writeFileSync(join(root, dir, "dist", file), `// ${dir}\n`);
		writeFileSync(join(root, dir, "package.json"), "{}");
	}
	return root;
}

const plan = cliBundlePlan(
	dryRun([
		{ package: "@hobo/cli", directory: "apps/cli" },
		{ package: "@hobo/cd-core", directory: "packages/internal/cd/core" },
	]),
);

describe("cliBundlePlan", () => {
	it("keeps native external compilers and falls back on other internal compilers or cache hits", () => {
		const batch = (command: string, status?: string) =>
			cliBuildPlan(
				JSON.stringify({
					tasks: [
						{
							package: "@hobo/cli",
							directory: "apps/cli",
							outputs: ["dist/**"],
							command,
							cache: status ? { status } : undefined,
						},
						{
							package: "external",
							directory: "external/source",
							outputs: ["dist/**"],
							command: "tsc -p tsconfig.json",
						},
					],
				}),
			).batch;
		expect(batch("tsrs -p tsconfig.json", "MISS")).toBe(true);
		expect(batch("tsrs -p tsconfig.json", "HIT")).toBe(false);
		expect(batch("tsrs -p tsconfig.json")).toBe(false);
		expect(batch("tsc -p tsconfig.json", "MISS")).toBe(false);
		expect(batch("tsrs -p tsconfig.json && tsc -p worker.json", "MISS")).toBe(
			false,
		);
	});
	it("reads the @hobo/cli build closure from turbo's dry run, sorted", () => {
		expect(plan.map((entry) => entry.directory)).toEqual([
			"apps/cli",
			"packages/internal/cd/core",
		]);
	});

	it("refuses a closure without @hobo/cli", () => {
		expect(() =>
			cliBundlePlan(
				dryRun([
					{ package: "@hobo/cd-core", directory: "packages/internal/cd/core" },
				]),
			),
		).toThrow(/@hobo\/cli/u);
	});

	it("refuses a task whose outputs are not dist/** (it would ship half a build)", () => {
		expect(() =>
			cliBundlePlan(
				dryRun([
					{ package: "@hobo/cli", directory: "apps/cli" },
					{
						package: "@hobo/x",
						directory: "packages/x",
						outputs: ["dist/**", "generated/**"],
					},
				]),
			),
		).toThrow(/@hobo\/x/u);
	});

	it("refuses a directory outside packages/", () => {
		for (const directory of ["../etc", "/abs/packages/x", "packages/../x"])
			expect(() =>
				cliBundlePlan(
					dryRun([
						{ package: "@hobo/cli", directory: "apps/cli" },
						{ package: "@hobo/x", directory },
					]),
				),
			).toThrow(/packages\//u);
	});

	it("refuses an archive that holds a link", () => {
		const staged = workspace();
		writeFileSync(
			join(staged, "hobo-release-cli.json"),
			JSON.stringify({
				schema: "hobo.release-cli-bundle/v1",
				revision: REVISION,
				packages: [
					{ package: "@hobo/cli", directory: "apps/cli" },
					{ package: "@hobo/cd-core", directory: "packages/internal/cd/core" },
				],
			}),
		);
		spawnSync("ln", ["-s", "/etc", join(staged, "apps/cli/dist/etc")]);
		const linked = join(staged, "..", `${REVISION.slice(0, 8)}-link.tgz`);
		spawnSync("tar", [
			"-czf",
			linked,
			"-C",
			staged,
			"hobo-release-cli.json",
			"apps/cli/dist",
			"packages/internal/cd/core/dist",
		]);
		const digest = `sha256:${spawnSync("sha256sum", [linked], {
			encoding: "utf8",
		}).stdout.slice(0, 64)}`;
		expect(() =>
			restoreCliBundle({
				root: workspace(),
				bundle: linked,
				digest,
				revision: REVISION,
			}),
		).toThrow(/link/u);
	});
});

describe("packCliBundle + restoreCliBundle", () => {
	it("round-trips the built closure bound to its revision and digest", () => {
		const source = workspace();
		const out = join(mkdtempSync(join(tmpdir(), "hobo-cli-out-")), "cli.tgz");
		const packed = packCliBundle({
			root: source,
			plan,
			revision: REVISION,
			out,
		});
		expect(packed.digest).toMatch(/^sha256:[0-9a-f]{64}$/u);
		utimesSync(join(source, "apps/cli/dist/index.js"), 1, 1);
		const repeat = packCliBundle({
			root: source,
			plan,
			revision: REVISION,
			out: join(source, "repeat.tgz"),
		});
		expect(repeat.digest).toBe(packed.digest);
		const target = workspace();
		spawnSync("rm", ["-rf", join(target, "apps/cli/dist")]);
		spawnSync("rm", ["-rf", join(target, "packages/internal/cd/core/dist")]);
		restoreCliBundle({
			root: target,
			bundle: out,
			digest: packed.digest,
			revision: REVISION,
		});
		expect(
			readFileSync(
				join(target, "packages/internal/cd/core/dist/provenance/index.js"),
				"utf8",
			),
		).toBe("// packages/internal/cd/core\n");
		expect(existsSync(join(target, "apps/cli/dist/index.js"))).toBe(true);
	});

	it("refuses to pack a closure that was not built", () => {
		const source = workspace();
		spawnSync("rm", ["-rf", join(source, "packages/internal/cd/core/dist")]);
		expect(() =>
			packCliBundle({
				root: source,
				plan,
				revision: REVISION,
				out: join(source, "cli.tgz"),
			}),
		).toThrow(/packages\/internal\/cd\/core\/dist/u);
	});

	it("refuses a bundle whose digest is not the build job's", () => {
		const source = workspace();
		const out = join(source, "cli.tgz");
		packCliBundle({ root: source, plan, revision: REVISION, out });
		for (const digest of ["", "sha256:abc", `sha256:${"0".repeat(64)}`])
			expect(() =>
				restoreCliBundle({
					root: workspace(),
					bundle: out,
					digest,
					revision: REVISION,
				}),
			).toThrow(/digest/u);
	});

	it("refuses a bundle built from another revision than this checkout", () => {
		const source = workspace();
		const out = join(source, "cli.tgz");
		const { digest } = packCliBundle({
			root: source,
			plan,
			revision: REVISION,
			out,
		});
		expect(() =>
			restoreCliBundle({
				root: workspace(),
				bundle: out,
				digest,
				revision: OTHER,
			}),
		).toThrow(/revision/u);
	});

	it("refuses an archive that writes anywhere but a planned dist/", () => {
		const source = workspace();
		const out = join(source, "cli.tgz");
		const { digest } = packCliBundle({
			root: source,
			plan,
			revision: REVISION,
			out,
		});
		const staged = mkdtempSync(join(tmpdir(), "hobo-cli-evil-"));
		spawnSync("tar", ["-xzf", out, "-C", staged]);
		mkdirSync(join(staged, "apps/cli/src"), { recursive: true });
		writeFileSync(join(staged, "apps/cli/src/evil.js"), "x");
		const evil = join(staged, "..", `${digest.slice(7, 15)}-evil.tgz`);
		spawnSync("tar", [
			"-czf",
			evil,
			"-C",
			staged,
			"hobo-release-cli.json",
			"packages",
		]);
		const evilDigest = `sha256:${spawnSync("sha256sum", [evil], {
			encoding: "utf8",
		}).stdout.slice(0, 64)}`;
		expect(() =>
			restoreCliBundle({
				root: workspace(),
				bundle: evil,
				digest: evilDigest,
				revision: REVISION,
			}),
		).toThrow(/outside/u);
	});

	it("refuses an archive that holds a link", () => {
		const staged = workspace();
		writeFileSync(
			join(staged, "hobo-release-cli.json"),
			JSON.stringify({
				schema: "hobo.release-cli-bundle/v1",
				revision: REVISION,
				packages: [
					{ package: "@hobo/cli", directory: "apps/cli" },
					{ package: "@hobo/cd-core", directory: "packages/internal/cd/core" },
				],
			}),
		);
		spawnSync("ln", ["-s", "/etc", join(staged, "apps/cli/dist/etc")]);
		const linked = join(staged, "..", `${REVISION.slice(0, 8)}-link.tgz`);
		spawnSync("tar", [
			"-czf",
			linked,
			"-C",
			staged,
			"hobo-release-cli.json",
			"apps/cli/dist",
			"packages/internal/cd/core/dist",
		]);
		const digest = `sha256:${spawnSync("sha256sum", [linked], {
			encoding: "utf8",
		}).stdout.slice(0, 64)}`;
		expect(() =>
			restoreCliBundle({
				root: workspace(),
				bundle: linked,
				digest,
				revision: REVISION,
			}),
		).toThrow(/link/u);
	});
});
