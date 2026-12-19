import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	assertModelCheckExited,
	checkerArgs,
	DECLINED,
	defaultCheckers,
	type ModelChecker,
	runBoundedModelCheck,
	runModelCheck,
	runModelCheckAsync,
	sameVerdict,
	verdict,
} from "../lib/model-check.mts";
import { testRunner } from "./support/test-runner.ts";

const { afterAll, describe, it } = await testRunner();

const cwd = mkdtempSync(join(tmpdir(), "hobo-model-check-test-"));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

function fake(script: string): ModelChecker {
	return {
		command: "/bin/sh",
		prefix: ["-c", script, "fake"],
		dropped: new Set(["-cleanup"]),
		droppedWithValue: new Set(["-metadir"]),
	};
}

function fakeNode(script: string): ModelChecker {
	return {
		command: process.execPath,
		prefix: ["-e", script, "--"],
		dropped: new Set(["-cleanup"]),
		droppedWithValue: new Set(["-metadir"]),
	};
}

const echo = fake(
	'node_args=""; sep=""; for a in "$@"; do esc=$(printf \'%s\' "$a" | sed \'s/\\\\/\\\\\\\\/g; s/"/\\\\"/g\'); node_args="${node_args}${sep}\\"${esc}\\""; sep=","; done; printf \'{"args":[%s],"tmp":"%s"}\' "$node_args" "$TMPDIR"',
);
const decline = fake(
	`printf '%s\\n' ${JSON.stringify(`${DECLINED}: liveness`)} >&2; exit 1`,
);
const violate = fake('printf "Error: Invariant Safe is violated.\\n"; exit 12');

describe("model checker helper", () => {
	it("drops the flags a checker does not take and keeps the rest", () => {
		assert.deepEqual(
			checkerArgs(echo, [
				"-workers",
				"1",
				"-metadir",
				"states",
				"-cleanup",
				"-deadlock",
				"-config",
				"M.cfg",
				"M.tla",
			]),
			[
				"-c",
				echo.prefix[1],
				"fake",
				"-workers",
				"1",
				"-deadlock",
				"-config",
				"M.cfg",
				"M.tla",
			],
		);
	});

	it("resolves the pinned primary and fallback checkers", () => {
		const [primary, fallback] = defaultCheckers();
		assert.match(primary?.prefix[0] ?? "", /tla-next\/dist\/cli\.js$/u);
		assert.match(fallback?.prefix[0] ?? "", /tla\/dist\/cli\.js$/u);
	});

	it("reruns a model the primary declines on the fallback", () => {
		const result = runModelCheck(["-workers", "1", "M.tla"], {
			cwd,
			mode: "default",
			checkers: [decline, echo],
		});
		assert.equal(result.status, 0);
		assert.deepEqual(JSON.parse(result.stdout).args, [
			"-workers",
			"1",
			"M.tla",
		]);
	});

	it("keeps a counterexample from the primary", () => {
		const result = runModelCheck(["M.tla"], {
			cwd,
			mode: "default",
			checkers: [violate, echo],
		});
		assert.equal(result.status, 12);
		assert.match(result.stdout, /Invariant Safe is violated/u);
	});

	it("gives each run a private temporary directory and removes it", async () => {
		const sync = JSON.parse(
			runModelCheck([], { cwd, mode: "default", checkers: [echo] }).stdout,
		).tmp as string;
		const later = JSON.parse(
			(await runModelCheckAsync([], { cwd, mode: "default", checkers: [echo] }))
				.stdout,
		).tmp as string;
		assert.notEqual(sync, later);
		assert.notEqual(sync, tmpdir());
		assert.equal(existsSync(sync), false);
		assert.equal(existsSync(later), false);
	});

	it("falls back asynchronously too", async () => {
		const result = await runModelCheckAsync(["M.tla"], {
			cwd,
			mode: "default",
			checkers: [decline, echo],
		});
		assert.deepEqual(JSON.parse(result.stdout).args, ["M.tla"]);
	});

	it("kills a checker that outlives its deadline", () => {
		const result = runModelCheck([], {
			cwd,
			mode: "default",
			timeoutMs: 100,
			checkers: [fake("exec sleep 5")],
		});
		assert.equal(result.signal, "SIGKILL");
		assert.throws(
			() => runModelCheck([], { cwd, timeoutMs: 0, checkers: [echo] }),
			RangeError,
		);
	});

	it("reads TLC, tla-next and tla-ts verdicts alike", () => {
		const of = (stdout: string, status = 12) =>
			verdict({ status, signal: null, stdout, stderr: "", checker: "x" });
		assert.ok(
			sameVerdict(
				of("Error: Temporal properties were violated."),
				of("Error: Temporal property Placed was violated."),
			),
		);
		assert.ok(
			sameVerdict(
				of("Error: Invariant A is violated."),
				of("Error: Invariant A is violated.\n9 distinct states found"),
			),
		);
		assert.ok(
			!sameVerdict(
				of("Error: Invariant A is violated."),
				of("Error: Invariant B is violated."),
			),
		);
		const pass = (count: string) =>
			of(
				`Model checking completed. No error has been found.\n${count} distinct states found`,
				0,
			);
		assert.ok(sameVerdict(pass("1,024"), pass("1024")));
		assert.ok(!sameVerdict(pass("1024"), pass("1023")));
	});

	it("fails a differential run when the checkers disagree", () => {
		const pass = fake(
			'printf "No error has been found.\\n4 distinct states found\\n"',
		);
		assert.throws(
			() =>
				runModelCheck(["M.tla"], {
					cwd,
					mode: "differential",
					reference: pass,
					checkers: [violate],
				}),
			/model checkers disagree/u,
		);
		const agreed = runModelCheck(["M.tla"], {
			cwd,
			mode: "differential",
			reference: violate,
			checkers: [decline, violate],
		});
		assert.equal(agreed.status, 12);
	});
});

describe("bounded model checks", () => {
	function bounded(checker: ModelChecker, timeoutMs: number) {
		return runBoundedModelCheck(["-workers", "1"], cwd, {
			timeoutMs,
			checkers: [checker],
		});
	}

	it("passes the model arguments to each checker", () => {
		const result = bounded(echo, 5_000);
		assert.equal(result.status, 0);
		assert.deepEqual(JSON.parse(result.stdout).args, ["-workers", "1"]);
	});

	it("kills a checker that never finishes and reports a timeout", () => {
		const result = bounded(fake("exec sleep 5"), 100);
		const error: NodeJS.ErrnoException | undefined = result.error;
		assert.equal(error?.code, "ETIMEDOUT");
		assert.equal(result.signal, "SIGKILL");
	});

	it("fails instead of accepting output beyond its capture bound", () => {
		const result = bounded(
			fakeNode("process.stdout.write(Buffer.alloc(17 * 1024 * 1024))"),
			5_000,
		);
		const error: NodeJS.ErrnoException | undefined = result.error;
		assert.equal(error?.code, "ENOBUFS");
	});

	it("rejects a signaled checker even if it printed a counterexample", () => {
		const result = bounded(
			fake('printf "Invariant Guard is violated"; kill -KILL $$'),
			5_000,
		);
		assert.match(result.stdout, /Invariant Guard is violated/u);
		assert.equal(result.signal, "SIGKILL");
		assert.throws(
			() => assertModelCheckExited(result),
			/without a normal exit/u,
		);
	});

	it("does not allow callers to extend or remove the deadline", () => {
		assert.throws(() => bounded(fake(""), 60_001), RangeError);
		assert.throws(() => bounded(fake(""), 0), RangeError);
		assert.throws(() => bounded(fake(""), 1.5), RangeError);
	});
});
