import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkSpecsDrift } from "../checks/specs-drift.mts";
import type { ModelChecker } from "../lib/model-check.mts";
import {
	loadSpecsManifest,
	materializeMutation,
	parseSpecsManifest,
	runSpecEntry,
	type TlaSpecEntry,
} from "../lib/tla-model-runner.mts";
import { testRunner } from "./support/test-runner.ts";

const { describe, it } = await testRunner();

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function fakeChecker(script: string): ModelChecker {
	return {
		command: process.execPath,
		prefix: ["-e", script, "--"],
		dropped: new Set(["-cleanup"]),
		droppedWithValue: new Set(["-metadir"]),
	};
}

function initGitFixture(dir: string): void {
	execFileSync("git", ["init", "-q"], { cwd: dir });
	execFileSync("git", ["add", "."], { cwd: dir });
}

describe("tla-model-runner v2", () => {
	it("rejects v1 manifests and empty cfgOverride/cfgAppend fields", () => {
		assert.throws(
			() =>
				parseSpecsManifest(
					JSON.stringify({
						version: 1,
						tlcSha256: "deadbeef",
						specs: [],
					}),
				),
			/version must be 2/u,
		);
		for (const field of ["cfgOverride", "cfgAppend"]) {
			assert.throws(
				() =>
					parseSpecsManifest(
						JSON.stringify({
							version: 2,
							specs: [
								{
									id: "sample",
									module: "Sample",
									tla: "Sample.tla",
									cfg: "Sample.cfg",
									mutations: [
										{
											label: "M",
											expectPass: true,
											edits: [],
											[field]: "",
										},
									],
									witnesses: [],
								},
							],
						}),
					),
				new RegExp(field, "u"),
			);
		}
	});

	it("materializes cfgEdits, cfgOverride, cfgAppend, and expectPass mutations", () => {
		const origTla = "---- MODULE Sample ----\nInv == TRUE\n====\n";
		const origCfg = "SPECIFICATION Spec\nINVARIANT Inv\n";
		const edited = materializeMutation(origTla, origCfg, "Sample", {
			label: "EditedCfg",
			expectPass: true,
			edits: [],
			cfgEdits: [{ find: "INVARIANT Inv", replace: "INVARIANT Alt" }],
			cfgAppend: "CHECK_DEADLOCK FALSE",
		});
		assert.equal(edited.tla, "---- MODULE EditedCfg ----\nInv == TRUE\n====\n");
		assert.equal(
			edited.cfg,
			"SPECIFICATION Spec\nINVARIANT Alt\n\nCHECK_DEADLOCK FALSE\n",
		);
		const overridden = materializeMutation(origTla, origCfg, "Sample", {
			label: "OverriddenCfg",
			invariant: "Inv",
			edits: [{ find: "Inv == TRUE", replace: "Inv == FALSE" }],
			cfgOverride: "SPECIFICATION Spec\nCHECK_DEADLOCK FALSE\nINVARIANT Inv\n",
		});
		assert.equal(
			overridden.cfg,
			"SPECIFICATION Spec\nCHECK_DEADLOCK FALSE\nINVARIANT Inv\n",
		);
	});

	it("runs base, violation, pass, and witness cases with injected checkers", () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-tla-runner-entry-"));
		try {
			writeFileSync(
				join(dir, "Sample.tla"),
				"---- MODULE Sample ----\nSafe == TRUE\nWitness == FALSE\n====\n",
			);
			writeFileSync(
				join(dir, "Sample.cfg"),
				"SPECIFICATION Spec\nINVARIANT Safe\n",
			);
			const spec: TlaSpecEntry = {
				id: "sample",
				module: "Sample",
				tla: "Sample.tla",
				cfg: "Sample.cfg",
				mutations: [
					{
						label: "BrokenSafe",
						invariant: "Safe",
						edits: [{ find: "Safe == TRUE", replace: "Safe == FALSE" }],
					},
					{
						label: "PassingVariant",
						expectPass: true,
						edits: [],
						cfgAppend: "CHECK_DEADLOCK FALSE",
					},
				],
				witnesses: ["Witness"],
			};
			const checker = fakeChecker(
				`const fs = require("node:fs");
				const args = process.argv.slice(1);
				const cfg = fs.readFileSync(args[args.indexOf("-config") + 1], "utf8");
				const tla = fs.readFileSync(args[args.length - 1], "utf8");
				if (tla.includes("MODULE BrokenSafe")) {
					process.stdout.write("Error: Invariant Safe is violated.\\n");
					process.exit(12);
				}
				if (cfg.includes("INVARIANT Witness")) {
					process.stdout.write("Error: The invariant of Witness is equal to FALSE\\n");
					process.exit(12);
				}
				process.stdout.write("Model checking completed. No error has been found.\\n1 states generated, 1 distinct states found\\n");`,
			);
			assert.doesNotThrow(() =>
				runSpecEntry(dir, spec, { checkers: [checker] }),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("partitions specs/specs.json cleanly across --shard and --jobs flags", () => {
		const manifest = loadSpecsManifest(repoRoot);
		const all = execFileSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"scripts/checks/run-tla-suite.mts",
				"--list",
				"--jobs=2",
			],
			{ cwd: repoRoot, encoding: "utf8" },
		)
			.trim()
			.split("\n");
		assert.equal(all.length, manifest.specs.length);
		assert.equal(new Set(all).size, all.length);
		const shard0 = execFileSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"scripts/checks/run-tla-suite.mts",
				"--list",
				"--jobs",
				"2",
				"--shard",
				"0/2",
			],
			{ cwd: repoRoot, encoding: "utf8" },
		)
			.trim()
			.split("\n");
		const shard1 = execFileSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"scripts/checks/run-tla-suite.mts",
				"--list",
				"--shard=1/2",
			],
			{ cwd: repoRoot, encoding: "utf8" },
		)
			.trim()
			.split("\n");
		assert.equal(shard0.length + shard1.length, all.length);
		assert.deepEqual([...shard0, ...shard1].sort(), [...all].sort());
	});

	it("reports zero drift across the repository", () => {
		assert.deepEqual(checkSpecsDrift(repoRoot), []);
	});

	it("allows Z3 and inline wrappers while flagging file-backed model-check wrappers", () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-specs-drift-"));
		try {
			const modelDir = join(dir, "packages/sample/model");
			mkdirSync(join(dir, "specs"), { recursive: true });
			mkdirSync(modelDir, { recursive: true });
			writeFileSync(
				join(modelDir, "Demo.tla"),
				"---- MODULE Demo ----\nSafe == TRUE\n====\n",
			);
			writeFileSync(join(modelDir, "Demo.cfg"), "SPECIFICATION Spec\n");
			writeFileSync(
				join(modelDir, "check-z3.mts"),
				'import { execFileSync } from "node:child_process";\nexecFileSync("z3", []);\n',
			);
			writeFileSync(
				join(modelDir, "check-inline.mts"),
				'import { runBoundedModelCheck } from "../../../scripts/lib/model-check.mts";\nrunBoundedModelCheck([], ".");\n',
			);
			writeFileSync(
				join(dir, "specs/specs.json"),
				JSON.stringify({
					version: 2,
					specs: [
						{
							id: "demo",
							module: "Demo",
							tla: "packages/sample/model/Demo.tla",
							cfg: "packages/sample/model/Demo.cfg",
							mutations: [
								{
									label: "OverrideOnly",
									expectPass: true,
									edits: [],
									cfgOverride: "SPECIFICATION Spec\nCHECK_DEADLOCK FALSE\n",
								},
							],
							witnesses: [],
						},
					],
				}),
			);
			initGitFixture(dir);
			assert.deepEqual(checkSpecsDrift(dir), []);
			writeFileSync(
				join(modelDir, "check-demo.mts"),
				'import { createModelCheck } from "../../../scripts/lib/model-check.mts";\nconst f = "Demo.tla";\ncreateModelCheck(".", "Demo")(f, "", "");\n',
			);
			initGitFixture(dir);
			const issues = checkSpecsDrift(dir);
			assert.equal(issues.length, 1);
			assert.match(issues[0] ?? "", /check-demo\.mts/u);
			assert.equal(
				readFileSync(join(dir, "specs/specs.json"), "utf8").length > 0,
				true,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
