import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JsonObject } from "@hobo/core/json";
import { describe, expect, it } from "vitest";
import {
	CANONICAL_VERBS,
	createHoboCli,
	helpText,
	runHobo,
} from "../src/index.js";

const globalFlags = [
	"--json",
	"--camp <camp>",
	"--cwd <path>",
	"--verbose",
	"-q",
	"--help",
];

async function withBindle(callback: (cwd: string) => Promise<void>) {
	const dir = await mkdtemp(path.join(tmpdir(), "hobo-cli-shell-"));
	await writeFile(
		path.join(dir, "hobo.bindle.json"),
		JSON.stringify({ name: "snapshop" }),
	);
	try {
		await callback(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

async function withEmptyDir(callback: (cwd: string) => Promise<void>) {
	const dir = await mkdtemp(path.join(tmpdir(), "hobo-cli-empty-"));
	try {
		await callback(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

describe("HoBo CLI shell", () => {
	it("renders the canonical shell help with every verb and global flag", async () => {
		const result = await runHobo(["--help"], { cwd: process.cwd() });

		expect(result.exitCode).toBe(0);
		expect(result.stdout).toBe(helpText());
		expect(result.stderr).toBe("");
		for (const { name } of CANONICAL_VERBS) {
			expect(result.stdout).toContain(`\n  ${name} `);
		}

		const verbHelp = await runHobo(["plan", "--help"], { cwd: process.cwd() });
		expect(verbHelp.exitCode).toBe(0);
		expect(verbHelp.stdout).toMatch(/Usage:\n {2}hobo plan \[global flags\]/);
		expect(verbHelp.stdout).toMatch(/Status: not yet implemented/);
		expect(verbHelp.stdout).toMatch(/Example:\n {2}hobo plan --json/);

		const upHelp = await runHobo(["up", "--help"], { cwd: process.cwd() });
		for (const flag of ["--to", "--rollback", "--anonymous", "--broker"]) {
			expect(upHelp.stdout).toContain(flag);
		}
		expect(upHelp.stdout).toMatch(/Example:/);

		for (const flag of globalFlags) {
			expect(result.stdout).toMatch(new RegExp(flag.replace(/[<>]/g, "\\$&")));
		}
		for (const retired of [
			// "deploy" is a first-class delivery verb (attested CD plane), not retired.
			"destroy",
			"teardown",
			"rollback",
			"promote",
			"forge",
			"train",
			"crew",
		]) {
			expect(result.stdout).not.toMatch(new RegExp(`^  ${retired}\\s`, "m"));
		}
	});

	it("emits a failing JSON stub envelope for hobo plan --json", async () => {
		await withBindle(async (cwd) => {
			const result = await runHobo(["plan", "--json"], { cwd });

			expect(result.exitCode).toBe(1);
			expect(result.stderr).toBe("");
			expect(result.stdout).not.toMatch(/not yet implemented\nUsage:/);

			// SAFETY: `const envelope = JSON.parse(result.stdout) as JsonObject;` is required at this I/O or test boundary.
			const envelope = JSON.parse(result.stdout) as JsonObject;
			expect(envelope.ok).toBe(false);
			expect(envelope.verb).toBe("plan");
			expect(envelope.status).toBe("not_implemented");
			expect(envelope.code).toBe("HOBO_CLI_STUB");
			expect(String(envelope.message)).toMatch(/composed @hobo\/cli binary/);
			// SAFETY: `expect((envelope.context as { cwd: string }).cwd).toBe(cwd);` is required at this I/O or test boundary.
			expect((envelope.context as { cwd: string }).cwd).toBe(cwd);
			// SAFETY: `expect((envelope.context as { projectDir: string }).projectDir).toBe(cwd);` is required at this I/O or test boundary.
			expect((envelope.context as { projectDir: string }).projectDir).toBe(cwd);
		});
	});

	it("reports the missing plan runtime in human and quiet output", async () => {
		await withBindle(async (cwd) => {
			const human = await runHobo(["plan"], { cwd });
			expect(human.exitCode).toBe(1);
			expect(human.stdout).toContain("not_implemented");

			const quiet = await runHobo(["plan", "-q"], { cwd });
			expect(quiet.exitCode).toBe(1);
			expect(quiet.stdout).toBe("");
			expect(quiet.stderr).toContain("composed @hobo/cli binary");
		});
	});

	it("rejects unknown verbs and flags without guessing silently", async () => {
		await withBindle(async (cwd) => {
			const typo = await runHobo(["plann"], { cwd });
			expect(typo.exitCode).toBe(2);
			expect(typo.stdout).toBe("");
			expect(typo.stderr).toMatch(/Unknown verb "plann"/);
			expect(typo.stderr).toMatch(/Did you mean "plan"\?/);

			const flag = await runHobo(["plan", "--wat"], { cwd });
			expect(flag.exitCode).toBe(2);
			expect(flag.stdout).toBe("");
			expect(flag.stderr).toMatch(/Unknown option "--wat"/);
			expect(flag.stderr).toMatch(/Run "hobo plan --help"/);
		});
	});

	it("does not suggest verbs for short inputs more than one edit away", async () => {
		await withBindle(async (cwd) => {
			// "qeq" is 2 edits from "new" — under the old len/2 threshold this
			// misfired a suggestion; short verbs now require distance ≤1.
			const result = await runHobo(["qeq"], { cwd });
			expect(result.exitCode).toBe(2);
			expect(result.stderr).toMatch(/Unknown verb "qeq"/);
			expect(result.stderr).not.toMatch(/Did you mean/);
		});
	});

	it("prints stack diagnostics on internal errors only with --verbose", async () => {
		await withBindle(async (cwd) => {
			const cli = createHoboCli({
				commands: {
					plan: {
						run: async () => {
							throw new Error("boom-internal");
						},
					},
				},
			});

			const quiet_ = await cli.run(["plan"], { cwd });
			expect(quiet_.exitCode).toBe(1);
			expect(quiet_.stderr).toMatch(/Re-run with --verbose/);
			expect(quiet_.stderr).not.toMatch(/boom-internal/);

			const verbose = await cli.run(["plan", "--verbose"], { cwd });
			expect(verbose.exitCode).toBe(1);
			expect(verbose.stderr).toMatch(/boom-internal/);
			expect(verbose.stderr).not.toMatch(/Re-run with --verbose/);
		});
	});

	it("routes command progress to the onProgress sink unless -q/--json", async () => {
		await withBindle(async (cwd) => {
			const cli = createHoboCli({
				commands: {
					plan: {
						run: async ({ emitProgress }) => {
							emitProgress("plan: step one");
							return {
								ok: true,
								status: "ok",
								code: "HOBO_OK",
								message: "done",
								data: {},
							};
						},
					},
				},
			});

			const seen: string[] = [];
			await cli.run(["plan"], { cwd, onProgress: (m) => seen.push(m) });
			expect(seen).toEqual(["plan: step one"]);

			const quietSeen: string[] = [];
			await cli.run(["plan", "-q"], {
				cwd,
				onProgress: (m) => quietSeen.push(m),
			});
			expect(quietSeen).toEqual([]);

			const jsonSeen: string[] = [];
			await cli.run(["plan", "--json"], {
				cwd,
				onProgress: (m) => jsonSeen.push(m),
			});
			expect(jsonSeen).toEqual([]);
		});
	});

	it("emits JSON failure envelope with remediation for usage errors", async () => {
		await withBindle(async (cwd) => {
			const result = await runHobo(["plann", "--json"], { cwd });
			expect(result.exitCode).toBe(2);
			expect(result.stderr).toBe("");

			// SAFETY: `const envelope = JSON.parse(result.stdout) as {` is required at this I/O or test boundary.
			const envelope = JSON.parse(result.stdout) as {
				ok: boolean;
				code: string;
				remediation: string[];
			};
			expect(envelope.ok).toBe(false);
			expect(envelope.code).toMatch(/^HOBO_/);
			expect(envelope.remediation.length).toBeGreaterThanOrEqual(1);
		});
	});

	it("keeps JSON stdout and human output separate", async () => {
		await withBindle(async (cwd) => {
			const json = await runHobo(["plan", "--json"], { cwd });
			expect(json.stderr).toBe("");
			expect(() => JSON.parse(json.stdout)).not.toThrow();
			expect(json.stdout).not.toMatch(/^Command\s+Status/m);

			const human = await runHobo(["plan"], { cwd });
			expect(human.exitCode).toBe(1);
			expect(human.stderr).toBe("");
			expect(human.stdout).toMatch(/^Command\s+Status/m);
			expect(() => JSON.parse(human.stdout)).toThrow();
		});
	});

	it("still prints failures to stderr in quiet mode", async () => {
		await withBindle(async (cwd) => {
			const quiet = await runHobo(["plan", "-q"], { cwd });
			expect(quiet.exitCode).toBe(1);
			expect(quiet.stdout).toBe("");
			expect(quiet.stderr).toMatch(/composed @hobo\/cli binary/);
		});
	});

	it("fails outside a HoBo project with a clear no-Bindle error", async () => {
		await withEmptyDir(async (cwd) => {
			const result = await runHobo(["plan"], { cwd });

			expect(result.exitCode).toBe(1);
			expect(result.stdout).toBe("");
			expect(result.stderr).toMatch(/No Bindle here/);
			expect(result.stderr).toMatch(/Run from a HoBo project or pass --cwd/);
		});
	});

	it("rejects conflicting lifecycle flags at parse time", async () => {
		await withBindle(async (cwd) => {
			const result = await runHobo(["up", "--to", "rev-123", "--rollback"], {
				cwd,
			});

			expect(result.exitCode).toBe(2);
			expect(result.stdout).toBe("");
			expect(result.stderr).toMatch(/--to cannot be combined with --rollback/);
		});
	});

	it("constructs command context once and injects it into dispatch", async () => {
		await withBindle(async (cwd) => {
			let contextBuilds = 0;
			let injectedContext: { buildId: string } | undefined;
			const cli = createHoboCli({
				contextFactory: async (request) => {
					contextBuilds += 1;
					return {
						cwd: request.cwd,
						projectDir: request.cwd,
						identity: "user:dev",
						clients: { readApi: "fake-read-api", runtime: "fake-runtime" },
						buildId: `ctx-${contextBuilds}`,
					};
				},
				commands: {
					plan: {
						run: async ({ context }) => {
							// SAFETY: `injectedContext = context as { buildId: string };` is required at this I/O or test boundary.
							injectedContext = context as { buildId: string };
							return {
								ok: true,
								status: "ok",
								code: "HOBO_OK",
								message: "Resolved the plan context",
								data: {
									// SAFETY: `contextBuildId: (context as { buildId: string }).buildId,` is required at this I/O or test boundary.
									contextBuildId: (context as { buildId: string }).buildId,
								},
							};
						},
					},
				},
			});

			const result = await cli.run(["plan", "--json"], { cwd });
			// SAFETY: `const envelope = JSON.parse(result.stdout) as {` is required at this I/O or test boundary.
			const envelope = JSON.parse(result.stdout) as {
				data: { contextBuildId: string };
			};

			expect(result.exitCode).toBe(0);
			expect(contextBuilds).toBe(1);
			expect(injectedContext?.buildId).toBe("ctx-1");
			expect(envelope.data.contextBuildId).toBe("ctx-1");
		});
	});
});
