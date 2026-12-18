import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
	ensureHoboHome,
	HoboHomeUnavailable,
	prepareHoboHome,
	resolveHoboHome,
} from "../src/hobo-home.js";

const noAccountHome = (): string => {
	throw Object.assign(
		new Error(
			"A system error occurred: uv_os_homedir returned ENOENT (no such file or directory)",
		),
		{ code: "ERR_SYSTEM_ERROR" },
	);
};

function refusal(env: Record<string, string>, account = noAccountHome) {
	try {
		resolveHoboHome(env, account);
	} catch (error) {
		return error;
	}
	return undefined;
}

describe.skipIf(process.platform === "win32")("resolveHoboHome", () => {
	it("takes HOBO_HOME when it is set, trimmed", () => {
		expect(resolveHoboHome({ HOBO_HOME: "/srv/hobo", HOME: "/home/a" })).toBe(
			"/srv/hobo",
		);
		expect(resolveHoboHome({ HOBO_HOME: "  /srv/hobo\n" })).toBe("/srv/hobo");
	});

	it("treats an empty or blank HOBO_HOME as unset", () => {
		for (const blank of ["", "  ", "\t\n"])
			expect(resolveHoboHome({ HOBO_HOME: blank, HOME: "/home/a" })).toBe(
				"/home/a/.hobo",
			);
	});

	it("expands a leading ~ in HOBO_HOME to the user's home", () => {
		expect(resolveHoboHome({ HOBO_HOME: "~", HOME: "/home/a" })).toBe(
			"/home/a",
		);
		expect(
			resolveHoboHome({ HOBO_HOME: "~/.local/state/hobo", HOME: "/home/a" }),
		).toBe("/home/a/.local/state/hobo");
		expect(resolveHoboHome({ HOBO_HOME: "~/x" }, () => "/home/b")).toBe(
			"/home/b/x",
		);
	});

	it.each(["hobo", "./hobo", "../hobo", "~other/hobo"])(
		"refuses the relative HOBO_HOME %s rather than resolving it against the cwd",
		(relative) => {
			const thrown = refusal({ HOBO_HOME: relative, HOME: "/home/a" });
			expect(thrown).toBeInstanceOf(HoboHomeUnavailable);
			expect(thrown).toMatchObject({
				code: "HOBO_HOME_UNAVAILABLE",
				message: `cannot use a HoBo home: HOBO_HOME must be an absolute path (got ${JSON.stringify(relative)}); set HOBO_HOME to an absolute path, or unset it`,
			});
		},
	);

	it.each([
		[{ HOME: "relhome" }, "HOME", "relhome"],
		[{ HOME: "." }, "HOME", "."],
		[{ HOBO_HOME: " \t", HOME: "." }, "HOME", "."],
		[{ HOBO_HOME: "~/x", HOME: "relhome" }, "HOME", "relhome"],
	])(
		"refuses a relative user home in %j rather than answering a relative HoBo home",
		(env, name, value) => {
			const thrown = refusal(env);
			expect(thrown).toBeInstanceOf(HoboHomeUnavailable);
			expect(thrown).toMatchObject({
				message: `cannot use a HoBo home: ${name} must be an absolute path (got ${JSON.stringify(value)}); set HOBO_HOME to an absolute path, or set ${name} to one`,
			});
		},
	);

	it("refuses an account home that is not absolute", () => {
		expect(refusal({}, () => "acct")).toMatchObject({
			message:
				'cannot use a HoBo home: the account\'s home directory must be an absolute path (got "acct"); set HOBO_HOME to an absolute path, or set HOME to one',
		});
	});

	it("says that ~ has nothing to stand for when HOBO_HOME uses it and no home is known", () => {
		for (const value of ["~", "~/state"])
			expect(refusal({ HOBO_HOME: value })).toMatchObject({
				code: "HOBO_HOME_UNAVAILABLE",
				message: `cannot use a HoBo home: HOBO_HOME is ${JSON.stringify(value)}, but HOME is unset and this account has no home directory for ~ to stand for; set HOBO_HOME to an absolute path, or set HOME`,
			});
	});

	it("uses HOME from the environment it is given, not the process's", () => {
		expect(resolveHoboHome({ HOME: "/home/a" }, noAccountHome)).toBe(
			"/home/a/.hobo",
		);
	});

	it("falls back to the account's home, never a temp directory, when HOME is unset or blank", () => {
		for (const env of [{}, { HOME: "" }, { HOME: " \t" }])
			expect(resolveHoboHome(env, () => "/home/acct")).toBe("/home/acct/.hobo");
		expect(resolveHoboHome({})).toBe(join(homedir(), ".hobo"));
	});

	it("says what to set when neither the environment nor the account names a home", () => {
		const thrown = refusal({});
		expect(thrown).toBeInstanceOf(HoboHomeUnavailable);
		expect(thrown).toMatchObject({
			code: "HOBO_HOME_UNAVAILABLE",
			message:
				"cannot use a HoBo home: HOBO_HOME and HOME are unset and this account has no home directory; set HOBO_HOME or HOME",
		});
		expect(resolveHoboHome({ HOBO_HOME: "/srv/hobo" }, noAccountHome)).toBe(
			"/srv/hobo",
		);
	});
});

describe("creating the home", () => {
	const scratch = mkdtempSync(join(tmpdir(), "hobo-home-create-"));
	afterAll(() => {
		rmSync(scratch, { recursive: true, force: true });
	});

	it.skipIf(process.platform === "win32")(
		"makes a missing home owner-only and leaves an existing one's mode alone",
		() => {
			const fresh = join(scratch, "fresh", ".hobo");
			expect(ensureHoboHome(fresh)).toBe(fresh);
			expect(statSync(fresh).mode & 0o777).toBe(0o700);
			const existing = join(scratch, "existing");
			mkdirSync(existing);
			chmodSync(existing, 0o750);
			ensureHoboHome(existing);
			expect(statSync(existing).mode & 0o777).toBe(0o750);
		},
	);

	it.skipIf(process.platform === "win32")(
		"gives only the home itself mode 0700; missing parents get the default mode",
		() => {
			const shared = join(scratch, "srv", "hobo");
			const home = join(shared, "alice");
			ensureHoboHome(home);
			const ordinary = join(scratch, "ordinary");
			mkdirSync(ordinary);
			expect(statSync(home).mode & 0o777).toBe(0o700);
			for (const parent of [join(scratch, "srv"), shared])
				expect(statSync(parent).mode & 0o777).toBe(
					statSync(ordinary).mode & 0o777,
				);
		},
	);

	it("accepts a home that is already there, and refuses a file in its place", () => {
		const home = join(scratch, "twice");
		ensureHoboHome(home);
		expect(ensureHoboHome(home)).toBe(home);
		const file = join(scratch, "a-file");
		writeFileSync(file, "");
		expect(() => ensureHoboHome(file)).toThrow(HoboHomeUnavailable);
	});

	it("prepareHoboHome resolves the environment's home and creates it", () => {
		const user = join(scratch, "user");
		const home = prepareHoboHome({ HOME: user, USERPROFILE: user });
		expect(home).toBe(join(user, ".hobo"));
		expect(statSync(home).isDirectory()).toBe(true);
		const named = join(scratch, "named");
		expect(prepareHoboHome({ HOBO_HOME: named, HOME: user })).toBe(named);
		expect(statSync(named).isDirectory()).toBe(true);
	});

	it("names the path and what to set when the home cannot be created", () => {
		const blocker = join(scratch, "blocker");
		writeFileSync(blocker, "");
		const home = join(blocker, ".hobo");
		let thrown: unknown;
		try {
			prepareHoboHome({ HOBO_HOME: home });
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(HoboHomeUnavailable);
		expect(thrown).toMatchObject({
			message: expect.stringMatching(
				new RegExp(
					`^cannot use a HoBo home: cannot create ${home.replace(/[.\\]/gu, "\\$&")} \\(E[A-Z]+\\); set HOBO_HOME to a directory you can write$`,
					"u",
				),
			),
		});
	});
});
