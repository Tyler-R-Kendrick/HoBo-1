import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

const workflow = readFileSync(
	join(
		import.meta.dirname,
		"..",
		"..",
		"scripts/test/fixtures/legacy-hobo-fabric.yml",
	),
	"utf8",
);

function job(name: string): string {
	const lines = workflow.split("\n");
	const start = lines.indexOf(`  ${name}:`);
	assert.ok(start >= 0, `missing job ${name}`);
	const rest = lines.slice(start + 1);
	const end = rest.findIndex((line) => /^ {2}[A-Za-z0-9_-]+:$/u.test(line));
	return rest.slice(0, end < 0 ? rest.length : end).join("\n");
}

function shellForStep(block: string, name: string): string {
	const start = block.indexOf(`      - name: ${name}\n`);
	assert.ok(start >= 0, `missing step ${name}`);
	const step = block.slice(start);
	const match = step.match(/\n {8}run: \|\n((?: {10}[^\n]*\n?)+)/u);
	const body = match?.[1];
	assert.ok(body !== undefined, `missing shell for ${name}`);
	return body.replace(/^ {10}/gmu, "");
}

describe("main_gate_finish workspace prerequisites", () => {
	const finish = job("main_gate_finish");
	const script = shellForStep(finish, "Require main gate and workspace shards");

	it("waits on main-gate-plan so a failed plan cannot hide behind skipped workspace tests", () => {
		assert.match(
			finish,
			/needs: \[relay-main_gate_finish, route, main-gate, main-gate-plan, main_workspace_tests\]/u,
		);
		assert.match(
			job("relay-main_gate_finish"),
			/needs: \[route, main-gate, main-gate-plan, main_workspace_tests\]/u,
		);
	});

	it("adds up results on its relay runner and runs no repository code", () => {
		assert.match(
			finish,
			/^ {4}if: \$\{\{ !cancelled\(\) && needs\.relay-main_gate_finish\.result != 'skipped' \}\}$/mu,
		);
		assert.match(
			finish,
			/^ {4}runs-on: \$\{\{ needs\.relay-main_gate_finish\.outputs\.runner \}\}$/mu,
		);
		assert.match(finish, /^ {4}permissions: \{\}$/mu);
		assert.doesNotMatch(finish, /checkout/u);
		assert.doesNotMatch(finish, /^\s*-?\s*uses:/mu);
		assert.doesNotMatch(finish, /betterleaks/u);
	});

	it("accepts a skipped gate only for a green merge queue", () => {
		type Case = Readonly<{
			main: string;
			green: string;
			plan?: string;
			shards?: string;
			workspace?: string;
			ok: boolean;
		}>;
		const cases: Case[] = [
			{ main: "skipped", green: "true", ok: true },
			{ main: "skipped", green: "false", ok: false },
			{ main: "skipped", green: "", ok: false },
			{ main: "failure", green: "true", ok: false },
			{ main: "cancelled", green: "true", ok: false },
			{ main: "success", green: "true", ok: true },
			{ main: "success", green: "false", ok: true },
			// Reuse never excuses the plan job: it holds the secret scan.
			{ main: "skipped", green: "true", plan: "failure", ok: false },
			{ main: "skipped", green: "true", plan: "skipped", ok: false },
			{
				main: "skipped",
				green: "true",
				shards: "[0]",
				workspace: "failure",
				ok: false,
			},
		];
		for (const entry of cases) {
			const run = spawnSync("bash", ["-c", script], {
				env: {
					...process.env,
					MAIN_RESULT: entry.main,
					MERGE_QUEUE_GREEN: entry.green,
					PLAN_RESULT: entry.plan ?? "success",
					PLAN_SHARDS: entry.shards ?? "[]",
					WORKSPACE_RESULT: entry.workspace ?? "skipped",
				},
			});
			assert.equal(run.status === 0, entry.ok, JSON.stringify(entry));
		}
	});

	it("passes finish when the plan emitted no shards (skipped or empty-matrix failure)", () => {
		type Case = Readonly<{
			plan: string;
			shards: string;
			workspace: string;
			ok: boolean;
		}>;
		const cases: Case[] = [
			{ plan: "success", shards: "[]", workspace: "skipped", ok: true },
			{
				plan: "success",
				shards: "",
				workspace: "failure",
				ok: true,
			},
			{ plan: "success", shards: "[0]", workspace: "success", ok: true },
			{ plan: "failure", shards: "[]", workspace: "skipped", ok: false },
			{ plan: "failure", shards: "", workspace: "skipped", ok: false },
			{ plan: "cancelled", shards: "[]", workspace: "skipped", ok: false },
			{ plan: "success", shards: "[]", workspace: "skipped", ok: true },
			{ plan: "success", shards: "", workspace: "skipped", ok: true },
			{ plan: "success", shards: "[0]", workspace: "skipped", ok: false },
			{ plan: "success", shards: "[]", workspace: "failure", ok: true },
		];
		for (const entry of cases) {
			const run = spawnSync("bash", ["-c", script], {
				env: {
					...process.env,
					MAIN_RESULT: "success",
					BOAT_BRANCH_DISPATCH: "false",
					PLAN_RESULT: entry.plan,
					PLAN_SHARDS: entry.shards,
					WORKSPACE_RESULT: entry.workspace,
				},
			});
			assert.equal(
				run.status === 0,
				entry.ok,
				`plan=${entry.plan} shards=${entry.shards} workspace=${entry.workspace}`,
			);
		}
	});
});
