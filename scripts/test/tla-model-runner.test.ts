import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { checkSpecsDrift } from "../checks/specs-drift.mts";
import {
	applyTextEdit,
	materializeMutation,
	materializeWitness,
	PINNED_TLC_SHA256,
	parseSpecsManifest,
} from "../lib/tla-model-runner.mts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("TLA+ model runner", () => {
	it("applies unique edits and disambiguates duplicate lines with afterMarker", () => {
		const single = applyTextEdit(
			"alpha\nbeta\ngamma\n",
			{ find: "beta", replace: "delta" },
			"single",
		);
		assert.equal(single, "alpha\ndelta\ngamma\n");

		assert.throws(
			() =>
				applyTextEdit(
					"dup\ndup\n",
					{ find: "dup", replace: "one" },
					"duplicate",
				),
			/did not match uniquely/u,
		);

		const scoped = applyTextEdit(
			"Pre ==\n  TRUE\nPost ==\n  TRUE\n",
			{ find: "TRUE", replace: "FALSE", afterMarker: "\nPost ==" },
			"scoped",
		);
		assert.equal(scoped, "Pre ==\n  TRUE\nPost ==\n  FALSE\n");
	});

	it("materializes mutations with cfgEdits and witness configs", () => {
		const origTla =
			"---- MODULE Example ----\nGuard == valid\nInvariant == guard\n====";
		const origCfg =
			"SPECIFICATION Spec\nINVARIANT Extra\nINVARIANT Invariant\n";
		const mutated = materializeMutation(origTla, origCfg, "Example", {
			label: "MissingGuard",
			invariant: "Invariant",
			edits: [{ find: "Guard == valid", replace: "Guard == TRUE" }],
			cfgEdits: [{ find: "INVARIANT Extra\n", replace: "" }],
		});
		assert.equal(
			mutated.tla,
			"---- MODULE MissingGuard ----\nGuard == TRUE\nInvariant == guard\n====",
		);
		assert.equal(mutated.cfg, "SPECIFICATION Spec\nINVARIANT Invariant\n");

		const witness = materializeWitness(
			origTla,
			origCfg,
			"Example",
			"NeverDone",
		);
		assert.equal(witness.label, "WitnessNeverDone");
		assert.match(witness.tla, /---- MODULE WitnessNeverDone ----/u);
		assert.equal(witness.cfg, `${origCfg}\nINVARIANT NeverDone\n`);

		const passMutation = parseSpecsManifest(
			JSON.stringify({
				version: 1,
				tlcSha256: PINNED_TLC_SHA256,
				specs: [
					{
						id: "pass-example",
						module: "Example",
						tla: "packages/core/example/model/Example.tla",
						cfg: "packages/core/example/model/Example.cfg",
						mutations: [
							{
								label: "NoLateCommit",
								expectPass: true,
								edits: [{ find: "Guard == valid", replace: "Guard == TRUE" }],
								cfgEdits: [
									{
										find: "INVARIANT Invariant",
										replace: "INVARIANT Invariant\nINVARIANT NeverLate",
									},
								],
							},
						],
						witnesses: [],
					},
				],
			}),
		);
		const parsedPass = passMutation.specs[0]?.mutations[0];
		assert.equal(parsedPass?.expectPass, true);
		assert.throws(
			() =>
				parseSpecsManifest(
					JSON.stringify({
						version: 1,
						tlcSha256: PINNED_TLC_SHA256,
						specs: [
							{
								id: "bad-pass",
								module: "Example",
								tla: "a.tla",
								cfg: "a.cfg",
								mutations: [
									{
										label: "BadPass",
										expectPass: true,
										invariant: "Invariant",
										edits: [{ find: "x", replace: "y" }],
									},
								],
								witnesses: [],
							},
						],
					}),
				),
			/cannot specify "invariant"/u,
		);
	});

	it("lists every consolidated spec from specs/specs.json and partitions cleanly across shards", () => {
		const result = spawnSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"scripts/checks/run-tla-suite.mts",
				"--list",
			],
			{ cwd: repoRoot, encoding: "utf8" },
		);
		assert.equal(result.status, 0, result.stderr);
		const ids = result.stdout.trim().split("\n").filter(Boolean);
		assert.equal(ids.length, 68);
		assert.ok(ids.includes("topic-policy"));
		assert.ok(ids.includes("aws-static-schedule"));
		assert.ok(ids.includes("catalog-pricing"));
		assert.ok(ids.includes("bindle-composed-mapping"));
		assert.ok(ids.includes("rivet-document-binding"));
		assert.ok(ids.includes("rivet-kv-binding"));
		assert.ok(ids.includes("bindle-kv-timer"));

		const shard0 = spawnSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"scripts/checks/run-tla-suite.mts",
				"--list",
				"--shard=0/2",
			],
			{ cwd: repoRoot, encoding: "utf8" },
		);
		const shard1 = spawnSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"scripts/checks/run-tla-suite.mts",
				"--list",
				"--shard=1/2",
			],
			{ cwd: repoRoot, encoding: "utf8" },
		);
		assert.equal(shard0.status, 0, shard0.stderr);
		assert.equal(shard1.status, 0, shard1.stderr);
		const ids0 = shard0.stdout.trim().split("\n").filter(Boolean);
		const ids1 = shard1.stdout.trim().split("\n").filter(Boolean);
		assert.equal(ids0.length + ids1.length, 68);
		assert.deepEqual(new Set([...ids0, ...ids1]), new Set(ids));

		const outOfRange = spawnSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"scripts/checks/run-tla-suite.mts",
				"--list",
				"--shard=2/2",
			],
			{ cwd: repoRoot, encoding: "utf8" },
		);
		assert.notEqual(outOfRange.status, 0);
	});

	it("validates manifest drift rules on repo and temp fixtures", () => {
		assert.deepEqual(checkSpecsDrift(repoRoot), []);

		const dir = mkdtempSync(join(tmpdir(), "hobo-specs-drift-"));
		after(() => rmSync(dir, { recursive: true, force: true }));
		const env = Object.fromEntries(
			Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")),
		);
		spawnSync("git", ["init", "-q"], { cwd: dir, env });
		mkdirSync(join(dir, "specs"), { recursive: true });
		mkdirSync(join(dir, "packages/core/sample/model"), { recursive: true });
		mkdirSync(join(dir, "scripts/checks"), { recursive: true });
		writeFileSync(join(dir, "scripts/checks/iac-models.ts"), "");
		writeFileSync(join(dir, "scripts/checks/durable-topic-model.ts"), "");
		const sampleTla =
			"---- MODULE Sample ----\nSafe == TRUE\nWitness == FALSE\n====\n";
		const sampleCfg = "SPECIFICATION Spec\nINVARIANT Safe\n";
		writeFileSync(
			join(dir, "packages/core/sample/model/Sample.tla"),
			sampleTla,
		);
		writeFileSync(
			join(dir, "packages/core/sample/model/Sample.cfg"),
			sampleCfg,
		);
		writeFileSync(
			join(dir, "packages/core/sample/model/Orphan.tla"),
			"---- MODULE Orphan ----\n====\n",
		);
		const manifest = {
			version: 1,
			tlcSha256: PINNED_TLC_SHA256,
			specs: [
				{
					id: "sample",
					module: "Sample",
					tla: "packages/core/sample/model/Sample.tla",
					cfg: "packages/core/sample/model/Sample.cfg",
					mutations: [
						{
							label: "PassMutation",
							expectPass: true,
							edits: [{ find: "Safe == TRUE", replace: "Safe == FALSE" }],
						},
						{
							label: "MissingAnchor",
							invariant: "MissingInv",
							edits: [{ find: "DOES_NOT_EXIST", replace: "x" }],
						},
					],
					witnesses: ["Witness", "UndefinedWitness"],
				},
			],
		};
		const manifestJson = JSON.stringify(manifest);
		assert.equal(parseSpecsManifest(manifestJson).specs.length, 1);
		writeFileSync(join(dir, "specs/specs.json"), manifestJson);
		spawnSync("git", ["add", "-A"], { cwd: dir, env });

		const issues = checkSpecsDrift(dir);
		assert.equal(
			issues.some((msg) => msg.includes("PassMutation")),
			false,
		);
		assert.ok(issues.some((msg) => msg.includes("MissingInv is not defined")));
		assert.ok(issues.some((msg) => msg.includes("did not match uniquely")));
		assert.ok(
			issues.some((msg) => msg.includes("UndefinedWitness is not defined")),
		);
		assert.ok(issues.some((msg) => msg.includes("Orphan.tla")));
	});
});
