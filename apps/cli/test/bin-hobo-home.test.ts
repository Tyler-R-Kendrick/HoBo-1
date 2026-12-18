import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const HOBO_BIN = fileURLToPath(new URL("../dist/bin/hobo.js", import.meta.url));
const RUN_TIMEOUT_MS = 180_000;

const scratch = mkdtempSync(join(tmpdir(), "hobo-bin-home-"));
afterAll(() => {
	rmSync(scratch, { recursive: true, force: true });
});

let layouts = 0;

function layout() {
	layouts += 1;
	const root = join(scratch, `run-${layouts}`);
	const home = join(root, "home");
	const work = join(root, "work");
	const temp = join(root, "tmp");
	for (const dir of [home, work, temp]) mkdirSync(dir, { recursive: true });
	return { root, home, work, temp };
}

function hobo(
	args: readonly string[],
	at: ReturnType<typeof layout>,
	env: NodeJS.ProcessEnv = {},
) {
	return spawnSync(process.execPath, [HOBO_BIN, ...args], {
		cwd: at.work,
		env: {
			PATH: dirname(process.execPath),
			HOME: at.home,
			USERPROFILE: at.home,
			TMPDIR: at.temp,
			...env,
		},
		encoding: "utf8",
		timeout: RUN_TIMEOUT_MS,
	});
}

const mode = (path: string) => statSync(path).mode & 0o777;

describe.skipIf(process.platform === "win32")(
	"the hobo binary's HoBo home",
	() => {
		it(
			"is not written by --help",
			() => {
				const at = layout();
				const result = hobo(["--help"], at);
				expect(result.status).toBe(0);
				expect(result.stdout).toContain("Usage:");
				expect(readdirSync(at.home)).toEqual([]);
				const named = join(at.root, "named");
				const verbHelp = hobo(["up", "--help", "--home", named], at);
				expect(verbHelp.status).toBe(0);
				expect(readdirSync(at.home)).toEqual([]);
				expect(existsSync(named)).toBe(false);
			},
			RUN_TIMEOUT_MS,
		);

		it(
			"is not written by a verb hobo does not have",
			() => {
				const at = layout();
				const named = join(at.root, "named");
				const result = hobo(["bogus"], at);
				expect(result.status).not.toBe(0);
				expect(result.stderr).toContain('Unknown verb "bogus"');
				expect(readdirSync(at.home)).toEqual([]);
				const withHome = hobo(["bogus", "--home", named], at);
				expect(withHome.status).not.toBe(0);
				expect(readdirSync(at.home)).toEqual([]);
				expect(existsSync(named)).toBe(false);
				expect(readdirSync(at.work)).toEqual([]);
			},
			RUN_TIMEOUT_MS,
		);

		it(
			"is created owner-only before a verb writes to it, and so is the one --home names",
			() => {
				const at = layout();
				const named = join(at.root, "named");
				const result = hobo(["up", "--home", named, "--json"], at);
				expect(result.status).toBe(1);
				expect(result.stdout).toContain("HOBO_NO_BINDLE");
				expect(mode(join(at.home, ".hobo"))).toBe(0o700);
				expect(existsSync(join(at.home, ".hobo", "runtime"))).toBe(true);
				expect(mode(named)).toBe(0o700);
			},
			RUN_TIMEOUT_MS,
		);

		it(
			"refuses a relative HOBO_HOME by name instead of writing under the working directory",
			() => {
				const at = layout();
				const result = hobo(["station", "status", "--json"], at, {
					HOBO_HOME: "state",
				});
				expect(result.status).toBe(1);
				expect(result.stderr).toBe(
					'hobo: cannot use a HoBo home: HOBO_HOME must be an absolute path (got "state"); set HOBO_HOME to an absolute path, or unset it\n',
				);
				expect(readdirSync(at.work)).toEqual([]);
			},
			RUN_TIMEOUT_MS,
		);

		it(
			"is not made by a relay verb, which runs before any Yard and stores nothing there",
			() => {
				const at = layout();
				const result = hobo(["ci", "status", "--json"], at);
				expect(result.status).not.toBeNull();
				expect(result.stderr).not.toContain("cannot use a HoBo home");
				expect(readdirSync(at.home)).toEqual([]);
			},
			RUN_TIMEOUT_MS,
		);

		it(
			"names a home it cannot create and what to set",
			() => {
				const at = layout();
				const blocker = join(at.root, "blocker");
				writeFileSync(blocker, "");
				const home = join(blocker, "home");
				const result = hobo(["station", "status", "--json"], at, {
					HOME: home,
					USERPROFILE: home,
				});
				expect(result.status).toBe(1);
				expect(result.stderr).toMatch(
					/^hobo: cannot use a HoBo home: cannot create .*\.hobo \(E[A-Z]+\); set HOBO_HOME to a directory you can write\n$/u,
				);
			},
			RUN_TIMEOUT_MS,
		);
	},
);
