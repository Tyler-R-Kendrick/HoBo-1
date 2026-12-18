import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { constants } from "node:os";
import { describe, it } from "node:test";

import { lib, runWithStandIn } from "./support/pins-signal-support.ts";

const WRAPPED = `
const core = await import(${lib("pins-git-core.ts")});
const r = core.git(process.cwd(), ["ls-remote", "x"], {}, { ms: 30000, what: "ls-remote" });
console.log(JSON.stringify({ status: r.status, signal: r.signal ?? null, said: core.gitFailure("git ls-remote", r), stderr: r.stderr }));
`;

const TIMED = `
const core = await import(${lib("pins-git-core.ts")});
const time = (action) => {
	const start = Date.now();
	const r = core.git(process.cwd(), ["ls-remote", "x"], { STANDIN_ACTION: action }, { ms: 30000, what: "ls-remote" });
	return { ms: Date.now() - start, status: r.status, signal: r.signal ?? null };
};
const fastest = (action) => [time(action), time(action), time(action)].sort((a, b) => a.ms - b.ms)[0];
console.log(JSON.stringify({ exit: fastest("exit:3"), pipe: fastest("kill:SIGPIPE") }));
`;

const WRAPPER_EXIT = `
const { spawnSync } = await import("node:child_process");
const { UNDER_DEADLINE } = await import(${lib("pins-git-core.ts")});
const child = spawnSync(process.execPath, ["-e", UNDER_DEADLINE, "30000", "ls-remote", "x"]);
console.log(JSON.stringify({ status: child.status, signal: child.signal }));
`;

describe("the wrapper and the signals it does not re-raise", () => {
	it("SIGUSR1 in git: no inspector, the signal named", () => {
		const { run } = runWithStandIn(WRAPPED, "kill:SIGUSR1");
		assert.equal(run.status, 0, run.stderr);
		const row = JSON.parse(run.stdout);
		assert.doesNotMatch(
			`${row.said}${row.stderr}`,
			/Debugger|ws:\/\//u,
			"the wrapper must not open Node's inspector",
		);
		assert.deepEqual(
			[row.status, row.signal, row.said],
			[138, "SIGUSR1", "git ls-remote was killed by SIGUSR1"],
		);
	});

	it("SIGPIPE in git: 141 and the name, without waiting for a fallback timer", () => {
		const { run } = runWithStandIn(TIMED, "exit:3");
		assert.equal(run.status, 0, run.stderr);
		const { exit, pipe } = JSON.parse(run.stdout);
		assert.equal(exit.status, 3);
		assert.deepEqual([pipe.status, pipe.signal], [141, "SIGPIPE"]);
		assert.ok(
			pipe.ms - exit.ms < 700,
			`SIGPIPE took ${pipe.ms} ms against ${exit.ms} ms for a plain exit`,
		);
	});

	for (const signal of ["SIGSEGV", "SIGABRT", "SIGQUIT"] as const) {
		it(`${signal} in git: the wrapper exits normally and writes no core of its own`, () => {
			const { dir, run } = runWithStandIn(WRAPPER_EXIT, `kill:${signal}`, true);
			assert.equal(run.status, 0, run.stderr);
			assert.deepEqual(JSON.parse(run.stdout), {
				status: 128 + constants.signals[signal],
				signal: null,
			});
			assert.deepEqual(
				readdirSync(dir).filter((name) => name.startsWith("core")),
				[],
			);
		});
	}
});
